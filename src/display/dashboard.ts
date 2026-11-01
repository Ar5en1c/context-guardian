import chalk from 'chalk';
import type { Config } from '../config.js';
import { APP_VERSION } from '../version.js';
import type { LocalLLMRuntime } from '../local-llm/factory.js';

export interface Stats {
  intercepted: number;
  passedThrough: number;
  tokensSaved: number;
  lastIntercept: {
    inTokens: number;
    outTokens: number;
    goal: string;
    toolsInjected: string[];
  } | null;
}

export function createStats(): Stats {
  return {
    intercepted: 0,
    passedThrough: 0,
    tokensSaved: 0,
    lastIntercept: null,
  };
}

export function printBanner(config: Config, runtime: LocalLLMRuntime) {
  const localLlmLabel = runtime.mode === 'lite'
    ? chalk.yellow(`lite fallback / ${config.local_llm.model}`)
    : chalk.green(`${runtime.activeBackend} / ${config.local_llm.model}`);
  const lines = [
    '',
    chalk.bold.cyan('  Context Guardian') + chalk.dim(` v${APP_VERSION}`),
    '',
    `  ${chalk.dim('Local LLM:')}  ${localLlmLabel}`,
    `  ${chalk.dim('Proxy:')}     ${chalk.white(`http://localhost:${config.port}`)}`,
    `  ${chalk.dim('Threshold:')} ${config.threshold_tokens} tokens`,
    `  ${chalk.dim('Budget:')}    ${config.context_budget} tokens per rewritten request`,
    '',
    chalk.dim('  Usage: set OPENAI_BASE_URL=http://localhost:' + config.port + ' in your agent'),
    runtime.mode === 'lite'
      ? chalk.dim('  Lite mode: heuristic routing only. Install a local model backend for semantic search and compaction.')
      : chalk.dim('  Full mode: semantic routing, embeddings, and compaction are enabled.'),
    '',
    chalk.dim('  Waiting for requests...'),
    '',
  ];
  process.stderr.write(lines.join('\n'));
}

export function printStats(stats: Stats) {
  const lines = [
    '',
    chalk.dim('─'.repeat(56)),
    `  ${chalk.bold('Intercepted:')} ${stats.intercepted}  ${chalk.bold('Passed:')} ${stats.passedThrough}  ${chalk.bold('Tokens saved:')} ${stats.tokensSaved.toLocaleString()}`,
  ];

  if (stats.lastIntercept) {
    const li = stats.lastIntercept;
    lines.push('');
    lines.push(`  ${chalk.dim('Last intercept:')}`);
    lines.push(`    ${chalk.dim('IN:')}  ${li.inTokens.toLocaleString()} tokens`);
    lines.push(`    ${chalk.dim('OUT:')} ${li.outTokens.toLocaleString()} tokens`);
    lines.push(`    ${chalk.dim('Goal:')} ${li.goal}`);
    lines.push(`    ${chalk.dim('Tools:')} ${li.toolsInjected.join(', ')}`);
  }

  lines.push(chalk.dim('─'.repeat(56)));
  lines.push('');
  process.stderr.write(lines.join('\n'));
}
