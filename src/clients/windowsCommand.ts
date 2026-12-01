/**
 * Plain errors for commands Windows can't start. cross-spawn starts a connector's `command` as one
 * program name, so one that also holds arguments ("npx -y my-server") fails with an error that
 * doesn't say why. The texts never include the configured values, which may hold keys.
 */
import fs from "node:fs";
import path from "node:path";

export const ARGUMENTS_IN_COMMAND_MESSAGE =
  `This MCP server (a small program that gives your AI assistant extra tools) can't start, so its tools won't ` +
  `work until this is fixed. Its "command" setting holds more than the program to run. Open the settings where ` +
  `you added this server. Keep only the program in "command" (usually the first word). Put each word after it ` +
  `into "args", in the same order, each in its own double quotes and separated by commas; if several words ` +
  `belong together, such as a folder name with spaces, put them in one pair of quotes. For example, change ` +
  `"command": "npx -y my-server" to "command": "npx", "args": ["-y", "my-server"]. ` +
  `If your "command" is only the location of a program file, such as C:/My Tools/server.exe, ` +
  `no file is there: correct the location instead.`;

export const LINE_BREAK_MESSAGE =
  `This MCP server (a small program that gives your AI assistant extra tools) can't start, so its tools won't ` +
  `work until this is fixed. A value in its "command" or "args" setting runs onto a second line, and Windows ` +
  `can't hand that to this program. Open the settings where you added this server and put the value on one ` +
  `line. If you see \\n or \\r inside it, that is read as a new line: in a file location, such as C:\\new, ` +
  `write every \\ as / (C:/new); in other text, use a space instead.`;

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

/** Every value of a variable whose name Windows compares without case, split at `separator`. */
function envList(env: NodeJS.ProcessEnv, name: string, separator: string): string[] {
  return Object.entries(env)
    .filter(([key]) => key.toUpperCase() === name)
    .flatMap(([, value]) => (value ? value.split(separator) : []));
}

/** Looks where cross-spawn looks: the working folder, then PATH for a bare name, with each PATHEXT. */
function programExists(program: string, env: NodeJS.ProcessEnv, cwd: string): boolean {
  const extensions = envList({ PATHEXT: ".EXE;.CMD;.BAT;.COM", ...process.env, ...env }, "PATHEXT", ";");
  const searchPath = /[\\/]/.test(program) ? [] : envList(env, "PATH", path.delimiter);
  const folders = ["", ...searchPath.map((folder) => folder.replace(/^"(.*)"$/, "$1"))];
  return folders.some((folder) =>
    ["", ...extensions].some((ext) => isFile(path.resolve(cwd, folder, program + ext))),
  );
}

/** Whether `command` can't start on Windows because it holds its arguments too. */
export function hasArgumentsInCommand(
  command: string,
  args: readonly string[] | undefined,
  env: NodeJS.ProcessEnv,
  cwd = process.cwd(),
): boolean {
  if (process.platform !== "win32" || args?.length) return false;
  const program = command.replace(/"/g, "").trim();
  return /\s/.test(program) && !programExists(program, env, cwd);
}
