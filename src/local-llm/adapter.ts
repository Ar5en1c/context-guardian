export interface LocalLLMAdapter {
  name: string;
  isAvailable(): Promise<boolean>;
  extractIntent(rawContent: string): Promise<string>;
  classifyChunks(chunks: string[]): Promise<Array<{ label: string; chunk: string }>>;
  summarize(text: string, maxTokens?: number): Promise<string>;
  embed(texts: string[]): Promise<number[][]>;
  /**
   * Plain prompt completion. Only the optional query rewriter uses it, and
   * only when retrieval.query_rewrite is on. Lite mode does not implement it.
   */
  complete?(prompt: string, options?: { system?: string; maxTokens?: number }): Promise<string>;
}
