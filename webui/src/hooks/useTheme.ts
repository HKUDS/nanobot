import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { flushSync } from "react-dom";
import { finishSessionTransition } from "@/components/thread/session-transition";
import "./theme-transition.css";

import { useMediaQuery } from "@/hooks/useMediaQuery";

type Theme = "light" | "dark";
export type ThemePreference = Theme | "system";
const STORAGE_KEY = "nanobot-webui.theme";
const ThemeContext = createContext<Theme>("light");

function readStored(): ThemePreference {
  try {
    const value = localStorage.getItem(STORAGE_KEY);
    return value === "light" || value === "dark" ? value : "system";
  } catch {
    return "system";
  }
}

function resolveTheme(preference: ThemePreference, systemDark: boolean): Theme {
  return preference === "system" ? (systemDark ? "dark" : "light") : preference;
}

function persistTheme(value: ThemePreference) {
  try {
    localStorage.setItem(STORAGE_KEY, value);
  } catch {
    // Browser-only preferences should never block the interface.
  }
}

function applyThemeChrome(theme: Theme) {
  const dark = theme === "dark";
  document.documentElement.classList.toggle("dark", dark);
  const meta = document.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  const color = dark ? meta?.dataset.themeColorDark : meta?.dataset.themeColorLight;
  if (meta && color) meta.content = color;
}

export function useTheme() {
  const [preference, setPreference] = useState(readStored);
  const systemDark = useMediaQuery("(prefers-color-scheme: dark)");
  const theme = resolveTheme(preference, systemDark);

  const switchTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const viewTransition = useRef<ViewTransition | null>(null);
  const pendingPreference = useRef<{ value: ThemePreference } | null>(null);
  useEffect(() => () => {
    if (switchTimer.current !== null) clearTimeout(switchTimer.current);
    switchTimer.current = null;
    pendingPreference.current = null;
    viewTransition.current?.skipTransition();
    viewTransition.current = null;
    const { dataset } = document.documentElement;
    delete dataset.themeTransition;
    delete dataset.themeSnapshot;
    delete dataset.themeFade;
  }, []);

  useEffect(() => {
    applyThemeChrome(theme);
  }, [theme]);

  useEffect(() => {
    const refresh = (event: StorageEvent) => {
      if (event.key !== null && event.key !== STORAGE_KEY) return;
      if (event.storageArea && event.storageArea !== window.localStorage) return;
      const value = readStored();
      if (pendingPreference.current) pendingPreference.current.value = value;
      else setPreference(value);
    };
    window.addEventListener("storage", refresh);
    return () => window.removeEventListener("storage", refresh);
  }, []);

  const setTheme = useCallback((value: ThemePreference) => {
    const pending = pendingPreference.current;
    const selected = pending?.value ?? preference;
    if (value === selected) return;
    const next = resolveTheme(value, systemDark);
    const changesPalette = next !== (pending ? resolveTheme(selected, systemDark) : theme);
    const { dataset } = document.documentElement;
    const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    if (reducedMotion && !pending) {
      if (changesPalette) {
        if (switchTimer.current !== null) {
          clearTimeout(switchTimer.current);
          switchTimer.current = null;
        }
        viewTransition.current?.skipTransition();
        viewTransition.current = null;
        finishSessionTransition();
        delete dataset.themeFade;
        delete dataset.themeSnapshot;
        delete dataset.themeTransition;
        applyThemeChrome(next);
      }
      setPreference(value);
      persistTheme(value);
      return;
    }

    if (changesPalette) {
      if (switchTimer.current !== null || viewTransition.current !== null) return;
      finishSessionTransition();
      dataset.themeTransition = next;
      switchTimer.current = setTimeout(() => {
        switchTimer.current = null;
        delete dataset.themeFade;
        if (viewTransition.current === null) delete dataset.themeTransition;
      }, 600);
    }

    if (pending) {
      pending.value = value;
    } else if (changesPalette && document.startViewTransition) {
      const update = { value };
      pendingPreference.current = update;
      dataset.themeSnapshot = "";
      const transition = document.startViewTransition(() => {
        if (pendingPreference.current !== update) return;
        pendingPreference.current = null;
        flushSync(() => setPreference(update.value));
      });
      viewTransition.current = transition;
      // A skipped view transition rejects ready but still runs the DOM update.
      void transition.ready.catch(() => {});
      const release = () => {
        if (viewTransition.current !== transition) return;
        viewTransition.current = null;
        delete dataset.themeSnapshot;
        if (switchTimer.current === null) delete dataset.themeTransition;
      };
      void transition.finished.then(release, release);
    } else {
      if (changesPalette) dataset.themeFade = next;
      setPreference(value);
    }
    persistTheme(value);
  }, [preference, systemDark, theme]);
  const toggle = useCallback(
    () => setTheme(theme === "dark" ? "light" : "dark"),
    [setTheme, theme],
  );
  return { theme, preference, toggle, setTheme };
}

export function ThemeProvider({ theme, children }: { theme: Theme; children: ReactNode }) {
  return createElement(ThemeContext.Provider, { value: theme }, children);
}

export function useThemeValue(): Theme {
  return useContext(ThemeContext);
}
