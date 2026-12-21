import { isDeepStrictEqual } from "node:util";
import type {
  ProviderError,
  ProviderEvent,
  ProviderMetric,
  ProviderTimelineItem,
  ProviderToolCallDetail,
  ProviderUsage,
} from "@getpaseo/plugin/server/provider";
import { parseMcpToolName } from "@getpaseo/plugin/server/acp";
import { z } from "zod";
import type {
  AppServerEventMessage,
  JsonObject,
  JsonValue,
} from "./contracts.js";

const jsonObjectSchema = z.record(z.string(), z.json());
const nativeErrorSchema = z
  .object({
    message: z.string(),
    code: z.string().nullable().optional(),
    details: z.json().optional(),
  })
  .passthrough();

const historyBaseSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1).optional(),
  turnId: z.string().min(1).nullable().optional(),
  inputEntryId: z.string().min(1).nullable().optional(),
  createdAt: z.number().int().nonnegative().optional(),
  updatedAt: z.number().int().nonnegative().optional(),
  generationStatus: z.enum(["in_progress", "completed"]).default("completed"),
  relatedEntryId: z.string().min(1).nullable().optional(),
});

const imageAttachmentSchema = z.object({
  source: z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("file"), path: z.string() }),
    z.object({ kind: z.literal("inline"), data: z.string() }),
  ]),
  alias: z.string(),
  mimeType: z.string(),
});

const messageContentSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  z.object({ type: z.literal("image"), attachment: imageAttachmentSchema }),
  z.object({
    type: z.literal("resource"),
    resource: jsonObjectSchema,
  }),
]);

const messageEntrySchema = historyBaseSchema.extend({
  type: z.literal("message"),
  role: z.enum(["system", "user", "assistant"]),
  content: z.array(messageContentSchema),
  source: z.string().nullable().optional(),
  userDisplayContent: z.json().nullable().optional(),
  outcome: z.json().nullable().optional(),
});

const reasoningEntrySchema = historyBaseSchema.extend({
  type: z.literal("reasoning"),
  text: z.string(),
  summary: z.array(z.string()).optional(),
  outcome: z.json().nullable().optional(),
});

const effectDisplaySchema = z
  .object({
    summary: z.string().optional(),
    content: z.string().nullable().optional(),
    message: z.string().nullable().optional(),
  })
  .passthrough();

const effectDetailSchema = z
  .object({
    toolName: z.string().min(1),
    kind: z.string().min(1),
    display: effectDisplaySchema.optional(),
    input: z.json().optional(),
    childSessionId: z.string().min(1).nullable().optional(),
    agentName: z.string().min(1).nullable().optional(),
  })
  .passthrough();

const effectStateSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("pending") }).passthrough(),
  z.object({
    status: z.literal("running"),
    outputText: z.string().default(""),
  }).passthrough(),
  z.object({
    status: z.literal("blocked"),
    callbackId: z.string().min(1).optional(),
    outputText: z.string().default(""),
  }).passthrough(),
  z.object({
    status: z.literal("completed"),
    output: z.json().optional(),
    outputText: z.string().default(""),
    durationMs: z.number().finite().nonnegative().optional(),
  }).passthrough(),
  z.object({
    status: z.literal("failed"),
    error: nativeErrorSchema,
    output: z.json().optional(),
    outputText: z.string().default(""),
    durationMs: z.number().finite().nonnegative().optional(),
  }).passthrough(),
  z.object({
    status: z.literal("cancelled"),
    reason: z.string().optional(),
    outputText: z.string().default(""),
    durationMs: z.number().finite().nonnegative().optional(),
  }).passthrough(),
  z.object({
    status: z.literal("skipped"),
    reason: z.string().optional(),
  }).passthrough(),
]);

const effectEntrySchema = historyBaseSchema.extend({
  type: z.literal("effect"),
  title: z.string().optional(),
  detail: effectDetailSchema,
  state: effectStateSchema,
  toolCallId: z.string().min(1).nullable().optional(),
});

const callbackEntrySchema = historyBaseSchema.extend({
  type: z.literal("callback"),
  callbackId: z.string().min(1).optional(),
  title: z.string().optional(),
  detail: z.json().optional(),
  state: z.json().optional(),
});

const checkpointEntrySchema = historyBaseSchema.extend({
  type: z.literal("checkpoint"),
  kind: z.string().min(1),
  message: z.string().nullable().optional(),
  details: z.json().optional(),
});

const noticeEntrySchema = historyBaseSchema.extend({
  type: z.literal("notice"),
  level: z.enum(["info", "warning", "error"]),
  message: z.string(),
  detail: z.json().optional(),
});

const agentResultEntrySchema = historyBaseSchema.extend({
  type: z.literal("agent_result"),
  agentPath: z.string().min(1),
  childSessionId: z.string().min(1).nullable().optional(),
  outcome: z.enum(["completed", "failed", "cancelled"]),
  message: z.string().nullable().optional(),
  output: z.string().nullable().optional(),
});

const UNKNOWN_HISTORY_ENTRY = "__paseo_unknown";
const knownHistoryEntrySchemas = [
  messageEntrySchema,
  reasoningEntrySchema,
  effectEntrySchema,
  callbackEntrySchema,
  checkpointEntrySchema,
  noticeEntrySchema,
  agentResultEntrySchema,
] as const;
const knownHistoryEntryTypes: ReadonlySet<string> = new Set(
  knownHistoryEntrySchemas.map((schema) => schema.shape.type.value),
);

const unknownHistoryEntrySchema = z.object({
  id: z.string().min(1),
  type: z.literal(UNKNOWN_HISTORY_ENTRY),
  originalType: z.string().min(1),
  generationStatus: z.unknown().optional(),
  rawEntry: z.json().optional(),
}).passthrough();

const historyEntrySchema = z.preprocess((value) => {
  if (!value || typeof value !== "object" || Array.isArray(value)) return value;
  const entry = value as JsonObject;
  const type = entry.type;
  if (type === UNKNOWN_HISTORY_ENTRY) return value;
  if (typeof type === "string" && !knownHistoryEntryTypes.has(type)) {
    return { ...entry, type: UNKNOWN_HISTORY_ENTRY, originalType: type, rawEntry: entry };
  }
  return value;
}, z.discriminatedUnion("type", [
  ...knownHistoryEntrySchemas,
  unknownHistoryEntrySchema,
]));

const patchOperationSchema = z.object({
  op: z.enum(["add", "append", "replace", "remove", "test"]),
  path: z.string(),
  value: z.json().default(null),
});

const turnSchema = z.object({
  id: z.string().min(1),
  sessionId: z.string().min(1).optional(),
  status: z.enum(["in_progress", "completed", "failed", "interrupted"]),
  startedAt: z.number().int().nonnegative().optional(),
  completedAt: z.number().int().nonnegative().nullable().optional(),
  error: nativeErrorSchema.nullable().optional(),
  stopReason: z.string().nullable().optional(),
}).passthrough();

const tokenUsageSchema = z.object({
  inputTokens: z.number().int().nonnegative().default(0),
  outputTokens: z.number().int().nonnegative().default(0),
  totalTokens: z.number().int().nonnegative().default(0),
  cachedInputTokens: z.number().int().nonnegative().default(0),
}).passthrough();

const statsSchema = z.object({
  steps: z.number().int().nonnegative().default(0),
  modelCalls: z.number().int().nonnegative().nullable().optional(),
  sessionPromptTokens: z.number().int().nonnegative().default(0),
  sessionCompletionTokens: z.number().int().nonnegative().default(0),
  sessionCachedTokens: z.number().int().nonnegative().default(0),
  inputPricePerMillion: z.number().finite().nonnegative().default(0),
  outputPricePerMillion: z.number().finite().nonnegative().default(0),
  cachedInputPricePerMillion: z.number().finite().nonnegative().nullable().optional(),
  toolCallsAgreed: z.number().int().nonnegative().default(0),
  toolCallsRejected: z.number().int().nonnegative().default(0),
  toolCallsFailed: z.number().int().nonnegative().default(0),
  toolCallsSucceeded: z.number().int().nonnegative().default(0),
  contextTokens: z.number().int().nonnegative().default(0),
  lastTurnPromptTokens: z.number().int().nonnegative().default(0),
  lastTurnCompletionTokens: z.number().int().nonnegative().default(0),
  lastTurnCachedTokens: z.number().int().nonnegative().default(0),
  lastTurnDuration: z.number().finite().nonnegative().default(0),
  tokensPerSecond: z.number().finite().nonnegative().default(0),
}).passthrough();

const childSessionSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional(),
  agentType: z.string().optional(),
  agentPath: z.string().nullable().optional(),
  status: z.discriminatedUnion("type", [
    z.object({ type: z.literal("idle") }).passthrough(),
    z.object({
      type: z.literal("running"),
      activeTurnId: z.string().min(1).optional(),
    }).passthrough(),
    z.object({
      type: z.literal("blocked"),
      reason: z.string().optional(),
    }).passthrough(),
    z.object({
      type: z.literal("failed"),
      message: z.string().optional(),
    }).passthrough(),
    z.object({ type: z.literal("archived") }).passthrough(),
  ]),
  tokenUsage: tokenUsageSchema.nullable().optional(),
  contextUsage: tokenUsageSchema.nullable().optional(),
  createdAt: z.number().int().nonnegative().optional(),
  updatedAt: z.number().int().nonnegative().optional(),
}).passthrough();

const eventSchema = z.object({
  method: z.string(),
  params: jsonObjectSchema,
});

const entryAddedParamsSchema = z.object({
  sessionId: z.string().min(1).optional(),
  turnId: z.string().min(1).nullable().optional(),
  entry: historyEntrySchema,
});

const entryUpdatedParamsSchema = z
  .object({
    sessionId: z.string().min(1).optional(),
    turnId: z.string().min(1).nullable().optional(),
    entryId: z.string().min(1).optional(),
    entry: historyEntrySchema.optional(),
    patch: z.array(patchOperationSchema).optional(),
  })
  .superRefine((value, context) => {
    if (value.entry) return;
    if (!value.entryId) {
      context.addIssue({ code: "custom", message: "entryId is required for a patch update" });
    }
    if (!value.patch) {
      context.addIssue({ code: "custom", message: "patch is required for an entry update" });
    }
  });

const turnParamsSchema = z.object({
  sessionId: z.string().min(1).optional(),
  turn: turnSchema,
});

const statsParamsSchema = z.object({
  sessionId: z.string().min(1).optional(),
  stats: statsSchema,
  contextWindow: z.number().int().nonnegative(),
});

const childSessionParamsSchema = z.object({
  sessionId: z.string().min(1).optional(),
  childSession: childSessionSchema,
});

type HistoryEntry = z.infer<typeof historyEntrySchema>;
type EffectEntry = Extract<HistoryEntry, { type: "effect" }>;
type EffectState = z.infer<typeof effectStateSchema>;
type Stats = z.infer<typeof statsSchema>;
type ChildSession = z.infer<typeof childSessionSchema>;
type PatchOperation = z.infer<typeof patchOperationSchema>;

const shellInputSchema = z.object({ command: z.string() }).passthrough();
const shellOutputSchema = z.object({
  stdout: z.string().default(""),
  stderr: z.string().default(""),
  output: z.string().default(""),
  truncated: z.boolean().default(false),
}).passthrough();
const readInputSchema = z.object({
  filePath: z.string(),
  offset: z.number().int().nonnegative().nullable().optional(),
  limit: z.number().int().nonnegative().nullable().optional(),
}).passthrough();
const readOutputSchema = z.object({
  filePath: z.string().optional(),
  content: z.string().default(""),
  requestedOffset: z.number().int().nonnegative().nullable().optional(),
  requestedLimit: z.number().int().nonnegative().nullable().optional(),
}).passthrough();
const editChangeSchema = z.object({
  oldString: z.string(),
  newString: z.string(),
  replaceAll: z.boolean().optional(),
});
const editInputSchema = z.union([
  editChangeSchema.extend({ filePath: z.string() }),
  z.object({
    filePath: z.string(),
    changes: z.array(editChangeSchema).min(1),
  }),
]);
const editOutputSchema = z.object({
  file: z.string().optional(),
  oldString: z.string().nullable().optional(),
  newString: z.string().nullable().optional(),
  occurrences: z.array(z.object({
    oldText: z.string(),
    newText: z.string(),
  }).passthrough()).default([]),
}).passthrough();
const writeInputSchema = z.object({
  filePath: z.string(),
  content: z.string(),
}).passthrough();
const writeOutputSchema = z.object({
  filePath: z.string().optional(),
  content: z.string().optional(),
}).passthrough();
const fileSearchInputSchema = z.object({
  pattern: z.string(),
  path: z.string().optional(),
  maxMatches: z.number().int().nonnegative().nullable().optional(),
}).passthrough();
const fileSearchOutputSchema = z.object({
  matches: z.string().default(""),
  matchCount: z.number().int().nonnegative().optional(),
  wasTruncated: z.boolean().optional(),
  parsedMatches: z.array(z.object({
    path: z.string(),
    line: z.number().int().nonnegative().nullable().optional(),
  }).passthrough()).default([]),
}).passthrough();
const webSearchInputSchema = z.object({ query: z.string() }).passthrough();
const webSearchOutputSchema = z.object({
  query: z.string().optional(),
  answer: z.string().default(""),
  sources: z.array(z.object({
    title: z.string(),
    url: z.string(),
  }).passthrough()).default([]),
}).passthrough();
const webFetchInputSchema = z.object({
  url: z.string(),
  timeout: z.number().finite().nonnegative().nullable().optional(),
}).passthrough();
const webFetchOutputSchema = z.object({
  url: z.string().optional(),
  content: z.string().default(""),
  contentType: z.string().optional(),
  wasTruncated: z.boolean().optional(),
}).passthrough();
const subagentInputSchema = z.object({
  task: z.string(),
  agent: z.string(),
}).passthrough();
const subagentOutputSchema = z.object({
  response: z.string().default(""),
  turnsUsed: z.number().int().nonnegative().optional(),
  completed: z.boolean().optional(),
}).passthrough();
const todoItemSchema = z.object({
  id: z.string(),
  content: z.string(),
  status: z.enum(["pending", "in_progress", "completed", "cancelled"]).default("pending"),
  priority: z.enum(["low", "medium", "high"]).optional(),
}).passthrough();
const todoInputSchema = z.object({
  action: z.string().optional(),
  todos: z.array(todoItemSchema).nullable().optional(),
}).passthrough();
const todoOutputSchema = z.object({
  todos: z.array(todoItemSchema).default([]),
}).passthrough();

function inputAs<S extends z.ZodType>(schema: S, value: JsonValue | undefined) {
  return value === undefined || value === null ? undefined : schema.parse(value) as z.infer<S>;
}

function outputAs<S extends z.ZodType>(schema: S, state: EffectState) {
  if (
    (state.status !== "completed" && state.status !== "failed") ||
    state.output === undefined ||
    state.output === null
  ) {
    return undefined;
  }
  const parsed = schema.safeParse(state.output);
  return parsed.success ? parsed.data as z.infer<S> : undefined;
}

function stateText(state: EffectState): string {
  switch (state.status) {
    case "running":
    case "blocked":
    case "completed":
    case "failed":
    case "cancelled":
      return state.outputText;
    case "pending":
    case "skipped":
      return "";
  }
}

function rawOutput(state: EffectState): JsonValue {
  if (
    (state.status === "completed" || state.status === "failed") &&
    state.output !== undefined &&
    state.output !== null
  ) {
    return state.output;
  }
  const text = stateText(state);
  if (text) return text;
  if (state.status === "failed") return state.error as unknown as JsonValue;
  if (state.status === "cancelled" || state.status === "skipped") {
    return state.reason ?? null;
  }
  return null;
}

function unknownDetail(entry: EffectEntry): ProviderToolCallDetail {
  return {
    type: "unknown",
    input: entry.detail.input ?? null,
    output: rawOutput(entry.state),
  };
}

function fallbackLabel(entry: EffectEntry): string {
  return entry.detail.display?.summary || entry.title || entry.detail.toolName;
}

function shellTranscript(output: z.infer<typeof shellOutputSchema> | undefined) {
  if (!output) return undefined;
  if (output.output) return output.output;
  if (output.stdout && output.stderr && !output.stdout.endsWith("\n")) {
    return `${output.stdout}\n${output.stderr}`;
  }
  return output.stdout + output.stderr;
}

function todoText(items: z.infer<typeof todoItemSchema>[]): string {
  return items.map((item) => {
    const marker = item.status === "completed"
      ? "x"
      : item.status === "in_progress"
        ? "~"
        : " ";
    const suffix = item.status === "cancelled" ? " (cancelled)" : "";
    return `- [${marker}] ${item.content}${suffix}`;
  }).join("\n");
}

function mapEffectDetail(entry: EffectEntry): ProviderToolCallDetail {
  const { detail, state } = entry;
  const fallback = fallbackLabel(entry);
  const text = stateText(state);

  switch (detail.kind) {
    case "shell": {
      const input = inputAs(shellInputSchema, detail.input);
      const output = outputAs(shellOutputSchema, state);
      return {
        type: "shell",
        command: input?.command ?? detail.display?.content ?? fallback,
        output: text || shellTranscript(output),
      };
    }
    case "file_read": {
      const input = inputAs(readInputSchema, detail.input);
      const output = outputAs(readOutputSchema, state);
      return {
        type: "read",
        filePath: input?.filePath ?? output?.filePath ?? fallback,
        content: text || output?.content,
        offset: output?.requestedOffset ?? input?.offset ?? undefined,
        limit: output?.requestedLimit ?? input?.limit ?? undefined,
      };
    }
    case "file_edit": {
      const input = inputAs(editInputSchema, detail.input);
      const output = outputAs(editOutputSchema, state);
      if (input && "changes" in input && input.changes.length > 1) {
        return unknownDetail(entry);
      }
      const change = input && "changes" in input ? input.changes[0] : input;
      const occurrence = !change && output?.occurrences.length === 1
        ? output.occurrences[0]
        : undefined;
      if (!change && output?.occurrences && output.occurrences.length > 1) {
        return unknownDetail(entry);
      }
      return {
        type: "edit",
        filePath: input?.filePath ?? output?.file ?? fallback,
        oldString: change?.oldString ?? output?.oldString ?? occurrence?.oldText ?? undefined,
        newString: change?.newString ?? output?.newString ?? occurrence?.newText ?? undefined,
      };
    }
    case "file_write": {
      const input = inputAs(writeInputSchema, detail.input);
      const output = outputAs(writeOutputSchema, state);
      return {
        type: "write",
        filePath: input?.filePath ?? output?.filePath ?? fallback,
        content: input?.content ?? output?.content ?? (text || undefined),
      };
    }
    case "file_search": {
      const input = inputAs(fileSearchInputSchema, detail.input);
      const output = outputAs(fileSearchOutputSchema, state);
      const filePaths = output?.parsedMatches.map((match) => match.path)
        .filter((path, index, paths) => paths.indexOf(path) === index);
      return {
        type: "search",
        query: input?.pattern ?? fallback,
        toolName: "grep",
        content: text || output?.matches,
        filePaths: filePaths?.length ? filePaths : undefined,
        numFiles: filePaths?.length || undefined,
        numMatches: output?.matchCount,
        truncated: output?.wasTruncated,
        mode: "content",
      };
    }
    case "web_search": {
      const input = inputAs(webSearchInputSchema, detail.input);
      const output = outputAs(webSearchOutputSchema, state);
      return {
        type: "search",
        query: input?.query ?? output?.query ?? fallback,
        toolName: "web_search",
        content: text || output?.answer,
        webResults: output?.sources,
      };
    }
    case "web_fetch": {
      const input = inputAs(webFetchInputSchema, detail.input);
      const output = outputAs(webFetchOutputSchema, state);
      return {
        type: "fetch",
        url: input?.url ?? output?.url ?? fallback,
        result: text || output?.content,
        durationMs: state.status === "completed" ||
          state.status === "failed" ||
          state.status === "cancelled"
          ? state.durationMs
          : undefined,
      };
    }
    case "subagent": {
      const input = inputAs(subagentInputSchema, detail.input);
      const output = outputAs(subagentOutputSchema, state);
      return {
        type: "sub_agent",
        subAgentType: input?.agent ?? detail.agentName ?? undefined,
        description: input?.task ?? detail.display?.content ?? undefined,
        childSessionId: detail.childSessionId ?? undefined,
        log: text || output?.response || detail.display?.message || "",
      };
    }
    case "todo": {
      const input = inputAs(todoInputSchema, detail.input);
      const output = outputAs(todoOutputSchema, state);
      const items = output?.todos ?? input?.todos ?? [];
      return {
        type: "plan",
        text: todoText(items) || detail.display?.content || fallback,
      };
    }
    default:
      return unknownDetail(entry);
  }
}

function mapEffectEntry(
  entry: EffectEntry,
  mcpServerNames: readonly string[],
): ProviderTimelineItem {
  const mcp = parseMcpToolName(entry.detail.toolName, mcpServerNames);
  const base = {
    id: entry.id,
    type: "tool_call" as const,
    callId: entry.toolCallId ?? entry.id,
    name: entry.detail.toolName,
    ...(mcp ? { mcp } : {}),
    detail: mapEffectDetail(entry),
  };

  if (entry.state.status === "failed") {
    return {
      ...base,
      status: "failed",
      error: entry.state.error as unknown as JsonValue,
    };
  }

  const status: "running" | "completed" | "canceled" =
    entry.state.status === "completed"
      ? "completed"
      : entry.state.status === "cancelled" || entry.state.status === "skipped"
        ? "canceled"
        : "running";
  return { ...base, status, error: null };
}

function recordValue(value: JsonValue | undefined): Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? value
    : {};
}

function checkpointTitle(kind: string): string {
  const title = kind.replace(/_/g, " ");
  return title.charAt(0).toUpperCase() + title.slice(1);
}

function mapCheckpointEntry(entry: Extract<HistoryEntry, { type: "checkpoint" }>): ProviderTimelineItem | null {
  if (entry.kind === "agent_change") return null;
  const details = recordValue(entry.details);
  const error = details.error;
  const errorMessage = typeof error === "string"
    ? error
    : typeof error === "object" && error !== null && !Array.isArray(error) &&
        typeof error.message === "string"
      ? error.message
      : undefined;

  if (entry.kind !== "compaction" || errorMessage) {
    return {
      type: "notification",
      id: entry.id,
      level: errorMessage ? "error" : "info",
      message: errorMessage ?? entry.message ?? checkpointTitle(entry.kind),
    };
  }

  const currentContextTokens = details.currentContextTokens;
  const preTokens = details.preTokens;
  const trigger = details.trigger;
  return {
    type: "compaction",
    id: entry.id,
    status: entry.generationStatus === "completed" ? "completed" : "loading",
    trigger: trigger === "automatic" || trigger === "auto"
      ? "auto"
      : trigger === "manual"
        ? "manual"
        : undefined,
    preTokens: typeof currentContextTokens === "number"
      ? currentContextTokens
      : typeof preTokens === "number"
        ? preTokens
        : undefined,
  };
}

function mapParsedHistoryEntry(
  entry: HistoryEntry,
  mcpServerNames: readonly string[],
): ProviderTimelineItem | null {
  switch (entry.type) {
    case "message": {
      const text = entry.content
        .flatMap((block) => block.type === "text" ? [block.text] : [])
        .join("\n\n");
      if (entry.role === "system") {
        return { type: "notification", id: entry.id, level: "info", message: text };
      }
      return {
        type: entry.role === "user" ? "user_message" : "assistant_message",
        id: entry.id,
        text,
        ...(entry.role === "user" && entry.source === "turn_start"
          ? { clientMessageId: entry.id }
          : {}),
      };
    }
    case "reasoning":
      return { type: "reasoning", id: entry.id, text: entry.text };
    case "effect":
      return mapEffectEntry(entry, mcpServerNames);
    case "callback":
      return null;
    case "notice":
      return {
        type: "notification",
        id: entry.id,
        level: entry.level,
        message: entry.message,
      };
    case UNKNOWN_HISTORY_ENTRY:
      return {
        type: "notification",
        id: entry.id,
        level: "warning",
        message: `Unsupported native history entry type "${entry.originalType}"; update paseo-vibe-provider to render it.`,
      };
    case "agent_result":
      // The parent spawn effect already carries this result. The child's own
      // timeline owns the answer, so do not duplicate it as a parent message.
      return null;
    case "checkpoint":
      return mapCheckpointEntry(entry);
  }
}

/** Converts one native history entry, excluding permission-owned callbacks. */
export function mapHistoryEntry(
  entry: JsonObject,
  mcpServerNames: readonly string[],
): ProviderTimelineItem | null {
  return mapParsedHistoryEntry(historyEntrySchema.parse(entry), mcpServerNames);
}

// Entry updates contain patches rather than a full entry. Keep only active
// entries, with a global bound, so streaming updates can be reduced in order.
const historyCache = new Map<string, Map<string, JsonObject>>();
const MAX_CACHED_HISTORY_ENTRIES = 512;
let cachedHistoryEntries = 0;

function deleteCachedEntry(sessionId: string, entryId: string): void {
  const entries = historyCache.get(sessionId);
  if (!entries?.delete(entryId)) return;
  cachedHistoryEntries -= 1;
  if (entries.size === 0) historyCache.delete(sessionId);
}

function cacheEntry(sessionId: string, entry: HistoryEntry): void {
  deleteCachedEntry(sessionId, entry.id);
  if (entry.generationStatus === "completed" || entry.type === "callback") return;

  while (cachedHistoryEntries >= MAX_CACHED_HISTORY_ENTRIES) {
    const oldestSessionId = historyCache.keys().next().value as string | undefined;
    if (oldestSessionId === undefined) break;
    const oldestEntryId = historyCache.get(oldestSessionId)?.keys().next().value as string | undefined;
    if (oldestEntryId === undefined) {
      historyCache.delete(oldestSessionId);
      continue;
    }
    deleteCachedEntry(oldestSessionId, oldestEntryId);
  }

  let entries = historyCache.get(sessionId);
  if (!entries) {
    entries = new Map();
    historyCache.set(sessionId, entries);
  }
  const rawEntry = entry.type === UNKNOWN_HISTORY_ENTRY &&
    entry.rawEntry &&
    typeof entry.rawEntry === "object" &&
    !Array.isArray(entry.rawEntry)
    ? entry.rawEntry as JsonObject
    : entry;
  entries.set(entry.id, structuredClone(rawEntry) as unknown as JsonObject);
  cachedHistoryEntries += 1;
}

/** Clears pending patch state when the parent closes or rewinds a session. */
export function clearAppServerEventCache(sessionId?: string): void {
  if (sessionId === undefined) {
    historyCache.clear();
    cachedHistoryEntries = 0;
    return;
  }
  cachedHistoryEntries -= historyCache.get(sessionId)?.size ?? 0;
  historyCache.delete(sessionId);
}

function pointerTokens(path: string): string[] {
  if (path === "") return [];
  if (!path.startsWith("/")) throw new Error(`Invalid JSON pointer: ${path}`);
  return path.slice(1).split("/").map((token) => {
    if (/~(?:[^01]|$)/.test(token)) throw new Error(`Invalid JSON pointer: ${path}`);
    return token.replace(/~1/g, "/").replace(/~0/g, "~");
  });
}

function arrayIndex(token: string, length: number, allowEnd = false): number {
  if (allowEnd && token === "-") return length;
  if (!/^(0|[1-9]\d*)$/.test(token)) throw new Error(`Invalid array index: ${token}`);
  const index = Number(token);
  const maximum = allowEnd ? length : length - 1;
  if (!Number.isSafeInteger(index) || index > maximum) {
    throw new Error(`Array index out of bounds: ${token}`);
  }
  return index;
}

function valueAt(document: JsonValue, tokens: readonly string[]): JsonValue {
  let value = document;
  for (const token of tokens) {
    if (Array.isArray(value)) {
      value = value[arrayIndex(token, value.length)];
    } else if (typeof value === "object" && value !== null) {
      if (!(token in value)) throw new Error(`JSON pointer does not exist: /${tokens.join("/")}`);
      value = value[token];
    } else {
      throw new Error(`JSON pointer traverses a scalar: ${token}`);
    }
  }
  return value;
}

function parentAt(document: JsonValue, tokens: readonly string[]) {
  if (tokens.length === 0) throw new Error("The document root has no parent");
  const parent = valueAt(document, tokens.slice(0, -1));
  return { parent, key: tokens[tokens.length - 1] };
}

function applyPatchOperation(document: JsonValue, operation: PatchOperation): JsonValue {
  const tokens = pointerTokens(operation.path);
  if (operation.op === "test") {
    if (!isDeepStrictEqual(valueAt(document, tokens), operation.value)) {
      throw new Error(`JSON patch test failed at ${operation.path}`);
    }
    return document;
  }
  if (operation.op === "append") {
    const current = valueAt(document, tokens);
    if (typeof current !== "string" || typeof operation.value !== "string") {
      throw new Error("Append patches require string values");
    }
    return applyPatchOperation(document, {
      op: "replace",
      path: operation.path,
      value: current + operation.value,
    });
  }
  if (tokens.length === 0) {
    if (operation.op === "remove") return null;
    return structuredClone(operation.value);
  }

  const { parent, key } = parentAt(document, tokens);
  if (Array.isArray(parent)) {
    const index = arrayIndex(key, parent.length, operation.op === "add");
    if (operation.op === "add") parent.splice(index, 0, structuredClone(operation.value));
    else if (operation.op === "replace") parent[index] = structuredClone(operation.value);
    else if (operation.op === "remove") parent.splice(index, 1);
    else throw new Error(`Unsupported array patch operation: ${operation.op}`);
    return document;
  }
  if (typeof parent !== "object" || parent === null) {
    throw new Error(`JSON patch parent is not a container: ${operation.path}`);
  }

  if (operation.op === "remove") {
    if (!(key in parent)) throw new Error(`JSON pointer does not exist: ${operation.path}`);
    delete parent[key];
  } else if (operation.op === "add") {
    parent[key] = structuredClone(operation.value);
  } else if (operation.op === "replace") {
    if (!(key in parent)) throw new Error(`JSON pointer does not exist: ${operation.path}`);
    parent[key] = structuredClone(operation.value);
  } else {
    throw new Error(`Unsupported object patch operation: ${operation.op}`);
  }
  return document;
}

function applyPatch(entry: JsonObject, patch: readonly PatchOperation[]): JsonObject {
  let document: JsonValue = structuredClone(entry);
  for (const operation of patch) document = applyPatchOperation(document, operation);
  if (typeof document !== "object" || document === null || Array.isArray(document)) {
    throw new Error("A history entry patch must produce an object");
  }
  return document;
}

function timelineEvent(sessionId: string, item: ProviderTimelineItem | null): ProviderEvent[] {
  return item ? [{ type: "timeline.item", sessionId, item }] : [];
}

function providerError(error: z.infer<typeof nativeErrorSchema>): ProviderError {
  const diagnostic = typeof error.details === "string"
    ? error.details
    : error.details === undefined || error.details === null
      ? undefined
      : JSON.stringify(error.details);
  return {
    message: error.message,
    code: error.code ?? undefined,
    diagnostic,
  };
}

function mapTurn(sessionId: string, turn: z.infer<typeof turnSchema>): ProviderEvent[] {
  const state = turn.status === "in_progress"
    ? "started"
    : turn.status === "interrupted"
      ? "canceled"
      : turn.status;
  const error = turn.error
    ? providerError(turn.error)
    : turn.status === "failed"
      ? { message: "Vibe turn failed" }
      : undefined;
  return [{
    type: "session.turn",
    sessionId,
    turnId: turn.id,
    state,
    error,
  }];
}

function sessionCost(stats: Stats): number {
  const cached = Math.min(stats.sessionCachedTokens, stats.sessionPromptTokens);
  const cachedPrice = stats.cachedInputPricePerMillion ?? stats.inputPricePerMillion;
  const inputCost =
    (stats.sessionPromptTokens - cached) * stats.inputPricePerMillion +
    cached * cachedPrice;
  return (inputCost + stats.sessionCompletionTokens * stats.outputPricePerMillion) / 1_000_000;
}

function decimal(value: number): string {
  return value.toFixed(2).replace(/\.?0+$/, "");
}

function childEvents(child: ChildSession): ProviderEvent[] {
  const events: ProviderEvent[] = [];
  if (child.tokenUsage || child.contextUsage) {
    const usage: ProviderUsage = {
      inputTokens: child.tokenUsage?.inputTokens,
      cachedInputTokens: child.tokenUsage?.cachedInputTokens,
      outputTokens: child.tokenUsage?.outputTokens,
      contextWindowUsedTokens: child.contextUsage
        ? child.contextUsage.inputTokens + child.contextUsage.outputTokens
        : undefined,
    };
    events.push({ type: "session.usage", sessionId: child.id, usage });
  }

  const status = child.status;
  const metrics: ProviderMetric[] = [
    ...(child.name ? [{ label: "Name", value: child.name }] : []),
    ...(child.agentType ? [{ label: "Agent", value: child.agentType }] : []),
    {
      label: "Status",
      value: status.type,
      tone: status.type === "failed"
        ? "danger"
        : status.type === "blocked"
          ? "warning"
          : status.type === "running"
            ? "ok"
            : undefined,
    },
  ];
  if (status.type === "blocked" && status.reason) {
    metrics.push({ label: "Status detail", value: status.reason, tone: "warning" });
  }
  if (status.type === "failed" && status.message) {
    metrics.push({ label: "Error", value: status.message, tone: "danger" });
  }
  events.push({ type: "session.metrics", sessionId: child.id, metrics });
  return events;
}

/** Converts native notifications to Paseo events; permission requests stay with the parent. */
export function mapAppServerEvent(
  sessionId: string,
  event: AppServerEventMessage,
  mcpServerNames: readonly string[],
): ProviderEvent[] {
  const { method, params } = eventSchema.parse(event);

  switch (method) {
    case "history/entryAdded": {
      const parsed = entryAddedParamsSchema.parse(params);
      cacheEntry(parsed.sessionId ?? sessionId, parsed.entry);
      return timelineEvent(
        sessionId,
        mapParsedHistoryEntry(parsed.entry, mcpServerNames),
      );
    }
    case "history/entryUpdated": {
      const parsed = entryUpdatedParamsSchema.parse(params);
      const cacheSessionId = parsed.sessionId ?? sessionId;
      let entry = parsed.entry;
      if (!entry) {
        const previous = historyCache.get(cacheSessionId)?.get(parsed.entryId!);
        if (!previous) return [];
        const patched = applyPatch(previous, parsed.patch!);
        entry = historyEntrySchema.parse(patched);
        if (entry.id !== parsed.entryId) {
          throw new Error("A history entry patch cannot change its entry ID");
        }
      }
      cacheEntry(cacheSessionId, entry);
      return timelineEvent(sessionId, mapParsedHistoryEntry(entry, mcpServerNames));
    }
    case "turn/started":
    case "turn/completed": {
      const parsed = turnParamsSchema.parse(params);
      return mapTurn(sessionId, parsed.turn);
    }
    case "session/statsUpdated": {
      const parsed = statsParamsSchema.parse(params);
      const stats = parsed.stats;
      const usage: ProviderUsage = {
        inputTokens: stats.sessionPromptTokens,
        cachedInputTokens: stats.sessionCachedTokens,
        outputTokens: stats.sessionCompletionTokens,
        totalCostUsd: sessionCost(stats),
        contextWindowMaxTokens: parsed.contextWindow,
        contextWindowUsedTokens: stats.contextTokens,
      };
      const metrics: ProviderMetric[] = [
        { label: "Steps", value: String(stats.steps) },
        ...(typeof stats.modelCalls === "number"
          ? [{ label: "Model calls", value: String(stats.modelCalls) }]
          : []),
        {
          label: "Tool calls",
          value: `${stats.toolCallsSucceeded} succeeded, ${stats.toolCallsFailed} failed, ${stats.toolCallsRejected} rejected, ${stats.toolCallsAgreed} agreed`,
        },
        { label: "Last turn duration", value: `${decimal(stats.lastTurnDuration)} s` },
        { label: "Tokens per second", value: decimal(stats.tokensPerSecond) },
      ];
      return [
        { type: "session.usage", sessionId, usage },
        { type: "session.metrics", sessionId, metrics },
      ];
    }
    case "session/childSessionUpdated": {
      const parsed = childSessionParamsSchema.parse(params);
      return childEvents(parsed.childSession);
    }
    default:
      return [];
  }
}
