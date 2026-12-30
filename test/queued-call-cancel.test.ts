import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type PQueue from 'p-queue';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type express from 'express';
import { registerHttpApiRoutes } from '../src/server.js';
import { getSecurityPolicy, setSecurityPolicy } from '../src/security.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PackageRegistry } from '../src/registry.js';
import { StdioMcpClient } from '../src/clients/stdioClient.js';
import { HttpMcpClient } from '../src/clients/httpClient.js';
import { createPackageServer } from '../src/packageEndpoint.js';
import { CONNECTOR_WAIT_META } from '../src/clients/requestQueueProgress.js';
import { captureToolDispatch, CONNECTOR_STARTED_META, type ToolDispatchContext } from '../src/fileReadProtocol.js';
import { preflightLocalTool } from '../src/fileReadPreflight.js';
import { handleUseTool } from '../src/handlers/useTool.js';
import { Catalog } from '../src/catalog.js';
import { CatalogRefresher } from '../src/catalogRefresher.js';
import { Validator } from '../src/validator.js';
import type { PackageConfig } from '../src/types.js';

vi.mock('../src/logging.js', () => ({ getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) }));

// Once its caller has stopped or timed out, a call still waiting for a
// connector slot must never reach the connector. Stop also reaches a running child request.

const cleanup: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const tool = { name: 'write', inputSchema: { type: 'object' as const, properties: { label: { type: 'string' } } } };

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(resolvePromise => { resolve = resolvePromise; });
  return { promise, resolve };
}

/** A connector whose every slot is held by a running call, so the next call has to queue. */
async function busyConnector(transport: 'stdio' | 'http', { registered = false, configPath }: { registered?: boolean; configPath?: string } = {}) {
  const config: PackageConfig = transport === 'stdio'
    ? { id: 'acme', name: 'Acme', transport, visibility: 'default', command: 'unused', cwd: '/connector' }
    : { id: 'acme', name: 'Acme', transport, visibility: 'default', base_url: 'https://connector.example/mcp' };
  const connector = new Server({ name: 'acme', version: '1' }, { capabilities: { tools: {} } });
  const sent: string[] = [];
  const windowChoices: unknown[] = [];
  const cancelled: string[] = [];
  const progress = new Map<string, (value?: number) => Promise<void>>();
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  connector.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [tool] }));
  connector.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    const label = String(params.arguments?.label);
    sent.push(label);
    windowChoices.push(params._meta?.['browser/showWindow']);
    progress.set(label, (value = 1) => extra.sendNotification({ method: 'notifications/progress', params: { progressToken: params._meta!.progressToken!, progress: value } }));
    extra.signal.addEventListener('abort', () => cancelled.push(label), { once: true });
    if (label.startsWith('running')) await held;
    return { content: [{ type: 'text', text: label }] };
  });
  const registry = configPath ? await PackageRegistry.fromConfigFiles([configPath]) : new PackageRegistry({ mcpServers: { acme: transport === 'stdio'
    ? { name: 'Acme', command: 'unused', cwd: '/connector' } : { name: 'Acme', url: 'https://connector.example/mcp' } } });
  const launchConfig = configPath ? registry.getPackage('acme')! : config;
  const local = transport === 'stdio' ? new StdioMcpClient('acme', launchConfig) : new HttpMcpClient('acme', launchConfig);
  const internals = local as unknown as { client: Client; requestQueue: PQueue; isConnected: boolean };
  const [left, right] = InMemoryTransport.createLinkedPair();
  await Promise.all([connector.connect(left), internals.client.connect(right)]);
  internals.isConnected = true;
  if (local instanceof StdioMcpClient) vi.spyOn(local, 'isTransportClosed').mockReturnValue(false);
  // `registered` keeps the registry's own client lookup, health check included, as a real call meets it.
  if (registered) (registry as unknown as { clients: Map<string, unknown> }).clients.set('acme', local);
  else vi.spyOn(registry, 'getClient').mockResolvedValue(local);
  cleanup.push(() => connector.close(), () => internals.client.close(), () => registry.closeAll());
  return { registry, sent, cancelled, release, internals, progress, connector, local, config, windowChoices };
}

/** Fills every connector slot through `call`, then waits until each running call has reached the connector. */
async function fillSlots(fixture: Awaited<ReturnType<typeof busyConnector>>, call: (label: string) => Promise<unknown>) {
  const slots = fixture.internals.requestQueue.concurrency;
  const running = Array.from({ length: slots }, (_, i) => call(`running-${i}`));
  await vi.waitFor(() => expect(fixture.sent).toHaveLength(slots));
  return running;
}

async function waitingInQueue(fixture: Awaited<ReturnType<typeof busyConnector>>) {
  await vi.waitFor(() => expect(fixture.internals.requestQueue.size).toBe(1));
}

/** Serves `registry` as a package home reached over streamable HTTP. */
function packageHome(registry: PackageRegistry) {
  const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const body = request.method === 'POST' ? await request.clone().json() : undefined;
    let transport = sessions.get(request.headers.get('mcp-session-id') ?? '');
    if (body?.method === 'initialize') {
      const server = createPackageServer(registry, 'acme');
      transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
      await server.connect(transport);
      cleanup.push(() => server.close());
    }
    if (!transport) return new Response('Session not found', { status: 404 });
    const response = await transport.handleRequest(request);
    const id = response.headers.get('mcp-session-id');
    if (id) sessions.set(id, transport);
    return response;
  });
  const other = new PackageRegistry({
    mcpServers: { acme: { command: '/must-never-run' } },
    packageHomes: { acme: { url: 'https://cloud.example.test/mcp/packages/acme', headers: {} } },
  });
  cleanup.push(() => other.closeAll());
  return other;
}

describe.each([
  ['stdio', 'directly'], ['http', 'directly'], ['stdio', 'through its package home'], ['http', 'through its package home'],
] as const)('%s connector reached %s: a queued call whose caller has gone', (transport, route) => {
  async function throughPackageEndpoint() {
    const fixture = await busyConnector(transport);
    const entry = route === 'directly' ? fixture.registry : packageHome(fixture.registry);
    const router = createPackageServer(entry, 'acme');
    const host = new Client({ name: 'host', version: '1' });
    const [hostSide, routerSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([host.connect(hostSide), router.connect(routerSide)]);
    cleanup.push(() => router.close(), () => host.close());
    const call = (label: string, options?: { signal?: AbortSignal; timeout?: number; onprogress?: (progress: { progress: number; message?: string }) => void; resetTimeoutOnProgress?: boolean }) =>
      host.callTool({ name: 'write', arguments: { label } }, undefined, options);
    return { ...fixture, call };
  }

  it.each([true, false])('renews a waiting call only on real queue movement (running progress: %s)', async progressing => {
    const fixture = await throughPackageEndpoint();
    const stop = new AbortController();
    const running = await fillSlots(fixture, label => fixture.call(label, { signal: stop.signal }).catch(error => error));
    const notifications: { progress: number; message?: string }[] = [];
    const idleMs = 30 * 60_000;
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let settled = false;
    const next = fixture.call('waiting', { timeout: idleMs, resetTimeoutOnProgress: true, onprogress: progress => notifications.push(progress) })
      .then(value => { settled = true; return value; }, error => { settled = true; return error; });
    try {
      await vi.waitFor(() => expect(fixture.internals.requestQueue.size).toBe(1));
      await vi.waitFor(() => expect(notifications).toHaveLength(1)); // The notice, at once, that it is queued.
      for (let minute = 0; minute < 35; minute++) {
        if (progressing) {
          await fixture.progress.get('running-0')!();
          await vi.waitFor(() => expect(notifications).toHaveLength(minute + 2));
        }
        await vi.advanceTimersByTimeAsync(60_000);
      }
      expect(settled).toBe(!progressing);
      if (progressing) expect(notifications.every(item => item.message === undefined)).toBe(true);
      else { expect(notifications).toHaveLength(1); expect(await next).toBeInstanceOf(Error); }
      stop.abort();
      await Promise.all(running);
      if (progressing) {
        expect(await next).not.toBeInstanceOf(Error);
        expect(notifications.length).toBeGreaterThan(35); // Settlement and own admission.
        expect(fixture.sent).toContain('waiting');
      }
    } finally { stop.abort(); fixture.release(); await Promise.all(running); await next; vi.useRealTimers(); }
  });

  it('keeps a queued call\'s progress increasing once the connector starts reporting its own', async () => {
    const fixture = await throughPackageEndpoint();
    fixture.internals.requestQueue.concurrency = 1;
    const stop = new AbortController(), seen: { progress: number; total?: number }[] = [];
    const first = fixture.call('running-first', { signal: stop.signal }).catch(error => error);
    await vi.waitFor(() => expect(fixture.sent).toEqual(['running-first']));
    const second = fixture.call('running-second', { onprogress: progress => seen.push(progress) }).catch(error => error);
    await waitingInQueue(fixture);
    await vi.waitFor(() => expect(seen).toHaveLength(1)); // The notice, at once, that it is queued.
    await fixture.progress.get('running-first')!();
    await fixture.progress.get('running-first')!();
    await vi.waitFor(() => expect(seen).toHaveLength(3));
    stop.abort();
    expect(await first).toBeInstanceOf(Error);
    await vi.waitFor(() => expect(fixture.sent).toContain('running-second'));
    await vi.waitFor(() => expect(seen).toHaveLength(5)); // The first call's settlement, then its own admission.
    await fixture.progress.get('running-second')!(0); // A connector may start counting at 0.
    await vi.waitFor(() => expect(seen).toHaveLength(6));
    const values = seen.map(item => item.progress);
    expect(values.every((value, i) => i === 0 || value > values[i - 1])).toBe(true);
    fixture.release();
    await second;
  });

  it('tells a waiting caller at once that it is queued behind another request, then that the connector took it', async () => {
    const fixture = await throughPackageEndpoint();
    fixture.internals.requestQueue.concurrency = 1;
    const stop = new AbortController(), seen: { progress: number; _meta?: Record<string, unknown> }[] = [];
    const first = fixture.call('running-first', { signal: stop.signal }).catch(error => error);
    await vi.waitFor(() => expect(fixture.sent).toEqual(['running-first']));
    const second = fixture.call('running-second', { onprogress: progress => seen.push(progress) }).catch(error => error);
    await waitingInQueue(fixture);
    // The running call is silent, yet the waiting caller hears why it waits.
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]._meta?.['com.mindstone/connectorWait']).toEqual({ version: 1, phase: 'queued', name: 'Acme' });
    stop.abort();
    expect(await first).toBeInstanceOf(Error);
    await vi.waitFor(() => expect(seen.some(item => (item._meta?.['com.mindstone/connectorWait'] as { phase?: string } | undefined)?.phase === 'admitted')).toBe(true));
    const admittedAt = seen.length;
    await fixture.progress.get('running-second')!();
    await vi.waitFor(() => expect(seen).toHaveLength(admittedAt + 1));
    expect(seen.at(-1)?._meta?.['com.mindstone/connectorWait']).toBeUndefined(); // The connector's own progress carries no wait marker.
    fixture.release();
    await second;
  });

  it('says nothing about waiting to a call that a free slot takes at once', async () => {
    const fixture = await throughPackageEndpoint();
    const seen: { _meta?: Record<string, unknown> }[] = [];
    const call = fixture.call('running-alone', { onprogress: progress => seen.push(progress) }).catch(error => error);
    await vi.waitFor(() => expect(fixture.sent).toEqual(['running-alone']));
    await fixture.progress.get('running-alone')!();
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen.every(item => item._meta?.['com.mindstone/connectorWait'] === undefined)).toBe(true);
    fixture.release();
    await call;
  });

  it('runs the next two calls when the first of three parallel calls hangs and is cancelled', async () => {
    const fixture = await throughPackageEndpoint();
    fixture.internals.requestQueue.concurrency = 1;
    const stop = new AbortController(), secondProgress = vi.fn(), thirdProgress = vi.fn();
    const first = fixture.call('running-first', { signal: stop.signal }).catch(error => error);
    await vi.waitFor(() => expect(fixture.sent).toEqual(['running-first']));
    const second = fixture.call('second', { onprogress: secondProgress });
    const third = fixture.call('third', { onprogress: thirdProgress });
    await vi.waitFor(() => expect(fixture.internals.requestQueue.size).toBe(2));
    stop.abort();
    expect(await first).toBeInstanceOf(Error);
    await Promise.all([second, third]);
    expect(fixture.sent).toEqual(['running-first', 'second', 'third']);
    expect(secondProgress).toHaveBeenCalled();
    expect(thirdProgress).toHaveBeenCalled();
  });

  it('frees a hung running slot on outer request cancellation so queued work runs', async () => {
    const fixture = await throughPackageEndpoint();
    const stop = new AbortController();
    const running = await fillSlots(fixture, label => fixture.call(label, { signal: stop.signal }).catch(error => error));
    const next = fixture.call('healthy-next');
    await waitingInQueue(fixture);
    stop.abort();
    for (const answer of await Promise.all(running)) expect(answer).toBeInstanceOf(Error);
    await next;
    expect(fixture.sent).toContain('healthy-next');
    await vi.waitFor(() => expect(fixture.internals.requestQueue.pending).toBe(0));
    // The hung handler is never released: cancellation of the relay freed its slot.
  });

  it('is never sent after the person presses Stop', async () => {
    const fixture = await throughPackageEndpoint();
    const running = await fillSlots(fixture, label => fixture.call(label));
    const stop = new AbortController();
    const queued = fixture.call('queued-write', { signal: stop.signal }).catch(error => error);
    await waitingInQueue(fixture);
    stop.abort(); // The SDK sends notifications/cancelled to Super-MCP.
    expect(await queued).toBeInstanceOf(Error);
    fixture.release();
    await Promise.all(running);
    await vi.waitFor(() => expect(fixture.internals.requestQueue.size + fixture.internals.requestQueue.pending).toBe(0));
    expect(fixture.sent).not.toContain('queued-write');
  });

  it('is never sent after the request runs out of time', async () => {
    const fixture = await throughPackageEndpoint();
    const running = await fillSlots(fixture, label => fixture.call(label));
    const queued = fixture.call('queued-write', { timeout: 500 }).catch(error => error);
    await waitingInQueue(fixture);
    expect(await queued).toMatchObject({ message: expect.stringContaining('timed out') });
    fixture.release();
    await Promise.all(running);
    await vi.waitFor(() => expect(fixture.internals.requestQueue.size + fixture.internals.requestQueue.pending).toBe(0));
    expect(fixture.sent).not.toContain('queued-write');
  });
});

describe.each(['stdio', 'http'] as const)('%s connector: a queued use_tool call whose caller has gone', transport => {
  it('never dispatches the queued use_tool call and cancels running child calls on Stop', async () => {
    const fixture = await busyConnector(transport);
    const catalog = new Catalog(fixture.registry);
    catalog.commitReady('acme', [tool], catalog.getConfigurationGeneration());
    vi.spyOn(catalog, 'ensurePackageLoaded').mockResolvedValue(undefined);
    const useTool = (label: string, signal = new AbortController().signal) => handleUseTool(
      { package_id: 'acme', tool_id: 'write', args: { label } }, fixture.registry, catalog, new Validator(),
      { dispatch: captureToolDispatch(undefined, undefined, { sendRequest: vi.fn(), sendNotification: vi.fn(), signal }) });
    const runningStop = new AbortController();
    const running = await fillSlots(fixture, label => useTool(label, runningStop.signal).catch(error => error));
    const stop = new AbortController();
    const queued = useTool('queued-write', stop.signal).catch(error => error);
    await waitingInQueue(fixture);
    stop.abort(); runningStop.abort();
    const answers = await Promise.all(running);
    for (const answer of answers) expect(answer).toMatchObject({ message: expect.stringContaining('aborted') });
    await vi.waitFor(() => expect(fixture.cancelled).toHaveLength(running.length));
    fixture.release();
    await queued;
    expect(fixture.sent).not.toContain('queued-write');
  });

  it('tells each caller once, on its own progress channel, when its call starts, and never tells a withdrawn one', async () => {
    const fixture = await busyConnector(transport);
    const catalog = new Catalog(fixture.registry);
    catalog.commitReady('acme', [tool], catalog.getConfigurationGeneration());
    vi.spyOn(catalog, 'ensurePackageLoaded').mockResolvedValue(undefined);
    const startNotices = new Map<string, number>();
    const useTool = (label: string, signal = new AbortController().signal) => handleUseTool(
      { package_id: 'acme', tool_id: 'write', args: { label } }, fixture.registry, catalog, new Validator(),
      { dispatch: captureToolDispatch(undefined, { progressToken: label }, { sendRequest: vi.fn(), signal,
        sendNotification: vi.fn(async (notification: { params?: { _meta?: Record<string, unknown> } }) => {
          if (notification.params?._meta?.[CONNECTOR_STARTED_META]) startNotices.set(label, (startNotices.get(label) ?? 0) + 1);
        }) }) });
    const running = await fillSlots(fixture, label => useTool(label).catch(error => error));
    const stop = new AbortController();
    const withdrawn = useTool('queued-write', stop.signal).catch(error => error);
    await waitingInQueue(fixture);
    await vi.waitFor(() => expect(startNotices.size).toBe(running.length));
    stop.abort();
    fixture.release();
    await Promise.all(running);
    await withdrawn;
    expect([...startNotices.values()].every(count => count === 1)).toBe(true);
    expect(startNotices.has('queued-write')).toBe(false);
    expect(fixture.sent).not.toContain('queued-write');
  });
});

describe.each(['stdio', 'http'] as const)('%s connector behind its package home: a queued use_tool call', transport => {
  it.each([true, false])('is told it started once the home takes it off its queue, not when it was sent there (home tells: %s)', async tells => {
    const fixture = await busyConnector(transport);
    fixture.internals.requestQueue.concurrency = 1;
    const entry = packageHome(fixture.registry);
    if (!tells) { // A home from before the notice: it never says, so the send itself counts as the start.
      const capabilities = Client.prototype.getServerCapabilities;
      vi.spyOn(Client.prototype, 'getServerCapabilities').mockImplementation(function (this: Client) {
        const found = capabilities.call(this);
        return found && { ...found, experimental: { ...found.experimental, [CONNECTOR_STARTED_META]: undefined as never } };
      });
    }
    const catalog = new Catalog(entry);
    catalog.commitReady('acme', [tool], catalog.getConfigurationGeneration());
    vi.spyOn(catalog, 'ensurePackageLoaded').mockResolvedValue(undefined);
    const started: string[] = [], evidence = new Map<string, { started: boolean }>();
    const useTool = (label: string) => {
      evidence.set(label, { started: false });
      return handleUseTool({ package_id: 'acme', tool_id: 'write', args: { label } }, entry, catalog, new Validator(),
        { dispatch: { ...captureToolDispatch(undefined, { progressToken: label }, { sendRequest: vi.fn(), signal: new AbortController().signal,
          sendNotification: vi.fn(async (notification: { params?: { _meta?: Record<string, unknown> } }) => {
            if (notification.params?._meta?.[CONNECTOR_STARTED_META]) started.push(label);
          }) }), connectorDispatch: evidence.get(label)! } });
    };
    const running = useTool('running-first');
    await vi.waitFor(() => expect(started).toEqual(['running-first']));
    const queued = useTool('queued');
    await waitingInQueue(fixture);
    // Sent to the home, so never replayable as undispatched, but not started while the home's queue holds it.
    expect(evidence.get('queued')).toMatchObject({ started: true });
    await fixture.progress.get('running-first')!();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(started).toEqual(tells ? ['running-first'] : ['running-first', 'queued']);
    fixture.release();
    await Promise.all([running, queued]);
    expect(started).toEqual(['running-first', 'queued']);
  });
});

describe.each(['stdio', 'http'] as const)('%s connector, looked up as a real call looks it up', transport => {
  it('tells a call that arrives while the connector is busy that it waits, before the busy call ends', async () => {
    const fixture = await busyConnector(transport, { registered: true });
    fixture.internals.requestQueue.concurrency = 1;
    const router = createPackageServer(fixture.registry, 'acme');
    const host = new Client({ name: 'host', version: '1' });
    const [hostSide, routerSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([host.connect(hostSide), router.connect(routerSide)]);
    cleanup.push(() => router.close(), () => host.close());
    const stop = new AbortController(), seen: Array<{ progress: number; _meta?: Record<string, unknown> }> = [];
    const first = host.callTool({ name: 'write', arguments: { label: 'running-first' } }, undefined, { signal: stop.signal }).catch(error => error);
    await vi.waitFor(() => expect(fixture.sent).toEqual(['running-first']));
    const second = host.callTool({ name: 'write', arguments: { label: 'running-second' } }, undefined, { onprogress: progress => seen.push(progress) }).catch(error => error);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]._meta?.[CONNECTOR_WAIT_META]).toEqual({ version: 1, phase: 'queued', name: 'Acme' });
    stop.abort();
    expect(await first).toBeInstanceOf(Error);
    await vi.waitFor(() => expect(fixture.sent).toEqual(['running-first', 'running-second']));
    await fixture.progress.get('running-second')!(1);
    await vi.waitFor(() => expect(seen.at(-1)?._meta?.[CONNECTOR_WAIT_META]).toBeUndefined());
    fixture.release();
    await second;
    // The wait ends before the call goes out (the first call's error path may queue it once more), and
    // the connector's own progress carries on from the last number sent.
    const phases = seen.map(progress => (progress._meta?.[CONNECTOR_WAIT_META] as { phase?: string } | undefined)?.phase);
    expect(phases.slice(-2)).toEqual(['admitted', undefined]);
    seen.slice(1).forEach((progress, i) => expect(progress.progress).toBeGreaterThan(seen[i].progress));
  });

  it('keeps the client when a caller leaves while its health check waits', async () => {
    const fixture = await busyConnector(transport, { registered: true });
    fixture.internals.requestQueue.concurrency = 1;
    const clients = (fixture.registry as unknown as { clients: Map<string, unknown> }).clients;
    const client = clients.get('acme');
    const router = createPackageServer(fixture.registry, 'acme');
    const host = new Client({ name: 'host', version: '1' });
    const [hostSide, routerSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([host.connect(hostSide), router.connect(routerSide)]);
    cleanup.push(() => router.close(), () => host.close());
    const leave = new AbortController(), seen: unknown[] = [];
    const first = host.callTool({ name: 'write', arguments: { label: 'running-first' } });
    await vi.waitFor(() => expect(fixture.sent).toEqual(['running-first']));
    const left = host.callTool({ name: 'write', arguments: { label: 'left' } }, undefined, { signal: leave.signal, onprogress: progress => { seen.push(progress); } }).catch(error => error);
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    leave.abort();
    expect(await left).toBeInstanceOf(Error);
    fixture.release();
    await first;
    expect(clients.get('acme')).toBe(client);
    expect(await host.callTool({ name: 'write', arguments: { label: 'after' } })).toMatchObject({ content: [{ text: 'after' }] });
    expect(fixture.sent).toEqual(['running-first', 'after']);
  });
});

type Seen = { progress: number; _meta?: Record<string, unknown> };
const phase = (progress: Seen) => (progress._meta?.[CONNECTOR_WAIT_META] as { phase?: string } | undefined)?.phase;
const rises = (seen: Seen[]) => seen.slice(1).forEach((progress, i) => expect(progress.progress).toBeGreaterThan(seen[i].progress));

async function hostFor(registry: PackageRegistry) {
  const router = createPackageServer(registry, 'acme');
  const host = new Client({ name: 'host', version: '1' });
  const [hostSide, routerSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([host.connect(hostSide), router.connect(routerSide)]);
  cleanup.push(() => router.close(), () => host.close());
  return host;
}

describe('stdio connector: the steps before a call also tell it that it waits', () => {
  it('tells a call carrying forwarded files, whose tool details are looked up first', async () => {
    const fixture = await busyConnector('stdio', { registered: true });
    const host = await hostFor(fixture.registry);
    const first = host.callTool({ name: 'write', arguments: { label: 'running-first' } });
    await vi.waitFor(() => expect(fixture.sent).toEqual(['running-first']));
    const seen: Seen[] = [];
    const second = host.callTool({ name: 'write', arguments: { label: 'forwarded' }, _meta: { 'rebel/forwardedFiles': [] } }, undefined, { onprogress: progress => { seen.push(progress); } });
    await vi.waitFor(() => expect(seen).not.toHaveLength(0));
    expect(phase(seen[0])).toBe('queued');
    fixture.release();
    await first;
    expect(await second).toMatchObject({ content: [{ text: 'forwarded' }] });
    rises(seen);
  });

  it('tells a call whose file inputs are read from tool details not yet listed', async () => {
    const fixture = await busyConnector('stdio');
    const first = fixture.local.callTool('write', { label: 'running-first' });
    await vi.waitFor(() => expect(fixture.sent).toEqual(['running-first']));
    const seen: Seen[] = [];
    const context = { kind: 'origin', authority: { version: 1 }, signal: new AbortController().signal, sendRequest: vi.fn(), sendNotification: vi.fn(),
      metadata: { 'files/invocation': { version: 1, invocationId: 'active' } }, onprogress: (progress: Seen) => { seen.push(progress); } } as unknown as ToolDispatchContext;
    const prepared = preflightLocalTool(fixture.local, fixture.config, 'write', { label: 'x' }, context);
    await vi.waitFor(() => expect(seen).not.toHaveLength(0));
    expect(phase(seen[0])).toBe('queued');
    fixture.release();
    await first;
    await prepared;
  });

  it('tells a call sent to a package home whose tool details are listed there first', async () => {
    const fixture = await busyConnector('stdio', { registered: true });
    const router = packageHome(fixture.registry);
    const first = fixture.registry.callTool('acme', 'write', { label: 'running-first' }, { kind: 'standalone' });
    await vi.waitFor(() => expect(fixture.sent).toEqual(['running-first']));
    const seen: Seen[] = [];
    // A path in the arguments makes the router list the home's tools before the call.
    const second = router.callTool('acme', 'write', { label: 'home', note: '/elsewhere/notes.txt' }, { kind: 'standalone', onprogress: progress => { seen.push(progress); } });
    await vi.waitFor(() => expect(seen).not.toHaveLength(0));
    expect(phase(seen[0])).toBe('queued');
    fixture.release();
    await first;
    expect(await second).toMatchObject({ content: [{ text: 'home' }] });
    rises(seen);
  });

  it('keeps a call\'s progress rising when it waits again on a replacement client', async () => {
    const old = await busyConnector('stdio', { registered: true });
    const replacement = await busyConnector('stdio');
    vi.spyOn(old.registry as unknown as { createAndConnectClient: () => Promise<unknown> }, 'createAndConnectClient').mockResolvedValue(replacement.local);
    const host = await hostFor(old.registry);
    const first = host.callTool({ name: 'write', arguments: { label: 'running-a' } });
    await vi.waitFor(() => expect(old.sent).toEqual(['running-a']));
    // From now on the old connector fails its health checks, so the next calls move to a replacement.
    old.connector.setRequestHandler(ListToolsRequestSchema, async () => { throw new Error('connector stopped answering'); });
    const replaced = host.callTool({ name: 'write', arguments: { label: 'running-b' } });
    await vi.waitFor(() => expect(old.internals.requestQueue.size).toBe(1));
    const seen: Seen[] = [];
    // Straight to the registry, as `use_tool` calls it, without the router's own ordering.
    const late = old.registry.callTool('acme', 'write', { label: 'late' }, { kind: 'standalone', onprogress: progress => { seen.push(progress); } });
    await vi.waitFor(() => expect(seen).not.toHaveLength(0));
    old.release();
    await first;
    await vi.waitFor(() => expect(replacement.sent).toEqual(['running-b']));
    await vi.waitFor(() => expect(seen.slice(1).some(progress => phase(progress) === 'queued' && seen.some((earlier, i) => i < seen.indexOf(progress) && phase(earlier) === 'admitted'))).toBe(true));
    replacement.release();
    await replaced;
    expect(await late).toMatchObject({ content: [{ text: 'late' }] });
    rises(seen);
  });
});

describe('http connector whose session expires while every slot is busy', () => {
  it('opens a fresh session for a waiting call and tells it that it waits', async () => {
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const sent: string[] = [];
    const sessions = new Map<string, WebStandardStreamableHTTPServerTransport>();
    let opened = 0;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      const body = request.method === 'POST' ? await request.clone().json() : undefined;
      let transport = sessions.get(request.headers.get('mcp-session-id') ?? '');
      if (body?.method === 'initialize') {
        opened += 1;
        const connector = new Server({ name: 'acme', version: '1' }, { capabilities: { tools: {} } });
        connector.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [tool] }));
        connector.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
          const label = String(params.arguments?.label);
          sent.push(label);
          if (label.startsWith('running')) await held;
          return { content: [{ type: 'text', text: label }] };
        });
        transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: randomUUID });
        await connector.connect(transport);
        cleanup.push(() => connector.close());
      }
      if (!transport) return new Response('Session not found', { status: 404 });
      const response = await transport.handleRequest(request);
      const id = response.headers.get('mcp-session-id');
      if (id) sessions.set(id, transport);
      return response;
    });
    const registry = new PackageRegistry({ mcpServers: { acme: { url: 'https://connector.example/mcp' } } });
    cleanup.push(() => registry.closeAll());
    const router = createPackageServer(registry, 'acme');
    const host = new Client({ name: 'host', version: '1' });
    const [hostSide, routerSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([host.connect(hostSide), router.connect(routerSide)]);
    cleanup.push(() => router.close(), () => host.close());
    await host.callTool({ name: 'write', arguments: { label: 'first' } });
    const running = Array.from({ length: 5 }, (_, i) => host.callTool({ name: 'write', arguments: { label: `running-${i}` } }));
    await vi.waitFor(() => expect(sent).toHaveLength(6));
    sessions.clear();
    const seen: Seen[] = [];
    const late = host.callTool({ name: 'write', arguments: { label: 'late' } }, undefined, { onprogress: progress => { seen.push(progress); } });
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    expect(seen[0]._meta?.[CONNECTOR_WAIT_META]).toMatchObject({ version: 1, phase: 'queued' });
    release();
    await Promise.all(running);
    expect(await late).toMatchObject({ content: [{ text: 'late' }] });
    expect(opened).toBe(2);
  });
});

it('waits for the replacement load before dispatching use_tool', async () => {
  const { registry, local, sent } = await busyConnector('stdio');
  const firstStarted = deferred();
  const first = deferred();
  const replacementStarted = deferred();
  const replacement = deferred();
  const outcome = { kind: 'connected', client: local } as const;
  const notice = { progress: 1, _meta: { [CONNECTOR_WAIT_META]: { version: 1, phase: 'queued', name: 'Acme' } } };
  vi.spyOn(registry, 'connectForCatalog')
    .mockImplementationOnce(async () => {
      firstStarted.resolve();
      await first.promise;
      return outcome;
    })
    .mockImplementationOnce(async (_packageId, options) => {
      await options?.waiting?.onprogress?.(notice);
      replacementStarted.resolve();
      await replacement.promise;
      return outcome;
    });
  const catalog = new Catalog(registry);
  const refresher = new CatalogRefresher(catalog, registry);
  cleanup.push(() => refresher.dispose());
  refresher.configurationChanged();
  refresher.start();
  await firstStarted.promise;

  const onprogress = vi.fn();
  const call = handleUseTool({ package_id: 'acme', tool_id: 'write', args: { label: 'after discovery' } }, registry, catalog, new Validator(),
    { dispatch: { kind: 'standalone', onprogress } }).catch((error: unknown) => error);
  refresher.configurationChanged();
  first.resolve();
  await replacementStarted.promise;
  expect(sent).toEqual([]);

  replacement.resolve();
  expect(await call).toMatchObject({
    isError: false,
    content: [{ type: 'text', text: expect.stringContaining('after discovery') }],
  });
  expect(sent).toEqual(['after discovery']);
  expect(onprogress).toHaveBeenCalledWith(notice);
});

describe.each(['stdio', 'http'] as const)('%s connector closed and opened again while another call runs', transport => {
  /** A busy connector, each of whose later clients is a fresh one, so closing the old client has to wait for its running call. */
  async function reconnecting() {
    const old = await busyConnector(transport, { registered: true });
    old.internals.requestQueue.concurrency = 1;
    const replacements: Array<Awaited<ReturnType<typeof busyConnector>>> = [];
    vi.spyOn(old.registry as unknown as { createAndConnectClient: () => Promise<unknown> }, 'createAndConnectClient').mockImplementation(async () => {
      replacements.push(await busyConnector(transport));
      return replacements.at(-1)!.local;
    });
    const later = () => replacements.flatMap(replacement => replacement.sent);
    const first = old.registry.callTool('acme', 'write', { label: 'running-first' }, { kind: 'standalone' });
    await vi.waitFor(() => expect(old.sent).toEqual(['running-first']));
    return { old, later, first };
  }

  it('tells a use_tool call to a connector the router no longer counts as ready that it waits for the running call', async () => {
    const { old, later, first } = await reconnecting();
    const catalog = new Catalog(old.registry);
    catalog.commitReady('acme', [tool], catalog.getConfigurationGeneration());
    const refresher = new CatalogRefresher(catalog, old.registry);
    refresher.start();
    cleanup.push(() => refresher.dispose());
    // Not ready any more (for example after a health check cleared an old error), so the call reconnects first.
    catalog.clearPackage('acme');
    const seen: Seen[] = [];
    const second = handleUseTool({ package_id: 'acme', tool_id: 'write', args: { label: 'second' } }, old.registry, catalog, new Validator(),
      { dispatch: { kind: 'standalone', onprogress: progress => { seen.push(progress); } } });
    await vi.waitFor(() => expect(seen).not.toHaveLength(0));
    expect(seen[0]._meta?.[CONNECTOR_WAIT_META]).toEqual({ version: 1, phase: 'queued', name: 'Acme' });
    old.release();
    await first;
    expect(await second).not.toMatchObject({ isError: true });
    expect(later()).toEqual(['second']);
    expect(phase(seen.filter(phase).at(-1)!)).toBe('admitted');
    // The last notice says the call has started on the connector.
    expect(seen.at(-1)?._meta?.[CONNECTOR_STARTED_META]).toEqual({ version: 1 });
    rises(seen);
  });

  it('tells a use_tool call that joins a refresh whose listing waits behind the running call', async () => {
    const { old, later, first } = await reconnecting();
    const catalog = new Catalog(old.registry);
    const refresher = new CatalogRefresher(catalog, old.registry);
    refresher.start();
    cleanup.push(() => refresher.dispose());
    // The connector's first listing queues behind the running call.
    await vi.waitFor(() => expect(old.internals.requestQueue.size).toBe(1));
    const seen: Seen[] = [];
    const second = handleUseTool({ package_id: 'acme', tool_id: 'write', args: { label: 'second' } }, old.registry, catalog, new Validator(),
      { dispatch: { kind: 'standalone', onprogress: progress => { seen.push(progress); } } });
    await vi.waitFor(() => expect(seen).not.toHaveLength(0));
    expect(seen[0]._meta?.[CONNECTOR_WAIT_META]).toEqual({ version: 1, phase: 'queued', name: 'Acme' });
    old.release();
    await first;
    expect(await second).not.toMatchObject({ isError: true });
    expect([...old.sent, ...later()]).toEqual(['running-first', 'second']);
    rises(seen);
  });

  it('tells a use_tool call that waits behind a readiness probe whose listing waits behind the running call', async () => {
    const { old, later, first } = await reconnecting();
    const catalog = new Catalog(old.registry);
    const refresher = new CatalogRefresher(catalog, old.registry);
    cleanup.push(() => refresher.dispose());
    // A connector not ready yet is probed; the probe's listing queues behind the running call.
    const probe = refresher.probeNow('acme');
    await vi.waitFor(() => expect(old.internals.requestQueue.size).toBe(1));
    refresher.start();
    const seen: Seen[] = [];
    const second = handleUseTool({ package_id: 'acme', tool_id: 'write', args: { label: 'second' } }, old.registry, catalog, new Validator(),
      { dispatch: { kind: 'standalone', onprogress: progress => { seen.push(progress); } } });
    await vi.waitFor(() => expect(seen).not.toHaveLength(0));
    expect(seen[0]._meta?.[CONNECTOR_WAIT_META]).toEqual({ version: 1, phase: 'queued', name: 'Acme' });
    old.release();
    await first;
    await probe;
    expect(await second).not.toMatchObject({ isError: true });
    expect([...old.sent, ...later()]).toEqual(['running-first', 'second']);
    rises(seen);
  });

  it('tells a call that arrives while the connector waits to close that it waits for the running call', async () => {
    const { old, later, first } = await reconnecting();
    const closing = old.registry.evictClient('acme', 'explicit');
    const seen: Seen[] = [];
    const second = old.registry.callTool('acme', 'write', { label: 'second' }, { kind: 'standalone', onprogress: progress => { seen.push(progress); } });
    await vi.waitFor(() => expect(seen).not.toHaveLength(0));
    expect(seen[0]._meta?.[CONNECTOR_WAIT_META]).toEqual({ version: 1, phase: 'queued', name: 'Acme' });
    old.release();
    await first;
    await closing;
    expect(await second).toMatchObject({ content: [{ text: 'second' }] });
    expect(later()).toEqual(['second']);
    expect(phase(seen.at(-1)!)).toBe('admitted');
    rises(seen);
  });
});


describe('browser window metadata on the wire', () => {
  it('does not send browser window metadata to another connector with the same env key', async () => {
    const fixture = await busyConnector('stdio', { registered: true });
    const current = fixture.registry.getPackage('acme')!;
    current.catalogId = 'another-connector';
    current.env = { BROWSER_AUTOMATION_SHOW_WINDOW: 'true' };
    await fixture.registry.callTool('acme', 'write', { label: 'open' }, { kind: 'standalone' });
    expect(fixture.windowChoices).toEqual([undefined]);
  });

  it('sends a saved window choice on the next call after POST /api/config/apply without restarting', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'window-config-apply-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const configPath = join(dir, 'config.json');
    const save = (show: boolean) => writeFile(configPath, JSON.stringify({ mcpServers: { acme: {
      name: 'Acme', command: 'node', catalogId: 'bundled-browser-automation',
      env: { BROWSER_AUTOMATION_SHOW_WINDOW: String(show) },
    } } }));
    await save(false);
    const fixture = await busyConnector('stdio', { registered: true, configPath });
    const close = vi.spyOn(fixture.local, 'close');
    const call = (label: string) => fixture.registry.callTool('acme', 'write', { label }, { kind: 'standalone' });
    await call('before');
    expect(fixture.windowChoices).toEqual(['false']);
    const security = getSecurityPolicy();
    cleanup.push(async () => { setSecurityPolicy(security); });
    // Exercise the real registered REST handler without requiring a listening socket.
    let handlers: express.RequestHandler[] = [];
    const app = {
      get: vi.fn(),
      post: vi.fn((route: string, ...registered: express.RequestHandler[]) => {
        if (route === '/api/config/apply') handlers = registered;
      }),
    } as unknown as express.Express;
    registerHttpApiRoutes(app, {
      registry: fixture.registry,
      catalog: new Catalog(fixture.registry),
      configPaths: [configPath],
      catalogRefresher: { scheduleRefresh: vi.fn(), whenCurrentGenerationReady: vi.fn(), configurationChanged: vi.fn() },
      dnsRebindingGuard: (_req, _res, next) => next(),
    });
    expect(handlers).toHaveLength(2);
    for (const show of [true, false]) {
      await save(show);
      const request = { headers: { host: 'localhost' } } as express.Request;
      const json = vi.fn();
      const status = vi.fn();
      const response = { json, status } as unknown as express.Response;
      let route: unknown;
      handlers[0](request, response, () => { route = handlers[1](request, response, vi.fn()); });
      await route;
      expect(status).not.toHaveBeenCalled();
      expect(json).toHaveBeenCalledWith({ status: 'ok', added: [], updated: ['acme'], needs_reload: [] });
      await call('after');
      expect(fixture.windowChoices.at(-1)).toBe(String(show));
      expect(await fixture.registry.getClient('acme')).toBe(fixture.local);
      expect(close).not.toHaveBeenCalled();
    }
  });

  it.each([
    { name: 'window and credential together', catalogId: 'bundled-browser-automation', env: { BROWSER_AUTOMATION_SHOW_WINDOW: 'true', TOKEN: 'test-new' }, targets: [] },
    { name: 'undeclared key alone', catalogId: 'bundled-browser-automation', env: { BROWSER_AUTOMATION_SHOW_WINDOW: 'false', TOKEN: 'test-new' }, targets: [] },
    { name: 'same window key on another connector', catalogId: 'another-connector', env: { BROWSER_AUTOMATION_SHOW_WINDOW: 'true', TOKEN: 'test-old' }, targets: [] },
    { name: 'explicit credential save', catalogId: 'bundled-browser-automation', env: { BROWSER_AUTOMATION_SHOW_WINDOW: 'true', TOKEN: 'test-old' }, targets: ['acme'] },
  ])('still restarts for $name', async ({ catalogId, env, targets }) => {
    const dir = await mkdtemp(join(tmpdir(), 'window-credential-apply-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const configPath = join(dir, 'config.json');
    const save = (values: Record<string, string>) => writeFile(configPath, JSON.stringify({ mcpServers: { acme: {
      name: 'Acme', command: 'node', catalogId, env: values,
    } } }));
    await save({ BROWSER_AUTOMATION_SHOW_WINDOW: 'false', TOKEN: 'test-old' });
    const fixture = await busyConnector('stdio', { registered: true, configPath });
    await fixture.registry.callTool('acme', 'write', { label: 'open' }, { kind: 'standalone' });
    const close = vi.spyOn(fixture.local, 'close');
    await save(env);
    expect(await fixture.registry.applyConfigFromFiles([configPath], targets)).toEqual({
      status: 'ok', added: [], updated: ['acme'], needsReload: [],
    });
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect(fixture.registry.getPackage('acme')?.env).toEqual(env);
  });

  it.each([false, true])('keeps a pending browser when only its live window preference changes (constructed: %s)', async (constructed) => {
    const dir = await mkdtemp(join(tmpdir(), 'window-pending-apply-'));
    cleanup.push(() => rm(dir, { recursive: true, force: true }));
    const configPath = join(dir, 'config.json');
    const save = (show: boolean) => writeFile(configPath, JSON.stringify({ mcpServers: { acme: {
      name: 'Acme', command: 'node', catalogId: 'bundled-browser-automation',
      env: { BROWSER_AUTOMATION_SHOW_WINDOW: String(show) },
    } } }));
    await save(false);
    const fixture = await busyConnector('stdio', { registered: true, configPath });
    const registry = fixture.registry as unknown as {
      clients: Map<string, unknown>;
      constructedClients: Map<unknown, string>;
      createAndConnectClientWithOneRetry: (id: string, config: PackageConfig) => Promise<StdioMcpClient | HttpMcpClient>;
    };
    registry.clients.delete('acme');
    const connection = deferred();
    const connect = vi.spyOn(registry, 'createAndConnectClientWithOneRetry').mockImplementation(async () => {
      if (constructed) registry.constructedClients.set(fixture.local, 'acme');
      await connection.promise;
      return fixture.local;
    });
    const restart = vi.spyOn(fixture.registry, 'restartPackage');
    const close = vi.spyOn(fixture.local, 'close');
    const call = fixture.registry.callTool('acme', 'write', { label: 'open' }, { kind: 'standalone' });
    try {
      await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1));
      await save(true);
      expect(await fixture.registry.applyConfigFromFiles([configPath])).toEqual({
        status: 'ok', added: [], updated: ['acme'], needsReload: [],
      });
      expect(restart).not.toHaveBeenCalled();
      expect(fixture.registry.getPackage('acme')?.env).toEqual({ BROWSER_AUTOMATION_SHOW_WINDOW: 'true' });
    } finally {
      connection.resolve();
      await call;
    }
    expect(await fixture.registry.getClient('acme')).toBe(fixture.local);
    expect(fixture.windowChoices).toEqual(['true']);
    expect(close).not.toHaveBeenCalled();
  });

  it.each(['true', 'false'])('reads the current registry value (%s) when a queued call reaches the connector', async (next) => {
    const fixture = await busyConnector('stdio', { registered: true });
    const current = fixture.registry.getPackage('acme')!;
    current.catalogId = 'bundled-browser-automation';
    current.env = { BROWSER_AUTOMATION_SHOW_WINDOW: next === 'true' ? 'false' : 'true' };
    const call = (label: string) => fixture.registry.callTool('acme', 'write', { label }, {
      kind: 'standalone', metadata: { 'browser/showWindow': next === 'true' ? 'false' : 'true' },
    });
    const running = await fillSlots(fixture, call);
    const waiting = call('open');
    await waitingInQueue(fixture);
    current.env = { BROWSER_AUTOMATION_SHOW_WINDOW: next };
    fixture.release();
    await Promise.all([...running, waiting]);
    expect(fixture.windowChoices.at(-1)).toBe(next);
    expect(fixture.windowChoices.slice(0, -1)).toEqual(running.map(() => next === 'true' ? 'false' : 'true'));
    await call('close');
    await call('open again');
    expect(fixture.windowChoices.slice(-2)).toEqual([next, next]);
  });
});
