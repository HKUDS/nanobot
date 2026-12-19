import {
  createElement,
  forwardRef,
  lazy,
  useState,
  type ComponentPropsWithoutRef,
  type ComponentType,
} from "react";

// Match React.lazy's generic constraint so callers infer concrete component props cleanly.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyComponent = ComponentType<any>;

export type Preloadable<T> = T & {
  preload: () => Promise<void>;
};

function createPreloadableLazy<T extends AnyComponent>(
  loader: () => Promise<{ default: T }>,
) {
  let resolved: T | null = null;
  let pending: Promise<{ default: T }> | null = null;
  let failed = false;
  let resetScheduled = false;

  const load = (): Promise<{ default: T }> => {
    if (!pending) {
      failed = false;
      pending = loader().then(
        (mod) => {
          resolved = mod.default;
          return mod;
        },
        (error: unknown) => {
          pending = null;
          failed = true;
          throw error;
        },
      );
    }
    return pending;
  };

  let Lazy = lazy(load);

  const resetIfFailed = () => {
    resetScheduled = false;
    if (failed) {
      failed = false;
      Lazy = lazy(load);
    }
  };

  const selectComponent = (): AnyComponent => {
    if (resolved) return resolved;
    // Let the rejected Lazy instance unwind to the nearest ErrorBoundary during
    // the current render/recovery pass, then recreate Lazy so a subsequent retry
    // or remount calls `loader()` fresh instead of rethrowing a stale rejection.
    if (failed && !resetScheduled) {
      resetScheduled = true;
      // Defer past React's synchronous error-recovery macrotask (queued when Lazy
      // throws during this render) so ErrorBoundary commits on one failed load,
      // then recreate Lazy so any subsequent retry/remount invokes `loader()` fresh.
      queueMicrotask(() => {
        setTimeout(resetIfFailed, 0);
      });
    }
    return Lazy as unknown as AnyComponent;
  };

  const preload = async (): Promise<void> => {
    resetIfFailed();
    await load();
  };

  return { selectComponent, preload };
}

/**
 * Wraps `React.lazy` so a preloaded chunk renders synchronously on first mount
 * instead of suspending for an extra microtask/fallback frame, while keeping
 * mounted element identity stable and recreating `React.lazy` after chunk failure.
 */
export function lazyWithPreload<T extends AnyComponent>(
  loader: () => Promise<{ default: T }>,
): Preloadable<T> {
  const state = createPreloadableLazy(loader);
  const Wrapper = ((props: ComponentPropsWithoutRef<T>) => {
    const [Component] = useState<AnyComponent>(state.selectComponent);
    return createElement(Component, props as Record<string, unknown>);
  }) as unknown as Preloadable<T>;
  Wrapper.preload = state.preload;
  return Wrapper;
}

export function lazyForwardRefWithPreload<T extends AnyComponent>(
  loader: () => Promise<{ default: T }>,
): Preloadable<T> {
  const state = createPreloadableLazy(loader);
  const Wrapper = forwardRef<unknown, Record<string, unknown>>((props, ref) => {
    const [Component] = useState<AnyComponent>(state.selectComponent);
    return createElement(Component, { ...props, ref });
  }) as unknown as Preloadable<T>;
  Wrapper.preload = state.preload;
  return Wrapper;
}
