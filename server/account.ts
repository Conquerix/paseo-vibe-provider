import { z } from "zod";
import type { AppServerClientLike, ProviderAccountSummary } from "./contracts.js";

const accountReadSchema = z.object({
  account: z.object({
    status: z.string(),
    plan: z
      .object({
        kind: z.string(),
        name: z.string(),
        title: z.string().nullable().optional(),
      })
      .nullable()
      .optional(),
    apiKey: z
      .object({
        scope: z.string(),
        accessScope: z.string().nullable().optional(),
      })
      .nullable()
      .optional(),
    budget: z
      .object({
        usagePercentage: z.number().finite().min(0),
        resetAt: z.string().nullable().optional(),
        paygEnabled: z.boolean().optional(),
      })
      .nullable()
      .optional(),
  }),
});

/** Reads only non-sensitive account facts; credentials and key material stay in Vibe. */
export async function readNativeAccount(
  client: AppServerClientLike,
  sessionId: string,
): Promise<ProviderAccountSummary> {
  const payload = await client.request<unknown>("account/read", { sessionId });
  const { account } = accountReadSchema.parse(payload);
  const summary: ProviderAccountSummary = { status: account.status };

  if (account.plan) {
    summary.planKind = account.plan.kind;
    summary.planName = account.plan.name;
    if (account.plan.title != null) summary.planTitle = account.plan.title;
  }
  if (account.apiKey) {
    summary.keyScope = account.apiKey.scope;
    if (account.apiKey.accessScope != null) {
      summary.accessScope = account.apiKey.accessScope;
    }
  }
  if (account.budget) {
    summary.vibeBudgetUsagePercent = account.budget.usagePercentage;
    if (account.budget.resetAt != null) {
      summary.vibeBudgetResetAt = account.budget.resetAt;
    }
    if (account.budget.paygEnabled !== undefined) {
      summary.paygEnabled = account.budget.paygEnabled;
    }
  }

  return summary;
}
