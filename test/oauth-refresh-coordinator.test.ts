import { TemporarilyUnavailableError } from "@modelcontextprotocol/sdk/server/auth/errors.js";
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const client = vi.hoisted(() => ({ beforeRefresh: vi.fn(), publishRefresh: vi.fn(), signedIn: vi.fn() }));
vi.mock('../src/auth/connectorRenewalClient.js', async original => ({ ...await original<typeof import('../src/auth/connectorRenewalClient.js')>(), getConnectorRenewalClient: () => client }));
vi.mock('../src/logging.js', () => ({ getLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
import { SimpleOAuthProvider } from '../src/auth/providers/simple.js';
import { runRefreshTransaction } from '../src/auth/refreshTransaction.js';
let root: string;
let provider: SimpleOAuthProvider;
let providerFetch: ReturnType<typeof vi.fn>;
const endpoint = 'https://auth.example.test/session-exchange';
async function refresh(rejectedAccessToken?: string) {
  return runRefreshTransaction({ provider, baseFetch: providerFetch as typeof fetch, rejectedAccessToken }, endpoint,
    { method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', refresh_token: 'seed' }) });
}
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'refresh-coordinator-'));
  vi.stubEnv('SUPER_MCP_OAUTH_TOKEN_DIR', root);
  provider = new SimpleOAuthProvider('Example', 5173); await provider.initialize();
  await provider.saveTokens({ access_token: 'old', refresh_token: 'seed', token_type: 'Bearer', expires_in: -1 });
  client.beforeRefresh.mockReset().mockResolvedValue({ kind: 'legacy' }); client.publishRefresh.mockReset().mockResolvedValue('published'); client.signedIn.mockReset().mockResolvedValue('authorized');
  providerFetch = vi.fn(async () => new Response('{"access_token":"new","refresh_token":"next","token_type":"Bearer","expires_in":3600}'));
});
afterEach(async () => { vi.unstubAllEnvs(); await fs.rm(root, { recursive: true, force: true }); });
describe('refresh coordinator transaction', () => {
  it.each(['wait', 'needs_re_sign_in'])('denies %s without provider requests', async kind => {
    client.beforeRefresh.mockResolvedValue({ kind });
    if (kind === 'wait') await expect(refresh()).rejects.toBeInstanceOf(TemporarilyUnavailableError); else expect((await refresh()).status).toBe(400);
    expect(providerFetch).not.toHaveBeenCalled();
    const marker = await fs.readFile(provider.getTokenFilePath().replace('_tokens.json', '_needsReconnect.json'), 'utf8').catch(() => undefined);
    if (kind === 'wait') expect(marker).toBeUndefined();
  });
  it('wait keeps an access token with less than the normal refresh skew left', async () => {
    await provider.saveTokens({ access_token: 'old', refresh_token: 'seed', token_type: 'Bearer', expires_in: 30 });
    client.beforeRefresh.mockResolvedValue({ kind: 'wait' });
    expect(await (await refresh()).json()).toMatchObject({ access_token: 'old' }); expect(providerFetch).not.toHaveBeenCalled(); expect(client.signedIn).not.toHaveBeenCalled();
  });
  it('publishes success only after persistence and ignores the SDK echo', async () => {
    client.beforeRefresh.mockImplementation(async ({ tokens, opId }) => ({ kind: 'permit', tokens, permit: { grantId: 'example', epoch: 'e', revision: 0, opId } }));
    client.publishRefresh.mockImplementation(async (_identity, _permit, outcome) => {
      expect(await provider.readDiskTokens()).toMatchObject({ access_token: outcome.tokens.accessToken, refresh_token: outcome.tokens.refreshToken }); return 'published';
    });
    const response = await refresh(); await provider.saveTokens(await response.json());
    expect(client.publishRefresh).toHaveBeenCalledOnce(); expect(client.signedIn).not.toHaveBeenCalled();
  });
  it('only authority needs_re_sign_in allows provider rejection to mark reconnect', async () => {
    client.beforeRefresh.mockImplementation(async ({ tokens, opId }) => ({ kind: 'permit', tokens, permit: { grantId: 'example', epoch: 'e', revision: 0, opId } }));
    client.publishRefresh.mockResolvedValue('wait'); providerFetch.mockImplementation(async () => new Response('{"error":"invalid_grant"}', { status: 400 }));
    await expect(refresh()).rejects.toBeInstanceOf(TemporarilyUnavailableError); expect(await provider.readDiskTokens()).toMatchObject({ access_token: 'old' });
    client.publishRefresh.mockResolvedValue('needs_re_sign_in'); await expect(refresh()).rejects.toBeInstanceOf(TemporarilyUnavailableError);
    expect(await provider.readDiskTokens()).toBeUndefined(); expect(providerFetch).toHaveBeenCalledOnce();
  });
  it.each([[429, 'not_dispatched'], [403, 'not_dispatched'], [503, 'uncertain'], [200, 'uncertain']] as const)('publishes the correct outcome for HTTP %s', async (status, kind) => {
    client.beforeRefresh.mockImplementation(async ({ tokens, opId }) => ({ kind: 'permit', tokens, permit: { grantId: 'example', epoch: 'e', revision: 0, opId } }));
    providerFetch.mockImplementation(async () => new Response(status === 200 ? '{broken' : '{"error":"temporarily_unavailable"}', { status }));
    await expect(refresh()).rejects.toBeInstanceOf(TemporarilyUnavailableError);
    expect(client.publishRefresh).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), { kind });
  });
  it('releases DNS failure and resumes immediately after a retained publication is acknowledged', async () => {
    client.beforeRefresh.mockImplementation(async ({ tokens, opId }) => ({ kind: 'permit', tokens, permit: { grantId: 'example', epoch: 'e', revision: 0, opId } }));
    client.publishRefresh.mockResolvedValueOnce('wait').mockResolvedValue('published');
    providerFetch.mockRejectedValueOnce(new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } }));
    await expect(refresh()).rejects.toBeInstanceOf(TemporarilyUnavailableError);
    expect(client.publishRefresh).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), { kind: 'not_dispatched' });
    expect((await refresh()).status).toBe(200);
    expect(providerFetch).toHaveBeenCalledTimes(2);
    expect(new Set(client.beforeRefresh.mock.calls.map(([grant]) => grant.opId)).size).toBe(2);
  });
  it('retains the request route on definite legacy', async () => { expect((await refresh()).status).toBe(200); expect(providerFetch).toHaveBeenCalledOnce(); expect(client.publishRefresh).not.toHaveBeenCalled(); });
  it('publishes an explicit code exchange after save', async () => {
    provider.markSignInExchange(); await provider.saveTokens({ access_token: 'login', refresh_token: 'login-seed', token_type: 'Bearer', expires_in: 3600 });
    expect(client.signedIn).toHaveBeenCalledWith({ provider: 'super-mcp', relativePath: 'Example_tokens.json' }, expect.objectContaining({ accessToken: 'login' }));
  });
  it('matches the discovered endpoint exactly, including endpoints with no token substring', () => {
    provider.saveDiscoveryState({ authorizationServerUrl: 'https://auth.example.test', authorizationServerMetadata: { issuer: 'https://auth.example.test', authorization_endpoint: 'https://auth.example.test/authorize', token_endpoint: endpoint, response_types_supported: ['code'] } });
    expect(provider.isTokenEndpoint(endpoint)).toBe(true); expect(provider.isTokenEndpoint('https://auth.example.test/token')).toBe(false); expect(provider.isTokenEndpoint(`${endpoint}/other`)).toBe(false);
  });
});
