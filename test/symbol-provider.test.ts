import { describe, expect, it } from 'vitest';
import { extractSymbols, getSymbolProviderName } from '../src/symbols/index.js';

describe('symbol provider', () => {
  it('prefers ast-grep when available', () => {
    expect(getSymbolProviderName()).toBe('ast-grep');
  });

  it('extracts methods and arrow-function symbols with ast-grep', () => {
    const symbols = extractSymbols([
      {
        source: 'src/auth/service.ts',
        label: 'code',
        startLine: 10,
        text: [
          'export class AuthService {',
          '  validateToken(token: string) { return token; }',
          '}',
          'export const helper = () => 1;',
        ].join('\n'),
      },
    ]);

    expect(symbols).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'AuthService', type: 'class', line: 10 }),
        expect.objectContaining({ name: 'validateToken', type: 'function', line: 11 }),
        expect.objectContaining({ name: 'helper', type: 'function', line: 13 }),
      ]),
    );
  });

  it('falls back for unsupported sources', () => {
    const symbols = extractSymbols([
      {
        source: 'Dockerfile',
        label: 'code',
        text: 'const IMAGE_TAG = "latest"',
      },
    ]);

    expect(symbols).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: 'IMAGE_TAG', type: 'variable' }),
      ]),
    );
  });
});
