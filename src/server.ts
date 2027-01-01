import { z } from 'zod';
import type { CallerAutomation } from './handlers/useTool.js';
import { initializeConnectorRenewalClient } from './auth/connectorRenewalClient.js';
import { captureToolDispatch } from './fileReadProtocol.js';
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, ListResourcesRequestSchema, ReadResourceRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import crypto from "node:crypto";
import type http from "node:http";
import express from "express";
import { ERROR_CODES } from "./types.js";
import { toolCallFailure } from "./toolCallFailure.js";
import { PackageRegistry } from "./registry.js";
import { Catalog } from "./catalog.js";
import { CatalogRefresher } from "./catalogRefresher.js";
import {
  buildToolInfos,
  getDiscoveryPackageState,
  listUnavailablePackages,
} from "./catalogFormatters.js";
import { getValidator } from "./validator.js";
import { getLogger } from "./logging.js";
import { registerSuperMcpHealthRoute } from "./health.js";
import { redactConnectorSecretsDeep } from "./connectorLabels.js";
import { ConfigWatcher, handleConfigurationChange, applyConfigurationChange } from "./configWatcher.js";
import { getSecurityPolicy } from "./security.js";
import {
  handleListToolPackages,
  handleListTools,
  handleGetToolDetails,
  handleBulkExport,
  handleUseTool,
  handleHealthCheckAll,
  handleHealthCheckPackage,
  handleAuthenticate,
  handleGetHelp,
  handleRestartPackage,
  handleProbePackageHome,
  handleSearchTools,
  handleReadResource,
  handleRecordToolNote,
  computeSecurityAnnotation,
  extractRawToolId,
} from "./handlers/index.js";
import { formatError } from "./utils/formatError.js";
import { oauthErrorLogText } from "./auth/oauthErrorLogging.js";
import { startWatchdog, type WatchdogHandle } from "./ownerWatchdog.js";
import {
  startDiscoveryWatchdog,
  withDiscoveryWatchdog,
} from "./discoveryWatchdog.js";
import {
  beginTokenRefreshShutdown,
  drainInFlightTokenRefreshes,
} from "./auth/tokenRefreshLock.js";
import { createPackageServer } from "./packageEndpoint.js";
import { buildDispatchLabel, withDispatchLabel } from "./dispatchErrors.js";
import type { UseToolDispatchFacts } from "./handlers/useTool.js";
import { resolveToolTarget } from "./toolTargetResolution.js";
import { USE_TOOLS_DESCRIPTION, USE_TOOLS_INPUT_JSON_SCHEMA } from "./useToolsContract.js";

// FM6 (260706_mcp-oauth-fm6-graceful-drain): give an in-flight single-use
// refresh-token rotation time to finish its atomic persist before we exit, so a
// quit/restart mid-refresh can't leave a consumed-but-unpersisted token on disk.
// Bounded so shutdown stays within the host's per-service cleanup budget (3s).
// The host allows 2s after SIGTERM (or POST /api/shutdown) before it kills the
// router's process tree. The drain returns at once when no refresh is in flight;
// connectors then close in parallel, each getting CLEAN_STOP_GRACE_MS (1s) to
// tidy up. Only a refresh in flight at quit leaves connectors less than their
// full grace before the host's kill.
const TOKEN_REFRESH_DRAIN_TIMEOUT_MS = 1500;

async function drainRefreshesForShutdown(): Promise<void> {
  const logger = getLogger();
  // FM6 review F1: stop accepting NEW refreshes before we snapshot the in-flight
  // ones, so a refresh triggered by an HTTP request still draining after
  // httpServer.close() can't start (and be interrupted mid-persist) after the
  // drain has already taken its snapshot. Synchronous + set-once; both shutdown
  // variants (HTTP + stdio) route through here, so both are covered.
  beginTokenRefreshShutdown();
  try {
    const result = await drainInFlightTokenRefreshes(TOKEN_REFRESH_DRAIN_TIMEOUT_MS);
    logger.info("Token refresh drain complete before shutdown", {
      drained: result.drained,
      tracked: result.tracked,
      timeout_ms: TOKEN_REFRESH_DRAIN_TIMEOUT_MS,
    });
  } catch (error) {
    // Never let drain failure block shutdown — log and proceed to exit.
    logger.warn("Token refresh drain errored before shutdown", {
      error: formatError(error),
    });
  }
}

const logger = getLogger();
const MAX_SNAPSHOT_WAIT_MS = 120_000;

type ToolCatalogEntry = {
  package_id: string;
  package_name: string;
  tool_id: string;
  name: string;
  description: string;
  summary?: string;
  input_schema?: unknown;
  file_write_outputs?: unknown;
  annotations?: {
    title?: string;
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
  };
  blocked?: boolean;
  blocked_reason?: string;
  user_disabled?: boolean;
  admin_disabled?: boolean;
};

type ManifestPackageEntry = {
  package_id: string;
  package_name: string;
  tool_count: number;
  embedding_hash: string;
  status: string;
};

/** Host request metadata naming the caller run's automation; anything malformed is ignored. */
function readCallerAutomation(value: unknown): CallerAutomation | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const { automationId, automationName, role } = value as Record<string, unknown>;
  if (typeof automationId !== "string" || !automationId || typeof automationName !== "string") return undefined;
  const parsedRole = z.object({ space_id: z.string().min(1), slug: z.string().min(1), name: z.string().min(1),
    operatorId: z.string().min(1), contentHash: z.string().min(1) }).safeParse(role);
  return { automationId, automationName, ...(parsedRole.success ? { role: parsedRole.data } : {}) };
}

const SignInBlocksSchema = z.object({ tools: z.union([z.literal("every"), z.array(z.string())]), reason: z.string() });

/**
 * Read `?packages=`: one id per repeated parameter, or the older comma-joined
 * list. A value that is exactly a registered package id is that id, so an id
 * containing a comma (a display-style name such as "Chat (A, B & more)") is
 * never split into fragments that miss it or match a different package.
 */
function parseRequestedPackageIds(
  queryValue: unknown,
  registeredPackageIds: ReadonlySet<string>,
): string[] | null {
  const rawValues = Array.isArray(queryValue) ? queryValue : [queryValue];
  const packageIds = rawValues.flatMap((value) => {
    if (typeof value !== "string") return [];
    if (registeredPackageIds.has(value)) return [value];
    return value
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
  });

  return packageIds.length > 0 ? packageIds : null;
}

function selectPackages(registry: PackageRegistry, requestedPackageIds: string[] | null): ReturnType<PackageRegistry["getPackages"]> {
  const packages = registry.getPackages();
  if (!requestedPackageIds) {
    return packages;
  }

  const requestedSet = new Set(requestedPackageIds);
  return packages.filter((pkg) => requestedSet.has(pkg.id));
}

function parseSnapshotWaitMs(value: unknown): number | null {
  if (value === undefined) return null;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) return null;
  return Math.min(parsed, MAX_SNAPSHOT_WAIT_MS);
}

async function waitForCurrentSnapshot(
  requestedWaitMs: number | null,
  catalog: Catalog,
  catalogRefresher?: Pick<CatalogRefresher, "whenCurrentGenerationReady">,
): Promise<void> {
  if (
    requestedWaitMs === null ||
    requestedWaitMs === 0 ||
    catalog.isSnapshotComplete() ||
    !catalogRefresher
  ) {
    return;
  }

  let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
  try {
    await Promise.race([
      catalogRefresher.whenCurrentGenerationReady(),
      new Promise<void>((resolve) => {
        timeoutHandle = setTimeout(resolve, requestedWaitMs);
        timeoutHandle.unref?.();
      }),
    ]);
  } finally {
    if (timeoutHandle) clearTimeout(timeoutHandle);
  }
}

const routerStartedAt = new Date(Date.now() - process.uptime() * 1000).toISOString();

/**
 * POST /api/shutdown: the same clean shutdown as SIGTERM, for a host that has
 * no catchable SIGTERM to send (Windows, where Node's kill() terminates the
 * process at once, so connectors would get no clean stop). Local only; refused
 * when the request carries an Origin (every browser request does) or, when the
 * router was started for an owner, when the owner id does not match.
 */
export function registerShutdownRoute(
  app: express.Express,
  options: {
    dnsRebindingGuard: express.RequestHandler;
    ownerId?: string;
    shutdown: (reason: string) => void;
  },
): void {
  app.post("/api/shutdown", options.dnsRebindingGuard, (req, res) => {
    if (req.headers.origin !== undefined) {
      res.status(403).end();
      return;
    }
    if (options.ownerId !== undefined && req.headers["x-super-mcp-owner-id"] !== options.ownerId) {
      res.status(403).end();
      return;
    }
    res.status(202).end();
    options.shutdown("host_request");
  });
}

/**
 * Listen on the loopback port, telling a failure apart from success. Express 5
 * hands a listen error (the port already taken) to the listen callback, which
 * this router used to treat as a successful start: it then ran without
 * listening while Rebel's health check reached whatever held the port
 * (FOX-9654, REBEL-7TK).
 */
export function listenOnLoopback(
  app: express.Express,
  port: number,
  onListening: () => void,
  onFailed: (error: Error) => void,
): http.Server {
  return app.listen(port, "127.0.0.1", (error?: Error) => {
    if (error) onFailed(error);
    else onListening();
  });
}

export function registerHttpApiRoutes(
  app: express.Express,
  options: {
    registry: PackageRegistry;
    catalog: Catalog;
    catalogRefresher?: Pick<
      CatalogRefresher,
      "scheduleRefresh" | "whenCurrentGenerationReady" | "configurationChanged"
    >;
    dnsRebindingGuard: express.RequestHandler;
    healthOwnerId?: string;
    configPaths?: string[];
  }
): void {
  const { registry, catalog, catalogRefresher, dnsRebindingGuard, healthOwnerId, configPaths } = options;

  registerSuperMcpHealthRoute(app, healthOwnerId);

  app.post("/api/config/apply", dnsRebindingGuard, async (req, res) => {
    if (req.headers.origin !== undefined) {
      res.status(403).json({ status: "failed" });
      return;
    }
    if (!configPaths || !catalogRefresher) {
      res.status(404).json({ status: "failed" });
      return;
    }
    try {
      const request = z.object({ package_ids: z.array(z.string().min(1)).optional() }).safeParse(req.body ?? {});
      if (!request.success) {
        res.status(400).json({ status: "failed" });
        return;
      }
      const result = await applyConfigurationChange(registry, catalogRefresher, configPaths, request.data.package_ids);
      if (result.status === "failed") {
        res.json(result);
        return;
      }
      res.json({
        status: "ok",
        added: result.added,
        ...(result.updated ? { updated: result.updated } : {}),
        needs_reload: result.needsReload.map((entry) => (
          "packageId" in entry
            ? { package_id: entry.packageId, reason: entry.reason }
            : { reason: entry.reason }
        )),
      });
    } catch (error) {
      logger.error("Failed to apply configuration change", {
        error_class: error instanceof Error ? error.constructor.name : typeof error,
      });
      res.status(500).json({ status: "failed" });
    }
  });

  // Lightweight config-hash endpoint: returns a hash of the package registry config
  // without spinning up any MCP servers. Used by Rebel as a cheap first-tier check
  // to skip the full manifest endpoint on most startups (config unchanged = tools unchanged).
  app.get("/api/tools/config-hash", (_req, res) => {
    try {
      const packages = registry.getPackages();
      const configEntries = packages.map(pkg => {
        // Hash config-relevant fields (exclude runtime state like env var values that
        // change between runs but don't affect tool availability)
        return `${pkg.id}:${pkg.name}:${pkg.transport}:${pkg.command ?? ''}:${(pkg.args ?? []).join(',')}:${pkg.base_url ?? ''}:${pkg.visibility ?? 'default'}`;
      }).sort();
      const configHash = crypto.createHash('sha256').update(configEntries.join('\n')).digest('hex');

      const securityPolicy = getSecurityPolicy();
      const securityHash = `${securityPolicy.getUserDisabledHash()}-${securityPolicy.getAdminDisabledHash()}`;

      res.json({
        config_hash: configHash,
        security_hash: securityHash,
        package_ids: packages.map(p => p.id).sort(),
        package_count: packages.length,
      });
    } catch (error) {
      logger.error("Failed to compute config hash", { error: formatError(error) });
      res.status(500).json({ error: "Failed to compute config hash" });
    }
  });

  app.get("/api/tools/manifest", async (_req, res) => {
    const stopWatchdog = startDiscoveryWatchdog("GET /api/tools/manifest");
    try {
      const packages = registry.getPackages();
      for (const pkg of packages) catalogRefresher?.scheduleRefresh(pkg.id);

      const packageEntries: ManifestPackageEntry[] = packages.map((pkg) => ({
        package_id: pkg.id,
        package_name: pkg.name || pkg.id,
        tool_count: catalog.countTools(pkg.id),
        embedding_hash: catalog.computePackageEmbeddingHash(pkg.id),
        status: getDiscoveryPackageState(catalog, pkg.id).catalogStatus,
      }));

      const securityPolicy = getSecurityPolicy();
      const securityHash = `${securityPolicy.getUserDisabledHash()}-${securityPolicy.getAdminDisabledHash()}`;

      res.json({
        packages: packageEntries,
        security_hash: securityHash,
        package_count: packages.length,
        generated_at: new Date().toISOString(),
        snapshot_complete: catalog.isSnapshotComplete(),
        degraded_packages: listUnavailablePackages(packages, catalog),
      });
    } catch (error) {
      logger.error("Failed to build tool manifest", {
        error: formatError(error),
      });
      res.status(500).json({ error: "Failed to build tool manifest" });
    } finally {
      stopWatchdog();
    }
  });

  app.get("/api/tools", async (req, res) => {
    const stopWatchdog = startDiscoveryWatchdog("GET /api/tools");
    try {
      const requestedPackageIds = parseRequestedPackageIds(
        req.query.packages,
        new Set(registry.getPackages().map((pkg) => pkg.id)),
      );
      const packages = selectPackages(registry, requestedPackageIds);
      for (const pkg of packages) catalogRefresher?.scheduleRefresh(pkg.id);
      await waitForCurrentSnapshot(
        parseSnapshotWaitMs(req.query.wait_for_snapshot_ms),
        catalog,
        catalogRefresher,
      );

      if (requestedPackageIds) {
        logger.debug("Selective tool fetch", {
          requested: requestedPackageIds.length,
          matched: packages.length,
          requested_package_ids: requestedPackageIds,
        });
      }

      const results = packages.map((pkg): ToolCatalogEntry[] => {
        const tools = buildToolInfos(pkg.id, catalog.getPackageTools(pkg.id), {
          summarize: true,
          include_schemas: true,
          include_descriptions: true,
        });

        return tools.map((tool) => ({
          package_id: pkg.id,
          package_name: pkg.name || pkg.id,
          tool_id: tool.tool_id,
          name: tool.name,
          description: tool.description || tool.summary || "",
          summary: tool.summary,
          input_schema: tool.schema,
          ...(tool.file_write_outputs !== undefined ? { file_write_outputs: tool.file_write_outputs } : {}),
          ...(tool.annotations ? { annotations: tool.annotations } : {}),
          ...computeSecurityAnnotation(pkg.id, pkg, extractRawToolId(tool.tool_id)),
        }));
      });

      const allTools = results.flat().filter((tool): tool is ToolCatalogEntry => tool !== undefined);

      // Per-package content hashes (same algorithm as /api/tools/manifest).
      // Rebel stores these during full refresh so that later manifest comparisons
      // don't falsely detect changes due to different hash algorithms.
      const packageHashes: Record<string, string> = {};
      for (const pkg of packages) {
        const hash = catalog.computePackageEmbeddingHash(pkg.id);
        packageHashes[pkg.id] = hash; // includes "" for unloaded/empty packages
      }

      const securityPolicy = getSecurityPolicy();
      const userDisabledSummary = securityPolicy.getUserDisabledSummary();
      const userDisabledHash = securityPolicy.getUserDisabledHash();
      const adminDisabledSummary = securityPolicy.getAdminDisabledSummary();
      const adminDisabledHash = securityPolicy.getAdminDisabledHash();
      const baseEtag = catalog.etag();
      const combinedEtag = `"${baseEtag.replace(/"/g, "")}-ud${userDisabledHash}-ad${adminDisabledHash}"`;

      res.setHeader("ETag", combinedEtag);
      res.json({
        tools: allTools,
        etag: combinedEtag,
        tool_count: allTools.length,
        package_count: packages.length,
        package_hashes: packageHashes,
        user_disabled_count: userDisabledSummary.totalDisabled,
        admin_disabled_count: adminDisabledSummary.totalDisabled,
        generated_at: new Date().toISOString(),
        snapshot_complete: catalog.isSnapshotComplete(),
        degraded_packages: listUnavailablePackages(packages, catalog),
      });
    } catch (error) {
      logger.error("Failed to build tool catalog", {
        error: formatError(error),
      });
      res.status(500).json({ error: "Failed to build tool catalog" });
    } finally {
      stopWatchdog();
    }
  });

  app.get("/api/skipped-servers", dnsRebindingGuard, (_req, res) => {
    res.json({ packages: registry.getSkippedPackages() });
  });

  app.get("/api/tools/resolve", dnsRebindingGuard, (req, res) => {
    const packageId = req.query.package_id;
    const requestedToolId = req.query.tool_id;
    if (
      typeof packageId !== "string" ||
      packageId.trim().length === 0 ||
      typeof requestedToolId !== "string" ||
      requestedToolId.trim().length === 0
    ) {
      res.status(400).json({
        error: "package_id and tool_id must be non-empty strings",
      });
      return;
    }

    try {
      const resolution = resolveToolTarget(
        { catalog, registry },
        packageId,
        requestedToolId,
      );
      const namespacePrefix = `${packageId}__`;
      const bareToolId = requestedToolId.startsWith(namespacePrefix)
        ? requestedToolId.slice(namespacePrefix.length)
        : requestedToolId;
      const namespacedToolId = resolution.outcome === "unavailable"
        ? `${packageId}__${bareToolId}`
        : resolution.namespacedToolId;
      const packageStatus = resolution.outcome === "unavailable"
        ? resolution.reason === "package_unknown" ||
          resolution.reason === "package_alias"
          ? "unknown"
          : resolution.reason
        : "ready";

      res.json({
        package_id: packageId,
        requested_tool_id: requestedToolId,
        namespaced_tool_id: namespacedToolId,
        outcome: resolution.outcome,
        reason: resolution.outcome === "unavailable" ? resolution.reason : null,
        package_status: packageStatus,
        // Tells Rebel this package_unknown already excludes use_tool's alias
        // rescue; an older router's package_unknown does not, so Rebel only
        // treats a marked one as certain.
        ...(resolution.outcome === "unavailable" &&
          resolution.reason === "package_unknown"
          ? { package_alias_checked: true }
          : {}),
        ...(resolution.outcome === "absent"
          ? {
              candidates: catalog
                .getPackageTools(packageId)
                .map((entry) => entry.tool.name)
                .filter((name): name is string => typeof name === "string")
                .map((name) => name.startsWith(namespacePrefix)
                  ? name.slice(namespacePrefix.length)
                  : name)
                .sort()
                .slice(0, 24),
            }
          : {}),
        generated_at: new Date().toISOString(),
      });
    } catch (error) {
      logger.error("Failed to resolve tool target", {
        package_id: packageId,
        tool_id: requestedToolId,
        error: formatError(error),
      });
      res.status(500).json({ error: "Failed to resolve tool target" });
    }
  });

  // Stage 4b of docs/plans/260423_secondary_process_cpu_observability.md:
  // lightweight per-child lifecycle/activity metadata for Rebel's perf
  // diagnostic. Localhost-only (dnsRebindingGuard is defense-in-depth).
  // Per-child CPU/RSS is NOT reported here — Node's `process.resourceUsage()`
  // is self-only; Rebel samples per-PID CPU via its own subprocess sampler
  // using the PIDs returned in `children[].pid`.
  app.get("/stats", dnsRebindingGuard, (_req, res) => {
    try {
      res.json({
        router: {
          running: true,
          pid: process.pid,
          uptime_ms: Math.round(process.uptime() * 1000),
          started_at: routerStartedAt,
          // Stage 4b S3 refinement: start_count/restart_count are always
          // 1/0 at the router level; super-mcp itself doesn't self-restart.
          // Rebel-side restart count lives on
          // `superMcpHttpManager.getSubprocessInfo()`.
          start_count: 1,
          restart_count: 0,
        },
        children: registry.getChildStats(catalog),
        generated_at: new Date().toISOString(),
      });
    } catch (error) {
      logger.error("Failed to build /stats payload", {
        error: formatError(error),
      });
      res.status(500).json({ error: "Failed to build stats" });
    }
  });
}

export async function startServer(options: {
  configPath?: string;
  configPaths?: string[];
  logLevel?: string;
  transport?: "stdio" | "http";
  port?: number;
  /** Owner-liveness watchdog info.  Present only when spawned by Rebel with owner flags. */
  ownerInfo?: { ownerPid: number; ownerStartMs: number; ownerId: string };
  /** Health identity remains available even if owner start-time probing failed. */
  healthOwnerId?: string;
}): Promise<void> {
  const {
    configPath,
    configPaths,
    logLevel = "info",
    transport = "stdio",
    port = 3000,
    ownerInfo,
    healthOwnerId,
  } = options;
  // Host interception capability for this router process only; grants no authority.
  const hostBatchExecution = process.env.SUPER_MCP_HOST_BATCH_EXECUTION === '1';
  
  const paths = configPaths || (configPath ? [configPath] : ["super-mcp-config.json"]);

  logger.setLevel(logLevel as any);
  initializeConnectorRenewalClient();
  
  logger.info("Starting Super MCP Router", {
    config_paths: paths,
    log_level: logLevel,
    transport_mode: transport,
    ...(transport === "http" && { port }),
  });

  try {
    const registry = await PackageRegistry.fromConfigFiles(paths);
    registry.startIdleReaper();
    const catalog = new Catalog(registry);
    const catalogRefresher = new CatalogRefresher(catalog, registry);
    catalogRefresher.start();
    const validator = getValidator();
    
    const configWatcher = new ConfigWatcher(paths, () =>
      handleConfigurationChange(registry, catalogRefresher, paths),
    );
    await configWatcher.start();

    function createMcpServer(): Server {
      const srv = new Server(
        {
          name: "super-mcp-router",
          version: "0.1.0",
        },
        {
          capabilities: {
            tools: {},
            resources: {},
          },
        }
      );
      registerHandlers(srv);
      return srv;
    }

    function registerHandlers(server: Server): void {

    server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: [
          {
            name: "list_tool_packages",
            description: "List available MCP packages and discover their capabilities. Start here to see what tools you have access to. Each package provides a set of related tools (e.g., filesystem operations, API integrations). Returns package IDs needed for list_tools.",
            inputSchema: {
              type: "object",
              properties: {
                safe_only: {
                  type: "boolean",
                  description: "Only return packages that are considered safe",
                  default: true,
                },
                limit: {
                  type: "number",
                  description: "Maximum number of packages to return",
                  default: 100,
                },
                include_health: {
                  type: "boolean",
                  description: "Include health status for each package (shows if package is connected and ready)",
                  default: true,
                },
              },
              examples: [
                { safe_only: true, include_health: true },
                { limit: 10 }
              ],
            },
          },
          {
            name: "list_tools",
            description: `Explore tools within a specific package. Use the package_id from list_tool_packages.

Use detail="lite" for lightweight browsing (names + descriptions only), detail="full" for complete schemas and argument skeletons.

Use detail="lite" for lightweight browsing (names + descriptions only), or detail="full" for complete schemas ready to call. Use get_tool_details to hydrate specific tools by ID.`,
            inputSchema: {
              type: "object",
              properties: {
                package_id: {
                  type: "string",
                  description: "Package ID from list_tool_packages (e.g., 'filesystem', 'github', 'notion-api'). Availability depends on your super-mcp config — always verify with list_tool_packages first.",
                  examples: ["filesystem", "github", "notion-api"],
                },
                detail: {
                  type: "string",
                  enum: ["lite", "full"],
                  description: "Response detail level. 'lite' returns tool names and descriptions only (for browsing). 'full' returns names, descriptions, argument skeletons, and full JSON schemas (for ready-to-call).",
                },
                page_size: {
                  type: "number",
                  description: "Number of tools to return per page",
                  default: 20,
                },
                page_token: {
                  type: ["string", "null"],
                  description: "Token for pagination (from previous response's next_page_token)",
                },
              },
              required: ["package_id"],
              examples: [
                { package_id: "filesystem", detail: "lite" },
                { package_id: "github", detail: "full", page_size: 10 }
              ],
            },
          },
          {
            name: "get_tool_details",
            description: "Get full details and schemas for specific tools by ID. Use this to hydrate tool schemas before calling use_tool. Accepts several tool IDs at once. Always call this before using a tool for the first time.",
            inputSchema: {
              type: "object",
              properties: {
                tool_ids: {
                  type: "array",
                  items: { type: "string" },
                  description: "Array of namespaced tool IDs (e.g., ['GoogleWorkspace__send_email', 'Slack__post_message']).",
                },
              },
              required: ["tool_ids"],
            },
          },
          {
            name: "use_tool",
            description: "Execute a specific tool from a package. First use list_tool_packages to find packages, then get_tool_details to get the schema, then use this to execute. The args must match the tool's schema exactly, including casing and underscores. A tool that creates, sends or changes something does it for real, often with no approval card. When the person wants only a preview, or wants to approve first, don't call it: make the preview yourself, from what they asked for and anything you need to read, and show it to them.",
            inputSchema: {
              type: "object",
              properties: {
                package_id: {
                  type: "string",
                  description: "Package ID containing the tool (from list_tool_packages)",
                  examples: ["filesystem", "github"],
                },
                tool_id: {
                  type: "string",
                  description: "Tool name/ID to execute (from list_tools)",
                  examples: ["read_file", "search_repositories", "create_page"],
                },
                args: {
                  type: "object",
                  description: "Tool-specific arguments matching the schema from get_tool_details or list_tools. Holds the tool's own arguments ONLY — max_output_chars, output_offset, schema_hash, dry_run and result_id are top-level use_tool parameters, not tool arguments, so never nest them inside args. String values are the text itself: a line break in an email, message or document is a real line break, never the two characters backslash and n, which belong only in text meant to contain them (code, JSON).",
                  examples: [
                    { path: "/Users/example/file.txt" },
                    { query: "language:python stars:>100" }
                  ],
                },
                dry_run: {
                  type: "boolean",
                  description: "Validate arguments without executing (useful for testing)",
                  default: false,
                },
                max_output_chars: {
                  type: ["number", "null"],
                  description: "Maximum characters to return in the output. If the tool output exceeds this limit, text content will be truncated. Use null for unlimited output.",
                },
                result_id: {
                  type: "string",
                  description: "Retrieve cached output from a previous truncated call. When provided, output_offset is required and package_id/tool_id/args are ignored.",
                },
                output_offset: {
                  type: "number",
                  description: "Character offset to start reading from in the cached result (used with result_id). Use 0 to get the full untruncated output.",
                },
                schema_hash: {
                  type: "string",
                  description: "Optional. Hash from get_tool_details response to verify schema freshness.",
                },
              },
              required: ["package_id", "tool_id", "args"],
              examples: [
                { 
                  package_id: "filesystem", 
                  tool_id: "read_file", 
                  args: { path: "/tmp/test.txt" } 
                },
                {
                  package_id: "github",
                  tool_id: "search_repositories",
                  args: { query: "mcp tools", limit: 5 },
                  dry_run: true
                },
                {
                  package_id: "filesystem",
                  tool_id: "read_file",
                  args: { path: "/tmp/large_file.log" },
                  max_output_chars: 50000
                }
              ],
            },
          },
          ...(hostBatchExecution ? [{
            name: "use_tools",
            description: USE_TOOLS_DESCRIPTION,
            inputSchema: { ...USE_TOOLS_INPUT_JSON_SCHEMA, type: 'object' as const },
          }] : []),
          {
            name: "bulk_export",
            description: "Run a read-only package tool across multiple pages and stream the results to an NDJSON file in the workspace. Use this for large exports that should bypass use_tool truncation and continuation handling.",
            inputSchema: {
              type: "object",
              properties: {
                package_id: {
                  type: "string",
                  description: "Package ID containing the tool. Optional when tool_id is namespaced like 'Package__tool_name'.",
                  examples: ["filesystem", "gmail", "hubspot"],
                },
                tool_id: {
                  type: "string",
                  description: "Read-only tool ID to execute. Can be a bare tool name or a namespaced ID like 'Package__tool_name'.",
                  examples: ["search_emails", "GoogleWorkspace__search_workspace_emails"],
                },
                args: {
                  type: "object",
                  description: "Arguments to send to the target tool on the first page.",
                },
                output_file: {
                  type: "string",
                  description: "Relative file path to create under .rebel/exports/ (for example 'gmail/messages.ndjson').",
                  examples: ["gmail/messages.ndjson", "reports/slack.ndjson"],
                },
                if_exists: {
                  type: "string",
                  enum: ["error", "overwrite"],
                  description: "What to do if output_file already exists. Defaults to error.",
                  default: "error",
                },
                items_path: {
                  type: "string",
                  description: "Optional dot-path to the array or object to emit as NDJSON lines, inside the tool's JSON text or its structuredContent when it returns no JSON text.",
                  examples: ["emails", "data.items"],
                },
                max_pages: {
                  type: "number",
                  description: "Maximum number of pages to fetch. Values are clamped to the range 1-500.",
                  default: 100,
                },
                pagination: {
                  type: "object",
                  description: "Pagination config describing where to read the next-page token and which input param to update with it.",
                  properties: {
                    token_field: {
                      type: "string",
                      description: "Dot-path to the next-page token inside the tool's JSON text or its structuredContent when it returns no JSON text.",
                      examples: ["nextPageToken", "meta.next_cursor"],
                    },
                    input_param: {
                      type: "string",
                      description: "Argument name that should receive the next-page token on subsequent calls.",
                      examples: ["pageToken", "cursor"],
                    },
                  },
                  required: ["token_field", "input_param"],
                },
              },
              required: ["tool_id", "args", "output_file"],
              examples: [
                {
                  package_id: "GoogleWorkspace",
                  tool_id: "search_workspace_emails",
                  args: { query: "after:2026/01/01", returnJson: true },
                  output_file: "gmail/messages.ndjson",
                  items_path: "emails",
                  pagination: { token_field: "nextPageToken", input_param: "pageToken" },
                },
              ],
            },
          },
          {
            name: "get_help",
            description: "Get detailed guidance on using Super-MCP effectively. Provides step-by-step instructions, common workflows, troubleshooting tips, and best practices. Use this when you need clarification on how to accomplish tasks.",
            inputSchema: {
              type: "object",
              properties: {
                topic: {
                  type: "string",
                  description: "Help topic to explore",
                  enum: ["getting_started", "workflow", "authentication", "tool_discovery", "error_handling", "common_patterns", "package_types"],
                  default: "getting_started",
                },
                package_id: {
                  type: "string",
                  description: "Get package-specific help and usage patterns",
                  examples: ["filesystem", "github", "notion-api"],
                },
                error_code: {
                  type: "number",
                  description: "Get help for a specific error code",
                  examples: [-33001, -33002, -33003],
                },
              },
              examples: [
                { topic: "getting_started" },
                { topic: "workflow" },
                { package_id: "github" },
                { error_code: -33005 }
              ],
            },
          },
          {
            name: "health_check_all",
            description: "Check connection status and health of all configured packages. Useful for diagnosing issues or verifying which packages are available and authenticated. Shows which packages need authentication.",
            inputSchema: {
              type: "object",
              properties: {
                detailed: {
                  type: "boolean",
                  description: "Include detailed information for each package",
                  default: false,
                },
              },
            },
          },
          {
            name: "health_check",
            description: "Check health of a single MCP package. Faster than health_check_all when you only need one package's status. Returns connection status and authentication state.",
            inputSchema: {
              type: "object",
              properties: {
                package_id: {
                  type: "string",
                  description: "Package ID to check (from list_tool_packages)",
                  examples: ["filesystem", "gmail", "notion-api"]
                }
              },
              required: ["package_id"]
            }
          },
          {
            name: "authenticate",
            description: "Start authentication for packages that require it. For OAuth packages (e.g., Notion, HubSpot), opens the browser for authorization. For stdio packages with their own authentication tool (e.g., Slack's authenticate_slack_workspace), delegates to that tool. Use health_check_all first to see which packages need authentication. If a package reports 'already_authenticated' but tools still fail with auth errors, use force: true to bypass the check and re-authenticate.",
            inputSchema: {
              type: "object",
              properties: {
                package_id: {
                  type: "string",
                  description: "The package ID to authenticate (must be an OAuth-enabled package)",
                  examples: ["notion-api", "slack"],
                },
                wait_for_completion: {
                  type: "boolean",
                  description: "Whether to wait for OAuth completion before returning. For OAuth packages this is always treated as true (the browser sign-in must complete before tokens can be saved); passing false has no effect.",
                  default: true,
                },
                force: {
                  type: "boolean",
                  description: "Force re-authentication even if the package appears already authenticated. Use this when tools fail with auth errors but authenticate() returns 'already_authenticated'.",
                  default: false,
                },
              },
              required: ["package_id"],
            },
          },
          {
            name: "restart_package",
            description: "Restart a package to pick up credential or configuration changes. Use this after updating API keys or environment variables for a package. Closes the existing connection and re-reads configuration.",
            inputSchema: {
              type: "object",
              properties: {
                package_id: {
                  type: "string",
                  description: "The package ID to restart",
                  examples: ["filesystem", "github", "notion-api"],
                },
              },
              required: ["package_id"],
            },
          },
          {
            name: "record_tool_note",
            description:
              "Save or replace one short note for a tool, shown on future matching-schema detail requests for up to 30 days. Use only for durable lessons not obvious from the schema; never record secrets or transient failures. Notes are limited to 200 characters. Use `remove: true` to delete one.",
            inputSchema: {
              type: "object",
              properties: {
                package_id: {
                  type: "string",
                  description: "Package ID containing the tool (from list_tool_packages).",
                  examples: ["filesystem", "github"],
                },
                tool_id: {
                  type: "string",
                  description:
                    "Bare canonical tool name (e.g. 'read_file'). list_tools returns namespaced IDs; remove only the leading '<package_id>__' prefix and pass the remainder unchanged (e.g. 'package__tool__name' becomes 'tool__name').",
                  examples: ["read_file", "search_repositories"],
                },
                note: {
                  type: "string",
                  description:
                    "One short usage lesson for future sessions. Omit when remove is true.",
                },
                remove: {
                  type: "boolean",
                  description: "When true, delete the stored note for this tool.",
                  default: false,
                },
              },
              required: ["package_id", "tool_id"],
            },
          },
          {
            name: "search_tools",
            description: "Search across all tools using natural language. Returns the most relevant tools matching your query with full schemas, ready to use. Much faster than browsing packages manually. Use this when you know what you want to do but not which tool to use.",
            inputSchema: {
              type: "object",
              properties: {
                query: {
                  type: "string",
                  description: "Natural language description of what you want to do (e.g., 'send a slack message', 'read a file', 'create calendar event')",
                },
                limit: {
                  type: "number",
                  description: "Maximum number of results to return",
                  default: 5,
                },
                threshold: {
                  type: "number",
                  description: "Minimum relevance score (0-1) for results",
                  default: 0,
                },
                packages: {
                  type: "array",
                  items: { type: "string" },
                  description: "Optional: limit search to specific packages",
                },
              },
              required: ["query"],
              examples: [
                { query: "send a message to slack" },
                { query: "read file contents", limit: 3 },
                { query: "calendar events", packages: ["GoogleWorkspace"] },
              ],
            },
          },
        ],
      };
    });

    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const { name, arguments: args } = request.params;
      const appOutput = name === "use_tool" && request.params._meta?.['rebel/appOutput'] === true;
      const dispatchFacts: UseToolDispatchFacts = {};
      const evidence = { started: false };

      try {
        switch (name) {
          case "list_tool_packages":
            return await withDiscoveryWatchdog("list_tool_packages", () =>
              handleListToolPackages(args as any, registry, catalog, catalogRefresher));

          case "list_tools":
            return await withDiscoveryWatchdog("list_tools", () =>
              handleListTools(args as any, catalog, validator, registry, catalogRefresher));

          case "get_tool_details":
            return await withDiscoveryWatchdog("get_tool_details", () =>
              handleGetToolDetails(args as any, catalog, registry, catalogRefresher));

          case "use_tool":
            return await handleUseTool(args as any, registry, catalog, validator,
              { ...(request.params._meta?.['rebel/captureProgressDigest'] === true ? { captureProgressDigest: true as const } : {}),
                callerSessionId: typeof request.params._meta?.['rebel/callerSessionId'] === 'string'
                  ? request.params._meta['rebel/callerSessionId'] : undefined,
                callerSurface: request.params._meta?.['rebel/callerSurface'] === 'desktop' || request.params._meta?.['rebel/callerSurface'] === 'cloud'
                  ? request.params._meta['rebel/callerSurface'] : undefined,
                callerAutomation: readCallerAutomation(request.params._meta?.['rebel/callerAutomation']),
                inboxFilingCall: typeof request.params._meta?.['rebel/inboxFilingCall'] === 'string'
                  ? request.params._meta['rebel/inboxFilingCall'] : undefined,
                callerIsHeadless: typeof request.params._meta?.['rebel/callerIsHeadless'] === 'boolean'
                  ? request.params._meta['rebel/callerIsHeadless'] : undefined,
                // Chooses how an app's answer returns (inline, or refused when too big); it grants no access.
                ...(appOutput ? { appOutput: true as const } : {}),
                dispatch: { ...captureToolDispatch(server.getClientCapabilities()?.experimental?.['files/readAuthority'], request.params._meta, extra), connectorDispatch: evidence }, dispatchFacts });

          case "use_tools":
            return {
              isError: true,
              content: [{ type: 'text', text: 'use_tools must be run by the host. Super-MCP never executes batches; use use_tool for individual calls.' }],
            };

          case "bulk_export":
            return await handleBulkExport(args as any, registry, catalog, extra?.signal,
              captureToolDispatch(server.getClientCapabilities()?.experimental?.['files/readAuthority'], request.params._meta, extra));

          case "health_check_all":
            return await handleHealthCheckAll(args as any, registry, catalog);

          case "health_check":
            return await handleHealthCheckPackage(args as any, registry, catalog);

          case "authenticate": {
            const signInBlocks = SignInBlocksSchema.optional().parse(request.params._meta?.["rebel/signInBlocks"]);
            const result = await handleAuthenticate(args as any, registry, catalog, catalogRefresher, signInBlocks);
            // A failed sign-in may quote the connector's error, and so its configuration. A
            // successful one is left whole: its sign-in link must reach the person unchanged.
            return result?.isError
              ? redactConnectorSecretsDeep(result, registry.getPackages({ safe_only: false }))
              : result;
          }

          case "get_help":
            return await withDiscoveryWatchdog("get_help", () =>
              handleGetHelp(args as any, registry, catalog, catalogRefresher, hostBatchExecution));

          case "restart_package":
            return await handleRestartPackage(args as any, registry, catalog, catalogRefresher);

          // Not listed by ListTools: only the app asks it, never the model.
          case "probe_package_home":
            return await handleProbePackageHome(args as any, registry, catalogRefresher, extra?.signal);

          case "search_tools":
            return await withDiscoveryWatchdog("search_tools", () =>
              handleSearchTools(args as any, registry, catalog, catalogRefresher));

          case "record_tool_note":
            return await handleRecordToolNote(args as any, catalog, registry);

          default:
            throw {
              code: ERROR_CODES.INVALID_PARAMS,
              message: `Unknown tool: ${name}`,
            };
        }
      } catch (error) {
        logger.error("Tool execution failed", {
          tool_name: name,
          error: oauthErrorLogText(error, appOutput ? "app_tool_failure" : formatError(error)),
        });

        // Added after redaction, which cannot then rewrite it. Only use_tool resolves a package to label.
        const { packageId } = dispatchFacts;
        const label = name === "use_tool" && packageId !== undefined
          ? buildDispatchLabel(packageId, registry.isPackageHomed(packageId), dispatchFacts.error)
          : undefined;
        throw withDispatchLabel(toolCallFailure(name, error, registry.getPackages({ safe_only: false }), name === "use_tool" && !evidence.started) as object, label);
      }
    });

    // MCP Resources handlers for MCP Apps support
    server.setRequestHandler(ListResourcesRequestSchema, async () => {
      // Phase 1: Return empty list (minimal implementation)
      // Can aggregate resources from packages in future if needed
      logger.debug("Handling resources/list request (returning empty list)");
      return { resources: [] };
    });

    server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
      const { uri, _meta } = request.params;
      logger.info("Handling resources/read request", { uri });
      
      try {
        const result = await handleReadResource({ uri, _meta }, registry, catalog);
        // Cast to satisfy MCP SDK type requirements
        return result as unknown as { contents: Array<{ uri: string; mimeType?: string; text?: string; blob?: string }> };
      } catch (error) {
        logger.error("Resource read failed", {
          uri,
          error: oauthErrorLogText(error, formatError(error)),
        });
        const connectorConfigs = registry.getPackages({ safe_only: false });
        if (error instanceof Error) {
          const withData = error as Error & { data?: unknown };
          const { message, data } = redactConnectorSecretsDeep(
            { message: error.message, data: withData.data }, connectorConfigs,
          );
          error.message = message;
          if (data !== undefined) withData.data = data;
          throw error;
        }
        throw redactConnectorSecretsDeep(error, connectorConfigs);
      }
    });

    } // end registerHandlers

    if (transport === "http") {
      const app = express();

      // DNS rebinding protection - validate Host header.
      // Mounted before body parsing for /mcp. Routes that take it as route-level
      // middleware (POST /api/config/apply) run after express.json(), so a
      // bad-Host request with a malformed body gets the parser's 400 rather than
      // 403; no handler runs either way.
      // Note: Server binds to 127.0.0.1 only (IPv4). If IPv6 binding is added,
      // also allow '::1' here.
      const dnsRebindingGuard: express.RequestHandler = (req, res, next) => {
        const host = req.headers.host?.split(':')[0]?.toLowerCase(); // Case-insensitive per RFC 7230
        if (host !== 'localhost' && host !== '127.0.0.1') {
          logger.warn("Request rejected - invalid Host header (DNS rebinding protection)", {
            host_header: req.headers.host // Log original for debugging
          });
          res.status(403).json({ error: 'Forbidden - invalid host' });
          return;
        }
        next();
      };

      // Apply DNS rebinding protection to /mcp endpoint; /health is left open for external probes
      app.use('/mcp', dnsRebindingGuard);

      app.use('/mcp/packages', express.json({ limit: '70mb' }));
      app.use(express.json());
      registerHttpApiRoutes(app, {
        registry,
        catalog,
        catalogRefresher,
        dnsRebindingGuard,
        healthOwnerId,
        configPaths: paths,
      });

      interface SessionEntry {
        server: Server;
        transport: StreamableHTTPServerTransport;
        lastActive: number;
        openPosts: number;
        packageId?: string;
      }
      const sessions = new Map<string, SessionEntry>();

      const SESSION_IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes
      // A session with an open tool call is kept until no client can still be
      // waiting on it: 4 hours, above the default per-call limit (90 minutes) so
      // a deployment that sets a longer SUPER_MCP_TOOL_TIMEOUT keeps its sessions,
      // plus the idle limit. A cancelled call leaves its POST open with no
      // response, so the open count alone would never drop.
      const BUSY_SESSION_IDLE_TIMEOUT_MS = 4 * 60 * 60 * 1000 + SESSION_IDLE_TIMEOUT_MS;
      const GC_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes

      const gcInterval = setInterval(() => {
        const now = Date.now();
        for (const [id, entry] of sessions) {
          const idleLimit = entry.openPosts > 0 ? BUSY_SESSION_IDLE_TIMEOUT_MS : SESSION_IDLE_TIMEOUT_MS;
          if (now - entry.lastActive > idleLimit) {
            logger.debug("Reaping idle MCP session", { sessionId: id });
            entry.server.close().catch(() => {});
            sessions.delete(id);
          }
        }
      }, GC_INTERVAL_MS);

      const mcpHandler = async (req: any, res: any) => {
        try {
          const requestedId = req.params.id as string | undefined;
          // Use the configured package's own id from here on, never the request's string.
          const packageId = requestedId === undefined ? undefined : registry.getPackage(requestedId)?.id;
          if (requestedId !== undefined && (packageId === undefined || registry.isPackageHomed(packageId))) {
            res.status(404).json({ error: "Package not found" });
            return;
          }
          const suppliedSession = sessions.get(req.headers["mcp-session-id"]);
          if (suppliedSession && suppliedSession.packageId !== packageId) {
            res.status(404).json({ error: "Session not found" });
            return;
          }
          const body = req.body;
          const isInitializeRequest =
            (typeof body === "object" && body !== null && !Array.isArray(body) && body.method === "initialize") ||
            (Array.isArray(body) &&
              body.some(
                (message: any) =>
                  typeof message === "object" && message !== null && message.method === "initialize"
              ));

          if (isInitializeRequest) {
            const sessionServer = packageId === undefined ? createMcpServer() : createPackageServer(registry, packageId);
            const sessionTransport = new StreamableHTTPServerTransport({
              sessionIdGenerator: () => crypto.randomUUID(),
              onsessioninitialized: (sessionId: string) => {
                sessions.set(sessionId, {
                  server: sessionServer,
                  transport: sessionTransport,
                  lastActive: Date.now(),
                  openPosts: 0,
                  packageId,
                });
                logger.debug("MCP session initialized", { sessionId, activeSessions: sessions.size });
              },
              onsessionclosed: (sessionId: string) => {
                sessions.delete(sessionId);
                sessionServer.close().catch(() => {});
                logger.debug("MCP session closed", { sessionId, activeSessions: sessions.size });
              },
            });
            await sessionServer.connect(sessionTransport);
            await sessionTransport.handleRequest(req, res, req.body);
            return;
          }

          // Non-initialize requests: route by session ID
          // Express lowercases headers; MCP SDK sends 'Mcp-Session-Id' which becomes 'mcp-session-id'
          const sessionId = req.headers['mcp-session-id'] as string | undefined;
          if (!sessionId) {
            res.status(400).json({ error: "Bad Request: Mcp-Session-Id header is required" });
            return;
          }

          const session = sessions.get(sessionId);
          if (!session || session.packageId !== packageId) {
            res.status(404).json({ error: "Session not found" });
            return;
          }

          session.lastActive = Date.now();
          if (req.method === "POST") {
            session.openPosts++;
            res.once("close", () => {
              session.openPosts--;
              session.lastActive = Date.now();
            });
          }
          await session.transport.handleRequest(req, res, req.body);
        } catch (error) {
          logger.error("Failed to handle MCP request", {
            error: formatError(error),
          });
          if (!res.headersSent) {
            res.status(500).json({ error: "Internal server error" });
          }
        }
      };

      app.post("/mcp/packages/:id", mcpHandler);
      app.get("/mcp/packages/:id", mcpHandler);
      app.delete("/mcp/packages/:id", mcpHandler);
      app.post("/mcp", mcpHandler);
      app.get("/mcp", mcpHandler);
      app.delete("/mcp", mcpHandler);

      // watchdog is started after the listener is up (below).
      let watchdogHandle: WatchdogHandle | null = null;

      // Re-entrancy guard: concurrent owner_dead + SIGTERM must not double-teardown.
      let shutdownInProgress = false;
      const shutdown = async (reason?: string) => {
        if (shutdownInProgress) return;
        shutdownInProgress = true;

        // Stop the owner-liveness watchdog before tearing down so it doesn't
        // re-trigger shutdown while we're already shutting down.
        watchdogHandle?.stop();

        logger.info("Shutting down HTTP server...", { reason });
        // FM6 (review F3): the teardown below runs AFTER drainRefreshesForShutdown()
        // sets the set-once refresh-shutdown flag. A teardown step that rejects
        // must never strand the router alive with that flag set — it would then
        // refuse every future refresh indefinitely (the app-managed path escalates
        // to SIGKILL, but owner-dead / standalone / SIGINT have no external
        // escalation). try/finally guarantees we always reach process.exit().
        try {
          // FM6: finish any in-flight single-use refresh-token rotation FIRST, so
          // its atomic persist completes before we tear anything down or exit.
          await drainRefreshesForShutdown();
          clearInterval(gcInterval);
          await configWatcher.stop();
          await catalogRefresher.dispose();
          httpServer.close(() => {
            logger.info("HTTP server closed");
          });
          for (const [id, entry] of sessions) {
            await entry.server.close().catch(() => {});
            sessions.delete(id);
          }
          logger.info("All MCP sessions closed");
          await registry.closeAll();
        } catch (error) {
          logger.error("Error during HTTP shutdown teardown; exiting anyway", {
            error: formatError(error),
          });
        } finally {
          process.exit(0);
        }
      };

      process.on("SIGINT", () => shutdown());
      process.on("SIGTERM", () => shutdown());
      registerShutdownRoute(app, {
        dnsRebindingGuard,
        ownerId: healthOwnerId,
        shutdown: (reason) => void shutdown(reason),
      });

      const httpServer = listenOnLoopback(app, port, () => {
        logger.info("Super MCP Router started successfully", {
          transport: "http",
          port,
          endpoint: `http://localhost:${port}/mcp`,
        });

        // Start the owner-liveness watchdog AFTER the listener is up.
        // Only activates when the three --rebel-owner-* flags were passed
        // (ownerInfo present); standalone super-mcp invocations are unaffected.
        if (ownerInfo) {
          watchdogHandle = startWatchdog({
            ownerPid: ownerInfo.ownerPid,
            ownerStartMs: ownerInfo.ownerStartMs,
            ownerId: ownerInfo.ownerId,
            onOwnerDead: () => shutdown("owner_dead"),
          });
        }
      }, (error) => {
        logger.error("Super MCP Router could not listen; exiting so Rebel starts it on another port", {
          port,
          error: formatError(error),
        });
        // Rethrown to the uncaught-exception handler, which flushes the log and
        // exits non-zero; Rebel's startup wait sees the exit and retries.
        throw error;
      });
      httpServer.requestTimeout = 0;
    } else {
      const server = createMcpServer();
      const stdioTransport = new StdioServerTransport();
      await server.connect(stdioTransport);

      logger.info("Super MCP Router started successfully", {
        transport: "stdio",
      });

      let watchdogHandle: WatchdogHandle | null = null;

      // Re-entrancy guard: concurrent owner_dead + SIGTERM must not double-teardown.
      let shutdownInProgress = false;
      const shutdown = async (reason?: string) => {
        if (shutdownInProgress) return;
        shutdownInProgress = true;

        watchdogHandle?.stop();
        logger.info("Shutting down...", { reason });
        // FM6 (review F3): try/finally guarantees process.exit() even if a
        // teardown step rejects, so a teardown error can't strand the router
        // alive with the refresh-shutdown flag set (refusing every refresh).
        try {
          // FM6: drain in-flight refresh-token rotation before teardown/exit.
          await drainRefreshesForShutdown();
          await configWatcher.stop();
          await catalogRefresher.dispose();
          await registry.closeAll();
        } catch (error) {
          logger.error("Error during stdio shutdown teardown; exiting anyway", {
            error: formatError(error),
          });
        } finally {
          process.exit(0);
        }
      };

      process.on("SIGINT", () => shutdown());
      process.on("SIGTERM", () => shutdown());

      // Start owner-liveness watchdog for stdio transport too.
      if (ownerInfo) {
        watchdogHandle = startWatchdog({
          ownerPid: ownerInfo.ownerPid,
          ownerStartMs: ownerInfo.ownerStartMs,
          ownerId: ownerInfo.ownerId,
          onOwnerDead: () => shutdown("owner_dead"),
        });
      }
    }
    
  } catch (error) {
    logger.fatal("Failed to start server", {
      error: formatError(error),
    });
    throw error;
  }
}
