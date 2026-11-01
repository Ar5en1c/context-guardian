/**
 * Claims framework: only says what the benchmark actually supports.
 */

import type { MetricSummary } from './metrics.js';

export type ClaimStatus = 'SUPPORTED' | 'NOT_SUPPORTED' | 'INSUFFICIENT_DATA';

export interface Claim {
  id: string;
  statement: string;
  status: ClaimStatus;
  evidence: string;
  caveats: string[];
}

export function evaluateClaims(data: {
  fullRewrite: {
    tokenReduction: MetricSummary;
    accuracyDelta: MetricSummary;
    latencyRatio: MetricSummary;
    falsePositiveRate: MetricSummary;
    falseNegativeRate: MetricSummary;
  };
  competitive: {
    fullVsFlat: MetricSummary;
    liteVsFlat: MetricSummary;
    fullVsLite: MetricSummary;
  };
  repeats: number;
  scenarioCount: number;
  shouldHelpScenarioCount: number;
  shouldNotHelpScenarioCount: number;
}): Claim[] {
  const claims: Claim[] = [];

  claims.push(evaluateTokenReductionClaim(data.fullRewrite.tokenReduction, data.repeats));
  claims.push(evaluateAccuracyClaim(data.fullRewrite.accuracyDelta, data.repeats, data.scenarioCount));
  claims.push(evaluateCompetitiveClaim(
    'full-vs-flat',
    'Full mode surfaces correct evidence more reliably than flat keyword retrieval on mixed large contexts',
    data.competitive.fullVsFlat,
    data.shouldHelpScenarioCount,
    0.05,
  ));
  claims.push(evaluateCompetitiveClaim(
    'lite-vs-flat',
    'Lite mode outperforms flat keyword retrieval on mixed large contexts',
    data.competitive.liteVsFlat,
    data.shouldHelpScenarioCount,
    0.03,
  ));
  claims.push(evaluateRateClaim(
    'false-positive-rate',
    'Full mode correctly passes through small or already focused prompts (FPR < 20%)',
    data.fullRewrite.falsePositiveRate,
    0.20,
    data.shouldNotHelpScenarioCount,
  ));
  claims.push(evaluateRateClaim(
    'false-negative-rate',
    'Full mode activates on large or noisy contexts when it should (FNR < 10%)',
    data.fullRewrite.falseNegativeRate,
    0.10,
    data.shouldHelpScenarioCount,
  ));
  claims.push(evaluateLatencyClaim(data.fullRewrite.latencyRatio));

  return claims;
}

function evaluateTokenReductionClaim(summary: MetricSummary, repeats: number): Claim {
  if (summary.n < 2) {
    return insufficient('token-reduction', 'Full mode reduces cloud token usage on large contexts', `Only ${summary.n} data points`);
  }
  if (summary.mean > 0.40 && summary.ci95_low > 0.20) {
    return supported(
      'token-reduction',
      'Full mode reduces cloud token usage on large contexts',
      `${pct(summary.mean)} mean reduction [${pct(summary.ci95_low)}, ${pct(summary.ci95_high)}] 95% CI`,
      [`N=${summary.n}`, `${repeats} repeats`],
    );
  }
  return unsupported(
    'token-reduction',
    'Full mode reduces cloud token usage on large contexts',
    `${pct(summary.mean)} mean reduction, CI lower bound ${pct(summary.ci95_low)}`,
  );
}

function evaluateAccuracyClaim(summary: MetricSummary, repeats: number, scenarioCount: number): Claim {
  if (summary.n < 2) {
    return insufficient('accuracy-preserved', 'Full mode preserves surfaced evidence relative to raw context', `Only ${summary.n} data points`);
  }
  if (summary.mean > -0.05 && summary.ci95_low > -0.10) {
    return supported(
      'accuracy-preserved',
      'Full mode preserves surfaced evidence relative to raw context',
      `${pp(summary.mean)} delta [${pp(summary.ci95_low)}, ${pp(summary.ci95_high)}] 95% CI`,
      [`N=${summary.n}`, `${repeats} repeats`, `${scenarioCount} scenarios`],
    );
  }
  return unsupported(
    'accuracy-preserved',
    'Full mode preserves surfaced evidence relative to raw context',
    `${pp(summary.mean)} delta, CI lower bound ${pp(summary.ci95_low)}`,
  );
}

function evaluateCompetitiveClaim(
  id: string,
  statement: string,
  summary: MetricSummary,
  scenarioCount: number,
  meaningfulAdvantage = 0.10,
): Claim {
  if (summary.n < 2) {
    return insufficient(id, statement, `Only ${summary.n} data points`);
  }
  if (summary.mean > meaningfulAdvantage && summary.ci95_low > 0) {
    return supported(
      id,
      statement,
      `${pp(summary.mean)} hit-rate delta [${pp(summary.ci95_low)}, ${pp(summary.ci95_high)}] 95% CI`,
      [`${scenarioCount} should-help scenarios`],
    );
  }
  return unsupported(
    id,
    statement,
    `${pp(summary.mean)} hit-rate delta, CI lower bound ${pp(summary.ci95_low)}`,
  );
}

function evaluateRateClaim(
  id: string,
  statement: string,
  summary: MetricSummary,
  threshold: number,
  scenarioCount: number,
): Claim {
  if (summary.n < 2) {
    return insufficient(id, statement, `Only ${summary.n} data points`);
  }
  if (summary.mean < threshold) {
    return supported(
      id,
      statement,
      `${pct(summary.mean)} [${pct(summary.ci95_low)}, ${pct(summary.ci95_high)}] 95% CI`,
      [`${scenarioCount} relevant scenarios`],
    );
  }
  return unsupported(id, statement, `${pct(summary.mean)} observed`);
}

function evaluateLatencyClaim(summary: MetricSummary): Claim {
  if (summary.n < 2) {
    return insufficient('latency-overhead', 'Full mode has modest local latency overhead (<3x)', `Only ${summary.n} data points`);
  }
  if (summary.mean < 3 && summary.ci95_high < 5) {
    return supported(
      'latency-overhead',
      'Full mode has modest local latency overhead (<3x)',
      `${summary.mean.toFixed(2)}x mean [${summary.ci95_low.toFixed(2)}x, ${summary.ci95_high.toFixed(2)}x] 95% CI`,
      [],
    );
  }
  return unsupported(
    'latency-overhead',
    'Full mode has modest local latency overhead (<3x)',
    `${summary.mean.toFixed(2)}x mean, CI upper ${summary.ci95_high.toFixed(2)}x`,
  );
}

function pct(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function pp(value: number): string {
  return `${(value * 100).toFixed(1)}pp`;
}

function supported(id: string, statement: string, evidence: string, caveats: string[]): Claim {
  return { id, statement, status: 'SUPPORTED', evidence, caveats };
}

function unsupported(id: string, statement: string, evidence: string): Claim {
  return { id, statement, status: 'NOT_SUPPORTED', evidence, caveats: [] };
}

function insufficient(id: string, statement: string, evidence: string): Claim {
  return { id, statement, status: 'INSUFFICIENT_DATA', evidence, caveats: [] };
}
