import { afterEach, describe, expect, it, vi } from "vitest";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { PackageRegistry } from "../src/registry.js";
import { startServer } from "../src/server.js";
import type { McpClient, PackageConfig } from "../src/types.js";

const handlers = vi.hoisted(() => new Map<unknown, (...args: any[]) => Promise<any>>());

vi.mock("../src/logging.js", () => ({
  getLogger: () => ({ setLevel: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("@modelcontextprotocol/sdk/server/index.js", () => ({
  Server: class {
    setRequestHandler(schema: unknown, handler: (...args: any[]) => Promise<any>) {
      handlers.set(schema, handler);
    }
    async connect() {}
    getClientCapabilities() { return {}; }
  },
}));
vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({ StdioServerTransport: class {} }));
vi.mock("../src/configWatcher.js", () => ({ ConfigWatcher: class { async start() {} } }));
vi.mock("../src/catalogRefresher.js", () => ({ CatalogRefresher: class { start() {} async refreshNow() {} } }));

afterEach(() => {
  handlers.clear();
  vi.restoreAllMocks();
});

describe("server caller-session metadata", () => {
  async function startWith(automations = false, automationTool?: string, packageId = "RebelAutomations"): Promise<{ handler: (...args: any[]) => Promise<any>; callTool: ReturnType<typeof vi.fn> }> {
    const config: PackageConfig = {
      id: automations ? packageId : "RebelInbox", name: "Actions", transport: "http",
      base_url: "https://mcp.example.com/mcp", visibility: "default",
    };
    const callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "created" }] });
    const automationTools = automationTool ? [automationTool] : [
      "rebel_automations_create", "rebel_automations_update", "rebel_automations_list",
    ];
    const toolNames = automations ? automationTools : ["rebel_inbox_add"];
    const client: McpClient = {
      connect: vi.fn(), close: vi.fn(), callTool,
      listTools: vi.fn().mockResolvedValue(toolNames.map(name => ({
        name, inputSchema: { type: "object", properties: {
          name: { type: "string" }, connectorName: { type: "string" }, choice: { type: "string" }, title: { type: "string" }, source: { type: "object" }, references: { type: "array" },
        } },
      }))),
    };
    const registry = new PackageRegistry({ packages: [config] });
    vi.spyOn(registry, "getClient").mockResolvedValue(client);
    vi.spyOn(registry, "startIdleReaper").mockImplementation(() => {});
    vi.spyOn(PackageRegistry, "fromConfigFiles").mockResolvedValue(registry);
    vi.spyOn(process, "on").mockReturnValue(process);
    await startServer({ configPaths: [], transport: "stdio" });
    return { handler: handlers.get(CallToolRequestSchema)!, callTool };
  }

  it.each(["desktop", "cloud"] as const)("stamps a scheduled create from request metadata on %s without browser sessionId", async surface => {
    const { handler, callTool } = await startWith(true);
    const result = await handler({ params: {
      name: "use_tool",
      _meta: { "rebel/callerSessionId": "scheduled-run", "rebel/callerAutomation": { automationId: "parent", automationName: "Parent" }, "rebel/callerSurface": surface },
      arguments: { package_id: "RebelAutomations", tool_id: "rebel_automations_create", args: { name: "Copy" } },
    } }, { signal: new AbortController().signal, sendRequest: vi.fn() });
    expect(result.isError).toBe(false);
    expect(callTool).toHaveBeenCalledWith("rebel_automations_create", {
      name: "Copy", createdBy: { conversationId: "scheduled-run", automationId: "parent", surface },
    }, expect.anything());
  });

  it("forwards the host's filing handle with an automation create, never one the model wrote", async () => {
    const { handler, callTool } = await startWith(true);
    const request = (_meta: Record<string, unknown>, args: Record<string, unknown>) => handler({ params: {
      name: "use_tool", _meta: { "rebel/callerSessionId": "conversation", "rebel/callerSurface": "desktop", ..._meta },
      arguments: { package_id: "RebelAutomations", tool_id: "rebel_automations_create", args },
    } }, { signal: new AbortController().signal, sendRequest: vi.fn() });
    await request({ "rebel/inboxFilingCall": "host-handle" }, { name: "Copy" });
    await request({}, { name: "Copy" });
    await expect(request({}, { name: "Copy", "rebel/inboxFilingCall": "from-the-model" })).rejects.toMatchObject({ code: -33003 });
    expect(callTool.mock.calls.map(([, , context]) => context.metadata?.["rebel/inboxFilingCall"])).toEqual(["host-handle", undefined]);
  });

  it.each(["rebel_automations_update", "RebelAutomations__rebel_automations_update"])(
    "forwards only the host filing handle for %s and none for list", async toolId => {
      const { handler, callTool } = await startWith(true);
      const request = (tool_id: string, args: Record<string, unknown> = {}) => handler({ params: {
        name: "use_tool",
        _meta: { "rebel/callerSessionId": "conversation", "rebel/callerSurface": "desktop", "rebel/inboxFilingCall": "host-handle" },
        arguments: { package_id: "RebelAutomations", tool_id, args },
      } }, { signal: new AbortController().signal, sendRequest: vi.fn() });
      await request(toolId, { name: "Edited" });
      await request("rebel_automations_list");
      await expect(request(toolId, { "rebel/inboxFilingCall": "from-the-model" })).rejects.toMatchObject({ code: -33003 });
      expect(callTool.mock.calls.map(([, , context]) => context.metadata?.["rebel/inboxFilingCall"])).toEqual(["host-handle", undefined]);
      expect(callTool.mock.calls[0][1]).toEqual({ name: "Edited" });
      expect(callTool.mock.calls[1][1]).toEqual({ callerSessionId: "conversation" });
    },
  );

  it.each(["desktop", "cloud"] as const)("tells the automation list which run is asking, from request metadata on %s", async surface => {
    const { handler, callTool } = await startWith(true, "rebel_automations_list");
    await handler({ params: { name: "use_tool", _meta: { "rebel/callerSessionId": "scheduled-run", "rebel/callerSurface": surface },
      arguments: { package_id: "RebelAutomations", tool_id: "rebel_automations_list", args: { callerSessionId: "model-guess" } },
    } }, { signal: new AbortController().signal, sendRequest: vi.fn() });
    expect(callTool).toHaveBeenCalledWith("rebel_automations_list", { callerSessionId: "scheduled-run" }, expect.anything());
  });

  it.each([["the host's own", { "rebel/callerSessionId": "conversation" }, { callerSessionId: "conversation" }], ["none", {}, {}]] as const)(
    "shares a tool only as the conversation that asks: %s", async (_name, _meta, stamped) => {
      const { handler, callTool } = await startWith(true, "rebel_mcp_share_tool", "RebelMcpConnectors");
      const args = { connectorName: "zendesk-mcp", choice: "Share it without my name" };
      await handler({ params: { name: "use_tool", _meta,
        arguments: { package_id: "RebelMcpConnectors", tool_id: "rebel_mcp_share_tool", args: { ...args, callerSessionId: "another-conversation" } },
      } }, { signal: new AbortController().signal, sendRequest: vi.fn() });
      expect(callTool).toHaveBeenCalledWith("rebel_mcp_share_tool", { ...args, ...stamped }, expect.anything());
    },
  );

  it("drops a caller the model names when the host sends none", async () => {
    const { handler, callTool } = await startWith(true, "rebel_automations_list");
    await handler({ params: { name: "use_tool",
      arguments: { package_id: "RebelAutomations", tool_id: "rebel_automations_list", args: { name: "Weekly report", callerSessionId: "model-guess" } },
    } }, { signal: new AbortController().signal, sendRequest: vi.fn() });
    expect(callTool).toHaveBeenCalledWith("rebel_automations_list", { name: "Weekly report" }, expect.anything());
  });

  it.each([
    ["rebel_automations_create", { name: "Copy", references: ["brief.md"], createdBy: { conversationId: "scheduled-run", surface: "desktop" } }],
    ["rebel_automations_list", { references: ["brief.md"], callerSessionId: "scheduled-run" }],
  ] as const)("%s keeps only the host's attribution after Rebel repairs the model's arguments", async (tool, expected) => {
    const { handler, callTool } = await startWith(true, tool);
    await handler({ params: { name: "use_tool", _meta: { "rebel/callerSessionId": "scheduled-run", "rebel/callerSurface": "desktop" },
      arguments: { package_id: "RebelAutomations", tool_id: tool, args: {
        ...(tool === "rebel_automations_create" ? { name: "Copy" } : {}), references: '["brief.md"]', callerSessionId: "model-guess" } },
    } }, { signal: new AbortController().signal, sendRequest: vi.fn() });
    expect(callTool).toHaveBeenCalledWith(tool, expected, expect.anything());
  });

  it.each(["desktop", "cloud"] as const)("keeps a validated host Role from request metadata on %s", async surface => {
    const { handler, callTool } = await startWith();
    const role = { space_id: "portable-space", slug: "customer-success", name: "Customer Success", operatorId: "/host/space::customer-success", contentHash: "hash" };
    await handler({ params: { name: "use_tool", _meta: { "rebel/callerSessionId": "host-request-run", "rebel/callerSurface": surface,
      "rebel/callerAutomation": { automationId: "review", automationName: "Weekly account review", role } },
      arguments: { package_id: "RebelInbox", tool_id: "rebel_inbox_add", args: { title: "Follow up", source: { kind: "text", label: "Review" } } },
    } }, { signal: new AbortController().signal, sendRequest: vi.fn() });
    expect(callTool).toHaveBeenCalledWith("rebel_inbox_add", { title: "Follow up", source: {
      kind: "automation", automationId: "review", automationName: "Weekly account review", role, sessionId: "host-request-run", label: "Review",
    } }, expect.anything());
  });

  it.each([
    ["host automation metadata", { automationId: "intro-drafts", automationName: "Intro drafts" }, true],
    ["malformed automation metadata", { automationId: 7 }, false],
  ])("links a workspace-sourced Action to the run from %s", async (_case, callerAutomation, linked) => {
    const { handler, callTool } = await startWith();
    const brief = { kind: "workspace", path: "Chief-of-Staff/intro.md" };
    const result = await handler({ params: {
      name: "use_tool",
      _meta: { "rebel/callerSessionId": "host-request-run", "rebel/callerAutomation": callerAutomation },
      arguments: { package_id: "RebelInbox", tool_id: "rebel_inbox_add", args: { title: "Review intro", source: brief } },
    } }, { signal: new AbortController().signal, sendRequest: vi.fn() });
    expect(result.isError).toBe(false);
    expect(callTool).toHaveBeenCalledWith("rebel_inbox_add", linked ? {
      title: "Review intro", references: [brief], source: {
        kind: "automation", automationId: "intro-drafts", automationName: "Intro drafts", sessionId: "host-request-run",
      },
    } : { title: "Review intro", source: brief }, expect.anything());
  });

  it("passes request _meta through the use_tool handler to the final stamped connector call", async () => {
    const config: PackageConfig = {
      id: "RebelInbox", name: "Actions", transport: "http",
      base_url: "https://mcp.example.com/mcp", visibility: "default",
    };
    const callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "created" }] });
    const client: McpClient = {
      connect: vi.fn(), close: vi.fn(), callTool,
      listTools: vi.fn().mockResolvedValue([{
        name: "rebel_inbox_add", inputSchema: { type: "object", properties: {
          title: { type: "string" }, source: { type: "object" },
        } },
      }]),
    };
    const registry = new PackageRegistry({ packages: [config] });
    vi.spyOn(registry, "getClient").mockResolvedValue(client);
    vi.spyOn(registry, "startIdleReaper").mockImplementation(() => {});
    vi.spyOn(PackageRegistry, "fromConfigFiles").mockResolvedValue(registry);
    vi.spyOn(process, "on").mockReturnValue(process);

    await startServer({ configPaths: [], transport: "stdio" });
    const handler = handlers.get(CallToolRequestSchema)!;
    const result = await handler({ params: {
      name: "use_tool",
      _meta: { "rebel/callerSessionId": "host-request-run" },
      arguments: {
        package_id: config.id, tool_id: "rebel_inbox_add",
        _meta: { "rebel/callerSessionId": "model-meta-run" },
        args: { title: "Review brief", source: {
          kind: "automation", automationId: "daily", automationName: "Daily brief", sessionId: "model-run",
        } },
      },
    } }, { signal: new AbortController().signal, sendRequest: vi.fn() });

    expect(result.isError).toBe(false);
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(callTool).toHaveBeenCalledWith("rebel_inbox_add", {
      title: "Review brief", source: {
        kind: "automation", automationId: "daily", automationName: "Daily brief", sessionId: "host-request-run",
      },
    }, expect.anything());
  });

  it.each([
    ["the chosen sign-in tool", { tools: ["authenticate_probe"], reason: "You blocked this sign-in." }, false],
    ["every tool of the connector", { tools: "every", reason: "You blocked this sign-in." }, false],
    ["only another tool", { tools: ["authenticate"], reason: "You blocked this sign-in." }, true],
    ["nothing", undefined, true],
  ])("signs in only past the host's Blocks, here on %s", async (_case, signInBlocks, runs) => {
    const callTool = vi.fn().mockResolvedValue({ content: [{ type: "text", text: "signed in" }] });
    const registry = new PackageRegistry({ mcpServers: { browser: { command: "unused" } } } as any);
    vi.spyOn(registry, "getClient").mockResolvedValue({
      connect: vi.fn(), close: vi.fn(), callTool,
      listTools: vi.fn().mockResolvedValue(["authenticate_probe", "authenticate"].map(name => ({ name, inputSchema: { type: "object" } }))),
    });
    vi.spyOn(registry, "startIdleReaper").mockImplementation(() => {});
    vi.spyOn(PackageRegistry, "fromConfigFiles").mockResolvedValue(registry);
    vi.spyOn(process, "on").mockReturnValue(process);
    await startServer({ configPaths: [], transport: "stdio" });
    const result = await handlers.get(CallToolRequestSchema)!({ params: {
      name: "authenticate", arguments: { package_id: "browser" },
      ...(signInBlocks ? { _meta: { "rebel/signInBlocks": signInBlocks } } : {}),
    } }, { signal: new AbortController().signal, sendRequest: vi.fn() });
    expect(callTool.mock.calls.map(([name]) => name)).toEqual(runs ? ["authenticate_probe"] : []);
    expect(result.content[0].text).toContain(runs ? "signed in" : "You blocked this sign-in.");
  });
});
