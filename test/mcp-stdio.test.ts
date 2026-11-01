import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import type { LocalLLMAdapter } from '../src/local-llm/adapter.js';
import { createMCPStdioServer } from '../src/mcp/stdio.js';

const mockLLM: LocalLLMAdapter = {
  name: 'mock',
  isAvailable: async () => true,
  extractIntent: async () => 'Fix the issue',
  classifyChunks: async (chunks) => chunks.map((chunk) => ({ label: 'other', chunk })),
  summarize: async (text) => 'Summary: ' + text.slice(0, 50),
  embed: async (texts) => texts.map(() => [0.1]),
};

function encodeMessage(message: unknown): Buffer {
  return Buffer.from(JSON.stringify(message) + '\n', 'utf8');
}

function waitForMessage(stream: PassThrough): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let buffer = '';

    const onData = (chunk: Buffer | string) => {
      buffer += chunk.toString();
      const newline = buffer.indexOf('\n');
      if (newline === -1) return;
      cleanup();
      resolve(JSON.parse(buffer.slice(0, newline)) as Record<string, unknown>);
    };

    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };

    const cleanup = () => {
      stream.off('data', onData);
      stream.off('error', onError);
    };

    stream.on('data', onData);
    stream.on('error', onError);
  });
}

describe('MCP stdio server', () => {
  it('handles initialize and tools/list over stdio framing', async () => {
    const clientToServer = new PassThrough();
    const serverToClient = new PassThrough();
    const stdio = createMCPStdioServer(mockLLM, clientToServer, serverToClient);
    await stdio.start();

    const initializeResponse = waitForMessage(serverToClient);
    clientToServer.write(encodeMessage({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'vitest', version: '0.1.0' },
      },
    }));

    const init = await initializeResponse;
    expect((init.result as { serverInfo: { name: string } }).serverInfo.name).toBe('context-guardian');

    clientToServer.write(encodeMessage({
      jsonrpc: '2.0',
      method: 'notifications/initialized',
      params: {},
    }));

    const listResponse = waitForMessage(serverToClient);
    clientToServer.write(encodeMessage({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
      params: {},
    }));

    const list = await listResponse;
    const names = ((list.result as { tools: Array<{ name: string }> }).tools).map((tool) => tool.name);
    expect(names).toContain('index_content');
    expect(names).toContain('grep');
    expect(names).toContain('summary');

    await stdio.server.close();
  });
});
