#!/usr/bin/env tsx
/**
 * Public OSS benchmark for Context Guardian.
 *
 * This benchmark measures two things:
 *  1. Rewrite behavior: does full mode reduce cloud tokens without losing surfaced evidence?
 *  2. Retrieval quality: does full mode beat lite mode and flat keyword retrieval on mixed contexts?
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { getScenarios } from './scenarios.js';
import type { Scenario, GroundTruthItem, ExpectedBehavior } from './scenarios.js';
import { computeMetricSummary } from './metrics.js';
import type { MetricSummary } from './metrics.js';
import { evaluateClaims } from './claims.js';
import type { Claim } from './claims.js';
import { VectorStore } from '../../src/index/store.js';
import { analyzeRequest, countTokens } from '../../src/proxy/interceptor.js';
import { rewriteRequest } from '../../src/proxy/rewriter.js';
import { APP_VERSION } from '../../src/version.js';
import { createBenchmarkAdapter, CORE_RETRIEVAL_ARMS, scoreRetrievalArm } from './retrieval.js';
import type {
  CoreRetrievalArmId,
  CompetitiveRetrievalArmId,
  RetrievalArmResult,
} from './retrieval.js';

interface BaselineRunResult {
  scenarioId: string;
  repeat: number;
  accuracy: number;
  correct: number;
  total: number;
  inputTokens: number;
  latencyMs: number;
}

interface FullRewriteRunResult {
  scenarioId: string;
  repeat: number;
  accuracy: number;
  inputTokens: number;
  outputTokens: number;
  latencyMs: number;
  intercepted: boolean;
  routeDecision: string;
}

interface ScenarioRunBundle {
  baseline: BaselineRunResult;
  fullRewrite: FullRewriteRunResult;
  retrieval: Record<CoreRetrievalArmId, RetrievalArmResult>;
  competitive: Partial<Record<CompetitiveRetrievalArmId, RetrievalArmResult>>;
}

interface CompetitiveArmSummary {
  availableRuns: number;
  totalRuns: number;
  hitRate?: MetricSummary;
  latencyMs?: MetricSummary;
  note?: string;
}

interface ScenarioReport {
  id: string;
  title: string;
  category: string;
  contextSize: string;
  expectedBehavior: ExpectedBehavior;
  contextTokens: number;
  groundTruthCount: number;
  baseline: {
    accuracy: MetricSummary;
    inputTokens: MetricSummary;
    latencyMs: MetricSummary;
  };
  fullRewrite: {
    accuracy: MetricSummary;
    outputTokens: MetricSummary;
    latencyMs: MetricSummary;
    intercepted: boolean;
  };
  retrieval: {
    fullHitRate: MetricSummary;
    liteHitRate: MetricSummary;
    flatHitRate: MetricSummary;
    fullVsFlat: MetricSummary;
    liteVsFlat: MetricSummary;
    fullVsLite: MetricSummary;
  };
  competitive: Record<CompetitiveRetrievalArmId, CompetitiveArmSummary>;
  comparison: {
    tokenReduction: MetricSummary;
    accuracyDelta: MetricSummary;
    latencyRatio: MetricSummary;
  };
}

async function runScenario(
  scenario: Scenario,
  repeat: number,
  config: {
    threshold: number;
    budget: number;
    tools: string[];
    competitiveArms: CompetitiveRetrievalArmId[];
    serenaMcpUrl?: string;
  },
): Promise<ScenarioRunBundle> {
  const seed = repeat * 1000 + scenario.id.length;
  const { task, rawContext, groundTruth } = scenario.generate(seed);
  const fullPrompt = `${task}\n\n${rawContext}`;
  const inputTokens = countTokens(fullPrompt);

  const baselineStartedAt = performance.now();
  const baselineAnswers = scoreBaseline(rawContext, groundTruth);
  const baselineLatency = performance.now() - baselineStartedAt;
  const baselineCorrect = Object.values(baselineAnswers).filter((value) => value.correct).length;

  const fullRewriteStartedAt = performance.now();
  const messages = [{ role: 'user', content: fullPrompt }];
  const decision = analyzeRequest(messages, config.threshold);
  const fullLLM = createBenchmarkAdapter('context_guardian_full');
  const store = new VectorStore();

  let outputTokens = inputTokens;
  let intercepted = false;
  let routeDecision = decision.shouldIntercept ? decision.mode : 'passthrough';

  if (decision.shouldIntercept) {
    try {
      const rewrite = await rewriteRequest(
        rawContext,
        messages,
        fullLLM,
        store,
        config.tools,
        config.budget,
        { routeMode: decision.mode, decisionReasons: decision.reasons },
      );

      if (rewrite.roi.shouldRewrite) {
        intercepted = true;
        outputTokens = rewrite.outputTokens;
      } else {
        routeDecision = 'roi_skip';
      }
    } catch {
      routeDecision = 'error_fallback';
    }
  }

  const fullRewriteLatency = performance.now() - fullRewriteStartedAt;
  const retrievalResults = await Promise.all(
    CORE_RETRIEVAL_ARMS.map((arm) => scoreRetrievalArm({ arm, task, rawContext, groundTruth })),
  );
  const retrieval = Object.fromEntries(
    retrievalResults.map((result) => [result.arm, result]),
  ) as Record<CoreRetrievalArmId, RetrievalArmResult>;

  const competitiveResults = await Promise.all(
    config.competitiveArms.map((arm) =>
      scoreRetrievalArm({
        arm,
        task,
        rawContext,
        groundTruth,
        serenaMcpUrl: config.serenaMcpUrl,
      }),
    ),
  );
  const competitive = Object.fromEntries(
    competitiveResults.map((result) => [result.arm, result]),
  ) as Partial<Record<CompetitiveRetrievalArmId, RetrievalArmResult>>;

  return {
    baseline: {
      scenarioId: scenario.id,
      repeat,
      accuracy: groundTruth.length > 0 ? baselineCorrect / groundTruth.length : 1,
      correct: baselineCorrect,
      total: groundTruth.length,
      inputTokens,
      latencyMs: baselineLatency,
    },
    fullRewrite: {
      scenarioId: scenario.id,
      repeat,
      accuracy: retrieval.context_guardian_full.hitRate,
      inputTokens,
      outputTokens,
      latencyMs: fullRewriteLatency,
      intercepted,
      routeDecision,
    },
    retrieval,
    competitive,
  };
}

function scoreBaseline(
  rawContext: string,
  groundTruth: GroundTruthItem[],
): Record<string, { correct: boolean }> {
  const results: Record<string, { correct: boolean }> = {};
  for (const gt of groundTruth) {
    results[gt.key] = { correct: gt.extractRegex.test(rawContext) };
  }
  return results;
}

function buildScenarioReport(scenario: Scenario, results: ScenarioRunBundle[]): ScenarioReport {
  const baselineAccuracies = results.map((result) => result.baseline.accuracy);
  const baselineInputTokens = results.map((result) => result.baseline.inputTokens);
  const baselineLatencies = results.map((result) => result.baseline.latencyMs);

  const fullAccuracies = results.map((result) => result.fullRewrite.accuracy);
  const fullOutputTokens = results.map((result) => result.fullRewrite.outputTokens);
  const fullLatencies = results.map((result) => result.fullRewrite.latencyMs);

  const fullHitRates = results.map((result) => result.retrieval.context_guardian_full.hitRate);
  const liteHitRates = results.map((result) => result.retrieval.context_guardian_lite.hitRate);
  const flatHitRates = results.map((result) => result.retrieval.flat_keyword.hitRate);

  const tokenReductions = results.map((result) =>
    result.fullRewrite.inputTokens > 0
      ? 1 - result.fullRewrite.outputTokens / result.fullRewrite.inputTokens
      : 0,
  );
  const accuracyDeltas = results.map((result) => result.fullRewrite.accuracy - result.baseline.accuracy);
  const latencyRatios = results.map((result) =>
    result.baseline.latencyMs > 0 ? result.fullRewrite.latencyMs / result.baseline.latencyMs : 1,
  );

  const fullVsFlat = results.map((result) =>
    result.retrieval.context_guardian_full.hitRate - result.retrieval.flat_keyword.hitRate,
  );
  const liteVsFlat = results.map((result) =>
    result.retrieval.context_guardian_lite.hitRate - result.retrieval.flat_keyword.hitRate,
  );
  const fullVsLite = results.map((result) =>
    result.retrieval.context_guardian_full.hitRate - result.retrieval.context_guardian_lite.hitRate,
  );

  const competitive: Record<CompetitiveRetrievalArmId, CompetitiveArmSummary> = {
    repomix_actual: summarizeCompetitiveArm(results, 'repomix_actual'),
    serena_actual: summarizeCompetitiveArm(results, 'serena_actual'),
  };

  return {
    id: scenario.id,
    title: scenario.title,
    category: scenario.category,
    contextSize: scenario.contextSize,
    expectedBehavior: scenario.expectedBehavior,
    contextTokens: results[0]?.baseline.inputTokens || 0,
    groundTruthCount: results[0]?.baseline.total || 0,
    baseline: {
      accuracy: computeMetricSummary(baselineAccuracies),
      inputTokens: computeMetricSummary(baselineInputTokens),
      latencyMs: computeMetricSummary(baselineLatencies),
    },
    fullRewrite: {
      accuracy: computeMetricSummary(fullAccuracies),
      outputTokens: computeMetricSummary(fullOutputTokens),
      latencyMs: computeMetricSummary(fullLatencies),
      intercepted: results.some((result) => result.fullRewrite.intercepted),
    },
    retrieval: {
      fullHitRate: computeMetricSummary(fullHitRates),
      liteHitRate: computeMetricSummary(liteHitRates),
      flatHitRate: computeMetricSummary(flatHitRates),
      fullVsFlat: computeMetricSummary(fullVsFlat),
      liteVsFlat: computeMetricSummary(liteVsFlat),
      fullVsLite: computeMetricSummary(fullVsLite),
    },
    competitive,
    comparison: {
      tokenReduction: computeMetricSummary(tokenReductions),
      accuracyDelta: computeMetricSummary(accuracyDeltas),
      latencyRatio: computeMetricSummary(latencyRatios),
    },
  };
}

function summarizeCompetitiveArm(
  results: ScenarioRunBundle[],
  arm: CompetitiveRetrievalArmId,
): CompetitiveArmSummary {
  const armRuns = results
    .map((result) => result.competitive[arm])
    .filter((value): value is RetrievalArmResult => value !== undefined);

  const availableRuns = armRuns.filter((result) => result.available);
  if (availableRuns.length === 0) {
    const fallbackNote = armRuns.find((result) => result.note)?.note || 'arm unavailable';
    return {
      availableRuns: 0,
      totalRuns: armRuns.length,
      note: fallbackNote,
    };
  }

  return {
    availableRuns: availableRuns.length,
    totalRuns: armRuns.length,
    hitRate: computeMetricSummary(availableRuns.map((result) => result.hitRate)),
    latencyMs: computeMetricSummary(availableRuns.map((result) => result.latencyMs)),
    note: availableRuns.find((result) => result.note)?.note,
  };
}

function generateMarkdown(
  scenarioReports: ScenarioReport[],
  claims: Claim[],
  meta: { repeats: number; version: string; date: string; competitiveArms: CompetitiveRetrievalArmId[] },
): string {
  const lines: string[] = [];
  lines.push('# Context Guardian OSS Benchmark Results');
  lines.push('');
  lines.push(`**Date:** ${meta.date}  `);
  lines.push('**Mode:** local competitive benchmark  ');
  lines.push(`**Repeats:** ${meta.repeats}  `);
  lines.push(`**Version:** ${meta.version}  `);
  lines.push(`**Scenarios:** ${scenarioReports.length}  `);
  lines.push(`**Competitive arms:** ${meta.competitiveArms.length > 0 ? meta.competitiveArms.join(', ') : 'none'}  `);
  lines.push('');

  lines.push('## Claims');
  lines.push('');
  lines.push('| Claim | Status | Evidence | Caveats |');
  lines.push('|-------|--------|----------|---------|');
  for (const claim of claims) {
    lines.push(`| ${claim.statement} | **${claim.status}** | ${claim.evidence} | ${claim.caveats.length > 0 ? claim.caveats.join('; ') : '--'} |`);
  }
  lines.push('');

  lines.push('## Per-Scenario Results');
  lines.push('');
  lines.push('| Scenario | Size | Expected | Tokens | Raw Acc | Full Hit | Lite Hit | Flat Hit | Repomix Hit | Serena Hit | Full Token Reduction | Intercepted |');
  lines.push('|----------|------|----------|--------|---------|----------|----------|----------|-------------|------------|----------------------|-------------|');
  for (const report of scenarioReports) {
    lines.push(
      `| ${report.title} | ${report.contextSize} | ${report.expectedBehavior} | ${report.contextTokens.toLocaleString()} | ${(report.baseline.accuracy.mean * 100).toFixed(1)}% | ${(report.retrieval.fullHitRate.mean * 100).toFixed(1)}% | ${(report.retrieval.liteHitRate.mean * 100).toFixed(1)}% | ${(report.retrieval.flatHitRate.mean * 100).toFixed(1)}% | ${formatCompetitiveCell(report.competitive.repomix_actual)} | ${formatCompetitiveCell(report.competitive.serena_actual)} | ${(report.comparison.tokenReduction.mean * 100).toFixed(1)}% | ${report.fullRewrite.intercepted ? 'Yes' : 'No'} |`,
    );
  }
  lines.push('');

  lines.push('## Competitive Arms (Actual Tools)');
  lines.push('');
  lines.push('| Scenario | Repomix availability | Serena availability |');
  lines.push('|----------|----------------------|---------------------|');
  for (const report of scenarioReports) {
    lines.push(
      `| ${report.title} | ${formatCompetitiveAvailability(report.competitive.repomix_actual)} | ${formatCompetitiveAvailability(report.competitive.serena_actual)} |`,
    );
  }
  lines.push('');

  lines.push('## Methodology');
  lines.push('');
  lines.push(`- **${meta.repeats} repeats** per scenario with fresh stores and deterministic noise seeds`);
  lines.push('- **95% CI** uses Student\'s t-distribution');
  lines.push('- **Questions are natural-language probes**, not raw config keys copied from the source');
  lines.push('- **Facts are scattered** through mixed logs, configs, code, and prose rather than planted at the head or tail');
  lines.push('- **Routing/token metrics** use the real interceptor + rewriter pipeline in-process');
  lines.push('- **Retrieval quality (core claims)** compares three in-process arms on the same indexed context:');
  lines.push('  - `context_guardian_full`: semantic embeddings + label-aware routing');
  lines.push('  - `context_guardian_lite`: heuristic labels + lexical retrieval');
  lines.push('  - `flat_keyword`: keyword-only retrieval with no labels or semantic signal');
  lines.push('- **Competitive arms (actual tools)** are reported when available:');
  lines.push('  - `repomix_actual`: packs generated repository context through Repomix, then scores retrieved evidence');
  lines.push('  - `serena_actual`: calls a live Serena MCP server (`SERENA_MCP_URL`) and scores tool-returned evidence');
  lines.push('- **Baseline accuracy** checks whether the raw context contains the required facts at all');
  lines.push('');

  lines.push('## Known Limitations');
  lines.push('');
  lines.push('- Synthetic scenarios authored in-repo; still not an external corpus');
  lines.push('- Single-turn only; no multi-turn memory benchmark yet');
  lines.push('- Full-mode semantic adapter is deterministic and local to the benchmark, not a real external model');
  lines.push('- Retrieval hit rate measures surfaced evidence, not final cloud-model reasoning quality');
  lines.push('- Serena arm is skipped unless a reachable `SERENA_MCP_URL` endpoint is provided');
  lines.push('- Legacy Droid and realworld scripts remain useful for internal validation, but not for public headline claims');
  lines.push('');

  return lines.join('\n');
}

function formatCompetitiveCell(summary: CompetitiveArmSummary): string {
  if (!summary.hitRate || summary.availableRuns === 0) return 'n/a';
  return `${(summary.hitRate.mean * 100).toFixed(1)}%`;
}

function formatCompetitiveAvailability(summary: CompetitiveArmSummary): string {
  if (summary.availableRuns === 0) {
    return `0/${summary.totalRuns}${summary.note ? ` (${summary.note})` : ''}`;
  }
  const note = summary.note ? ` (${summary.note})` : '';
  return `${summary.availableRuns}/${summary.totalRuns}${note}`;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const repeats = Number(args.repeats) || 5;
  const mode = args.mode || 'local';
  if (mode !== 'local') {
    throw new Error('Only local mode is supported by the public OSS benchmark. Use legacy scripts for provider-side experiments.');
  }

  let scenarios = getScenarios();
  if (args.scenarios && args.scenarios !== 'all') {
    const ids = args.scenarios.split(',').map((value) => value.trim());
    scenarios = scenarios.filter((scenario) => ids.includes(scenario.id));
  }

  const competitiveArms = parseCompetitiveArms(args['competitive-arms']);
  const serenaMcpUrl = args['serena-mcp-url'] || process.env.SERENA_MCP_URL || '';

  const config = {
    threshold: 100,
    budget: 4000,
    tools: ['log_search', 'file_read', 'grep', 'summary', 'repo_map', 'file_tree', 'symbol_find', 'git_diff', 'test_failures', 'run_checks'],
    competitiveArms,
    serenaMcpUrl: serenaMcpUrl || undefined,
  };

  console.log('\n=== Context Guardian OSS Benchmark ===');
  console.log(`Mode: ${mode} | Repeats: ${repeats} | Scenarios: ${scenarios.length}`);
  console.log(`Competitive arms: ${competitiveArms.length > 0 ? competitiveArms.join(', ') : 'none'}`);
  if (competitiveArms.includes('serena_actual') && !serenaMcpUrl) {
    console.log('Serena arm: skipped (set SERENA_MCP_URL or pass --serena-mcp-url)');
  }
  console.log('');

  const allResults: Array<{ scenario: Scenario; results: ScenarioRunBundle[] }> = [];
  for (const scenario of scenarios) {
    const results: ScenarioRunBundle[] = [];
    process.stdout.write(`  ${scenario.id} (${scenario.contextSize})`);
    for (let repeat = 0; repeat < repeats; repeat++) {
      results.push(await runScenario(scenario, repeat, config));
      process.stdout.write('.');
    }

    const report = buildScenarioReport(scenario, results);
    const repomixCell = formatCompetitiveCell(report.competitive.repomix_actual);
    const serenaCell = formatCompetitiveCell(report.competitive.serena_actual);
    console.log(
      ` raw=${(report.baseline.accuracy.mean * 100).toFixed(0)}% full=${(report.retrieval.fullHitRate.mean * 100).toFixed(0)}% lite=${(report.retrieval.liteHitRate.mean * 100).toFixed(0)}% flat=${(report.retrieval.flatHitRate.mean * 100).toFixed(0)}% repomix=${repomixCell} serena=${serenaCell} reduction=${(report.comparison.tokenReduction.mean * 100).toFixed(0)}%`,
    );
    allResults.push({ scenario, results });
  }

  const scenarioReports = allResults.map(({ scenario, results }) => buildScenarioReport(scenario, results));
  const shouldHelpReports = scenarioReports.filter((report) => report.expectedBehavior === 'should_help');
  const shouldNotHelpReports = scenarioReports.filter((report) => report.expectedBehavior === 'should_not_help');

  const claims = evaluateClaims({
    fullRewrite: {
      tokenReduction: computeMetricSummary(shouldHelpReports.flatMap((report) => report.comparison.tokenReduction.values)),
      accuracyDelta: computeMetricSummary(shouldHelpReports.flatMap((report) => report.comparison.accuracyDelta.values)),
      latencyRatio: computeMetricSummary(shouldHelpReports.flatMap((report) => report.comparison.latencyRatio.values)),
      falsePositiveRate: computeMetricSummary(shouldNotHelpReports.map((report) => report.fullRewrite.intercepted ? 1 : 0)),
      falseNegativeRate: computeMetricSummary(shouldHelpReports.map((report) => report.fullRewrite.intercepted ? 0 : 1)),
    },
    competitive: {
      fullVsFlat: computeMetricSummary(shouldHelpReports.flatMap((report) => report.retrieval.fullVsFlat.values)),
      liteVsFlat: computeMetricSummary(shouldHelpReports.flatMap((report) => report.retrieval.liteVsFlat.values)),
      fullVsLite: computeMetricSummary(shouldHelpReports.flatMap((report) => report.retrieval.fullVsLite.values)),
    },
    repeats,
    scenarioCount: scenarios.length,
    shouldHelpScenarioCount: shouldHelpReports.length,
    shouldNotHelpScenarioCount: shouldNotHelpReports.length,
  });

  console.log('\n=== Claims ===');
  for (const claim of claims) {
    const icon = claim.status === 'SUPPORTED' ? '✓' : claim.status === 'NOT_SUPPORTED' ? '✗' : '?';
    console.log(`  ${icon} ${claim.statement}: ${claim.status}`);
    console.log(`    Evidence: ${claim.evidence}`);
    if (claim.caveats.length > 0) console.log(`    Caveats: ${claim.caveats.join('; ')}`);
  }

  const outDir = args['out-dir']
    ? resolve(process.cwd(), args['out-dir'])
    : resolve(import.meta.dirname || '.', 'results');
  mkdirSync(outDir, { recursive: true });

  const jsonReport = {
    metadata: {
      generatedAt: new Date().toISOString(),
      version: APP_VERSION,
      repeats,
      nodeVersion: process.version,
      platform: process.platform,
      scenarioCount: scenarios.length,
      competitiveArms,
    },
    scenarios: scenarioReports,
    claims,
    rawData: {
      baseline: allResults.flatMap(({ results }) => results.map((result) => result.baseline)),
      fullRewrite: allResults.flatMap(({ results }) => results.map((result) => result.fullRewrite)),
      retrievalCore: allResults.flatMap(({ results }) =>
        results.flatMap((result) => Object.values(result.retrieval)),
      ),
      retrievalCompetitive: allResults.flatMap(({ results }) =>
        results.flatMap((result) => Object.values(result.competitive)),
      ),
    },
  };

  const jsonPath = resolve(outDir, 'results.json');
  writeFileSync(jsonPath, JSON.stringify(jsonReport, null, 2));
  console.log(`\nJSON report: ${jsonPath}`);

  const markdown = generateMarkdown(scenarioReports, claims, {
    repeats,
    version: APP_VERSION,
    date: new Date().toISOString().slice(0, 10),
    competitiveArms,
  });
  const markdownPath = resolve(outDir, 'RESULTS.md');
  writeFileSync(markdownPath, markdown);
  console.log(`Markdown report: ${markdownPath}`);
}

function parseArgs(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) continue;
    const key = token.slice(2);
    const value = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
    out[key] = value;
  }
  return out;
}

function parseCompetitiveArms(value: string | undefined): CompetitiveRetrievalArmId[] {
  if (!value || value === 'default') return ['repomix_actual', 'serena_actual'];
  if (value === 'none') return [];

  const parsed = value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .filter((entry): entry is CompetitiveRetrievalArmId =>
      entry === 'repomix_actual' || entry === 'serena_actual',
    );

  return [...new Set(parsed)];
}

void main();
