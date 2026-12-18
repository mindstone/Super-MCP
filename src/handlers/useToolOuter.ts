import type { ProgressDigestV1 } from './progressDigest.js';
import type { RecoveryEvidenceV1 } from './recoveryEvidence.js';

/** Above this size, the router can save output for its file tools to read in sections. */
export const MATERIALIZATION_THRESHOLD_CHARS = 20_000;

export interface OuterPassthroughMeta {
  /** Hoisted from inner._meta.ui when shaped like a usable McpAppUiMeta record. */
  ui?: Record<string, unknown>;
  /** Hoisted from inner.structuredContent (type-opaque). */
  structuredContent?: unknown;
}

interface SuperMcpResolution {
  from: string;
  to: string;
}

interface SuperMcpTelemetryMeta {
  /** Constructed result control evidence; never logged or classified upstream. */
  recoveryEvidenceV1?: RecoveryEvidenceV1;
  packageId: string;
  toolId: string;
  durationMs: number;
  connectorHome?: 'local' | 'cloud';
  outputChars?: number;
  truncated?: boolean;
  resultId?: string;
  dryRun?: boolean;
  continuation?: boolean;
  staged?: boolean;
  /** Argument-shape normalisations applied (e.g. "coerce_undefined_args"). */
  normalisations?: string[];
  /** Package alias resolution (e.g. bare "GoogleWorkspace" -> instance id). */
  packageResolution?: SuperMcpResolution;
  /** Bare-tool-name resolution across packages. */
  toolResolution?: SuperMcpResolution & { packageId: string };
}

export interface SuperMcpProducerMeta extends SuperMcpTelemetryMeta {
  progressDigestV1?: ProgressDigestV1;
}

export interface MaterializationMeta {
  status: "materialized" | "oversized_output";
  originalChars?: number;
  /** The saved file; for a result with images, the JSON archive holding the image data. */
  filePath?: string;
  /** For a result with images whose text was saved on its own: that text file. */
  textFilePath?: string;
  imageFiles?: string[];
}

// INVARIANT: The only caller of this function is buildOuter. See SUPER_MCP_PASSTHROUGH_CONTRACT.md § Single-egress invariant.
function applyOuterMeta(
  outer: { content: Array<unknown>; isError?: boolean; _meta?: Record<string, unknown>; structuredContent?: unknown },
  options: {
    passthrough: OuterPassthroughMeta;
    superMcp: SuperMcpProducerMeta;
    materialization?: MaterializationMeta;
    isError: boolean;
  },
): void {
  const meta: Record<string, unknown> = {
    superMcp: {
      packageId: options.superMcp.packageId,
      toolId: options.superMcp.toolId,
      durationMs: options.superMcp.durationMs,
      ...(options.superMcp.connectorHome ? { connectorHome: options.superMcp.connectorHome } : {}),
      ...(options.superMcp.recoveryEvidenceV1 ? { recoveryEvidenceV1: options.superMcp.recoveryEvidenceV1 } : {}),
      ...(!options.isError && options.superMcp.progressDigestV1 ? { progressDigestV1: options.superMcp.progressDigestV1 } : {}),
      ...(options.superMcp.outputChars !== undefined ? { outputChars: options.superMcp.outputChars } : {}),
      ...(options.superMcp.truncated !== undefined ? { truncated: options.superMcp.truncated } : {}),
      ...(options.superMcp.resultId !== undefined ? { resultId: options.superMcp.resultId } : {}),
      ...(options.superMcp.dryRun ? { dryRun: true } : {}),
      ...(options.superMcp.continuation ? { continuation: true } : {}),
      ...(options.superMcp.staged ? { staged: true } : {}),
      ...(options.superMcp.normalisations && options.superMcp.normalisations.length > 0
        ? { normalisations: options.superMcp.normalisations }
        : {}),
      ...(options.superMcp.packageResolution ? { packageResolution: options.superMcp.packageResolution } : {}),
      ...(options.superMcp.toolResolution ? { toolResolution: options.superMcp.toolResolution } : {}),
    },
  };

  // Spec passthrough only applied to non-error results: an inner error envelope
  // is malformed by definition; surfacing its _meta.ui / structuredContent on
  // the outer block would mis-route consumers.
  if (!options.isError && options.passthrough.ui) {
    meta.ui = options.passthrough.ui;
  }

  if (options.materialization) {
    meta.materialization = options.materialization;
  }

  outer._meta = meta;

  if (!options.isError && options.passthrough.structuredContent !== undefined) {
    outer.structuredContent = options.passthrough.structuredContent;
  }
}

export interface UseToolOuter {
  content: Array<unknown>;
  isError: boolean;
  _meta?: Record<string, unknown>;
  structuredContent?: unknown;
}

export function buildOuter(args: {
  content: Array<unknown>;
  isError: boolean;
  superMcp: SuperMcpProducerMeta & { dryRun?: boolean; continuation?: boolean; staged?: boolean };
  passthrough?: OuterPassthroughMeta;
  materialization?: MaterializationMeta;
}): UseToolOuter {
  const outer: UseToolOuter = {
    content: args.content,
    isError: args.isError,
  };
  applyOuterMeta(outer, {
    passthrough: args.passthrough ?? {},
    superMcp: args.superMcp,
    ...(args.materialization ? { materialization: args.materialization } : {}),
    isError: args.isError,
  });
  return outer;
}
