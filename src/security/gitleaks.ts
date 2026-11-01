import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, resolve } from 'node:path';
import process from 'node:process';
import { promisify } from 'node:util';
import type {
  SecurityFinding,
  SecurityProvider,
  SecurityScanRequest,
  SecurityScanResult,
} from './types.js';

const execFileAsync = promisify(execFile);

interface GitleaksReportFinding {
  Description?: string;
  StartLine?: number;
  EndLine?: number;
  File?: string;
  Commit?: string;
  RuleID?: string;
  Tags?: string[];
  Fingerprint?: string;
}

interface ExecResult {
  stdout: string;
  stderr: string;
}

interface GitleaksProviderDeps {
  exec?: (bin: string, args: string[], options: { cwd: string; timeout: number; maxBuffer: number }) => Promise<ExecResult>;
  readText?: (path: string) => Promise<string>;
  makeTempDir?: () => Promise<string>;
  cleanup?: (path: string) => Promise<void>;
}

export function createGitleaksSecurityProvider(deps: GitleaksProviderDeps = {}): SecurityProvider {
  const exec = deps.exec || defaultExec;
  const readText = deps.readText || defaultReadText;
  const makeTempDir = deps.makeTempDir || defaultMakeTempDir;
  const cleanup = deps.cleanup || defaultCleanup;

  return {
    name: 'gitleaks',
    async isAvailable() {
      try {
        await exec('gitleaks', ['version'], {
          cwd: process.cwd(),
          timeout: 5_000,
          maxBuffer: 1024 * 1024,
        });
        return true;
      } catch {
        return false;
      }
    },
    async scanRepository(request: SecurityScanRequest): Promise<SecurityScanResult> {
      if (request.remote) {
        return {
          provider: 'gitleaks',
          status: 'skipped',
          summary: 'Advisory secret scan skipped for remote imports because no local checkout is available.',
          diagnostics: [],
          findings: [],
        };
      }

      const cwd = resolve(request.cwd || process.cwd());
      const sourcePath = resolve(cwd, request.path || '.');
      const tempDir = await makeTempDir();
      const reportPath = resolve(tempDir, 'gitleaks-report.json');

      let diagnostics: string[] = [];
      let findingsExitCode = false;

      try {
        try {
          const result = await exec('gitleaks', buildGitleaksArgs(sourcePath, reportPath), {
            cwd,
            timeout: 300_000,
            maxBuffer: 1024 * 1024 * 32,
          });
          diagnostics = collectDiagnostics(result);
        } catch (err) {
          const error = err as { code?: number; stdout?: string; stderr?: string; message?: string };
          diagnostics = collectDiagnostics(error);
          if (error.code !== 1) {
            throw new Error(diagnostics[0] || 'Gitleaks execution failed.');
          }
          findingsExitCode = true;
        }

        const rawReport = await readText(reportPath);
        const findings = parseGitleaksReport(rawReport, {
          sourcePath,
          rootLabel: request.rootLabel,
        });

        if (findingsExitCode && findings.length === 0) {
          throw new Error('Gitleaks reported findings but the JSON report was empty.');
        }

        return {
          provider: 'gitleaks',
          status: findings.length > 0 ? 'findings' : 'clean',
          summary: findings.length > 0
            ? formatFindingsSummary(findings)
            : 'Gitleaks found no potential secrets in the working tree.',
          diagnostics,
          findings,
        };
      } finally {
        await cleanup(tempDir);
      }
    },
  };
}

export function buildGitleaksArgs(sourcePath: string, reportPath: string): string[] {
  return [
    'detect',
    '--source',
    sourcePath,
    '--no-git',
    '--redact',
    '--report-format',
    'json',
    '--report-path',
    reportPath,
  ];
}

export function parseGitleaksReport(
  rawJson: string,
  options: { sourcePath: string; rootLabel?: string },
): SecurityFinding[] {
  const parsed = JSON.parse(rawJson) as GitleaksReportFinding[];
  if (!Array.isArray(parsed)) return [];

  return parsed
    .map((finding) => {
      const relativePath = relativizeFindingPath(finding.File, options.sourcePath);
      const file = prefixPath(relativePath, options.rootLabel);

      return {
        description: stringValue(finding.Description) || stringValue(finding.RuleID) || 'Potential secret',
        ruleId: stringValue(finding.RuleID),
        file,
        startLine: finiteNumber(finding.StartLine),
        endLine: finiteNumber(finding.EndLine),
        commit: stringValue(finding.Commit),
        fingerprint: stringValue(finding.Fingerprint),
        tags: Array.isArray(finding.Tags) ? finding.Tags.map(String).filter(Boolean) : undefined,
      } satisfies SecurityFinding;
    })
    .filter((finding) => Boolean(finding.file || finding.ruleId || finding.description));
}

function formatFindingsSummary(findings: SecurityFinding[]): string {
  const fileCount = new Set(findings.map((finding) => finding.file).filter(Boolean)).size;
  const findingLabel = findings.length === 1 ? 'secret' : 'secrets';
  const fileLabel = fileCount === 1 ? 'file' : 'files';
  return `Gitleaks found ${findings.length} potential ${findingLabel} across ${fileCount} ${fileLabel}.`;
}

function relativizeFindingPath(file: string | undefined, sourcePath: string): string | undefined {
  const raw = stringValue(file);
  if (!raw) return undefined;

  const normalizedSource = normalizePath(sourcePath);
  const normalizedFile = normalizePath(raw);
  if (!isAbsolute(raw)) return stripLeadingDots(normalizedFile);

  if (normalizedFile === normalizedSource) return '';
  if (normalizedFile.startsWith(`${normalizedSource}/`)) {
    return normalizedFile.slice(normalizedSource.length + 1);
  }
  return basenamePath(normalizedFile);
}

function prefixPath(path: string | undefined, rootLabel: string | undefined): string | undefined {
  if (!path) return rootLabel || undefined;
  if (!rootLabel) return path;
  return path.startsWith(`${rootLabel}/`) || path === rootLabel ? path : `${rootLabel}/${path}`;
}

function basenamePath(path: string): string {
  const segments = path.split('/').filter(Boolean);
  return segments[segments.length - 1] || path;
}

function stringValue(value: unknown): string | undefined {
  const text = String(value || '').trim();
  return text || undefined;
}

function finiteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function stripLeadingDots(path: string): string {
  return path.replace(/^\.?\//, '');
}

function normalizePath(path: string): string {
  return path.replace(/\\/g, '/');
}

function collectDiagnostics(result: { stdout?: string; stderr?: string; message?: string }): string[] {
  return sanitizeText([result.stdout || '', result.stderr || '', result.message || ''].filter(Boolean).join('\n'))
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function sanitizeText(text: string): string {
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

async function defaultReadText(path: string): Promise<string> {
  return readFile(path, 'utf8');
}

async function defaultMakeTempDir(): Promise<string> {
  return mkdtemp(resolve(tmpdir(), 'context-guardian-gitleaks-'));
}

async function defaultCleanup(path: string): Promise<void> {
  await rm(path, { recursive: true, force: true });
}
