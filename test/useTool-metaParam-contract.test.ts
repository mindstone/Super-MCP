import { parseUseToolInput } from '../src/handlers/useToolInput.js';
import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import {
  ERROR_CODES,
  USE_TOOL_HARD_REJECT_META_PARAMS,
  USE_TOOL_INPUT_FIELD_CLASSIFICATION,
  USE_TOOL_META_PARAMS,
} from "../src/types.js";
import { appendErrorAdvice } from "../src/toolCallFailure.js";

const connectorAnsweredCases: { label: string; data: unknown; answered: boolean; outputValidation: boolean }[] = JSON.parse(
  readFileSync(new URL("./fixtures/connector-answered-cases.json", import.meta.url), "utf8"),
);
const downstreamAdviceTails: { outputValidation: string; connectorAnswered: string; restart: string } = JSON.parse(
  readFileSync(new URL("./fixtures/downstream-advice-tails.json", import.meta.url), "utf8"),
);

// Advice is pure; importing the server must not open the router's log file.
vi.mock("../src/logging.js", () => ({
  getLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), fatal: vi.fn() }),
}));

describe("appendErrorAdvice for downstream errors", () => {
  const { outputValidation: outputAdvice, connectorAnswered: answeredAdvice, restart: restartAdvice } = downstreamAdviceTails;

  it.each(connectorAnsweredCases)("uses advice based on evidence that the connector answered: $label", ({ data, answered, outputValidation }) => {
    // JSON cannot express undefined; decode the fixture's absent-data marker.
    const errorData = typeof data === "object" && data !== null && "$undefined" in data && data.$undefined === true ? undefined : data;
    const advice = answered ? (outputValidation ? outputAdvice : answeredAdvice) : restartAdvice;
    const message = "Tool execution failed";
    expect(appendErrorAdvice(ERROR_CODES.DOWNSTREAM_ERROR, message, errorData)).toBe(message + advice);
  });

  it("does not advise argument repair or retry after output validation", () => {
    const advice = appendErrorAdvice(ERROR_CODES.DOWNSTREAM_ERROR, "", { validation_direction: "output", mcp_error_code: -32602 });
    expect(advice).toBe(outputAdvice);
    expect(advice).not.toMatch(/get_tool_details|arguments|retry|restart_package/);
    expect(advice).toContain("Do not restart the connector or repeat the call");
    expect(advice).toContain("the action may already have happened");
  });
});

/**
 * REBEL-7JD drift guards (planner F6 / reviewer-opus F1, F2 / reviewer-kimi F3).
 *
 * The misplacement guard's correctness rests on two facts that `satisfies` alone does
 * NOT prove, and on one branch that no other test reaches:
 *   1. every `use_tool` envelope field is CLASSIFIED — either a meta-param in the SSOT
 *      or a structural field of the envelope itself. `satisfies readonly (keyof
 *      UseToolInput)[]` proves membership, not exhaustiveness, so a sixth optional
 *      field added to `UseToolInput` would silently go unguarded and unTAUGHT.
 *   2. the hard-reject subset is exactly {max_output_chars, output_offset, schema_hash}.
 *      Silently dropping one (e.g. schema_hash) resurrects the incident's loop class for
 *      that param with no failing test.
 *   3. the server-level advice-suffix suppression gate: every other test drives the
 *      handlers directly, below the CallToolRequest catch block.
 */

/**
 * The envelope's own structural fields, mirroring the explicit literals in
 * handlers/useToolInput.ts. Host-internal fields are never model-facing meta-params.
 */
const ENVELOPE_STRUCTURAL_KEYS = ["package_id", "tool_id", "args"] as const;
const HOST_INTERNAL_KEYS = ["_rebel_staged", "_rebel_staged_id", "_rebel_staged_message", "_rebel_attempt_scope", "_rebel_meeting_dispatch_capability"] as const;

describe("use_tool meta-param SSOT contract", () => {
  it.each([...USE_TOOL_META_PARAMS, ...HOST_INTERNAL_KEYS])('accepts supported envelope field %s', field => {
    expect(parseUseToolInput({ package_id: 'pkg1', tool_id: 'tool1', args: {}, [field]: 'host-value' }))
      .toHaveProperty(field, 'host-value');
  });

  it("classifies every UseToolInput field, and the meta ones are exactly the SSOT", () => {
    // USE_TOOL_INPUT_FIELD_CLASSIFICATION is typed `Record<keyof UseToolInput, ...>`,
    // so a new field on UseToolInput fails `npm run build` until it is classified; this
    // assertion closes the other half — a field classified 'meta' but never added to
    // USE_TOOL_META_PARAMS (so unguarded and untaught) fails here.
    const metaFields = Object.entries(USE_TOOL_INPUT_FIELD_CLASSIFICATION)
      .filter(([, kind]) => kind === "meta")
      .map(([field]) => field)
      .sort();
    const structuralFields = Object.entries(USE_TOOL_INPUT_FIELD_CLASSIFICATION)
      .filter(([, kind]) => kind === "structural")
      .map(([field]) => field)
      .sort();

    expect(metaFields).toEqual([...USE_TOOL_META_PARAMS].sort());
    expect(structuralFields).toEqual([...ENVELOPE_STRUCTURAL_KEYS].sort());
    // Host-internal keys stay out of the SSOT entirely — they are never misplaceable.
    expect(
      HOST_INTERNAL_KEYS.filter((key) =>
        (USE_TOOL_META_PARAMS as readonly string[]).includes(key),
      ),
    ).toEqual([]);
  });

  it("pins the hard-reject subset to exactly max_output_chars, output_offset, schema_hash", () => {
    expect([...USE_TOOL_HARD_REJECT_META_PARAMS].sort()).toEqual([
      "max_output_chars",
      "output_offset",
      "schema_hash",
    ]);
    // dry_run and result_id are deliberately excluded (see types.ts rationale comments):
    // dry_run is a plausible real third-party argument; the guard is unreachable for
    // result_id and hoisting it would hijack the call into the continuation branch.
    expect(USE_TOOL_HARD_REJECT_META_PARAMS).not.toContain("dry_run");
    expect(USE_TOOL_HARD_REJECT_META_PARAMS).not.toContain("result_id");
  });
});

describe("appendErrorAdvice suffix gate", () => {
  const ADVICE = ". Use 'get_tool_details' to review the schema, or 'dry_run: true' to test arguments.";

  it("suppresses the generic schema advice for dispatch-stage -33003 errors", () => {
    const message = "Argument validation failed for tool 'tool1' in package 'pkg1'. …";

    expect(
      appendErrorAdvice(ERROR_CODES.ARG_VALIDATION_FAILED, message, {
        validation_stage: "dispatch",
        misplaced_param: "max_output_chars",
      }),
    ).toBe(message);
  });

  it("keeps the generic schema advice for validation-stage -33003 errors", () => {
    const message = "Argument validation failed for tool 'tool1' in package 'pkg1'.";

    // Validation-stage errors carry no validation_stage field at all.
    expect(appendErrorAdvice(ERROR_CODES.ARG_VALIDATION_FAILED, message, {})).toBe(
      message + ADVICE,
    );
    expect(appendErrorAdvice(ERROR_CODES.ARG_VALIDATION_FAILED, message, undefined)).toBe(
      message + ADVICE,
    );
    expect(
      appendErrorAdvice(ERROR_CODES.ARG_VALIDATION_FAILED, message, {
        validation_stage: "validation",
      }),
    ).toBe(message + ADVICE);
  });

  it("suppresses the generic schema advice for ANY misplacement ticket (R9)", () => {
    // The repair ticket's misplacement section already names the exact corrected
    // call shape, so appending "or 'dry_run: true' to test arguments" contradicts
    // it — worst of all when the misplaced param IS dry_run. Suppression keys on
    // the ticket, not the stage, so validation-stage tickets are covered too.
    const message =
      "Argument validation failed for tool 'tool1' in package 'pkg1'. Misplaced use_tool parameters: dry_run.";

    expect(
      appendErrorAdvice(ERROR_CODES.ARG_VALIDATION_FAILED, message, {
        repair_ticket: { misplaced_params: ["dry_run"] },
      }),
    ).toBe(message);
  });

  it("keeps the generic schema advice for a ticket with NO misplacement", () => {
    const message = "Argument validation failed for tool 'tool1' in package 'pkg1'. Missing required: query.";

    // Empty array and absent field both mean "no misplacement taught".
    expect(
      appendErrorAdvice(ERROR_CODES.ARG_VALIDATION_FAILED, message, {
        repair_ticket: { misplaced_params: [] },
      }),
    ).toBe(message + ADVICE);
    expect(
      appendErrorAdvice(ERROR_CODES.ARG_VALIDATION_FAILED, message, {
        repair_ticket: { missing_required: ["query"] },
      }),
    ).toBe(message + ADVICE);
  });

  it("leaves other error codes' advice untouched", () => {
    expect(appendErrorAdvice(ERROR_CODES.PACKAGE_NOT_FOUND, "nope")).toContain(
      "list_tool_packages()",
    );
    expect(appendErrorAdvice(ERROR_CODES.TOOL_NOT_FOUND, "nope")).toContain("search_tools");
    expect(appendErrorAdvice(ERROR_CODES.INTERNAL_ERROR, "nope")).toBe("nope");
  });
});
