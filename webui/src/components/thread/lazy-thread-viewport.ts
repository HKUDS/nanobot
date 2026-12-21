import { lazyForwardRefWithPreload } from "@/lib/lazy-with-preload";

export const LazyThreadConversationViewport = lazyForwardRefWithPreload(() =>
  import("./ThreadConversationViewport").then(({ ThreadConversationViewport }) => ({
    default: ThreadConversationViewport,
  })),
);

export function preloadConversationViewport(): Promise<unknown> {
  return LazyThreadConversationViewport.preload();
}

export function warmThreadConversationChunks(): Promise<unknown> {
  return LazyThreadConversationViewport.preload().then(() =>
    import("@/components/MarkdownTextRenderer"),
  );
}
