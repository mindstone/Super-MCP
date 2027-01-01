import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Catalog } from '../src/catalog.js';
import { CatalogRefresher } from '../src/catalogRefresher.js';
import { HttpMcpClient } from '../src/clients/httpClient.js';
import { PackageRegistry } from '../src/registry.js';
import type { PackageConfig, McpClient } from '../src/types.js';

// Suppress logger output during tests
const logger = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));
vi.mock('../src/logging.js', () => ({ getLogger: () => logger }));

/** Create a minimal mock McpClient whose connect/listTools reject with the given error. */
function createFailingClient(error: Error): McpClient {
  return {
    connect: vi.fn().mockRejectedValue(error),
    listTools: vi.fn().mockRejectedValue(error),
    callTool: vi.fn().mockRejectedValue(error),
    close: vi.fn().mockResolvedValue(undefined),
    healthCheck: vi.fn().mockResolvedValue('error'),
    requiresAuth: vi.fn().mockResolvedValue(false),
    isAuthenticated: vi.fn().mockResolvedValue(false),
    readResource: vi.fn().mockRejectedValue(error),
    hasPendingRequests: vi.fn().mockReturnValue(false),
  } as unknown as McpClient;
}

/** Create a mock PackageRegistry that returns the given package config and throws the given error from getClient. */
function createMockRegistry(pkg: PackageConfig | undefined, clientError: Error): PackageRegistry {
  return {
    getClient: vi.fn().mockRejectedValue(clientError),
    getPackage: vi.fn().mockReturnValue(pkg),
    setupBlockReason: vi.fn().mockReturnValue(undefined),
    getPackages: vi.fn().mockReturnValue(pkg ? [pkg] : []),
    healthCheck: vi.fn().mockResolvedValue('error'),
    restartPackage: vi.fn().mockResolvedValue({ success: false, message: 'not running' }),
  } as unknown as PackageRegistry;
}

// ---------------------------------------------------------------------------
// Connection-refused error detection on localhost URLs
// ---------------------------------------------------------------------------

describe('Catalog error detection: localhost ECONNREFUSED', () => {
  const localhostPkg: PackageConfig = {
    id: 'beeper',
    name: 'Beeper',
    transport: 'http',
    base_url: 'http://localhost:23373/v0/mcp',
    visibility: 'default',
  };

  const localhost127Pkg: PackageConfig = {
    id: 'figma-desktop',
    name: 'Figma (Desktop)',
    transport: 'http',
    base_url: 'http://127.0.0.1:3845/mcp',
    visibility: 'default',
  };

  const remotePkg: PackageConfig = {
    id: 'remote-service',
    name: 'Remote Service',
    transport: 'http',
    base_url: 'https://api.example.com/mcp',
    visibility: 'default',
  };

  it('returns friendly message for ECONNREFUSED on localhost URL', async () => {
    const error = new Error('connect ECONNREFUSED 127.0.0.1:23373');
    const registry = createMockRegistry(localhostPkg, error);
    const catalog = new Catalog(registry);

    await catalog.refreshPackage('beeper');

    expect(catalog.getPackageStatus('beeper')).toBe('error');
    expect(catalog.getPackageError('beeper')).toBe(
      "Beeper isn't running. Open Beeper on your computer and try again."
    );
  });

  it('returns friendly message for ECONNREFUSED on 127.0.0.1 URL', async () => {
    const error = new Error('connect ECONNREFUSED 127.0.0.1:3845');
    const registry = createMockRegistry(localhost127Pkg, error);
    const catalog = new Catalog(registry);

    await catalog.refreshPackage('figma-desktop');

    expect(catalog.getPackageStatus('figma-desktop')).toBe('error');
    expect(catalog.getPackageError('figma-desktop')).toBe(
      "Figma (Desktop) isn't running. Open Figma (Desktop) on your computer and try again."
    );
  });

  it('returns generic error for ECONNREFUSED on non-localhost URL', async () => {
    const error = new Error('connect ECONNREFUSED 93.184.216.34:443');
    const registry = createMockRegistry(remotePkg, error);
    const catalog = new Catalog(registry);

    await catalog.refreshPackage('remote-service');

    expect(catalog.getPackageStatus('remote-service')).toBe('error');
    // Should contain the raw error message, not the friendly one
    expect(catalog.getPackageError('remote-service')).toContain('ECONNREFUSED');
    expect(catalog.getPackageError('remote-service')).not.toContain("isn't running");
  });

  it('returns generic error for non-ECONNREFUSED error on localhost URL', async () => {
    const error = new Error('Request timeout after 30000ms');
    const registry = createMockRegistry(localhostPkg, error);
    const catalog = new Catalog(registry);

    await catalog.refreshPackage('beeper');

    expect(catalog.getPackageStatus('beeper')).toBe('error');
    expect(catalog.getPackageError('beeper')).toContain('timeout');
    expect(catalog.getPackageError('beeper')).not.toContain("isn't running");
  });

  it('returns auth_required for auth errors on localhost URL (auth takes precedence)', async () => {
    const error = new Error('401 Unauthorized');
    const registry = createMockRegistry(localhostPkg, error);
    const catalog = new Catalog(registry);

    await catalog.refreshPackage('beeper');

    expect(catalog.getPackageStatus('beeper')).toBe('auth_required');
    expect(catalog.getPackageError('beeper')).toBeUndefined();
  });

  it('detects TypeError("fetch failed") with .cause containing ECONNREFUSED', async () => {
    const cause = new Error('connect ECONNREFUSED 127.0.0.1:23373');
    const error = new TypeError('fetch failed');
    (error as any).cause = cause;
    const registry = createMockRegistry(localhostPkg, error);
    const catalog = new Catalog(registry);

    await catalog.refreshPackage('beeper');

    expect(catalog.getPackageStatus('beeper')).toBe('error');
    expect(catalog.getPackageError('beeper')).toBe(
      "Beeper isn't running. Open Beeper on your computer and try again."
    );
  });

  it('detects error with .cause.code === "ECONNREFUSED"', async () => {
    const cause = new Error('some socket error');
    (cause as any).code = 'ECONNREFUSED';
    const error = new TypeError('fetch failed');
    (error as any).cause = cause;
    const registry = createMockRegistry(localhostPkg, error);
    const catalog = new Catalog(registry);

    await catalog.refreshPackage('beeper');

    expect(catalog.getPackageStatus('beeper')).toBe('error');
    expect(catalog.getPackageError('beeper')).toBe(
      "Beeper isn't running. Open Beeper on your computer and try again."
    );
  });

  it('uses generic fallback message when package name is empty', async () => {
    const noNamePkg: PackageConfig = {
      id: 'unnamed-local',
      name: '',
      transport: 'http',
      base_url: 'http://localhost:9999/mcp',
      visibility: 'default',
    };
    const error = new Error('connect ECONNREFUSED 127.0.0.1:9999');
    const registry = createMockRegistry(noNamePkg, error);
    const catalog = new Catalog(registry);

    await catalog.refreshPackage('unnamed-local');

    expect(catalog.getPackageStatus('unnamed-local')).toBe('error');
    expect(catalog.getPackageError('unnamed-local')).toBe(
      "A local app isn't running. Check that the required app is open on your computer and try again."
    );
  });

  it('detects ECONNREFUSED through registry-wrapped errors (.originalError)', async () => {
    // The registry wraps connection errors: new Error(enhancedMessage) with .originalError = original
    const cause = new Error('connect ECONNREFUSED 127.0.0.1:23373');
    const fetchError = new TypeError('fetch failed');
    (fetchError as any).cause = cause;
    // Simulate registry wrapper
    const wrappedError = new Error(
      "Failed to connect to MCP package 'beeper'.\nTransport: http\nURL: http://localhost:23373/v0/mcp\n\nOriginal error: fetch failed"
    );
    (wrappedError as any).originalError = fetchError;
    const registry = createMockRegistry(localhostPkg, wrappedError);
    const catalog = new Catalog(registry);

    await catalog.refreshPackage('beeper');

    expect(catalog.getPackageStatus('beeper')).toBe('error');
    expect(catalog.getPackageError('beeper')).toBe(
      "Beeper isn't running. Open Beeper on your computer and try again."
    );
  });

  it('detects error with top-level .code === "ECONNREFUSED"', async () => {
    const error = new Error('some connection error');
    (error as any).code = 'ECONNREFUSED';
    const registry = createMockRegistry(localhostPkg, error);
    const catalog = new Catalog(registry);

    await catalog.refreshPackage('beeper');

    expect(catalog.getPackageStatus('beeper')).toBe('error');
    expect(catalog.getPackageError('beeper')).toBe(
      "Beeper isn't running. Open Beeper on your computer and try again."
    );
  });
});

// ---------------------------------------------------------------------------
// Timeouts (FOX-13927): plain words for the person, the raw text for the log
// ---------------------------------------------------------------------------

describe('Catalog error detection: timeouts', () => {
  const PLAIN = 'Calendar took too long to respond. Rebel will try loading the tools again. If it keeps happening, turn the connector off and back on in Settings → Connectors.';
  let server: Server | undefined;
  let refresher: CatalogRefresher | undefined;
  let openRegistry: PackageRegistry | undefined;

  beforeEach(() => {
    logger.error.mockClear();
    logger.warn.mockClear();
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await refresher?.dispose();
    await openRegistry?.closeAll();
    server?.closeAllConnections();
    server?.close();
    refresher = server = openRegistry = undefined;
  });

  /** Refreshes for real, and returns the text the failure was logged with. */
  async function refresh(registry: PackageRegistry, refreshTimeoutMs?: number) {
    openRegistry = registry;
    const catalog = new Catalog(registry);
    refresher = new CatalogRefresher(catalog, registry, { refreshTimeoutMs });
    refresher.start();
    await refresher.refreshNow('calendar', { reason: 'explicit' });
    const logged = logger.error.mock.calls.find(([message]) => message === 'Failed to refresh package catalog')?.[1];
    return { catalog, logged: logged?.error as string };
  }

  function expectPlainAndRetried(catalog: Catalog, text = PLAIN) {
    expect(catalog.getPackageStatus('calendar')).toBe('error');
    expect(catalog.getPackageError('calendar')).toBe(text);
    // "Rebel will try loading the tools again" is true: the next try is booked.
    expect(catalog.getRetryHint('calendar', Date.now()).retryAt).toBeGreaterThan(Date.now());
  }

  const stdioPkg: PackageConfig = {
    id: 'calendar', name: 'Calendar', transport: 'stdio', visibility: 'default',
    command: process.execPath, args: ['-e', 'setInterval(() => {}, 1000)'],
  };

  /** Connects like a real connector; `onList` is what it does with listing number `lists`. */
  const connectorThat = (onList: string): PackageConfig => ({
    ...stdioPkg,
    args: ['-e', `
      let lists = 0;
      require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
        const { id, method, params } = JSON.parse(line);
        const reply = (body) => console.log(JSON.stringify({ jsonrpc: '2.0', id, ...body }));
        if (method === 'initialize') reply({ result: {
          protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'calendar', version: '1' },
        } });
        if (method === 'tools/list') { lists += 1; ${onList} }
      });`],
  });

  it('a connector start that outlasts the connect limit', async () => {
    vi.stubEnv('SUPER_MCP_CONNECT_TIMEOUT_MS', '150');
    const registry = new PackageRegistry({ packages: [stdioPkg] });
    const { catalog, logged } = await refresh(registry);
    expectPlainAndRetried(catalog);
    expect(logged).toBe("MCP client connect timed out after 150ms for package 'calendar'");
  }, 20_000);

  it('a connector that connects, then stops answering when asked for its tools', async () => {
    vi.stubEnv('SUPER_MCP_LIST_TOOLS_TIMEOUT', '1000');
    // It answers the health check's listing; the listing after that never gets an answer.
    const registry = new PackageRegistry({ packages: [connectorThat('if (lists === 1) reply({ result: { tools: [] } });')] });
    const { catalog, logged } = await refresh(registry);
    expectPlainAndRetried(catalog);
    expect(logged).toBe('MCP error -32001: Request timed out');
  }, 20_000);

  it('a connector that connects, then never answers its first listing', async () => {
    vi.stubEnv('SUPER_MCP_LIST_TOOLS_TIMEOUT', '1000');
    const registry = new PackageRegistry({ packages: [connectorThat('')] });
    const { catalog } = await refresh(registry);
    expectPlainAndRetried(catalog, "Calendar connected but isn't responding properly. Rebel will try loading the tools again. If it keeps happening, turn the connector off and back on in Settings → Connectors.");
    expect(logger.warn).toHaveBeenCalledWith('Connector failed its health check', { package_id: 'calendar' });
  }, 20_000);

  it("keeps a server's own words when it answers with the timeout code for something else", async () => {
    const registry = new PackageRegistry({ packages: [connectorThat(
      "reply(lists === 1 ? { result: { tools: [] } } : { error: { code: -32001, message: 'Session not found' } });",
    )] });
    const { catalog } = await refresh(registry);
    expectPlainAndRetried(catalog, 'MCP error -32001: Session not found');
  }, 20_000);

  it('a refresh that outlasts its own limit', async () => {
    const registry = new PackageRegistry({ packages: [stdioPkg] });
    vi.spyOn(registry, 'connectForCatalog').mockReturnValue(new Promise(() => undefined));
    const { catalog, logged } = await refresh(registry, 50);
    expectPlainAndRetried(catalog);
    expect(logged).toBe('Catalog refresh timed out after 50ms');
  }, 20_000);

  it('an HTTP connector whose server never answers, whose error the registry wraps', async () => {
    server = createServer(() => undefined);
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    const config: PackageConfig = {
      id: 'calendar', name: 'Calendar', transport: 'http', visibility: 'default', base_url: `http://127.0.0.1:${port}/api`,
    };
    const registry = new PackageRegistry({ packages: [config] });
    // The client and the registry have the same limit, so either can fire first. Here it is the client's.
    vi.spyOn(registry as unknown as { createAndConnectClient(): Promise<unknown> }, 'createAndConnectClient')
      .mockImplementation(async () => {
        vi.stubEnv('SUPER_MCP_CONNECT_TIMEOUT_MS', '150');
        const client = new HttpMcpClient('calendar', config);
        const error: unknown = await client.connect().then(() => undefined, (reason: unknown) => reason);
        await client.close();
        return { kind: 'transient_failure', failureClass: 'timeout', error };
      });
    const { catalog, logged } = await refresh(registry);
    expectPlainAndRetried(catalog);
    expect(logged).toContain("Failed to connect to MCP package 'calendar'");
    expect(logged).toContain("Original error: Connection timed out after 150ms for package 'calendar'");
  }, 20_000);

  it('names no connector when its configuration is gone', () => {
    const catalog = new Catalog(createMockRegistry(undefined, new Error('unused')));
    const error = Object.assign(new Error('Catalog refresh timed out after 65000ms'), { code: 'ETIMEDOUT' });
    expect(catalog.categorizeError('calendar', error)).toEqual({
      status: 'error',
      lastError: 'This connection took too long to respond. Rebel will try loading the tools again. If it keeps happening, turn the connector off and back on in Settings → Connectors.',
      logError: 'Catalog refresh timed out after 65000ms',
    });
  });
});
