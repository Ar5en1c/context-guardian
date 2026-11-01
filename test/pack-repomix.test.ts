import { describe, expect, it } from 'vitest';
import { buildRepomixArgs, parseRepomixOutput } from '../src/pack/index.js';

describe('repomix pack provider', () => {
  it('builds remote arguments from a normalized request', () => {
    const args = buildRepomixArgs({
      remote: 'openai/openai',
      remoteBranch: 'main',
      include: ['src/**/*.ts', '*.md'],
      ignore: ['**/*.test.ts'],
      compress: true,
      includeDiffs: true,
      includeLogs: true,
      includeLogsCount: 12,
      removeComments: true,
      removeEmptyLines: true,
      disableSecurityCheck: true,
    }, '/tmp/out.json', '/tmp/config.json', '/work');

    expect(args).toEqual([
      '--config', '/tmp/config.json',
      '--style', 'json',
      '-o', '/tmp/out.json',
      '--remote', 'openai/openai',
      '--remote-branch', 'main',
      '--include', 'src/**/*.ts,*.md',
      '--ignore', '**/*.test.ts',
      '--compress',
      '--include-diffs',
      '--include-logs',
      '--include-logs-count', '12',
      '--remove-comments',
      '--remove-empty-lines',
      '--no-security-check',
    ]);
  });

  it('parses json output and prefixes remote file paths', () => {
    const rawJson = JSON.stringify({
      fileSummary: { purpose: 'Packed for AI', notes: 'Security checked' },
      directoryStructure: 'src\nREADME.md',
      files: {
        'src/index.ts': 'export function run() {}',
        'README.md': '# Demo',
      },
    });

    const result = parseRepomixOutput(
      rawJson,
      'Security: ✔ No suspicious files detected\nTotal Tokens: 1,234',
      { remote: 'demo/repo' },
      '/work',
    );

    expect(result.provider).toBe('repomix');
    expect(result.rootLabel).toBe('demo/repo');
    expect(result.totalFiles).toBe(2);
    expect(result.totalTokens).toBe(1234);
    expect(result.securitySummary).toContain('No suspicious files detected');
    expect(result.files[0].path).toMatch(/^demo\/repo\//);
    expect(result.fileSummary).toContain('purpose: Packed for AI');
  });
});
