export interface ThreadFact {
  event: string; turn_id?: string; turn_seq?: number;
  projection_receipts?: Array<{ turn_id: string; ranges: Ranges }>; stream_id?: string; text?: string;
  text_from_seq?: number; resuming?: boolean; merge_next?: boolean;
}
type Ranges = Array<[number, number]>;
export type Members = Map<string, Ranges>;
export interface TextSource {
  turn: string; phase: "answer" | "reasoning"; stream: string; after: number | null; through: number;
  end: number | null; snapshot: boolean; certified: boolean; members: Ranges;
}
function rangeAt(ranges: Ranges, seq: number): number {
  let low = 0, high = ranges.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (ranges[mid][1] < seq) low = mid + 1;
    else high = mid;
  }
  return low;
}
export function addRange(ranges: Ranges, first: number, last = first): void {
  let start = first, end = last, index = rangeAt(ranges, start - 1);
  const from = index;
  while (index < ranges.length && ranges[index][0] <= end + 1) {
    start = Math.min(start, ranges[index][0]);
    end = Math.max(end, ranges[index][1]);
    index++;
  }
  ranges.splice(from, index - from, [start, end]);
}
export function contains(ranges: Ranges | undefined, seq: number): boolean {
  if (!ranges) return false;
  const idx = rangeAt(ranges, seq);
  return idx < ranges.length && ranges[idx][0] <= seq;
}
export function mergeMembers(target: Members, source: Members): void {
  for (const [turn, ranges] of source) {
    const existing = target.get(turn) ?? [];
    for (const [first, last] of ranges) addRange(existing, first, last);
    target.set(turn, existing);
  }
}
export const copyMembers = (value: Members): Members =>
  new Map(Array.from(value, ([key, ranges]) => [key, ranges.map(([a, b]) => [a, b])]));
export function mergeCoveredMembers(target: Members, members: Members, coverage: Members): void {
  for (const [turn, ranges] of members) {
    const covered = coverage.get(turn) ?? [];
    for (const [first, last] of ranges) {
      for (let i = rangeAt(covered, first); i < covered.length && covered[i][0] <= last; i++) {
        const [a, b] = covered[i], kept = target.get(turn) ?? [];
        addRange(kept, Math.max(first, a), Math.min(last, b));
        target.set(turn, kept);
      }
    }
  }
}
export const copyText = (value: TextSource): TextSource => ({ ...value, members: value.members.map(([a, b]) => [a, b]) });
export const textKey = (text: TextSource): string =>
  `${text.turn}\0${text.phase}\0${text.stream}\0${text.phase === "answer" && text.stream ? "w" : text.after === null ? "n" : String(text.after)}`;
export const sameWire = (a: TextSource, b: TextSource): boolean => a.turn === b.turn && a.phase === b.phase && a.stream === b.stream;
export function eventMembers(event: ThreadFact): Members {
  const members: Members = new Map();
  if (event.turn_id && event.turn_seq !== undefined) members.set(event.turn_id, [[event.turn_seq, event.turn_seq]]);
  for (const receipt of event.projection_receipts ?? []) {
    const ranges = members.get(receipt.turn_id) ?? [];
    for (const [first, last] of receipt.ranges) addRange(ranges, first, last);
    members.set(receipt.turn_id, ranges);
  }
  return members;
}
const textPhase = (event: ThreadFact): TextSource["phase"] | null =>
  event.event === "delta" || event.event === "stream_end" ? "answer"
    : event.event === "reasoning_delta" || event.event === "reasoning_end" ? "reasoning" : null;
export function textSource(
  event: ThreadFact, members: Members, boundaries: ReadonlyMap<string, number>,
  knownTurns: ReadonlySet<string>, units: Iterable<{ text: TextSource[] }>,
): TextSource | null {
  const { turn_id: turn, turn_seq: seq, stream_id: stream = "" } = event, phase = textPhase(event);
  if (!turn || seq === undefined || !phase) return null;
  const knownStart = knownTurns.has(turn) ? 0 : null;
  let after = event.text_from_seq !== undefined ? event.text_from_seq - 1
    : phase === "answer" && stream ? 0 : boundaries.get(`${turn}\0${phase}\0${stream}`) ?? knownStart;
  if (after !== null && after >= seq) {
    after = knownStart;
    for (const unit of units) for (const prior of unit.text) {
      if (prior.turn !== turn || prior.phase !== phase || prior.stream !== stream) continue;
      for (const b of [prior.after, prior.end]) if (b !== null && b < seq) after = Math.max(after ?? 0, b);
    }
  }
  const end = event.event === "reasoning_end" || (event.event === "stream_end" && !(event.resuming && event.merge_next)) ? seq : null;
  return {
    turn, phase, stream, after, through: seq, end, certified: event.text_from_seq !== undefined,
    snapshot: event.event.endsWith("end") && typeof event.text === "string" && (phase === "answer" || event.text.length > 0),
    members: members.get(turn)!.map(([a, b]) => [a, b]),
  };
}
export function represented(event: ThreadFact, installed: Members, certificates: readonly TextSource[]): boolean {
  const { turn_id: turn, turn_seq: seq } = event;
  if (!turn || seq === undefined) return false;
  if (contains(installed.get(turn), seq)) return true;
  const phase = certificates.length ? textPhase(event) : null;
  if (!phase) return false;
  const ranges = eventMembers(event).get(turn)!;
  return certificates.some(item => item.snapshot && item.after !== null && item.turn === turn
    && item.phase === phase && item.stream === (event.stream_id ?? "")
    && ranges.every(([first, last]) => first > item.after! && last <= item.through));
}
export function historyCoverage(
  units: Iterable<{ members: Members; text: TextSource[] }>, completeSnapshot: boolean, completed: ReadonlySet<string>,
) {
  const installed: Members = new Map(), durableText = new Map<string, TextSource>();
  for (const unit of units) {
    mergeMembers(installed, unit.members);
    for (const text of unit.text) if (text.snapshot && text.after !== null && (text.certified || (completeSnapshot && completed.has(text.turn)))) {
      const previous = durableText.get(textKey(text));
      if (!previous || text.through > previous.through) durableText.set(textKey(text), copyText(text));
    }
  }
  return { installed, durableText };
}
