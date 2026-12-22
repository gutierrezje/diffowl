// Spend the budget on anchors first, then expand each window one line at a time.
// A deletion at EOF points just past the last surviving line.
export function nearbyLines(
  content: string,
  anchors: readonly number[],
  maxChars: number,
  radius: number,
) {
  const lines = content.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  const selected = new Map<number, string>();
  let remaining = maxChars;
  let firstOmitted: number | undefined;

  const add = (number: number) => {
    if (number < 1 || number > lines.length || selected.has(number)) return;
    const text = `${number}: ${lines[number - 1]}`;
    if (text.length > remaining) {
      firstOmitted ??= number;
      return;
    }
    selected.set(number, text);
    remaining -= text.length + 1;
  };

  for (let distance = 0; distance <= radius; distance++) {
    for (const anchor of anchors) {
      const center = Math.min(lines.length, anchor);
      add(center - distance);
      if (distance) add(center + distance);
    }
  }
  if (firstOmitted !== undefined && !selected.size && maxChars > 0) {
    selected.set(firstOmitted, `${firstOmitted}: ${lines[firstOmitted - 1]}`.slice(0, maxChars));
  }
  const text = [...selected]
    .sort(([a], [b]) => a - b)
    .map(([, line]) => line)
    .join("\n");
  return { text, truncated: firstOmitted !== undefined };
}
