import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { SessionHomeRecord } from "../server/contracts.js";
import { SessionIndex } from "../server/session-index.js";

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});

async function fixture() {
  const directory = await mkdtemp(path.join(tmpdir(), "native-session-index-"));
  directories.push(directory);
  return path.join(directory, "session-index.json");
}

function home(sessionId: string): SessionHomeRecord {
  return {
    version: 1,
    sessionId,
    directory: `${sessionId}-directory`,
    agentName: "paseo-test",
    promptHash: "0".repeat(64),
  };
}

describe("SessionIndex", () => {
  it("persists native-ID to home mappings across instances", async () => {
    const filePath = await fixture();
    const index = new SessionIndex(filePath);
    await index.put({ nativeSessionId: "native-1", home: home("home-1"), cwd: "/work", title: "First" });

    const reopened = new SessionIndex(filePath);
    await expect(reopened.get("native-1")).resolves.toMatchObject({
      nativeSessionId: "native-1",
      home: home("home-1"),
      cwd: "/work",
      title: "First",
    });
    expect((await stat(filePath)).mode & 0o077).toBe(0);
  });

  it("serializes concurrent writes without losing records", async () => {
    const index = new SessionIndex(await fixture());
    await Promise.all(
      Array.from({ length: 12 }, (_, position) =>
        index.put({ nativeSessionId: `native-${position}`, home: home(`home-${position}`), cwd: "/work" }),
      ),
    );

    expect(await index.list()).toHaveLength(12);
  });

  it("replaces and removes records by native session ID", async () => {
    const index = new SessionIndex(await fixture());
    await index.put({ nativeSessionId: "native-1", home: home("old-home"), cwd: "/old" });
    await index.put({ nativeSessionId: "native-1", home: home("new-home"), cwd: "/new" });
    await index.put({ nativeSessionId: "native-2", home: home("other-home"), cwd: "/other" });

    expect(await index.get("native-1")).toMatchObject({ home: home("new-home"), cwd: "/new" });
    await index.remove("native-1");
    expect(await index.get("native-1")).toBeUndefined();
    expect(await index.get("native-2")).toBeDefined();
  });

  it("rejects a malformed index instead of silently dropping persistence", async () => {
    const filePath = await fixture();
    await writeFile(filePath, "not json\n");
    const index = new SessionIndex(filePath);

    await expect(index.list()).rejects.toThrow();
    await expect(readFile(filePath, "utf8")).resolves.toBe("not json\n");
  });
});
