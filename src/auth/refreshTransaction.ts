import { connectorRefreshFetchOutcome } from './refreshOutcome.js';
import { TemporarilyUnavailableError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { getConnectorRenewalClient, renewalTokensFromDisk, type RenewalPermit, type RenewalOutcome } from "./connectorRenewalClient.js";
import { countRefreshRefusal } from "./refreshRefusals.js";
import * as fs from "fs/promises";
import { OAuthTokensSchema } from "@modelcontextprotocol/sdk/shared/auth.js";
import { getLogger } from "../logging.js";
import { oauthErrorLogFields, oauthErrorLogText } from "./oauthErrorLogging.js";
import {
  SimpleOAuthProvider,
  OBTAINED_AT_FIELD,
  stripObtainedAtStamp,
  type OAuthErrorSummary,
} from "./providers/simple.js";
import { withTokenRefreshLock } from "./tokenRefreshLock.js";

export const REFRESH_TEMPORARILY_UNAVAILABLE_MESSAGE = "This connector's service didn't respond just now. It'll retry automatically.";
const logger = getLogger();
const renewalOperations = new Map<string, { opId: string; publication?: { permit: RenewalPermit; outcome: RenewalOutcome } }>();


// Treat an access token as "still valid" only if it has at least this much life
// left, so we never short-circuit onto a token that expires mid-request.
const ACCESS_TOKEN_SKEW_MS = 60_000;

// Bounded backoff used to absorb the FM5 TOCTOU window: the loser of a race can
// receive invalid_grant *before* the winner has durably persisted its rotated
// token. We re-read disk a few times with short jittered waits before declaring
// a grant genuinely dead.
const TOCTOU_MAX_ATTEMPTS = 3;
const TOCTOU_BASE_DELAY_MS = 200;
const TOCTOU_MAX_DELAY_MS = 500;

function jitteredDelay(attempt: number): number {
  const base = Math.min(TOCTOU_BASE_DELAY_MS * 2 ** attempt, TOCTOU_MAX_DELAY_MS);
  return Math.floor(base / 2 + Math.random() * (base / 2));
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Compute remaining lifetime (ms) of a persisted access token, or undefined. */
function remainingLifetimeMs(diskTokens: any): number | undefined {
  const obtainedAt = diskTokens?.[OBTAINED_AT_FIELD];
  const expiresIn = diskTokens?.expires_in;
  if (typeof obtainedAt !== "number" || typeof expiresIn !== "number") {
    return undefined;
  }
  const expiresAtMs = obtainedAt + expiresIn * 1000;
  return expiresAtMs - Date.now();
}

/** True when the token is in date beyond the skew and is not the one the server just refused (FOX-5952: reusing a refused in-date token caused a request storm). */
function hasUsableAccessToken(tokens: { access_token?: string } | undefined, rejectedAccessToken?: string): boolean {
  if (!tokens?.access_token || tokens.access_token === rejectedAccessToken) return false;
  const remaining = remainingLifetimeMs(tokens);
  return remaining !== undefined && remaining > ACCESS_TOKEN_SKEW_MS;
}

/**
 * Build a synthesized HTTP 200 token-endpoint Response from on-disk tokens. The
 * SDK's executeTokenRequest does `OAuthTokensSchema.parse(await res.json())`,
 * then refreshAuthorization returns `{ refresh_token: <supplied>, ...parsed }` —
 * so including refresh_token here overrides the (possibly stale) supplied one.
 * Shape verified against OAuthTokensSchema (access_token + token_type required;
 * expires_in/refresh_token/scope optional; unknown fields stripped).
 */
function synthesizeTokenResponse(diskTokens: any): Response {
  const remaining = remainingLifetimeMs(diskTokens);
  // When we have a real remaining lifetime, report it (never over-report by
  // falling back to the full original TTL once the token is at/near expiry — a
  // remaining <= 0 means the access token is effectively dead, so report 0
  // rather than an optimistic full-TTL value the SDK would trust).
  const expiresInSeconds =
    typeof remaining === "number"
      ? Math.max(0, Math.floor(remaining / 1000))
      : typeof diskTokens?.expires_in === "number"
        ? diskTokens.expires_in
        : undefined;

  const payload: Record<string, unknown> = {
    access_token: diskTokens.access_token,
    token_type: diskTokens.token_type ?? "Bearer",
  };
  if (typeof expiresInSeconds === "number") {
    payload.expires_in = expiresInSeconds;
  }
  if (typeof diskTokens.refresh_token === "string") {
    payload.refresh_token = diskTokens.refresh_token;
  }
  if (typeof diskTokens.scope === "string") {
    payload.scope = diskTokens.scope;
  }

  return new Response(JSON.stringify(payload), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * Parse the JSON token-endpoint body from a successful (200) refresh Response.
 * Reads a CLONE so the original Response is left intact for any other consumer.
 */
async function parseTokenResponseBody(response: Response): Promise<any> {
  return response.clone().json();
}

/**
 * Build a fresh HTTP 200 token Response carrying `body` so the SDK's
 * executeTokenRequest can read it after we consumed the original stream while
 * parsing for persistence. Mirrors the real server's content-type/status.
 */
function tokenResponseFromBody(body: any): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** Parse the urlencoded refresh request body the SDK sends. */
function parseRefreshBody(init: RequestInit | undefined): { grantType?: string; refreshToken?: string } {
  const body = init?.body;
  let params: URLSearchParams | undefined;
  if (body instanceof URLSearchParams) {
    params = body;
  } else if (typeof body === "string") {
    params = new URLSearchParams(body);
  }
  if (!params) {
    return {};
  }
  return {
    grantType: params.get("grant_type") ?? undefined,
    refreshToken: params.get("refresh_token") ?? undefined,
  };
}

/** Rewrite the request body to present the freshest on-disk refresh token. */
function rewriteBodyWithRefreshToken(init: RequestInit | undefined, refreshToken: string): RequestInit {
  const body = init?.body;
  let params: URLSearchParams;
  if (body instanceof URLSearchParams) {
    params = new URLSearchParams(body);
  } else if (typeof body === "string") {
    params = new URLSearchParams(body);
  } else {
    params = new URLSearchParams();
  }
  params.set("refresh_token", refreshToken);
  return { ...(init ?? {}), body: params };
}

/**
 * Distinguish a genuinely-corrupt token file from an empty or truncated file
 * left before any tokens were saved (F3). An empty / whitespace-only
 * file is NOT corruption — it just means "no tokens yet". Returns true (treat as
 * "no tokens") when the file is missing or whitespace-only; false when it has real
 * (non-empty) content that failed to parse for some other reason.
 */
async function isEmptyOrPlaceholderTokenFile(tokenFilePath: string): Promise<boolean> {
  try {
    const raw = await fs.readFile(tokenFilePath, "utf8");
    return raw.trim().length === 0;
  } catch {
    // Missing / unreadable at the byte level → safe to treat as "no tokens".
    return true;
  }
}

async function isInvalidGrant(response: Response): Promise<{ invalidGrant: boolean; summary?: OAuthErrorSummary }> {
  if (response.ok) {
    return { invalidGrant: false };
  }
  try {
    const body = (await response.clone().json()) as { error?: unknown; error_description?: unknown };
    if (typeof body?.error === "string") {
      const summary: OAuthErrorSummary = {
        error: body.error,
        ...(typeof body.error_description === "string" ? { error_description: body.error_description } : {}),
      };
      return { invalidGrant: body.error === "invalid_grant", summary };
    }
  } catch {
    // non-JSON error body
  }
  return { invalidGrant: false };
}

export interface RefreshTransactionDeps {
  provider: SimpleOAuthProvider;
  baseFetch: typeof fetch;
  rejectedAccessToken?: string;
}

/**
 * Run a `grant_type=refresh_token` POST as a package-scoped atomic transaction.
 * Returns the Response the SDK's executeTokenRequest will consume (real,
 * synthesized-success, or the genuine error response).
 *
 * This is the heart of the rotation-race fix (PLAN Stage 5).
 */
export async function runRefreshTransaction(
  deps: RefreshTransactionDeps,
  input: RequestInfo | URL,
  init: RequestInit | undefined,
): Promise<Response> {
  const { provider, baseFetch, rejectedAccessToken } = deps;
  const packageId = provider.getPackageId();
  const tokenFilePath = provider.getTokenFilePath();
  const supplied = parseRefreshBody(init);

  return withTokenRefreshLock(packageId, tokenFilePath, async (assertLockHealthy) => {
    // (1) Re-read disk under the lock — the source of truth.
    //
    // F3 — a disk-read failure must NOT early-return baseFetch(). Doing so would
    // run the refresh OUTSIDE the authoritative in-lock persist path: a 200 would
    // consume a single-use token whose only later write is the fail-OPEN public
    // saveTokens(), so a write error would silently leave a dead token on disk
    // while the SDK reports AUTHORIZED. Instead we stay on the authoritative path
    // and treat unreadable/absent/empty-placeholder disk as "no disk tokens"
    // (refresh with the SDK-supplied token, then schema-validate + persist-or-
    // fail-closed under the held lock).
    //
    // We distinguish:
    //   - ENOENT (readDiskTokens returns undefined) → no tokens; benign first run.
    //   - empty / whitespace-only file (e.g. a truncated write) → JSON.parse throws but this is NOT genuine corruption:
    //     treat as "no tokens" (debug log only).
    //   - any other read/parse failure → genuinely unreadable: structured WARN,
    //     but STILL proceed under the lock (do not early-return).
    let disk: any;
    try {
      disk = await provider.readDiskTokens();
    } catch (error) {
      if (await isEmptyOrPlaceholderTokenFile(tokenFilePath)) {
        logger.debug("Refresh transaction: empty/placeholder token file — treating as no disk tokens", {
          package_id: packageId,
        });
      } else {
        // Genuinely unreadable for some other reason (corrupt JSON, transient
        // torn read). Do NOT bypass the authoritative path — proceed under the
        // lock with no disk tokens and persist-or-fail-closed on success.
        logger.warn("Refresh transaction could not read disk tokens; proceeding under lock with no disk tokens", {
          package_id: packageId,
          error: oauthErrorLogText(error, error instanceof Error ? error.message : String(error)),
        });
      }
      disk = undefined;
    }

    // Record credential presence without logging token-derived identifiers.
    logger.info("Refresh transaction: evaluating", {
      package_id: packageId,
      pid: process.pid,
      disk_refresh: !!disk?.refresh_token,
      supplied_refresh: !!supplied.refreshToken,
      disk_access_remaining_ms: disk?.access_token ? remainingLifetimeMs(disk) : undefined,
    });

    const client = getConnectorRenewalClient();
    const installBase = disk;
    const identity = { provider: 'super-mcp' as const, relativePath: path.basename(tokenFilePath) };
    let operation = renewalOperations.get(tokenFilePath);
    if (!operation) { operation = { opId: randomUUID() }; renewalOperations.set(tokenFilePath, operation); }
    const publish = async () => {
      const publication = operation!.publication!;
      const result = await client!.publishRefresh(identity, publication.permit, publication.outcome);
      if (result !== 'wait') renewalOperations.delete(tokenFilePath);
      return result;
    };
    let permit: RenewalPermit | undefined;
    let outcome: RenewalOutcome = { kind: 'not_dispatched' };
    if (client && operation.publication) {
      const result = await publish();
      if (result === 'needs_re_sign_in') {
        await provider.clearTokensAndMarkNeedsReconnect({ error: 'invalid_grant' });
      }
      if (result !== 'published') {
        if (result === 'wait' && hasUsableAccessToken(disk, rejectedAccessToken)) return synthesizeTokenResponse(disk);
        throw new TemporarilyUnavailableError(REFRESH_TEMPORARILY_UNAVAILABLE_MESSAGE);
      }
      operation = { opId: randomUUID() }; renewalOperations.set(tokenFilePath, operation);
    }

    // (2) Short-circuit: disk already has a still-valid access token (a peer
    // refreshed). Avoid a network POST AND avoid burning a single-use refresh
    // token. The SDK parses the synthesized response and re-persists idempotently.
    if (hasUsableAccessToken(disk, rejectedAccessToken)) {
      logger.info("Refresh short-circuited: on-disk access token still valid", {
        package_id: packageId,
        remaining_ms: remainingLifetimeMs(disk),
      });
      renewalOperations.delete(tokenFilePath);
      await provider.clearNeedsReconnectMarker();
      return synthesizeTokenResponse(disk);
    }
    if (hasUsableAccessToken(disk)) {
      logger.info("Refresh required: on-disk access token was refused by the server", {
        package_id: packageId,
      });
    }

    if (client) {
      const admission = await client.beforeRefresh({ identity, opId: operation.opId,
        tokens: { ...renewalTokensFromDisk(disk), refreshToken: disk?.refresh_token ?? supplied.refreshToken } }, rejectedAccessToken);
      if (admission.kind === 'wait') {
        if (admission.publication) { const { outcome, ...permit } = admission.publication; operation.publication = { permit, outcome }; }
        if (disk?.access_token && disk.access_token !== rejectedAccessToken && (remainingLifetimeMs(disk) ?? 0) > 0) return synthesizeTokenResponse(disk);
        throw new TemporarilyUnavailableError(REFRESH_TEMPORARILY_UNAVAILABLE_MESSAGE);
      }
      if (admission.kind === 'needs_re_sign_in') {
        renewalOperations.delete(tokenFilePath);
        await provider.clearTokensAndMarkNeedsReconnect({ error: 'invalid_grant' });
        return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      }
      if (admission.kind === 'current') {
        renewalOperations.delete(tokenFilePath);
        await fs.access(tokenFilePath).catch((error: NodeJS.ErrnoException) => {
          throw error.code === 'ENOENT' ? new TemporarilyUnavailableError(REFRESH_TEMPORARILY_UNAVAILABLE_MESSAGE) : error;
        });
        const persisted = await provider.persistRotatedTokensOrThrow({ access_token: admission.tokens.accessToken,
          refresh_token: admission.tokens.refreshToken, token_type: disk?.token_type ?? 'Bearer',
          ...(admission.tokens.expiresAt == null ? {} : { expires_in: Math.max(0, (admission.tokens.expiresAt - Date.now()) / 1000) }) });
        await provider.clearNeedsReconnectMarker();
        return tokenResponseFromBody(stripObtainedAtStamp(persisted));
      }
      if (admission.kind === 'permit') {
        permit = admission.permit;
        disk = { ...disk, refresh_token: admission.tokens.refreshToken ?? disk?.refresh_token };
      } else renewalOperations.delete(tokenFilePath);
    } else renewalOperations.delete(tokenFilePath);
    const execute = async (): Promise<Response> => {
      // (3) Refresh genuinely needed. Present the FRESHEST on-disk refresh token
      // (never the SDK-supplied possibly-stale one).
      const diskRefreshToken: string | undefined =
        typeof disk?.refresh_token === "string" ? disk.refresh_token : undefined;
      const refreshTokenToSend = diskRefreshToken ?? supplied.refreshToken;
      if (!refreshTokenToSend) {
        outcome = { kind: 'not_dispatched' };
        // Nothing usable to refresh with — let the SDK's request go as-is and fail
        // honestly.
        return baseFetch(input, init);
      }

      // Record the attempt before consuming a single-use refresh token.
      logger.info("Refresh transaction: presenting refresh token to server", {
        package_id: packageId,
        pid: process.pid,
        presented_refresh: true,
        source: diskRefreshToken ? "disk" : "sdk-supplied",
      });

      assertLockHealthy();
      const requestInit = rewriteBodyWithRefreshToken(init, refreshTokenToSend);
      outcome = { kind: 'uncertain' };
      const originalSignal = requestInit?.signal ?? (input instanceof Request ? input.signal : undefined);
      if (originalSignal?.aborted) outcome = { kind: 'not_dispatched' };
      let response: Response;
      try {
        response = await baseFetch(input, { ...requestInit, signal: originalSignal
          ? AbortSignal.any([originalSignal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000) });
      } catch (error) {
        outcome = { kind: connectorRefreshFetchOutcome(error, originalSignal?.aborted && outcome.kind === 'not_dispatched') };
        throw error;
      }
      if (response.status >= 400 && response.status < 500) outcome = { kind: 'not_dispatched' };

      const { invalidGrant, summary } = await isInvalidGrant(response);
      if (permit && invalidGrant) { outcome = { kind: 'rejected' }; return response; }
      if (!invalidGrant) {
        if (!response.ok) {
          // Some non-invalid_grant error (e.g. 5xx, network-level). Let the SDK see
          // it verbatim — no persist, no marker change.
          return response;
        }

        // SUCCESS: the server consumed the single-use refresh token and rotated.
        // MA1 — persist the rotated token set ATOMICALLY UNDER THE HELD LOCK,
        // BEFORE returning to the SDK. This closes the FM5 gap structurally: the
        // winner's token is durable on disk before the lock releases, so a peer
        // entering the critical section next can never read the old (now-consumed)
        // token and replay it. (The SDK still calls saveTokens() afterwards; the
        // stale-write guard makes that a no-op.)
        //
        // MA2 — persistRotatedTokensOrThrow() FAILS CLOSED: if the write fails
        // after the server already consumed the token, we surface a hard error
        // here (and flag reconnect) instead of letting the SDK report AUTHORIZED on
        // an unpersisted rotation (a silent wedge next restart).
        assertLockHealthy();
        let rawBody: any;
        try {
          rawBody = await parseTokenResponseBody(response);
        } catch (error) {
          // The success response body could not be parsed. Don't claim success —
          // surface it so the SDK does not treat an unreadable rotation as authed.
          // Fail CLOSED like the schema-invalid path: the server returned 200 to our
          // refresh POST, so the single-use refresh token was almost certainly
          // consumed, and the response is unusable. Clear tokens + write the
          // reconnect marker before throwing so the host surfaces a clean reconnect
          // prompt instead of silently re-failing on a now-dead grant.
          logger.error("Refresh succeeded but the token response body was unreadable", {
            package_id: packageId,
            error: oauthErrorLogText(error, error instanceof Error ? error.message : String(error)),
          });
          if (!permit) await provider
            .clearTokensAndMarkNeedsReconnect({
              error: "invalid_token_response",
              error_description: "Token endpoint returned 200 with an unreadable (unparseable) body",
            })
            .catch(() => {});
          throw error;
        }

        // F2 — schema-validate the 200 body with the SAME schema the SDK applies
        // (OAuthTokensSchema: access_token + token_type required; expires_in/scope/
        // refresh_token optional; unknown fields stripped) BEFORE persisting. We now
        // own correctness the SDK previously delegated: persisting the raw body would
        // mutate disk token state on a malformed 200 even though the SDK then rejects
        // the refresh. If the body is invalid we FAIL CLOSED: the server returned 200
        // to our refresh POST, so the single-use refresh token was almost certainly
        // consumed — writing the invalid body (or silently continuing) would leave a
        // dead/garbage token on disk while the SDK reports AUTHORIZED. Instead mark
        // reconnect + throw. Use the parsed/stripped value for the persist.
        const parsed = OAuthTokensSchema.safeParse(rawBody);
        if (!parsed.success) {
          logger.error("Refresh returned 200 with an invalid token body — failing closed", {
            package_id: packageId,
            // Field-shape issues only; never the token material itself.
            validation_error: parsed.error.issues.map((i) => ({ path: i.path.join("."), code: i.code })),
          });
          if (!permit) await provider
            .clearTokensAndMarkNeedsReconnect({
              error: "invalid_token_response",
              error_description: "Token endpoint returned 200 with a body that failed schema validation",
            })
            .catch(() => {});
          throw new Error(
            `Refresh token endpoint returned 200 with an invalid token body for package ${packageId}`,
          );
        }
        const rotated = parsed.data;

        // A mirror write or retirement may have landed during the provider request.
        // Publish every spent result, but only install over the copy we started from.
        // Retain success even if a subsequent local read/write fails.
        outcome = { kind: 'success', tokens: { ...renewalTokensFromDisk({ ...rotated,
          refresh_token: rotated.refresh_token || disk?.refresh_token, [OBTAINED_AT_FIELD]: Date.now() }), accessToken: rotated.access_token } };
        if (permit) {
          const latest = await provider.readDiskTokens();
          if (!latest || !isDeepStrictEqual(latest, installBase)) {
            throw new TemporarilyUnavailableError(REFRESH_TEMPORARILY_UNAVAILABLE_MESSAGE);
          }
        }
        let persisted: any;
        try {
          persisted = await provider.persistRotatedTokensOrThrow(rotated);
        } catch (error) {
          logger.error("Refresh rotated a token but persistence failed — flagging reconnect", {
            package_id: packageId,
            error: oauthErrorLogText(error, error instanceof Error ? error.message : String(error)),
          });
          if (!permit) await provider
            .clearTokensAndMarkNeedsReconnect({
              error: "persist_failed",
              error_description: "Rotated refresh token could not be persisted",
            })
            .catch(() => {});
          throw error;
        }

        outcome = { kind: 'success', tokens: { ...renewalTokensFromDisk(persisted), accessToken: persisted.access_token } };
        await provider.clearNeedsReconnectMarker();
        logger.info("Refresh transaction: rotated and persisted under lock", {
          package_id: packageId,
          pid: process.pid,
          presented_refresh: true,
          new_refresh: !!persisted?.refresh_token,
        });
        // N1 — Return a Response built from the MERGED PERSISTED token set (what we
        // actually wrote to disk under the lock), NOT the raw parsed `rotated` body.
        //
        // Why this matters: the SDK's refreshAuthorization() does
        // `return { refresh_token: <its supplied arg>, ...tokens }`. When the token
        // endpoint returns a valid 200 that OMITS refresh_token (no rotation this
        // round), `rotated` has no refresh_token, so the SDK would REATTACH its
        // original supplied argument — which, on the substitution path, is the STALE
        // token we deliberately replaced with the fresher disk one. The SDK then
        // calls saveTokens({access: a-new, refresh: r-old}) and the public merge
        // DOWNGRADES disk to r-old (the echo guard misses, since the authoritative
        // identity is a-new/r-fresh). Handing the SDK the persisted refresh token
        // makes that omit-reattach a no-op by construction AND aligns the echo
        // identity with the SDK's subsequent saveTokens. Strip our private stamp so
        // it never leaks to the SDK.
        return tokenResponseFromBody(stripObtainedAtStamp(persisted));
      }

      // (4) invalid_grant on the token we presented. Distinguish a lost race
      // (peer rotated, hasn't persisted yet — FM5 TOCTOU) from a genuinely dead
      // grant via bounded re-reads with jittered backoff.
      logger.info("Refresh transaction: invalid_grant on presented token; checking for peer rotation", {
        package_id: packageId,
        pid: process.pid,
        presented_refresh: true,
        ...oauthErrorLogFields(summary),
      });
      for (let attempt = 0; attempt < TOCTOU_MAX_ATTEMPTS; attempt++) {
        assertLockHealthy();
        let recheck: any;
        try {
          recheck = await provider.readDiskTokens();
        } catch {
          recheck = undefined;
        }

        // A peer rotated and persisted: disk refresh token changed since we read,
        // and/or there is now a still-valid access token → synthesize success.
        const recheckRefresh = typeof recheck?.refresh_token === "string" ? recheck.refresh_token : undefined;
        const peerRotated =
          (recheckRefresh && recheckRefresh !== refreshTokenToSend) ||
          hasUsableAccessToken(recheck, rejectedAccessToken);

        if (peerRotated && recheck?.access_token) {
          logger.info("Refresh lost a race but a peer rotated — recovering from disk", {
            package_id: packageId,
            attempt,
          });
          await provider.clearNeedsReconnectMarker();
          return synthesizeTokenResponse(recheck);
        }

        if (attempt < TOCTOU_MAX_ATTEMPTS - 1) {
          await sleep(jitteredDelay(attempt));
        }
      }

      // (5) Disk unchanged across the backoff window → the grant is genuinely dead.
      // Clear tokens + write the needsReconnect marker, and let the error response
      // reach the SDK (which will throw InvalidGrantError).
      //
      // `disk_matches_presented` is the residual-death discriminator:
      //   true  → the token we presented is STILL the one on disk and it is dead:
      //           a peer consumed the rotation but never persisted the replacement
      //           (crash/kill in the consume→persist window, FM6).
      //   false → disk moved to a different token that ALSO failed / we presented a
      //           stale token disk had already superseded: points at a lock or
      //           stale-in-memory path rather than a crash window.
      let finalDisk: any;
      try {
        finalDisk = await provider.readDiskTokens();
      } catch {
        finalDisk = undefined;
      }
      logger.error("Refresh grant is genuinely dead after bounded re-read", {
        package_id: packageId,
        pid: process.pid,
        presented_refresh: true,
        disk_refresh: !!finalDisk?.refresh_token,
        disk_matches_presented: refreshTokenToSend === finalDisk?.refresh_token,
        ...oauthErrorLogFields(summary),
      });
      countRefreshRefusal(packageId);
      await provider.clearTokensAndMarkNeedsReconnect(summary);
      return response;
    };
    let response: Response;
    try { response = await execute(); }
    catch (error) {
      if (permit) {
        operation!.publication = { permit, outcome };
        if (await publish() === 'needs_re_sign_in') await provider.clearTokensAndMarkNeedsReconnect({ error: 'invalid_grant' });
        throw new TemporarilyUnavailableError(REFRESH_TEMPORARILY_UNAVAILABLE_MESSAGE);
      }
      throw error;
    }
    if (permit) {
      operation!.publication = { permit, outcome };
      const result = await publish();
      if (result === 'needs_re_sign_in') {
        await provider.clearTokensAndMarkNeedsReconnect({ error: 'invalid_grant' });
        return new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 });
      }
      if (!response.ok) throw new TemporarilyUnavailableError(REFRESH_TEMPORARILY_UNAVAILABLE_MESSAGE);
    }
    return response;
  });
}
