import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StdioMcpClient } from "../src/clients/stdioClient.js";
import { hasArgumentsInCommand, LINE_BREAK_MESSAGE } from "../src/clients/windowsCommand.js";
import type { PackageConfig } from "../src/types.js";

let dir: string;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "windows command "));
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function onPlatform(platform: NodeJS.Platform): void {
  vi.spyOn(process, "platform", "get").mockReturnValue(platform);
}

function program(name: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, "");
  return file;
}

describe("hasArgumentsInCommand", () => {
  beforeEach(() => onPlatform("win32"));

  it.each([undefined, []])("reports arguments held in the command (args: %j)", (args) => {
    expect(hasArgumentsInCommand("npx -y my-server", args, {}, dir)).toBe(true);
  });

  it("reports a spaced path that has no file", () => {
    expect(hasArgumentsInCommand(path.join(dir, "missing.exe"), [], {})).toBe(true);
  });

  it("lets a path with spaces start", () => {
    const file = program("my tool.exe");
    expect(hasArgumentsInCommand(file, [], {})).toBe(false);
    expect(hasArgumentsInCommand(`"${file}"`, [], {})).toBe(false);
    expect(hasArgumentsInCommand("my tool.exe", [], {}, dir)).toBe(false);
  });

  it("lets a spaced program in a relative working folder start", () => {
    fs.mkdirSync(path.join(dir, "tools"));
    program("tools/my tool.exe");
    vi.spyOn(process, "cwd").mockReturnValue(dir);
    expect(hasArgumentsInCommand("my tool.exe", [], {}, "tools")).toBe(false);
    expect(hasArgumentsInCommand("./my tool.exe", [], {}, "tools")).toBe(false);
  });

  it("lets a spaced path without its extension start", () => {
    program("my tool.EXE");
    expect(hasArgumentsInCommand(path.join(dir, "my tool"), [], {})).toBe(false);
  });

  it("lets a spaced name on the connector's own PATH start", () => {
    program("Acme Tool.XYZ");
    const env = { Path: `${path.join(dir, "none")}${path.delimiter}${dir}`, PathExt: ".XYZ" };
    expect(hasArgumentsInCommand("Acme Tool", [], env)).toBe(false);
  });

  it("does not take a folder for the program", () => {
    fs.mkdirSync(path.join(dir, "my tool"));
    expect(hasArgumentsInCommand(path.join(dir, "my tool"), [], {})).toBe(true);
  });

  it("leaves other commands alone", () => {
    expect(hasArgumentsInCommand("npx", [], {}, dir)).toBe(false);
    expect(hasArgumentsInCommand(" npx ", [], {}, dir)).toBe(false);
    expect(hasArgumentsInCommand("npx -y", ["my-server"], {}, dir)).toBe(false);
  });

  it.each(["darwin", "linux"] as const)("leaves %s alone", (platform) => {
    onPlatform(platform);
    expect(hasArgumentsInCommand("npx -y my-server", [], {}, dir)).toBe(false);
  });
});

describe("StdioMcpClient on Windows", () => {
  async function connectError(config: Partial<PackageConfig>): Promise<string> {
    const client = new StdioMcpClient("probe", {
      id: "probe", name: "Probe", transport: "stdio", visibility: "default", ...config,
    } as PackageConfig);
    return client.connect().then(
      () => { throw new Error("expected connect to fail"); },
      (error: Error) => error.message,
    );
  }

  it("fails before starting anything when the command holds its arguments", async () => {
    onPlatform("win32");
    const connect = vi.spyOn(Client.prototype, "connect").mockResolvedValue();
    const message = await connectError({ command: "npx -y hidden-server --key=SECRETVALUE" });
    expect(connect).not.toHaveBeenCalled();
    expect(message).toContain('Put each word after it into "args"');
    expect(message).not.toMatch(/hidden-server|SECRETVALUE|Command not found/);
  });

  it("starts a path with spaces", async () => {
    const file = program("my tool.exe");
    onPlatform("win32");
    const connect = vi.spyOn(Client.prototype, "connect").mockResolvedValue();
    const client = new StdioMcpClient("probe", {
      id: "probe", name: "Probe", transport: "stdio", visibility: "default", command: file,
    } as PackageConfig);
    await client.connect();
    expect(connect).toHaveBeenCalledOnce();
  });

  it("explains the installed cross-spawn's refusal of a line break", async () => {
    const { batchArgument } = createRequire(import.meta.url)("cross-spawn/lib/util/escape.js");
    vi.spyOn(Client.prototype, "connect").mockImplementation(async () => batchArgument("a\nb"));
    const message = await connectError({ command: "npx", args: ["a\nb"] });
    expect(message).toContain(LINE_BREAK_MESSAGE);
  });
});
