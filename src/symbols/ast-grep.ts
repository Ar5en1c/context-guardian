import { createRequire } from 'node:module';
import { parseSourcePath } from '../tools/utils.js';
import { extractSymbolsBuiltin } from './builtin.js';
import type { SourceChunk, SymbolInfo } from './types.js';

type AstGrepModule = typeof import('@ast-grep/napi');

const require = createRequire(import.meta.url);
let cachedModule: AstGrepModule | null | undefined;

export function isAstGrepAvailable(): boolean {
  return getAstGrepModule() !== null;
}

export function extractSymbolsWithAstGrep(chunks: SourceChunk[]): SymbolInfo[] {
  const mod = getAstGrepModule();
  if (!mod) return extractSymbolsBuiltin(chunks);

  const symbols: SymbolInfo[] = [];
  const seen = new Set<string>();

  for (const chunk of chunks) {
    const source = parseSourcePath(chunk.source);
    const lang = detectLang(source, mod);

    if (!lang || (chunk.label !== 'code' && !mightContainCode(chunk.text))) {
      appendUnique(symbols, extractSymbolsBuiltin([chunk]), seen);
      continue;
    }

    try {
      const root = mod.parse(lang, chunk.text).root();
      const baseLine = Math.max(1, Number(chunk.startLine) || 1);
      const addNodes = (kindName: string, type: SymbolInfo['type'], nameField = 'name') => {
        const kindId = mod.kind(lang, kindName);
        for (const node of root.findAll(kindId)) {
          const nameNode = safeField(node, nameField);
          const name = nameNode?.text().trim();
          if (!name) continue;

          const key = `${source}:${type}:${name}`;
          if (seen.has(key)) continue;
          seen.add(key);

          symbols.push({
            name,
            type,
            source,
            line: baseLine + node.range().start.line,
            signature: firstLine(node.text()),
          });
        }
      };

      addNodes('function_declaration', 'function');
      addNodes('class_declaration', 'class');
      addNodes('interface_declaration', 'interface');
      addNodes('type_alias_declaration', 'type');
      addNodes('method_definition', 'function');
      addNodes('method_signature', 'function');

      const variableKind = mod.kind(lang, 'variable_declarator');
      for (const node of root.findAll(variableKind)) {
        const name = safeField(node, 'name')?.text().trim();
        if (!name) continue;

        const valueKind = safeField(node, 'value')?.kind();
        const type: SymbolInfo['type'] = isFunctionValueKind(valueKind) ? 'function' : 'variable';
        const key = `${source}:${type}:${name}`;
        if (seen.has(key)) continue;
        seen.add(key);

        symbols.push({
          name,
          type,
          source,
          line: baseLine + node.range().start.line,
          signature: firstLine(node.text()),
        });
      }
    } catch {
      appendUnique(symbols, extractSymbolsBuiltin([chunk]), seen);
    }
  }

  return symbols;
}

function getAstGrepModule(): AstGrepModule | null {
  if (cachedModule !== undefined) return cachedModule;
  try {
    cachedModule = require('@ast-grep/napi') as AstGrepModule;
  } catch {
    cachedModule = null;
  }
  return cachedModule;
}

function detectLang(source: string, mod: AstGrepModule) {
  const lower = source.toLowerCase();
  if (lower.endsWith('.tsx') || lower.endsWith('.jsx')) return mod.Lang.Tsx;
  if (lower.endsWith('.ts') || lower.endsWith('.mts') || lower.endsWith('.cts') || lower.endsWith('.d.ts')) return mod.Lang.TypeScript;
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return mod.Lang.JavaScript;
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return mod.Lang.Html;
  if (lower.endsWith('.css')) return mod.Lang.Css;
  return null;
}

function firstLine(text: string): string {
  return text.trim().split('\n')[0].slice(0, 220);
}

function safeField(node: { field(name: string): unknown }, name: string): { text(): string; kind(): string } | null {
  try {
    const value = node.field(name);
    if (!value || typeof value !== 'object') return null;
    const candidate = value as { text?: unknown; kind?: unknown };
    if (typeof candidate.text !== 'function' || typeof candidate.kind !== 'function') return null;
    return value as { text(): string; kind(): string };
  } catch {
    return null;
  }
}

function isFunctionValueKind(kind: string | undefined): boolean {
  return kind === 'arrow_function' || kind === 'function_expression' || kind === 'generator_function';
}

function appendUnique(target: SymbolInfo[], next: SymbolInfo[], seen: Set<string>) {
  for (const symbol of next) {
    const key = `${symbol.source}:${symbol.type}:${symbol.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    target.push(symbol);
  }
}

function mightContainCode(text: string): boolean {
  return /(?:function|class|interface|type|const|let|var|import|export|=>)\s+/m.test(text);
}
