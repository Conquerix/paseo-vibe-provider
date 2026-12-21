import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import type { UsageScope } from "@getpaseo/plugin/server/usage";
import { describe, expect, it, vi } from "vitest";
import type {
  AppServerClientLike,
  AppServerConnectOptions,
  JsonObject,
  ProviderAccountSummary,
} from "../server/contracts.js";
import { NativeVibeUsage } from "../server/usage.js";

const NOW = Date.parse("2026-12-18T12:00:00.000Z");
const RESET = "2027-01-01T00:00:00Z";
const TEMP_HOME = "/tmp/paseo-vibe-usage-test";

const launch: ProviderLaunch = {
  command: "vibe-app-server",
  args: [],
  env: {
    PATH: "/usr/bin",
    HOME: "/Users/test",
    MISTRAL_API_KEY: "secret-key",
    MISTRAL_TOKEN: "secret-token",
    VIBE_HOME: "/original-vibe-home",
  },
};

function account(usedPct = 37.5): ProviderAccountSummary {
  return {
    status: "ready",
    planKind: "chat",
    planName: "INDIVIDUAL",
    planTitle: "Pro",
    keyScope: "vibe",
    vibeBudgetUsagePercent: usedPct,
    vibeBudgetResetAt: RESET,
    paygEnabled: false,
  };
}

function accountPayload(usedPct = 37.5, paygEnabled = false) {
  return {
    account: {
      status: "ready",
      email: "person@example.com",
      plan: { kind: "chat", name: "INDIVIDUAL", title: "Pro" },
      apiKey: { preview: "sensitive-preview", scope: "vibe", credential: "secret-key" },
      budget: { usagePercentage: usedPct, resetAt: RESET, paygEnabled },
    },
  };
}

function identityPayload(identity: unknown = {
  id: "stable-customer-id",
  email: "person@example.com",
  organization: { id: "org-1", name: "Acme" },
}) {
  return { identity };
}

function fakeClient(options: {
  account?: unknown;
  identity?: unknown;
  startError?: unknown;
  stopError?: unknown;
} = {}) {
  const requests: Array<{ method: string; params: JsonObject | undefined }> = [];
  const client: AppServerClientLike = {
    async request<T>(method: string, params?: JsonObject): Promise<T> {
      requests.push({ method, params });
      switch (method) {
        case "session/start":
          if (options.startError) throw options.startError;
          return { state: { session: { id: "native-usage" } } } as T;
        case "account/read":
          return (options.account ?? accountPayload()) as T;
        case "identity/read":
          return (options.identity ?? identityPayload()) as T;
        case "session/stop":
          if (options.stopError) throw options.stopError;
          return {} as T;
        default:
          throw new Error(`Unexpected request: ${method}`);
      }
    },
    async notify() {},
    async respond() {},
    close: vi.fn(async () => {}),
  };
  return { client, requests };
}

function harness(options: {
  account?: unknown;
  identity?: unknown;
  startError?: unknown;
  stopError?: unknown;
  readAccount?: (client: AppServerClientLike, sessionId: string) => Promise<ProviderAccountSummary>;
} = {}) {
  const { client, requests } = fakeClient(options);
  const connectOptions: AppServerConnectOptions[] = [];
  const connect = vi.fn(async (input: AppServerConnectOptions) => {
    connectOptions.push(input);
    return client;
  });
  const removeTemporaryHome = vi.fn(async () => {});
  const usage = new NativeVibeUsage({
    connect,
    readAccount: options.readAccount,
    now: () => NOW,
    makeTemporaryHome: async () => TEMP_HOME,
    removeTemporaryHome,
  });
  return { usage, client, requests, connect, connectOptions, removeTemporaryHome };
}

function sessionScope(overrides: Partial<Extract<UsageScope, { kind: "session" }>> = {}): UsageScope {
  return {
    kind: "session",
    provider: "native-vibe",
    env: { SESSION_SETTING: "session" },
    launch: {
      command: launch.command,
      args: launch.args,
      env: { ...launch.env, LAUNCH_SETTING: "launch" },
    },
    ...overrides,
  };
}

describe("NativeVibeUsage", () => {
  it("discovers the monthly allowance through an isolated ephemeral session without a turn", async () => {
    const { usage, requests, connectOptions, removeTemporaryHome, client } = harness();

    const accounts = await usage.registration().discover(sessionScope());

    expect(connectOptions).toHaveLength(1);
    const options = connectOptions[0]!;
    expect(options.env.VIBE_HOME).toBe(TEMP_HOME);
    expect(options.env.MISTRAL_API_KEY).toBeUndefined();
    expect(options.env.MISTRAL_TOKEN).toBeUndefined();
    expect(options.env.SESSION_SETTING).toBe("session");
    expect(options.env.LAUNCH_SETTING).toBe("launch");
    expect(options.cwd).toBe(TEMP_HOME);

    const start = requests.find((request) => request.method === "session/start");
    expect(start?.params).toEqual({
      agentConfig: {
        cwd: TEMP_HOME,
        approvalPolicy: "ask",
        trustWorkspace: false,
        mcpServers: [],
        enabledTools: [],
      },
      project: { kind: "none" },
      kind: "ephemeral",
      sessionOnly: true,
    });
    expect(start?.params).not.toHaveProperty("firstTurn");
    expect(requests.find((request) => request.method === "account/read")?.params).toEqual({
      sessionId: "native-usage",
    });
    expect(requests.find((request) => request.method === "identity/read")?.params).toEqual({
      sessionId: "native-usage",
    });

    expect(accounts).toHaveLength(1);
    const discovered = accounts[0]!;
    expect(discovered.key).toMatch(/^vibe\.[a-f0-9]{32}$/);
    expect(discovered.key).not.toContain("stable-customer-id");
    expect(discovered.label).toBe("Mistral Vibe · Acme");
    expect(discovered.harness).toBe("Mistral Vibe");
    expect(discovered.provider).toBe("native-vibe");
    expect(JSON.stringify(discovered.input)).not.toContain("stable-customer-id");
    expect(JSON.stringify(discovered.input)).not.toContain("person@example.com");
    expect(JSON.stringify(discovered.input)).not.toContain("secret-key");
    expect(discovered.report).toEqual({
      status: "available",
      observedAt: "2026-12-18T12:00:00.000Z",
      planLabel: "Pro",
      windows: [
        {
          id: "monthly",
          label: "Monthly Vibe allowance",
          shortLabel: "mo",
          summary: true,
          usedPct: 37.5,
          remainingPct: 62.5,
          resetsAt: RESET,
          tone: "ok",
        },
      ],
      details: [{ id: "payg", label: "Pay-as-you-go", value: "Off" }],
    });
    expect(requests.some((request) => request.method === "session/stop")).toBe(true);
    expect(client.close).toHaveBeenCalledOnce();
    expect(removeTemporaryHome).toHaveBeenCalledWith(TEMP_HOME);
  });

  it("refreshes from the stored launch when no chat is open", async () => {
    const { usage, connect } = harness();
    const registration = usage.registration();
    const [discovered] = await registration.discover(sessionScope());

    const report = await registration.fetch(discovered!.input);

    expect(connect).toHaveBeenCalledTimes(2);
    expect(report).toMatchObject({
      status: "available",
      windows: [expect.objectContaining({ id: "monthly", usedPct: 37.5 })],
    });
  });

  it("reuses an open session and caches only its hashed identity", async () => {
    const { client, requests } = fakeClient();
    const connect = vi.fn(async () => {
      throw new Error("A temporary process should not be started");
    });
    const readAccount = vi.fn()
      .mockResolvedValueOnce(account(42))
      .mockResolvedValueOnce(account(43));
    const usage = new NativeVibeUsage({
      connect,
      readAccount,
      now: () => NOW,
      makeTemporaryHome: async () => {
        throw new Error("A temporary home should not be created");
      },
    });

    const key = await usage.observe("paseo-1", launch, client, "native-live", account(37.5));
    const registration = usage.registration();
    const first = await registration.fetch({ account: key });
    const second = await registration.fetch({ account: key });

    expect(connect).not.toHaveBeenCalled();
    expect(readAccount).toHaveBeenNthCalledWith(1, client, "native-live");
    expect(readAccount).toHaveBeenNthCalledWith(2, client, "native-live");
    expect(first).toMatchObject({ windows: [expect.objectContaining({ usedPct: 42 })] });
    expect(second).toMatchObject({ windows: [expect.objectContaining({ usedPct: 43 })] });
    expect(requests.filter((request) => request.method === "identity/read")).toHaveLength(1);
  });

  it("keeps discovery offline and ignores other providers", async () => {
    const { usage, connect } = harness();
    const registration = usage.registration();

    await expect(registration.discover(sessionScope({ offline: true }))).resolves.toEqual([]);
    await expect(registration.discover(sessionScope({ provider: "other" }))).resolves.toEqual([]);
    expect(connect).not.toHaveBeenCalled();
  });

  it("maps high usage and PAYG without hiding the reset", async () => {
    const { usage } = harness({ account: accountPayload(95, true) });

    const [discovered] = await usage.registration().discover(sessionScope());

    expect(discovered?.report).toMatchObject({
      status: "available",
      windows: [
        expect.objectContaining({
          usedPct: 95,
          remainingPct: 5,
          resetsAt: RESET,
          tone: "danger",
        }),
      ],
      details: [{ id: "payg", label: "Pay-as-you-go", value: "On", tone: "warning" }],
    });
  });

  it("reports rejected and missing quota distinctly", async () => {
    const rejected = harness({
      account: { account: { status: "unauthorized" } },
    });
    const [rejectedAccount] = await rejected.usage.registration().discover(sessionScope());
    expect(rejectedAccount?.report).toEqual({
      status: "unavailable",
      problem: { kind: "rejected", status: 401, refreshedBy: "vibe-app-server" },
    });

    const missing = harness({
      account: { account: { status: "ready", plan: { kind: "chat", name: "INDIVIDUAL" } } },
    });
    const [missingAccount] = await missing.usage.registration().discover(sessionScope());
    expect(missingAccount?.report).toEqual({
      status: "unavailable",
      problem: {
        kind: "no_quota",
        detail: "Vibe did not report a monthly allowance for this login.",
      },
    });
  });

  it("distinguishes missing keys and temporarily unavailable account data", async () => {
    const missingKey = harness({ account: { account: { status: "missing_key" } } });
    const [missingKeyAccount] = await missingKey.usage.registration().discover(sessionScope());
    expect(missingKeyAccount?.report).toEqual({
      status: "error",
      error: "Vibe is missing an API key. Sign in or configure a provider key to refresh usage.",
    });

    const unavailable = harness({ account: { account: { status: "unavailable" } } });
    const [unavailableAccount] = await unavailable.usage.registration().discover(sessionScope());
    expect(unavailableAccount?.report).toEqual({
      status: "error",
      error: "Vibe account information is temporarily unavailable. Refresh usage to try again.",
    });
  });

  it("reuses an open quota session when identity is unavailable", async () => {
    const { client } = fakeClient({ identity: identityPayload(null) });
    const connect = vi.fn(async () => {
      throw new Error("A temporary process should not be started");
    });
    const readAccount = vi.fn(async () => account(44));
    const usage = new NativeVibeUsage({
      connect,
      readAccount,
      now: () => NOW,
      makeTemporaryHome: async () => {
        throw new Error("A temporary home should not be created");
      },
    });

    const key = await usage.observe("paseo-1", launch, client, "native-live", account());
    const report = await usage.registration().fetch({ account: key });

    expect(key).toMatch(/^vibe-local\.[a-f0-9]{32}$/);
    expect(report).toMatchObject({ windows: [expect.objectContaining({ usedPct: 44 })] });
    expect(connect).not.toHaveBeenCalled();
  });

  it("passes the session model to the isolated no-turn reader", async () => {
    const { usage, requests } = harness();

    await usage.registration().discover(sessionScope({ model: "native-vibe/mistral-5-0-flash" }));

    const start = requests.find((request) => request.method === "session/start");
    expect(start?.params?.model).toBe("mistral-5-0-flash");
    expect(start?.params).not.toHaveProperty("firstTurn");
  });

  it("sanitizes discovery failures and still cleans up after a start error", async () => {
    const { usage, client, removeTemporaryHome } = harness({
      startError: new Error("person@example.com secret-key"),
    });

    const error = await usage.registration().discover(sessionScope()).then(
      () => null,
      (reason: unknown) => reason as Error,
    );

    expect(error?.message).toBe(
      "Could not read Mistral Vibe usage. Check that vibe-app-server is installed and signed in.",
    );
    expect(error?.message).not.toContain("person@example.com");
    expect(error?.message).not.toContain("secret-key");
    expect(client.close).toHaveBeenCalledOnce();
    expect(removeTemporaryHome).toHaveBeenCalledWith(TEMP_HOME);
  });

  it("cleans up and preserves the report when session stop fails", async () => {
    const { usage, client, removeTemporaryHome } = harness({
      stopError: new Error("stop failed"),
    });

    const [discovered] = await usage.registration().discover(sessionScope());

    expect(discovered?.report?.status).toBe("available");
    expect(client.close).toHaveBeenCalledOnce();
    expect(removeTemporaryHome).toHaveBeenCalledWith(TEMP_HOME);
  });

  it("detects an account change instead of returning another login's report", async () => {
    const options: { identity?: unknown } = { identity: identityPayload() };
    const { usage } = harness(options);
    const registration = usage.registration();
    const [discovered] = await registration.discover(sessionScope());
    options.identity = identityPayload({ id: "different-customer" });

    const report = await registration.fetch(discovered!.input);

    expect(report).toEqual({
      status: "error",
      error: "Mistral Vibe account changed. Refresh the usage list.",
    });
  });

  it("omits PAYG details when Vibe does not report the flag", async () => {
    const { usage } = harness({
      account: {
        account: {
          status: "ready",
          budget: { usagePercentage: 1, resetAt: RESET },
        },
      },
    });

    const [discovered] = await usage.registration().discover(sessionScope());

    expect(discovered?.report).toMatchObject({ status: "available", details: [] });
  });

  it("discovers through a global resolved launch", async () => {
    const { usage } = harness();

    const accounts = await usage.registration().discover({
      kind: "global",
      launch: { command: launch.command, args: launch.args, env: launch.env },
    });

    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.report?.status).toBe("available");
  });

  it("uses a secret-free stable fallback key when identity is unavailable", async () => {
    const first = harness({ identity: identityPayload(null) });
    const second = harness({ identity: identityPayload(null) });
    const third = harness({ identity: identityPayload(null) });
    const firstScope = sessionScope();
    const secondScope = sessionScope({
      env: { SESSION_SETTING: "different-session" },
      launch: {
        command: launch.command,
        args: launch.args,
        env: {
          ...launch.env,
          LAUNCH_SETTING: "different-launch",
          MISTRAL_API_KEY: "rotated-secret",
          VIBE_HOME: "/another-home",
        },
      },
    });

    const [firstAccount] = await first.usage.registration().discover(firstScope);
    const [secondAccount] = await second.usage.registration().discover(secondScope);
    const [globalAccount] = await third.usage.registration().discover({
      kind: "global",
      launch: {
        command: launch.command,
        args: launch.args,
        env: { ...launch.env, HOME: "/different-home", LAUNCH_SETTING: "global" },
      },
    });

    expect(firstAccount?.key).toMatch(/^vibe-local\.[a-f0-9]{32}$/);
    expect(secondAccount?.key).toBe(firstAccount?.key);
    expect(globalAccount?.key).toBe(firstAccount?.key);
    expect(JSON.stringify(firstAccount?.input)).not.toContain("secret");
  });
});
