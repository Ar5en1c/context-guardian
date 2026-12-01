import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { loadConfig, type Config } from './config.js';
import { APP_VERSION } from './version.js';

const execFileAsync = promisify(execFile);

export type CheckStatus = 'ok' | 'warn' | 'fail' | 'info';

export interface DoctorCheck {
  id: string;
  label: string;
  status: CheckStatus;
  detail: string;
  /** What to run or change when the status is not ok. */
  fix?: string;
}

export interface DoctorSnippet {
  title: string;
  /** Plain text to paste: a shell command or a JSON file body. */
  body: string;
}

export interface DoctorReport {
  version: string;
  cwd: string;
  checks: DoctorCheck[];
  snippets: DoctorSnippet[];
  summary: { ok: number; warn: number; fail: number; info: number };
  /** False only when a check failed. Warnings do not fail the doctor. */
  healthy: boolean;
}

export interface DoctorOptions {
  cwd?: string;
  config?: Config;
  endpoint?: string;
  embedModel?: string;
  port?: number;
  /** Absolute path of bin/context-guardian.js, for the "from this checkout" snippets. */
  binPath?: string;
  fetchImpl?: typeof fetch;
  exec?: (bin: string, args: string[]) => Promise<{ stdout: string }>;
  timeoutMs?: number;
}

const defaultExec = async (bin: string, args: string[]) => execFileAsync(bin, args, { timeout: 5_000 });

export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorReport> {
  const cwd = resolve(options.cwd ?? process.cwd());
  const config = options.config ?? loadConfig();
  const endpoint = (options.endpoint ?? config.local_llm.endpoint).replace(/\/$/, '');
  const embedModel = options.embedModel ?? config.retrieval.embedder.model ?? config.local_llm.embed_model;
  const port = options.port ?? 9120;
  const fetchImpl = options.fetchImpl ?? fetch;
  const exec = options.exec ?? defaultExec;
  const timeoutMs = options.timeoutMs ?? 3_000;

  const results = await Promise.all([
    Promise.resolve(checkNode()),
    checkSqlite(cwd),
    checkWorkspace(cwd),
    checkGit(cwd, exec),
    checkEmbedder(config, endpoint, embedModel, fetchImpl, timeoutMs),
    checkAstGrep(exec),
    checkGitleaks(exec),
    checkRepomix(),
    checkServer(port, fetchImpl),
  ]);
  const checks = results.flat();

  const summary = { ok: 0, warn: 0, fail: 0, info: 0 };
  for (const check of checks) summary[check.status]++;

  return {
    version: APP_VERSION,
    cwd,
    checks,
    snippets: buildSnippets(port, options.binPath ?? defaultBinPath()),
    summary,
    healthy: summary.fail === 0,
  };
}

function defaultBinPath(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '../bin/context-guardian.js');
}

function checkNode(): DoctorCheck {
  const major = Number(process.versions.node.split('.')[0]);
  return major >= 20
    ? { id: 'node', label: 'Node.js', status: 'ok', detail: `v${process.versions.node}` }
    : { id: 'node', label: 'Node.js', status: 'fail', detail: `v${process.versions.node}, 20 or newer is required`, fix: 'Install Node 20+ from https://nodejs.org' };
}

async function checkSqlite(cwd: string): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  let SQL: import('sql.js').SqlJsStatic;
  try {
    const initSqlJs = (await import('sql.js')).default;
    SQL = await initSqlJs();
    const db = new SQL.Database();
    db.run('CREATE TABLE t (a INTEGER, b TEXT)');
    db.run("INSERT INTO t VALUES (1, 'ok')");
    const row = (db.exec('SELECT b FROM t WHERE a = 1') as Array<{ values: unknown[][] }>)[0]?.values[0]?.[0];
    db.close();
    checks.push(row === 'ok'
      ? { id: 'sqlite', label: 'SQLite (sql.js)', status: 'ok', detail: 'in-memory database round trip works' }
      : { id: 'sqlite', label: 'SQLite (sql.js)', status: 'fail', detail: 'query returned the wrong row', fix: 'Reinstall dependencies: npm install' });
  } catch (err) {
    return [{ id: 'sqlite', label: 'SQLite (sql.js)', status: 'fail', detail: message(err), fix: 'Reinstall dependencies: npm install' }];
  }

  const dbPath = resolve(cwd, '.context-guardian/sessions.db');
  if (!existsSync(dbPath)) {
    checks.push({ id: 'session-db', label: 'Session database', status: 'info', detail: 'none yet (created the first time the proxy runs)' });
    return checks;
  }
  try {
    const db = new SQL.Database(readFileSync(dbPath));
    const integrity = String((db.exec('PRAGMA integrity_check') as Array<{ values: unknown[][] }>)[0]?.values[0]?.[0] ?? '');
    let chunks = 'n/a';
    try {
      chunks = String((db.exec('SELECT COUNT(*) FROM chunks') as Array<{ values: unknown[][] }>)[0]?.values[0]?.[0] ?? 0);
    } catch {
      // older or partial schema
    }
    db.close();
    const kb = Math.round(statSync(dbPath).size / 1024);
    checks.push(integrity === 'ok'
      ? { id: 'session-db', label: 'Session database', status: 'ok', detail: `${dbPath} (${kb} KB, ${chunks} chunks, integrity ok)` }
      : { id: 'session-db', label: 'Session database', status: 'fail', detail: `integrity check said: ${integrity}`, fix: `Move ${dbPath} aside; it is rebuilt on the next run` });
  } catch (err) {
    checks.push({ id: 'session-db', label: 'Session database', status: 'fail', detail: `cannot open ${dbPath}: ${message(err)}`, fix: `Move ${dbPath} aside; it is rebuilt on the next run` });
  }
  return checks;
}

function checkWorkspace(cwd: string): DoctorCheck {
  const label = 'Workspace index';
  const manifestPath = resolve(cwd, '.context-guardian/workspace-manifest.json');
  if (!existsSync(manifestPath)) {
    return { id: 'workspace', label, status: 'info', detail: `not synced yet in ${cwd}`, fix: 'context-guardian sync   (or let your agent call sync_workspace)' };
  }
  try {
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { files?: Record<string, { size: number; skipped?: string }>; updatedAt?: string; root?: string };
    const entries = Object.entries(manifest.files ?? {}).filter(([, state]) => !state.skipped);
    let missing = 0;
    let resized = 0;
    for (const [path, state] of entries.slice(0, 5000)) {
      try {
        if (statSync(resolve(cwd, path)).size !== state.size) resized++;
      } catch {
        missing++;
      }
    }
    const age = manifest.updatedAt ? ageLabel(Date.now() - Date.parse(manifest.updatedAt)) : 'unknown age';
    const stale = missing + resized;
    return stale === 0
      ? { id: 'workspace', label, status: 'ok', detail: `${entries.length} files tracked, last sync ${age}, nothing stale` }
      : { id: 'workspace', label, status: 'warn', detail: `${entries.length} files tracked, last sync ${age}, ${stale} changed on disk since`, fix: 'context-guardian sync' };
  } catch (err) {
    return { id: 'workspace', label, status: 'fail', detail: `sync state unreadable: ${message(err)}`, fix: 'Delete .context-guardian/workspace-manifest.json and run: context-guardian sync' };
  }
}

async function checkGit(cwd: string, exec: NonNullable<DoctorOptions['exec']>): Promise<DoctorCheck> {
  try {
    const version = (await exec('git', ['--version'])).stdout.trim();
    let inside = false;
    try {
      const out = await execFileAsync('git', ['rev-parse', '--is-inside-work-tree'], { cwd, timeout: 5_000 });
      inside = out.stdout.trim() === 'true';
    } catch {
      inside = false;
    }
    return inside
      ? { id: 'git', label: 'git', status: 'ok', detail: `${version}; ${cwd} is a work tree, so sync uses git status and git diff` }
      : { id: 'git', label: 'git', status: 'info', detail: `${version}; ${cwd} is not a git repo, sync walks the folder and reads .gitignore itself` };
  } catch {
    return { id: 'git', label: 'git', status: 'warn', detail: 'git not found; sync walks the folder and reads .gitignore itself', fix: 'Install git for faster change detection' };
  }
}

async function checkEmbedder(
  config: Config,
  endpoint: string,
  model: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<DoctorCheck[]> {
  const label = `Embedder (${model})`;
  const provider = config.retrieval.embedder.provider;
  if (provider === 'none' || config.local_llm.backend === 'lite') {
    return [{ id: 'embedder', label: 'Embedder', status: 'info', detail: 'off by config, search is BM25 only' }];
  }
  if (provider === 'transformers') {
    return [{ id: 'embedder', label: 'Embedder', status: 'info', detail: 'transformers.js runs in process; nothing to reach over the network' }];
  }
  const openaiStyle = provider === 'openai-compatible' || (provider === 'auto' && config.local_llm.backend !== 'ollama');
  const base = (config.retrieval.embedder.endpoint ?? endpoint).replace(/\/$/, '');
  const signal = () => AbortSignal.timeout(timeoutMs);

  if (openaiStyle) {
    try {
      const res = await fetchImpl(`${base}/models`, { signal: signal() });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const started = performance.now();
      const embed = await fetchImpl(`${base}/embeddings`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model, input: 'ping' }),
        signal: AbortSignal.timeout(timeoutMs * 3),
      });
      if (!embed.ok) throw new Error(`embeddings returned HTTP ${embed.status}`);
      const data = await embed.json() as { data?: Array<{ embedding?: number[] }> };
      const dims = data.data?.[0]?.embedding?.length ?? 0;
      return [{ id: 'embedder', label, status: dims > 0 ? 'ok' : 'warn', detail: `${base} answered, ${dims} dims in ${Math.round(performance.now() - started)}ms` }];
    } catch (err) {
      return [{ id: 'embedder', label, status: 'warn', detail: `${base} not usable (${message(err)}); search falls back to BM25`, fix: 'Start your OpenAI-compatible server, or set retrieval.embedder.provider to "none"' }];
    }
  }

  let models: string[];
  try {
    const res = await fetchImpl(`${base}/api/tags`, { signal: signal() });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json() as { models?: Array<{ name?: string }> };
    models = (data.models ?? []).map((m) => m.name ?? '').filter(Boolean);
  } catch (err) {
    return [{ id: 'ollama', label: 'Ollama', status: 'warn', detail: `not reachable at ${base} (${message(err)}); search is BM25 only until it runs`, fix: 'Install from https://ollama.com/download, then: ollama serve' }];
  }
  const checks: DoctorCheck[] = [{ id: 'ollama', label: 'Ollama', status: 'ok', detail: `reachable at ${base}, ${models.length} model${models.length === 1 ? '' : 's'} installed` }];
  const wanted = model.toLowerCase();
  const installed = models.some((name) => name.toLowerCase() === wanted || name.toLowerCase().startsWith(`${wanted}:`));
  if (!installed) {
    checks.push({ id: 'embedder', label, status: 'warn', detail: 'model is not installed; search is BM25 only', fix: `ollama pull ${model}` });
    return checks;
  }
  try {
    const started = performance.now();
    const res = await fetchImpl(`${base}/api/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, input: 'ping' }),
      signal: AbortSignal.timeout(timeoutMs * 3),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json() as { embeddings?: number[][] };
    const dims = data.embeddings?.[0]?.length ?? 0;
    const zero = (data.embeddings?.[0] ?? []).every((v) => v === 0);
    checks.push(dims > 0 && !zero
      ? { id: 'embedder', label, status: 'ok', detail: `${dims} dims in ${Math.round(performance.now() - started)}ms` }
      : { id: 'embedder', label, status: 'warn', detail: 'returned an empty or all-zero vector; search falls back to BM25', fix: `ollama pull ${model}` });
  } catch (err) {
    checks.push({ id: 'embedder', label, status: 'warn', detail: `installed but the embed call failed (${message(err)})`, fix: `ollama run ${model}  (or restart ollama)` });
  }
  return checks;
}

async function checkAstGrep(exec: NonNullable<DoctorOptions['exec']>): Promise<DoctorCheck[]> {
  const checks: DoctorCheck[] = [];
  try {
    const mod = await import('@ast-grep/napi');
    const root = mod.parse(mod.Lang.TypeScript, 'export function a() {}').root();
    const found = root.findAll(mod.kind(mod.Lang.TypeScript, 'function_declaration')).length;
    checks.push(found === 1
      ? { id: 'ast-grep', label: 'ast-grep (bundled napi)', status: 'ok', detail: 'parses TypeScript; chunks snap to function and class boundaries' }
      : { id: 'ast-grep', label: 'ast-grep (bundled napi)', status: 'warn', detail: 'loaded but parsed unexpectedly; falling back to regex symbol detection' });
  } catch (err) {
    checks.push({ id: 'ast-grep', label: 'ast-grep (bundled napi)', status: 'warn', detail: `not loadable (${message(err)}); regex symbol detection is used instead`, fix: 'npm install @ast-grep/napi' });
  }
  try {
    const version = (await exec('ast-grep', ['--version'])).stdout.trim();
    checks.push({ id: 'ast-grep-cli', label: 'ast-grep CLI', status: 'ok', detail: version });
  } catch {
    checks.push({ id: 'ast-grep-cli', label: 'ast-grep CLI', status: 'info', detail: 'not on PATH. Optional: the bundled module does the work here', fix: 'brew install ast-grep   (or npm i -g @ast-grep/cli)' });
  }
  return checks;
}

async function checkGitleaks(exec: NonNullable<DoctorOptions['exec']>): Promise<DoctorCheck> {
  try {
    const version = (await exec('gitleaks', ['version'])).stdout.trim();
    return { id: 'gitleaks', label: 'Gitleaks', status: 'ok', detail: `${version}; sync scans every changed file with it, on top of the built-in rules` };
  } catch {
    return { id: 'gitleaks', label: 'Gitleaks', status: 'warn', detail: 'not installed. The built-in redaction rules still run, but Gitleaks covers many more secret formats', fix: 'brew install gitleaks   (or see https://github.com/gitleaks/gitleaks)' };
  }
}

async function checkRepomix(): Promise<DoctorCheck> {
  try {
    const { getPackProvider } = await import('./pack/index.js');
    const available = await getPackProvider().isAvailable();
    return available
      ? { id: 'repomix', label: 'Repomix (repo_import)', status: 'ok', detail: 'bundled and available' }
      : { id: 'repomix', label: 'Repomix (repo_import)', status: 'warn', detail: 'bundled dependency missing; repo_import is unavailable', fix: 'npm install' };
  } catch (err) {
    return { id: 'repomix', label: 'Repomix (repo_import)', status: 'warn', detail: message(err), fix: 'npm install' };
  }
}

async function checkServer(port: number, fetchImpl: typeof fetch): Promise<DoctorCheck> {
  try {
    const res = await fetchImpl(`http://localhost:${port}/health`, { signal: AbortSignal.timeout(800) });
    const data = await res.json() as { version?: string; status?: string };
    return { id: 'server', label: `HTTP server :${port}`, status: 'ok', detail: `running, version ${data.version ?? 'unknown'}` };
  } catch {
    return { id: 'server', label: `HTTP server :${port}`, status: 'info', detail: 'not running. Only needed for HTTP mode', fix: `context-guardian mcp --port ${port}` };
  }
}

function prettyJson(value: unknown): string {
  // Keep short arrays on one line so the snippet reads like a hand-written config.
  return JSON.stringify(value, null, 2).replace(/\[\s+([^\]]*?)\s+\]/g, (_m, inner: string) => `[${inner.replace(/\s*\n\s*/g, ' ')}]`);
}

export function buildSnippets(port: number, binPath: string): DoctorSnippet[] {
  const stdioJson = prettyJson({ mcpServers: { 'context-guardian': { command: 'npx', args: ['-y', 'context-guardian-mcp', 'stdio'] } } });
  const localJson = prettyJson({ mcpServers: { 'context-guardian': { command: 'node', args: [binPath, 'stdio'] } } });
  const httpJson = prettyJson({ mcpServers: { 'context-guardian': { url: `http://localhost:${port}/mcp` } } });
  const quotedBin = /\s/.test(binPath) ? JSON.stringify(binPath) : binPath;
  return [
    { title: 'Claude Code (stdio, from npm)', body: 'claude mcp add context-guardian -- npx -y context-guardian-mcp stdio' },
    { title: 'Claude Code (stdio, from this checkout)', body: `claude mcp add context-guardian -- node ${quotedBin} stdio` },
    { title: 'Claude Code, shared with the team: .mcp.json in the project root', body: stdioJson },
    { title: 'Cursor: .cursor/mcp.json in the project, or ~/.cursor/mcp.json for every project (stdio)', body: stdioJson },
    { title: 'Cursor (stdio, from this checkout)', body: localJson },
    { title: `HTTP mode: start the server, then point a client at it`, body: `context-guardian mcp --port ${port}\nclaude mcp add --transport http context-guardian http://localhost:${port}/mcp` },
    { title: 'Cursor, Cline and other clients (HTTP)', body: httpJson },
    { title: 'First use', body: 'Ask your agent to call sync_workspace once, then search_pack with { "query": "...", "maxTokens": 4000 }.' },
  ];
}

const MARKS: Record<CheckStatus, string> = { ok: '✓', warn: '!', fail: '✗', info: '·' };

export function formatDoctor(report: DoctorReport, paint: (status: CheckStatus, text: string) => string = (_s, t) => t): string {
  const lines: string[] = [`Context Guardian doctor, v${report.version}`, `Folder: ${report.cwd}`, ''];
  for (const check of report.checks) {
    lines.push(`${paint(check.status, MARKS[check.status])} ${check.label}: ${check.detail}`);
    if (check.fix && check.status !== 'ok') lines.push(`    fix: ${check.fix}`);
  }
  const s = report.summary;
  lines.push('', `${s.ok} ok, ${s.warn} warnings, ${s.fail} failed, ${s.info} notes. ${report.healthy ? 'Ready to use.' : 'Fix the failed checks first.'}`, '', 'Copy-paste MCP config', '');
  for (const snippet of report.snippets) {
    lines.push(`# ${snippet.title}`, snippet.body, '');
  }
  return lines.join('\n').trimEnd();
}

function ageLabel(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return 'just now';
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s}s ago`;
  if (s < 5400) return `${Math.round(s / 60)}m ago`;
  if (s < 129600) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
