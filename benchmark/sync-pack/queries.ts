/**
 * Hand-written questions with the files that answer them. Written by the
 * maintainer from knowledge of each codebase, so treat them as a small
 * sanity set and not as an independent dataset. A citation is a hit when its
 * path starts with any entry in `expected`. Test files next to the answer
 * count as hits, because they are about the same code.
 */
export interface BenchQuery {
  query: string;
  expected: string[];
}

export const QUERIES: Record<string, BenchQuery[]> = {
  'context-guardian': [
    { query: 'rank files by reciprocal rank fusion of bm25 and dense results', expected: ['src/retrieval/fusion.ts', 'src/retrieval/hybrid.ts'] },
    { query: 'redact secrets with gitleaks before anything is indexed', expected: ['src/workspace/secrets.ts', 'src/workspace/sync.ts'] },
    { query: 'split a source file into chunks at function boundaries', expected: ['src/workspace/chunker.ts', 'src/index/chunker.ts'] },
    { query: 'decide whether a request is big enough to be rewritten by the proxy', expected: ['src/proxy/interceptor.ts'] },
    { query: 'embedding provider that calls the ollama embed endpoint', expected: ['src/retrieval/embedders.ts'] },
    { query: 'summarize failing tests from a test run', expected: ['src/tools/test-failures.ts'] },
    { query: 'import a repository with repomix and index each file', expected: ['src/tools/repo-import.ts', 'src/pack/'] },
    { query: 'okapi bm25 scoring with inverse document frequency', expected: ['src/retrieval/bm25.ts'] },
    { query: 'compact old tool results into core memory', expected: ['src/proxy/compaction.ts', 'src/index/session-store.ts'] },
    { query: 'start the mcp server over stdio', expected: ['src/mcp/stdio.ts'] },
    { query: 'sqlite session database tables for chunks and entities', expected: ['src/index/session-store.ts'] },
    { query: 'classify the task and build a profile from the user prompt', expected: ['src/proxy/task-profiler.ts'] },
  ],
  hono: [
    { query: 'verify a jwt signature and check the expiry claim', expected: ['src/utils/jwt/', 'src/middleware/jwt/'] },
    { query: 'reject a request when the body is larger than a maximum size', expected: ['src/middleware/body-limit/'] },
    { query: 'set cors allow origin headers and answer preflight requests', expected: ['src/middleware/cors/'] },
    { query: 'compose middleware handlers into a chain that calls next', expected: ['src/compose.ts'] },
    { query: 'parse the cookie header into name and value pairs', expected: ['src/utils/cookie.ts', 'src/helper/cookie/'] },
    { query: 'throw an http error with a status code and a custom response', expected: ['src/http-exception.ts'] },
    { query: 'match url paths with a trie based router', expected: ['src/router/trie-router/'] },
    { query: 'read the username and password from the basic authorization header', expected: ['src/middleware/basic-auth/', 'src/utils/basic-auth.ts'] },
    { query: 'store responses with the cache api and respect cache control', expected: ['src/middleware/cache/'] },
    { query: 'attach a unique request id header to every request', expected: ['src/middleware/request-id/'] },
    { query: 'compress the response body with gzip or deflate', expected: ['src/middleware/compress/'] },
    { query: 'send content security policy and x frame options headers', expected: ['src/middleware/secure-headers/'] },
    { query: 'stream server sent events to the client', expected: ['src/helper/streaming/'] },
    { query: 'context helpers that build json and text responses', expected: ['src/context.ts'] },
  ],
};
