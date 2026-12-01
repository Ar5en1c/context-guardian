import type { Chunk } from '../index/chunker.js';

/**
 * Ranking policy for search_pack. BM25 only counts words, so on a real repo it
 * happily ranks a test that repeats the query terms above the module that
 * implements them. This file holds the small, explicit rules that fix that:
 *
 * - tests and docs are down-ranked unless the query asks for them;
 * - a chunk that DEFINES a symbol the query names is boosted;
 * - a query made only of identifiers is a symbol lookup.
 */

export const TEST_PENALTY = 0.35;
export const DOC_PENALTY = 0.45;
export const DEFINITION_BOOST = 1.35;

const TEST_DIR = /(?:^|\/)(?:__tests__|__mocks__|__fixtures__|tests?|specs?|fixtures?|e2e)\//i;
const TEST_FILE = /(?:\.(?:test|spec)\.[^/]+$|_test\.(?:go|py|rs|rb|exs?)$|(?:^|\/)test_[^/]+\.py$)/i;
const DOC_FILE = /\.(?:md|mdx|markdown|rst)$/i;
const DOC_DIR = /(?:^|\/)(?:docs?|documentation)\//i;

const WANTS_TESTS = /\b(?:tests?|testing|specs?|mocks?|mocked|fixtures?|vitest|jest|assert(?:s|ion|ions)?)\b/i;
const WANTS_DOCS = /\b(?:docs?|documentation|readme|markdown|guide|changelog|tutorial)\b/i;

/** Words that may sit around an identifier without turning the query into prose. */
const LOOKUP_WORDS = new Set([
  'a', 'an', 'the', 'of', 'for', 'in', 'on', 'to', 'and', 'or', 'is', 'are', 'it', 'its', 'where', 'what', 'who',
  'how', 'which', 'defined', 'definition', 'declared', 'declaration', 'find', 'show', 'get', 'locate', 'usage',
  'usages', 'used', 'uses', 'use', 'caller', 'callers', 'call', 'calls', 'called', 'calling', 'reference',
  'references', 'referenced', 'implementation', 'implemented', 'implements', 'function', 'class', 'method', 'type',
  'interface', 'const', 'constant', 'symbol', 'def', 'fn', 'func', 'struct', 'enum', 'variable', 'file', 'code',
  'import', 'imported', 'export', 'exported', 'source', 'me', 'please', 'does', 'do',
]);

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'do', 'does', 'for', 'from', 'how', 'i', 'in', 'is', 'it', 'its',
  'of', 'on', 'or', 'that', 'the', 'this', 'to', 'was', 'we', 'what', 'when', 'where', 'which', 'why', 'with', 'you',
]);

export interface QueryProfile {
  wantsTests: boolean;
  wantsDocs: boolean;
  /** Identifier-shaped tokens (camelCase, PascalCase, snake_case, SCREAMING_SNAKE, quoted), original case. */
  identifiers: string[];
  /** The query is only identifiers plus lookup filler: "verifyFrameChain", "where is DRAIN_LIMIT defined". */
  lookup: boolean;
  /** Names whose definition earns the boost: the identifiers plus plain query words. */
  definitionNames: string[];
}

export function isTestPath(path: string): boolean {
  return TEST_DIR.test(path) || TEST_FILE.test(path);
}

export function isDocPath(path: string): boolean {
  return DOC_FILE.test(path) || DOC_DIR.test(path);
}

function identifierShaped(word: string): boolean {
  if (word.length < 3) return false;
  if (/^_*[A-Za-z0-9]+(?:_+[A-Za-z0-9]+)+_*$/.test(word) && /[A-Za-z]{2}/.test(word)) return true; // snake_case, SCREAMING_SNAKE
  if (/^[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*$/.test(word)) return true; // camelCase
  if (/^[A-Z][a-z0-9]+[A-Z][A-Za-z0-9]*$/.test(word)) return true; // PascalCase with two humps or more
  return false;
}

export function analyzeQuery(query: string): QueryProfile {
  const identifiers: string[] = [];
  const push = (id: string) => {
    if (!identifiers.includes(id)) identifiers.push(id);
  };

  // Quoted or backticked single tokens are identifiers whatever their shape.
  let rest = query.replace(/`([^`]+)`|"([^"]+)"|'([^']+)'/g, (_match, a: string, b: string, c: string) => {
    const inner = (a ?? b ?? c ?? '').trim();
    if (/^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*$/.test(inner)) {
      for (const part of inner.split('.')) if (part.length >= 2) push(part);
      return ' ';
    }
    return ` ${inner} `;
  });

  const words = rest.match(/[A-Za-z_$][\w$]*/g) ?? [];
  const residual: string[] = [];
  for (const word of words) {
    if (identifierShaped(word)) push(word);
    else residual.push(word.toLowerCase());
  }
  rest = residual.join(' ');

  const plain = residual.filter((w) => w.length >= 4 && !STOPWORDS.has(w));
  const lookup = identifiers.length >= 1 && identifiers.length <= 3 && residual.every((w) => LOOKUP_WORDS.has(w));
  return {
    wantsTests: WANTS_TESTS.test(query),
    wantsDocs: WANTS_DOCS.test(query),
    identifiers,
    lookup,
    definitionNames: [...new Set([...identifiers, ...plain])].slice(0, 12),
  };
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const DEF_KEYWORD = '(?:function\\*?|class|const|let|var|type|interface|enum|def|func|fn|struct|trait|impl|object|fun|record|namespace|module|protocol)';
const DEF_PREFIX = '(?:(?:export|default|pub(?:\\([^)]*\\))?|public|private|protected|static|async|declare|abstract|final|unsafe|open|data|sealed|suspend|inline)\\s+)*';

const definitionCache = new Map<string, RegExp>();

/** Regex that matches a declaration of `name` (function, class, const, type, def, func, struct and friends). */
export function definitionRegex(name: string): RegExp {
  let re = definitionCache.get(name);
  if (!re) {
    const id = escapeRegex(name);
    re = new RegExp(`(?:^|[^\\w$.])(?:${DEF_PREFIX}${DEF_KEYWORD}\\s+${id}(?![\\w$])|func\\s+\\([^)]*\\)\\s*${id}(?![\\w$]))`, 'im');
    if (definitionCache.size > 500) definitionCache.clear();
    definitionCache.set(name, re);
  }
  return re;
}

/** Does this text declare one of the names? */
export function definesAny(text: string, names: string[]): boolean {
  const lower = text.toLowerCase();
  for (const name of names) {
    if (!lower.includes(name.toLowerCase())) continue;
    if (definitionRegex(name).test(text)) return true;
  }
  return false;
}

/** Whole-word, case-sensitive occurrence. */
export function wordRegex(name: string): RegExp {
  return new RegExp(`(?<![\\w$])${escapeRegex(name)}(?![\\w$])`);
}

/** Multiplier on a chunk's raw score. 1 means untouched. */
export function scoreMultiplier(chunk: Chunk, profile: QueryProfile): number {
  const path = chunk.metadata.source || '';
  let factor = 1;
  if (!profile.wantsTests && isTestPath(path)) factor *= TEST_PENALTY;
  if (!profile.wantsDocs && isDocPath(path)) factor *= DOC_PENALTY;
  if (profile.definitionNames.length > 0 && definesAny(chunk.text, profile.definitionNames)) factor *= DEFINITION_BOOST;
  return factor;
}
