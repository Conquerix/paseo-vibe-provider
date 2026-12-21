import { parseMcpToolName } from "@getpaseo/plugin/server/acp";
import type {
  ProviderEvent,
  ProviderInput,
  ProviderPermissionAction,
  ProviderPermissionResponse,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import type {
  AppServerClientLike,
  AppServerServerRequest,
  JsonObject,
  JsonValue,
} from "./contracts.js";

export interface PermissionSessionContext {
  nativeSessionId: string;
  paseoSessionId: string;
  client: AppServerClientLike;
  mcpServerNames: readonly string[];
  childSessionIds?: ReadonlySet<string>;
  emit: (event: ProviderEvent) => void;
}

const jsonValueSchema: z.ZodType<JsonValue> = z.lazy(() =>
  z.union([
    z.null(),
    z.boolean(),
    z.number().finite(),
    z.string(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ]),
);
const jsonObjectSchema = z.record(z.string(), jsonValueSchema);

const approvalDecisions = [
  "approve",
  "approve_for_session",
  "approve_permanently",
  "deny",
  "cancel_turn",
] as const;
type ApprovalDecision = (typeof approvalDecisions)[number];
const approvalDecisionSchema = z.enum(approvalDecisions);

const effectDisplaySchema = z
  .object({
    summary: z.string(),
    content: z.string().nullable().optional(),
    suffix: z.string().optional(),
    verb: z.string().optional(),
    message: z.string().nullable().optional(),
    settledVerb: z.string().optional(),
    settledMessage: z.string().nullable().optional(),
    statusText: z.string(),
  });

const effectSchema = z
  .object({
    kind: z.enum([
      "tool",
      "shell",
      "file_edit",
      "file_search",
      "file_read",
      "todo",
      "file_write",
      "user_question",
      "web_search",
      "web_fetch",
      "skill",
      "subagent",
      "worktree",
      "process",
      "scratchpad",
    ]),
    toolName: z.string().min(1),
    display: effectDisplaySchema,
    input: jsonValueSchema.optional(),
    mcpApp: jsonObjectSchema.nullable().optional(),
    childSessionId: z.string().nullable().optional(),
    agentName: z.string().nullable().optional(),
    progress: jsonObjectSchema.nullable().optional(),
  });

const requiredPermissionSchema = z
  .object({
    scope: z.enum(["command_pattern", "outside_directory", "file_pattern", "url_pattern"]),
    invocationPattern: z.string(),
    sessionPattern: z.string(),
    label: z.string(),
    pathScopeRoot: z.string().nullable().optional(),
  });

const approvalDetailSchema = z
  .object({
    kind: z.literal("approval"),
    effect: effectSchema,
    requiredPermissions: z.array(requiredPermissionSchema).default([]),
    choices: z.array(approvalDecisionSchema).default([...approvalDecisions]),
    pathScopeChoices: z.array(z.enum(["exact", "directory_recursive"])).default([]),
    relatedEntryId: z.string().nullable().optional(),
    reason: z.string().nullable().optional(),
  });

const questionChoiceSchema = z
  .object({
    label: z.string().min(1),
    description: z.string().default(""),
    recommended: z.boolean().optional(),
  });

const questionSchema = z
  .object({
    question: z.string().min(1),
    header: z.string().max(20).default(""),
    context: z.string().optional(),
    options: z.array(questionChoiceSchema).min(2),
    multiSelect: z.boolean().default(false),
    hideOther: z.boolean().default(false),
  });

const userInputDetailSchema = z
  .object({
    kind: z.literal("user_input"),
    request: z
      .object({
        questions: z.array(questionSchema).min(1),
        footerNote: z.string().nullable().optional(),
      }),
    relatedEntryId: z.string().nullable().optional(),
  });

const callbackSchema = z
  .object({
    id: z.string().min(1),
    sessionId: z.string().min(1),
    turnId: z.string().nullable().optional(),
    inputEntryId: z.string().nullable().optional(),
    createdAt: z.number().int().optional(),
    updatedAt: z.number().int().optional(),
    generationStatus: z.enum(["in_progress", "completed"]).optional(),
    relatedEntryId: z.string().nullable().optional(),
    type: z.literal("callback"),
    callbackId: z.string().min(1),
    title: z.string(),
    detail: z.discriminatedUnion("kind", [approvalDetailSchema, userInputDetailSchema]),
    state: z.object({ status: z.literal("open") }),
  });

const callbackCallSchema = z.object({ callback: callbackSchema });
type Callback = z.infer<typeof callbackSchema>;
type Question = z.infer<typeof questionSchema>;

const providerPermissionInputSchema = z
  .object({
    type: z.literal("session.permission"),
    sessionId: z.string().min(1),
    permissionId: z.string().min(1),
    response: z.discriminatedUnion("behavior", [
      z
        .object({
          behavior: z.literal("allow"),
          selectedActionId: z.string().min(1).optional(),
          updatedInput: jsonObjectSchema.optional(),
          updatedPermissions: z.array(jsonObjectSchema).optional(),
        })
        .strict(),
      z
        .object({
          behavior: z.literal("deny"),
          selectedActionId: z.string().min(1).optional(),
          message: z.string().optional(),
          interrupt: z.boolean().optional(),
        })
        .strict(),
    ]),
  })
  .strict();

const questionAnswersSchema = z.record(z.string(), z.string());

type PermissionResponse = z.infer<typeof providerPermissionInputSchema>["response"];
type NativeAnswer = { question: string; answer: string; isOther: boolean };

interface ApprovalPending {
  kind: "approval";
  callbackId: string;
  permissionId: string;
  nativeSessionId: string;
  choices: ReadonlySet<ApprovalDecision>;
}

interface QuestionPending {
  kind: "question";
  callbackId: string;
  permissionId: string;
  nativeSessionId: string;
  questions: readonly Question[];
  footerNote: string | null | undefined;
}

type PendingCallback = ApprovalPending | QuestionPending;

interface SessionState {
  byPermission: Map<string, PendingCallback>;
  byCallback: Map<string, PendingCallback>;
}

const approvalActions = [
  {
    id: "approve",
    decision: "approve",
    label: "Approve",
    behavior: "allow",
    variant: "primary",
  },
  {
    id: "approve-for-session",
    decision: "approve_for_session",
    label: "Approve for session",
    behavior: "allow",
    variant: "secondary",
  },
  {
    id: "approve-permanently",
    decision: "approve_permanently",
    label: "Approve permanently",
    behavior: "allow",
    variant: "secondary",
  },
  {
    id: "deny",
    decision: "deny",
    label: "Deny",
    behavior: "deny",
    variant: "danger",
  },
  {
    id: "cancel-turn",
    decision: "cancel_turn",
    label: "Cancel turn",
    behavior: "deny",
    variant: "danger",
  },
] as const satisfies readonly (ProviderPermissionAction & {
  decision: ApprovalDecision;
})[];

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function questionHeader(question: Question, index: number): string {
  return question.header || `Question ${index + 1}`;
}

/** The shared card joins selected labels and any custom text with ", ". */
function splitMultiSelectAnswer(answer: string, labels: readonly string[]): {
  selected: string[];
  custom: string | null;
} {
  const selected: string[] = [];
  let remaining = answer;
  while (remaining.length > 0) {
    const label = labels
      .filter((candidate) => !selected.includes(candidate))
      .sort((left, right) => right.length - left.length)
      .find(
        (candidate) => remaining === candidate || remaining.startsWith(`${candidate}, `),
      );
    if (label === undefined) break;
    selected.push(label);
    remaining = remaining === label ? "" : remaining.slice(label.length + 2);
  }
  return { selected, custom: remaining || null };
}

function malformed(path: string, error: z.ZodError): Error {
  const issues = error.issues
    .map((issue) => `${[path, ...issue.path.map(String)].join(".")}: ${issue.message}`)
    .join("; ");
  return new Error(`Malformed callback/call payload (${issues})`);
}

export class PermissionCoordinator {
  private readonly sessions = new Map<string, SessionState>();
  private readonly closingSessions = new Set<string>();

  async handleServerRequest(
    session: PermissionSessionContext,
    request: AppServerServerRequest,
  ): Promise<JsonObject> {
    if (request.method !== "callback/call") {
      throw new Error(`Unsupported app-server request method: ${request.method}`);
    }
    if (this.closingSessions.has(session.paseoSessionId)) {
      throw new Error(`Session ${session.paseoSessionId} is closing`);
    }

    const parsed = callbackCallSchema.safeParse(request.params);
    if (!parsed.success) throw malformed("params", parsed.error);
    const callback = parsed.data.callback;
    const isParentCallback = callback.sessionId === session.nativeSessionId;
    const isVerifiedChildCallback = session.childSessionIds?.has(callback.sessionId) ?? false;
    if (!isParentCallback && !isVerifiedChildCallback) {
      throw new Error(
        `Callback session ${callback.sessionId} does not match native session ${session.nativeSessionId} or a verified child session`,
      );
    }

    const state = this.sessionState(session.paseoSessionId);
    if (state.byCallback.has(callback.callbackId)) {
      throw new Error(`Duplicate pending callback: ${callback.callbackId}`);
    }

    if (callback.detail.kind === "approval") {
      const pending: ApprovalPending = {
        kind: "approval",
        callbackId: callback.callbackId,
        permissionId: callback.callbackId,
        nativeSessionId: callback.sessionId,
        choices: new Set(callback.detail.choices),
      };
      state.byCallback.set(callback.callbackId, pending);
      state.byPermission.set(pending.permissionId, pending);
      this.emitApproval(session, callback, callback.detail, pending);
    } else {
      const pending: QuestionPending = {
        kind: "question",
        callbackId: callback.callbackId,
        permissionId: callback.callbackId,
        nativeSessionId: callback.sessionId,
        questions: callback.detail.request.questions,
        footerNote: callback.detail.request.footerNote,
      };
      state.byCallback.set(callback.callbackId, pending);
      state.byPermission.set(pending.permissionId, pending);
      this.emitQuestion(session, pending);
    }

    return { callbackId: callback.callbackId, accepted: true };
  }

  async handleProviderResponse(
    session: PermissionSessionContext,
    input: ProviderInput,
  ): Promise<void> {
    if (input.type !== "session.permission") {
      throw new Error(`Unsupported provider input for permission coordination: ${input.type}`);
    }
    const parsed = providerPermissionInputSchema.safeParse(input);
    if (!parsed.success) {
      throw new Error(`Malformed session.permission input: ${parsed.error.issues.map((issue) => issue.message).join("; ")}`);
    }
    if (parsed.data.sessionId !== session.paseoSessionId) {
      throw new Error(
        `Permission response session ${parsed.data.sessionId} does not match Paseo session ${session.paseoSessionId}`,
      );
    }

    const state = this.sessions.get(session.paseoSessionId);
    const pending = state?.byPermission.get(parsed.data.permissionId);
    if (!state || !pending) {
      throw new Error(`No pending permission: ${parsed.data.permissionId}`);
    }

    if (pending.kind === "approval") {
      const resolution = this.approvalResolution(pending, parsed.data.response);
      const output: JsonObject = {
        type: "approval",
        decision: { type: resolution.decision },
        ...(resolution.feedback !== undefined ? { feedback: resolution.feedback } : {}),
      };
      await this.sendResult(session, state, pending, output);
      return;
    }

    const resolution = this.questionResolution(pending, parsed.data.response);
    const cancelled = resolution.kind === "cancel";
    const answers = cancelled ? [] : resolution.answers;
    await this.sendResult(session, state, pending, this.questionOutput(answers, cancelled));
  }

  async closeSession(session: PermissionSessionContext): Promise<void> {
    const state = this.sessions.get(session.paseoSessionId);
    if (!state) return;

    this.sessions.delete(session.paseoSessionId);
    this.closingSessions.add(session.paseoSessionId);
    const pendingCallbacks = [...state.byCallback.values()];
    try {
      const results = await Promise.allSettled(
        pendingCallbacks.map((pending) => {
          const output: JsonObject =
            pending.kind === "approval"
              ? {
                  type: "approval",
                  decision: {
                    type: pending.choices.has("cancel_turn") ? "cancel_turn" : "deny",
                  },
                }
              : this.questionOutput([], true);
          return this.sendResult(session, state, pending, output);
        }),
      );
      const errors = results
        .filter((result): result is PromiseRejectedResult => result.status === "rejected")
        .map((result) => result.reason as unknown);
      if (errors.length > 0) {
        throw new AggregateError(errors, "Failed to settle pending callbacks while closing session");
      }
    } finally {
      this.closingSessions.delete(session.paseoSessionId);
    }
  }

  private sessionState(sessionId: string): SessionState {
    const existing = this.sessions.get(sessionId);
    if (existing) return existing;
    const state: SessionState = { byPermission: new Map(), byCallback: new Map() };
    this.sessions.set(sessionId, state);
    return state;
  }

  private emitApproval(
    session: PermissionSessionContext,
    callback: Callback,
    detail: Extract<Callback["detail"], { kind: "approval" }>,
    pending: ApprovalPending,
  ): void {
    const { effect } = detail;
    const actions = approvalActions
      .filter((action) => pending.choices.has(action.decision))
      .map(({ id, label, behavior, variant }) => ({ id, label, behavior, variant }));
    const description =
      detail.reason ??
      effect.display.message ??
      effect.display.content ??
      effect.display.summary;
    const input = this.effectInput(effect.input);
    const mcp = parseMcpToolName(effect.toolName, session.mcpServerNames);

    session.emit({
      type: "session.permission",
      sessionId: session.paseoSessionId,
      request: {
        id: pending.permissionId,
        name: effect.toolName,
        ...(mcp ? { mcp } : {}),
        kind: "tool",
        title: callback.title,
        description,
        ...(input ? { input } : {}),
        actions,
      },
    });
  }

  private effectInput(input: JsonValue | undefined): JsonObject | undefined {
    if (input === undefined) return undefined;
    return isJsonObject(input) ? input : { value: input };
  }

  private emitQuestion(session: PermissionSessionContext, pending: QuestionPending): void {
    const input: JsonObject = {
      questions: pending.questions.map((question, index) => ({
        id: String(index),
        header: questionHeader(question, index),
        question: question.question,
        options: question.options.map((option) => ({
          label: option.label,
          description: [option.description, option.recommended ? "Recommended" : ""]
            .filter(Boolean)
            .join(" · "),
        })),
        multiSelect: question.multiSelect,
        allowOther: !question.hideOther,
      })),
    };
    const title =
      pending.questions.length === 1
        ? pending.questions[0]!.question
        : `Questions (${pending.questions.length})`;
    const description = [
      pending.footerNote,
      ...pending.questions.map((question) => question.context),
    ].filter((value): value is string => typeof value === "string" && value.length > 0).join("\n\n");
    session.emit({
      type: "session.permission",
      sessionId: session.paseoSessionId,
      request: {
        id: pending.permissionId,
        name: "Question",
        kind: "question",
        title,
        ...(pending.footerNote != null || description ? { description } : {}),
        input,
      },
    });
  }

  private approvalResolution(
    pending: ApprovalPending,
    response: PermissionResponse,
  ): { decision: ApprovalDecision; feedback?: string } {
    if (response.behavior === "allow") {
      if (hasOwn(response, "updatedInput")) {
        throw new Error("Approval updatedInput is not supported");
      }
      if (hasOwn(response, "updatedPermissions")) {
        throw new Error("Approval updatedPermissions are not supported");
      }
    }

    let decision: ApprovalDecision;
    if (response.selectedActionId !== undefined) {
      const action = approvalActions.find((candidate) => candidate.id === response.selectedActionId);
      if (!action || !pending.choices.has(action.decision)) {
        throw new Error(`Permission action was not offered: ${response.selectedActionId}`);
      }
      if (action.behavior !== response.behavior) {
        throw new Error(
          `Permission action ${action.id} requires ${action.behavior}, not ${response.behavior}`,
        );
      }
      if (response.behavior === "deny" && response.interrupt && action.decision !== "cancel_turn") {
        throw new Error("An interrupt response must select cancel-turn");
      }
      decision = action.decision;
    } else if (response.behavior === "allow") {
      decision = "approve";
    } else {
      decision = response.interrupt ? "cancel_turn" : "deny";
    }

    if (!pending.choices.has(decision)) {
      throw new Error(`Approval decision was not offered: ${decision}`);
    }
    return {
      decision,
      ...(response.behavior === "deny" && response.message !== undefined
        ? { feedback: response.message }
        : {}),
    };
  }

  private questionResolution(
    pending: QuestionPending,
    response: PermissionResponse,
  ): { kind: "answer"; answers: NativeAnswer[] } | { kind: "cancel" } {
    if (response.behavior === "deny") {
      if (response.interrupt) {
        throw new Error("Interrupt is not supported for question callbacks");
      }
      return { kind: "cancel" };
    }

    if (hasOwn(response, "updatedPermissions")) {
      throw new Error("Question updatedPermissions are not supported");
    }
    if (response.selectedActionId !== undefined) {
      throw new Error("Question responses require updatedInput.answers, not selectedActionId");
    }
    const parsed = questionAnswersSchema.safeParse(response.updatedInput?.answers);
    if (!parsed.success) {
      throw new Error("Question allow responses require updatedInput.answers");
    }
    const supplied = parsed.data;
    const answers = pending.questions.map((question, index): NativeAnswer => {
      const header = questionHeader(question, index);
      const answer = (supplied[question.question] ?? supplied[header])?.trim();
      if (!answer) throw new Error(`Answer ${header} before submitting`);

      const labels = question.options.map((option) => option.label);
      const isOther = question.multiSelect
        ? splitMultiSelectAnswer(answer, labels).custom !== null
        : !labels.includes(answer);
      if (isOther && question.hideOther) {
        throw new Error("This question does not allow free-text Other answers");
      }
      return { question: question.question, answer, isOther };
    });
    return { kind: "answer", answers };
  }

  private questionOutput(answers: readonly NativeAnswer[], cancelled: boolean): JsonObject {
    const serialized: JsonValue[] = answers.map((answer) => ({
      question: answer.question,
      answer: answer.answer,
      isOther: answer.isOther,
    }));
    return { type: "user_input", result: { answers: serialized, cancelled } };
  }

  private async sendResult(
    session: PermissionSessionContext,
    state: SessionState,
    pending: PendingCallback,
    output: JsonObject,
  ): Promise<void> {
    state.byPermission.delete(pending.permissionId);
    state.byCallback.delete(pending.callbackId);
    if (
      state.byPermission.size === 0 &&
      state.byCallback.size === 0 &&
      this.sessions.get(session.paseoSessionId) === state
    ) {
      this.sessions.delete(session.paseoSessionId);
    }

    try {
      await session.client.request("callback/result", {
        sessionId: pending.nativeSessionId,
        result: { callbackId: pending.callbackId, output },
      });
    } finally {
      this.emitResolved(session, pending.permissionId);
    }
  }

  private emitResolved(session: PermissionSessionContext, permissionId: string): void {
    session.emit({
      type: "session.permission_resolved",
      sessionId: session.paseoSessionId,
      permissionId,
    });
  }
}
