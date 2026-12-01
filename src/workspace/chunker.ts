import { createRequire } from 'node:module';
import type { Chunk } from '../index/chunker.js';

export interface SymbolMark {
  name: string;
  kind: string;
  /** 1-based line where the declaration starts. */
  line: number;
  /** 1-based last line, when the parser knows it. Regex fallbacks leave it out. */
  endLine?: number;
}

export interface ChunkFileOptions {
  /** Soft cap on characters per chunk. Chunks only exceed it for a single very long line. */
  maxChars?: number;
  /** A cut is not taken before the chunk holds at least this many characters. */
  minChars?: number;
}

const DEFAULT_MAX = 1400;
const DEFAULT_MIN = 350;

const CODE_EXT = /\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|kts|swift|rb|php|cs|c|h|cc|cpp|hpp|scala|lua|sh|bash|zsh|sql|dart|ex|exs|vue|svelte)$/i;
const DOC_EXT = /\.(?:md|mdx|markdown|rst|txt|adoc)$/i;
const CONFIG_EXT = /\.(?:json|jsonc|ya?ml|toml|ini|cfg|conf|properties|xml|env)$/i;

export function labelForPath(path: string): string {
  if (CODE_EXT.test(path)) return 'code';
  if (DOC_EXT.test(path)) return 'documentation';
  if (CONFIG_EXT.test(path)) return 'config';
  return 'other';
}

/**
 * Splits one file into line-exact chunks. Every chunk covers whole lines and
 * records `startLine` and `endLine` (1-based, inclusive), so a citation like
 * `src/a.ts:12-48` points at real lines. Cuts prefer the start of a
 * function, class or heading, then a blank line, and only then a hard cut.
 * Chunks do not overlap.
 */
export function chunkFile(path: string, content: string, options: ChunkFileOptions = {}): Chunk[] {
  const maxChars = options.maxChars ?? DEFAULT_MAX;
  const minChars = Math.min(options.minChars ?? DEFAULT_MIN, Math.floor(maxChars / 2));
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 0 || (lines.length === 1 && lines[0] === '')) return [];

  const symbols = findSymbols(path, lines);
  const blockStarts = new Set(symbols.map((s) => blockStart(lines, s.line)));
  const lineChars = lines.map((l) => l.length + 1);

  const ranges: Array<[number, number]> = []; // [start, end) zero-based
  let i = 0;
  while (i < lines.length) {
    let j = i;
    let chars = 0;
    while (j < lines.length && (j === i || chars + lineChars[j] <= maxChars)) {
      chars += lineChars[j];
      j++;
    }
    if (j >= lines.length) {
      ranges.push([i, lines.length]);
      break;
    }
    const cut = pickCut(lines, lineChars, blockStarts, i, j, minChars);
    ranges.push([i, cut]);
    i = cut;
  }

  // Fold a tiny tail into the chunk before it when the result stays near the cap.
  if (ranges.length > 1) {
    const [tailStart, tailEnd] = ranges[ranges.length - 1];
    const tailChars = sum(lineChars, tailStart, tailEnd);
    const [prevStart] = ranges[ranges.length - 2];
    if (tailChars < minChars && sum(lineChars, prevStart, tailEnd) <= maxChars * 1.3) {
      ranges.splice(ranges.length - 2, 2, [prevStart, tailEnd]);
    }
  }

  const label = labelForPath(path);
  let offset = 0;
  const offsets = lineChars.map((c) => {
    const start = offset;
    offset += c;
    return start;
  });

  return ranges.map(([start, end], index) => {
    let text = lines.slice(start, end).join('\n');
    if (end - start === 1 && text.length > maxChars * 2) text = `${text.slice(0, maxChars * 2)} [line truncated]`;
    const startLine = start + 1;
    const endLine = end;
    const inside = symbols.filter((s) => s.line >= startLine && s.line <= endLine);
    // Only a parser-reported range can say a chunk sits inside a declaration that began earlier.
    const enclosing = inside.length === 0 ? [...symbols].reverse().find((s) => s.line < startLine && s.endLine !== undefined && s.endLine >= startLine) : undefined;
    const primary = inside[0] ?? enclosing;
    const metadata: Record<string, string> = {
      source: path,
      index: String(index),
      startLine: String(startLine),
      endLine: String(endLine),
    };
    if (primary) metadata.symbol = `${inside[0] ? '' : 'in '}${primary.kind} ${primary.name}`;
    if (inside.length > 0) metadata.symbols = inside.slice(0, 12).map((s) => `${s.kind} ${s.name}@${s.line}`).join(';');
    return {
      id: `${path}:${startLine}-${endLine}`,
      text,
      label,
      startOffset: offsets[start],
      endOffset: offsets[end - 1] + lineChars[end - 1] - 1,
      metadata,
    };
  });
}

function sum(values: number[], from: number, to: number): number {
  let total = 0;
  for (let k = from; k < to; k++) total += values[k];
  return total;
}

function pickCut(
  lines: string[],
  lineChars: number[],
  blockStarts: Set<number>,
  start: number,
  limit: number,
  minChars: number,
): number {
  let bestSymbol = -1;
  let bestBlank = -1;
  let chars = lineChars[start];
  for (let c = start + 1; c <= limit; c++) {
    // A cut at c ends the chunk with line c-1 and starts the next one on line c.
    if (chars >= minChars && c < lines.length) {
      if (blockStarts.has(c + 1)) bestSymbol = c;
      else if (lines[c - 1].trim() === '' || lines[c].trim() === '') bestBlank = c;
    }
    if (c < limit) chars += lineChars[c];
  }
  if (bestSymbol > start) return bestSymbol;
  if (bestBlank > start) return bestBlank;
  return limit;
}

/** First line of the comment or decorator run sitting directly above a declaration. */
function blockStart(lines: string[], line: number): number {
  let top = line;
  while (top > 1) {
    const prev = lines[top - 2].trim();
    if (/^(?:\/\/|\/\*|\*|\*\/|#(?!#)|@\w|\/\/\/|--\s)/.test(prev) && prev !== '') top--;
    else break;
  }
  return top;
}

const GENERIC_DECL = /^\s*(?:(?:export|default|pub(?:\([^)]*\))?|public|private|protected|internal|static|async|abstract|final|unsafe|override|open|data|sealed|suspend|inline)\s+)*(?:function\*?|def|fn|func|class|interface|struct|enum|trait|impl|module|object|protocol|type|namespace)\s+([A-Za-z_$][\w$]*)/;
const JS_VAR_FN = /^\s*(?:export\s+)?(?:default\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/;
const GO_FUNC = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/;
const MD_HEADING = /^(#{1,6})\s+(.+?)\s*#*\s*$/;
const KIND_WORDS = /\b(function|def|fn|func|class|interface|struct|enum|trait|impl|module|object|protocol|type|namespace)\b/;

type AstGrepModule = typeof import('@ast-grep/napi');
const require = createRequire(import.meta.url);
let astGrep: AstGrepModule | null | undefined;

function loadAstGrep(): AstGrepModule | null {
  if (astGrep !== undefined) return astGrep;
  try {
    astGrep = require('@ast-grep/napi') as AstGrepModule;
  } catch {
    astGrep = null;
  }
  return astGrep;
}

export function findSymbols(path: string, lines: string[]): SymbolMark[] {
  const lower = path.toLowerCase();
  if (DOC_EXT.test(lower)) return findHeadings(lines);
  if (/\.(?:[cm]?[jt]sx?)$/.test(lower)) {
    const parsed = findWithAstGrep(lower, lines);
    if (parsed) return parsed;
  }
  if (!CODE_EXT.test(lower)) return [];

  const marks: SymbolMark[] = [];
  let inBlockComment = false;
  lines.forEach((text, index) => {
    const trimmed = text.trim();
    if (inBlockComment) {
      if (trimmed.includes('*/')) inBlockComment = false;
      return;
    }
    if (trimmed.startsWith('/*') && !trimmed.includes('*/')) {
      inBlockComment = true;
      return;
    }
    if (trimmed === '' || trimmed.startsWith('//') || trimmed.startsWith('#')) return;
    const match = text.match(GO_FUNC) ?? text.match(GENERIC_DECL) ?? text.match(JS_VAR_FN);
    if (!match) return;
    const kind = text.match(KIND_WORDS)?.[1] ?? 'function';
    marks.push({ name: match[1], kind: kind === 'def' || kind === 'fn' || kind === 'func' ? 'function' : kind, line: index + 1 });
  });
  return marks;
}

function findHeadings(lines: string[]): SymbolMark[] {
  const marks: SymbolMark[] = [];
  let fenced = false;
  lines.forEach((text, index) => {
    if (/^\s*(?:```|~~~)/.test(text)) fenced = !fenced;
    if (fenced) return;
    const match = text.match(MD_HEADING);
    if (match) marks.push({ name: match[2].slice(0, 80), kind: 'heading', line: index + 1 });
  });
  return marks;
}

const AST_KINDS: Record<string, string> = {
  function_declaration: 'function',
  generator_function_declaration: 'function',
  class_declaration: 'class',
  method_definition: 'method',
  interface_declaration: 'interface',
  type_alias_declaration: 'type',
  enum_declaration: 'enum',
};
const TYPE_ONLY_KINDS = new Set(['interface_declaration', 'type_alias_declaration', 'enum_declaration']);

function findWithAstGrep(lowerPath: string, lines: string[]): SymbolMark[] | null {
  const mod = loadAstGrep();
  if (!mod) return null;
  const lang = /\.(?:tsx|jsx)$/.test(lowerPath) ? mod.Lang.Tsx : /\.[cm]?ts$/.test(lowerPath) ? mod.Lang.TypeScript : mod.Lang.JavaScript;
  const kinds = Object.keys(AST_KINDS).filter((k) => lang !== mod.Lang.JavaScript || !TYPE_ONLY_KINDS.has(k));
  try {
    const root = mod.parse(lang, lines.join('\n')).root();
    // One pass over the tree: a rule with `any` is far cheaper than a findAll per node kind.
    const nodes = root.findAll({
      rule: {
        any: [
          ...kinds.map((kind) => ({ kind })),
          {
            kind: 'variable_declarator',
            has: { field: 'value', any: [{ kind: 'arrow_function' }, { kind: 'function_expression' }] },
          },
        ],
      },
    });
    const marks: SymbolMark[] = [];
    for (const node of nodes) {
      const nodeKind = String(node.kind());
      if (nodeKind === 'variable_declarator') {
        // Module-level bindings only: skip locals inside function bodies.
        const owner = node.parent()?.parent();
        if (owner && owner.kind() !== 'program' && owner.kind() !== 'export_statement') continue;
      }
      const name = nameOf(node);
      if (!name) continue;
      const range = node.range();
      marks.push({ name, kind: AST_KINDS[nodeKind] ?? 'function', line: range.start.line + 1, endLine: range.end.line + 1 });
    }
    marks.sort((a, b) => a.line - b.line);
    return marks;
  } catch {
    return null;
  }
}

function nameOf(node: { field(name: string): { text(): string } | null }): string | undefined {
  try {
    return node.field('name')?.text().trim() || undefined;
  } catch {
    return undefined;
  }
}
