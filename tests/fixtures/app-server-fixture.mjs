import readline from "node:readline";

let initializeParams;
let initialized = false;
let duplicateResponses = 0;
let serverRequestCounter = 0;
const serverRequests = new Map();

const stubborn = process.env.PASEO_VIBE_FIXTURE_STUBBORN === "1";
if (stubborn) {
  setInterval(() => {}, 1_000);
  process.on("SIGTERM", () => {});
  process.stdin.on("end", () => {});
} else {
  process.stdin.on("end", () => process.exit(0));
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function handle(message) {
  if (message.method === undefined) {
    const originalId = serverRequests.get(message.id);
    if (originalId === undefined) {
      duplicateResponses += 1;
      return;
    }
    serverRequests.delete(message.id);
    send({
      jsonrpc: "2.0",
      id: originalId,
      result: {
        response: Object.hasOwn(message, "result") ? message.result : null,
        error: Object.hasOwn(message, "error") ? message.error : null,
      },
    });
    return;
  }

  if (message.method === "initialize") {
    initializeParams = message.params;
    send({ jsonrpc: "2.0", id: message.id, result: { ready: true } });
    return;
  }
  if (message.method === "initialized") {
    initialized = true;
    send({ jsonrpc: "2.0", method: "fixture/initialized", params: {} });
    return;
  }
  if (message.id === undefined) {
    if (message.method === "emit-event") {
      send({ jsonrpc: "2.0", method: "fixture/event", params: message.params ?? {} });
    }
    return;
  }

  switch (message.method) {
    case "handshake":
      send({
        jsonrpc: "2.0",
        id: message.id,
        result: { initializeParams, initialized },
      });
      break;
    case "echo":
      send({ jsonrpc: "2.0", id: message.id, result: message.params ?? null });
      break;
    case "fail":
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: {
          code: "fixture_error",
          message: "fixture failure",
          data: { reason: "test" },
        },
      });
      break;
    case "never":
      break;
    case "delay":
      setTimeout(() => {
        send({
          jsonrpc: "2.0",
          id: message.id,
          result: { delayed: message.params?.ms ?? 0 },
        });
      }, message.params?.ms ?? 0);
      break;
    case "duplicate-count":
      send({ jsonrpc: "2.0", id: message.id, result: { count: duplicateResponses } });
      break;
    case "server-request": {
      const serverId = `server-${++serverRequestCounter}`;
      serverRequests.set(serverId, message.id);
      send({
        jsonrpc: "2.0",
        id: serverId,
        method: "fixture/approval",
        params: message.params ?? {},
      });
      break;
    }
    case "malformed":
      process.stdout.write("{not-json}\n");
      break;
    case "exit":
      setTimeout(() => process.exit(23), 20);
      break;
    default:
      send({
        jsonrpc: "2.0",
        id: message.id,
        error: { code: "unknown_method", message: `Unknown method ${message.method}` },
      });
  }
}

const lines = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
lines.on("line", (line) => {
  if (!line.trim()) return;
  try {
    handle(JSON.parse(line));
  } catch {
    send({
      jsonrpc: "2.0",
      id: null,
      error: { code: "parse_error", message: "Invalid fixture input" },
    });
  }
});
