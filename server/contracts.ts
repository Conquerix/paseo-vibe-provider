export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

export interface AppServerEventMessage {
  method: string;
  params: JsonObject;
}

export interface AppServerServerRequest extends AppServerEventMessage {
  id: string | number;
}

export interface AppServerRequestOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface AppServerConnectOptions {
  command: string;
  args: readonly string[];
  env: Record<string, string>;
  cwd: string;
  wrap?: readonly [string, ...string[]];
  clientInfo: {
    name: string;
    version: string;
    title?: string;
    entrypoint?: string;
  };
  capabilities?: JsonObject;
  onEvent?: (event: AppServerEventMessage) => void;
  onRequest?: (request: AppServerServerRequest) => Promise<JsonObject>;
  onClose?: (error?: Error) => void;
}

export interface AppServerClientLike {
  request<T = JsonObject>(
    method: string,
    params?: JsonObject,
    options?: AppServerRequestOptions,
  ): Promise<T>;
  notify(method: string, params?: JsonObject): Promise<void>;
  respond(
    id: string | number,
    result?: JsonObject,
    error?: { code: string; message: string; data?: JsonValue },
  ): Promise<void>;
  close(): Promise<void>;
}

export interface SessionHomeRecord {
  version: 1;
  sessionId: string;
  directory: string;
  agentName: string;
  promptHash: string;
}

export interface SessionHomeHandle {
  home: string;
  agentName: string;
  record: SessionHomeRecord;
}

export interface SessionHomeManagerLike {
  create(input: { sessionId: string; systemPrompt?: string; importSessionId?: string }): Promise<SessionHomeHandle>;
  find(input: { sessionId: string; systemPrompt?: string }): Promise<SessionHomeHandle | undefined>;
  restore(record: SessionHomeRecord): Promise<SessionHomeHandle>;
  updatePrompt(record: SessionHomeRecord, systemPrompt: string | undefined): Promise<SessionHomeHandle>;
  remove(sessionId: string): Promise<void>;
}

export interface IndexedSession {
  nativeSessionId: string;
  home: SessionHomeRecord;
  cwd: string;
  title?: string;
  updatedAt: string;
}

export interface SessionIndexLike {
  put(input: { nativeSessionId: string; home: SessionHomeRecord; cwd: string; title?: string }): Promise<void>;
  get(nativeSessionId: string): Promise<IndexedSession | undefined>;
  list(): Promise<IndexedSession[]>;
  remove(nativeSessionId: string): Promise<void>;
}

export interface ProviderAccountSummary {
  status?: string;
  planKind?: string;
  planName?: string;
  planTitle?: string;
  keyScope?: string;
  accessScope?: string;
  vibeBudgetUsagePercent?: number;
  vibeBudgetResetAt?: string;
  paygEnabled?: boolean;
}
