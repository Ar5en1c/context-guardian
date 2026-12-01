import { VectorStore } from '../index/store.js';
import { chunkText } from '../index/chunker.js';
import { getTool, getAllToolNames, getToolDefinitions } from '../tools/registry.js';
import type { LocalLLMAdapter } from '../local-llm/adapter.js';
import { countTokens } from '../proxy/interceptor.js';
import { APP_VERSION } from '../version.js';
import { registerAllTools } from '../tools/register-all.js';
import { appendLiteModeNote, appendLiteModeNoteForTool } from '../local-llm/lite-note.js';
import type { RetrievalRuntime } from '../retrieval/runtime.js';
import { embedderFor, indexChunks, indexFileSummaries } from '../retrieval/indexer.js';

export interface MCPStatsSnapshot {
  storeSize: number;
  toolCalls: number;
  uptimeSeconds: number;
  requests: number;
  retrievalCalls: number;
  indexCalls: number;
  indexedTokens: number;
  returnedTokens: number;
  returnedTokensRaw: number;
  tokensSaved: number;
}

export interface MCPService {
  store: VectorStore;
  getInitializeResult(): {
    protocolVersion: string;
    serverInfo: { name: string; version: string };
    capabilities: { tools: Record<string, never> };
  };
  getToolsPayload(): Array<{
    name: string;
    description: string;
    inputSchema: { type: 'object'; properties: Record<string, unknown>; required: string[] };
  }>;
  executeToolCall(name: string, args?: Record<string, unknown>): Promise<string>;
  getStatsSnapshot(): MCPStatsSnapshot;
}

export function createMCPService(llm: LocalLLMAdapter, retrieval?: RetrievalRuntime): MCPService {
  registerAllTools();

  const store = new VectorStore();
  const startedAt = Date.now();
  let toolCalls = 0;
  const mcpStats = {
    requests: 0,
    retrievalCalls: 0,
    indexCalls: 0,
    indexedTokens: 0,
    returnedTokens: 0,
    uniqueReturnedTokens: 0,
  };
  const returnedChunkHashes = new Set<string>();

  const getTokensSaved = () => {
    const turns = Math.max(1, mcpStats.retrievalCalls);
    const rawCost = mcpStats.indexedTokens * turns;
    const cgCost = mcpStats.returnedTokens;
    return Math.max(0, rawCost - cgCost);
  };

  const getStatsSnapshot = (): MCPStatsSnapshot => ({
    storeSize: store.size,
    toolCalls,
    uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
    requests: mcpStats.requests,
    retrievalCalls: mcpStats.retrievalCalls,
    indexCalls: mcpStats.indexCalls,
    indexedTokens: mcpStats.indexedTokens,
    returnedTokens: mcpStats.uniqueReturnedTokens,
    returnedTokensRaw: mcpStats.returnedTokens,
    tokensSaved: getTokensSaved(),
  });

  const getToolsPayload = () => {
    const ragTools = getToolDefinitions(getAllToolNames()).map((d) => ({
      name: d.name,
      description: d.description,
      inputSchema: {
        type: 'object' as const,
        properties: (d.parameters.properties as Record<string, unknown>) || {},
        required: (d.parameters.required as string[]) || [],
      },
    }));

    const indexTool = {
      name: 'index_content',
      description: 'Index raw text content (logs, code, config, etc.) into the Context Guardian store for later retrieval. Call this first before using search, log_search, grep, file_read, or summary.',
      inputSchema: {
        type: 'object' as const,
        properties: {
          content: { type: 'string', description: 'The raw text content to index (logs, code, stack traces, etc.)' },
          source: { type: 'string', description: 'Source label for the content (e.g. "server.log", "auth.ts")' },
        },
        required: ['content'],
      },
    };

    return [indexTool, ...ragTools];
  };

  async function executeToolCall(name: string, args: Record<string, unknown> = {}): Promise<string> {
    mcpStats.requests++;

    if (name === 'index_content') {
      mcpStats.indexCalls++;
      toolCalls++;

      const content = String(args.content || '');
      const source = String(args.source || 'mcp-input');
      if (!content.trim()) {
        return 'Error: content is empty';
      }

      mcpStats.indexedTokens += countTokens(content);
      const chunks = chunkText(content, { source });
      // Index-time only: heuristic labels and document embeddings. No
      // generative model runs unless index_summaries is on.
      await indexChunks(chunks, { store, embedder: embedderFor({ llm, retrieval }) });
      const summaries = await indexFileSummaries([{ source, content }], { store, retrieval });

      const labels = chunks.map((chunk) => chunk.label);
      const labelSummary = [...new Set(labels)]
        .map((label) => `${label}(${labels.filter((value) => value === label).length})`)
        .join(', ');

      return appendLiteModeNote(
        `Indexed ${chunks.length} chunks from "${source}"${summaries ? ' plus a file summary' : ''}. Labels: ${labelSummary}. Store now has ${store.size} total chunks. Use search, grep, log_search, file_read, or summary to query.`,
        llm.name,
      );
    }

    mcpStats.retrievalCalls++;
    const tool = getTool(name);
    if (!tool) {
      throw new Error(`Unknown tool: ${name}`);
    }

    toolCalls++;
    const result = await tool.handler(args, { store, llm, retrieval });
    const resultTokens = countTokens(result);
    mcpStats.returnedTokens += resultTokens;

    const resultHash = result.length + ':' + result.slice(0, 100) + result.slice(-100);
    if (!returnedChunkHashes.has(resultHash)) {
      returnedChunkHashes.add(resultHash);
      mcpStats.uniqueReturnedTokens += resultTokens;
    }

    return appendLiteModeNoteForTool(name, result, llm.name);
  }

  return {
    store,
    getInitializeResult: () => ({
      protocolVersion: '2024-11-05',
      serverInfo: { name: 'context-guardian', version: APP_VERSION },
      capabilities: { tools: {} },
    }),
    getToolsPayload,
    executeToolCall,
    getStatsSnapshot,
  };
}
