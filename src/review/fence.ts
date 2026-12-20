export function fence(content: string, language = ""): string {
  let longest = 0;
  for (const match of content.matchAll(/`+/g)) {
    longest = Math.max(longest, match[0].length);
  }
  const delimiter = "`".repeat(Math.max(3, longest + 1));
  return `${delimiter}${language}\n${content}${content.endsWith("\n") ? "" : "\n"}${delimiter}`;
}
