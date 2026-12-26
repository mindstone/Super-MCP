import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { computeSecurityAnnotation } from '../src/handlers/annotateToolSecurity.js';
import { handleBulkExport } from '../src/handlers/bulkExport.js';
import { createPackageServer } from '../src/packageEndpoint.js';
import { PackageRegistry } from '../src/registry.js';
import { SecurityPolicy, setSecurityPolicy } from '../src/security.js';
import { assertToolAccess } from '../src/toolAccess.js';
import { ERROR_CODES } from '../src/types.js';
import type { Catalog } from '../src/catalog.js';

vi.mock('../src/logging.js', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

// The host decides whether a community tool that runs code, reaches files or is unclassified may
// run, before it calls Super-MCP. Super-MCP refuses only what its own policy, an administrator or
// the user turned off, and passes every other call on.
const registry = () => new PackageRegistry({
  mcpServers: {
    'work-pipedrive': { command: 'unused', catalogId: 'pipedrive' },
    'browser-2': { command: 'unused', catalogId: 'playwright' },
    'imported-pipedrive': { command: 'npx', args: ['-y', '@iamsamuelfraga/mcp-pipedrive@2.0.0'] },
    'imported-browser': { command: 'npx', args: ['@playwright/mcp@latest', '--headless'] },
  },
} as any);

const CALLS: ReadonlyArray<readonly [string, string, Record<string, unknown>]> = [
  ['work-pipedrive', 'files_upload', {}], // local files
  ['imported-pipedrive', 'deals_attach_file', {}],
  ['browser-2', 'browser_run_code', { code: '1' }], // runs code
  ['imported-browser', 'browser_run_code', { code: '1' }],
  ['browser-2', 'browser_run_code_unsafe', {}], // unclassified
  ['browser-2', 'browser_take_screenshot', { filename: 'x.png' }], // a file argument
];

// Each setting that turns a tool off, with what a refused call says.
const TURNED_OFF = [
  { label: 'the security policy', reason: 'security-policy', text: /block|allow/i, policy: () => new SecurityPolicy({ blockedTools: ['files_upload'] }) },
  { label: 'an administrator', reason: 'admin-disabled', text: /disabled by your organization's administrator/, policy: () => {
    const policy = new SecurityPolicy({});
    policy.setAdminDisabledTools({ pipedrive: ['files_upload'] });
    return policy;
  } },
  { label: 'the user', reason: 'user-disabled', text: /disabled by user preference/, policy: () => {
    const policy = new SecurityPolicy({});
    policy.setUserDisabledTools({ 'work-pipedrive': ['files_upload'] });
    return policy;
  } },
];

describe('community connector tools reach their connector on every route', () => {
  const cleanup: Array<() => unknown> = [];
  afterEach(async () => {
    setSecurityPolicy(new SecurityPolicy({}));
    vi.unstubAllEnvs();
    for (const step of cleanup.splice(0)) await step();
  });

  const bulkExport = async (reg: PackageRegistry, packageId: string, toolId: string, args: Record<string, unknown>) => {
    const workspace = mkdtempSync(path.join(tmpdir(), 'community-export-'));
    cleanup.push(() => rmSync(workspace, { recursive: true, force: true }));
    vi.stubEnv('REBEL_WORKSPACE_PATH', workspace);
    return handleBulkExport({ package_id: packageId, tool_id: toolId, args, output_file: 'out.ndjson', items_path: 'rows' }, reg, {
      ensurePackageLoaded: async () => undefined,
      getPackageStatus: () => 'ready',
      getTool: () => ({ tool: { annotations: { readOnlyHint: true } } }),
    } as unknown as Catalog);
  };

  const connectEndpoint = async (reg: PackageRegistry, packageId: string) => {
    vi.spyOn(reg, 'getClient').mockResolvedValue({ listTools: async () =>
      ['files_upload', 'deals_list', 'files_unreviewed'].map(name => ({ name, inputSchema: { type: 'object' } })),
    } as any);
    const server = createPackageServer(reg, packageId);
    const client = new Client({ name: 'fictional-test', version: '1.0.0' });
    const [left, right] = InMemoryTransport.createLinkedPair();
    cleanup.push(() => reg.closeAll(), () => server.close(), () => client.close());
    await Promise.all([server.connect(left), client.connect(right)]);
    return client;
  };

  it.each(CALLS)('admits and lists %s · %s as an ordinary tool', (packageId, toolId) => {
    const reg = registry();
    expect(() => assertToolAccess(reg, packageId, toolId)).not.toThrow();
    expect(computeSecurityAnnotation(packageId, reg.getPackage(packageId), toolId)).toEqual({});
  });

  it.each(CALLS)('dispatches %s · %s to the connector', async (packageId, toolId, args) => {
    const reg = registry();
    const lease = vi.spyOn(reg as any, 'acquireLease').mockRejectedValue(new Error('reached the connector'));
    await expect(reg.callTool(packageId, toolId, args, { kind: 'standalone' })).rejects.toThrow('reached the connector');
    expect(lease).toHaveBeenCalledWith(packageId);
  });

  it.each(CALLS)('exports from %s · %s', async (packageId, toolId, args) => {
    const reg = registry();
    const dispatch = vi.spyOn(reg, 'callTool').mockResolvedValue({ content: [{ type: 'text', text: '{"rows":[{"id":1}]}' }] });
    const result = await bulkExport(reg, packageId, toolId, args);
    expect(result.isError).not.toBe(true);
    expect(dispatch.mock.calls[0].slice(0, 3)).toEqual([packageId, toolId, args]);
  });

  it("shows the tools in the package endpoint's list and runs them", async () => {
    const reg = registry();
    const client = await connectEndpoint(reg, 'work-pipedrive');
    const dispatch = vi.spyOn(reg, 'callTool').mockResolvedValue({ content: [{ type: 'text', text: 'done' }] });
    expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(['files_upload', 'deals_list', 'files_unreviewed']);
    for (const name of ['files_upload', 'files_unreviewed']) {
      expect(await client.callTool({ name, arguments: { a: 1 } })).toMatchObject({ content: [{ text: 'done' }] });
      expect(dispatch.mock.lastCall?.slice(0, 3)).toEqual(['work-pipedrive', name, { a: 1 }]);
    }
  });

  describe.each(TURNED_OFF)('a tool turned off by $label', ({ reason, text, policy }) => {
    it('stays off for a call, a listing, an export and the package endpoint', async () => {
      setSecurityPolicy(policy());
      const reg = registry();
      expect(() => assertToolAccess(reg, 'work-pipedrive', 'files_upload')).toThrow(expect.objectContaining({
        code: ERROR_CODES.TOOL_BLOCKED, message: expect.stringMatching(text), data: expect.objectContaining({ reason }),
      }));
      expect(computeSecurityAnnotation('work-pipedrive', reg.getPackage('work-pipedrive'), 'files_upload')).toMatchObject({ blocked: true });
      expect(computeSecurityAnnotation('work-pipedrive', reg.getPackage('work-pipedrive'), 'deals_list')).toEqual({});

      const client = await connectEndpoint(reg, 'work-pipedrive');
      const dispatch = vi.spyOn(reg, 'callTool');
      const exported = await bulkExport(reg, 'work-pipedrive', 'files_upload', {});
      expect(exported).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(text) }] });
      expect((await client.listTools()).tools.map(tool => tool.name)).toEqual(['deals_list', 'files_unreviewed']);
      expect(await client.callTool({ name: 'files_upload', arguments: {} })).toMatchObject({ isError: true, content: [{ text: expect.stringMatching(text) }] });
      expect(dispatch).not.toHaveBeenCalled();
    });
  });

  it('keeps the catalog id of a connection written in the legacy packages format', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'community-legacy-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    const configPath = path.join(dir, 'config.json');
    writeFileSync(configPath, JSON.stringify({
      packages: [{ id: 'legacy-crm', name: 'Legacy CRM', transport: 'stdio', command: 'unused', visibility: 'default', catalogId: 'pipedrive' }],
    }));
    const reg = await PackageRegistry.fromConfigFile(configPath);
    expect(reg.getPackage('legacy-crm')?.catalogId).toBe('pipedrive');
    const policy = new SecurityPolicy({});
    policy.setAdminDisabledTools({ pipedrive: ['files_upload'] });
    setSecurityPolicy(policy);
    expect(() => assertToolAccess(reg, 'legacy-crm', 'files_upload')).toThrow(expect.objectContaining({ code: ERROR_CODES.TOOL_BLOCKED }));
    expect(() => assertToolAccess(reg, 'legacy-crm', 'deals_attach_file')).not.toThrow();
  });
});
