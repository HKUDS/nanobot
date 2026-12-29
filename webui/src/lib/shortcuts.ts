import { isApplePlatform } from "./keyboard-platform";

const bindings = {
  newChat: "Mod+Shift+O",
  search: "Mod+K",
  overview: "Mod+1",
  apps: "Mod+Shift+1",
  automations: "Mod+Shift+2",
  settings: "Mod+,",
  shortcuts: "Mod+/",
  previous: "Alt+ArrowUp",
  next: "Alt+ArrowDown",
  previousPane: "Alt+Shift+ArrowUp",
  nextPane: "Alt+Shift+ArrowDown",
  rename: "F2",
  archive: "Mod+Shift+E",
  focus: "Shift+Escape",
  stop: "Mod+.",
  find: "Mod+F",
} as const;
export type Shortcut = keyof typeof bindings;
export type SearchMode = "sessions" | "commands" | "shortcuts";
export type Command = Shortcut | "pin" | "unpin" | "detach" | "model" | "thinking" | "project" | "access"
  | "channels" | "skills" | "theme" | "copy" | "edit";
export type Commands = Partial<Record<Command, () => void>>;

const symbols: Record<string, string> = { ArrowUp: "↑", ArrowDown: "↓", Escape: "Esc" };
const appleModifiers: Record<string, string> = { Mod: "⌘", Shift: "⇧", Alt: "⌥" };

export function shortcutKeys(id: Command, apple = isApplePlatform()): string[] {
  if (!(id in bindings)) return [];
  return bindings[id as Shortcut].split("+").map(key => symbols[key]
    ?? (apple ? appleModifiers[key] ?? key : key === "Mod" ? "Ctrl" : key));
}

export function shortcutLabel(id: Command, apple = isApplePlatform()): string {
  return shortcutKeys(id, apple).join(apple ? "" : "+");
}

export function shortcutSearchText(id: Command): string {
  const words = shortcutLabel(id, false);
  if (!words || !isApplePlatform()) return words;
  const keys = shortcutKeys(id, true);
  return `${keys.join("")} ${keys.join("+")} ${words.replace("Ctrl", "Cmd").replace("Alt", "Option")}`;
}

export function shortcutAria(id: Shortcut): string {
  const keys = bindings[id];
  return keys.startsWith("Mod+") ? `${keys.replace("Mod", "Meta")} ${keys.replace("Mod", "Control")}` : keys;
}

const byKeys = new Map<string, Shortcut>((Object.keys(bindings) as Shortcut[]).map(id => [bindings[id], id]));

export function matchShortcut(event: KeyboardEvent): Shortcut | undefined {
  if (event.defaultPrevented || event.repeat || event.isComposing || event.keyCode === 229
    || (event.metaKey && event.ctrlKey) || event.getModifierState?.("AltGraph")) return;
  const mod = event.ctrlKey || event.metaKey;
  if (event.key === "?" && !mod && !event.altKey) return "shortcuts";
  // Shift changes the number row. Prefer the typed letter on Latin layouts, the physical key otherwise.
  let key = event.key;
  if (/^Digit\d$/.test(event.code)) key = event.code.slice(-1);
  else if (key?.length === 1) {
    key = key.charCodeAt(0) > 127 && /^Key[A-Z]$/.test(event.code) ? event.code.slice(-1) : key.toUpperCase();
  }
  return byKeys.get(`${mod ? "Mod+" : ""}${event.altKey ? "Alt+" : ""}${event.shiftKey ? "Shift+" : ""}${key}`);
}
