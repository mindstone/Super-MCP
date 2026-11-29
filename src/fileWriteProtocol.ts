import { z } from 'zod';
import { FileReadAdmissionError, type ToolDispatchContext } from './fileReadProtocol.js';
import { allowedWriteSchema, invocationSchema, locationSchema, type WriteMode } from './fileProtocolSchemas.js';
export { allowedWriteSchema, writeModeSchema, type WriteMode } from './fileProtocolSchemas.js';

export const FILE_WRITE_MODES = { experimental: { 'files/writeModes': { version: 1 } } };
export const writeOutputsSchema = z.object({ version: z.literal(1), outputs: z.array(z.object({
  selector: locationSchema, target: z.enum(['file', 'parent']), expandTilde: z.boolean(),
}).strict()) }).strict();
export const writeDestinationsSchema = invocationSchema.extend({ writes: z.array(allowedWriteSchema) }).strict();
export type WriteOutputs = z.infer<typeof writeOutputsSchema>;

export function getWriteOutputs(meta: Record<string, unknown> | undefined): WriteOutputs | undefined {
  return meta?.['files/writeOutputs'] === undefined ? undefined : writeOutputsSchema.parse(meta['files/writeOutputs']);
}

function expand(value: unknown, selector: (string | number)[], location: (string | number)[] = []): { location: (string | number)[]; rawPath: string }[] {
  if (!selector.length) return typeof value === 'string' && value.length > 0 ? [{ location, rawPath: value }] : [];
  const [part, ...tail] = selector;
  if (part === '*') return Array.isArray(value) ? value.flatMap((item, index) => expand(item, tail, [...location, index])) : [];
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, part)) return [];
  return expand((value as Record<string | number, unknown>)[part], tail, [...location, part]);
}

export function expandWriteOutputs(args: unknown, declaration: WriteOutputs) {
  const operands = new Map<string, { location: (string | number)[]; rawPath: string; target: 'file' | 'parent'; expandTilde: boolean }>();
  for (const output of declaration.outputs) for (const operand of expand(args, output.selector)) {
    const key = JSON.stringify(operand.location);
    const entry = { ...operand, target: output.target, expandTilde: output.expandTilde };
    if (operands.has(key) && JSON.stringify(operands.get(key)) !== JSON.stringify(entry)) throw new Error('Conflicting file outputs');
    operands.set(key, entry);
  }
  return [...operands.values()];
}

/** Only a negotiated child can receive authority; every concrete operand must be covered exactly once. */
export function childWriteMode(args: unknown, declaration: WriteOutputs | undefined, context: ToolDispatchContext): WriteMode {
  const operands = declaration ? expandWriteOutputs(args, declaration) : [];
  const raw = context.metadata?.['files/writeDestinations'];
  if (raw === undefined) return { version: 1, mode: 'standalone' };
  const destinations = writeDestinationsSchema.safeParse(raw);
  const invocation = invocationSchema.safeParse(context.metadata?.['files/invocation']);
  if (!destinations.success || !invocation.success || destinations.data.invocationId !== invocation.data.invocationId ||
    destinations.data.writes.length !== operands.length || operands.some(operand => destinations.data.writes.filter(write =>
      JSON.stringify(write.location) === JSON.stringify(operand.location) && write.rawPath === operand.rawPath && write.target === operand.target).length !== 1)) {
    throw new FileReadAdmissionError({ version: 1, outcome: 'denied', reason: 'File write destinations do not match the invocation operands' });
  }
  return { version: 1, mode: 'central', writes: destinations.data.writes };
}
