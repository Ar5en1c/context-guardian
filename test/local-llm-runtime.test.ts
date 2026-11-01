import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveLocalLLM } from '../src/local-llm/factory.js';

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
});

describe('resolveLocalLLM', () => {
  it('falls back to lite mode when Ollama is unavailable', async () => {
    global.fetch = vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED'));

    const runtime = await resolveLocalLLM({
      backend: 'ollama',
      model: 'qwen3.5:4b',
      endpoint: 'http://localhost:11434',
      embed_model: 'nomic-embed-text',
    });

    expect(runtime.mode).toBe('lite');
    expect(runtime.activeBackend).toBe('lite');
    expect(runtime.configuredBackendAvailable).toBe(false);
  });

  it('uses an OpenAI-compatible backend when the endpoint is reachable', async () => {
    global.fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: [] }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    }));

    const runtime = await resolveLocalLLM({
      backend: 'openai-compatible',
      model: 'qwen3.5-4b',
      endpoint: 'http://localhost:1234/v1',
      embed_model: 'nomic-embed-text',
      api_key: 'local-key',
    });

    expect(runtime.mode).toBe('full');
    expect(runtime.activeBackend).toBe('openai-compatible');
    expect(runtime.configuredBackendAvailable).toBe(true);
  });

  it('keeps explicit lite mode without probing a backend', async () => {
    const fetchSpy = vi.fn();
    global.fetch = fetchSpy;

    const runtime = await resolveLocalLLM({
      backend: 'lite',
      model: 'unused',
      endpoint: 'http://localhost:11434',
      embed_model: 'unused',
    });

    expect(runtime.mode).toBe('lite');
    expect(runtime.activeBackend).toBe('lite');
    expect(runtime.configuredBackendAvailable).toBe(true);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
