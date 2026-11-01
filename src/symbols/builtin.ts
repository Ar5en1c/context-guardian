import { parseSourcePath } from '../tools/utils.js';
import type { SourceChunk, SymbolInfo } from './types.js';

export function extractSymbolsBuiltin(chunks: SourceChunk[]): SymbolInfo[] {
  const symbols: SymbolInfo[] = [];
  const seen = new Set<string>();

  for (const chunk of chunks) {
    if (chunk.label !== 'code' && !mightContainCode(chunk.text)) continue;

    const source = parseSourcePath(chunk.source);
    const baseLine = Math.max(1, Number(chunk.startLine) || 1);
    const lines = chunk.text.split('\n');

    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed) continue;

      const matchers: Array<{ type: SymbolInfo['type']; regex: RegExp }> = [
        { type: 'function', regex: /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_]\w*)\s*\(/ },
        { type: 'class', regex: /^(?:export\s+)?class\s+([A-Za-z_]\w*)\b/ },
        { type: 'interface', regex: /^(?:export\s+)?interface\s+([A-Za-z_]\w*)\b/ },
        { type: 'type', regex: /^(?:export\s+)?type\s+([A-Za-z_]\w*)\b/ },
        { type: 'variable', regex: /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_]\w*)\s*[:=]/ },
      ];

      for (const matcher of matchers) {
        const match = trimmed.match(matcher.regex);
        if (!match?.[1]) continue;

        const name = match[1];
        const key = `${source}:${matcher.type}:${name}`;
        if (seen.has(key)) continue;
        seen.add(key);

        symbols.push({
          name,
          type: matcher.type,
          source,
          line: baseLine + i,
          signature: trimmed.slice(0, 220),
        });
      }
    }
  }

  return symbols;
}

function mightContainCode(text: string): boolean {
  return /(?:function|class|interface|type|const|let|var|import|export)\s+/m.test(text);
}
