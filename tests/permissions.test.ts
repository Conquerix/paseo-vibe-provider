import type {
  ProviderEvent,
  ProviderInput,
  ProviderPermissionResponse,
} from "@getpaseo/plugin/server/provider";
import { describe, expect, it } from "vitest";
import type {
  AppServerClientLike,
  AppServerServerRequest,
  JsonObject,
} from "../server/contracts.js";
import {
  PermissionCoordinator,
  type PermissionSessionContext,
} from "../server/permissions.js";

type PermissionEvent = Extract<ProviderEvent, { type: "session.permission" }>;
type ResolvedEvent = Extract<ProviderEvent, { type: "session.permission_resolved" }>;

const allChoices = [
  "approve",
  "approve_for_session",
  "approve_permanently",
  "deny",
  "cancel_turn",
];

function approvalCallback({
  callbackId = "callback-1",
  toolName = "bash",
  choices = allChoices,
}: {
  callbackId?: string;
  toolName?: string;
  choices?: string[];
} = {}) {
  return {
    id: `entry-${callbackId}`,
    sessionId: "native-1",
    type: "callback",
    callbackId,
    title: "Run shell",
    state: { status: "open" },
    detail: {
      kind: "approval",
      effect: {
        kind: "shell",
        toolName,
        display: { summary: "Run a command", statusText: "Waiting" },
        input: { command: "ls" },
      },
      requiredPermissions: [],
      choices,
      pathScopeChoices: [],
      relatedEntryId: null,
      reason: "This command needs approval",
    },
  };
}

function questionCallback(
  questions: Array<Record<string, unknown>>,
  callbackId = "question-callback",
) {
  return {
    id: `entry-${callbackId}`,
    sessionId: "native-1",
    type: "callback",
    callbackId,
    title: "Questions",
    state: { status: "open" },
    detail: {
      kind: "user_input",
      request: { questions, footerNote: "Choose carefully" },
      relatedEntryId: null,
    },
  };
}

function question(text: string, labels = ["Yes", "No"]) {
  return {
    question: text,
    header: text.slice(0, 20),
    options: labels.map((label) => ({ label, description: `${label} description` })),
    multiSelect: false,
    hideOther: false,
  };
}

function serverRequest(
  callback: unknown,
  method = "callback/call",
): AppServerServerRequest {
  return { id: 1, method, params: { callback } } as unknown as AppServerServerRequest;
}

function permissionInput(
  permissionId: string,
  response: ProviderPermissionResponse,
): ProviderInput {
  return {
    type: "session.permission",
    sessionId: "paseo-1",
    permissionId,
    response,
  };
}

function permissionEvents(events: ProviderEvent[]): PermissionEvent[] {
  return events.filter((event): event is PermissionEvent => event.type === "session.permission");
}

function resolvedEvents(events: ProviderEvent[]): ResolvedEvent[] {
  return events.filter(
    (event): event is ResolvedEvent => event.type === "session.permission_resolved",
  );
}

function harness() {
  const calls: Array<{ method: string; params: JsonObject | undefined }> = [];
  const events: ProviderEvent[] = [];
  const client: AppServerClientLike = {
    async request<T>(method: string, params?: JsonObject): Promise<T> {
      calls.push({ method, params });
      return { accepted: true } as unknown as T;
    },
    async notify() {},
    async respond() {},
    async close() {},
  };
  const session: PermissionSessionContext = {
    nativeSessionId: "native-1",
    paseoSessionId: "paseo-1",
    client,
    mcpServerNames: ["filesystem"],
    emit: (event) => events.push(event),
  };
  return { calls, events, session, coordinator: new PermissionCoordinator() };
}

describe("PermissionCoordinator approvals", () => {
  it.each([
    ["approve", "approve", "allow"],
    ["approve-for-session", "approve_for_session", "allow"],
    ["approve-permanently", "approve_permanently", "allow"],
    ["deny", "deny", "deny"],
    ["cancel-turn", "cancel_turn", "deny"],
  ] as const)("maps the %s action to %s", async (actionId, decision, behavior) => {
    const { coordinator, session, calls, events } = harness();
    await expect(
      coordinator.handleServerRequest(session, serverRequest(approvalCallback())),
    ).resolves.toEqual({ callbackId: "callback-1", accepted: true });

    const request = permissionEvents(events)[0]!.request;
    expect(request.actions?.map((action) => action.id)).toEqual([
      "approve",
      "approve-for-session",
      "approve-permanently",
      "deny",
      "cancel-turn",
    ]);
    await coordinator.handleProviderResponse(
      session,
      permissionInput(request.id, { behavior, selectedActionId: actionId }),
    );

    expect(calls).toEqual([
      {
        method: "callback/result",
        params: {
          sessionId: "native-1",
          result: {
            callbackId: "callback-1",
            output: { type: "approval", decision: { type: decision } },
          },
        },
      },
    ]);
    expect(resolvedEvents(events)).toEqual([
      { type: "session.permission_resolved", sessionId: "paseo-1", permissionId: request.id },
    ]);
  });

  it("maps default allow, deny with feedback, and interrupt", async () => {
    for (const test of [
      {
        response: { behavior: "allow" } as ProviderPermissionResponse,
        decision: "approve",
        feedback: undefined,
      },
      {
        response: { behavior: "deny", message: "Not safe" } as ProviderPermissionResponse,
        decision: "deny",
        feedback: "Not safe",
      },
      {
        response: { behavior: "deny", interrupt: true } as ProviderPermissionResponse,
        decision: "cancel_turn",
        feedback: undefined,
      },
    ]) {
      const { coordinator, session, calls } = harness();
      await coordinator.handleServerRequest(session, serverRequest(approvalCallback()));
      await coordinator.handleProviderResponse(
        session,
        permissionInput("callback-1", test.response),
      );
      expect(calls[0]?.params).toEqual({
        sessionId: "native-1",
        result: {
          callbackId: "callback-1",
          output: {
            type: "approval",
            decision: { type: test.decision },
            ...(test.feedback !== undefined ? { feedback: test.feedback } : {}),
          },
        },
      });
    }
  });

  it("emits native tool details and parses configured MCP identity", async () => {
    const { coordinator, session, events } = harness();
    await coordinator.handleServerRequest(
      session,
      serverRequest(approvalCallback({ toolName: "mcp__filesystem__read_file" })),
    );

    expect(permissionEvents(events)[0]?.request).toMatchObject({
      id: "callback-1",
      name: "mcp__filesystem__read_file",
      mcp: { server: "filesystem", tool: "read_file" },
      kind: "tool",
      title: "Run shell",
      description: "This command needs approval",
      input: { command: "ls" },
    });
  });

  it("offers only the native choices", async () => {
    const { coordinator, session, events } = harness();
    await coordinator.handleServerRequest(
      session,
      serverRequest(approvalCallback({ choices: ["approve", "deny"] })),
    );
    expect(permissionEvents(events)[0]?.request.actions?.map((action) => action.id)).toEqual([
      "approve",
      "deny",
    ]);
    await expect(
      coordinator.handleProviderResponse(
        session,
        permissionInput("callback-1", { behavior: "deny", interrupt: true }),
      ),
    ).rejects.toThrow("cancel_turn");
  });

  it.each(["updatedInput", "updatedPermissions"] as const)(
    "rejects unsupported approval %s without losing pending state",
    async (field) => {
      const { coordinator, session, calls } = harness();
      await coordinator.handleServerRequest(session, serverRequest(approvalCallback()));
      const response = {
        behavior: "allow",
        [field]: field === "updatedInput" ? {} : [],
      } as ProviderPermissionResponse;

      await expect(
        coordinator.handleProviderResponse(session, permissionInput("callback-1", response)),
      ).rejects.toThrow(field);
      expect(calls).toHaveLength(0);

      await coordinator.handleProviderResponse(
        session,
        permissionInput("callback-1", { behavior: "allow" }),
      );
      expect(calls).toHaveLength(1);
    },
  );

  it("rejects unknown actions and action/behavior mismatches", async () => {
    const { coordinator, session, calls } = harness();
    await coordinator.handleServerRequest(session, serverRequest(approvalCallback()));
    await expect(
      coordinator.handleProviderResponse(
        session,
        permissionInput("callback-1", { behavior: "allow", selectedActionId: "missing" }),
      ),
    ).rejects.toThrow("not offered");
    await expect(
      coordinator.handleProviderResponse(
        session,
        permissionInput("callback-1", { behavior: "allow", selectedActionId: "deny" }),
      ),
    ).rejects.toThrow("requires deny");
    expect(calls).toHaveLength(0);
  });
});

describe("PermissionCoordinator questions", () => {
  it("renders the shared question card and completes every native answer", async () => {
    const { coordinator, session, calls, events } = harness();
    await coordinator.handleServerRequest(
      session,
      serverRequest(
        questionCallback([
          question("First question", ["First A", "First B"]),
          question("Second question", ["Second A", "Second B"]),
        ]),
      ),
    );

    const questions = permissionEvents(events);
    expect(questions).toHaveLength(1);
    const request = questions[0]!.request;
    expect(request).toMatchObject({
      kind: "question",
      title: "Questions (2)",
      description: "Choose carefully",
      input: {
        questions: [
          {
            id: "0",
            header: "First question",
            question: "First question",
            multiSelect: false,
            allowOther: true,
            options: [
              { label: "First A", description: "First A description" },
              { label: "First B", description: "First B description" },
            ],
          },
          {
            id: "1",
            header: "Second question",
            question: "Second question",
            multiSelect: false,
            allowOther: true,
            options: [
              { label: "Second A", description: "Second A description" },
              { label: "Second B", description: "Second B description" },
            ],
          },
        ],
      },
    });
    expect(request.actions).toBeUndefined();
    expect(calls).toHaveLength(0);

    await coordinator.handleProviderResponse(
      session,
      permissionInput(request.id, {
        behavior: "allow",
        updatedInput: {
          ...request.input,
          answers: {
            "First question": "First B",
            "Second question": "A custom answer",
          },
        },
      }),
    );

    expect(calls).toEqual([
      {
        method: "callback/result",
        params: {
          sessionId: "native-1",
          result: {
            callbackId: "question-callback",
            output: {
              type: "user_input",
              result: {
                answers: [
                  { question: "First question", answer: "First B", isOther: false },
                  { question: "Second question", answer: "A custom answer", isOther: true },
                ],
                cancelled: false,
              },
            },
          },
        },
      },
    ]);
    expect(resolvedEvents(events).map((event) => event.permissionId)).toEqual([request.id]);
  });

  it("accepts an Other answer keyed by the question header", async () => {
    const { coordinator, session, calls, events } = harness();
    const freeText = { ...question("Free text"), header: "Response" };
    await coordinator.handleServerRequest(session, serverRequest(questionCallback([freeText])));
    const request = permissionEvents(events)[0]!.request;
    expect(request.title).toBe("Free text");

    await coordinator.handleProviderResponse(
      session,
      permissionInput(request.id, {
        behavior: "allow",
        updatedInput: { answers: { Response: "Typed answer" } },
      }),
    );

    expect(calls[0]?.params).toMatchObject({
      result: {
        output: {
          result: {
            answers: [{ question: "Free text", answer: "Typed answer", isOther: true }],
            cancelled: false,
          },
        },
      },
    });
  });

  it("supports multi-select labels and detects a custom answer", async () => {
    for (const test of [
      { answer: "US, Canada, Mexico", isOther: false },
      { answer: "US, Canada, France", isOther: true },
    ]) {
      const { coordinator, session, calls, events } = harness();
      const multi = {
        ...question("Countries", ["US", "US, Canada", "Mexico"]),
        header: "Countries",
        multiSelect: true,
      };
      await coordinator.handleServerRequest(session, serverRequest(questionCallback([multi])));
      const request = permissionEvents(events)[0]!.request;
      expect(request.input?.questions).toMatchObject([
        { question: "Countries", multiSelect: true, allowOther: true },
      ]);

      await coordinator.handleProviderResponse(
        session,
        permissionInput(request.id, {
          behavior: "allow",
          updatedInput: { answers: { Countries: test.answer } },
        }),
      );

      expect(calls[0]?.params).toMatchObject({
        result: {
          output: {
            result: {
              answers: [{ question: "Countries", answer: test.answer, isOther: test.isOther }],
              cancelled: false,
            },
          },
        },
      });
    }
  });

  it("treats the shared card dismissal as a cancelled native question", async () => {
    const { coordinator, session, calls, events } = harness();
    await coordinator.handleServerRequest(session, serverRequest(questionCallback([question("Question")])));
    const request = permissionEvents(events)[0]!.request;

    await coordinator.handleProviderResponse(
      session,
      permissionInput(request.id, { behavior: "deny", message: "Dismissed by user" }),
    );

    expect(calls[0]?.params).toEqual({
      sessionId: "native-1",
      result: {
        callbackId: "question-callback",
        output: { type: "user_input", result: { answers: [], cancelled: true } },
      },
    });
    expect(resolvedEvents(events).map((event) => event.permissionId)).toEqual([request.id]);
  });

  it("rejects custom answers when Other is hidden but accepts a listed option", async () => {
    const { coordinator, session, calls, events } = harness();
    const hidden = { ...question("Hidden Other"), hideOther: true };
    await coordinator.handleServerRequest(session, serverRequest(questionCallback([hidden])));
    const request = permissionEvents(events)[0]!.request;
    expect(request.input?.questions).toMatchObject([{ allowOther: false }]);

    await expect(
      coordinator.handleProviderResponse(
        session,
        permissionInput(request.id, {
          behavior: "allow",
          updatedInput: { answers: { "Hidden Other": "Not allowed" } },
        }),
      ),
    ).rejects.toThrow("does not allow");
    expect(calls).toHaveLength(0);

    await coordinator.handleProviderResponse(
      session,
      permissionInput(request.id, {
        behavior: "allow",
        updatedInput: { answers: { "Hidden Other": "Yes" } },
      }),
    );
    expect(calls[0]?.params).toMatchObject({
      result: {
        output: {
          result: {
            answers: [{ question: "Hidden Other", answer: "Yes", isOther: false }],
            cancelled: false,
          },
        },
      },
    });
  });

  it("rejects missing answers, unsupported updates, and interruption without settling", async () => {
    const { coordinator, session, calls, events } = harness();
    await coordinator.handleServerRequest(session, serverRequest(questionCallback([question("Question")])));
    const request = permissionEvents(events)[0]!.request;

    await expect(
      coordinator.handleProviderResponse(
        session,
        permissionInput(request.id, { behavior: "allow", updatedInput: { answers: {} } }),
      ),
    ).rejects.toThrow("Answer Question");
    await expect(
      coordinator.handleProviderResponse(
        session,
        permissionInput(request.id, {
          behavior: "allow",
          updatedInput: { answers: { Question: "Yes" } },
          updatedPermissions: [],
        }),
      ),
    ).rejects.toThrow("updatedPermissions");
    await expect(
      coordinator.handleProviderResponse(
        session,
        permissionInput(request.id, { behavior: "deny", interrupt: true }),
      ),
    ).rejects.toThrow("Interrupt");
    expect(calls).toHaveLength(0);
    expect(resolvedEvents(events)).toHaveLength(0);
  });
  it("accepts Vibe context and recommended metadata without leaking it into answers", async () => {
    const { coordinator, session, calls, events } = harness();
    const richQuestion = {
      ...question("Choose color", ["Red", "Blue"]),
      context: "Use the project palette",
      futureQuestionField: "strip",
      options: [
        { label: "Red", description: "Warm", recommended: true, futureOptionField: "strip" },
        { label: "Blue", description: "Cool", recommended: false },
      ],
    };
    const callback = questionCallback([richQuestion]) as JsonObject;
    callback.futureCallbackField = "strip";
    (callback.detail as JsonObject).request = {
      ...(callback.detail as JsonObject).request as JsonObject,
      futureRequestField: "strip",
    };

    await expect(
      coordinator.handleServerRequest(session, serverRequest(callback)),
    ).resolves.toEqual({ callbackId: "question-callback", accepted: true });

    const request = permissionEvents(events)[0]!.request;
    expect(request.description).toBe("Choose carefully\n\nUse the project palette");
    expect(request.input?.questions).toEqual([{
      id: "0",
      header: "Choose color",
      question: "Choose color",
      options: [
        { label: "Red", description: "Warm · Recommended" },
        { label: "Blue", description: "Cool" },
      ],
      multiSelect: false,
      allowOther: true,
    }]);
    await coordinator.handleProviderResponse(
      session,
      permissionInput(request.id, {
        behavior: "allow",
        updatedInput: { answers: { "Choose color": "Blue" } },
      }),
    );
    expect(calls).toEqual([{
      method: "callback/result",
      params: {
        sessionId: "native-1",
        result: {
          callbackId: "question-callback",
          output: {
            type: "user_input",
            result: {
              answers: [{ question: "Choose color", answer: "Blue", isOther: false }],
              cancelled: false,
            },
          },
        },
      },
    }]);
  });
});

describe("PermissionCoordinator validation and cleanup", () => {
  it("tolerates additive approval wire fields while preserving the approval contract", async () => {
    const { coordinator, session, events } = harness();
    const callback = approvalCallback() as JsonObject;
    callback.futureCallbackField = "strip";
    const detail = callback.detail as JsonObject;
    detail.gate = null;
    detail.grantScopes = {};
    detail.futureDetailField = "strip";
    (detail.effect as JsonObject).futureEffectField = "strip";
    ((detail.effect as JsonObject).display as JsonObject).futureDisplayField = "strip";

    await expect(
      coordinator.handleServerRequest(session, serverRequest(callback)),
    ).resolves.toEqual({ callbackId: "callback-1", accepted: true });
    expect(permissionEvents(events)[0]?.request).toMatchObject({
      kind: "tool",
      name: "bash",
      title: "Run shell",
    });
  });

  it("rejects unsupported methods and malformed callbacks explicitly", async () => {
    const { coordinator, session, events } = harness();
    await expect(
      coordinator.handleServerRequest(session, serverRequest({}, "session/unknown")),
    ).rejects.toThrow("Unsupported app-server request method");

    const valid = approvalCallback();
    const { toolName: _toolName, ...effectWithoutName } = valid.detail.effect;
    await expect(
      coordinator.handleServerRequest(
        session,
        serverRequest({
          ...valid,
          detail: {
            ...valid.detail,
            effect: { ...effectWithoutName, tool_name: "bash" },
          },
        }),
      ),
    ).rejects.toThrow("Malformed callback/call payload");
    await expect(
      coordinator.handleServerRequest(session, serverRequest({ callbackId: "missing-fields" })),
    ).rejects.toThrow("Malformed callback/call payload");
    expect(events).toHaveLength(0);
  });

  it("rejects callbacks for a different native session", async () => {
    const { coordinator, session } = harness();
    const callback = { ...approvalCallback(), sessionId: "native-other" };
    await expect(
      coordinator.handleServerRequest(session, serverRequest(callback)),
    ).rejects.toThrow("does not match");
  });

  it("routes a verified child callback through the parent and answers the child", async () => {
    const { coordinator, session, calls, events } = harness();
    session.childSessionIds = new Set(["child-1"]);
    const callback = {
      ...approvalCallback({ callbackId: "child-callback" }),
      sessionId: "child-1",
    };

    await expect(
      coordinator.handleServerRequest(session, serverRequest(callback)),
    ).resolves.toEqual({ callbackId: "child-callback", accepted: true });
    const request = permissionEvents(events)[0]!;
    expect(request.sessionId).toBe("paseo-1");
    await coordinator.handleProviderResponse(
      session,
      permissionInput(request.request.id, { behavior: "allow", selectedActionId: "approve" }),
    );

    expect(calls).toEqual([
      {
        method: "callback/result",
        params: {
          sessionId: "child-1",
          result: {
            callbackId: "child-callback",
            output: { type: "approval", decision: { type: "approve" } },
          },
        },
      },
    ]);

    await expect(
      coordinator.handleServerRequest(
        session,
        serverRequest({ ...callback, callbackId: "unknown-child", sessionId: "child-unknown" }),
      ),
    ).rejects.toThrow("does not match");
  });

  it("settles and clears every pending callback when the session closes", async () => {
    const { coordinator, session, calls, events } = harness();
    await coordinator.handleServerRequest(
      session,
      serverRequest(approvalCallback({ callbackId: "approval-callback" })),
    );
    await coordinator.handleServerRequest(
      session,
      serverRequest(questionCallback([question("Question")], "question-callback")),
    );

    await coordinator.closeSession(session);

    expect(calls).toHaveLength(2);
    expect(calls).toEqual(
      expect.arrayContaining([
        {
          method: "callback/result",
          params: {
            sessionId: "native-1",
            result: {
              callbackId: "approval-callback",
              output: { type: "approval", decision: { type: "cancel_turn" } },
            },
          },
        },
        {
          method: "callback/result",
          params: {
            sessionId: "native-1",
            result: {
              callbackId: "question-callback",
              output: { type: "user_input", result: { answers: [], cancelled: true } },
            },
          },
        },
      ]),
    );
    expect(resolvedEvents(events).map((event) => event.permissionId).sort()).toEqual([
      "approval-callback",
      "question-callback",
    ]);
    await expect(
      coordinator.handleProviderResponse(
        session,
        permissionInput("approval-callback", { behavior: "allow" }),
      ),
    ).rejects.toThrow("No pending permission");
  });
});
