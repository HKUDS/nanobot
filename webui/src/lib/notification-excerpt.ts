import { parseQuotedUserMessage } from "./user-message-quote";

const MAX_SOURCE = 4096;
const MAX_CHARS = 120;
const MAX_TITLE_CHARS = 60;
const FENCED_CODE = /(^|\n)[ \t]*(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)|$)/g;
const CODE_OR_LINK = /((?:^|\n)[ \t]*(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?(?:\n[ \t]*\2[ \t]*(?=\n|$)|$)|$)|`[^`\n]+`)|(!?)\[([^[\]\n]*)\]\([^()\s\\"']*\)|\[(?:image|file|video|attachment)(?: #\d+)?(?:: [^[\]\n]*)?\](?![:(])/gi;

function stripCodeForMarkupCheck(text: string): string {
  return text.replace(FENCED_CODE, "$1").replace(/`[^`\n]+`/g, " ");
}

/** Prefer a generic notification to guessing what an unfinished tag or link would display. */
export function notificationExcerpt(
  raw: string | undefined,
  options: { maxLines?: number; maxChars?: number } = {},
): string | undefined {
  if (!raw) return undefined;
  const maxLines = options.maxLines ?? 2;
  const maxChars = options.maxChars ?? MAX_CHARS;
  const source = raw.slice(0, MAX_SOURCE).replace(/[\uD800-\uDBFF]$/, "")
    .replace(/<(think(?:ing)?|thought)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi, "");
  if (/<\/?(?:think(?:ing)?|thought)(?:\b|$)|<!|<\/?[a-z]*$/i.test(source)) return undefined;
  const text = source.replace(CODE_OR_LINK,
    (match: string, code: string | undefined, _fence: string | undefined, image: string | undefined, label: string | undefined) => {
      if (code !== undefined) return code;
      if (image !== undefined) return image ? "" : (label ?? "");
      return match.startsWith("[") ? "" : match;
    });
  if (/\bdata:image\//i.test(text)) return undefined;
  const nonCode = stripCodeForMarkupCheck(text);
  if (/<\/?[a-z][a-z0-9-]*\s*\/?>|<[a-z][a-z0-9-]*\s+[a-z_:][\w:.-]*\s*=|<[a-z][a-z0-9+.-]*:/i.test(nonCode)) {
    return undefined;
  }
  if (/!\[|\]\s*[([]|^\s*\[[^\]\n]+\]:/m.test(nonCode)) return undefined;

  const lines = text.split(/\r\n|[\r\n\u2028\u2029]/).map(line => line.trim()
    .replace(/^(?:>\s*)+/, "").replace(/^(?:#{1,6}|[-+*]|\d+[.)])\s+/, "")
    .replace(/^(?:```|~~~).*|^(?:-{3,}|\*{3,}|_{3,})$/, "")
    .replace(
      /`([^`\n]+)`|(\*{1,3}|~~)(?!\s)([^`]+?)(?<!\s)\2|(^|[^\w])(_{1,2})(?![_\s])([^_`]+?)(?<![_\s])\5(?=$|[^\w])/g,
      (_, code: string | undefined, _mark, styled: string | undefined, lead: string | undefined, _u, under: string | undefined) =>
        code ?? styled ?? `${lead}${under}`,
    ).replace(/\s+/g, " ").trim(),
  ).filter(Boolean);
  if (!lines.length) return undefined;
  const chars = Array.from(lines.slice(0, maxLines).join(" "));
  return chars.length > maxChars || lines.length > maxLines || raw.length > MAX_SOURCE
    ? chars.slice(0, maxChars - 1).join("").trimEnd() + "…"
    : chars.join("");
}

export function notificationTitleExcerpt(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  return notificationExcerpt(parseQuotedUserMessage(raw).content, { maxLines: 1, maxChars: MAX_TITLE_CHARS });
}
