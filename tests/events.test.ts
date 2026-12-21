import { beforeEach, describe, expect, it } from "vitest";
import { parseProviderEvent } from "@getpaseo/plugin/server/provider";
import type { ProviderEvent } from "@getpaseo/plugin/server/provider";
import { toAppServerContent } from "../server/content.js";
import {
  clearAppServerEventCache,
  mapAppServerEvent,
  mapHistoryEntry,
} from "../server/events.js";
import type { AppServerEventMessage, JsonObject } from "../server/contracts.js";

function baseEntry(id: string): JsonObject {
  return {
    id,
    sessionId: "native-session",
    createdAt: 1,
    updatedAt: 1,
    generationStatus: "completed",
  };
}

function messageEntry(
  id: string,
  role: "system" | "user" | "assistant",
  text: string,
): JsonObject {
  return {
    ...baseEntry(id),
    type: "message",
    role,
    content: [{ type: "text", text }],
  };
}

function effectEntry(
  id: string,
  kind: string,
  input: JsonObject | null,
  state: JsonObject,
  toolName = "native_tool",
): JsonObject {
  return {
    ...baseEntry(id),
    type: "effect",
    title: `${kind} title`,
    detail: {
      toolName,
      kind,
      input,
      display: { summary: `${kind} summary`, statusText: "working" },
    },
    state,
  };
}

function appEvent(method: string, params: JsonObject): AppServerEventMessage {
  return { method, params };
}

function expectValidEvents(events: ProviderEvent[]): void {
  for (const event of events) expect(parseProviderEvent(event)).not.toBeNull();
}

beforeEach(() => clearAppServerEventCache());

describe("toAppServerContent", () => {
  it("converts text and inline images to native ContentBlocks", () => {
    expect(toAppServerContent([
      { type: "text", text: "hello" },
      { type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
    ])).toEqual([
      { type: "text", text: "hello" },
      {
        type: "image",
        attachment: {
          source: { kind: "inline", data: "aW1hZ2U=" },
          alias: "image",
          mimeType: "image/png",
        },
      },
    ]);
  });

  it("rejects attachments instead of dropping them", () => {
    expect(() => toAppServerContent([
      { type: "text", mimeType: "text/plain", text: "attachment" },
    ])).toThrow("Unsupported Paseo content attachment: text (text/plain)");

    expect(() => toAppServerContent([{
      type: "uploaded_file",
      id: "file-1",
      fileName: "notes.txt",
      mimeType: "text/plain",
      size: 10,
      path: "/tmp/notes.txt",
    }])).toThrow("Unsupported Paseo content attachment: uploaded_file (text/plain)");
  });
});

describe("mapHistoryEntry", () => {
  it("maps user, assistant, system, and reasoning messages with stable IDs", () => {
    const user = messageEntry("user-1", "user", "first");
    user.content = [
      { type: "text", text: "first" },
      {
        type: "image",
        attachment: {
          source: { kind: "inline", data: "aW1hZ2U=" },
          alias: "image",
          mimeType: "image/png",
        },
      },
      { type: "text", text: "second" },
    ];

    expect(mapHistoryEntry(user, [])).toEqual({
      type: "user_message",
      id: "user-1",
      text: "first\n\nsecond",
    });
    expect(mapHistoryEntry(messageEntry("assistant-1", "assistant", "answer"), [])).toEqual({
      type: "assistant_message",
      id: "assistant-1",
      text: "answer",
    });
    expect(mapHistoryEntry(messageEntry("system-1", "system", "context"), [])).toEqual({
      type: "notification",
      id: "system-1",
      level: "info",
      message: "context",
    });
    expect(mapHistoryEntry({
      ...baseEntry("reasoning-1"),
      type: "reasoning",
      text: "thinking",
      summary: [],
    }, [])).toEqual({ type: "reasoning", id: "reasoning-1", text: "thinking" });
  });

  it("preserves client message IDs for turn-start user messages only", () => {
    expect(mapHistoryEntry({
      ...messageEntry("client-1", "user", "hello"),
      source: "turn_start",
    }, [])).toEqual({
      type: "user_message",
      id: "client-1",
      text: "hello",
      clientMessageId: "client-1",
    });
    expect(mapHistoryEntry({
      ...messageEntry("injected-1", "user", "context"),
      source: "injection",
    }, [])).toEqual({
      type: "user_message",
      id: "injected-1",
      text: "context",
    });
  });

  it("maps notices and checkpoints, and excludes callbacks", () => {
    expect(mapHistoryEntry({
      ...baseEntry("notice-1"),
      type: "notice",
      level: "warning",
      message: "careful",
      detail: { kind: "agent_changed", agentName: "other" },
    }, [])).toEqual({
      type: "notification",
      id: "notice-1",
      level: "warning",
      message: "careful",
    });

    expect(mapHistoryEntry({
      ...baseEntry("checkpoint-1"),
      generationStatus: "in_progress",
      type: "checkpoint",
      kind: "compaction",
      message: "Compacting context",
      details: { currentContextTokens: 1234, trigger: "automatic" },
    }, [])).toEqual({
      type: "compaction",
      id: "checkpoint-1",
      status: "loading",
      trigger: "auto",
      preTokens: 1234,
    });

    expect(mapHistoryEntry({
      ...baseEntry("checkpoint-2"),
      type: "checkpoint",
      kind: "relocation",
      message: "Session moved",
      details: {},
    }, [])).toMatchObject({ type: "notification", id: "checkpoint-2" });
    expect(mapHistoryEntry({
      ...baseEntry("checkpoint-3"),
      type: "checkpoint",
      kind: "agent_change",
      details: null,
    }, [])).toBeNull();
    expect(mapHistoryEntry({
      ...baseEntry("callback-1"),
      type: "callback",
      callbackId: "callback-1",
      detail: { kind: "approval" },
      state: { status: "open" },
    }, [])).toBeNull();
  });

  it("maps shell output and every effect state", () => {
    const completed = effectEntry("shell-1", "shell", { command: "printf hi" }, {
      status: "completed",
      output: { stdout: "hi", stderr: "", output: "", truncated: false },
      outputText: "",
      durationMs: 4,
    }, "bash");
    completed.toolCallId = "model-call-1";
    expect(mapHistoryEntry(completed, [])).toEqual({
      type: "tool_call",
      id: "shell-1",
      callId: "model-call-1",
      name: "bash",
      detail: { type: "shell", command: "printf hi", output: "hi" },
      status: "completed",
      error: null,
    });

    const states = [
      [{ status: "pending" }, "running"],
      [{ status: "running", outputText: "partial" }, "running"],
      [{ status: "blocked", callbackId: "cb-1", outputText: "" }, "running"],
      [{ status: "cancelled", reason: "stopped", outputText: "" }, "canceled"],
      [{ status: "skipped", reason: "denied" }, "canceled"],
    ] as const;
    for (const [index, [state, expected]] of states.entries()) {
      const item = mapHistoryEntry(effectEntry(`state-${index}`, "tool", null, state), []);
      expect(item).toMatchObject({ status: expected, error: null });
    }

    expect(mapHistoryEntry(effectEntry("shell-failed", "shell", { command: "false" }, {
      status: "failed",
      error: { message: "exit 1", code: "shell_error", details: null },
      outputText: "",
    }), [])).toMatchObject({
      status: "failed",
      error: { message: "exit 1", code: "shell_error" },
    });
  });

  it("maps read, edit, write, search, fetch, subagent, and todo details", () => {
    expect(mapHistoryEntry(effectEntry("read-1", "file_read", {
      filePath: "/tmp/a.txt",
      offset: 2,
      limit: 20,
    }, {
      status: "completed",
      output: {
        filePath: "/tmp/a.txt",
        content: "contents",
        requestedOffset: 2,
        requestedLimit: 20,
      },
      outputText: "",
    }), [])).toMatchObject({
      detail: {
        type: "read",
        filePath: "/tmp/a.txt",
        content: "contents",
        offset: 2,
        limit: 20,
      },
    });

    expect(mapHistoryEntry(effectEntry("edit-1", "file_edit", {
      filePath: "/tmp/a.txt",
      oldString: "before",
      newString: "after",
    }, { status: "running", outputText: "" }), [])).toMatchObject({
      detail: {
        type: "edit",
        filePath: "/tmp/a.txt",
        oldString: "before",
        newString: "after",
      },
    });
    expect(mapHistoryEntry(effectEntry("edit-batch", "file_edit", {
      filePath: "/tmp/a.txt",
      changes: [
        { oldString: "a", newString: "b" },
        { oldString: "c", newString: "d" },
      ],
    }, { status: "running", outputText: "" }), [])).toMatchObject({
      detail: { type: "unknown" },
    });

    expect(mapHistoryEntry(effectEntry("write-1", "file_write", {
      filePath: "/tmp/a.txt",
      content: "new contents",
    }, { status: "running", outputText: "" }), [])).toMatchObject({
      detail: { type: "write", filePath: "/tmp/a.txt", content: "new contents" },
    });

    expect(mapHistoryEntry(effectEntry("search-1", "file_search", {
      pattern: "needle",
      path: "/tmp",
    }, {
      status: "completed",
      output: {
        matches: "a.txt:1:needle",
        matchCount: 2,
        wasTruncated: true,
        parsedMatches: [
          { path: "/tmp/a.txt", line: 1 },
          { path: "/tmp/a.txt", line: 2 },
        ],
      },
      outputText: "",
    }), [])).toMatchObject({
      detail: {
        type: "search",
        query: "needle",
        toolName: "grep",
        filePaths: ["/tmp/a.txt"],
        numFiles: 1,
        numMatches: 2,
        truncated: true,
      },
    });

    expect(mapHistoryEntry(effectEntry("fetch-1", "web_fetch", {
      url: "https://example.com",
    }, {
      status: "completed",
      output: {
        url: "https://example.com",
        content: "page",
        contentType: "text/plain",
        wasTruncated: false,
      },
      outputText: "",
      durationMs: 12,
    }), [])).toMatchObject({
      detail: { type: "fetch", url: "https://example.com", result: "page", durationMs: 12 },
    });

    const subagent = effectEntry("subagent-1", "subagent", {
      task: "investigate",
      agent: "explorer",
    }, {
      status: "completed",
      output: { response: "done", turnsUsed: 2, completed: true },
      outputText: "",
    });
    (subagent.detail as JsonObject).childSessionId = "child-1";
    expect(mapHistoryEntry(subagent, [])).toMatchObject({
      detail: {
        type: "sub_agent",
        subAgentType: "explorer",
        description: "investigate",
        childSessionId: "child-1",
        log: "done",
      },
    });

    expect(mapHistoryEntry(effectEntry("todo-1", "todo", {
      action: "update",
      todos: [
        { id: "1", content: "done", status: "completed" },
        { id: "2", content: "working", status: "in_progress" },
        { id: "3", content: "later", status: "pending" },
      ],
    }, { status: "running", outputText: "" }), [])).toMatchObject({
      detail: {
        type: "plan",
        text: "- [x] done\n- [~] working\n- [ ] later",
      },
      status: "running",
    });
  });

  it("maps web search and preserves MCP identity on generic tools", () => {
    expect(mapHistoryEntry(effectEntry("web-search", "web_search", {
      query: "Paseo",
    }, {
      status: "completed",
      output: {
        query: "Paseo",
        answer: "answer",
        sources: [{ title: "Paseo", url: "https://example.com/paseo" }],
      },
      outputText: "",
    }), [])).toMatchObject({
      detail: {
        type: "search",
        toolName: "web_search",
        webResults: [{ title: "Paseo", url: "https://example.com/paseo" }],
      },
    });

    expect(mapHistoryEntry(effectEntry("mcp-1", "tool", { value: 1 }, {
      status: "completed",
      output: { value: 2 },
      outputText: "",
    }, "mcp__docs__lookup"), ["docs"])).toEqual({
      type: "tool_call",
      id: "mcp-1",
      callId: "mcp-1",
      name: "mcp__docs__lookup",
      mcp: { server: "docs", tool: "lookup" },
      detail: {
        type: "unknown",
        input: { value: 1 },
        output: { value: 2 },
      },
      status: "completed",
      error: null,
    });
  });
});

describe("mapAppServerEvent", () => {
  it("emits added entries and reduces native patch-only updates", () => {
    const added = messageEntry("stream-1", "assistant", "hel");
    added.generationStatus = "in_progress";
    const first = mapAppServerEvent("paseo-1", appEvent("history/entryAdded", {
      sessionId: "paseo-1",
      entry: added,
    }), []);
    expect(first).toMatchObject([{
      type: "timeline.item",
      sessionId: "paseo-1",
      item: { id: "stream-1", text: "hel" },
    }]);
    expectValidEvents(first);

    const updated = mapAppServerEvent("paseo-1", appEvent("history/entryUpdated", {
      sessionId: "paseo-1",
      entryId: "stream-1",
      patch: [
        { op: "append", path: "/content/0/text", value: "lo" },
        { op: "replace", path: "/generationStatus", value: "completed" },
      ],
    }), []);
    expect(updated).toMatchObject([{
      type: "timeline.item",
      item: { id: "stream-1", type: "assistant_message", text: "hello" },
    }]);
    expectValidEvents(updated);
  });

  it("drops updates without cached state and clears cache on request", () => {
    const update = appEvent("history/entryUpdated", {
      entryId: "missing",
      patch: [{ op: "replace", path: "/text", value: "new" }],
    });
    expect(mapAppServerEvent("paseo-2", update, [])).toEqual([]);

    const added = messageEntry("stream-2", "assistant", "a");
    added.generationStatus = "in_progress";
    mapAppServerEvent("paseo-2", appEvent("history/entryAdded", { entry: added }), []);
    clearAppServerEventCache("paseo-2");
    expect(mapAppServerEvent("paseo-2", appEvent("history/entryUpdated", {
      entryId: "stream-2",
      patch: [{ op: "append", path: "/content/0/text", value: "b" }],
    }), [])).toEqual([]);
  });

  it("maps turn success, failure, starting, and interruption", () => {
    expect(mapAppServerEvent("paseo-1", appEvent("turn/started", {
      turn: { id: "turn-1", status: "in_progress" },
    }), [])).toMatchObject([{
      type: "session.turn",
      turnId: "turn-1",
      state: "started",
    }]);
    expect(mapAppServerEvent("paseo-1", appEvent("turn/completed", {
      turn: { id: "turn-1", status: "completed" },
    }), [])).toMatchObject([{ state: "completed" }]);
    expect(mapAppServerEvent("paseo-1", appEvent("turn/completed", {
      turn: { id: "turn-2", status: "interrupted" },
    }), [])).toMatchObject([{ state: "canceled" }]);

    const failed = mapAppServerEvent("paseo-1", appEvent("turn/completed", {
      turn: {
        id: "turn-3",
        status: "failed",
        error: {
          message: "rate limited",
          code: "rate_limit",
          details: { retry: true },
        },
      },
    }), []);
    expect(failed).toEqual([{
      type: "session.turn",
      sessionId: "paseo-1",
      turnId: "turn-3",
      state: "failed",
      error: {
        message: "rate limited",
        code: "rate_limit",
        diagnostic: '{"retry":true}',
      },
    }]);
    expectValidEvents(failed);
  });

  it("maps stats to usage, cost, context, and metrics", () => {
    const events = mapAppServerEvent("paseo-1", appEvent("session/statsUpdated", {
      stats: {
        steps: 3,
        modelCalls: 2,
        sessionPromptTokens: 1000,
        sessionCompletionTokens: 500,
        sessionCachedTokens: 200,
        inputPricePerMillion: 2,
        outputPricePerMillion: 4,
        cachedInputPricePerMillion: 0.5,
        toolCallsAgreed: 4,
        toolCallsRejected: 1,
        toolCallsFailed: 1,
        toolCallsSucceeded: 3,
        contextTokens: 300,
        lastTurnDuration: 1.25,
        tokensPerSecond: 42.5,
      },
      contextWindow: 8000,
    }), []);

    expect(events[0]).toEqual({
      type: "session.usage",
      sessionId: "paseo-1",
      usage: {
        inputTokens: 1000,
        cachedInputTokens: 200,
        outputTokens: 500,
        totalCostUsd: 0.0037,
        contextWindowMaxTokens: 8000,
        contextWindowUsedTokens: 300,
      },
    });
    expect(events[1]).toMatchObject({
      type: "session.metrics",
      metrics: [
        { label: "Steps", value: "3" },
        { label: "Model calls", value: "2" },
        { label: "Tool calls", value: "3 succeeded, 1 failed, 1 rejected, 4 agreed" },
        { label: "Last turn duration", value: "1.25 s" },
        { label: "Tokens per second", value: "42.5" },
      ],
    });
    expectValidEvents(events);
  });

  it("maps child fields to usage and metrics without opening a session", () => {
    const events = mapAppServerEvent("parent-1", appEvent("session/childSessionUpdated", {
      childSession: {
        id: "child-1",
        name: "researcher",
        agentType: "explorer",
        status: { type: "running", activeTurnId: "turn-child" },
        tokenUsage: {
          inputTokens: 100,
          outputTokens: 50,
          totalTokens: 150,
          cachedInputTokens: 20,
        },
        contextUsage: {
          inputTokens: 80,
          outputTokens: 20,
          totalTokens: 100,
          cachedInputTokens: 0,
        },
      },
    }), []);

    expect(events).toHaveLength(2);
    expect(events.some((event) => event.type === "session.opened")).toBe(false);
    expect(events[0]).toEqual({
      type: "session.usage",
      sessionId: "child-1",
      usage: {
        inputTokens: 100,
        cachedInputTokens: 20,
        outputTokens: 50,
        contextWindowUsedTokens: 100,
      },
    });
    expect(events[1]).toMatchObject({
      type: "session.metrics",
      sessionId: "child-1",
      metrics: [
        { label: "Name", value: "researcher" },
        { label: "Agent", value: "explorer" },
        { label: "Status", value: "running", tone: "ok" },
      ],
    });
    expectValidEvents(events);
  });

  it("maps unknown history types to safe warnings and preserves patch updates", () => {
    const added = mapAppServerEvent("paseo-1", appEvent("history/entryAdded", {
      sessionId: "native-1",
      entry: {
        id: "future-1",
        sessionId: "native-1",
        type: "future_entry",
        generationStatus: "cancelled",
        createdAt: "2026-12-19T20:00:00Z",
        detail: { value: "before" },
        payload: { secret: "do-not-render" },
      },
    }), []);

    expect(added).toEqual([{
      type: "timeline.item",
      sessionId: "paseo-1",
      item: {
        type: "notification",
        id: "future-1",
        level: "warning",
        message: 'Unsupported native history entry type "future_entry"; update paseo-vibe-provider to render it.',
      },
    }]);
    expect(JSON.stringify(added)).not.toContain("do-not-render");
    expectValidEvents(added);

    const updated = mapAppServerEvent("paseo-1", appEvent("history/entryUpdated", {
      sessionId: "native-1",
      entryId: "future-1",
      patch: [
        { op: "test", path: "/type", value: "future_entry" },
        { op: "replace", path: "/type", value: "another_future" },
      ],
    }), []);
    expect(updated).toEqual([expect.objectContaining({
      item: expect.objectContaining({
        id: "future-1",
        level: "warning",
        message: 'Unsupported native history entry type "another_future"; update paseo-vibe-provider to render it.',
      }),
    })]);
  });

  it("still rejects malformed known history entries", () => {
    expect(() => mapAppServerEvent("paseo-1", appEvent("history/entryAdded", {
      sessionId: "native-1",
      entry: {
        id: "bad-message",
        sessionId: "native-1",
        type: "message",
        role: "user",
        generationStatus: "completed",
      },
    }), [])).toThrow();
  });

  it("ignores duplicate parent agent_result entries owned by the child timeline", () => {
    const events = mapAppServerEvent("parent-1", appEvent("history/entryAdded", {
      sessionId: "native-1",
      entry: {
        id: "agent-result-child-1",
        sessionId: "native-1",
        type: "agent_result",
        agentPath: "/root/researcher",
        childSessionId: "child-1",
        outcome: "completed",
        message: null,
        output: "CHILD_ROUTE_PROBE_OK",
        generationStatus: "completed",
      },
    }), []);

    expect(events).toEqual([]);
  });

  it("does not emit permission requests and rejects malformed payloads", () => {
    expect(mapAppServerEvent("paseo-1", appEvent("callback/call", {}), [])).toEqual([]);
    expect(mapAppServerEvent("paseo-1", appEvent("future/event", {}), [])).toEqual([]);
    expect(() => mapAppServerEvent(
      "paseo-1",
      appEvent("history/entryAdded", {}),
      [],
    )).toThrow();
    expect(() => mapHistoryEntry(effectEntry("bad-state", "tool", null, {
      status: "exploded",
    }), [])).toThrow();
    expect(() => mapAppServerEvent("paseo-1", appEvent("session/statsUpdated", {
      stats: {},
    }), [])).toThrow();

    const added = messageEntry("bad-patch", "assistant", "a");
    added.generationStatus = "in_progress";
    mapAppServerEvent("paseo-1", appEvent("history/entryAdded", { entry: added }), []);
    expect(() => mapAppServerEvent("paseo-1", appEvent("history/entryUpdated", {
      entryId: "bad-patch",
      patch: [{ op: "append", path: "/content/0/text", value: 2 }],
    }), [])).toThrow("Append patches require string values");
  });
});
