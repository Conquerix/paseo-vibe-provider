import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import type { IndexedSession, SessionIndexLike } from "./contracts.js";
import { sessionHomeRecordSchema } from "./persistence.js";

const indexedSessionSchema = z.object({
  nativeSessionId: z.string().min(1),
  home: sessionHomeRecordSchema,
  cwd: z.string().min(1),
  title: z.string().optional(),
  updatedAt: z.string().min(1),
});

const indexSchema = z.array(indexedSessionSchema);

export class SessionIndex implements SessionIndexLike {
  private lane: Promise<void> = Promise.resolve();

  constructor(private readonly filePath: string) {
    if (!path.isAbsolute(filePath)) throw new Error("Session index path must be absolute");
  }

  async put(input: {
    nativeSessionId: string;
    home: IndexedSession["home"];
    cwd: string;
    title?: string;
  }): Promise<void> {
    const record: IndexedSession = {
      ...input,
      updatedAt: new Date().toISOString(),
    };
    await this.exclusive(async () => {
      const records = (await this.read()).filter(
        (candidate) => candidate.nativeSessionId !== input.nativeSessionId,
      );
      records.unshift(record);
      await this.write(records.slice(0, 500));
    });
  }

  async get(nativeSessionId: string): Promise<IndexedSession | undefined> {
    return (await this.list()).find((record) => record.nativeSessionId === nativeSessionId);
  }

  async list(): Promise<IndexedSession[]> {
    return this.read();
  }

  async remove(nativeSessionId: string): Promise<void> {
    await this.exclusive(async () => {
      const records = await this.read();
      await this.write(records.filter((record) => record.nativeSessionId !== nativeSessionId));
    });
  }

  private async read(): Promise<IndexedSession[]> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const parsed = indexSchema.safeParse(JSON.parse(raw));
    if (!parsed.success) throw new Error("Invalid native-vibe session index");
    return parsed.data.sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));
  }

  private async write(records: IndexedSession[]): Promise<void> {
    await mkdir(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    await chmod(path.dirname(this.filePath), 0o700);
    const temporary = `${this.filePath}.${process.pid}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(records, null, 2)}\n`, {
        encoding: "utf8",
        flag: "wx",
        mode: 0o600,
      });
      await chmod(temporary, 0o600);
      await rename(temporary, this.filePath);
    } finally {
      await unlink(temporary).catch(() => undefined);
    }
  }

  private async exclusive(operation: () => Promise<void>): Promise<void> {
    const result = this.lane.then(operation, operation);
    this.lane = result.catch(() => undefined);
    return result;
  }
}
