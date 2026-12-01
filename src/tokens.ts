import { encode } from 'gpt-tokenizer';

/**
 * Token count by the real tokenizer at any size. `countTokens` in the proxy
 * switches to a length estimate above 20K characters, which is fine for
 * routing but not for a budget that has to hold exactly. This is still an
 * OpenAI-family tokenizer, so it approximates other models' counts.
 */
export function exactTokens(text: string): number {
  if (!text) return 0;
  try {
    return encode(text).length;
  } catch {
    return Math.ceil(text.length / 3.5);
  }
}
