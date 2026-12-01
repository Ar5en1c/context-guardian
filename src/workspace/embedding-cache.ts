import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

interface CacheFile {
  version: 1;
  embedder: string;
  vectors: Record<string, string>;
}

export function textKey(text: string): string {
  return createHash('sha1').update(text).digest('hex').slice(0, 20);
}

/**
 * Disk cache of chunk embeddings, keyed by a hash of the chunk text. It lets a
 * fresh MCP session reload an unchanged workspace without calling the
 * embedder again. Vectors are Float32, base64 encoded. A different embedder
 * name starts a new cache.
 */
export class EmbeddingDiskCache {
  private vectors = new Map<string, number[]>();
  private dirty = false;

  constructor(private readonly path: string, private readonly embedderName: string) {}

  async load(): Promise<void> {
    if (!existsSync(this.path)) return;
    try {
      const parsed = JSON.parse(await readFile(this.path, 'utf8')) as CacheFile;
      if (parsed.version !== 1 || parsed.embedder !== this.embedderName) return;
      for (const [key, packed] of Object.entries(parsed.vectors)) {
        const buf = Buffer.from(packed, 'base64');
        this.vectors.set(key, Array.from(new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4)));
      }
    } catch {
      this.vectors.clear();
    }
  }

  get(key: string): number[] | undefined {
    return this.vectors.get(key);
  }

  set(key: string, vector: number[]) {
    if (vector.length === 0) return;
    this.vectors.set(key, vector);
    this.dirty = true;
  }

  delete(keys: Iterable<string>) {
    for (const key of keys) if (this.vectors.delete(key)) this.dirty = true;
  }

  get size(): number {
    return this.vectors.size;
  }

  async save(): Promise<void> {
    if (!this.dirty) return;
    const vectors: Record<string, string> = {};
    for (const [key, vector] of this.vectors) {
      const arr = Float32Array.from(vector);
      vectors[key] = Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength).toString('base64');
    }
    const payload: CacheFile = { version: 1, embedder: this.embedderName, vectors };
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(payload));
    await rename(tmp, this.path);
    this.dirty = false;
  }
}
