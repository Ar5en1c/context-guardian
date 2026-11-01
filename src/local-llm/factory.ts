import type { Config } from '../config.js';
import type { LocalLLMAdapter } from './adapter.js';
import { LiteAdapter } from './lite.js';
import { OllamaAdapter } from './ollama.js';
import { OpenAICompatibleAdapter } from './openai-compatible.js';

export interface LocalLLMRuntime {
  llm: LocalLLMAdapter;
  requestedBackend: Config['local_llm']['backend'];
  activeBackend: string;
  mode: 'full' | 'lite';
  configuredBackendAvailable: boolean;
  notes: string[];
}

export async function resolveLocalLLM(
  config: Config['local_llm'],
  options: { allowLiteFallback?: boolean } = {},
): Promise<LocalLLMRuntime> {
  const allowLiteFallback = options.allowLiteFallback !== false;
  const requestedBackend = config.backend;
  const llm = instantiateLocalLLM(config);

  if (requestedBackend === 'lite') {
    return {
      llm,
      requestedBackend,
      activeBackend: llm.name,
      mode: 'lite',
      configuredBackendAvailable: true,
      notes: ['Lite mode selected explicitly.'],
    };
  }

  const available = await llm.isAvailable();
  if (available) {
    return {
      llm,
      requestedBackend,
      activeBackend: llm.name,
      mode: 'full',
      configuredBackendAvailable: true,
      notes: [],
    };
  }

  if (!allowLiteFallback) {
    return {
      llm,
      requestedBackend,
      activeBackend: llm.name,
      mode: 'full',
      configuredBackendAvailable: false,
      notes: [`${requestedBackend} backend is unavailable.`],
    };
  }

  return {
    llm: new LiteAdapter(),
    requestedBackend,
    activeBackend: 'lite',
    mode: 'lite',
    configuredBackendAvailable: false,
    notes: [`${requestedBackend} backend is unavailable; falling back to lite mode.`],
  };
}

export function instantiateLocalLLM(config: Config['local_llm']): LocalLLMAdapter {
  switch (config.backend) {
    case 'lite':
      return new LiteAdapter();
    case 'openai-compatible':
    case 'llamacpp':
    case 'custom':
      return new OpenAICompatibleAdapter({
        endpoint: config.endpoint,
        model: config.model,
        embedModel: config.embed_model,
        apiKey: config.api_key,
      });
    case 'ollama':
    default:
      return new OllamaAdapter(config.endpoint, config.model, config.embed_model);
  }
}
