const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'do', 'does', 'for', 'from', 'how', 'i',
  'in', 'is', 'it', 'its', 'of', 'on', 'or', 'that', 'the', 'this', 'to', 'was', 'we', 'what',
  'when', 'where', 'which', 'why', 'with', 'you',
]);

/**
 * Code-aware tokenizer for BM25. Splits on non-word characters, then splits
 * snake_case and camelCase identifiers into their parts while also keeping the
 * whole identifier, so `refreshToken` matches "refresh token" and `refreshtoken`.
 */
export function tokenize(text: string): string[] {
  const out: string[] = [];
  const words = text.match(/[A-Za-z0-9_]+/g);
  if (!words) return out;

  for (const word of words) {
    const whole = word.toLowerCase();
    const parts = word
      .split('_')
      .flatMap(splitCamel)
      .map((part) => part.toLowerCase())
      .filter(Boolean);

    if (parts.length > 1 && keep(whole.replace(/_/g, ''))) out.push(whole.replace(/_/g, ''));
    for (const part of parts) {
      if (keep(part)) out.push(part);
    }
  }
  return out;
}

function splitCamel(word: string): string[] {
  return word
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(' ');
}

function keep(token: string): boolean {
  return token.length >= 2 && !STOPWORDS.has(token);
}
