import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const hostProvidedPackages = new Set(["@getpaseo/plugin", "zod"]);

async function typescriptFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  const files = await Promise.all(
    entries.map(async (entry) => {
      const target = path.join(directory, entry.name);
      if (entry.isDirectory()) return typescriptFiles(target);
      const isRuntimeSource =
        (target.endsWith(".ts") && !target.endsWith(".d.ts")) ||
        target.endsWith(".js");
      return entry.isFile() && isRuntimeSource ? [target] : [];
    }),
  );
  return files.flat();
}

describe("published plugin package", () => {
  it("keeps server imports resolvable in a clean Git installation", async () => {
    const files = await typescriptFiles(path.join(root, "server"));
    const unresolved: string[] = [];

    for (const file of files) {
      const source = (await readFile(file, "utf8"))
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      const imports = source.matchAll(
        /\bfrom\s*["']([^"']+)["']|\bimport\s*["']([^"']+)["']/g,
      );
      for (const match of imports) {
        const specifier = match[1] ?? match[2];
        if (
          specifier.startsWith(".") ||
          specifier.startsWith("node:") ||
          [...hostProvidedPackages].some(
            (pkg) => specifier === pkg || specifier.startsWith(`${pkg}/`),
          )
        ) {
          continue;
        }
        unresolved.push(`${path.relative(root, file)}: ${specifier}`);
      }
    }

    expect(unresolved).toEqual([]);
  });

  it("ships the license for vendored runtime code", async () => {
    const license = await readFile(
      path.join(root, "server/vendor/smol-toml/LICENSE"),
      "utf8",
    );
    expect(license).toContain("Redistribution and use");
    expect(license).toContain("Squirrel Chat");
  });
});
