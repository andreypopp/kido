export type Marked = readonly { text: string; match: boolean }[];

export function marked(text: string, query: string): Marked | undefined {
  if (!query) return text ? [{ text, match: false }] : [];
  const lower = text.toLocaleLowerCase(), found = new Set<number>();
  let offset = 0;
  for (const char of query.toLocaleLowerCase()) {
    const index = lower.indexOf(char, offset);
    if (index < 0) return undefined;
    for (let unit = 0; unit < char.length; unit++) found.add(index + unit);
    offset = index + char.length;
  }
  const parts: { text: string; match: boolean }[] = [];
  offset = 0;
  for (const char of text) {
    const length = char.toLocaleLowerCase().length;
    let match = false;
    for (let unit = 0; unit < length; unit++) if (found.has(offset + unit)) { match = true; break; }
    const previous = parts.at(-1);
    if (previous?.match === match) previous.text += char;
    else parts.push({ text: char, match });
    offset += length;
  }
  return parts;
}
