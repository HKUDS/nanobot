import {
  createElement,
  forwardRef,
  lazy,
  useLayoutEffect,
  useState,
  type ComponentPropsWithoutRef,
  type ComponentType,
} from "react";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyComponent = ComponentType<any>;

export type Preloadable<T> = T & {
  preload: () => Promise<void>;
};

// React can replay a suspended mount across timer ticks. Pin the failed attempt to
// this mount before releasing it for retries, then throw before the browser paints.
function failedChunk(error: unknown, release: () => void) {
  return forwardRef(function FailedChunk() {
    const [committed, setCommitted] = useState(false);
    useLayoutEffect(() => {
      release();
      setCommitted(true);
    }, []);
    if (committed) throw error;
    return null;
  });
}

function createPreloadableLazy<T extends AnyComponent>(
  loader: () => Promise<{ default: T }>,
) {
  let resolved: T | null = null;
  let pending: Promise<{ default: T }> | null = null;
  let Lazy: AnyComponent | null = null;

  const load = (): Promise<{ default: T }> => {
    if (!pending) {
      pending = loader().then(
        (mod) => {
          resolved = mod.default;
          return mod;
        },
        (error: unknown) => {
          pending = null;
          throw error;
        },
      );
    }
    return pending;
  };

  const selectComponent = (): AnyComponent => {
    if (resolved) return resolved;
    if (Lazy) return Lazy;
    const attempt = lazy<AnyComponent>(() => load().catch((error: unknown) => ({
      default: failedChunk(error, () => {
        if (Lazy === attempt) Lazy = null;
      }),
    })));
    Lazy = attempt;
    return attempt;
  };

  const preload = async (): Promise<void> => {
    if (!pending) Lazy = null;
    await load();
  };

  return { selectComponent, preload };
}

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
