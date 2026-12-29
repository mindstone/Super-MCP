import { StdioMcpClient } from "../clients/stdioClient.js";
import type { McpClient } from "../types.js";
import { PackageRegistry } from "../registry.js";
import { Catalog, type CatalogRefreshController } from "../catalog.js";
import { getLogger } from "../logging.js";
import { checkPortAvailable, findAvailablePortFromCandidates, getOAuthCallbackPortCandidates, getOAuthCallbackRetryCandidates } from "../utils/portFinder.js";
import { OAUTH_BROWSER_UNAVAILABLE_CODE, SimpleOAuthProvider } from "../auth/providers/simple.js";
import { OAUTH_CLIENT_REJECTED_CODE, OAUTH_FINISH_AUTH_TIMEOUT_CODE, OAUTH_REDIRECT_URI_REJECTED_CODE } from "../clients/httpClient.js";
import type { OAuthProbeVerdictTraceEntry } from "../clients/httpClient.js";
import { buildRedirectUriRejectedError, isAuthorizeProbeDisabled, type AuthorizeProbeVerdict } from "../auth/authorizeProbe.js";
import { formatError } from "../utils/formatError.js";
import { oauthErrorLogText } from "../auth/oauthErrorLogging.js";
import { coerceStringifiedBoolean } from "../utils/normalizeInput.js";
import { getValidator } from "../validator.js";
import { assertToolAccess } from "../toolAccess.js";

const logger = getLogger();
const STDIO_AUTH_DELEGATION_TIMEOUT_MS = 60_000;

// Budget legs of the wait_for_completion OAuth path. The desktop host bounds the
// WHOLE handleAuthenticate call with AUTHENTICATE_TOOL_TIMEOUT_MS (app repo:
// src/core/services/signInCallTimeout.ts) — if you change any constant here, or
// FINISH_AUTH_TIMEOUT_MS / CONNECT_TIMEOUT_MS / LIST_TOOLS_TIMEOUT_MS in
// ../clients/httpClient.ts, or REGISTRY_CONNECT_ATTEMPTS in ../registry.ts, the
// desktop constant and src/handlers/__tests__/oauthBudgetInvariant.test.ts must
// move with it. The pre-check leg is branch-aware: registry.getClient() may
// health-check a cached client (LIST_TOOLS_TIMEOUT_MS) and reconnect with one
// retry (REGISTRY_CONNECT_ATTEMPTS × CONNECT_TIMEOUT_MS) BEFORE the handler's
// own health check + listTools race below.
// 5 minutes — OAuth flows can take time (login, 2FA, permissions review,
// workspace selection).
export const OAUTH_CALLBACK_TIMEOUT_MS = 300_000;
export const HEALTH_CHECK_TIMEOUT_MS = 20_000;

// Bounded port retry on classified authorize-probe rejections (REBEL-7F9
// Stage 3). Rejected attempts die at the probe (≤ AUTHORIZE_PROBE_TIMEOUT_MS),
// so the retry legs are cheap; the 300s callback wait applies exactly ONCE
// (accepted attempt or browser-floor attempt — recall#2 F4). The grown budget
// invariant (oauthBudgetInvariant.test.ts) models BOTH paths against the
// desktop's AUTHENTICATE_TOOL_TIMEOUT_MS: the accepted-attempt path
// ((MAX_PORT_ATTEMPTS - 1) fast legs + one full attempt = 562s, ~58s margin —
// the margin that protects slow legitimate logins) AND the uniform-rejection
// floor path (MAX_PORT_ATTEMPTS fast legs + the floor attempt's setup + one
// full attempt = 599s, ~21s margin — the true no-progress worst case).
export const MAX_PORT_ATTEMPTS = 3;

// Outcome of one retry-loop attempt. "response" is terminal (success or a
// classified error); "rejected" is a classified authorize-probe rejection
// (advance the port); "pending" is today's non-fatal fall-through (callback
// wait ended without a code, e.g. the 300s timeout — the bottom of
// handleAuthenticate reports auth_required for it).
type AttemptOutcome =
  | { kind: "response"; response: any }
  | { kind: "rejected"; verdict: AuthorizeProbeVerdict; httpClient: any }
  | { kind: "pending"; httpClient: any; diagnosticsSuffix?: string };

// Defaults for the pre-check listTools race (env override:
// SUPER_MCP_LIST_TOOLS_TIMEOUT_MS). Windows needs a longer default because of
// antivirus/firewall checks on cold-start; the Windows value is the worst case
// the OAuth budget invariant sums.
export const PRE_CHECK_LIST_TOOLS_TIMEOUT_WINDOWS_MS = 30_000;
export const PRE_CHECK_LIST_TOOLS_TIMEOUT_DEFAULT_MS = 10_000;

type AuthDelegationToolCandidate = {
  name?: unknown;
  inputSchema?: unknown;
  input_schema?: unknown;
};

type NamedAuthDelegationToolCandidate = AuthDelegationToolCandidate & { name: string };

function getInputSchema(tool: AuthDelegationToolCandidate): unknown {
  return tool.inputSchema ?? tool.input_schema;
}

function getRequiredArguments(inputSchema: unknown): unknown {
  if (!inputSchema || typeof inputSchema !== "object" || Array.isArray(inputSchema)) {
    return undefined;
  }

  return (inputSchema as { required?: unknown }).required;
}

export function isEligibleForZeroArgAuthDelegation(
  tool: AuthDelegationToolCandidate,
): tool is NamedAuthDelegationToolCandidate {
  if (typeof tool.name !== "string") {
    return false;
  }

  if (tool.name !== "authenticate" && !tool.name.startsWith("authenticate_")) {
    return false;
  }

  // Eligible only if the tool can actually be invoked with `{}`. Answer that by
  // validating an empty arg object against the tool's own input schema using the
  // same Ajv validator Super-MCP enforces at call time — so this catches not just
  // top-level `required`, but `$ref` / `anyOf` / `oneOf` / `allOf` / `minProperties`
  // shapes where `{}` is invalid WITHOUT a top-level `required`. No schema → no
  // constraints → eligible. A malformed/uncompilable schema → ineligible (fail closed).
  const schema = getInputSchema(tool);
  if (schema === undefined || schema === null) {
    return true;
  }
  try {
    return getValidator().validate(schema, {}).valid;
  } catch {
    return false;
  }
}

function requiredArgsForMessage(tool: AuthDelegationToolCandidate): string[] {
  const required = getRequiredArguments(getInputSchema(tool));
  if (!Array.isArray(required)) {
    return [];
  }

  return required.filter((arg): arg is string => typeof arg === "string");
}

/** The host's standing Blocks on this connector's sign-in tools, and what to tell the person. */
export type SignInBlocks = { tools: "every" | readonly string[]; reason: string };

/** Why the chosen sign-in tool may not run: the checks `use_tool` makes, then the person's Blocks. */
function signInRefusal(
  registry: PackageRegistry,
  package_id: string,
  toolName: string,
  signInBlocks: SignInBlocks | undefined,
): string | undefined {
  try {
    assertToolAccess(registry, package_id, toolName);
  } catch (error) {
    return formatError(error);
  }
  return signInBlocks && (signInBlocks.tools === "every" || signInBlocks.tools.includes(toolName))
    ? signInBlocks.reason
    : undefined;
}

async function handleAuthenticateCore(
  input: { package_id: string; wait_for_completion?: boolean; force?: boolean },
  registry: PackageRegistry,
  catalog: Catalog,
  signInBlocks: SignInBlocks | undefined,
): Promise<any> {
  let { package_id, wait_for_completion = true, force = false } = input;

  // Normalize inputs that the model may have stringified (upstream Claude model bug).
  // See: anthropics/claude-code#25865
  wait_for_completion = coerceStringifiedBoolean(wait_for_completion, {
    handler: "authenticate",
    field: "wait_for_completion",
  }) as typeof wait_for_completion;
  force = coerceStringifiedBoolean(force, { handler: "authenticate", field: "force" }) as typeof force;
  
  logger.info("=== AUTHENTICATE START ===", { 
    package_id,
    wait_for_completion,
    force,
    timestamp: new Date().toISOString(),
  });
  
  const pkg = registry.getPackage(package_id);
  if (!pkg) {
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            package_id,
            status: "error",
            error: "Package not found",
          }, null, 2),
        },
      ],
      isError: false,
    };
  }

  if (pkg.transport === "http" && pkg.oauth !== false && wait_for_completion === false) {
    wait_for_completion = true;
    logger.warn("OAuth package received wait_for_completion:false — coerced to true; saveless callback path is unsafe for OAuth", {
      package_id,
    });
  }
  
  const homed = registry.isPackageHomed?.(package_id) === true;
  if (homed && pkg.transport === "http" && pkg.oauth) force = true;

  if (pkg.transport === "stdio") {
    let localClient: McpClient | undefined;
    try {
      if (homed) {
        localClient = new StdioMcpClient(package_id, pkg);
        await localClient.connect();
      }
      const client = localClient ?? await registry.getClient(package_id);
      const tools = await client.listTools();
      const authTools = tools.filter(
        (t: AuthDelegationToolCandidate): t is NamedAuthDelegationToolCandidate =>
          typeof t?.name === "string" &&
          (t.name === "authenticate" || t.name.startsWith("authenticate_")),
      );
      const authTool = authTools.find(isEligibleForZeroArgAuthDelegation);

      if (!authTool && authTools.length > 0) {
        const ineligibleTools = authTools.map((tool) => ({
          tool: tool.name,
          required: requiredArgsForMessage(tool),
        }));
        logger.warn("Stdio auth tools require arguments; refusing zero-arg generic delegation", {
          package_id,
          tools: ineligibleTools,
        });

        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                package_id,
                status: "error",
                error:
                  "This connector's authentication tool needs additional information, so Rebel cannot start it automatically. Please reconnect this connector from Settings.",
                ineligible_auth_tools: ineligibleTools,
              }, null, 2),
            },
          ],
          isError: true,
        };
      }

      if (authTool) {
        const refusal = signInRefusal(registry, package_id, authTool.name, signInBlocks);
        if (refusal !== undefined) {
          return {
            content: [{ type: "text", text: JSON.stringify({ package_id, status: "error", error: refusal }, null, 2) }],
            isError: true,
          };
        }
        logger.info("Delegating to stdio package's auth tool", {
          package_id,
          tool: authTool.name,
        });
        let timeoutHandle: NodeJS.Timeout | null = null;
        const timeoutPromise = new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => {
            reject(
              new Error(
                `Delegated stdio auth tool timed out after ${STDIO_AUTH_DELEGATION_TIMEOUT_MS}ms`,
              ),
            );
          }, STDIO_AUTH_DELEGATION_TIMEOUT_MS);
        });

        try {
          return await Promise.race([
            client.callTool(authTool.name, {}, { readMode: { version: 1, mode: "standalone" } }),
            timeoutPromise,
          ]);
        } catch (err) {
          const error = formatError(err);
          const timedOut =
            typeof error === "string" &&
            error.includes(
              `timed out after ${STDIO_AUTH_DELEGATION_TIMEOUT_MS}ms`,
            );

          logger.warn(
            timedOut
              ? "Delegated stdio auth tool timed out"
              : "Failed to delegate to stdio auth tool",
            {
              package_id,
              tool: authTool.name,
              error,
            },
          );

          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  package_id,
                  status: "error",
                  error: `Authentication delegation failed: ${error}`,
                  delegated_tool: authTool.name,
                }, null, 2),
              },
            ],
            isError: true,
          };
        } finally {
          if (timeoutHandle) {
            clearTimeout(timeoutHandle);
          }
        }
      }
    } catch (err) {
      logger.warn("Failed to delegate to stdio auth tool, falling back to legacy response", {
        package_id,
        error: formatError(err),
      });
    } finally {
      await localClient?.close();
    }

    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            package_id,
            status: "success",
            message: "Package does not expose an authentication tool — no action needed.",
          }, null, 2),
        },
      ],
      isError: false,
    };
  }

  if (!force && pkg.transport === "http" && pkg.oauth !== false) {
    const markerState =
      await SimpleOAuthProvider.readNeedsReconnectMarkerState(package_id);
    if (markerState.state === "present") {
      // The durable dead-grant marker is more authoritative than a cached
      // client's health/tool probe, so reuse the existing forced-auth path.
      force = true;
    } else if (markerState.state === "read-error") {
      logger.warn("Could not read OAuth reconnect marker", {
        code: markerState.code,
      });
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              package_id,
              status: "error",
              error: "Could not verify the package's authentication state. Please try again.",
            }, null, 2),
          },
        ],
        isError: true,
      };
    }
  }
  
  const clients = homed ? new Map<string, any>() : (registry as any).clients as Map<string, any>;
  if (force) {
    logger.info("Force re-auth requested, skipping health check", { package_id });
    
    // Close and remove existing client to release resources
    const existingClient = clients.get(package_id);
    if (existingClient) {
      try {
        await existingClient.close();
      } catch (err) {
        logger.debug("Error closing existing client during force re-auth", {
          package_id,
          error: formatError(err),
        });
      }
      clients.delete(package_id);
    }
    
    // Invalidate stored OAuth tokens so the new flow starts fresh.
    // Port is irrelevant for credential invalidation (operates on files by package_id).
    try {
      const tempProvider = new SimpleOAuthProvider(package_id, 5173);
      await tempProvider.initialize();
      await tempProvider.invalidateCredentials('all');
      if (homed && await tempProvider.tokens()) throw new Error("Could not clear the previous sign-in. Please try connecting again.");
      logger.info("Invalidated stored OAuth credentials", { package_id });
    } catch (err) {
      if (homed) throw err;
      logger.debug("No stored credentials to invalidate", {
        package_id,
        error: formatError(err),
      });
    }
    
    catalog.clearPackage(package_id);
  }
  
  if (!force) {
  try {
    logger.info("Checking if already authenticated", { package_id });
    const client = await registry.getClient(package_id);
    const health = client.healthCheck ? await client.healthCheck() : "ok";
    logger.info("Client health check", { package_id, health });
    
    if (health === "ok") {
      try {
        logger.info("Testing tool access", { package_id });
        // Timeout to prevent hanging on slow/unresponsive MCP servers
        // Windows needs longer timeout due to antivirus/firewall checks on cold-start
        const isWindows = process.platform === 'win32';
        const defaultTimeoutMs = isWindows
          ? PRE_CHECK_LIST_TOOLS_TIMEOUT_WINDOWS_MS
          : PRE_CHECK_LIST_TOOLS_TIMEOUT_DEFAULT_MS;
        const timeoutMs = Number(process.env.SUPER_MCP_LIST_TOOLS_TIMEOUT_MS) || defaultTimeoutMs;
        const toolsPromise = client.listTools();
        const timeoutPromise = new Promise<never>((_, reject) => 
          setTimeout(() => reject(new Error(`listTools timed out after ${timeoutMs}ms`)), timeoutMs)
        );
        const tools = await Promise.race([toolsPromise, timeoutPromise]);
        logger.info("Tools accessible", { package_id, tool_count: tools.length });
        catalog.clearPackage(package_id);
        return {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                package_id,
                status: "already_authenticated",
                message: "Package is already authenticated and connected",
              }, null, 2),
            },
          ],
          isError: false,
        };
      } catch (error) {
        logger.info("Tool access failed, need to authenticate", { 
          package_id,
          error: oauthErrorLogText(error, formatError(error)),
        });
      }
    }
  } catch (error) {
    logger.info("Client not available or errored", { 
      package_id,
      error: oauthErrorLogText(error, formatError(error)),
    });
  }
  } // end if (!force)
  
  try {
    // Static credentials from config (for servers without DCR like Asana V2).
    // Computed BEFORE port selection: static-cred connectors keep the linear
    // 5173-first candidate order (their redirect_uri is pinned in a vendor
    // dashboard, so probing alternate ports is futile).
    const staticCreds = pkg.oauthClientId
      ? { clientId: pkg.oauthClientId, clientSecret: pkg.oauthClientSecret }
      : undefined;

    // Kill-switch (confirm#F5): with the probe disabled the retry loop
    // collapses to a single attempt, no classified rejection is acted on, and
    // per-attempt invalidation/re-DCR provably does not fire — the disabled
    // path is byte-identical to the pre-probe flow (asserted by the n=1
    // branch of the budget invariant).
    const probeDisabled = isAuthorizeProbeDisabled();
    if (probeDisabled) {
      logger.info("OAuth authorize probe disabled via SUPER_MCP_OAUTH_PROBE_DISABLE; single-attempt legacy flow", {
        package_id,
      });
    }
    const maxAttempts = probeDisabled ? 1 : MAX_PORT_ATTEMPTS;

    // Saved-port reuse is resolved ONCE: attempt 1 reuses the saved port when
    // free. Retry candidates are [8080, 5173…5182] deduped minus failed ports
    // REGARDLESS of how attempt 1 chose its port (recall#2 F3 — the reported
    // user's saved facade client sits at 5173; attempt 2 must be 8080).
    const savedPort = wait_for_completion
      ? await SimpleOAuthProvider.getSavedClientPort(package_id)
      : undefined;

    const failedPorts: number[] = [];
    // Per-attempt probe verdicts for the diagnostics payload (REBEL-7F9
    // Stage 4): each attempt's provider/client only records its OWN verdict,
    // so the retry loop aggregates rejected attempts' verdicts here and
    // folds them into the final outcome's trace — the payload reaching
    // desktop/Sentry then shows EVERY attempted port's verdict, not just
    // the last attempt's.
    const attemptProbeVerdicts: OAuthProbeVerdictTraceEntry[] = [];
    let firstRejection: { port: number; verdict: AuthorizeProbeVerdict } | undefined;
    let httpClient: any;
    let pendingDiagnosticsSuffix: string | undefined;
    // Stage 5 refinement (F2): true only when the BROWSER-FLOOR attempt ran
    // and its callback wait elapsed with no callback — the post-wait floor
    // outcome is NOT the live-pending "still waiting" surface (researcher
    // F9's conflation hazard) and must exit with a distinct status/message.
    let floorWaitExhausted = false;

    // One retry-loop attempt. Per-attempt isolation contract (recall#1 F2 +
    // confirm#F2): (a) a rejected attempt invalidates its saved client
    // registration (THE port-advancement mechanism — forces re-DCR with new
    // redirect_uris at real-DCR vendors; ≤2 orphan registrations, only on
    // classified rejection); (b) the attempt's callback server is
    // stopped+awaited in the finally; (c) fresh oauthState + PKCE via the
    // fresh provider; (d) losing-promise rejections suppressed; (e)
    // clients.delete per attempt (clients.set on success); (f) the rejected
    // attempt's httpClient is closed; (h) a FRESH SimpleOAuthProvider per
    // attempt (the synthetic savedClientInfo redirectToAuthorization assigns
    // must never leak across attempts into Stage 2a's stale rule).
    const runAttempt = async (
      attemptPort: number,
      opts: { skipProbe: boolean },
    ): Promise<AttemptOutcome> => {
      // (e)
      clients.delete(package_id);

      const { OAuthCallbackServer, OAUTH_PROVIDER_ERROR_CODE } = await import("../auth/callbackServer.js");
      const callbackServer = new OAuthCallbackServer(attemptPort);
      callbackServer.setServiceId(package_id);

      // (h) fresh provider per attempt
      const oauthProvider = new SimpleOAuthProvider(package_id, attemptPort, staticCreds);
      await oauthProvider.initialize();
      if (homed) await oauthProvider.invalidateCredentials("tokens");
      oauthProvider.setSkipAuthorizeProbe(opts.skipProbe);

      // Stage 2a staleness gate (explicit authenticate path only): invalidate
      // a stale DCR registration before it can trap the flow on one port.
      const invalidated = await oauthProvider.checkAndInvalidateOnPortMismatch();
      if (invalidated) {
        logger.info("OAuth credentials invalidated due to port mismatch, will re-register", {
          package_id,
          oauth_port: attemptPort
        });
      }

      // FOX-7670: a dynamic registration saved before Rebel asked for both
      // grants can't renew its tokens at a provider that enforces registered
      // grants, so signing in on it again ends in another short-lived token
      // and the connector drops out about hourly. Register again; the tokens
      // belong to the old client id, so they go too. A registration that did
      // get a refresh token renews fine and is kept, and a static client is
      // never a dynamic registration.
      if (!staticCreds && !(await oauthProvider.tokens())?.refresh_token) {
        const saved = await oauthProvider.clientInformation();
        // RFC 7591 §2: omitted grant_types means authorization_code only.
        const grants: unknown = (saved as { grant_types?: unknown } | undefined)?.grant_types;
        if (saved && !(Array.isArray(grants) && grants.includes("refresh_token"))) {
          await oauthProvider.invalidateCredentials("all");
          logger.info("OAuth registration without refresh_token grant dropped, will re-register", {
            package_id,
            oauth_port: attemptPort,
          });
        }
      }

      // (c) fresh state (PKCE verifier is saved by the SDK per attempt)
      const oauthState = await oauthProvider.state();
      logger.info("OAuth state generated for CSRF protection", {
        package_id,
        state_length: oauthState.length
      });

      try {
        await callbackServer.start();
        logger.info("OAuth callback server started", { package_id, oauth_port: attemptPort });

        await new Promise(resolve => setTimeout(resolve, 500));
      } catch (error) {
        logger.error("Failed to start callback server", {
          package_id,
          error: formatError(error)
        });

        return {
          kind: "response",
          response: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  package_id,
                  status: "error",
                  message: "Failed to start OAuth callback server",
                  error: formatError(error),
                }, null, 2),
              },
            ],
            isError: false,
          },
        };
      }

      logger.info("Creating HTTP client with OAuth enabled", { package_id, oauth_port: attemptPort });
      const { HttpMcpClient } = await import("../clients/httpClient.js");
      const attemptHttpClient = new HttpMcpClient(package_id, pkg, {
        oauthPort: attemptPort,
        oauthProvider  // Pass pre-configured provider with state already generated
      });

      logger.info("Triggering OAuth connection", { package_id });

      const connectPromise = attemptHttpClient.connectWithOAuth();

      logger.info("Waiting for OAuth callback", { package_id });

      // Hoisted so both the success path and the catch can suppress the
      // losing promise after the race settles (d).
      let callbackPromise: Promise<string | typeof PEER_SIGNED_IN> | undefined;
      let fatalConnectErrorPromise: Promise<string | undefined> | undefined;
      // Another authenticate call for this package (e.g. the sign-in card
      // while an agent's call waits) uses its own state, so this attempt's
      // callback never arrives. Its completed sign-in ends this wait too
      // (FOX-9399). Only a completed sign-in counts, not a connection that
      // merely turns healthy, so a forced re-auth still needs a new sign-in.
      let peerWaiters = signInWaiters.get(package_id);
      if (!peerWaiters) signInWaiters.set(package_id, peerWaiters = new Set());
      const waiters = peerWaiters;
      let settleOnPeer = () => {};
      const peerSignedIn = new Promise<typeof PEER_SIGNED_IN>((resolve) => {
        settleOnPeer = () => resolve(PEER_SIGNED_IN);
      });
      waiters.add(settleOnPeer);
      // Set once this attempt exchanged its own code; a bootstrap that just
      // connected is not a sign-in for the other waiters.
      let signedIn = false;
      const stopWaitingForPeer = () => {
        waiters.delete(settleOnPeer);
        if (waiters.size === 0 && signInWaiters.get(package_id) === waiters) signInWaiters.delete(package_id);
      };
      const discardAttemptClient = async () => {
        if (clients.get(package_id) === attemptHttpClient) clients.delete(package_id);
        try {
          await attemptHttpClient.close();
        } catch (closeError) {
          logger.debug("Error closing failed attempt's client", { package_id, error: formatError(closeError) });
        }
      };
      try {
        // Wait for callback with state validation for CSRF protection.
        // Outer bound: the desktop host budgets this whole call (callback wait +
        // finishOAuth token exchange + reconnect + health check) with
        // AUTHENTICATE_TOOL_TIMEOUT_MS in src/core/services/signInCallTimeout.ts —
        // that constant must strictly exceed the sum of these inner legs.
        // The 300s callback wait applies exactly ONCE per authenticate call —
        // to this accepted (or browser-floor) attempt (recall#2 F4).
        callbackPromise = Promise.race([
          callbackServer.waitForCallback(OAUTH_CALLBACK_TIMEOUT_MS, oauthState),
          oauthProvider.browserUnavailable().then((error) => { throw error; }),
          peerSignedIn,
        ]);

        // Bootstrap can connect without a browser, start a redirect, or fail.
        // Only a started redirect needs the callback wait.
        fatalConnectErrorPromise = new Promise<string | undefined>((resolve, reject) => {
          connectPromise.then(async () => {
            if (await attemptHttpClient.isAuthenticated()) {
              resolve(undefined);
            } else if (!oauthProvider.hasStartedRedirect()) {
              reject(new Error("OAuth setup failed: Connection bootstrap finished without a connection or sign-in redirect"));
            }
          }, err => {
            // Code-based fatal branch (recall#2 F2(b)): a classified
            // pre-browser probe rejection. Classified by MACHINE CODE — the
            // message-based classifier below must never see it (its
            // vocabulary is deliberately non-auth-like, and message fidelity
            // through SDK re-wrapping is not relied on: the provider's
            // out-of-band verdict channel is the primary signal, consumed in
            // the catch below).
            if ((err as { code?: unknown } | null)?.code === OAUTH_REDIRECT_URI_REJECTED_CODE) {
              reject(err);
              return;
            }
            const errMsg = formatError(err);
            const isFatalAuthError = typeof errMsg === 'string' && (
              errMsg.includes("does not support dynamic client registration") ||
              errMsg.includes("Incompatible auth server") ||
              /timed?\s*out|timeout/i.test(errMsg) ||
              errMsg.includes("client registration failed")
            );

            if (!oauthProvider.hasStartedRedirect() || isFatalAuthError) {
              logger.error("OAuth failed with fatal error, aborting callback wait", {
                package_id,
                error: oauthErrorLogText(err, errMsg),
              });
              reject(new Error(`OAuth setup failed: ${errMsg}`, { cause: err }));
            } else {
              logger.debug("OAuth redirect initiated (expected)", {
                package_id,
                error: oauthErrorLogText(err, errMsg),
              });
              // Non-fatal errors (e.g., redirect initiated) — don't abort the callback wait
            }
          }).catch(reject);
        });

        const authCode = await Promise.race([callbackPromise, fatalConnectErrorPromise]);
        // Suppress unhandled rejection from the losing promise after the race settles (d)
        callbackPromise.catch(() => {});
        fatalConnectErrorPromise.catch(() => {});
        if (authCode === PEER_SIGNED_IN) {
          await discardAttemptClient();
          return peerSignedInOutcome(package_id, catalog);
        }
        if (authCode !== undefined) {
          logger.info("OAuth callback received", { package_id, has_code: !!authCode });
          logger.info("Exchanging authorization code for tokens", { package_id });
          await attemptHttpClient.finishOAuth(authCode);
          signedIn = true;
        }

        logger.info("OAuth flow completed, verifying connection", { package_id });

        clients.set(package_id, attemptHttpClient);

        let health: "ok" | "error" | "needs_auth" | "timeout" = "timeout";
        try {
          const healthPromise = attemptHttpClient.healthCheck ? attemptHttpClient.healthCheck() : Promise.resolve("ok" as const);
          const timeoutPromise = new Promise<"timeout">((resolve) =>
            setTimeout(() => resolve("timeout"), HEALTH_CHECK_TIMEOUT_MS)
          );
          health = await Promise.race([healthPromise, timeoutPromise]);
        } catch (err) {
          logger.warn("Connection verification failed - tokens saved but server rejected request. Try using a tool to confirm.", {
            package_id,
            error: oauthErrorLogText(err, formatError(err))
          });
          health = "error";
        }

        if (authCode === undefined && oauthProvider.hasStartedRedirect()) {
          const probeVerdict = oauthProvider.getProbeVerdictForTrace();
          if (probeVerdict?.outcome === "rejected") {
            throw buildRedirectUriRejectedError(probeVerdict);
          }
          try {
            const lateCode = await callbackPromise;
            if (lateCode === PEER_SIGNED_IN) {
              await discardAttemptClient();
              return peerSignedInOutcome(package_id, catalog);
            }
            await attemptHttpClient.finishOAuth(lateCode);
            signedIn = true;
            health = await attemptHttpClient.healthCheck();
          } catch (error) {
            await discardAttemptClient();
            throw error;
          }
        }

        if (health === "ok") {
          logger.info("Authentication verified successfully", { package_id });
          catalog.clearPackage(package_id);
          if (signedIn) announceSignIn(package_id, settleOnPeer);
          return {
            kind: "response",
            response: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    package_id,
                    status: "authenticated",
                    message: "Successfully authenticated and verified. Ready to use.",
                  }, null, 2),
                },
              ],
              isError: false,
            },
          };
        } else if (health === "timeout") {
          logger.info("Authentication completed, verification pending (slow server)", { package_id });
          catalog.clearPackage(package_id);
          if (signedIn) announceSignIn(package_id, settleOnPeer);
          return {
            kind: "response",
            response: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    package_id,
                    status: "authenticated",
                    message: "Successfully authenticated. The server was slow to respond, so full verification will happen on first tool use. Try using a tool to confirm everything works.",
                  }, null, 2),
                },
              ],
              isError: false,
            },
          };
        } else {
          logger.error("Authentication verification failed", { package_id, health });
          await discardAttemptClient();
          return {
            kind: "response",
            response: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    package_id,
                    status: "error",
                    message: `Authentication completed but verification failed (${health}). The OAuth tokens were saved, but the server rejected the connection. Try using a tool - if it fails, you may need to re-authenticate.`,
                  }, null, 2),
                },
              ],
              isError: true,
            },
          };
        }
      } catch (error) {
        // (d) suppress the losing promise's late rejection
        callbackPromise?.catch(() => {});
        fatalConnectErrorPromise?.catch(() => {});
        connectPromise.catch(() => {});

        if ((error as { code?: unknown } | null)?.code === OAUTH_CLIENT_REJECTED_CODE) {
          logger.warn("OAuth client rejected at token exchange; sign-in attempt ended", { package_id, code: OAUTH_CLIENT_REJECTED_CODE });
          await discardAttemptClient();
          return {
            kind: "response",
            response: {
              content: [{
                type: "text",
                text: JSON.stringify({
                  package_id,
                  status: "error",
                  error: "Sign-in couldn't finish. Please try connecting again.",
                  message: OAUTH_CLIENT_REJECTED_CODE,
                }, null, 2),
              }],
              isError: false,
            },
          };
        }

        if ((error as { code?: unknown } | null)?.code === OAUTH_BROWSER_UNAVAILABLE_CODE) {
          await discardAttemptClient();
          return {
            kind: "response",
            response: {
              content: [{
                type: "text",
                text: JSON.stringify({
                  package_id,
                  status: "auth_required",
                  message: "Sign-in needs a web browser, and none could be opened. Check that a default browser is set, or sign in from a computer that has one, then try again.",
                }, null, 2),
              }],
              isError: false,
            },
          };
        }

        const errMsg = formatError(error);
        // Primary classification signal (recall#2 F2(a)): the provider's
        // out-of-band probe verdict channel — DISTINCT from the consume-once
        // lastOAuthError slot, so the invalidation in step (a) below cannot
        // drain it first. The machine code on the error is belt-and-braces.
        const probeVerdict = oauthProvider.consumeProbeVerdict();
        const isRedirectUriRejected =
          !probeDisabled &&
          (probeVerdict?.outcome === "rejected" ||
            (error as { code?: unknown } | null)?.code === OAUTH_REDIRECT_URI_REJECTED_CODE);

        if (isRedirectUriRejected) {
          logger.warn("Authorize probe classified a redirect_uri rejection; advancing port candidate", {
            package_id,
            oauth_port: attemptPort,
            matched_phrase: probeVerdict?.matchedPhrase,
          });
          // (a) port advancement: invalidate the attempt's saved client
          // registration so the next attempt re-registers with the new
          // redirect_uris (real-DCR vendors) and the saved-port trap clears.
          // Static-cred connectors NEVER invalidate (simple.ts:905-916
          // hazard) — the loop returns their fast coded error instead.
          if (!staticCreds) {
            await oauthProvider.invalidateCredentials("client");
          }
          // (f) close the attempt's client
          try {
            await attemptHttpClient.close();
          } catch (closeError) {
            logger.debug("Error closing rejected attempt's client", {
              package_id,
              error: formatError(closeError),
            });
          }
          return {
            kind: "rejected",
            verdict: probeVerdict ?? { outcome: "rejected" },
            httpClient: attemptHttpClient,
          };
        }

        // finishAuth timeout: classified by machine code, NOT message text
        // (audit F1 — the message-only rejection was swallowed as non-fatal and
        // misreported as "auth_required").
        const isFinishAuthTimeout =
          (error as { code?: unknown } | null)?.code === OAUTH_FINISH_AUTH_TIMEOUT_CODE;
        const isFatalSetupError = typeof errMsg === 'string' && errMsg.startsWith('OAuth setup failed:');
        const isProviderError =
          (error as { code?: unknown } | null)?.code === OAUTH_PROVIDER_ERROR_CODE;

        logger.error("OAuth failed", {
          package_id,
          error: oauthErrorLogText(error, errMsg),
          isFatalSetupError,
          isFinishAuthTimeout,
          isProviderError,
        });

        // The provider's sign-in page answered with an error (access_denied
        // when the person declines): the attempt is over, so report it rather
        // than the pending "check browser for OAuth prompt" response. `error`
        // keeps the provider's code so a host can tell a decline (which needs
        // no message) from a failure.
        if (isProviderError) {
          return {
            kind: "response",
            response: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({ package_id, status: "error", error: errMsg }, null, 2),
                },
              ],
              isError: false,
            },
          };
        }

        // The user completed sign-in but the token exchange hung past its
        // bound. This is a terminal outcome for this attempt — report it
        // honestly instead of falling through to the pending
        // "check browser for OAuth prompt" response the desktop can't act on.
        if (isFinishAuthTimeout) {
          // Desktop (mcpService.ts) displays `parsed.error` first and only
          // falls back to `parsed.message`, so the friendly copy must live in
          // `error` and the raw internal detail in `message` (audit F1 /
          // Stage 7 review F1: the raw "OAuth token exchange timed out after
          // 30000ms" is jargon the user would see instead of plain-language
          // copy). The sibling `isFatalSetupError` branch follows the same
          // precedent as of REBEL-7F9 Stage 5 (c). The copy matches the
          // desktop's OAUTH_AUTHENTICATE_TIMEOUT_USER_MESSAGE (Stage 5 (b)):
          // the provider-side hint is deliberately conditional — a
          // token-exchange-time rejection still lands here, so it must not
          // promise every provider-side rejection is detected.
          return {
            kind: "response",
            response: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    package_id,
                    status: "error",
                    error:
                      "The sign-in took too long, so we stopped waiting. Please try connecting again. " +
                      "If the provider's sign-in page showed an error, the problem is on their side — try again later, or let their support know.",
                    message: errMsg,
                  }, null, 2),
                },
              ],
              isError: false,
            },
          };
        }

        // If this was a fatal setup error (DCR failure, connect timeout), return an
        // actionable error immediately instead of falling through to the generic
        // "check browser for OAuth prompt" message.
        if (isFatalSetupError) {
          await attemptHttpClient.close();
          return {
            kind: "response",
            response: {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    package_id,
                    status: "error",
                    error: "Sign-in couldn't start for this connector. It may not be answering right now, or it may need an API key or other details from its provider instead. Its help page or support can tell you which.",
                    message: errMsg,
                  }, null, 2),
                },
              ],
              isError: false,
            },
          };
        }

        // Non-fatal (e.g. the 300s callback wait elapsed): today's fall-through
        // to the bottom health probe → auth_required.
        //
        // REBEL-7F9 Stage 4: THIS is the "redirect started, callback never
        // arrived" path — connectWithOAuth returned normally (the expected
        // auth-like redirect swallow), so the discovery trace could never
        // fire from the client for precisely this bug class. Build the
        // diagnostics suffix here and carry it on the pending outcome so the
        // final auth_required response ships it to the desktop (which
        // extracts + strips it from parsed.message via
        // extractOAuthDiscoveryTraceFromError, then logs it into the
        // bug-report/Sentry channel).
        const diagnosticsSuffix = attemptHttpClient.getOAuthDiagnosticsSuffix({
          priorProbeVerdicts: attemptProbeVerdicts,
        });
        logger.warn("OAuth attempt ended without a callback; diagnostics ride the auth_required response", {
          package_id,
          oauth_port: attemptPort,
        });
        return { kind: "pending", httpClient: attemptHttpClient, diagnosticsSuffix };
      } finally {
        stopWaitingForPeer();
        // (b) stop+await the attempt's callback server — no leaked listeners
        try {
          await callbackServer.stop();
          logger.info("OAuth callback server stopped", { package_id });
        } catch (err) {
          logger.debug("Error stopping callback server", {
            package_id,
            error: formatError(err)
          });
        }
      }
    };

    if (wait_for_completion) {
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        let attemptPort: number;
        let savedPortReused = false;

        if (attempt === 1) {
          try {
            // Part A: reuse the saved OAuth port if available.
            if (savedPort && (await checkPortAvailable(savedPort))) {
              attemptPort = savedPort;
              savedPortReused = true;
              logger.info("Reusing saved OAuth port", { package_id, oauth_port: attemptPort });
            } else {
              if (savedPort) {
                logger.info("Saved OAuth port busy, finding new port", {
                  package_id,
                  saved_port: savedPort,
                  message: "Client registration will be invalidated if mismatch"
                });
              }
              // Fresh registration: ordered candidate sequence — [5173, 8080,
              // 5174, …5182] for non-static-cred connectors (attempt 1 identical
              // to the historical scan; strict allow-list vendors self-correct on
              // attempt 2, REBEL-7F9 Stage 2b).
              attemptPort = await findAvailablePortFromCandidates(
                getOAuthCallbackPortCandidates({ staticCredentials: !!staticCreds })
              );
              logger.info("Found available OAuth port", { package_id, oauth_port: attemptPort });
            }
          } catch (portError) {
            logger.error("Failed to find available port", {
              package_id,
              error: formatError(portError)
            });
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    package_id,
                    status: "error",
                    message: "Failed to find available port for OAuth callback",
                    error: formatError(portError),
                  }, null, 2),
                },
              ],
              isError: false,
            };
          }
        } else {
          // Retry candidates: [8080, 5173…5182] deduped minus already-failed
          // ports, regardless of attempt-1's port (recall#2 F3). The ordering
          // lives in portFinder.ts (DA F3 — single site, no two-site drift).
          const retryCandidates = getOAuthCallbackRetryCandidates(failedPorts);
          try {
            attemptPort = await findAvailablePortFromCandidates(retryCandidates);
          } catch (portError) {
            logger.error("Failed to find available port for retry attempt", {
              package_id,
              attempt,
              failed_ports: failedPorts,
              error: formatError(portError)
            });
            return {
              content: [
                {
                  type: "text",
                  text: JSON.stringify({
                    package_id,
                    status: "error",
                    message: "Failed to find available port for OAuth callback",
                    error: formatError(portError),
                  }, null, 2),
                },
              ],
              isError: false,
            };
          }
          logger.info("Retrying OAuth on next port candidate after classified rejection", {
            package_id,
            attempt,
            oauth_port: attemptPort,
            failed_ports: failedPorts,
          });
        }

        // Probe-skip predicate (confirm#F6): saved-port reuse WITH a prior
        // successful token exchange (parseable access_token in
        // <packageId>_tokens.json) skips the probe. The REBEL-7F9 reporter's
        // saved 5173 has no such file → their probe still runs.
        const skipProbe =
          savedPortReused && (await SimpleOAuthProvider.hasPersistedAccessToken(package_id));

        const outcome = await runAttempt(attemptPort, { skipProbe });

        if (outcome.kind === "response") {
          return outcome.response;
        }
        if (outcome.kind === "pending") {
          httpClient = outcome.httpClient;
          pendingDiagnosticsSuffix = outcome.diagnosticsSuffix;
          break;
        }

        // Classified rejection.
        //
        // Static-cred rule (recall F4): fast coded error, NO port advance,
        // NO token invalidation — their redirect_uri is pinned out-of-band
        // in a vendor dashboard, so retrying other ports is futile and
        // invalidating would delete WORKING tokens. This branch sits BEFORE
        // the retry bookkeeping pushes (it returns immediately; the loop
        // state is never read), so `attemptProbeVerdicts` below holds only
        // PRIOR attempts' verdicts — the current attempt's verdict is folded
        // from the client's own non-consuming trace slot, matching the
        // pending-path suffix contract exactly.
        if (staticCreds) {
          logger.error("Static-credential connector rejected by provider's sign-in page", {
            package_id,
            oauth_port: attemptPort,
            matched_phrase: outcome.verdict.matchedPhrase,
          });
          // k3 F2 (Stage 4 refinement): the diagnostics envelope rides this
          // response's message too, so the verdict + matched phrase reach the
          // desktop's durable channels (Sentry / bug-report logs) instead of
          // dying with the response. The desktop strips the suffix via
          // extractOAuthDiscoveryTraceFromError before display.
          const staticCredDiagnosticsSuffix = outcome.httpClient.getOAuthDiagnosticsSuffix({
            priorProbeVerdicts: attemptProbeVerdicts,
          });
          return {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  package_id,
                  status: "error",
                  code: OAUTH_REDIRECT_URI_REJECTED_CODE,
                  // Stage 5 refinement (F3): ONE primary action (the in-app
                  // bug report) leads; the rest are demoted to a trailing
                  // "you can also" — three asks in one sentence buried the
                  // action we actually want.
                  error:
                    "Sign-in couldn't start — this provider's sign-in page rejected the connection (it doesn't recognize this app's return address). " +
                    "That's a problem on their side, not yours. Send us a bug report and we'll raise it with them — you can also try again later or let their support know.",
                  message: (outcome.verdict.matchedPhrase
                    ? `Pre-browser probe verdict: ${outcome.verdict.matchedPhrase}`
                    : "Pre-browser probe classified the provider's sign-in page as rejecting this connection's callback address.") + staticCredDiagnosticsSuffix,
                }, null, 2),
              },
            ],
            isError: false,
          };
        }

        failedPorts.push(attemptPort);
        attemptProbeVerdicts.push({
          port: attemptPort,
          outcome: outcome.verdict.outcome,
          status: outcome.verdict.status,
          hint: outcome.verdict.matchedPhrase,
        });
        if (!firstRejection) {
          firstRejection = { port: attemptPort, verdict: outcome.verdict };
        }
      }

      // Browser-open floor (recall#2 F1(b)): every candidate was classified-
      // rejected, so do NOT fail terminally — open the browser on the first
      // classified-rejection candidate and run today's callback wait. This
      // degrades to exactly today's behavior (the vendor's error page shows;
      // honest timeout copy follows) and is never worse than today.
      if (!httpClient && firstRejection) {
        logger.warn("All OAuth port candidates classified-rejected; opening browser on first candidate (floor)", {
          package_id,
          oauth_port: firstRejection.port,
          failed_ports: failedPorts,
        });
        const floorOutcome = await runAttempt(firstRejection.port, { skipProbe: true });
        if (floorOutcome.kind === "response") {
          return floorOutcome.response;
        }
        // A floor attempt skips the probe, so "rejected" is unreachable in
        // real code; defensively treat it as pending with its client.
        httpClient = floorOutcome.httpClient;
        if (floorOutcome.kind === "pending") {
          pendingDiagnosticsSuffix = floorOutcome.diagnosticsSuffix;
          // The floor attempt's 300s callback wait elapsed with no callback
          // (Stage 5 refinement F2) — the bottom branch exits distinctly.
          floorWaitExhausted = true;
        }
      }
    } else {
      // Non-wait path (non-OAuth HTTP connectors): unchanged fire-and-forget.
      const oauthPort = 5173;
      clients.delete(package_id);

      logger.info("Creating HTTP client with OAuth enabled", { package_id, oauth_port: oauthPort });
      const { HttpMcpClient } = await import("../clients/httpClient.js");
      httpClient = new HttpMcpClient(package_id, pkg, {
        oauthPort,
        oauthProvider: undefined,
      });

      logger.info("Triggering OAuth connection", { package_id });

      const connectPromise = httpClient.connectWithOAuth();
      connectPromise.catch((err: unknown) => {
        logger.debug("OAuth connection error (expected)", {
          package_id,
          error: oauthErrorLogText(err, formatError(err))
        });
      });
    }

    clients.set(package_id, httpClient);
    
    const health = httpClient.healthCheck ? await httpClient.healthCheck() : "needs_auth";
    
    if (health === "ok") {
      catalog.clearPackage(package_id);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              package_id,
              status: "authenticated",
              message: "Successfully authenticated",
            }, null, 2),
          },
        ],
        isError: false,
      };
    } else {
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              package_id,
              // Stage 5 refinement (F2): the floor-exhausted outcome (every
              // candidate classified-rejected, floor browser opened, 300s
              // callback wait elapsed) gets a DISTINCT status + honest
              // provider-side message — never the stale live-pending string
              // (says "OAuth", points at a browser page that already failed).
              // The desktop maps the status to its own user-facing copy
              // (mcpService OAUTH_FLOOR_EXHAUSTED_USER_MESSAGE). The plain
              // auth_required string below stays byte-identical for the
              // legitimate pending/"still waiting" surface.
              status: floorWaitExhausted ? "auth_floor_exhausted" : "auth_required",
              // The Stage 4 diagnostics suffix (present on the "redirect
              // started, callback never arrived" path) is invisible to the
              // user: the desktop strips it via
              // extractOAuthDiscoveryTraceFromError before display.
              message: (floorWaitExhausted
                ? "Sign-in didn't finish — the provider's sign-in page may have shown an error (a problem on their side, not yours)"
                : "Authentication required - check browser for OAuth prompt") + (pendingDiagnosticsSuffix ?? ""),
            }, null, 2),
          },
        ],
        isError: false,
      };
    }
  } catch (error) {
    logger.error("Authentication failed", {
      package_id,
      error: oauthErrorLogText(error, formatError(error)),
    });
    return {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            package_id,
            status: "error",
            message: "Authentication failed",
            error: formatError(error),
          }, null, 2),
        },
      ],
      isError: false,
    };
  } finally {
    if (homed) await Promise.all([...clients.values()].map(client => client.close()));
  }
}

const PEER_SIGNED_IN = Symbol("peer-signed-in");

/** Authenticate calls still waiting for a browser sign-in, by package. */
const signInWaiters = new Map<string, Set<() => void>>();

function announceSignIn(package_id: string, own: () => void): void {
  for (const settle of signInWaiters.get(package_id) ?? []) {
    if (settle !== own) settle();
  }
}

function peerSignedInOutcome(package_id: string, catalog: Catalog) {
  logger.info("Another sign-in for this package succeeded; ending this wait", { package_id });
  catalog.clearPackage(package_id);
  return {
    kind: "response" as const,
    response: {
      content: [
        {
          type: "text",
          text: JSON.stringify({
            package_id,
            status: "authenticated",
            message: "Successfully authenticated. Ready to use.",
          }, null, 2),
        },
      ],
      isError: false,
    },
  };
}

function isSuccessfulAuthenticationResult(result: unknown): boolean {
  if (!result || typeof result !== "object") return false;
  const response = result as {
    isError?: unknown;
    content?: Array<{ text?: unknown }>;
  };
  if (response.isError === true) return false;
  const text = response.content?.[0]?.text;
  if (typeof text !== "string") return true;
  try {
    const parsed = JSON.parse(text) as { status?: unknown };
    if (typeof parsed.status !== "string") return true;
    return ["success", "authenticated", "already_authenticated"].includes(parsed.status);
  } catch {
    return true;
  }
}

export async function handleAuthenticate(
  input: { package_id: string; wait_for_completion?: boolean; force?: boolean },
  registry: PackageRegistry,
  catalog: Catalog,
  catalogRefresher?: CatalogRefreshController,
  signInBlocks?: SignInBlocks,
): Promise<any> {
  const result = await handleAuthenticateCore(input, registry, catalog, signInBlocks);
  if (isSuccessfulAuthenticationResult(result)) {
    const lifecycleRegistry = registry as PackageRegistry & {
      notifyAuthOutcome?: (
        packageId: string,
        outcome: "auth_required" | "authenticated",
      ) => void;
    };
    lifecycleRegistry.notifyAuthOutcome?.(input.package_id, "authenticated");
    await catalogRefresher?.refreshNow(input.package_id, {
      forceReconnect: true,
      reason: "authentication",
    });
  }
  return result;
}
