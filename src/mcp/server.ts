import { Hono } from 'hono';
import type { LocalLLMAdapter } from '../local-llm/adapter.js';
import { renderDashboardHTML } from '../display/dashboard-html.js';
import { APP_VERSION } from '../version.js';
import { createMCPService } from './service.js';
import type { RetrievalRuntime } from '../retrieval/runtime.js';

export function createMCPServer(llm: LocalLLMAdapter, retrieval?: RetrievalRuntime) {
  const app = new Hono();
  const service = createMCPService(llm, retrieval);
  const startedAt = Date.now();

  app.get('/', (c) => {
    const stats = service.getStatsSnapshot();
    const html = renderDashboardHTML({
      mode: 'mcp',
      version: APP_VERSION,
      uptime: (Date.now() - startedAt) / 1000,
      intercepted: stats.retrievalCalls,
      passedThrough: stats.indexCalls,
      tokensSaved: stats.tokensSaved,
      storeSize: stats.storeSize,
      toolCalls: stats.toolCalls,
      sessions: [],
    });
    return c.html(html);
  });

  app.get('/health', (c) => {
    const stats = service.getStatsSnapshot();
    return c.json({
      status: 'ok',
      version: APP_VERSION,
      localLlm: llm.name,
      mode: llm.name === 'lite' ? 'lite' : 'full',
      search: {
        embedder: retrieval?.embedder?.name ?? null,
        reranker: retrieval?.reranker?.name ?? null,
        queryRewrite: Boolean(retrieval?.rewriter),
        indexSummaries: Boolean(retrieval?.summarizer),
      },
      ...stats,
    });
  });

  app.get('/stats', (c) => {
    return c.json(service.getStatsSnapshot());
  });

  // MCP initialize
  app.post('/mcp', async (c) => {
    const body = await c.req.json() as { method: string; id?: unknown; params?: unknown };

    switch (body.method) {
      case 'initialize':
        return c.json({
          jsonrpc: '2.0',
          id: body.id,
          result: service.getInitializeResult(),
        });

      case 'tools/list': {
        return c.json({
          jsonrpc: '2.0',
          id: body.id,
          result: { tools: service.getToolsPayload() },
        });
      }

      case 'tools/call': {
        const params = body.params as { name: string; arguments?: Record<string, unknown> };
        try {
          const result = await service.executeToolCall(params.name, params.arguments || {});
          return c.json({
            jsonrpc: '2.0',
            id: body.id,
            result: { content: [{ type: 'text', text: result }] },
          });
        } catch (err) {
          return c.json({
            jsonrpc: '2.0',
            id: body.id,
            error: { code: -32000, message: err instanceof Error ? err.message : String(err) },
          });
        }
      }

      case 'notifications/initialized':
        return c.json({ jsonrpc: '2.0' });

      default:
        return c.json({
          jsonrpc: '2.0',
          id: body.id,
          error: { code: -32601, message: `Unknown method: ${body.method}` },
        });
    }
  });

  return { app, store: service.store };
}
