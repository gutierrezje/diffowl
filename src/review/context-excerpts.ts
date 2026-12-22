export const MAX_AST_SYMBOL_CHARS = 8_000;
export const MAX_CONTEXT_FILE_BYTES = 512 * 1024;

export function truncateText(text: string, maxChars: number) {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  return {
    text: `${text.slice(0, maxChars)}\n... [truncated ${text.length - maxChars} chars]`,
    truncated: true,
  };
}
