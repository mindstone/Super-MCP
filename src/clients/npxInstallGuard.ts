/**
 * FOX-20945: an `npx -y <package>` connector installs itself the first time it starts. That install can take longer
 * than a connect is given (seen 23 to 56 s on Windows), and stopping it part-way leaves npm's install folder with the
 * package but without its program link. npm 10 then reuses that folder for ever, so the connector never starts again.
 *
 * The guard installs the package before the connector starts, outside any connect time limit, and repairs a
 * half-installed folder. It touches one folder only: npm's own install folder for exactly this package spec
 * (`_npx/<first 16 hex of sha512(spec)>`, the name npm 10 and 11 give it), and only when npm itself names that
 * folder first on the PATH of what it runs. Anything else (an npm that names folders differently, a package npm found
 * elsewhere, a failure the guard can't read) starts the connector as configured, exactly as before.
 * One run per install folder at a time: every start of the same package joins it, so two starts never clear each
 * other's install, and nothing is cleared while an install of it is still running.
 *
 * FOX-13927: npm asks its registry about even an exactly pinned, installed version, and its retries outlast a connect.
 * So an exact version is first looked for with npm's local check, which can't install: an install from npm's cache
 * alone can lack a native part and still look complete. Only what it doesn't find ready asks the registry.
 */
// Every program that compiles this file (super-mcp's own and Rebel's root ones) needs these types with it.
/// <reference path="../cross-spawn.d.ts" />
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crossSpawn from "cross-spawn";
import { getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { getLogger } from "../logging.js";
import { windowsLaunch, windowsSplitEnvironment } from "./windowsCommand.js";

const logger = getLogger();

/** The same budget Rebel gives a managed connector install (managedMcpInstallService). */
export const NPX_INSTALL_BUDGET_MS = 120_000;
/** How many installs run at once: the catalog's own discovery concurrency, so a first start can't swamp the computer. */
export const NPX_INSTALL_CONCURRENCY = 5;

const YES_FLAGS = new Set(["-y", "--yes"]);
const QUIET_FLAGS = new Set(["-q", "--quiet"]);
// A registry package name with an optional version, range or tag. Anything else (a path, a git or tarball address,
// a shell character) is left alone: the guard only ever passes a spec that npm reads the same way on every shell.
const REGISTRY_SPEC = /^(?:@[a-z0-9][a-z0-9._~-]*\/)?[a-z0-9][a-z0-9._~-]*(?:@[A-Za-z0-9.+_~^<>=-]+)?$/;

/** `1.2.3`, `1.2.3-beta.1`, `1.2.3+build`: never a range, partial version or tag, which can mean a newer version. */
const EXACT_VERSION = /@\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

export interface NpxInstallTarget {
  /** The package spec as configured, e.g. `@scope/name@1.2.3`. */
  spec: string;
  /** The package name, e.g. `@scope/name`. */
  name: string;
  /** npm's install folder name for this spec: the first 16 hex characters of sha512(spec). */
  hash: string;
  command: string;
  /** The connector's own configured environment (the launch adds the defaults, as the connector's does). */
  env: Record<string, string>;
  cwd?: string;
}

/** The connector starts through npx with `-y` and a plain registry package as the program. */
export function npxInstallTarget(config: {
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}): NpxInstallTarget | null {
  const command = config.command;
  if (!command) return null;
  const program = path.win32.basename(path.posix.basename(command)).toLowerCase();
  if (program !== "npx" && program !== "npx.cmd" && program !== "npx.exe") return null;
  const args = config.args ?? [];
  let yes = false;
  let index = 0;
  for (; index < args.length; index++) {
    const arg = args[index];
    if (YES_FLAGS.has(arg)) yes = true;
    else if (!QUIET_FLAGS.has(arg)) break;
  }
  const spec = args[index];
  if (!yes || !spec || !REGISTRY_SPEC.test(spec)) return null;
  const at = spec.indexOf("@", 1);
  const name = at === -1 ? spec : spec.slice(0, at);
  // npm hashes the spec exactly as given (libnpmexec): never normalise it.
  const hash = createHash("sha512").update(spec).digest("hex").slice(0, 16);
  return { spec, name, hash, command, env: { ...(config.env ?? {}) }, cwd: config.cwd };
}

export type NpxInstallFailure = "offline" | "network_blocked" | "too_slow" | "repair_failed";

const FAILURE_MESSAGES: Record<NpxInstallFailure, string> = {
  offline:
    "This connection couldn't be set up: its program couldn't be downloaded, because this computer seems to be " +
    "offline. Check the internet connection, then turn the connector off and back on in Settings → Connectors.",
  network_blocked:
    "This connection couldn't be set up: the network refused the download of its program. A company network or " +
    "proxy may be blocking the npm registry (registry.npmjs.org); ask IT to allow it, then turn the connector " +
    "off and back on in Settings → Connectors.",
  too_slow:
    "This connection couldn't be set up: downloading its program took longer than two minutes. It starts by " +
    "itself once the download finishes; if it doesn't, turn the connector off and back on in Settings → Connectors.",
  repair_failed:
    "This connection couldn't be set up: its program's install is damaged and couldn't be repaired. Turn the " +
    "connector off and back on in Settings → Connectors to try again.",
};

export class NpxInstallError extends Error {
  readonly code = "NPX_INSTALL_FAILED";
  constructor(readonly failure: NpxInstallFailure, readonly detail?: string) {
    super(FAILURE_MESSAGES[failure]);
    this.name = "NpxInstallError";
  }
}

export interface NpxRunResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface NpxRun {
  /** Settles when the npx process ends, however long that takes. */
  done: Promise<NpxRunResult>;
}

export type NpxRunner = (target: NpxInstallTarget, args: string[]) => NpxRun;

/** The program, arguments and environment the connector's own launch would use (StdioClient + the MCP SDK). */
export function npxLaunch(target: NpxInstallTarget, args: string[]) {
  const spawnEnv = { ...getDefaultEnvironment(), ...target.env };
  const launch = windowsLaunch(target.command, args, spawnEnv, target.cwd);
  let transportEnv: Record<string, string> = target.env;
  if (launch.kind === "command_line") {
    transportEnv = { ...target.env, COMSPEC: launch.command, [launch.envName]: launch.envValue };
  } else if (launch.kind === "split_command") {
    transportEnv = windowsSplitEnvironment(spawnEnv);
  }
  return { command: launch.command, args: launch.args, env: { ...getDefaultEnvironment(), ...transportEnv } };
}

/** Starts npx exactly as the connector would be started (same program, environment and folder). */
export const spawnNpx: NpxRunner = (target, args) => {
  const done = new Promise<NpxRunResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let launch: ReturnType<typeof npxLaunch>;
    try {
      launch = npxLaunch(target, args);
    } catch (error) {
      resolve({ exitCode: null, stdout, stderr: error instanceof Error ? error.message : String(error) });
      return;
    }
    const child = crossSpawn(launch.command, launch.args, {
      env: launch.env,
      cwd: target.cwd,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => { stdout = (stdout + chunk).slice(-65_536); });
    child.stderr?.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-8_192); });
    child.on("error", (error) => resolve({ exitCode: null, stdout, stderr: `${stderr}\n${error.message}` }));
    child.on("close", (code) => resolve({ exitCode: code, stdout, stderr }));
  });
  return { done };
};

/**
 * npx installs the package (or reuses its folder) and runs this in place of the connector: node, the one npm itself
 * runs ($NODE), prints PATH, on which npm has put the install's `node_modules/.bin` first. PATH is read by node, not
 * expanded by the shell, so no character in it can change the command.
 */
export function probeArgs(spec: string, platform: NodeJS.Platform = process.platform): string[] {
  const node = platform === "win32" ? '"%NODE%"' : '"$NODE"';
  return ["--yes", `--package=${spec}`, "--call", `${node} -p process.env.PATH`];
}

/** The same question answered from this computer only: it never asks the registry and never installs. */
function localCheckArgs(spec: string, platform: NodeJS.Platform): string[] {
  return ["--offline", "--yes=false", ...probeArgs(spec, platform).slice(1)];
}

/**
 * The `.bin` folder of npm's install folder for this spec, when npm put it on PATH ahead of the PATH it was given.
 * Null when npm didn't (it found the package elsewhere, or names its folders differently).
 */
export function installBinFolder(
  stdout: string,
  target: Pick<NpxInstallTarget, "hash" | "env">,
  platform: NodeJS.Platform = process.platform,
): string | null {
  const separator = platform === "win32" ? ";" : ":";
  const fold = (value: string) => (platform === "win32" ? value.toLowerCase() : value);
  const given = new Set(
    Object.entries({ ...process.env, ...target.env })
      .filter(([key, value]) => /^path$/i.test(key) && value)
      .flatMap(([, value]) => String(value).split(separator).map((entry) => fold(entry.trim()))),
  );
  const absolute = platform === "win32" ? path.win32.isAbsolute : path.posix.isAbsolute;
  const tail = new RegExp(`[\\\\/]_npx[\\\\/]${target.hash}[\\\\/]node_modules[\\\\/]\\.bin$`, platform === "win32" ? "i" : "");
  for (const line of stdout.split(/\r?\n/)) {
    for (const entry of line.split(separator)) {
      const folder = entry.trim().replace(/^"|"$/g, "");
      if (tail.test(folder) && absolute(folder) && !given.has(fold(folder))) return folder;
    }
  }
  return null;
}

export interface InstallInspection {
  ready: boolean;
  /** Why it isn't ready, for the log. */
  missing?: "package" | "program" | "link";
}

/** npm's bin choice for `npx <package>` (libnpmexec get-bin-from-manifest, after npm-normalize-package-bin). */
export function npxBinName(manifest: { name?: unknown; bin?: unknown }): string | null {
  const name = typeof manifest.name === "string" ? manifest.name : "";
  let raw: Record<string, unknown> = {};
  if (typeof manifest.bin === "string") raw = name ? { [name]: manifest.bin } : {};
  else if (Array.isArray(manifest.bin)) {
    for (const entry of manifest.bin) if (typeof entry === "string") raw[path.posix.basename(entry)] = entry;
  } else if (manifest.bin && typeof manifest.bin === "object") raw = manifest.bin as Record<string, unknown>;
  const bins: Record<string, string> = {};
  for (const [key, value] of Object.entries(raw)) {
    const base = path.posix.join("/", path.posix.basename(key.replace(/\\|:/g, "/"))).slice(1);
    if (typeof value !== "string" || !base) continue;
    const target = path.posix.join("/", value.replace(/\\/g, "/")).slice(1);
    if (target) bins[base] = target;
  }
  const keys = Object.keys(bins);
  if (keys.length > 0 && new Set(Object.values(bins)).size === 1) return keys[0];
  const unscoped = name.replace(/^@[^/]+\//, "");
  return bins[unscoped] ? unscoped : null;
}

/** Is the program npx would run there? Its package, the file its `bin` names, and npm's link to it in `.bin`. */
export function inspectInstall(
  binFolder: string,
  packageName: string,
  platform: NodeJS.Platform = process.platform,
): InstallInspection {
  const packageFolder = path.join(path.dirname(binFolder), ...packageName.split("/"));
  let manifest: { name?: unknown; bin?: unknown };
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(packageFolder, "package.json"), "utf8"));
  } catch {
    return { ready: false, missing: "package" };
  }
  const binName = npxBinName(manifest);
  // No program npx could pick: npx reports that itself when the connector starts, and no repair would change it.
  if (!binName) return { ready: true };
  const binTarget = npxBinTarget(manifest, binName);
  if (binTarget && !fs.existsSync(path.join(packageFolder, binTarget))) return { ready: false, missing: "program" };
  const link = path.join(binFolder, platform === "win32" ? `${binName}.cmd` : binName);
  if (!fs.existsSync(link)) return { ready: false, missing: "link" };
  return { ready: true };
}

function npxBinTarget(manifest: { name?: unknown; bin?: unknown }, binName: string): string | null {
  if (typeof manifest.bin === "string") return manifest.bin;
  if (Array.isArray(manifest.bin)) {
    return manifest.bin.find((entry): entry is string => typeof entry === "string" && path.posix.basename(entry) === binName) ?? null;
  }
  if (manifest.bin && typeof manifest.bin === "object") {
    for (const [key, value] of Object.entries(manifest.bin as Record<string, unknown>)) {
      if (typeof value === "string" && path.posix.basename(key.replace(/\\|:/g, "/")) === binName) return value;
    }
  }
  return null;
}

/** A network failure the person can act on; anything else is left to the connector's own start, as before. */
function networkFailure(stderr: string): NpxInstallFailure | null {
  if (/ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|getaddrinfo|network is unreachable|ETIMEDOUT|ESOCKETTIMEDOUT/i.test(stderr)) {
    return "offline";
  }
  if (/E401|E403|ECONNREFUSED|ECONNRESET|SELF_SIGNED|UNABLE_TO_(?:GET|VERIFY)|certificate|tunneling socket/i.test(stderr)) {
    return "network_blocked";
  }
  return null;
}

interface Entry {
  state: "installing" | "ready" | "failed" | "unguarded";
  promise: Promise<void>;
  error?: NpxInstallError;
}

export interface NpxInstallGuardOptions {
  run?: NpxRunner;
  platform?: NodeJS.Platform;
  budgetMs?: number;
  concurrency?: number;
  removeFolder?: (folder: string) => Promise<void>;
}

export type NpxInstallState = "unknown" | Entry["state"];

type ProbeResult =
  | { kind: "ready" }
  | { kind: "unguarded" }
  | { kind: "broken"; binFolder: string; missing: InstallInspection["missing"] }
  | { kind: "failed"; error: NpxInstallError };

export class NpxInstallGuard {
  private readonly entries = new Map<string, Entry>();
  /** npx runs that outlived the budget; nothing else touches their folder until they end. */
  private readonly lingering = new Map<string, Promise<void>>();
  private readonly listeners = new Set<(key: string) => void>();
  private readonly run: NpxRunner;
  private readonly platform: NodeJS.Platform;
  private readonly budgetMs: number;
  private readonly concurrency: number;
  private readonly removeFolder: (folder: string) => Promise<void>;
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(options: NpxInstallGuardOptions = {}) {
    this.run = options.run ?? spawnNpx;
    this.platform = options.platform ?? process.platform;
    this.budgetMs = options.budgetMs ?? NPX_INSTALL_BUDGET_MS;
    this.concurrency = Math.max(1, options.concurrency ?? NPX_INSTALL_CONCURRENCY);
    this.removeFolder = options.removeFolder ??
      ((folder) => fs.promises.rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  }

  /** Told when a run that had failed for being slow finishes and leaves the package ready. */
  onLateReady(listener: (key: string) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** One key per npm install folder: the spec's folder name within the npm cache the launch uses. */
  key(target: NpxInstallTarget): string {
    const cache = Object.entries(target.env).find(([name]) => name.toLowerCase() === "npm_config_cache")?.[1] ?? "";
    return `${target.hash}\0${cache}`;
  }

  state(target: NpxInstallTarget): NpxInstallState {
    return this.entries.get(this.key(target))?.state ?? "unknown";
  }

  /** Exactly this version is installed, so npx may start it without asking the registry first. */
  canPreferInstalled(target: NpxInstallTarget): boolean {
    return EXACT_VERSION.test(target.spec) && this.state(target) === "ready";
  }

  /** The failure that ended the last run, while the guard still holds it. */
  failure(target: NpxInstallTarget): NpxInstallError | undefined {
    return this.entries.get(this.key(target))?.error;
  }

  /**
   * Resolves once the package is installed and ready to start (or the guard can't tell, in which case the connector
   * starts as configured, as before). Rejects with NpxInstallError when it can't be installed. Joins a run in
   * progress; a failure is kept until `forget` (a reconnect or a changed configuration), so it is reported once and
   * never retried in a loop.
   */
  ensure(target: NpxInstallTarget): Promise<void> {
    const key = this.key(target);
    const existing = this.entries.get(key);
    if (existing) return existing.promise;
    const entry: Entry = { state: "installing", promise: Promise.resolve() };
    entry.promise = this.withSlot(() => this.install(target)).then(
      (state) => { entry.state = state; },
      (error: unknown) => {
        entry.state = "failed";
        entry.error = error instanceof NpxInstallError ? error : new NpxInstallError("repair_failed", String(error));
        throw entry.error;
      },
    );
    entry.promise.catch(() => undefined);
    this.entries.set(key, entry);
    return entry.promise;
  }

  /**
   * Try again on the next start after a failure (a reconnect). A run in progress is kept, since its result still
   * counts, and so is a finished install, so a reconnect doesn't check it all over again.
   */
  forget(target: NpxInstallTarget): void {
    const key = this.key(target);
    const state = this.entries.get(key)?.state;
    if (state === "failed" || state === "unguarded") this.entries.delete(key);
  }

  private async withSlot<T>(work: () => Promise<T>): Promise<T> {
    while (this.active >= this.concurrency) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
    }
    this.active += 1;
    try {
      return await work();
    } finally {
      this.active -= 1;
      this.waiting.shift()?.();
    }
  }

  private async install(target: NpxInstallTarget): Promise<"ready" | "unguarded"> {
    // A slow run from before still owns the folder: wait for it, then look again.
    await this.lingering.get(this.key(target));
    const started = Date.now();
    let first: ProbeResult = EXACT_VERSION.test(target.spec) ? await this.probe(target, true) : { kind: "unguarded" };
    if (first.kind === "unguarded") first = await this.probe(target);
    if (first.kind === "failed") throw first.error;
    if (first.kind !== "broken") return this.finish(target, first.kind, started, false);

    // Look once more right before clearing: only a folder that is still broken, and that no run of ours is using.
    const again = inspectInstall(first.binFolder, target.name, this.platform);
    if (again.ready) return this.finish(target, "ready", started, false);
    logger.warn("Connector install is incomplete; clearing that install and installing again", {
      package: target.spec,
      missing: again.missing,
    });
    await this.removeFolder(path.dirname(path.dirname(first.binFolder)));

    const second = await this.probe(target);
    if (second.kind === "failed") throw second.error;
    if (second.kind === "broken") throw new NpxInstallError("repair_failed", second.missing);
    return this.finish(target, second.kind, started, true);
  }

  private finish(
    target: NpxInstallTarget,
    state: "ready" | "unguarded",
    started: number,
    repaired: boolean,
  ): "ready" | "unguarded" {
    logger.info("Connector install checked", {
      package: target.spec,
      state,
      repaired,
      elapsed_ms: Date.now() - started,
    });
    return state;
  }

  /** With `local`, npm's local check: "unguarded" when that didn't settle it (not installed is ordinary, so no log). */
  private async probe(target: NpxInstallTarget, local = false): Promise<ProbeResult> {
    const run = this.run(target, (local ? localCheckArgs : probeArgs)(target.spec, this.platform));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slow = new Promise<"slow">((resolve) => {
      timer = setTimeout(() => resolve("slow"), this.budgetMs);
      timer.unref?.();
    });
    // A slow install is never stopped: stopping it is what leaves the folder half-installed. It runs on, and when it
    // finishes the connector starts by itself (onLateReady).
    const result = await Promise.race([run.done, slow]).finally(() => clearTimeout(timer));
    if (result === "slow") {
      this.watchSlowRun(target, run);
      logger.warn("Connector install is taking longer than its budget; letting it finish", {
        package: target.spec,
        budget_ms: this.budgetMs,
      });
      return { kind: "failed", error: new NpxInstallError("too_slow") };
    }
    if (local && result.exitCode !== 0) return { kind: "unguarded" };
    const binFolder = installBinFolder(result.stdout, target, this.platform);
    if (binFolder) {
      // npm may have named the folder and still failed (a half-installed one it couldn't use): that's repairable.
      const inspection = inspectInstall(binFolder, target.name, this.platform);
      if (!inspection.ready) return { kind: "broken", binFolder, missing: inspection.missing };
      if (result.exitCode === 0) return { kind: "ready" };
    }
    if (local) return { kind: "unguarded" };
    const detail = withoutHome(result.stderr.slice(-400));
    if (result.exitCode !== 0) {
      const failure = networkFailure(result.stderr);
      logger.warn("Connector install check failed", {
        package: target.spec,
        failure: failure ?? "unrecognised",
        exit_code: result.exitCode,
        stderr_tail: detail,
      });
      if (failure) return { kind: "failed", error: new NpxInstallError(failure, detail) };
    } else {
      logger.warn("Connector install folder not named by npm; starting as configured", { package: target.spec });
    }
    // Not something the guard understands: the connector starts as configured, as before, and reports its own error.
    return { kind: "unguarded" };
  }

  private watchSlowRun(target: NpxInstallTarget, run: NpxRun): void {
    const key = this.key(target);
    const ended = run.done.then((result) => {
      this.lingering.delete(key);
      const entry = this.entries.get(key);
      if (entry?.state !== "failed" || entry.error?.failure !== "too_slow" || result.exitCode !== 0) return;
      const binFolder = installBinFolder(result.stdout, target, this.platform);
      if (!binFolder || !inspectInstall(binFolder, target.name, this.platform).ready) return;
      entry.state = "ready";
      entry.error = undefined;
      entry.promise = Promise.resolve();
      logger.info("Connector install finished after its budget; ready now", { package: target.spec });
      for (const listener of this.listeners) listener(key);
    });
    this.lingering.set(key, ended.catch(() => undefined));
  }
}

function withoutHome(text: string): string {
  const home = os.homedir();
  return home ? text.split(home).join("~") : text;
}
