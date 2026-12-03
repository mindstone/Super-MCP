import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";

import { auth } from "@modelcontextprotocol/sdk/client/auth.js";

import { isAuthLikeError } from "../src/auth/authLikeVocabulary.js";
import { SimpleOAuthProvider } from "../src/auth/providers/simple.js";
import { RefreshOnlyOAuthProvider } from "../src/auth/providers/refreshOnly.js";

vi.mock("../src/logging.js", () => ({
  getLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

// A connector whose sign-in lives on a separate authorization server (its
// protected-resource metadata names it). When that metadata fails for a
// moment, the MCP SDK falls back to the connector's own origin as the
// authorization server, finds the stored tokens stamped with the real one, and
// treats them as absent: the person is asked to sign in again although their
// grant is fine. A failed discovery must be a failure to retry instead.
const MCP_URL = "https://mcp.example.test/mcp";
const MCP_ORIGIN = "https://mcp.example.test/";
const AUTH_SERVER = "https://auth.example.test";
const ENV_KEY = "SUPER_MCP_OAUTH_TOKEN_DIR";

const metadataFor = (issuer: string) => ({
  issuer,
  authorization_endpoint: `${issuer}/authorize`,
  token_endpoint: `${issuer}/token`,
  response_types_supported: ["code"],
});

type ResourceMetadata = "unavailable" | "no_authorization_servers" | "advertised";

function discoveryFetch(resourceMetadata: ResourceMetadata): typeof fetch {
  return vi.fn(async (input: RequestInfo | URL) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    if (url.pathname.includes("oauth-protected-resource")) {
      if (resourceMetadata === "unavailable") return new Response("Service Unavailable", { status: 503 });
      const authorization_servers = resourceMetadata === "advertised" ? [AUTH_SERVER] : [];
      return Response.json({ resource: MCP_URL, authorization_servers });
    }
    if (url.pathname.includes("/.well-known/")) return Response.json(metadataFor(url.origin));
    if (url.pathname === "/token") {
      return Response.json({ access_token: "fictional-new-access", refresh_token: "fictional-new-refresh", token_type: "Bearer", expires_in: 3600 });
    }
    return new Response("Not Found", { status: 404 });
  }) as unknown as typeof fetch;
}

describe("a failed authorization-server discovery is not a lost sign-in", () => {
  let tempDir: string;
  let previousTokenDir: string | undefined;

  beforeEach(async () => {
    previousTokenDir = process.env[ENV_KEY];
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "super-mcp-discovery-fallback-"));
    process.env[ENV_KEY] = tempDir;
  });

  afterEach(async () => {
    if (previousTokenDir === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = previousTokenDir;
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  async function signedInProvider(issuer: string | undefined) {
    const provider = new SimpleOAuthProvider("fictional-tasks", 5173, { clientId: "fictional-client" });
    await provider.initialize();
    await provider.saveTokens({
      access_token: "fictional-old-access",
      refresh_token: "fictional-old-refresh",
      token_type: "Bearer",
      expires_in: 0,
      ...(issuer ? { issuer } : {}),
    });
    const refreshOnly = new RefreshOnlyOAuthProvider(provider);
    const redirect = vi.spyOn(refreshOnly, "redirectToAuthorization");
    return { provider, refreshOnly, redirect };
  }

  it.each<ResourceMetadata>(["unavailable", "no_authorization_servers"])(
    "retries, keeping the tokens, when resource metadata is %s",
    async (resourceMetadata) => {
      const { provider, refreshOnly, redirect } = await signedInProvider(AUTH_SERVER);

      const error = await auth(refreshOnly, { serverUrl: MCP_URL, fetchFn: discoveryFetch(resourceMetadata) }).catch(e => e);

      expect(error).toBeInstanceOf(Error);
      expect(isAuthLikeError(error)).toBe(false);
      expect(redirect).not.toHaveBeenCalled();
      expect(await provider.tokens()).toMatchObject({ refresh_token: "fictional-old-refresh" });
    },
  );

  it("refreshes normally when the authorization server is advertised", async () => {
    const { provider, refreshOnly, redirect } = await signedInProvider(AUTH_SERVER);
    expect(await auth(refreshOnly, { serverUrl: MCP_URL, fetchFn: discoveryFetch("advertised") })).toBe("AUTHORIZED");
    expect(redirect).not.toHaveBeenCalled();
    expect(await provider.tokens()).toMatchObject({ refresh_token: "fictional-new-refresh" });
  });

  it("leaves tokens saved before issuer stamps to the SDK, which accepts them anywhere", async () => {
    const { provider, refreshOnly, redirect } = await signedInProvider(undefined);
    expect(await auth(refreshOnly, { serverUrl: MCP_URL, fetchFn: discoveryFetch("unavailable") })).toBe("AUTHORIZED");
    expect(redirect).not.toHaveBeenCalled();
    expect(await provider.tokens()).toMatchObject({ refresh_token: "fictional-new-refresh" });
  });

  it("refreshes normally when the connector's own origin is its authorization server", async () => {
    // Spelled without the trailing slash, as an advertised issuer often is.
    const { provider, refreshOnly } = await signedInProvider(MCP_ORIGIN.slice(0, -1));
    expect(await auth(refreshOnly, { serverUrl: MCP_URL, fetchFn: discoveryFetch("unavailable") })).toBe("AUTHORIZED");
    expect(await provider.tokens()).toMatchObject({ refresh_token: "fictional-new-refresh" });
  });
});
