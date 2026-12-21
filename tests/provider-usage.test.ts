import type { PluginServerContext } from "@getpaseo/plugin/server";
import type { ProviderRegistration } from "@getpaseo/plugin/server/provider";
import type { UsageSourceRegistration } from "@getpaseo/plugin/server/usage";
import { describe, expect, it, vi } from "vitest";
import contribute from "../index.server.js";

describe("native-vibe plugin usage registration", () => {
  it("registers the provider and its Paseo usage source", () => {
    const providers: ProviderRegistration[] = [];
    const usageSources: UsageSourceRegistration[] = [];
    const server = {
      registerProvider: vi.fn((provider: ProviderRegistration) => {
        providers.push(provider);
      }),
      registerUsageSource: vi.fn((source: UsageSourceRegistration) => {
        usageSources.push(source);
      }),
    } as unknown as PluginServerContext;

    contribute(server);

    expect(providers.map((provider) => provider.id)).toEqual(["native-vibe"]);
    expect(usageSources.map((source) => source.id)).toEqual(["native-vibe"]);
    expect(usageSources[0]?.providers).toEqual(["native-vibe"]);
  });
});
