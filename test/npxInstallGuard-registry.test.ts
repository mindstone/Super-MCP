// FOX-13927: npm asks its registry about a connector's version at every npx start, even an installed one. When the
// registry doesn't answer, that outlasts the connect time limit. Real child processes, with a stand-in npx that waits
// far past every limit here wherever the real one would ask the registry.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NpxInstallGuard, npxInstallTarget } from "../src/clients/npxInstallGuard.js";
import { StdioMcpClient } from "../src/clients/stdioClient.js";
import { PackageRegistry } from "../src/registry.js";
import type { PackageConfig } from "../src/types.js";

vi.mock("../src/logging.js", () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const SPEC = "@acme/calendar-mcp@1.0.0";
const SERVER = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "workspace-env-mcp-server.mjs");

let folder: string;
let registry: PackageRegistry | undefined;

beforeEach(() => {
  folder = fs.mkdtempSync(path.join(os.tmpdir(), "npx-registry-"));
  vi.stubEnv("SUPER_MCP_CONNECT_TIMEOUT_MS", "3000");
});

afterEach(async () => {
  await registry?.closeAll();
  registry = undefined;
  vi.unstubAllEnvs();
  fs.rmSync(folder, { recursive: true, force: true });
});

function installedConnector(): PackageConfig {
  const hash = npxInstallTarget({ command: "npx", args: ["-y", SPEC] })!.hash;
  const modules = path.join(folder, "_npx", hash, "node_modules");
  const bin = path.join(modules, ".bin");
  fs.mkdirSync(path.join(modules, "@acme", "calendar-mcp"), { recursive: true });
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(modules, "@acme", "calendar-mcp", "package.json"),
    JSON.stringify({ name: "@acme/calendar-mcp", version: "1.0.0", bin: "index.js" }),
  );
  fs.writeFileSync(path.join(modules, "@acme", "calendar-mcp", "index.js"), "");
  fs.writeFileSync(path.join(bin, "calendar-mcp"), "");

  const npx = path.join(folder, "npx");
  fs.writeFileSync(npx, `#!${process.execPath}
const local = process.argv.includes("--offline") || process.env.npm_config_prefer_offline === "true";
if (!local) setTimeout(() => {}, 15_000); // then it ends by itself, so a failing test leaves nothing running
else if (process.argv.includes("--call")) console.log(${JSON.stringify(`${bin}:/usr/bin`)});
else import(${JSON.stringify(SERVER)});
`, { mode: 0o755 });
  return { id: "calendar", name: "Calendar", transport: "stdio", command: npx, args: ["-y", SPEC], visibility: "default" };
}

describe.skipIf(process.platform === "win32")("an installed npx connector while the npm registry never answers", () => {
  it("connects", async () => {
    registry = new PackageRegistry(
      { packages: [installedConnector()] },
      { npxInstalls: new NpxInstallGuard({ budgetMs: 3000 }) },
    );
    const client = await registry.getClient("calendar");
    expect((await client.listTools()).length).toBeGreaterThan(0);
  }, 20_000);

  it("keeps the preference out of the connector's configuration, so a config change doesn't restart it", async () => {
    const config = installedConnector();
    const client = new StdioMcpClient(config.id, config, { preferInstalled: true });
    try {
      await client.connect();
      expect(config.env).toBeUndefined();
      expect(client.matchesLaunchEnv(config)).toBe(true);
    } finally {
      await client.close();
    }
  }, 20_000);
});
