import { createHash } from 'node:crypto';
import type { LocalLLMAdapter } from './adapter.js';
import { log } from '../display/logger.js';
import { fallbackIntent, fallbackSummary, heuristicClassify, zeroEmbeddings } from './heuristics.js';

interface OpenAICompatibleMessage {
  role: string;
  content: string;
}

interface OpenAICompatibleOptions {
  endpoint: string;
  model: string;
  embedModel: string;
  apiKey?: string;
}

export class OpenAICompatibleAdapter implements LocalLLMAdapter {
  name = 'openai-compatible';
  private endpoint: string;
  private model: string;
  private embedModel: string;
  private apiKey?: string;
  private intentCache = new Map<string, string>();
  private classifyCache = new Map<string, string>();
  private embedCache = new Map<string, number[]>();

  constructor(options: OpenAICompatibleOptions) {
    this.endpoint = options.endpoint.replace(/\/$/, '');
    this.model = options.model;
    this.embedModel = options.embedModel;
    this.apiKey = options.apiKey;
  }

  async isAvailable(): Promise<boolean> {
    try {
      const res = await fetch(`${this.endpoint}/models`, {
        headers: this.getHeaders(),
        signal: AbortSignal.timeout(3000),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async extractIntent(rawContent: string): Promise<string> {
    const truncated = rawContent.length <= 4500
      ? rawContent
      : `${rawContent.slice(0, 2600)}\n...\n${rawContent.slice(-1800)}`;
    const key = stableHash(truncated);
    const cached = this.intentCache.get(key);
    if (cached) return cached;

    const prompt = `Extract the user's PRIMARY OBJECTIVE from this AI coding agent input. ONE sentence only.\n\nINPUT:\n${truncated}\n\nOBJECTIVE:`;
    const system = 'Extract the goal in one sentence. No explanation, no thinking, no preamble.';

    try {
      const result = await this.chat([
        { role: 'system', content: system },
        { role: 'user', content: prompt },
      ], 80, ['\n\n', '\n'], 12000);
      const cleaned = cleanSingleLine(result) || fallbackIntent(rawContent);
      setLru(this.intentCache, key, cleaned, 256);
      return cleaned;
    } catch (err) {
      log('error', `Intent extraction failed: ${err instanceof Error ? err.message : String(err)}`);
      return fallbackIntent(rawContent);
    }
  }

  async classifyChunks(chunks: string[]): Promise<Array<{ label: string; chunk: string }>> {
    const valid = ['log', 'code', 'error', 'config', 'documentation', 'stacktrace', 'output', 'data', 'other'];
    const results = chunks.map((chunk) => ({
      label: heuristicClassify(chunk),
      chunk,
    }));

    const unknowns = results.filter((item) => item.label === 'other').slice(0, 30);
    if (unknowns.length === 0) return results;

    const batchSize = 5;
    for (let i = 0; i < unknowns.length; i += batchSize) {
      const batch = unknowns.slice(i, i + batchSize);
      await Promise.all(batch.map(async (item) => {
        const key = stableHash(item.chunk);
        const cached = this.classifyCache.get(key);
        if (cached) {
          item.label = cached;
          return;
        }

        const preview = item.chunk.slice(0, 1500);
        const prompt = `Classify into ONE category: log, code, error, config, documentation, stacktrace, output, data, other\n\nTEXT:\n${preview}\n\nCATEGORY:`;
        try {
          const label = cleanSingleLine(await this.chat([
            { role: 'system', content: 'Respond with ONLY the category label.' },
            { role: 'user', content: prompt },
          ], 20, ['\n\n', '\n'], 12000)).toLowerCase().replace(/[^a-z]/g, '');
          item.label = valid.includes(label) ? label : 'other';
          setLru(this.classifyCache, key, item.label, 4000);
        } catch {
          item.label = heuristicClassify(item.chunk);
        }
      }));
    }

    return results;
  }

  async summarize(text: string, maxTokens = 200): Promise<string> {
    const truncated = text.slice(0, 8000);
    const prompt = `Summarize the following text concisely in ${maxTokens} words or less. Focus on key facts, errors, and actionable information.\n\nTEXT:\n${truncated}\n\nSUMMARY:`;

    try {
      return await this.chat([
        { role: 'user', content: prompt },
      ], Math.max(80, maxTokens), undefined, 20000);
    } catch {
      return fallbackSummary(text, maxTokens);
    }
  }

  async embed(texts: string[]): Promise<number[][]> {
    const out: number[][] = new Array(texts.length);
    const misses: Array<{ index: number; key: string; text: string }> = [];

    for (let i = 0; i < texts.length; i++) {
      const key = stableHash(texts[i]);
      const cached = this.embedCache.get(key);
      if (cached) {
        out[i] = cached.slice();
      } else {
        misses.push({ index: i, key, text: texts[i] });
      }
    }

    if (misses.length === 0) return out;

    try {
      const res = await fetch(`${this.endpoint}/embeddings`, {
        method: 'POST',
        headers: this.getHeaders(),
        body: JSON.stringify({
          model: this.embedModel,
          input: misses.map((item) => item.text),
        }),
        signal: AbortSignal.timeout(15000),
      });

      if (!res.ok) {
        throw new Error(`OpenAI-compatible embeddings failed: ${res.status}`);
      }

      const data = await res.json() as { data?: Array<{ embedding?: number[] }> };
      const embeddings = data.data || [];

      for (let i = 0; i < misses.length; i++) {
        const miss = misses[i];
        const embedding = (embeddings[i]?.embedding || []).slice();
        out[miss.index] = embedding;
        setLru(this.embedCache, miss.key, embedding, 6000);
      }
    } catch (err) {
      log('warn', `Embedding failed, using zero vectors: ${err instanceof Error ? err.message : String(err)}`);
      const zeros = zeroEmbeddings(misses.length);
      for (let i = 0; i < misses.length; i++) {
        out[misses[i].index] = zeros[i];
      }
    }

    for (let i = 0; i < out.length; i++) {
      if (!out[i]) out[i] = zeroEmbeddings(1)[0];
    }

    return out;
  }

  async complete(prompt: string, options: { system?: string; maxTokens?: number } = {}): Promise<string> {
    const messages: OpenAICompatibleMessage[] = [];
    if (options.system) messages.push({ role: 'system', content: options.system });
    messages.push({ role: 'user', content: prompt });
    return this.chat(messages, options.maxTokens ?? 256, undefined, 20000);
  }

  private async chat(
    messages: OpenAICompatibleMessage[],
    maxTokens: number,
    stop: string[] | undefined,
    timeoutMs: number,
  ): Promise<string> {
    const res = await fetch(`${this.endpoint}/chat/completions`, {
      method: 'POST',
      headers: this.getHeaders(),
      body: JSON.stringify({
        model: this.model,
        messages,
        stream: false,
        temperature: 0,
        max_tokens: maxTokens,
        ...(stop ? { stop } : {}),
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (!res.ok) {
      throw new Error(`OpenAI-compatible chat failed: ${res.status} ${await res.text()}`);
    }

    const data = await res.json() as {
      choices?: Array<{ message?: { content?: string | Array<{ text?: string; type?: string }> } }>;
    };
    return cleanChatContent(data.choices?.[0]?.message?.content);
  }

  private getHeaders(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
    };
  }
}

function cleanChatContent(content: string | Array<{ text?: string; type?: string }> | undefined): string {
  if (typeof content === 'string') return cleanSingleLine(content, false);
  if (Array.isArray(content)) {
    return content
      .map((part) => part.text || '')
      .join('\n')
      .trim();
  }
  return '';
}

function cleanSingleLine(text: string, singleLine = true): string {
  const cleaned = text
    .replace(/^["']|["']$/g, '')
    .replace(/^objective:\s*/i, '')
    .trim();
  return singleLine ? cleaned.split('\n')[0]?.trim() || '' : cleaned;
}

function stableHash(text: string): string {
  return createHash('sha1').update(text).digest('hex').slice(0, 16);
}

function setLru<T>(map: Map<string, T>, key: string, value: T, maxSize: number) {
  if (map.has(key)) map.delete(key);
  map.set(key, value);
  if (map.size <= maxSize) return;
  const first = map.keys().next().value;
  if (first) map.delete(first);
}
