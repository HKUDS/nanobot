// Locate links without treating the rest of a plain-text user message as Markdown.
export function userWebLinkRanges(text: string): Array<{ start: number; end: number }> {
  const ranges: Array<{ start: number; end: number }> = [];
  if (!/https?:\/\//i.test(text)) return ranges;
  const tokens = /`+|~{3,}|\bhttps?:\/\/[^\s<>"'`\\。，、；：！？（）【】《》「」『』“”‘’]+/gi;
  let code = "";
  for (const match of text.matchAll(tokens)) {
    const token = match[0];
    if (token.startsWith("`") || token.startsWith("~")) {
      if (!code) code = token;
      else if (code === token) code = "";
      continue;
    }
    if (code) continue;
    let link = token.replace(/[.,;:!?\]}]+$/, "");
    let balance = 0;
    for (const char of link) balance += Number(char === "(") - Number(char === ")");
    while (balance < 0 && link.endsWith(")")) { link = link.slice(0, -1); balance++; }
    ranges.push({ start: match.index, end: match.index + link.length });
  }
  return ranges;
}
