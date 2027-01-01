import { preflightLocalTool } from './fileReadPreflight.js';
import { assertDispatchActive, childCallContext, type ChildToolCallContext, type ToolDispatchContext } from './fileReadProtocol.js';
import { RequestQueueProgress, risingProgress } from './clients/requestQueueProgress.js';
import { getRefreshRefusalCount } from "./auth/refreshRefusals.js";
import * as fs from "fs/promises";
import * as path from "path";
import { isDeepStrictEqual } from "util";
import {
  BROWSER_WINDOW_PREFERENCE,
  SuperMcpConfig,
  PackageConfig,
  McpClient,
  StandardServerConfig,
  ExtendedServerConfig,
  SkippedPackage,
  ValidationResult,
  type ConnectOutcome,
  type PermanentConnectFailureClass,
  type TransientConnectFailureClass,
  type CatalogStatus,
  type SetupIncompleteReason,
} from "./types.js";
import { StdioMcpClient } from "./clients/stdioClient.js";
import { PackageHomeClient } from "./clients/packageHomeClient.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { HttpMcpClient } from "./clients/httpClient.js";
import { SimpleOAuthProvider } from "./auth/providers/simple.js";
import { oauthErrorLogText } from "./auth/oauthErrorLogging.js";
import { isAuthLikeError } from "./auth/authLikeVocabulary.js";
import { getLogger } from "./logging.js";
import { SecurityPolicy, SecurityConfig, setSecurityPolicy } from "./security.js";
import { NeverSentError, RegistryClosedError } from "./dispatchErrors.js";
import { connectorCommandLabel, connectorUrlLabel } from "./connectorLabels.js";
import { NpxInstallError, NpxInstallGuard, npxInstallTarget, type NpxInstallTarget } from "./clients/npxInstallGuard.js";

export { RegistryClosedError };

const logger = getLogger();

const PERMANENT_CONNECT_ERROR_CODES = new Set(["ENOENT", "EACCES"]);
const PERMANENT_CONNECT_MESSAGE_PATTERNS = [
  /^spawn\b[^\r\n]*\b(?:ENOENT|EACCES)\b\s*$/im,
  /^(?:[^\r\n]*:\s*)?command not found\s*$/im,
  /^(?:[^\r\n]*:\s*)?permission denied\s*$/im,
];
const MAX_ERROR_CAUSE_NODES = 8;

// Connect attempts per getClient() miss: one initial connect + the single
// retry in createAndConnectClientWithOneRetry. Exported so the OAuth budget
// invariant (src/handlers/__tests__/oauthBudgetInvariant.test.ts) can sum the
// real worst-case reconnect leg (REGISTRY_CONNECT_ATTEMPTS × CONNECT_TIMEOUT_MS).
// If the retry structure changes, this constant must move with it.
export const REGISTRY_CONNECT_ATTEMPTS = 2;
const DEFAULT_REGISTRY_CONNECT_TIMEOUT_MS = 30_000;

export type RegistryLifecycleEvent =
  | { type: "client_created"; packageId: string }
  | {
      type: "client_evicted";
      packageId: string;
      reason: "unhealthy" | "explicit" | "restart" | "idle" | "shutdown";
    }
  | {
      type: "auth_outcome";
      packageId: string;
      outcome: "auth_required" | "authenticated";
    }
  /** An install the catalog was told about (`installing`) has ended, either way: refresh the package now. */
  | { type: "install_settled"; packageId: string };

function registryConnectTimeoutMs(): number {
  const raw = process.env.SUPER_MCP_CONNECT_TIMEOUT_MS;
  if (raw === undefined) return DEFAULT_REGISTRY_CONNECT_TIMEOUT_MS;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    logger.warn("Invalid SUPER_MCP_CONNECT_TIMEOUT_MS value, using default", {
      value: raw,
      default_ms: DEFAULT_REGISTRY_CONNECT_TIMEOUT_MS,
    });
    return DEFAULT_REGISTRY_CONNECT_TIMEOUT_MS;
  }
  return parsed;
}

function connectTimeoutError(packageId: string, timeoutMs: number): Error & { code: "ETIMEDOUT" } {
  return Object.assign(
    new Error(`MCP client connect timed out after ${timeoutMs}ms for package '${packageId}'`),
    { code: "ETIMEDOUT" as const },
  );
}

function isPermanentConnectFailure(error: unknown): boolean {
  try {
    const pending: unknown[] = [error];
    const seen = new Set<object>();

    while (pending.length > 0 && seen.size < MAX_ERROR_CAUSE_NODES) {
      const current = pending.shift();
      if (typeof current === "string") {
        if (
          PERMANENT_CONNECT_MESSAGE_PATTERNS.some((pattern) =>
            pattern.test(current),
          )
        ) {
          return true;
        }
        continue;
      }
      if (typeof current !== "object" || current === null || seen.has(current)) {
        continue;
      }
      seen.add(current);

      const causalError = current as {
        code?: unknown;
        message?: unknown;
        cause?: unknown;
        originalError?: unknown;
      };
      if (
        typeof causalError.code === "string" &&
        PERMANENT_CONNECT_ERROR_CODES.has(causalError.code)
      ) {
        return true;
      }
      if (
        typeof causalError.message === "string" &&
        PERMANENT_CONNECT_MESSAGE_PATTERNS.some((pattern) =>
          pattern.test(causalError.message as string),
        )
      ) {
        return true;
      }
      pending.push(causalError.cause, causalError.originalError);
    }
  } catch {
    // Diagnostic classification must never replace the original connect error.
  }

  return false;
}

function classifyPermanentConnectFailure(error: unknown): PermanentConnectFailureClass {
  const code = error instanceof Error
    ? (error as Error & { code?: unknown }).code
    : undefined;
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  if (code === "ENOENT" || message.includes("command not found") || message.includes("enoent")) {
    return "executable_not_found";
  }
  if (code === "EACCES" || message.includes("permission denied") || message.includes("eacces")) {
    return "permission_denied";
  }
  return "unknown";
}

function classifyTransientConnectFailure(error: unknown): TransientConnectFailureClass {
  const code = error instanceof Error
    ? (error as Error & { code?: unknown }).code
    : undefined;
  const message = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  if (code === "ETIMEDOUT" || message.includes("timed out") || message.includes("timeout")) {
    return "timeout";
  }
  if (code === "ECONNREFUSED" || message.includes("econnrefused") || message.includes("connection refused")) {
    return "connection_refused";
  }
  if (code === "ECONNRESET" || message.includes("econnreset") || message.includes("connection reset")) {
    return "connection_reset";
  }
  if (error instanceof Error) return "transport_error";
  return "unknown";
}

function isAuthConnectFailure(config: PackageConfig, error: unknown): boolean {
  // isAuthLikeError covers the name, a numeric 401 (an empty-body 401 carries
  // it only in `.code`), the sign-in vocabulary and a 401 in the text. Text
  // that merely names OAuth or authorization is not sign-in needed.
  return config.transport === "http" && error instanceof Error && isAuthLikeError(error);
}

function clientFromConnectOutcome(outcome: ConnectOutcome | McpClient): McpClient | undefined {
  // The non-outcome branch supports tests that replace the private method.
  if (!("kind" in outcome)) return outcome;
  if (outcome.kind === "connected" || outcome.kind === "auth_required") {
    return outcome.client;
  }
  return undefined;
}

function errorFromConnectOutcome(outcome: ConnectOutcome): unknown {
  if (outcome.kind === "transient_failure" || outcome.kind === "permanent_failure") {
    return outcome.error;
  }
  if (outcome.kind === "setup_incomplete") {
    return new Error(`Package setup is incomplete: ${outcome.reason}`);
  }
  if (outcome.kind === "installing") return new Error("Package is still being installed");
  return new Error("Unexpected successful connect outcome");
}

function preserveFirstAttemptDiagnostics(
  firstError: unknown,
  secondError: unknown,
  packageId: string,
): void {
  try {
    if (
      typeof firstError !== "object" ||
      firstError === null ||
      typeof secondError !== "object" ||
      secondError === null
    ) {
      return;
    }

    const firstAttemptDiagnostics = (firstError as { data?: unknown }).data;
    const secondAttemptDiagnostics = (secondError as { data?: unknown }).data;
    if (
      typeof firstAttemptDiagnostics !== "object" ||
      firstAttemptDiagnostics === null ||
      typeof secondAttemptDiagnostics !== "object" ||
      secondAttemptDiagnostics === null
    ) {
      return;
    }

    (secondAttemptDiagnostics as Record<string, unknown>).firstAttempt =
      firstAttemptDiagnostics;
  } catch (enrichmentError) {
    logger.warn("Failed to preserve first-attempt MCP connect diagnostics", {
      package_id: packageId,
      error:
        enrichmentError instanceof Error
          ? enrichmentError.message
          : String(enrichmentError),
    });
  }
}

/**
 * Expands environment variables in a configuration object.
 * Supports ${VAR} syntax for environment variable substitution.
 * Returns undefined if input is undefined to maintain compatibility.
 */
/**
 * A config file failed to load. The message is unchanged from before (the
 * caller at startup reports it); the other fields are safe to log, because
 * the message can quote file content, and file content holds credentials.
 */
class ConfigLoadError extends Error {
  readonly causeName: string | undefined;
  readonly causeCode: string | undefined;

  constructor(
    readonly category: "not_found" | "read_failed" | "invalid_json" | "circular_reference" | "max_depth",
    readonly filePath: string,
    cause: unknown,
    message: string,
  ) {
    super(message);
    this.name = "Error";
    this.causeName = cause instanceof Error ? cause.name : undefined;
    const code = (cause as { code?: unknown } | undefined)?.code;
    this.causeCode = typeof code === "string" ? code : undefined;
  }
}

/** Outcome of `PackageRegistry.refreshPackageEnvFromConfigFiles`. */
export type PackageEnvRefreshResult =
  | { status: "failed" }
  | {
      status: "ok";
      /** Packages whose cached env was replaced; `changedKeys` are names only, never values. */
      updated: Array<{ packageId: string; changedKeys: string[] }>;
      /** Changes this path leaves to a whole-router reload. */
      notApplied: Array<{
        packageId: string;
        reason: "added" | "removed" | "identity_changed" | "not_stdio";
      }>;
    };

export type ConfigApplyResult =
  | { status: "failed" }
  | {
      status: "ok";
      added: string[];
      updated?: string[];
      needsReload: Array<
        | { packageId: string; reason: "removed" | "changed" | "env_changed" | "invalid" }
        | { reason: "config_files_changed" }
      >;
    };

function packageIdentity(config: PackageConfig): PackageConfig {
  return {
    ...config,
    env: undefined,
    extra_headers: undefined,
    cloudLaunchGeneration: undefined,
  };
}

/** Names of env keys added, removed or changed between two env maps (sorted). */
function changedEnvKeys(
  before: Record<string, string> | undefined,
  after: Record<string, string> | undefined,
): string[] {
  const a = before ?? {};
  const b = after ?? {};
  const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
  return [...keys]
    .filter((key) => {
      const inA = Object.prototype.hasOwnProperty.call(a, key);
      const inB = Object.prototype.hasOwnProperty.call(b, key);
      return !inA || !inB || a[key] !== b[key];
    })
    .sort();
}

function expandEnvironmentVariables(env?: Record<string, string>, packageId?: string, safeDiagnostics = false): Record<string, string> | undefined {
  if (!env) return undefined;
  
  const expanded: Record<string, string> = {};
  const warnings: string[] = [];
  
  for (const [key, value] of Object.entries(env)) {
    if (typeof value === 'string') {
      // Support ${VAR} syntax for environment variable expansion
      // Also support $VAR syntax for convenience
      expanded[key] = value
        .replace(/\$\{([^}]+)\}/g, (match, varName) => {
          const envValue = process.env[varName];
          if (envValue !== undefined) {
            logger.debug("Expanded environment variable", {
              package_id: packageId,
              key,
              ...(!safeDiagnostics ? { var_name: varName, original: match } : {}),
              // Don't log the actual value for security
              has_value: true
            });
            return envValue;
          }
          const warning = `${packageId ? `[${packageId}] ` : ''}Environment variable '${varName}' not found for key '${key}'`;
          warnings.push(warning);
          logger.warn("Environment variable not found", {
            package_id: packageId,
            key,
            ...(!safeDiagnostics ? {
              var_name: varName,
              original: match,
              suggestion: `Set the environment variable: export ${varName}="your-value"`,
            } : {}),
          });
          return match; // Keep original if not found
        })
        .replace(/\$([A-Z_][A-Z0-9_]*)/g, (match, varName) => {
          const envValue = process.env[varName];
          if (envValue !== undefined) {
            logger.debug("Expanded environment variable", {
              package_id: packageId,
              key,
              ...(!safeDiagnostics ? { var_name: varName, original: match } : {}),
              has_value: true
            });
            return envValue;
          }
          // Don't warn for simple $VAR as it might be intentional
          return match;
        });
        
      // Check for common API key patterns that look invalid
      if (expanded[key] && (key.includes('TOKEN') || key.includes('KEY') || key.includes('SECRET'))) {
        if (expanded[key].startsWith('${') || expanded[key] === 'YOUR_TOKEN' || 
            expanded[key] === 'YOUR_API_KEY' || expanded[key].includes('YOUR_')) {
          warnings.push(`${packageId ? `[${packageId}] ` : ''}${key} appears to be unset or using a placeholder value`);
        }
      }
    } else {
      expanded[key] = value;
    }
  }
  
  // Store warnings for later use
  if (warnings.length > 0 && packageId) {
    (expanded as any).__warnings = warnings;
  }
  
  return expanded;
}

/**
 * Per-child observability snapshot emitted via GET /stats.
 *
 * Stage 4b of `docs/plans/260423_secondary_process_cpu_observability.md`:
 * super-mcp exposes lightweight metadata so Rebel's perf diagnostic can
 * attribute CPU / behaviour to individual upstream MCP packages without
 * needing to introspect `process.resourceUsage()` (which is self-only).
 *
 * This struct is pure metadata — per-child CPU / RSS sampling lives
 * in the Rebel side (`subprocessCpuSampler`, future work), fed by
 * the PIDs reported here.
 */
export interface ChildStatsEntry {
  package_id: string;
  transport: 'stdio' | 'http';
  /** OS PID for stdio transports after successful connect; null otherwise. */
  pid: number | null;
  /** Whether a client is currently connected for this package. */
  connected: boolean;
  /** ms since last `notifyActivity` / connect; null when never touched. */
  idle_ms: number | null;
  /** ms epoch of last activity; null when never touched. */
  last_activity_at: number | null;
  /** Approximation via optional `McpClient.hasPendingRequests?()`. False when absent. */
  pending_requests: boolean;
  /** Cumulative successful `createAndConnectClient()` completions for this package. */
  spawn_count: number;
  /** Cloud launch generation captured at an actual client connect call. */
  connect_attempt_generation?: string;
  /** Cumulative closures of an unused server: idle reaps and stops after catalog discovery. */
  reap_count: number;
  /** Cumulative non-reap, non-user eviction closures (unhealthy-client replacements). */
  eviction_count: number;
  /** Cumulative second connect attempts after an initial failure. */
  connect_retry_count: number;
  /** Cumulative bounded second attempts that recovered the connection. */
  connect_retry_recovered_count: number;
  /** Cumulative bounded second attempts that also failed. */
  connect_retry_failed_count: number;
  /** Cumulative initial failures not retried because they were known-permanent. */
  connect_retry_skipped_permanent_count: number;
  /** Cumulative pre-send liveness re-establishes in `callTool` (closed-transport recovery); a caller that only adopts a replacement already published is not counted. */
  reestablish_count: number;
  /**
   * Unhealthy clients set aside while calls still hold them, waiting for those calls to
   * finish (FOX-11595). Excludes closes still settling after they left.
   */
  retiring_count: number;
  /** Confirmed dead-grant refresh refusals since this router process started. */
  refresh_refused_count: number;
  catalog_status: CatalogStatus;
  consecutive_failures: number;
  next_retry_at: number | null;
  last_error_class: string | null;
}

export interface ChildCatalogStatsView {
  getPackageDiagnostics(packageId: string): {
    status: CatalogStatus | "unknown";
    consecutiveFailures: number;
    nextRetryAt: number | null;
    lastErrorClass: string | null;
  };
}

/** FOX-11496: a readiness probe met a client a call is using, or an eviction in progress, and left both alone. */
export class ProbeBusyError extends Error {
  constructor(packageId: string) {
    super(`MCP package '${packageId}' is in use; the probe left it alone`);
    this.name = "ProbeBusyError";
  }
}

interface ClientCloseOperation {
  packageId: string;
  phase: string;
  promise: Promise<void>;
}

interface ClientCleanupFailure {
  packageId: string;
  phase: string;
  error: unknown;
}

export class PackageRegistry {
  private config: SuperMcpConfig;
  private configPaths?: string[];
  private loadedConfigFiles: string[] = [];
  private envRefreshQueue: Promise<unknown> = Promise.resolve();
  private packages: PackageConfig[];
  private clients: Map<string, McpClient> = new Map();
  private clientPromises: Map<string, Promise<McpClient>> = new Map();
  private skippedPackages: SkippedPackage[] = [];
  private lastActivity: Map<string, number> = new Map();
  /** Clients that catalog discovery started and nothing else has asked for since. */
  private discoveryOnlyClients: Set<string> = new Set();
  private reaperInterval: ReturnType<typeof setInterval> | null = null;
  private reaperTimeoutMs: number = 300_000; // 5 minutes default
  private lifecycleListeners = new Set<(event: RegistryLifecycleEvent) => void>();
  private authRequiredPackages = new Set<string>();
  private evictionPromises = new Map<string, Promise<void>>();
  private leaseDrainWaiters = new Map<string, Array<() => void>>();
  /** Clients constructed by the registry but not yet safely published or closed. */
  private constructedClients = new Map<McpClient, string>();
  /** Permanent identity map: every registry-initiated close is exactly once. */
  private clientClosePromises = new WeakMap<McpClient, Promise<void>>();
  /** Strong ownership for close operations that have not terminally settled. */
  private activeCloseOperations = new Map<McpClient, ClientCloseOperation>();
  private terminalCleanupFailures: ClientCleanupFailure[] = [];
  /** Per-client counts for leases from cached-client acquisition through tool dispatch. */
  private activeLeaseClients = new Map<string, Map<McpClient, number>>();
  /**
   * Unhealthy clients taken out of `clients` while calls still hold leases on them (FOX-11595).
   * Each closes when its last bound lease leaves, or at shutdown.
   */
  private retiringClients = new Map<McpClient, string>();
  private terminal = false;
  private closeBarrier: Promise<void> | null = null;

  // ── Stage 4b lifecycle counters ────────────────────────────────────
  // Cumulative per-package counters backing GET /stats.
  //
  // `spawnCounts` — incremented exactly once per successful
  //   `createAndConnectClient()` completion. The `getOrCreateClient`
  //   healthCheck-ok revive path does NOT increment (no new client spawned).
  // `reapCounts` — incremented exactly once per closure of an unused
  //   server (`sweepIdleClients`, `releaseAfterDiscovery`). User-initiated `restartPackage()` and
  //   unhealthy-client evictions are tracked separately.
  // `evictionCounts` — incremented when a connected client is discarded
  //   because `healthCheck()` returned non-ok in `getOrCreateClient()`.
  //   This is NOT a user-initiated stop and NOT an idle reap.
  private spawnCounts: Map<string, number> = new Map();
  private connectAttemptGenerations = new Map<string, string>();
  private reapCounts: Map<string, number> = new Map();
  private evictionCounts: Map<string, number> = new Map();
  /** Incremented exactly once when a failed initial connect starts its bounded retry. */
  private connectRetryCounts: Map<string, number> = new Map();
  /** Incremented when the bounded second connect attempt succeeds. */
  private connectRetryRecoveredCounts: Map<string, number> = new Map();
  /** Incremented when the bounded second connect attempt also fails. */
  private connectRetryFailedCounts: Map<string, number> = new Map();
  /** Incremented when a known-permanent initial failure bypasses the retry. */
  private connectRetrySkippedPermanentCounts: Map<string, number> = new Map();
  // `reestablishCounts` — incremented exactly once per pre-send liveness
  //   re-establish in `callTool` (the `isTransportClosed()` branch: a stdio
  //   transport closed BEFORE any bytes were sent, so we delete + recreate the
  //   client). A caller that finds another caller's replacement already
  //   published removes nothing and is not counted. Surfaced in `getChildStats()` so diagnostics can distinguish
  //   healthy idle-reap recovery (occasional) from thrashing on a broken
  //   connector (rapidly climbing). NOT a spawn-substitute: the re-establish's
  //   downstream `getClient()` separately bumps `spawnCounts` when it actually
  //   creates a fresh client.
  private reestablishCounts: Map<string, number> = new Map();

  // ── Stage 6: per-package active-use lease (idle-reaper exclusion) ────
  // Counts in-flight `callTool` brackets per package. Admission begins before
  // `getClient`; the no-eviction fast path increments synchronously, while a
  // pending forced eviction finishes before a new use is admitted. The lease is
  // released in `finally`, so refresh eviction and the idle reaper cannot close
  // a client mid-flight with `McpError(ConnectionClosed)` = -32000.
  // Invariant: leased (count > 0) ⇒ not reaped.
  private activeLeases: Map<string, number> = new Map();
  /** Callers told while a package's client waits for its running calls before it closes (`tellWhileClosing`). */
  private closingWatchers: Map<string, Set<(waiting: boolean) => void>> = new Map();
  private closingBehindCalls: Set<string> = new Set();

  /** Installs `npx -y` connectors before they start, outside the connect time limit (FOX-20945). */
  private readonly npxInstalls: NpxInstallGuard;
  private readonly watchedInstalls = new Set<string>();

  constructor(config: SuperMcpConfig, options: { npxInstalls?: NpxInstallGuard } = {}) {
    this.config = config;
    this.packages = this.normalizeConfig(config);
    this.npxInstalls = options.npxInstalls ?? new NpxInstallGuard();
    this.npxInstalls.onLateReady((key) => {
      for (const pkg of this.packages) {
        const target = this.npxInstallTargetFor(pkg);
        if (target && this.npxInstalls.key(target) === key) {
          this.emitLifecycle({ type: "install_settled", packageId: pkg.id });
        }
      }
    });
  }

  private npxInstallTargetFor(config: PackageConfig): NpxInstallTarget | null {
    if (config.transport !== "stdio" || this.isPackageHomed(config.id)) return null;
    return npxInstallTarget(config);
  }

  /**
   * Catalog discovery never waits for an install: it learns `installing`, and `install_settled` when it ends. A failed
   * install stays failed, with its one clear message, until the person reconnects (`forceReconnect`) or the
   * configuration changes: no retry loop.
   */
  private npxInstallGate(packageId: string, config: PackageConfig, forceReconnect: boolean): ConnectOutcome | null {
    const target = this.npxInstallTargetFor(config);
    if (!target) return null;
    if (forceReconnect) this.npxInstalls.forget(target);
    const state = this.npxInstalls.state(target);
    if (state === "ready" || state === "unguarded") return null;
    if (state === "failed") {
      return {
        kind: "permanent_failure",
        failureClass: "install_failed",
        error: this.npxInstalls.failure(target) ?? new NpxInstallError("repair_failed"),
      };
    }
    const key = `${packageId}\0${this.npxInstalls.key(target)}`;
    if (!this.watchedInstalls.has(key)) {
      this.watchedInstalls.add(key);
      this.npxInstalls.ensure(target).catch(() => undefined).finally(() => {
        this.watchedInstalls.delete(key);
        if (!this.terminal) this.emitLifecycle({ type: "install_settled", packageId });
      });
    }
    return { kind: "installing" };
  }

  private assertAdmissionOpen(packageId?: string): void {
    if (this.terminal) {
      throw new RegistryClosedError(packageId);
    }
  }

  private terminalConnectOutcome(packageId: string): ConnectOutcome {
    return {
      kind: "transient_failure",
      failureClass: "transport_error",
      error: new RegistryClosedError(packageId),
    };
  }

  private terminalRestartResult(packageId: string): { success: false; message: string } {
    return {
      success: false,
      message: `Package '${packageId}' cannot be restarted because the registry is shutting down`,
    };
  }

  private ownConstructedClient(packageId: string, client: McpClient): void {
    if (this.clientClosePromises.has(client)) return;
    if (!this.clients.has(packageId)) {
      this.constructedClients.set(client, packageId);
    }
  }

  private closeClientExactlyOnce(
    packageId: string,
    client: McpClient,
    phase: string,
  ): Promise<void> {
    const existing = this.clientClosePromises.get(client);
    if (existing) {
      return existing;
    }

    let resolveClose!: () => void;
    let rejectClose!: (error: unknown) => void;
    const invokedClose = new Promise<void>((resolve, reject) => {
      resolveClose = resolve;
      rejectClose = reject;
    });
    const operation: ClientCloseOperation = {
      packageId,
      phase,
      promise: Promise.resolve(),
    };
    const closePromise = invokedClose
      .catch((error) => {
        if (this.terminal) {
          this.terminalCleanupFailures.push({ packageId, phase, error });
        }
        throw error;
      })
      .finally(() => {
        this.constructedClients.delete(client);
        if (this.activeCloseOperations.get(client) === operation) {
          this.activeCloseOperations.delete(client);
        }
      });
    operation.promise = closePromise;
    this.clientClosePromises.set(client, closePromise);
    this.activeCloseOperations.set(client, operation);
    try {
      Promise.resolve(client.close()).then(resolveClose, rejectClose);
    } catch (error) {
      rejectClose(error);
    }
    return closePromise;
  }

  private async closeAfterFailure(
    packageId: string,
    client: McpClient,
    phase: string,
    message: string,
    context: Record<string, unknown> = {},
  ): Promise<void> {
    try {
      await this.closeClientExactlyOnce(packageId, client, phase);
    } catch (error) {
      logger.warn(message, {
        package_id: packageId,
        ...context,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private beginTerminalCloses(): void {
    for (const [packageId, client] of this.clients) {
      void this.closeClientExactlyOnce(packageId, client, "shutdown").catch(() => undefined);
    }
    this.clients.clear();

    for (const [client, packageId] of this.constructedClients) {
      void this.closeClientExactlyOnce(packageId, client, "shutdown_constructed").catch(
        () => undefined,
      );
    }

    for (const [client, packageId] of this.retiringClients) {
      void this.closeClientExactlyOnce(packageId, client, "shutdown_retiring").catch(
        () => undefined,
      );
    }
    this.retiringClients.clear();
  }

  private reconcileNonDrainableTerminalLeases(): void {
    for (const [packageId, leaseCount] of this.activeLeases) {
      const leaseClients = this.activeLeaseClients.get(packageId);
      if (!leaseClients) continue;

      const boundLeaseCount = Array.from(leaseClients.values()).reduce(
        (total, count) => total + count,
        0,
      );
      if (boundLeaseCount !== leaseCount) continue;
      if (this.clients.has(packageId) || this.clientPromises.has(packageId)) continue;
      if (
        Array.from(this.constructedClients.values()).some(
          (constructedPackageId) => constructedPackageId === packageId,
        )
      ) {
        continue;
      }
      if (
        Array.from(this.activeCloseOperations.values()).some(
          (operation) => operation.packageId === packageId,
        )
      ) {
        continue;
      }

      let terminallyClosedWithoutPendingWork = true;
      for (const client of leaseClients.keys()) {
        if (
          !this.clientClosePromises.has(client) ||
          this.activeCloseOperations.has(client)
        ) {
          terminallyClosedWithoutPendingWork = false;
          break;
        }
        try {
          if (client.hasPendingRequests?.() !== false) {
            terminallyClosedWithoutPendingWork = false;
            break;
          }
        } catch {
          terminallyClosedWithoutPendingWork = false;
          break;
        }
      }
      if (!terminallyClosedWithoutPendingWork) continue;

      const error = new Error(
        `Terminal close discarded ${packageId} work with ${leaseCount} active lease(s)`,
      );
      this.terminalCleanupFailures.push({
        packageId,
        phase: "lease_accounting",
        error,
      });
      this.activeLeases.delete(packageId);
      this.activeLeaseClients.delete(packageId);
      const waiters = this.leaseDrainWaiters.get(packageId) ?? [];
      this.leaseDrainWaiters.delete(packageId);
      for (const resolve of waiters) resolve();
    }
  }

  private async drainTerminalOwnership(): Promise<void> {
    while (true) {
      // Closing connected clients comes first: it interrupts in-flight tool calls,
      // allowing their active-use leases to drain without an internal timeout.
      this.beginTerminalCloses();

      // First let every operation that can still release a lease settle. An
      // eviction parked on a lease is deliberately handled after reconciliation:
      // it consumes the waiter but cannot release the lease itself.
      const releasingOperations = [
        ...this.clientPromises.values(),
        ...Array.from(this.activeCloseOperations.values(), ({ promise }) => promise),
      ];
      if (releasingOperations.length > 0) {
        await Promise.allSettled(releasingOperations);
        continue;
      }

      this.reconcileNonDrainableTerminalLeases();
      const leaseAccountingChange = this.waitForAnyActiveLeaseChange();
      if (leaseAccountingChange) {
        await leaseAccountingChange;
        continue;
      }
      const pending = [...this.evictionPromises.values()];

      if (
        pending.length === 0 &&
        this.clients.size === 0 &&
        this.constructedClients.size === 0 &&
        this.retiringClients.size === 0 &&
        this.activeLeases.size === 0 &&
        this.activeLeaseClients.size === 0
      ) {
        break;
      }

      if (pending.length === 0 && this.constructedClients.size > 0) {
        for (const [client, packageId] of this.constructedClients) {
          this.terminalCleanupFailures.push({
            packageId,
            phase: "ownership_accounting",
            error: new Error("Constructed client ownership had no terminal operation"),
          });
        }
        this.constructedClients.clear();
        continue;
      }

      await Promise.allSettled(pending);
    }

    this.lastActivity.clear();
    this.discoveryOnlyClients.clear();
    this.authRequiredPackages.clear();
    this.leaseDrainWaiters.clear();
    this.clientPromises.clear();
    this.evictionPromises.clear();
    this.activeCloseOperations.clear();
    this.activeLeaseClients.clear();
    this.retiringClients.clear();

    if (this.terminalCleanupFailures.length > 0) {
      const failures = this.terminalCleanupFailures.splice(0);
      for (const failure of failures) {
        logger.error("MCP client cleanup failed during registry shutdown", {
          package_id: failure.packageId,
          phase: failure.phase,
          error: failure.error instanceof Error
            ? failure.error.message
            : String(failure.error),
        });
      }
      throw new AggregateError(
        failures.map(({ error }) => error),
        `Failed to close ${failures.length} MCP client(s) during registry shutdown`,
      );
    }

    logger.info("All clients closed");
  }

  subscribeLifecycle(listener: (event: RegistryLifecycleEvent) => void): () => void {
    this.lifecycleListeners.add(listener);
    return () => this.lifecycleListeners.delete(listener);
  }

  notifyAuthOutcome(packageId: string, outcome: "auth_required" | "authenticated"): void {
    if (this.terminal) return;
    if (outcome === "auth_required") {
      this.authRequiredPackages.add(packageId);
    } else {
      this.authRequiredPackages.delete(packageId);
    }
    this.emitLifecycle({ type: "auth_outcome", packageId, outcome });
  }

  private emitLifecycle(event: RegistryLifecycleEvent): void {
    for (const listener of this.lifecycleListeners) {
      try {
        listener(event);
      } catch (error) {
        logger.warn("Package registry lifecycle listener failed", {
          event_type: event.type,
          package_id: event.packageId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private normalizeConfig(config: SuperMcpConfig, safeDiagnostics = false): PackageConfig[] {
    // If using legacy packages format, expand env vars and return
    if (config.packages) {
      return config.packages.map(pkg => ({
        ...pkg,
        env: expandEnvironmentVariables(pkg.env, pkg.id, safeDiagnostics)
      }));
    }

    // Convert standard mcpServers format to our internal format
    if (config.mcpServers) {
      const packages: PackageConfig[] = [];
      
      for (const [id, serverConfig] of Object.entries(config.mcpServers)) {
        const extConfig = serverConfig as ExtendedServerConfig;
        
        // Determine transport type
        let transport: "stdio" | "http" = "stdio";
        let transportType: "sse" | "http" | undefined;
        let baseUrl: string | undefined;
        
        if (extConfig.type === "sse" || extConfig.type === "http" || extConfig.url) {
          transport = "http";
          baseUrl = extConfig.url;
          
          // Preserve the specific HTTP transport type from config
          if (extConfig.type === "sse") {
            // HTTP+SSE transport (deprecated as of MCP spec 2025-03-26)
            transportType = "sse";
          } else {
            // Default to Streamable HTTP for "http" type or when type is omitted
            // Streamable HTTP replaced HTTP+SSE as of MCP spec 2025-03-26
            transportType = "http";
          }
        }
        
        const pkg: PackageConfig = {
          id,
          name: extConfig.name || id,
          description: extConfig.description,
          transport,
          transportType,
          command: extConfig.command,
          args: extConfig.args,
          env: expandEnvironmentVariables(extConfig.env, id, safeDiagnostics),
          cwd: extConfig.cwd,
          base_url: baseUrl,
          auth: extConfig.auth,
          extra_headers: extConfig.headers,
          visibility: extConfig.visibility || "default",
          oauth: extConfig.oauth,
          oauthClientId: extConfig.oauthClientId,
          oauthClientSecret: extConfig.oauthClientSecret,
          catalogId: extConfig.catalogId,
          setupStatus: extConfig.setupStatus,
          cloudLaunchGeneration: extConfig.cloudLaunchGeneration,
          ...(extConfig.cloudRuntime?.runOn === "cloud" && {
            cloudPlacement: true,
            ...(extConfig.cloudLaunchBlocked === true && { cloudLaunchBlocked: true }),
          }),
          timeout: extConfig.timeout,
        };
        
        packages.push(pkg);
      }
      
      return packages;
    }

    return [];
  }

  static async fromConfigFile(configPath: string): Promise<PackageRegistry> {
    return PackageRegistry.fromConfigFiles([configPath]);
  }

  static async fromConfigFiles(configPaths: string[]): Promise<PackageRegistry> {
    logger.info("Loading configurations", { config_paths: configPaths });

    const { mergedConfig, loadOrder } = await PackageRegistry.loadMergedConfigFiles(configPaths);

    const registry = new PackageRegistry(mergedConfig);
    registry.configPaths = configPaths.map((configPath) => path.resolve(configPath));
    registry.loadedConfigFiles = [...loadOrder].sort();

    // Initialize security policy
    const securityConfig: SecurityConfig = mergedConfig.security || {};
    const securityPolicy = new SecurityPolicy(securityConfig);

    // Set user-disabled tools on the security policy
    if (mergedConfig.userDisabledToolsByServer) {
      securityPolicy.setUserDisabledTools(mergedConfig.userDisabledToolsByServer);
    }

    // Set admin-disabled tools on the security policy
    if (mergedConfig.adminDisabledToolsByCatalogId) {
      securityPolicy.setAdminDisabledTools(mergedConfig.adminDisabledToolsByCatalogId);
    }

    setSecurityPolicy(securityPolicy);

    const secSummary = securityPolicy.getSummary();
    const userDisabledSummary = securityPolicy.getUserDisabledSummary();
    const adminDisabledSummary = securityPolicy.getAdminDisabledSummary();
    if (secSummary.mode !== "disabled" || userDisabledSummary.totalDisabled > 0 || adminDisabledSummary.totalDisabled > 0) {
      logger.info("Security policy active", {
        ...secSummary,
        user_disabled_servers: userDisabledSummary.serverCount,
        user_disabled_tools: userDisabledSummary.totalDisabled,
        admin_disabled_catalogs: adminDisabledSummary.catalogCount,
        admin_disabled_tools: adminDisabledSummary.totalDisabled,
      });
    }

    // Validate normalized config - skip invalid entries instead of throwing -
    // and filter out disabled servers
    const { packages, skipped, disabledServers } =
      PackageRegistry.validateAndFilterPackages(mergedConfig, registry.packages);
    registry.packages = packages;
    registry.skippedPackages = skipped;

    // Emit skipped packages to stderr as structured JSON for consumers (e.g., Rebel) to parse
    if (skipped.length > 0) {
      const skippedJson = JSON.stringify({ packages: skipped });
      console.error(`SUPER_MCP_SKIPPED_PACKAGES:${skippedJson}`);
      logger.warn("Some MCP packages were skipped due to validation errors", {
        skipped_count: skipped.length,
        skipped_packages: skipped
      });
    }

    // Check for placeholder values
    PackageRegistry.checkForPlaceholders(registry.packages);

    logger.info("Configurations loaded successfully", {
      config_count: loadOrder.length,
      root_configs: configPaths.length,
      total_packages: registry.packages.length,
      skipped_packages: skipped.length,
      disabled_servers: disabledServers.length,
      packages: registry.packages.map(p => ({ id: p.id, transport: p.transport })),
      load_order: loadOrder
    });

    return registry;
  }

  /**
   * Validate normalized packages (skipping invalid entries instead of throwing)
   * and drop disabled servers. Shared by startup and the config-change env
   * refresh so both accept exactly the same packages.
   */
  private static validateAndFilterPackages(
    mergedConfig: SuperMcpConfig,
    normalized: PackageConfig[],
    safeDiagnostics = false,
  ): { packages: PackageConfig[]; skipped: SkippedPackage[]; disabledServers: string[] } {
    const validationResult = PackageRegistry.validateConfig(normalized, safeDiagnostics);
    let packages = validationResult.valid;

    const disabledServers = mergedConfig.disabledServers || [];
    if (disabledServers.length > 0) {
      const disabledSet = new Set(disabledServers);
      const filteredOut = packages.filter(p => disabledSet.has(p.id));
      packages = packages.filter(p => !disabledSet.has(p.id));
      if (filteredOut.length > 0) {
        logger.info("Filtering disabled servers", {
          disabled_servers: filteredOut.map(p => p.id),
          filtered_count: filteredOut.length,
          remaining_count: packages.length
        });
      }
    }

    return { packages, skipped: validationResult.skipped, disabledServers };
  }

  /**
   * Refresh only the cached env of existing stdio packages with unchanged
   * identity, for their next spawn. Watcher and pre-spawn refreshes never
   * admit packages; only applyConfigFromFiles does, after a security reload.
   * Admitting an addition leaves existing clients and in-flight calls
   * untouched. The existing package-home transition behaviour is unchanged.
   * Other edits await a whole-router reload. Read/parse failures keep cached
   * configs; diagnostics never include env values or parser text.
   */
  async refreshPackageEnvFromConfigFiles(configPaths: string[]): Promise<PackageEnvRefreshResult> {
    const refresh = this.envRefreshQueue.then(() => this.reconcileFromConfigFilesNow(configPaths, "refresh"));
    // The caller receives the rejection; subsequent refreshes must still run.
    this.envRefreshQueue = refresh.then(() => undefined, () => undefined);
    return refresh;
  }

  /** The caller must reload security policy before admitting new packages. */
  async applyConfigFromFiles(configPaths: string[], packageIds: readonly string[] = []): Promise<ConfigApplyResult> {
    const apply = this.envRefreshQueue.then(() => this.reconcileFromConfigFilesNow(configPaths, "apply", packageIds));
    this.envRefreshQueue = apply.then(() => undefined, () => undefined);
    return apply;
  }

  private reconcileFromConfigFilesNow(configPaths: string[], mode: "refresh"): Promise<PackageEnvRefreshResult>;
  private reconcileFromConfigFilesNow(configPaths: string[], mode: "apply", packageIds: readonly string[]): Promise<ConfigApplyResult>;
  private async reconcileFromConfigFilesNow(
    configPaths: string[], mode: "refresh" | "apply", packageIds: readonly string[] = [],
  ): Promise<PackageEnvRefreshResult | ConfigApplyResult> {
    if (this.terminal) {
      return mode === "apply" ? { status: "failed" } : { status: "ok", updated: [], notApplied: [] };
    }

    let mergedConfig: SuperMcpConfig;
    let fresh: PackageConfig[];
    let skipped: SkippedPackage[];
    let loadOrder: string[];
    try {
      ({ mergedConfig, loadOrder } = await PackageRegistry.loadMergedConfigFiles(configPaths));
      ({ packages: fresh, skipped } = PackageRegistry.validateAndFilterPackages(
        mergedConfig,
        this.normalizeConfig(mergedConfig, true),
        true,
      ));
    } catch {
      // Parser and I/O errors can quote credentials from config content.
      logger.error("Failed to re-read package configs after a config change, keeping cached configs");
      return { status: "failed" };
    }

    if (this.terminal) {
      return mode === "apply" ? { status: "failed" } : { status: "ok", updated: [], notApplied: [] };
    }

    const freshById = new Map(fresh.map((pkg) => [pkg.id, pkg]));
    const updated: PackageEnvRefreshResult & { status: "ok" } = { status: "ok", updated: [], notApplied: [] };
    const applied: ConfigApplyResult & { status: "ok" } = { status: "ok", added: [], needsReload: [] };
    const additions: PackageConfig[] = [];

    // Capture additions before reconciling existing packages.
    if (mode === "apply") {
      const currentIds = new Set(this.packages.map((pkg) => pkg.id));
      for (const pkg of fresh) {
        if (!currentIds.has(pkg.id)) additions.push(pkg);
      }
      applied.added = additions.map((pkg) => pkg.id);
      for (const invalid of skipped) {
        if (!currentIds.has(invalid.id) && !this.skippedPackages.some((pkg) => pkg.id === invalid.id)) {
          applied.needsReload.push({ packageId: invalid.id, reason: "invalid" });
        }
      }
      if (!isDeepStrictEqual([...loadOrder].sort(), this.loadedConfigFiles)) {
        applied.needsReload.push({ reason: "config_files_changed" });
      }
    }

    const previousHomes = this.config.packageHomes;
    this.config.packageHomes = mergedConfig.packageHomes;
    const restartAfterConfigChange = (id: string, drain: boolean) => {
      void this.restartPackage(id, { drain }).then(
        (result) => {
          if (!result.success && !this.terminal) {
            logger.warn("Package restart after config change did not complete", { package_id: id });
          }
        },
        () => {
          if (!this.terminal) logger.warn("Package restart after config change failed", { package_id: id });
        },
      );
    };
    const changedHomes = new Set<string>();
    for (const pkg of this.packages) {
      if (isDeepStrictEqual(previousHomes?.[pkg.id], this.config.packageHomes?.[pkg.id])) continue;
      for (const [client, id] of this.constructedClients) {
        if (id === pkg.id) await this.closeAfterFailure(id, client, "home_changed", "Failed to close MCP client after package home change");
      }
      if (this.clients.has(pkg.id)) {
        changedHomes.add(pkg.id);
        restartAfterConfigChange(pkg.id, false);
      }
      logger.info("Package home changed", { package_id: pkg.id });
    }

    // A watcher or unrelated spawn can already have refreshed the cache.
    // The child keeps its original launch config until its next start.
    const credentialRestarts = new Set<string>();
    const explicitTargets = new Set(packageIds);

    for (let i = 0; i < this.packages.length; i++) {
      const current = this.packages[i];
      const next = freshById.get(current.id);
      freshById.delete(current.id);
      if (!next) {
        updated.notApplied.push({ packageId: current.id, reason: "removed" });
        if (mode === "apply") applied.needsReload.push({ packageId: current.id, reason: "removed" });
        continue;
      }
      const changedKeys = changedEnvKeys(current.env, next.env);
      const isTarget = explicitTargets.has(current.id);
      if (mode === "apply" && (isTarget || explicitTargets.size === 0)) {
        if (!isDeepStrictEqual(packageIdentity(current), packageIdentity(next))) {
          applied.needsReload.push({ packageId: current.id, reason: "changed" });
          continue;
        }
        const changed = !isDeepStrictEqual(current, next);
        if (!changed && !isTarget) continue;
        (applied.updated ??= []).push(current.id);
        const client = this.clients.get(current.id);
        // A named save can also replace a profile read by the child at startup.
        const staleClient = client && (isTarget || (client instanceof StdioMcpClient ? !client.matchesLaunchEnv(next) : changed));
        const windowOnly = !isTarget && current.catalogId === BROWSER_WINDOW_PREFERENCE.catalogId &&
          changedKeys.length === 1 && changedKeys[0] === BROWSER_WINDOW_PREFERENCE.envKey &&
          isDeepStrictEqual({ ...current, env: undefined }, { ...next, env: undefined });
        const pending = windowOnly ? [...this.constructedClients].find(([, id]) => id === current.id)?.[0] : undefined;
        // A pre-construction spawn refreshes its config before connecting.
        const pendingNeedsRestart = this.clientPromises.has(current.id) &&
          !(windowOnly && (!pending || (pending instanceof StdioMcpClient && pending.matchesLaunchEnv(next))));
        if (staleClient || pendingNeedsRestart) {
          credentialRestarts.add(current.id);
        }
      } else {
        if (mode === "apply" && !isDeepStrictEqual(packageIdentity(current), packageIdentity(next))) {
          applied.needsReload.push({ packageId: current.id, reason: "changed" });
          continue;
        }
        if (mode === "apply" && current.transport === "http" && !isDeepStrictEqual(current, next)) {
          applied.needsReload.push({ packageId: current.id, reason: "changed" });
          continue;
        }
        if (changedKeys.length === 0) continue;
        if (current.transport !== "stdio" || next.transport !== "stdio") {
          updated.notApplied.push({ packageId: current.id, reason: "not_stdio" });
          continue;
        }
        if (!isDeepStrictEqual({ ...current, env: undefined, cloudLaunchGeneration: undefined },
          { ...next, env: undefined, cloudLaunchGeneration: undefined })) {
          updated.notApplied.push({ packageId: current.id, reason: "identity_changed" });
          continue;
        }
      }
      this.packages[i] = next;
      // Keep the raw entry in step, so a later restartPackage (which
      // re-normalises from it) does not bring the old env back.
      const rawEntry = mergedConfig.mcpServers?.[current.id];
      if (rawEntry && this.config.mcpServers) {
        this.config.mcpServers[current.id] = rawEntry;
      }
      updated.updated.push({ packageId: current.id, changedKeys });
    }

    // Install each barrier before returning, without holding the config queue
    // while calls drain or a pending connection reads that queue.
    for (const id of credentialRestarts) {
      if (changedHomes.has(id) || this.isPackageHomed(id)) continue;
      restartAfterConfigChange(id, true);
    }

    if (mode === "apply") {
      if (this.terminal) return { status: "failed" };
      for (const pkg of additions) {
        this.packages.push(pkg);
        this.skippedPackages = this.skippedPackages.filter((skipped) => skipped.id !== pkg.id);
        this.config.mcpServers ??= {};
        this.config.mcpServers[pkg.id] = mergedConfig.mcpServers![pkg.id];
      }
      logger.info("Applied live connector configuration", {
        added: applied.added,
        updated_count: applied.updated?.length ?? 0,
        needs_reload: applied.needsReload,
      });
      return applied;
    }
    for (const addedId of freshById.keys()) {
      updated.notApplied.push({ packageId: addedId, reason: "added" });
    }

    if (updated.updated.length > 0) {
      logger.info("Refreshed package env from changed config; applies from the next spawn", {
        packages: updated.updated.map((u) => ({ package_id: u.packageId, changed_keys: u.changedKeys })),
      });
    }
    if (updated.notApplied.length > 0) {
      logger.info("Config change not applied by the env refresh; needs a router reload", {
        packages: updated.notApplied.map((n) => ({ package_id: n.packageId, reason: n.reason })),
      });
    }
    return updated;
  }

  /**
   * Read the config files (following configPaths references) and merge them.
   * Throws on a missing, unreadable or unparsable file.
   */
  private static async loadMergedConfigFiles(
    configPaths: string[],
  ): Promise<{ mergedConfig: SuperMcpConfig; loadOrder: string[] }> {
    // Merged configuration
    const mergedConfig: SuperMcpConfig = {
      mcpServers: {},
      security: {},
      userDisabledToolsByServer: {},
      disabledServers: [],
      adminDisabledToolsByCatalogId: {},
    };

    // Track visited paths to detect circular references (using normalized/resolved paths)
    const visitedPaths = new Set<string>();
    // Track the load order for debugging
    const loadOrder: string[] = [];
    // Maximum depth to prevent accidental infinite loops
    const MAX_CONFIG_DEPTH = 20;

    /**
     * Load a single config file and merge its contents.
     * Recursively follows configPaths references.
     */
    const loadConfigFile = async (
      configPath: string,
      referencedFrom: string | null,
      depth: number
    ): Promise<void> => {
      // Resolve to absolute path for consistent comparison
      const normalizedPath = path.resolve(configPath);

      // Check for circular references
      if (visitedPaths.has(normalizedPath)) {
        const chain = [...loadOrder, normalizedPath].join('\n  -> ');
        throw new ConfigLoadError("circular_reference", normalizedPath, undefined,
          `Circular configPaths reference detected:\n  ${chain}\n` +
          `Config "${normalizedPath}" was already loaded.`
        );
      }

      // Check max depth
      if (depth > MAX_CONFIG_DEPTH) {
        throw new ConfigLoadError("max_depth", normalizedPath, undefined,
          `Maximum config nesting depth (${MAX_CONFIG_DEPTH}) exceeded.\n` +
          `This may indicate circular references or excessively deep nesting.\n` +
          `Load chain: ${loadOrder.join(' -> ')}`
        );
      }

      visitedPaths.add(normalizedPath);
      loadOrder.push(normalizedPath);

      // Load and parse the config file
      let configData: string;
      try {
        configData = await fs.readFile(normalizedPath, "utf8");
      } catch (error: any) {
        const context = referencedFrom ? `\nReferenced from: ${referencedFrom}` : '';
        if (error.code === 'ENOENT') {
          throw new ConfigLoadError("not_found", normalizedPath, error, `Config file not found: ${normalizedPath}${context}`);
        }
        throw new ConfigLoadError("read_failed", normalizedPath, error, `Failed to read config file ${normalizedPath}: ${error.message}${context}`);
      }

      let config: SuperMcpConfig;
      try {
        config = JSON.parse(configData);
      } catch (error: any) {
        const context = referencedFrom ? `\nReferenced from: ${referencedFrom}` : '';
        throw new ConfigLoadError("invalid_json", normalizedPath, error, `Invalid JSON in config file ${normalizedPath}: ${error.message}${context}`);
      }

      logger.info("Loading config file", { 
        path: normalizedPath, 
        depth,
        referenced_from: referencedFrom || '(root)'
      });

      Object.assign(mergedConfig.packageHomes ??= {}, config.packageHomes);

      // Merge mcpServers
      if (config.mcpServers) {
        for (const [id, server] of Object.entries(config.mcpServers)) {
          if (mergedConfig.mcpServers![id]) {
            logger.warn("Duplicate server ID found, later config overrides", { 
              id, 
              config_file: normalizedPath 
            });
          }
          mergedConfig.mcpServers![id] = server;
        }
      }

      // Handle legacy packages format
      if (config.packages) {
        logger.warn("Legacy 'packages' format detected, converting to mcpServers", {
          config_file: normalizedPath
        });
        for (const pkg of config.packages) {
          mergedConfig.mcpServers![pkg.id] = {
            command: pkg.command,
            args: pkg.args,
            env: pkg.env,
            cwd: pkg.cwd,
            type: pkg.transport === "http" ? (pkg.transportType || "http") : undefined,
            url: pkg.base_url,
            headers: pkg.extra_headers,
            name: pkg.name,
            description: pkg.description,
            visibility: pkg.visibility,
            oauth: pkg.oauth,
            oauthClientId: pkg.oauthClientId,
            oauthClientSecret: pkg.oauthClientSecret,
            auth: pkg.auth,
            setupStatus: pkg.setupStatus,
            catalogId: pkg.catalogId,
          } as any;
        }
      }

      // Merge security config (arrays are concatenated, booleans use latest value)
      if (config.security) {
        const sec = mergedConfig.security!;
        if (config.security.blockedTools) {
          sec.blockedTools = [...(sec.blockedTools || []), ...config.security.blockedTools];
        }
        if (config.security.blockedPackages) {
          sec.blockedPackages = [...(sec.blockedPackages || []), ...config.security.blockedPackages];
        }
        if (config.security.allowedTools) {
          sec.allowedTools = [...(sec.allowedTools || []), ...config.security.allowedTools];
        }
        if (config.security.allowedPackages) {
          sec.allowedPackages = [...(sec.allowedPackages || []), ...config.security.allowedPackages];
        }
        if (config.security.logBlockedAttempts !== undefined) {
          sec.logBlockedAttempts = config.security.logBlockedAttempts;
        }
        logger.debug("Merged security config", {
          config_file: normalizedPath,
          blocked_tools: config.security.blockedTools?.length || 0,
          blocked_packages: config.security.blockedPackages?.length || 0,
        });
      }

      // Merge user-disabled tools by server (union arrays per server ID)
      if (config.userDisabledToolsByServer && typeof config.userDisabledToolsByServer === 'object' && !Array.isArray(config.userDisabledToolsByServer)) {
        const disabled = mergedConfig.userDisabledToolsByServer!;
        for (const [serverId, toolNames] of Object.entries(config.userDisabledToolsByServer)) {
          if (!Array.isArray(toolNames)) {
            logger.warn("Invalid userDisabledToolsByServer entry (not an array), skipping", {
              config_file: normalizedPath,
              server_id: serverId
            });
            continue;
          }
          // Filter to valid string tool names only
          const validToolNames = toolNames.filter((name): name is string => typeof name === 'string' && name.trim() !== '');
          if (validToolNames.length !== toolNames.length) {
            logger.warn("Some tool names in userDisabledToolsByServer were invalid (non-string or empty), filtering", {
              config_file: normalizedPath,
              server_id: serverId,
              original_count: toolNames.length,
              valid_count: validToolNames.length
            });
          }
          // Union the arrays (dedupe by using Set)
          const existingTools = disabled[serverId] || [];
          const allTools = new Set([...existingTools, ...validToolNames]);
          disabled[serverId] = Array.from(allTools);
        }
        logger.debug("Merged userDisabledToolsByServer config", {
          config_file: normalizedPath,
          server_count: Object.keys(config.userDisabledToolsByServer).length,
        });
      }

      // Merge disabledServers (union arrays, dedupe)
      if (config.disabledServers && Array.isArray(config.disabledServers)) {
        const validServerIds = config.disabledServers.filter(
          (id): id is string => typeof id === 'string' && id.trim() !== ''
        );
        if (validServerIds.length !== config.disabledServers.length) {
          logger.warn("Some disabledServers entries were invalid (non-string or empty), filtering", {
            config_file: normalizedPath,
            original_count: config.disabledServers.length,
            valid_count: validServerIds.length
          });
        }
        // Union with existing disabled servers (dedupe via Set)
        const allDisabled = new Set([...mergedConfig.disabledServers!, ...validServerIds]);
        mergedConfig.disabledServers = Array.from(allDisabled);
        logger.debug("Merged disabledServers config", {
          config_file: normalizedPath,
          added_count: validServerIds.length,
          total_disabled: mergedConfig.disabledServers.length
        });
      }

      // Merge admin-disabled tools by catalog ID (union arrays per catalog ID)
      if (config.adminDisabledToolsByCatalogId && typeof config.adminDisabledToolsByCatalogId === 'object' && !Array.isArray(config.adminDisabledToolsByCatalogId)) {
        const adminDisabled = mergedConfig.adminDisabledToolsByCatalogId!;
        for (const [catalogId, toolNames] of Object.entries(config.adminDisabledToolsByCatalogId)) {
          if (!Array.isArray(toolNames)) {
            logger.warn("Invalid adminDisabledToolsByCatalogId entry (not an array), skipping", {
              config_file: normalizedPath,
              catalog_id: catalogId
            });
            continue;
          }
          // Filter to valid string tool names only
          const validToolNames = toolNames.filter((name): name is string => typeof name === 'string' && name.trim() !== '');
          if (validToolNames.length !== toolNames.length) {
            logger.warn("Some tool names in adminDisabledToolsByCatalogId were invalid (non-string or empty), filtering", {
              config_file: normalizedPath,
              catalog_id: catalogId,
              original_count: toolNames.length,
              valid_count: validToolNames.length
            });
          }
          // Union the arrays (dedupe by using Set)
          const existingTools = adminDisabled[catalogId] || [];
          const allTools = new Set([...existingTools, ...validToolNames]);
          adminDisabled[catalogId] = Array.from(allTools);
        }
        logger.debug("Merged adminDisabledToolsByCatalogId config", {
          config_file: normalizedPath,
          catalog_count: Object.keys(config.adminDisabledToolsByCatalogId).length,
        });
      }

      // Handle root-level server entries (for configs like Klavis that don't use mcpServers wrapper)
      // A server config is identified by having 'url' (HTTP) or 'command' (stdio)
      const knownMetadataKeys = new Set(['mcpServers', 'packages', 'packageHomes', 'configPaths', 'security', 'userDisabledToolsByServer', 'disabledServers']);
      for (const [key, value] of Object.entries(config)) {
        if (knownMetadataKeys.has(key)) continue;
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          const entry = value as Record<string, unknown>;
          if ('url' in entry || 'command' in entry) {
            if (mergedConfig.mcpServers![key]) {
              logger.warn("Duplicate server ID found, later config overrides", {
                id: key,
                config_file: normalizedPath
              });
            }
            logger.debug("Found root-level server entry (no mcpServers wrapper)", {
              id: key,
              config_file: normalizedPath,
              has_url: 'url' in entry,
              has_command: 'command' in entry
            });
            mergedConfig.mcpServers![key] = value as StandardServerConfig;
          }
        }
      }

      // Process configPaths references (recursive)
      if (config.configPaths && Array.isArray(config.configPaths)) {
        const baseDir = path.dirname(normalizedPath);
        
        for (const refPath of config.configPaths) {
          if (typeof refPath !== 'string' || !refPath.trim()) {
            logger.warn("Invalid configPaths entry (not a string), skipping", {
              config_file: normalizedPath,
              // Config values can be credentials: log the shape, not the value.
              entry_type: Array.isArray(refPath) ? "array" : typeof refPath,
            });
            continue;
          }

          // Resolve relative paths relative to the current config file's directory
          const resolvedRefPath = path.isAbsolute(refPath) 
            ? refPath 
            : path.resolve(baseDir, refPath);

          logger.debug("Following configPaths reference", {
            from: normalizedPath,
            reference: refPath,
            resolved: resolvedRefPath
          });

          // Recursively load the referenced config
          await loadConfigFile(resolvedRefPath, normalizedPath, depth + 1);
        }
      }
    };

    // Load all root config paths
    for (const configPath of configPaths) {
      try {
        await loadConfigFile(configPath, null, 0);
      } catch (error: unknown) {
        // Static fields only: a parser or I/O message can quote config text,
        // and config text holds credentials. Callers get the full error.
        const failure = error instanceof ConfigLoadError ? error : undefined;
        logger.error("Failed to load config file", {
          path: configPath,
          failed_file: failure?.filePath ?? path.resolve(configPath),
          reason: failure?.category ?? "unknown",
          error_name: failure?.causeName ?? (error instanceof Error ? error.name : typeof error),
          ...(failure?.causeCode ? { error_code: failure.causeCode } : {}),
        });
        throw error;
      }
    }

    return { mergedConfig, loadOrder };
  }

  /**
   * Validates package configurations and returns valid packages with a list of skipped entries.
   * Instead of throwing on the first invalid entry, this collects all validation errors
   * and skips invalid packages gracefully.
   * 
   * NOTE: If modifying validation rules here, consider updating corresponding validation
   * in consuming applications (e.g., Rebel's mcpConfigManager.ts) to keep rules in sync.
   * 
   * Validation rules:
   * - id: required, must be non-empty string
   * - name: required, must be non-empty string (defaults to id in normalizeConfig)
   * - transport: must be "stdio" or "http"
   * - stdio transport: command is required and must be non-empty string
   * - http transport: base_url is required and must be a valid URL
   * - visibility: if present, must be "default" or "hidden"
   */
  private static validateConfig(packages: PackageConfig[], safeDiagnostics = false): ValidationResult {
    const valid: PackageConfig[] = [];
    const skipped: SkippedPackage[] = [];

    if (!Array.isArray(packages)) {
      logger.error("Invalid configuration: packages must be an array");
      return { valid: [], skipped: [] };
    }

    // Allow empty configs - super-mcp can run without any MCPs configured
    if (packages.length === 0) {
      logger.info("No MCP servers configured - super-mcp running in minimal mode");
      return { valid: [], skipped: [] };
    }

    const seenIds = new Set<string>();
    
    for (const pkg of packages) {
      // Validate id first - we need it for error messages and duplicate detection
      if (!pkg.id || typeof pkg.id !== "string") {
        const unknownId = `unknown-${skipped.length}`;
        const reason = "id is required and must be a non-empty string";
        logger.warn(`Skipping invalid package: ${reason}`, { package_id: unknownId });
        skipped.push({ id: unknownId, reason });
        continue;
      }

      const pkgId = pkg.id;

      // Check for duplicates (batch-only check, not in validateSinglePackage)
      if (seenIds.has(pkgId)) {
        const reason = `Duplicate package ID: ${pkgId}`;
        logger.warn(`Skipping invalid package: ${reason}`, { package_id: pkgId });
        skipped.push({ id: pkgId, reason });
        continue;
      }
      seenIds.add(pkgId);

      // Use shared validation helper for remaining field checks
      const fieldError = PackageRegistry.validatePackageFields(pkg);
      if (fieldError) {
        logger.warn(safeDiagnostics ? "Skipping invalid package: invalid field" : `Skipping invalid package: ${fieldError}`, { package_id: pkgId });
        skipped.push({ id: pkgId, reason: fieldError });
        continue;
      }

      // Package passed all validation
      valid.push(pkg);
    }

    return { valid, skipped };
  }

  /**
   * Validates package fields (excluding id, which must be checked separately for batch duplicate detection).
   * This is the shared validation logic used by both validateConfig() and validateSinglePackage().
   * Returns null if valid, or the error reason if invalid.
   * 
   * NOTE: If modifying these rules, also update the JSDoc on validateConfig() above.
   */
  private static validatePackageFields(pkg: PackageConfig): string | null {
    if (!pkg.name || typeof pkg.name !== "string") {
      return "name is required and must be a non-empty string";
    }
    if (pkg.transport !== "stdio" && pkg.transport !== "http") {
      return `transport must be "stdio" or "http", got "${pkg.transport}"`;
    }
    if (pkg.transport === "stdio" && (!pkg.command || typeof pkg.command !== "string")) {
      return "command is required and must be a non-empty string for stdio transport";
    }
    if (pkg.transport === "http") {
      if (!pkg.base_url || typeof pkg.base_url !== "string") {
        return "base_url is required and must be a non-empty string for http transport";
      }
      try {
        new URL(pkg.base_url);
      } catch {
        return "base_url must be a valid URL";
      }
    }
    if (pkg.visibility && pkg.visibility !== "default" && pkg.visibility !== "hidden") {
      return `visibility must be "default" or "hidden", got "${pkg.visibility}"`;
    }
    return null;
  }
  
  /**
   * Validates a single package configuration.
   * Used by restartPackage to validate re-normalized packages.
   * Returns null if valid, or the error reason if invalid.
   */
  private static validateSinglePackage(pkg: PackageConfig): string | null {
    // Check id separately (not in shared helper since batch validation needs different handling)
    if (!pkg.id || typeof pkg.id !== "string") {
      return "id is required and must be a non-empty string";
    }
    // Use shared validation for remaining fields
    return PackageRegistry.validatePackageFields(pkg);
  }

  private static checkForPlaceholders(packages: PackageConfig[]): void {
    const placeholders = ["YOUR_CLIENT_ID", "YOUR_SECRET", "YOUR_TOKEN"];
    
    for (const pkg of packages) {
      const configStr = JSON.stringify(pkg);
      for (const placeholder of placeholders) {
        if (configStr.includes(placeholder)) {
          logger.warn(`Package ${pkg.id} contains placeholder value: ${placeholder}`, {
            package_id: pkg.id,
          });
          // Mark this package as unavailable
          // This could be handled by adding a status field to the package
        }
      }
    }
  }

  getPackages(options: { safe_only?: boolean } = {}): PackageConfig[] {
    let packages = [...this.packages];

    if (options.safe_only) {
      // Filter out packages that might be unsafe or have placeholder values
      packages = packages.filter(pkg => {
        const configStr = JSON.stringify(pkg);
        const hasPlaceholders = ["YOUR_CLIENT_ID", "YOUR_SECRET", "YOUR_TOKEN"]
          .some(placeholder => configStr.includes(placeholder));
        return !hasPlaceholders;
      });
    }

    return packages;
  }

  isPackageHomed(packageId: string): boolean {
    return Object.hasOwn(this.config.packageHomes ?? {}, packageId);
  }

  setupBlockReason(packageId: string): SetupIncompleteReason | undefined {
    const pkg = this.getPackage(packageId);
    const setupStatus = pkg?.setupStatus;
    if (pkg?.cloudPlacement && !this.isPackageHomed(packageId) &&
        (process.env.REBEL_SURFACE !== "cloud" || pkg.cloudLaunchBlocked)) return "cloud_reprovision_required";
    return setupStatus?.state === "blocked" && !this.isPackageHomed(packageId)
      ? setupStatus.reason
      : undefined;
  }

  getPackage(packageId: string): PackageConfig | undefined {
    return this.packages.find(pkg => pkg.id === packageId);
  }

  /**
   * Resolve a bare package alias (e.g. "GoogleWorkspace", "Slack", "HubSpot",
   * "Microsoft365Mail") to its concrete multi-instance package ids.
   *
   * Multi-instance packages always have ids of the form `${BaseName}-${slug}`.
   * If a single-instance package with the exact id exists, that match wins and
   * is returned alone. Otherwise we collect every package whose id starts with
   * `${alias}-`.
   *
   * Used by the shared package resolver. The resolver picks the unique match
   * or surfaces an ambiguity result listing every candidate. The lookup is
   * case-insensitive.
   */
  findPackagesByAlias(alias: string): PackageConfig[] {
    if (!alias) return [];

    const aliasLower = alias.toLowerCase();
    const exactMatch = this.packages.find(pkg => pkg.id.toLowerCase() === aliasLower);
    if (exactMatch) {
      return [exactMatch];
    }

    const prefix = `${aliasLower}-`;
    return this.packages.filter(pkg => pkg.id.toLowerCase().startsWith(prefix));
  }

  getSkippedPackages(): SkippedPackage[] {
    return [...this.skippedPackages];
  }

  /** Ids the person switched off; filtered out of the registry at load. */
  getDisabledPackageIds(): string[] {
    return [...(this.config.disabledServers ?? [])];
  }

  async evictClient(
    packageId: string,
    reason: "unhealthy" | "explicit" | "restart" | "idle" | "shutdown" = "explicit",
  ): Promise<void> {
    if (this.terminal) return;
    await this.runPackageBarrier(packageId, undefined, async () => {
      await this.waitForActiveLeases(packageId);
      if (this.terminal) return;

      const client = this.clients.get(packageId);
      if (!client || !this.removeClientIfCurrent(packageId, client)) return;
      if (reason === "unhealthy") {
        this.evictionCounts.set(
          packageId,
          (this.evictionCounts.get(packageId) ?? 0) + 1,
        );
      }
      try {
        await this.closeClientExactlyOnce(packageId, client, `eviction:${reason}`);
      } catch (error) {
        logger.warn("Failed to close evicted MCP client", {
          package_id: packageId,
          reason,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        if (!this.terminal) {
          this.lastActivity.delete(packageId);
          this.emitLifecycle({ type: "client_evicted", packageId, reason });
        }
      }
    });
  }

  /**
   * Runs `work` as this package's eviction: after any earlier one, and with
   * `acquireLease()` holding new calls until it settles, so no call is handed a
   * client that is being closed. Returns `terminalValue` once the registry closes.
   */
  private runPackageBarrier<T>(packageId: string, terminalValue: T, work: () => Promise<T>): Promise<T> {
    const previousEviction = this.evictionPromises.get(packageId);
    const run = (async () => {
      if (previousEviction) await previousEviction;
      if (this.terminal) return terminalValue;
      return work();
    })();
    const eviction: Promise<void> = run.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      if (this.evictionPromises.get(packageId) === eviction) {
        this.evictionPromises.delete(packageId);
      }
    });
    this.evictionPromises.set(packageId, eviction);
    return run;
  }

  /**
   * `forProbe` (FOX-11496, never with `forceReconnect`): a pending eviction, or an unhealthy client a call is
   * using, is answered `transient_failure` with a `ProbeBusyError` instead of being waited on or closed.
   */
  async connectForCatalog(
    packageId: string,
    options: { forceReconnect?: boolean; forProbe?: boolean; waiting?: ChildToolCallContext } = {},
  ): Promise<ConnectOutcome> {
    if (this.terminal) return this.terminalConnectOutcome(packageId);
    const config = this.getPackage(packageId);
    if (!config) {
      return {
        kind: "permanent_failure",
        failureClass: "invalid_configuration",
        error: new Error(`Package '${packageId}' not found in configuration`),
      };
    }
    const setupReason = this.setupBlockReason(packageId);
    if (setupReason) {
      return { kind: "setup_incomplete", reason: setupReason };
    }
    if (options.forceReconnect) {
      await this.tellWhileClosing(packageId, options.waiting, () => this.evictClient(packageId, "explicit"));
      if (this.terminal) return this.terminalConnectOutcome(packageId);
    }
    if (!this.clients.has(packageId) && !this.clientPromises.has(packageId)) {
      const installing = this.npxInstallGate(packageId, config, options.forceReconnect === true);
      if (installing) return installing;
    }

    try {
      if (options.forProbe && this.evictionPromises.has(packageId)) throw new ProbeBusyError(packageId);
      // A restart in progress keeps the retiring client: wait for it (FOX-9654).
      await this.tellWhileClosing(packageId, options.waiting, async () => {
        for (let barrier = this.evictionPromises.get(packageId); barrier; barrier = this.evictionPromises.get(packageId)) {
          await barrier;
        }
      });
      // Marked before the await, so a caller joining this connection clears it for good.
      // A client kept from an earlier discovery attempt keeps whatever mark it has.
      if (!this.clients.has(packageId) && !this.clientPromises.has(packageId)) {
        this.discoveryOnlyClients.add(packageId);
      }
      const client = await this.acquireClient(packageId, options.forProbe, options.waiting);
      const health = await client.healthCheck?.(options.waiting);
      if (this.terminal) return this.terminalConnectOutcome(packageId);
      if (health === "needs_auth") {
        const error = new Error(`Authentication required for MCP package '${packageId}'`);
        this.notifyAuthOutcome(packageId, "auth_required");
        return { kind: "auth_required", client, error };
      }
      if (health === "error") {
        logger.warn("Connector failed its health check", { package_id: packageId });
        return {
          kind: "transient_failure",
          failureClass: "transport_error",
          error: new Error(`${config.name ?? "This connection"} connected but isn't responding properly. Rebel will try loading the tools again. If it keeps happening, turn the connector off and back on in Settings → Connectors.`),
        };
      }
      return { kind: "connected", client };
    } catch (error) {
      if (error instanceof RegistryClosedError || this.terminal) {
        return this.terminalConnectOutcome(packageId);
      }
      if (error instanceof ProbeBusyError) return { kind: "transient_failure", failureClass: "unknown", error };
      if (!this.isPackageHomed(packageId) && isAuthConnectFailure(config, error)) {
        const client = this.clients.get(packageId);
        if (client) {
          this.notifyAuthOutcome(packageId, "auth_required");
          return { kind: "auth_required", client, error };
        }
      }
      if (isPermanentConnectFailure(error)) {
        return {
          kind: "permanent_failure",
          failureClass: classifyPermanentConnectFailure(error),
          error,
        };
      }
      return {
        kind: "transient_failure",
        failureClass: classifyTransientConnectFailure(error),
        error,
      };
    }
  }

  /**
   * Get a client for real use, which keeps it running after discovery. Waits
   * out a restart or eviction of the package first, so it never hands out the
   * retiring client (FOX-9654). `leaseHeld` is only for `callTool()`, which
   * already holds a lease: an eviction waits for that lease, so waiting for the
   * eviction there would deadlock. `waiting` is the call this lookup is for: if the health check has to
   * wait in the connector's queue, that call is told it waits.
   */
  async getClient(packageId: string, leaseHeld = false, waiting?: ChildToolCallContext): Promise<McpClient> {
    if (!leaseHeld) {
      for (let barrier = this.evictionPromises.get(packageId); barrier; barrier = this.evictionPromises.get(packageId)) {
        await barrier;
      }
    }
    this.discoveryOnlyClients.delete(packageId);
    return this.acquireClient(packageId, false, waiting);
  }

  /**
   * `forProbe`: an unhealthy client is removed only if it is still current, no eviction is pending and no lease is
   * bound to it, all read with no `await` before the removal; after any await the probe starts again from the top,
   * so every client it meets passes this check.
   */
  private async acquireClient(packageId: string, forProbe = false, waiting?: ChildToolCallContext): Promise<McpClient> {
    this.assertAdmissionOpen(packageId);
    const setupReason = this.setupBlockReason(packageId);
    if (setupReason) {
      throw new Error(
        `Package '${packageId}' setup is incomplete: ${setupReason}`,
      );
    }

    // Check if we already have a connected client
    let client = this.clients.get(packageId);
    if (client) {
      // For HTTP clients, check if they're actually connected
      if (client.healthCheck) {
        const health = await client.healthCheck(waiting);
        this.assertAdmissionOpen(packageId);
        if (health === "ok") {
          if (this.authRequiredPackages.has(packageId)) {
            this.notifyAuthOutcome(packageId, "authenticated");
          }
          // Update activity for stdio clients
          const config = this.getPackage(packageId);
          if (config?.transport === "stdio") {
            this.lastActivity.set(packageId, Date.now());
          }
          return client;
        }
        if (health === "needs_auth") {
          this.notifyAuthOutcome(packageId, "auth_required");
          return client;
        }
        // Client exists but not healthy: replace it. Only the caller that still finds this
        // very client current removes it, so two callers awaiting the same health check
        // count one eviction, and a late result never removes a replacement.
        if (this.clients.get(packageId) !== client) return this.acquireClient(packageId, forProbe, waiting);
        if (forProbe && (this.evictionPromises.has(packageId) || this.activeLeaseClients.get(packageId)?.get(client))) {
          throw new ProbeBusyError(packageId);
        }
        // FOX-11595: closing rejects every request still on the client, so one call's failed
        // health check would lose another call's answer. A client calls still hold is set
        // aside and closes when its last bound lease leaves (`unbindLeaseFromClient`). Who
        // owns it is settled before the event: a listener may shut the registry down.
        this.removeClientIfCurrent(packageId, client);
        let closing: Promise<void> | undefined;
        const boundLeases = this.activeLeaseClients.get(packageId)?.get(client) ?? 0;
        if (boundLeases > 0) {
          this.retiringClients.set(client, packageId);
          logger.info("Set aside an unhealthy MCP client until the calls holding it finish", {
            package_id: packageId,
            bound_leases: boundLeases,
          });
        } else {
          closing = this.closeClientExactlyOnce(packageId, client, "unhealthy");
        }
        // Stage 4b: counts as an eviction (unhealthy replacement, not user-initiated, not reap).
        this.evictionCounts.set(packageId, (this.evictionCounts.get(packageId) ?? 0) + 1);
        this.emitLifecycle({ type: "client_evicted", packageId, reason: "unhealthy" });
        if (closing) {
          try {
            await closing;
          } catch (error) {
            logger.warn("Failed to close unhealthy MCP client", {
              package_id: packageId,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        // Read the map again: another caller may have published a replacement meanwhile.
        return this.acquireClient(packageId, forProbe, waiting);
      } else {
        // Update activity for stdio clients
        const config = this.getPackage(packageId);
        if (config?.transport === "stdio") {
          this.lastActivity.set(packageId, Date.now());
        }
        return client;
      }
    }
    
    // Check if there's already a connection in progress
    let clientPromise = this.clientPromises.get(packageId);
    if (clientPromise) {
      logger.debug("Client creation already in progress, waiting", {
        package_id: packageId,
      });
      client = await clientPromise;
      this.assertAdmissionOpen(packageId);
      return client;
    }
    
    // Create new client
    const config = this.getPackage(packageId);
    if (!config) {
      const availablePackages = this.packages.map(p => p.id).join(", ");
      const errorMsg = `Package '${packageId}' not found in configuration.\n`;
      const helpMsg = `Available packages: ${availablePackages}\n\nTo use a package:\n  1. Ensure it's configured in super-mcp-config.json\n  2. Run 'list_tool_packages()' to see all available packages`;
      throw new Error(errorMsg + helpMsg);
    }

    logger.debug("Creating new client", {
      package_id: packageId,
      transport: config.transport,
    });

    // Create the client creation promise
    clientPromise = this.createAndConnectClientWithOneRetry(packageId, config);
    this.clientPromises.set(packageId, clientPromise);
    
    try {
      client = await clientPromise;
      this.ownConstructedClient(packageId, client);
      this.assertAdmissionOpen(packageId);
      this.clients.set(packageId, client);
      this.constructedClients.delete(client);
      this.emitLifecycle({ type: "client_created", packageId });
      // Stage 4b: increment per-package spawn counter exactly once per
      // successful `createAndConnectClient()` completion (initial create path).
      // The healthCheck-ok revive branch above does NOT increment — no new
      // client was created there.
      this.spawnCounts.set(packageId, (this.spawnCounts.get(packageId) ?? 0) + 1);
      // Update activity for stdio clients on initial connection
      if (config.transport === "stdio") {
        this.lastActivity.set(packageId, Date.now());
      }
      return client;
    } catch (error) {
      if (this.terminal) {
        throw error instanceof RegistryClosedError
          ? error
          : new RegistryClosedError(packageId);
      }
      if (this.isPackageHomed(packageId)) throw error;
      // Add helpful context to connection errors
      const errorMessage = error instanceof Error ? error.message : String(error);
      if (!errorMessage.includes("MCP") && !errorMessage.includes("diagnostic")) {
        // It's a raw error, enhance it
        let enhancedMessage = `Failed to connect to MCP package '${packageId}'.\n`;
        enhancedMessage += `Transport: ${config.transport}\n`;
        
        if (config.transport === "stdio") {
          enhancedMessage += `Command: ${connectorCommandLabel(config.command, config.cwd, config.env)}\n`;
        } else if (config.transport === "http") {
          enhancedMessage += `URL: ${connectorUrlLabel(config.base_url)}\n`;
        }
        
        enhancedMessage += `\nOriginal error: ${errorMessage}`;
        enhancedMessage += `\n\nTroubleshooting:`;
        enhancedMessage += `\n  1. Run 'health_check_all(detailed: true)' for diagnostics`;
        enhancedMessage += `\n  2. Check the package configuration`;
        enhancedMessage += `\n  3. Verify any required authentication`;
        
        const enhancedError = new Error(enhancedMessage, { cause: error });
        (enhancedError as any).originalError = error;
        throw enhancedError;
      }
      throw error;
    } finally {
      // Clean up the promise
      this.clientPromises.delete(packageId);
    }
  }
  
  /**
   * Stage 6: acquire an active-use lease on a package before `getClient`.
   * Pending forced evictions have priority; otherwise the count is incremented
   * synchronously before this async method returns. Re-entry is supported via
   * the counter (nested/concurrent calls each hold their own ref).
   */
  private async acquireLease(packageId: string): Promise<McpClient | undefined> {
    while (true) {
      this.assertAdmissionOpen(packageId);
      const eviction = this.evictionPromises.get(packageId);
      if (eviction) {
        await eviction;
        this.assertAdmissionOpen(packageId);
        continue;
      }
      this.activeLeases.set(packageId, (this.activeLeases.get(packageId) ?? 0) + 1);
      // Bind atomically with lease admission. `getClient()` health-probes this
      // cached client, and terminal close can discard that queued probe before
      // `getClient()` returns to the caller.
      const client = this.clients.get(packageId);
      if (client) {
        this.bindLeaseToClient(packageId, client);
      }
      return client;
    }
  }

  private waitForLeaseAccountingChange(packageId: string): Promise<void> {
    if ((this.activeLeases.get(packageId) ?? 0) === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const waiters = this.leaseDrainWaiters.get(packageId) ?? [];
      waiters.push(resolve);
      this.leaseDrainWaiters.set(packageId, waiters);
    });
  }

  private async waitForActiveLeases(packageId: string): Promise<void> {
    if ((this.activeLeases.get(packageId) ?? 0) === 0) return;
    this.closingBehindCalls.add(packageId);
    try {
      while ((this.activeLeases.get(packageId) ?? 0) > 0) {
        for (const watch of this.closingWatchers.get(packageId) ?? []) watch(true);
        await this.waitForLeaseAccountingChange(packageId);
      }
    } finally {
      this.closingBehindCalls.delete(packageId);
      for (const watch of this.closingWatchers.get(packageId) ?? []) watch(false);
    }
  }

  /**
   * Runs `wait`, which may hold a call until this package's client has closed, and that close first waits for the
   * package's running calls. While it does, the caller is told it waits for another request, as a queued call is.
   */
  async tellWhileClosing<T>(packageId: string, context: ChildToolCallContext | undefined, wait: () => Promise<T>): Promise<T> {
    if (!context?.onprogress) return wait();
    const told: ChildToolCallContext = { ...context, onprogress: risingProgress(context.onprogress) };
    const connector = { name: this.getPackage(packageId)?.name ?? '' };
    const queue = new RequestQueueProgress();
    let notice: ReturnType<RequestQueueProgress['track']> | undefined;
    const watch = (waiting: boolean) => {
      if (waiting && notice) queue.moved();
      else if (waiting) notice = queue.track(told, true, connector);
      else { notice?.admit(); notice = undefined; }
    };
    const watchers = this.closingWatchers.get(packageId) ?? new Set();
    this.closingWatchers.set(packageId, watchers.add(watch));
    if (this.closingBehindCalls.has(packageId)) watch(true);
    try {
      return await wait();
    } finally {
      watch(false);
      watchers.delete(watch);
      if (watchers.size === 0 && this.closingWatchers.get(packageId) === watchers) this.closingWatchers.delete(packageId);
    }
  }

  private waitForAnyActiveLeaseChange(): Promise<void> | null {
    const packageIds = Array.from(this.activeLeases.keys());
    if (packageIds.length === 0) return null;

    return new Promise<void>((resolve) => {
      let settled = false;
      const wake = (): void => {
        if (settled) return;
        settled = true;
        for (const packageId of packageIds) {
          const waiters = this.leaseDrainWaiters.get(packageId);
          if (!waiters) continue;
          const remaining = waiters.filter((waiter) => waiter !== wake);
          if (remaining.length > 0) {
            this.leaseDrainWaiters.set(packageId, remaining);
          } else {
            this.leaseDrainWaiters.delete(packageId);
          }
        }
        resolve();
      };

      for (const packageId of packageIds) {
        const waiters = this.leaseDrainWaiters.get(packageId) ?? [];
        waiters.push(wake);
        this.leaseDrainWaiters.set(packageId, waiters);
      }
    });
  }

  /**
   * The only way a client leaves `clients` by key (shutdown clears the whole map): only
   * while `expected` is still the current one, so a stale caller never removes a
   * replacement. Removing never closes; each caller keeps its own close duty.
   */
  private removeClientIfCurrent(packageId: string, expected: McpClient): boolean {
    if (this.clients.get(packageId) !== expected) return false;
    return this.clients.delete(packageId);
  }

  private bindLeaseToClient(packageId: string, client: McpClient): void {
    const clients = this.activeLeaseClients.get(packageId) ?? new Map<McpClient, number>();
    clients.set(client, (clients.get(client) ?? 0) + 1);
    this.activeLeaseClients.set(packageId, clients);
  }

  private unbindLeaseFromClient(packageId: string, client: McpClient): void {
    const clients = this.activeLeaseClients.get(packageId);
    if (!clients) return;
    const next = (clients.get(client) ?? 0) - 1;
    if (next <= 0) {
      clients.delete(client);
      if (this.retiringClients.delete(client)) {
        void this.closeClientExactlyOnce(packageId, client, "unhealthy_deferred").catch((error) => {
          logger.warn("Failed to close an unhealthy MCP client after its last call", {
            package_id: packageId,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      }
    } else {
      clients.set(client, next);
    }
    if (clients.size === 0) {
      this.activeLeaseClients.delete(packageId);
    }
  }

  private moveLeaseToClient(
    packageId: string,
    currentClient: McpClient | undefined,
    nextClient: McpClient,
  ): McpClient {
    if (currentClient === nextClient) return nextClient;
    if (currentClient) {
      this.unbindLeaseFromClient(packageId, currentClient);
    }
    this.bindLeaseToClient(packageId, nextClient);
    return nextClient;
  }

  /**
   * Stage 6: release an active-use lease. Deletes the entry once the count
   * drops to zero so a never-leased package stays absent from the map.
   */
  private releaseLease(packageId: string): void {
    const next = (this.activeLeases.get(packageId) ?? 0) - 1;
    if (next <= 0) {
      this.activeLeases.delete(packageId);
    } else {
      this.activeLeases.set(packageId, next);
    }
    const waiters = this.leaseDrainWaiters.get(packageId) ?? [];
    this.leaseDrainWaiters.delete(packageId);
    for (const resolve of waiters) resolve();
  }

  /**
   * Stage 6: liveness-gated tool dispatch.
   *
   * Brackets `getClient` + `callTool` under an active-use lease so the idle
   * reaper cannot close the client mid-flight (Part A). Between the health
   * probe in `getClient` and the actual dispatch we re-check transport
   * liveness (Part B): if a stdio transport has closed BEFORE any bytes were
   * sent for this call (`isTransportClosed()` true), we delete + re-establish
   * a fresh client — safe, because no request reached the wire.
   *
   * CRITICAL safety invariant: a transport that closes MID-call (bytes already
   * sent, side effect possibly applied) is NEVER auto-retried. The re-establish
   * happens ONLY when `isTransportClosed()` is true before `client.callTool` is
   * invoked. An in-flight close propagates unchanged; only a home's session
   * 404 is retried once, because the home refused it before dispatch.
   *
   * FOX-11496: a call leased just before a restart closed its client is never
   * sent (`NeverSentError`). It runs once more, whatever the tool's hints (the
   * owner's decision: the replay is the first time the action can run), only
   * after the failed attempt has released its lease: a forced refresh's
   * eviction waits for that lease, and a new lease waits for the eviction.
   * A second `NeverSentError` and every other error propagate unchanged.
  */
  async callTool(packageId: string, toolId: string, args: any, context: ToolDispatchContext): Promise<any> {
    // Runtime compatibility for existing embedders; typed callers must select a mode.
    context ??= { kind: "standalone" };
    // Every step below (finding a healthy client, then the call, then a replay) tells the caller if it waits
    // in the connector's queue; one rising sequence keeps their progress numbers in order.
    if (context.onprogress) context = { ...context, onprogress: risingProgress(context.onprogress) };
    try {
      return await this.callToolOnce(packageId, toolId, args, context);
    } catch (error) {
      if (!(error instanceof NeverSentError)) throw error;
      logger.info("Replaying a call that was never sent because its connector restarted", { package_id: packageId, tool_id: toolId });
      return await this.callToolOnce(packageId, toolId, args, context);
    }
  }

  private async callToolOnce(packageId: string, toolId: string, args: any, context: ToolDispatchContext): Promise<any> {
    assertDispatchActive(context);
    let leaseClient = await this.tellWhileClosing(packageId, childCallContext(context), () => this.acquireLease(packageId));
    // Finding a healthy client may wait in the connector's queue behind other calls: the caller is told so.
    const acquire = () => this.getClient(packageId, true, childCallContext(context));
    try {
      let client = await acquire();
      leaseClient = this.moveLeaseToClient(packageId, leaseClient, client);
      // Pre-send liveness re-check: the lease blocks the reaper, but the client
      // could already have a dead transport (e.g. closed between a prior reap
      // sweep and this call, or never spawned). Re-establishing here is safe
      // because no bytes have gone out for THIS call yet.
      if (client instanceof StdioMcpClient && client.isTransportClosed()) {
        logger.debug("Stdio transport closed before send; re-establishing", {
          package_id: packageId,
          tool_id: toolId,
        });
        // Another caller may already have published a replacement: leave that in place, and
        // count only a removal this caller made (adopting that replacement re-establishes nothing).
        if (this.removeClientIfCurrent(packageId, client)) {
          this.reestablishCounts.set(packageId, (this.reestablishCounts.get(packageId) ?? 0) + 1);
        }
        client = await acquire();
        leaseClient = this.moveLeaseToClient(packageId, leaseClient, client);
      }
      const dispatch = async () => {
        assertDispatchActive(context);
        const dispatchedOn = client;
        try {
          if (dispatchedOn instanceof PackageHomeClient) return await dispatchedOn.callToolFromOrigin(toolId, args, context);
          const config = this.getPackage(packageId)!;
          const prepared = await preflightLocalTool(dispatchedOn, config, toolId, args, context);
          if (config.catalogId === BROWSER_WINDOW_PREFERENCE.catalogId) {
            prepared.context.getBrowserWindowChoice = () => this.getPackage(packageId)?.env?.[BROWSER_WINDOW_PREFERENCE.envKey];
          }
          return await dispatchedOn.callTool(toolId, prepared.args, prepared.context);
        } catch (error) {
          // The SDK rejects a request on a closed client with exactly this, before writing anything.
          // Only a client a restart or an unhealthy set-aside has already taken out of the map
          // counts; a current one is not this race.
          if (error instanceof Error && error.constructor === Error && error.message === "Not connected" &&
              this.clients.get(packageId) !== dispatchedOn) {
            throw new NeverSentError(this.getPackage(packageId)?.name ?? packageId, { cause: error });
          }
          throw error;
        }
      };
      try {
        return await dispatch();
      } catch (error) {
        // A home session 404 is returned before dispatch, so one replay is safe.
        if (!(client instanceof PackageHomeClient && error instanceof StreamableHTTPError && error.code === 404)) throw error;
        logger.info("Replaying a call the cloud refused because its session was gone", { package_id: packageId, tool_id: toolId });
        client = await acquire();
        leaseClient = this.moveLeaseToClient(packageId, leaseClient, client);
        return await dispatch();
      }
    } finally {
      if (leaseClient) {
        this.unbindLeaseFromClient(packageId, leaseClient);
      }
      this.releaseLease(packageId);
    }
  }

  /**
   * Notify that a package was actively used (e.g., after a tool call).
   * Resets the idle timer for the given package.
   */
  notifyActivity(packageId: string): void {
    if (this.terminal) return;
    this.lastActivity.set(packageId, Date.now());
  }

  /**
   * Start the idle reaper that periodically closes idle stdio clients.
   * Reads SUPER_MCP_IDLE_TIMEOUT_MS from environment (default: 300000ms = 5 minutes).
   * A value of 0 disables periodic idle reaping (discovery still stops the clients it
   * alone started). Idempotent — safe to call multiple times.
   */
  startIdleReaper(): void {
    if (this.terminal) return;
    // Already running — no-op
    if (this.reaperInterval) {
      return;
    }

    const envTimeout = process.env.SUPER_MCP_IDLE_TIMEOUT_MS;
    if (envTimeout !== undefined) {
      const parsed = parseInt(envTimeout, 10);
      if (isNaN(parsed) || parsed < 0) {
        logger.warn("Invalid SUPER_MCP_IDLE_TIMEOUT_MS value, using default", {
          value: envTimeout,
          default_ms: this.reaperTimeoutMs,
        });
      } else if (parsed === 0) {
        logger.info("Idle reaper disabled (SUPER_MCP_IDLE_TIMEOUT_MS=0)");
        return;
      } else {
        this.reaperTimeoutMs = parsed;
      }
    }

    this.reaperInterval = setInterval(() => this.sweepIdleClients(), 60_000);
    this.reaperInterval.unref();

    logger.info("Idle reaper started", {
      timeout_ms: this.reaperTimeoutMs,
      sweep_interval_ms: 60_000,
    });
  }

  /**
   * Stop the idle reaper interval.
   */
  stopIdleReaper(): void {
    if (this.reaperInterval) {
      clearInterval(this.reaperInterval);
      this.reaperInterval = null;
    }
  }

  /**
   * Sweep all connected clients and close those that have been idle beyond the timeout.
   * Only targets stdio clients — HTTP clients are stateless and don't hold child processes.
   */
  private sweepIdleClients(): void {
    if (this.terminal) return;
    const now = Date.now();
    const reaped: string[] = [];

    for (const [packageId, client] of this.clients.entries()) {
      const lastActive = this.lastActivity.get(packageId) ?? 0;
      if (now - lastActive < this.reaperTimeoutMs) continue;
      if (this.reapIfUnused(packageId, client, "idle_reap")) reaped.push(packageId);
    }

    if (reaped.length > 0) {
      logger.info("Reaped idle stdio MCP clients", {
        count: reaped.length,
        reaped,
      });
    }
  }

  /**
   * Stop a stdio server that catalog discovery started, once its tools are
   * listed, unless something else has asked for it since. Without this every
   * server stays up for the idle timeout after each router start.
   */
  async releaseAfterDiscovery(packageId: string): Promise<void> {
    if (this.terminal || !this.discoveryOnlyClients.delete(packageId)) return;
    const client = this.clients.get(packageId);
    if (client) await this.reapIfUnused(packageId, client, "discovery_done");
  }

  /**
   * Close a stdio client now if nothing is using it. Returns the close (truthy)
   * when it reaped, or null when the client must stay.
   */
  private reapIfUnused(
    packageId: string,
    client: McpClient,
    closeReason: "idle_reap" | "discovery_done",
  ): Promise<void> | null {
    // Skip if a connection is in progress for this package
    if (this.clientPromises.has(packageId)) {
      logger.debug("Skipping reap: connection in progress", { package_id: packageId });
      return null;
    }

    // Only reap stdio clients (HTTP clients are stateless, no child process)
    const config = this.getPackage(packageId);
    if (!config || config.transport !== "stdio" || this.isPackageHomed(packageId)) {
      return null;
    }

    // Skip if the client has in-flight or queued requests
    if (client.hasPendingRequests?.()) {
      logger.debug("Skipping reap: pending requests", { package_id: packageId });
      return null;
    }

    // Stage 6: skip if an active-use lease is held — a client mid-`callTool`
    // must never be reaped (closing it would reject the in-flight request
    // with -32000). The lease is the lock that `hasPendingRequests` (a racy
    // TOCTOU snapshot) is not.
    if ((this.activeLeases.get(packageId) ?? 0) > 0) {
      logger.debug("Skipping reap: active lease", { package_id: packageId });
      return null;
    }

    // A server holding live state (e.g. an open browser) runs until the
    // host stops, when it is stopped cleanly.
    if (client.holdsLiveState?.()) {
      logger.debug("Skipping reap: holds live state", { package_id: packageId });
      return null;
    }

    // Detach synchronously, after the checks, so no caller can pick it up mid-close.
    if (!this.removeClientIfCurrent(packageId, client)) return null;
    this.lastActivity.delete(packageId);
    this.emitLifecycle({ type: "client_evicted", packageId, reason: "idle" });
    // Stage 4b: count this closure (reap_count in /stats).
    this.reapCounts.set(packageId, (this.reapCounts.get(packageId) ?? 0) + 1);
    return this.closeClientExactlyOnce(packageId, client, closeReason).catch((error) => {
      logger.warn("Error closing idle client during reap", {
        package_id: packageId,
        reason: closeReason,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  private async configForNextSpawn(packageId: string, config: PackageConfig): Promise<PackageConfig> {
    if (config.transport === "stdio" && this.configPaths) {
      // Deliberate exception to "never spawn with stale env": if the refresh
      // fails (a config file is unreadable or malformed), it returns
      // {status:"failed"} and the next spawn uses the cached config, as
      // startup would have; the failure is logged. Failing closed here would
      // stop every connector over one hand-edited config file.
      await this.refreshPackageEnvFromConfigFiles(this.configPaths);
      this.assertAdmissionOpen(packageId);
      const refreshed = this.getPackage(packageId);
      if (!refreshed) throw new Error(`Package '${packageId}' is no longer configured`);
      return refreshed;
    }
    return config;
  }

  private async createAndConnectClientWithOneRetry(
    packageId: string,
    config: PackageConfig,
  ): Promise<McpClient> {
    // Watcher delivery is debounced. Refresh at spawn admission as well so a
    // reap/crash/restart immediately after persistence cannot reuse stale env.
    // getClient owns clientPromises throughout this await, so concurrent callers
    // still share one spawn. An already connecting/live child stays untouched.
    if (this.configPaths && config.transport === "stdio") {
      config = await this.configForNextSpawn(packageId, config);
    }
    let firstClient: McpClient | undefined;
    try {
      const outcome = await this.createAndConnectClient(
        packageId,
        config,
        (client) => {
          firstClient = client;
          this.ownConstructedClient(packageId, client);
        },
      );
      const connectedClient = clientFromConnectOutcome(outcome);
      if (connectedClient) return connectedClient;
      throw errorFromConnectOutcome(outcome);
    } catch (firstError) {
      if (firstClient) {
        await this.closeAfterFailure(
          packageId,
          firstClient,
          "connect_attempt_1",
          "Failed to close MCP client after failed connect",
          { attempt: 1 },
        );
      }

      if (this.terminal) {
        logger.warn("MCP client connect failed; retry suppressed during registry shutdown", {
          package_id: packageId,
          attempt: 1,
          error: oauthErrorLogText(firstError, firstError instanceof Error ? firstError.message : String(firstError)),
        });
      }
      this.assertAdmissionOpen(packageId);

      if (this.isPackageHomed(packageId)) throw firstError;
      if (isPermanentConnectFailure(firstError)) {
        this.connectRetrySkippedPermanentCounts.set(
          packageId,
          (this.connectRetrySkippedPermanentCounts.get(packageId) ?? 0) + 1,
        );
        logger.warn("MCP client connect retry skipped for permanent failure", {
          package_id: packageId,
          attempt: 1,
          error: oauthErrorLogText(firstError, firstError instanceof Error ? firstError.message : String(firstError)),
        });
        throw firstError;
      }

      this.connectRetryCounts.set(
        packageId,
        (this.connectRetryCounts.get(packageId) ?? 0) + 1,
      );
      logger.warn("MCP client connect failed; retrying once", {
        package_id: packageId,
        attempt: 1,
        error: oauthErrorLogText(firstError, firstError instanceof Error ? firstError.message : String(firstError)),
      });

      let secondClient: McpClient | undefined;
      try {
        if (this.configPaths && config.transport === "stdio") {
          config = await this.configForNextSpawn(packageId, config);
        }
        const outcome = await this.createAndConnectClient(
          packageId,
          config,
          (client) => {
            secondClient = client;
            this.ownConstructedClient(packageId, client);
          },
        );
        const client = clientFromConnectOutcome(outcome);
        if (!client) throw errorFromConnectOutcome(outcome);
        this.assertAdmissionOpen(packageId);
        this.connectRetryRecoveredCounts.set(
          packageId,
          (this.connectRetryRecoveredCounts.get(packageId) ?? 0) + 1,
        );
        return client;
      } catch (secondError) {
        if (secondClient) {
          await this.closeAfterFailure(
            packageId,
            secondClient,
            "connect_attempt_2",
            "Failed to close MCP client after failed retry",
            { attempt: 2 },
          );
        }
        this.assertAdmissionOpen(packageId);
        this.connectRetryFailedCounts.set(
          packageId,
          (this.connectRetryFailedCounts.get(packageId) ?? 0) + 1,
        );
        preserveFirstAttemptDiagnostics(firstError, secondError, packageId);
        throw secondError;
      }
    }
  }

  private async createAndConnectClient(
    packageId: string,
    config: PackageConfig,
    onClientCreated?: (client: McpClient) => void,
  ): Promise<ConnectOutcome> {
    this.assertAdmissionOpen(packageId);
    const setupReason = this.setupBlockReason(packageId);
    if (setupReason) {
      return { kind: "setup_incomplete", reason: setupReason };
    }

    // A tool call may get here before discovery has installed the program: it waits for the install (shared with
    // discovery's), which has its own budget, and the connect time limit starts after it.
    const npxTarget = this.npxInstallTargetFor(config);
    if (npxTarget) {
      try {
        await this.npxInstalls.ensure(npxTarget);
      } catch (error) {
        return { kind: "permanent_failure", failureClass: "install_failed", error };
      }
      this.assertAdmissionOpen(packageId);
    }

    const home = this.config.packageHomes?.[packageId];
    let client: McpClient;
    
    if (this.isPackageHomed(packageId)) {
      client = new PackageHomeClient(config, home!);
    } else if (config.transport === "stdio") {
      const preferInstalled = npxTarget !== null && this.npxInstalls.canPreferInstalled(npxTarget);
      client = new StdioMcpClient(packageId, config, { preferInstalled });
    } else {
      // Ambient-port coherence (REBEL-7F9 Stage 2c, recall#1 F9): pass the
      // persisted DCR client's callback port through instead of defaulting
      // blind to 5173. Inert today (ambient clients run refresh-only OAuth,
      // which carries no redirect_uri), but the non-5173 saved-registration
      // population grows with the candidate-sequence port ordering, so the
      // ambient default must not diverge from what was actually registered.
      let oauthPort: number | undefined;
      if (config.oauth) {
        oauthPort = await SimpleOAuthProvider.getSavedClientPort(packageId);
        this.assertAdmissionOpen(packageId);
      }
      client = new HttpMcpClient(packageId, config, oauthPort ? { oauthPort } : undefined);
    }
    this.ownConstructedClient(packageId, client);
    onClientCreated?.(client);

    try {
      const timeoutMs = registryConnectTimeoutMs();
      let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
      let timedOut = false;
      const generation = config.cloudLaunchGeneration;
      if (typeof generation === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(generation)) {
        this.connectAttemptGenerations.set(packageId, generation);
      }
      const connectPromise = client.connect();
      connectPromise.then(
        async () => {
          if (!timedOut) return;
          await this.closeAfterFailure(
            packageId,
            client,
            "late_connect_completion",
            "Failed to close MCP client after late connect completion",
          );
        },
        () => undefined,
      );
      const timeoutPromise = new Promise<never>((_, reject) => {
        timeoutHandle = setTimeout(() => {
          timedOut = true;
          const error = connectTimeoutError(packageId, timeoutMs);
          reject(client instanceof PackageHomeClient ? client.unreachableError(error) : error);
        }, timeoutMs);
      });
      try {
        await Promise.race([connectPromise, timeoutPromise]);
      } finally {
        if (timeoutHandle) clearTimeout(timeoutHandle);
      }
    } catch (error) {
      if (this.terminal) {
        await this.closeAfterFailure(
          packageId,
          client,
          "terminal_connect",
          "Failed to close MCP client during registry shutdown",
        );
        throw new RegistryClosedError(packageId);
      }
      // Preserve the current caller-visible auth behavior while returning a
      // typed outcome for the Stage 4 catalog writer.
      if (!this.isPackageHomed(packageId) && isAuthConnectFailure(config, error)) {
        logger.info("Package requires authentication", {
          package_id: packageId,
          message: `Use 'authenticate(package_id: "${packageId}")' to sign in`,
          oauth_enabled: config.oauth === true,
        });
        this.notifyAuthOutcome(packageId, "auth_required");
        return { kind: "auth_required", client, error };
      }

      await this.closeAfterFailure(
        packageId,
        client,
        "connect_failure",
        "Failed to close MCP client after connect failure",
      );

      if (isPermanentConnectFailure(error)) {
        return {
          kind: "permanent_failure",
          failureClass: classifyPermanentConnectFailure(error),
          error,
        };
      }
      return {
        kind: "transient_failure",
        failureClass: classifyTransientConnectFailure(error),
        error,
      };
    }

    if (this.terminal) {
      await this.closeAfterFailure(
        packageId,
        client,
        "terminal_connect",
        "Failed to close MCP client during registry shutdown",
      );
      throw new RegistryClosedError(packageId);
    }
    if (!isDeepStrictEqual(home, this.config.packageHomes?.[packageId])) {
      await this.closeAfterFailure(packageId, client, "home_changed", "Failed to close MCP client after package home change");
      return { kind: "transient_failure", failureClass: "transport_error", error: new Error("Package home changed during connection") };
    }
    return { kind: "connected", client };
  }

  /**
   * Normalize a single server entry from raw config to PackageConfig.
   * Used by restartPackage to re-expand environment variables.
   */
  private normalizeServerEntry(id: string, serverConfig: StandardServerConfig | ExtendedServerConfig): PackageConfig {
    const extConfig = serverConfig as ExtendedServerConfig;
    
    let transport: "stdio" | "http" = "stdio";
    let transportType: "sse" | "http" | undefined;
    let baseUrl: string | undefined;
    
    if (extConfig.type === "sse" || extConfig.type === "http" || extConfig.url) {
      transport = "http";
      baseUrl = extConfig.url;
      transportType = extConfig.type === "sse" ? "sse" : "http";
    }
    
    return {
      id,
      name: extConfig.name || id,
      description: extConfig.description,
      transport,
      transportType,
      command: extConfig.command,
      args: extConfig.args,
      env: expandEnvironmentVariables(extConfig.env, id),
      cwd: extConfig.cwd,
      base_url: baseUrl,
      auth: extConfig.auth,
      extra_headers: extConfig.headers,
      visibility: extConfig.visibility || "default",
      oauth: extConfig.oauth,
      oauthClientId: extConfig.oauthClientId,
      oauthClientSecret: extConfig.oauthClientSecret,
      catalogId: extConfig.catalogId,
      setupStatus: extConfig.setupStatus,
      cloudLaunchGeneration: extConfig.cloudLaunchGeneration,
      ...(extConfig.cloudRuntime?.runOn === "cloud" && {
        cloudPlacement: true,
        ...(extConfig.cloudLaunchBlocked === true && { cloudLaunchBlocked: true }),
      }),
      timeout: extConfig.timeout,
    };
  }

  /**
   * Restart a package to pick up credential or configuration changes.
   * Runs as the package's eviction: calls arriving meanwhile wait for it and then
   * reconnect with the fresh configuration. Re-expands environment variables from raw config.
   */
  async restartPackage(packageId: string, options?: { drain: boolean }): Promise<{ success: boolean; message: string }> {
    if (this.terminal) {
      return this.terminalRestartResult(packageId);
    }
    logger.info("Restarting package", { package_id: packageId });

    if (!this.packages.some(p => p.id === packageId)) {
      return { success: false, message: `Package '${packageId}' not found in configuration` };
    }
    return this.runPackageBarrier(
      packageId,
      this.terminalRestartResult(packageId),
      async () => {
        if (options?.drain) await this.waitForActiveLeases(packageId);
        if (this.terminal) return this.terminalRestartResult(packageId);
        return this.restartPackageNow(packageId, options?.drain === true);
      },
    );
  }

  private async restartPackageNow(packageId: string, configAlreadyApplied: boolean): Promise<{ success: boolean; message: string }> {
    // Wait for any pending connection to complete first (race condition handling)
    const pendingPromise = this.clientPromises.get(packageId);
    if (pendingPromise) {
      logger.debug("Waiting for pending connection before restart", { package_id: packageId });
      try {
        const pendingClient = await pendingPromise;
        await this.closeClientExactlyOnce(packageId, pendingClient, "restart_pending");
      } catch (error) {
        if (!this.terminal) {
          logger.debug("Pending connection did not survive package restart", {
            package_id: packageId,
            error: oauthErrorLogText(error, error instanceof Error ? error.message : String(error)),
          });
        }
        // Ignore errors - connection may have failed
      }
      if (this.terminal) {
        return this.terminalRestartResult(packageId);
      }
      this.clientPromises.delete(packageId);
    }

    // Close existing client if any. It leaves the map first, so nothing arriving picks
    // it up. A forced restart closes it at once, so calls already sent on it can be
    // interrupted (unchanged by FOX-11595, which sets an unhealthy client aside instead);
    // one that holds it but was not yet sent fails as NeverSentError (see callTool).
    const client = this.clients.get(packageId);
    if (client && this.removeClientIfCurrent(packageId, client)) {
      try {
        await this.closeClientExactlyOnce(packageId, client, "restart");
        logger.debug("Closed existing client", { package_id: packageId });
      } catch (error) {
        logger.warn("Error closing client during restart", {
          package_id: packageId,
          error: error instanceof Error ? error.message : String(error)
        });
      }
      if (this.terminal) {
        return this.terminalRestartResult(packageId);
      }
      this.emitLifecycle({ type: "client_evicted", packageId, reason: "restart" });
    }

    this.lastActivity.delete(packageId);

    const pkgIndex = this.packages.findIndex(p => p.id === packageId);
    if (pkgIndex < 0) {
      return { success: false, message: `Package '${packageId}' not found in configuration` };
    }

    // Re-normalize from raw config to pick up env var changes
    const serverConfig = configAlreadyApplied ? undefined : this.config.mcpServers?.[packageId];
    if (serverConfig) {
      const freshPkg = this.normalizeServerEntry(packageId, serverConfig);
      
      // Validate the fresh package before accepting it
      const validationError = PackageRegistry.validateSinglePackage(freshPkg);
      if (validationError) {
        // Remove the invalid package from the list
        this.packages.splice(pkgIndex, 1);
        logger.warn("Package became invalid after restart - removed from registry", {
          package_id: packageId,
          reason: validationError
        });
        return {
          success: false,
          message: `Package '${packageId}' is now invalid: ${validationError}. It has been removed from the registry.`
        };
      }
      
      this.packages[pkgIndex] = freshPkg;
      logger.info("Package config refreshed from raw config", { package_id: packageId });
    } else if (!configAlreadyApplied) {
      logger.debug("No raw config found, keeping existing package config", { package_id: packageId });
    }
    
    return {
      success: true,
      message: `Package '${packageId}' restarted. Next tool call will reconnect with fresh configuration.`
    };
  }

  closeAll(): Promise<void> {
    if (this.closeBarrier) return this.closeBarrier;

    this.terminal = true;
    this.stopIdleReaper();

    logger.info("Closing all clients", {
      client_count: this.clients.size,
      connecting_count: this.clientPromises.size,
      constructed_count: this.constructedClients.size,
    });

    let resolveBarrier!: () => void;
    let rejectBarrier!: (error: unknown) => void;
    const barrier = new Promise<void>((resolve, reject) => {
      resolveBarrier = resolve;
      rejectBarrier = reject;
    });
    this.closeBarrier = barrier;
    void this.drainTerminalOwnership().then(resolveBarrier, rejectBarrier);
    return barrier;
  }

  /**
   * Return lightweight per-package lifecycle + activity stats.
   *
   * Stage 4b of `docs/plans/260423_secondary_process_cpu_observability.md`.
   *
   * Iterates `this.packages` (not `this.clients`) so known-but-uncreated
   * packages are included with `connected: false, pid: null, spawn_count: 0`.
   * Emitted by GET /stats; Rebel's perf diagnostic polls and caches this
   * via `SuperMcpHttpManager.fetchStats()`.
   *
   * Pure data read — no I/O, no blocking. Safe to call on every diagnostic
   * tick. Per-child CPU/RSS is NOT reported here (plan §Stage 4b: Node's
   * `process.resourceUsage()` is self-only and cannot query children).
   */
  getChildStats(catalog?: ChildCatalogStatsView): ChildStatsEntry[] {
    const now = Date.now();
    const retiringCounts = new Map<string, number>();
    for (const packageId of this.retiringClients.values()) {
      retiringCounts.set(packageId, (retiringCounts.get(packageId) ?? 0) + 1);
    }
    return this.packages.map((pkg) => {
      const client = this.clients.get(pkg.id);
      const lastActivity = this.lastActivity.get(pkg.id) ?? null;
      const catalogDiagnostics = catalog?.getPackageDiagnostics(pkg.id);
      const connectAttemptGeneration = this.connectAttemptGenerations.get(pkg.id);

      // Best-effort PID extraction without narrowing the `McpClient`
      // interface. Only `StdioMcpClient` has `transport.pid` (available after
      // connect); HTTP clients have no subprocess to attribute.
      let pid: number | null = null;
      if (client && pkg.transport === 'stdio') {
        const maybePid = (client as unknown as { transport?: { pid?: unknown } })?.transport?.pid;
        pid = typeof maybePid === 'number' ? maybePid : null;
      }

      return {
        package_id: pkg.id,
        refresh_refused_count: getRefreshRefusalCount(pkg.id),
        transport: pkg.transport,
        pid,
        connected: Boolean(client),
        idle_ms: lastActivity != null ? Math.max(0, now - lastActivity) : null,
        last_activity_at: lastActivity,
        // Stage 4b S2 refinement: strict `=== true` guards against a
        // malformed client implementation returning a non-boolean truthy
        // value. The reap-path truthiness guard in `sweepIdleClients()`
        // is intentionally left alone — its semantics ("skip if any
        // pending") match the existing reap behaviour.
        pending_requests: client?.hasPendingRequests?.() === true,
        spawn_count: this.spawnCounts.get(pkg.id) ?? 0,
        ...(connectAttemptGeneration && { connect_attempt_generation: connectAttemptGeneration }),
        reap_count: this.reapCounts.get(pkg.id) ?? 0,
        eviction_count: this.evictionCounts.get(pkg.id) ?? 0,
        connect_retry_count: this.connectRetryCounts.get(pkg.id) ?? 0,
        connect_retry_recovered_count: this.connectRetryRecoveredCounts.get(pkg.id) ?? 0,
        connect_retry_failed_count: this.connectRetryFailedCounts.get(pkg.id) ?? 0,
        connect_retry_skipped_permanent_count:
          this.connectRetrySkippedPermanentCounts.get(pkg.id) ?? 0,
        reestablish_count: this.reestablishCounts.get(pkg.id) ?? 0,
        retiring_count: retiringCounts.get(pkg.id) ?? 0,
        catalog_status: catalogDiagnostics?.status === "unknown"
          ? "connecting"
          : catalogDiagnostics?.status ?? "connecting",
        consecutive_failures: catalogDiagnostics?.consecutiveFailures ?? 0,
        next_retry_at: catalogDiagnostics?.nextRetryAt ?? null,
        last_error_class: catalogDiagnostics?.lastErrorClass ?? null,
      };
    });
  }

  async healthCheckWithClient(packageId: string): Promise<{
    health: "ok" | "error" | "unavailable";
    client?: McpClient;
    error?: unknown;
    authRequired?: boolean;
  }> {
    try {
      const client = await this.getClient(packageId);
      if ("healthCheck" in client && typeof client.healthCheck === "function") {
        const result = await client.healthCheck();
        // Map "needs_auth" to "unavailable" for the registry level
        if (result === "needs_auth") {
          return { health: "unavailable", client, authRequired: true };
        }
        return { health: result, client };
      }
      return { health: "ok", client };
    } catch (error) {
      logger.debug("Health check failed", {
        package_id: packageId,
        error: oauthErrorLogText(error, error instanceof Error ? error.message : String(error)),
      });
      return { health: "unavailable", error };
    }
  }

  async healthCheck(packageId: string): Promise<"ok" | "error" | "unavailable"> {
    return (await this.healthCheckWithClient(packageId)).health;
  }
}
