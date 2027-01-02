import { expandReadInputs, getReadInputs } from '../fileReadInputs.js';
import { assertDispatchActive, authorizeReads, childCallContext, CONNECTOR_STARTED_META, DECLARED_FORWARDING, hasReadAuthority, matchesFileVersion, connectorRefused, relayToolProgress, standaloneDispatch, type ChildToolCallContext, type ToolDispatchContext } from '../fileReadProtocol.js';
import { effectiveInputBases } from '../fileReadPreflight.js';
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { DEFAULT_REQUEST_TIMEOUT_MSEC } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { StreamableHTTPClientTransport, StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpError, ErrorCode, isJSONRPCRequest } from "@modelcontextprotocol/sdk/types.js";
import { PackageHomeRefusedError } from "../dispatchErrors.js";
import { ADMISSION_HEADER, HOME_MARKER_GUARD, HOME_MARKER_KEY, isRegistryClosedMarker, NOT_ADMITTED_V1, readNotAdmitted } from "../homeAdmission.js";
import type { McpClient, PackageConfig, PackageHome } from "../types.js";
import { getToolTimeout } from "../types.js";
import { getMcpClientInfo } from "../clientIdentity.js";
import { collectForwardedFiles, forwardedFilesTooLargeMessage, getWorkspacePath, hasAbsoluteForwardingInput } from "../forwardedFiles.js";
import { getLogger } from "../logging.js";
import { installReturnedFiles, returnedFileFailure, stripReturnedFiles } from "../returnedFiles.js";
import { failDroppedAnswers } from "./failDroppedAnswers.js";

function isSingleToolCall(init?: RequestInit): boolean {
  if (init?.method !== "POST" || typeof init.body !== "string") return false;
  try {
    const message: unknown = JSON.parse(init.body);
    return isJSONRPCRequest(message) && message.method === "tools/call";
  } catch { return false; }
}

/**
 * Turn the cloud's refusal of a tool call into `PackageHomeRefusedError`, thrown to that call only. It counts only as
 * the answer to the SDK's own POST to `url`: the SDK sends that to the transport's URL object, and a redirect it
 * follows to a new URL object, even one back to the same address, so a refusal after any hop is not honoured.
 */
function failRefusedCalls(baseFetch: typeof fetch, url: URL, connectorName: string, onRedirect: () => void): typeof fetch {
  return async (input, init) => {
    const response = await baseFetch(input, init);
    const redirected = input !== url || response.redirected;
    if (redirected) onRedirect();
    if (redirected || response.status !== 503 ||
        response.headers.get(ADMISSION_HEADER) !== NOT_ADMITTED_V1 || !isSingleToolCall(init)) return response;
    const body: unknown = await response.clone().json().catch(() => undefined);
    const reason = readNotAdmitted(body);
    if (!reason) return response;
    await response.body?.cancel().catch(() => undefined);
    throw new PackageHomeRefusedError(reason, connectorName);
  };
}

/**
 * The cloud router's own "registry closed" refusal of this one call, which the cloud marks in the error's data. It is
 * proof only from an endpoint that declared it guards the marker, and only if this client has never followed a
 * redirect: an older cloud passes a connector's marker on, and a later hop says nothing of what the first did.
 */
function refusedByClosedRegistry(error: unknown, connectorName: string, trusted: boolean): unknown {
  return trusted && error instanceof McpError && error.data !== null && typeof error.data === "object" &&
    isRegistryClosedMarker((error.data as Record<string, unknown>)[HOME_MARKER_KEY])
    ? new PackageHomeRefusedError("registry_closed", connectorName)
    : error;
}

/**
 * Why a package's cloud home failed a call, as a closed value. `unreachable`: the
 * home could not be reached, so the connector is paused (FOX-11451). The router's
 * tools/call catch forwards it to the host as `data.home_failure`.
 */
export type HomeFailure = "unreachable";
const HOME_FAILURE = Symbol("superMcp.homeFailure");

/** The home failure `unreachableError` marked on this error, if any. */
export function homeFailureOf(error: unknown): HomeFailure | undefined {
  if (!(error instanceof Error)) return undefined;
  return (error as Error & { [HOME_FAILURE]?: unknown })[HOME_FAILURE] === "unreachable" ? "unreachable" : undefined;
}

export class PackageHomeClient implements McpClient {
  private client = new Client(getMcpClientInfo());
  private transport: StreamableHTTPClientTransport;
  private connected = false;
  private redirected = false;

  constructor(private config: PackageConfig, home: PackageHome) {
    const url = new URL(home.url);
    this.transport = new StreamableHTTPClientTransport(url, {
      requestInit: { headers: home.headers },
      fetch: failRefusedCalls(failDroppedAnswers((input, init) => fetch(input, init), (request) => getLogger().warn("Answer stream ended before the answer", { package_id: this.config.id, method: request.method, tool_name: request.params?.name })), url, config.name, () => { this.redirected = true; }),
    });
    this.client.onclose = () => { this.connected = false; };
  }

  private async request<T>(run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      // Only this call was refused; the connection and any other call on it carry on.
      if (error instanceof PackageHomeRefusedError) throw error;
      if (error instanceof StreamableHTTPError && error.code === 413) throw new Error(`Rebel couldn't send that to ${this.config.name}, so nothing was sent. An update may be finishing, which needs nothing from you; try again in a few minutes.`, { cause: error });
      if (error instanceof StreamableHTTPError && (error.code === 401 || error.code === 404)) {
        this.connected = false;
        if (error.code === 401) throw new Error("Rebel couldn't reach your cloud with its current sign-in. It'll retry automatically.", { cause: error });
        throw error;
      }
      const failures = new Set<unknown>();
      let cause: unknown = error;
      while (cause && typeof cause === "object" && !failures.has(cause)) {
        failures.add(cause);
        const detail = cause as { code?: unknown; cause?: unknown };
        if ((cause instanceof StreamableHTTPError && cause.code !== undefined && [502, 503, 504].includes(cause.code)) ||
            (cause instanceof McpError && cause.code === ErrorCode.RequestTimeout &&
              cause.data !== null && typeof cause.data === "object" &&
              "timeout" in cause.data && typeof cause.data.timeout === "number") ||
            (typeof detail.code === "string" && /^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_.*)$/.test(detail.code))) {
          this.connected = false;
          throw this.unreachableError(error);
        }
        cause = detail.cause;
      }
      throw error;
    }
  }

  unreachableError(cause: unknown): Error {
    const error = new Error(`Your cloud isn't reachable, so ${this.config.name} is paused for now. An action that was in progress may already have happened; check its outcome before trying again.`, { cause });
    // No `code`, so the router's advice and wording stay as they are; only the marker is added.
    return Object.defineProperty(error, HOME_FAILURE, { value: "unreachable" satisfies HomeFailure, enumerable: false });
  }

  async connect(): Promise<void> {
    await this.request(() => this.client.connect(this.transport, { timeout: 30_000 }));
    this.connected = true;
  }
  private toolMetadata = new Map<string, Record<string, unknown> | undefined>();
  async listTools(waiting?: ChildToolCallContext) {
    return this.request(async () => {
      // A call that needs the tool's details first hears from the home if this listing waits there.
      const tools = (waiting?.onprogress
        ? await relayToolProgress(waiting, DEFAULT_REQUEST_TIMEOUT_MSEC, options => this.client.listTools(undefined, options), this.client.transport)
        : await this.client.listTools()).tools;
      this.toolMetadata = new Map(tools.map(tool => [tool.name, tool._meta]));
      return tools;
    });
  }
  async callTool(name: string, args: unknown, context: ChildToolCallContext = { readMode: "unnegotiated" }) {
    return this.callToolFromOrigin(name, args, { kind: 'standalone', signal: context.signal, metadata: context.metadata, onprogress: context.onprogress, connectorDispatch: context.connectorDispatch });
  }
  async callToolFromOrigin(name: string, args: unknown, context: ToolDispatchContext = standaloneDispatch) {
    assertDispatchActive(context);
    const timeout = getToolTimeout(this.config);
    const exact = matchesFileVersion(this.client.getServerCapabilities()?.experimental?.[DECLARED_FORWARDING]);
    if (exact && !this.toolMetadata.has(name) && hasAbsoluteForwardingInput(args)) await this.listTools(childCallContext(context));
    const declaration = exact ? getReadInputs(this.toolMetadata.get(name)) : undefined;
    const operands = declaration ? await expandReadInputs(args, declaration, effectiveInputBases(this.config)) : undefined;
    const { files, bytes, tooLarge } = await collectForwardedFiles(args, getWorkspacePath(), {
      operands, signal: context.signal,
      ...(hasReadAuthority(context) ? { authorize: batch => authorizeReads(batch, context, timeout) } : {}),
    });
    if (files.length || tooLarge) getLogger().info("Forwarded connector files", {
      package_id: this.config.id, tool_id: name, files: files.length + (tooLarge ? 1 : 0), bytes, outcome: tooLarge ? "too_large" : "attached",
    });
    if (tooLarge) return { isError: true, content: [{ type: "text" as const, text: forwardedFilesTooLargeMessage(bytes, this.config.name) }] };
    assertDispatchActive(context);
    // No replay after dispatch, even if the response is lost.
    const result = await this.request(() => relayToolProgress(context, timeout, options => {
      const tellsStart = context.connectorDispatch !== undefined && this.client.getServerCapabilities()?.experimental?.[CONNECTOR_STARTED_META] !== undefined;
      if (context.connectorDispatch) {
        context.connectorDispatch.startsRemotely = tellsStart;
        context.connectorDispatch.started = true;
      }
      return this.client.callTool({ name, arguments: args as Record<string, unknown>,
        _meta: { "rebel/returnFiles": { version: 1 }, ...(tellsStart ? { [CONNECTOR_STARTED_META]: { version: 1 } } : {}), ...(files.length ? { "rebel/forwardedFiles": files } : {}) },
      }, undefined, {
        // Stop reaches the home, so a call still queued there is never sent.
        timeout, ...options,
      }).catch((error: unknown) => {
        const guard = this.client.getServerCapabilities()?.experimental?.[HOME_MARKER_GUARD];
        throw refusedByClosedRegistry(error, this.config.name, !this.redirected && matchesFileVersion(guard));
      });
    }, this.client.transport));
    // Delivery failures describe an already-finished action; never enter request/replay logic.
    if (context.connectorDispatch) context.connectorDispatch.refused = connectorRefused(result);
    const clean = stripReturnedFiles(result);
    try { return await installReturnedFiles(result, getWorkspacePath(), context.signal); }
    catch (error) {
      getLogger().warn("Returned file installation failed", { code: (error as NodeJS.ErrnoException).code });
      return returnedFileFailure(clean);
    }
  }
  async listResources() {
    return this.request(() => this.client.listResources());
  }
  async readResource(uri: string) {
    return this.request(() => this.client.readResource({ uri }));
  }
  async healthCheck(): Promise<"ok" | "error"> {
    return this.connected ? "ok" : "error";
  }
  async close(): Promise<void> {
    await this.client.close();
    this.connected = false;
  }
}
