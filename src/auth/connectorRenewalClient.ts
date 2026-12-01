import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { z } from 'zod';
import { getLogger } from '../logging.js';
const logger = getLogger();

const Tokens = z.object({ accessToken: z.string().min(1), refreshToken: z.string().min(1).optional(),
  expiresAt: z.number().nullable().optional() }).catchall(z.json());
const Permit = z.object({ grantId: z.string().min(1), epoch: z.string().min(1),
  revision: z.number().int().nonnegative().safe(), opId: z.string().min(1) }).strict();
const Outcome = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('success'), tokens: Tokens }).strict(),
  ...(['not_dispatched', 'rejected', 'uncertain'] as const).map(kind => z.object({ kind: z.literal(kind) }).strict()),
]);
const Publication = Permit.extend({ outcome: Outcome });
export const BeforeRefresh = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('current'), tokens: Tokens }).strict(),
  z.object({ kind: z.literal('permit'), permit: Permit, tokens: Tokens }).strict(),
  z.object({ kind: z.literal('wait'), publication: Publication.optional() }).strict(),
  z.object({ kind: z.literal('needs_re_sign_in') }).strict(),
  z.object({ kind: z.literal('legacy') }).strict(),
]);
type Identity = { provider: 'super-mcp'; relativePath: string };
export type RenewalPermit = z.infer<typeof Permit>;
export type RenewalOutcome = z.infer<typeof Outcome>;
export function createConnectorRenewalClient(statePath: string, fetcher: typeof fetch = fetch) {
  const post = async (body: unknown): Promise<unknown> => {
    // Same host bridge state/channel as connector credential persistence. Bound the descriptor read.
    if ((await fs.lstat(statePath)).isSymbolicLink()) throw new Error('Bridge state refused');
    const file = await fs.open(statePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    let state: { port: number; token: string };
    try {
      const stat = await file.stat();
      const target = await fs.stat(await fs.realpath(statePath));
      if (!stat.isFile() || stat.dev !== target.dev || stat.ino !== target.ino) throw new Error('Bridge state refused');
      const buffer = Buffer.alloc(65537);
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
      if (bytesRead > 65536) throw new Error('Bridge state refused');
      state = z.object({ port: z.number().int().min(1).max(65535), token: z.string().regex(/^[\x21-\x7e]+$/) })
        .parse(JSON.parse(buffer.toString('utf8', 0, bytesRead)));
    } finally { await file.close(); }
    const response = await fetcher(`http://127.0.0.1:${state.port}/credentials/renewal`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(35000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${state.token}` }, body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error('Renewal bridge unavailable');
    const reply = z.object({ success: z.literal(true), result: z.unknown() }).parse(await response.json());
    return reply.result;
  };
  return {
    async signedIn(identity: Identity, tokens: Partial<z.infer<typeof Tokens>>) {
      try { return z.enum(['authorized', 'wait', 'legacy', 'refused']).parse(await post({ op: 'signedIn', identity, tokens })); }
      catch { logger.warn('Connector sign-in publication unavailable'); return 'wait' as const; }
    },
    async beforeRefresh(grant: { identity: Identity; tokens: Partial<z.infer<typeof Tokens>>; epoch?: string; opId: string }, rejectedAccessToken?: string) {
      try { return BeforeRefresh.parse(await post({ op: 'beforeRefresh', grant, rejectedAccessToken })); }
      catch {
        logger.warn('Connector renewal admission unavailable');
        // Retry beforeRefresh with the same opId when the host reply was lost.
        return { kind: 'wait' as const };
      }
    },
    async publishRefresh(identity: Identity, permit: RenewalPermit, outcome: RenewalOutcome) {
      try { return z.enum(['published', 'wait', 'needs_re_sign_in', 'conflict', 'invalid']).parse(await post({
        op: 'publishRefresh', identity, publication: { ...permit, outcome },
      })); } catch {
        logger.warn('Connector renewal publication unavailable');
        return 'wait' as const;
      }
    },
  };
}
let client: ReturnType<typeof createConnectorRenewalClient> | undefined;
export function initializeConnectorRenewalClient(env: NodeJS.ProcessEnv = process.env): void {
  const statePath = env.MCP_HOST_BRIDGE_STATE || env.MINDSTONE_REBEL_BRIDGE_STATE;
  client = statePath ? createConnectorRenewalClient(statePath) : undefined;
}
/** Undefined for standalone use; a configured but unreachable bridge always answers wait. */
export function getConnectorRenewalClient() { return client; }

/** Native-file tokens retain their acquisition stamp; the coordinator uses absolute expiry. */
export function renewalTokensFromDisk(tokens: { access_token?: string; refresh_token?: string; expires_in?: number; __superMcpObtainedAtMs?: number } | undefined) {
  return { ...(tokens?.access_token ? { accessToken: tokens.access_token } : {}), ...(tokens?.refresh_token ? { refreshToken: tokens.refresh_token } : {}),
    expiresAt: typeof tokens?.__superMcpObtainedAtMs === 'number' && typeof tokens?.expires_in === 'number'
      ? tokens.__superMcpObtainedAtMs + tokens.expires_in * 1000 : null };
}
