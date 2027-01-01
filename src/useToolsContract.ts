import { z } from 'zod';

// Router-owned discovery contract. The host keeps its own copy in packages/shared;
// superMcpContract.conformance.test.ts pins the schemas and descriptions together.
export const USE_TOOLS_DESCRIPTION = 'Run 1–20 package tool calls in one step. Give each call an `id`. Calls with no reference run '
  + 'together. To feed a call from an earlier result, put `{"$from": "<id>", "path": "/pointer"}` as an '
  + 'argument value (a JSON pointer; `*` takes that field from every item of a list); the call runs once '
  + 'the value is ready. Give `fields` (pointers) to get back only what you need. Use it when every call is '
  + 'known up front and nothing needs judging between them; when you must read one result before choosing '
  + 'the next call, use `use_tool` and look first. Each call is approved on its own: a call waiting for '
  + 'the person comes back `held`, the calls that need it `not_started`; after approval, run only those '
  + 'with `continue_batch_id`.';

const pointerSchema = z.string().regex(/^(?:\/(?:[^~/]|~[01])*)*$/).describe(
  'RFC 6901 JSON pointer into the decoded connector business value, not the routing envelope. '
  + 'Empty string selects the root; ~0 escapes ~ and ~1 escapes /. A * segment maps an array '
  + 'in order without flattening or changing cardinality; on an object it names the literal * property.',
);

const UseToolsInputSchema = z.object({
  calls: z.array(z.object({
    id: z.string().regex(/^[A-Za-z0-9_-]{1,32}$/).describe('Unique within this batch; 1–32 letters, digits, underscores or hyphens.'),
    package_id: z.string().min(1).describe('Literal package ID. References are allowed only inside args.'),
    tool_id: z.string().min(1).describe('Literal tool ID. References are allowed only inside args.'),
    args: z.record(z.string(), z.unknown()).optional().describe(
      'Tool arguments. At any depth, an entire argument value may be exactly '
      + '{"$from": "<earlier call id>", "path": "<RFC 6901 pointer>"}, with no extra keys. '
      + 'Only earlier declared calls may be referenced. The pointer selects from the full decoded '
      + 'connector value before fields projection. Empty path selects the root; ~0 and ~1 escape '
      + '~ and /. A * segment maps an existing array in order, preserving nested shape and cardinality '
      + '(empty arrays yield []); on objects it names a literal own * property. Any missing required '
      + 'member prevents the dependent call. No interpolation, expressions or generated calls.',
    ),
    fields: z.array(pointerSchema).optional().describe(
      'Return only these selected pointers. Missing selections are explicit, distinct from real null; '
      + 'missing mapped positions stay null with their concrete missing pointers listed. `omitted` names '
      + 'the fields beside your selections that you did not select: a next-page token among them can mean '
      + 'the list is not complete. If selection '
      + 'is unavailable, return projection_unavailable without the unprojected body. Omit for ordinary output.',
    ),
  }).strict()).min(1).max(20).describe('1–20 declared calls, with unique IDs. The host validates the complete batch before dispatch.'),
  continue_batch_id: z.string().min(1).max(64).optional().describe(
    'Original batch ID from this session when submitting only remaining calls after approval. '
    + 'Presentation membership only; conveys no approval or grant. Do not repeat completed calls.',
  ),
  label: z.string().max(80).optional().describe(
    'Plain words for the person saying what this batch is for, e.g. "Prep for the Acme meeting". '
    + 'At most 80 characters. When absent, the screen shows a count.',
  ),
}).strict().superRefine(({ calls }, context) => {
  const ids = new Set<string>();
  for (const [index, call] of calls.entries()) {
    if (ids.has(call.id)) {
      context.addIssue({ code: 'custom', path: ['calls', index, 'id'], message: 'Call IDs must be unique within the batch.' });
    }
    ids.add(call.id);
  }
});

export const USE_TOOLS_INPUT_JSON_SCHEMA = z.toJSONSchema(UseToolsInputSchema);
// Sibling tool descriptors omit the dialect marker. Advertise the same shape.
delete USE_TOOLS_INPUT_JSON_SCHEMA.$schema;
