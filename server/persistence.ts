import type { ProviderPersistence } from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import type { JsonObject, SessionHomeRecord } from "./contracts.js";

export const sessionHomeRecordSchema = z.object({
  version: z.literal(1),
  sessionId: z.string().min(1),
  directory: z.string().min(1),
  agentName: z.string().min(1),
  promptHash: z.string().regex(/^[a-f0-9]{64}$/),
}) satisfies z.ZodType<SessionHomeRecord>;

export const nativeVibePersistenceSchema = z.object({
  version: z.literal(1),
  data: z.object({
    nativeSessionId: z.string().min(1),
    home: sessionHomeRecordSchema.optional(),
    cwd: z.string().min(1).optional(),
  }),
});

export type NativeVibePersistence = z.infer<typeof nativeVibePersistenceSchema>;

export function readNativePersistence(
  persistence: ProviderPersistence | undefined,
): NativeVibePersistence | undefined {
  if (!persistence) return undefined;
  const parsed = nativeVibePersistenceSchema.safeParse(persistence);
  if (!parsed.success) {
    throw new Error("Invalid native-vibe provider persistence");
  }
  return parsed.data;
}

export function writeNativePersistence(
  nativeSessionId: string,
  home?: SessionHomeRecord,
  cwd?: string,
): ProviderPersistence {
  const data: JsonObject = { nativeSessionId };
  if (home) data.home = home as unknown as JsonObject["home"];
  if (cwd) data.cwd = cwd;
  return { version: 1, data: data as ProviderPersistence["data"] };
}
