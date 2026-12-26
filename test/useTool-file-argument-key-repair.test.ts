// use_tool admits a call on the arguments the agent sent, then may rename a key to the schema's
// spelling (`file_name` → `filename`, normalizeInput.ts). The host reads either spelling when it
// decides about the call, so Super-MCP passes the repaired call on to the connector.

import { describe, expect, it, vi } from "vitest";
import { handleUseTool } from "../src/handlers/useTool.js";
import { PackageRegistry } from "../src/registry.js";
import { Validator } from "../src/validator.js";
import type { Catalog } from "../src/catalog.js";

vi.mock("../src/logging.js", () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

function setup() {
  const registry = new PackageRegistry({
    mcpServers: { "browser-2": { command: "unused", catalogId: "playwright" } },
  } as never);
  const dispatch = vi.spyOn(registry, "callTool").mockResolvedValue({ content: [{ type: "text", text: "saved" }] });
  const inputSchema = {
    type: "object",
    properties: { filename: { type: "string" }, type: { type: "string" } },
    additionalProperties: false,
  };
  const entry = { packageId: "browser-2", tool: { name: "browser_take_screenshot", inputSchema }, schemaHash: "" };
  const catalog = {
    ensurePackageLoaded: vi.fn().mockResolvedValue(undefined),
    getPackageStatus: vi.fn().mockReturnValue("ready"),
    getRefreshInFlight: vi.fn().mockReturnValue(false),
    getPackageError: vi.fn().mockReturnValue(undefined),
    getRetryHint: vi.fn().mockReturnValue({ retryAt: null, retryInMs: null, schedule: "none" }),
    getTool: vi.fn((p: string, t: string) => (p === "browser-2" && t === "browser_take_screenshot" ? entry : undefined)),
    getToolSchema: vi.fn((p: string, t: string) => (p === "browser-2" && t === "browser_take_screenshot" ? inputSchema : undefined)),
  } as unknown as Catalog;
  return { registry, catalog, dispatch };
}

async function call(args: Record<string, unknown>) {
  const { registry, catalog, dispatch } = setup();
  const result = await handleUseTool(
    { package_id: "browser-2", tool_id: "browser_take_screenshot", args, max_output_chars: null },
    registry,
    catalog,
    new Validator(),
  );
  return { result, dispatch };
}

describe("use_tool passes on a file argument that key repair renames into place", () => {
  it.each([
    ["file_name, repaired to filename", { file_name: "shot.png" }, { filename: "shot.png" }],
    ["the canonical spelling", { filename: "shot.png" }, { filename: "shot.png" }],
    ["no file argument", { type: "png" }, { type: "png" }],
  ])("%s", async (_label, sent, received) => {
    const { result, dispatch } = await call(sent);
    expect(result.isError).not.toBe(true);
    expect(JSON.stringify(result)).toContain("saved");
    expect(dispatch).toHaveBeenCalledOnce();
    expect(dispatch.mock.calls[0].slice(0, 3)).toEqual(["browser-2", "browser_take_screenshot", received]);
  });
});
