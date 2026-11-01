/**
 * Optional second-stage reranker. It only reorders the top candidates that
 * BM25 and embedding fusion already found.
 */
export interface Reranker {
  readonly name: string;
  rerank(query: string, documents: string[], topN?: number): Promise<Array<{ index: number; score: number }>>;
}

/**
 * Calls a `/rerank` endpoint in the shape shared by llama.cpp server
 * (`--reranking`), vLLM, Jina and Cohere: request `{model, query, documents,
 * top_n}`, response `{results: [{index, relevance_score}]}`. Hugging Face TEI's
 * bare `[{index, score}]` array is accepted too. Qwen3-Reranker-0.6B can be
 * served by either llama.cpp or vLLM this way.
 */
export class HttpReranker implements Reranker {
  readonly name: string;
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: {
    endpoint: string;
    model: string;
    apiKey?: string;
    fetchImpl?: typeof fetch;
  }) {
    this.endpoint = options.endpoint.replace(/\/$/, '');
    this.name = `http:${options.model}`;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async rerank(query: string, documents: string[], topN?: number): Promise<Array<{ index: number; score: number }>> {
    if (documents.length === 0) return [];
    const res = await this.fetchImpl(`${this.endpoint}/rerank`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.options.apiKey ? { Authorization: `Bearer ${this.options.apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: this.options.model,
        query,
        documents,
        top_n: topN ?? documents.length,
      }),
      signal: AbortSignal.timeout(30000),
    });
    if (!res.ok) throw new Error(`Rerank request failed: ${res.status}`);
    const data = (await res.json()) as unknown;
    const rows = Array.isArray(data) ? data : (data as { results?: unknown[] }).results;
    if (!Array.isArray(rows)) throw new Error('Rerank response has no results');
    return rows
      .map((row) => {
        const r = row as { index?: number; relevance_score?: number; score?: number };
        return { index: Number(r.index), score: Number(r.relevance_score ?? r.score ?? 0) };
      })
      .filter((r) => Number.isInteger(r.index) && r.index >= 0 && r.index < documents.length)
      .sort((a, b) => b.score - a.score || a.index - b.index);
  }
}
