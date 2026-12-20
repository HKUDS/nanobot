export type LayoutRead = () => (() => void) | null;

const pending = new Set<LayoutRead>();
let frame = 0;

// Read geometry across all mounted components before any of them change layout.
function flush() {
  frame = 0;
  const batch = Array.from(pending);
  pending.clear();
  const writes = batch.map(read => read());
  for (const write of writes) write?.();
}

export function scheduleLayout(read: LayoutRead) {
  pending.add(read);
  if (frame) return;
  if (typeof requestAnimationFrame === "undefined") flush();
  else frame = requestAnimationFrame(flush);
}

export function cancelLayout(read: LayoutRead) {
  pending.delete(read);
  if (!pending.size && frame) {
    cancelAnimationFrame(frame);
    frame = 0;
  }
}

type ResizeListener = (entry?: ResizeObserverEntry) => void;
const targets = new Map<Element, ResizeListener>();
let observer: ResizeObserver | undefined;

// Each observed box belongs to one layout component. The frame queue deduplicates
// callbacks when both the container and the content resize in the same pass.
export function observeSize(element: Element | Element[], listener: ResizeListener) {
  if (typeof ResizeObserver === "undefined") return () => {};
  observer ??= new ResizeObserver(entries => {
    if (!entries) targets.forEach(notify => notify());
    else for (const entry of entries) targets.get(entry.target)?.(entry);
  });
  const elements = Array.isArray(element) ? element : [element];
  for (const target of elements) {
    targets.set(target, listener);
    observer.observe(target);
  }
  return () => {
    for (const target of elements) {
      targets.delete(target);
      observer?.unobserve?.(target);
    }
    if (!targets.size) {
      observer?.disconnect();
      observer = undefined;
    }
  };
}
