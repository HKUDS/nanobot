import { useEffect, useState, type RefObject } from "react";

const awaiting = new WeakMap<Element, () => void>();
let observer: IntersectionObserver | undefined;

/** Share one observer for decorations that only need to be enabled once. */
export function useNearViewport(ref: RefObject<Element | null>, defer: boolean) {
  const [seen, setSeen] = useState(!defer);
  const ready = !defer || seen || typeof IntersectionObserver === "undefined";
  useEffect(() => {
    const element = ref.current;
    if (!element || ready) return;
    const shared = observer ??= new IntersectionObserver((entries, io) => {
      for (const { isIntersecting, target } of entries) {
        if (!isIntersecting) continue;
        io.unobserve(target);
        awaiting.get(target)?.();
        awaiting.delete(target);
      }
    }, { rootMargin: "320px 0px" });
    awaiting.set(element, () => setSeen(true));
    shared.observe(element);
    return () => { shared.unobserve(element); awaiting.delete(element); };
  }, [ready, ref]);
  return ready;
}
