// FOX-20945: an npx connector installs before it connects. While it installs the catalog shows it starting, not
// failed, and nothing retries it; when the install ends the connector starts by itself. A failed install ends with
// one message and stays put until the person reconnects.
import { afterEach, describe, expect, it, vi } from "vitest";
import { Catalog } from "../src/catalog.js";
import { CatalogRefresher } from "../src/catalogRefresher.js";
import { PackageRegistry } from "../src/registry.js";
import { NpxInstallGuard, type NpxRunResult } from "../src/clients/npxInstallGuard.js";
import type { ConnectOutcome, McpClient, PackageConfig } from "../src/types.js";

vi.mock("../src/logging.js", () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const PACKAGE: PackageConfig = {
  id: "calendar",
  name: "Calendar",
  transport: "stdio",
  command: "npx",
  args: ["-y", "@acme/calendar-mcp@1.0.0"],
  visibility: "default",
};

function client(): McpClient {
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    listTools: vi.fn().mockResolvedValue([{ name: "list_events", inputSchema: { type: "object" } }]),
    callTool: vi.fn().mockResolvedValue({ content: [] }),
    close: vi.fn().mockResolvedValue(undefined),
    healthCheck: vi.fn().mockResolvedValue("ok"),
  };
}

/** A guard whose npx runs end only when the test says, with what the test says. */
function controlledGuard() {
  const runs: Array<(result: Partial<NpxRunResult>) => void> = [];
  const guard = new NpxInstallGuard({
    platform: "linux",
    run: () => ({
      done: new Promise<NpxRunResult>((resolve) => {
        runs.push((result) => resolve({ exitCode: 0, stdout: "", stderr: "", ...result }));
      }),
    }),
  });
  return { guard, runs };
}

function setup() {
  const { guard, runs } = controlledGuard();
  const registry = new PackageRegistry({ packages: [PACKAGE] }, { npxInstalls: guard });
  const connect = vi
    .spyOn(registry as unknown as { createAndConnectClient(): Promise<ConnectOutcome | McpClient> }, "createAndConnectClient")
    .mockImplementation(async () => client());
  const catalog = new Catalog(registry);
  const refresher = new CatalogRefresher(catalog, registry, { concurrency: 1, now: () => Date.now(), random: () => 0.5 });
  catalog.setRefreshController(refresher);
  refresher.start();
  return { guard, runs, registry, connect, catalog, refresher };
}

async function settle(): Promise<void> {
  for (let index = 0; index < 20; index += 1) await Promise.resolve();
}

describe("npx connector install, as the catalog sees it", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("shows starting while it installs, is not retried meanwhile, and starts by itself when the install ends", async () => {
    vi.useFakeTimers();
    const { runs, connect, catalog, refresher } = setup();
    refresher.scheduleRefresh(PACKAGE.id);
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(runs).toHaveLength(1);
    expect(catalog.getPackageStatus(PACKAGE.id)).toBe("connecting");
    expect(catalog.getPackageError(PACKAGE.id)).toBeUndefined();

    // A minute of installing: no reconnects, no second install.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(connect).not.toHaveBeenCalled();
    expect(runs).toHaveLength(1);

    // npm named nothing of its own (the guard can't vouch either way): the connector starts as configured.
    runs[0]({ stdout: "/usr/bin:/bin\n" });
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(catalog.getPackageStatus(PACKAGE.id)).toBe("ready");
    await refresher.dispose();
  });

  it("ends an offline install with one message, never retried by itself, and tries again on reconnect", async () => {
    vi.useFakeTimers();
    const { runs, connect, catalog, refresher } = setup();
    refresher.scheduleRefresh(PACKAGE.id);
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    runs[0]({ exitCode: 1, stderr: "npm error code ENOTFOUND\nnpm error network request failed" });
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(catalog.getPackageStatus(PACKAGE.id)).toBe("error");
    expect(catalog.getPackageError(PACKAGE.id)).toMatch(/offline/);
    expect(connect).not.toHaveBeenCalled();

    // An hour later nothing has retried it.
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(runs).toHaveLength(1);
    expect(catalog.getPackageStatus(PACKAGE.id)).toBe("error");

    // The person reconnects: one new install.
    const reconnect = refresher.refreshNow(PACKAGE.id, { reason: "restart", forceReconnect: true });
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(runs).toHaveLength(2);
    runs[1]({ stdout: "/usr/bin\n" });
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    await reconnect;
    await vi.advanceTimersByTimeAsync(0);
    await settle();
    expect(connect).toHaveBeenCalledTimes(1);
    expect(catalog.getPackageStatus(PACKAGE.id)).toBe("ready");
    await refresher.dispose();
  });

  it("answers a probe while installing as a refresh in progress, so callers keep waiting", async () => {
    const { runs, refresher } = setup();
    await expect(refresher.probeNow(PACKAGE.id)).resolves.toEqual({ status: "not_ready", reason: "refresh_in_progress" });
    expect(runs).toHaveLength(1);
    await refresher.dispose();
  });
});
