import { describe, expect, it } from 'vitest';
import {
  buildGitleaksArgs,
  createGitleaksSecurityProvider,
  parseGitleaksReport,
} from '../src/security/index.js';

describe('gitleaks security provider', () => {
  it('builds detect arguments for a redacted json report', () => {
    expect(buildGitleaksArgs('/work/demo', '/tmp/gitleaks-report.json')).toEqual([
      'detect',
      '--source',
      '/work/demo',
      '--no-git',
      '--redact',
      '--report-format',
      'json',
      '--report-path',
      '/tmp/gitleaks-report.json',
    ]);
  });

  it('parses findings and prefixes them with the imported repository label', () => {
    const findings = parseGitleaksReport(JSON.stringify([
      {
        Description: 'AWS',
        RuleID: 'aws-access-token',
        File: '/work/demo/.env',
        StartLine: 7,
        EndLine: 7,
        Tags: ['key', 'cloud'],
      },
      {
        Description: 'GitHub token',
        RuleID: 'github-pat',
        File: 'src/config.ts',
        StartLine: 12,
      },
    ]), {
      sourcePath: '/work/demo',
      rootLabel: 'demo',
    });

    expect(findings).toHaveLength(2);
    expect(findings[0]).toMatchObject({
      ruleId: 'aws-access-token',
      file: 'demo/.env',
      startLine: 7,
    });
    expect(findings[1]).toMatchObject({
      ruleId: 'github-pat',
      file: 'demo/src/config.ts',
      startLine: 12,
    });
  });

  it('treats exit code 1 as findings when a report is present', async () => {
    const provider = createGitleaksSecurityProvider({
      exec: async (_bin, args) => {
        expect(args[0]).toBe('detect');
        const error = Object.assign(new Error('leaks found'), {
          code: 1,
          stdout: '',
          stderr: '2 leaks detected',
        });
        throw error;
      },
      readText: async () => JSON.stringify([
        {
          Description: 'AWS',
          RuleID: 'aws-access-token',
          File: '/work/demo/.env',
          StartLine: 3,
        },
      ]),
      makeTempDir: async () => '/tmp/context-guardian-gitleaks-test',
      cleanup: async () => {},
    });

    const result = await provider.scanRepository({
      cwd: '/work',
      path: 'demo',
      rootLabel: 'demo',
    });

    expect(result.status).toBe('findings');
    expect(result.summary).toContain('1 potential secret');
    expect(result.findings[0]?.file).toBe('demo/.env');
  });
});
