import { resolve } from 'node:path';
import { registerTool } from './registry.js';
import type { ToolContext } from './registry.js';
import { checkCacheDirArg, describeSync, syncWorkspace } from '../workspace/sync.js';
import { embedderFor } from '../retrieval/indexer.js';

registerTool({
  definition: {
    name: 'sync_workspace',
    description: 'Index a local project and keep it current. The first call indexes the files; later calls only re-read files that were added, changed or deleted (checked by git status, git diff and content hashes), so they finish in milliseconds. Respects .gitignore, redacts secrets before anything is indexed (built-in rules plus Gitleaks when installed) and never indexes .env or key files. Run it before search_pack. search_pack re-syncs by itself before each query, so you only need this call for the first index or to force one. Pass cacheDir to keep the index files outside the project (read-only checkouts, shared clones).',
    mode: 'execute',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Project directory to sync (default current working directory)' },
        full: { type: 'boolean', description: 'Re-read and re-index every file instead of only the changes' },
        cacheDir: { type: 'string', description: 'Where to keep the sync state and embedding cache (default <path>/.context-guardian). Use a folder outside the project to leave it untouched.' },
      },
      required: [],
    },
  },

  handler: async (args: Record<string, unknown>, ctx: ToolContext): Promise<string> => {
    const root = resolve(String(args.path || process.cwd()));
    try {
      const cacheDir = args.cacheDir === undefined || args.cacheDir === '' ? undefined : await checkCacheDirArg(String(args.cacheDir));
      const report = await syncWorkspace({
        root,
        cacheDir,
        store: ctx.store,
        embedder: embedderFor(ctx),
        retrieval: ctx.retrieval,
        full: args.full === true || args.full === 'true',
      });
      return describeSync(report);
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : String(err)}`;
    }
  },
});
