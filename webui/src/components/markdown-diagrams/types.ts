export interface DiagramInput {
  source: string;
  width: number;
  fonts: { sans: string; mono: string; size: number };
}

const failures = ["syntax", "unsupported", "policy", "limit", "load", "deadline", "worker", "image", "capability"] as const;
export type DiagramFailure = typeof failures[number];
export const isDiagramFailure = (value: unknown): value is DiagramFailure => failures.some(reason => reason === value);

export interface DiagramTemplate {
  content: string;
  style: string;
  width: number;
  height: number;
  label: string;
}

export type DiagramReply = { kind: "started" }
  | { kind: "image"; template: DiagramTemplate }
  | { kind: "failed"; reason: DiagramFailure };

export const SOURCE_LIMIT = 50_000;
export const OUTPUT_LIMIT = 1_048_576;
export const MAX_DIMENSION = 8192;
export const MAX_PIXELS = 8_000_000;

export const PALETTE_KEYS = Object.freeze(["bg", "fg", "muted", "line", "surface", "surface-alt", "border", "accent", "critical",
  ...Array.from({ length: 8 }, (_, i) => `series-${i + 1}`)].map(role => `--pele-${role}`));

export function validSize(value: unknown, max = MAX_DIMENSION): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= max;
}
export const validFontSize = (value: number) => validSize(value, 200);
