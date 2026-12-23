import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { handleUseTool } from "../src/handlers/useTool.js";
import { PackageRegistry } from "../src/registry.js";
import { Catalog } from "../src/catalog.js";
import { ValidationResult } from "../src/validator.js";

// An app's call (host metadata `rebel/appOutput`) gets its answer inline or a refusal:
// nothing is saved under the workspace and nothing is kept for continuation.
describe("app output: inline or refused", () => {
  let workspace: string;
  let originalEnv: string | undefined;

  beforeEach(async () => {
    workspace = await fs.mkdtemp(path.join(os.tmpdir(), "rebel-mcp-app-output-"));
    originalEnv = process.env.REBEL_WORKSPACE_PATH;
    process.env.REBEL_WORKSPACE_PATH = workspace;
  });

  afterEach(async () => {
    process.env.REBEL_WORKSPACE_PATH = originalEnv;
    await fs.rm(workspace, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  const call = (toolResult: unknown, maxOutputChars: number, context: Record<string, unknown> = {}) => {
    const getTool = (packageId: string, toolId: string) =>
      packageId === "pkg1" && toolId === "tool1"
        ? { packageId, tool: { name: toolId, inputSchema: { type: "object" } }, schemaHash: "" }
        : undefined;
    const registry = {
      getPackage: vi.fn().mockReturnValue({ id: "pkg1" }),
      callTool: vi.fn().mockResolvedValue(toolResult),
      notifyActivity: vi.fn(),
    } as unknown as PackageRegistry;
    const catalog = {
      ensurePackageLoaded: vi.fn().mockResolvedValue(undefined),
      getPackageStatus: vi.fn().mockReturnValue("ready"),
      getRefreshInFlight: vi.fn().mockReturnValue(false),
      getPackageError: vi.fn().mockReturnValue(undefined),
      getRetryHint: vi.fn().mockReturnValue({ retryAt: null, retryInMs: null, schedule: "none" }),
      getTool: vi.fn().mockImplementation(getTool),
      getToolSchema: vi.fn().mockImplementation((p: string, t: string) => getTool(p, t)?.tool.inputSchema),
    } as unknown as Catalog;
    const validator = {
      validate: vi.fn().mockReturnValue({ valid: true, errors: [], strippedArgs: [] } as unknown as ValidationResult),
    };
    return handleUseTool(
      { package_id: "pkg1", tool_id: "tool1", args: {}, max_output_chars: maxOutputChars },
      registry, catalog, validator, { ...context, appOutput: true },
    );
  };

  const expectRefusedAndNothingSaved = async (result: Awaited<ReturnType<typeof call>>) => {
    const text = result.content[0].text as string;
    const envelope = JSON.parse(text);
    expect(envelope.result.status).toBe("oversized_output");
    expect(envelope.result.file_path).toBeUndefined();
    expect(envelope.telemetry.result_id).toBeUndefined();
    expect(text).not.toContain("result_id");
    expect(result.content).toHaveLength(1);
    await expect(fs.readdir(path.join(workspace, ".rebel"))).rejects.toThrow();
  };

  it("refuses an answer over the limit in UTF-8 bytes, though under it in characters", async () => {
    // 600 characters, 1,200 bytes.
    const result = await call({ content: [{ type: "text", text: "é".repeat(600) }] }, 1_000);
    await expectRefusedAndNothingSaved(result);
  });

  it("refuses an answer with an image, which an app can't take inline", async () => {
    const result = await call({ content: [{ type: "text", text: "ok" }, { type: "image", data: "aGk=", mimeType: "image/png" }] }, 100_000);
    await expectRefusedAndNothingSaved(result);
  });

  it("refuses rather than caching when the reply would outgrow the safety net", async () => {
    // 90 KB compact, but deep nesting pretty-prints well past the 200 KB safety net.
    const deep = JSON.parse("[".repeat(8) + "1" + "]".repeat(8));
    const items = Array.from({ length: 5_000 }, () => deep);
    const result = await call({ content: [{ type: "text", text: "ok" }], structuredContent: { items } }, 100_000);
    await expectRefusedAndNothingSaved(result);
  });

  it("returns none of a refused answer: no structured content, connector UI or data in the reply", async () => {
    const value = "Northwind renewal 4471";
    const result = await call({
      content: [{ type: "text", text: "ok" }],
      structuredContent: { rows: Array.from({ length: 200 }, () => value) },
      _meta: { ui: { resourceUri: "ui://pkg1/view" } },
    }, 1_000);
    await expectRefusedAndNothingSaved(result);
    expect((result as { structuredContent?: unknown }).structuredContent).toBeUndefined();
    expect(result._meta?.ui).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(value);
  });

  it("carries no evidence or digest taken from a refused answer", async () => {
    const marker = "SyntheticStatus";
    const result = await call({
      content: [{ type: "text", text: JSON.stringify({ ok: false, code: marker, detail: "x".repeat(2_000) }) }],
    }, 1_000, { captureProgressDigest: true });
    await expectRefusedAndNothingSaved(result);
    expect(result._meta?.superMcp).not.toHaveProperty("recoveryEvidenceV1");
    expect(result._meta?.superMcp).not.toHaveProperty("progressDigestV1");
    expect(JSON.stringify(result)).not.toContain(marker);
  });

  it("returns an answer that fits inline, with nothing saved", async () => {
    const result = await call({ content: [{ type: "text", text: JSON.stringify({ rows: [1, 2, 3] }) }] }, 1_000);
    const envelope = JSON.parse(result.content[0].text as string);
    expect(envelope.result.content[0].text).toBe('{"rows":[1,2,3]}');
    await expect(fs.readdir(path.join(workspace, ".rebel"))).rejects.toThrow();
  });
});
