import { useCallback, type MutableRefObject, type Ref } from "react";

export function assignRef<T>(ref: Ref<T> | undefined, node: T | null) {
  if (typeof ref === "function") ref(node);
  else if (ref) (ref as MutableRefObject<T | null>).current = node;
}

export function useComposedRef<T>(local: Ref<T>, forwarded?: Ref<T>, extra?: Ref<T>) {
  return useCallback((node: T | null) => {
    assignRef(local, node);
    assignRef(forwarded, node);
    assignRef(extra, node);
  }, [local, forwarded, extra]);
}

// Unlike layout-batch's single-listener observeSize, hosts can be shared by several layers.
export function watchLayout(
  measure: () => void,
  elements: (Element | null)[],
  ...events: [EventTarget | null, string, boolean?][]
) {
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
  for (const element of elements) if (element) observer?.observe(element);
  events.unshift([window, "resize"]);
  for (const [node, name, capture] of events) node?.addEventListener(name, measure, capture);
  return () => {
    observer?.disconnect();
    for (const [node, name, capture] of events) node?.removeEventListener(name, measure, capture);
  };
}

export function afterExit(done: () => void, ...nodes: (Element | null | undefined)[]) {
  const animations = nodes.flatMap(node => node?.getAnimations?.() ?? []);
  if (!animations.length) {
    done();
    return;
  }
  let cancelled = false;
  void Promise.allSettled(animations.map(animation => animation.finished)).then(() => {
    if (!cancelled) done();
  });
  return () => { cancelled = true; };
}
