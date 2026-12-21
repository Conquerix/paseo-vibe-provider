import type {
  ProviderCatalog,
  ProviderMode,
  ProviderModel,
  ProviderThinkingOption,
} from "@getpaseo/plugin/server/provider";
import { z } from "zod";
import type { AppServerClientLike } from "./contracts.js";

const DEFAULT_THINKING_LEVELS = ["off", "low", "medium", "high", "max"] as const;
const THINKING_LABELS: Readonly<Record<string, string>> = {
  off: "Off",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

const thinkingLevelSchema = z.string().regex(/\S/);
const modelSchema = z.object({
  name: z.string(),
  alias: z.string(),
  displayName: z.string(),
  thinking: thinkingLevelSchema,
  thinkingLevels: z.array(thinkingLevelSchema).optional(),
  maxContextLength: z.number().int().positive().nullable().optional(),
  requires: z.object({ kind: z.literal("higher_plan") }).nullable().optional(),
  missingApiKey: z.object({ provider: z.string(), envVar: z.string() }).nullable().optional(),
});

const configReadSchema = z.object({
  config: z.object({
    activeModel: modelSchema,
    defaultModelAlias: z.string(),
    defaultApprovalPolicy: z.string().optional(),
    models: z.array(modelSchema),
  }),
});

const approvalPolicySchema = z.object({
  name: z.string(),
  displayName: z.string(),
  description: z.string(),
  safety: z.enum(["safe", "neutral", "destructive", "smart", "yolo"]),
});

const agentsListSchema = z.object({
  approvalPolicies: z.array(approvalPolicySchema),
});

type NativeModel = z.infer<typeof modelSchema>;
type NativeApprovalPolicy = z.infer<typeof approvalPolicySchema>;

const MODE_SECURITY = {
  safe: { permissionTier: "planning", colorTier: "planning" },
  neutral: { permissionTier: "safe", colorTier: "safe" },
  destructive: { permissionTier: "moderate", colorTier: "moderate" },
  smart: { permissionTier: "moderate", colorTier: "moderate" },
  yolo: { permissionTier: "dangerous", colorTier: "dangerous" },
} as const;

function thinkingOptions(model: NativeModel): ProviderThinkingOption[] {
  const levels = [
    ...new Set([...(model.thinkingLevels ?? DEFAULT_THINKING_LEVELS), model.thinking]),
  ];
  return levels.map((level) => ({
    id: level,
    label: THINKING_LABELS[level] ?? level,
    ...(level === model.thinking ? { isDefault: true } : {}),
  }));
}

function providerModel(model: NativeModel, defaultModelAlias: string): ProviderModel {
  return {
    id: model.alias,
    ...(model.name === model.alias ? {} : { aliases: [model.name] }),
    label: model.displayName,
    isDefault: model.alias === defaultModelAlias,
    isSelectable: model.requires == null && model.missingApiKey == null,
    ...(model.missingApiKey ? {
      description: `Missing provider API key for ${model.missingApiKey.provider}. Configure ${model.missingApiKey.envVar} before selecting this model.`,
      metadata: {
        missingApiKey: {
          provider: model.missingApiKey.provider,
          envVar: model.missingApiKey.envVar,
        },
      },
    } : {}),
    ...(model.maxContextLength == null
      ? {}
      : { contextWindowMaxTokens: model.maxContextLength }),
    thinkingOptions: thinkingOptions(model),
    defaultThinkingOptionId: model.thinking,
  };
}

function providerMode(policy: NativeApprovalPolicy): ProviderMode {
  const security = MODE_SECURITY[policy.safety];
  return {
    id: policy.name,
    label: policy.displayName,
    description: policy.description,
    colorTier: security.colorTier,
    permissionTier: security.permissionTier,
    ...(policy.safety === "yolo" ? { isUnattended: true } : {}),
  };
}

/** Discovers the native catalog without opening or modifying a session. */
export async function readNativeCatalog(
  client: AppServerClientLike,
  cwd?: string,
): Promise<ProviderCatalog> {
  const [configPayload, agentsPayload] = await Promise.all([
    client.request<unknown>("config/read", cwd === undefined ? {} : { cwd }),
    client.request<unknown>("agents/list", {}),
  ]);
  const { config } = configReadSchema.parse(configPayload);
  const { approvalPolicies } = agentsListSchema.parse(agentsPayload);

  return {
    models: config.models.map((model) => providerModel(model, config.defaultModelAlias)),
    modes: approvalPolicies.map(providerMode),
    thinkingOptions: thinkingOptions(config.activeModel),
    defaultModel: config.defaultModelAlias,
    defaultMode: config.defaultApprovalPolicy ?? "accept-edits",
    defaultThinkingOption: config.activeModel.thinking,
  };
}
