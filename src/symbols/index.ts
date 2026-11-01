import { extractSymbolsBuiltin } from './builtin.js';
import { extractSymbolsWithAstGrep, isAstGrepAvailable } from './ast-grep.js';
import type { SourceChunk, SymbolInfo } from './types.js';

export type { SourceChunk, SymbolInfo } from './types.js';

export function extractSymbols(chunks: SourceChunk[]): SymbolInfo[] {
  if (isAstGrepAvailable()) {
    return extractSymbolsWithAstGrep(chunks);
  }
  return extractSymbolsBuiltin(chunks);
}

export function getSymbolProviderName(): 'ast-grep' | 'builtin' {
  return isAstGrepAvailable() ? 'ast-grep' : 'builtin';
}
