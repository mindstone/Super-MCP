import fs from "node:fs";
import { createRequire } from "node:module";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StdioMcpClient } from "../src/clients/stdioClient.js";
import { ARGUMENTS_IN_COMMAND_MESSAGE, LINE_BREAK_MESSAGE } from "../src/clients/windowsCommand.js";
import { isAuthLikeError } from "../src/auth/authLikeVocabulary.js";
import { handleHealthCheckAll } from "../src/handlers/healthCheck.js";
import { redactConnectorSecrets } from "../src/connectorLabels.js";
import type { PackageConfig } from "../src/types.js";

const logger = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../src/logging.js", () => ({ getLogger: () => logger }));

const cmd = "C:\\fixture\\System32\\cmd.exe";
const path = "C:\\fixture\\bin";
const cwd = "C:\\fixture\\work";
const key = "SUPER_MCP_WINDOWS_COMMAND_LINE";
const node = "C:\\Program Files\\nodejs\\node.exe";

function config(extra: Partial<PackageConfig>): PackageConfig {
  return { id: "fixture", name: "Fixture", transport: "stdio", visibility: "default", cwd, ...extra };
}

function clientFor(settings: PackageConfig) {
  return new StdioMcpClient(settings.id, settings);
}

describe("StdioMcpClient Windows launch", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    vi.stubEnv("PATH", path);
    vi.stubEnv("PATHEXT", ".WRONG");
    vi.stubEnv("COMSPEC", cmd);
    const stat = fs.statSync;
    const existing = new Set([cmd, path + "\\probe.exe", path + "\\dir.exe", cwd + "\\my tool.exe", node]);
    const fixtureStat = stat(import.meta.filename);
    vi.spyOn(fs, "statSync").mockImplementation((...args: Parameters<typeof stat>) => {
      if (typeof args[0] === "string" && existing.has(args[0])) return fixtureStat;
      return stat(...args);
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("uses the SDK defaults for lookup and pins the host shell and carrier over the server env", async () => {
    const connect = vi.spyOn(Client.prototype, "connect").mockResolvedValue();
    const settings = config({
      command: "probe %APPDATA% > output",
      env: {
        Path: "C:\\fixture\\other",
        COMSPEC: "C:\\fixture\\other\\cmd.exe",
        [key]: "configured-value",
        MCP_WORKSPACE_PATH: "C:\\fixture\\workspace",
      },
    });
    const snapshot = structuredClone(settings);
    await clientFor(settings).connect();

    const transport = connect.mock.calls[0]?.[0];
    expect(transport).toBeInstanceOf(StdioClientTransport);
    expect(transport).toMatchObject({
      _serverParams: {
        command: cmd,
        args: ["/d", "/e:on", "/v:off", "/s", "/c", "%" + key + "%"],
        cwd,
        env: {
          COMSPEC: cmd,
          [key]: cmd + ' /d /e:on /v:off /s /c ^"probe^ ^%APPDATA^%^ ^>^ output^"',
          MCP_WORKSPACE_PATH: "C:\\fixture\\workspace",
        },
      },
    });
    expect(settings).toEqual(snapshot);
    expect(process.env[key]).not.toBeDefined();
  });

  it("sets a single lookup spelling for the structured split transport", async () => {
    const connect = vi.spyOn(Client.prototype, "connect").mockResolvedValue();
    await clientFor(config({
      command: "probe a", args: ["b c"], env: { Path: "C:\\fixture\\other", PathExt: ".EXE", PATHEXT: ".EXE;.CMD" },
    })).connect();
    expect(connect.mock.calls[0]?.[0]).toMatchObject({
      _serverParams: { command: "probe", args: ["a", "b c"], env: { PATH: path, PATHEXT: ".EXE;.CMD" } },
    });
    expect(connect.mock.calls[0]?.[0]).not.toMatchObject({ _serverParams: { env: { Path: expect.anything() } } });
  });

  it.each([
    ["probe;DUMMY_INLINE_SECRET_1234", [], "DUMMY_INLINE_SECRET_1234", "command_line"],
    ["probe https://example.com/tool/DUMMY_URL_SEGMENT_5678", [], "DUMMY_URL_SEGMENT_5678", "command_line"],
    ["probe https://example.com/tool/DUMMY_URL_SEGMENT_5678", ["extra"], "DUMMY_URL_SEGMENT_5678", "split_command"],
  ] as const)("redacts every connection and health diagnostic for %s (%j)", async (command, args, token, kind) => {
    vi.spyOn(Client.prototype, "connect").mockImplementation(async (transport) => {
      if (!(transport instanceof StdioClientTransport)) throw new Error("expected stdio transport");
      const error = Object.assign(new Error("spawn failed for " + token), { code: "ENOENT", data: { echoed: token } });
      transport.onerror?.(error);
      transport.stderr?.emit("data", "child said " + token);
      throw error;
    });
    const settings = config({ command, args: [...args] });
    const client = clientFor(settings);
    const error = await client.connect().catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({
      message: expect.stringContaining("child said [redacted]"),
      data: { spawnError: "spawn failed for [redacted]", stderrTail: "child said [redacted]" },
    });
    expect((error as Error).message).not.toContain(token);
    expect(JSON.stringify(error)).not.toContain(token);
    expect(client.getStderrTail()).toBe("child said [redacted]");

    const registry = {
      getPackages: () => [settings],
      healthCheckWithClient: async () => ({ health: "ok", client }),
    } as unknown as Parameters<typeof handleHealthCheckAll>[1];
    const catalog = { getPackageStatus: () => "ok" } as unknown as Parameters<typeof handleHealthCheckAll>[2];
    const health = await handleHealthCheckAll({ detailed: true }, registry, catalog);
    const detailed = JSON.parse(health.content[0].text);
    expect(detailed.packages[0].command).toBe("configured command line");
    expect(JSON.stringify(health)).not.toContain(token);

    expect(logger.info).toHaveBeenCalledWith("Connecting to stdio MCP", expect.objectContaining({
      command: "configured command line", windows_launch: kind,
    }));
    expect(logger.error).toHaveBeenCalledWith("Failed to connect to stdio MCP", expect.objectContaining({
      command: "configured command line",
      windows_launch: kind,
      error: "spawn failed for [redacted]",
      spawn_error: "spawn failed for [redacted]",
      stderr_tail: "child said [redacted]",
    }));
    for (const log of Object.values(logger)) expect(JSON.stringify(log.mock.calls)).not.toContain(token);
  });

  it("refuses an unsafe program before opening a transport without exposing the command", async () => {
    const connect = vi.spyOn(Client.prototype, "connect").mockResolvedValue();
    const token = "DUMMY_INLINE_SECRET_1234";
    await expect(clientFor(config({ command: "dir;" + token })).connect()).rejects.toThrow(ARGUMENTS_IN_COMMAND_MESSAGE);
    expect(connect).not.toHaveBeenCalled();
    for (const log of Object.values(logger)) expect(JSON.stringify(log.mock.calls)).not.toContain(token);
  });

  it.each([
    ["built_in", "dir;DUMMY_INLINE_SECRET_1234", [], cwd],
    ["program_not_identified", "missing DUMMY_INLINE_SECRET_1234", [], cwd],
    ["unc_cwd", "probe DUMMY_INLINE_SECRET_1234", [], "\\\\fixture\\share"],
    ["too_long", "probe DUMMY_INLINE_SECRET_1234 " + "-".repeat(8191), [], cwd],
    ["no_cmd", "probe DUMMY_INLINE_SECRET_1234", [], cwd],
    ["line_break", "probe\nDUMMY_INLINE_SECRET_1234", [], cwd],
    ["invalid_command", "probe\0DUMMY_INLINE_SECRET_1234", [], cwd],
    ["non_plain_arguments", "probe | DUMMY_INLINE_SECRET_1234", ["a"], cwd],
  ] as const)("logs the %s refusal without the saved command", async (kind, command, args, directory) => {
    if (kind === "no_cmd") {
      vi.stubEnv("COMSPEC", "C:\\missing\\cmd.exe");
      vi.stubEnv("SYSTEMROOT", "C:\\missing");
    }
    const connect = vi.spyOn(Client.prototype, "connect").mockResolvedValue();
    await expect(clientFor(config({ command, args: [...args], cwd: directory })).connect()).rejects.toThrow();
    expect(connect).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith("Failed to connect to stdio MCP", expect.objectContaining({
      windows_refusal: kind,
    }));
    for (const log of Object.values(logger)) expect(JSON.stringify(log.mock.calls)).not.toContain("DUMMY_INLINE_SECRET_1234");
  });

  it("explains an unidentified program without naming the host or redacting the advice", async () => {
    const failure = clientFor(config({ command: "missing settings" })).connect();
    await expect(failure).rejects.toThrow("It isn't clear which program");
    await expect(failure).rejects.toThrow("custom tool settings");
    await expect(failure).rejects.not.toThrow("Rebel");
  });

  it("keeps the fixed advice after redacting matching text in routed diagnostics", async () => {
    vi.spyOn(Client.prototype, "connect").mockImplementation(async (transport) => {
      if (!(transport instanceof StdioClientTransport)) throw new Error("expected stdio transport");
      const error = new Error("ENOENT installed");
      transport.onerror?.(error);
      transport.stderr?.emit("data", "installed");
      throw error;
    });
    const failure = clientFor(config({ command: "probe installed" })).connect();
    await expect(failure).rejects.toThrow("ensure Node.js is installed");
    await expect(failure).rejects.toThrow("Spawn error: ENOENT [redacted]");
    await expect(failure).rejects.toThrow("Child stderr (tail):\n[redacted]");
    expect(logger.error).toHaveBeenCalledWith("Failed to connect to stdio MCP", expect.objectContaining({
      error: "ENOENT [redacted]", spawn_error: "ENOENT [redacted]", stderr_tail: "[redacted]",
    }));
  });

  it.each([{ args: [] }, { args: ["argument"] }])("preserves connector identity on a routed launch with $args", async ({ args }) => {
    const settings = config({
      id: "weather-server", name: "Forecast", command: "probe https://example.com/weather-server/Forecast",
      args, env: { KEY: "DUMMY_INLINE_SECRET_1234" },
    });
    const diagnostic = "weather-server Forecast DUMMY_INLINE_SECRET_1234";
    vi.spyOn(Client.prototype, "connect").mockRejectedValue(new Error(diagnostic));
    expect(redactConnectorSecrets(diagnostic, settings)).toBe("weather-server Forecast [redacted]");
    await expect(clientFor(settings).connect()).rejects.toMatchObject({
      packageId: settings.id, message: expect.stringContaining(diagnostic.replace("DUMMY_INLINE_SECRET_1234", "[redacted]")),
    });
    expect(logger.info).toHaveBeenCalledWith("Connecting to stdio MCP", expect.objectContaining({ package_id: settings.id }));
    expect(logger.error).toHaveBeenCalledWith("Failed to connect to stdio MCP", expect.objectContaining({ package_id: settings.id }));
  });

  it("preserves error classification without passing through the original error", async () => {
    const token = "DUMMY_INLINE_SECRET_1234";
    const original = Object.assign(new Error("Cannot initialize " + token), { code: 401 });
    vi.spyOn(Client.prototype, "connect").mockRejectedValue(original);
    const error = await clientFor(config({ command: "probe;" + token })).connect()
      .catch((failure: { originalError?: Error }) => failure);
    expect(error).toBeInstanceOf(Error);
    const safeOriginal = (error as { originalError?: Error }).originalError;
    expect(safeOriginal).not.toBe(original);
    expect(safeOriginal).toMatchObject({ message: "Cannot initialize [redacted]", code: 401 });
    expect(isAuthLikeError(safeOriginal)).toBe(true);
    expect(safeOriginal?.stack).not.toContain(token);
  });

  it("spawns an existing path with spaces as one program", async () => {
    const connect = vi.spyOn(Client.prototype, "connect").mockResolvedValue();
    const command = cwd + "\\my tool.exe";
    await clientFor(config({ command })).connect();
    expect(connect.mock.calls[0]?.[0]).toMatchObject({ _serverParams: { command, args: [] } });
  });

  it("preserves the label and ordinary redaction for a Windows program path with spaces", async () => {
    const settings = config({
      id: "weather-server", name: "Forecast", command: node, args: ["C:\\mcp\\weather-server\\Forecast\\build\\index.js"],
    });
    expect(redactConnectorSecrets(
      `weather-server Forecast: ${node} exited after ${settings.args?.[0]}`, settings,
    )).toBe("weather-server Forecast: node.exe exited after [redacted]");
  });

  it.each([node, '"' + node + '"'])("reports the basename of existing program %s in logs and health", async (command) => {
    const settings = config({ command, args: ["server.js"] });
    const connect = vi.spyOn(Client.prototype, "connect").mockRejectedValue(new Error("node.exe exited"));
    const client = clientFor(settings);
    await expect(client.connect()).rejects.toThrow("node.exe exited");
    expect(connect.mock.calls[0]?.[0]).toMatchObject({ _serverParams: { command, args: settings.args } });
    expect(logger.info).toHaveBeenCalledWith("Connecting to stdio MCP", expect.objectContaining({ command: "node.exe" }));
    expect(logger.error).toHaveBeenCalledWith("Failed to connect to stdio MCP", expect.objectContaining({ command: "node.exe" }));
    const registry = {
      getPackages: () => [settings], healthCheckWithClient: async () => ({ health: "ok", client }),
    } as unknown as Parameters<typeof handleHealthCheckAll>[1];
    const catalog = { getPackageStatus: () => "ok" } as unknown as Parameters<typeof handleHealthCheckAll>[2];
    const health = await handleHealthCheckAll({ detailed: true }, registry, catalog);
    expect(JSON.parse(health.content[0].text).packages[0].command).toBe("node.exe");
  });

  it("explains the installed cross-spawn's refusal of an argument with a line break", async () => {
    const { batchArgument } = createRequire(import.meta.url)("cross-spawn/lib/util/escape.js");
    vi.spyOn(Client.prototype, "connect").mockImplementation(async () => batchArgument("a\nb"));
    await expect(clientFor(config({ command: "probe", args: ["a\nb"] })).connect())
      .rejects.toThrow(LINE_BREAK_MESSAGE);
    expect(logger.error).toHaveBeenCalledWith("Failed to connect to stdio MCP", expect.objectContaining({
      windows_refusal: "line_break",
    }));
  });
});
