import { createElement, forwardRef, lazy, useLayoutEffect, useState, type ComponentType } from "react";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyComponent = ComponentType<any>;
type Loader<T> = () => Promise<{ default: T }>;
export type Preloadable<T> = T & { preload: () => Promise<void> };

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

function preloadable<T extends AnyComponent>(loader: Loader<T>, withRef: boolean): Preloadable<T> {
  let resolved: T | null = null;
  let pending: ReturnType<Loader<T>> | null = null;
  let Lazy: AnyComponent | null = null;

  function load() {
    return pending ??= loader().then(mod => {
      resolved = mod.default;
      return mod;
    }, (error: unknown) => {
      pending = null;
      throw error;
    });
  }

  function selectComponent(): AnyComponent {
    if (resolved) return resolved;
    if (Lazy) return Lazy;
    const attempt = lazy<AnyComponent>(() => load().catch((error: unknown) => ({
      default: failedChunk(error, () => {
        if (Lazy === attempt) Lazy = null;
      }),
    })));
    Lazy = attempt;
    return attempt;
  }

  function Render(props: Record<string, unknown>, ref: unknown) {
    const [Component] = useState(selectComponent);
    return createElement(Component, withRef ? { ...props, ref } : props);
  }
  async function preload() {
    if (!pending) Lazy = null;
    await load();
  }
  return Object.assign(withRef ? forwardRef(Render) : Render, { preload }) as unknown as Preloadable<T>;
}

export function lazyWithPreload<T extends AnyComponent>(loader: Loader<T>) {
  return preloadable(loader, false);
}

export function lazyForwardRefWithPreload<T extends AnyComponent>(loader: Loader<T>) {
  return preloadable(loader, true);
}

export function lazyNamed<M, T extends AnyComponent>(load: () => Promise<M>, select: (module: M) => T) {
  return lazyWithPreload(() => load().then(mod => ({ default: select(mod) })));
}
