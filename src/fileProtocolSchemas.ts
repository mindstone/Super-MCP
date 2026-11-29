/** Shared wire schemas keep the read and write protocols independent. */
import { z } from 'zod';
import path from 'node:path';

export const locationSchema = z.array(z.union([z.string(), z.number().int().nonnegative()]));
export const invocationSchema = z.object({ version: z.literal(1), invocationId: z.string().min(1) }).strict();
export const allowedWriteSchema = z.object({ location: locationSchema, rawPath: z.string(),
  canonicalPath: z.string().refine(path.isAbsolute), target: z.enum(['file', 'parent']),
}).strict();
export const writeModeSchema = z.discriminatedUnion('mode', [
  z.object({ version: z.literal(1), mode: z.literal('central'), writes: z.array(allowedWriteSchema) }).strict(),
  z.object({ version: z.literal(1), mode: z.literal('standalone') }).strict(),
]);
export type WriteMode = z.infer<typeof writeModeSchema>;
