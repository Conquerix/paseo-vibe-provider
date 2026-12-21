/// <reference lib="es2024.promise" />
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { connectAppServer } from "../server/app-server-client.js";
import type {
  AppServerClientLike,
  AppServerConnectOptions,
  AppServerEventMessage,
  AppServerServerRequest,
  JsonObject,
} from "../server/contracts.js";

const fixturePath = fileURLToPath(new URL("./fixtures/app-server-fixture.mjs", import.meta.url));
const clients: AppServerClientLike[] = [];

async function connect(
  overrides: Partial<AppServerConnectOptions> = {},
): Promise<AppServerClientLike> {
  const client = await connectAppServer({
    command: process.execPath,
    args: [fixturePath],
    env: {},
    cwd: path.dirname(fixturePath),
    clientInfo: {
      name: "paseo-vibe-test",
      version: "1.0.0",
      title: "Paseo Vibe Test",
      entrypoint: "test-entrypoint",
    },
    capabilities: { testCapability: true },
    ...overrides,
  });
  clients.push(client);
  return client;
}

afterEach(async () => {
  for (const client of clients.splice(0)) await client.close();
});

describe("connectAppServer", () => {
  it("performs the handshake and matches request responses and errors by ID", async () => {
    const initialized = Promise.withResolvers<void>();
    const client = await connect({
      onEvent: (event) => {
        if (event.method === "fixture/initialized") initialized.resolve();
      },
    });
    await initialized.promise;

    await expect(client.request("handshake")).resolves.toEqual({
      initializeParams: {
        clientInfo: {
          name: "paseo-vibe-test",
          version: "1.0.0",
          title: "Paseo Vibe Test",
          entrypoint: "test-entrypoint",
        },
        capabilities: { testCapability: true },
      },
      initialized: true,
    });
    await expect(client.request("echo", { text: "hello", count: 2 })).resolves.toEqual({
      text: "hello",
      count: 2,
    });
    await expect(client.request("fail")).rejects.toMatchObject({
      name: "AppServerResponseError",
      message: "fixture failure",
      code: "fixture_error",
      data: { reason: "test" },
    });
  });

  it("routes notifications to onEvent", async () => {
    const received = Promise.withResolvers<AppServerEventMessage>();
    const client = await connect({
      onEvent: (event) => {
        if (event.method === "fixture/event") received.resolve(event);
      },
    });

    await client.notify("emit-event", { value: 42 });

    await expect(received.promise).resolves.toEqual({
      method: "fixture/event",
      params: { value: 42 },
    });
  });

  it("routes server requests to onRequest and returns their result", async () => {
    const seen = Promise.withResolvers<AppServerServerRequest>();
    const client = await connect({
      onRequest: (request) => {
        seen.resolve(request);
        return Promise.resolve({ approved: true, method: request.method });
      },
    });

    const response = await client.request("server-request", { label: "automatic" });

    await expect(seen.promise).resolves.toMatchObject({
      id: "server-1",
      method: "fixture/approval",
      params: { label: "automatic" },
    });
    expect(response).toEqual({
      response: { approved: true, method: "fixture/approval" },
      error: null,
    });
  });

  it("supports an explicit respond without a duplicate automatic response", async () => {
    const seen = Promise.withResolvers<AppServerServerRequest>();
    const handlerResult = Promise.withResolvers<JsonObject>();
    const client = await connect({
      onRequest: (request) => {
        seen.resolve(request);
        return handlerResult.promise;
      },
    });

    const pending = client.request("server-request", { label: "manual" });
    const request = await seen.promise;
    await client.respond(request.id, { source: "manual" });
    handlerResult.resolve({ source: "automatic" });

    await expect(pending).resolves.toEqual({
      response: { source: "manual" },
      error: null,
    });
    await expect(client.request("duplicate-count")).resolves.toEqual({ count: 0 });
  });

  it("times out a request and continues to accept later responses", async () => {
    const client = await connect();

    await expect(client.request("never", {}, { timeoutMs: 30 })).rejects.toThrow(
      /timed out after 30 ms/,
    );
    await expect(client.request("echo", { stillConnected: true })).resolves.toEqual({
      stillConnected: true,
    });
  });

  it("cancels a pending request with an AbortSignal", async () => {
    const client = await connect();
    const controller = new AbortController();
    const pending = client.request("delay", { ms: 200 }, { signal: controller.signal });
    const rejection = expect(pending).rejects.toMatchObject({ name: "AbortError" });

    controller.abort();

    await rejection;
    await expect(client.request("echo", { afterAbort: true })).resolves.toEqual({
      afterAbort: true,
    });
  });

  it("rejects pending work and reports malformed frames", async () => {
    const closed = Promise.withResolvers<Error | undefined>();
    const client = await connect({ onClose: (error) => closed.resolve(error) });

    await expect(client.request("malformed")).rejects.toThrow(/malformed app-server frame/i);

    const error = await closed.promise;
    expect(error).toBeInstanceOf(Error);
    expect(error?.message).toMatch(/malformed app-server frame/i);
  });

  it("rejects pending work when the process exits unexpectedly", async () => {
    const closed = Promise.withResolvers<Error | undefined>();
    const client = await connect({ onClose: (error) => closed.resolve(error) });

    await expect(client.request("exit")).rejects.toThrow(/exited.*23/);

    expect((await closed.promise)?.message).toMatch(/exited.*23/);
  });

  it("closes gracefully, rejects pending work, and rejects later requests", async () => {
    const closed = Promise.withResolvers<Error | undefined>();
    const client = await connect({ onClose: (error) => closed.resolve(error) });
    const pending = client.request("never");
    const rejection = expect(pending).rejects.toThrow(/closed/);

    await client.close();

    await rejection;
    expect(await closed.promise).toBeUndefined();
    await expect(client.request("echo")).rejects.toThrow(/closed/);
  });

  it("bounds close and forces a stubborn process to exit", async () => {
    const closed = Promise.withResolvers<Error | undefined>();
    const client = await connect({
      env: { PASEO_VIBE_FIXTURE_STUBBORN: "1" },
      onClose: (error) => closed.resolve(error),
    });
    const started = Date.now();

    await client.close();

    expect(Date.now() - started).toBeLessThan(4_000);
    expect(await closed.promise).toBeUndefined();
  }, 10_000);
});
