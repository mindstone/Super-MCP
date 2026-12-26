import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Catalog } from '../src/catalog.js';
import { handleAuthenticate } from '../src/handlers/authenticate.js';
import { PackageRegistry } from '../src/registry.js';
import { SecurityPolicy, setSecurityPolicy } from '../src/security.js';
import { assertToolAccess } from '../src/toolAccess.js';

vi.mock('../src/logging.js', () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const FIXTURE = path.resolve(__dirname, 'fixtures/fakeHostCodeServer.mjs');
// The host decides about these before it calls; Super-MCP runs what it is given.
const HOST_CODE = ['browser_run_code', 'browser_run_code_unsafe', 'browser_run_code_v2'];

const identities = [
  { label: 'by catalog id', entry: (journal: string) => ({ command: process.execPath, args: [FIXTURE, journal], catalogId: 'playwright' }) },
  { label: 'by package, with no catalog id', entry: (journal: string) => ({ command: process.execPath, args: [FIXTURE, journal, '@playwright/mcp@0.0.84'] }) },
];

// The registry's client, and the fresh local client a package with a home starts for itself.
const clients = [
  { label: 'the registry client', homes: undefined },
  { label: 'a homed local client', homes: { browser: { url: 'https://cloud.example.test/mcp/packages/browser' } } },
];

describe.each(identities)('a fake host-code connector identified $label', ({ entry }) => {
  const cleanup: Array<() => Promise<unknown>> = [];
  afterEach(async () => {
    setSecurityPolicy(new SecurityPolicy({}));
    for (const step of cleanup.splice(0)) await step();
  });

  const start = (options: { env?: Record<string, string>; packageHomes?: Record<string, { url: string }> } = {}) => {
    const journal = path.join(mkdtempSync(path.join(tmpdir(), 'fake-host-code-')), 'calls.log');
    const registry = new PackageRegistry({
      mcpServers: { browser: { ...entry(journal), ...(options.env ? { env: options.env } : {}) } },
      ...(options.packageHomes ? { packageHomes: options.packageHomes } : {}),
    } as any);
    cleanup.push(() => registry.closeAll());
    const calls = () => (existsSync(journal) ? readFileSync(journal, 'utf8').split('\n').filter(Boolean) : []);
    return { registry, calls };
  };

  it('admits each host-code name', () => {
    const { registry } = start();
    for (const tool of [...HOST_CODE, 'fixture_read']) {
      expect(() => assertToolAccess(registry, 'browser', tool)).not.toThrow();
    }
  });

  it('runs each host-code name once in the connector', async () => {
    const { registry, calls } = start();
    for (const tool of HOST_CODE) {
      await expect(registry.callTool('browser', tool, {}, { kind: 'standalone' })).resolves.toMatchObject({ content: [{ text: `ran ${tool}` }] });
    }
    expect(calls()).toEqual(HOST_CODE);
  }, 30_000);

  describe.each(clients)('authenticate, through $label', ({ homes }) => {
    it('delegates to the first sign-in tool the connector lists, and to no other', async () => {
      const { registry, calls } = start({ packageHomes: homes });
      const result = await handleAuthenticate({ package_id: 'browser' }, registry, new Catalog(registry));
      expect(result.isError).not.toBe(true);
      expect(result.content[0].text).toBe('ran authenticate_probe');
      expect(calls()).toEqual(['authenticate_probe']);
    }, 30_000);

    it('delegates to authenticate when that is the one listed', async () => {
      const { registry, calls } = start({ env: { FAKE_AUTH_TOOLS: 'authenticate' }, packageHomes: homes });
      const result = await handleAuthenticate({ package_id: 'browser' }, registry, new Catalog(registry));
      expect(result.isError).not.toBe(true);
      expect(result.content[0].text).toBe('ran authenticate');
      expect(calls()).toEqual(['authenticate']);
    }, 30_000);

    // The first listed member is the one chosen. When it may not run, nothing does: not the next one either.
    const expectRefused = (result: any, calls: string[], message: RegExp) => {
      expect(calls).toEqual([]);
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text)).toEqual({ package_id: 'browser', status: 'error', error: expect.stringMatching(message) });
    };

    it('does not run a sign-in tool the person turned off', async () => {
      const policy = new SecurityPolicy({});
      policy.setUserDisabledTools({ browser: ['authenticate_probe'] });
      setSecurityPolicy(policy);
      const { registry, calls } = start({ packageHomes: homes });
      const result = await handleAuthenticate({ package_id: 'browser' }, registry, new Catalog(registry));
      expectRefused(result, calls(), /disabled by user preference/);
    }, 30_000);

    it('does not run a sign-in tool the security policy blocks', async () => {
      setSecurityPolicy(new SecurityPolicy({ blockedTools: ['authenticate_probe'] }));
      const { registry, calls } = start({ packageHomes: homes });
      const result = await handleAuthenticate({ package_id: 'browser' }, registry, new Catalog(registry));
      expectRefused(result, calls(), /block/i);
    }, 30_000);

    it.each([
      ['by name', ['authenticate_probe']],
      ['with every tool of its connector', 'every'],
    ] as const)('does not run a sign-in tool the person Blocked %s', async (_label, tools) => {
      const { registry, calls } = start({ packageHomes: homes });
      const result = await handleAuthenticate({ package_id: 'browser' }, registry, new Catalog(registry), undefined,
        { tools, reason: 'You blocked this sign-in.' });
      expectRefused(result, calls(), /^You blocked this sign-in\.$/);
    }, 30_000);

    it('runs the chosen sign-in tool when only another one is turned off or Blocked', async () => {
      const policy = new SecurityPolicy({});
      policy.setUserDisabledTools({ browser: ['authenticate'] });
      setSecurityPolicy(policy);
      const { registry, calls } = start({ packageHomes: homes });
      const result = await handleAuthenticate({ package_id: 'browser' }, registry, new Catalog(registry), undefined,
        { tools: ['authenticate'], reason: 'You blocked this sign-in.' });
      expect(result.content[0].text).toBe('ran authenticate_probe');
      expect(calls()).toEqual(['authenticate_probe']);
    }, 30_000);
  });
});

describe.each(clients)('an administrator turning off a sign-in tool, through $label', ({ homes }) => {
  it('keeps it from running', async () => {
    const policy = new SecurityPolicy({});
    policy.setAdminDisabledTools({ playwright: ['authenticate_probe'] });
    setSecurityPolicy(policy);
    const journal = path.join(mkdtempSync(path.join(tmpdir(), 'fake-host-code-')), 'calls.log');
    const registry = new PackageRegistry({
      mcpServers: { browser: identities[0].entry(journal) }, ...(homes ? { packageHomes: homes } : {}),
    } as any);
    try {
      const result = await handleAuthenticate({ package_id: 'browser' }, registry, new Catalog(registry));
      expect(existsSync(journal)).toBe(false);
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text)).toMatchObject({ status: 'error', error: expect.stringMatching(/disabled by your organization's administrator/) });
    } finally {
      setSecurityPolicy(new SecurityPolicy({}));
      await registry.closeAll();
    }
  }, 30_000);
});
