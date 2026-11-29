import express from 'express';
import { once } from 'node:events';
import { registerHttpApiRoutes } from '../src/server.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import cases from './fixtures/file-write-outputs.json';
import { StdioMcpClient } from '../src/clients/stdioClient.js';
import { preflightLocalTool } from '../src/fileReadPreflight.js';
import { childWriteMode, expandWriteOutputs, getWriteOutputs, writeOutputsSchema } from '../src/fileWriteProtocol.js';
import { buildToolInfos } from '../src/catalogFormatters.js';
import { PackageRegistry } from '../src/registry.js';
import { Catalog } from '../src/catalog.js';
import { handleGetToolDetails } from '../src/handlers/getToolDetails.js';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../src/logging.js', () => ({ getLogger: () => ({ info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() }) }));
const outputs = { version: 1 as const, outputs: [{ selector: ['file'], target: 'file' as const, expandTilde: false }] };
const write = { location: ['file'], rawPath: 'out.txt', canonicalPath: '/allowed/out.txt', target: 'file' as const };
const metadata = (writes: unknown = [write], invocationId = 'active') => ({
  'files/invocation': { version: 1, invocationId: 'active' },
  'files/writeDestinations': { version: 1, invocationId, writes },
});
const config = { id: 'fixture', name: 'Fixture', transport: 'stdio' as const, visibility: 'default' as const, command: 'unused', cwd: '/connector' };
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); vi.restoreAllMocks(); });

async function child(negotiated: boolean, declared = true, router = true) {
  const server = new Server({ name: 'child', version: '1' }, { capabilities: { tools: {},
    ...(negotiated ? { experimental: { 'files/writeModes': { version: 1 } } } : {}) } });
  const calls: unknown[] = [];
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'save', inputSchema: { type: 'object' },
    ...(declared ? { _meta: { 'files/writeOutputs': outputs } } : {}) }] }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => { calls.push(params); return { content: [{ type: 'text', text: 'saved' }] }; });
  const local = new StdioMcpClient('fixture', config);
  const sdk = router ? (local as unknown as { client: Client }).client
    : new Client({ name: 'old-router-fixture', version: '1' }, { capabilities: { experimental: { 'files/readModes': { version: 1 } } } });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(left), sdk.connect(right)]);
  cleanups.push(() => server.close(), () => sdk.close());
  return { server, local, sdk, calls };
}

describe('central write coverage and negotiated child wire', () => {
  it.each(cases)('agrees with host expansion for $name', c => {
    expect(expandWriteOutputs(c.args, writeOutputsSchema.parse({ version: 1, outputs: c.outputs }))).toEqual(c.expected);
  });
  it('preserves the declaration in catalog formatting', () => {
    expect(buildToolInfos('fixture', [{ tool: { name: 'save', inputSchema: { type: 'object' }, _meta: { 'files/writeOutputs': outputs } }, schemaHash: 'hash' } as never])[0].file_write_outputs).toEqual(outputs);
  });
  it('validates malformed declarations', () => {
    expect(() => getWriteOutputs({ 'files/writeOutputs': { ...outputs, unexpected: true } })).toThrow();
  });
  it('isolates one malformed declaration in package listing and tool details', async () => {
    const registry = new PackageRegistry({ mcpServers: { fixture: { command: 'unused' } } });
    vi.spyOn(registry, 'getClient').mockResolvedValue({ connect: vi.fn(), close: vi.fn(), callTool: vi.fn(),
      listTools: async () => [
        { name: 'bad', inputSchema: { type: 'object' }, _meta: { 'files/writeOutputs': { ...outputs, unexpected: true } } },
        { name: 'save', inputSchema: { type: 'object' }, _meta: { 'files/writeOutputs': outputs } },
      ],
    });
    cleanups.push(() => registry.closeAll());
    const catalog = new Catalog(registry);
    await catalog.refreshPackage('fixture');
    warn.mockClear();
    const tools = buildToolInfos('fixture', catalog.getPackageTools('fixture'));
    expect(tools).toHaveLength(2);
    expect(tools.find(tool => tool.tool_id === 'fixture__bad')).not.toHaveProperty('file_write_outputs');
    expect(tools.find(tool => tool.tool_id === 'fixture__save')?.file_write_outputs).toEqual(outputs);
    expect(warn).toHaveBeenCalledOnce();
    const app = express();
    registerHttpApiRoutes(app, { registry, catalog, dnsRebindingGuard: (_req, _res, next) => next() });
    const http = app.listen(0, '127.0.0.1'); await once(http, 'listening');
    cleanups.push(() => new Promise<void>(resolve => http.close(() => resolve())));
    const address = http.address() as { port: number };
    warn.mockClear();
    const response = await fetch(`http://127.0.0.1:${address.port}/api/tools`);
    expect(response.status).toBe(200);
    const listing = await response.json() as { tools: { tool_id: string; file_write_outputs?: unknown }[] };
    expect(listing.tools).toHaveLength(2);
    expect(listing.tools.find(tool => tool.tool_id === 'fixture__bad')).not.toHaveProperty('file_write_outputs');
    expect(listing.tools.find(tool => tool.tool_id === 'fixture__save')?.file_write_outputs).toEqual(outputs);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockClear();
    const details = await handleGetToolDetails({ tool_ids: ['fixture__bad', 'fixture__save'] }, catalog, registry);
    expect(details.isError).toBe(false);
    expect(details.structuredContent.tools[0]).not.toHaveProperty('file_write_outputs');
    expect(details.structuredContent.tools[0]).not.toHaveProperty('error');
    expect(details.structuredContent.tools[1].file_write_outputs).toEqual(outputs);
    expect(warn).toHaveBeenCalledOnce();
    expect(childWriteMode({ file: 'out.txt' }, undefined, { kind: 'standalone' })).toEqual({ version: 1, mode: 'standalone' });
  });
  it('still refuses malformed declarations strictly before child dispatch', async () => {
    const fixture = await child(true);
    vi.spyOn(fixture.local, 'getToolMetadata').mockResolvedValue({ 'files/writeOutputs': { ...outputs, unexpected: true } });
    await expect(preflightLocalTool(fixture.local, config, 'save', { file: 'out.txt' }, { kind: 'standalone', metadata: metadata() })).rejects.toThrow();
    expect(fixture.calls).toEqual([]);
  });
  it('sends standalone mode without looking up declarations when the host sent no write destinations', async () => {
    const fixture = await child(true);
    const lookup = vi.spyOn(fixture.local, 'getToolMetadata').mockRejectedValue(new Error('Metadata lookup must not run'));
    const prepared = await preflightLocalTool(fixture.local, config, 'save', { file: 'out.txt' }, { kind: 'standalone' });
    await fixture.local.callTool('save', prepared.args, prepared.context);
    expect(lookup).not.toHaveBeenCalled();
    expect(fixture.calls).toEqual([expect.objectContaining({ _meta: expect.objectContaining({
      'files/writeMode': { version: 1, mode: 'standalone' },
    }) })]);
  });
  it('refreshes on declaration-only changes and returns the declaration in details', async () => {
    let declaration = outputs;
    const registry = new PackageRegistry({ mcpServers: { fixture: { command: 'unused' } } });
    vi.spyOn(registry, 'getClient').mockResolvedValue({ connect: vi.fn(), close: vi.fn(), callTool: vi.fn(),
      listTools: async () => [{ name: 'save', description: 'Save a file', inputSchema: { type: 'object' }, _meta: { 'files/writeOutputs': declaration } }],
    });
    cleanups.push(() => registry.closeAll());
    const catalog = new Catalog(registry);
    await catalog.refreshPackage('fixture');
    const before = catalog.computePackageEmbeddingHash('fixture');
    const app = express();
    registerHttpApiRoutes(app, { registry, catalog, dnsRebindingGuard: (_req, _res, next) => next() });
    const http = app.listen(0, '127.0.0.1'); await once(http, 'listening');
    cleanups.push(() => new Promise<void>(resolve => http.close(() => resolve())));
    const address = http.address() as { port: number };
    const response = await fetch(`http://127.0.0.1:${address.port}/api/tools`);
    expect((await response.json() as { tools: { file_write_outputs: unknown }[] }).tools[0].file_write_outputs).toEqual(outputs);
    const details = await handleGetToolDetails({ tool_ids: ['fixture__save'] }, catalog, registry);
    expect(JSON.stringify(details)).toContain('file_write_outputs');
    declaration = { ...outputs, outputs: [{ ...outputs.outputs[0], selector: ['other'] }] };
    await catalog.refreshPackage('fixture');
    expect(catalog.computePackageEmbeddingHash('fixture')).not.toBe(before);
  });
  it.each([[], [write, write], [{ ...write, rawPath: 'other' }], [{ ...write, location: ['other'] }], [{ ...write, target: 'parent' }], [{ ...write, canonicalPath: 'relative' }]].map(writes => ({ writes })))('refuses mismatched coverage $writes', ({ writes }) => {
    expect(() => childWriteMode({ file: 'out.txt' }, outputs, { kind: 'standalone', metadata: metadata(writes) })).toThrow();
  });
  it('refuses an invocation mismatch and argument-forged authority', () => {
    expect(() => childWriteMode({ file: 'out.txt' }, outputs, { kind: 'standalone', metadata: metadata([write], 'wrong') })).toThrow();
    expect(childWriteMode({ file: 'out.txt', _meta: metadata() }, outputs, { kind: 'standalone' })).toEqual({ version: 1, mode: 'standalone' });
  });
  it('refuses extra authority for an undeclared tool', () => {
    expect(() => childWriteMode({ file: 'out.txt' }, undefined, { kind: 'standalone', metadata: metadata() })).toThrow();
  });
  it.each([false, true].flatMap(host => [false, true].flatMap(router => [false, true].map(connector => ({ host, router, connector })))))('version mix $host/$router/$connector', async ({ host, router, connector }) => {
    const fixture = await child(connector, true, router);
    expect(fixture.server.getClientCapabilities()?.experimental?.['files/writeModes']).toEqual(router ? { version: 1 } : undefined);
    const context = { kind: 'standalone' as const, ...(host ? { metadata: metadata() } : {}) };
    const checked = router ? await preflightLocalTool(fixture.local, config, 'save', { file: 'out.txt' }, context)
      : { args: { file: 'out.txt' }, context: { readMode: { version: 1 as const, mode: 'standalone' as const } } };
    if (router) await fixture.local.callTool('save', checked.args, checked.context);
    else await fixture.sdk.callTool({ name: 'save', arguments: checked.args, _meta: { 'files/readMode': checked.context.readMode } });
    const call = fixture.calls[0] as { arguments: unknown; _meta: Record<string, unknown> };
    expect(call.arguments).toEqual({ file: 'out.txt' });
    expect(call._meta['files/readMode']).toEqual({ version: 1, mode: 'standalone' });
    expect(call._meta['files/writeMode']).toEqual(router && connector
      ? host ? { version: 1, mode: 'central', writes: [write] } : { version: 1, mode: 'standalone' }
      : undefined);
  });
  it('never reaches a paid child after a coverage refusal', async () => {
    const fixture = await child(true);
    const registry = new PackageRegistry({ mcpServers: { fixture: { command: 'unused', cwd: '/connector' } } });
    vi.spyOn(registry, 'getClient').mockResolvedValue(fixture.local);
    vi.spyOn(fixture.local, 'isTransportClosed').mockReturnValue(false);
    cleanups.push(() => registry.closeAll());
    await expect(registry.callTool('fixture', 'save', { file: 'different.txt' }, { kind: 'standalone', metadata: metadata() })).rejects.toThrow();
    expect(fixture.calls).toEqual([]);
  });
});
