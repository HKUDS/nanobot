import { createContext, useMemo, type ReactNode } from "react";

import { TooltipProvider } from "@/components/ui/tooltip-primitives";
import { fetchLinkPreview, type LinkPreviewData } from "@/lib/api";

export type LoadLinkPreview = (url: string) => Promise<LinkPreviewData | null>;

export const LinkPreviewContext = createContext<LoadLinkPreview | null>(null);

export function LinkPreviewProvider({ token, children }: { token?: string; children: ReactNode }) {
  const load = useMemo((): LoadLinkPreview | null => {
    if (!token) return null;
    const cache = new Map<string, { expires: number; data: ReturnType<LoadLinkPreview> }>();
    return (url) => {
      const recent = cache.get(url);
      if (recent && recent.expires > Date.now()) return recent.data;
      cache.delete(url);
      if (cache.size >= 24) cache.delete(cache.keys().next().value!);
      const data = fetchLinkPreview(token, url).catch(() => null);
      cache.set(url, { data, expires: Date.now() + 60_000 });
      return data;
    };
  }, [token]);
  return <LinkPreviewContext.Provider value={load}><TooltipProvider>{children}</TooltipProvider></LinkPreviewContext.Provider>;
}
