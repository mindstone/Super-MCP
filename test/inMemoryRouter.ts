import { vi } from "vitest";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { startServer } from "../src/server.js";

// Resolve the transport beside the router, including when the desktop has its own SDK.
let routerTransport: Transport;
vi.mock("@modelcontextprotocol/sdk/server/stdio.js", () => ({
  StdioServerTransport: function () { return routerTransport; },
}));

export async function startInMemoryRouter(transport: Transport) {
  routerTransport = transport;
  await startServer({ configPaths: [], transport: "stdio" });
}
