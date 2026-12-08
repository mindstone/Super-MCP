import fs from "node:fs";
import { win32 as path } from "node:path";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";

const COMMAND_SETTINGS_ADVICE =
  `Find this tool in your app's custom tool settings or in the settings file you edited to add it. ` +
  `In "command", keep only the program name (such as npx or node) ` +
  `or the full path to its file (such as C:/My Tools/server.exe). If the path is already the only thing in ` +
  `"command", use File Explorer to check that the file exists there. Move any words after the program to the ` +
  `start of the "args" list, in the same order. For example, change "command": "npx -y my-server" to "command": "npx", ` +
  `"args": ["-y", "my-server"]. In a settings file, use the quotes, commas and brackets shown here. ` +
  `If the command begins with cd to change folders, enter the folder's path in the tool's "cwd" setting ` +
  `(its starting folder), then remove the cd step from "command".`;

function commandRefusalMessage(reason: string): string {
  return `This custom tool can't start. ${reason} ${COMMAND_SETTINGS_ADVICE}`;
}

export const ARGUMENTS_IN_COMMAND_MESSAGE =
  commandRefusalMessage(`It isn't clear which program the "command" setting starts.`);

export const LINE_BREAK_MESSAGE =
  `This MCP server (a small program that gives your AI assistant extra tools) can't start, so its tools won't ` +
  `work until this is fixed. A value in its "command" or "args" setting runs onto a second line, and Windows ` +
  `can't hand that to this program. Open the settings where you added this server and put the value on one ` +
  `line. If you see \\n or \\r inside it, that is read as a new line: in a file location, such as C:\\new, ` +
  `write every \\ as / (C:/new); in other text, use a space instead.`;

const REFUSAL_MESSAGES = {
  built_in: ARGUMENTS_IN_COMMAND_MESSAGE,
  program_not_identified: ARGUMENTS_IN_COMMAND_MESSAGE,
  invalid_command: ARGUMENTS_IN_COMMAND_MESSAGE,
  non_plain_arguments: ARGUMENTS_IN_COMMAND_MESSAGE,
  unc_cwd: commandRefusalMessage("Windows Command Prompt can't start in the network folder set for this tool."),
  too_long: commandRefusalMessage("The command line is too long for Windows Command Prompt."),
  no_cmd: commandRefusalMessage("Windows couldn't find Command Prompt to run the whole line at once."),
  line_break: LINE_BREAK_MESSAGE,
};

export class WindowsLaunchRefusal extends Error {
  constructor(readonly kind: keyof typeof REFUSAL_MESSAGES) {
    super(REFUSAL_MESSAGES[kind]);
  }
}

/** cross-spawn's refusal, raised only for programs that start through cmd.exe. */
export function isLineBreakRefusal(message: string): boolean {
  return message.includes("cannot contain line breaks when executed through cmd.exe");
}

function isFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

const CMD_FLAGS = ["/d", "/e:on", "/v:off", "/s", "/c"];
const CARRIER = "SUPER_MCP_WINDOWS_COMMAND_LINE";
const DEFAULT_PATHEXT = ".EXE;.COM;.BAT;.CMD";
const PATH_MARKER = /[\\/:]/;
const CMD_DELIMITER = /[\t ,;=&|<>]/;
const CMD_BUILT_INS = new Set(
  ("assoc break call cd chdir cls color copy date del dir dpath echo endlocal erase exit for ftype " +
    "goto if keys lh loadhigh md mkdir mklink move path pause popd prompt pushd rd rem ren rename " +
    "rmdir set setlocal shift start time title type ver verify vol").split(" "),
);

export type WindowsLaunch =
  | { kind: "as_configured"; command: string; args: string[] }
  | { kind: "split_command"; command: string; args: string[] }
  | { kind: "command_line"; command: string; args: string[]; envName: string; envValue: string };

/** Match Node's Windows child env rule: the lexicographically first spelling of a key wins. */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).sort().find((key) => key.toUpperCase() === name);
  return key === undefined ? undefined : env[key];
}

/** Give cross-spawn the same lookup keys that Node gives the child. */
export function windowsSplitEnvironment(env: Record<string, string>): Record<string, string> {
  const result = { ...env };
  for (const key of Object.keys(result)) {
    if (["PATH", "PATHEXT"].includes(key.toUpperCase())) delete result[key];
  }
  return { ...result, PATH: envValue(env, "PATH") ?? "", PATHEXT: envValue(env, "PATHEXT") ?? DEFAULT_PATHEXT };
}

function hasCommandLineSyntax(command: string): boolean {
  const line = command.trim();
  return CMD_DELIMITER.test(line) || /[\r\n]/.test(line) || line.startsWith("@");
}

function programLookup(env: NodeJS.ProcessEnv, cwd: string, fileExists: typeof isFile) {
  const extensions = (envValue(env, "PATHEXT") ?? DEFAULT_PATHEXT)
    .split(";").filter(Boolean).map((ext) => ext.toLowerCase());
  const pathFolders = (envValue(env, "PATH") ?? "").split(path.delimiter)
    .map((folder) => folder.replace(/^"(.*)"$/, "$1"))
    .filter(Boolean)
    .map((folder) => path.resolve(cwd, folder))
    .filter((folder) => folder.toLowerCase() !== cwd.toLowerCase());
  const hasExtension = (name: string) => extensions.includes(path.extname(name).toLowerCase());
  const existsExactly = (name: string) => fileExists(path.resolve(cwd, name));
  const findIn = (folder: string, name: string) => {
    if (hasExtension(name) && fileExists(path.resolve(folder, name))) return true;
    return extensions.some((ext) => fileExists(path.resolve(folder, name + ext)));
  };
  const existsOnPath = (name: string) => pathFolders.some((folder) => findIn(folder, name));
  const existsInCwd = (name: string) => findIn(cwd, name);

  return {
    hasExtension,
    existsExactly,
    existsInCwd,
    existsOnPath,
    wholeProgramExists(line: string): boolean {
      const whole = line.replace(/^"([^"]+)"$/, "$1");
      return !whole.includes('"') && (existsExactly(whole) || existsInCwd(whole) ||
        (!PATH_MARKER.test(whole) && existsOnPath(whole)));
    },
  };
}

/** Classify a saved command when no launch result is available, such as in health checks. */
export function mayBeWindowsCommandLine(command: string, cwd = process.cwd(), env?: NodeJS.ProcessEnv): boolean {
  if (process.platform !== "win32") return false;
  const line = command.trimEnd().replace(/^[ \t]+/, "");
  if (/[\r\n\0]/.test(line)) return true;
  if (!hasCommandLineSyntax(line)) return false;
  return !programLookup({ ...getDefaultEnvironment(), ...env }, path.resolve(cwd), isFile).wholeProgramExists(line);
}

function leadingProgram(line: string, commandLine: boolean): { name: string; quoted: boolean } | undefined {
  if (line.startsWith('"')) {
    const closing = line.indexOf('"', 1);
    if (closing < 2 || (line[closing + 1] && !CMD_DELIMITER.test(line[closing + 1]))) return;
    const name = line.slice(1, closing);
    if (/[%!\x00-\x1f]/.test(name)) return;
    return { name, quoted: true };
  }

  const end = line.search(CMD_DELIMITER);
  const name = end < 0 ? line : line.slice(0, end);
  if (!name || /^@/.test(name) || /[()"^%!\x00-\x1f]/.test(name) || (commandLine && name.includes("/"))) return;
  // Cmd consumes a standalone digit next to a redirect as a stream number.
  if (commandLine && /^\d[<>]/.test(line)) return;
  return { name, quoted: false };
}

function cmdPath(hostEnv: NodeJS.ProcessEnv, fileExists: typeof isFile): string | undefined {
  const launchable = (candidate: string | undefined): candidate is string =>
    Boolean(candidate && path.basename(candidate).toLowerCase() === "cmd.exe" &&
      /^[a-z]:\\[^"%^&|<>()!\x00-\x1f]+\.exe$/i.test(candidate) &&
      (candidate.includes(" ") || !/[;,=]/.test(candidate)) && fileExists(candidate));

  const configured = envValue(hostEnv, "COMSPEC");
  if (launchable(configured)) return configured;
  const root = envValue(hostEnv, "SYSTEMROOT") || "C:\\Windows";
  const fallback = path.join(root, "System32", "cmd.exe");
  if (launchable(fallback)) return fallback;
}

/** The SDK receives structured argv; env is its default allow-list merged with server overrides. */
export function windowsLaunch(
  command: string,
  spawnArgs: readonly string[],
  env: NodeJS.ProcessEnv,
  cwd = process.cwd(),
  fileExists = isFile,
  hostEnv = process.env,
): WindowsLaunch {
  if (process.platform !== "win32") return { kind: "as_configured", command, args: [...spawnArgs] };

  const trimmed = command.trimEnd();
  if (/[\r\n]/.test(trimmed)) throw new WindowsLaunchRefusal("line_break");
  if (trimmed.includes("\0")) throw new WindowsLaunchRefusal("invalid_command");
  const asConfigured: WindowsLaunch = { kind: "as_configured", command: trimmed, args: [...spawnArgs] };
  if (!hasCommandLineSyntax(trimmed)) return asConfigured;

  const workingDirectory = path.resolve(cwd);
  const lookup = programLookup(env, workingDirectory, fileExists);
  // Keep an existing whole program on its original route, including spaced paths.
  const line = trimmed.replace(/^[ \t]+/, "");
  if (lookup.wholeProgramExists(line)) return asConfigured;

  const commandLine = spawnArgs.length === 0;
  const checkedLine = commandLine ? line.replace(/^@[ \t]*/, "") : line;
  const program = leadingProgram(checkedLine, commandLine);
  if (!program) throw new WindowsLaunchRefusal("program_not_identified");
  if (CMD_BUILT_INS.has(program.name.toLowerCase())) throw new WindowsLaunchRefusal("built_in");

  const { name, quoted } = program;
  // Bare names need an independent match on PATH. A local shadow could win at
  // launch (including through cross-spawn), so it can only disqualify a match.
  const admitted = quoted || PATH_MARKER.test(name)
    ? lookup.hasExtension(name) && lookup.existsExactly(name)
    : lookup.existsOnPath(name) && !lookup.existsInCwd(name);
  if (!admitted) throw new WindowsLaunchRefusal("program_not_identified");

  if (!commandLine) {
    const suffix = checkedLine.slice(quoted ? name.length + 2 : name.length);
    if (!/^[ \t]+\S/.test(suffix) || /["%^&|<>()!,;=]/.test(suffix)) {
      throw new WindowsLaunchRefusal("non_plain_arguments");
    }
    return { kind: "split_command", command: name, args: [...suffix.trim().split(/[ \t]+/), ...spawnArgs] };
  }

  if (workingDirectory.startsWith("\\\\")) throw new WindowsLaunchRefusal("unc_cwd");
  const cmd = cmdPath(hostEnv, fileExists);
  if (!cmd) throw new WindowsLaunchRefusal("no_cmd");
  const interpreter = cmd.includes(" ") ? '"' + cmd + '"' : cmd;
  // A raw final argument would be re-quoted by Node (including \" for inner
  // quotes). The outer cmd instead expands the carrier and consumes the carets.
  // The inner cmd receives the original line and performs its usual expansion.
  const escaped = trimmed.replace(/[\x00-\x2f\x3a-\x40\x5b-\x60\x7b-\x7f]/g, "^$&");
  const carrier = interpreter + " " + CMD_FLAGS.join(" ") + ' ^"' + escaped + '^"';
  if (carrier.length > 8191) throw new WindowsLaunchRefusal("too_long");
  return { kind: "command_line", command: cmd, args: [...CMD_FLAGS, "%" + CARRIER + "%"], envName: CARRIER, envValue: carrier };
}
