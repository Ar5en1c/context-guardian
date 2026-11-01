import process from 'node:process';
import { Readable, Writable } from 'node:stream';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { LocalLLMAdapter } from '../local-llm/adapter.js';
import { APP_VERSION } from '../version.js';
import { createMCPService } from './service.js';
import type { RetrievalRuntime } from '../retrieval/runtime.js';

export function createMCPStdioServer(
  llm: LocalLLMAdapter,
  stdin: Readable = process.stdin,
  stdout: Writable = process.stdout,
  retrieval?: RetrievalRuntime,
) {
  const service = createMCPService(llm, retrieval);
  const server = new Server(
    { name: 'context-guardian', version: APP_VERSION },
    { capabilities: { tools: {} } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: service.getToolsPayload(),
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => ({
    content: [
      {
        type: 'text',
        text: await service.executeToolCall(request.params.name, request.params.arguments || {}),
      },
    ],
  }));

  const transport = new StdioServerTransport(stdin, stdout);

  return {
    store: service.store,
    server,
    transport,
    getStatsSnapshot: service.getStatsSnapshot,
    async start() {
      await server.connect(transport);
    },
  };
}
