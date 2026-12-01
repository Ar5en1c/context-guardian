import { existsSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { VectorStore } from '../src/index/store.js';
import type { Embedder } from '../src/retrieval/embedders.js';
import { describeSync, syncWorkspace } from '../src/workspace/sync.js';
import type { ExternalSecretScanner } from '../src/workspace/secrets.js';
import { createProject, sampleModule, type TempProject } from './helpers/workspace.js';

const projects: TempProject[] = [];
afterEach(() => {
  while (projects.length > 0) projects.pop()!.cleanup();
});

function project(options: Parameters<typeof createProject>[0] = {}): TempProject {
  const p = createProject(options);
  projects.push(p);
  return p;
}

const AWS_KEY = 'AKIAIOSFODNN7EXAMPLE';

function allText(store: VectorStore): string {
  return store.getAllChunks().map((c) => c.text).join('\n');
}

function sourcesOf(store: VectorStore): string[] {
  return [...new Set(store.getAllChunks().map((c) => c.metadata.source))].sort();
}

describe('syncWorkspace: first sync', () => {
  it('indexes tracked and untracked files and leaves out what .gitignore hides', async () => {
    const p = project({
      git: true,
      files: {
        '.gitignore': 'node_modules/\n*.log\nsecrets-out/\n',
        'src/auth.ts': sampleModule('auth', 3),
        'README.md': '# Demo\n\nHello world.\n',
        'debug.log': 'noise',
        'node_modules/dep/index.js': 'module.exports = 1;',
        'secrets-out/blob.txt': 'ignored dir',
      },
    });
    const store = new VectorStore();
    const report = await syncWorkspace({ root: p.root, store });

    expect(report.mode).toBe('git');
    expect(report.firstSync).toBe(true);
    expect(sourcesOf(store)).toEqual(['.gitignore', 'README.md', 'src/auth.ts']);
    expect(report.added.sort()).toEqual(['.gitignore', 'README.md', 'src/auth.ts']);
    expect(report.counts.trackedFiles).toBe(3);
  });

  it('writes chunks whose startLine and endLine match the file on disk', async () => {
    const source = sampleModule('billing', 14);
    const p = project({ git: true, files: { 'src/billing.ts': source } });
    const store = new VectorStore();
    await syncWorkspace({ root: p.root, store });

    const lines = source.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    const chunks = store.chunksForSource('src/billing.ts');
    expect(chunks.length).toBeGreaterThan(1);
    let expectedStart = 1;
    for (const chunk of chunks) {
      const start = Number(chunk.metadata.startLine);
      const end = Number(chunk.metadata.endLine);
      expect(start).toBe(expectedStart);
      expect(chunk.text).toBe(lines.slice(start - 1, end).join('\n'));
      expectedStart = end + 1;
    }
    expect(expectedStart - 1).toBe(lines.length);
  });

  it('records the whole-file token count on every chunk', async () => {
    const p = project({ git: true, files: { 'a.ts': sampleModule('a', 6) } });
    const store = new VectorStore();
    await syncWorkspace({ root: p.root, store });
    const counts = new Set(store.chunksForSource('a.ts').map((c) => c.metadata.fileTokens));
    expect(counts.size).toBe(1);
    expect(Number([...counts][0])).toBeGreaterThan(50);
  });

  it('falls back to walking the folder with a built-in .gitignore parser outside git', async () => {
    const p = project({
      files: {
        '.gitignore': '*.tmp\nbuild-cache/\n',
        'src/.gitignore': 'generated/\n!keep.tmp\n',
        'src/a.ts': 'export const a = 1;\n',
        'src/generated/out.ts': 'export const out = 1;\n',
        'src/keep.tmp': 'kept by negation in the nested file\n',
        'drop.tmp': 'dropped\n',
        'build-cache/x.ts': 'export const x = 1;\n',
        'dist/bundle.js': 'ignored by default excludes\n',
        'node_modules/pkg/index.js': 'x\n',
      },
    });
    const store = new VectorStore();
    const report = await syncWorkspace({ root: p.root, store, git: false });
    expect(report.mode).toBe('walk');
    expect(sourcesOf(store)).toEqual(['.gitignore', 'src/.gitignore', 'src/a.ts', 'src/keep.tmp']);
  });
});

describe('syncWorkspace: incremental updates', () => {
  it('re-reads only the files that were added, edited or deleted', async () => {
    const p = project({
      git: true,
      files: {
        'src/a.ts': 'export function alphaFeature() { return "alpha"; }\n',
        'src/b.ts': 'export function betaFeature() { return "beta"; }\n',
        'src/c.ts': 'export function gammaFeature() { return "gamma"; }\n',
      },
    });
    const store = new VectorStore();
    await syncWorkspace({ root: p.root, store });

    p.write('src/b.ts', 'export function betaRewritten() { return "rewritten"; }\n');
    p.write('src/d.ts', 'export function deltaFeature() { return "delta"; }\n');
    p.remove('src/c.ts');

    const report = await syncWorkspace({ root: p.root, store });
    expect(report.added).toEqual(['src/d.ts']);
    expect(report.modified).toEqual(['src/b.ts']);
    expect(report.deleted).toEqual(['src/c.ts']);
    expect(report.counts.unchanged).toBe(1);
    expect(sourcesOf(store)).toEqual(['src/a.ts', 'src/b.ts', 'src/d.ts']);

    const text = allText(store);
    expect(text).toContain('betaRewritten');
    expect(text).not.toContain('betaFeature');
    expect(text).not.toContain('gammaFeature');
    expect(text).toContain('deltaFeature');
    // Search no longer finds removed content and does find the new content.
    expect(store.bm25Search('gamma', 5)).toHaveLength(0);
    expect(store.bm25Search('delta', 5).length).toBeGreaterThan(0);
  });

  it('does nothing when nothing changed', async () => {
    const p = project({ git: true, files: { 'a.ts': sampleModule('a', 4), 'b.ts': sampleModule('b', 4) } });
    const store = new VectorStore();
    await syncWorkspace({ root: p.root, store });
    const before = store.size;
    const report = await syncWorkspace({ root: p.root, store });
    expect(report.added).toEqual([]);
    expect(report.modified).toEqual([]);
    expect(report.deleted).toEqual([]);
    expect(report.counts.unchanged).toBe(2);
    expect(report.chunks.added).toBe(0);
    expect(store.size).toBe(before);
  });

  it('notices a rewrite that keeps the same size and mtime (racy timestamp)', async () => {
    const p = project({ git: true, files: { 'a.ts': 'const value = "aaaa";\n' } });
    const store = new VectorStore();
    await syncWorkspace({ root: p.root, store });
    const path = join(p.root, 'a.ts');
    const { mtime } = await import('node:fs').then((fs) => fs.statSync(path));
    writeFileSync(path, 'const value = "bbbb";\n');
    utimesSync(path, mtime, mtime);

    const report = await syncWorkspace({ root: p.root, store });
    expect(report.modified).toEqual(['a.ts']);
    expect(allText(store)).toContain('bbbb');
  });

  it('keeps the index when a file is only touched or re-checked-out', async () => {
    const p = project({ git: true, files: { 'a.ts': sampleModule('a', 4) } });
    const store = new VectorStore();
    await syncWorkspace({ root: p.root, store });
    const future = new Date(Date.now() + 60_000);
    utimesSync(join(p.root, 'a.ts'), future, future);

    const report = await syncWorkspace({ root: p.root, store });
    expect(report.counts.touched).toBe(1);
    expect(report.modified).toEqual([]);
    expect(report.chunks.added).toBe(0);
    expect(store.hasSource('a.ts')).toBe(true);
  });

  it('follows git commits: a committed edit shows up once, then the next sync is quiet', async () => {
    const p = project({ git: true, files: { 'a.ts': 'export const one = 1;\n' } });
    p.git('add', '-A');
    p.git('commit', '-q', '-m', 'init');
    const store = new VectorStore();
    const first = await syncWorkspace({ root: p.root, store });
    expect(first.git?.dirty).toBe(0);

    p.write('a.ts', 'export const two = 2;\n');
    const dirty = await syncWorkspace({ root: p.root, store });
    expect(dirty.git?.dirty).toBe(1);
    expect(dirty.modified).toEqual(['a.ts']);

    p.git('add', '-A');
    p.git('commit', '-q', '-m', 'change');
    const committed = await syncWorkspace({ root: p.root, store });
    expect(committed.git?.dirty).toBe(0);
    expect(committed.modified).toEqual([]);
    expect(committed.git?.head).not.toBe(first.git?.head);
  });

  it('serializes overlapping syncs of the same folder', async () => {
    const p = project({ git: true, files: { 'a.ts': sampleModule('a', 5), 'b.ts': sampleModule('b', 5) } });
    const store = new VectorStore();
    const [x, y] = await Promise.all([
      syncWorkspace({ root: p.root, store }),
      syncWorkspace({ root: p.root, store }),
    ]);
    expect(x.added.length + y.added.length).toBe(2);
    expect(store.chunksForSource('a.ts').length).toBeGreaterThan(0);
    expect(new Set(store.getAllChunks().map((c) => c.id)).size).toBe(store.size);
  });

  it('rebuilds everything with full: true', async () => {
    const p = project({ git: true, files: { 'a.ts': sampleModule('a', 4) } });
    const store = new VectorStore();
    await syncWorkspace({ root: p.root, store });
    const report = await syncWorkspace({ root: p.root, store, full: true });
    expect(report.counts.unchanged).toBe(0);
    expect(report.counts.reindexed).toBe(1);
    expect(report.modified).toEqual([]);
    expect(report.chunks.removed).toBe(report.chunks.added);
  });

  it('skips binary and oversized files and stops indexing a file that grows past the cap', async () => {
    const p = project({ git: true, files: { 'a.ts': 'export const a = 1;\n', 'blob.dat': 'head\0tail' } });
    p.write('big.txt', 'x'.repeat(2000));
    const store = new VectorStore();
    const report = await syncWorkspace({ root: p.root, store, maxFileBytes: 1000 });
    expect(report.counts.skippedBinary).toBe(1);
    expect(report.counts.skippedLarge).toBe(1);
    expect(sourcesOf(store)).toEqual(['a.ts']);

    p.write('a.ts', `export const a = "${'y'.repeat(1500)}";\n`);
    const grown = await syncWorkspace({ root: p.root, store, maxFileBytes: 1000 });
    expect(grown.counts.skippedLarge).toBe(2);
    expect(store.hasSource('a.ts')).toBe(false);
  });
});

describe('syncWorkspace: secrets never enter the index', () => {
  const pem = ['-----BEGIN RSA PRIVATE KEY-----', 'MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo', '4lgOEePzNm0tRgeLezV6ffAt0gunVTLw7onL', '-----END RSA PRIVATE KEY-----'].join('\n');

  it('redacts secrets inside indexed files and keeps line numbers intact', async () => {
    const source = [
      'import fs from "node:fs";',
      `const awsKey = "${AWS_KEY}";`,
      'export function connect() {',
      `  return fs.readFileSync("x") + "${'ghp_' + 'a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8'}";`,
      '}',
      pem,
      'export const done = true;',
    ].join('\n');
    const p = project({ git: true, files: { 'src/connect.ts': source } });
    const store = new VectorStore();
    const report = await syncWorkspace({ root: p.root, store, secrets: 'builtin' });

    const text = allText(store);
    expect(text).not.toContain(AWS_KEY);
    expect(text).not.toContain('ghp_a1B2');
    expect(text).not.toContain('MIIEowIBAAKCAQEAu1SU1LfVLPHCozMxH2Mo');
    expect(text).toContain('[REDACTED:aws-access-key]');
    expect(text).toContain('[REDACTED:github-token]');
    expect(text).toContain('[REDACTED:private-key]');
    expect(text).toContain('export function connect()');
    expect(report.redactions.files).toEqual(['src/connect.ts']);
    expect(report.redactions.count).toBe(3);

    // Same number of lines as the original, so citations still point at real lines.
    const chunks = store.chunksForSource('src/connect.ts');
    expect(Number(chunks[chunks.length - 1].metadata.endLine)).toBe(source.split('\n').length);
  });

  it('never indexes .env files, keys or credentials, even when they are tracked', async () => {
    const p = project({
      git: true,
      files: {
        '.env': `AWS_SECRET=${AWS_KEY}\n`,
        '.env.local': 'TOKEN=abc\n',
        '.env.example': 'TOKEN=changeme\n',
        'deploy/server.pem': pem,
        'home/.ssh/id_rsa': pem,
        'config/credentials.json': '{"password":"hunter2hunter2hunter2"}',
        'src/app.ts': 'export const app = 1;\n',
      },
    });
    p.git('add', '-A', '-f');
    const store = new VectorStore();
    const report = await syncWorkspace({ root: p.root, store, secrets: 'builtin' });

    expect(report.sensitiveSkipped.sort()).toEqual(['.env', '.env.local', 'config/credentials.json', 'deploy/server.pem', 'home/.ssh/id_rsa']);
    expect(sourcesOf(store)).toEqual(['.env.example', 'src/app.ts']);
    expect(allText(store)).not.toContain(AWS_KEY);
  });

  it('removes a file from the index when it turns into a sensitive file name', async () => {
    const p = project({ git: true, files: { 'notes.txt': 'plain notes\n' } });
    const store = new VectorStore();
    await syncWorkspace({ root: p.root, store });
    expect(store.hasSource('notes.txt')).toBe(true);
    p.remove('notes.txt');
    p.write('.env', 'A=1\n');
    const report = await syncWorkspace({ root: p.root, store });
    expect(report.deleted).toEqual(['notes.txt']);
    expect(store.hasSource('notes.txt')).toBe(false);
    expect(store.hasSource('.env')).toBe(false);
  });

  it('applies Gitleaks findings and keeps them redacted when a new session reloads from disk state', async () => {
    const secret = 'zq9Xv-corp-internal-7731aa90bb';
    const scanner: ExternalSecretScanner = {
      name: 'fake-gitleaks',
      isAvailable: async () => true,
      scan: async (files) => new Map(files.filter((f) => f.content.includes(secret)).map((f) => [f.path, [{ rule: 'corp-token', secret, line: 1 }]])),
    };
    const p = project({ git: true, files: { 'src/client.ts': `const t = "${secret}";\nexport const client = t;\n` } });

    const first = new VectorStore();
    const report = await syncWorkspace({ root: p.root, store: first, scanner });
    expect(report.scanners).toEqual(['builtin', 'fake-gitleaks']);
    expect(allText(first)).not.toContain(secret);
    expect(allText(first)).toContain('[REDACTED:corp-token]');

    // New session, no scanner at all: the redaction comes back from the saved line map.
    const second = new VectorStore();
    const reload = await syncWorkspace({ root: p.root, store: second, secrets: 'builtin' });
    expect(reload.counts.hydrated).toBe(1);
    expect(allText(second)).not.toContain(secret);
    expect(allText(second)).toContain('[REDACTED:corp-token]');
    expect(readFileSync(join(p.root, '.context-guardian/workspace-manifest.json'), 'utf8')).not.toContain(secret);
  });

  it('falls back to the built-in rules when the external scanner throws', async () => {
    const scanner: ExternalSecretScanner = {
      name: 'broken',
      isAvailable: async () => true,
      scan: async () => { throw new Error('boom'); },
    };
    const p = project({ git: true, files: { 'a.ts': `const k = "${AWS_KEY}";\n` } });
    const store = new VectorStore();
    const report = await syncWorkspace({ root: p.root, store, scanner });
    expect(allText(store)).not.toContain(AWS_KEY);
    expect(report.warnings.join(' ')).toContain('broken scan failed');
  });
});

describe('syncWorkspace: new sessions and embeddings', () => {
  it('loads an unchanged workspace into an empty store from saved state', async () => {
    const p = project({ git: true, files: { 'a.ts': sampleModule('a', 5), 'b.ts': sampleModule('b', 5) } });
    const first = new VectorStore();
    await syncWorkspace({ root: p.root, store: first });

    const second = new VectorStore();
    const report = await syncWorkspace({ root: p.root, store: second });
    expect(report.firstSync).toBe(false);
    expect(report.counts.hydrated).toBe(2);
    expect(report.added).toEqual([]);
    expect(second.size).toBe(first.size);
    expect(second.bm25Search('aStep3', 3)[0]).toBeDefined();
  });

  it('with hydrate off, leaves the store empty but still tracks changes', async () => {
    const p = project({ git: true, files: { 'a.ts': sampleModule('a', 3) } });
    await syncWorkspace({ root: p.root, store: new VectorStore() });
    p.write('b.ts', 'export const b = 2;\n');
    const store = new VectorStore();
    const report = await syncWorkspace({ root: p.root, store, hydrate: false });
    expect(report.added).toEqual(['b.ts']);
    expect(report.counts.notLoaded).toBe(1);
    expect(sourcesOf(store)).toEqual(['b.ts']);
  });

  it('recovers from a corrupt manifest by rebuilding', async () => {
    const p = project({ git: true, files: { 'a.ts': 'export const a = 1;\n' } });
    await syncWorkspace({ root: p.root, store: new VectorStore() });
    writeFileSync(join(p.root, '.context-guardian/workspace-manifest.json'), '{not json');
    const store = new VectorStore();
    const report = await syncWorkspace({ root: p.root, store });
    expect(report.firstSync).toBe(true);
    expect(report.warnings.join(' ')).toContain('unreadable');
    expect(store.hasSource('a.ts')).toBe(true);
  });

  it('keeps the cache folder out of git status and out of the index', async () => {
    const p = project({ git: true, files: { 'a.ts': 'export const a = 1;\n' } });
    await syncWorkspace({ root: p.root, store: new VectorStore() });
    expect(readFileSync(join(p.root, '.context-guardian/.gitignore'), 'utf8')).toBe('*\n');
    expect(p.git('status', '--porcelain')).not.toContain('.context-guardian');
    const store = new VectorStore();
    await syncWorkspace({ root: p.root, store });
    expect(sourcesOf(store).some((s) => s.startsWith('.context-guardian'))).toBe(false);
  });

  it('embeds only new chunks and reuses saved vectors in a fresh session', async () => {
    let calls = 0;
    let embeddedTexts = 0;
    const embedder: Embedder = {
      name: 'fake-embedder',
      embedQueries: async (texts) => texts.map(() => [1, 0, 0]),
      embedDocuments: async (texts) => {
        calls++;
        embeddedTexts += texts.length;
        return texts.map((text) => [text.length % 7, 1, 2]);
      },
    };
    const p = project({ git: true, files: { 'a.ts': sampleModule('a', 6), 'b.ts': sampleModule('b', 6) } });

    const first = new VectorStore();
    const r1 = await syncWorkspace({ root: p.root, store: first, embedder });
    expect(r1.embedded).toBe(first.size);
    expect(existsSync(join(p.root, '.context-guardian/workspace-embeddings.json'))).toBe(true);

    const baseline = embeddedTexts;
    const second = new VectorStore();
    const r2 = await syncWorkspace({ root: p.root, store: second, embedder });
    expect(r2.counts.hydrated).toBe(2);
    expect(r2.embedded).toBe(0);
    expect(embeddedTexts).toBe(baseline);
    expect(second.denseSearch([1, 1, 2], 3).length).toBeGreaterThan(0);

    p.write('a.ts', `${sampleModule('a', 6)}\nexport const extra = 1;\n`);
    const r3 = await syncWorkspace({ root: p.root, store: second, embedder });
    expect(r3.modified).toEqual(['a.ts']);
    expect(r3.embedded).toBeGreaterThan(0);
    expect(r3.embedded).toBeLessThan(second.size);
    expect(calls).toBeGreaterThan(1);
  });

  it('survives an embedder that fails and reports it', async () => {
    const embedder: Embedder = {
      name: 'down',
      embedQueries: async () => { throw new Error('offline'); },
      embedDocuments: async () => { throw new Error('offline'); },
    };
    const p = project({ git: true, files: { 'a.ts': 'export const a = 1;\n' } });
    const store = new VectorStore();
    const report = await syncWorkspace({ root: p.root, store, embedder });
    expect(report.embedded).toBe(0);
    expect(report.warnings.join(' ')).toContain('BM25 only');
    expect(store.bm25Search('const', 3).length).toBeGreaterThan(0);
  });
});

describe('syncWorkspace: errors and reporting', () => {
  it('rejects a path that is not a directory', async () => {
    await expect(syncWorkspace({ root: '/definitely/not/here', store: new VectorStore() })).rejects.toThrow('not a directory');
  });

  it('describes a sync in plain text', async () => {
    const p = project({ git: true, files: { 'a.ts': `const k = "${AWS_KEY}";\n`, '.env': 'A=1\n' } });
    const text = describeSync(await syncWorkspace({ root: p.root, store: new VectorStore(), secrets: 'builtin' }));
    expect(text).toContain('added 1');
    expect(text).toContain('1 redacted in 1 files');
    expect(text).toContain('1 sensitive files skipped');
    expect(text).not.toContain(AWS_KEY);
  });

  it('isolates two workspaces synced on the same VectorStore', async () => {
    const repoA = project({ git: true, files: { 'src/index.ts': 'export const repoName = "ALPHA_REPO_ONLY";\n' } });
    const repoB = project({ git: true, files: { 'src/index.ts': 'export const repoName = "BETA_REPO_ONLY";\n' } });
    const store = new VectorStore();

    await syncWorkspace({ root: repoA.root, store, secrets: 'builtin' });
    expect(allText(store)).toContain('ALPHA_REPO_ONLY');

    const repB = await syncWorkspace({ root: repoB.root, store, secrets: 'builtin' });
    expect(repB.added).toEqual(['src/index.ts']);
    expect(allText(store)).toContain('BETA_REPO_ONLY');
    expect(allText(store)).not.toContain('ALPHA_REPO_ONLY');
  });

  it('skips expanded sensitive filenames and redacts unquoted env/yaml/docker secrets', async () => {
    const p = project({
      git: false,
      files: {
        '.envrc': 'export DB_PASSWORD=superSecretValue99\n',
        'prod.env': 'SECRET=123\n',
        'config/production.env': 'SECRET=456\n',
        '.kube/config': 'apiVersion: v1\n',
        '.docker/config.json': '{"auths":{"x":{"auth":"dXNlcjpwYXNzMTIzNDU2Nzg="}}}\n',
        'terraform.tfvars': 'db_pass = "secret"\n',
        'gcp-key.json': '{"private_key":"abc"}\n',
        'firebase-adminsdk-123.json': '{"private_key":"abc"}\n',
        'application_default_credentials.json': '{"client_secret":"abc"}\n',
        'id_rsa.bak': 'key\n',
        '.zsh_history': 'export FOO=bar\n',
        'src/deploy.sh': [
          'export AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
          'POSTGRES_PASSWORD: hunter2SecretPass99',
          'TWILIO_AUTH_TOKEN=3f9a8b7c6d5e4f3a2b1c0d9e',
          '{"auth": "dXNlcjpwYXNzMTIzNDU2Nzg="}',
        ].join('\n'),
      },
    });
    const store = new VectorStore();
    const report = await syncWorkspace({ root: p.root, store, git: false, secrets: 'builtin' });
    expect(sourcesOf(store)).toEqual(['src/deploy.sh']);
    expect(report.counts.skippedSensitive).toBe(11);
    const indexed = allText(store);
    expect(indexed).not.toContain('wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY');
    expect(indexed).not.toContain('hunter2SecretPass99');
    expect(indexed).not.toContain('3f9a8b7c6d5e4f3a2b1c0d9e');
    expect(indexed).not.toContain('dXNlcjpwYXNzMTIzNDU2Nzg=');
  });

  it('refuses to sync filesystem root or home directory', async () => {
    const store = new VectorStore();
    await expect(syncWorkspace({ root: '/', store })).rejects.toThrow('filesystem root');
    await expect(syncWorkspace({ root: homedir(), store })).rejects.toThrow('home directory');
  });
});
