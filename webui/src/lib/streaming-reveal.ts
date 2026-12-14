/**
 * Streaming text pacing, unit segmentation, and in-progress Markdown
 * stabilization helpers.
 *
 * Adapted from the streamed text presentation design by kubai087
 * (https://github.com/kubai087).
 */

export type StreamRevealUnit = "letter" | "word" | "phrase";

export const STREAM_REVEAL_DEFAULTS = {
  /** Default reveal speed in characters per second. */
  speedCps: 110,
  /** Backlog target window in seconds (text stays ~0.4 s behind arrival). */
  backlogWindowSec: 0.4,
  /** Floor rate factor relative to speedCps when backlog is small. */
  minSpeedFactor: 0.4,
  /** Exponential smoothing speed for rate adjustments (1/s). */
  rateSmoothing: 5,
  /** Catch-up window after stream ends so remaining text finishes within ~0.3 s. */
  finishWindowSec: 0.3,
  /** Total Blur-in fade duration in milliseconds (matches CSS keyframes). */
  blurInDurationMs: 400,
  /** Reduced-motion fade duration in milliseconds (no blur or movement). */
  reducedMotionDurationMs: 150,
  /** Initial mount text length below which a brand-new first chunk still blurs in. */
  initialBlurMaxChars: 80,
} as const;

export interface RevealUnit {
  start: number;
  end: number;
  text: string;
  /** False for a trailing word/phrase fragment whose boundary has not arrived. */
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

/**
 * Split text into display units:
 * - `letter`: one grapheme cluster at a time.
 * - `word`: Latin/numeric words up to trailing space; CJK reveals per character
 *   with closing punctuation kept attached.
 * - `phrase`: groups units up to a real phrase-ending punctuation mark (skipping
 *   numbers, identifiers, and URLs) or newline.
 */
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

/**
 * Advance the pacing state by one animation frame (`dtSec`).
 */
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

  // Bound the slice fed into Intl.Segmenter so large bursts stay O(step) instead of O(backlog).
  let sliceLen = remaining;
  let revealableEnd = totalLength;
  if (unit === "letter") {
    sliceLen = Math.min(remaining, Math.max(64, estimatedStep * 2));
  } else if (unit === "word") {
    sliceLen = Math.min(remaining, Math.max(128, estimatedStep * 2 + 48));
    if (streaming && sliceLen < remaining) {
      // Only a trailing incomplete word at the end of `source` (<= 24 chars) is held back.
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

/**
 * Stabilize in-progress Markdown before passing to `remend` / `Streamdown`:
 * 1. Hide an unclosed code fence until its opening line and first code characters arrive.
 * 2. Hide an incomplete GFM table header until the separator row is complete.
 * 3. Hide dangling half-written inline markers at the very end (`*`, `**`, `` ` ``, `~~`, `$$`, `\[`).
 */
export function stabilizeStreamingMarkdown(source: string, streaming: boolean): string {
  if (!streaming || !source) return source;

  const lines = source.split("\n");
  let openFence: { char: "`" | "~"; len: number; lineIndex: number } | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!openFence) {
      const match = FENCE_OPEN_RE.exec(line);
      if (match && !(match[1][0] === "`" && match[2].includes("`"))) {
        openFence = { char: match[1][0] as "`" | "~", len: match[1].length, lineIndex: i };
      }
    } else if (new RegExp(`^[ \\t]{0,3}${openFence.char}{${openFence.len},}[ \\t]*$`).test(line)) {
      openFence = null;
    }
  }

  if (openFence) {
    const body = lines.slice(openFence.lineIndex + 1).join("\n");
    if (lines.length < openFence.lineIndex + 2 || body.trim().length === 0) {
      return lines.slice(0, openFence.lineIndex).join("\n").trimEnd();
    }
    return source;
  }

  const lastIdx = lines.length - 1;
  const lastLine = lines[lastIdx];
  const prevLine = lastIdx >= 1 ? lines[lastIdx - 1] : "";
  const prevPrevLine = lastIdx >= 2 ? lines[lastIdx - 2] : "";

  if (/^[ \t]*\|/.test(lastLine) && !TABLE_ROW_RE.test(prevLine) && !TABLE_SEP_RE.test(prevLine)) {
    return lines.slice(0, lastIdx).join("\n").trimEnd();
  }
  if (
    TABLE_ROW_RE.test(prevLine)
    && !TABLE_ROW_RE.test(prevPrevLine)
    && !TABLE_SEP_RE.test(prevPrevLine)
    && /^[ \t]*\|?[\s:|-]*$/.test(lastLine)
  ) {
    return lines.slice(0, lastIdx - 1).join("\n").trimEnd();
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
