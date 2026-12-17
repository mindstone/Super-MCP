import type { ToolDispatchContext } from '../fileReadProtocol.js';
import { setupIncompleteMessage } from "../utils/setupIncompleteMessage.js";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { finished } from "node:stream/promises";
import { Catalog } from "../catalog.js";
import { oauthErrorLogText } from "../auth/oauthErrorLogging.js";
import { getLogger } from "../logging.js";
import { PackageRegistry } from "../registry.js";
import { describePackageNotFound } from "../utils/packageResolution.js";
import { getSecurityPolicy } from "../security.js";
import { safetyBlock, safetyBlockMessage } from "../safetyDisabledTools.js";
import { BulkExportInput, BulkExportOutput } from "../types.js";
import { resolveToolResultPayload, type ToolResultPayload } from "../utils/toolResultPayload.js";
import {
  coerceStringifiedJson,
  coerceStringifiedNumber,
  isMissingPackageId,
  packageIdRequiredMessage,
  PACKAGE_DISCOVERY_HINT,
} from "../utils/normalizeInput.js";

const logger = getLogger();

const BULK_EXPORT_MAX_RETRIES = 3;
const BULK_EXPORT_RETRY_BASE_MS = 1_000;
// No overall time limit and no page-size limit. The export is bounded by
// max_pages (a loop bound), each page call's own timeout, and the caller's
// cancel signal; a page's output is already in memory when it arrives, and
// rows stream to the output file, so a byte cap on it would bound nothing.
const BULK_EXPORT_ABORTED_MESSAGE = "Bulk export was cancelled.";
const BULK_EXPORT_ERROR_DIAGNOSTIC_CHARS = 500;
const BULK_EXPORT_ERROR_TRUNCATED_SUFFIX = "…[truncated]";

const TRUSTABLE_READ_ONLY_VERBS = [
  "list",
  "get",
  "search",
  "read",
  "fetch",
  "describe",
  "show",
  "check",
  "view",
  "inspect",
  "lookup",
  "find",
  "count",
  "query",
  "history",
  "preview",
  "load",
] as const;

const SIDE_EFFECT_VERBS = [
  "send",
  "post",
  "create",
  "delete",
  "remove",
  "update",
  "modify",
  "edit",
  "add",
  "submit",
  "publish",
  "archive",
  "move",
  "copy",
  "transfer",
  "execute",
  "run",
  "trigger",
  "start",
  "stop",
  "cancel",
  "approve",
  "reject",
  "assign",
  "unassign",
  "replace",
  "manage",
  "mark",
  "set",
  "enable",
  "disable",
  "clear",
  "flush",
  "import",
  "sync",
  "revoke",
  "grant",
] as const;

const SELF_RECURSION_TOOL_IDS = new Set([
  "use_tool",
  "bulk_export",
  "list_tool_packages",
  "list_tools",
  "get_tool_details",
  "get_help",
  "health_check",
  "health_check_all",
  "authenticate",
  "restart_package",
  "search_tools",
  "record_tool_note",
]);

const readOnlyPatterns = TRUSTABLE_READ_ONLY_VERBS.map(
  (verb) => new RegExp(`(?:^|_)${verb}(?:_|$)`),
);

const sideEffectPatterns = SIDE_EFFECT_VERBS.map(
  (verb) => new RegExp(`(?:^|_)${verb}(?:_|$)`),
);

interface ParsedBulkExportInput {
  packageId: string;
  toolId: string;
  args: Record<string, unknown>;
  outputFile: string;
  ifExists: "error" | "overwrite";
  itemsPath?: string;
  maxPages?: number;
  pagination?: { tokenField: string; inputParam: string };
}

type ToolExecutionResult =
  | { output: string; isError: true }
  | { output: string; isError: false; payload: ToolResultPayload | null };

interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  openWorldHint?: boolean;
}

interface RunBulkExportParams {
  toolName: string;
  args: Record<string, unknown>;
  absoluteOutputFile: string;
  absoluteTempFile: string;
  relativeOutputFile: string;
  ifExists: "error" | "overwrite";
  itemsPath?: string;
  maxPages?: number;
  signal: AbortSignal;
  pagination?: { tokenField: string; inputParam: string };
  executeTool: (name: string, input: unknown) => Promise<ToolExecutionResult>;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);

const toErrorMessage = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

function truncateErrorDiagnostic(message: string): string {
  if (message.length <= BULK_EXPORT_ERROR_DIAGNOSTIC_CHARS) {
    return message;
  }

  return `${message.slice(0, BULK_EXPORT_ERROR_DIAGNOSTIC_CHARS)}${BULK_EXPORT_ERROR_TRUNCATED_SUFFIX}`;
}

function pushError(errors: string[], message: string): void {
  errors.push(truncateErrorDiagnostic(message));
}

function errorResponse(message: string): { content: Array<{ type: "text"; text: string }>; isError: true } {
  return {
    content: [{ type: "text", text: `Error: ${message}` }],
    isError: true,
  };
}

function successResponse(output: BulkExportOutput): { content: Array<{ type: "text"; text: string }>; isError: false } {
  return {
    content: [{ type: "text", text: JSON.stringify(output, null, 2) }],
    isError: false,
  };
}

function normalizeToSnakeCase(id: string): string {
  return id
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1_$2")
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .replace(/-/g, "_")
    .toLowerCase();
}

function isDeterministicallyReadOnly(toolId: string): boolean {
  const normalized = normalizeToSnakeCase(toolId);
  const hasReadOnlyVerb = readOnlyPatterns.some((pattern) => pattern.test(normalized));
  if (!hasReadOnlyVerb) return false;
  const hasSideEffectVerb = sideEffectPatterns.some((pattern) => pattern.test(normalized));
  return !hasSideEffectVerb;
}

function validateReadOnlyFromAnnotations(toolId: string, annotations: ToolAnnotations | undefined): string | null | undefined {
  if (
    annotations === undefined ||
    (
      annotations.readOnlyHint === undefined &&
      annotations.destructiveHint === undefined &&
      annotations.openWorldHint === undefined
    )
  ) {
    return undefined;
  }

  if (annotations.destructiveHint === true) {
    return `bulk_export only supports read-only tools. '${toolId}' is annotated as destructive.`;
  }
  if (annotations.readOnlyHint === false) {
    return `bulk_export only supports read-only tools. '${toolId}' is not annotated as read-only.`;
  }
  if (annotations.readOnlyHint === true) {
    return null;
  }

  return `bulk_export only supports tools with explicit read-only annotations. '${toolId}' has annotations but no readOnlyHint.`;
}

function validateReadOnlyTool(
  packageId: string,
  toolId: string,
  catalog: Catalog,
): string | null {
  const catalogWithGetTool = catalog as Catalog & {
    getTool?: (packageId: string, toolId: string) => { tool?: { annotations?: ToolAnnotations } } | undefined;
  };
  const cachedTool = typeof catalogWithGetTool.getTool === "function"
    ? catalogWithGetTool.getTool(packageId, toolId)
    : undefined;
  const annotationDecision = validateReadOnlyFromAnnotations(toolId, cachedTool?.tool?.annotations);
  if (annotationDecision !== undefined) {
    return annotationDecision;
  }

  if (!isDeterministicallyReadOnly(toolId)) {
    return `bulk_export only supports deterministically read-only tools. '${toolId}' appears to modify state.`;
  }

  return null;
}

function getByPath(obj: unknown, dotPath: string): unknown {
  let current = obj;
  for (const key of dotPath.split(".")) {
    if (current == null || typeof current !== "object") {
      return undefined;
    }
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

function parseNamespacedTool(packageId: string | undefined, toolId: string): { packageId: string; toolId: string } {
  if (toolId.includes("__") && !packageId) {
    const parts = toolId.split("__");
    if (parts.length >= 2) {
      return {
        packageId: parts[0],
        toolId: parts.slice(1).join("__"),
      };
    }
  }

  if (packageId && toolId.startsWith(`${packageId}__`)) {
    return {
      packageId,
      toolId: toolId.substring(packageId.length + 2),
    };
  }

  if (typeof packageId !== "string" || isMissingPackageId(packageId)) {
    // Shared validation (residue-chunk9 item 3, origin 260811#R4): catches the
    // stringified "undefined"/"null" shapes the old falsy check missed, and
    // points the caller at the discovery tool instead of a bare "required".
    throw new Error(
      `${packageIdRequiredMessage("bulk_export", packageId)} ` +
        `Alternatively, pass a namespaced tool_id like 'Package__tool_name'.`,
    );
  }

  return { packageId, toolId };
}

function parseInput(input: BulkExportInput): ParsedBulkExportInput {
  const normalizedArgs = coerceStringifiedJson<Record<string, unknown>>(input.args, "object", {
    handler: "bulk_export",
    field: "args",
    package_id: typeof input.package_id === "string" ? input.package_id : undefined,
    tool_id: typeof input.tool_id === "string" ? input.tool_id : undefined,
  });
  const normalizedPagination = coerceStringifiedJson<Record<string, unknown>>(input.pagination, "object", {
    handler: "bulk_export",
    field: "pagination",
    package_id: typeof input.package_id === "string" ? input.package_id : undefined,
    tool_id: typeof input.tool_id === "string" ? input.tool_id : undefined,
  });
  const normalizedMaxPages = coerceStringifiedNumber(input.max_pages, {
    handler: "bulk_export",
    field: "max_pages",
  });

  const rawPackageId = typeof input.package_id === "string" && input.package_id.trim().length > 0
    ? input.package_id.trim()
    : undefined;
  const rawToolId = typeof input.tool_id === "string" ? input.tool_id.trim() : "";
  const outputFile = typeof input.output_file === "string" ? input.output_file.trim() : "";
  const ifExists = input.if_exists ?? "error";
  const itemsPath = typeof input.items_path === "string" && input.items_path.trim().length > 0
    ? input.items_path.trim()
    : undefined;

  if (!rawToolId) {
    throw new Error("tool_id is required and must be a string.");
  }
  if (!isRecord(normalizedArgs)) {
    throw new Error("args is required and must be an object.");
  }
  if (!outputFile) {
    throw new Error("output_file is required and must be a relative file path.");
  }
  if (input.items_path !== undefined && itemsPath === undefined) {
    throw new Error("items_path must be a non-empty string when provided.");
  }
  if (ifExists !== "error" && ifExists !== "overwrite") {
    throw new Error("if_exists must be either 'error' or 'overwrite'.");
  }
  if (normalizedMaxPages !== undefined && typeof normalizedMaxPages !== "number") {
    throw new Error("max_pages must be a number when provided.");
  }

  const { packageId, toolId } = parseNamespacedTool(rawPackageId, rawToolId);
  const normalizedToolId = normalizeToSnakeCase(toolId);

  if (SELF_RECURSION_TOOL_IDS.has(normalizedToolId)) {
    throw new Error(`bulk_export cannot call SuperMCP tool '${toolId}'. Choose a downstream package tool instead.`);
  }

  if (normalizedPagination !== undefined && !isRecord(normalizedPagination)) {
    throw new Error("pagination must be an object when provided.");
  }

  let pagination: ParsedBulkExportInput["pagination"];
  if (normalizedPagination) {
    const tokenField = normalizedPagination.token_field;
    const inputParam = normalizedPagination.input_param;
    if (typeof tokenField !== "string" || tokenField.trim().length === 0) {
      throw new Error("pagination.token_field is required and must be a non-empty string.");
    }
    if (typeof inputParam !== "string" || inputParam.trim().length === 0) {
      throw new Error("pagination.input_param is required and must be a non-empty string.");
    }
    pagination = {
      tokenField: tokenField.trim(),
      inputParam: inputParam.trim(),
    };
  }

  return {
    packageId,
    toolId,
    args: { ...normalizedArgs },
    outputFile,
    ifExists,
    itemsPath,
    maxPages: typeof normalizedMaxPages === "number" ? normalizedMaxPages : undefined,
    pagination,
  };
}

function isPathWithinRealRoot(candidatePath: string, rootPath: string): boolean {
  const relative = path.relative(rootPath, candidatePath);
  return relative === "" || relative === "." || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

async function ensureDirectoryWithinRealRoot(
  targetDir: string,
  exportRoot: string,
  realExportRoot: string,
): Promise<string> {
  const relativeFromExportRoot = path.relative(exportRoot, targetDir);
  if (relativeFromExportRoot === "" || relativeFromExportRoot === ".") {
    return realExportRoot;
  }

  let current = exportRoot;
  let realCurrent = realExportRoot;
  for (const part of relativeFromExportRoot.split(path.sep).filter(Boolean)) {
    current = path.join(current, part);
    try {
      const stats = await fs.lstat(current);
      if (!stats.isDirectory() && !stats.isSymbolicLink()) {
        throw new Error("output_file parent path must contain only directories.");
      }
    } catch (error) {
      const code = isRecord(error) ? error.code : undefined;
      if (code !== "ENOENT") {
        throw error;
      }
      try {
        await fs.mkdir(current);
      } catch (mkdirError) {
        // A parallel export may have made the same folder since the check above.
        if (!isRecord(mkdirError) || mkdirError.code !== "EEXIST") {
          throw mkdirError;
        }
        const raced = await fs.lstat(current);
        if (!raced.isDirectory() && !raced.isSymbolicLink()) {
          throw new Error("output_file parent path must contain only directories.");
        }
      }
    }

    realCurrent = await fs.realpath(current);
    if (!isPathWithinRealRoot(realCurrent, realExportRoot)) {
      throw new Error("output_file parent directory must stay within .rebel/exports.");
    }
  }

  return realCurrent;
}

async function resolveOutputPath(outputFile: string): Promise<{ absolutePath: string; absoluteTempFile: string; relativePath: string }> {
  const workspacePath = process.env.REBEL_WORKSPACE_PATH?.trim();
  if (!workspacePath) {
    throw new Error("REBEL_WORKSPACE_PATH is not set.");
  }

  let workspaceStats: Awaited<ReturnType<typeof fs.stat>>;
  try {
    workspaceStats = await fs.stat(workspacePath);
  } catch {
    throw new Error(`REBEL_WORKSPACE_PATH does not exist: ${workspacePath}`);
  }

  if (!workspaceStats.isDirectory()) {
    throw new Error(`REBEL_WORKSPACE_PATH is not a directory: ${workspacePath}`);
  }

  const realWorkspacePath = await fs.realpath(workspacePath);

  if (path.isAbsolute(outputFile) || path.win32.isAbsolute(outputFile)) {
    throw new Error("output_file must be a relative path under .rebel/exports.");
  }
  if (outputFile.split(/[\\/]+/).includes("..")) {
    throw new Error("output_file must stay within .rebel/exports.");
  }

  const exportRoot = path.resolve(workspacePath, ".rebel", "exports");
  const lexicalAbsolutePath = path.resolve(exportRoot, outputFile);
  const relativeFromRoot = path.relative(exportRoot, lexicalAbsolutePath);

  if (
    relativeFromRoot === "" ||
    relativeFromRoot === "." ||
    relativeFromRoot.startsWith("..") ||
    path.isAbsolute(relativeFromRoot)
  ) {
    throw new Error("output_file must stay within .rebel/exports.");
  }

  await fs.mkdir(exportRoot, { recursive: true });
  const realExportRoot = await fs.realpath(exportRoot);

  if (!isPathWithinRealRoot(realExportRoot, realWorkspacePath)) {
    throw new Error(".rebel/exports must stay within REBEL_WORKSPACE_PATH.");
  }

  const realOutputDir = await ensureDirectoryWithinRealRoot(path.dirname(lexicalAbsolutePath), exportRoot, realExportRoot);
  const absolutePath = path.join(realOutputDir, path.basename(lexicalAbsolutePath));

  const relativePath = path.posix.join(
    ".rebel",
    "exports",
    ...relativeFromRoot.split(path.sep).filter(Boolean),
  );
  const tempSuffix = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  // Not derived from the file name, so a name near the 255-byte limit still exports (FOX-11742).
  const absoluteTempFile = path.join(realOutputDir, `.bulk-export-${tempSuffix}.tmp`);

  return { absolutePath, absoluteTempFile, relativePath };
}

function extractMcpResult(toolResult: unknown): ToolExecutionResult {
  const isError = isRecord(toolResult) && toolResult.isError === true;

  if (!isRecord(toolResult) || !Array.isArray(toolResult.content)) {
    return {
      output: typeof toolResult === "string" ? toolResult : JSON.stringify(toolResult) ?? "",
      isError: true,
    };
  }

  const text = toolResult.content
    .filter((block): block is { type: string; text: string } => isRecord(block) && block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("");

  if (isError) {
    return { output: text.length > 0 ? text : JSON.stringify(toolResult.content), isError: true };
  }

  const payload = resolveToolResultPayload(toolResult, text);
  return {
    output: payload?.serialized ?? (text.length > 0
      ? "Tool output is not JSON and has no object structuredContent. Try adding returnJson: true to args."
      : "Tool result has no text or object structuredContent."),
    isError: false,
    payload,
  };
}

async function waitWithAbort(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return;
  }

  await new Promise<void>((resolve) => {
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);

    const onAbort = () => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", onAbort);
      resolve();
    };

    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function waitForDrainOrAbort(stream: NodeJS.WritableStream, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return;
  }

  // Remove every listener once one fires: a listener left on the stream or the
  // signal for each row would pile up for the length of the export.
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      stream.removeListener("drain", onDrain);
      stream.removeListener("error", onError);
      signal.removeEventListener("abort", onAbort);
    };
    const onDrain = () => { cleanup(); resolve(); };
    const onAbort = () => { cleanup(); resolve(); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    stream.once("drain", onDrain);
    stream.once("error", onError);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function getAbortMessage(signal: AbortSignal): string {
  const reason = signal.reason;
  return typeof reason === "string"
    ? reason
    : reason instanceof Error
      ? reason.message
      : BULK_EXPORT_ABORTED_MESSAGE;
}

async function runBulkExport(params: RunBulkExportParams): Promise<BulkExportOutput> {
  const maxPages = Math.max(1, Math.min(params.maxPages ?? 100, 500));
  if (params.ifExists === "error") {
    try {
      await fs.access(params.absoluteOutputFile);
      return {
        status: "failed",
        pages: 0,
        lines: 0,
        bytes: 0,
        output_file: params.relativeOutputFile,
        errors: [truncateErrorDiagnostic(`Output file already exists: ${params.relativeOutputFile}`)],
      };
    } catch (error) {
      const code = isRecord(error) ? error.code : undefined;
      if (code !== "ENOENT") {
        throw error;
      }
    }
  }

  const stream = createWriteStream(params.absoluteTempFile, { flags: "wx" });
  let streamError: Error | undefined;
  let outputPersisted = false;

  stream.on("error", (error) => {
    streamError = error;
  });

  let page = 0;
  let lines = 0;
  let bytes = 0;
  let currentArgs: Record<string, unknown> = { ...params.args };
  const errors: string[] = [];
  let completedNaturally = false;
  let loopError: unknown;

  try {
    while (page < maxPages) {
      if (params.signal.aborted) {
        pushError(errors, getAbortMessage(params.signal));
        break;
      }
      if (streamError) {
        break;
      }

      let result: ToolExecutionResult | undefined;

      for (let attempt = 0; attempt <= BULK_EXPORT_MAX_RETRIES; attempt++) {
        if (params.signal.aborted) {
          break;
        }

        result = await params.executeTool(params.toolName, currentArgs);
        if (!result.isError) {
          break;
        }

        if (attempt < BULK_EXPORT_MAX_RETRIES) {
          const delay = BULK_EXPORT_RETRY_BASE_MS * Math.pow(2, attempt);
          await waitWithAbort(delay, params.signal);
        } else {
          pushError(errors, `Page ${page + 1}: ${result.output}`);
        }
      }

      if (params.signal.aborted) {
        const abortMessage = getAbortMessage(params.signal);
        if (!errors.includes(abortMessage)) {
          pushError(errors, abortMessage);
        }
        break;
      }

      if (!result || result.isError) {
        break;
      }

      if (!result.payload) {
        pushError(errors, `Page ${page + 1}: ${result.output}`);
        break;
      }

      const parsed = result.payload.data;

      let items: unknown[];
      if (params.itemsPath) {
        const extracted = getByPath(parsed, params.itemsPath);
        if (page === 0 && extracted === undefined) {
          const keys = isRecord(parsed) ? Object.keys(parsed).join(", ") : "none";
          pushError(errors, `No items at path '${params.itemsPath}'. Available keys: ${keys}`);
          break;
        }
        items = Array.isArray(extracted) ? extracted : extracted != null ? [extracted] : [];
      } else {
        items = [parsed];
      }

      let cancelledMidPage = false;
      for (const item of items) {
        if (streamError) {
          break;
        }
        // Stop writing as soon as the caller cancels: the rest of the page
        // would otherwise pile up in the stream's buffer, and a cancelled
        // export must not be reported as complete.
        if (params.signal.aborted) {
          cancelledMidPage = true;
          break;
        }

        const line = `${JSON.stringify(item)}\n`;
        const canContinue = stream.write(line);
        if (!canContinue && !streamError) {
          await waitForDrainOrAbort(stream, params.signal);
        }
        if (streamError) {
          break;
        }

        lines++;
        bytes += Buffer.byteLength(line);
      }

      if (cancelledMidPage || params.signal.aborted) {
        const abortMessage = getAbortMessage(params.signal);
        if (!errors.includes(abortMessage)) {
          pushError(errors, abortMessage);
        }
        break;
      }

      page++;

      // A tool that could fetch only part of a page (for example, rate-limited
      // part way through its own page walk) marks its answer incomplete. The
      // rows it did return are kept, but the export must not read as complete.
      const incomplete = incompleteMarker(parsed);
      if (incomplete) {
        const note = incomplete.note ? ` ${incomplete.note}` : "";
        pushError(errors, `Page ${page}: the tool returned only part of this page's results.${note}`);
        break;
      }

      if (!params.pagination) {
        completedNaturally = true;
        break;
      }

      const nextToken = getByPath(parsed, params.pagination.tokenField);
      if (!nextToken) {
        completedNaturally = true;
        break;
      }

      if (page >= maxPages) {
        pushError(errors, `Reached max_pages (${maxPages}) before pagination completed; increase max_pages or narrow the query.`);
        break;
      }

      currentArgs = {
        ...currentArgs,
        [params.pagination.inputParam]: nextToken,
      };
    }
  } catch (error) {
    loopError = error;
  } finally {
    stream.end();
    try {
      await finished(stream);
    } catch {
      // Stream error is tracked via streamError.
    }
  }

  if (loopError) {
    await fs.rm(params.absoluteTempFile, { force: true });
    throw loopError;
  }

  if (streamError) {
    pushError(errors, `Stream error: ${streamError.message}`);
  }

  const status: BulkExportOutput["status"] =
    errors.length === 0 && completedNaturally ? "complete" : lines > 0 ? "partial" : "failed";

  if (!streamError && !(status === "failed" && lines === 0)) {
    try {
      if (params.ifExists === "error") {
        try {
          await fs.link(params.absoluteTempFile, params.absoluteOutputFile);
          outputPersisted = true;
          await fs.rm(params.absoluteTempFile, { force: true });
        } catch (error) {
          const code = isRecord(error) ? error.code : undefined;
          await fs.rm(params.absoluteTempFile, { force: true });
          if (code === "EEXIST") {
            return {
              status: "failed",
              pages: 0,
              lines: 0,
              bytes: 0,
              output_file: params.relativeOutputFile,
              errors: [truncateErrorDiagnostic(`Output file already exists: ${params.relativeOutputFile}`)],
            };
          }
          throw error;
        }
      } else {
        await fs.rename(params.absoluteTempFile, params.absoluteOutputFile);
        outputPersisted = true;
      }
    } catch (error) {
      if (!outputPersisted) {
        await fs.rm(params.absoluteTempFile, { force: true });
      }
      throw error;
    }
  }

  if (!outputPersisted) {
    await fs.rm(params.absoluteTempFile, { force: true });
  }

  return {
    status,
    pages: page,
    lines,
    bytes,
    output_file: params.relativeOutputFile,
    ...(errors.length > 0 ? { errors } : {}),
  };
}

function validateSecurityPolicy(packageId: string, toolId: string, args: Record<string, unknown>, registry: PackageRegistry): string | null {
  const securityPolicy = getSecurityPolicy();
  const blockCheck = securityPolicy.isToolBlocked(packageId, toolId);
  if (blockCheck.blocked) {
    return blockCheck.reason || `Tool '${packageId}__${toolId}' is blocked by security policy.`;
  }

  const packageConfig = registry.getPackage(packageId);
  if (!packageConfig) {
    // bulk_export returns error responses rather than throwing coded JSON-RPC
    // errors, so no server-level advice gets appended here — the discovery hint
    // must be in the message itself (residue-chunk9 item 3).
    return `${describePackageNotFound(registry, packageId).message}. ${PACKAGE_DISCOVERY_HINT}`;
  }

  const block = safetyBlock(packageConfig, toolId, args);
  if (block !== undefined) {
    return safetyBlockMessage(packageId, toolId, block);
  }

  if (securityPolicy.isAdminDisabled(packageConfig.catalogId, toolId)) {
    return `Tool '${packageId}__${toolId}' is disabled by your organization's administrator.`;
  }

  if (securityPolicy.isUserDisabled(packageId, toolId)) {
    return `Tool '${packageId}__${toolId}' is disabled by user preference. Re-enable it in Settings to use.`;
  }

  return null;
}

async function validatePackageAvailable(packageId: string, catalog: Catalog): Promise<string | null> {
  await catalog.ensurePackageLoaded(packageId, { reason: "explicit" });
  const packageStatus = catalog.getPackageStatus(packageId);
  if (packageStatus === "auth_required") {
    return `Package '${packageId}' requires authentication. Run 'authenticate(package_id: "${packageId}")'.`;
  }
  if (packageStatus === "setup_incomplete") {
    return setupIncompleteMessage(packageId, catalog.getPackageError(packageId),
      `Package '${packageId}' is not set up on this instance. Signing in again will not fix it.`);
  }
  if (packageStatus === "error") {
    const reason = catalog.getPackageError(packageId) || "See logs for details";
    return `Package '${packageId}' is unavailable: ${reason}`;
  }

  return null;
}

/**
 * Finds a tool's own "this answer is incomplete" mark: `incomplete: true` on the
 * answer itself (Slack) or on an object directly inside it (Workday's `search`).
 */
function incompleteMarker(payload: unknown): { note?: string } | undefined {
  if (!isRecord(payload)) return undefined;
  const candidates = [payload, ...Object.values(payload).filter(isRecord)];
  const marker = candidates.find((candidate) => candidate.incomplete === true);
  if (!marker) return undefined;
  const note = [marker.incomplete_note, marker.note].find((value): value is string => typeof value === "string");
  return { note };
}

export async function handleBulkExport(
  input: BulkExportInput,
  registry: PackageRegistry,
  catalog: Catalog,
  externalSignal?: AbortSignal,
  dispatchContext: ToolDispatchContext = { kind: "standalone" },
): Promise<any> {
  let parsedInput: ParsedBulkExportInput;
  try {
    parsedInput = parseInput(input);
  } catch (error) {
    return errorResponse(toErrorMessage(error));
  }

  const securityError = validateSecurityPolicy(parsedInput.packageId, parsedInput.toolId, parsedInput.args, registry);
  if (securityError) {
    return errorResponse(securityError);
  }

  try {
    const packageError = await validatePackageAvailable(parsedInput.packageId, catalog);
    if (packageError) {
      return errorResponse(packageError);
    }
  } catch (error) {
    return errorResponse(toErrorMessage(error));
  }

  try {
    const readOnlyError = validateReadOnlyTool(parsedInput.packageId, parsedInput.toolId, catalog);
    if (readOnlyError) {
      return errorResponse(readOnlyError);
    }
  } catch (error) {
    return errorResponse(toErrorMessage(error));
  }

  let resolvedOutput;
  try {
    resolvedOutput = await resolveOutputPath(parsedInput.outputFile);
  } catch (error) {
    return errorResponse(toErrorMessage(error));
  }
  if (parsedInput.ifExists === "error") {
    try {
      await fs.access(resolvedOutput.absolutePath);
      return errorResponse(`Output file already exists: ${resolvedOutput.relativePath}`);
    } catch (error) {
      const code = isRecord(error) ? error.code : undefined;
      if (code !== "ENOENT") {
        return errorResponse(toErrorMessage(error));
      }
    }
  }

  const signal = externalSignal ?? new AbortController().signal;

  try {
    const result = await runBulkExport({
      toolName: parsedInput.toolId,
      args: parsedInput.args,
      absoluteOutputFile: resolvedOutput.absolutePath,
      absoluteTempFile: resolvedOutput.absoluteTempFile,
      relativeOutputFile: resolvedOutput.relativePath,
      ifExists: parsedInput.ifExists,
      itemsPath: parsedInput.itemsPath,
      maxPages: parsedInput.maxPages,
      signal,
      pagination: parsedInput.pagination,
      executeTool: async (toolName, args) => {
        try {
          // Stage 6 review FIX 1: route through `registry.callTool` so each
          // (long-lived, paginated, multi-call) stdio dispatch is bracketed by
          // the active-use lease and gets the atomic pre-send liveness
          // re-establish — closing the idle-reaper -32000 race for bulk_export.
          // Propagate this page's originating authority and cancellation.
          // The abort listener is removed once the page settles: left in place it
          // would keep every finished page's response reachable until the export ends.
          let onAbort: (() => void) | undefined;
          const toolResult = await Promise.race([
            registry.callTool(parsedInput.packageId, toolName, args, { ...dispatchContext, signal }),
            new Promise<never>((_resolve, reject) => {
              if (signal.aborted) {
                reject(new Error(getAbortMessage(signal)));
                return;
              }
              onAbort = () => reject(new Error(getAbortMessage(signal)));
              signal.addEventListener("abort", onAbort, { once: true });
            }),
          ]).finally(() => {
            if (onAbort) signal.removeEventListener("abort", onAbort);
          });
          registry.notifyActivity(parsedInput.packageId);
          return extractMcpResult(toolResult);
        } catch (error) {
          logger.warn("bulk_export tool call failed", {
            package_id: parsedInput.packageId,
            tool_id: toolName,
            error: oauthErrorLogText(error, toErrorMessage(error)),
          });
          return {
            output: toErrorMessage(error),
            isError: true,
          };
        }
      },
    });

    return successResponse(result);
  } catch (error) {
    logger.warn("bulk_export failed", {
      package_id: parsedInput.packageId,
      tool_id: parsedInput.toolId,
      error: oauthErrorLogText(error, toErrorMessage(error)),
    });
    return errorResponse(toErrorMessage(error));
  }
}
