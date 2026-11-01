import { afterEach, describe, expect, it } from 'vitest';
import { VectorStore } from '../src/index/store.js';
import type { LocalLLMAdapter } from '../src/local-llm/adapter.js';
import { __setPackProviderForTests } from '../src/pack/index.js';
import { __setSecurityProviderForTests } from '../src/security/index.js';
import { getTool } from '../src/tools/registry.js';
import '../src/tools/log-search.js';
import '../src/tools/file-read.js';
import '../src/tools/grep.js';
import '../src/tools/summary.js';
import '../src/tools/repo-map.js';
import '../src/tools/file-tree.js';
import '../src/tools/symbol-find.js';
import '../src/tools/repo-import.js';

const mockLLM: LocalLLMAdapter = {
  name: 'mock',
  isAvailable: async () => true,
  extractIntent: async () => 'Inspect imported repository',
  classifyChunks: async (chunks) => chunks.map((chunk) => ({
    label: /(?:export|class|function|const)\s+/.test(chunk) ? 'code' : 'other',
    chunk,
  })),
  summarize: async (text) => 'Summary: ' + text.slice(0, 80),
  embed: async (texts) => texts.map(() => [0.1, 0.2, 0.3]),
};

afterEach(() => {
  __setPackProviderForTests(null);
  __setSecurityProviderForTests(null);
});

describe('repo_import tool', () => {
  it('imports a packed repository and makes it available to existing structure tools', async () => {
    __setPackProviderForTests({
      name: 'fake-pack',
      isAvailable: async () => true,
      packRepository: async () => ({
        provider: 'fake-pack',
        target: 'demo/repo',
        rootLabel: 'demo/repo',
        files: [
          {
            path: 'demo/repo/src/auth/service.ts',
            content: [
              'export class AuthService {',
              '  validateToken(token: string) { return token; }',
              '}',
              'export const helper = () => true;',
            ].join('\n'),
          },
        ],
        fileSummary: 'purpose: Packed for AI',
        directoryStructure: 'src\nauth\nservice.ts',
        diagnostics: ['Security: clean'],
        securitySummary: 'clean',
        totalFiles: 1,
        totalCharacters: 112,
      }),
    });
    __setSecurityProviderForTests({
      name: 'fake-security',
      isAvailable: async () => true,
      scanRepository: async () => ({
        provider: 'fake-security',
        status: 'findings',
        summary: 'Found 1 potential secret.',
        diagnostics: [],
        findings: [
          {
            description: 'AWS',
            ruleId: 'aws-access-token',
            file: 'demo/repo/.env',
            startLine: 3,
          },
        ],
      }),
    });

    const store = new VectorStore();
    const importTool = getTool('repo_import')!;
    const symbolTool = getTool('symbol_find')!;
    const treeTool = getTool('file_tree')!;
    const grepTool = getTool('grep')!;

    const out = await importTool.handler({ remote: 'demo/repo' }, { store, llm: mockLLM });
    expect(out).toContain('Imported repository via fake-pack');
    expect(out).toContain('demo/repo');
    expect(out).toContain('Security (advisory): Advisory secret scan skipped for remote imports');

    const symbolOut = await symbolTool.handler({ query: 'validateToken' }, { store, llm: mockLLM });
    expect(symbolOut).toContain('validateToken');
    expect(symbolOut).toContain('demo/repo/src/auth/service.ts');

    const treeOut = await treeTool.handler({}, { store, llm: mockLLM });
    expect(treeOut).toContain('Indexed files');
    expect(treeOut).toContain('demo/repo/src/auth/service.ts');

    const grepOut = await grepTool.handler({ pattern: 'aws-access-token' }, { store, llm: mockLLM });
    expect(grepOut).toContain('No matches');
  });

  it('indexes advisory security findings for local imports', async () => {
    __setPackProviderForTests({
      name: 'fake-pack',
      isAvailable: async () => true,
      packRepository: async () => ({
        provider: 'fake-pack',
        target: '/work/demo',
        rootLabel: 'demo',
        files: [
          {
            path: 'demo/src/auth/service.ts',
            content: 'export const validateToken = (token: string) => token;',
          },
        ],
        fileSummary: 'purpose: Packed for AI',
        directoryStructure: 'src\nauth\nservice.ts',
        diagnostics: ['Security: clean'],
        securitySummary: 'clean',
        totalFiles: 1,
        totalCharacters: 54,
      }),
    });
    __setSecurityProviderForTests({
      name: 'fake-security',
      isAvailable: async () => true,
      scanRepository: async () => ({
        provider: 'fake-security',
        status: 'findings',
        summary: 'Found 1 potential secret.',
        diagnostics: [],
        findings: [
          {
            description: 'AWS',
            ruleId: 'aws-access-token',
            file: 'demo/.env',
            startLine: 3,
          },
        ],
      }),
    });

    const store = new VectorStore();
    const importTool = getTool('repo_import')!;
    const grepTool = getTool('grep')!;

    const out = await importTool.handler({ path: 'demo' }, { store, llm: mockLLM });
    expect(out).toContain('Security (advisory): Found 1 potential secret.');
    expect(out).toContain('aws-access-token');

    const grepOut = await grepTool.handler({ pattern: 'aws-access-token' }, { store, llm: mockLLM });
    expect(grepOut).toContain('__advisory_security__.md');
    expect(grepOut).toContain('aws-access-token');
  });
});
