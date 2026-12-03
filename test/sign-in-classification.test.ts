import { afterEach, describe, expect, it, vi } from "vitest";

import { InvalidTokenError } from "@modelcontextprotocol/sdk/server/auth/errors.js";

import { Catalog } from "../src/catalog.js";
import { HttpMcpClient } from "../src/clients/httpClient.js";
import { PackageRegistry } from "../src/registry.js";
import type { PackageConfig, SuperMcpConfig } from "../src/types.js";

vi.mock("../src/logging.js", () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

// A connector's service failing for a moment is not a sign-in that ran out.
// The MCP SDK's own discovery errors name OAuth and the
// oauth-authorization-server path, and a provider's error body may mention an
// Authorization header; neither says the person's grant was refused, so the
// connector must retry instead of asking them to sign in again.
const TRANSIENT_FAILURES_THAT_NAME_OAUTH = [
  "HTTP 503 trying to load OAuth metadata from https://auth.example.test/.well-known/oauth-authorization-server",
  "HTTP 502 trying to load well-known OAuth protected resource metadata.",
  "HTTP 500 trying to load well-known OAuth metadata",
  "Authorization header is required for this request",
];

const SIGN_IN_FAILURES = [
  "Authentication required. Use 'authenticate(...)' to sign in.",
  "Error POSTing to endpoint (HTTP 401): invalid_token",
  "Unauthorized",
];

const pkg: PackageConfig = {
  id: "remote",
  name: "Remote",
  transport: "http",
  transportType: "http",
  base_url: "https://mcp.example.test/mcp",
  visibility: "default",
};

function catalogWhoseConnectFailsWith(error: Error): Catalog {
  const registry = {
    getClient: vi.fn().mockRejectedValue(error),
    getPackage: vi.fn().mockReturnValue(pkg),
    setupBlockReason: vi.fn().mockReturnValue(undefined),
    getPackages: vi.fn().mockReturnValue([pkg]),
    healthCheck: vi.fn().mockResolvedValue("error"),
  } as unknown as PackageRegistry;
  return new Catalog(registry);
}

function registryWithHttpPackage(): PackageRegistry {
  const config: SuperMcpConfig = { mcpServers: {} };
  const registry = new PackageRegistry(config);
  (registry as unknown as { packages: PackageConfig[] }).packages = [pkg];
  return registry;
}

afterEach(() => vi.restoreAllMocks());

/** The HTTP client's exit after it clears tokens the provider no longer matches. */
function clearedTokensError(): Error {
  const error = new Error("OAuth tokens are invalid (Client ID mismatch). Tokens have been cleared.");
  error.name = "InvalidTokenError";
  return error;
}

/** Invalid-token failures, whose text need not use any sign-in word. */
const INVALID_TOKEN_FAILURES: Array<[string, () => Error]> = [
  ["the HTTP client's cleared-token exit", clearedTokensError],
  ["an invalid_token answer from the token endpoint", () => new InvalidTokenError("OAuth authorization has expired")],
];

/** What the registry throws to the catalog: the raw failure wrapped in advice. */
function wrappedByRegistry(original: Error): Error {
  const wrapped = new Error(`Failed to connect to MCP package '${pkg.id}'.\n\nOriginal error: ${original.message}`, { cause: original });
  return Object.assign(wrapped, { originalError: original });
}

describe("sign-in needed is decided by one classifier", () => {
  it.each(TRANSIENT_FAILURES_THAT_NAME_OAUTH)("catalog: %s is an error to retry, not sign-in needed", async (message) => {
    const catalog = catalogWhoseConnectFailsWith(new Error(message));
    await catalog.refreshPackage(pkg.id);
    expect(catalog.getPackageStatus(pkg.id)).toBe("error");
  });

  it.each(SIGN_IN_FAILURES)("catalog: %s is sign-in needed", async (message) => {
    const catalog = catalogWhoseConnectFailsWith(new Error(message));
    await catalog.refreshPackage(pkg.id);
    expect(catalog.getPackageStatus(pkg.id)).toBe("auth_required");
  });

  it.each(INVALID_TOKEN_FAILURES)("catalog: %s, as the registry wraps it, is sign-in needed", async (_label, make) => {
    const catalog = catalogWhoseConnectFailsWith(wrappedByRegistry(make()));
    await catalog.refreshPackage(pkg.id);
    expect(catalog.getPackageStatus(pkg.id)).toBe("auth_required");
  });

  it.each(INVALID_TOKEN_FAILURES)("registry connect: %s is sign-in needed", async (_label, make) => {
    vi.spyOn(HttpMcpClient.prototype, "connect").mockRejectedValue(make());
    vi.spyOn(HttpMcpClient.prototype, "close").mockResolvedValue(undefined);
    const outcome = await registryWithHttpPackage().connectForCatalog(pkg.id);
    expect(outcome.kind).toBe("auth_required");
  });

  it("catalog: a wrapped transient failure that names OAuth is an error to retry", async () => {
    const catalog = catalogWhoseConnectFailsWith(wrappedByRegistry(new Error(TRANSIENT_FAILURES_THAT_NAME_OAUTH[0])));
    await catalog.refreshPackage(pkg.id);
    expect(catalog.getPackageStatus(pkg.id)).toBe("error");
  });

  it.each(TRANSIENT_FAILURES_THAT_NAME_OAUTH)("registry connect: %s is a transient failure", async (message) => {
    vi.spyOn(HttpMcpClient.prototype, "connect").mockRejectedValue(new Error(message));
    vi.spyOn(HttpMcpClient.prototype, "close").mockResolvedValue(undefined);
    const registry = registryWithHttpPackage();
    const outcome = await registry.connectForCatalog(pkg.id);
    expect(outcome.kind).toBe("transient_failure");
  });

  it.each(SIGN_IN_FAILURES)("registry connect: %s is sign-in needed", async (message) => {
    vi.spyOn(HttpMcpClient.prototype, "connect").mockRejectedValue(new Error(message));
    vi.spyOn(HttpMcpClient.prototype, "close").mockResolvedValue(undefined);
    const registry = registryWithHttpPackage();
    const outcome = await registry.connectForCatalog(pkg.id);
    expect(outcome.kind).toBe("auth_required");
  });
});
