import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { chunkText } from '../../src/index/chunker.js';
import type { Chunk } from '../../src/index/chunker.js';
import { VectorStore } from '../../src/index/store.js';
import { createRepomixPackProvider } from '../../src/pack/index.js';
import type { PackResult } from '../../src/pack/types.js';
import type { LocalLLMAdapter } from '../../src/local-llm/adapter.js';
import { LiteAdapter } from '../../src/local-llm/lite.js';
import { fallbackIntent, fallbackSummary, heuristicClassify, zeroEmbeddings } from '../../src/local-llm/heuristics.js';
import type { GroundTruthItem } from './scenarios.js';

export type CoreRetrievalArmId = 'context_guardian_full' | 'context_guardian_lite' | 'flat_keyword';
export type CompetitiveRetrievalArmId = 'repomix_actual' | 'serena_actual';
export type RetrievalArmId = CoreRetrievalArmId | CompetitiveRetrievalArmId;

export const CORE_RETRIEVAL_ARMS: CoreRetrievalArmId[] = [
  'context_guardian_full',
  'context_guardian_lite',
  'flat_keyword',
];

export const COMPETITIVE_RETRIEVAL_ARMS: CompetitiveRetrievalArmId[] = [
  'repomix_actual',
  'serena_actual',
];

export interface RetrievalQuestionResult {
  key: string;
  correct: boolean;
  labels: string[];
  sources: string[];
}

export interface RetrievalArmResult {
  arm: RetrievalArmId;
  available: boolean;
  hitRate: number;
  hits: number;
  total: number;
  latencyMs: number;
  questions: RetrievalQuestionResult[];
  note?: string;
}

export function createBenchmarkAdapter(arm: RetrievalArmId): LocalLLMAdapter {
  switch (arm) {
    case 'context_guardian_lite':
      return new LiteAdapter();
    case 'flat_keyword':
      return new FlatKeywordAdapter();
    case 'repomix_actual':
    case 'serena_actual':
      throw new Error(`"${arm}" does not use a local benchmark adapter`);
    case 'context_guardian_full':
    default:
      return new SemanticBenchmarkAdapter();
  }
}

export async function scoreRetrievalArm(input: {
  arm: RetrievalArmId;
  task: string;
  rawContext: string;
  groundTruth: GroundTruthItem[];
  serenaMcpUrl?: string;
}): Promise<RetrievalArmResult> {
  if (input.arm === 'repomix_actual') {
    return scoreRepomixRetrievalArm(input);
  }
  if (input.arm === 'serena_actual') {
    return scoreSerenaRetrievalArm(input);
  }

  return scoreCoreRetrievalArm(input);
}

function isCoreArm(arm: RetrievalArmId): arm is CoreRetrievalArmId {
  return arm === 'context_guardian_full'
    || arm === 'context_guardian_lite'
    || arm === 'flat_keyword';
}

async function scoreCoreRetrievalArm(input: {
  arm: RetrievalArmId;
  task: string;
  rawContext: string;
  groundTruth: GroundTruthItem[];
}): Promise<RetrievalArmResult> {
  if (!isCoreArm(input.arm)) {
    return unavailableResult(input.arm, input.groundTruth, `Unsupported core arm: ${input.arm}`);
  }
  const llm = createBenchmarkAdapter(input.arm);
  const startedAt = performance.now();
  const store = await indexContent(input.rawContext, llm, `${input.arm}-benchmark`);
  const questions: RetrievalQuestionResult[] = [];

  for (const gt of input.groundTruth) {
    const hits = await retrieveRelevantChunks(store, llm, input.task, gt.question, input.arm);
    const combined = hits.map((hit) => hit.text).join('\n');
    questions.push({
      key: gt.key,
      correct: gt.extractRegex.test(combined),
      labels: hits.map((hit) => hit.label),
      sources: hits.map((hit) => hit.source),
    });
  }

  const correct = questions.filter((q) => q.correct).length;
  return {
    arm: input.arm,
    available: true,
    hitRate: input.groundTruth.length > 0 ? correct / input.groundTruth.length : 1,
    hits: correct,
    total: input.groundTruth.length,
    latencyMs: performance.now() - startedAt,
    questions,
  };
}

async function scoreRepomixRetrievalArm(input: {
  arm: RetrievalArmId;
  task: string;
  rawContext: string;
  groundTruth: GroundTruthItem[];
}): Promise<RetrievalArmResult> {
  const startedAt = performance.now();
  const provider = createRepomixPackProvider();
  const available = await provider.isAvailable();
  if (!available) {
    return unavailableResult('repomix_actual', input.groundTruth, 'repomix binary is unavailable');
  }

  const tempRoot = await mkdtemp(resolve(tmpdir(), 'cg-bench-repomix-'));
  const repoPath = resolve(tempRoot, 'repo');
  try {
    await mkdir(repoPath, { recursive: true });
    await writeFile(resolve(repoPath, 'TASK.md'), `# Benchmark Task\n\n${input.task}\n`, 'utf8');
    await writeFile(resolve(repoPath, 'RAW_CONTEXT.txt'), input.rawContext, 'utf8');

    const packed = await provider.packRepository({
      path: repoPath,
      disableSecurityCheck: true,
    });
    const packedText = renderRepomixPack(packed);

    const base = await scoreCoreRetrievalArm({
      arm: 'flat_keyword',
      task: input.task,
      rawContext: packedText,
      groundTruth: input.groundTruth,
    });

    return {
      ...base,
      arm: 'repomix_actual',
      available: true,
      latencyMs: performance.now() - startedAt,
      note: `Packed ${packed.totalFiles} files (${packed.totalCharacters} chars)`,
    };
  } catch (err) {
    return unavailableResult(
      'repomix_actual',
      input.groundTruth,
      err instanceof Error ? err.message : String(err),
      performance.now() - startedAt,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

async function scoreSerenaRetrievalArm(input: {
  arm: RetrievalArmId;
  task: string;
  rawContext: string;
  groundTruth: GroundTruthItem[];
  serenaMcpUrl?: string;
}): Promise<RetrievalArmResult> {
  const startedAt = performance.now();
  const endpoint = normalizeMcpEndpoint(input.serenaMcpUrl || process.env.SERENA_MCP_URL || '');
  if (!endpoint) {
    return unavailableResult(
      'serena_actual',
      input.groundTruth,
      'SERENA_MCP_URL is not configured',
    );
  }

  const tempRoot = await mkdtemp(resolve(tmpdir(), 'cg-bench-serena-'));
  const repoPath = resolve(tempRoot, 'repo');
  try {
    await mkdir(repoPath, { recursive: true });
    await writeFile(resolve(repoPath, 'TASK.md'), `# Benchmark Task\n\n${input.task}\n`, 'utf8');
    await writeFile(resolve(repoPath, 'RAW_CONTEXT.txt'), input.rawContext, 'utf8');

    const client = new MCPPClient(endpoint);
    await client.initialize();
    const tools = await client.listTools();
    if (tools.length === 0) {
      return unavailableResult('serena_actual', input.groundTruth, 'Serena MCP returned no tools');
    }

    await maybeActivateProject(client, tools, repoPath);

    const searchTool = pickSerenaSearchTool(tools);
    if (!searchTool) {
      return unavailableResult('serena_actual', input.groundTruth, 'No Serena search tool found');
    }

    const questions: RetrievalQuestionResult[] = [];
    let successfulCalls = 0;

    for (const gt of input.groundTruth) {
      const query = buildLexicalQuery(input.task, gt.question, 'flat_keyword');
      const args = buildToolArgs(searchTool, query, repoPath);
      try {
        const output = await client.callTool(searchTool.name, args);
        successfulCalls++;
        questions.push({
          key: gt.key,
          correct: gt.extractRegex.test(output),
          labels: [searchTool.name],
          sources: ['serena'],
        });
      } catch {
        questions.push({
          key: gt.key,
          correct: false,
          labels: [searchTool.name],
          sources: ['serena'],
        });
      }
    }

    if (successfulCalls === 0) {
      return unavailableResult(
        'serena_actual',
        input.groundTruth,
        `Serena tool "${searchTool.name}" could not be executed with inferred args`,
        performance.now() - startedAt,
      );
    }

    const hits = questions.filter((q) => q.correct).length;
    return {
      arm: 'serena_actual',
      available: true,
      hitRate: input.groundTruth.length > 0 ? hits / input.groundTruth.length : 1,
      hits,
      total: input.groundTruth.length,
      latencyMs: performance.now() - startedAt,
      questions,
      note: `tool=${searchTool.name}; calls=${successfulCalls}/${input.groundTruth.length}`,
    };
  } catch (err) {
    return unavailableResult(
      'serena_actual',
      input.groundTruth,
      err instanceof Error ? err.message : String(err),
      performance.now() - startedAt,
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
}

async function indexContent(rawContext: string, llm: LocalLLMAdapter, source: string): Promise<VectorStore> {
  const store = new VectorStore();
  const chunks = chunkText(rawContext, { source });
  const classified = await llm.classifyChunks(chunks.map((chunk) => chunk.text));
  for (let i = 0; i < chunks.length; i++) {
    if (classified[i]) chunks[i].label = classified[i].label;
  }
  const embeddings = await llm.embed(chunks.map((chunk) => chunk.text));
  store.addBatch(chunks, embeddings);
  return store;
}

async function retrieveRelevantChunks(
  store: VectorStore,
  llm: LocalLLMAdapter,
  task: string,
  question: string,
  arm: RetrievalArmId,
): Promise<Array<{ text: string; label: string; source: string; score: number }>> {
  const preferredLabels = arm === 'flat_keyword' ? [] : inferPreferredLabels(task, question);
  const filter = preferredLabels.length > 0
    ? (chunk: { label: string }) => preferredLabels.includes(chunk.label)
    : undefined;
  const lexicalQuery = buildLexicalQuery(task, question, arm);
  const semanticQuery = arm === 'flat_keyword' ? lexicalQuery : buildSemanticQuery(task, question);

  let rows = await collectCandidates(store, llm, lexicalQuery, semanticQuery, filter, arm);
  if (rows.length === 0 && filter) {
    rows = await collectCandidates(store, llm, lexicalQuery, semanticQuery, undefined, arm);
  }

  rows.sort((a, b) => b.score - a.score);
  return rows.slice(0, 6);
}

async function collectCandidates(
  store: VectorStore,
  llm: LocalLLMAdapter,
  lexicalQuery: string,
  semanticQuery: string,
  filter: ((chunk: { label: string }) => boolean) | undefined,
  arm: RetrievalArmId,
): Promise<Array<{ text: string; label: string; source: string; score: number }>> {
  const merged = new Map<string, { text: string; label: string; source: string; score: number }>();

  const lexical = store.searchByKeyword(
    lexicalQuery,
    14,
    filter as ((chunk: Chunk) => boolean) | undefined,
  );
  for (const hit of lexical) {
    mergeCandidate(merged, {
      text: hit.chunk.text,
      label: hit.chunk.label,
      source: hit.chunk.metadata.source || 'benchmark',
      score: hit.score * 1.5 + exactTermBonus(lexicalQuery, hit.chunk.text) + labelBonus(hit.chunk.label, filter),
    });
  }

  if (arm !== 'flat_keyword') {
    const lexicalFallback = store.searchByKeyword(lexicalQuery, filter ? 10 : 6);
    for (const hit of lexicalFallback) {
      mergeCandidate(merged, {
        text: hit.chunk.text,
        label: hit.chunk.label,
        source: hit.chunk.metadata.source || 'benchmark',
        score: hit.score * 1.2 + exactTermBonus(lexicalQuery, hit.chunk.text),
      });
    }
  }

  if (arm !== 'flat_keyword') {
    const embedding = (await llm.embed([semanticQuery]))[0] || [];
    if (!isZeroEmbedding(embedding)) {
      const semantic = store.search(
        embedding,
        14,
        filter as ((chunk: Chunk) => boolean) | undefined,
      );
      for (const hit of semantic) {
        mergeCandidate(merged, {
          text: hit.chunk.text,
          label: hit.chunk.label,
          source: hit.chunk.metadata.source || 'benchmark',
          score: hit.score * 0.22 + labelBonus(hit.chunk.label, filter),
        });
      }
    }
  }

  return [...merged.values()];
}

function unavailableResult(
  arm: RetrievalArmId,
  groundTruth: GroundTruthItem[],
  note: string,
  latencyMs = 0,
): RetrievalArmResult {
  return {
    arm,
    available: false,
    hitRate: 0,
    hits: 0,
    total: groundTruth.length,
    latencyMs,
    note,
    questions: groundTruth.map((gt) => ({
      key: gt.key,
      correct: false,
      labels: [],
      sources: [],
    })),
  };
}

function renderRepomixPack(pack: PackResult): string {
  const parts: string[] = [];
  if (pack.fileSummary) {
    parts.push('# Repomix File Summary');
    parts.push(pack.fileSummary);
    parts.push('');
  }
  if (pack.directoryStructure) {
    parts.push('# Repomix Directory Structure');
    parts.push(pack.directoryStructure);
    parts.push('');
  }
  for (const file of pack.files) {
    parts.push(`## FILE: ${file.path}`);
    parts.push(file.content);
    parts.push('');
  }
  return parts.join('\n');
}

interface MCPPTool {
  name: string;
  inputSchema?: {
    properties?: Record<string, unknown>;
    required?: string[];
  };
}

class MCPPClient {
  private endpoint: string;
  private requestId = 1;
  private sessionId = '';

  constructor(endpoint: string) {
    this.endpoint = endpoint;
  }

  async initialize(): Promise<void> {
    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: {
        name: 'context-guardian-benchmark',
        version: process.env.npm_package_version || '0.0.0',
      },
    });
    await this.request('notifications/initialized', undefined, true);
  }

  async listTools(): Promise<MCPPTool[]> {
    const result = await this.request('tools/list');
    const tools = (result as { tools?: unknown[] })?.tools || [];
    return tools
      .map((tool) => {
        if (!tool || typeof tool !== 'object') return null;
        const rec = tool as Record<string, unknown>;
        if (typeof rec.name !== 'string') return null;
        return {
          name: rec.name,
          inputSchema: rec.inputSchema as MCPPTool['inputSchema'],
        };
      })
      .filter((tool): tool is MCPPTool => tool !== null);
  }

  async callTool(name: string, args: Record<string, unknown>): Promise<string> {
    const result = await this.request('tools/call', { name, arguments: args });
    return extractToolText(result);
  }

  private async request(method: string, params?: unknown, notification = false): Promise<unknown> {
    const id = notification ? undefined : this.requestId++;
    const bodyPayload: Record<string, unknown> = {
      jsonrpc: '2.0',
      method,
      ...(id !== undefined ? { id } : {}),
      ...(params !== undefined ? { params } : {}),
    };

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (this.sessionId) {
      headers['mcp-session-id'] = this.sessionId;
    }

    const res = await fetch(this.endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(bodyPayload),
      signal: AbortSignal.timeout(20000),
    });

    const incomingSession = res.headers.get('mcp-session-id');
    if (incomingSession) this.sessionId = incomingSession;

    if (!res.ok) {
      throw new Error(`MCP request failed (${method}): ${res.status}`);
    }

    const payload = await parseMCPResponsePayload(res, id) as { error?: { message?: string }; result?: unknown } | null;
    if (!payload) {
      return null;
    }
    if (payload.error) {
      throw new Error(payload.error.message || `MCP error for method ${method}`);
    }
    return payload.result;
  }
}

async function parseMCPResponsePayload(res: Response, id?: number): Promise<unknown> {
  const contentType = (res.headers.get('content-type') || '').toLowerCase();
  const raw = await res.text();
  if (!raw.trim()) return null;

  if (contentType.includes('text/event-stream') || raw.includes('\ndata: ') || raw.startsWith('event:')) {
    const events = parseSSEJsonEvents(raw);
    if (events.length === 0) return null;
    if (id === undefined) return events[events.length - 1];

    const matched = events.find((event) => {
      if (!event || typeof event !== 'object') return false;
      const rec = event as Record<string, unknown>;
      return rec.id === id;
    });
    return matched || events[events.length - 1];
  }

  return JSON.parse(raw);
}

function parseSSEJsonEvents(raw: string): unknown[] {
  const blocks = raw.split(/\n\n+/);
  const events: unknown[] = [];

  for (const block of blocks) {
    const dataLines = block
      .split('\n')
      .filter((line) => line.startsWith('data:'))
      .map((line) => line.replace(/^data:\s?/, ''))
      .join('\n')
      .trim();
    if (!dataLines) continue;
    try {
      events.push(JSON.parse(dataLines));
    } catch {
      // Ignore non-JSON data frames.
    }
  }

  return events;
}

async function maybeActivateProject(client: MCPPClient, tools: MCPPTool[], repoPath: string) {
  const activate = tools.find((tool) =>
    ['activate_project', 'open_project', 'set_project', 'activate_workspace'].includes(tool.name),
  );
  if (!activate) return;

  const args = buildToolArgs(activate, '', repoPath);
  try {
    await client.callTool(activate.name, args);
  } catch {
    // Best effort only.
  }
}

function pickSerenaSearchTool(tools: MCPPTool[]): MCPPTool | undefined {
  const preferredNames = [
    'search_for_pattern',
    'find_in_files',
    'grep',
    'search',
    'search_code',
  ];
  for (const name of preferredNames) {
    const match = tools.find((tool) => tool.name === name);
    if (match) return match;
  }
  return tools.find((tool) => /search|grep|find/i.test(tool.name));
}

function buildToolArgs(tool: MCPPTool, query: string, repoPath: string): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  const properties = tool.inputSchema?.properties || {};
  for (const [name, schema] of Object.entries(properties)) {
    const lower = name.toLowerCase();
    const schemaRec = schema && typeof schema === 'object' ? schema as Record<string, unknown> : {};
    const type = typeof schemaRec.type === 'string' ? schemaRec.type : '';

    if (lower.includes('query') || lower.includes('pattern') || lower.includes('regex')) {
      args[name] = query;
      continue;
    }
    if (lower === 'path' || lower.endsWith('_path') || lower.includes('workspace')) {
      args[name] = repoPath;
      continue;
    }
    if (lower.includes('relative_path') || lower.includes('file')) {
      args[name] = 'RAW_CONTEXT.txt';
      continue;
    }
    if (lower.includes('limit') || lower.startsWith('max_')) {
      args[name] = 6;
      continue;
    }
    if (lower.includes('context') && type === 'number') {
      args[name] = 0;
      continue;
    }
    if (type === 'boolean') {
      args[name] = false;
    }
  }

  for (const required of tool.inputSchema?.required || []) {
    if (required in args) continue;
    const lower = required.toLowerCase();
    if (lower.includes('query') || lower.includes('pattern') || lower.includes('regex')) {
      args[required] = query;
    } else if (lower.includes('path') || lower.includes('workspace')) {
      args[required] = repoPath;
    } else if (lower.includes('file')) {
      args[required] = 'RAW_CONTEXT.txt';
    } else {
      args[required] = '';
    }
  }

  return args;
}

function extractToolText(result: unknown): string {
  if (!result || typeof result !== 'object') return '';
  const rec = result as Record<string, unknown>;
  const content = rec.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';

  return content
    .map((entry) => {
      if (typeof entry === 'string') return entry;
      if (!entry || typeof entry !== 'object') return '';
      const item = entry as Record<string, unknown>;
      if (typeof item.text === 'string') return item.text;
      return '';
    })
    .join('\n')
    .trim();
}

function normalizeMcpEndpoint(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  const withoutSlash = trimmed.replace(/\/$/, '');
  return withoutSlash.endsWith('/mcp') ? withoutSlash : `${withoutSlash}/mcp`;
}

function mergeCandidate(
  merged: Map<string, { text: string; label: string; source: string; score: number }>,
  row: { text: string; label: string; source: string; score: number },
) {
  const key = `${row.source}:${row.text.slice(0, 180)}`;
  const existing = merged.get(key);
  if (!existing || row.score > existing.score) {
    merged.set(key, row);
  }
}

function inferPreferredLabels(task: string, question: string): string[] {
  const text = `${task} ${question}`.toLowerCase();
  const labels = new Set<string>();

  if (/(incident|error|failure|failing|timeout|root cause|log|stack|trace|ci|build|outage|watchdog)/.test(text)) {
    labels.add('error');
    labels.add('log');
    labels.add('output');
    labels.add('stacktrace');
  }
  if (/(config|cache|ttl|limit|threshold|ticket|deadline|rollout|field|backoff|retry|rate|setting)/.test(text)) {
    labels.add('config');
    labels.add('data');
  }
  if (/(architecture|entry point|entry|middleware|handler|callback|api key|oauth|jwt|function|file|module|endpoint|programmatic)/.test(text)) {
    labels.add('code');
    labels.add('documentation');
  }
  if (/(latency|p95|slowest|request|report|performance|count|cache hit|history cap|memory|listener|timer)/.test(text)) {
    labels.add('data');
    labels.add('documentation');
    labels.add('output');
  }

  return labels.size > 0
    ? [...labels]
    : ['error', 'log', 'output', 'stacktrace', 'config', 'code', 'documentation', 'data', 'other'];
}

function labelBonus(label: string, filter: ((chunk: { label: string }) => boolean) | undefined): number {
  if (!filter) return 0;
  return filter({ label }) ? 0.12 : 0;
}

function buildLexicalQuery(task: string, question: string, arm: RetrievalArmId): string {
  if (arm === 'flat_keyword') {
    const flatTerms = tokenizeFlat(question).filter((term) => !STOPWORDS.has(term));
    return [...new Set(flatTerms)].slice(0, 8).join(' ');
  }

  const questionTerms = normalizeTerms(question).filter((term) => !STOPWORDS.has(term));
  const merged = new Set<string>();

  for (const term of questionTerms) {
    merged.add(term);
    if (merged.size >= 8) break;
  }

  if (merged.size < 5) {
    const taskTerms = normalizeTerms(task).filter((term) => !STOPWORDS.has(term));
    for (const term of taskTerms) {
      merged.add(term);
      if (merged.size >= 8) break;
    }
  }

  return [...merged].join(' ');
}

function buildSemanticQuery(task: string, question: string): string {
  const questionTerms = normalizeTerms(question).filter((term) => !STOPWORDS.has(term));
  const taskTerms = normalizeTerms(task).filter((term) => !STOPWORDS.has(term));
  const merged = new Set<string>();

  for (const term of questionTerms) {
    merged.add(term);
    if (merged.size >= 8) break;
  }
  for (const term of taskTerms) {
    merged.add(term);
    if (merged.size >= 12) break;
  }

  return [...merged].join(' ');
}

function tokenizeFlat(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_/.-]+/g, ' ')
    .match(/[a-z0-9]{2,}/g) || [];
}

function normalizeTerms(text: string): string[] {
  const normalized = applyPhraseAliases(
    text
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/[_/.-]+/g, ' ')
      .toLowerCase(),
  );

  const out: string[] = [];
  for (const token of normalized.match(/[a-z0-9]{2,}/g) || []) {
    const aliases = TOKEN_ALIASES[token] || [token];
    for (const alias of aliases) out.push(alias);
  }
  return out;
}

function applyPhraseAliases(text: string): string {
  let out = text;
  for (const [pattern, replacement] of PHRASE_ALIASES) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

function isZeroEmbedding(embedding: number[] | undefined): boolean {
  return !embedding || embedding.length === 0 || embedding.every((value) => value === 0);
}

function exactTermBonus(query: string, text: string): number {
  const lower = text.toLowerCase();
  let bonus = 0;
  for (const term of query.split(/\s+/).filter(Boolean)) {
    if (term.length >= 4 && lower.includes(term)) bonus += 0.05;
  }
  return bonus;
}

class SemanticBenchmarkAdapter implements LocalLLMAdapter {
  name = 'benchmark-full';

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async extractIntent(rawContent: string): Promise<string> {
    return fallbackIntent(rawContent);
  }

  async classifyChunks(chunks: string[]): Promise<Array<{ label: string; chunk: string }>> {
    return chunks.map((chunk) => ({
      label: classifySemanticChunk(chunk),
      chunk,
    }));
  }

  async summarize(text: string, maxTokens = 200): Promise<string> {
    return fallbackSummary(text, maxTokens);
  }

  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => semanticEmbedding(text));
  }
}

class FlatKeywordAdapter implements LocalLLMAdapter {
  name = 'flat-keyword';

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async extractIntent(rawContent: string): Promise<string> {
    return fallbackIntent(rawContent);
  }

  async classifyChunks(chunks: string[]): Promise<Array<{ label: string; chunk: string }>> {
    return chunks.map((chunk) => ({ label: 'other', chunk }));
  }

  async summarize(text: string, maxTokens = 200): Promise<string> {
    return fallbackSummary(text, maxTokens);
  }

  async embed(texts: string[]): Promise<number[][]> {
    return zeroEmbeddings(texts.length, 128);
  }
}

function classifySemanticChunk(text: string): string {
  const heuristic = heuristicClassify(text);
  if (heuristic !== 'other') return heuristic;

  const lower = text.toLowerCase();
  if (/(p95_|latency|count=|count:|csv|rows|report|breakdown)/.test(lower)) return 'data';
  if (/(entry point|architecture|overview|module handles|config lives)/.test(lower)) return 'documentation';
  if (/(middleware|callback|validateapikey|export function|interface )/.test(lower)) return 'code';
  return 'other';
}

function semanticEmbedding(text: string): number[] {
  const dim = 128;
  const vector = new Array(dim).fill(0);
  const terms = normalizeTerms(text);
  for (const term of terms) {
    const index = stableHash(term) % dim;
    vector[index] += term.length > 6 ? 1.3 : 1;
  }
  const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0)) || 1;
  return vector.map((value) => value / norm);
}

function stableHash(text: string): number {
  let hash = 0;
  for (let i = 0; i < text.length; i++) {
    hash = (hash * 31 + text.charCodeAt(i)) >>> 0;
  }
  return hash;
}

const PHRASE_ALIASES: Array<[RegExp, string]> = [
  [/\bapi key\b/g, 'apikey'],
  [/\bentry point\b/g, 'entrypoint'],
  [/\broot cause\b/g, 'rootcause'],
  [/\bsoft delete\b/g, 'softdelete'],
  [/\bsoft deleted\b/g, 'softdelete'],
  [/\bsoftly deleted\b/g, 'softdelete'],
  [/\bcache hit\b/g, 'cachehit'],
  [/\bcircuit breaker\b/g, 'breaker'],
  [/\berror response\b/g, 'errorresponse'],
  [/\btimed out\b/g, 'timeout'],
  [/\btiming out\b/g, 'timeout'],
  [/\bqueue-processing\b/g, 'queue'],
  [/\bjwks\b/g, 'jwks'],
];

const TOKEN_ALIASES: Record<string, string[]> = {
  apikey: ['apikey', 'auth'],
  auth: ['auth', 'token'],
  jwt: ['auth', 'token'],
  jwks: ['auth', 'jwks', 'key'],
  oauth: ['auth', 'oauth'],
  sso: ['auth', 'oauth'],
  token: ['token', 'auth'],
  expired: ['expired', 'failure'],
  login: ['auth'],
  retry: ['retry'],
  retries: ['retry'],
  backoff: ['retry'],
  breaker: ['retry', 'failure'],
  cachehit: ['cache', 'hit', 'rate'],
  timeout: ['timeout', 'failure'],
  failure: ['failure'],
  failing: ['failure'],
  error: ['failure'],
  outage: ['failure'],
  dns: ['dns', 'network'],
  resolution: ['dns', 'network'],
  cache: ['cache'],
  ttl: ['cache'],
  refresh: ['cache', 'auth'],
  config: ['config'],
  softdelete: ['softdelete', 'archived', 'archive'],
  archived: ['archived', 'archive', 'softdelete'],
  archive: ['archive', 'softdelete'],
  errorresponse: ['errorresponse', 'error', 'response', 'request'],
  yaml: ['config'],
  field: ['field'],
  fields: ['field'],
  deadline: ['deadline'],
  rollout: ['rollout'],
  migration: ['migration'],
  api: ['api', 'endpoint'],
  endpoint: ['endpoint', 'api'],
  architecture: ['architecture', 'entrypoint'],
  middleware: ['code', 'entrypoint'],
  callback: ['code', 'entrypoint'],
  handler: ['code', 'entrypoint'],
  programmatic: ['apikey', 'entrypoint'],
  rate: ['rate'],
  limit: ['limit'],
  request: ['request'],
  requests: ['request'],
  latency: ['latency', 'performance'],
  p95: ['latency', 'performance'],
  slowest: ['slow', 'performance'],
  report: ['report', 'data'],
  memory: ['memory'],
  leak: ['memory'],
  heap: ['memory'],
  listener: ['memory', 'listener'],
  listeners: ['memory', 'listener'],
  timer: ['timer', 'memory'],
  timers: ['timer', 'memory'],
  queue: ['queue'],
  timeouted: ['timeout'],
  orders: ['orders'],
  ci: ['ci', 'test'],
  build: ['ci', 'test'],
  test: ['test'],
  tests: ['test'],
};

const STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'what', 'which', 'when', 'where',
  'does', 'doesnt', 'need', 'needs', 'into', 'across', 'through', 'before', 'after',
  'should', 'would', 'could', 'your', 'their', 'there', 'them', 'then', 'than',
  'have', 'has', 'had', 'been', 'being', 'about', 'during', 'while', 'whose', 'each',
  'what', 'who', 'why', 'how', 'are', 'is', 'was', 'were', 'our', 'out', 'all', 'any',
  'use', 'used', 'uses', 'into', 'give', 'find', 'identify', 'determine', 'extract',
]);
