import { homedir } from "node:os";
import path from "node:path";
import {
  negotiateProviderCapabilities,
  type ProviderRegistration,
} from "@getpaseo/plugin/server/provider";
import { connectAppServer } from "./app-server-client.js";
import { readNativeAccount } from "./account.js";
import { readNativeCatalog } from "./catalog.js";
import { NativeVibeConnection } from "./connection.js";
import { PermissionCoordinator } from "./permissions.js";
import { SessionHomeManager } from "./session-home.js";
import { SessionIndex } from "./session-index.js";
import type { NativeVibeUsage } from "./usage.js";

export const NATIVE_VIBE_CAPABILITIES = [
  "prompt.message",
  "prompt.image",
  "prompt.steer",
  "session.can_stop_runtime",
  "session.archive",
  "session.configure",
  "session.launch_wrap",
  "session.list",
  "session.metrics",
  "session.persistence",
  "session.subsession",
  "session.unarchive",
  "session.revert.both",
  "session.revert.conversation",
  "session.revert.files",
  "permission",
  "request.cancel",
] as const;

export function createNativeVibeProvider(usage: NativeVibeUsage): ProviderRegistration {
  const paseoHome = process.env.PASEO_HOME || path.join(homedir(), ".paseo");
  const pluginData = path.join(paseoHome, "plugin-data", "paseo-vibe-provider");
  const homes = new SessionHomeManager(path.join(pluginData, "sessions"));
  const index = new SessionIndex(path.join(pluginData, "session-index.json"));

  return {
    id: "native-vibe",
    label: "Mistral Vibe (native)",
    description: "Dedicated Vibe app-server provider with native system instructions and session context",
    command: ["vibe-app-server"],
    catalogRefresh: "on_demand",
    launchWrap: true,
    async status({ launch }) {
      if (launch) usage.remember(launch);
      return launch
        ? {
            available: true,
            diagnostic: "Native app-server transport; sessions use the isolated Vibe home and OS keyring",
          }
        : {
            available: false,
            diagnostic: "vibe-app-server launch configuration is unavailable",
          };
    },
    async connect(request) {
      if (!request.launch) throw new Error("native-vibe requires a daemon-resolved launch");
      usage.remember(request.launch);
      return new NativeVibeConnection(
        negotiateProviderCapabilities(request.capabilities, NATIVE_VIBE_CAPABILITIES),
        {
          launch: request.launch,
          homes,
          index,
          connect: connectAppServer,
          readCatalog: readNativeCatalog,
          readAccount: readNativeAccount,
          permissions: new PermissionCoordinator(),
          usage,
        },
      );
    },
  };
}
