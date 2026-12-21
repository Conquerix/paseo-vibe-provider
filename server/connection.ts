import { createHash } from "node:crypto";
import {
  requireProviderCapabilities,
  type ProviderCatalog,
  type ProviderConfigState,
  type ProviderConnection,
  type ProviderEvent,
  type ProviderInput,
  type ProviderLaunch,
  type ProviderMetric,
  type ProviderPersistence,
  type ProviderSessionConfig,
} from "@getpaseo/plugin/server/provider";
import type {
  AppServerClientLike,
  AppServerConnectOptions,
  AppServerEventMessage,
  JsonObject,
  JsonValue,
  ProviderAccountSummary,
  SessionHomeHandle,
  SessionHomeManagerLike,
  SessionHomeRecord,
  SessionIndexLike,
} from "./contracts.js";
import { toAppServerContent } from "./content.js";
import { clearAppServerEventCache, mapAppServerEvent, mapHistoryEntry } from "./events.js";
import { toAppServerMcpServers } from "./mcp.js";
import { approvalPolicyForMode } from "./modes.js";
import { readNativePersistence, writeNativePersistence } from "./persistence.js";
import type { PermissionCoordinator } from "./permissions.js";
import type { NativeVibeUsage } from "./usage.js";

const CLIENT_INFO = {
  name: "paseo-vibe-provider",
  version: "0.1.0",
  title: "Paseo Vibe Native Provider",
  entrypoint: "cli",
} as const;

const CLIENT_CAPABILITIES: JsonObject = {
  callbackKinds: ["approval", "user_input", "connector_auth"],
  childSessionEvents: true,
  turnSteered: true,
};

const MAX_PENDING_CHILD_EVENTS = 1000;
const PASSIVE_CLIENT_FLAGS = ["--no-target-preload", "--disable-external-monitoring"] as const;
const TURN_ID_HISTORY_LIMIT = 256;

function rememberTurnId(ids: Set<string>, turnId: string): void {
  ids.delete(turnId);
  ids.add(turnId);
  while (ids.size > TURN_ID_HISTORY_LIMIT) {
    const oldest = ids.values().next().value;
    if (!oldest) break;
    ids.delete(oldest);
  }
}

function temporaryClientArgs(args: readonly string[]): string[] {
  return [...args, ...PASSIVE_CLIENT_FLAGS.filter((flag) => !args.includes(flag))];
}

export interface NativeVibeConnectionDeps {
  launch: ProviderLaunch;
  homes: SessionHomeManagerLike;
  index: SessionIndexLike;
  connect(options: AppServerConnectOptions): Promise<AppServerClientLike>;
  readCatalog(client: AppServerClientLike, cwd?: string): Promise<ProviderCatalog>;
  readAccount(client: AppServerClientLike, sessionId: string): Promise<ProviderAccountSummary>;
  permissions: PermissionCoordinator;
  usage?: NativeVibeUsage;
}

interface NativeSession {
  sessionId: string;
  paseoSessionId: string;
  nativeSessionId: string;
  nativeIdConfirmed: boolean;
  client: AppServerClientLike;
  home: SessionHomeHandle;
  config: ProviderSessionConfig;
  persistence: ProviderPersistence;
  catalog: ProviderCatalog;
  mcpServerNames: readonly string[];
  childSessionIds: Set<string>;
  openedChildSessionIds: Set<string>;
  childSessions: Map<string, JsonObject>;
  pendingChildEvents: Map<string, AppServerEventMessage[]>;
  childToolCallIds: Map<string, string>;
  terminalChildSessionIds: Set<string>;
  activeTurnId?: string;
  announcedTurnIds: Set<string>;
  finishedTurnIds: Set<string>;
  recoveryTurnIds: Set<string>;
  actualModel?: string;
  actualMode?: string;
  actualThinking?: string;
  closed: boolean;
  accountLane: Promise<void>;
  runtimeMetrics: ProviderMetric[];
  accountMetrics: ProviderMetric[];
  ready: boolean;
  pendingEvents: ProviderEvent[];
  replayState: JsonObject;
  receivedHistory: boolean;
  emit(event: ProviderEvent): void;
}

type PermissionInput = Extract<ProviderInput, { type: "session.permission" }>;

function record(value: unknown): JsonObject {
  return (value && typeof value === "object" && !Array.isArray(value) ? value : {}) as JsonObject;
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function activeTurnIdFromState(state: JsonObject): string | undefined {
  const direct = optionalString(state.activeTurnId);
  if (direct) return direct;
  const fromStatus = optionalString(record(record(state.session).status).activeTurnId);
  if (fromStatus) return fromStatus;
  const turns = Array.isArray(state.turns) ? state.turns : [];
  for (let index = turns.length - 1; index >= 0; index -= 1) {
    const turn = record(turns[index]);
    if (turn.status === "in_progress") return optionalString(turn.id);
  }
  return undefined;
}

function isMissingActiveTurnError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const code = (error as Error & { code?: string | number }).code;
  return code === "stale_turn" || (code === "conflict" && error.message === "No active turn");
}

function abortError(): Error {
  const error = new Error("Provider request aborted");
  error.name = "AbortError";
  return error;
}

export class NativeVibeConnection implements ProviderConnection {
  readonly version = 1;
  private readonly listeners = new Set<(event: ProviderEvent) => void>();
  private readonly sessions = new Map<string, NativeSession>();
  private readonly pending = new Map<string, AbortController>();
  private closed = false;

  constructor(
    readonly capabilities: readonly string[],
    private readonly deps: NativeVibeConnectionDeps,
  ) {}

  onEvent(listener: (event: ProviderEvent) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async send(input: ProviderInput): Promise<void> {
    if (this.closed) throw new Error("Provider connection is closed");
    requireProviderCapabilities(this.capabilities, input);
    if (input.type === "request.cancel") {
      this.pending.get(input.requestId)?.abort();
      return;
    }
    const requestId = "requestId" in input ? input.requestId : undefined;
    const controller = new AbortController();
    if (requestId) this.pending.set(requestId, controller);
    try {
      await this.dispatch(input, controller.signal);
    } catch (error) {
      this.emitFailure(input, error);
    } finally {
      if (requestId) this.pending.delete(requestId);
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const controller of this.pending.values()) controller.abort();
    this.pending.clear();
    await Promise.all([...this.sessions.values()].map(async (session) => {
      await this.deps.permissions.closeSession(session).catch(() => undefined);
      await this.closeClient(session);
      if (!session.config.persist) {
        await this.deps.homes.remove(session.home.record.sessionId).catch(() => undefined);
        await this.deps.index.remove(session.nativeSessionId).catch(() => undefined);
      }
    }));
    this.sessions.clear();
    clearAppServerEventCache();
    this.listeners.clear();
  }

  private emit(event: ProviderEvent): void {
    if (this.closed) return;
    for (const listener of this.listeners) listener(event);
  }

  private emitSession(session: NativeSession, event: ProviderEvent): void {
    if (!session.ready) {
      session.pendingEvents.push(event);
      return;
    }
    this.emit(event);
  }

  private emitFailure(input: ProviderInput, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    if (input.type === "session.prompt") {
      this.emit({
        type: "session.prompt_result",
        sessionId: input.sessionId,
        clientMessageId: input.prompt.clientMessageId,
        result: { type: "failed", error: { message } },
      });
      return;
    }
    if ("requestId" in input) {
      this.emit({ type: "request.failed", requestId: input.requestId, error: { message } });
      return;
    }
    if ("sessionId" in input) {
      this.emit({ type: "session.runtime_failed", sessionId: input.sessionId, error: { message } });
      return;
    }
    throw error;
  }

  private async dispatch(input: ProviderInput, signal: AbortSignal): Promise<void> {
    switch (input.type) {
      case "catalog":
        await this.catalog(input, signal);
        return;
      case "sessions":
        await this.listSessions(input, signal);
        return;
      case "session.open":
        await this.openSession(input, signal);
        return;
      case "session.prompt":
        await this.prompt(input, signal);
        return;
      case "session.interrupt":
        await this.interrupt(input, signal);
        return;
      case "session.permission":
        await this.permission(input);
        return;
      case "session.configure":
        await this.configure(input, signal);
        return;
      case "session.revert":
        await this.revert(input, signal);
        return;
      case "session.archive":
        await this.archive(input, true, signal);
        return;
      case "session.unarchive":
        await this.archive(input, false, signal);
        return;
      case "session.can_stop_runtime": {
        const session = this.requireSession(input.sessionId);
        this.emit({
          type: "session.can_stop_runtime",
          requestId: input.requestId,
          sessionId: input.sessionId,
          canStop: !session.closed,
        });
        return;
      }
      case "session.close":
        await this.closeSession(input, signal);
        return;
      case "request.cancel":
        this.pending.get(input.requestId)?.abort();
        return;
    }
  }

  private async catalog(
    input: Extract<ProviderInput, { type: "catalog" }>,
    signal: AbortSignal,
  ): Promise<void> {
    const client = await this.temporaryClient(input.cwd ?? process.cwd(), {}, undefined, signal);
    try {
      const catalog = await this.deps.readCatalog(this.withSignal(client, signal), input.cwd);
      if (signal.aborted) throw abortError();
      this.emit({ type: "catalog", requestId: input.requestId, catalog });
    } finally {
      await client.close();
    }
  }

  private async listSessions(
    input: Extract<ProviderInput, { type: "sessions" }>,
    signal: AbortSignal,
  ): Promise<void> {
    const limit = Math.max(1, Math.min(500, input.limit ?? 50));
    const client = await this.temporaryClient(input.cwd ?? process.cwd(), {}, undefined, signal);
    try {
      const scoped = this.withSignal(client, signal);
      const indexed = new Map(
        (await this.deps.index.list()).map((record) => [record.nativeSessionId, record]),
      );
      const query = input.query?.trim().toLowerCase();
      const sessions = [];
      let cursor: string | undefined;
      do {
        const page = record(await scoped.request("session/list", {
          ...(input.cwd ? { cwd: input.cwd } : {}),
          ...(cursor ? { cursor } : {}),
          limit: 500,
          includeArchived: false,
        }));
        const items = Array.isArray(page.items) ? page.items : [];
        for (const value of items) {
          const item = record(value);
          const id = optionalString(item.id);
          if (!id) continue;
          const title = optionalString(item.title);
          const preview = optionalString(item.preview);
          if (query && !`${id}\n${title ?? ""}\n${preview ?? ""}`.toLowerCase().includes(query)) {
            continue;
          }
          const updated = typeof item.updatedAt === "number" ? item.updatedAt : Date.now();
          const indexedSession = indexed.get(id);
          sessions.push({
            persistence: writeNativePersistence(
              id,
              indexedSession?.home,
              indexedSession?.cwd ?? optionalString(item.cwd) ?? input.cwd,
            ),
            cwd: optionalString(item.cwd) ?? input.cwd ?? "",
            ...(title ? { title } : {}),
            updatedAt: new Date(updated).toISOString(),
          });
          if (sessions.length >= limit) break;
        }
        cursor = optionalString(page.nextCursor) ?? undefined;
        if (sessions.length >= limit) break;
      } while (cursor);
      this.emit({ type: "sessions", requestId: input.requestId, sessions });
    } finally {
      await client.close();
    }
  }

  private async openSession(
    input: Extract<ProviderInput, { type: "session.open" }>,
    signal: AbortSignal,
  ): Promise<void> {
    if (this.sessions.has(input.sessionId)) throw new Error("Session already exists");
    const saved = readNativePersistence(input.persistence);
    const { handle: home, created: homeCreated } = await this.homeFor(
      saved?.data.nativeSessionId ?? input.sessionId,
      input.config.systemPrompt,
      saved?.data.home,
      saved?.data.nativeSessionId,
    );
    const session: NativeSession = {
      sessionId: input.sessionId,
      paseoSessionId: input.sessionId,
      nativeSessionId: saved?.data.nativeSessionId ?? input.sessionId,
      nativeIdConfirmed: Boolean(saved?.data.nativeSessionId),
      client: undefined as unknown as AppServerClientLike,
      home,
      config: input.config,
      persistence: writeNativePersistence(
        saved?.data.nativeSessionId ?? input.sessionId,
        home.record,
        input.config.cwd,
      ),
      catalog: { models: [], modes: [], thinkingOptions: [] },
      mcpServerNames: Object.keys(input.config.mcpServers),
      childSessionIds: new Set(),
      openedChildSessionIds: new Set(),
      childSessions: new Map(),
      pendingChildEvents: new Map(),
      childToolCallIds: new Map(),
      terminalChildSessionIds: new Set(),
      announcedTurnIds: new Set(),
      finishedTurnIds: new Set(),
      recoveryTurnIds: new Set(),
      closed: false,
      accountLane: Promise.resolve(),
      runtimeMetrics: [],
      accountMetrics: [],
      ready: false,
      pendingEvents: [],
      replayState: {},
      receivedHistory: false,
      emit: (event) => this.emitSession(session, event),
    };
    try {
      await this.connectSession(session, signal);
      await this.initializeSession(
        session,
        input,
        saved?.data.nativeSessionId,
        Boolean(saved?.data.home),
        signal,
      );
      this.sessions.set(input.sessionId, session);
      this.emit({
        type: "session.opened",
        requestId: input.requestId,
        sessionId: input.sessionId,
        capabilities: this.capabilities,
        restoration: "core",
        persistence: session.persistence,
        ...(input.config.title ? { title: input.config.title } : {}),
        cwd: input.config.cwd,
      });
      this.emit({
        type: "session.persistence",
        sessionId: input.sessionId,
        persistence: session.persistence,
      });
      this.emit({ type: "session.config", sessionId: input.sessionId, config: this.configState(session) });
      session.ready = true;
      for (const event of session.pendingEvents) this.emit(event);
      session.pendingEvents = [];
      if (input.history === "replay" && !session.receivedHistory) this.replay(session);
      this.emit({ type: "session.ready", requestId: input.requestId, sessionId: input.sessionId });
      void this.publishAccount(session);
    } catch (error) {
      if (session.client) await session.client.close().catch(() => undefined);
      if (homeCreated) await this.deps.homes.remove(home.record.sessionId).catch(() => undefined);
      throw error;
    }
  }

  private async homeFor(
    sessionId: string,
    systemPrompt: string | undefined,
    savedHome: SessionHomeRecord | undefined,
    importSessionId?: string,
  ): Promise<{ handle: SessionHomeHandle; created: boolean }> {
    const promptHash = createHash("sha256").update(systemPrompt ?? "", "utf8").digest("hex");
    if (savedHome) {
      const handle = savedHome.promptHash === promptHash
        ? await this.deps.homes.restore(savedHome)
        : await this.deps.homes.updatePrompt(savedHome, systemPrompt);
      return { handle, created: false };
    }
    const homeSessionId = `${sessionId}-${promptHash.slice(0, 12)}`;
    const existing = await this.deps.homes.find({ sessionId: homeSessionId, systemPrompt });
    if (existing) return { handle: existing, created: false };
    const handle = await this.deps.homes.create({
      sessionId: homeSessionId,
      systemPrompt,
      ...(importSessionId ? { importSessionId } : {}),
    });
    return { handle, created: true };
  }

  private async connectSession(session: NativeSession, signal: AbortSignal): Promise<void> {
    const config = session.config;
    session.client = await this.deps.connect({
      command: this.deps.launch.command,
      args: this.deps.launch.args,
      env: this.sessionEnvironment(config.env, session.home.home),
      cwd: config.cwd,
      ...(config.wrap ? { wrap: config.wrap } : {}),
      clientInfo: CLIENT_INFO,
      capabilities: CLIENT_CAPABILITIES,
      onEvent: (event) => this.handleNativeEvent(session, event),
      onRequest: (request) => {
        const callbackSessionId = optionalString(record(record(request.params).callback).sessionId);
        if (!session.nativeIdConfirmed && callbackSessionId) {
          session.nativeSessionId = callbackSessionId;
        }
        return this.deps.permissions.handleServerRequest(session, request);
      },
      onClose: (error) => {
        if (!session.closed && !this.closed) {
          this.emitSession(session, {
            type: "session.runtime_failed",
            sessionId: session.sessionId,
            error: { message: error?.message ?? "App server process exited" },
          });
        }
      },
    });
    if (signal.aborted) {
      await session.client.close();
      throw abortError();
    }
  }

  private sessionEnvironment(overrides: Readonly<Record<string, string>>, home: string): Record<string, string> {
    const env = { ...this.deps.launch.env, ...overrides };
    for (const key of Object.keys(env)) {
      if (key === "MISTRAL_API_KEY" || key.startsWith("VIBE_")) delete env[key];
    }
    env.VIBE_HOME = home;
    return env;
  }

  private async initializeSession(
    session: NativeSession,
    input: Extract<ProviderInput, { type: "session.open" }>,
    savedNativeId: string | undefined,
    interruptLeftTurn: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const client = session.client;
    const agentConfig: JsonObject = {
      cwd: input.config.cwd,
      agent: session.home.agentName,
      approvalPolicy: approvalPolicyForMode(input.config.mode),
      trustWorkspace: false,
      mcpServers: toAppServerMcpServers(input.config.mcpServers),
    };
    let response: JsonObject;
    let mutationRuntime: JsonObject | undefined;
    if (savedNativeId) {
      response = record(await client.request("session/resume", {
        sessionId: savedNativeId,
        agentConfig,
        // Only a Paseo-owned isolated home may have its abandoned turn ended.
        // First-time external imports keep Vibe's normal carry-on and ownership checks.
        ...(interruptLeftTurn ? { interruptLeftTurn: true } : {}),
      }, { signal }));
      const resumeState = record(response.state);
      session.nativeSessionId = optionalString(record(resumeState.session).id) ?? savedNativeId;
      session.nativeIdConfirmed = true;
      // Restore before mutation round trips so a completion cannot become an orphan event.
      this.restoreActiveTurn(session, resumeState);
      // Resume restores the session's pinned agent, model, and thinking instead of
      // adopting agentConfig. Reapply every explicit Paseo choice, then read back
      // the runtime so imported sessions and changed prompts cannot report stale state.
      await client.request("session/agent/update", {
        sessionId: savedNativeId,
        agentName: session.home.agentName,
      }, { signal });
      if (input.config.model !== undefined || input.config.thinkingOption !== undefined) {
        await client.request("config/model/write", {
          sessionId: savedNativeId,
          ...(input.config.model !== undefined ? { modelAlias: input.config.model } : {}),
          ...(input.config.thinkingOption !== undefined ? { reasoningEffort: input.config.thinkingOption } : {}),
          sessionOnly: true,
        }, { signal });
      }
      await client.request("session/approvalPolicy/update", {
        sessionId: savedNativeId,
        approvalPolicy: approvalPolicyForMode(input.config.mode),
      }, { signal });
      mutationRuntime = record(record(await client.request("runtime/read", {
        sessionId: savedNativeId,
      }, { signal })).runtime);
    } else {
      response = record(await client.request("session/start", {
        agentConfig,
        ...(input.config.title ? { title: input.config.title } : {}),
        ...(input.config.model ? { model: input.config.model } : {}),
        ...(input.config.thinkingOption ? { reasoningEffort: input.config.thinkingOption } : {}),
        sessionOnly: true,
      }, { signal }));
    }
    const state = record(response.state);
    const native = record(state.session);
    const nativeSessionId = optionalString(native.id) ?? savedNativeId;
    if (!nativeSessionId) throw new Error("App server did not return a native session ID");
    session.nativeSessionId = nativeSessionId;
    session.nativeIdConfirmed = true;
    if (!savedNativeId) this.restoreActiveTurn(session, state);
    session.persistence = writeNativePersistence(nativeSessionId, session.home.record, input.config.cwd);
    session.catalog = await this.readSessionCatalog(session, signal);
    session.actualModel = optionalString(native.model) ?? input.config.model ?? session.catalog.defaultModel;
    session.actualMode =
      (typeof native.approvalPolicy === "string"
        ? native.approvalPolicy
        : optionalString(record(native.approvalPolicy).name)) ??
      input.config.mode ??
      session.catalog.defaultMode;
    session.actualThinking =
      optionalString(native.reasoningEffort) ??
      input.config.thinkingOption ??
      session.catalog.defaultThinkingOption;
    session.replayState = state;
    if (mutationRuntime) this.applyRuntime(session, mutationRuntime);
    await this.deps.index.put({
      nativeSessionId,
      home: session.home.record,
      cwd: input.config.cwd,
      ...(input.config.title ? { title: input.config.title } : {}),
    });
  }

  private restoreActiveTurn(session: NativeSession, state: JsonObject): void {
    const turnId = activeTurnIdFromState(state);
    if (!turnId || session.finishedTurnIds.has(turnId)) return;
    rememberTurnId(session.recoveryTurnIds, turnId);
    // A live announcement wins and must not be duplicated.
    if (session.activeTurnId || session.announcedTurnIds.has(turnId)) return;
    rememberTurnId(session.announcedTurnIds, turnId);
    session.activeTurnId = turnId;
    session.emit({
      type: "session.turn",
      sessionId: session.sessionId,
      turnId,
      state: "started",
    });
  }

  private replay(session: NativeSession): void {
    const history = Array.isArray(session.replayState.history) ? session.replayState.history : [];
    for (const value of history) {
      const item = mapHistoryEntry(record(value), session.mcpServerNames);
      if (!item) continue;
      this.emit({ type: "timeline.item", sessionId: session.sessionId, item });
      const detail = record(record(item).detail);
      const childSessionId = optionalString(detail.childSessionId);
      const toolCallId = optionalString(record(item).callId);
      if (detail.type === "sub_agent" && childSessionId && toolCallId) {
        session.childToolCallIds.set(childSessionId, toolCallId);
        this.openCorrelatedChild(session, childSessionId);
      }
    }
  }

  private async prompt(
    input: Extract<ProviderInput, { type: "session.prompt" }>,
    signal: AbortSignal,
  ): Promise<void> {
    const session = this.requireSession(input.sessionId);
    if (input.prompt.input.type !== "message") {
      throw new Error("Only message prompts are supported by native-vibe");
    }
    const message = toAppServerContent(input.prompt.input.content);
    const shouldRecover = input.prompt.delivery === "auto" &&
      session.activeTurnId !== undefined &&
      session.recoveryTurnIds.has(session.activeTurnId);
    if (input.prompt.delivery === "steer" || shouldRecover) {
      const expectedTurnId = session.activeTurnId;
      if (!expectedTurnId) throw new Error("There is no active turn to steer");
      try {
        const response = record(await session.client.request("turn/steer", {
          sessionId: session.nativeSessionId,
          expectedTurnId,
          message,
          clientUserMessageId: input.prompt.clientMessageId,
          idempotencyKey: input.prompt.clientMessageId,
        }, { signal }));
        const turnId = optionalString(record(response.turn).id) ?? expectedTurnId;
        this.emit({
          type: "session.prompt_result",
          sessionId: session.sessionId,
          clientMessageId: input.prompt.clientMessageId,
          result: { type: "steer", turnId },
        });
        return;
      } catch (error) {
        if (input.prompt.delivery !== "auto" || !isMissingActiveTurnError(error)) throw error;
        const activeTurnId = optionalString(
          record((error as Error & { data?: JsonValue }).data).activeTurnId,
        );
        rememberTurnId(session.finishedTurnIds, expectedTurnId);
        session.recoveryTurnIds.delete(expectedTurnId);
        if (activeTurnId) rememberTurnId(session.recoveryTurnIds, activeTurnId);
        session.activeTurnId = activeTurnId;
        // A different active turn still needs explicit recovery. Only a confirmed
        // idle session may fall through to a new turn without duplicating input.
        if (activeTurnId) throw error;
      }
    }
    const response = record(await session.client.request("turn/start", {
      sessionId: session.nativeSessionId,
      message,
      clientUserMessageId: input.prompt.clientMessageId,
      idempotencyKey: input.prompt.clientMessageId,
    }, { signal }));
    const turn = record(response.turn);
    const turnId = optionalString(turn.id);
    if (!turnId) throw new Error("App server did not return a turn ID");
    session.activeTurnId = turnId;
    this.emit({
      type: "session.prompt_result",
      sessionId: session.sessionId,
      clientMessageId: input.prompt.clientMessageId,
      result: { type: "turn", turnId },
    });
  }

  private async interrupt(
    input: Extract<ProviderInput, { type: "session.interrupt" }>,
    signal: AbortSignal,
  ): Promise<void> {
    const session = this.requireSession(input.sessionId);
    if (session.activeTurnId) {
      await session.client.request("turn/interrupt", {
        sessionId: session.nativeSessionId,
        expectedTurnId: session.activeTurnId,
      }, { signal });
    }
    this.emit({ type: "request.completed", requestId: input.requestId });
  }

  private async permission(input: PermissionInput): Promise<void> {
    const session = this.requireSession(input.sessionId);
    await this.deps.permissions.handleProviderResponse(session, input);
  }

  private async configure(
    input: Extract<ProviderInput, { type: "session.configure" }>,
    signal: AbortSignal,
  ): Promise<void> {
    const session = this.requireSession(input.sessionId);
    const changes = input.changes;
    if (Object.keys(changes.providerOptions ?? {}).length || Object.keys(changes.settings ?? {}).length) {
      throw new Error("native-vibe does not expose custom provider options");
    }
    const model = changes.model === null
      ? session.catalog.defaultModel
      : changes.model;
    const thinking = changes.thinkingOption === null
      ? session.catalog.defaultThinkingOption
      : changes.thinkingOption;
    if (model !== undefined || thinking !== undefined) {
      await session.client.request("config/model/write", {
        sessionId: session.nativeSessionId,
        ...(model !== undefined ? { modelAlias: model } : {}),
        ...(thinking !== undefined ? { reasoningEffort: thinking } : {}),
        sessionOnly: true,
      }, { signal });
    }
    if (changes.mode !== undefined) {
      const mode = changes.mode === null ? session.catalog.defaultMode : changes.mode;
      await session.client.request("session/approvalPolicy/update", {
        sessionId: session.nativeSessionId,
        approvalPolicy: approvalPolicyForMode(mode),
      }, { signal });
    }
    const runtime = record(await session.client.request("runtime/read", {
      sessionId: session.nativeSessionId,
    }, { signal }));
    this.applyRuntime(session, record(runtime.runtime));
    this.emit({ type: "session.config", sessionId: session.sessionId, config: this.configState(session) });
    this.emit({ type: "request.completed", requestId: input.requestId });
  }

  private applyRuntime(session: NativeSession, runtime: JsonObject): void {
    const config = record(runtime.config);
    const activeModel = record(config.activeModel);
    session.actualModel = optionalString(config.activeModel) ?? optionalString(activeModel.alias) ?? session.actualModel;
    session.actualThinking =
      optionalString(activeModel.thinking) ??
      optionalString(activeModel.reasoningEffort) ??
      session.actualThinking;
    session.actualMode =
      (typeof runtime.activeApprovalPolicy === "string"
        ? runtime.activeApprovalPolicy
        : optionalString(record(runtime.activeApprovalPolicy).name)) ??
      session.actualMode;
  }

  private configState(session: NativeSession): ProviderConfigState {
    const model = session.actualModel ?? session.catalog.defaultModel;
    const selected = session.catalog.models.find(
      (candidate) => candidate.id === model || candidate.aliases?.includes(model ?? ""),
    );
    return {
      ...(model ? { model } : {}),
      ...(session.actualMode ? { mode: session.actualMode } : {}),
      ...(session.actualThinking ? { thinkingOption: session.actualThinking } : {}),
      models: session.catalog.models,
      modes: session.catalog.modes,
      thinkingOptions: selected?.thinkingOptions ?? session.catalog.thinkingOptions ?? [],
      providerOptions: {},
    };
  }

  private async revert(
    input: Extract<ProviderInput, { type: "session.revert" }>,
    signal: AbortSignal,
  ): Promise<void> {
    const session = this.requireSession(input.sessionId);
    if (typeof input.token !== "string") throw new Error("native-vibe rewind tokens are entry IDs");
    const response = record(await session.client.request("session/rewind", {
      sessionId: session.nativeSessionId,
      entryId: input.token,
      restoreFiles: input.scope !== "conversation",
      inplace: true,
    }, { signal }));
    clearAppServerEventCache(session.sessionId);
    const state = record(response.state);
    const history = Array.isArray(state.history) ? state.history : [];
    for (const value of history) {
      const item = mapHistoryEntry(record(value), session.mcpServerNames);
      if (item) this.emit({ type: "timeline.item", sessionId: session.sessionId, item });
    }
    this.emit({ type: "request.completed", requestId: input.requestId });
  }

  private async archive(
    input: Extract<ProviderInput, { type: "session.archive" | "session.unarchive" }>,
    archived: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    const saved = readNativePersistence(input.persistence);
    if (!saved) throw new Error("native-vibe archive requires provider persistence");
    const existing = [...this.sessions.values()].find(
      (session) => session.nativeSessionId === saved.data.nativeSessionId,
    );
    if (existing) {
      if (archived && existing.activeTurnId) {
        await existing.client.request("turn/interrupt", {
          sessionId: existing.nativeSessionId,
          expectedTurnId: existing.activeTurnId,
        }, { signal }).catch(() => undefined);
      }
      await existing.client.request("session/archive", {
        sessionId: existing.nativeSessionId,
        archived,
        requireIdle: false,
      }, { signal });
      this.emit({ type: "request.completed", requestId: input.requestId });
      return;
    }
    const cwd = saved.data.cwd;
    if (!cwd) throw new Error("Archive persistence is missing cwd");
    const { handle: home, created: temporaryHome } = await this.homeFor(
      saved.data.nativeSessionId,
      "",
      saved.data.home,
      saved.data.nativeSessionId,
    );
    let client: AppServerClientLike | undefined;
    try {
      client = await this.deps.connect({
        command: this.deps.launch.command,
        args: this.deps.launch.args,
        env: this.sessionEnvironment({}, home.home),
        cwd,
        clientInfo: CLIENT_INFO,
        capabilities: CLIENT_CAPABILITIES,
      });
      await client.request("session/resume", {
        sessionId: saved.data.nativeSessionId,
        agentConfig: {
          cwd,
          agent: home.agentName,
          approvalPolicy: "ask",
          mcpServers: [],
        },
        ...(archived && saved.data.home ? { interruptLeftTurn: true } : {}),
      }, { signal });
      await client.request("session/archive", {
        sessionId: saved.data.nativeSessionId,
        archived,
        requireIdle: false,
      }, { signal });
      this.emit({ type: "request.completed", requestId: input.requestId });
    } finally {
      if (client) await client.close();
      if (temporaryHome) await this.deps.homes.remove(home.record.sessionId).catch(() => undefined);
    }
  }

  private async closeSession(
    input: Extract<ProviderInput, { type: "session.close" }>,
    signal: AbortSignal,
  ): Promise<void> {
    const session = this.requireSession(input.sessionId);
    await this.deps.permissions.closeSession(session);
    if (session.activeTurnId) {
      await session.client.request("turn/interrupt", {
        sessionId: session.nativeSessionId,
        expectedTurnId: session.activeTurnId,
      }, { signal }).catch(() => undefined);
    }
    await session.client.request("session/stop", {
      sessionId: session.nativeSessionId,
      reason: "exit",
    }, { signal }).catch(() => undefined);
    await this.closeClient(session);
    clearAppServerEventCache(session.sessionId);
    this.sessions.delete(session.sessionId);
    if (!session.config.persist) {
      await this.deps.homes.remove(session.home.record.sessionId);
      await this.deps.index.remove(session.nativeSessionId);
    }
    for (const childSessionId of session.childSessionIds) {
      clearAppServerEventCache(childSessionId);
      if (!session.openedChildSessionIds.has(childSessionId) || session.terminalChildSessionIds.has(childSessionId)) {
        continue;
      }
      session.terminalChildSessionIds.add(childSessionId);
      this.emit({ type: "session.closed", sessionId: childSessionId });
    }
    session.pendingChildEvents.clear();
    this.emit({ type: "session.closed", sessionId: session.sessionId });
    this.emit({ type: "request.completed", requestId: input.requestId });
  }

  private async closeClient(session: NativeSession): Promise<void> {
    if (session.closed) return;
    session.closed = true;
    this.deps.usage?.detach(session.sessionId);
    await session.client.close();
  }

  private requireSession(sessionId: string): NativeSession {
    const session = this.sessions.get(sessionId);
    if (!session || session.closed) throw new Error(`Unknown session: ${sessionId}`);
    return session;
  }

  private handleNativeEvent(session: NativeSession, event: AppServerEventMessage): void {
    const eventSessionId = optionalString(event.params.sessionId);
    if (!session.nativeIdConfirmed && eventSessionId) {
      session.nativeSessionId = eventSessionId;
    }
    // Child sessions share the parent's app-server connection. Keep their events
    // in the child provider-session namespace and never let them replace the
    // parent turn used for steering, interruption, and shutdown.
    const isParentSessionEvent = !eventSessionId || eventSessionId === session.nativeSessionId;
    if (!isParentSessionEvent) {
      if (session.openedChildSessionIds.has(eventSessionId!)) {
        this.emitChildEvent(session, eventSessionId!, event);
      } else {
        this.bufferChildEvent(session, eventSessionId!, event);
      }
      return;
    }

    if (event.method === "history/entryAdded") session.receivedHistory = true;
    const startedTurnId = event.method === "turn/started"
      ? optionalString(record(record(event.params).turn).id)
      : undefined;
    const duplicateTurnStarted = startedTurnId
      ? session.announcedTurnIds.has(startedTurnId) || session.finishedTurnIds.has(startedTurnId)
      : false;
    if (startedTurnId && !session.finishedTurnIds.has(startedTurnId)) {
      rememberTurnId(session.announcedTurnIds, startedTurnId);
      session.activeTurnId = startedTurnId;
    }
    if (event.method === "turn/completed") {
      const turnId = optionalString(record(record(event.params).turn).id);
      if (turnId && !session.ready && !session.announcedTurnIds.has(turnId) && !session.finishedTurnIds.has(turnId)) {
        // Vibe can flush a carried-on turn's terminal notification before the
        // session/resume response. Its start happened while Paseo was down, so
        // pair the terminal event with a synthetic start instead of an orphan.
        // Do not mark the turn active or recovered: it has already finished.
        rememberTurnId(session.announcedTurnIds, turnId);
        session.emit({
          type: "session.turn",
          sessionId: session.sessionId,
          turnId,
          state: "started",
        });
      }
      if (turnId) {
        rememberTurnId(session.finishedTurnIds, turnId);
        session.recoveryTurnIds.delete(turnId);
      }
      if (turnId && session.activeTurnId === turnId) session.activeTurnId = undefined;
      void this.publishAccount(session);
    }
    if (event.method === "session/childSessionUpdated") {
      const child = record(record(event.params).childSession);
      const childSessionId = optionalString(child.id);
      if (!childSessionId) throw new Error("Child session announcement is missing an ID");
      session.childSessionIds.add(childSessionId);
      session.childSessions.set(childSessionId, child);
      if (session.terminalChildSessionIds.has(childSessionId)) return;
      if (session.openedChildSessionIds.has(childSessionId)) {
        this.emitChildEvent(session, childSessionId, event);
      } else {
        this.bufferChildEvent(session, childSessionId, event);
        this.openCorrelatedChild(session, childSessionId);
      }
      return;
    }

    const correlatedChildren = new Set<string>();
    for (const mapped of mapAppServerEvent(session.sessionId, event, session.mcpServerNames)) {
      if (duplicateTurnStarted && mapped.type === "session.turn" && mapped.state === "started" && mapped.turnId === startedTurnId) {
        continue;
      }
      if (mapped.type === "timeline.item") {
        const item = record(mapped.item);
        const detail = record(item.detail);
        const childSessionId = optionalString(detail.childSessionId);
        const toolCallId = optionalString(item.callId);
        if (detail.type === "sub_agent" && childSessionId && toolCallId) {
          session.childToolCallIds.set(childSessionId, toolCallId);
          correlatedChildren.add(childSessionId);
        }
      }
      if (mapped.type === "session.metrics" && mapped.sessionId === session.sessionId) {
        session.runtimeMetrics = [...mapped.metrics];
        this.emitSession(session, { ...mapped, metrics: this.combinedMetrics(session) });
        continue;
      }
      this.emitSession(session, mapped);
    }
    // The parent spawn item must precede the child so its toolCallId resolves in
    // the parent timeline. Early child notifications remain buffered until now.
    for (const childSessionId of correlatedChildren) {
      this.openCorrelatedChild(session, childSessionId);
    }
  }

  private bufferChildEvent(session: NativeSession, childSessionId: string, event: AppServerEventMessage): void {
    const pending = session.pendingChildEvents.get(childSessionId) ?? [];
    pending.push(event);
    session.pendingChildEvents.set(childSessionId, pending);
    if (pending.length >= MAX_PENDING_CHILD_EVENTS) {
      this.openCorrelatedChild(session, childSessionId, true);
    }
  }

  private openCorrelatedChild(session: NativeSession, childSessionId: string, force = false): void {
    if (session.openedChildSessionIds.has(childSessionId) || session.terminalChildSessionIds.has(childSessionId)) {
      return;
    }
    const child = session.childSessions.get(childSessionId);
    const toolCallId = session.childToolCallIds.get(childSessionId);
    const status = record(child?.status).type;
    const terminal = status === "archived" || status === "failed";
    const named = Boolean(child && toolCallId && optionalString(child.agentPath));
    if (!force && !terminal && !named) return;

    const title = optionalString(child?.name);
    const description = optionalString(child?.agentType);
    this.emitSession(session, {
      type: "session.opened",
      sessionId: childSessionId,
      parentSessionId: session.sessionId,
      ...(toolCallId ? { toolCallId } : {}),
      capabilities: [],
      restoration: "parent",
      cwd: session.config.cwd,
      ...(title ? { title } : {}),
      ...(description ? { description } : {}),
    });
    session.openedChildSessionIds.add(childSessionId);
    const pending = session.pendingChildEvents.get(childSessionId) ?? [];
    session.pendingChildEvents.delete(childSessionId);
    for (const event of pending) {
      if (session.terminalChildSessionIds.has(childSessionId)) break;
      this.emitChildEvent(session, childSessionId, event);
    }
  }

  private emitChildEvent(session: NativeSession, childSessionId: string, event: AppServerEventMessage): void {
    if (session.terminalChildSessionIds.has(childSessionId)) return;
    for (const mapped of mapAppServerEvent(childSessionId, event, session.mcpServerNames)) {
      this.emitSession(session, mapped);
    }
    if (event.method !== "session/childSessionUpdated") return;
    const status = record(record(record(event.params).childSession).status);
    if (status.type === "archived") {
      session.terminalChildSessionIds.add(childSessionId);
      clearAppServerEventCache(childSessionId);
      this.emitSession(session, { type: "session.closed", sessionId: childSessionId });
    } else if (status.type === "failed") {
      session.terminalChildSessionIds.add(childSessionId);
      clearAppServerEventCache(childSessionId);
      this.emitSession(session, {
        type: "session.runtime_failed",
        sessionId: childSessionId,
        error: { message: optionalString(status.message) ?? `Child session ${childSessionId} failed` },
      });
    }
  }

  private combinedMetrics(session: NativeSession): ProviderMetric[] {
    const accountLabels = new Set(session.accountMetrics.map((metric) => metric.label));
    return [
      ...session.runtimeMetrics.filter((metric) => !accountLabels.has(metric.label)),
      ...session.accountMetrics,
    ];
  }

  private publishAccount(session: NativeSession): void {
    session.accountLane = session.accountLane.then(async () => {
      if (!session.ready || session.closed || this.closed) return;
      const account = await this.deps.readAccount(session.client, session.nativeSessionId);
      const metrics: ProviderMetric[] = [];
      if (account.planName) {
        metrics.push({ label: "Plan", value: account.planName });
      }
      if (account.vibeBudgetUsagePercent !== undefined) {
        metrics.push({
          label: "Vibe budget",
          value: `${account.vibeBudgetUsagePercent.toFixed(3)}% used`,
          tone: account.vibeBudgetUsagePercent >= 90 ? "warning" as const : "default" as const,
        });
      }
      if (metrics.length) {
        session.accountMetrics = metrics;
        this.emitSession(session, {
          type: "session.metrics",
          sessionId: session.sessionId,
          metrics: this.combinedMetrics(session),
        });
      }
      if (this.deps.usage) {
        await this.deps.usage.observe(
          session.sessionId,
          {
            ...this.deps.launch,
            env: this.sessionEnvironment(session.config.env, session.home.home),
          },
          session.client,
          session.nativeSessionId,
          account,
          session.actualModel,
        ).catch(() => undefined);
      }
    }).catch(() => undefined);
  }

  private async readSessionCatalog(
    session: NativeSession,
    signal: AbortSignal,
  ): Promise<ProviderCatalog> {
    const client = await this.temporaryClient(
      session.config.cwd,
      this.sessionEnvironment(session.config.env, session.home.home),
      session.config.wrap,
      signal,
    );
    try {
      return await this.deps.readCatalog(this.withSignal(client, signal), session.config.cwd);
    } finally {
      await client.close();
    }
  }

  private async temporaryClient(
    cwd: string,
    env: Record<string, string>,
    wrap: readonly [string, ...string[]] | undefined,
    signal: AbortSignal,
  ): Promise<AppServerClientLike> {
    const client = await this.deps.connect({
      command: this.deps.launch.command,
      // Passive clients open no Session. Avoid target preload and GrowthBook's
      // catalog filter, which can hide models and rewrite defaults and settings.
      args: temporaryClientArgs(this.deps.launch.args),
      env: { ...this.deps.launch.env, ...env },
      cwd,
      ...(wrap ? { wrap } : {}),
      clientInfo: CLIENT_INFO,
      capabilities: CLIENT_CAPABILITIES,
    });
    if (signal.aborted) {
      await client.close();
      throw abortError();
    }
    return client;
  }

  private withSignal(client: AppServerClientLike, signal: AbortSignal): AppServerClientLike {
    return {
      request: <T = JsonObject>(method: string, params?: JsonObject, options = {}) =>
        client.request<T>(method, params, { ...options, signal }),
      notify: (method, params) => client.notify(method, params),
      respond: (id, result, error) => client.respond(id, result, error),
      close: () => client.close(),
    };
  }
}
