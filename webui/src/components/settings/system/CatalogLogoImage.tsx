import { useEffect, useRef, useState, type ComponentPropsWithoutRef } from "react";

const awaiting = new WeakMap<Element, () => void>();
let observer: IntersectionObserver | undefined;

/** Only the decoration waits for the scrollport; every app remains searchable and keyboard accessible. */
export function CatalogLogoImage({ defer, ...props }: ComponentPropsWithoutRef<"img"> & { defer?: boolean }) {
  const image = useRef<HTMLImageElement>(null);
  const [near, setNear] = useState(() => !defer || typeof IntersectionObserver === "undefined");
  useEffect(() => {
    const element = image.current;
    if (!element || near) return;
    const shared = observer ??= new IntersectionObserver((entries, io) => {
      for (const { isIntersecting, target } of entries) {
        if (!isIntersecting) continue;
        io.unobserve(target);
        awaiting.get(target)?.();
        awaiting.delete(target);
      }
    }, { rootMargin: "320px 0px" });
    awaiting.set(element, () => setNear(true));
    shared.observe(element);
    return () => { shared.unobserve(element); awaiting.delete(element); };
  }, [near]);
  return <img {...props} ref={image} src={!defer || near ? props.src : undefined} />;
}
