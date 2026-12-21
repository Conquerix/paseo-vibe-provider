import type {
  ProviderEvent,
  ProviderInput,
  ProviderPersistence,
  ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import { describe, expect, it, vi, type Mock } from "vitest";
import type {
  AppServerClientLike,
  AppServerConnectOptions,
  AppServerEventMessage,
  AppServerRequestOptions,
  AppServerServerRequest,
  JsonObject,
  SessionHomeHandle,
  SessionHomeManagerLike,
  SessionHomeRecord,
} from "../server/contracts.js";
import { NativeVibeConnection, type NativeVibeConnectionDeps } from "../server/connection.js";
import { writeNativePersistence } from "../server/persistence.js";
import type { PermissionCoordinator } from "../server/permissions.js";
import { NATIVE_VIBE_CAPABILITIES } from "../server/provider.js";
import type { NativeVibeUsage } from "../server/usage.js";

const catalog = {
  models: [
    {
      id: "model-1",
      label: "Model One",
      thinkingOptions: [{ id: "high", label: "High", isDefault: true }],
      defaultThinkingOptionId: "high",
    },
  ],
  modes: [{ id: "ask", label: "Ask" }],
  thinkingOptions: [{ id: "high", label: "High", isDefault: true }],
  defaultModel: "model-1",
  defaultMode: "ask",
  defaultThinkingOption: "high",
};

function config(overrides: Partial<ProviderSessionConfig> = {}): ProviderSessionConfig {
  return {
    cwd: "/work",
    env: {},
    mcpServers: {},
    settings: {},
    persist: true,
    ...overrides,
  };
}

function homeRecord(sessionId: string): SessionHomeRecord {
  return {
    version: 1,
    sessionId,
    directory: `${sessionId}-directory`,
    agentName: "paseo-test",
    promptHash: "0".repeat(64),
  };
}

function homeHandle(sessionId: string): SessionHomeHandle {
  const record = homeRecord(sessionId);
  return {
    home: `/tmp/${record.directory}`,
    agentName: record.agentName,
    record,
  };
}

function messageEntry(id = "message-1") {
  return {
    id,
    sessionId: "native-1",
    type: "message",
    role: "user",
    content: [{ type: "text", text: "hello" }],
    generationStatus: "completed",
  };
}

interface ConnectionHarness {
  connection: NativeVibeConnection;
  events: ProviderEvent[];
  connectOptions: AppServerConnectOptions[];
  clients: AppServerClientLike[];
  requests: Array<{ method: string; params?: JsonObject; options?: AppServerRequestOptions }>;
  overrides: Map<string, (params?: JsonObject, options?: AppServerRequestOptions) => unknown>;
  homes: {
    create: Mock<(input: { sessionId: string; systemPrompt?: string; importSessionId?: string }) => Promise<SessionHomeHandle>>;
    find: Mock<(input: { sessionId: string; systemPrompt?: string }) => Promise<SessionHomeHandle | undefined>>;
    restore: Mock<(record: SessionHomeRecord) => Promise<SessionHomeHandle>>;
    updatePrompt: Mock<(record: SessionHomeRecord, systemPrompt: string | undefined) => Promise<SessionHomeHandle>>;
    remove: Mock<(sessionId: string) => Promise<void>>;
  };
  permissions: PermissionCoordinator;
  deps: NativeVibeConnectionDeps;
  emitNative(event: AppServerEventMessage): void;
}

interface OpenOverrides {
  config?: ProviderSessionConfig;
  persistence?: ProviderPersistence;
  history?: "replay" | "skip";
}

function makeHarness(): ConnectionHarness {
  const events: ProviderEvent[] = [];
  const connectOptions: AppServerConnectOptions[] = [];
  const clients: AppServerClientLike[] = [];
  const requests: Array<{ method: string; params?: JsonObject; options?: AppServerRequestOptions }> = [];
  const overrides = new Map<string, (params?: JsonObject, options?: AppServerRequestOptions) => unknown>();
  const homes = {
    create: vi.fn(async ({ sessionId }: { sessionId: string }) => homeHandle(sessionId)),
    find: vi.fn(async () => undefined),
    restore: vi.fn(async (record: SessionHomeRecord) => homeHandle(record.sessionId)),
    updatePrompt: vi.fn(async (record: SessionHomeRecord) => homeHandle(record.sessionId)),
    remove: vi.fn(async () => undefined),
  } satisfies SessionHomeManagerLike;
  const permissions = {
    handleServerRequest: vi.fn(async () => ({ callbackId: "callback-1", accepted: true })),
    handleProviderResponse: vi.fn(async () => undefined),
    closeSession: vi.fn(async () => undefined),
  } as unknown as PermissionCoordinator;

  const connect = vi.fn(async (options: AppServerConnectOptions) => {
    connectOptions.push(options);
    const client: AppServerClientLike = {
      async request<T>(method: string, params?: JsonObject, options?: AppServerRequestOptions): Promise<T> {
        requests.push({ method, params, options });
        const override = overrides.get(method);
        if (override) return await override(params, options) as T;
        switch (method) {
          case "session/start":
          case "session/resume":
            return {
              state: {
                session: {
                  id: "native-1",
                  model: "model-1",
                  reasoningEffort: "high",
                  approvalPolicy: { name: "ask" },
                },
                history: [],
              },
            } as T;
          case "turn/start":
            return { turn: { id: "turn-1", status: "in_progress" } } as T;
          case "turn/steer":
            return { accepted: true } as T;
          case "turn/interrupt":
            return { accepted: true } as T;
          case "runtime/read":
            return {
              runtime: {
                config: { activeModel: { alias: "model-1", thinking: "high" } },
                activeApprovalPolicy: { name: "ask" },
              },
            } as T;
          case "session/rewind":
            return { state: { session: { id: "native-1" }, history: [] } } as T;
          case "session/list":
            return {
              items: [{ id: "native-1", cwd: "/work", title: "Native", updatedAt: 1 }],
              nextCursor: null,
            } as T;
          case "session/stop":
            return { closed: true } as T;
          default:
            return {} as T;
        }
      },
      async notify() {},
      async respond() {},
      async close() {},
    };
    clients.push(client);
    return client;
  });

  const deps: NativeVibeConnectionDeps = {
    launch: { command: "vibe-app-server", args: [], env: { PATH: "/usr/bin" } },
    homes,
    index: {
      put: vi.fn(async () => undefined),
      get: vi.fn(async () => undefined),
      list: vi.fn(async () => []),
      remove: vi.fn(async () => undefined),
    },
    connect,
    readCatalog: vi.fn(async () => catalog),
    readAccount: vi.fn(async () => ({
      planKind: "chat",
      planName: "INDIVIDUAL",
      keyScope: "vibe",
      vibeBudgetUsagePercent: 1.25,
    })),
    permissions,
  };
  const connection = new NativeVibeConnection(NATIVE_VIBE_CAPABILITIES, deps);
  connection.onEvent((event) => events.push(event));

  return {
    connection,
    events,
    connectOptions,
    clients,
    requests,
    overrides,
    homes,
    permissions,
    deps,
    emitNative(event: AppServerEventMessage) {
      const options = connectOptions[0];
      if (!options?.onEvent) throw new Error("No native event handler");
      options.onEvent(event);
    },
  };
}

async function openSession(harness: ConnectionHarness, input: OpenOverrides = {}) {
  await harness.connection.send({
    type: "session.open",
    requestId: "open-1",
    sessionId: "paseo-1",
    config: config(),
    history: "skip",
    ...input,
  } as ProviderInput);
}

describe("NativeVibeConnection", () => {
  it("queues open-time events until after session.opened and filters credential overrides", async () => {
    const harness = makeHarness();
    harness.overrides.set("session/start", () => {
      harness.emitNative({
        method: "history/entryAdded",
        params: { sessionId: "native-1", entry: messageEntry() },
      });
      return {
        state: {
          session: { id: "native-1", model: "model-1", approvalPolicy: { name: "ask" } },
          history: [],
        },
      };
    });

    await openSession(harness, {
      config: config({
        env: { MISTRAL_API_KEY: "secret", VIBE_CUSTOM: "override", KEEP: "yes" },
        systemPrompt: "exact prompt",
      }),
    });

    expect(harness.events[0]?.type).toBe("session.opened");
    expect(harness.events.map((event) => event.type)).toContain("timeline.item");
    expect(harness.events.findIndex((event) => event.type === "timeline.item")).toBeGreaterThan(0);
    expect(harness.events.findIndex((event) => event.type === "timeline.item")).toBeLessThan(
      harness.events.findIndex((event) => event.type === "session.ready"),
    );
    const options = harness.connectOptions[0]!;
    expect(options.env.MISTRAL_API_KEY).toBeUndefined();
    expect(options.env.VIBE_CUSTOM).toBeUndefined();
    expect(options.env.KEEP).toBe("yes");
    const homeInput = harness.homes.create.mock.calls[0]![0];
    expect(options.env.VIBE_HOME).toBe(`/tmp/${homeInput.sessionId}-directory`);
    expect(harness.homes.create).toHaveBeenCalledWith(
      expect.objectContaining({ systemPrompt: "exact prompt" }),
    );
  });

  it("does not duplicate resume history delivered both as events and snapshot", async () => {
    const harness = makeHarness();
    const home = homeHandle("paseo-1");
    harness.homes.restore.mockResolvedValue(home);
    harness.overrides.set("session/resume", () => {
      harness.emitNative({
        method: "history/entryAdded",
        params: { sessionId: "native-1", entry: messageEntry() },
      });
      return {
        state: {
          session: { id: "native-1", model: "model-1", approvalPolicy: { name: "ask" } },
          history: [messageEntry()],
        },
      };
    });

    await openSession(harness, {
      persistence: writeNativePersistence("native-1", home.record, "/work"),
      history: "replay",
    });

    expect(harness.events.filter((event) => event.type === "timeline.item")).toHaveLength(1);
    expect(harness.homes.updatePrompt).toHaveBeenCalledWith(home.record, undefined);
    expect(harness.homes.create).not.toHaveBeenCalled();
    expect(harness.requests.find((request) => request.method === "session/agent/update")?.params).toEqual({
      sessionId: "native-1",
      agentName: "paseo-test",
    });
    expect(harness.requests.find((request) => request.method === "session/approvalPolicy/update")?.params).toEqual({
      sessionId: "native-1",
      approvalPolicy: "ask",
    });
  });

  it("correlates buffered children when resume replays parent history", async () => {
    const harness = makeHarness();
    const home = homeHandle("paseo-1");
    harness.homes.restore.mockResolvedValue(home);
    const spawnEntry = {
      id: "spawn-entry",
      sessionId: "native-1",
      toolCallId: "call-spawn",
      type: "effect",
      detail: {
        toolName: "agents.spawn",
        kind: "subagent",
        input: { task: "investigate", agent: "explorer" },
        childSessionId: "child-1",
      },
      state: { status: "completed", outputText: "" },
    };
    harness.overrides.set("session/resume", () => {
      harness.emitNative({
        method: "session/childSessionUpdated",
        params: {
          sessionId: "native-1",
          childSession: {
            id: "child-1",
            name: "researcher",
            agentType: "explorer",
            agentPath: "/root/researcher",
            status: { type: "running", activeTurnId: "turn-child" },
          },
        },
      });
      harness.emitNative({
        method: "turn/started",
        params: {
          sessionId: "child-1",
          turn: { id: "turn-child", status: "in_progress" },
        },
      });
      return {
        state: {
          session: { id: "native-1", model: "model-1", approvalPolicy: { name: "ask" } },
          history: [spawnEntry],
        },
      };
    });

    await openSession(harness, {
      persistence: writeNativePersistence("native-1", home.record, "/work"),
      history: "replay",
    });

    expect(harness.events.filter((event) =>
      event.type === "session.opened" && event.sessionId === "child-1"
    )).toEqual([
      expect.objectContaining({
        sessionId: "child-1",
        parentSessionId: "paseo-1",
        toolCallId: "call-spawn",
      }),
    ]);
    const parentSpawnIndex = harness.events.findIndex((event) =>
      event.type === "timeline.item" && event.item.id === "spawn-entry"
    );
    const childOpenIndex = harness.events.findIndex((event) =>
      event.type === "session.opened" && event.sessionId === "child-1"
    );
    const childTurnIndex = harness.events.findIndex((event) =>
      event.type === "session.turn" && event.sessionId === "child-1"
    );
    expect(parentSpawnIndex).toBeGreaterThanOrEqual(0);
    expect(childOpenIndex).toBeGreaterThan(parentSpawnIndex);
    expect(childTurnIndex).toBeGreaterThan(childOpenIndex);
  });

  it("passes the native ID when importing a session without an indexed home", async () => {
    const harness = makeHarness();
    await openSession(harness, {
      persistence: writeNativePersistence("native-1", undefined, "/work"),
    });

    expect(harness.homes.create).toHaveBeenCalledWith(
      expect.objectContaining({ importSessionId: "native-1" }),
    );
  });

  it("reapplies the requested model and thinking level after resume", async () => {
    const harness = makeHarness();
    const home = homeHandle("paseo-1");
    harness.homes.restore.mockResolvedValue(home);
    harness.overrides.set("runtime/read", () => ({
      runtime: {
        config: { activeModel: { alias: "model-2", thinking: "max" } },
        activeApprovalPolicy: { name: "ask" },
      },
    }));

    await openSession(harness, {
      config: config({ model: "model-2", thinkingOption: "max" }),
      persistence: writeNativePersistence("native-1", home.record, "/work"),
    });

    expect(harness.requests.find((request) => request.method === "config/model/write")?.params).toEqual({
      sessionId: "native-1",
      modelAlias: "model-2",
      reasoningEffort: "max",
      sessionOnly: true,
    });
    expect(harness.events.find((event) => event.type === "session.config")).toMatchObject({
      config: { model: "model-2", thinkingOption: "max", mode: "ask" },
    });
  });

  it("interrupts abandoned turns only for Paseo-owned resumes", async () => {
    const owned = makeHarness();
    const home = homeHandle("paseo-1");
    owned.homes.restore.mockResolvedValue(home);
    await openSession(owned, {
      persistence: writeNativePersistence("native-1", home.record, "/work"),
    });
    expect(owned.requests.find((request) => request.method === "session/resume")?.params).toMatchObject({
      sessionId: "native-1",
      interruptLeftTurn: true,
    });

    const external = makeHarness();
    await openSession(external, {
      persistence: writeNativePersistence("native-1", undefined, "/work"),
    });
    expect(external.requests.find((request) => request.method === "session/resume")?.params).not.toHaveProperty(
      "interruptLeftTurn",
    );
  });

  it("restores a carried-on turn from the resume state", async () => {
    const harness = makeHarness();
    harness.overrides.set("session/resume", () => ({
      state: {
        session: {
          id: "native-1",
          model: "model-1",
          status: { type: "running", activeTurnId: "turn-left" },
          approvalPolicy: { name: "ask" },
        },
        turns: [{ id: "turn-left", status: "in_progress" }],
        history: [],
      },
    }));
    await openSession(harness, {
      persistence: writeNativePersistence("native-1", undefined, "/work"),
    });

    expect(harness.events.filter((event) =>
      event.type === "session.turn" && event.turnId === "turn-left" && event.state === "started"
    )).toHaveLength(1);
    harness.requests.length = 0;
    await harness.connection.send({
      type: "session.interrupt",
      requestId: "interrupt-restored",
      sessionId: "paseo-1",
    });
    expect(harness.requests.map((request) => request.method)).toEqual(["turn/interrupt"]);
    expect(harness.requests[0]?.params).toEqual({
      sessionId: "native-1",
      expectedTurnId: "turn-left",
    });
  });

  it("deduplicates a live announcement for a restored turn", async () => {
    const harness = makeHarness();
    harness.overrides.set("session/resume", () => ({
      state: {
        session: {
          id: "native-1",
          model: "model-1",
          status: { type: "running", activeTurnId: "turn-left" },
          approvalPolicy: { name: "ask" },
        },
        history: [],
      },
    }));
    await openSession(harness, {
      persistence: writeNativePersistence("native-1", undefined, "/work"),
    });

    harness.emitNative({
      method: "turn/started",
      params: {
        sessionId: "native-1",
        turn: { id: "turn-left", status: "in_progress" },
      },
    });

    expect(harness.events.filter((event) =>
      event.type === "session.turn" && event.turnId === "turn-left" && event.state === "started"
    )).toHaveLength(1);
  });

  it("does not restore a turn that completes during session initialization", async () => {
    const harness = makeHarness();
    harness.overrides.set("session/resume", () => ({
      state: {
        session: {
          id: "native-1",
          model: "model-1",
          status: { type: "running", activeTurnId: "turn-left" },
          approvalPolicy: { name: "ask" },
        },
        history: [],
      },
    }));
    vi.mocked(harness.deps.readCatalog).mockImplementation(async () => {
      harness.emitNative({
        method: "turn/completed",
        params: {
          sessionId: "native-1",
          turn: { id: "turn-left", status: "completed" },
        },
      });
      return catalog;
    });
    await openSession(harness, {
      persistence: writeNativePersistence("native-1", undefined, "/work"),
    });

    expect(harness.events.flatMap((event) =>
      event.type === "session.turn" && event.turnId === "turn-left" ? [event.state] : []
    )).toEqual(["started", "completed"]);
    harness.requests.length = 0;
    await harness.connection.send({
      type: "session.interrupt",
      requestId: "interrupt-settled",
      sessionId: "paseo-1",
    });
    expect(harness.requests.map((request) => request.method)).toEqual([]);
  });

  it("pairs a turn that completes before the resume response with a synthetic start", async () => {
    const harness = makeHarness();
    harness.overrides.set("session/resume", () => {
      harness.emitNative({
        method: "turn/completed",
        params: {
          sessionId: "native-1",
          turn: { id: "turn-left", status: "completed" },
        },
      });
      return {
        state: {
          session: {
            id: "native-1",
            model: "model-1",
            approvalPolicy: { name: "ask" },
          },
          history: [],
        },
      };
    });

    await openSession(harness, {
      persistence: writeNativePersistence("native-1", undefined, "/work"),
    });

    expect(harness.events.flatMap((event) =>
      event.type === "session.turn" && event.turnId === "turn-left" ? [event.state] : []
    )).toEqual(["started", "completed"]);

    harness.overrides.set("turn/start", () => ({
      turn: { id: "turn-new", status: "in_progress" },
    }));
    harness.requests.length = 0;
    await harness.connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "message-after-early-completion",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "retry" }] },
      },
    });
    expect(harness.requests.map((request) => request.method)).toEqual(["turn/start"]);
  });

  it("does not restore a turn that completes during post-resume mutations", async () => {
    const harness = makeHarness();
    harness.overrides.set("session/resume", () => ({
      state: {
        session: {
          id: "native-1",
          model: "model-1",
          status: { type: "running", activeTurnId: "turn-left" },
          approvalPolicy: { name: "ask" },
        },
        history: [],
      },
    }));
    harness.overrides.set("session/agent/update", () => {
      harness.emitNative({
        method: "turn/completed",
        params: {
          sessionId: "native-1",
          turn: { id: "turn-left", status: "completed" },
        },
      });
      return {};
    });
    await openSession(harness, {
      persistence: writeNativePersistence("native-1", undefined, "/work"),
    });

    expect(harness.events.flatMap((event) =>
      event.type === "session.turn" && event.turnId === "turn-left" ? [event.state] : []
    )).toEqual(["started", "completed"]);
  });

  it("steers a restored active turn instead of starting a duplicate", async () => {
    const harness = makeHarness();
    harness.overrides.set("session/resume", () => ({
      state: {
        session: {
          id: "native-1",
          model: "model-1",
          status: { type: "running", activeTurnId: "turn-left" },
          approvalPolicy: { name: "ask" },
        },
        history: [],
      },
    }));
    await openSession(harness, {
      persistence: writeNativePersistence("native-1", undefined, "/work"),
    });
    harness.requests.length = 0;

    await harness.connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "message-recovered",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "retry" }] },
      },
    });

    expect(harness.requests.map((request) => request.method)).toEqual(["turn/steer"]);
    expect(harness.requests[0]?.params).toMatchObject({
      sessionId: "native-1",
      expectedTurnId: "turn-left",
      clientUserMessageId: "message-recovered",
      idempotencyKey: "message-recovered",
    });
    expect(harness.events.at(-1)).toMatchObject({
      type: "session.prompt_result",
      result: { type: "steer", turnId: "turn-left" },
    });
  });

  it("keeps normal auto prompts unchanged outside turn recovery", async () => {
    const harness = makeHarness();
    await openSession(harness);
    await harness.connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "message-normal-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "first" }] },
      },
    });
    harness.requests.length = 0;

    await harness.connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "message-normal-2",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "second" }] },
      },
    });

    expect(harness.requests.map((request) => request.method)).toEqual(["turn/start"]);
    expect(harness.events.at(-1)).toMatchObject({
      type: "session.prompt_result",
      result: { type: "turn" },
    });
  });

  it("starts a clean turn when the restored turn ended before steering", async () => {
    const harness = makeHarness();
    harness.overrides.set("session/resume", () => ({
      state: {
        session: {
          id: "native-1",
          model: "model-1",
          status: { type: "running", activeTurnId: "turn-stale" },
          approvalPolicy: { name: "ask" },
        },
        history: [],
      },
    }));
    await openSession(harness, {
      persistence: writeNativePersistence("native-1", undefined, "/work"),
    });
    harness.overrides.set("turn/steer", () => {
      throw Object.assign(new Error("No active turn"), {
        name: "AppServerResponseError",
        code: "conflict",
      });
    });
    harness.overrides.set("turn/start", () => ({
      turn: { id: "turn-new", status: "in_progress" },
    }));
    harness.requests.length = 0;

    await harness.connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "message-after-stale",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "retry" }] },
      },
    });

    expect(harness.requests.map((request) => request.method)).toEqual(["turn/steer", "turn/start"]);
    expect(harness.events.at(-1)).toMatchObject({
      type: "session.prompt_result",
      result: { type: "turn", turnId: "turn-new" },
    });
  });

  it("aborts the original open request when request.cancel targets it", async () => {
    const harness = makeHarness();
    let startOptions: AppServerRequestOptions | undefined;
    const deferred = Promise.withResolvers<unknown>();
    harness.overrides.set("session/start", (_params, options) => {
      startOptions = options;
      return deferred.promise;
    });

    const opening = openSession(harness);
    await vi.waitFor(() => expect(startOptions).toBeDefined());
    await harness.connection.send({ type: "request.cancel", requestId: "open-1" });
    expect(startOptions?.signal?.aborted).toBe(true);
    deferred.resolve({ state: { session: { id: "native-1" }, history: [] } });
    await opening;
  });

  it("prompts, steers, interrupts, configures, and rewinds through native methods", async () => {
    const harness = makeHarness();
    await openSession(harness);
    harness.events.length = 0;

    await harness.connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "message-1",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "hello" }] },
      },
    });
    await harness.connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "message-2",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "steer" }] },
      },
    });
    await harness.connection.send({ type: "session.interrupt", requestId: "interrupt-1", sessionId: "paseo-1" });
    await harness.connection.send({
      type: "session.configure",
      requestId: "configure-1",
      sessionId: "paseo-1",
      changes: { model: "model-1", thinkingOption: "high", mode: "ask" },
    });
    await harness.connection.send({
      type: "session.revert",
      requestId: "revert-1",
      sessionId: "paseo-1",
      token: "message-1",
      scope: "both",
    });

    expect(harness.requests.map((request) => request.method)).toEqual(
      expect.arrayContaining([
        "turn/start",
        "turn/steer",
        "turn/interrupt",
        "config/model/write",
        "session/approvalPolicy/update",
        "runtime/read",
        "session/rewind",
      ]),
    );
    expect(harness.events.map((event) => event.type)).toEqual(
      expect.arrayContaining(["session.prompt_result", "request.completed", "session.config"]),
    );
  });

  it("keeps the parent active turn when child turn events arrive", async () => {
    const harness = makeHarness();
    harness.overrides.set("turn/start", () => ({
      turn: { id: "turn-parent", status: "in_progress" },
    }));
    harness.overrides.set("turn/steer", () => ({
      turn: { id: "turn-parent", status: "in_progress" },
    }));
    await openSession(harness);
    await harness.connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "message-parent",
        delivery: "auto",
        input: { type: "message", content: [{ type: "text", text: "parent" }] },
      },
    });

    harness.emitNative({
      method: "turn/started",
      params: {
        sessionId: "native-1",
        turn: { id: "turn-parent", status: "in_progress" },
      },
    });
    harness.emitNative({
      method: "turn/started",
      params: {
        sessionId: "child-1",
        turn: { id: "turn-child", status: "in_progress" },
      },
    });
    harness.emitNative({
      method: "turn/completed",
      params: {
        sessionId: "child-1",
        turn: { id: "turn-child", status: "completed" },
      },
    });

    await harness.connection.send({
      type: "session.prompt",
      sessionId: "paseo-1",
      prompt: {
        clientMessageId: "message-steer",
        delivery: "steer",
        input: { type: "message", content: [{ type: "text", text: "steer parent" }] },
      },
    });

    expect(harness.requests.find((request) => request.method === "turn/steer")?.params).toEqual({
      sessionId: "native-1",
      expectedTurnId: "turn-parent",
      message: [{ type: "text", text: "steer parent" }],
      clientUserMessageId: "message-steer",
      idempotencyKey: "message-steer",
    });
  });

  it("keeps runtime and account metrics together in either arrival order", async () => {
    const harness = makeHarness();
    const account = Promise.withResolvers<{
      planName?: string;
      vibeBudgetUsagePercent?: number;
    }>();
    harness.deps.readAccount = vi.fn(() => account.promise);
    await openSession(harness);

    harness.emitNative({
      method: "session/statsUpdated",
      params: {
        sessionId: "native-1",
        stats: {
          steps: 2,
          modelCalls: 1,
          sessionPromptTokens: 100,
          sessionCompletionTokens: 10,
          contextTokens: 110,
          lastTurnPromptTokens: 100,
          lastTurnCompletionTokens: 10,
        },
        contextWindow: 1_000,
      },
    });
    account.resolve({ planName: "INDIVIDUAL", vibeBudgetUsagePercent: 2 });
    await vi.waitFor(() => {
      const event = harness.events.filter((event) => event.type === "session.metrics").at(-1);
      if (event?.type !== "session.metrics") throw new Error("Missing account metrics");
      expect(event.metrics).toEqual(expect.arrayContaining([
        expect.objectContaining({ label: "Steps", value: "2" }),
        expect.objectContaining({ label: "Plan", value: "INDIVIDUAL" }),
        expect.objectContaining({ label: "Vibe budget", value: "2.000% used" }),
      ]));
    });

    harness.emitNative({
      method: "session/statsUpdated",
      params: {
        sessionId: "native-1",
        stats: { steps: 3, modelCalls: 2 },
        contextWindow: 1_000,
      },
    });
    const event = harness.events.filter((event) => event.type === "session.metrics").at(-1);
    if (event?.type !== "session.metrics") throw new Error("Missing runtime metrics");
    expect(event.metrics).toEqual(expect.arrayContaining([
      expect.objectContaining({ label: "Steps", value: "3" }),
      expect.objectContaining({ label: "Plan", value: "INDIVIDUAL" }),
      expect.objectContaining({ label: "Vibe budget", value: "2.000% used" }),
    ]));
  });

  it("waits for Vibe's named identity before opening a correlated child", async () => {
    const harness = makeHarness();
    await openSession(harness);
    harness.events.length = 0;
    const announce = (name: string, agentType: string, agentPath: string | null) => harness.emitNative({
      method: "session/childSessionUpdated",
      params: {
        sessionId: "native-1",
        childSession: {
          id: "child-1",
          name,
          agentType,
          agentPath,
          status: { type: "running", activeTurnId: "turn-child" },
        },
      },
    });
    announce("child-5d", "subagent", null);
    harness.emitNative({
      method: "history/entryAdded",
      params: {
        sessionId: "native-1",
        entry: {
          id: "spawn-entry",
          sessionId: "native-1",
          toolCallId: "call-spawn",
          type: "effect",
          detail: {
            toolName: "agents.spawn",
            kind: "subagent",
            input: { task: "investigate", agent: "explorer" },
            childSessionId: "child-1",
          },
          state: { status: "running", outputText: "" },
        },
      },
    });
    harness.emitNative({
      method: "turn/started",
      params: {
        sessionId: "child-1",
        turn: { id: "turn-child", status: "in_progress" },
      },
    });

    expect(harness.events.filter((event) =>
      event.type === "session.opened" || event.type === "session.turn"
    )).toEqual([]);

    announce("researcher", "explorer", "/root/researcher");

    expect(harness.events.filter((event) => event.type === "session.opened")).toEqual([
      expect.objectContaining({
        sessionId: "child-1",
        toolCallId: "call-spawn",
        title: "researcher",
        description: "explorer",
      }),
    ]);
    const openedIndex = harness.events.findIndex((event) => event.type === "session.opened");
    const childTurnIndex = harness.events.findIndex((event) => event.type === "session.turn");
    expect(childTurnIndex).toBeGreaterThan(openedIndex);

    announce("researcher", "explorer", "/root/researcher");
    expect(harness.events.filter((event) => event.type === "session.opened")).toHaveLength(1);
  });

  it("releases an unnamed child at terminal status", async () => {
    const harness = makeHarness();
    await openSession(harness);
    harness.events.length = 0;
    const announce = (status: JsonObject) => harness.emitNative({
      method: "session/childSessionUpdated",
      params: {
        sessionId: "native-1",
        childSession: {
          id: "child-1",
          name: "child-5d",
          agentType: "subagent",
          agentPath: null,
          status,
        },
      },
    });
    announce({ type: "running", activeTurnId: "turn-child" });
    harness.emitNative({
      method: "history/entryAdded",
      params: {
        sessionId: "native-1",
        entry: {
          id: "spawn-entry",
          sessionId: "native-1",
          toolCallId: "call-spawn",
          type: "effect",
          detail: {
            toolName: "agents.spawn",
            kind: "subagent",
            input: { task: "investigate", agent: "explorer" },
            childSessionId: "child-1",
          },
          state: { status: "running", outputText: "" },
        },
      },
    });
    expect(harness.events.filter((event) => event.type === "session.opened")).toEqual([]);

    announce({ type: "archived" });
    announce({ type: "archived" });

    expect(harness.events.filter((event) => event.type === "session.opened")).toHaveLength(1);
    expect(harness.events.filter((event) =>
      event.type === "session.closed" && event.sessionId === "child-1"
    )).toHaveLength(1);
  });

  it("force-releases an unnamed child at the pending-event bound", async () => {
    const harness = makeHarness();
    await openSession(harness);
    harness.events.length = 0;
    harness.emitNative({
      method: "session/childSessionUpdated",
      params: {
        sessionId: "native-1",
        childSession: {
          id: "child-1",
          name: "child-5d",
          agentType: "subagent",
          agentPath: null,
          status: { type: "running", activeTurnId: "turn-child" },
        },
      },
    });
    harness.emitNative({
      method: "history/entryAdded",
      params: {
        sessionId: "native-1",
        entry: {
          id: "spawn-entry",
          sessionId: "native-1",
          toolCallId: "call-spawn",
          type: "effect",
          detail: {
            toolName: "agents.spawn",
            kind: "subagent",
            input: { task: "investigate", agent: "explorer" },
            childSessionId: "child-1",
          },
          state: { status: "running", outputText: "" },
        },
      },
    });

    for (let index = 0; index < 1000; index += 1) {
      harness.emitNative({
        method: "turn/started",
        params: {
          sessionId: "child-1",
          turn: { id: `turn-${index}`, status: "in_progress" },
        },
      });
    }

    expect(harness.events.filter((event) => event.type === "session.opened")).toHaveLength(1);
    expect(harness.events.filter((event) =>
      event.type === "session.turn" && event.sessionId === "child-1"
    )).toHaveLength(1000);
  });

  it("buffers early child events until the parent spawn correlation opens the child", async () => {
    const harness = makeHarness();
    await openSession(harness);
    harness.events.length = 0;
    const announce = (name: string, agentType: string, agentPath: string | null = null) => harness.emitNative({
      method: "session/childSessionUpdated",
      params: {
        sessionId: "native-1",
        childSession: {
          id: "child-1",
          name,
          agentType,
          agentPath,
          status: { type: "running", activeTurnId: "turn-child" },
        },
      },
    });

    announce("child-5d", "subagent");
    harness.emitNative({
      method: "turn/started",
      params: {
        sessionId: "child-1",
        turn: { id: "turn-child", status: "in_progress" },
      },
    });
    harness.emitNative({
      method: "history/entryAdded",
      params: {
        sessionId: "child-1",
        entry: { ...messageEntry("child-message"), sessionId: "child-1", role: "assistant" },
      },
    });
    announce("child-route-probe", "generic", "/root/child-route-probe");

    expect(harness.events.filter((event) =>
      event.type === "session.opened" || event.type === "session.turn" || event.type === "timeline.item"
    )).toEqual([]);

    harness.emitNative({
      method: "history/entryAdded",
      params: {
        sessionId: "native-1",
        entry: {
          id: "spawn-entry",
          sessionId: "native-1",
          toolCallId: "call-spawn",
          type: "effect",
          detail: {
            toolName: "agents.spawn",
            kind: "subagent",
            input: { task: "investigate", agent: "generic" },
            childSessionId: "child-1",
            agentName: "child-route-probe",
          },
          state: { status: "completed", outputText: "" },
        },
      },
    });

    const opened = harness.events.filter((event) => event.type === "session.opened");
    expect(opened).toEqual([expect.objectContaining({
      sessionId: "child-1",
      parentSessionId: "paseo-1",
      toolCallId: "call-spawn",
      title: "child-route-probe",
      description: "generic",
      restoration: "parent",
    })]);
    const openedIndex = harness.events.findIndex((event) => event.type === "session.opened");
    const parentSpawnIndex = harness.events.findIndex((event) =>
      event.type === "timeline.item" && event.item.id === "spawn-entry"
    );
    const childTurnIndex = harness.events.findIndex((event) =>
      event.type === "session.turn" && event.sessionId === "child-1"
    );
    const childMessageIndex = harness.events.findIndex((event) =>
      event.type === "timeline.item" && event.item.id === "child-message"
    );
    expect(parentSpawnIndex).toBeGreaterThanOrEqual(0);
    expect(openedIndex).toBeGreaterThan(parentSpawnIndex);
    expect(childTurnIndex).toBeGreaterThan(openedIndex);
    expect(childMessageIndex).toBeGreaterThan(openedIndex);
    expect(harness.events[childMessageIndex]).toMatchObject({ sessionId: "child-1" });
  });

  it("opens an announced child once under its parent and spawn tool call", async () => {
    const harness = makeHarness();
    expect(NATIVE_VIBE_CAPABILITIES).toContain("session.subsession");
    await openSession(harness);
    harness.events.length = 0;

    harness.emitNative({
      method: "history/entryAdded",
      params: {
        sessionId: "native-1",
        entry: {
          id: "spawn-entry",
          sessionId: "native-1",
          toolCallId: "call-spawn",
          type: "effect",
          detail: {
            toolName: "agents.spawn",
            kind: "subagent",
            input: { task: "investigate", agent: "explorer" },
            childSessionId: "child-1",
          },
          state: { status: "running", outputText: "" },
        },
      },
    });
    const announcement = {
      method: "session/childSessionUpdated",
      params: {
        sessionId: "native-1",
        childSession: {
          id: "child-1",
          name: "researcher",
          agentType: "explorer",
          agentPath: "/root/researcher",
          status: { type: "running", activeTurnId: "turn-child" },
        },
      },
    } as AppServerEventMessage;
    harness.emitNative(announcement);
    harness.emitNative(announcement);

    const opened = harness.events.filter((event) => event.type === "session.opened");
    expect(opened).toEqual([{
      type: "session.opened",
      sessionId: "child-1",
      parentSessionId: "paseo-1",
      toolCallId: "call-spawn",
      capabilities: [],
      restoration: "parent",
      cwd: "/work",
      title: "researcher",
      description: "explorer",
    }]);
  });

  it("routes child timeline, turn, and stats events away from the parent", async () => {
    const harness = makeHarness();
    await openSession(harness);
    harness.emitNative({
      method: "session/childSessionUpdated",
      params: {
        sessionId: "native-1",
        childSession: {
          id: "child-1",
          name: "researcher",
          agentType: "explorer",
          agentPath: "/root/researcher",
          status: { type: "running", activeTurnId: "turn-child" },
        },
      },
    });
    harness.emitNative({
      method: "history/entryAdded",
      params: {
        sessionId: "native-1",
        entry: {
          id: "spawn-entry",
          sessionId: "native-1",
          toolCallId: "call-spawn",
          type: "effect",
          detail: {
            toolName: "agents.spawn",
            kind: "subagent",
            input: { task: "investigate", agent: "explorer" },
            childSessionId: "child-1",
          },
          state: { status: "running", outputText: "" },
        },
      },
    });
    harness.events.length = 0;

    harness.emitNative({
      method: "turn/started",
      params: {
        sessionId: "native-1",
        turn: { id: "turn-parent", status: "in_progress" },
      },
    });
    harness.emitNative({
      method: "turn/started",
      params: {
        sessionId: "child-1",
        turn: { id: "turn-child", status: "in_progress" },
      },
    });
    harness.emitNative({
      method: "history/entryAdded",
      params: {
        sessionId: "child-1",
        entry: { ...messageEntry("child-message"), sessionId: "child-1", role: "assistant" },
      },
    });
    harness.emitNative({
      method: "history/entryAdded",
      params: {
        sessionId: "native-1",
        entry: messageEntry("parent-message"),
      },
    });
    harness.emitNative({
      method: "session/statsUpdated",
      params: {
        sessionId: "child-1",
        stats: { steps: 4 },
        contextWindow: 1_000,
      },
    });
    harness.emitNative({
      method: "turn/completed",
      params: {
        sessionId: "child-1",
        turn: { id: "turn-child", status: "completed" },
      },
    });

    expect(harness.events.find((event) =>
      event.type === "timeline.item" && event.item.id === "child-message"
    )).toMatchObject({ sessionId: "child-1" });
    expect(harness.events.find((event) =>
      event.type === "timeline.item" && event.item.id === "parent-message"
    )).toMatchObject({ sessionId: "paseo-1" });
    expect(harness.events.filter((event) => event.type === "session.turn")).toEqual([
      expect.objectContaining({ sessionId: "paseo-1", turnId: "turn-parent", state: "started" }),
      expect.objectContaining({ sessionId: "child-1", turnId: "turn-child", state: "started" }),
      expect.objectContaining({ sessionId: "child-1", turnId: "turn-child", state: "completed" }),
    ]);
    expect(harness.events.filter((event) =>
      (event.type === "session.usage" || event.type === "session.metrics") &&
      event.sessionId === "child-1"
    )).toHaveLength(2);
    expect(harness.events.some((event) =>
      event.type === "session.metrics" &&
      event.sessionId === "paseo-1" &&
      event.metrics.some((metric) => metric.label === "Steps" && metric.value === "4")
    )).toBe(false);

    await harness.connection.send({
      type: "session.interrupt",
      requestId: "interrupt-parent",
      sessionId: "paseo-1",
    });
    expect(harness.requests.find((request) => request.method === "turn/interrupt")?.params).toEqual({
      sessionId: "native-1",
      expectedTurnId: "turn-parent",
    });

    const eventCount = harness.events.length;
    harness.emitNative({
      method: "turn/started",
      params: {
        sessionId: "child-unannounced",
        turn: { id: "turn-unannounced", status: "in_progress" },
      },
    });
    expect(harness.events).toHaveLength(eventCount);
  });

  it("marks archived and failed children terminal only once", async () => {
    const harness = makeHarness();
    await openSession(harness);
    const announce = (id: string, status: JsonObject) => harness.emitNative({
      method: "session/childSessionUpdated",
      params: {
        sessionId: "native-1",
        childSession: { id, name: id, agentType: "explorer", agentPath: `/root/${id}`, status },
      },
    });
    announce("child-archived", { type: "running", activeTurnId: "turn-archived" });
    announce("child-failed", { type: "running", activeTurnId: "turn-failed" });
    for (const id of ["child-archived", "child-failed"]) {
      harness.emitNative({
        method: "history/entryAdded",
        params: {
          sessionId: "native-1",
          entry: {
            id: `spawn-${id}`,
            sessionId: "native-1",
            toolCallId: `call-${id}`,
            type: "effect",
            detail: {
              toolName: "agents.spawn",
              kind: "subagent",
              input: { task: "investigate", agent: "explorer" },
              childSessionId: id,
            },
            state: { status: "running", outputText: "" },
          },
        },
      });
    }
    harness.events.length = 0;

    announce("child-archived", { type: "archived" });
    announce("child-archived", { type: "archived" });
    announce("child-failed", { type: "failed", message: "child exploded" });
    announce("child-failed", { type: "failed", message: "child exploded" });

    expect(harness.events.filter((event) => event.type === "session.opened")).toEqual([]);
    expect(harness.events.filter((event) =>
      event.type === "session.closed" && event.sessionId === "child-archived"
    )).toHaveLength(1);
    expect(harness.events.filter((event) =>
      event.type === "session.runtime_failed" && event.sessionId === "child-failed"
    )).toEqual([expect.objectContaining({
      error: { message: "child exploded" },
    })]);
  });

  it("tracks announced child sessions for permission callback routing", async () => {
    const harness = makeHarness();
    await openSession(harness);
    harness.emitNative({
      method: "session/childSessionUpdated",
      params: {
        sessionId: "native-1",
        childSession: {
          id: "child-1",
          status: { type: "running", activeTurnId: "turn-child" },
        },
      },
    });
    const request = {
      id: 1,
      method: "callback/call",
      params: { callback: { sessionId: "child-1" } },
    } as AppServerServerRequest;
    const onRequest = harness.connectOptions[0]?.onRequest;
    if (!onRequest) throw new Error("No native request handler");

    await onRequest(request);

    const call = vi.mocked(harness.permissions.handleServerRequest).mock.calls[0]!;
    expect(call[1]).toBe(request);
    expect(call[0].childSessionIds?.has("child-1")).toBe(true);
  });

  it("cleans up a newly created home after a failed open even when persistence is enabled", async () => {
    const harness = makeHarness();
    harness.overrides.set("session/start", () => {
      throw new Error("open failed");
    });

    await openSession(harness, { config: config({ persist: true }) });

    expect(harness.events.at(-1)).toMatchObject({ type: "request.failed", requestId: "open-1" });
    expect(harness.homes.remove).toHaveBeenCalledWith(
      harness.homes.create.mock.calls[0]![0].sessionId,
    );
  });

  it("uses passive catalog clients without changing real session launches", async () => {
    const harness = makeHarness();
    harness.deps.launch = {
      ...harness.deps.launch,
      args: ["--custom-flag"],
    };

    await harness.connection.send({ type: "catalog", requestId: "catalog-1", cwd: "/work" });
    await harness.connection.send({ type: "sessions", requestId: "sessions-1", cwd: "/work" });
    await openSession(harness);

    const passiveArgs = ["--custom-flag", "--no-target-preload", "--disable-external-monitoring"];
    expect(harness.connectOptions.map((options) => options.args)).toEqual([
      passiveArgs,
      passiveArgs,
      ["--custom-flag"],
      passiveArgs,
    ]);
    expect(harness.connectOptions[3]?.env.VIBE_HOME).toBe(harness.connectOptions[2]?.env.VIBE_HOME);
    expect(harness.connectOptions[3]?.env.VIBE_HOME).toEqual(expect.stringMatching(/^\/tmp\/paseo-1-/));
    const sessionCatalogClient = vi.mocked(harness.deps.readCatalog).mock.calls[1]?.[0];
    expect(sessionCatalogClient).not.toBe(harness.clients[0]);
    expect(sessionCatalogClient).not.toBe(harness.clients[2]);
    expect(harness.clients).toHaveLength(4);
  });

  it("does not duplicate existing passive client flags", async () => {
    const harness = makeHarness();
    harness.deps.launch = {
      ...harness.deps.launch,
      args: ["--no-target-preload", "--disable-external-monitoring"],
    };

    await harness.connection.send({ type: "catalog", requestId: "catalog-1", cwd: "/work" });

    expect(harness.connectOptions[0]?.args).toEqual([
      "--no-target-preload",
      "--disable-external-monitoring",
    ]);
  });

  it("includes the indexed home in native session listings", async () => {
    const harness = makeHarness();
    const indexedHome = homeRecord("indexed-home");
    vi.mocked(harness.deps.index.list).mockResolvedValue([
      {
        nativeSessionId: "native-1",
        home: indexedHome,
        cwd: "/work",
        updatedAt: "2026-01-01T00:00:00.000Z",
      },
    ]);

    await harness.connection.send({ type: "sessions", requestId: "sessions-1", cwd: "/work" });

    expect(harness.events[0]).toMatchObject({
      type: "sessions",
      requestId: "sessions-1",
      sessions: [
        {
          persistence: {
            version: 1,
            data: { nativeSessionId: "native-1", home: indexedHome, cwd: "/work" },
          },
        },
      ],
    });
  });

  it("interrupts an abandoned turn only when archiving an owned closed session", async () => {
    const archived = makeHarness();
    const archivedHome = homeHandle("paseo-1");
    archived.homes.restore.mockResolvedValue(archivedHome);
    await archived.connection.send({
      type: "session.archive",
      requestId: "archive-closed-owned",
      persistence: writeNativePersistence("native-1", archivedHome.record, "/work"),
    });
    expect(archived.requests.find((request) => request.method === "session/resume")?.params).toMatchObject({
      interruptLeftTurn: true,
    });

    const unarchived = makeHarness();
    const unarchivedHome = homeHandle("paseo-1");
    unarchived.homes.restore.mockResolvedValue(unarchivedHome);
    await unarchived.connection.send({
      type: "session.unarchive",
      requestId: "unarchive-closed-owned",
      persistence: writeNativePersistence("native-1", unarchivedHome.record, "/work"),
    });
    expect(unarchived.requests.find((request) => request.method === "session/resume")?.params).not.toHaveProperty(
      "interruptLeftTurn",
    );
  });

  it("interrupts the active turn before archiving a live session", async () => {
    const harness = makeHarness();
    await openSession(harness);
    harness.emitNative({
      method: "turn/started",
      params: {
        sessionId: "native-1",
        turn: { id: "turn-parent", status: "in_progress" },
      },
    });
    harness.requests.length = 0;

    await harness.connection.send({
      type: "session.archive",
      requestId: "archive-active",
      persistence: writeNativePersistence("native-1"),
    });

    expect(harness.requests.map((request) => request.method)).toEqual([
      "turn/interrupt",
      "session/archive",
    ]);
    expect(harness.requests[0]?.params).toEqual({
      sessionId: "native-1",
      expectedTurnId: "turn-parent",
    });
    expect(harness.requests[1]?.params).toEqual({
      sessionId: "native-1",
      archived: true,
      requireIdle: false,
    });
  });

  it("does not interrupt for unarchive and still archives when interruption rejects", async () => {
    const harness = makeHarness();
    await openSession(harness);
    harness.emitNative({
      method: "turn/started",
      params: {
        sessionId: "native-1",
        turn: { id: "turn-parent", status: "in_progress" },
      },
    });
    harness.overrides.set("turn/interrupt", () => {
      throw new Error("interrupt rejected");
    });
    harness.requests.length = 0;

    await harness.connection.send({
      type: "session.unarchive",
      requestId: "unarchive-active",
      persistence: writeNativePersistence("native-1"),
    });
    expect(harness.requests.map((request) => request.method)).toEqual(["session/archive"]);
    expect(harness.requests[0]?.params).toMatchObject({ archived: false });

    harness.requests.length = 0;
    await harness.connection.send({
      type: "session.archive",
      requestId: "archive-after-rejected-interrupt",
      persistence: writeNativePersistence("native-1"),
    });
    expect(harness.requests.map((request) => request.method)).toEqual([
      "turn/interrupt",
      "session/archive",
    ]);
    expect(harness.events.at(-1)).toMatchObject({
      type: "request.completed",
      requestId: "archive-after-rejected-interrupt",
    });
  });

  it("rejects closed-session archive without cwd and cleans up non-persisted homes on close", async () => {
    const harness = makeHarness();
    await harness.connection.send({
      type: "session.archive",
      requestId: "archive-1",
      persistence: writeNativePersistence("native-1"),
    });
    expect(harness.events.at(-1)).toMatchObject({ type: "request.failed", requestId: "archive-1" });

    await openSession(harness, { config: config({ persist: false }) });
    await harness.connection.send({ type: "session.close", requestId: "close-1", sessionId: "paseo-1" });
    expect(harness.homes.remove).toHaveBeenCalledWith(
      harness.homes.create.mock.calls[0]![0].sessionId,
    );
    expect(harness.permissions.closeSession).toHaveBeenCalled();
    expect(harness.events.at(-1)).toMatchObject({ type: "request.completed", requestId: "close-1" });
  });

  it("publishes account observations to the usage source and detaches on close", async () => {
    const harness = makeHarness();
    const usage = {
      observe: vi.fn(async () => "vibe.0123456789abcdef0123456789abcdef"),
      detach: vi.fn(),
    };
    harness.deps.usage = usage as unknown as NativeVibeUsage;
    await openSession(harness, { config: config({ env: { USAGE_SETTING: "session" } }) });

    await vi.waitFor(() => {
      expect(usage.observe).toHaveBeenCalledWith(
        "paseo-1",
        expect.objectContaining({
          command: "vibe-app-server",
          env: expect.objectContaining({
            USAGE_SETTING: "session",
            VIBE_HOME: expect.stringMatching(/^\/tmp\/paseo-1-/),
          }),
        }),
        harness.clients[0],
        "native-1",
        expect.objectContaining({ vibeBudgetUsagePercent: 1.25 }),
        "model-1",
      );
    });

    await harness.connection.send({
      type: "session.close",
      requestId: "close-usage",
      sessionId: "paseo-1",
    });
    expect(usage.detach).toHaveBeenCalledWith("paseo-1");
  });
});
