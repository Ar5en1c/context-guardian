import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

export interface TempProject {
  root: string;
  write(path: string, content: string): void;
  remove(path: string): void;
  git(...args: string[]): string;
  cleanup(): void;
}

/** A throwaway project folder. `git: true` runs `git init` with a local identity. */
export function createProject(options: { git?: boolean; files?: Record<string, string> } = {}): TempProject {
  const root = mkdtempSync(join(tmpdir(), 'cg-test-'));
  const run = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: root, encoding: 'utf8' });
  if (options.git) run('init', '-q');
  const project: TempProject = {
    root,
    write(path, content) {
      const full = join(root, path);
      mkdirSync(dirname(full), { recursive: true });
      writeFileSync(full, content);
    },
    remove(path) {
      rmSync(join(root, path), { force: true });
    },
    git: run,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
  for (const [path, content] of Object.entries(options.files ?? {})) project.write(path, content);
  return project;
}

/** Sample source with real symbols, long enough to span several chunks. */
export function sampleModule(name: string, functions = 12): string {
  const parts: string[] = [`// ${name} module`, `import { helper } from './helper.js';`, ''];
  for (let i = 0; i < functions; i++) {
    parts.push(
      `/** ${name} step ${i}: validates the payload before step ${i + 1}. */`,
      `export function ${name}Step${i}(input: string): string {`,
      `  const trimmed = input.trim();`,
      `  if (trimmed.length === 0) {`,
      `    throw new Error('${name} step ${i} received an empty payload');`,
      `  }`,
      `  return helper(trimmed) + ':${name}:${i}';`,
      `}`,
      '',
    );
  }
  return parts.join('\n');
}
