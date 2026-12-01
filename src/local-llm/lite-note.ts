export const LITE_MODE_NOTE = '[lite mode -- install Ollama for semantic search, smart routing, and session compaction]';

export function appendLiteModeNote(text: string, llmName: string): string {
  if (llmName !== 'lite') return text;
  if (!text.trim()) return LITE_MODE_NOTE;
  if (text.includes(LITE_MODE_NOTE)) return text;
  return `${text}\n\n${LITE_MODE_NOTE}`;
}

/** Tools whose reply carries a hard token ceiling must come back exactly as built. */
const NOTE_EXEMPT_TOOLS = new Set(['search_pack']);

export function appendLiteModeNoteForTool(toolName: string, text: string, llmName: string): string {
  return NOTE_EXEMPT_TOOLS.has(toolName) ? text : appendLiteModeNote(text, llmName);
}
