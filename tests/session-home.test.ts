import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { parse, stringify } from "smol-toml";
import { afterEach, describe, expect, it } from "vitest";
import { SessionHomeManager } from "../server/session-home.js";

const temporaryDirectories: string[] = [];

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map((directory) => rm(directory, { recursive: true, force: true })),
  );
});

async function makeFixture() {
  const base = await mkdtemp(path.join(tmpdir(), "paseo-session-home-"));
  temporaryDirectories.push(base);
  const root = path.join(base, "plugin-sessions");
  const sourceHome = path.join(base, "user-vibe");
  await mkdir(sourceHome, { recursive: true });
  return { base, root, sourceHome };
}

function runtimeEnvFixture(): string {
  const name = ["MISTRAL", "API_KEY"].join("_");
  const value = ["sk", "runtime", "fixture"].join("-");
  return `${name}=${value}\n`;
}

describe("SessionHomeManager", () => {
  it("preserves the exact prompt as append-only agent instructions and replaces default_agent", async () => {
    const { root, sourceHome } = await makeFixture();
    const originalConfig = [
      'default_agent = "user-agent"',
      'active_model = "user-model"',
      "",
      "[session_logging]",
      "enabled = true",
      "",
    ].join("\n");
    await writeFile(path.join(sourceHome, "config.toml"), originalConfig);
    await writeFile(path.join(sourceHome, ".env"), runtimeEnvFixture());
    const systemPrompt = [
      'Paseo says "hello" and leaves \\server\\share intact',
      "",
      "/skill and //skill text stay exact",
      'Triple quotes """ and a trailing slash \\',
      "final line",
    ].join("\n");
    const manager = new SessionHomeManager(root, { sourceHome });

    const handle = await manager.create({
      sessionId: "session-with-quotes",
      systemPrompt,
    });

    expect(handle.record.version).toBe(1);
    expect(handle.record.sessionId).toBe("session-with-quotes");
    expect(path.isAbsolute(handle.record.directory)).toBe(false);
    expect(handle.home).toBe(path.join(root, handle.record.directory));
    expect(handle.record.promptHash).toBe(
      createHash("sha256").update(systemPrompt, "utf8").digest("hex"),
    );

    const agentPath = path.join(
      handle.home,
      "agents",
      `${handle.agentName}.toml`,
    );
    const agent = parse(await readFile(agentPath, "utf8"));
    expect(agent.agent_type).toBe("agent");
    expect(agent.instructions).toBe(systemPrompt);
    expect(Object.hasOwn(agent, "system_prompt_id")).toBe(false);
    expect(Object.hasOwn(agent, "system_prompt_behavior")).toBe(false);

    const configText = await readFile(path.join(handle.home, "config.toml"), "utf8");
    const config = parse(configText);
    expect(config.default_agent).toBe(handle.agentName);
    expect(config.active_model).toBe("user-model");
    expect(config.session_logging).toEqual({ enabled: true });
    expect(configText.match(/^default_agent\s*=/gm)).toHaveLength(1);
    expect(await readFile(path.join(sourceHome, "config.toml"), "utf8")).toBe(
      originalConfig,
    );
    await expect(lstat(path.join(handle.home, ".env"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("creates a selecting config when the user has no config.toml", async () => {
    const { root, sourceHome } = await makeFixture();
    const manager = new SessionHomeManager(root, { sourceHome });

    const handle = await manager.create({ sessionId: "without-config" });

    const config = parse(
      await readFile(path.join(handle.home, "config.toml"), "utf8"),
    );
    expect(config).toEqual({ default_agent: handle.agentName });
    const agent = parse(
      await readFile(
        path.join(handle.home, "agents", `${handle.agentName}.toml`),
        "utf8",
      ),
    );
    expect(agent.instructions).toBe("");
  });

  it.skipIf(process.platform === "win32")("keeps directories and files owner-only", async () => {
    const { root, sourceHome } = await makeFixture();
    const manager = new SessionHomeManager(root, { sourceHome });
    const handle = await manager.create({
      sessionId: "private-mode",
      systemPrompt: "private prompt",
    });

    for (const directory of [
      root,
      handle.home,
      path.join(handle.home, "agents"),
    ]) {
      expect((await stat(directory)).mode & 0o777).toBe(0o700);
    }
    for (const file of [
      path.join(handle.home, "config.toml"),
      path.join(handle.home, "agents", `${handle.agentName}.toml`),
    ]) {
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
  });

  it("inherits user resources without modifying their source or inheriting .env", async () => {
    const { root, sourceHome } = await makeFixture();
    const directories = [
      "agents",
      "config.d",
      "prompts",
      "skills/demo",
      "plugins/demo",
      "hooks.d",
    ];
    await Promise.all(
      directories.map((directory) =>
        mkdir(path.join(sourceHome, directory), { recursive: true }),
      ),
    );
    const files = {
      "agents/existing.toml": 'instructions = "Existing user agent"\n',
      "config.d/models.toml": 'active_model = "fragment-model"\n',
      "prompts/custom.md": "Custom prompt\n",
      "skills/demo/SKILL.md": "---\nname: demo\n---\nSkill body\n",
      "plugins/demo/plugin.json": '{"name":"demo"}\n',
      "hooks.d/local.toml": '[[hooks]]\nname = "local"\n',
      "AGENTS.md": "User AGENTS instructions\n",
      "hooks.toml": '[[hooks]]\nname = "user-hook"\n',
      "trusted_folders.toml": 'trusted = ["/work/project"]\n',
    };
    await Promise.all(
      Object.entries(files).map(([name, contents]) =>
        writeFile(path.join(sourceHome, name), contents),
      ),
    );
    await writeFile(path.join(sourceHome, ".env"), runtimeEnvFixture());
    const manager = new SessionHomeManager(root, { sourceHome });

    const handle = await manager.create({ sessionId: "inherit-resources" });

    for (const name of [
      "config.d",
      "prompts",
      "skills",
      "plugins",
      "hooks.d",
      "AGENTS.md",
      "agents/existing.toml",
    ]) {
      expect((await lstat(path.join(handle.home, name))).isSymbolicLink()).toBe(
        true,
      );
    }
    for (const [name, contents] of Object.entries(files)) {
      expect(await readFile(path.join(handle.home, name), "utf8")).toBe(contents);
      expect(await readFile(path.join(sourceHome, name), "utf8")).toBe(contents);
    }
    expect(
      (await lstat(path.join(handle.home, "agents", `${handle.agentName}.toml`)))
        .isSymbolicLink(),
    ).toBe(false);

    for (const name of ["hooks.toml", "trusted_folders.toml"]) {
      expect((await lstat(path.join(handle.home, name))).isSymbolicLink()).toBe(
        false,
      );
    }
    await writeFile(
      path.join(handle.home, "trusted_folders.toml"),
      'trusted = ["/session/only"]\n',
    );
    expect(await readFile(path.join(sourceHome, "trusted_folders.toml"), "utf8")).toBe(
      files["trusted_folders.toml"],
    );
    await expect(lstat(path.join(handle.home, ".env"))).rejects.toMatchObject({
      code: "ENOENT",
    });
  });

  it("copies .env owner-only only when explicitly requested", async () => {
    const { root, sourceHome } = await makeFixture();
    const envFixture = runtimeEnvFixture();
    await writeFile(path.join(sourceHome, ".env"), envFixture);
    const manager = new SessionHomeManager(root, {
      sourceHome,
      inheritEnvFile: true,
    });

    const handle = await manager.create({ sessionId: "explicit-env" });

    const inheritedEnv = path.join(handle.home, ".env");
    expect(await readFile(inheritedEnv, "utf8")).toBe(envFixture);
    expect((await lstat(inheritedEnv)).isSymbolicLink()).toBe(false);
    if (process.platform !== "win32") {
      expect((await stat(inheritedEnv)).mode & 0o777).toBe(0o600);
    }
  });

  it("isolates concurrent sessions and their prompts", async () => {
    const { root, sourceHome } = await makeFixture();
    const manager = new SessionHomeManager(root, { sourceHome });

    const handles = await Promise.all(
      Array.from({ length: 10 }, (_, index) =>
        manager.create({
          sessionId: `concurrent-${index}`,
          systemPrompt: `Prompt ${index}\n/skill-${index}`,
        }),
      ),
    );

    expect(new Set(handles.map((handle) => handle.home)).size).toBe(handles.length);
    for (const [index, handle] of handles.entries()) {
      const agent = parse(
        await readFile(
          path.join(handle.home, "agents", `${handle.agentName}.toml`),
          "utf8",
        ),
      );
      expect(agent.instructions).toBe(`Prompt ${index}\n/skill-${index}`);
      const config = parse(
        await readFile(path.join(handle.home, "config.toml"), "utf8"),
      );
      expect(config.default_agent).toBe(handle.agentName);
    }
  });

  it("restores a persisted record and rejects changed required files", async () => {
    const { root, sourceHome } = await makeFixture();
    const manager = new SessionHomeManager(root, { sourceHome });
    const handle = await manager.create({
      sessionId: "restore-me",
      systemPrompt: "Restore this exact prompt\nwith a newline",
    });
    const newManager = new SessionHomeManager(root, { sourceHome });

    await expect(newManager.restore(handle.record)).resolves.toEqual(handle);

    const configPath = path.join(handle.home, "config.toml");
    const configText = await readFile(configPath, "utf8");
    await rm(configPath);
    await expect(newManager.restore(handle.record)).rejects.toThrow();
    await writeFile(configPath, configText, { mode: 0o600 });

    const agentPath = path.join(
      handle.home,
      "agents",
      `${handle.agentName}.toml`,
    );
    const agent = parse(await readFile(agentPath, "utf8"));
    await writeFile(
      agentPath,
      stringify({ ...agent, instructions: "tampered" }),
    );
    await expect(newManager.restore(handle.record)).rejects.toThrow(
      /recorded prompt/,
    );
  });

  it("rejects symlinked required files without touching their targets", async () => {
    const { base, root, sourceHome } = await makeFixture();
    const manager = new SessionHomeManager(root, { sourceHome });
    const handle = await manager.create({ sessionId: "symlinked-config" });
    const externalConfig = path.join(base, "external-config.toml");
    await writeFile(externalConfig, 'default_agent = "external"\n');
    const configPath = path.join(handle.home, "config.toml");
    await rm(configPath);
    await symlink(externalConfig, configPath);

    await expect(manager.restore(handle.record)).rejects.toThrow(/regular files/);
    expect(await readFile(externalConfig, "utf8")).toBe(
      'default_agent = "external"\n',
    );
  });

  it("removes only the owned session tree and never follows resource symlinks", async () => {
    const { base, root, sourceHome } = await makeFixture();
    await mkdir(path.join(sourceHome, "prompts"), { recursive: true });
    await writeFile(path.join(sourceHome, "prompts", "keep.md"), "keep prompt\n");
    const external = path.join(base, "external");
    await mkdir(external);
    await writeFile(path.join(external, "keep.txt"), "keep external\n");
    const manager = new SessionHomeManager(root, { sourceHome });
    const first = await manager.create({ sessionId: "remove-first" });
    const second = await manager.create({ sessionId: "remove-second" });
    await symlink(external, path.join(first.home, "external-link"), "dir");
    await mkdir(root, { recursive: true });
    await writeFile(path.join(root, "unrelated.txt"), "keep sibling\n");

    await manager.remove("remove-first");

    await expect(lstat(first.home)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(external, "keep.txt"), "utf8")).toBe(
      "keep external\n",
    );
    expect(
      await readFile(path.join(sourceHome, "prompts", "keep.md"), "utf8"),
    ).toBe("keep prompt\n");
    expect(await readFile(path.join(root, "unrelated.txt"), "utf8")).toBe(
      "keep sibling\n",
    );
    await expect(manager.restore(second.record)).resolves.toEqual(second);
    await expect(manager.remove("remove-first")).resolves.toBeUndefined();
    await manager.remove("remove-second");
    await expect(lstat(second.home)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("rejects traversal in identifiers and records", async () => {
    const { base, root, sourceHome } = await makeFixture();
    const manager = new SessionHomeManager(root, { sourceHome });

    for (const sessionId of [
      "../escape",
      "..\\escape",
      path.join(base, "absolute-escape"),
      ".",
      "..",
    ]) {
      await expect(manager.create({ sessionId })).rejects.toThrow(
        /path traversal/,
      );
      await expect(manager.remove(sessionId)).rejects.toThrow(/path traversal/);
    }

    const handle = await manager.create({ sessionId: "safe-session" });
    await expect(
      manager.restore({ ...handle.record, directory: "../escape" }),
    ).rejects.toThrow(/confinement/);
    await expect(
      manager.restore({
        ...handle.record,
        directory: path.join(base, "absolute-escape"),
      }),
    ).rejects.toThrow(/confinement/);
  });

  it("finds only the home matching the requested prompt", async () => {
    const { root, sourceHome } = await makeFixture();
    const manager = new SessionHomeManager(root, { sourceHome });
    const handle = await manager.create({
      sessionId: "prompt-variant",
      systemPrompt: "first prompt",
    });

    await expect(
      manager.find({ sessionId: "prompt-variant", systemPrompt: "first prompt" }),
    ).resolves.toEqual(handle);
    await expect(
      manager.find({ sessionId: "prompt-variant", systemPrompt: "different prompt" }),
    ).resolves.toBeUndefined();
    await expect(
      manager.find({ sessionId: "missing", systemPrompt: "first prompt" }),
    ).resolves.toBeUndefined();
  });

  it("updates prompts in place without moving history or breaking older records", async () => {
    const { root, sourceHome } = await makeFixture();
    const manager = new SessionHomeManager(root, { sourceHome });
    const original = await manager.create({
      sessionId: "stable-history",
      systemPrompt: "first prompt",
    });
    const historyFile = path.join(
      original.home,
      "logs",
      "session",
      "unified",
      "native-1",
      "history.json",
    );
    await mkdir(path.dirname(historyFile), { recursive: true });
    await writeFile(historyFile, "preserve me\n");

    const updated = await manager.updatePrompt(original.record, "second prompt");

    expect(updated.home).toBe(original.home);
    expect(updated.record.directory).toBe(original.record.directory);
    expect(updated.record.promptHash).not.toBe(original.record.promptHash);
    expect(await readFile(historyFile, "utf8")).toBe("preserve me\n");
    const updatedAgent = parse(
      await readFile(path.join(updated.home, "agents", `${updated.agentName}.toml`), "utf8"),
    );
    expect(updatedAgent.instructions).toBe("second prompt");
    await expect(manager.restore(original.record)).resolves.toEqual(original);
    await expect(manager.restore(updated.record)).resolves.toEqual(updated);
  });

  it("imports only the requested session artifacts and filters the index", async () => {
    const { root, sourceHome } = await makeFixture();
    const manager = new SessionHomeManager(root, { sourceHome });
    const unified = path.join(sourceHome, "logs", "session", "unified");
    await mkdir(path.join(unified, "native-1", "journal"), { recursive: true });
    await mkdir(path.join(unified, "native-2"), { recursive: true });
    await writeFile(path.join(unified, "native-1", "journal", "turn.jsonl"), "first\n");
    await writeFile(path.join(unified, "native-2", "other.json"), "other\n");
    await writeFile(
      path.join(unified, ".session-index.json"),
      JSON.stringify({
        catalog_version: 1,
        entries: [
          { identity: { session_id: "native-1" } },
          { identity: { session_id: "native-2" } },
        ],
      }),
    );
    await mkdir(path.join(sourceHome, "logs", "session", "active"), { recursive: true });
    await writeFile(path.join(sourceHome, "logs", "session", "active", "native-1.lock"), "stale\n");

    const handle = await manager.create({
      sessionId: "imported-session",
      systemPrompt: "",
      importSessionId: "native-1",
    });

    expect(
      await readFile(path.join(handle.home, "logs", "session", "unified", "native-1", "journal", "turn.jsonl"), "utf8"),
    ).toBe("first\n");
    await expect(
      lstat(path.join(handle.home, "logs", "session", "unified", "native-2")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    const index = JSON.parse(
      await readFile(path.join(handle.home, "logs", "session", "unified", ".session-index.json"), "utf8"),
    );
    expect(index.entries).toEqual([{ identity: { session_id: "native-1" } }]);
    await expect(
      lstat(path.join(handle.home, "logs", "session", "active", "native-1.lock")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("cleans up a failed import when the native artifact is missing", async () => {
    const { root, sourceHome } = await makeFixture();
    const manager = new SessionHomeManager(root, { sourceHome });

    await expect(
      manager.create({ sessionId: "missing-import", importSessionId: "missing" }),
    ).rejects.toThrow(/artifact not found/);
    expect(await readdir(root)).toEqual([]);
  });

  it("refuses a session-directory symlink during restore and removal", async () => {
    const { base, root, sourceHome } = await makeFixture();
    const manager = new SessionHomeManager(root, { sourceHome });
    const handle = await manager.create({ sessionId: "directory-symlink" });
    const external = path.join(base, "external-home");
    await mkdir(external);
    await writeFile(path.join(external, "keep.txt"), "do not delete\n");
    const parkedHome = `${handle.home}-parked`;
    await rename(handle.home, parkedHome);
    await symlink(external, handle.home, "dir");

    await expect(manager.restore(handle.record)).rejects.toThrow(/real directory/);
    await expect(manager.remove("directory-symlink")).rejects.toThrow(
      /real directory/,
    );
    expect(await readFile(path.join(external, "keep.txt"), "utf8")).toBe(
      "do not delete\n",
    );

    await unlink(handle.home);
    await rename(parkedHome, handle.home);
    await chmod(handle.home, 0o700);
  });
});
