import { describe, expect, it } from 'vitest';
import { Bm25Index } from '../src/retrieval/bm25.js';
import { VectorStore } from '../src/index/store.js';
import type { Chunk } from '../src/index/chunker.js';
import { chunkFile, findSymbols } from '../src/workspace/chunker.js';
import { readGitSnapshot, type GitRunner } from '../src/workspace/git.js';
import { IgnoreRules, IgnoreStack, isNoiseFile } from '../src/workspace/ignore.js';
import {
  createGitleaksFileScanner,
  isSensitiveFile,
  redactBuiltin,
  redactFindings,
} from '../src/workspace/secrets.js';
import { EmbeddingDiskCache, textKey } from '../src/workspace/embedding-cache.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { sampleModule } from './helpers/workspace.js';

describe('chunkFile', () => {
  it('cuts at function starts and keeps every line exactly once', () => {
    const source = sampleModule('pay', 14);
    const chunks = chunkFile('src/pay.ts', source);
    expect(chunks.length).toBeGreaterThan(2);

    const lines = source.split('\n');
    lines.pop();
    const rebuilt = chunks.flatMap((c) => c.text.split('\n'));
    expect(rebuilt).toEqual(lines);

    // Every chunk after the first begins on a doc comment or a declaration, not in the middle of a body.
    for (const chunk of chunks.slice(1)) {
      expect(chunk.text.split('\n')[0]).toMatch(/^(\/\*\*|export function)/);
    }
  });

  it('records symbols and line ranges in metadata', () => {
    const chunks = chunkFile('src/pay.ts', sampleModule('pay', 14));
    const first = chunks[0].metadata;
    expect(first.startLine).toBe('1');
    expect(Number(first.endLine)).toBeGreaterThan(1);
    expect(first.symbols).toContain('function payStep0@');
    expect(first.symbol).toBe('function payStep0');
    expect(chunks[0].id).toBe(`src/pay.ts:1-${first.endLine}`);
  });

  it('uses markdown headings as boundaries', () => {
    const doc = ['# Title', 'intro', '', ...Array.from({ length: 30 }, (_, i) => `line ${i} of the first section with some padding text to fill space`), '', '## Second', 'more', ''].join('\n');
    const chunks = chunkFile('docs/guide.md', doc);
    const last = chunks[chunks.length - 1];
    expect(last.text).toContain('## Second');
    expect(chunks.some((c) => c.metadata.symbol === 'heading Title')).toBe(true);
  });

  it('finds Python, Go and Rust declarations without a parser', () => {
    expect(findSymbols('a.py', ['class Foo:', '    def bar(self):', '        pass']).map((s) => s.name)).toEqual(['Foo', 'bar']);
    expect(findSymbols('a.go', ['func (s *Server) Start() error {', '}', 'type Config struct {', '}']).map((s) => s.name)).toEqual(['Start', 'Config']);
    expect(findSymbols('a.rs', ['pub async fn run() {}', 'struct Point;', 'impl Point {}']).map((s) => s.name)).toEqual(['run', 'Point', 'Point']);
  });

  it('reads declaration ranges from the parser for TypeScript, including methods', () => {
    const marks = findSymbols('a.ts', [
      'export class Repo {',
      '  find(id: string) {',
      '    return id;',
      '  }',
      '}',
      'export const load = async () => 1;',
      'function outer() {',
      '  const inner = () => 2;',
      '}',
    ]);
    expect(marks.map((m) => `${m.kind}:${m.name}@${m.line}-${m.endLine}`)).toEqual([
      'class:Repo@1-5',
      'method:find@2-4',
      'function:load@6-6',
      'function:outer@7-9',
    ]);
  });

  it('handles empty files, CRLF and a single huge line', () => {
    expect(chunkFile('empty.ts', '')).toEqual([]);
    expect(chunkFile('crlf.ts', 'const a = 1;\r\nconst b = 2;\r\n')[0].text).toBe('const a = 1;\nconst b = 2;');
    const huge = chunkFile('min.js', `var x="${'a'.repeat(9000)}";`);
    expect(huge).toHaveLength(1);
    expect(huge[0].text.length).toBeLessThan(3200);
  });

  it('labels files by type', () => {
    expect(chunkFile('a.ts', 'x')[0].label).toBe('code');
    expect(chunkFile('a.md', 'x')[0].label).toBe('documentation');
    expect(chunkFile('a.json', '{}')[0].label).toBe('config');
  });
});

describe('IgnoreRules', () => {
  const rules = (text: string, base = '') => {
    const stack = new IgnoreStack();
    stack.push(IgnoreRules.parse(text, base));
    return stack;
  };

  it('handles globs, anchors, directory rules and negation', () => {
    const s = rules('*.log\n/build\ndocs/*.tmp\ncache/\n**/gen/**\n!keep.log\n# comment\n');
    expect(s.isIgnored('a.log', false)).toBe(true);
    expect(s.isIgnored('x/y/a.log', false)).toBe(true);
    expect(s.isIgnored('keep.log', false)).toBe(false);
    expect(s.isIgnored('build', true)).toBe(true);
    expect(s.isIgnored('src/build', true)).toBe(false);
    expect(s.isIgnored('docs/a.tmp', false)).toBe(true);
    expect(s.isIgnored('docs/deep/a.tmp', false)).toBe(false);
    expect(s.isIgnored('cache', true)).toBe(true);
    expect(s.isIgnored('cache', false)).toBe(false);
    expect(s.isIgnored('a/gen/b.ts', false)).toBe(true);
    expect(s.isIgnored('src/a.ts', false)).toBe(false);
  });

  it('scopes a nested .gitignore to its own folder', () => {
    const s = rules('*.gen.ts\n', 'pkg');
    expect(s.isIgnored('pkg/a.gen.ts', false)).toBe(true);
    expect(s.isIgnored('other/a.gen.ts', false)).toBe(false);
  });

  it('flags lockfiles, minified bundles and media as noise', () => {
    for (const p of ['package-lock.json', 'a/yarn.lock', 'x.min.js', 'logo.png', 'dist/a.js.map']) expect(isNoiseFile(p)).toBe(true);
    for (const p of ['src/a.ts', 'README.md', 'config.json']) expect(isNoiseFile(p)).toBe(false);
  });
});

describe('readGitSnapshot', () => {
  it('parses status entries, renames and the diff since the last sync', async () => {
    const calls: string[][] = [];
    const run: GitRunner = async (args) => {
      calls.push(args);
      switch (args[0]) {
        case 'rev-parse':
          if (args[1] === '--is-inside-work-tree') return 'true\napp/\n';
          if (args.includes('--abbrev-ref')) return 'main\n';
          return 'newhead\n';
        case 'ls-files': return 'a.ts\0b.ts\0a.ts\0';
        case 'status': return ' M app/a.ts\0R  app/new.ts\0app/old.ts\0?? app/u.ts\0 D app/gone.ts\0 M elsewhere/x.ts\0';
        case 'diff': return 'M\0changed.ts\0D\0removed.ts\0';
        default: return '';
      }
    };
    const snap = await readGitSnapshot('/repo/app', 'oldhead', run);
    expect(snap?.head).toBe('newhead');
    expect(snap?.branch).toBe('main');
    expect(snap?.files).toEqual(['a.ts', 'b.ts']);
    expect([...snap!.dirty].sort()).toEqual(['a.ts', 'gone.ts', 'new.ts', 'old.ts', 'u.ts']);
    expect([...snap!.movedSinceLastSync].sort()).toEqual(['changed.ts', 'removed.ts']);
    expect(calls.some((c) => c[0] === 'diff' && c.includes('oldhead') && c.includes('newhead'))).toBe(true);
  });

  it('returns undefined outside a work tree', async () => {
    const run: GitRunner = async () => { throw new Error('not a git repository'); };
    expect(await readGitSnapshot('/tmp/x', undefined, run)).toBeUndefined();
  });

  it('works against a real repository', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cg-git-'));
    try {
      execFileSync('git', ['init', '-q'], { cwd: dir });
      execFileSync('sh', ['-c', 'echo a > a.txt && echo b > ignored.log && echo "*.log" > .gitignore'], { cwd: dir });
      const snap = await readGitSnapshot(dir);
      expect(snap?.files.sort()).toEqual(['.gitignore', 'a.txt']);
      expect(snap?.head).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('secret redaction', () => {
  it('redacts common credential formats and names the rule', () => {
    const input = [
      `aws = "${'AKIA' + 'IOSFODNN7EXAMPLE'}"`,
      `gh = "ghp_${'x1Y2z3'.repeat(7)}"`,
      `slack = "${'xoxb' + '-123456789012-abcdefghijkl'}"`,
      `stripe = "${'sk_' + 'live_abcdefghijklmnop1234'}"`,
      `google = "${'AIza' + 'SyA-1234567890abcdefghijklmnopqrstu'}"`,
      'db = "postgres://admin:s3cretPassw0rd@db.internal:5432/app"',
      'jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1r"',
      'const api_key = "q7Hf29dKs83LmzP41xWc09aBvN"',
    ].join('\n');
    const out = redactBuiltin(input);
    const rules = out.redactions.map((r) => r.rule);
    expect(rules).toEqual(expect.arrayContaining(['aws-access-key', 'github-token', 'slack-token', 'stripe-key', 'google-api-key', 'url-credentials', 'jwt', 'generic-secret-assignment']));
    for (const secret of ['AKIA' + 'IOSFODNN7EXAMPLE', 'xoxb' + '-123456789012', 'sk_' + 'live_abcdefghijklmnop1234', 'AIza' + 'SyA-1234567890', 's3cretPassw0rd', 'eyJhbGciOiJIUzI1NiJ9', 'q7Hf29dKs83LmzP41xWc09aBvN']) {
      expect(out.content).not.toContain(secret);
    }
    expect(out.content.split('\n')).toHaveLength(input.split('\n').length);
    expect(out.redactions.map((r) => r.line)).toContain(6);
  });

  it('leaves ordinary code and obvious placeholders alone', () => {
    const input = [
      'const token = tokenizer.next();',
      'const password = process.env.DB_PASSWORD;',
      'api_key = "your_api_key_goes_here_please"',
      'const secret = "aaaaaaaaaaaaaaaaaaaaaaaa"',
      'url = "https://user:${PASSWORD}@example.com/x"',
      'export function getAuthToken(): string { return cache.get("auth"); }',
    ].join('\n');
    const out = redactBuiltin(input);
    expect(out.redactions).toEqual([]);
    expect(out.content).toBe(input);
  });

  it('blanks every line of a private key block but keeps the line count', () => {
    const input = ['before', '-----BEGIN PRIVATE KEY-----', 'AAAA', 'BBBB', '-----END PRIVATE KEY-----', 'after'].join('\n');
    const out = redactBuiltin(input);
    expect(out.content).toBe(['before', '[REDACTED:private-key]', '[REDACTED]', '[REDACTED]', '[REDACTED]', 'after'].join('\n'));
    expect(out.redactions).toEqual([{ rule: 'private-key', line: 2 }]);
  });

  it('applies scanner findings by literal value and ignores too-short ones', () => {
    const out = redactFindings('a = "internal-9981-token"\nb = internal-9981-token\nc = "ab"', [
      { rule: 'corp', secret: 'internal-9981-token', line: 1 },
      { rule: 'short', secret: 'ab' },
      { rule: 'missing', secret: 'not-in-file-at-all' },
    ]);
    expect(out.content).toBe('a = "[REDACTED:corp]"\nb = [REDACTED:corp]\nc = "ab"');
    expect(out.redactions).toEqual([{ rule: 'corp', line: 1 }]);
  });

  it('recognizes sensitive file names', () => {
    for (const p of ['.env', 'apps/web/.env.production', 'server.pem', 'a/b/id_rsa', '.npmrc', 'terraform.tfstate', 'config/secrets.yaml', 'svc/service-account-prod.json', '.aws/credentials']) {
      expect(isSensitiveFile(p), p).toBe(true);
    }
    for (const p of ['.env.example', '.env.sample', 'src/env.ts', 'keys.md', 'src/secrets-manager.ts', 'README.md']) {
      expect(isSensitiveFile(p), p).toBe(false);
    }
  });
});

describe('Gitleaks file scanner', () => {
  it('copies files to a temp dir, runs one scan and maps findings back to paths', async () => {
    const seen: string[][] = [];
    const scanner = createGitleaksFileScanner({
      exec: async (_bin, args) => {
        seen.push(args);
        if (args[0] === 'dir') {
          const reportPath = args[args.indexOf('--report-path') + 1];
          const { writeFileSync } = await import('node:fs');
          const source = args[1];
          writeFileSync(reportPath, JSON.stringify([{ RuleID: 'stripe-access-token', Secret: 'sk_live_zzzz', StartLine: 3, File: `${source}/src/pay.ts` }]));
        }
        return { stdout: '', stderr: '' };
      },
    });
    const found = await scanner.scan([{ path: 'src/pay.ts', content: 'x' }, { path: 'a.ts', content: 'y' }]);
    expect(found.get('src/pay.ts')).toEqual([{ rule: 'stripe-access-token', secret: 'sk_live_zzzz', line: 3 }]);
    expect(found.has('a.ts')).toBe(false);
    expect(seen.filter((a) => a[0] === 'dir')).toHaveLength(1);
  });

  it('retries with the older detect command when dir is unknown', async () => {
    const commands: string[] = [];
    const scanner = createGitleaksFileScanner({
      exec: async (_bin, args) => {
        commands.push(args[0]);
        if (args[0] === 'dir') throw new Error('unknown command "dir"');
        return { stdout: '', stderr: '' };
      },
    });
    const found = await scanner.scan([{ path: 'a.ts', content: 'x' }]);
    expect(commands).toEqual(['dir', 'detect']);
    expect(found.size).toBe(0);
  });

  it('reports availability once and treats a missing binary as unavailable', async () => {
    let calls = 0;
    const scanner = createGitleaksFileScanner({ exec: async () => { calls++; throw new Error('ENOENT'); } });
    expect(await scanner.isAvailable()).toBe(false);
    expect(await scanner.isAvailable()).toBe(false);
    expect(calls).toBe(1);
  });
});

describe('EmbeddingDiskCache', () => {
  it('round-trips Float32 vectors and ignores a cache from another embedder', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cg-emb-'));
    try {
      const path = join(dir, 'e.json');
      const cache = new EmbeddingDiskCache(path, 'model-a');
      cache.set(textKey('hello'), [0.5, -0.25, 1]);
      cache.set('empty', []);
      await cache.save();

      const again = new EmbeddingDiskCache(path, 'model-a');
      await again.load();
      expect(again.get(textKey('hello'))).toEqual([0.5, -0.25, 1]);
      expect(again.size).toBe(1);

      const other = new EmbeddingDiskCache(path, 'model-b');
      await other.load();
      expect(other.size).toBe(0);

      again.delete([textKey('hello')]);
      expect(again.size).toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

function chunk(source: string, text: string, extra: Record<string, string> = {}): Chunk {
  return { id: `${source}:${text.length}`, text, label: 'code', startOffset: 0, endOffset: text.length, metadata: { source, ...extra } };
}

describe('Bm25Index.remove and VectorStore.removeSource', () => {
  it('forgets removed documents without disturbing the others', () => {
    const index = new Bm25Index();
    const a = index.add('alpha beta');
    const b = index.add('beta gamma');
    const c = index.add('gamma delta');
    expect(index.remove(b)).toBe(true);
    expect(index.remove(b)).toBe(false);
    expect(index.size).toBe(2);
    expect(index.slots).toBe(3);
    expect(index.search('beta').map((h) => h.doc)).toEqual([a]);
    expect(index.search('gamma').map((h) => h.doc)).toEqual([c]);
  });

  it('removes a source from search, counts and dense results', () => {
    const store = new VectorStore();
    store.add(chunk('a.ts', 'alpha feature'), [1, 0]);
    store.add(chunk('a.ts', 'alpha second'), [0.9, 0.1]);
    store.add(chunk('b.ts', 'beta feature'), [0, 1]);
    store.addSummary('a.ts', 'summary of alpha', [1, 0]);
    expect(store.size).toBe(3);

    expect(store.removeSource('a.ts')).toBe(2);
    expect(store.size).toBe(1);
    expect(store.hasSource('a.ts')).toBe(false);
    expect(store.sources()).toEqual(['b.ts']);
    expect(store.bm25Search('alpha', 5)).toEqual([]);
    expect(store.denseSearch([1, 0], 5)).toEqual([]);
    expect(store.getSummaries()).toEqual([]);
    expect(store.getAllChunks().map((c) => c.metadata.source)).toEqual(['b.ts']);
    expect(store.searchByKeyword('feature', 5).map((h) => h.chunk.metadata.source)).toEqual(['b.ts']);
    expect(store.removeSource('a.ts')).toBe(0);
  });

  it('compacts after many removals and keeps search correct', () => {
    const store = new VectorStore();
    for (let i = 0; i < 700; i++) store.add(chunk(`f${i}.ts`, `unique${i} common token`), []);
    store.add(chunk('keep.ts', 'survivor marker common'), []);
    for (let i = 0; i < 700; i++) store.removeSource(`f${i}.ts`);
    expect(store.size).toBe(1);
    expect(store.bm25Search('survivor', 3)).toHaveLength(1);
    const hit = store.bm25Search('common', 3)[0];
    expect(store.entryAt(hit.index)?.chunk.metadata.source).toBe('keep.ts');
    store.add(chunk('new.ts', 'fresh content common'), []);
    expect(store.bm25Search('fresh', 3)).toHaveLength(1);
  });
});
