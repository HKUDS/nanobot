/**
 * Streaming text pacing, unit segmentation, and in-progress Markdown
 * stabilization helpers.
 *
 * Adapted from the streamed text presentation design by kubai087
 * (https://github.com/kubai087).
 */

export type StreamRevealUnit = "letter" | "word" | "phrase";

export const STREAM_REVEAL_DEFAULTS = {
  speedCps: 110,
  backlogWindowSec: 0.4,
  minSpeedFactor: 0.4,
  rateSmoothing: 5,
  finishWindowSec: 0.3,
  blurInDurationMs: 400,
  reducedMotionDurationMs: 150,
  initialBlurMaxChars: 80,
} as const;

interface RevealUnit {
  start: number;
  end: number;
  text: string;
  complete: boolean;
}

export interface PaceState {
  revealed: number;
  rate: number;
  carry: number;
  finishRate: number | null;
}

const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303F\uFF00-\uFFEF]/u;
const CLOSING_PUNCT_RE = /^[。，、；：！？）】》」』”’…—.,;:!?)\]}"'·•]/u;
const CJK_PHRASE_END_RE = /[，。、；：！？]/u;
const ASCII_PHRASE_END_RE = /[,.;:!?]/;
const CLOSING_WRAP_RE = /[”’"'）)】》」』)\]}]/u;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const HORIZONTAL_SPACE_RE = /^[ \t]+$/;

type GraphemeSegment = { segment: string; index: number };

const graphemeSegmenter: Intl.Segmenter | null =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

function splitGraphemes(text: string): GraphemeSegment[] {
  if (!text) return [];
  if (graphemeSegmenter) {
    const out: GraphemeSegment[] = [];
    for (const part of graphemeSegmenter.segment(text)) {
      out.push({ segment: part.segment, index: part.index });
    }
    return out;
  }
  const out: GraphemeSegment[] = [];
  let index = 0;
  for (const ch of Array.from(text)) {
    out.push({ segment: ch, index });
    index += ch.length;
  }
  return out;
}

function isCjkSegment(segment: string): boolean {
  return CJK_CHAR_RE.test(segment);
}

export function splitRevealUnits(text: string, unit: StreamRevealUnit): RevealUnit[] {
  if (!text) return [];
  const graphemes = splitGraphemes(text);

  if (unit === "letter") {
    return graphemes.map((g) => ({
      start: g.index,
      end: g.index + g.segment.length,
      text: g.segment,
      complete: true,
    }));
  }

  const words: RevealUnit[] = [];
  let i = 0;
  while (i < graphemes.length) {
    const g = graphemes[i];
    const start = g.index;
    let end = start + g.segment.length;
    i += 1;

    if (g.segment === "\n" || g.segment === "\r\n") {
      words.push({ start, end, text: g.segment, complete: true });
      continue;
    }

    if (HORIZONTAL_SPACE_RE.test(g.segment)) {
      while (i < graphemes.length && HORIZONTAL_SPACE_RE.test(graphemes[i].segment)) {
        end = graphemes[i].index + graphemes[i].segment.length;
        i += 1;
      }
      words.push({ start, end, text: text.slice(start, end), complete: true });
      continue;
    }

    if (isCjkSegment(g.segment)) {
      while (i < graphemes.length && CLOSING_PUNCT_RE.test(graphemes[i].segment)) {
        end = graphemes[i].index + graphemes[i].segment.length;
        i += 1;
      }
      while (i < graphemes.length && HORIZONTAL_SPACE_RE.test(graphemes[i].segment)) {
        end = graphemes[i].index + graphemes[i].segment.length;
        i += 1;
      }
      words.push({ start, end, text: text.slice(start, end), complete: true });
      continue;
    }

    while (
      i < graphemes.length
      && graphemes[i].segment !== "\n"
      && graphemes[i].segment !== "\r\n"
      && !HORIZONTAL_SPACE_RE.test(graphemes[i].segment)
      && !isCjkSegment(graphemes[i].segment)
    ) {
      end = graphemes[i].index + graphemes[i].segment.length;
      i += 1;
    }
    const wordCoreEnd = end;
    while (i < graphemes.length && HORIZONTAL_SPACE_RE.test(graphemes[i].segment)) {
      end = graphemes[i].index + graphemes[i].segment.length;
      i += 1;
    }
    const wordText = text.slice(start, end);
    const complete =
      end > wordCoreEnd
      || i < graphemes.length
      || /[,.;:!?)}\]'"`]$/.test(wordText)
      || wordText.length > 24;
    words.push({ start, end, text: wordText, complete });
  }

  if (unit === "word") return words;

  const phrases: RevealUnit[] = [];
  let phraseStart = 0;
  for (let w = 0; w < words.length; w += 1) {
    const word = words[w];
    if (!isPhraseEndingWord(text, word)) continue;
    let end = word.end;
    while (
      w + 1 < words.length
      && words[w + 1].text !== "\n"
      && words[w + 1].text !== "\r\n"
      && isTrailingCloseOrSpace(words[w + 1].text)
    ) {
      w += 1;
      end = words[w].end;
    }
    phrases.push({ start: phraseStart, end, text: text.slice(phraseStart, end), complete: true });
    phraseStart = end;
  }

  if (phraseStart < text.length) {
    phrases.push({
      start: phraseStart,
      end: text.length,
      text: text.slice(phraseStart),
      complete: false,
    });
  }
  return phrases;
}

function isTrailingCloseOrSpace(value: string): boolean {
  const trimmed = value.trim();
  return !trimmed || Array.from(trimmed).every((ch) => CLOSING_WRAP_RE.test(ch));
}

function isPhraseEndingWord(fullText: string, word: RevealUnit): boolean {
  const raw = word.text;
  if (raw === "\n" || raw === "\r\n") return true;

  const trimmed = raw.trimEnd();
  if (!trimmed) return false;

  let cursor = trimmed.length - 1;
  while (cursor > 0 && CLOSING_WRAP_RE.test(trimmed[cursor])) cursor -= 1;
  const ch = trimmed[cursor];

  if (CJK_PHRASE_END_RE.test(ch)) return true;
  if (!ASCII_PHRASE_END_RE.test(ch)) return false;

  const charGlobalIndex = word.start + cursor;
  const nextChar = fullText[charGlobalIndex + 1] ?? "";
  if (ch === ":" && fullText.slice(charGlobalIndex + 1, charGlobalIndex + 3) === "//") return false;
  if (nextChar && (WORD_CHAR_RE.test(nextChar) || nextChar === "/")) return false;
  if (!nextChar && (ch === "." || ch === "," || ch === ":")) {
    const prevChar = charGlobalIndex > 0 ? fullText[charGlobalIndex - 1] : "";
    if (/\d/.test(prevChar)) return false;
  }
  return true;
}

export function createPaceState(initialRevealed: number, speedCps: number = STREAM_REVEAL_DEFAULTS.speedCps): PaceState {
  return {
    revealed: Math.max(0, initialRevealed),
    rate: speedCps,
    carry: 0,
    finishRate: null,
  };
}

export function stepPaceState(
  state: PaceState,
  source: string,
  streaming: boolean,
  unit: StreamRevealUnit,
  dtSec: number,
  speedCps: number = STREAM_REVEAL_DEFAULTS.speedCps,
): { revealed: number; settled: boolean; hasPendingBacklog: boolean } {
  const totalLength = source.length;
  if (state.revealed > totalLength) {
    state.revealed = totalLength;
    state.carry = 0;
  }

  if (state.revealed >= totalLength) {
    if (!streaming) {
      state.finishRate = null;
      state.carry = 0;
    }
    return { revealed: totalLength, settled: !streaming, hasPendingBacklog: false };
  }

  const remaining = totalLength - state.revealed;
  const estimatedRate = streaming
    ? Math.max(state.rate, remaining / STREAM_REVEAL_DEFAULTS.backlogWindowSec)
    : Math.max(state.rate, remaining / STREAM_REVEAL_DEFAULTS.finishWindowSec);
  const estimatedStep = Math.ceil(estimatedRate * dtSec + state.carry) + 16;

  let sliceLen = remaining;
  let revealableEnd = totalLength;
  if (unit === "letter") {
    sliceLen = Math.min(remaining, Math.max(64, estimatedStep * 2));
  } else if (unit === "word") {
    sliceLen = Math.min(remaining, Math.max(128, estimatedStep * 2 + 48));
    if (streaming && sliceLen < remaining) {
      const tailEnd = source.slice(Math.max(state.revealed, totalLength - 32));
      const endWords = splitRevealUnits(tailEnd, "word");
      const lastWord = endWords[endWords.length - 1];
      if (lastWord && !lastWord.complete) {
        revealableEnd = totalLength - lastWord.text.length;
      }
    }
  }

  const tailUnits = splitRevealUnits(source.slice(state.revealed, state.revealed + sliceLen), unit);
  if (sliceLen === remaining) {
    revealableEnd = state.revealed;
    for (const item of tailUnits) {
      if (streaming && (unit === "phrase" || unit === "word") && !item.complete) break;
      revealableEnd = state.revealed + item.end;
    }
  }

  const backlog = Math.max(0, revealableEnd - state.revealed);
  if (streaming) {
    state.finishRate = null;
    if (backlog === 0) {
      return { revealed: state.revealed, settled: false, hasPendingBacklog: false };
    }
    const target = Math.max(
      STREAM_REVEAL_DEFAULTS.minSpeedFactor * speedCps,
      backlog / STREAM_REVEAL_DEFAULTS.backlogWindowSec,
    );
    state.rate += (target - state.rate) * Math.min(1, dtSec * STREAM_REVEAL_DEFAULTS.rateSmoothing);
    state.carry += state.rate * dtSec;
  } else {
    if (state.finishRate === null) {
      state.finishRate = Math.max(state.rate, remaining / STREAM_REVEAL_DEFAULTS.finishWindowSec);
    }
    state.rate = state.finishRate;
    state.carry += state.rate * dtSec;
  }

  const startRevealed = state.revealed;
  const maxUnitCost = Math.max(1, speedCps * (unit === "phrase" ? 0.12 : 0.35));
  for (const item of tailUnits) {
    if (streaming && (unit === "phrase" || unit === "word") && !item.complete) break;
    if (startRevealed + item.end > revealableEnd) break;
    const unitLength = item.end - item.start;
    const cost = Math.min(unitLength, maxUnitCost);
    if (state.carry >= cost) {
      state.carry -= cost;
      state.revealed += unitLength;
    } else {
      break;
    }
  }

  if (state.revealed >= revealableEnd) {
    state.carry = Math.min(state.carry, 1);
  }

  const settled = !streaming && state.revealed >= totalLength;
  if (settled) {
    state.finishRate = null;
    state.carry = 0;
  }
  const hasPendingBacklog = streaming
    ? state.revealed < revealableEnd
    : state.revealed < totalLength;
  return { revealed: state.revealed, settled, hasPendingBacklog };
}

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/;
const TABLE_ROW_RE = /^[ \t]*\|.*\|[ \t]*$/;
const TABLE_SEP_RE = /^[ \t]*\|?([ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$/;

interface OpenFenceState {
  char: "`" | "~";
  len: number;
  lineStart: number;
  bodyStart: number;
}

let stabilizeFenceCache: {
  source: string;
  completedOffset: number;
  openFence: OpenFenceState | null;
} = {
  source: "",
  completedOffset: 0,
  openFence: null,
};

function isClosingFenceLine(
  source: string,
  start: number,
  end: number,
  char: "`" | "~",
  minLen: number,
): boolean {
  let pos = start;
  let indent = 0;
  while (pos < end && indent < 3 && (source.charCodeAt(pos) === 32 || source.charCodeAt(pos) === 9)) {
    pos += 1;
    indent += 1;
  }
  const fenceCode = char.charCodeAt(0);
  let count = 0;
  while (pos < end && source.charCodeAt(pos) === fenceCode) {
    pos += 1;
    count += 1;
  }
  if (count < minLen) return false;
  while (pos < end) {
    const code = source.charCodeAt(pos);
    if (code !== 32 && code !== 9) return false;
    pos += 1;
  }
  return true;
}

function advanceFenceLine(
  source: string,
  lineStart: number,
  lineEnd: number,
  hasTrailingNewline: boolean,
  openFence: OpenFenceState | null,
): OpenFenceState | null {
  if (!openFence) {
    const line = source.slice(lineStart, lineEnd);
    const match = FENCE_OPEN_RE.exec(line);
    if (match && !(match[1][0] === "`" && match[2].includes("`"))) {
      return {
        char: match[1][0] as "`" | "~",
        len: match[1].length,
        lineStart,
        bodyStart: hasTrailingNewline ? lineEnd + 1 : -1,
      };
    }
    return null;
  }
  return isClosingFenceLine(source, lineStart, lineEnd, openFence.char, openFence.len)
    ? null
    : openFence;
}

function matchesCachedPrefix(source: string, reference: string, length: number): boolean {
  if (length <= 0 || source.length < length || reference.length < length) return false;
  if (source.charCodeAt(length - 1) !== reference.charCodeAt(length - 1)) return false;
  if (source.charCodeAt(0) !== reference.charCodeAt(0)) return false;
  return source.startsWith(reference.slice(0, length));
}

export function stabilizeStreamingMarkdown(source: string, streaming: boolean): string {
  if (!streaming || !source) return source;

  let scanStart = 0;
  let openFence: OpenFenceState | null = null;
  if (matchesCachedPrefix(source, stabilizeFenceCache.source, stabilizeFenceCache.completedOffset)) {
    scanStart = stabilizeFenceCache.completedOffset;
    openFence = stabilizeFenceCache.openFence ? { ...stabilizeFenceCache.openFence } : null;
  }

  let pos = scanStart;
  while (pos < source.length) {
    const nl = source.indexOf("\n", pos);
    if (nl < 0) break;
    openFence = advanceFenceLine(source, pos, nl, true, openFence);
    pos = nl + 1;
  }

  stabilizeFenceCache = {
    source,
    completedOffset: pos,
    openFence: openFence ? { ...openFence } : null,
  };

  const finalFence = advanceFenceLine(source, pos, source.length, false, openFence);

  if (finalFence) {
    if (finalFence.bodyStart < 0 || source.slice(finalFence.bodyStart).trim().length === 0) {
      return source.slice(0, finalFence.lineStart > 0 ? finalFence.lineStart - 1 : 0).trimEnd();
    }
    return source;
  }

  const lastNewline = pos - 1;
  const lastLine = source.slice(pos);
  const prevNewline = lastNewline >= 0 ? source.lastIndexOf("\n", lastNewline - 1) : -1;
  const prevLine = lastNewline >= 0 ? source.slice(prevNewline + 1, lastNewline) : "";
  const prevPrevNewline = prevNewline >= 0 ? source.lastIndexOf("\n", prevNewline - 1) : -1;
  const prevPrevLine = prevNewline >= 0 ? source.slice(prevPrevNewline + 1, prevNewline) : "";

  if (/^[ \t]*\|/.test(lastLine) && !TABLE_ROW_RE.test(prevLine) && !TABLE_SEP_RE.test(prevLine)) {
    return lastNewline >= 0 ? source.slice(0, lastNewline).trimEnd() : "";
  }
  if (
    TABLE_ROW_RE.test(prevLine)
    && !TABLE_ROW_RE.test(prevPrevLine)
    && !TABLE_SEP_RE.test(prevPrevLine)
    && /^[ \t]*\|?[\s:|-]*$/.test(lastLine)
  ) {
    return prevNewline >= 0 ? source.slice(0, prevNewline).trimEnd() : "";
  }

  return hideTrailingIncompleteMarker(source);
}

function hasOddUnescaped(text: string, token: string): boolean {
  let odd = false;
  for (let pos = 0; pos < text.length;) {
    const found = text.indexOf(token, pos);
    if (found < 0) break;
    if (found === 0 || text[found - 1] !== "\\") odd = !odd;
    pos = found + token.length;
  }
  return odd;
}

function hideTrailingIncompleteMarker(text: string): string {
  if (/(^|[^\\])\\$/.test(text)) return text.slice(0, -1);
  if (/\\[([]$/.test(text)) return text.slice(0, -2);
  if (text.endsWith("$$") && hasOddUnescaped(text, "$$")) return text.slice(0, -2);
  if (text.endsWith("~~") && hasOddUnescaped(text, "~~")) return text.slice(0, -2);
  const runMatch = /(`{1,3}|\*{1,3})$/.exec(text);
  if (runMatch) {
    const before = text.slice(0, -runMatch[1].length);
    if (!before || /[\s([{—–-]$/.test(before)) return before;
  }
  return text;
}
