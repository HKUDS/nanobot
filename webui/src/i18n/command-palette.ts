import { paletteLocaleLoaders } from "virtual:nanobot-command-palette-manifest";
import { commandLocale } from "../../../packages/client-events/command-locale";
import type { SupportedLocale } from "./config";

const loadedPalettes = new Map<string, Record<string, string>>();
const pendingPalettes = new Map<string, Promise<Record<string, string>>>();

export async function loadCommandPaletteLocale(
  locale: SupportedLocale,
): Promise<Record<string, string>> {
  const code = commandLocale(locale);
  const existing = loadedPalettes.get(code);
  if (existing) return existing;

  const inflight = pendingPalettes.get(code);
  if (inflight) return inflight;

  const loader = paletteLocaleLoaders[code] ?? paletteLocaleLoaders.en;
  if (!loader) {
    throw new Error(`No command palette locale bundle registered for '${code}' or 'en'`);
  }

  const pending = loader()
    .then(({ default: messages }) => {
      loadedPalettes.set(code, messages);
      return messages;
    })
    .finally(() => {
      pendingPalettes.delete(code);
    });
  pendingPalettes.set(code, pending);
  return pending;
}

export function commandPaletteLabel(
  command: string,
  field: "title" | "description",
  locale: string,
): string | undefined {
  const key = `palette.${command.replace(/^\//, "")}.${field}`;
  const code = commandLocale(locale);
  const active = loadedPalettes.get(code);
  if (active && Object.hasOwn(active, key)) return active[key];
  const fallback = loadedPalettes.get("en");
  if (fallback && Object.hasOwn(fallback, key)) return fallback[key];
  return undefined;
}
