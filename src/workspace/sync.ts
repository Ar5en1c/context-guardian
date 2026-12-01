import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { parse, relative, resolve, sep } from 'node:path';
import { performance } from 'node:perf_hooks';
import type { Chunk } from '../index/chunker.js';
import type { VectorStore } from '../index/store.js';
import { heuristicClassify } from '../local-llm/heuristics.js';
import type { Embedder } from '../retrieval/embedders.js';
import type { RetrievalRuntime } from '../retrieval/runtime.js';
import { indexFileSummaries } from '../retrieval/indexer.js';
import { exactTokens } from '../tokens.js';
import { chunkFile } from './chunker.js';
import { EmbeddingDiskCache, textKey } from './embedding-cache.js';
import { readGitSnapshot, type GitRunner, type GitSnapshot } from './git.js';
import {
  ALWAYS_EXCLUDED_DIRS,
  DEFAULT_EXCLUDED_DIRS,
  IgnoreRules,
  IgnoreStack,
  isInExcludedDir,
  isNoiseFile,
} from './ignore.js';
import {
  createGitleaksFileScanner,
  isSensitiveFile,
  redactBuiltin,
  redactFindings,
  type ExternalSecretScanner,
  type Redaction,
} from './secrets.js';

const MANIFEST_VERSION = 1;
const CACHE_DIR = '.context-guardian';
const MANIFEST_FILE = 'workspace-manifest.json';
const EMBED_BATCH = 64;

export interface SyncOptions {
  root: string;
  store: VectorStore;
  embedder?: Embedder;
  retrieval?: RetrievalRuntime;
  /** Load unchanged files the store does not hold yet, as in a fresh MCP session. Default true. */
  hydrate?: boolean;
  /** Re-read and re-index every file, then drop whatever vanished. */
  full?: boolean;
  /** `auto` adds Gitleaks on top of the built-in rules when it is installed. */
  secrets?: 'auto' | 'builtin';
  scanner?: ExternalSecretScanner;
  maxFileBytes?: number;
  maxFiles?: number;
  /** Set false to skip git and walk the folder with a built-in .gitignore parser. */
  git?: boolean;
  gitRunner?: GitRunner;
  /** Where the manifest and embedding cache live. Default `<root>/.context-guardian`. */
  cacheDir?: string;
}

export interface SyncReport {
  root: string;
  mode: 'git' | 'walk';
  firstSync: boolean;
  git?: { head?: string; branch?: string; dirty: number };
  added: string[];
  modified: string[];
  deleted: string[];
  counts: {
    added: number;
    modified: number;
    deleted: number;
    /** Same content as last sync and already in the store: checked by stat only. */
    unchanged: number;
    /** Same content as last sync but loaded into an empty store this run. */
    hydrated: number;
    /** Same content, not loaded because hydrate was off. */
    notLoaded: number;
    /** Stat changed (touch, checkout) but the bytes are identical: the index was kept. */
    touched: number;
    /** Re-indexed on purpose with full: true although the bytes did not change. */
    reindexed: number;
    skippedLarge: number;
    skippedBinary: number;
    skippedNoise: number;
    skippedSensitive: number;
    trackedFiles: number;
  };
  sensitiveSkipped: string[];
  redactions: { files: string[]; count: number; byRule: Record<string, number> };
  scanners: string[];
  chunks: { added: number; removed: number; total: number };
  embedded: number;
  warnings: string[];
  timingMs: { scan: number; index: number; total: number };
}

interface FileState {
  size: number;
  mtimeMs: number;
  hash?: string;
  tokens?: number;
  chunkKeys?: string[];
  /** Original line number to the redacted line text. Holds no secrets. */
  redactedLines?: Record<string, string>;
  skipped?: 'binary';
}

interface Manifest {
  version: number;
  root: string;
  head?: string;
  updatedAt: string;
  /** Wall clock when the last sync started. Files modified this close to it are re-hashed ("racy" timestamps). */
  syncedAtMs?: number;
  files: Record<string, FileState>;
}

const locks = new Map<string, Promise<unknown>>();
const storeLocks = new WeakMap<VectorStore, Promise<unknown>>();
const storeRoots = new WeakMap<VectorStore, string>();
const storeWorkspaceSources = new WeakMap<VectorStore, Set<string>>();

interface StoreSyncInfo {
  root: string;
  options: Omit<SyncOptions, 'store' | 'full'>;
  finishedAt: number;
}
const storeSyncInfo = new WeakMap<VectorStore, StoreSyncInfo>();

const FORBIDDEN_SYSTEM_ROOTS = new Set(['/etc', '/usr', '/var', '/bin', '/sbin', '/System', '/Library', '/Applications', '/private/etc', '/private/var']);

export function isForbiddenWorkspaceRoot(resolvedPath: string): string | undefined {
  const parsed = parse(resolvedPath);
  if (parsed.root === resolvedPath) return 'Refusing to sync filesystem root';
  const home = resolve(homedir());
  if (resolvedPath === home) return 'Refusing to sync home directory directly; point sync_workspace at a project folder';
  if (FORBIDDEN_SYSTEM_ROOTS.has(resolvedPath)) return `Refusing to sync system directory: ${resolvedPath}`;
  return undefined;
}

/** Serializes syncs per workspace and per store so two tool calls never interleave their writes. */
export function syncWorkspace(options: SyncOptions): Promise<SyncReport> {
  const key = resolve(options.root);
  const prevRoot = locks.get(key) ?? Promise.resolve();
  const prevStore = storeLocks.get(options.store) ?? Promise.resolve();
  const run = Promise.allSettled([prevRoot, prevStore]).then(() => runSync(options));
  locks.set(key, run);
  storeLocks.set(options.store, run);
  return run;
}

/** The workspace this store was last synced from, if any. */
export function syncedRootOf(store: VectorStore): string | undefined {
  return storeSyncInfo.get(store)?.root;
}

export interface EnsureFreshOptions {
  /** Sync this folder instead of the one the store already knows. */
  path?: string;
  /** Cache folder for a sync started here. Defaults to the one the last sync used. */
  cacheDir?: string;
  embedder?: Embedder;
  retrieval?: RetrievalRuntime;
  /** Skip the sync when the last one finished this recently. Default 500. */
  debounceMs?: number;
}

export const AUTO_SYNC_DEBOUNCE_MS = 500;

/**
 * Brings the index up to date before a query. Incremental, so with nothing changed it is a
 * stat pass (tens of milliseconds). Returns undefined when there is no known workspace to sync
 * or the last sync was too recent to repeat.
 */
export async function ensureWorkspaceFresh(store: VectorStore, options: EnsureFreshOptions = {}): Promise<SyncReport | undefined> {
  const known = storeSyncInfo.get(store);
  const root = options.path ? resolve(options.path) : known?.root;
  if (!root) return undefined;
  const sameRoot = known !== undefined && known.root === root;
  const debounce = options.debounceMs ?? AUTO_SYNC_DEBOUNCE_MS;
  if (sameRoot && Date.now() - known.finishedAt < debounce) return undefined;
  return syncWorkspace({
    ...(sameRoot ? known.options : {}),
    root,
    store,
    embedder: options.embedder ?? (sameRoot ? known.options.embedder : undefined),
    retrieval: options.retrieval ?? (sameRoot ? known.options.retrieval : undefined),
    cacheDir: options.cacheDir ?? (sameRoot ? known.options.cacheDir : undefined),
  });
}

/**
 * Checks a cacheDir that came from a tool call (so from an agent). It must be a new or empty
 * folder or an existing context-guardian cache, never a system folder or a folder with other files in it.
 */
export async function checkCacheDirArg(raw: string): Promise<string> {
  const dir = resolve(raw);
  const real = await realpath(dir).catch(() => dir);
  const forbidden = isForbiddenWorkspaceRoot(dir) ?? isForbiddenWorkspaceRoot(real);
  if (forbidden) throw new Error(`cacheDir refused: ${forbidden.replace(/^Refusing to sync /, '')}`);
  const info = await lstat(dir).catch(() => undefined);
  if (info) {
    if (!info.isDirectory()) throw new Error(`cacheDir is not a directory: ${dir}`);
    const entries = await readdir(dir);
    if (entries.length > 0 && !entries.includes(MANIFEST_FILE)) {
      throw new Error(`cacheDir must be a new or empty folder, or an existing context-guardian cache: ${dir}`);
    }
  }
  return dir;
}

async function runSync(options: SyncOptions): Promise<SyncReport> {
  const started = performance.now();
  const startedWall = Date.now();
  const root = resolve(options.root);
  const { store } = options;
  const hydrate = options.hydrate ?? true;
  const force = options.full ?? false;
  const maxFileBytes = options.maxFileBytes ?? 512 * 1024;
  const maxFiles = options.maxFiles ?? 50_000;
  const cacheDir = resolve(options.cacheDir ?? resolve(root, CACHE_DIR));
  const warnings: string[] = [];

  const rootStat = await lstat(root).catch(() => undefined);
  if (!rootStat?.isDirectory()) throw new Error(`Workspace path is not a directory: ${root}`);
  const realRoot = await realpath(root).catch(() => root);
  const forbidden = isForbiddenWorkspaceRoot(root) ?? isForbiddenWorkspaceRoot(realRoot);
  if (forbidden) throw new Error(forbidden);

  // Isolate workspaces sharing one VectorStore: if the store was previously synced to a
  // different workspace root, purge that workspace's sources so relative paths never collide.
  const prevSyncedRoot = storeRoots.get(store);
  if (prevSyncedRoot && prevSyncedRoot !== realRoot) {
    const prevSources = storeWorkspaceSources.get(store);
    if (prevSources) {
      for (const src of prevSources) store.removeSource(src);
      prevSources.clear();
    }
  }
  storeRoots.set(store, realRoot);
  let trackedSources = storeWorkspaceSources.get(store);
  if (!trackedSources) {
    trackedSources = new Set<string>();
    storeWorkspaceSources.set(store, trackedSources);
  }

  const manifestPath = resolve(cacheDir, MANIFEST_FILE);
  const loaded = await loadManifest(manifestPath, root, warnings);
  const manifest: Manifest = loaded ?? { version: MANIFEST_VERSION, root, updatedAt: '', files: {} };
  const firstSync = loaded === undefined;

  // 1. Candidates: git knows what is tracked and what .gitignore hides.
  const git = options.git === false ? undefined : await readGitSnapshot(root, manifest.head, options.gitRunner);
  let candidates = git ? git.files : await walkWorkspace(root, warnings);
  const excluded = git ? ALWAYS_EXCLUDED_DIRS : [...ALWAYS_EXCLUDED_DIRS, ...DEFAULT_EXCLUDED_DIRS];
  const counts = emptyCounts();
  candidates = candidates.filter((path) => {
    if (isInExcludedDir(path, excluded)) return false;
    if (isNoiseFile(path)) {
      counts.skippedNoise++;
      return false;
    }
    return true;
  });
  if (candidates.length > maxFiles) {
    warnings.push(`Workspace has ${candidates.length} candidate files; only the first ${maxFiles} are synced.`);
    candidates = candidates.slice(0, maxFiles);
  }

  // 2. Stat everything. Content is only read when the stat or git says it may have changed.
  const statList = await mapPool(candidates, 64, async (path) => {
    const info = await lstat(resolve(root, path)).catch(() => undefined);
    return info && info.isFile() ? { size: info.size, mtimeMs: Math.floor(info.mtimeMs) } : undefined;
  });
  const stats = new Map(candidates.map((path, i) => [path, statList[i]] as const));

  const racyBefore = (manifest.syncedAtMs ?? 0) - 2000;
  const present = new Set<string>();
  const sensitiveSkipped: string[] = [];
  const toRead: string[] = [];
  const toHydrate: string[] = [];
  const unchangedPaths: string[] = [];
  const dropped: string[] = [];

  for (const path of candidates) {
    const stat = stats.get(path);
    if (!stat) continue;
    if (isSensitiveFile(path)) {
      sensitiveSkipped.push(path);
      counts.skippedSensitive++;
      dropped.push(path);
      continue;
    }
    if (stat.size > maxFileBytes) {
      counts.skippedLarge++;
      dropped.push(path);
      continue;
    }
    present.add(path);
    const previous = manifest.files[path];
    const changedOnDisk = !previous || previous.size !== stat.size || previous.mtimeMs !== stat.mtimeMs;
    const gitSaysMoved = git?.movedSinceLastSync.has(path) ?? false;
    // A file saved in the same instant as the last sync can keep its size and mtime yet hold new bytes.
    const racy = previous !== undefined && previous.mtimeMs >= racyBefore;
    if (force || changedOnDisk || gitSaysMoved || racy) {
      toRead.push(path);
    } else if (previous.skipped) {
      counts.skippedBinary++;
    } else if (store.hasSource(path)) {
      unchangedPaths.push(path);
    } else if (hydrate) {
      toHydrate.push(path);
    } else {
      counts.notLoaded++;
    }
  }

  const droppedSet = new Set(dropped);
  const deleted = Object.keys(manifest.files).filter((path) => !present.has(path) && !droppedSet.has(path));
  const scanMs = performance.now() - started;

  // 3. Read, hash, redact, chunk.
  const indexStarted = performance.now();
  const embeddingCache = options.embedder
    ? new EmbeddingDiskCache(resolve(cacheDir, 'workspace-embeddings.json'), options.embedder.name)
    : undefined;
  await embeddingCache?.load();

  interface Pending {
    path: string;
    kind: 'added' | 'modified' | 'reindexed' | 'hydrate';
    chunks: Chunk[];
    state: FileState;
    content: string;
    redactions: Redaction[];
  }
  const pending: Pending[] = [];
  const added: string[] = [];
  const modified: string[] = [];
  const redactionFiles: string[] = [];
  const byRule: Record<string, number> = {};
  let redactionCount = 0;

  const reads = await mapPool(toRead, 32, async (path) => {
    try {
      return { path, buffer: await readFile(resolve(root, path)) };
    } catch {
      return { path, buffer: undefined };
    }
  });

  const toScan: Array<{ path: string; content: string }> = [];
  const decoded = new Map<string, { raw: string; state: FileState; previous?: FileState; sameBytes: boolean }>();
  for (const { path, buffer } of reads) {
    const stat = stats.get(path)!;
    if (!buffer) {
      present.delete(path);
      dropped.push(path);
      continue;
    }
    if (looksBinary(buffer)) {
      counts.skippedBinary++;
      dropped.push(path);
      present.delete(path);
      manifest.files[path] = { size: stat.size, mtimeMs: stat.mtimeMs, skipped: 'binary' };
      store.removeSource(path);
      continue;
    }
    const previous = manifest.files[path];
    const hash = createHash('sha1').update(buffer).digest('hex');
    const raw = buffer.toString('utf8');
    const sameBytes = previous !== undefined && previous.hash === hash && !previous.skipped;
    if (!force && sameBytes) {
      // Same bytes. Either the mtime moved (git checkout, touch) or the file was only re-read as a precaution.
      const statMoved = previous.size !== stat.size || previous.mtimeMs !== stat.mtimeMs;
      manifest.files[path] = { ...previous, size: stat.size, mtimeMs: stat.mtimeMs };
      if (statMoved) counts.touched++;
      else counts.unchanged++;
      if (store.hasSource(path)) continue;
      if (hydrate) toHydrate.push(path);
      else counts.notLoaded++;
      continue;
    }
    decoded.set(path, { raw, state: { size: stat.size, mtimeMs: stat.mtimeMs, hash }, previous, sameBytes });
    toScan.push({ path, content: raw });
  }

  // Only look for Gitleaks when there is something new to scan.
  const scanner = toScan.length > 0 ? await pickScanner(options) : undefined;
  const scannerNames = ['builtin', ...(scanner ? [scanner.name] : [])];
  const external = scanner
    ? await scanner.scan(toScan).catch((err) => {
      warnings.push(`${scanner.name} scan failed, used built-in rules only: ${err instanceof Error ? err.message : String(err)}`);
      return new Map();
    })
    : new Map();

  for (const [path, { raw, state, previous, sameBytes }] of decoded) {
    const normalized = raw.replace(/\r\n?/g, '\n');
    const first = redactBuiltin(normalized);
    const second = redactFindings(first.content, external.get(path) ?? []);
    const redactions = [...first.redactions, ...second.redactions];
    const text = second.content;
    if (text.split('\n').length !== normalized.split('\n').length) {
      // A redaction that moves lines would break citations. Keep the file out instead.
      sensitiveSkipped.push(path);
      counts.skippedSensitive++;
      present.delete(path);
      store.removeSource(path);
      delete manifest.files[path];
      continue;
    }
    if (redactions.length > 0) {
      redactionFiles.push(path);
      redactionCount += redactions.length;
      for (const r of redactions) byRule[r.rule] = (byRule[r.rule] ?? 0) + 1;
      state.redactedLines = diffLines(normalized, text);
    }
    state.tokens = exactTokens(raw);
    const chunks = decorate(chunkFile(path, text), path, state.tokens, state.hash!);
    state.chunkKeys = chunks.map((c) => textKey(c.text));
    if (previous?.chunkKeys) embeddingCache?.delete(previous.chunkKeys);
    const existed = previous !== undefined && !previous.skipped;
    if (existed && sameBytes) counts.reindexed++;
    else (existed ? modified : added).push(path);
    pending.push({ path, kind: existed ? (sameBytes ? 'reindexed' : 'modified') : 'added', chunks, state, content: text, redactions });
  }

  for (const path of toHydrate) {
    const previous = manifest.files[path];
    let raw: string;
    try {
      raw = await readFile(resolve(root, path), 'utf8');
    } catch {
      present.delete(path);
      continue;
    }
    let text = raw.replace(/\r\n?/g, '\n');
    if (previous.redactedLines) text = applyLines(text, previous.redactedLines);
    text = redactBuiltin(text).content;
    const tokens = previous.tokens ?? exactTokens(raw);
    const chunks = decorate(chunkFile(path, text), path, tokens, previous.hash ?? '');
    pending.push({ path, kind: 'hydrate', chunks, state: { ...previous, tokens }, content: text, redactions: [] });
  }

  // 4. Embed what the disk cache has not seen, then swap each file's chunks into the store.
  let embedded = 0;
  const vectors = new Map<string, number[]>();
  if (options.embedder && embeddingCache) {
    const misses = new Map<string, string>();
    for (const item of pending) {
      for (const chunk of item.chunks) {
        const key = textKey(chunk.text);
        const hit = embeddingCache.get(key);
        if (hit) vectors.set(key, hit);
        else misses.set(key, chunk.text);
      }
    }
    const entries = [...misses.entries()];
    for (let i = 0; i < entries.length; i += EMBED_BATCH) {
      const batch = entries.slice(i, i + EMBED_BATCH);
      try {
        const out = await options.embedder.embedDocuments(batch.map(([, text]) => text));
        batch.forEach(([key], j) => {
          const vector = out[j] ?? [];
          if (vector.length > 0) {
            vectors.set(key, vector);
            embeddingCache.set(key, vector);
            embedded++;
          }
        });
      } catch (err) {
        warnings.push(`Embedding failed for ${batch.length} chunks; they are searchable by BM25 only: ${err instanceof Error ? err.message : String(err)}`);
        break;
      }
    }
  }

  let chunksAdded = 0;
  let chunksRemoved = 0;
  for (const item of pending) {
    chunksRemoved += store.removeSource(item.path);
    for (const chunk of item.chunks) if (chunk.label === 'other') chunk.label = heuristicClassify(chunk.text);
    store.addBatch(item.chunks, item.chunks.map((c) => vectors.get(textKey(c.text)) ?? []));
    trackedSources.add(item.path);
    chunksAdded += item.chunks.length;
    manifest.files[item.path] = item.state;
    if (options.retrieval?.summarizer) {
      await indexFileSummaries([{ source: item.path, content: item.content }], { store, retrieval: options.retrieval });
    }
  }

  for (const path of deleted) {
    chunksRemoved += store.removeSource(path);
    trackedSources.delete(path);
    embeddingCache?.delete(manifest.files[path]?.chunkKeys ?? []);
    delete manifest.files[path];
  }
  for (const path of dropped) {
    // Became sensitive, unreadable, too large or binary since the last sync.
    if (manifest.files[path]?.skipped !== 'binary') {
      chunksRemoved += store.removeSource(path);
      trackedSources.delete(path);
      embeddingCache?.delete(manifest.files[path]?.chunkKeys ?? []);
      delete manifest.files[path];
    }
  }

  const hydrated = pending.filter((p) => p.kind === 'hydrate').length;
  counts.added = added.length;
  counts.modified = modified.length;
  counts.deleted = deleted.length;
  counts.unchanged += unchangedPaths.length;
  counts.hydrated = hydrated;
  counts.trackedFiles = Object.keys(manifest.files).length;

  // 5. Persist.
  manifest.head = git?.head;
  manifest.updatedAt = new Date().toISOString();
  manifest.syncedAtMs = startedWall;
  try {
    await writeManifest(manifestPath, manifest);
    await embeddingCache?.save();
  } catch (err) {
    warnings.push(`Could not save sync state: ${err instanceof Error ? err.message : String(err)}`);
  }

  const { store: _store, full: _full, ...rememberedOptions } = options;
  storeSyncInfo.set(store, { root, options: rememberedOptions, finishedAt: Date.now() });

  const total = performance.now() - started;
  return {
    root,
    mode: git ? 'git' : 'walk',
    firstSync,
    git: git ? { head: git.head, branch: git.branch, dirty: git.dirty.size } : undefined,
    added,
    modified,
    deleted,
    counts,
    sensitiveSkipped,
    redactions: { files: redactionFiles, count: redactionCount, byRule },
    scanners: scannerNames,
    chunks: { added: chunksAdded, removed: chunksRemoved, total: store.size },
    embedded,
    warnings,
    timingMs: { scan: round(scanMs), index: round(performance.now() - indexStarted), total: round(total) },
  };
}

function emptyCounts(): SyncReport['counts'] {
  return {
    added: 0, modified: 0, deleted: 0, unchanged: 0, hydrated: 0, notLoaded: 0, touched: 0, reindexed: 0,
    skippedLarge: 0, skippedBinary: 0, skippedNoise: 0, skippedSensitive: 0, trackedFiles: 0,
  };
}

function round(value: number): number {
  return Math.round(value * 10) / 10;
}

function decorate(chunks: Chunk[], path: string, fileTokens: number, hash: string): Chunk[] {
  for (const chunk of chunks) {
    chunk.metadata.fileTokens = String(fileTokens);
    chunk.metadata.contentHash = hash.slice(0, 12);
    chunk.metadata.workspace = '1';
    chunk.metadata.source = path;
  }
  return chunks;
}

// One shared instance, so a long-running server checks for the binary once.
const defaultScanner = createGitleaksFileScanner();

async function pickScanner(options: SyncOptions): Promise<ExternalSecretScanner | undefined> {
  if (options.secrets === 'builtin') return undefined;
  const scanner = options.scanner ?? defaultScanner;
  return (await scanner.isAvailable()) ? scanner : undefined;
}

function looksBinary(buffer: Buffer): boolean {
  const end = Math.min(buffer.length, 8000);
  for (let i = 0; i < end; i++) if (buffer[i] === 0) return true;
  return false;
}

function diffLines(original: string, redacted: string): Record<string, string> {
  const a = original.split('\n');
  const b = redacted.split('\n');
  const out: Record<string, string> = {};
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) out[String(i + 1)] = b[i];
  return out;
}

function applyLines(text: string, lines: Record<string, string>): string {
  const parts = text.split('\n');
  for (const [line, replacement] of Object.entries(lines)) {
    const index = Number(line) - 1;
    if (index >= 0 && index < parts.length) parts[index] = replacement;
  }
  return parts.join('\n');
}

async function mapPool<T, R>(items: T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

async function loadManifest(path: string, root: string, warnings: string[]): Promise<Manifest | undefined> {
  if (!existsSync(path)) return undefined;
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8')) as Manifest;
    if (parsed.version !== MANIFEST_VERSION || parsed.root !== root || typeof parsed.files !== 'object') {
      warnings.push('Sync state was from a different version or folder; rebuilding it.');
      return undefined;
    }
    return parsed;
  } catch {
    warnings.push('Sync state was unreadable; rebuilding it.');
    return undefined;
  }
}

async function writeManifest(path: string, manifest: Manifest): Promise<void> {
  const dir = resolve(path, '..');
  await mkdir(dir, { recursive: true });
  // Keep the cache folder out of the user's git status.
  const ignorePath = resolve(dir, '.gitignore');
  if (!existsSync(ignorePath)) await writeFile(ignorePath, '*\n');
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(manifest));
  await rename(tmp, path);
}

/** Directory walk for folders that are not git repositories. */
async function walkWorkspace(root: string, warnings: string[]): Promise<string[]> {
  const out: string[] = [];
  const stack = new IgnoreStack();
  const skip = new Set([...ALWAYS_EXCLUDED_DIRS, ...DEFAULT_EXCLUDED_DIRS]);

  async function visit(dir: string, rel: string, depthStack: IgnoreStack) {
    const ignoreFile = resolve(dir, '.gitignore');
    let pushed = false;
    if (existsSync(ignoreFile)) {
      try {
        depthStack.push(IgnoreRules.parse(await readFile(ignoreFile, 'utf8'), rel));
        pushed = true;
      } catch {
        warnings.push(`Could not read ${rel ? `${rel}/` : ''}.gitignore; ignoring it.`);
      }
    }
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (skip.has(entry.name) || depthStack.isIgnored(path, true)) continue;
        await visit(resolve(dir, entry.name), path, depthStack);
      } else if (entry.isFile()) {
        if (!depthStack.isIgnored(path, false)) out.push(path);
      }
    }
    if (pushed) depthStack.pop();
  }

  await visit(root, '', stack);
  return out.map((p) => p.split(sep).join('/'));
}

export function describeSync(report: SyncReport, rootLabel?: string): string {
  const c = report.counts;
  const head = report.git ? `git ${report.git.branch ?? 'detached'}@${report.git.head?.slice(0, 7) ?? 'no-commits'}, ${report.git.dirty} dirty` : 'no git, walked the folder';
  const lines = [
    `Workspace synced: ${rootLabel ?? report.root} (${head})`,
    `added ${c.added}, modified ${c.modified}, deleted ${c.deleted}, unchanged ${c.unchanged}${c.hydrated ? `, loaded from disk state ${c.hydrated}` : ''}${c.touched ? `, touched ${c.touched}` : ''}${c.reindexed ? `, reindexed ${c.reindexed}` : ''}`,
    `chunks +${report.chunks.added} -${report.chunks.removed}, store holds ${report.chunks.total} (${c.trackedFiles} files tracked)`,
    `time ${report.timingMs.total}ms (scan ${report.timingMs.scan}ms, index ${report.timingMs.index}ms)${report.embedded ? `, embedded ${report.embedded} chunks` : ''}`,
    `secrets: ${report.redactions.count} redacted in ${report.redactions.files.length} files, ${report.sensitiveSkipped.length} sensitive files skipped (${report.scanners.join(' + ')})`,
  ];
  const skipped = [
    c.skippedLarge ? `${c.skippedLarge} too large` : '',
    c.skippedBinary ? `${c.skippedBinary} binary` : '',
    c.skippedNoise ? `${c.skippedNoise} lockfiles, minified or media` : '',
  ].filter(Boolean);
  if (skipped.length > 0) lines.push(`skipped: ${skipped.join(', ')}`);
  const list = (label: string, paths: string[]) => paths.length > 0
    ? [`${label}: ${paths.slice(0, 8).join(', ')}${paths.length > 8 ? ` and ${paths.length - 8} more` : ''}`]
    : [];
  lines.push(...list('added', report.added), ...list('modified', report.modified), ...list('deleted', report.deleted));
  if (report.sensitiveSkipped.length > 0) lines.push(...list('not indexed (sensitive)', report.sensitiveSkipped));
  if (report.redactions.count > 0) lines.push(...list('redacted in', report.redactions.files));
  for (const warning of report.warnings) lines.push(`warning: ${warning}`);
  return lines.join('\n');
}

export function relativeTo(root: string, path: string): string {
  return relative(root, path).split(sep).join('/');
}

export type { GitSnapshot };
