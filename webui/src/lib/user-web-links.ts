// Scan only the text between fenced code blocks, preserving original message offsets.
function* outsideFences(text: string): Generator<[number, string]> {
  let start = 0, fence = "";
  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,})([^\r\n]*)/gm)) {
    const [, marker, info] = match;
    if (!fence) {
      if (marker.startsWith("`") && info.includes("`")) continue;
      yield [start, text.slice(start, match.index)];
      fence = marker;
    } else if (marker.startsWith(fence) && !info.trim()) {
      fence = "";
      start = match.index + match[0].length;
    }
  }
  if (!fence) yield [start, text.slice(start)];
}

// Locate links without treating the rest of a plain-text user message as Markdown.
export function userWebLinkRanges(text: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  if (!/https?:\/\//i.test(text)) return ranges;
  const tokens = /`+|\bhttps?:\/\/[^\s<>"'`\\。，、；：！？（）【】《》「」『』“”‘’]+/gi;
  for (const [offset, part] of outsideFences(text)) {
    const lastTick = new Map<number, number>();
    for (const tick of part.matchAll(/`+/g)) lastTick.set(tick[0].length, tick.index);
    let code = 0;
    for (const match of part.matchAll(tokens)) {
      const token = match[0];
      if (token.startsWith("`")) {
        if (code === token.length) code = 0;
        else if (!code && lastTick.get(token.length)! > match.index) code = token.length;
        continue;
      }
      if (code) continue;
      let link = token.replace(/[.,;:!?\]}]+$/, "");
      let balance = 0;
      for (const char of link) balance += Number(char === "(") - Number(char === ")");
      while (balance < 0 && link.endsWith(")")) { link = link.slice(0, -1); balance++; }
      const start = offset + match.index;
      ranges.push({ start, end: start + link.length });
    }
  }
  return ranges;
}
