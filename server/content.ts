import type { ProviderContent } from "@getpaseo/plugin/server/provider";
import type { JsonObject } from "./contracts.js";

/**
 * Converts Paseo prompt blocks to the app-server's `ContentBlock` wire shape.
 * Vibe images nest their bytes in an `ImageAttachment`; a flat ACP image block
 * is not valid for `turn/start` or `turn/steer`.
 */
export function toAppServerContent(
  content: readonly ProviderContent[],
): JsonObject[] {
  return content.map((block): JsonObject => {
    const kind = block.type;
    const mimeType = "mimeType" in block ? block.mimeType : undefined;
    if (block.type === "text" && !("mimeType" in block)) {
      return { type: "text", text: block.text };
    }

    if (block.type === "image") {
      return {
        type: "image",
        attachment: {
          source: { kind: "inline", data: block.data },
          alias: "image",
          mimeType: block.mimeType,
        },
      };
    }

    throw new Error(
      `Unsupported Paseo content attachment: ${mimeType ? `${kind} (${mimeType})` : kind}`,
    );
  });
}
