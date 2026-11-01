import type { LocalLLMAdapter } from './adapter.js';
import { fallbackIntent, fallbackSummary, heuristicClassify, zeroEmbeddings } from './heuristics.js';

export class LiteAdapter implements LocalLLMAdapter {
  name = 'lite';

  async isAvailable(): Promise<boolean> {
    return true;
  }

  async extractIntent(rawContent: string): Promise<string> {
    return fallbackIntent(rawContent);
  }

  async classifyChunks(chunks: string[]): Promise<Array<{ label: string; chunk: string }>> {
    return chunks.map((chunk) => ({
      label: heuristicClassify(chunk),
      chunk,
    }));
  }

  async summarize(text: string, maxTokens = 200): Promise<string> {
    return fallbackSummary(text, maxTokens);
  }

  async embed(texts: string[]): Promise<number[][]> {
    return zeroEmbeddings(texts.length);
  }
}
