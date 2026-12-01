import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export interface Redaction {
  rule: string;
  /** 1-based line of the secret in the original file. */
  line: number;
}

export interface SecretFinding {
  rule: string;
  /** The literal secret value, when the scanner reports it. */
  secret?: string;
  line?: number;
}

export interface FileToScan {
  path: string;
  content: string;
}

/** Extra scanner run on top of the built-in rules. Gitleaks is the shipped one. */
export interface ExternalSecretScanner {
  name: string;
  isAvailable(): Promise<boolean>;
  scan(files: FileToScan[]): Promise<Map<string, SecretFinding[]>>;
}

/** Files whose name alone says they hold credentials. They never enter the index. */
const SENSITIVE_NAME = [
  /(?:^|\/)\.env(?:\.(?!example$|sample$|template$|dist$|defaults?$)[^/]+)?$/i,
  /(?:^|\/)(?!example\.env$|sample\.env$|template\.env$)[^/]+\.env(?:\.(?!example$|sample$|template$|dist$|defaults?$)[^/]+)?$/i,
  /(?:^|\/)\.envrc$/i,
  /\.(?:pem|key|p12|pfx|jks|keystore|ppk|kdbx)$/i,
  /(?:^|\/)id_(?:rsa|dsa|ecdsa|ed25519)(?:\.[^/]+)?$/i,
  /(?:^|\/)\.(?:npmrc|pypirc|netrc|htpasswd|pgpass|git-credentials|dockercfg)$/i,
  /(?:^|\/)\.aws\/credentials$/i,
  /(?:^|\/)\.kube\/config$/i,
  /(?:^|\/)\.docker\/config\.json$/i,
  /(?:^|\/)\.(?:zsh|bash|fish|sh|psql|mysql|node_repl|python)_history$/i,
  /\.tfstate(?:\.backup)?$/i,
  /\.tfvars(?:\.json)?$/i,
  /(?:^|\/)(?:secrets?|credentials?)\.(?:json|ya?ml|toml|ini)$/i,
  /(?:^|\/)(?:service[-_]?account|(?:gcp|google)[-_]?key|firebase[-_]?adminsdk)[^/]*\.json$/i,
  /(?:^|\/)application_default_credentials\.json$/i,
  /(?:^|\/)kubeconfig$/i,
];

export function isSensitiveFile(path: string): boolean {
  return SENSITIVE_NAME.some((pattern) => pattern.test(path));
}

interface Rule {
  id: string;
  regex: RegExp;
  /** Capture group holding the secret. 0 replaces the whole match. */
  group: number;
  accept?: (secret: string) => boolean;
  multiline?: boolean;
}

const PLACEHOLDER = /^(?:x+|\*+|\.+|<[^>]*>|\$\{[^}]*\}|\$[A-Z0-9_]+|your[-_ ]|example|changeme|placeholder|dummy|sample|test|todo|null|undefined|true|false|string|number|boolean|void|any|unknown|never|object|process\.env)/i;

const RULES: Rule[] = [
  {
    id: 'private-key',
    regex: /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY(?: BLOCK)?-----/g,
    group: 0,
    multiline: true,
  },
  { id: 'aws-access-key', regex: /\b(?:AKIA|ASIA|ABIA|ACCA)[0-9A-Z]{16}\b/g, group: 0 },
  {
    id: 'aws-secret-key',
    regex: /aws[\w.-]{0,24}?(?:secret|access)[\w.-]{0,16}?["']?\s*[:=]\s*["']?([A-Za-z0-9/+=]{40})["']?/gi,
    group: 1,
  },
  { id: 'github-token', regex: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/g, group: 0 },
  { id: 'slack-token', regex: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, group: 0 },
  { id: 'stripe-key', regex: /\b[sr]k_(?:live|test)_[A-Za-z0-9]{16,}\b/g, group: 0 },
  { id: 'google-api-key', regex: /\bAIza[0-9A-Za-z_-]{35}\b/g, group: 0 },
  { id: 'llm-api-key', regex: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{32,}\b/g, group: 0 },
  { id: 'npm-token', regex: /\bnpm_[A-Za-z0-9]{36}\b/g, group: 0 },
  { id: 'jwt', regex: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, group: 0 },
  {
    id: 'docker-auth',
    regex: /"auth"\s*:\s*"([A-Za-z0-9+/=]{16,})"/g,
    group: 1,
    accept: (secret) => !PLACEHOLDER.test(secret),
  },
  {
    id: 'url-credentials',
    regex: /\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@"'`]+:([^\s/@"'`]{3,})@/gi,
    group: 1,
    accept: (secret) => !PLACEHOLDER.test(secret),
  },
  {
    id: 'generic-secret-assignment',
    regex: /(?:api[_-]?key|secret|token|passw(?:or)?d|pwd|auth[_-]?key|private[_-]?key)[\w-]*["']?\s*[:=]\s*["']([^"'\s]{16,})["']/gi,
    group: 1,
    accept: (secret) => !PLACEHOLDER.test(secret) && entropy(secret) >= 3.2 && /[A-Za-z]/.test(secret) && /[0-9]/.test(secret),
  },
  {
    id: 'env-secret-assignment',
    regex: /(?:^|[\s;])(?:export\s+)?(?:[A-Z0-9_]*?(?:API_KEY|SECRET(?:_KEY|_ACCESS_KEY)?|AUTH_TOKEN|ACCESS_TOKEN|PASSWORD|PASSWD|DB_PASS(?:WORD)?|PRIVATE_KEY|TOKEN)["']?\s*[:=]\s*["']?([^\s"'#,;{}()[\]]{8,})["']?)/gm,
    group: 1,
    accept: (secret) => !PLACEHOLDER.test(secret) && !/[.()]/.test(secret) && /[A-Za-z]/.test(secret) && /[0-9]/.test(secret) && entropy(secret) >= 2.5,
  },
];

function entropy(value: string): number {
  const counts = new Map<string, number>();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

function lineOf(content: string, offset: number): number {
  let line = 1;
  for (let i = offset - 1; i >= 0; i--) if (content.charCodeAt(i) === 10) line++;
  return line;
}

export interface RedactionResult {
  content: string;
  redactions: Redaction[];
}

/**
 * Replaces secrets with `[REDACTED:rule]` and keeps every other line where it
 * was, so line numbers in the index still match the file on disk.
 */
export function redactBuiltin(content: string): RedactionResult {
  const redactions: Redaction[] = [];
  let text = content;
  for (const rule of RULES) {
    text = text.replace(rule.regex, (match: string, ...args: unknown[]) => {
      const offset = args[args.length - 2] as number;
      const secret = rule.group === 0 ? match : (args[rule.group - 1] as string | undefined);
      if (!secret || (rule.accept && !rule.accept(secret))) return match;
      redactions.push({ rule: rule.id, line: lineOf(text, offset) });
      if (rule.multiline) {
        return match.split('\n').map((_, i) => (i === 0 ? `[REDACTED:${rule.id}]` : '[REDACTED]')).join('\n');
      }
      return rule.group === 0 ? `[REDACTED:${rule.id}]` : match.replace(secret, `[REDACTED:${rule.id}]`);
    });
  }
  return { content: text, redactions };
}

/** Applies findings that carry the literal secret, such as Gitleaks results. */
export function redactFindings(content: string, findings: SecretFinding[]): RedactionResult {
  const redactions: Redaction[] = [];
  let text = content;
  for (const finding of findings) {
    const secret = finding.secret;
    if (!secret || secret.length < 6 || !text.includes(secret)) continue;
    const parts = secret.split('\n');
    const replacement = parts.map((_, i) => (i === 0 ? `[REDACTED:${finding.rule}]` : '[REDACTED]')).join('\n');
    redactions.push({ rule: finding.rule, line: finding.line ?? lineOf(text, text.indexOf(secret)) });
    text = text.split(secret).join(replacement);
  }
  return { content: text, redactions };
}

type Exec = (bin: string, args: string[], options: { cwd?: string; timeout: number; maxBuffer: number }) => Promise<{ stdout: string; stderr: string }>;

const defaultExec: Exec = async (bin, args, options) => execFileAsync(bin, args, options);

interface GitleaksRecord {
  RuleID?: string;
  Secret?: string;
  StartLine?: number;
  File?: string;
}

/**
 * Runs Gitleaks once over the files about to be indexed. The files are copied
 * to a temp folder first, so the scan covers exactly the changed set and never
 * wanders into ignored directories.
 */
export function createGitleaksFileScanner(deps: { exec?: Exec } = {}): ExternalSecretScanner {
  const exec = deps.exec ?? defaultExec;
  let available: Promise<boolean> | undefined;

  return {
    name: 'gitleaks',
    isAvailable() {
      available ??= exec('gitleaks', ['version'], { timeout: 5_000, maxBuffer: 1024 * 1024 }).then(() => true, () => false);
      return available;
    },
    async scan(files) {
      const findings = new Map<string, SecretFinding[]>();
      if (files.length === 0) return findings;

      const dir = await mkdtemp(join(tmpdir(), 'cg-gitleaks-'));
      const reportPath = join(dir, 'report.json');
      const sourceDir = join(dir, 'src');
      try {
        for (const file of files) {
          const target = resolve(sourceDir, file.path);
          if (!target.startsWith(sourceDir + sep)) continue;
          await mkdir(dirname(target), { recursive: true });
          await writeFile(target, file.content);
        }
        const common = ['--no-banner', '--no-color', '--report-format', 'json', '--report-path', reportPath, '--exit-code', '0'];
        try {
          await exec('gitleaks', ['dir', sourceDir, ...common], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
        } catch {
          // Gitleaks before 8.19 has no `dir` command.
          await exec('gitleaks', ['detect', '--source', sourceDir, '--no-git', ...common], { timeout: 60_000, maxBuffer: 16 * 1024 * 1024 });
        }
        const raw = await readFile(reportPath, 'utf8').catch(() => '[]');
        const records = JSON.parse(raw || '[]') as GitleaksRecord[];
        for (const record of Array.isArray(records) ? records : []) {
          if (!record.File) continue;
          const rel = (record.File.startsWith(sourceDir) ? relative(sourceDir, record.File) : record.File).split(sep).join('/');
          const list = findings.get(rel) ?? [];
          list.push({ rule: record.RuleID ?? 'gitleaks', secret: record.Secret, line: record.StartLine });
          findings.set(rel, list);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
      return findings;
    },
  };
}
