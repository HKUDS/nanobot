/**
 * Streaming text pacing, unit segmentation, Markdown stabilization, and
 * Blur-in curve helpers.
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
  /** Total Blur-in fade duration in milliseconds. */
  blurInDurationMs: 400,
  /** Fraction of Blur-in duration over which the blur clears (sharp by 60%). */
  blurClearFraction: 0.6,
  /** Initial Blur-in radius in em (1.5 px at 16 px = 0.09375 em). */
  blurRadiusEm: 0.09375,
  /** Reduced-motion fade duration in milliseconds (no blur or movement). */
  reducedMotionDurationMs: 150,
  /**
   * Maximum initial chunk length that starts animating from offset 0 on mount.
   * Larger pre-existing streams (e.g. switching back to an active chat) start
   * revealed up to their current length so they do not replay from the top.
   */
  initialAnimateMaxChars: 180,
} as const;

export interface RevealUnit {
  start: number;
  end: number;
  text: string;
  /** In phrase mode, false for a trailing fragment whose terminator has not arrived. */
  complete: boolean;
}

export interface PaceState {
  revealed: number;
  rate: number;
  carry: number;
  finishRate: number | null;
}

// CJK ideographs, Kana, Hangul, and fullwidth forms that have no word spaces.
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303F\uFF00-\uFFEF]/u;

// Closing or trailing punctuation kept attached to the preceding CJK character.
const CLOSING_PUNCT_RE = /^[。，、；：！？）】》」』”’…—.,;:!?)\]}"'·•]/u;

// Characters that terminate a phrase when followed by a valid phrase boundary.
const CJK_PHRASE_END_RE = /[，。、；：！？]/u;
const ASCII_PHRASE_END_RE = /[,.;:!?]/;
const CLOSING_WRAP_RE = /[”’"'）)】】》」』)\]}]/u;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const HORIZONTAL_SPACE_RE = /^[ \t]+$/;

type GraphemeSegment = { segment: string; index: number };

const graphemeSegmenter: Intl.Segmenter | null =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

export function splitGraphemes(text: string): GraphemeSegment[] {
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

export function isCjkSegment(segment: string): boolean {
  return CJK_CHAR_RE.test(segment);
}

/**
 * Split text into display units according to the selected granularity.
 *
 * - `letter`: one grapheme cluster at a time.
 * - `word`: Latin/numeric words up to trailing horizontal whitespace; CJK
 *   reveals character-by-character with closing punctuation attached.
 * - `phrase`: groups units up to and including a phrase-ending punctuation mark
 *   (skipping decimal points, thousand separators, identifiers, and URLs) or
 *   newline. Trailing unterminated text is marked `complete: false`.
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

  // Build word-level units first; phrase mode groups these cleanly.
  const words: RevealUnit[] = [];
  let i = 0;
  while (i < graphemes.length) {
    const g = graphemes[i];
    const start = g.index;

    if (g.segment === "\n" || g.segment === "\r\n") {
      words.push({
        start,
        end: start + g.segment.length,
        text: g.segment,
        complete: true,
      });
      i += 1;
      continue;
    }

    if (HORIZONTAL_SPACE_RE.test(g.segment)) {
      let end = start + g.segment.length;
      i += 1;
      while (i < graphemes.length && HORIZONTAL_SPACE_RE.test(graphemes[i].segment)) {
        end = graphemes[i].index + graphemes[i].segment.length;
        i += 1;
      }
      words.push({ start, end, text: text.slice(start, end), complete: true });
      continue;
    }

    if (isCjkSegment(g.segment)) {
      let end = start + g.segment.length;
      i += 1;
      // Keep immediately following closing punctuation with the CJK character.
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

    // Non-CJK word: consume until whitespace, newline, or CJK character.
    let end = start + g.segment.length;
    i += 1;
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
    // Attach trailing horizontal whitespace to the word so spaces do not stall frames.
    while (i < graphemes.length && HORIZONTAL_SPACE_RE.test(graphemes[i].segment)) {
      end = graphemes[i].index + graphemes[i].segment.length;
      i += 1;
    }
    const wordText = text.slice(start, end);
    const hasTrailingBoundary =
      end > wordCoreEnd
      || i < graphemes.length
      || /[,.;:!?)}\]'"`]$/.test(wordText)
      || wordText.length > 24;
    words.push({
      start,
      end,
      text: wordText,
      complete: hasTrailingBoundary,
    });
  }

  if (unit === "word") {
    return words;
  }

  // Phrase mode: group word units up to and including a real phrase terminator.
  const phrases: RevealUnit[] = [];
  let phraseStart = 0;

  for (let w = 0; w < words.length; w += 1) {
    const word = words[w];
    const endsPhrase = isPhraseEndingWord(text, word);
    if (endsPhrase) {
      // Absorb any trailing closing punctuation/quote-only units on the same line.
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
      phrases.push({
        start: phraseStart,
        end,
        text: text.slice(phraseStart, end),
        complete: true,
      });
      phraseStart = end;
    }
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
  if (!trimmed) return true;
  for (const ch of Array.from(trimmed)) {
    if (!CLOSING_WRAP_RE.test(ch)) return false;
  }
  return true;
}

function isPhraseEndingWord(fullText: string, word: RevealUnit): boolean {
  const raw = word.text;
  if (raw === "\n" || raw === "\r\n") return true;

  // Strip trailing horizontal whitespace and closing brackets/quotes to inspect the terminator.
  const trimmed = raw.trimEnd();
  if (!trimmed) return false;

  let cursor = trimmed.length - 1;
  while (cursor > 0 && CLOSING_WRAP_RE.test(trimmed[cursor])) {
    cursor -= 1;
  }
  const ch = trimmed[cursor];

  if (CJK_PHRASE_END_RE.test(ch)) {
    return true;
  }

  if (!ASCII_PHRASE_END_RE.test(ch)) {
    return false;
  }

  // Avoid splitting URLs (e.g. https://example.com), numbers (3.14, 1,000), or code identifiers (a.b).
  const charGlobalIndex = word.start + cursor;
  const nextChar = fullText[charGlobalIndex + 1] ?? "";

  if (ch === ":" && fullText.slice(charGlobalIndex + 1, charGlobalIndex + 3) === "//") {
    return false;
  }

  // If immediately followed by a word char or URL path slash (e.g. 3.14, 1,000, a.b, https://a.b/c), not a phrase boundary.
  if (nextChar && (WORD_CHAR_RE.test(nextChar) || nextChar === "/")) {
    return false;
  }

  // For ASCII terminators at the very end of the currently streamed buffer,
  // wait for a following space/newline/CJK character unless it is clearly
  // sentence-ending punctuation with no digit right before `.` or `,`.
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
 * Returns the updated revealed character count and whether pacing is settled.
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

  const tail = source.slice(state.revealed);
  const tailUnits = splitRevealUnits(tail, unit);

  // Determine the furthest safe offset we may reveal while streaming.
  let revealableEnd = state.revealed;
  for (const item of tailUnits) {
    if (streaming && (unit === "phrase" || unit === "word") && !item.complete) {
      break;
    }
    revealableEnd = state.revealed + item.end;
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
    const alpha = Math.min(1, dtSec * STREAM_REVEAL_DEFAULTS.rateSmoothing);
    state.rate += (target - state.rate) * alpha;
    state.carry += state.rate * dtSec;
  } else {
    // Stream ended: finish remaining text smoothly within ~0.3 s.
    const remaining = totalLength - state.revealed;
    if (state.finishRate === null) {
      state.finishRate = Math.max(
        state.rate,
        remaining / STREAM_REVEAL_DEFAULTS.finishWindowSec,
      );
    }
    state.rate = state.finishRate;
    state.carry += state.rate * dtSec;
  }

  // Cap single-unit carry cost so a complete phrase releases promptly once arrived.
  const maxUnitCost = unit === "phrase"
    ? Math.max(1, speedCps * 0.12)
    : Math.max(1, speedCps * 0.35);

  for (const item of tailUnits) {
    if (streaming && (unit === "phrase" || unit === "word") && !item.complete) {
      break;
    }
    const unitLength = item.end - item.start;
    const cost = Math.min(unitLength, maxUnitCost);
    if (state.carry >= cost) {
      state.carry -= cost;
      state.revealed += unitLength;
    } else {
      break;
    }
  }

  // Clamp carry so it never accumulates unboundedly during pauses.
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

/**
 * Exact cubic-bezier(0, 0, 0.2, 1) ease-out solver matching CSS ease-out.
 */
export function easeOutCubicBezier(t: number): number {
  if (t <= 0) return 0;
  if (t >= 1) return 1;
  // Control points: P0=(0,0), P1=(0,0), P2=(0.2,1), P3=(1,1)
  // Bx(u) = 3*(1-u)*u^2*0.2 + u^3 = 0.6*u^2 + 0.4*u^3
  // By(u) = 3*(1-u)*u^2*1 + u^3 = 3*u^2 - 2*u^3
  let lo = 0;
  let hi = 1;
  let u = t;
  for (let i = 0; i < 10; i += 1) {
    const x = 0.6 * u * u + 0.4 * u * u * u;
    if (Math.abs(x - t) < 1e-4) break;
    if (x < t) lo = u;
    else hi = u;
    u = 0.5 * (lo + hi);
  }
  return 3 * u * u - 2 * u * u * u;
}

export interface BlurInStyle {
  opacity: number;
  blurEm: number;
  settled: boolean;
}

/**
 * Compute opacity and blur radius (in em) for a unit at a given age in ms.
 * - Normal mode: opacity 0 -> 1 eased out over 400ms; blur 0.09em -> 0 within
 *   the first 60% (240ms), then blur is 0 so the filter is dropped completely.
 * - Reduced motion: opacity 0 -> 1 over 150ms with zero blur.
 */
export function computeBlurInStyle(
  ageMs: number,
  reducedMotion: boolean,
): BlurInStyle {
  const duration = reducedMotion
    ? STREAM_REVEAL_DEFAULTS.reducedMotionDurationMs
    : STREAM_REVEAL_DEFAULTS.blurInDurationMs;

  if (ageMs <= 0) {
    return {
      opacity: 0,
      blurEm: reducedMotion ? 0 : STREAM_REVEAL_DEFAULTS.blurRadiusEm,
      settled: false,
    };
  }

  if (ageMs >= duration) {
    return { opacity: 1, blurEm: 0, settled: true };
  }

  const p = ageMs / duration;
  const opacity = easeOutCubicBezier(p);

  if (reducedMotion) {
    return { opacity, blurEm: 0, settled: false };
  }

  const blurDuration = duration * STREAM_REVEAL_DEFAULTS.blurClearFraction;
  if (ageMs >= blurDuration) {
    return { opacity, blurEm: 0, settled: false };
  }

  const blurProgress = easeOutCubicBezier(ageMs / blurDuration);
  const blurEm = STREAM_REVEAL_DEFAULTS.blurRadiusEm * (1 - blurProgress);
  return { opacity, blurEm, settled: false };
}

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$/;
const TABLE_ROW_RE = /^[ \t]*\|.*\|[ \t]*$/;
const TABLE_SEP_RE = /^[ \t]*\|?([ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$/;

/**
 * Stabilize in-progress Markdown before passing to `remend` / `Streamdown`:
 * 1. Show an unclosed fenced code block only once its first complete line has arrived.
 * 2. Show a GFM table only once its header row and separator row are complete.
 * 3. Hide dangling half-written inline markers at the very end (`*`, `**`, `` ` ``, `~~`, `$$`, `\[`).
 */
export function stabilizeStreamingMarkdown(source: string, streaming: boolean): string {
  if (!streaming || !source) return source;

  let text = source;

  // 1. Check whether the tail is inside an unclosed fenced code block.
  const lines = text.split("\n");
  let openFence: { char: "`" | "~"; len: number; lineIndex: number } | null = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!openFence) {
      const match = FENCE_OPEN_RE.exec(line);
      if (match) {
        const marker = match[1];
        const info = match[2];
        // Backtick fences cannot have backticks in info string.
        if (marker[0] === "`" && info.includes("`")) continue;
        openFence = { char: marker[0] as "`" | "~", len: marker.length, lineIndex: i };
      }
    } else {
      const closeRe = new RegExp(`^[ \\t]{0,3}${openFence.char}{${openFence.len},}[ \\t]*$`);
      if (closeRe.test(line)) {
        openFence = null;
      }
    }
  }

  if (openFence) {
    // Wait until at least one complete code line after the opening fence has arrived.
    // lines[openFence.lineIndex] = opening fence
    // lines[openFence.lineIndex + 1] = first code line (complete only if lineIndex + 2 exists)
    const hasFirstCompleteLine = lines.length >= openFence.lineIndex + 3;
    if (!hasFirstCompleteLine) {
      const before = lines.slice(0, openFence.lineIndex).join("\n");
      return before.trimEnd();
    }
    // Inside a code block with at least one complete line: do not strip code characters.
    return text;
  }

  // 2. Hold back an incomplete GFM table header until the separator row is complete with a newline.
  if (lines.length >= 1) {
    const lastIdx = lines.length - 1;
    const lastLine = lines[lastIdx];
    const prevLine = lastIdx >= 1 ? lines[lastIdx - 1] : "";
    const prevPrevLine = lastIdx >= 2 ? lines[lastIdx - 2] : "";

    // Case A: Single trailing line starting with `|` (incomplete header row), not part of an existing table.
    if (/^[ \t]*\|/.test(lastLine) && !TABLE_ROW_RE.test(prevLine) && !TABLE_SEP_RE.test(prevLine)) {
      return lines.slice(0, lastIdx).join("\n").trimEnd();
    }
    // Case B: Header row completed on prevLine, separator row still being typed on lastLine (no trailing \n yet).
    if (
      TABLE_ROW_RE.test(prevLine)
      && !TABLE_ROW_RE.test(prevPrevLine)
      && !TABLE_SEP_RE.test(prevPrevLine)
      && (/^[ \t]*\|?[\s:|-]*$/.test(lastLine))
    ) {
      return lines.slice(0, lastIdx - 1).join("\n").trimEnd();
    }
  }

  // 3. Hide dangling half-written inline marker at the very end of the text
  //    (only when nothing follows it, so balanced markers like `**bold**` are kept).
  text = hideTrailingIncompleteMarker(text);

  return text;
}

function countUnescapedOccurrences(text: string, token: string): number {
  let count = 0;
  let pos = 0;
  while (pos < text.length) {
    const found = text.indexOf(token, pos);
    if (found < 0) break;
    if (found === 0 || text[found - 1] !== "\\") {
      count += 1;
    }
    pos = found + token.length;
  }
  return count;
}

function hideTrailingIncompleteMarker(text: string): string {
  // Trailing lone `\` before an escape or `\[` / `\(`
  if (/(^|[^\\])\\$/.test(text)) {
    return text.slice(0, -1);
  }
  // Trailing unclosed `\[` or `\(` with nothing after it
  if (/\\[([]$/.test(text)) {
    return text.slice(0, -2);
  }
  // Trailing unclosed `$$`
  if (text.endsWith("$$") && countUnescapedOccurrences(text, "$$") % 2 === 1) {
    return text.slice(0, -2);
  }
  // Trailing unclosed `~~`
  if (text.endsWith("~~") && countUnescapedOccurrences(text, "~~") % 2 === 1) {
    return text.slice(0, -2);
  }
  // Trailing unclosed backticks (1..3) with no content after them
  const backtickMatch = /(`{1,3})$/.exec(text);
  if (backtickMatch) {
    const run = backtickMatch[1];
    const before = text.slice(0, -run.length);
    if (!before || /[\s([{—–-]$/.test(before)) {
      return before;
    }
  }
  // Trailing unclosed `*` / `**` / `***` preceded by whitespace or start of line
  const starMatch = /(\*{1,3})$/.exec(text);
  if (starMatch) {
    const run = starMatch[1];
    const before = text.slice(0, -run.length);
    if (!before || /[\s([{—–-]$/.test(before)) {
      return before;
    }
  }
  return text;
}
