import { chunkText } from '../index/chunker.js';
import { getPackProvider } from '../pack/index.js';
import type { PackProvider, PackRequest, PackResult } from '../pack/index.js';
import { getSecurityProvider } from '../security/index.js';
import type { SecurityFinding, SecurityProvider, SecurityScanResult } from '../security/index.js';
import { registerTool } from './registry.js';
import type { ToolContext, ToolHandler } from './registry.js';

registerTool({
  definition: {
    name: 'repo_import',
    description: 'Pack and import a local or remote repository into Context Guardian using Repomix. Preserves per-file paths so file_tree, repo_map, symbol_find, grep, and summary work on the imported repo.',
    mode: 'execute',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Local directory to import (default current working directory)' },
        remote: { type: 'string', description: 'Remote repository URL or owner/repo shorthand to import with Repomix' },
        remote_branch: { type: 'string', description: 'Specific branch, tag, or commit for remote imports' },
        include: { type: 'string', description: 'Comma-separated glob include patterns' },
        ignore: { type: 'string', description: 'Comma-separated glob ignore patterns' },
        compress: { type: 'boolean', description: 'Use Repomix compression to keep only essential structure' },
        include_diffs: { type: 'boolean', description: 'Include git diffs in the import payload' },
        include_logs: { type: 'boolean', description: 'Include recent git log history in the import payload' },
        include_logs_count: { type: 'number', description: 'Number of commits to include when include_logs=true' },
        remove_comments: { type: 'boolean', description: 'Strip code comments before importing' },
        remove_empty_lines: { type: 'boolean', description: 'Strip blank lines before importing' },
        disable_security_check: { type: 'boolean', description: 'Skip Repomix security checks (not recommended)' },
        disable_advisory_security_scan: { type: 'boolean', description: 'Skip optional advisory secret scanning for local imports' },
      },
      required: [],
    },
  },
  handler: createRepoImportHandler(),
});

export function createRepoImportHandler(
  providerFactory: () => PackProvider = getPackProvider,
  securityProviderFactory: () => SecurityProvider = getSecurityProvider,
): ToolHandler {
  return async (args: Record<string, unknown>, ctx: ToolContext): Promise<string> => {
    const provider = providerFactory();
    if (!(await provider.isAvailable())) {
      return 'Repomix provider is unavailable. Install the bundled repomix dependency before using repo_import.';
    }

    const request = buildPackRequest(args);
    const result = await provider.packRepository(request);
    const advisoryScan = await runAdvisorySecurityScan(
      request,
      result,
      booleanArg(args.disable_advisory_security_scan) === true,
      securityProviderFactory,
    );
    const indexed = await indexPackResult(result, advisoryScan, ctx);

    const sampleFiles = result.files.slice(0, 5).map((file, index) => `${index + 1}. ${file.path}`);
    const diagnostics = result.diagnostics
      .filter((line) => /^Security:|^Total Files:|^Total Tokens:|^Total Chars:/i.test(line))
      .slice(0, 4);
    const securityDiagnostics = advisoryScan.diagnostics.slice(0, 3).map((line) => `${advisoryScan.provider}: ${line}`);
    const findingPreview = advisoryScan.findings.slice(0, 5).map((finding, index) => `${index + 1}. ${formatSecurityFinding(finding)}`);

    return [
      `Imported repository via ${result.provider}`,
      `Target: ${result.target}`,
      `Files indexed: ${result.totalFiles}`,
      `Chunks indexed: ${indexed.chunkCount}`,
      `Characters indexed: ${result.totalCharacters}`,
      ...(typeof result.totalTokens === 'number' ? [`Repomix tokens: ${result.totalTokens}`] : []),
      ...(result.securitySummary ? [`Security (Repomix): ${result.securitySummary}`] : []),
      `Security (advisory): ${advisoryScan.summary}`,
      '',
      'Sample files:',
      ...(sampleFiles.length > 0 ? sampleFiles : ['(no files imported)']),
      ...(findingPreview.length > 0 ? ['', 'Potential secrets:', ...findingPreview] : []),
      ...(diagnostics.length > 0 ? ['', 'Diagnostics:', ...diagnostics] : []),
      ...(securityDiagnostics.length > 0 ? ['', 'Security diagnostics:', ...securityDiagnostics] : []),
      '',
      'Next: use file_tree, repo_map, symbol_find, grep, or summary against the imported repository.',
    ].join('\n');
  };
}

function buildPackRequest(args: Record<string, unknown>): PackRequest {
  const include = splitPatterns(args.include);
  const ignore = splitPatterns(args.ignore);

  return {
    path: stringArg(args.path),
    remote: stringArg(args.remote),
    remoteBranch: stringArg(args.remote_branch),
    include,
    ignore,
    compress: booleanArg(args.compress),
    includeDiffs: booleanArg(args.include_diffs),
    includeLogs: booleanArg(args.include_logs),
    includeLogsCount: numberArg(args.include_logs_count),
    removeComments: booleanArg(args.remove_comments),
    removeEmptyLines: booleanArg(args.remove_empty_lines),
    disableSecurityCheck: booleanArg(args.disable_security_check),
  };
}

async function indexPackResult(
  result: PackResult,
  advisoryScan: SecurityScanResult,
  ctx: ToolContext,
): Promise<{ chunkCount: number }> {
  const chunks = result.files.flatMap((file) => chunkText(file.content, { source: file.path }));
  const metaText = buildSummaryArtifact(result, advisoryScan);
  if (metaText) {
    chunks.push(...chunkText(metaText, {
      source: result.rootLabel ? `${result.rootLabel}/__repomix_summary__.md` : '__repomix_summary__.md',
      chunkSize: 2000,
      overlap: 0,
    }));
  }
  const securityText = buildSecurityArtifact(result, advisoryScan);
  if (securityText) {
    chunks.push(...chunkText(securityText, {
      source: result.rootLabel ? `${result.rootLabel}/__advisory_security__.md` : '__advisory_security__.md',
      chunkSize: 2000,
      overlap: 0,
    }));
  }

  const embeddings: number[][] = [];
  const batchSize = 64;

  for (let i = 0; i < chunks.length; i += batchSize) {
    const batch = chunks.slice(i, i + batchSize);
    const texts = batch.map((chunk) => chunk.text);
    const classified = await ctx.llm.classifyChunks(texts);
    for (let j = 0; j < batch.length; j++) {
      const label = classified[j]?.label;
      if (label) batch[j].label = label;
    }

    let batchEmbeddings: number[][];
    try {
      batchEmbeddings = await ctx.llm.embed(texts);
    } catch {
      batchEmbeddings = batch.map(() => []);
    }
    embeddings.push(...batchEmbeddings);
  }

  ctx.store.addBatch(chunks, embeddings);
  if (ctx.sessionStore) {
    ctx.sessionStore.addChunks(chunks, embeddings, ctx.sessionId);
  }

  return { chunkCount: chunks.length };
}

function buildSummaryArtifact(result: PackResult, advisoryScan: SecurityScanResult): string {
  const sections = [
    `Repomix import summary`,
    `Target: ${result.target}`,
    `Provider: ${result.provider}`,
    `Files: ${result.totalFiles}`,
    `Characters: ${result.totalCharacters}`,
    ...(typeof result.totalTokens === 'number' ? [`Tokens: ${result.totalTokens}`] : []),
    ...(result.securitySummary ? [`Security (Repomix): ${result.securitySummary}`] : []),
    `Security (advisory): ${advisoryScan.summary}`,
    '',
    'Directory structure:',
    result.directoryStructure || '(none)',
    '',
    'File summary:',
    result.fileSummary || '(none)',
  ];

  return sections.join('\n').trim();
}

function buildSecurityArtifact(result: PackResult, advisoryScan: SecurityScanResult): string | undefined {
  if (advisoryScan.findings.length === 0) return undefined;

  const findings = advisoryScan.findings
    .slice(0, 50)
    .map((finding) => `- ${formatSecurityFinding(finding)}`);

  if (advisoryScan.findings.length > findings.length) {
    findings.push(`- ... ${advisoryScan.findings.length - findings.length} more findings omitted`);
  }

  return [
    'Advisory security scan',
    `Target: ${result.target}`,
    `Provider: ${advisoryScan.provider}`,
    `Status: ${advisoryScan.status}`,
    `Summary: ${advisoryScan.summary}`,
    '',
    'Potential findings:',
    ...findings,
  ].join('\n').trim();
}

async function runAdvisorySecurityScan(
  request: PackRequest,
  result: PackResult,
  disabled: boolean,
  securityProviderFactory: () => SecurityProvider,
): Promise<SecurityScanResult> {
  if (disabled) {
    return {
      provider: 'gitleaks',
      status: 'skipped',
      summary: 'Advisory secret scan skipped by request.',
      diagnostics: [],
      findings: [],
    };
  }

  if (request.remote) {
    return {
      provider: 'gitleaks',
      status: 'skipped',
      summary: 'Advisory secret scan skipped for remote imports because no local checkout is available.',
      diagnostics: [],
      findings: [],
    };
  }

  const provider = securityProviderFactory();
  if (!(await provider.isAvailable())) {
    return {
      provider: provider.name,
      status: 'unavailable',
      summary: result.securitySummary
        ? `${capitalize(provider.name)} is not installed; using Repomix security summary only (${result.securitySummary}).`
        : `${capitalize(provider.name)} is not installed; install it to scan imported local repositories for secrets.`,
      diagnostics: [],
      findings: [],
    };
  }

  try {
    return await provider.scanRepository({
      cwd: request.cwd,
      path: request.path,
      target: result.target,
      rootLabel: result.rootLabel,
    });
  } catch (err) {
    return {
      provider: provider.name,
      status: 'unavailable',
      summary: result.securitySummary
        ? `${capitalize(provider.name)} scan failed; using Repomix security summary only (${result.securitySummary}).`
        : `${capitalize(provider.name)} scan failed; imported repository without advisory secret findings.`,
      diagnostics: [String(err instanceof Error ? err.message : err)],
      findings: [],
    };
  }
}

function formatSecurityFinding(finding: SecurityFinding): string {
  const head = finding.ruleId || finding.description;
  const description = finding.ruleId && finding.description && finding.description !== finding.ruleId
    ? ` (${finding.description})`
    : '';
  const location = formatSecurityLocation(finding);
  return `${head}${description}${location ? ` at ${location}` : ''}`;
}

function formatSecurityLocation(finding: SecurityFinding): string | undefined {
  if (!finding.file) return undefined;
  if (finding.startLine) return `${finding.file}:${finding.startLine}`;
  return finding.file;
}

function capitalize(value: string): string {
  return value ? value[0].toUpperCase() + value.slice(1) : value;
}

function splitPatterns(value: unknown): string[] | undefined {
  const text = stringArg(value);
  if (!text) return undefined;
  const patterns = text.split(',').map((part) => part.trim()).filter(Boolean);
  return patterns.length > 0 ? patterns : undefined;
}

function stringArg(value: unknown): string | undefined {
  const text = String(value || '').trim();
  return text || undefined;
}

function booleanArg(value: unknown): boolean | undefined {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    if (value === 'true') return true;
    if (value === 'false') return false;
  }
  return undefined;
}

function numberArg(value: unknown): number | undefined {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return undefined;
  return parsed;
}
