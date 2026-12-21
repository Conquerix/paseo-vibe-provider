import type { PluginServerContext } from "@getpaseo/plugin/server";
import { createNativeVibeProvider } from "./server/provider.js";
import { NativeVibeUsage } from "./server/usage.js";

export default function contribute(server: PluginServerContext) {
  const usage = new NativeVibeUsage();
  server.registerUsageSource(usage.registration());
  server.registerProvider(createNativeVibeProvider(usage));
  return () => {};
}
