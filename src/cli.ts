import { Command } from 'commander';
import { loadConfig, type Config } from './config.js';
import { createProxyServer } from './proxy/server.js';
import { createStats, printBanner } from './display/dashboard.js';
import { log, setVerbose } from './display/logger.js';
import { resolveLocalLLM, type LocalLLMRuntime } from './local-llm/factory.js';
import { APP_VERSION } from './version.js';
import { registerAllTools } from './tools/register-all.js';
import { getTool } from './tools/registry.js';
import { createRetrievalRuntime, type RetrievalRuntime } from './retrieval/runtime.js';

registerAllTools();

type LocalBackend = Config['local_llm']['backend'];

interface LocalLLMOptions {
  backend?: string;
  model?: string;
  endpoint?: string;
  embedModel?: string;
  apiKey?: string;
  localBackend?: string;
  localModel?: string;
  localEndpoint?: string;
  localEmbedModel?: string;
  localApiKey?: string;
}

async function ensureOllamaModelPulled(endpoint: string, model: string) {
  try {
    const res = await fetch(`${endpoint}/api/show`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: model }),
    });
    if (res.ok) return;

    log('info', `Model ${model} not found locally. Pulling...`);
    const pullRes = await fetch(`${endpoint}/api/pull`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: model, stream: false }),
    });
    if (pullRes.ok) {
      log('info', `Model ${model} pulled successfully.`);
    } else {
      log('warn', `Failed to pull ${model}: ${pullRes.status}. Run manually: ollama pull ${model}`);
    }
  } catch {
    log('warn', `Could not check/pull model ${model}. Run manually: ollama pull ${model}`);
  }
}

function normalizeBackend(value: string | undefined): LocalBackend {
  switch ((value || 'ollama').toLowerCase()) {
    case 'openai':
    case 'openai-compatible':
      return 'openai-compatible';
    case 'lite':
      return 'lite';
    case 'llamacpp':
      return 'llamacpp';
    case 'custom':
      return 'custom';
    case 'auto':
    case 'ollama':
    default:
      return 'ollama';
  }
}

function addLocalLLMOptions(command: Command, defaultBackend: string = 'ollama'): Command {
  return command
    .option('-b, --backend <backend>', 'Local backend: lite, ollama, or openai-compatible', defaultBackend)
    .option('-m, --model <string>', 'Local LLM model name', 'qwen3.5:4b')
    .option('-e, --endpoint <string>', 'Local LLM endpoint', 'http://localhost:11434')
    .option('--embed-model <string>', 'Embedding model name', 'nomic-embed-text')
    .option('--api-key <string>', 'API key for OpenAI-compatible local endpoints');
}

function buildLocalLLMConfig(opts: LocalLLMOptions): Config['local_llm'] {
  const backend = opts.localBackend || opts.backend;
  const model = opts.localModel || opts.model;
  const endpoint = opts.localEndpoint || opts.endpoint;
  const embedModel = opts.localEmbedModel || opts.embedModel;
  const apiKey = opts.localApiKey || opts.apiKey;

  return {
    backend: normalizeBackend(backend),
    model: model || 'qwen3.5:4b',
    endpoint: endpoint || 'http://localhost:11434',
    embed_model: embedModel || 'nomic-embed-text',
    ...(apiKey ? { api_key: apiKey } : {}),
  };
}

async function resolveRuntimeFromOptions(opts: LocalLLMOptions, allowLiteFallback = true) {
  const localConfig = buildLocalLLMConfig(opts);
  const runtime = await resolveLocalLLM(localConfig, { allowLiteFallback });
  return { localConfig, runtime };
}

function printRuntimeNotes(runtime: LocalLLMRuntime, localConfig: Config['local_llm']) {
  for (const note of runtime.notes) {
    log(runtime.mode === 'lite' ? 'warn' : 'info', note);
  }

  if (!runtime.configuredBackendAvailable && runtime.requestedBackend === 'ollama') {
    log('warn', `Install Ollama from https://ollama.com/download or start it at ${localConfig.endpoint}.`);
    log('warn', `For full mode, run: ollama pull ${localConfig.model}`);
    log('warn', `For embeddings, run: ollama pull ${localConfig.embed_model}`);
  }
}

async function prepareRuntime(runtime: LocalLLMRuntime, localConfig: Config['local_llm'], needsChatModel = true) {
  if (runtime.mode !== 'full' || runtime.requestedBackend !== 'ollama') return;
  if (needsChatModel) await ensureOllamaModelPulled(localConfig.endpoint, localConfig.model);
  await ensureOllamaModelPulled(localConfig.endpoint, localConfig.embed_model);
}

/**
 * Query-time retrieval settings come from guardian.config.json. The local LLM
 * runtime only matters here for the default embedder and for the optional
 * generative features.
 */
function buildRetrievalRuntime(runtime: LocalLLMRuntime, localConfig: Config['local_llm'], config: Config = loadConfig()): RetrievalRuntime {
  const retrieval = createRetrievalRuntime({
    retrieval: config.retrieval,
    localLlm: localConfig,
    llm: runtime.llm,
    llmAvailable: runtime.mode === 'full' && runtime.configuredBackendAvailable,
  });
  for (const note of retrieval.notes) log('info', note);
  return retrieval;
}

function needsGenerativeModel(config: Config): boolean {
  return config.retrieval.index_summaries || config.retrieval.query_rewrite;
}

function isZeroEmbedding(embedding: number[] | undefined): boolean {
  return !!embedding && embedding.length > 0 && embedding.every((value) => value === 0);
}

async function runLocalLLMCheck(opts: LocalLLMOptions, autoPullModels: boolean) {
  const { localConfig, runtime } = await resolveRuntimeFromOptions(opts);

  process.stderr.write('Checking local backend...\n');
  process.stderr.write(`  Requested backend: ${localConfig.backend}\n`);
  process.stderr.write(`  Active mode: ${runtime.mode} (${runtime.activeBackend})\n`);

  if (autoPullModels && runtime.requestedBackend === 'ollama' && runtime.configuredBackendAvailable) {
    process.stderr.write('  Ensuring Ollama models are available...\n');
    await prepareRuntime(runtime, localConfig);
  }

  if (!runtime.configuredBackendAvailable) {
    process.stderr.write(`  Configured backend is unavailable at ${localConfig.endpoint}\n`);
    if (runtime.mode === 'lite') {
      process.stderr.write('  Lite mode is ready and will be used automatically.\n');
    }
    if (runtime.requestedBackend === 'ollama') {
      process.stderr.write('  Install: https://ollama.com/download\n');
      process.stderr.write(`  Full mode model: ollama pull ${localConfig.model}\n`);
      process.stderr.write(`  Embeddings model: ollama pull ${localConfig.embed_model}\n`);
    }
    process.stderr.write('\nReady to start in lite mode.\n');
    return;
  }

  if (runtime.mode === 'lite') {
    process.stderr.write('  Lite mode is active by configuration.\n');
    process.stderr.write('  Semantic search and compaction are disabled in this mode.\n');
    process.stderr.write('\nReady to start.\n');
    return;
  }

  process.stderr.write(`  Endpoint: ${localConfig.endpoint}\n`);
  process.stderr.write(`  Testing model: ${localConfig.model}...\n`);
  try {
    const result = await runtime.llm.extractIntent('Fix the login bug in auth.ts');
    process.stderr.write(`  Model: OK (response: "${result.slice(0, 80)}...")\n`);
  } catch (err) {
    process.stderr.write(`  Model: FAILED - ${err instanceof Error ? err.message : String(err)}\n`);
  }

  process.stderr.write(`  Testing embeddings: ${localConfig.embed_model}...\n`);
  try {
    const embeddings = await runtime.llm.embed(['test']);
    const dim = embeddings[0]?.length || 0;
    if (isZeroEmbedding(embeddings[0])) {
      process.stderr.write('  Embeddings: DEGRADED - zero vectors returned, semantic search will fall back to keyword-only behavior\n');
    } else {
      process.stderr.write(`  Embeddings: OK (dim=${dim})\n`);
    }
  } catch (err) {
    process.stderr.write(`  Embeddings: FAILED - ${err instanceof Error ? err.message : String(err)}\n`);
  }

  process.stderr.write('\nReady to start in full mode.\n');
}

async function startMCPServer(opts: LocalLLMOptions & { port?: string; transport?: string }) {
  const { localConfig, runtime } = await resolveRuntimeFromOptions(opts);
  const transport = String(opts.transport || 'http').toLowerCase();
  const fileConfig = loadConfig();

  printRuntimeNotes(runtime, localConfig);
  await prepareRuntime(runtime, localConfig, needsGenerativeModel(fileConfig));
  const retrieval = buildRetrievalRuntime(runtime, localConfig, fileConfig);

  if (transport === 'stdio') {
    const { createMCPStdioServer } = await import('./mcp/stdio.js');
    const stdio = createMCPStdioServer(runtime.llm, process.stdin, process.stdout, retrieval);
    await stdio.start();
    log('info', 'MCP stdio server started');
    log('info', `Mode: ${runtime.mode} (${runtime.activeBackend})`);
    log('info', 'Configure your client with a launch command such as: context-guardian stdio');
    return;
  }

  if (!process.stdin.isTTY) {
    // A client that spawns this process and waits for a stdio handshake would hang until it times out.
    log('warn', 'Starting the HTTP MCP server, but stdin is not a terminal. If a client launched this command and expects stdio, it will time out: use `context-guardian stdio` (or `--transport stdio`) in its config.');
  }
  const { createMCPServer } = await import('./mcp/server.js');
  const { serve } = await import('@hono/node-server');
  const { app } = createMCPServer(runtime.llm, retrieval);
  const port = Number(opts.port || '9120');
  serve({ fetch: app.fetch, port }, () => {
    log('info', `MCP server listening on http://localhost:${port}/mcp`);
    log('info', `Mode: ${runtime.mode} (${runtime.activeBackend})`);
    log('info', `Add to your MCP client: { "url": "http://localhost:${port}/mcp" }`);
  });
}

const program = new Command();

program
  .name('context-guardian')
  .description('MCP server that gives coding agents context-aware retrieval instead of flat context dumps.')
  .version(APP_VERSION);

addLocalLLMOptions(
  program
    .command('start')
    .description('Start the Context Guardian proxy (advanced/experimental)')
    .option('-p, --port <number>', 'Proxy port', '9119')
    .option('-t, --threshold <number>', 'Token threshold for interception', '8000')
    .option('-v, --verbose', 'Enable verbose logging', false)
    .option('--budget <number>', 'Max tokens in rewritten requests', '4000'),
).action(async (opts) => {
  const config = loadConfig({
    port: Number(opts.port),
    threshold_tokens: Number(opts.threshold),
    context_budget: Number(opts.budget),
    verbose: opts.verbose,
    local_llm: buildLocalLLMConfig(opts),
  });

  setVerbose(config.verbose);

  const { localConfig, runtime } = await resolveRuntimeFromOptions(config.local_llm);
  printRuntimeNotes(runtime, localConfig);
  await prepareRuntime(runtime, localConfig);

  const { SessionStore } = await import('./index/session-store.js');
  const sessionStore = new SessionStore();
  await sessionStore.ensureReady();
  sessionStore.pruneOldSessions(7);
  log('info', `Session: ${sessionStore.currentSessionId}`);

  const stats = createStats();
  const app = createProxyServer(config, runtime.llm, stats, sessionStore, buildRetrievalRuntime(runtime, localConfig, config));

  printBanner(config, runtime);

  const { serve } = await import('@hono/node-server');
  serve({ fetch: app.fetch, port: config.port }, (info) => {
    log('info', `Proxy listening on http://localhost:${info.port}`);
  });
});

program
  .command('eval')
  .description('A/B evaluation: run same prompt with and without interception, compare results')
  .requiredOption('--prompt <text>', 'The prompt to test')
  .option('--model <string>', 'Cloud model to test against', 'gpt-4o-mini')
  .option('--threshold <number>', 'Token threshold', '100')
  .option('--local-backend <backend>', 'Local backend: ollama, openai-compatible, or lite', 'ollama')
  .option('--local-model <string>', 'Local LLM model name', 'qwen3.5:4b')
  .option('--local-endpoint <string>', 'Local LLM endpoint', 'http://localhost:11434')
  .option('--local-embed-model <string>', 'Embedding model name', 'nomic-embed-text')
  .option('--local-api-key <string>', 'API key for OpenAI-compatible local endpoints')
  .action(async (opts) => {
  const { analyzeRequest, extractRawContent, countTokens } = await import('./proxy/interceptor.js');
  const { rewriteRequest } = await import('./proxy/rewriter.js');
  const { VectorStore } = await import('./index/store.js');

  const config = loadConfig({
    threshold_tokens: Number(opts.threshold),
    local_llm: buildLocalLLMConfig(opts),
  });
  const { runtime } = await resolveLocalLLM(config.local_llm).then((value) => ({ runtime: value }));
  const store = new VectorStore();

  const prompt = opts.prompt;
  const tokenCount = countTokens(prompt);
  process.stderr.write(`\nPrompt: ${prompt.slice(0, 100)}${prompt.length > 100 ? '...' : ''}\n`);
  process.stderr.write(`Tokens: ${tokenCount}\n`);
  process.stderr.write(`Local mode: ${runtime.mode} (${runtime.activeBackend})\n\n`);

  process.stderr.write('--- WITHOUT PROXY (raw) ---\n');
  process.stderr.write(`Would send ${tokenCount} tokens directly to ${opts.model}\n\n`);

  process.stderr.write('--- WITH PROXY (intercepted) ---\n');
  const messages = [{ role: 'user', content: prompt }];
  const rawContent = extractRawContent(messages);
  const decision = analyzeRequest(messages, config.threshold_tokens, config.intercept_policy);

  if (!decision.shouldIntercept) {
    process.stderr.write(`Would passthrough unchanged (semantic score ${decision.signals.semanticScore}).\n`);
    return;
  }

  process.stderr.write(`Route mode: ${decision.mode} (${decision.reasons.join(', ') || 'threshold'})\n`);

  const rewrite = await rewriteRequest(rawContent, messages, runtime.llm, store, config.tools, config.context_budget, {
    routeMode: decision.mode,
    decisionReasons: decision.reasons,
  });

  process.stderr.write(`\nGoal extracted: "${rewrite.goal}"\n`);
  process.stderr.write(`Task profile: intent=${rewrite.taskProfile.intentType} scope=${rewrite.taskProfile.scopeClass} files=${rewrite.taskProfile.estimatedFiles.min}-${rewrite.taskProfile.estimatedFiles.max} tools=${rewrite.taskProfile.estimatedToolCalls.min}-${rewrite.taskProfile.estimatedToolCalls.max} corpus=${rewrite.taskProfile.corpusStatus}${rewrite.taskProfile.bootstrapNeeded ? ' bootstrap=yes' : ''}\n`);
  process.stderr.write(`Deterministic bootstrap: ${rewrite.bootstrap.ran ? `yes (${rewrite.bootstrap.toolNames.join(', ')})` : 'no'}\n`);
  process.stderr.write(`Rewrite ROI: ${rewrite.roi.shouldRewrite ? 'use rewrite' : 'prefer passthrough'} (${rewrite.roi.reason})\n`);
  process.stderr.write(`Chunks indexed: ${rewrite.chunksIndexed}\n`);
  process.stderr.write(`Token reduction: ${rewrite.inputTokens} -> ${rewrite.outputTokens} (${Math.round((1 - rewrite.outputTokens / rewrite.inputTokens) * 100)}%)\n`);
  process.stderr.write(`Tools injected: ${rewrite.toolNames.join(', ')}\n`);
  process.stderr.write(`Timing: intent=${rewrite.timingMs.intent.toFixed(0)}ms classify=${rewrite.timingMs.classification.toFixed(0)}ms embed=${rewrite.timingMs.embedding.toFixed(0)}ms total=${rewrite.timingMs.total.toFixed(0)}ms\n`);
  process.stderr.write(`\n--- REWRITTEN SYSTEM PROMPT ---\n${rewrite.messages[0].content}\n`);
  process.stderr.write(`\n--- REWRITTEN USER PROMPT ---\n${rewrite.messages[1].content}\n`);
  });

addLocalLLMOptions(
  program
    .command('dry-run')
    .description('Show what would be rewritten for a given input file, without forwarding to cloud')
    .requiredOption('--file <path>', 'Path to a file containing the raw content to analyze')
    .option('-t, --threshold <number>', 'Token threshold', '100'),
).action(async (opts) => {
  const { readFileSync } = await import('node:fs');
  const { countTokens } = await import('./proxy/interceptor.js');
  const { rewriteRequest } = await import('./proxy/rewriter.js');
  const { VectorStore } = await import('./index/store.js');

  const config = loadConfig({
    threshold_tokens: Number(opts.threshold),
    local_llm: buildLocalLLMConfig(opts),
  });
  const { runtime } = await resolveLocalLLM(config.local_llm).then((value) => ({ runtime: value }));
  const store = new VectorStore();

  let content: string;
  try {
    content = readFileSync(opts.file, 'utf-8');
  } catch {
    process.stderr.write(`Cannot read file: ${opts.file}\n`);
    process.exit(1);
  }

  const tokenCount = countTokens(content);
  process.stderr.write(`File: ${opts.file} (${tokenCount} tokens)\n`);
  process.stderr.write(`Local mode: ${runtime.mode} (${runtime.activeBackend})\n\n`);

  const messages = [{ role: 'user' as const, content }];
  const rewrite = await rewriteRequest(content, messages, runtime.llm, store, config.tools, config.context_budget);

  process.stderr.write(`Goal: "${rewrite.goal}"\n`);
  process.stderr.write(`Task profile: intent=${rewrite.taskProfile.intentType} scope=${rewrite.taskProfile.scopeClass} files=${rewrite.taskProfile.estimatedFiles.min}-${rewrite.taskProfile.estimatedFiles.max} tools=${rewrite.taskProfile.estimatedToolCalls.min}-${rewrite.taskProfile.estimatedToolCalls.max} corpus=${rewrite.taskProfile.corpusStatus}${rewrite.taskProfile.bootstrapNeeded ? ' bootstrap=yes' : ''}\n`);
  process.stderr.write(`Deterministic bootstrap: ${rewrite.bootstrap.ran ? `yes (${rewrite.bootstrap.toolNames.join(', ')})` : 'no'}\n`);
  process.stderr.write(`Rewrite ROI: ${rewrite.roi.shouldRewrite ? 'use rewrite' : 'prefer passthrough'} (${rewrite.roi.reason})\n`);
  process.stderr.write(`Chunks: ${rewrite.chunksIndexed}\n`);
  process.stderr.write(`Reduction: ${rewrite.inputTokens} -> ${rewrite.outputTokens} tokens (${Math.round((1 - rewrite.outputTokens / rewrite.inputTokens) * 100)}%)\n`);
  process.stderr.write(`Timing: ${rewrite.timingMs.total.toFixed(0)}ms total\n\n`);

  process.stdout.write(JSON.stringify({
    goal: rewrite.goal,
    taskProfile: rewrite.taskProfile,
    bootstrap: rewrite.bootstrap,
    roi: rewrite.roi,
    messages: rewrite.messages,
    tools: rewrite.toolNames,
    timing: rewrite.timingMs,
  }, null, 2));
  process.stdout.write('\n');
});

addLocalLLMOptions(
  program
    .command('import-repo')
    .description('Import a local or remote repository with Repomix, index it locally, and print structure previews')
    .argument('[path]', 'Local directory to import', '.')
    .option('--remote <url>', 'Remote repository URL or owner/repo shorthand')
    .option('--remote-branch <name>', 'Specific branch, tag, or commit for remote imports')
    .option('--include <patterns>', 'Comma-separated glob include patterns')
    .option('--ignore <patterns>', 'Comma-separated glob ignore patterns')
    .option('--compress', 'Use Repomix compression to keep only essential structure', false)
    .option('--include-diffs', 'Include git diff content in the imported payload', false)
    .option('--include-logs', 'Include recent git logs in the imported payload', false)
    .option('--include-logs-count <number>', 'Number of commits to include with --include-logs', '20')
    .option('--remove-comments', 'Strip code comments before importing', false)
    .option('--remove-empty-lines', 'Strip blank lines before importing', false)
    .option('--disable-security-check', 'Skip Repomix security checks', false)
    .option('--disable-advisory-security-scan', 'Skip optional advisory secret scanning for local imports', false),
).action(async (pathArg, opts) => {
  const { VectorStore } = await import('./index/store.js');

  const { localConfig, runtime } = await resolveRuntimeFromOptions(opts);
  printRuntimeNotes(runtime, localConfig);
  await prepareRuntime(runtime, localConfig);

  if (opts.remote && pathArg && pathArg !== '.') {
    process.stderr.write('Provide either a local path argument or --remote, not both.\n');
    process.exit(1);
  }

  const repoImport = getTool('repo_import');
  const fileTree = getTool('file_tree');
  const repoMap = getTool('repo_map');
  if (!repoImport || !fileTree || !repoMap) {
    process.stderr.write('Required tools are not registered.\n');
    process.exit(1);
  }

  const store = new VectorStore();
  const ctx = { store, llm: runtime.llm, retrieval: buildRetrievalRuntime(runtime, localConfig) };
  const toolArgs: Record<string, unknown> = {
    path: opts.remote ? undefined : pathArg,
    remote: opts.remote,
    remote_branch: opts.remoteBranch,
    include: opts.include,
    ignore: opts.ignore,
    compress: opts.compress,
    include_diffs: opts.includeDiffs,
    include_logs: opts.includeLogs,
    include_logs_count: Number(opts.includeLogsCount) || 20,
    remove_comments: opts.removeComments,
    remove_empty_lines: opts.removeEmptyLines,
    disable_security_check: opts.disableSecurityCheck,
    disable_advisory_security_scan: opts.disableAdvisorySecurityScan,
  };

  const importSummary = await repoImport.handler(toolArgs, ctx);
  process.stderr.write(`${importSummary}\n\n`);

  const treePreview = await fileTree.handler({ limit: 40 }, ctx);
  process.stderr.write(`${treePreview}\n\n`);

  const mapPreview = await repoMap.handler({ limit_files: 12, limit_symbols: 20 }, ctx);
  process.stderr.write(`${mapPreview}\n`);
});

program
  .command('init')
  .description('Generate a guardian.config.json in the current directory')
  .action(async () => {
    const { writeFileSync, existsSync } = await import('node:fs');
    const path = 'guardian.config.json';
    if (existsSync(path)) {
      process.stderr.write(`${path} already exists. Delete it first to regenerate.\n`);
      process.exit(1);
    }
    const defaultConfig = {
      port: 9119,
      threshold_tokens: 8000,
      context_budget: 4000,
      intercept_policy: {
        signal_score_threshold: 3,
        min_context_shape_tokens: 600,
        min_context_shape_lines: 60,
        large_message_tokens: 1400,
        total_line_trigger: 80,
        log_line_trigger: 60,
        stacktrace_line_trigger: 10,
        error_line_trigger: 8,
        code_line_trigger: 140,
        path_hint_trigger: 6,
      },
      local_llm: {
        backend: 'ollama',
        model: 'qwen3.5:4b',
        endpoint: 'http://localhost:11434',
        embed_model: 'nomic-embed-text',
      },
      retrieval: {
        embedder: { provider: 'auto' },
        reranker: { provider: 'none' },
        rrf_k: 60,
        candidate_pool: 50,
        index_summaries: false,
        query_rewrite: false,
      },
      cloud: {
        openai_base: 'https://api.openai.com/v1',
        anthropic_base: 'https://api.anthropic.com',
      },
      tools: ['search', 'log_search', 'file_read', 'grep', 'summary', 'repo_map', 'file_tree', 'symbol_find', 'git_diff', 'test_failures', 'run_checks'],
      tool_policy: {
        allow_execution: true,
        allowed_execute_tools: ['run_checks', 'test_failures'],
      },
      verbose: false,
    };
    writeFileSync(path, JSON.stringify(defaultConfig, null, 2) + '\n');
    process.stderr.write(`Created ${path}\n`);
  });

addLocalLLMOptions(
  program
    .command('mcp')
    .description('Start an MCP server over HTTP on a port (default 9120). Clients that launch the server themselves (Claude Code, Cursor, Codex, .mcp.json) need `context-guardian stdio` instead')
    .option('-p, --port <number>', 'MCP server port', '9120')
    .option('--transport <transport>', 'MCP transport: http or stdio', 'http'),
).action(startMCPServer);

addLocalLLMOptions(
  program
    .command('stdio')
    .description('Start an MCP server on stdin/stdout (defaults to fast BM25 lite mode; pass --backend ollama for local embeddings). Use this command in .mcp.json, `claude mcp add` and other configs where the client spawns the process'),
  'lite',
).action(async (opts) => {
  await startMCPServer({ ...opts, transport: 'stdio' });
});

addLocalLLMOptions(
  program
    .command('sync')
    .description('Index a project and keep it current: only added, changed and deleted files are re-read')
    .argument('[path]', 'Project directory', '.')
    .option('--full', 'Re-read and re-index every file', false)
    .option('--json', 'Print the sync report as JSON', false)
    .option('--builtin-secrets-only', 'Skip Gitleaks and use only the built-in redaction rules', false),
).action(async (pathArg, opts) => {
  const { VectorStore } = await import('./index/store.js');
  const { syncWorkspace, describeSync } = await import('./workspace/sync.js');
  const { resolve } = await import('node:path');

  const { localConfig, runtime } = await resolveRuntimeFromOptions(opts);
  const retrieval = buildRetrievalRuntime(runtime, localConfig);
  // The CLI process is short lived: it keeps the manifest and embedding cache current but does not need the chunks in memory.
  const report = await syncWorkspace({
    root: resolve(pathArg),
    store: new VectorStore(),
    embedder: retrieval.embedder,
    hydrate: false,
    full: opts.full,
    secrets: opts.builtinSecretsOnly ? 'builtin' : 'auto',
  });
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stderr.write(`${describeSync(report)}\n`);
  }
});

addLocalLLMOptions(
  program
    .command('doctor')
    .description('Check the local setup (SQLite, index, embedder, ast-grep, Gitleaks) and print copy-paste MCP configs')
    .option('--json', 'Print the report as JSON', false)
    .option('-p, --port <number>', 'MCP HTTP port to use in snippets', '9120'),
).action(async (opts) => {
  const { runDoctor, formatDoctor } = await import('./doctor.js');
  const { default: chalk } = await import('chalk');
  const config = loadConfig();
  const report = await runDoctor({
    config,
    endpoint: opts.endpoint !== 'http://localhost:11434' ? opts.endpoint : undefined,
    embedModel: opts.embedModel !== 'nomic-embed-text' ? opts.embedModel : undefined,
    port: Number(opts.port) || 9120,
  });
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const colors = { ok: chalk.green, warn: chalk.yellow, fail: chalk.red, info: chalk.dim } as const;
    process.stdout.write(`${formatDoctor(report, (status, text) => colors[status](text))}\n`);
  }
  if (!report.healthy) process.exit(1);
});

program
  .command('sessions')
  .description('List recent proxy sessions with chunk counts')
  .option('-l, --limit <number>', 'Number of sessions to show', '20')
  .action(async (opts) => {
    const { SessionStore } = await import('./index/session-store.js');
    const store = new SessionStore();
    await store.ensureReady();
    const sessions = store.listSessions(Number(opts.limit));
    store.close();

    if (sessions.length === 0) {
      process.stderr.write('No sessions found. Start the proxy to create sessions.\n');
      return;
    }

    process.stderr.write(`\n  Recent sessions (${sessions.length}):\n\n`);
    for (const s of sessions) {
      const goal = s.goal ? ` -- ${s.goal.slice(0, 60)}` : '';
      process.stderr.write(`  ${s.id}  chunks:${s.chunkCount}  reqs:${s.requestCount}  ${s.lastActive}${goal}\n`);
    }
    process.stderr.write('\n');
  });

addLocalLLMOptions(
  program
    .command('compact')
    .description('Manually compact a session into core memory state')
    .option('-s, --session <id>', 'Session ID to compact (defaults to most recent)'),
).action(async (opts) => {
  const { SessionStore } = await import('./index/session-store.js');
  const { manualCompact } = await import('./proxy/compaction.js');

  const bootstrap = new SessionStore();
  await bootstrap.ensureReady();
  const recent = bootstrap.listSessions(1);
  const targetSessionId = opts.session || recent[0]?.id;
  bootstrap.close();

  if (!targetSessionId) {
    process.stderr.write('No sessions found. Start the proxy first to collect session data.\n');
    process.exit(1);
  }

  const store = new SessionStore(targetSessionId);
  await store.ensureReady();

  const { runtime } = await resolveRuntimeFromOptions(opts);
  const recentChunks = store.getRecentChunks(200).map((c) => `[chunk:${c.label}] ${c.text.slice(0, 600)}`);
  const hotToolResults = store.getHotToolResults(20).map((r) => `[tool:${r.toolName}] query="${r.query}" ${r.result.slice(0, 600)}`);
  const sourceText = [...recentChunks, ...hotToolResults].join('\n---\n');

  const result = await manualCompact(store, runtime.llm, sourceText, targetSessionId);
  if (!result.compacted) {
    process.stderr.write(`Compaction skipped: ${result.summaryMessage || 'insufficient session data'}\n`);
    store.close();
    return;
  }

  process.stderr.write(`Compacted session: ${targetSessionId}\n\n`);
  process.stderr.write(`${store.formatCoreMemoryBlock(targetSessionId)}\n\n`);
  store.close();
});

addLocalLLMOptions(
  program
    .command('setup')
    .description('Prepare local full mode when available, otherwise confirm lite mode fallback'),
).action(async (opts) => {
  await runLocalLLMCheck(opts, true);
});

addLocalLLMOptions(
  program
    .command('check')
    .description('Check local model backend availability and whether full or lite mode will be used'),
).action(async (opts) => {
  await runLocalLLMCheck(opts, false);
});

if (process.argv.length <= 2) {
  process.argv.push('mcp');
}

program.parse();
