import { lazyForwardRefWithPreload } from "@/lib/lazy-with-preload";

export const LazyThreadConversationViewport = lazyForwardRefWithPreload(() =>
  import("./ThreadConversationViewport").then(({ ThreadConversationViewport }) => ({
    default: ThreadConversationViewport,
  })),
);
