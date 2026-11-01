import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import process from 'node:process';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { createRequire } from 'node:module';
import type { PackProvider, PackRequest, PackResult } from './types.js';

const execFileAsync = promisify(execFile);
const require = createRequire(import.meta.url);

interface RepomixJsonOutput {
  fileSummary?: Record<string, string> | string;
  directoryStructure?: string;
  files?: Record<string, string>;
}

interface ExecResult {
  stdout: string;
  stderr: string;
}

interface RepomixProviderDeps {
  exec?: (bin: string, args: string[], options: { cwd: string; timeout: number; maxBuffer: number }) => Promise<ExecResult>;
}

export function createRepomixPackProvider(deps: RepomixProviderDeps = {}): PackProvider {
  const exec = deps.exec || defaultExec;

  return {
    name: 'repomix',
    async isAvailable() {
      return resolveRepomixBin() !== null;
    },
    async packRepository(request: PackRequest): Promise<PackResult> {
      validatePackRequest(request);

      const bin = resolveRepomixBin();
      if (!bin) {
        throw new Error('Repomix is not available. Install the bundled dependency or add repomix to the runtime environment.');
      }

      const cwd = resolve(request.cwd || process.cwd());
      const tempDir = await mkdtemp(resolve(tmpdir(), 'context-guardian-repomix-'));
      const configPath = resolve(tempDir, 'repomix.config.json');
      const outputPath = resolve(tempDir, 'repomix-output.json');

      await writeFile(configPath, '{}\n', 'utf8');

      try {
        const args = buildRepomixArgs(request, outputPath, configPath, cwd);
        const result = await exec(process.execPath, [bin, ...args], {
          cwd,
          timeout: 300_000,
          maxBuffer: 1024 * 1024 * 32,
        });

        const raw = await readFile(outputPath, 'utf8');
        return parseRepomixOutput(raw, sanitizeConsoleOutput([result.stdout, result.stderr].filter(Boolean).join('\n')), request, cwd);
      } catch (err) {
        const error = err as { stdout?: string; stderr?: string; message?: string };
        const output = sanitizeConsoleOutput([error.stdout || '', error.stderr || '', error.message || ''].filter(Boolean).join('\n'));
        throw new Error(`Repomix import failed.\n${output || 'No additional output.'}`);
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    },
  };
}

export function buildRepomixArgs(
  request: PackRequest,
  outputPath: string,
  configPath: string,
  cwd: string,
): string[] {
  const args = ['--config', configPath, '--style', 'json', '-o', outputPath];

  if (request.remote) {
    args.push('--remote', request.remote);
    if (request.remoteBranch) args.push('--remote-branch', request.remoteBranch);
  } else {
    args.push(resolve(cwd, request.path || '.'));
  }

  if (request.include && request.include.length > 0) {
    args.push('--include', request.include.join(','));
  }
  if (request.ignore && request.ignore.length > 0) {
    args.push('--ignore', request.ignore.join(','));
  }
  if (request.compress) args.push('--compress');
  if (request.includeDiffs) args.push('--include-diffs');
  if (request.includeLogs) args.push('--include-logs');
  if (request.includeLogsCount && request.includeLogsCount > 0) {
    args.push('--include-logs-count', String(Math.max(1, Math.floor(request.includeLogsCount))));
  }
  if (request.removeComments) args.push('--remove-comments');
  if (request.removeEmptyLines) args.push('--remove-empty-lines');
  if (request.disableSecurityCheck) args.push('--no-security-check');

  return args;
}

export function parseRepomixOutput(
  rawJson: string,
  consoleOutput: string,
  request: PackRequest,
  cwd: string,
): PackResult {
  const parsed = JSON.parse(rawJson) as RepomixJsonOutput;
  const files = parsed.files || {};
  const rootLabel = deriveRootLabel(request, cwd);
  const prefixedFiles = Object.entries(files).map(([path, content]) => ({
    path: prefixPath(normalizePath(path), rootLabel),
    content,
  }));

  const diagnostics = consoleOutput
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  return {
    provider: 'repomix',
    target: request.remote || resolve(cwd, request.path || '.'),
    rootLabel,
    files: prefixedFiles,
    fileSummary: formatFileSummary(parsed.fileSummary),
    directoryStructure: String(parsed.directoryStructure || '').trim(),
    diagnostics,
    securitySummary: parseSecuritySummary(diagnostics),
    totalFiles: prefixedFiles.length,
    totalCharacters: prefixedFiles.reduce((sum, file) => sum + file.content.length, 0),
    totalTokens: parseNumericMetric(diagnostics, /Total Tokens:\s*([\d,]+)/i),
  };
}

function validatePackRequest(request: PackRequest) {
  if (request.path && request.remote) {
    throw new Error('Provide either "path" or "remote", not both.');
  }
}

function resolveRepomixBin(): string | null {
  try {
    const entry = require.resolve('repomix');
    return resolve(dirname(entry), '../bin/repomix.cjs');
  } catch {
    return null;
  }
}

function prefixPath(path: string, rootLabel: string): string {
  return rootLabel ? `${rootLabel}/${path}` : path;
}

function deriveRootLabel(request: PackRequest, cwd: string): string {
  if (request.remote) return deriveRemoteLabel(request.remote);

  const target = resolve(cwd, request.path || '.');
  if (target === cwd) return '';
  const name = basename(target);
  return name && name !== '.' ? name : '';
}

function deriveRemoteLabel(remote: string): string {
  const trimmed = remote.trim().replace(/\.git$/i, '');
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) return trimmed;
  try {
    const url = new URL(trimmed);
    return normalizePath(url.pathname).replace(/^\/+/, '') || 'remote-repo';
  } catch {
    return trimmed
      .replace(/^https?:\/\//i, '')
      .replace(/[^A-Za-z0-9/_.-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'remote-repo';
  }
}

function formatFileSummary(summary: RepomixJsonOutput['fileSummary']): string {
  if (!summary) return '';
  if (typeof summary === 'string') return summary.trim();
  return Object.entries(summary)
    .map(([key, value]) => `${key}: ${value}`)
    .join('\n')
    .trim();
}

function parseSecuritySummary(lines: string[]): string | undefined {
  const direct = lines.find((line) => /^Security:\s*/i.test(line));
  if (direct) return direct.replace(/^Security:\s*/i, '').trim();

  const suspicious = lines.find((line) => /suspicious files/i.test(line));
  if (suspicious) return suspicious.trim();
  return undefined;
}

function parseNumericMetric(lines: string[], pattern: RegExp): number | undefined {
  for (const line of lines) {
    const match = line.match(pattern);
    if (!match?.[1]) continue;
    const value = Number(match[1].replace(/,/g, ''));
    if (!Number.isNaN(value)) return value;
  }
  return undefined;
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, '/').replace(/^\.?\//, '');
}

function sanitizeConsoleOutput(text: string): string {
  return text
    .replace(/\u001B\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/\r/g, '\n')
    .replace(/\u0007/g, '')
    .trim();
}

async function defaultExec(
  bin: string,
  args: string[],
  options: { cwd: string; timeout: number; maxBuffer: number },
): Promise<ExecResult> {
  const result = await execFileAsync(bin, args, options);
  return {
    stdout: result.stdout,
    stderr: result.stderr,
  };
}
