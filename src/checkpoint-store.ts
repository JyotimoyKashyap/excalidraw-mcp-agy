import fs from "node:fs";
import path from "node:path";
import os from "node:os";

/** Maximum serialized checkpoint size (5 MB). */
const MAX_CHECKPOINT_BYTES = 5 * 1024 * 1024;

/** Maximum number of checkpoints kept on disk before pruning oldest. */
const MAX_FILE_CHECKPOINTS = 100;

/**
 * Validates that a checkpoint ID is safe to use as a filename.
 * Rejects path traversal attempts and other filesystem-unsafe characters.
 */
function validateCheckpointId(id: string): void {
  if (!/^[a-zA-Z0-9_-]+$/.test(id)) {
    throw new Error(`Invalid checkpoint id: must be alphanumeric, hyphens, or underscores`);
  }
  if (id.length > 64) {
    throw new Error(`Invalid checkpoint id: exceeds 64 character limit`);
  }
}

export interface CheckpointData {
  elements: any[];
  title?: string;
  updatedByUser?: boolean;
  updatedAt?: number;
}

export interface CheckpointSummary {
  id: string;
  title: string;
  updatedAt: number;
  elementCount: number;
}

export interface CheckpointStore {
  save(id: string, data: CheckpointData): Promise<void>;
  load(id: string): Promise<CheckpointData | null>;
  delete?(id: string): Promise<boolean>;
  getLatest?(): Promise<{ id: string; data: CheckpointData } | null>;
  list?(): Promise<CheckpointSummary[]>;
}

export class FileCheckpointStore implements CheckpointStore {
  private dir: string;
  constructor(dataDir?: string) {
    const baseDir = dataDir ?? process.env.EXCALIDRAW_DATA_DIR;
    this.dir = baseDir
      ? path.join(baseDir, "checkpoints")
      : path.join(os.tmpdir(), "excalidraw-mcp-checkpoints");
    fs.mkdirSync(this.dir, { recursive: true });
  }
  async save(id: string, data: CheckpointData): Promise<void> {
    validateCheckpointId(id);
    const payload: CheckpointData = {
      ...data,
      updatedAt: data.updatedAt ?? Date.now(),
    };
    const serialized = JSON.stringify(payload);
    if (serialized.length > MAX_CHECKPOINT_BYTES) {
      throw new Error(`Checkpoint data exceeds ${MAX_CHECKPOINT_BYTES} byte limit`);
    }
    const filePath = path.join(this.dir, `${id}.json`);
    // Verify resolved path stays within checkpoint directory
    if (!path.resolve(filePath).startsWith(path.resolve(this.dir) + path.sep)) {
      throw new Error("Invalid checkpoint path");
    }
    await fs.promises.writeFile(filePath, serialized);
    await this.pruneOldCheckpoints();
  }
  async load(id: string): Promise<CheckpointData | null> {
    validateCheckpointId(id);
    const filePath = path.join(this.dir, `${id}.json`);
    if (!path.resolve(filePath).startsWith(path.resolve(this.dir) + path.sep)) {
      throw new Error("Invalid checkpoint path");
    }
    try {
      const raw = await fs.promises.readFile(filePath, "utf-8");
      return JSON.parse(raw);
    } catch { return null; }
  }
  async delete(id: string): Promise<boolean> {
    validateCheckpointId(id);
    const filePath = path.join(this.dir, `${id}.json`);
    if (!path.resolve(filePath).startsWith(path.resolve(this.dir) + path.sep)) {
      throw new Error("Invalid checkpoint path");
    }
    try {
      await fs.promises.unlink(filePath);
      return true;
    } catch {
      return false;
    }
  }
  async getLatest(): Promise<{ id: string; data: CheckpointData } | null> {
    try {
      const entries = await fs.promises.readdir(this.dir);
      const jsonFiles = entries.filter(f => f.endsWith(".json"));
      if (jsonFiles.length === 0) return null;

      const stats = await Promise.all(
        jsonFiles.map(async f => ({
          name: f,
          mtime: (await fs.promises.stat(path.join(this.dir, f))).mtimeMs,
        }))
      );
      stats.sort((a, b) => b.mtime - a.mtime);
      for (const entry of stats) {
        const id = entry.name.slice(0, -5);
        const data = await this.load(id);
        if (data) return { id, data };
      }
      return null;
    } catch {
      return null;
    }
  }
  async list(): Promise<CheckpointSummary[]> {
    try {
      const entries = await fs.promises.readdir(this.dir);
      const jsonFiles = entries.filter(f => f.endsWith(".json"));
      const items = await Promise.all(
        jsonFiles.map(async (f) => {
          const id = f.slice(0, -5);
          const filePath = path.join(this.dir, f);
          try {
            const [raw, st] = await Promise.all([
              fs.promises.readFile(filePath, "utf-8"),
              fs.promises.stat(filePath),
            ]);
            const parsed = JSON.parse(raw) as CheckpointData;
            return {
              id,
              title: parsed.title || `diagram-${id.slice(0, 6)}`,
              updatedAt: parsed.updatedAt ?? st.mtimeMs,
              elementCount: Array.isArray(parsed.elements) ? parsed.elements.length : 0,
            } satisfies CheckpointSummary;
          } catch {
            return null;
          }
        })
      );
      return items
        .filter((item): item is CheckpointSummary => item !== null)
        .sort((a, b) => b.updatedAt - a.updatedAt);
    } catch {
      return [];
    }
  }
  /** Remove oldest checkpoints when count exceeds the limit. */
  private async pruneOldCheckpoints(): Promise<void> {
    try {
      const entries = await fs.promises.readdir(this.dir);
      const jsonFiles = entries.filter(f => f.endsWith(".json"));
      if (jsonFiles.length <= MAX_FILE_CHECKPOINTS) return;

      const stats = await Promise.all(
        jsonFiles.map(async f => ({
          name: f,
          mtime: (await fs.promises.stat(path.join(this.dir, f))).mtimeMs,
        }))
      );
      stats.sort((a, b) => a.mtime - b.mtime);
      const toRemove = stats.slice(0, stats.length - MAX_FILE_CHECKPOINTS);
      await Promise.all(
        toRemove.map(f => fs.promises.unlink(path.join(this.dir, f.name)).catch(() => {}))
      );
    } catch {
      // Best-effort cleanup; don't fail the save
    }
  }
}

const memoryStore = new Map<string, string>();
export class MemoryCheckpointStore implements CheckpointStore {
  async save(id: string, data: CheckpointData): Promise<void> {
    validateCheckpointId(id);
    const payload: CheckpointData = {
      ...data,
      updatedAt: data.updatedAt ?? Date.now(),
    };
    const serialized = JSON.stringify(payload);
    if (serialized.length > MAX_CHECKPOINT_BYTES) {
      throw new Error(`Checkpoint data exceeds ${MAX_CHECKPOINT_BYTES} byte limit`);
    }
    memoryStore.delete(id);
    memoryStore.set(id, serialized);
    // Evict oldest entries if over limit
    if (memoryStore.size > MAX_FILE_CHECKPOINTS) {
      const oldest = memoryStore.keys().next().value;
      if (oldest !== undefined) memoryStore.delete(oldest);
    }
  }
  async load(id: string): Promise<CheckpointData | null> {
    validateCheckpointId(id);
    const raw = memoryStore.get(id);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }
  async delete(id: string): Promise<boolean> {
    validateCheckpointId(id);
    return memoryStore.delete(id);
  }
  async getLatest(): Promise<{ id: string; data: CheckpointData } | null> {
    const entries = Array.from(memoryStore.entries());
    const last = entries[entries.length - 1];
    if (!last) return null;
    try { return { id: last[0], data: JSON.parse(last[1]) }; } catch { return null; }
  }
  async list(): Promise<CheckpointSummary[]> {
    const summaries: CheckpointSummary[] = [];
    for (const [id, raw] of Array.from(memoryStore.entries()).reverse()) {
      try {
        const parsed = JSON.parse(raw) as CheckpointData;
        summaries.push({
          id,
          title: parsed.title || `diagram-${id.slice(0, 6)}`,
          updatedAt: parsed.updatedAt ?? 0,
          elementCount: Array.isArray(parsed.elements) ? parsed.elements.length : 0,
        });
      } catch {}
    }
    return summaries;
  }
}

const REDIS_TTL_SECONDS = 30 * 24 * 60 * 60;
export class RedisCheckpointStore implements CheckpointStore {
  private redis: any = null;
  private async getRedis() {
    if (!this.redis) {
      const { Redis } = await import("@upstash/redis");
      const url = process.env.KV_REST_API_URL ?? process.env.UPSTASH_REDIS_REST_URL;
      const token = process.env.KV_REST_API_TOKEN ?? process.env.UPSTASH_REDIS_REST_TOKEN;
      if (!url || !token) throw new Error("Missing Redis env vars (KV_REST_API_* or UPSTASH_REDIS_REST_*)");
      this.redis = new Redis({ url, token });
    }
    return this.redis;
  }
  async save(id: string, data: CheckpointData): Promise<void> {
    validateCheckpointId(id);
    const serialized = JSON.stringify(data);
    if (serialized.length > MAX_CHECKPOINT_BYTES) {
      throw new Error(`Checkpoint data exceeds ${MAX_CHECKPOINT_BYTES} byte limit`);
    }
    const redis = await this.getRedis();
    await redis.set(`cp:${id}`, serialized, { ex: REDIS_TTL_SECONDS });
    await redis.set("cp:__latest__", id, { ex: REDIS_TTL_SECONDS });
  }
  async load(id: string): Promise<CheckpointData | null> {
    validateCheckpointId(id);
    const redis = await this.getRedis();
    const raw = await redis.get(`cp:${id}`);
    if (!raw) return null;
    try { return typeof raw === "string" ? JSON.parse(raw) : raw; } catch { return null; }
  }
  async delete(id: string): Promise<boolean> {
    validateCheckpointId(id);
    const redis = await this.getRedis();
    const count = await redis.del(`cp:${id}`);
    return count > 0;
  }
  async getLatest(): Promise<{ id: string; data: CheckpointData } | null> {
    const redis = await this.getRedis();
    const latestId = await redis.get("cp:__latest__");
    if (!latestId || typeof latestId !== "string") return null;
    const data = await this.load(latestId);
    return data ? { id: latestId, data } : null;
  }
}

export function createVercelStore(): CheckpointStore {
  if (process.env.KV_REST_API_URL || process.env.UPSTASH_REDIS_REST_URL) {
    return new RedisCheckpointStore();
  }
  return new MemoryCheckpointStore();
}
