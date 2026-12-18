let observed: FontFaceSet | undefined;
let lastStatus: FontFaceSetLoadStatus | undefined;
let settled = false;
let waiting: Set<() => void> | undefined;

// Reading the ready getter can force layout. Subscribe just once per loading wave.
export function areFontsReady(): boolean {
  const fonts = typeof document !== "undefined" ? document.fonts : undefined;
  if (!fonts) return true;
  if (fonts !== observed) {
    observed = fonts;
    waiting = undefined;
    settled = false;
  }
  if (fonts.status === "loaded") settled = true;
  else if (lastStatus === "loaded") settled = false;
  lastStatus = fonts.status;
  return settled;
}

export function onFontsReady(listener: () => void): () => void {
  if (areFontsReady()) return () => {};
  if (!waiting) {
    const listeners = waiting = new Set<() => void>();
    const finish = () => {
      if (waiting !== listeners) return;
      waiting = undefined;
      lastStatus = observed?.status;
      settled = true;
      for (const callback of listeners) callback();
    };
    void Promise.resolve(document.fonts.ready).then(finish, () => {
      listeners.clear();
      finish();
    });
  }
  const listeners = waiting;
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function resetFontsReadyForTests() {
  observed = undefined;
  waiting = undefined;
  lastStatus = undefined;
  settled = false;
}
