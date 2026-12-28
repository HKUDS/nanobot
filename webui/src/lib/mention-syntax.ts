export interface TextRange {
  start: number;
  end: number;
}

const FENCE_LINE_RE = /^[ \t]*(`{3,}|~{3,})([^\r\n]*)/gm;
const DECORATOR_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DECORATOR_CALL_OR_DOT_RE = /^(?:\(|\.[A-Za-z_][A-Za-z0-9_]*)/;
const STANDALONE_DECORATOR_LINE_RE = /^[ \t]*@[A-Za-z_][A-Za-z0-9_]*[ \t]*(?:(?:#|\/\/).*)?$/;
const CALL_OR_DOT_DECORATOR_LINE_RE = /^[ \t]*@[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*(?:\(|\.[A-Za-z_][A-Za-z0-9_]*)/;
const EDIT_MENTION_RE = /(^|\s)@([\p{L}\p{N}_-]+)/gu;

const CODE_DECLARATION_RE = new RegExp(
  "^(?:"
  + "(?:async\\s+)?def\\s+[A-Za-z_]"
  + "|(?:export\\s+(?:default\\s+)?)?(?:declare\\s+)?(?:abstract\\s+)?(?:async\\s+)?(?:class|interface|enum|record|struct|actor|trait|fun|func|function|@interface)\\b(?:\\s*\\*?\\s*[A-Za-z_$]|\\s*\\()"
  + "|export\\s+(?:default\\s+)?(?:const|let|var|type)\\s+[A-Za-z_$]"
  + "|(?:declare\\s+)?(?:const|let|var|val)\\s+[A-Za-z_$][A-Za-z0-9_$]*\\s*(?:[?!]?\\s*:|=)"
  + "|(?:public|private|protected|internal|final|static|abstract|sealed|open|data|inline|suspend|override|virtual|readonly|accessor|synchronized|strictfp)\\s+(?:(?:public|private|protected|internal|final|static|abstract|sealed|open|data|inline|suspend|override|virtual|readonly|accessor|synchronized|strictfp|async|const|val|var|fun|func|void|get|set|class|interface|enum|record|struct|object|actor|trait|extension|mixin|@interface)\\s+)*[A-Za-z_$#][A-Za-z0-9_$.<>\\[\\]?]*\\s*(?:[A-Za-z_$#][A-Za-z0-9_$]*\\s*)?[({=;:]"
  + "|(?:async\\s+)?(?:get|set|constructor|init)\\s*(?:[A-Za-z_$#][A-Za-z0-9_$]*\\s*)?\\("
  + "|[A-Za-z_$#][A-Za-z0-9_$]*\\s*(?:<[^>\\n]+>)?\\s*\\("
  + "|[A-Za-z_$#][A-Za-z0-9_$]*\\s*[?!]?\\s*:\\s*[A-Za-z0-9_$<>\\[\\]|&?.,()'\"]+\\s*(?:=.*|;)?$"
  + "|[A-Za-z_][A-Za-z0-9_.]*(?:<[^>\\n]+>)?(?:\\[\\])*\\s+[A-Za-z_][A-Za-z0-9_]*\\s*[(=;]"
  + ")",
);

function outsideFenceRanges(text: string): TextRange[] {
  const ranges: TextRange[] = [];
  let start = 0;
  let fence = "";
  for (const match of text.matchAll(FENCE_LINE_RE)) {
    const marker = match[1];
    const info = match[2];
    const index = match.index ?? 0;
    if (!fence) {
      if (marker.startsWith("`") && info.includes("`")) continue;
      if (index > start) ranges.push({ start, end: index });
      fence = marker;
    } else if (marker[0] === fence[0] && marker.length >= fence.length && !info.trim()) {
      fence = "";
      start = index + match[0].length;
    }
  }
  if (!fence && start < text.length) ranges.push({ start, end: text.length });
  return ranges;
}

/** Return ranges of `text` outside fenced code blocks and paired inline code spans. */
export function proseRanges(text: string): TextRange[] {
  const result: TextRange[] = [];
  for (const { start: offset, end } of outsideFenceRanges(text)) {
    const part = text.slice(offset, end);
    if (!part.includes("`")) {
      result.push({ start: offset, end });
      continue;
    }
    const ticks = Array.from(part.matchAll(/`+/g), (match) => ({
      index: match.index ?? 0,
      length: match[0].length,
    }));
    let cursor = 0;
    let i = 0;
    while (i < ticks.length) {
      const open = ticks[i];
      let closeIndex = -1;
      for (let j = i + 1; j < ticks.length; j++) {
        if (ticks[j].length === open.length) {
          closeIndex = j;
          break;
        }
      }
      if (closeIndex === -1) {
        i += 1;
        continue;
      }
      if (open.index > cursor) {
        result.push({ start: offset + cursor, end: offset + open.index });
      }
      const close = ticks[closeIndex];
      cursor = close.index + close.length;
      i = closeIndex + 1;
    }
    if (cursor < part.length) {
      result.push({ start: offset + cursor, end });
    }
  }
  return result;
}

/** True when `position` falls inside a fenced code block, paired inline code span, or unclosed same-line inline code. */
export function isInsideCodeAt(text: string, position: number): boolean {
  const clamped = Math.min(Math.max(position, 0), text.length);
  const fences = outsideFenceRanges(text);
  const enclosingFence = fences.find((range) => clamped >= range.start && clamped <= range.end);
  if (!enclosingFence) return true;

  const prose = proseRanges(text);
  const enclosingProse = prose.find((range) => clamped >= range.start && clamped <= range.end);
  if (!enclosingProse) return true;

  // Also treat an unclosed backtick run on the current line as inline code while typing.
  const lineStart = Math.max(enclosingProse.start, text.lastIndexOf("\n", clamped - 1) + 1);
  const prefix = text.slice(lineStart, clamped);
  if (!prefix.includes("`")) return false;
  let openLen = 0;
  for (const match of prefix.matchAll(/`+/g)) {
    const len = match[0].length;
    if (openLen === 0) openLen = len;
    else if (openLen === len) openLen = 0;
  }
  return openLen > 0;
}

/** True when `@<name>` at `atIndex` in `text` is Python/TypeScript/Java decorator syntax rather than a chat mention. */
export function isDecoratorMention(text: string, atIndex: number, name: string): boolean {
  if (!DECORATOR_IDENT_RE.test(name)) return false;
  const afterStart = atIndex + 1 + name.length;
  if (DECORATOR_CALL_OR_DOT_RE.test(text.slice(afterStart))) return true;

  const lineStart = text.lastIndexOf("\n", atIndex - 1) + 1;
  const rawLineEnd = text.indexOf("\n", atIndex);
  const lineEnd = rawLineEnd === -1 ? text.length : rawLineEnd;
  const line = text.slice(lineStart, lineEnd).replace(/\r$/, "");
  if (!STANDALONE_DECORATOR_LINE_RE.test(line)) return false;

  // Scan following lines through blank lines, comments, and stacked decorators for a code declaration.
  let cursor = rawLineEnd === -1 ? text.length : rawLineEnd + 1;
  while (cursor < text.length) {
    const nextBreak = text.indexOf("\n", cursor);
    const nextEnd = nextBreak === -1 ? text.length : nextBreak;
    const nextLine = text.slice(cursor, nextEnd).replace(/\r$/, "");
    const trimmed = nextLine.trim();
    cursor = nextBreak === -1 ? text.length : nextBreak + 1;

    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
    if (CALL_OR_DOT_DECORATOR_LINE_RE.test(nextLine)) return true;
    if (STANDALONE_DECORATOR_LINE_RE.test(nextLine)) continue;
    return CODE_DECLARATION_RE.test(trimmed);
  }
  return false;
}

/** True when `text` contains a non-code, non-decorator `@mention` that message editing cannot resolve yet. */
export function hasUnsupportedEditMention(text: string): boolean {
  if (!text.includes("@")) return false;
  for (const { start, end } of proseRanges(text)) {
    const slice = text.slice(start, end);
    if (!slice.includes("@")) continue;
    EDIT_MENTION_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = EDIT_MENTION_RE.exec(slice)) !== null) {
      const atIndex = start + match.index + match[1].length;
      const name = match[2];
      if (!isDecoratorMention(text, atIndex, name)) return true;
    }
  }
  return false;
}
