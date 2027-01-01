// FOX-20945: the npx install guard. Folders are real temp folders laid out as npm 10 leaves them; npx itself is a
// fake runner, so every case is deterministic. The real-npm proof is the Windows workflow (see the plan).
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  inspectInstall,
  installBinFolder,
  NpxInstallError,
  NpxInstallGuard,
  npxBinName,
  npxInstallTarget,
  probeArgs,
  type NpxRunResult,
  type NpxInstallTarget,
} from "../src/clients/npxInstallGuard.js";
import { isAuthLikeError } from "../src/auth/authLikeVocabulary.js";


const SPEC = "@mindstone/mcp-server-microsoft-calendar@0.2.2";
const NAME = "@mindstone/mcp-server-microsoft-calendar";
const HASH = createHash("sha512").update(SPEC).digest("hex").slice(0, 16);

let cache: string;

beforeEach(() => {
  cache = fs.mkdtempSync(path.join(os.tmpdir(), "npx-guard-"));
});
afterEach(() => {
  fs.rmSync(cache, { recursive: true, force: true });
});

function target(env: Record<string, string> = {}): NpxInstallTarget {
  return npxInstallTarget({ command: "npx", args: ["-y", SPEC], env })!;
}

function binFolder(): string {
  return path.join(cache, "_npx", HASH, "node_modules", ".bin");
}

/** Lays out npm's install folder: the package, its program, and (unless `link` is false) npm's link to it. */
function install({ link = true, program = true } = {}): void {
  const pkg = path.join(cache, "_npx", HASH, "node_modules", ...NAME.split("/"));
  fs.mkdirSync(path.join(pkg, "dist"), { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: NAME, version: "0.2.2", bin: { "mcp-server-microsoft-calendar": "dist/index.js" } }));
  if (program) fs.writeFileSync(path.join(pkg, "dist", "index.js"), "");
  fs.mkdirSync(binFolder(), { recursive: true });
  if (link) fs.writeFileSync(path.join(binFolder(), "mcp-server-microsoft-calendar"), "");
}

const pathOutput = () => `${binFolder()}:/usr/bin:/bin\n`;

/** A fake npx: each call runs the next step, which may change the folder as npm would. */
function runner(steps: Array<() => Partial<NpxRunResult> | Promise<Partial<NpxRunResult>>>) {
  const calls: string[][] = [];
  const run = vi.fn((_target: NpxInstallTarget, args: string[]) => {
    calls.push(args);
    const step = steps.shift();
    if (!step) throw new Error("unexpected npx run");
    return {
      done: Promise.resolve(step()).then((result) => ({ exitCode: 0, stdout: "", stderr: "", ...result })),
    };
  });
  return { run, calls };
}

describe("npxInstallTarget", () => {
  it("takes an npx -y registry package, with npm's folder name for exactly that spec", () => {
    const found = npxInstallTarget({ command: "C:\\Program Files\\nodejs\\npx.cmd", args: ["--yes", "-q", SPEC] });
    expect(found).toMatchObject({ spec: SPEC, name: NAME, hash: HASH });
    expect(npxInstallTarget({ command: "npx", args: ["-y", "plain-pkg"] })).toMatchObject({ name: "plain-pkg" });
  });

  it("leaves everything else alone", () => {
    expect(npxInstallTarget({ command: "node", args: ["server.js"] })).toBeNull();
    expect(npxInstallTarget({ command: "npx", args: [SPEC] })).toBeNull();
    expect(npxInstallTarget({ command: "npx", args: ["-y", "github:acme/server"] })).toBeNull();
    expect(npxInstallTarget({ command: "npx", args: ["-y", "./local"] })).toBeNull();
    expect(npxInstallTarget({ command: "npx", args: ["-y", "pkg&calc"] })).toBeNull();
  });
});

describe("probeArgs", () => {
  it("has node print PATH, so the shell never expands it", () => {
    expect(probeArgs(SPEC, "win32")).toEqual(["--yes", `--package=${SPEC}`, "--call", '"%NODE%" -p process.env.PATH']);
    expect(probeArgs(SPEC, "linux")).toEqual(["--yes", `--package=${SPEC}`, "--call", '"$NODE" -p process.env.PATH']);
  });
});

describe("installBinFolder", () => {
  it("finds npm's folder for this spec only", () => {
    expect(installBinFolder(pathOutput(), { hash: HASH, env: {} }, "linux")).toBe(binFolder());
    const other = path.join(cache, "_npx", "0123456789abcdef", "node_modules", ".bin");
    expect(installBinFolder(`${other}:/usr/bin\n`, { hash: HASH, env: {} }, "linux")).toBeNull();
  });

  it("ignores a folder that was already on the PATH npx was given", () => {
    expect(installBinFolder(pathOutput(), { hash: HASH, env: { PATH: `${binFolder()}:/usr/bin` } }, "linux")).toBeNull();
  });

  it("reads Windows PATH whatever its spelling and case", () => {
    const folder = `C:\\Users\\Ann\\AppData\\Local\\npm-cache\\_npx\\${HASH}\\node_modules\\.bin`;
    const out = `C:\\Users\\Ann\\proj\\node_modules\\.bin;${folder};C:\\Windows\\system32\r\n`;
    expect(installBinFolder(out, { hash: HASH, env: { Path: "C:\\Windows\\system32" } }, "win32")).toBe(folder);
    expect(installBinFolder(out, { hash: HASH, env: { Path: folder.toUpperCase() } }, "win32")).toBeNull();
  });
});

describe("npxBinName (npm's own choice)", () => {
  it("matches libnpmexec", () => {
    expect(npxBinName({ name: "@a/tool", bin: "cli.js" })).toBe("tool");
    expect(npxBinName({ name: "@a/tool", bin: { other: "cli.js" } })).toBe("other");
    expect(npxBinName({ name: "@a/tool", bin: { x: "cli.js", y: "./cli.js" } })).toBe("x");
    expect(npxBinName({ name: "@a/tool", bin: { x: "a.js", tool: "b.js" } })).toBe("tool");
    expect(npxBinName({ name: "@a/tool", bin: { x: "a.js", y: "b.js" } })).toBeNull();
    expect(npxBinName({ name: "@a/tool" })).toBeNull();
  });
});

describe("inspectInstall", () => {
  it("is ready only with the package, its program and npm's link", () => {
    expect(inspectInstall(binFolder(), NAME, "linux")).toEqual({ ready: false, missing: "package" });
    install({ link: false });
    expect(inspectInstall(binFolder(), NAME, "linux")).toEqual({ ready: false, missing: "link" });
    fs.writeFileSync(path.join(binFolder(), "mcp-server-microsoft-calendar"), "");
    expect(inspectInstall(binFolder(), NAME, "linux")).toEqual({ ready: true });
    expect(inspectInstall(binFolder(), NAME, "win32")).toEqual({ ready: false, missing: "link" });
  });

  it("finds a missing program", () => {
    install({ program: false });
    expect(inspectInstall(binFolder(), NAME, "linux")).toEqual({ ready: false, missing: "program" });
  });
});

describe("NpxInstallGuard", () => {
  // Unless a test says otherwise, npm's local check finds nothing installed, so `run` sees only the runs that may
  // ask the registry.
  const notInstalled: NpxRunResult = { exitCode: 1, stdout: "", stderr: "npm error code ENOTCACHED" };
  const options = (run: ReturnType<typeof runner>["run"]) => ({
    platform: "linux" as const,
    run: (npxTarget: NpxInstallTarget, args: string[]) => args.includes("--offline")
      ? { done: Promise.resolve(notInstalled) }
      : run(npxTarget, args),
  });

  // It must be unable to install: an install from npm's cache alone can lack parts and still look complete.
  const localArgs = ["--offline", "--yes=false", `--package=${SPEC}`, "--call", '"$NODE" -p process.env.PATH'];

  it("starts an installed exact version without asking the registry (FOX-13927)", async () => {
    install();
    const { run, calls } = runner([() => ({ stdout: pathOutput() })]);
    const guard = new NpxInstallGuard({ run, platform: "linux" });
    await guard.ensure(target());
    expect(calls).toEqual([localArgs]);
    expect(guard.canPreferInstalled(target())).toBe(true);
  });

  it("asks the same on Windows, in that shell's words", async () => {
    const { run, calls } = runner([() => ({ exitCode: 1 }), () => ({ exitCode: 1 })]);
    await new NpxInstallGuard({ run, platform: "win32" }).ensure(target());
    expect(calls).toEqual([
      ["--offline", "--yes=false", `--package=${SPEC}`, "--call", '"%NODE%" -p process.env.PATH'],
      probeArgs(SPEC, "win32"),
    ]);
  });

  it.each(["ENOTCACHED", "ETARGET", "npx canceled due to missing packages and no YES option"])(
    "installs from the registry, as before, when the local check says %s",
    async (stderr) => {
      const { run, calls } = runner([
        () => ({ exitCode: 1, stderr }),
        () => { install(); return { stdout: pathOutput() }; },
      ]);
      const guard = new NpxInstallGuard({ run, platform: "linux" });
      await guard.ensure(target());
      expect(calls).toEqual([localArgs, probeArgs(SPEC, "linux")]);
      expect(guard.canPreferInstalled(target())).toBe(true);
    },
  );

  it("reinstalls a half-made install from the registry, never from npm's cache alone", async () => {
    install({ link: false });
    const { run, calls } = runner([
      () => ({ stdout: pathOutput() }),
      () => { install(); return { stdout: pathOutput() }; },
    ]);
    const removed: string[] = [];
    const guard = new NpxInstallGuard({
      run,
      platform: "linux",
      removeFolder: async (folder) => { removed.push(folder); fs.rmSync(folder, { recursive: true, force: true }); },
    });
    await guard.ensure(target());
    expect(removed).toEqual([path.join(cache, "_npx", HASH)]);
    expect(calls).toEqual([localArgs, probeArgs(SPEC, "linux")]);
    expect(guard.state(target())).toBe("ready");
  });

  it("starts no second run while a slow local check is alive, and is ready once that ends well", async () => {
    vi.useFakeTimers();
    try {
      install();
      let finish!: () => void;
      const { run, calls } = runner([
        () => new Promise((resolve) => { finish = () => resolve({ stdout: pathOutput() }); }),
        () => ({ stdout: pathOutput() }),
      ]);
      const removeFolder = vi.fn();
      const guard = new NpxInstallGuard({ run, platform: "linux", budgetMs: 1_000, removeFolder });
      const late = vi.fn();
      guard.onLateReady(late);
      const failure = guard.ensure(target()).then(() => undefined, (error: unknown) => error);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(calls).toEqual([localArgs]);
      expect(await failure).toMatchObject({ failure: "too_slow" });
      await vi.advanceTimersByTimeAsync(5_000);
      expect(calls).toEqual([localArgs]);
      finish();
      await vi.waitFor(() => expect(late).toHaveBeenCalledWith(guard.key(target())));
      expect(guard.state(target())).toBe("ready");
      expect(guard.canPreferInstalled(target())).toBe(true);
      expect(calls).toEqual([localArgs]);
      expect(removeFolder).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["@acme/tool", "@acme/tool@latest", "@acme/tool@^1.2.3", "@acme/tool@1.2", "@acme/tool@1.x", "@acme/tool@1.2.3-rc..1", "@acme/tool@1.2.3-rc.1+a+b"])(
    "keeps asking the registry about %s, which can mean a newer version",
    async (spec) => {
      const moving = npxInstallTarget({ command: "npx", args: ["-y", spec] })!;
      const folder = path.join(cache, "_npx", moving.hash, "node_modules");
      fs.mkdirSync(path.join(folder, "@acme", "tool"), { recursive: true });
      fs.writeFileSync(path.join(folder, "@acme", "tool", "package.json"), JSON.stringify({ name: "@acme/tool" }));
      const { run, calls } = runner([() => ({ stdout: `${path.join(folder, ".bin")}:/usr/bin\n` })]);
      const guard = new NpxInstallGuard({ run, platform: "linux" });
      await guard.ensure(moving);
      expect(calls).toEqual([probeArgs(spec, "linux")]);
      expect(guard.state(moving)).toBe("ready");
      expect(guard.canPreferInstalled(moving)).toBe(false);
    },
  );

  it("leaves a good install alone", async () => {
    install();
    const removeFolder = vi.fn();
    const { run } = runner([() => ({ stdout: pathOutput() })]);
    const guard = new NpxInstallGuard({ ...options(run), removeFolder });
    await guard.ensure(target());
    expect(guard.state(target())).toBe("ready");
    expect(removeFolder).not.toHaveBeenCalled();
  });

  it("repairs a stopped install (package there, link missing) by clearing that one folder and installing again", async () => {
    install({ link: false });
    // --call runs node, not the package's program, so npm 10 succeeds and names the folder even though it's broken.
    const { run } = runner([() => ({ stdout: pathOutput() }), () => ({ stdout: pathOutput() })]);
    const removed: string[] = [];
    const guard = new NpxInstallGuard({
      ...options(run),
      removeFolder: async (folder) => {
        removed.push(folder);
        fs.rmSync(folder, { recursive: true, force: true });
        install();
      },
    });
    await guard.ensure(target());
    expect(removed).toEqual([path.join(cache, "_npx", HASH)]);
    expect(run).toHaveBeenCalledTimes(2);
    expect(guard.state(target())).toBe("ready");
  });

  it("runs once for starts that come together", async () => {
    install();
    let finish!: () => void;
    const { run, calls } = runner([
      () => notInstalled,
      () => new Promise((resolve) => { finish = () => resolve({ stdout: pathOutput() }); }),
    ]);
    const guard = new NpxInstallGuard({ run, platform: "linux" });
    const first = guard.ensure(target());
    const second = guard.ensure(target({ OTHER: "1" }));
    expect(guard.state(target())).toBe("installing");
    await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
    finish();
    await Promise.all([first, second]);
    expect(calls).toEqual([localArgs, probeArgs(SPEC, "linux")]);
  });

  it("never clears a folder that became good before it got there", async () => {
    install({ link: false });
    const link = path.join(binFolder(), "mcp-server-microsoft-calendar");
    const existsSync = fs.existsSync.bind(fs);
    let linkChecks = 0;
    // Another npm finishes the folder between the probe's look and the look right before clearing.
    const spy = vi.spyOn(fs, "existsSync").mockImplementation((file) => {
      if (String(file) === link && ++linkChecks === 2) fs.writeFileSync(link, "");
      return existsSync(file);
    });
    try {
      const removeFolder = vi.fn();
      const { run } = runner([() => ({ stdout: pathOutput() })]);
      const guard = new NpxInstallGuard({ ...options(run), removeFolder });
      await guard.ensure(target());
      expect(linkChecks).toBe(2);
      expect(removeFolder).not.toHaveBeenCalled();
      expect(guard.state(target())).toBe("ready");
    } finally {
      spy.mockRestore();
    }
  });

  it("reports a repair that didn't take", async () => {
    install({ link: false });
    const { run } = runner([() => ({ stdout: pathOutput() }), () => ({ stdout: pathOutput() })]);
    const guard = new NpxInstallGuard({ ...options(run), removeFolder: async () => undefined });
    await expect(guard.ensure(target())).rejects.toMatchObject({ failure: "repair_failed" });
  });

  it("ends an offline install with one message, kept until a reconnect, never retried by itself", async () => {
    const { run } = runner([
      () => ({ exitCode: 1, stderr: "npm error code ENOTFOUND\nnpm error network request to https://registry.npmjs.org failed" }),
      () => ({ exitCode: 1, stderr: "npm error code E403\nnpm error 403 Forbidden" }),
    ]);
    const guard = new NpxInstallGuard(options(run));
    await expect(guard.ensure(target())).rejects.toMatchObject({ failure: "offline" });
    await expect(guard.ensure(target())).rejects.toMatchObject({ failure: "offline" });
    expect(run).toHaveBeenCalledTimes(1);
    guard.forget(target());
    await expect(guard.ensure(target())).rejects.toMatchObject({ failure: "network_blocked" });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("starts the connector as configured when it can't read what went wrong", async () => {
    const { run } = runner([() => ({ exitCode: 1, stderr: "npm error something new" })]);
    const guard = new NpxInstallGuard(options(run));
    await guard.ensure(target());
    expect(guard.state(target())).toBe("unguarded");
  });

  it("starts the connector as configured when npm installed nothing of its own (found the package elsewhere)", async () => {
    const { run } = runner([() => ({ stdout: "/home/ann/proj/node_modules/.bin:/usr/bin\n" })]);
    const guard = new NpxInstallGuard(options(run));
    await guard.ensure(target());
    expect(guard.state(target())).toBe("unguarded");
  });

  it("never stops a slow install, and makes the connector ready once it finishes", async () => {
    vi.useFakeTimers();
    try {
      let finish!: () => void;
      const { run } = runner([
        () => new Promise((resolve) => { finish = () => { install(); resolve({ stdout: pathOutput() }); }; }),
      ]);
      const guard = new NpxInstallGuard({ ...options(run), budgetMs: 1_000 });
      const late = vi.fn();
      guard.onLateReady(late);
      const pending = guard.ensure(target());
      pending.catch(() => undefined);
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(pending).rejects.toMatchObject({ failure: "too_slow" });
      expect(guard.state(target())).toBe("failed");
      finish();
      await vi.waitFor(() => expect(late).toHaveBeenCalledWith(guard.key(target())));
      expect(guard.state(target())).toBe("ready");
      await guard.ensure(target());
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps a finished install on reconnect and forgets only a failure", async () => {
    install();
    const { run } = runner([() => ({ stdout: pathOutput() })]);
    const guard = new NpxInstallGuard(options(run));
    await guard.ensure(target());
    guard.forget(target());
    expect(guard.state(target())).toBe("ready");
  });

  it("shares one run between packages with the same spec and npm cache", () => {
    const guard = new NpxInstallGuard();
    expect(guard.key(target({ A: "1" }))).toBe(guard.key(target({ B: "2" })));
    expect(guard.key(target({ npm_config_cache: "/x" }))).not.toBe(guard.key(target()));
  });

  it("says what went wrong in words that aren't mistaken for a sign-in", () => {
    for (const failure of ["offline", "network_blocked", "too_slow", "repair_failed"] as const) {
      const error = new NpxInstallError(failure);
      expect(error.message).toMatch(/turn the connector off and back on in Settings → Connectors/i);
      expect(error.message).not.toMatch(/reconnect/i);
      expect(isAuthLikeError(error)).toBe(false);
    }
  });
});
