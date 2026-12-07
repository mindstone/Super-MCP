import { afterEach, describe, expect, it, vi } from 'vitest';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { PackageRegistry } from '../src/registry.js';
import { startServer } from '../src/server.js';
import { USE_TOOLS_DESCRIPTION, USE_TOOLS_INPUT_JSON_SCHEMA } from '../src/useToolsContract.js';

type HandlerResult = {
  tools?: { name: string; description: string; inputSchema: unknown }[];
  content?: { type: string; text: string }[];
  isError?: boolean;
};
type Handler = (request: { params: { name?: string; arguments?: Record<string, unknown> } }, extra?: unknown) => Promise<HandlerResult>;
const handlers = vi.hoisted(() => new Map<unknown, Handler>());

vi.mock('../src/logging.js', () => ({
  getLogger: () => ({ setLevel: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('@modelcontextprotocol/sdk/server/index.js', () => ({
  Server: class {
    setRequestHandler(schema: unknown, handler: Handler) { handlers.set(schema, handler); }
    async connect() {}
    getClientCapabilities() { return {}; }
  },
}));
vi.mock('@modelcontextprotocol/sdk/server/stdio.js', () => ({ StdioServerTransport: class {} }));
vi.mock('../src/configWatcher.js', () => ({ ConfigWatcher: class { async start() {} } }));
vi.mock('../src/catalogRefresher.js', () => ({ CatalogRefresher: class { start() {} } }));

afterEach(() => {
  handlers.clear();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function startWith(capability: string | undefined) {
  vi.stubEnv('SUPER_MCP_HOST_BATCH_EXECUTION', capability);
  const registry = new PackageRegistry({ packages: [] });
  const getClient = vi.spyOn(registry, 'getClient');
  vi.spyOn(registry, 'startIdleReaper').mockImplementation(() => {});
  vi.spyOn(PackageRegistry, 'fromConfigFiles').mockResolvedValue(registry);
  vi.spyOn(process, 'on').mockReturnValue(process);
  await startServer({ configPaths: [], transport: 'stdio' });
  return {
    list: () => handlers.get(ListToolsRequestSchema)!({ params: {} }),
    call: (name: string, args: Record<string, unknown>) => handlers.get(CallToolRequestSchema)!({ params: { name, arguments: args } }),
    getClient,
  };
}

describe('host-owned use_tools on the actual server request handlers', () => {
  it.each([undefined, '0', 'true'])('does not advertise batch execution for capability %s', async capability => {
    const server = await startWith(capability);
    expect((await server.list()).tools?.map(tool => tool.name)).not.toContain('use_tools');
    for (const topic of ['getting_started', 'workflow', 'tool_discovery']) {
      expect(JSON.stringify(await server.call('get_help', { topic }))).not.toContain('use_tools');
    }
    const unknownTopic = await server.call('get_help', { topic: 'unknown_topic' });
    expect(unknownTopic.content?.[0]?.text).toContain('Unknown help topic: unknown_topic. Available topics:');
    expect(unknownTopic.content?.[0]?.text).not.toContain('use_tools');
  });

  it('advertises the router schema and approved description only with capability 1', async () => {
    const server = await startWith('1');
    const descriptor = (await server.list()).tools?.find(tool => tool.name === 'use_tools');
    expect(descriptor).toEqual({ name: 'use_tools', description: USE_TOOLS_DESCRIPTION, inputSchema: USE_TOOLS_INPUT_JSON_SCHEMA });
    expect(descriptor?.inputSchema).not.toHaveProperty('$schema');
    expect(descriptor?.inputSchema).toMatchObject({ properties: { continue_batch_id: { maxLength: 64 } } });
    expect(descriptor?.description).toBe('Run 1–20 package tool calls in one step. Give each call an `id`. Calls with no reference run '
      + 'together. To feed a call from an earlier result, put `{"$from": "<id>", "path": "/pointer"}` as an '
      + 'argument value (a JSON pointer; `*` takes that field from every item of a list); the call runs once '
      + 'the value is ready. Give `fields` (pointers) to get back only what you need. Use it when every call is '
      + 'known up front and nothing needs judging between them; when you must read one result before choosing '
      + 'the next call, use `use_tool` and look first. Each call is approved on its own: a call waiting for '
      + 'the person comes back `held`, the calls that need it `not_started`; after approval, run only those '
      + 'with `continue_batch_id`.');
    for (const topic of ['getting_started', 'workflow', 'tool_discovery', 'use_tools']) {
      expect(JSON.stringify(await server.call('get_help', { topic }))).toContain('use_tools');
    }
  });

  it.each([undefined, '1'])('refuses direct execution without connector access for capability %s', async capability => {
    const server = await startWith(capability);
    const result = await server.call('use_tools', { calls: [{ id: 'read', package_id: 'demo', tool_id: 'read' }] });
    expect(result.isError).toBe(true);
    expect(result.content?.[0]?.text).toContain('must be run by the host');
    expect(server.getClient).not.toHaveBeenCalled();
  });
});
