/// <reference lib="es2024.promise" />
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { spawnProcess, terminateProcess } from "@getpaseo/plugin/server";
import type {
  AppServerClientLike,
  AppServerConnectOptions,
  AppServerEventMessage,
  AppServerRequestOptions,
  AppServerServerRequest,
  JsonObject,
  JsonValue,
} from "./contracts.js";

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const CLOSE_GRACE_MS = 200;
const CLOSE_SIGNAL_MS = 500;
const CLOSE_KILL_MS = 500;
const MAX_BUFFER_LENGTH = 16 * 1024 * 1024;
const TIMEOUT = Symbol("timeout");

type RequestId = string | number;
type IncomingMessage = Record<string, unknown>;
type AppServerError = Error & { code?: string | number; data?: JsonValue };

interface PendingRequest {
  method: string;
  resolve: (value: JsonValue) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout | undefined;
  signal: AbortSignal | undefined;
  onAbort: (() => void) | undefined;
}

interface ServerRequestState {
  responded: boolean;
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error("App server request aborted");
  error.name = "AbortError";
  return error;
}

function isObject(value: unknown): value is IncomingMessage {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasOwn(message: IncomingMessage, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(message, key);
}

function readId(value: unknown): RequestId {
  if (typeof value !== "string" && typeof value !== "number") {
    throw new Error("Malformed app-server frame: invalid message ID");
  }
  return value;
}

function readParams(value: unknown): JsonObject {
  if (value === undefined) return {};
  if (!isObject(value)) {
    throw new Error("Malformed app-server frame: params must be an object");
  }
  return value as JsonObject;
}

async function within<T>(promise: Promise<T>, timeoutMs: number): Promise<T | typeof TIMEOUT> {
  const { promise: timeout, resolve: resolveTimeout } = Promise.withResolvers<typeof TIMEOUT>();
  const timer = setTimeout(() => resolveTimeout(TIMEOUT), timeoutMs);
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

class AppServerClient implements AppServerClientLike {
  private readonly pending = new Map<RequestId, PendingRequest>();
  private readonly serverRequests = new Map<RequestId, ServerRequestState>();
  private readonly exitPromise: Promise<void>;
  private readonly exitResolve: () => void;
  private nextId = 1;
  private stdoutBuffer = "";
  private processExited = false;
  private closing = false;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    private readonly options: AppServerConnectOptions,
  ) {
    const exit = Promise.withResolvers<void>();
    this.exitPromise = exit.promise;
    this.exitResolve = exit.resolve;

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string | Buffer) => this.onStdout(chunk));
    child.stdout.on("error", (error) => this.fail(asError(error)));
    child.stdin.on("error", (error) => this.fail(asError(error)));
    child.stderr.on("error", (error) => this.fail(asError(error)));
    // Stderr is consumed but never logged: it can contain environment or credential values.
    child.stderr.resume();
    child.once("error", (error) => this.fail(asError(error)));
    child.once("exit", (code, signal) => this.onProcessExit(code, signal));
    child.once("close", (code, signal) => this.onProcessExit(code, signal));
  }

  request<T = JsonObject>(
    method: string,
    params?: JsonObject,
    options: AppServerRequestOptions = {},
  ): Promise<T> {
    if (this.closed || this.closing) {
      return Promise.reject(new Error("App server connection is closed"));
    }
    if (options.signal?.aborted) {
      return Promise.reject(abortError(options.signal));
    }

    const id = this.nextId++;
    const message: JsonObject = { jsonrpc: "2.0", id, method };
    if (params !== undefined) message.params = params;

    const { promise: response, resolve, reject } = Promise.withResolvers<JsonValue>();
    const pending: PendingRequest = {
      method,
      resolve,
      reject,
      timer: undefined,
      signal: options.signal,
      onAbort: undefined,
    };
    this.pending.set(id, pending);
    pending.timer = setTimeout(() => {
      this.rejectPending(
        id,
        new Error(`App server request ${method} timed out after ${options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS} ms`),
      );
    }, options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);

    if (options.signal) {
      pending.onAbort = () => this.rejectPending(id, abortError(options.signal!));
      options.signal.addEventListener("abort", pending.onAbort, { once: true });
      if (options.signal.aborted) pending.onAbort();
    }

    void this.send(message).catch((error) => this.rejectPending(id, asError(error)));
    return response.then((value) => value as T);
  }

  async notify(method: string, params?: JsonObject): Promise<void> {
    const message: JsonObject = { jsonrpc: "2.0", method };
    if (params !== undefined) message.params = params;
    await this.send(message);
  }

  async respond(
    id: RequestId,
    result?: JsonObject,
    error?: { code: string; message: string; data?: JsonValue },
  ): Promise<void> {
    const serverRequest = this.serverRequests.get(id);
    if (serverRequest) serverRequest.responded = true;
    const message: JsonObject = { jsonrpc: "2.0", id };
    if (error) message.error = error;
    else message.result = result ?? null;
    await this.send(message);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    if (this.closed) return Promise.resolve();
    this.closing = true;
    this.closePromise = this.closeInternal();
    return this.closePromise;
  }

  private async send(message: JsonObject): Promise<void> {
    if (this.closed || this.closing) {
      throw new Error("App server connection is closed");
    }
    const serialized = JSON.stringify(message);
    if (serialized === undefined || !this.child.stdin.writable) {
      throw new Error("App server process input is not writable");
    }
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    this.child.stdin.write(`${serialized}\n`, (error) => {
      if (error) reject(asError(error));
      else resolve();
    });
    await promise;
  }

  private onStdout(chunk: string | Buffer): void {
    if (this.closed) return;
    this.stdoutBuffer += chunk.toString();
    if (this.stdoutBuffer.length > MAX_BUFFER_LENGTH) {
      this.stdoutBuffer = "";
      this.fail(new Error("Malformed app-server frame: frame exceeds the size limit"));
      return;
    }

    let newline = this.stdoutBuffer.indexOf("\n");
    while (newline !== -1) {
      const line = this.stdoutBuffer.slice(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.slice(newline + 1);
      if (line.trim()) {
        try {
          this.handleFrame(line);
        } catch (error) {
          this.stdoutBuffer = "";
          this.fail(asError(error));
          return;
        }
      }
      if (this.closed || this.closing) return;
      newline = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleFrame(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      throw new Error("Malformed app-server frame: invalid JSON");
    }
    if (!isObject(parsed) || parsed.jsonrpc !== "2.0") {
      throw new Error("Malformed app-server frame: expected JSON-RPC 2.0");
    }

    if (typeof parsed.method === "string") {
      const params = readParams(parsed.params);
      if (hasOwn(parsed, "id")) {
        this.onServerRequest({
          id: readId(parsed.id),
          method: parsed.method,
          params,
        });
      } else if (!this.closing) {
        const event: AppServerEventMessage = { method: parsed.method, params };
        this.options.onEvent?.(event);
      }
      return;
    }

    if (!hasOwn(parsed, "id")) {
      throw new Error("Malformed app-server frame: missing method or ID");
    }
    this.onResponse(readId(parsed.id), parsed);
  }

  private onResponse(id: RequestId, message: IncomingMessage): void {
    if (hasOwn(message, "error")) {
      const responseError = message.error;
      if (!isObject(responseError) || typeof responseError.message !== "string") {
        throw new Error("Malformed app-server frame: invalid response error");
      }
      const pending = this.takePending(id);
      if (!pending) return;
      const error = new Error(responseError.message) as AppServerError;
      error.name = "AppServerResponseError";
      if (typeof responseError.code === "string" || typeof responseError.code === "number") {
        error.code = responseError.code;
      }
      if (hasOwn(responseError, "data")) error.data = responseError.data as JsonValue;
      pending.reject(error);
      return;
    }

    if (!hasOwn(message, "result")) {
      throw new Error("Malformed app-server frame: response has no result or error");
    }
    const pending = this.takePending(id);
    pending?.resolve(message.result as JsonValue);
  }

  private onServerRequest(request: AppServerServerRequest): void {
    if (this.closed || this.closing) return;
    const state: ServerRequestState = { responded: false };
    this.serverRequests.set(request.id, state);
    void this.dispatchServerRequest(request, state).catch((error) => this.fail(asError(error)));
  }

  private async dispatchServerRequest(
    request: AppServerServerRequest,
    state: ServerRequestState,
  ): Promise<void> {
    try {
      if (!this.options.onRequest) {
        await this.respond(request.id, undefined, {
          code: "method_not_found",
          message: `No handler for server request ${request.method}`,
        });
        return;
      }

      let result: JsonObject;
      try {
        result = await this.options.onRequest(request);
      } catch (error) {
        await this.respond(request.id, undefined, {
          code: "internal_error",
          message: asError(error).message,
        });
        return;
      }
      if (this.serverRequests.get(request.id) === state && !state.responded) {
        await this.respond(request.id, result);
      }
    } finally {
      if (this.serverRequests.get(request.id) === state) {
        this.serverRequests.delete(request.id);
      }
    }
  }

  private takePending(id: RequestId): PendingRequest | undefined {
    const pending = this.pending.get(id);
    if (!pending) return undefined;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (pending.signal && pending.onAbort) {
      pending.signal.removeEventListener("abort", pending.onAbort);
    }
    return pending;
  }

  private rejectPending(id: RequestId, error: Error): void {
    this.takePending(id)?.reject(error);
  }

  private rejectAll(error: Error): void {
    for (const id of [...this.pending.keys()]) this.rejectPending(id, error);
  }

  private onProcessExit(code: number | null, signal: NodeJS.Signals | null): void {
    this.processExited = true;
    this.exitResolve();
    if (this.closed) return;
    this.closed = true;
    const error = this.closing
      ? undefined
      : new Error(`App server process exited (code=${String(code)}, signal=${String(signal)})`);
    this.rejectAll(error ?? new Error("App server connection closed"));
    this.emitClose(error);
  }

  private fail(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.stdoutBuffer = "";
    this.rejectAll(error);
    if (!this.processExited && !this.closePromise) {
      this.closePromise = this.forceClose();
    }
    this.emitClose(error);
  }

  private emitClose(error?: Error): void {
    try {
      this.options.onClose?.(error);
    } catch {
      // A consumer callback cannot interrupt transport cleanup.
    }
  }

  private async closeInternal(): Promise<void> {
    this.rejectAll(new Error("App server connection closed"));
    if (this.child.stdin.writable && !this.child.stdin.destroyed) this.child.stdin.end();

    let closeError: Error | undefined;
    const recordError = (error: Error | undefined) => {
      if (error && !closeError) closeError = error;
    };

    if (await this.waitForExit(CLOSE_GRACE_MS)) {
      this.finishClose(closeError);
      return;
    }

    recordError(await this.terminate("SIGTERM", CLOSE_SIGNAL_MS));
    if (await this.waitForExit(CLOSE_SIGNAL_MS)) {
      this.finishClose(closeError);
      return;
    }

    recordError(await this.terminate("SIGKILL", CLOSE_KILL_MS));
    await this.waitForExit(CLOSE_KILL_MS);
    if (!this.processExited && !closeError) {
      closeError = new Error("App server process did not exit during close");
    }
    this.finishClose(closeError);
  }

  private async forceClose(): Promise<void> {
    await this.terminate("SIGKILL", CLOSE_KILL_MS);
    await this.waitForExit(CLOSE_KILL_MS);
  }

  private async terminate(signal: NodeJS.Signals, timeoutMs: number): Promise<Error | undefined> {
    const result = await within(
      terminateProcess(this.child, signal).then(
        () => undefined,
        (error) => asError(error),
      ),
      timeoutMs,
    );
    if (result === TIMEOUT) {
      return new Error(`App server process termination timed out after ${timeoutMs} ms`);
    }
    return result;
  }

  private async waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.processExited) return true;
    return await within(this.exitPromise.then(() => true), timeoutMs) === true;
  }

  private finishClose(error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.stdoutBuffer = "";
    this.rejectAll(error ?? new Error("App server connection closed"));
    this.emitClose(error);
  }
}

export async function connectAppServer(
  options: AppServerConnectOptions,
): Promise<AppServerClientLike> {
  const child = spawnProcess(options.command, [...options.args], {
    env: options.env,
    cwd: options.cwd,
    wrap: options.wrap ? [...options.wrap] as [string, ...string[]] : undefined,
    stdio: "pipe",
  });
  const client = new AppServerClient(child, options);
  const clientInfo: JsonObject = {
    name: options.clientInfo.name,
    version: options.clientInfo.version,
  };
  if (options.clientInfo.title !== undefined) clientInfo.title = options.clientInfo.title;
  if (options.clientInfo.entrypoint !== undefined) {
    clientInfo.entrypoint = options.clientInfo.entrypoint;
  }

  try {
    await client.request<JsonObject>("initialize", {
      clientInfo,
      capabilities: options.capabilities ?? {},
    });
    await client.notify("initialized", {});
    return client;
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}
