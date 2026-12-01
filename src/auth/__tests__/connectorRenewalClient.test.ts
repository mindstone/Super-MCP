import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createConnectorRenewalClient, initializeConnectorRenewalClient, getConnectorRenewalClient } from '../connectorRenewalClient.js';

let root: string;
let file: string;
const identity = { provider: 'super-mcp' as const, relativePath: 'fake_tokens.json' };
const tokens = { accessToken: 'fake-old', refreshToken: 'fake-refresh' };
const permit = { grantId: 'fake-grant', epoch: randomUUID(), revision: 0, opId: randomUUID() };
const grant = { identity, tokens, opId: permit.opId };
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'renewal-client-')); file = path.join(root, 'bridge.json');
  await fs.writeFile(file, JSON.stringify({ port: 43210, token: 'fake-bridge-bearer' }));
});
afterEach(async () => { initializeConnectorRenewalClient({}); await fs.rm(root, { recursive: true, force: true }); });
describe('host renewal client', () => {
  it('uses the existing authenticated loopback bridge with typed admission and publication', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: { kind: 'permit', permit, tokens } })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: 'published' })));
    const client = createConnectorRenewalClient(file, fetcher);
    expect(await client.beforeRefresh(grant, tokens.accessToken)).toEqual({ kind: 'permit', permit, tokens });
    expect(await client.publishRefresh(identity, permit, { kind: 'success', tokens: { accessToken: 'fake-new' } })).toBe('published');
    expect(fetcher.mock.calls[0][0]).toBe('http://127.0.0.1:43210/credentials/renewal');
    expect(fetcher.mock.calls[0][1]).toMatchObject({ redirect: 'error', headers: { Authorization: 'Bearer fake-bridge-bearer' } });
    expect(JSON.parse(fetcher.mock.calls[1][1].body)).toMatchObject({ op: 'publishRefresh', identity, publication: { ...permit, outcome: { kind: 'success' } } });
  });
  it('exposes explicit sign-in and terminal publication answers', async () => {
    const fetcher = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: 'authorized' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: 'conflict' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ success: true, result: 'invalid' })));
    const client = createConnectorRenewalClient(file, fetcher);
    expect(await client.signedIn(identity, tokens)).toBe('authorized');
    expect(JSON.parse(fetcher.mock.calls[0][1].body)).toEqual({ op: 'signedIn', identity, tokens });
    expect(await client.publishRefresh(identity, permit, { kind: 'rejected' })).toBe('conflict');
    expect(await client.publishRefresh(identity, permit, { kind: 'rejected' })).toBe('invalid');
  });
  it.each([{ kind: 'wait' }, { kind: 'needs_re_sign_in' }, { kind: 'legacy' }])('validates %j without making a provider request', async result => {
    const provider = vi.fn();
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true, result })));
    const answer = await createConnectorRenewalClient(file, fetcher).beforeRefresh(grant);
    if (answer.kind === 'permit') provider();
    expect(answer).toEqual(result); expect(provider).not.toHaveBeenCalled();
  });
  it('waits on lost admission/publication and preserves opIds in each retry', async () => {
    const fetcher = vi.fn().mockRejectedValue(new Error('fake-secret-error'));
    const client = createConnectorRenewalClient(file, fetcher);
    expect(await client.beforeRefresh(grant)).toEqual({ kind: 'wait' });
    expect(await client.beforeRefresh(grant)).toEqual({ kind: 'wait' });
    expect(await client.publishRefresh(identity, permit, { kind: 'uncertain' })).toBe('wait');
    expect(fetcher.mock.calls.slice(0, 2).map(call => JSON.parse(call[1].body).grant.opId)).toEqual([grant.opId, grant.opId]);
  });
  it.each(['{broken', JSON.stringify({ port: 65536, token: 'fake' }), JSON.stringify({ port: 80, token: 'bad\ntoken' })])('refuses invalid bridge state without sending credentials', async raw => {
    await fs.writeFile(file, raw); const fetcher = vi.fn();
    expect(await createConnectorRenewalClient(file, fetcher).beforeRefresh(grant)).toEqual({ kind: 'wait' });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('refuses symlinks and oversized files', async () => {
    const link = path.join(root, 'link.json'); await fs.symlink(file, link); const fetcher = vi.fn();
    expect(await createConnectorRenewalClient(link, fetcher).beforeRefresh(grant)).toEqual({ kind: 'wait' });
    await fs.writeFile(file, ' '.repeat(65537));
    expect(await createConnectorRenewalClient(file, fetcher).beforeRefresh(grant)).toEqual({ kind: 'wait' });
    expect(fetcher).not.toHaveBeenCalled();
  });
  it('waits on a malformed host reply and never invents legacy routing', async () => {
    const fetcher = vi.fn().mockResolvedValue(new Response(JSON.stringify({ success: true, result: { kind: 'permit', permit: {} } })));
    expect(await createConnectorRenewalClient(file, fetcher).beforeRefresh(grant)).toEqual({ kind: 'wait' });
  });
  it('wires configured startup separately from standalone use', () => {
    initializeConnectorRenewalClient({}); expect(getConnectorRenewalClient()).toBeUndefined();
    initializeConnectorRenewalClient({ MCP_HOST_BRIDGE_STATE: file }); expect(getConnectorRenewalClient()).toBeDefined();
  });
});
