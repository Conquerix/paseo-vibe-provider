import { describe, expect, it } from "vitest";
import { z } from "zod";
import { readNativeAccount } from "../server/account.js";
import { readNativeCatalog } from "../server/catalog.js";
import type { AppServerClientLike, JsonObject } from "../server/contracts.js";

function fakeClient(responses: Record<string, unknown>) {
  const calls: Array<{ method: string; params: JsonObject | undefined }> = [];
  const client: AppServerClientLike = {
    async request<T>(method: string, params?: JsonObject): Promise<T> {
      calls.push({ method, params });
      if (!Object.hasOwn(responses, method)) throw new Error(`Unexpected request: ${method}`);
      return responses[method] as T;
    },
    async notify() {},
    async respond() {},
    async close() {},
  };
  return { client, calls };
}

const devstral = {
  name: "devstral-latest",
  alias: "devstral",
  displayName: "Devstral 2",
  thinking: "high",
  thinkingLevels: ["off", "high", "xhigh"],
  maxContextLength: 262_144,
  requires: null,
};

function configResponse(models: unknown[] = [devstral], overrides: Record<string, unknown> = {}) {
  return {
    config: {
      activeModel: models[0],
      defaultModelAlias: "devstral",
      defaultApprovalPolicy: "accept-edits",
      models,
      ...overrides,
    },
  };
}

function policy(name: string, safety: string) {
  return {
    name,
    displayName: name
      .split("-")
      .map((part) => part[0]?.toUpperCase() + part.slice(1))
      .join(" "),
    description: `${name} description`,
    safety,
  };
}

describe("readNativeCatalog", () => {
  it("passively maps models, defaults, aliases, context windows, and per-model thinking", async () => {
    const small = {
      name: "mistral-small-latest",
      alias: "small",
      displayName: "Mistral Small",
      thinking: "low",
      thinkingLevels: ["off", "low"],
      maxContextLength: null,
      requires: { kind: "higher_plan" },
    };
    const { client, calls } = fakeClient({
      "config/read": configResponse([devstral, small]),
      "agents/list": { approvalPolicies: [] },
    });

    const catalog = await readNativeCatalog(client, "/workspace");

    expect(calls).toEqual([
      { method: "config/read", params: { cwd: "/workspace" } },
      { method: "agents/list", params: {} },
    ]);
    expect(catalog.defaultModel).toBe("devstral");
    expect(catalog.defaultMode).toBe("accept-edits");
    expect(catalog.defaultThinkingOption).toBe("high");
    expect(catalog.thinkingOptions).toEqual([
      { id: "off", label: "Off" },
      { id: "high", label: "High", isDefault: true },
      { id: "xhigh", label: "Extra High" },
    ]);
    expect(catalog.models).toEqual([
      {
        id: "devstral",
        aliases: ["devstral-latest"],
        label: "Devstral 2",
        isDefault: true,
        isSelectable: true,
        contextWindowMaxTokens: 262_144,
        thinkingOptions: [
          { id: "off", label: "Off" },
          { id: "high", label: "High", isDefault: true },
          { id: "xhigh", label: "Extra High" },
        ],
        defaultThinkingOptionId: "high",
      },
      {
        id: "small",
        aliases: ["mistral-small-latest"],
        label: "Mistral Small",
        isDefault: false,
        isSelectable: false,
        thinkingOptions: [
          { id: "off", label: "Off" },
          { id: "low", label: "Low", isDefault: true },
        ],
        defaultThinkingOptionId: "low",
      },
    ]);
  });

  it("uses Vibe's standard thinking levels and approval policy when defaults are omitted", async () => {
    const basic = {
      name: "basic",
      alias: "basic",
      displayName: "Basic",
      thinking: "off",
    };
    const { client, calls } = fakeClient({
      "config/read": configResponse([basic], { defaultApprovalPolicy: undefined }),
      "agents/list": { approvalPolicies: [] },
    });

    const catalog = await readNativeCatalog(client);

    expect(calls).toEqual([
      { method: "config/read", params: {} },
      { method: "agents/list", params: {} },
    ]);
    expect(catalog.defaultMode).toBe("accept-edits");
    expect(catalog.defaultThinkingOption).toBe("off");
    expect(catalog.models[0]?.thinkingOptions?.map((option) => option.id)).toEqual([
      "off",
      "low",
      "medium",
      "high",
      "max",
    ]);
    expect(catalog.models[0]?.defaultThinkingOptionId).toBe("off");
  });

  it("keeps the active thinking level selectable when it is outside thinkingLevels", async () => {
    const custom = {
      ...devstral,
      thinking: "turbo",
      thinkingLevels: ["off", "high"],
    };
    const { client } = fakeClient({
      "config/read": configResponse([custom]),
      "agents/list": { approvalPolicies: [] },
    });

    const catalog = await readNativeCatalog(client);

    expect(catalog.models[0]?.thinkingOptions).toEqual([
      { id: "off", label: "Off" },
      { id: "high", label: "High" },
      { id: "turbo", label: "turbo", isDefault: true },
    ]);
    expect(catalog.models[0]?.defaultThinkingOptionId).toBe("turbo");
    expect(catalog.defaultThinkingOption).toBe("turbo");
  });

  it("marks models with a missing provider API key as not selectable", async () => {
    const missingKey = {
      ...devstral,
      alias: "missing-key",
      missingApiKey: { provider: "mistral", envVar: "MISTRAL_API_KEY" },
    };
    const { client } = fakeClient({
      "config/read": configResponse([devstral, missingKey]),
      "agents/list": { approvalPolicies: [] },
    });

    const catalog = await readNativeCatalog(client);

    expect(catalog.models.find((model) => model.id === "devstral")?.isSelectable).toBe(true);
    expect(catalog.models.find((model) => model.id === "missing-key")).toMatchObject({
      isSelectable: false,
      description: "Missing provider API key for mistral. Configure MISTRAL_API_KEY before selecting this model.",
      metadata: { missingApiKey: { provider: "mistral", envVar: "MISTRAL_API_KEY" } },
    });
  });

  it("maps approval safety to explicit security tiers and marks only YOLO unattended", async () => {
    const { client } = fakeClient({
      "config/read": configResponse(),
      "agents/list": {
        approvalPolicies: [
          policy("read-only", "safe"),
          policy("ask", "neutral"),
          policy("accept-edits", "destructive"),
          policy("smart-approve", "smart"),
          policy("auto-approve", "yolo"),
        ],
      },
    });

    const catalog = await readNativeCatalog(client);

    expect(
      catalog.modes.map((mode) => ({
        id: mode.id,
        permissionTier: mode.permissionTier,
        isUnattended: mode.isUnattended,
      })),
    ).toEqual([
      { id: "read-only", permissionTier: "planning", isUnattended: undefined },
      { id: "ask", permissionTier: "safe", isUnattended: undefined },
      { id: "accept-edits", permissionTier: "moderate", isUnattended: undefined },
      { id: "smart-approve", permissionTier: "moderate", isUnattended: undefined },
      { id: "auto-approve", permissionTier: "dangerous", isUnattended: true },
    ]);
  });
});

describe("readNativeAccount", () => {
  it("maps camelCase plan, key scope, and budget fields while redacting sensitive values", async () => {
    const credential = ["sensitive", "credential"].join("-");
    const keyPreview = ["key", "preview"].join("-");
    const { client, calls } = fakeClient({
      "account/read": {
        account: {
          status: "ready",
          email: "person@example.com",
          plan: { kind: "chat", name: "INDIVIDUAL", title: "Pro" },
          apiKey: {
            preview: keyPreview,
            scope: "vibe",
            accessScope: "personal_and_shared",
            credential,
          },
          budget: {
            usagePercentage: 37.5,
            resetAt: "2027-01-01T00:00:00Z",
            paygEnabled: false,
          },
          planOffer: { kind: "upgrade_to_pro", url: "https://example.com/?credential=secret" },
          credentials: { token: credential },
          environment: { MISTRAL_API_KEY: credential },
        },
        email: "person@example.com",
      },
    });

    const account = await readNativeAccount(client, "session-1");

    expect(calls).toEqual([{ method: "account/read", params: { sessionId: "session-1" } }]);
    expect(account).toStrictEqual({
      status: "ready",
      planKind: "chat",
      planName: "INDIVIDUAL",
      planTitle: "Pro",
      keyScope: "vibe",
      accessScope: "personal_and_shared",
      vibeBudgetUsagePercent: 37.5,
      vibeBudgetResetAt: "2027-01-01T00:00:00Z",
      paygEnabled: false,
    });
    expect(JSON.stringify(account)).not.toContain(credential);
    expect(JSON.stringify(account)).not.toContain(keyPreview);
    expect(JSON.stringify(account)).not.toContain("person@example.com");
  });

  it("omits absent details including an unreported PAYG flag", async () => {
    const empty = fakeClient({ "account/read": { account: { status: "unavailable" } } });
    await expect(readNativeAccount(empty.client, "empty")).resolves.toStrictEqual({
      status: "unavailable",
    });

    const budget = fakeClient({
      "account/read": {
        account: { status: "ready", budget: { usagePercentage: 0, resetAt: null } },
      },
    });
    await expect(readNativeAccount(budget.client, "budget")).resolves.toStrictEqual({
      status: "ready",
      vibeBudgetUsagePercent: 0,
    });
  });
});

describe("payload validation", () => {
  it("rejects malformed catalog and account payloads with Zod errors", async () => {
    const badModel = fakeClient({
      "config/read": configResponse([{ ...devstral, thinkingLevels: "high" }]),
      "agents/list": { approvalPolicies: [] },
    });
    await expect(readNativeCatalog(badModel.client)).rejects.toBeInstanceOf(z.ZodError);

    const badPolicy = fakeClient({
      "config/read": configResponse(),
      "agents/list": { approvalPolicies: [policy("unknown", "unexpected")] },
    });
    await expect(readNativeCatalog(badPolicy.client)).rejects.toBeInstanceOf(z.ZodError);

    const badAccount = fakeClient({
      "account/read": {
        account: { status: "ready", budget: { usagePercentage: "37.5" } },
      },
    });
    await expect(readNativeAccount(badAccount.client, "bad")).rejects.toBeInstanceOf(z.ZodError);
  });
});
