import { resolve } from 'node:path';
import { registerTool } from './registry.js';
import type { ToolContext } from './registry.js';
import { describeSync, syncWorkspace } from '../workspace/sync.js';
import { embedderFor } from '../retrieval/indexer.js';

registerTool({
  definition: {
    name: 'sync_workspace',
    description: 'Index a local project and keep it current. The first call indexes the files; later calls only re-read files that were added, changed or deleted (checked by git status, git diff and content hashes), so they finish in milliseconds. Respects .gitignore, redacts secrets before anything is indexed (built-in rules plus Gitleaks when installed) and never indexes .env or key files. Run it before search_pack, and again after edits.',
    mode: 'execute',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Project directory to sync (default current working directory)' },
        full: { type: 'boolean', description: 'Re-read and re-index every file instead of only the changes' },
      },
      required: [],
    },
  },

  handler: async (args: Record<string, unknown>, ctx: ToolContext): Promise<string> => {
    const root = resolve(String(args.path || process.cwd()));
    try {
      const report = await syncWorkspace({
        root,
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
