import { useRef, type ComponentPropsWithoutRef } from "react";

import { useNearViewport } from "@/hooks/useNearViewport";

/** Only the decoration waits for the scrollport; every app remains searchable and keyboard accessible. */
export function CatalogLogoImage({ defer = false, ...props }: ComponentPropsWithoutRef<"img"> & { defer?: boolean }) {
  const image = useRef<HTMLImageElement>(null);
  const near = useNearViewport(image, defer);
  return <img {...props} ref={image} src={near ? props.src : undefined} />;
}
