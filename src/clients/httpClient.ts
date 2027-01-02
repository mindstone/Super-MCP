import { RequestQueueProgress } from './requestQueueProgress.js';
import { connectorRefused, relayToolProgress, type ChildToolCallContext } from '../fileReadProtocol.js';
import { ErrorCode, McpError, type ListResourcesResult } from "@modelcontextprotocol/sdk/types.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { TemporarilyUnavailableError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import PQueue from "p-queue";
import { getToolTimeout, McpClient, PackageConfig, ReadResourceResult } from "../types.js";
import { getLogger } from "../logging.js";
import { failDroppedAnswers } from "./failDroppedAnswers.js";
import { getMcpClientInfo } from "../clientIdentity.js";
import { SimpleOAuthProvider, RefreshOnlyOAuthProvider } from "../auth/providers/index.js";
import { OAUTH_REDIRECT_URI_REJECTED_CODE } from "../auth/authorizeProbe.js";
import { isAuthLikeError } from "../auth/authLikeVocabulary.js";
import type { OAuthErrorSummary, StaticOAuthCredentials } from "../auth/providers/simple.js";
import { runRefreshTransaction } from "../auth/refreshTransaction.js";
import { REFRESH_TEMPORARILY_UNAVAILABLE_MESSAGE } from "../auth/providers/simple.js";
import { oauthErrorLogText } from "../auth/oauthErrorLogging.js";

const logger = getLogger();

export type OAuthDiscoveryKind =
  | "protected-resource"
  | "authorization-server"
  | "openid-configuration"
  | "registration"
  | "jwks"
  | "token"
  | "other-well-known";

export type OAuthDiscoveryScope = "path-relative" | "origin";
export type OAuthDiscoveryStatusClass = "2xx" | "3xx" | "4xx" | "5xx" | "network-error";

export interface OAuthDiscoveryTraceEntry {
  kind: OAuthDiscoveryKind;
  scope: OAuthDiscoveryScope;
  statusClass: OAuthDiscoveryStatusClass;
  timestampMs: number;
}

/**
 * One attempt's authorize pre-flight probe verdict in the diagnostics
 * payload (REBEL-7F9 Stage 4). outcome/status/hint only — token/secret-free
 * by construction: hint is the fixed label or the mismatch-specific phrase
 * the classification matched (never the raw AS Location, which stays at
 * info-level logs per the Stage 3 refinement).
 */
export interface OAuthProbeVerdictTraceEntry {
  port: number;
  outcome: "accepted" | "rejected" | "inconclusive";
  status?: number;
  hint?: string;
}

/**
 * The full diagnostics payload serialized after
 * OAUTH_DISCOVERY_TRACE_ERROR_MARKER (REBEL-7F9 Stage 4 — the pre-Stage-4
 * payload was a bare OAuthDiscoveryTraceEntry[]; the desktop parser accepts
 * both shapes). All fields are token/secret-free by construction: redirect
 * URIs are loopback URLs (host+port+path, no query params read), and no
 * state/PKCE/code value participates anywhere.
 */
export interface OAuthDiagnosticsPayload {
  entries: OAuthDiscoveryTraceEntry[];
  /** The loopback port this client's callback server bound (or would bind). */
  callbackPort: number;
  /** The redirect_uris sent at DCR (undefined for static-cred connectors — no DCR). */
  dcrRedirectUris?: string[];
  /** The exact redirect_uri on the authorize URL the browser/probe was sent to. */
  authorizeRedirectUri?: string;
  /** Per-attempt probe verdicts (earlier retry attempts first, own last). */
  probeVerdicts: OAuthProbeVerdictTraceEntry[];
}

export const OAUTH_DISCOVERY_TRACE_ERROR_MARKER = "\n[super-mcp-oauth-discovery-trace:v1]";
const OAUTH_DISCOVERY_TRACE_CAPACITY = 10;

type OAuthDiscoveryClassification = Pick<OAuthDiscoveryTraceEntry, "kind" | "scope">;

const WELL_KNOWN_DISCOVERY_PATHS: ReadonlyArray<{
  path: string;
  kind: OAuthDiscoveryKind;
}> = [
  { path: "/.well-known/oauth-protected-resource", kind: "protected-resource" },
  {
    path: "/.well-known/oauth-authorization-server",
    kind: "authorization-server",
  },
  { path: "/.well-known/openid-configuration", kind: "openid-configuration" },
];

const OAUTH_ENDPOINT_PATHS: ReadonlyArray<{
  path: string;
  kind: OAuthDiscoveryKind;
}> = [
  { path: "/register", kind: "registration" },
  { path: "/jwks", kind: "jwks" },
  { path: "/token", kind: "token" },
];

function getRequestUrl(input: RequestInfo | URL): string | undefined {
  if (typeof input === "string") {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  if (typeof input === "object" && input !== null && "url" in input) {
    const url = (input as { url?: unknown }).url;
    return typeof url === "string" ? url : undefined;
  }
  return undefined;
}

/**
 * Classify OAuth discovery traffic without retaining any URL component.
 * Only the parsed pathname participates; hosts, queries, and fragments are discarded.
 */
export function classifyOAuthDiscoveryRequest(input: RequestInfo | URL): OAuthDiscoveryClassification | undefined {
  const rawUrl = getRequestUrl(input);
  if (!rawUrl) {
    return undefined;
  }

  let pathname: string;
  try {
    pathname = new URL(rawUrl, "https://invalid.local").pathname;
  } catch {
    return undefined;
  }

  for (const candidate of WELL_KNOWN_DISCOVERY_PATHS) {
    const markerIndex = pathname.indexOf(candidate.path);
    if (markerIndex === -1) {
      continue;
    }
    const trailingPath = pathname.slice(markerIndex + candidate.path.length);
    if (trailingPath !== "" && trailingPath !== "/" && !trailingPath.startsWith("/")) {
      continue;
    }
    return {
      kind: candidate.kind,
      scope: trailingPath === "" || trailingPath === "/" ? "origin" : "path-relative",
    };
  }

  const otherWellKnownIndex = pathname.indexOf("/.well-known/");
  if (otherWellKnownIndex !== -1) {
    const wellKnownPath = pathname.slice(otherWellKnownIndex + "/.well-known/".length);
    const segmentCount = wellKnownPath.split("/").filter(Boolean).length;
    if (segmentCount > 0) {
      return {
        kind: "other-well-known",
        scope: segmentCount > 1 ? "path-relative" : "origin",
      };
    }
  }

  for (const candidate of OAUTH_ENDPOINT_PATHS) {
    if (pathname === candidate.path || pathname.endsWith(candidate.path)) {
      return {
        kind: candidate.kind,
        scope: pathname === candidate.path ? "origin" : "path-relative",
      };
    }
  }

  return undefined;
}

function classifyOAuthDiscoveryStatus(status: unknown): OAuthDiscoveryStatusClass {
  if (typeof status !== "number") {
    return "network-error";
  }
  if (status >= 200 && status < 300) {
    return "2xx";
  }
  if (status >= 300 && status < 400) {
    return "3xx";
  }
  if (status >= 400 && status < 500) {
    return "4xx";
  }
  if (status >= 500 && status < 600) {
    return "5xx";
  }
  return "network-error";
}

/**
 * Wraps a fetch function to normalize Response objects from foreign realms.
 *
 * The MCP SDK's `parseErrorResponse()` uses `input instanceof Response` to
 * detect Response objects. This check fails when the fetch implementation
 * returns a Response from a different realm (e.g., undici vs native, or
 * bundled Node.js in Electron). When it fails, the SDK passes the raw object
 * to JSON.parse(), producing: "[object Response]" is not valid JSON.
 *
 * This wrapper detects the mismatch and re-creates the Response using
 * `globalThis.Response` so the SDK's instanceof check succeeds.
 */
function createResponseNormalizingFetch(
  baseFetch: typeof fetch,
  refreshOnly: boolean,
  onOAuthError?: (error: OAuthErrorSummary) => void,
  refreshProvider?: SimpleOAuthProvider,
  onOAuthDiscoveryRequest?: (
    classification: OAuthDiscoveryClassification,
    statusClass: OAuthDiscoveryStatusClass,
  ) => void,
): typeof fetch {
  // FOX-5952: expiry alone cannot make a token usable after the server refused it.
  let rejectedAccessToken: string | undefined;

  // OAuth refresh / code-exchange failures (invalid_grant, invalid_client, …) hit the
  // authorization server's token endpoint. Scope error capture to that endpoint so a
  // normal non-OK MCP/JSON-RPC API response that happens to carry a string `error`
  // field cannot be mis-attributed as an OAuth error in a later invalidation log.
  const isOAuthTokenEndpoint = (input: RequestInfo | URL): boolean => refreshProvider?.isTokenEndpoint(input) ?? false;

  const captureOAuthErrorIfPresent = async (response: Response): Promise<void> => {
    if (response.ok) {
      return;
    }

    try {
      const body = await response.clone().json();
      if (body && typeof body === "object") {
        const oauthBody = body as { error?: unknown; error_description?: unknown };
        if (typeof oauthBody.error !== "string") {
          return;
        }
        onOAuthError?.({
          error: oauthBody.error,
          ...(typeof oauthBody.error_description === "string"
            ? { error_description: oauthBody.error_description }
            : {}),
        });
      }
    } catch {
      // Ignore non-JSON or unreadable responses
    }
  };

  // Detect a refresh-token grant POST so the wrapper can run it as a
  // package-scoped atomic transaction (the rotation-race fix). Only the refresh
  // grant is intercepted; the authorization_code exchange and all other requests
  // flow through unchanged.
  const isRefreshGrantBody = (init?: RequestInit): boolean => {
    const body = init?.body;
    let params: URLSearchParams | undefined;
    if (body instanceof URLSearchParams) {
      params = body;
    } else if (typeof body === "string") {
      try {
        params = new URLSearchParams(body);
      } catch {
        return false;
      }
    }
    return params?.get("grant_type") === "refresh_token";
  };

  return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const discoveryClassification = classifyOAuthDiscoveryRequest(input);
    // Token-endpoint refresh POSTs run through the transactional path: re-read
    // disk under a per-package cross-process lock, short-circuit on a still-valid
    // disk token, present the freshest refresh token, and recover/clear on
    // invalid_grant. The transaction internally calls baseFetch, so the result
    // still flows through the normalization + error-capture below.
    const isRefresh = refreshProvider && isOAuthTokenEndpoint(input) && isRefreshGrantBody(init);
    const isSignIn = refreshProvider && isOAuthTokenEndpoint(input) && init?.body
      && new URLSearchParams(init.body as string).get('grant_type') === 'authorization_code';
    let response: unknown;
    try {
      response = isRefresh
        ? await runRefreshTransaction({ provider: refreshProvider, baseFetch, rejectedAccessToken }, input, init)
        : await baseFetch(input, init);
    } catch (error) {
      if (discoveryClassification) {
        onOAuthDiscoveryRequest?.(discoveryClassification, "network-error");
      }
      // Failed rotations clear tokens before throwing; leave those on the sign-in path.
      // An error that says it isn't retryable (a broken token-lock folder,
      // FOX-7670) isn't a busy service either: let it reach the sign-in path,
      // which gives the person a Reconnect card instead of a lasting error.
      const notRetryable = error !== null && typeof error === "object"
        && (error as { retryable?: unknown }).retryable === false;
      if (refreshOnly && isRefresh && !notRetryable && (await refreshProvider.tokens())?.refresh_token) {
        const cause = error !== null && typeof error === "object"
          ? error as { name?: unknown; code?: unknown; cause?: unknown }
          : undefined;
        const nestedCause = cause?.cause !== null && typeof cause?.cause === "object"
          ? cause.cause as { code?: unknown }
          : undefined;
        const code = typeof cause?.code === "string" || typeof cause?.code === "number"
          ? cause.code
          : nestedCause?.code;
        logger.warn("OAuth refresh temporarily unavailable", {
          package_id: refreshProvider.getPackageId(),
          name: typeof cause?.name === "string" ? cause.name.slice(0, 80).replace(/[\r\n]/g, " ") : undefined,
          code: typeof code === "string" || typeof code === "number"
            ? String(code).slice(0, 80).replace(/[\r\n]/g, " ")
            : undefined,
        });
        const temporaryError = new TemporarilyUnavailableError(REFRESH_TEMPORARILY_UNAVAILABLE_MESSAGE);
        temporaryError.cause = error;
        throw temporaryError;
      }
      throw error;
    }
    if (discoveryClassification) {
      const status =
        response !== null && typeof response === "object" && "status" in response
          ? (response as { status?: unknown }).status
          : undefined;
      onOAuthDiscoveryRequest?.(discoveryClassification, classifyOAuthDiscoveryStatus(status));
    }
    let normalizedResponse: Response;
    if (
      response !== null &&
      typeof response === 'object' &&
      'status' in response &&
      'headers' in response &&
      !(response instanceof Response)
    ) {
      // Cross-realm Response detected — re-wrap with globalThis.Response
      const r = response as { body?: ReadableStream | null; status: number; statusText?: string; headers: HeadersInit };
      normalizedResponse = new Response(r.body ?? null, {
        status: r.status,
        statusText: r.statusText ?? '',
        headers: new Headers(r.headers),
      });
    } else {
      normalizedResponse = response as Response;
    }

    if (isSignIn && normalizedResponse.ok) refreshProvider.markSignInExchange();
    if (normalizedResponse.status === 401) {
      const authorization = new Headers(init?.headers).get("authorization");
      const bearer = authorization?.match(/^Bearer\s+(.+)$/i);
      if (bearer) {
        rejectedAccessToken = bearer[1];
      }
    }

    if (isOAuthTokenEndpoint(input)) {
      await captureOAuthErrorIfPresent(normalizedResponse);
    }
    if (
      refreshOnly &&
      isRefresh &&
      (normalizedResponse.status >= 500 || normalizedResponse.status === 408 || normalizedResponse.status === 429) &&
      (await refreshProvider.tokens())?.refresh_token
    ) {
      // This SDK OAuthError bypasses auth()'s redirect fallback for this attempt only.
      logger.warn("OAuth refresh temporarily unavailable", {
        package_id: refreshProvider.getPackageId(),
        status: normalizedResponse.status,
      });
      const temporaryError = new TemporarilyUnavailableError(REFRESH_TEMPORARILY_UNAVAILABLE_MESSAGE);
      temporaryError.cause = normalizedResponse;
      throw temporaryError;
    }
    return normalizedResponse;
  }) as typeof fetch;
}

// HTTP transport can handle more concurrent requests than STDIO, but we still
// limit concurrency to prevent overwhelming upstream servers and to provide
// fair scheduling when multiple agents share the same MCP connection
const HTTP_CONCURRENCY = 5;

export interface HttpMcpClientOptions {
  oauthPort?: number;
  /**
   * Optional pre-configured OAuth provider.
   * If provided, this provider will be used instead of creating a new one.
   * This allows the caller to pre-generate state for CSRF protection.
   */
  oauthProvider?: SimpleOAuthProvider;
}

// Default timeout for connect() to prevent hanging on unresponsive OAuth
// discovery endpoints or slow MCP servers. Covers the full transport
// negotiation + OAuth token refresh cycle. Exported so the OAuth budget
// invariant test can assert the sum of inner legs stays inside the desktop
// host's outer authenticate budget.
export const CONNECT_TIMEOUT_MS = 30_000;

// Bounds the OAuth token exchange (transport.finishAuth) so a hung token
// endpoint fails fast instead of consuming the desktop host's whole outer
// authenticate budget (AUTHENTICATE_TOOL_TIMEOUT_MS in the app repo's
// src/core/services/signInCallTimeout.ts, which outer-bounds this leg plus the
// callback wait, post-exchange reconnect, and health check).
export const FINISH_AUTH_TIMEOUT_MS = 30_000;

// Machine code carried on the finishAuth timeout rejection so
// handleAuthenticate can classify it as a fatal outcome WITHOUT matching on
// message strings (audit F1, Stage 7 of the app repo's
// docs/plans/260728_mcp-connector-setup-failures: the message-only rejection
// was swallowed as non-fatal and reported as "auth_required").
export const OAUTH_FINISH_AUTH_TIMEOUT_CODE = "OAUTH_FINISH_AUTH_TIMEOUT";
export const OAUTH_CLIENT_REJECTED_CODE = "OAUTH_CLIENT_REJECTED";

// Re-exported so handleAuthenticate can import both OAuth machine codes from
// one place (the OAUTH_FINISH_AUTH_TIMEOUT_CODE precedent above). Defined in
// auth/authorizeProbe.ts to avoid an import cycle: auth/providers/simple.ts
// throws the coded error and is itself imported by this module.
export { OAUTH_REDIRECT_URI_REJECTED_CODE } from "../auth/authorizeProbe.js";

// Default SDK request timeout for listTools (env override:
// SUPER_MCP_LIST_TOOLS_TIMEOUT). Exported because healthCheck() delegates to
// listTools(), making this the bound on BOTH health-check legs of the
// authenticate pre-check path — a leg of the OAuth budget invariant
// (src/handlers/__tests__/oauthBudgetInvariant.test.ts).
export const LIST_TOOLS_TIMEOUT_MS = 10_000;

// The auth-like vocabulary lives in the auth/authLikeVocabulary.ts LEAF module
// so auth/authorizeProbe.ts can enforce the rejection-message contract at
// throw time without closing an authorizeProbe ↔ httpClient import cycle
// (runtime-safety F6). This client classifies only with isAuthLikeError.

export class HttpMcpClient implements McpClient {
  private client: Client;
  private transport?: SSEClientTransport | StreamableHTTPClientTransport;
  private packageId: string;
  private config: PackageConfig;
  private isConnected: boolean = false;
  private useOAuth: boolean = false;
  private oauthProvider?: OAuthClientProvider;
  private oauthPort: number;
  private requestQueue: PQueue;
  private queueProgress = new RequestQueueProgress();
  private queueAbort = new AbortController();
  private externalOAuthProvider?: SimpleOAuthProvider;
  private simpleOAuthProvider?: SimpleOAuthProvider;
  private usedSseFallback: boolean = false;
  private usedStreamableHttpFallback: boolean = false;
  private oauthDiscoveryTrace: OAuthDiscoveryTraceEntry[] = [];

  constructor(packageId: string, config: PackageConfig, options?: HttpMcpClientOptions) {
    this.packageId = packageId;
    this.config = config;
    this.oauthPort = options?.oauthPort ?? 5173;
    this.externalOAuthProvider = options?.oauthProvider;
    
    // Request queue to limit concurrent calls to this HTTP client
    this.requestQueue = new PQueue({ concurrency: HTTP_CONCURRENCY });
    
    logger.info("Created HTTP MCP client with request queue", {
      package_id: packageId,
      queue_concurrency: HTTP_CONCURRENCY,
    });
    
    this.client = new Client(
      getMcpClientInfo(),
      { capabilities: {} }
    );
  }
  
  private getStaticCredentials(): StaticOAuthCredentials | undefined {
    if (this.config.oauthClientId) {
      return {
        clientId: this.config.oauthClientId,
        clientSecret: this.config.oauthClientSecret,
      };
    }
    return undefined;
  }

  private getOAuthDiscoveryTrace(): OAuthDiscoveryTraceEntry[] {
    return this.oauthDiscoveryTrace.map((entry) => ({ ...entry }));
  }

  private recordOAuthDiscoveryRequest(
    classification: OAuthDiscoveryClassification,
    statusClass: OAuthDiscoveryStatusClass,
  ): void {
    this.oauthDiscoveryTrace.push({
      ...classification,
      statusClass,
      timestampMs: Date.now(),
    });
    if (this.oauthDiscoveryTrace.length > OAUTH_DISCOVERY_TRACE_CAPACITY) {
      this.oauthDiscoveryTrace.splice(0, this.oauthDiscoveryTrace.length - OAUTH_DISCOVERY_TRACE_CAPACITY);
    }
  }

  /**
   * Build the token/secret-free OAuth diagnostics payload (REBEL-7F9 Stage
   * 4): the discovery-trace entries PLUS the flow-level fields that make
   * the "Callback URL mismatch" class self-diagnosing — chosen callback
   * port, redirect_uris sent at DCR, the exact redirect_uri on the
   * authorize URL, and per-attempt probe verdicts. `priorProbeVerdicts`
   * lets authenticate.ts fold earlier retry attempts' verdicts into the
   * final payload: each attempt's provider/client only ever sees its own
   * verdict, so the retry loop aggregates them.
   */
  private buildOAuthDiagnosticsPayload(extras?: {
    priorProbeVerdicts?: OAuthProbeVerdictTraceEntry[];
  }): OAuthDiagnosticsPayload {
    const probeVerdicts: OAuthProbeVerdictTraceEntry[] = [
      ...(extras?.priorProbeVerdicts ?? []),
    ];
    const ownVerdict = this.simpleOAuthProvider?.getProbeVerdictForTrace();
    if (ownVerdict) {
      probeVerdicts.push({
        port: this.oauthPort,
        outcome: ownVerdict.outcome,
        status: ownVerdict.status,
        hint: ownVerdict.matchedPhrase,
      });
    }
    return {
      entries: this.getOAuthDiscoveryTrace(),
      callbackPort: this.oauthPort,
      dcrRedirectUris: this.simpleOAuthProvider?.getDcrRedirectUrisSent(),
      authorizeRedirectUri: this.simpleOAuthProvider?.getAuthorizeRedirectUri(),
      probeVerdicts,
    };
  }

  /**
   * Marker + serialized diagnostics payload for callers that must ride the
   * diagnostics on a NON-error string — authenticate.ts's auth_required
   * response message on the "redirect started, callback never arrived"
   * path, where no thrown error exists to attach to (connectWithOAuth
   * returned normally via the expected auth-like redirect swallow). The
   * desktop extracts and strips the suffix via
   * extractOAuthDiscoveryTraceFromError before display.
   */
  public getOAuthDiagnosticsSuffix(extras?: {
    priorProbeVerdicts?: OAuthProbeVerdictTraceEntry[];
  }): string {
    return `${OAUTH_DISCOVERY_TRACE_ERROR_MARKER}${JSON.stringify(
      this.buildOAuthDiagnosticsPayload(extras),
    )}`;
  }

  public attachOAuthDiscoveryTrace<T extends Error>(
    error: T,
    extras?: { priorProbeVerdicts?: OAuthProbeVerdictTraceEntry[] },
  ): T & { oauthDiscoveryTrace: OAuthDiscoveryTraceEntry[] } {
    const payload = this.buildOAuthDiagnosticsPayload(extras);
    const markerIndex = error.message.lastIndexOf(OAUTH_DISCOVERY_TRACE_ERROR_MARKER);
    const baseMessage = markerIndex === -1 ? error.message : error.message.slice(0, markerIndex);
    error.message = `${baseMessage}${OAUTH_DISCOVERY_TRACE_ERROR_MARKER}${JSON.stringify(payload)}`;
    Object.defineProperty(error, "oauthDiscoveryTrace", {
      configurable: true,
      enumerable: true,
      value: payload.entries,
      writable: false,
    });
    return error as T & { oauthDiscoveryTrace: OAuthDiscoveryTraceEntry[] };
  }

  /**
   * The one sign-in-needed error every HTTP exit throws, so the registry,
   * catalog and use_tool classify it by name whatever the SDK sent (an
   * empty-body 401 carries its status only in `.code`, FOX-9819).
   */
  private authRequiredError(cause: unknown): Error {
    const authError = new Error(
      `Authentication required. Use 'authenticate(package_id: "${this.packageId}")' to sign in.`,
      { cause },
    );
    authError.name = "UnauthorizedError";
    return authError;
  }

  /**
   * A transport-level auth failure from a request on a live session. A
   * JSON-RPC error the server answered with (McpError) is the connector's
   * own answer and keeps its text.
   */
  private isRequestAuthFailure(error: unknown): boolean {
    return !(error instanceof McpError) && isAuthLikeError(error);
  }

  private async recreateClientForSseFallback(reason: string): Promise<void> {
    logger.warn("Retrying OAuth bootstrap with SSE fallback", {
      package_id: this.packageId,
      reason,
    });

    try {
      await this.client.close();
    } catch (closeError) {
      logger.debug("Error closing client during OAuth SSE fallback (expected)", {
        package_id: this.packageId,
        error: closeError instanceof Error ? closeError.message : String(closeError),
      });
    }

    this.client = new Client(
      getMcpClientInfo(),
      { capabilities: {} }
    );
    this.transport = undefined;
    this.usedSseFallback = true;
    this.isConnected = false;
  }

  private async recreateClientForStreamableHttpFallback(reason: string): Promise<void> {
    logger.warn("Retrying OAuth bootstrap with Streamable HTTP fallback", {
      package_id: this.packageId,
      reason,
    });

    try {
      await this.client.close();
    } catch (closeError) {
      logger.debug("Error closing client during OAuth Streamable HTTP fallback (expected)", {
        package_id: this.packageId,
        error: closeError instanceof Error ? closeError.message : String(closeError),
      });
    }

    this.client = new Client(
      getMcpClientInfo(),
      { capabilities: {} }
    );
    this.transport = undefined;
    this.usedStreamableHttpFallback = true;
    this.isConnected = false;
  }

  private async initializeOAuthIfNeeded(forceOAuth: boolean = false) {
    if (this.config.oauth !== false && !this.oauthProvider) {
      // Use external provider if provided, otherwise create a new one
      const staticCreds = this.getStaticCredentials();
      const simpleProvider = this.externalOAuthProvider ?? new SimpleOAuthProvider(this.packageId, this.oauthPort, staticCreds);
      this.simpleOAuthProvider = simpleProvider;
      
      // Only initialize if we created it (external provider should already be initialized)
      if (!this.externalOAuthProvider) {
        await simpleProvider.initialize();
      }
      
      if (forceOAuth) {
        // Part B: Safety net - invalidate stale credentials on port mismatch
        // Only check when forceOAuth=true (explicit authenticate call)
        // Don't check on normal startup to avoid breaking refresh-only flows
        // IMPORTANT: Skip this check for external providers to avoid invalidating
        // state that was already captured by the caller (race condition fix)
        if (!this.externalOAuthProvider) {
          const invalidated = await simpleProvider.checkAndInvalidateOnPortMismatch();
          if (invalidated) {
            logger.info("OAuth credentials invalidated due to port mismatch, will re-register", {
              package_id: this.packageId,
              oauth_port: this.oauthPort
            });
          }
        }
        
        this.oauthProvider = simpleProvider;
        this.useOAuth = true;
        logger.debug("OAuth provider initialized for browser flow", { 
          package_id: this.packageId, 
          oauth_port: this.oauthPort,
          external_provider: !!this.externalOAuthProvider
        });
      } else {
        const tokens = await simpleProvider.tokens();
        
        if (tokens && tokens.access_token) {
          this.oauthProvider = new RefreshOnlyOAuthProvider(simpleProvider);
          this.useOAuth = true;
          logger.debug("OAuth provider initialized for refresh-only mode (no browser)", { package_id: this.packageId });
        } else {
          logger.debug("No OAuth tokens found, will connect without auth", { package_id: this.packageId });
        }
      }
    }
  }

  async connect(): Promise<void> {
    if (this.isConnected) {
      return;
    }

    if (this.queueAbort.signal.aborted) this.queueAbort = new AbortController();

    if (!this.config.base_url) {
      throw new Error("Base URL is required for HTTP MCP client");
    }

    await this.initializeOAuthIfNeeded(false);

    logger.info("Connecting to MCP server", {
      package_id: this.packageId,
      base_url: this.config.base_url,
      using_oauth: this.useOAuth,
    });

    this.transport = this.createTransport();

    try {
      await this.connectWithTimeout(this.client, this.transport);
      this.isConnected = true;

      logger.info("Successfully connected to MCP server", {
        package_id: this.packageId,
      });
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      
      // Detect transport negotiation errors that indicate the chosen transport
      // isn't supported by the server. Covers two error shapes:
      //   - StreamableHTTP-side: "Missing sessionId parameter", "HTTP 404",
      //     "405 Method Not Allowed" (from StreamableHTTPClientTransport)
      //   - SSE-side: "SSE error: Non-200 status code (404)" / "(405)" (from
      //     SSEClientTransport's SseError when the GET returns 404/405)
      // Narrow — 404/405 only; 401/auth, 5xx, and network errors are NOT
      // negotiation errors and must not trigger fallback.
      const isTransportNegotiationError = 
        errorMessage.includes("Missing sessionId parameter") ||
        errorMessage.includes("HTTP 404") ||
        errorMessage.includes("405 Method Not Allowed") ||
        errorMessage.includes("Non-200 status code (404)") ||
        errorMessage.includes("Non-200 status code (405)");
      
      // StreamableHTTP -> SSE fallback: only when currently using StreamableHTTP
      // (explicit http config, or already fallen back to StreamableHTTP) and not
      // already fallen back to SSE.
      const currentlyUsingStreamableHttp = this.config.transportType !== "sse" && !this.usedSseFallback;
      
      if (isTransportNegotiationError && currentlyUsingStreamableHttp) {
        logger.warn("Streamable HTTP transport failed, falling back to SSE transport", {
          package_id: this.packageId,
          original_error: oauthErrorLogText(error, errorMessage),
        });
        
        try {
          // Close the existing client before creating a new one
          try {
            await this.client.close();
          } catch (closeError) {
            logger.debug("Error closing client during SSE fallback (expected)", {
              package_id: this.packageId,
              error: closeError instanceof Error ? closeError.message : String(closeError)
            });
          }
          
          // Create a fresh client for the SSE transport
          this.client = new Client(
            getMcpClientInfo(),
            { capabilities: {} }
          );
          
          // Mark that we're using SSE fallback - this affects createTransport()
          this.usedSseFallback = true;
          
          // Create SSE transport and connect
          this.transport = this.createTransport();
          await this.connectWithTimeout(this.client, this.transport);
          this.isConnected = true;
          
          logger.info("Successfully connected to MCP server using SSE fallback", {
            package_id: this.packageId,
          });
          return;
        } catch (fallbackError) {
          const fallbackErrorMessage = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
          // Auth-like errors on the fallback leg are the EXPECTED OAuth-redirect
          // outcome (the SDK threw UnauthorizedError / "redirect initiated" after
          // redirectToAuthorization), not a fallback failure. Surface the original
          // error unwrapped so downstream classification (error name + message
          // substring in connectWithOAuth / registry / authenticate) survives SDK
          // message churn. Only genuine negotiation failures get the error-log +
          // "Transport negotiation failed" wrap.
          if (isAuthLikeError(fallbackError)) {
            logger.debug("SSE fallback reached OAuth redirect (expected)", {
              package_id: this.packageId,
              original_error: oauthErrorLogText(error, errorMessage),
              fallback_error: oauthErrorLogText(fallbackError, fallbackErrorMessage),
            });
            throw this.authRequiredError(fallbackError);
          }
          logger.error("SSE fallback also failed", {
            package_id: this.packageId,
            original_error: oauthErrorLogText(error, errorMessage),
            fallback_error: oauthErrorLogText(fallbackError, fallbackErrorMessage),
          });
          // Continue to throw the original error with fallback context
          throw new Error(
            `Transport negotiation failed. Original: ${errorMessage}. ` +
            `SSE fallback: ${fallbackErrorMessage}`,
            { cause: new AggregateError([error, fallbackError]) },
          );
        }
      }

      // SSE -> StreamableHTTP fallback (mirror): only for explicit-SSE configs that
      // hit a negotiation-shaped error on the SSE leg, and only once. This is the
      // root-cause fix for REBEL-75V: an explicit-SSE connector against a
      // StreamableHTTP-only server (post-2025-03-26 spec norm) is otherwise a
      // guaranteed dead end — the SSE GET 404/405s, OAuth discovery never runs,
      // and the asymmetric fallback above explicitly skipped explicit-SSE.
      const canFallBackToStreamableHttp =
        this.config.transportType === "sse" &&
        !this.usedSseFallback &&
        !this.usedStreamableHttpFallback;

      if (isTransportNegotiationError && canFallBackToStreamableHttp) {
        logger.warn("SSE transport failed, falling back to Streamable HTTP transport", {
          package_id: this.packageId,
          original_error: oauthErrorLogText(error, errorMessage),
        });

        try {
          try {
            await this.client.close();
          } catch (closeError) {
            logger.debug("Error closing client during Streamable HTTP fallback (expected)", {
              package_id: this.packageId,
              error: closeError instanceof Error ? closeError.message : String(closeError),
            });
          }

          this.client = new Client(
            getMcpClientInfo(),
            { capabilities: {} }
          );

          // Mark that we're using Streamable HTTP fallback - this affects
          // createTransport() and persists through finishOAuth()'s transport
          // recreation so the post-token-exchange connect uses the same transport.
          this.usedStreamableHttpFallback = true;

          this.transport = this.createTransport();
          await this.connectWithTimeout(this.client, this.transport);
          this.isConnected = true;

          logger.info("Successfully connected to MCP server using Streamable HTTP fallback", {
            package_id: this.packageId,
          });
          return;
        } catch (fallbackError) {
          const fallbackErrorMessage = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
          // Auth-like errors on the fallback leg are the EXPECTED OAuth-redirect
          // outcome (the SDK threw UnauthorizedError / "redirect initiated" after
          // redirectToAuthorization), not a fallback failure. Surface the original
          // error unwrapped so downstream classification (error name + message
          // substring in connectWithOAuth / registry / authenticate) survives SDK
          // message churn. Only genuine negotiation failures get the error-log +
          // "Transport negotiation failed" wrap. Mirrors the SSE-fallback branch
          // above.
          if (isAuthLikeError(fallbackError)) {
            logger.debug("Streamable HTTP fallback reached OAuth redirect (expected)", {
              package_id: this.packageId,
              original_error: oauthErrorLogText(error, errorMessage),
              fallback_error: oauthErrorLogText(fallbackError, fallbackErrorMessage),
            });
            throw this.authRequiredError(fallbackError);
          }
          logger.error("Streamable HTTP fallback also failed", {
            package_id: this.packageId,
            original_error: oauthErrorLogText(error, errorMessage),
            fallback_error: oauthErrorLogText(fallbackError, fallbackErrorMessage),
          });
          throw new Error(
            `Transport negotiation failed. Original: ${errorMessage}. ` +
            `Streamable HTTP fallback: ${fallbackErrorMessage}`,
            { cause: new AggregateError([error, fallbackError]) },
          );
        }
      }
      
      if (errorMessage.includes("Client ID mismatch")) {
        logger.error("OAuth tokens are invalid (Client ID mismatch)", {
          package_id: this.packageId,
          message: "Clearing invalid tokens and requiring re-authentication",
        });
        
        if (this.oauthProvider?.invalidateCredentials) {
          await this.oauthProvider.invalidateCredentials('all');
          logger.info("Invalidated OAuth credentials using SDK method", { package_id: this.packageId });
        }
        
        const authError = new Error(
          `OAuth tokens are invalid (Client ID mismatch). Tokens have been cleared.\n` +
          `Please run 'authenticate(package_id: "${this.packageId}")' to sign in again.`
        );
        authError.name = "InvalidTokenError";
        throw authError;
      }
      
      if (isAuthLikeError(error)) {
        logger.error("Authentication required for MCP server", {
          package_id: this.packageId,
          error: oauthErrorLogText(error, error instanceof Error ? error.name.slice(0, 80) : "unknown"),
          message: `Run 'authenticate(package_id: "${this.packageId}")' to connect`,
          oauth_configured: this.config.oauth === true,
          has_saved_tokens: this.useOAuth,
        });
        throw this.authRequiredError(error);
      }
      
      logger.error("Failed to connect to MCP server", {
        package_id: this.packageId,
        error: oauthErrorLogText(error, errorMessage),
      });
      throw error;
    }
  }

  private async connectWithTimeout(
    client: Client,
    transport: SSEClientTransport | StreamableHTTPClientTransport
  ): Promise<void> {
    const timeoutMs = Number(process.env.SUPER_MCP_CONNECT_TIMEOUT_MS) || CONNECT_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(Object.assign(new Error(`Connection timed out after ${timeoutMs}ms for package '${this.packageId}'`), { code: "ETIMEDOUT" })),
        timeoutMs
      );
    });
    const connectPromise = client.connect(transport);
    try {
      await Promise.race([connectPromise, timeout]);
    } finally {
      clearTimeout(timer!);
      connectPromise.catch(() => {});
    }
  }

  private createTransport(): SSEClientTransport | StreamableHTTPClientTransport {
    const url = new URL(this.config.base_url!);
    const options = this.getTransportOptions();
    
    // Use SSE transport if explicitly configured or if we previously fell back to SSE,
    // UNLESS we fell back from SSE to Streamable HTTP (usedStreamableHttpFallback),
    // in which case Streamable HTTP wins — including during finishOAuth()'s transport
    // recreation so the post-token-exchange connect uses the same transport.
    if (
      (this.config.transportType === "sse" || this.usedSseFallback) &&
      !this.usedStreamableHttpFallback
    ) {
      logger.debug("Using HTTP+SSE transport", { 
        package_id: this.packageId,
        reason: this.usedSseFallback ? "fallback" : "configured"
      });
      return new SSEClientTransport(url, options);
    } else {
      logger.debug("Using Streamable HTTP transport", {
        package_id: this.packageId,
        reason: this.usedStreamableHttpFallback ? "fallback" : "configured",
      });
      return new StreamableHTTPClientTransport(url, options);
    }
  }

  private getTransportOptions() {
    const options: any = {};
    
    if (this.oauthProvider) {
      options.authProvider = this.oauthProvider;
      logger.debug("OAuth provider added to transport", { package_id: this.packageId });
    }

    if (this.config.extra_headers) {
      options.requestInit = {
        headers: this.config.extra_headers
      };
    }

    // Workaround for MCP SDK's parseErrorResponse() using `instanceof Response`
    // which fails when the fetch implementation returns a Response from a different
    // realm (e.g., bundled Node.js in Electron, undici vs native). When instanceof
    // fails, the SDK passes the raw object to JSON.parse() producing:
    //   "[object Response]" is not valid JSON
    // This wrapper re-creates the Response using globalThis.Response when a mismatch
    // is detected, ensuring the SDK can properly read the response body.
    options.fetch = failDroppedAnswers(createResponseNormalizingFetch(
      fetch,
      this.oauthProvider instanceof RefreshOnlyOAuthProvider,
      (error) => {
        this.simpleOAuthProvider?.setLastOAuthError(error);
      },
      this.simpleOAuthProvider,
      (classification, statusClass) => {
        this.recordOAuthDiscoveryRequest(classification, statusClass);
      },
    ), (request) => getLogger().warn("Answer stream ended before the answer", { package_id: this.packageId, method: request.method, tool_name: request.params?.name }));

    return options;
  }

  private async enqueue<T>(job: (context?: ChildToolCallContext) => Promise<T>, context?: ChildToolCallContext): Promise<T> {
    const signal = this.queueAbort.signal;
    const progress = context ? this.queueProgress.track(context, this.requestQueue.pending >= this.requestQueue.concurrency, this.config) : undefined;
    try {
      return await this.requestQueue.add(async () => {
        signal.throwIfAborted();
        context?.signal?.throwIfAborted();
        progress?.admit();
        try { return await job(progress?.context); }
        finally { this.queueProgress.moved(); }
      });
    } finally { progress?.dispose(); }
  }

  async listTools(waiting?: ChildToolCallContext): Promise<any[]> {
    if (!this.isConnected) {
      throw new Error(`Package '${this.packageId}' is not connected`);
    }

    const timeout = parseInt(process.env.SUPER_MCP_LIST_TOOLS_TIMEOUT || String(LIST_TOOLS_TIMEOUT_MS));

    logger.info("Listing tools from HTTP MCP", {
      package_id: this.packageId,
      timeout_ms: timeout,
      queue_size: this.requestQueue.size,
      queue_pending: this.requestQueue.pending,
    });

    return this.enqueue(async () => {
      try {
        const response = await this.client.listTools(undefined, { timeout });
        return response.tools || [];
      } catch (error) {
        logger.error("Failed to list tools", {
          package_id: this.packageId,
          error: oauthErrorLogText(error, error instanceof Error ? error.message : String(error)),
        });
        throw this.isRequestAuthFailure(error) ? this.authRequiredError(error) : error;
      }
    }, waiting) as Promise<any[]>;
  }

  async callTool(name: string, args: any, context: ChildToolCallContext = { readMode: "unnegotiated" }): Promise<any> {
    if (!this.isConnected) {
      throw new Error(`Package '${this.packageId}' is not connected`);
    }

    // Matches the outer SDK's 90-minute idle backstop; raw progress renews it.
    // The env var overrides the default.
    const timeout = getToolTimeout(this.config);
    const inboxFilingCall = this.packageId === "RebelInbox" || this.packageId === "RebelAutomations"
      ? context.metadata?.["rebel/inboxFilingCall"]
      : undefined;

    logger.info("Calling tool on HTTP MCP", {
      package_id: this.packageId,
      tool_name: name,
      timeout_ms: timeout,
      queue_size: this.requestQueue.size,
      queue_pending: this.requestQueue.pending,
    });

    return this.enqueue(async (queuedContext) => {
      context.signal?.throwIfAborted();
      try {
        const response = await relayToolProgress(queuedContext!, timeout, options => {
          if (context.connectorDispatch) context.connectorDispatch.started = true;
          return this.client.callTool({
            name,
            arguments: args || {},
            ...(typeof inboxFilingCall === "string" ? { _meta: { "rebel/inboxFilingCall": inboxFilingCall } } : {}),
          }, undefined, {
            timeout,
            ...options,
          });
        }, this.client.transport);
        if (context.connectorDispatch) context.connectorDispatch.refused = connectorRefused(response);
        return response;
      } catch (error) {
        logger.error("Tool call failed", {
          package_id: this.packageId,
          tool_name: name,
          error: oauthErrorLogText(error, error instanceof Error ? error.message : String(error)),
        });
        throw this.isRequestAuthFailure(error) ? this.authRequiredError(error) : error;
      }
    }, context);
  }

  async close(): Promise<void> {
    this.queueAbort.abort(new McpError(ErrorCode.ConnectionClosed, "Connection closed"));
    logger.info("Closing HTTP MCP client", {
      package_id: this.packageId,
      queue_size: this.requestQueue.size,
      queue_pending: this.requestQueue.pending,
    });

    try {
      await this.client.close();
      this.isConnected = false;
    } catch (error) {
      logger.error("Error closing client", {
        package_id: this.packageId,
        error: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  async healthCheck(waiting?: ChildToolCallContext): Promise<"ok" | "error" | "needs_auth"> {
    if (!this.isConnected) {
      return "needs_auth";
    }

    try {
      await this.listTools(waiting);
      return "ok";
    } catch (error) {
      // A caller that left while the listing waited says nothing about the connector.
      if (waiting?.signal?.aborted) throw error;
      if (isAuthLikeError(error)) {
        return "needs_auth";
      }
      return "error";
    }
  }

  async requiresAuth(): Promise<boolean> {
    return this.config.oauth === true;
  }

  async isAuthenticated(): Promise<boolean> {
    return this.isConnected;
  }

  async listResources(): Promise<ListResourcesResult> {
    return this.enqueue(() => this.client.listResources()) as Promise<ListResourcesResult>;
  }

  async readResource(uri: string): Promise<ReadResourceResult> {
    if (!this.isConnected) {
      throw new Error(`Package '${this.packageId}' is not connected`);
    }

    logger.info("Reading resource from HTTP MCP", {
      package_id: this.packageId,
      uri,
      queue_size: this.requestQueue.size,
      queue_pending: this.requestQueue.pending,
    });

    return this.enqueue(async () => {
      try {
        const response = await this.client.readResource({ uri });
        return response;
      } catch (error) {
        logger.error("Failed to read resource", {
          package_id: this.packageId,
          uri,
          error: oauthErrorLogText(error, error instanceof Error ? error.message : String(error)),
        });
        throw error;
      }
    }) as Promise<ReadResourceResult>;
  }

  supportsResources(): boolean {
    // The MCP SDK Client doesn't expose server capabilities directly,
    // so we optimistically assume resources are supported and let the
    // request fail if they're not. This is consistent with how tools work.
    return true;
  }

  hasPendingRequests(): boolean {
    return this.requestQueue.pending > 0 || this.requestQueue.size > 0;
  }

  async connectWithOAuth(): Promise<void> {
    this.oauthDiscoveryTrace = [];
    await this.initializeOAuthIfNeeded(true);
    
    this.useOAuth = true;
    this.isConnected = false;
    
    try {
      await this.connect();
      this.isConnected = true;
    } catch (error) {
      let authError = error instanceof Error ? error : new Error(String(error));

      if (isAuthLikeError(authError) &&
          !this.simpleOAuthProvider?.hasStartedRedirect() &&
          this.config.transportType !== "sse" &&
          !this.usedSseFallback) {
        await this.recreateClientForSseFallback(oauthErrorLogText(authError, authError.message));
        try {
          await this.connect();
          this.isConnected = true;
          return;
        } catch (sseError) {
          authError = sseError instanceof Error ? sseError : new Error(String(sseError));
        }
      }

      // Mirror: explicit-SSE configs that hit an auth-like error on the SSE leg
      // (without having started a redirect) retry once via Streamable HTTP. This is
      // the connectWithOAuth() counterpart to the connect() SSE->StreamableHTTP
      // negotiation-error fallback. ONE retry only; no fallback if a redirect
      // already started or a prior fallback already fired.
      //
      // Defensive mirror of the pre-existing StreamableHTTP->SSE branch above
      // (:945-957). In the common shapes this branch is effectively unreachable:
      // for a negotiation-shaped SSE 404/405, connect()'s own SSE->StreamableHTTP
      // fallback fires first and sets usedStreamableHttpFallback (so the
      // `!usedStreamableHttpFallback` guard below is false); for an SSE 401, the
      // SDK's _authThenStart runs auth() and either starts a redirect
      // (hasStartedRedirect() true -> guard false) or throws a non-auth-like
      // discovery/DCR error (first condition false). The one shape it would catch
      // is an auth-like error on the SSE leg without a started redirect and
      // without the negotiation fallback having fired — kept as a defensive
      // counterpart to the symmetric pre-existing branch. No test: no confirmed
      // real firing shape.
      if (isAuthLikeError(authError) &&
          !this.simpleOAuthProvider?.hasStartedRedirect() &&
          this.config.transportType === "sse" &&
          !this.usedSseFallback &&
          !this.usedStreamableHttpFallback) {
        await this.recreateClientForStreamableHttpFallback(oauthErrorLogText(authError, authError.message));
        try {
          await this.connect();
          this.isConnected = true;
          return;
        } catch (httpError) {
          authError = httpError instanceof Error ? httpError : new Error(String(httpError));
        }
      }

      // Pre-browser probe rejection (REBEL-7F9 Stage 3): an EXPECTED outcome on
      // strict allow-list authorization servers, classified by machine code —
      // never by message text, and deliberately NOT auth-like vocabulary (the
      // auth-like branch below would swallow it and hang the callback wait).
      // Rethrown with the discovery trace so authenticate.ts can advance the
      // port-retry loop; the .code survives on the same error object.
      if ((authError as NodeJS.ErrnoException).code === OAUTH_REDIRECT_URI_REJECTED_CODE) {
        logger.info("Authorize URL rejected by provider (pre-browser probe)", {
          package_id: this.packageId,
        });
        throw this.attachOAuthDiscoveryTrace(authError);
      }

      if (isAuthLikeError(authError)) {
        logger.debug("OAuth redirect initiated or auth needed (expected)", {
          package_id: this.packageId,
          error: oauthErrorLogText(authError, authError.message)
        });
      } else {
        logger.error("Unexpected error during OAuth connect", {
          package_id: this.packageId,
          error: oauthErrorLogText(authError, authError.message)
        });
        throw this.attachOAuthDiscoveryTrace(authError);
      }
    }
  }

  async finishOAuth(authCode: string): Promise<void> {
    if (!this.transport) {
      throw new Error("Transport not initialized");
    }

    logger.info("Finishing OAuth with authorization code", { 
      package_id: this.packageId,
      has_code: !!authCode 
    });

    if ('finishAuth' in this.transport && typeof this.transport.finishAuth === 'function') {
      // finishAuth has no timeout of its own; unbounded, a hung token endpoint
      // would eat the desktop host's outer authenticate budget and report the
      // user's completed sign-in as a timeout.
      const provider = this.simpleOAuthProvider;
      const invalidationsBeforeFinish = provider?.allCredentialsInvalidationCount;
      const finishAuthPromise = Promise.resolve(this.transport.finishAuth(authCode)).catch((error: unknown) => {
        // Only this exchange's rejection is classified; a timeout winner settles
        // the separate race, and marker-clear/reconnect failures come later.
        // Earlier invalidations are baseline; the timeout-code passthrough is defensive.
        // One provider per sign-in attempt means an 'all' invalidation in this
        // window is the SDK's client-rejection retry.
        if ((error as { code?: unknown } | null)?.code === OAUTH_FINISH_AUTH_TIMEOUT_CODE) throw error;
        if (provider && provider.allCredentialsInvalidationCount !== invalidationsBeforeFinish) {
          throw Object.assign(new Error(OAUTH_CLIENT_REJECTED_CODE, { cause: error }), {
            code: OAUTH_CLIENT_REJECTED_CODE,
          });
        }
        throw error;
      });
      let finishAuthTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          finishAuthPromise,
          new Promise<never>((_, reject) => {
            finishAuthTimer = setTimeout(() => {
              const timeoutError = new Error(
                `OAuth token exchange timed out after ${FINISH_AUTH_TIMEOUT_MS}ms`
              );
              // Machine-classifiable marker — handleAuthenticate keys its fatal
              // classification off this code, never the message text.
              (timeoutError as NodeJS.ErrnoException).code = OAUTH_FINISH_AUTH_TIMEOUT_CODE;
              reject(timeoutError);
            }, FINISH_AUTH_TIMEOUT_MS);
          }),
        ]);
      } finally {
        if (finishAuthTimer !== undefined) {
          clearTimeout(finishAuthTimer);
        }
        // Suppress a late rejection from the losing promise after a timeout win
        finishAuthPromise.catch(() => {});
      }
      logger.info("OAuth token exchange completed", { package_id: this.packageId });

      // A completed browser re-auth means any prior dead-grant marker is now
      // stale — clear it so the host stops surfacing a reconnect prompt for a
      // connector that just reconnected. The refresh path clears the marker on a
      // successful rotation (refreshTransaction.ts); this is the sibling clear
      // for the interactive authorization-code path, which persists tokens via
      // the SDK's saveTokens() (which does NOT itself clear the marker). Gated on
      // the marker existing, so the common first-time-connect path is a no-op.
      await this.simpleOAuthProvider?.clearNeedsReconnectMarker();

      // From here on the client holds tokens, so it runs as start-up does:
      // refresh allowed, browser blocked, and a temporary token-server failure
      // stays temporary instead of reading as "sign in again" (FOX-7609).
      if (this.simpleOAuthProvider) {
        this.oauthProvider = new RefreshOnlyOAuthProvider(this.simpleOAuthProvider);
      }

      try {
        try {
          await this.client.close();
        } catch (closeError) {
          logger.debug("Error closing client (expected)", {
            package_id: this.packageId,
            error: closeError instanceof Error ? closeError.message : String(closeError)
          });
        }
        
        this.client = new Client(
          getMcpClientInfo(),
          { capabilities: {} }
        );
        
        this.transport = this.createTransport();
        
        await this.connectWithTimeout(this.client, this.transport);
        this.isConnected = true;
        logger.info("Client connected successfully with OAuth tokens", { package_id: this.packageId });
      } catch (error) {
        logger.error("Failed to connect after OAuth", {
          package_id: this.packageId,
          error: oauthErrorLogText(error, error instanceof Error ? error.message : String(error))
        });
        this.isConnected = false;
        throw error;
      }
    } else {
      throw new Error("Transport doesn't support OAuth finishAuth");
    }
  }
}
