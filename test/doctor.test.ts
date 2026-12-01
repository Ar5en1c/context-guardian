import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigSchema } from '../src/config.js';
import { buildSnippets, formatDoctor, runDoctor, type DoctorReport } from '../src/doctor.js';
import { VectorStore } from '../src/index/store.js';
import { syncWorkspace } from '../src/workspace/sync.js';
import { createProject, type TempProject } from './helpers/workspace.js';

const projects: TempProject[] = [];
afterEach(() => {
  while (projects.length > 0) projects.pop()!.cleanup();
});

function tmp(options: Parameters<typeof createProject>[0] = {}) {
  const p = createProject(options);
  projects.push(p);
  return p;
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

function ollamaFetch(opts: { models?: string[]; embed?: 'ok' | 'zero' | 'fail'; serverUp?: boolean } = {}): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes(':9120/health')) {
      if (opts.serverUp) return json({ status: 'ok', version: '9.9.9' });
      throw new Error('ECONNREFUSED');
    }
    if (url.endsWith('/api/tags')) return json({ models: (opts.models ?? ['nomic-embed-text:latest']).map((name) => ({ name })) });
    if (url.endsWith('/api/embed')) {
      if (opts.embed === 'fail') return json({ error: 'boom' }, 500);
      return json({ embeddings: [opts.embed === 'zero' ? [0, 0, 0] : [0.1, 0.2, 0.3, 0.4]] });
    }
    throw new Error(`unexpected url ${url}`);
  }) as typeof fetch;
}

const exec = (present: Record<string, string>) => async (bin: string) => {
  if (bin in present) return { stdout: `${present[bin]}\n` };
  throw new Error(`spawn ${bin} ENOENT`);
};

const config = ConfigSchema.parse({});
const find = (report: DoctorReport, id: string) => report.checks.find((c) => c.id === id)!;

describe('doctor', () => {
  it('reports a healthy setup when everything is present', async () => {
    const p = tmp({ git: true, files: { 'a.ts': 'export const a = 1;\n' } });
    await syncWorkspace({ root: p.root, store: new VectorStore() });
    const report = await runDoctor({
      cwd: p.root,
      config,
      fetchImpl: ollamaFetch({ serverUp: true }),
      exec: exec({ git: 'git version 2.50.0', gitleaks: '8.30.1', 'ast-grep': 'ast-grep 0.39.0' }),
      binPath: '/opt/cg/bin/context-guardian.js',
    });

    expect(report.healthy).toBe(true);
    expect(report.summary.fail).toBe(0);
    expect(find(report, 'node').status).toBe('ok');
    expect(find(report, 'sqlite').status).toBe('ok');
    expect(find(report, 'workspace').detail).toContain('1 files tracked');
    expect(find(report, 'workspace').status).toBe('ok');
    expect(find(report, 'ollama').status).toBe('ok');
    expect(find(report, 'embedder')).toMatchObject({ status: 'ok' });
    expect(find(report, 'embedder').detail).toContain('4 dims');
    expect(find(report, 'ast-grep').status).toBe('ok');
    expect(find(report, 'ast-grep-cli').detail).toContain('0.39.0');
    expect(find(report, 'gitleaks').detail).toContain('8.30.1');
    expect(find(report, 'repomix').status).toBe('ok');
    expect(find(report, 'server')).toMatchObject({ status: 'ok' });
    expect(find(report, 'server').detail).toContain('9.9.9');
  });

  it('warns, with the exact fix, when the embedding model is missing', async () => {
    const p = tmp();
    const report = await runDoctor({ cwd: p.root, config, fetchImpl: ollamaFetch({ models: ['qwen3.5:4b'] }), exec: exec({ git: 'git version 2' }) });
    expect(find(report, 'ollama').status).toBe('ok');
    expect(find(report, 'embedder')).toMatchObject({ status: 'warn', fix: 'ollama pull nomic-embed-text' });
    expect(report.healthy).toBe(true);
  });

  it('warns when Ollama is unreachable and says search stays BM25', async () => {
    const p = tmp();
    const down = (async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:11434'); }) as typeof fetch;
    const report = await runDoctor({ cwd: p.root, config, fetchImpl: down, exec: exec({}) });
    const ollama = find(report, 'ollama');
    expect(ollama.status).toBe('warn');
    expect(ollama.detail).toContain('BM25 only');
    expect(ollama.fix).toContain('ollama');
    expect(find(report, 'gitleaks')).toMatchObject({ status: 'warn' });
    expect(find(report, 'git').status).toBe('warn');
    expect(report.healthy).toBe(true);
  });

  it('flags zero vectors and failing embed calls', async () => {
    const p = tmp();
    const zero = await runDoctor({ cwd: p.root, config, fetchImpl: ollamaFetch({ embed: 'zero' }), exec: exec({}) });
    expect(find(zero, 'embedder').status).toBe('warn');
    expect(find(zero, 'embedder').detail).toContain('all-zero');
    const failing = await runDoctor({ cwd: p.root, config, fetchImpl: ollamaFetch({ embed: 'fail' }), exec: exec({}) });
    expect(find(failing, 'embedder').status).toBe('warn');
    expect(find(failing, 'embedder').detail).toContain('HTTP 500');
  });

  it('respects embedder: none', async () => {
    const p = tmp();
    const off = ConfigSchema.parse({ retrieval: { embedder: { provider: 'none' } } });
    const report = await runDoctor({ cwd: p.root, config: off, fetchImpl: ollamaFetch(), exec: exec({}) });
    expect(find(report, 'embedder')).toMatchObject({ status: 'info' });
    expect(report.checks.some((c) => c.id === 'ollama')).toBe(false);
  });

  it('fails when the session database is corrupt', async () => {
    const p = tmp();
    mkdirSync(join(p.root, '.context-guardian'), { recursive: true });
    writeFileSync(join(p.root, '.context-guardian/sessions.db'), 'this is not a sqlite file at all');
    const report = await runDoctor({ cwd: p.root, config, fetchImpl: ollamaFetch(), exec: exec({}) });
    const db = find(report, 'session-db');
    expect(db.status).toBe('fail');
    expect(db.fix).toContain('sessions.db');
    expect(report.healthy).toBe(false);
    expect(formatDoctor(report)).toContain('Fix the failed checks first.');
  });

  it('notices a workspace index that went stale', async () => {
    const p = tmp({ git: true, files: { 'a.ts': 'export const a = 1;\n', 'b.ts': 'export const b = 2;\n' } });
    await syncWorkspace({ root: p.root, store: new VectorStore() });
    p.remove('b.ts');
    p.write('a.ts', 'export const a = 100000;\n');
    const report = await runDoctor({ cwd: p.root, config, fetchImpl: ollamaFetch(), exec: exec({}) });
    expect(find(report, 'workspace')).toMatchObject({ status: 'warn', fix: 'context-guardian sync' });
    expect(find(report, 'workspace').detail).toContain('2 changed on disk');
  });

  it('says so when nothing has been synced yet and when the state file is broken', async () => {
    const p = tmp();
    const fresh = await runDoctor({ cwd: p.root, config, fetchImpl: ollamaFetch(), exec: exec({}) });
    expect(find(fresh, 'workspace').status).toBe('info');
    mkdirSync(join(p.root, '.context-guardian'), { recursive: true });
    writeFileSync(join(p.root, '.context-guardian/workspace-manifest.json'), '{oops');
    const broken = await runDoctor({ cwd: p.root, config, fetchImpl: ollamaFetch(), exec: exec({}) });
    expect(find(broken, 'workspace').status).toBe('fail');
  });
});

describe('doctor snippets', () => {
  const snippets = buildSnippets(9120, '/opt/cg/bin/context-guardian.js');
  const body = (title: string) => snippets.find((s) => s.title.startsWith(title))!.body;

  it('prints a Claude Code stdio command that works from npm and from a checkout', () => {
    expect(body('Claude Code (stdio, from npm)')).toBe('claude mcp add context-guardian -- npx -y context-guardian-mcp stdio');
    expect(body('Claude Code (stdio, from this checkout)')).toBe('claude mcp add context-guardian -- node /opt/cg/bin/context-guardian.js stdio');
  });

  it('prints valid JSON for Cursor and the project .mcp.json', () => {
    for (const title of ['Claude Code, shared', 'Cursor: .cursor', 'Cursor (stdio, from this checkout)', 'Cursor, Cline']) {
      const parsed = JSON.parse(body(title));
      expect(parsed.mcpServers['context-guardian']).toBeDefined();
    }
    expect(JSON.parse(body('Cursor: .cursor')).mcpServers['context-guardian']).toEqual({ command: 'npx', args: ['-y', 'context-guardian-mcp', 'stdio'] });
    expect(JSON.parse(body('Cursor (stdio')).mcpServers['context-guardian'].args).toEqual(['/opt/cg/bin/context-guardian.js', 'stdio']);
  });

  it('prints the HTTP flow with the chosen port', () => {
    const custom = buildSnippets(9555, '/x');
    const http = custom.find((s) => s.title.startsWith('HTTP mode'))!.body;
    expect(http).toContain('context-guardian mcp --port 9555');
    expect(http).toContain('claude mcp add --transport http context-guardian http://localhost:9555/mcp');
    expect(JSON.parse(custom.find((s) => s.title.startsWith('Cursor, Cline'))!.body).mcpServers['context-guardian'].url).toBe('http://localhost:9555/mcp');
  });

  it('renders a readable report with fixes and every snippet', async () => {
    const p = tmp();
    const report = await runDoctor({ cwd: p.root, config, fetchImpl: ollamaFetch({ models: [] }), exec: exec({}), binPath: '/opt/cg/bin/context-guardian.js' });
    const text = formatDoctor(report);
    expect(text).toContain('Context Guardian doctor');
    expect(text).toContain('fix: ollama pull nomic-embed-text');
    expect(text).toContain('Copy-paste MCP config');
    for (const snippet of report.snippets) expect(text).toContain(snippet.body);
    expect(() => JSON.parse(JSON.stringify(report))).not.toThrow();
  });
});
