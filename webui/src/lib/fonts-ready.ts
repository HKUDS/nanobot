type FontReadyListener = () => void;

const noop = () => {};

let observedFontSet: FontFaceSet | undefined;
let settled = false;
let subscribed = false;
let lastStatus: FontFaceSetLoadStatus | undefined;
const listeners = new Set<FontReadyListener>();

function syncFontSet(): FontFaceSet | undefined {
  if (typeof document === "undefined") return undefined;
  const fontSet = document.fonts;
  if (!fontSet) return undefined;
  if (observedFontSet !== fontSet) {
    observedFontSet = fontSet;
    settled = false;
    subscribed = false;
    lastStatus = fontSet.status;
    listeners.clear();
  } else if (lastStatus === "loaded" && fontSet.status === "loading") {
    // A dynamic font wave started (e.g. lazy-loaded KaTeX or locale fonts); re-arm once.
    settled = false;
    subscribed = false;
    lastStatus = "loading";
  } else if (settled && fontSet.status === "loaded") {
    lastStatus = "loaded";
  }
  return fontSet;
}

/**
 * Returns true once fonts have settled globally for the current document without
 * touching the `document.fonts.ready` getter (which forces Blink style/layout
 * validation on a dirty style tree).
 */
export function areFontsReady(): boolean {
  const fontSet = syncFontSet();
  if (!fontSet) return true;
  if (settled) return true;
  if (fontSet.status === "loaded") {
    settled = true;
    lastStatus = "loaded";
    return true;
  }
  return false;
}

/**
 * Invokes `listener` once when `document.fonts.ready` resolves globally.
 *
 * Once fonts have loaded, subsequent calls return a no-op immediately without
 * registering subscribers or touching the `document.fonts.ready` getter again
 * unless a new `"loaded" -> "loading"` dynamic font wave begins.
 */
export function onFontsReady(listener: FontReadyListener): () => void {
  const fontSet = syncFontSet();
  if (!fontSet || settled) return noop;
  if (fontSet.status === "loaded") {
    settled = true;
    lastStatus = "loaded";
    return noop;
  }

  listeners.add(listener);
  if (!subscribed) {
    subscribed = true;
    const readyPromise = fontSet.ready;
    if (readyPromise && typeof readyPromise.then === "function") {
      void readyPromise.then(
        () => {
          if (observedFontSet !== fontSet) return;
          settled = true;
          subscribed = false;
          lastStatus = fontSet.status;
          const pending = Array.from(listeners);
          listeners.clear();
          for (const callback of pending) callback();
        },
        () => {
          if (observedFontSet !== fontSet) return;
          settled = true;
          subscribed = false;
          lastStatus = fontSet.status;
          listeners.clear();
        },
      );
    } else {
      settled = true;
      subscribed = false;
      lastStatus = fontSet.status;
      listeners.clear();
    }
  }

  return () => {
    listeners.delete(listener);
  };
}

export function resetFontsReadyForTests(): void {
  observedFontSet = undefined;
  settled = false;
  subscribed = false;
  lastStatus = undefined;
  listeners.clear();
}
