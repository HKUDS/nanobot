const MAX_SOURCE = 4096;
const MAX_CHARS = 120;

/** Prefer a generic notification to guessing what an unfinished tag or link would display. */
export function notificationExcerpt(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const source = raw.slice(0, MAX_SOURCE).replace(/[\uD800-\uDBFF]$/, "")
    .replace(/<(think(?:ing)?|thought)>[^<]*<\/\1>/gi, "");
  if (/<\/?(?:[a-z!]|$)/i.test(source)) return undefined;
  const text = source.replace(/(!?)\[([^[\]\n]*)\]\([^()\s\\"']*\)/g,
      (_, image: string, label: string) => image ? "" : label)
    .replace(/\[(?:image|file|video|attachment)(?: #\d+)?(?:: [^[\]\n]*)?\](?![:(])/gi, "");
  if (/!\[|\]\s*[([]|^\s*\[[^\]\n]+\]:|\bdata:image\//im.test(text)) return undefined;

  const lines = text.split(/\r\n|[\r\n\u2028\u2029]/).map(line => line.trim()
    .replace(/^(?:>\s*)+/, "").replace(/^(?:#{1,6}|[-+*]|\d+[.)])\s+/, "")
    .replace(/^(?:```|~~~).*|^(?:-{3,}|\*{3,}|_{3,})$/, "")
    .replace(/(`|\*{1,2}|\b_{1,2}|~~)(.+?)\1/g, "$2").replace(/\s+/g, " ").trim(),
  ).filter(Boolean);
  if (!lines.length) return undefined;
  const chars = Array.from(lines.slice(0, 2).join(" "));
  return chars.length > MAX_CHARS || lines.length > 2 || raw.length > MAX_SOURCE
    ? chars.slice(0, MAX_CHARS - 1).join("").trimEnd() + "…"
    : chars.join("");
}
