import type { Dirent } from "node:fs";
import { chmod, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import type { ProviderLaunch } from "@getpaseo/plugin/server/provider";
import {
  hashAccountKey,
  toneFromUsedPct,
  unavailable,
  windowFromUsedPct,
  type UsageAccount,
  type UsageDetail,
  type UsageReport,
  type UsageScope,
  type UsageSourceRegistration,
} from "@getpaseo/plugin/server/usage";
import { readNativeAccount } from "./account.js";
import { connectAppServer } from "./app-server-client.js";
import type {
  AppServerClientLike,
  AppServerConnectOptions,
  ProviderAccountSummary,
} from "./contracts.js";

const USAGE_READ_ERROR =
  "Could not read Mistral Vibe usage. Check that vibe-app-server is installed and signed in.";

const inputSchema = z
  .object({ account: z.string().regex(/^[A-Za-z0-9._-]{1,128}$/) })
  .strict();

const identityResponseSchema = z.object({
  identity: z
    .object({
      id: z.string().min(1),
      organization: z.object({ name: z.string() }).nullable().optional(),
      workspace: z.object({ name: z.string() }).nullable().optional(),
    })
    .nullable()
    .optional(),
});

const sessionStartSchema = z.object({
  state: z.object({ session: z.object({ id: z.string().min(1) }) }),
});

interface IdentityDetails {
  id: string;
  organizationName?: string;
  workspaceName?: string;
}

interface LaunchRecord {
  launch: ProviderLaunch;
  model?: string;
}

interface ActiveSession extends LaunchRecord {
  key: string;
  label: string;
  hasQuota: boolean;
  observedAt: number;
  read(): Promise<ProviderAccountSummary>;
}

interface Observation {
  key: string;
  label: string;
  report: UsageReport;
}

export interface NativeVibeUsageOptions {
  connect?: (options: AppServerConnectOptions) => Promise<AppServerClientLike>;
  readAccount?: (
    client: AppServerClientLike,
    sessionId: string,
  ) => Promise<ProviderAccountSummary>;
  now?: () => number;
  makeTemporaryHome?: () => Promise<string>;
  removeTemporaryHome?: (home: string) => Promise<void>;
}

function normalizeEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value !== undefined) normalized[key] = value;
  }
  return normalized;
}

function nonEmpty(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed ? trimmed : undefined;
}

function isCredentialKey(key: string): boolean {
  return (
    key === "MISTRAL_API_KEY" ||
    key.startsWith("VIBE_") ||
    /(?:API_?KEY|TOKEN|SECRET|CREDENTIAL)/i.test(key)
  );
}

function usageModel(model: string | undefined): string | undefined {
  const trimmed = nonEmpty(model);
  if (!trimmed) return undefined;
  return trimmed.startsWith("native-vibe/")
    ? trimmed.slice("native-vibe/".length)
    : trimmed;
}

async function makeTemporaryHome(): Promise<string> {
  const home = await mkdtemp(path.join(tmpdir(), "paseo-vibe-usage-"));
  await chmod(home, 0o700);
  return home;
}

async function makeWritable(root: string): Promise<void> {
  await chmod(root, 0o700).catch(() => undefined);
  let entries: Dirent[];
  try {
    entries = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const target = path.join(root, entry.name);
    if (entry.isDirectory()) await makeWritable(target);
    else await chmod(target, 0o600).catch(() => undefined);
  }
}

async function removeTemporaryHome(home: string): Promise<void> {
  await makeWritable(home);
  await rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
}

export class NativeVibeUsage {
  private readonly connect: (options: AppServerConnectOptions) => Promise<AppServerClientLike>;
  private readonly readAccount: (
    client: AppServerClientLike,
    sessionId: string,
  ) => Promise<ProviderAccountSummary>;
  private readonly now: () => number;
  private readonly makeTemporaryHome: () => Promise<string>;
  private readonly removeTemporaryHome: (home: string) => Promise<void>;
  private readonly launches = new Map<string, LaunchRecord>();
  private readonly sessions = new Map<string, ActiveSession>();
  private recentLaunch: ProviderLaunch | undefined;

  constructor(options: NativeVibeUsageOptions = {}) {
    this.connect = options.connect ?? connectAppServer;
    this.readAccount = options.readAccount ?? readNativeAccount;
    this.now = options.now ?? Date.now;
    this.makeTemporaryHome = options.makeTemporaryHome ?? makeTemporaryHome;
    this.removeTemporaryHome = options.removeTemporaryHome ?? removeTemporaryHome;
  }

  registration(): UsageSourceRegistration {
    return {
      id: "native-vibe",
      label: "Mistral Vibe",
      provider: "native-vibe",
      providers: ["native-vibe"],
      input: inputSchema,
      discover: (scope) => this.discover(scope),
      fetch: (input) => this.fetch(input),
    };
  }

  remember(launch: ProviderLaunch): void {
    this.recentLaunch = launch;
  }

  async observe(
    sessionId: string,
    launch: ProviderLaunch,
    client: AppServerClientLike,
    nativeSessionId: string,
    account: ProviderAccountSummary,
    model?: string,
  ): Promise<string> {
    const identity = await this.readIdentity(client, nativeSessionId).catch(() => undefined);
    const { key, label } = this.identityKey(identity, launch);
    const resolvedModel = usageModel(model);
    this.remember(launch);
    this.launches.set(key, { launch, ...(resolvedModel ? { model: resolvedModel } : {}) });
    this.sessions.set(sessionId, {
      key,
      label,
      launch,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      hasQuota: account.vibeBudgetUsagePercent !== undefined,
      observedAt: this.now(),
      read: () => this.readAccount(client, nativeSessionId),
    });
    return key;
  }

  detach(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  async discover(scope: UsageScope): Promise<UsageAccount[]> {
    if (scope.kind === "session" && (scope.provider !== "native-vibe" || scope.offline)) {
      return [];
    }

    if (scope.kind === "session") {
      for (const active of this.latestSessions()) {
        try {
          const account = await active.read();
          if (account.vibeBudgetUsagePercent !== undefined) {
            active.hasQuota = true;
            active.observedAt = this.now();
            return [
              this.usageAccount(active.key, active.label, active.launch, this.report(account)),
            ];
          }
          active.hasQuota = false;
        } catch {
          // Try another open session before falling back to an isolated reader.
        }
      }
    }

    const record = this.resolveLaunch(scope);
    let observation: Observation;
    try {
      observation = await this.readIsolated(record.launch, record.model);
    } catch {
      throw new Error(USAGE_READ_ERROR);
    }
    this.launches.set(observation.key, record);
    return [
      this.usageAccount(
        observation.key,
        observation.label,
        record.launch,
        observation.report,
      ),
    ];
  }

  async fetch(value: unknown): Promise<UsageReport> {
    const { account: key } = inputSchema.parse(value);
    const active = [...this.sessions.values()]
      .filter((session) => session.key === key && session.hasQuota)
      .sort((left, right) => right.observedAt - left.observedAt)[0];

    if (active) {
      try {
        const account = await active.read();
        if (account.vibeBudgetUsagePercent !== undefined) {
          active.observedAt = this.now();
          return this.report(account);
        }
        active.hasQuota = false;
      } catch {
        // A closed or switched session falls back to the isolated reader.
      }
    }

    const stored = this.launches.get(key);
    const record: LaunchRecord | undefined = stored ?? (active
      ? { launch: active.launch, ...(active.model ? { model: active.model } : {}) }
      : undefined);
    if (!record) {
      return {
        status: "error",
        error: "Mistral Vibe usage login is no longer available. Refresh the usage list.",
      };
    }

    try {
      const observation = await this.readIsolated(record.launch, record.model);
      if (observation.key !== key) {
        return {
          status: "error",
          error: "Mistral Vibe account changed. Refresh the usage list.",
        };
      }
      this.launches.set(key, record);
      return observation.report;
    } catch {
      return { status: "error", error: USAGE_READ_ERROR };
    }
  }

  private latestSessions(): ActiveSession[] {
    return [...this.sessions.values()].sort(
      (left, right) =>
        Number(right.hasQuota) - Number(left.hasQuota) || right.observedAt - left.observedAt,
    );
  }

  private usageAccount(
    key: string,
    label: string,
    launch: ProviderLaunch,
    report: UsageReport,
  ): UsageAccount {
    this.remember(launch);
    return {
      key,
      label,
      harness: "Mistral Vibe",
      provider: "native-vibe",
      input: { account: key },
      report,
    };
  }

  private resolveLaunch(scope: UsageScope): LaunchRecord {
    const model = scope.kind === "session" ? usageModel(scope.model) : undefined;
    if (scope.launch) {
      return {
        launch: {
          command: scope.launch.command,
          args: scope.launch.args,
          env:
            scope.kind === "session"
              ? { ...scope.launch.env, ...scope.env }
              : { ...scope.launch.env },
        },
        ...(model ? { model } : {}),
      };
    }
    if (this.recentLaunch) {
      return {
        launch: {
          ...this.recentLaunch,
          env:
            scope.kind === "session"
              ? { ...this.recentLaunch.env, ...scope.env }
              : { ...this.recentLaunch.env },
        },
        ...(model ? { model } : {}),
      };
    }
    const env = normalizeEnv(process.env);
    return {
      launch: {
        command: "vibe-app-server",
        args: [],
        env: scope.kind === "session" ? { ...env, ...scope.env } : env,
      },
      ...(model ? { model } : {}),
    };
  }

  private async readIdentity(
    client: AppServerClientLike,
    sessionId: string,
  ): Promise<IdentityDetails | undefined> {
    const payload = await client.request<unknown>("identity/read", { sessionId });
    const { identity } = identityResponseSchema.parse(payload);
    if (!identity) return undefined;
    const organizationName = nonEmpty(identity.organization?.name);
    const workspaceName = nonEmpty(identity.workspace?.name);
    return {
      id: identity.id,
      ...(organizationName ? { organizationName } : {}),
      ...(workspaceName ? { workspaceName } : {}),
    };
  }

  private identityKey(
    identity: IdentityDetails | undefined,
    launch: ProviderLaunch,
  ): { key: string; label: string } {
    if (identity) {
      const qualifier = identity.organizationName ?? identity.workspaceName;
      return {
        key: `vibe.${hashAccountKey(identity.id).slice(0, 32)}`,
        label: qualifier ? `Mistral Vibe · ${qualifier}` : "Mistral Vibe",
      };
    }

    // Environment hashing would create duplicate accounts across isolated homes and
    // session scopes. Command identity is stable; older identity-less logins on the
    // same binary necessarily share this fallback because no account ID is available.
    const locator = JSON.stringify({ command: launch.command, args: launch.args });
    return {
      key: `vibe-local.${hashAccountKey(locator).slice(0, 32)}`,
      label: "Mistral Vibe",
    };
  }

  private report(account: ProviderAccountSummary): UsageReport {
    const usedPct = account.vibeBudgetUsagePercent;
    if (usedPct === undefined) {
      const status = account.status?.toLowerCase();
      if (status === "unauthorized" || status === "unauthenticated" || status === "rejected") {
        return unavailable({ kind: "rejected", status: 401, refreshedBy: "vibe-app-server" });
      }
      if (status === "missing_key") {
        return {
          status: "error",
          error: "Vibe is missing an API key. Sign in or configure a provider key to refresh usage.",
        };
      }
      if (status === "unavailable") {
        return {
          status: "error",
          error: "Vibe account information is temporarily unavailable. Refresh usage to try again.",
        };
      }
      return unavailable({
        kind: "no_quota",
        detail:
          status === "expired"
            ? "Vibe login expired. Sign in again to refresh usage."
            : "Vibe did not report a monthly allowance for this login.",
      });
    }

    const planLabel = nonEmpty(account.planTitle) ?? nonEmpty(account.planName);
    const details: UsageDetail[] = [];
    if (account.paygEnabled !== undefined) {
      details.push({
        id: "payg",
        label: "Pay-as-you-go",
        value: account.paygEnabled ? "On" : "Off",
        ...(account.paygEnabled ? { tone: "warning" as const } : {}),
      });
    }

    return {
      status: "available",
      observedAt: new Date(this.now()).toISOString(),
      ...(planLabel ? { planLabel } : {}),
      windows: [
        windowFromUsedPct({
          id: "monthly",
          label: "Monthly Vibe allowance",
          shortLabel: "mo",
          summary: true,
          utilizationPct: usedPct,
          resetsAt: account.vibeBudgetResetAt,
          tone: toneFromUsedPct(usedPct),
        }),
      ],
      details,
    };
  }

  private async readIsolated(
    launch: ProviderLaunch,
    model?: string,
  ): Promise<Observation> {
    const home = await this.makeTemporaryHome();
    let client: AppServerClientLike | undefined;
    let nativeSessionId: string | undefined;
    try {
      const env = { ...launch.env };
      for (const key of Object.keys(env)) {
        if (isCredentialKey(key)) delete env[key];
      }
      env.VIBE_HOME = home;

      client = await this.connect({
        command: launch.command,
        args: launch.args,
        env,
        cwd: home,
        clientInfo: {
          name: "paseo-vibe-usage",
          version: "0.1.0",
          title: "Paseo Vibe Usage",
          entrypoint: "cli",
        },
        capabilities: {},
      });
      const started = await client.request<unknown>("session/start", {
        agentConfig: {
          cwd: home,
          approvalPolicy: "ask",
          trustWorkspace: false,
          mcpServers: [],
          enabledTools: [],
        },
        project: { kind: "none" },
        kind: "ephemeral",
        sessionOnly: true,
        ...(model ? { model } : {}),
      });
      nativeSessionId = sessionStartSchema.parse(started).state.session.id;
      const account = await this.readAccount(client, nativeSessionId);
      const identity = await this.readIdentity(client, nativeSessionId).catch(() => undefined);
      const { key, label } = this.identityKey(identity, launch);
      return { key, label, report: this.report(account) };
    } finally {
      if (client) {
        if (nativeSessionId) {
          await client
            .request("session/stop", { sessionId: nativeSessionId, reason: "exit" })
            .catch(() => undefined);
        }
        await client.close().catch(() => undefined);
      }
      await this.removeTemporaryHome(home);
    }
  }
}
