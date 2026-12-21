import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import type { Dirent, Stats } from "node:fs";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rmdir,
  stat,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { parse, stringify } from "./vendor/smol-toml/dist/index.js";
import type {
  SessionHomeHandle,
  SessionHomeManagerLike,
  SessionHomeRecord,
} from "./contracts.js";

const MANIFEST_FILE = "paseo-session.json";
const PROMPT_HASH_PATTERN = /^[0-9a-f]{64}$/;
const LINKED_RESOURCES = [
  "config.d",
  "prompts",
  "skills",
  "plugins",
  "hooks.d",
  "AGENTS.md",
] as const;
const COPIED_RESOURCES = ["hooks.toml", "trusted_folders.toml"] as const;

export interface SessionHomeManagerOptions {
  sourceHome?: string;
  inheritEnvFile?: boolean;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  return String(error.code);
}

function isMissing(error: unknown): boolean {
  return errorCode(error) === "ENOENT";
}

function validateSessionId(sessionId: unknown): asserts sessionId is string {
  if (
    typeof sessionId !== "string" ||
    sessionId.length === 0 ||
    sessionId.length > 256 ||
    sessionId === "." ||
    sessionId === ".." ||
    sessionId.includes("/") ||
    sessionId.includes("\\") ||
    /[\u0000-\u001f\u007f]/.test(sessionId) ||
    path.isAbsolute(sessionId) ||
    path.win32.isAbsolute(sessionId)
  ) {
    throw new Error("Invalid session identifier; path traversal is not allowed");
  }
}

function sessionDirectory(sessionId: string): string {
  validateSessionId(sessionId);
  const slug = sessionId
    .normalize("NFKC")
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^[-_]+|[-_]+$/g, "")
    .slice(0, 48);
  return `${slug || "session"}-${sha256(sessionId)}`;
}

function agentName(promptHash: string): string {
  return `paseo-${promptHash}`;
}

function parseRecord(value: unknown): SessionHomeRecord {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Invalid session home record");
  }
  const candidate = value as Record<string, unknown>;
  validateSessionId(candidate.sessionId);
  if (
    candidate.version !== 1 ||
    typeof candidate.directory !== "string" ||
    typeof candidate.agentName !== "string" ||
    typeof candidate.promptHash !== "string" ||
    !PROMPT_HASH_PATTERN.test(candidate.promptHash)
  ) {
    throw new Error("Invalid session home record");
  }

  const directory = sessionDirectory(candidate.sessionId);
  const expectedAgentName = agentName(candidate.promptHash);
  if (
    candidate.directory !== directory ||
    candidate.directory !== path.basename(candidate.directory) ||
    path.isAbsolute(candidate.directory) ||
    path.win32.isAbsolute(candidate.directory) ||
    candidate.agentName !== expectedAgentName
  ) {
    throw new Error("Session home record violates path confinement");
  }

  return {
    version: 1,
    sessionId: candidate.sessionId,
    directory,
    agentName: expectedAgentName,
    promptHash: candidate.promptHash,
  };
}

function parseToml(source: string, description: string) {
  try {
    return parse(source, {
      integersAsBigInt: "asNeeded",
      unsafeKeyBehaviour: "throw",
    });
  } catch {
    throw new Error(`Invalid ${description} TOML`);
  }
}

function parseJson(source: string): unknown {
  try {
    return JSON.parse(source) as unknown;
  } catch {
    throw new Error("Invalid session home manifest");
  }
}

function assertPrivateDirectory(info: Stats, description: string): void {
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error(`${description} must be a real directory`);
  }
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    throw new Error(`${description} must be owner-only`);
  }
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await lstat(filePath);
    return true;
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
}

async function writePrivateFile(filePath: string, contents: string): Promise<void> {
  await writeFile(filePath, contents, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o600,
  });
  await chmod(filePath, 0o600);
}

async function replacePrivateFile(filePath: string, contents: string): Promise<void> {
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents, { encoding: "utf8", flag: "wx", mode: 0o600 });
    await chmod(temporary, 0o600);
    await rename(temporary, filePath);
  } finally {
    await unlink(temporary).catch(() => undefined);
  }
}

async function copyPrivateFileIfPresent(
  source: string,
  destination: string,
): Promise<boolean> {
  let info: Stats;
  try {
    info = await stat(source);
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
  if (!info.isFile()) {
    throw new Error("Inherited Vibe resources must be regular files");
  }
  await copyFile(source, destination, fsConstants.COPYFILE_EXCL);
  await chmod(destination, 0o600);
  return true;
}

function symlinkType(info: Stats): "file" | "dir" | "junction" {
  if (!info.isDirectory()) return "file";
  return process.platform === "win32" ? "junction" : "dir";
}

async function linkResourceIfPresent(
  source: string,
  destination: string,
): Promise<boolean> {
  let info: Stats;
  try {
    info = await stat(source);
  } catch (error) {
    if (isMissing(error)) return false;
    throw error;
  }
  await symlink(source, destination, symlinkType(info));
  return true;
}

async function readPrivateFile(
  filePath: string,
  expectedRealPath: string,
): Promise<string> {
  const info = await lstat(filePath);
  if (!info.isFile() || info.isSymbolicLink()) {
    throw new Error("Required session files must be regular files, not symlinks");
  }
  if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
    throw new Error("Required session files must be owner-only");
  }
  if ((await realpath(filePath)) !== expectedRealPath) {
    throw new Error("Required session file violates path confinement");
  }
  return readFile(filePath, "utf8");
}

async function copyDirectoryArtifact(source: string, destination: string): Promise<void> {
  const info = await lstat(source);
  if (info.isSymbolicLink()) {
    throw new Error("Session artifacts must not contain symbolic links");
  }
  if (info.isDirectory()) {
    await mkdir(destination, { recursive: true, mode: 0o700 });
    await chmod(destination, 0o700);
    for (const entry of await readdir(source)) {
      await copyDirectoryArtifact(path.join(source, entry), path.join(destination, entry));
    }
    return;
  }
  if (!info.isFile()) {
    throw new Error("Unsupported native session artifact type");
  }
  await mkdir(path.dirname(destination), { recursive: true, mode: 0o700 });
  await copyFile(source, destination, fsConstants.COPYFILE_EXCL);
  await chmod(destination, 0o600);
}

async function removeTreeWithoutFollowingSymlinks(target: string): Promise<void> {
  let info: Stats;
  try {
    info = await lstat(target);
  } catch (error) {
    if (isMissing(error)) return;
    throw error;
  }

  if (!info.isDirectory() || info.isSymbolicLink()) {
    await unlink(target);
    return;
  }

  for (const entry of await readdir(target)) {
    await removeTreeWithoutFollowingSymlinks(path.join(target, entry));
  }
  await rmdir(target);
}

export class SessionHomeManager implements SessionHomeManagerLike {
  private readonly root: string;
  private readonly sourceHome: string;
  private readonly inheritEnvFile: boolean;
  private readonly locks = new Map<string, Promise<void>>();

  constructor(root: string, options: SessionHomeManagerOptions = {}) {
    if (!path.isAbsolute(root)) {
      throw new Error("Session home root must be an absolute path");
    }
    this.root = path.resolve(root);
    this.sourceHome = path.resolve(
      options.sourceHome ??
        (process.env.VIBE_HOME || path.join(homedir(), ".vibe")),
    );
    this.inheritEnvFile = options.inheritEnvFile ?? false;
  }

  async create(input: {
    sessionId: string;
    systemPrompt?: string;
    importSessionId?: string;
  }): Promise<SessionHomeHandle> {
    validateSessionId(input.sessionId);
    if (input.systemPrompt !== undefined && typeof input.systemPrompt !== "string") {
      throw new Error("System prompt must be a string");
    }
    const systemPrompt = input.systemPrompt ?? "";
    const promptHash = sha256(systemPrompt);
    const record: SessionHomeRecord = {
      version: 1,
      sessionId: input.sessionId,
      directory: sessionDirectory(input.sessionId),
      agentName: agentName(promptHash),
      promptHash,
    };

    return this.exclusive(record.directory, async () => {
      await this.ensureRoot(true);
      const home = path.join(this.root, record.directory);
      if (await pathExists(home)) {
        throw new Error("Session home already exists");
      }

      const configToml = await this.makeConfigToml(record.agentName);
      const agentToml = stringify({
        agent_type: "agent",
        display_name: "Paseo",
        description: "Paseo session instructions appended to Vibe's system prompt",
        instructions: systemPrompt,
      });
      const manifest = `${JSON.stringify(record, null, 2)}\n`;

      let created = false;
      let complete = false;
      try {
        await mkdir(home, { mode: 0o700 });
        created = true;
        await chmod(home, 0o700);
        await writePrivateFile(path.join(home, MANIFEST_FILE), manifest);
        await writePrivateFile(path.join(home, "config.toml"), configToml);
        const agentsHome = path.join(home, "agents");
        await mkdir(agentsHome, { mode: 0o700 });
        await chmod(agentsHome, 0o700);
        await this.inheritAgents(agentsHome);
        await writePrivateFile(
          path.join(agentsHome, `${record.agentName}.toml`),
          agentToml,
        );

        for (const name of LINKED_RESOURCES) {
          await linkResourceIfPresent(
            path.join(this.sourceHome, name),
            path.join(home, name),
          );
        }
        for (const name of COPIED_RESOURCES) {
          await copyPrivateFileIfPresent(
            path.join(this.sourceHome, name),
            path.join(home, name),
          );
        }
        if (this.inheritEnvFile) {
          await copyPrivateFileIfPresent(
            path.join(this.sourceHome, ".env"),
            path.join(home, ".env"),
          );
        }
        if (input.importSessionId) {
          await this.copySessionArtifact(input.importSessionId, home);
        }

        complete = true;
        return { home, agentName: record.agentName, record: { ...record } };
      } finally {
        if (created && !complete) {
          const rootRealPath = await realpath(this.root);
          await this.assertConfinement(home, record.directory, rootRealPath);
          await removeTreeWithoutFollowingSymlinks(home);
        }
      }
    });
  }

  private async copySessionArtifact(nativeSessionId: string, home: string): Promise<void> {
    validateSessionId(nativeSessionId);
    const sourceRoot = await this.sourceSessionStore();
    const targetRoot = path.join(home, "logs", "session");
    const sourceUnified = path.join(sourceRoot, "unified", nativeSessionId);
    if (!(await pathExists(sourceUnified))) {
      throw new Error(`Native session artifact not found: ${nativeSessionId}`);
    }
    await copyDirectoryArtifact(sourceUnified, path.join(targetRoot, "unified", nativeSessionId));

    const sourceIndex = path.join(sourceRoot, "unified", ".session-index.json");
    if (await pathExists(sourceIndex)) {
      const index = JSON.parse(await readFile(sourceIndex, "utf8")) as {
        catalog_version?: number;
        entries?: Array<{ identity?: { session_id?: string } }>;
      };
      const entries = (index.entries ?? []).filter(
        (entry) => entry.identity?.session_id === nativeSessionId,
      );
      if (entries.length > 0) {
        const targetIndex = path.join(targetRoot, "unified", ".session-index.json");
        await mkdir(path.dirname(targetIndex), { recursive: true, mode: 0o700 });
        await writePrivateFile(
          targetIndex,
          `${JSON.stringify({ catalog_version: index.catalog_version ?? 1, entries }, null, 2)}\n`,
        );
      }
    }

    const sourceActive = path.join(sourceRoot, "active", nativeSessionId);
    if ((await pathExists(sourceActive)) && (await stat(sourceActive)).isDirectory()) {
      await copyDirectoryArtifact(sourceActive, path.join(targetRoot, "active", nativeSessionId));
    }
    const registry = path.join(sourceRoot, "active", ".registry");
    if (await pathExists(registry)) {
      await mkdir(path.join(targetRoot, "active"), { recursive: true, mode: 0o700 });
      await copyPrivateFileIfPresent(registry, path.join(targetRoot, "active", ".registry"));
    }
    const pointer = path.join(sourceRoot, "continue-pointers", nativeSessionId);
    if (await pathExists(pointer)) {
      await mkdir(path.join(targetRoot, "continue-pointers"), {
        recursive: true,
        mode: 0o700,
      });
      await copyPrivateFileIfPresent(
        pointer,
        path.join(targetRoot, "continue-pointers", nativeSessionId),
      );
    }
    await this.copyPluginArtifacts(nativeSessionId, sourceRoot, targetRoot);
  }

  private async copyPluginArtifacts(
    nativeSessionId: string,
    sourceRoot: string,
    targetRoot: string,
  ): Promise<void> {
    const currentPath = path.join(sourceRoot, "unified", nativeSessionId, "CURRENT");
    if (!(await pathExists(currentPath))) return;
    const current = JSON.parse(await readFile(currentPath, "utf8")) as { generation?: string };
    if (!current.generation) return;
    const runtimePath = path.join(
      sourceRoot,
      "unified",
      nativeSessionId,
      "generations",
      current.generation,
      "runtime-state.json",
    );
    if (!(await pathExists(runtimePath))) return;
    const runtime = JSON.parse(await readFile(runtimePath, "utf8")) as {
      plugin_lock?: {
        plugins?: Array<{ content_digest?: string }>;
        snapshot_digest?: string;
      };
    };
    const lock = runtime.plugin_lock;
    if (!lock) return;
    for (const plugin of lock.plugins ?? []) {
      if (plugin.content_digest) {
        await this.copyPluginDigest(plugin.content_digest, sourceRoot, targetRoot, false);
      }
    }
    if (lock.snapshot_digest) {
      await this.copyPluginDigest(lock.snapshot_digest, sourceRoot, targetRoot, true);
    }
  }

  private async copyPluginDigest(
    digest: string,
    sourceRoot: string,
    targetRoot: string,
    requireBlob: boolean,
  ): Promise<void> {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid plugin content digest");
    const shard = digest.slice(0, 2);
    const manifestSource = path.join(sourceRoot, "plugins", "manifests", shard, digest);
    const manifestTarget = path.join(targetRoot, "plugins", "manifests", shard, digest);
    if (await pathExists(manifestSource)) {
      await copyDirectoryArtifact(manifestSource, manifestTarget);
      const manifest = JSON.parse(await readFile(manifestSource, "utf8")) as {
        entries?: Array<{ sha256?: string }>;
      };
      for (const entry of manifest.entries ?? []) {
        if (entry.sha256) {
          await this.copyPluginBlob(entry.sha256, sourceRoot, targetRoot, true);
        }
      }
    }
    await this.copyPluginBlob(digest, sourceRoot, targetRoot, requireBlob);
  }

  private async copyPluginBlob(
    digest: string,
    sourceRoot: string,
    targetRoot: string,
    required: boolean,
  ): Promise<void> {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error("Invalid plugin blob digest");
    const shard = digest.slice(0, 2);
    const source = path.join(sourceRoot, "plugins", "blobs", shard, digest);
    const target = path.join(targetRoot, "plugins", "blobs", shard, digest);
    if (!(await pathExists(source))) {
      if (required) throw new Error(`Plugin blob not found: ${digest}`);
      return;
    }
    await copyDirectoryArtifact(source, target);
    const executable = `${source}.x`;
    if (await pathExists(executable)) {
      await copyDirectoryArtifact(executable, `${target}.x`);
    }
  }

  private async sourceSessionStore(): Promise<string> {
    const source = path.join(this.sourceHome, "config.toml");
    if (await pathExists(source)) {
      const config = parseToml(await readFile(source, "utf8"), "config.toml");
      const logging = config.session_logging;
      if (logging && typeof logging === "object" && !Array.isArray(logging)) {
        const saveDir = (logging as Record<string, unknown>).save_dir;
        if (typeof saveDir === "string" && saveDir) return path.resolve(saveDir);
      }
    }
    return path.join(this.sourceHome, "logs", "session");
  }

  async find(input: {
    sessionId: string;
    systemPrompt?: string;
  }): Promise<SessionHomeHandle | undefined> {
    validateSessionId(input.sessionId);
    const promptHash = sha256(input.systemPrompt ?? "");
    const record: SessionHomeRecord = {
      version: 1,
      sessionId: input.sessionId,
      directory: sessionDirectory(input.sessionId),
      agentName: agentName(promptHash),
      promptHash,
    };
    const home = path.join(this.root, record.directory);
    if (
      !(await pathExists(home)) ||
      !(await pathExists(path.join(home, "agents", `${record.agentName}.toml`)))
    ) {
      return undefined;
    }
    return this.restore(record);
  }

  async updatePrompt(
    record: SessionHomeRecord,
    systemPrompt: string | undefined,
  ): Promise<SessionHomeHandle> {
    const validated = parseRecord(record);
    return this.exclusive(validated.directory, async () => {
      const current = await this.restoreValidated(validated);
      const promptHash = sha256(systemPrompt ?? "");
      if (promptHash === validated.promptHash) return current;
      const next: SessionHomeRecord = {
        ...validated,
        agentName: agentName(promptHash),
        promptHash,
      };
      const home = path.join(this.root, validated.directory);
      const agentsHome = path.join(home, "agents");
      const agentToml = stringify({
        agent_type: "agent",
        display_name: "Paseo",
        description: "Paseo session instructions appended to Vibe's system prompt",
        instructions: systemPrompt ?? "",
      });
      await replacePrivateFile(path.join(agentsHome, `${next.agentName}.toml`), agentToml);
      const configPath = path.join(home, "config.toml");
      const config = parseToml(await readFile(configPath, "utf8"), "config.toml");
      config.default_agent = next.agentName;
      await replacePrivateFile(configPath, stringify(config));
      await replacePrivateFile(
        path.join(home, MANIFEST_FILE),
        `${JSON.stringify(next, null, 2)}\n`,
      );
      return { home, agentName: next.agentName, record: next };
    });
  }

  async restore(record: SessionHomeRecord): Promise<SessionHomeHandle> {
    const validated = parseRecord(record);
    return this.exclusive(validated.directory, () =>
      this.restoreValidated(validated),
    );
  }

  async remove(sessionId: string): Promise<void> {
    validateSessionId(sessionId);
    const directory = sessionDirectory(sessionId);
    return this.exclusive(directory, async () => {
      if (!(await this.ensureRoot(false))) return;
      const home = path.join(this.root, directory);
      if (!(await pathExists(home))) return;

      const info = await lstat(home);
      assertPrivateDirectory(info, "Session home");
      const rootRealPath = await realpath(this.root);
      await this.assertConfinement(home, directory, rootRealPath);
      const homeRealPath = await realpath(home);
      const manifestPath = path.join(home, MANIFEST_FILE);
      const manifest = parseRecord(
        parseJson(
          await readPrivateFile(
            manifestPath,
            path.join(homeRealPath, MANIFEST_FILE),
          ),
        ),
      );
      if (manifest.sessionId !== sessionId || manifest.directory !== directory) {
        throw new Error("Session home manifest does not match the requested session");
      }

      await removeTreeWithoutFollowingSymlinks(home);
    });
  }

  private async makeConfigToml(selectedAgent: string): Promise<string> {
    const source = path.join(this.sourceHome, "config.toml");
    let sourceText: string | undefined;
    try {
      const info = await stat(source);
      if (!info.isFile()) {
        throw new Error("Vibe config.toml must be a regular file");
      }
      sourceText = await readFile(source, "utf8");
    } catch (error) {
      if (!isMissing(error)) throw error;
    }

    const config: Record<string, unknown> =
      sourceText === undefined ? {} : parseToml(sourceText, "config.toml");
    config.default_agent = selectedAgent;
    try {
      return stringify(config);
    } catch {
      throw new Error("Could not serialize Vibe config.toml");
    }
  }

  private async inheritAgents(agentsHome: string): Promise<void> {
    const source = path.join(this.sourceHome, "agents");
    let entries: Dirent[];
    try {
      entries = await readdir(source, { withFileTypes: true });
    } catch (error) {
      if (isMissing(error)) return;
      throw error;
    }

    for (const entry of entries) {
      const sourceEntry = path.join(source, entry.name);
      await linkResourceIfPresent(
        sourceEntry,
        path.join(agentsHome, entry.name),
      );
    }
  }

  private async ensureRoot(create: boolean): Promise<boolean> {
    if (!create && !(await pathExists(this.root))) return false;
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    const info = await lstat(this.root);
    if (!info.isDirectory() || info.isSymbolicLink()) {
      throw new Error("Session home root must be a real directory");
    }
    await chmod(this.root, 0o700);
    return true;
  }

  private async assertConfinement(
    candidate: string,
    directory: string,
    rootRealPath: string,
  ): Promise<void> {
    const candidateRealPath = await realpath(candidate);
    const relative = path.relative(rootRealPath, candidateRealPath);
    if (relative !== directory || path.isAbsolute(relative)) {
      throw new Error("Session home violates path confinement");
    }
  }

  private async restoreValidated(
    record: SessionHomeRecord,
  ): Promise<SessionHomeHandle> {
    if (!(await this.ensureRoot(false))) {
      throw new Error("Session home root does not exist");
    }
    const home = path.join(this.root, record.directory);
    const info = await lstat(home);
    assertPrivateDirectory(info, "Session home");
    const rootRealPath = await realpath(this.root);
    await this.assertConfinement(home, record.directory, rootRealPath);
    const homeRealPath = await realpath(home);

    const manifest = parseRecord(
      parseJson(
        await readPrivateFile(
          path.join(home, MANIFEST_FILE),
          path.join(homeRealPath, MANIFEST_FILE),
        ),
      ),
    );
    if (manifest.sessionId !== record.sessionId || manifest.directory !== record.directory) {
      throw new Error("Session home manifest does not match the supplied record");
    }

    const agentsHome = path.join(home, "agents");
    const agentsInfo = await lstat(agentsHome);
    assertPrivateDirectory(agentsInfo, "Session agents directory");
    const agentsRealPath = await realpath(agentsHome);
    if (agentsRealPath !== path.join(homeRealPath, "agents")) {
      throw new Error("Session agents directory violates path confinement");
    }

    parseToml(
      await readPrivateFile(
        path.join(home, "config.toml"),
        path.join(homeRealPath, "config.toml"),
      ),
      "config.toml",
    );

    const agent = parseToml(
      await readPrivateFile(
        path.join(agentsHome, `${record.agentName}.toml`),
        path.join(agentsRealPath, `${record.agentName}.toml`),
      ),
      "agent",
    );
    if (
      agent.agent_type !== "agent" ||
      typeof agent.instructions !== "string" ||
      Object.hasOwn(agent, "system_prompt_id") ||
      Object.hasOwn(agent, "system_prompt_behavior") ||
      sha256(agent.instructions) !== record.promptHash
    ) {
      throw new Error("Session agent does not match the recorded prompt");
    }

    if (!this.inheritEnvFile && (await pathExists(path.join(home, ".env")))) {
      throw new Error("Session home must not contain an inherited .env file");
    }

    return { home, agentName: record.agentName, record: { ...record } };
  }

  private async exclusive<T>(key: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(key) ?? Promise.resolve();
    const result = previous.catch(() => undefined).then(operation);
    const tail = result.then(
      () => undefined,
      () => undefined,
    );
    this.locks.set(key, tail);
    try {
      return await result;
    } finally {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    }
  }
}
