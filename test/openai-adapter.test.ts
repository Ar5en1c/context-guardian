import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isOpenAIFormat,
  extractMessages,
  buildForwardRequest,
  hasToolCalls,
  extractToolCalls,
  buildToolResultMessages,
  forwardToCloud,
  type OpenAIRequest,
  type OpenAIResponse,
} from '../src/proxy/adapters/openai.js';

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe('isOpenAIFormat', () => {
  it('detects valid OpenAI chat payloads', () => {
    expect(isOpenAIFormat({
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'hello' }],
    })).toBe(true);
  });

  it('rejects invalid payloads', () => {
    expect(isOpenAIFormat({ model: 'gpt-4o-mini' })).toBe(false);
    expect(isOpenAIFormat({ messages: [] })).toBe(false);
  });
});

describe('extractMessages', () => {
  it('returns role/content messages unchanged', () => {
    const req: OpenAIRequest = {
      model: 'gpt-4o-mini',
      messages: [
        { role: 'system', content: 'Be helpful' },
        { role: 'user', content: 'debug auth' },
      ],
    };
    expect(extractMessages(req)).toEqual(req.messages);
  });
});

describe('buildForwardRequest', () => {
  it('injects rewritten messages and tool list', () => {
    const original: OpenAIRequest = {
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'raw' }],
    };
    const rewritten = [{ role: 'user', content: 'rewritten' }];
    const tools = [{ type: 'function', function: { name: 'grep' } }];
    const result = buildForwardRequest(original, rewritten, tools);

    expect(result.messages).toEqual(rewritten);
    expect(Array.isArray(result.tools)).toBe(true);
    expect(result.tool_choice).toBe('auto');
  });

  it('preserves explicit tool_choice', () => {
    const original: OpenAIRequest = {
      model: 'gpt-4o-mini',
      messages: [{ role: 'user', content: 'raw' }],
      tool_choice: 'required',
    };
    const result = buildForwardRequest(original, [{ role: 'user', content: 'rewritten' }], [{ type: 'function' }]);
    expect(result.tool_choice).toBe('required');
  });
});

describe('tool-call helpers', () => {
  it('detects and extracts tool calls', () => {
    const response: OpenAIResponse = {
      id: 'chatcmpl-test',
      object: 'chat.completion',
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{
            id: 'call_1',
            type: 'function',
            function: { name: 'grep', arguments: '{"pattern":"ERROR"}' },
          }],
        },
        finish_reason: 'tool_calls',
      }],
    };

    expect(hasToolCalls(response)).toBe(true);
    const calls = extractToolCalls(response);
    expect(calls).toHaveLength(1);
    expect(calls[0].function.name).toBe('grep');
  });

  it('builds tool result messages by call id', () => {
    const calls = [{
      id: 'call_1',
      type: 'function' as const,
      function: { name: 'grep', arguments: '{"pattern":"ERROR"}' },
    }];
    const results = new Map<string, string>([['call_1', 'match found']]);
    const msgs = buildToolResultMessages(calls, results);
    expect(msgs).toEqual([{ role: 'tool', tool_call_id: 'call_1', content: 'match found' }]);
  });
});

describe('forwardToCloud', () => {
  it('forwards to /chat/completions with authorization and extra headers', async () => {
    const fetchSpy = vi.fn().mockResolvedValue(new Response('{}', { status: 200 }));
    global.fetch = fetchSpy as typeof fetch;

    await forwardToCloud(
      'https://api.openai.com/v1/',
      'test-key',
      { model: 'gpt-4o-mini', messages: [{ role: 'user', content: 'hello' }] },
      { 'x-request-id': 'abc-123' },
    );

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://api.openai.com/v1/chat/completions');
    expect(init.method).toBe('POST');
    expect(init.headers).toMatchObject({
      'Content-Type': 'application/json',
      Authorization: 'Bearer test-key',
      'x-request-id': 'abc-123',
    });
  });
});
