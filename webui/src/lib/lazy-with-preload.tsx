import {
  createElement,
  forwardRef,
  lazy,
  useState,
  type ComponentPropsWithoutRef,
  type ComponentType,
} from "react";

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
    if (failed && !resetScheduled) {
      resetScheduled = true;
      // Replacing Lazy before React's error-recovery pass can retry the import before the boundary commits.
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
