/**
 * Streaming text pacing, unit segmentation, and in-progress Markdown stabilization.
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
const CLOSING_WRAP_RE = /[”’"'）)】》」』\]}]/u;
const HORIZONTAL_SPACE_RE = /^[ \t]+$/;
const isNewline = (part: string) => part === "\n" || part === "\r\n";
const graphemeSegmenter = typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
  ? new Intl.Segmenter(undefined, { granularity: "grapheme" }) : null;

export function splitRevealUnits(text: string, unit: StreamRevealUnit): RevealUnit[] {
  if (!text) return [];
  const words: RevealUnit[] = [];
  let end = 0;
  if (unit === "letter") {
    // Segment offsets are UTF-16 indices, as are the source slices used for pacing.
    if (graphemeSegmenter) {
      for (const { segment, index } of graphemeSegmenter.segment(text)) {
        words.push({ start: index, end: index + segment.length, text: segment, complete: true });
      }
    } else {
      for (const part of text) {
        const start = end;
        end += part.length;
        words.push({ start, end, text: part, complete: true });
      }
    }
    return words;
  }

  const parts = graphemeSegmenter
    ? Array.from(graphemeSegmenter.segment(text), part => part.segment) : Array.from(text);
  for (let i = 0; i < parts.length;) {
    const first = parts[i++];
    const start = end;
    end += first.length;
    let complete = true;
    if (!isNewline(first)) {
      if (CJK_CHAR_RE.test(first)) {
        while (i < parts.length && CLOSING_PUNCT_RE.test(parts[i])) end += parts[i++].length;
      } else if (!HORIZONTAL_SPACE_RE.test(first)) {
        while (i < parts.length && !isNewline(parts[i])
          && !HORIZONTAL_SPACE_RE.test(parts[i]) && !CJK_CHAR_RE.test(parts[i])) {
          end += parts[i++].length;
        }
        complete = i < parts.length || end - start > 24 || /[,.;:!?)}\]'"`]$/.test(text[end - 1]);
      }
      while (i < parts.length && HORIZONTAL_SPACE_RE.test(parts[i])) end += parts[i++].length;
    }
    words.push({ start, end, text: text.slice(start, end), complete });
  }
  if (unit === "word") return words;

  const phrases: RevealUnit[] = [];
  let start = 0;
  for (let i = 0; i < words.length; i++) {
    if (!isPhraseEndingWord(text, words[i])) continue;
    while (i + 1 < words.length && !isNewline(words[i + 1].text)
      && Array.from(words[i + 1].text.trim()).every(ch => CLOSING_WRAP_RE.test(ch))) i++;
    const end = words[i].end;
    phrases.push({ start, end, text: text.slice(start, end), complete: true });
    start = end;
  }
  if (start < text.length) phrases.push({ start, end: text.length, text: text.slice(start), complete: false });
  return phrases;
}

function isPhraseEndingWord(text: string, word: RevealUnit): boolean {
  if (isNewline(word.text)) return true;
  let i = word.start + word.text.trimEnd().length - 1;
  while (i > word.start && CLOSING_WRAP_RE.test(text[i])) i--;
  if (i < word.start) return false;
  if (/[，。、；：！？]/u.test(text[i])) return true;
  if (!/[,.;:!?]/.test(text[i]) || /[\p{L}\p{N}_/]/u.test(text[i + 1] ?? "")) return false;
  return !(i + 1 === text.length && /[.,:]/.test(text[i]) && /\d/.test(text[i - 1]));
}

export function createPaceState(initialRevealed: number, speedCps: number = STREAM_REVEAL_DEFAULTS.speedCps): PaceState {
  return { revealed: Math.max(0, initialRevealed), rate: speedCps, carry: 0, finishRate: null };
}

export function stepPaceState(
  state: PaceState,
  source: string,
  streaming: boolean,
  unit: StreamRevealUnit,
  dtSec: number,
  speedCps: number = STREAM_REVEAL_DEFAULTS.speedCps,
): { revealed: number; settled: boolean; hasPendingBacklog: boolean } {
  const total = source.length;
  if (state.revealed > total) {
    state.revealed = total;
    state.carry = 0;
  }
  const start = state.revealed;
  const remaining = total - start;
  let backlog = remaining;
  if (remaining > 0) {
    const { backlogWindowSec, finishWindowSec, minSpeedFactor, rateSmoothing } = STREAM_REVEAL_DEFAULTS;
    const rate = Math.max(state.rate, remaining / (streaming ? backlogWindowSec : finishWindowSec));
    const estimate = Math.ceil(rate * dtSec + state.carry) + 16;
    const window = unit === "letter" ? Math.max(64, estimate * 2)
      : unit === "word" ? Math.max(128, estimate * 2 + 48) : remaining;
    const units = splitRevealUnits(source.slice(start, start + window), unit);

    if (streaming) {
      // Only the final word/phrase can be incomplete. A bounded window may also
      // end mid-word; don't count that artificial cut as the end of the backlog.
      const last = window >= remaining ? units.at(-1)
        : unit === "word" ? splitRevealUnits(source.slice(Math.max(start, total - 32)), unit).at(-1) : undefined;
      if (last && !last.complete) backlog -= last.text.length;
      state.finishRate = null;
      if (!backlog) return { revealed: start, settled: false, hasPendingBacklog: false };
      const target = Math.max(minSpeedFactor * speedCps, backlog / backlogWindowSec);
      state.rate += (target - state.rate) * Math.min(1, dtSec * rateSmoothing);
    } else {
      state.finishRate ??= rate;
      state.rate = state.finishRate;
    }
    state.carry += state.rate * dtSec;
    const maxCost = Math.max(1, speedCps * (unit === "phrase" ? 0.12 : 0.35));
    for (const item of units) {
      const cost = Math.min(item.end - item.start, maxCost);
      if (item.end > backlog || (streaming && !item.complete) || state.carry < cost) break;
      state.carry -= cost;
      state.revealed = start + item.end;
    }
    if (state.revealed >= start + backlog) state.carry = Math.min(state.carry, 1);
  }
  const settled = !streaming && state.revealed >= total;
  if (settled) {
    state.finishRate = null;
    state.carry = 0;
  }
  return { revealed: state.revealed, settled, hasPendingBacklog: state.revealed < start + backlog };
}

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/;
const TABLE_ROW_RE = /^[ \t]*\|.*\|[ \t]*$/;
const TABLE_SEP_RE = /^[ \t]*\|?([ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$/;
const isTableLine = (line: string) => TABLE_ROW_RE.test(line) || TABLE_SEP_RE.test(line);

export function matchesCachedPrefix(source: string, reference: string, length: number): boolean {
  return length > 0 && source.length >= length && reference.length >= length
    && source.charCodeAt(length - 1) === reference.charCodeAt(length - 1)
    && source.charCodeAt(0) === reference.charCodeAt(0)
    && source.startsWith(reference.slice(0, length));
}

// Shared with the block cache. Do not slice each body line of a streaming code block.
export function isClosingFence(source: string, start: number, end: number, marker: string): boolean {
  let pos = start;
  while (pos < end && pos < start + 3 && (source[pos] === " " || source[pos] === "\t")) pos++;
  const first = pos;
  while (pos < end && source[pos] === marker[0]) pos++;
  if (pos - first < marker.length) return false;
  while (pos < end && (source[pos] === " " || source[pos] === "\t")) pos++;
  return pos === end;
}

interface OpenFence { marker: string; start: number; body: number }
interface FenceCursor { source: string; offset: number; fence: OpenFence | null }
let cursor: FenceCursor = { source: "", offset: 0, fence: null };

export function stabilizeStreamingMarkdown(source: string, streaming: boolean): string {
  if (!streaming || !source) return source;
  const cached = matchesCachedPrefix(source, cursor.source, cursor.offset);
  let offset = cached ? cursor.offset : 0;
  let fence = cached ? cursor.fence : null;
  // Cache only complete lines. The partial final line can still change type.
  for (;;) {
    const newline = source.indexOf("\n", offset);
    const end = newline < 0 ? source.length : newline;
    if (newline < 0) cursor = { source, offset, fence };
    if (fence) {
      if (isClosingFence(source, offset, end, fence.marker)) fence = null;
    } else {
      const match = FENCE_OPEN_RE.exec(source.slice(offset, end));
      if (match && !(match[1][0] === "`" && match[2].includes("`"))) {
        fence = { marker: match[1], start: offset, body: end + 1 };
      }
    }
    if (newline < 0) break;
    offset = newline + 1;
  }
  if (fence) return source.slice(fence.body).trim() ? source : source.slice(0, fence.start).trimEnd();

  const last = source.slice(offset);
  const prevStart = offset ? source.lastIndexOf("\n", offset - 2) + 1 : 0;
  const prev = offset ? source.slice(prevStart, offset - 1) : "";
  if (/^[ \t]*\|/.test(last) && !isTableLine(prev)) return source.slice(0, offset).trimEnd();
  if (TABLE_ROW_RE.test(prev) && /^[ \t]*\|?[\s:|-]*$/.test(last)) {
    const before = prevStart ? source.slice(source.lastIndexOf("\n", prevStart - 2) + 1, prevStart - 1) : "";
    if (!isTableLine(before)) return source.slice(0, prevStart).trimEnd();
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
  const pair = text.slice(-2);
  if ((pair === "$$" || pair === "~~") && hasOddUnescaped(text, pair)) return text.slice(0, -2);
  const run = /(`{1,3}|\*{1,3})$/.exec(text);
  if (run) {
    const before = text.slice(0, run.index);
    if (!before || /[\s([{—–-]$/.test(before)) return before;
  }
  return text;
}
