import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ARGUMENTS_IN_COMMAND_MESSAGE,
  LINE_BREAK_MESSAGE,
  windowsLaunch,
} from "../src/clients/windowsCommand.js";

const cmd = "C:\\Windows\\System32\\cmd.exe";
const cwd = "C:\\work";
const path = "C:\\tools";
const outerArgs = ["/d", "/e:on", "/v:off", "/s", "/c", "%SUPER_MCP_WINDOWS_COMMAND_LINE%"];
const carrierPrefix = cmd + ' /d /e:on /v:off /s /c ^"';
const hostEnv = { ComSpec: cmd, SystemRoot: "C:\\Windows" };

function files(...paths: string[]) {
  const existing = new Set(paths.map((file) => file.toLowerCase()));
  return (candidate: string) => existing.has(candidate.toLowerCase());
}

function launch(
  command: string,
  args: string[] = [],
  {
    env = { PATH: path },
    directory = cwd,
    exists = files(cmd, path + "\\probe.exe"),
    host = hostEnv as NodeJS.ProcessEnv,
  }: { env?: NodeJS.ProcessEnv; directory?: string; exists?: ReturnType<typeof files>; host?: NodeJS.ProcessEnv } = {},
) {
  return windowsLaunch(command, args, env, directory, exists, host);
}

describe("windowsLaunch", () => {
  beforeEach(() => vi.spyOn(process, "platform", "get").mockReturnValue("win32"));
  afterEach(() => vi.restoreAllMocks());

  it.each(["linux", "darwin"] as const)("leaves configured argv and whitespace alone on %s", (platform) => {
    vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    expect(launch("probe a\r\n", ["b"])).toEqual({ kind: "as_configured", command: "probe a\r\n", args: ["b"] });
  });

  it.each([
    ["probe.cmd\r\n", "probe.cmd", []],
    ["C:\\My Tools\\probe.exe", "C:\\My Tools\\probe.exe", ["a"]],
    ['"C:\\My Tools\\probe.exe"', '"C:\\My Tools\\probe.exe"', ["a"]],
    ["C:\\My Tools\\probe", "C:\\My Tools\\probe", []],
    ["Acme Tool", "Acme Tool", []],
    ["Research & Reports.exe", "Research & Reports.exe", []],
  ] as const)("leaves a whole program name intact (%j)", (command, expected, args) => {
    const exists = files("C:\\My Tools\\probe.exe", path + "\\Acme Tool.exe", cwd + "\\Research & Reports.exe");
    expect(launch(command, [...args], { exists })).toEqual({ kind: "as_configured", command: expected, args });
  });

  it.each([
    ["probe a\r\n", "probe^ a"],
    ["probe;a", "probe^;a"],
    ["probe,a", "probe^,a"],
    ["probe=a", "probe^=a"],
    ["probe a & echo b", "probe^ a^ ^&^ echo^ b"],
    ["probe a | findstr a", "probe^ a^ ^|^ findstr^ a"],
    ["probe --x=%APPDATA% 2>nul", "probe^ ^-^-x^=^%APPDATA^%^ 2^>nul"],
    ['probe "C:\\Work🚀\\tools" ^& end\\', 'probe^ ^"C^:^\\Work🚀^\\tools^"^ ^^^&^ end^\\'],
    ["@probe a", "^@probe^ a"],
    [" @ probe a", "^ ^@^ probe^ a"],
  ])("encodes %j for the two cmd levels", (line, escaped) => {
    expect(launch(line)).toEqual({
      kind: "command_line",
      command: cmd,
      args: outerArgs,
      envName: "SUPER_MCP_WINDOWS_COMMAND_LINE",
      envValue: carrierPrefix + escaped + '^"',
    });
  });

  it.each([
    ['"C:\\My Tools\\probe.exe" a "b c"', "C:\\My Tools\\probe.exe"],
    ['"local tool.XYZ" a', cwd + "\\local tool.XYZ"],
    ["C:\\tools\\probe.exe a", "C:\\tools\\probe.exe"],
    [".\\probe.xyz a", cwd + "\\probe.xyz"],
  ])("admits a named file from %j", (line, file) => {
    const env = { PATH: path, PATHEXT: ".EXE;.XYZ" };
    expect(launch(line, [], { env, exists: files(cmd, file) }).kind).toBe("command_line");
  });

  it.each([
    ["uv run", ["server.py"], "uv", ["run", "server.py"]],
    ["npx -y", ["my-server"], "npx", ["-y", "my-server"]],
    ['"C:\\My Tools\\probe.exe" run', ["two words"], "C:\\My Tools\\probe.exe", ["run", "two words"]],
    ["C:/tools/probe.exe run", ["two words"], "C:/tools/probe.exe", ["run", "two words"]],
  ] as const)("prepends plain inline words to configured args for %j", (line, args, command, expected) => {
    const exists = files(path + "\\uv.exe", path + "\\npx.cmd", "C:\\My Tools\\probe.exe", "C:\\tools\\probe.exe");
    expect(launch(line, [...args], { exists })).toEqual({ kind: "split_command", command, args: expected });
  });

  it.each([
    ["C:\\Program Files\\Foo\\foo.exe", "C:\\Program.exe"],
    ["Research & Reports.exe", cwd + "\\Research.exe"],
    ["node helper.exe", cwd + "\\node.exe"],
    ["probe a", cwd + "\\probe.exe"],
    ["probe a", ".\\probe.exe"],
    ["probe a", ""],
    ['"C:\\missing.exe" a', "C:\\tools\\missing.exe"],
    ['"C:\\tools\\probe" a', "C:\\tools\\probe.exe"],
    ['"C:\\tools\\probe.exe"a b', "C:\\tools\\probe.exe"],
    ['"C:\\tools\\probe.exe a', "C:\\tools\\probe.exe"],
    ["C:\\tools\\probe a", "C:\\tools\\probe.exe"],
    ["C:\\tools\\probe.xyz a", "C:\\tools\\probe.xyz"],
    ["C:\\tools\\missing.exe a", "C:\\tools\\probe.exe"],
    ["%LAUNCHER% a", path + "\\%LAUNCHER%.exe"],
    ["!LAUNCHER! a", path + "\\!LAUNCHER!.exe"],
    ["pro^be a", path + "\\pro^be.exe"],
    ["CD /d C:\\work", path + "\\CD.exe"],
    ["@echo hi", path + "\\echo.exe"],
    ["2>output probe a", path + "\\2.exe"],
    ["pushd C:\\work", path + "\\pushd.exe"],
    ["C:/tools/probe.exe a", "C:\\tools\\probe.exe"],
  ])("refuses an unidentified or unsafe launcher in %j", (line, file) => {
    expect(() => launch(line, [], { exists: files(cmd, file) })).toThrow(ARGUMENTS_IN_COMMAND_MESSAGE);
  });

  it.each([
    ['"C:\\tools\\probe" a', "C:\\tools\\probe"],
    ['"local tool" a', cwd + "\\local tool"],
    ['"C:\\tools\\probe.xyz" a', "C:\\tools\\probe.xyz"],
    ['"local tool.xyz" a', cwd + "\\local tool.xyz"],
  ])("requires an effective PATHEXT extension on quoted launcher in %j", (line, file) => {
    for (const args of [[], ["extra"]]) {
      expect(() => launch(line, args, { exists: files(cmd, file) })).toThrow(ARGUMENTS_IN_COMMAND_MESSAGE);
    }
  });

  it.each([
    ["probe;one", ["arg"]],
    ["probe one | two", ["arg"]],
    ['probe "one two"', ["arg"]],
    ["@probe one", ["arg"]],
    ["C:\\Program Files\\Foo\\foo.exe", ["arg"]],
    ["Research & Reports.exe", ["arg"]],
  ] as const)("refuses non-plain or unidentified inline words alongside argv (%j)", (line, args) => {
    const exists = files(cmd, path + "\\probe.exe", "C:\\Program.exe", cwd + "\\Research.exe");
    expect(() => launch(line, [...args], { exists })).toThrow(ARGUMENTS_IN_COMMAND_MESSAGE);
  });

  it("allows a vetted launcher followed by an argument that ends in .exe", () => {
    expect(launch("probe helper.exe").kind).toBe("command_line");
    expect(launch("probe helper.exe", ["more"]).kind).toBe("split_command");
  });

  it("refuses a cwd shadow even when a matching bare launcher is on PATH", () => {
    const exists = files(cmd, path + "\\probe.exe", cwd + "\\probe.cmd");
    expect(() => launch("probe a", [], { exists })).toThrow(ARGUMENTS_IN_COMMAND_MESSAGE);
    expect(() => launch("probe a", ["b"], { exists })).toThrow(ARGUMENTS_IN_COMMAND_MESSAGE);
  });

  it("uses only the PATH and PATHEXT spellings that the child will see", () => {
    const exists = files(cmd, path + "\\probe.xyz", "C:\\other\\probe.exe");
    expect(() => launch("probe a", [], {
      env: { Path: "C:\\other", PATH: path, PATHEXT: ".EXE", PathExt: ".XYZ" }, exists,
    })).toThrow(ARGUMENTS_IN_COMMAND_MESSAGE);
    expect(launch("probe a", [], {
      env: { Path: "C:\\other", PATH: path, PATHEXT: ".XYZ", PathExt: ".EXE" }, exists,
    }).kind).toBe("command_line");
    expect(launch("probe a", [], { env: { Path: '"C:\\other"' }, exists }).kind).toBe("command_line");
  });

  it("does not use empty or cwd PATH entries as evidence for a bare name", () => {
    const env = { PATH: ';.;"C:\\work";C:\\other' };
    expect(() => launch("probe a", [], { env, exists: files(cmd, cwd + "\\probe.exe") }))
      .toThrow(ARGUMENTS_IN_COMMAND_MESSAGE);
  });

  it("ignores host PATHEXT, which the SDK does not pass to the child", () => {
    const host = { ...hostEnv, PATHEXT: ".XYZ" };
    expect(() => launch("probe a", [], { host, exists: files(cmd, path + "\\probe.xyz") }))
      .toThrow(ARGUMENTS_IN_COMMAND_MESSAGE);
    expect(launch("probe a", [], { host })).toMatchObject({ command: cmd });
  });

  it.each(["\\\\example\\share", "//example/share"])("refuses a shell launch from a UNC directory (%j)", (directory) => {
    expect(() => launch("probe a", [], { directory })).toThrow(/network folder/i);
    expect(launch("probe a", ["b"], { directory }).kind).toBe("split_command");
  });

  it.each(["probe\r a", "probe\n a", "probe\r\n a"])("refuses an internal line break (%j)", (line) => {
    expect(() => launch(line)).toThrow(LINE_BREAK_MESSAGE);
    expect(() => launch(line, ["a"])).toThrow(LINE_BREAK_MESSAGE);
  });

  it.each([";", ",", "="])("refuses an unquoted interpreter delimiter (%j) through either host source", (delimiter) => {
    const root = "C:\\Win" + delimiter + "dows";
    const invalid = root + "\\System32\\cmd.exe";
    const exists = files(cmd, invalid, path + "\\probe.exe");
    expect(launch("probe a", [], { host: { ComSpec: invalid, SystemRoot: "C:\\Windows" }, exists }))
      .toMatchObject({ command: cmd });
    expect(() => launch("probe a", [], { host: { SystemRoot: root }, exists }))
      .toThrow(/couldn't find Command Prompt/i);
  });

  it.each(["relative\\cmd.exe", "C:\\Missing\\cmd.exe", "C:\\Windows\\cmd.exe /c",
    "C:\\Windows\\cmd.cmd", "C:\\Win%System%\\cmd.exe"])("falls back from an invalid interpreter %j", (ComSpec) => {
    expect(launch("probe a", [], { host: { ComSpec, SystemRoot: "C:\\Windows" } })).toMatchObject({ command: cmd });
  });

  it("uses only cmd.exe for both levels, even if COMSPEC names another existing executable", () => {
    const other = "C:\\tools\\other.exe";
    const host = { ComSpec: other, SystemRoot: "C:\\Windows" };
    expect(launch("probe a", [], { host, exists: files(cmd, other, path + "\\probe.exe") })).toMatchObject({
      command: cmd,
      envValue: carrierPrefix + 'probe^ a^"',
    });
    expect(() => launch("probe a", [], { host, exists: files(other, path + "\\probe.exe") }))
      .toThrow(/couldn't find Command Prompt/i);
  });

  it("accepts cmd.exe with a case-insensitive basename", () => {
    const upper = "C:\\tools\\CMD.EXE";
    expect(launch("probe a", [], {
      host: { ComSpec: upper }, exists: files(upper, path + "\\probe.exe"),
    })).toMatchObject({ command: upper, envValue: expect.stringContaining(upper + " /d") });
  });

  it.each([true, false])("quotes a spaced interpreter only in the carrier (ComSpec set: %s)", (configured) => {
    const root = "C:\\Windows, System";
    const spacedCmd = root + "\\System32\\cmd.exe";
    const host = configured ? { ComSpec: spacedCmd } : { SystemRoot: root };
    expect(launch("probe a", [], { host, exists: files(spacedCmd, path + "\\probe.exe") })).toMatchObject({
      kind: "command_line",
      command: spacedCmd,
      args: outerArgs,
      envValue: '"' + spacedCmd + '" /d /e:on /v:off /s /c ^"probe^ a^"',
    });
  });

  it("refuses one character above the encoded carrier limit", () => {
    const start = "probe ";
    const prefixLength = carrierPrefix.length + start.length + 1 + 2;
    const line = start + "-".repeat(Math.floor((8191 - prefixLength) / 2)) + "a".repeat((8191 - prefixLength) % 2);
    expect(launch(line)).toMatchObject({ envValue: expect.stringMatching(/^.{8191}$/s) });
    expect(() => launch(line + "a")).toThrow(/command line is too long/i);
  });
});
