const DEFAULT_INTENT = 'Process the provided information and complete the requested task.';
const ZERO_VECTOR_DIM = 384;

export function heuristicClassify(text: string): string {
  const lower = text.toLowerCase();

  if (/^\s*(error|err|fatal|panic|exception)/im.test(text)) return 'error';
  if (/^traceback|^\s+at\s+|\.go:\d+|\.ts:\d+|\.py:\d+|\.java:\d+|File ".*", line \d+/im.test(text)) return 'stacktrace';
  if (/^FAIL\s+\S+|^\s*●\s+|Expected:\s|Received:\s|did not throw|expected \d+ to equal \d+/im.test(text)) return 'output';

  const logPatterns = /\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}|^\[(info|warn|error|debug)\]|^(INFO|WARN|ERROR|DEBUG)\s/m;
  if (logPatterns.test(text)) return 'log';

  const codePatterns = /^(import |from |export |const |let |var |function |class |def |fn |pub |async |interface |type )/m;
  if (codePatterns.test(text) || (text.includes('{') && text.includes('}') && text.includes(';'))) return 'code';

  if (/^\s*[\[{]/.test(text.trim()) && /[}\]]\s*$/.test(text.trim())) return 'config';
  if (/^\s*(#+ |---|\*\*|> )/.test(text)) return 'documentation';

  const outputPatterns = /^\$\s|^>\s|^root@|^user@|^\+\+\+|^---/m;
  if (outputPatterns.test(text)) return 'output';

  if (/(csv|json|yaml|toml|xml|rows?|columns?|dataset|record)/.test(lower)) return 'data';

  return 'other';
}

export function fallbackIntent(rawContent: string): string {
  const truncated = rawContent.length <= 6000
    ? rawContent
    : `${rawContent.slice(0, 2400)}\n...\n${rawContent.slice(-2400)}`;
  const lines = truncated
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .filter((line) => line.length >= 12)
    .filter((line) => !looksLikeNoise(line));

  for (let i = lines.length - 1; i >= 0; i--) {
    const candidate = normalizeIntentCandidate(lines[i]);
    if (candidate) return candidate;
  }

  return DEFAULT_INTENT;
}

export function fallbackSummary(text: string, maxTokens = 200): string {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);

  const signalLines = dedupe(
    lines.filter((line) => /(error|warn|fail|exception|traceback|panic|timeout|refused|missing|undefined)/i.test(line)),
  ).slice(0, 8);

  const summaryLines = signalLines.length > 0
    ? signalLines
    : dedupe(lines).slice(0, 8);

  if (summaryLines.length === 0) return '';

  const budget = Math.max(120, maxTokens * 5);
  let out = summaryLines.join('\n');
  if (out.length > budget) out = `${out.slice(0, budget - 3)}...`;
  return out;
}

export function zeroEmbeddings(count: number, dim = ZERO_VECTOR_DIM): number[][] {
  return Array.from({ length: count }, () => new Array(dim).fill(0));
}

function normalizeIntentCandidate(line: string): string | null {
  const cleaned = line
    .replace(/^[-*>\d.\s]+/, '')
    .replace(/^["']|["']$/g, '')
    .replace(/^(can you|could you|would you|please|i want you to|we need to|need to|try to)\s+/i, '')
    .replace(/^(user:|assistant:|objective:|task:)\s*/i, '')
    .trim();

  if (cleaned.length < 12 || cleaned.length > 240) return null;
  if (!looksTaskLike(cleaned)) return null;
  return /[.?!]$/.test(cleaned) ? cleaned : `${cleaned}.`;
}

function looksTaskLike(line: string): boolean {
  return /(fix|debug|analy[sz]e|review|explain|summari[sz]e|find|trace|inspect|implement|update|refactor|compare|continue|investigate|look into|improve|plan|benchmark|test|run)/i.test(line)
    || /\?$/.test(line);
}

function looksLikeNoise(line: string): boolean {
  return line.length > 260
    || /^[=~`#*_-]{6,}$/.test(line)
    || /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(line)
    || /^at\s+\S+/.test(line)
    || /^file\s+".*", line \d+/i.test(line)
    || /^[\[{].*[\]}]$/.test(line);
}

function dedupe(lines: string[]): string[] {
  return Array.from(new Set(lines));
}
