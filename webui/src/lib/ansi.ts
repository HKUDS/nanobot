export type AnsiSegment = {
  text: string;
  style?: AnsiStyle;
};

type AnsiStyle = {
  backgroundColor?: string;
  color?: string;
  fontStyle?: "italic";
  fontWeight?: number;
  opacity?: number;
  textDecorationLine?: "underline";
};

type AnsiColor = number | string;
type AnsiTheme = "light" | "dark";
type AnsiState = {
  backgroundColor?: AnsiColor;
  color?: AnsiColor;
  intensity?: "bold" | "dim";
  inverse?: boolean;
  italic?: boolean;
  underline?: boolean;
};

const ESC = String.fromCharCode(27);
const ANSI_PATTERN = new RegExp(`${ESC}\\[[0-?]*[ -/]*[@-~]`, "g");

const ANSI_PALETTE = [
  "#000000", "#cd3131", "#0dbc79", "#e5e510",
  "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5",
  "#666666", "#f14c4c", "#23d18b", "#f5f543",
  "#3b8eea", "#d670d6", "#29b8db", "#ffffff",
];
const ANSI_FOREGROUNDS: Record<AnsiTheme, string[]> = {
  light: [
    "#18181b", "#b91c1c", "#166534", "#854d0e",
    "#1d4ed8", "#7e22ce", "#0e7490", "#52525b",
    "#62626b", "#b91c1c", "#166534", "#854d0e",
    "#1d4ed8", "#86198f", "#155e75", "#3f3f46",
  ],
  dark: [
    "#a1a1aa", "#fca5a5", "#86efac", "#fde047",
    "#93c5fd", "#d8b4fe", "#67e8f9", "#e5e7eb",
    "#a1a1aa", "#fca5a5", "#86efac", "#fef08a",
    "#93c5fd", "#e9d5ff", "#a5f3fc", "#ffffff",
  ],
};

const RGB_STEPS = [0, 95, 135, 175, 215, 255];

export function hasAnsi(value: string): boolean {
  ANSI_PATTERN.lastIndex = 0;
  return ANSI_PATTERN.test(value);
}

export function stripAnsi(value: string): string {
  ANSI_PATTERN.lastIndex = 0;
  return value.replace(ANSI_PATTERN, "");
}

function colorFrom256(value: number): AnsiColor | undefined {
  if (value < 0 || value > 255) return undefined;
  if (value < 16) return value;
  if (value < 232) {
    const offset = value - 16;
    const red = RGB_STEPS[Math.floor(offset / 36)];
    const green = RGB_STEPS[Math.floor((offset % 36) / 6)];
    const blue = RGB_STEPS[offset % 6];
    return `rgb(${red}, ${green}, ${blue})`;
  }
  const gray = 8 + ((value - 232) * 10);
  return `rgb(${gray}, ${gray}, ${gray})`;
}

function applySgr(state: AnsiState, sequence: string): AnsiState {
  if (!sequence.endsWith("m")) return state;
  const params = sequence.slice(2, -1).trim().split(/[;:]/).map(part => {
    const value = Number.parseInt(part || "0", 10);
    return Number.isFinite(value) ? value : 0;
  });
  for (let i = 0; i < params.length; i++) {
    const code = params[i];
    if (code === 0) state = {};
    else if (code === 1 || code === 2 || code === 22) {
      state.intensity = code === 1 ? "bold" : code === 2 ? "dim" : undefined;
    } else if (code === 3 || code === 23) state.italic = code === 3;
    else if (code === 4 || code === 24) state.underline = code === 4;
    else if (code === 7 || code === 27) state.inverse = code === 7;
    else if (code >= 30 && code <= 37) state.color = code - 30;
    else if (code >= 40 && code <= 47) state.backgroundColor = code - 40;
    else if (code >= 90 && code <= 97) state.color = code - 90 + 8;
    else if (code >= 100 && code <= 107) state.backgroundColor = code - 100 + 8;
    else if (code === 39) delete state.color;
    else if (code === 49) delete state.backgroundColor;
    else if (code === 38 || code === 48) {
      const key = code === 38 ? "color" : "backgroundColor";
      if (params[i + 1] === 5) {
        state[key] = colorFrom256(params[i + 2]) ?? state[key];
        i += 2;
      } else if (params[i + 1] === 2) {
        const rgb = params.slice(i + 2, i + 5);
        if (rgb.length === 3 && rgb.every(v => v >= 0 && v <= 255)) state[key] = `rgb(${rgb.join(", ")})`;
        i += 4;
      }
    }
  }
  return state;
}

function styleFromState(state: AnsiState, theme: AnsiTheme): AnsiStyle | undefined {
  const palette = state.backgroundColor === undefined ? ANSI_FOREGROUNDS[theme] : ANSI_PALETTE;
  const foreground = typeof state.color === "number" ? palette[state.color] : state.color;
  const background = typeof state.backgroundColor === "number"
    ? ANSI_PALETTE[state.backgroundColor] : state.backgroundColor;
  const style: AnsiStyle = {};
  if (state.inverse) {
    style.color = background ?? "hsl(var(--background))";
    style.backgroundColor = foreground ?? "hsl(var(--foreground))";
  } else {
    if (foreground) style.color = foreground;
    if (background) style.backgroundColor = background;
  }
  if (state.intensity === "bold") style.fontWeight = 700;
  if (state.intensity === "dim") style.opacity = 0.72;
  if (state.italic) style.fontStyle = "italic";
  if (state.underline) style.textDecorationLine = "underline";
  return Object.keys(style).length ? style : undefined;
}

export function parseAnsiSegments(value: string, theme: AnsiTheme): AnsiSegment[] {
  const segments: AnsiSegment[] = [];
  let state: AnsiState = {};
  let cursor = 0;
  function emit(end: number) {
    if (cursor < end) segments.push({ text: value.slice(cursor, end), style: styleFromState(state, theme) });
  }
  ANSI_PATTERN.lastIndex = 0;
  for (const match of value.matchAll(ANSI_PATTERN)) {
    const index = match.index ?? 0;
    emit(index);
    state = applySgr(state, match[0]);
    cursor = index + match[0].length;
  }
  emit(value.length);
  return segments;
}

export function parseAnsiLines(value: string, theme: AnsiTheme): AnsiSegment[][] {
  const lines: AnsiSegment[][] = [[]];
  for (const { text, style } of parseAnsiSegments(value, theme)) {
    const parts = text.split("\n");
    for (let index = 0; index < parts.length; index++) {
      if (index > 0) lines.push([]);
      const part = parts[index];
      if (part) lines[lines.length - 1].push(style ? { text: part, style } : { text: part });
    }
  }
  return lines;
}
