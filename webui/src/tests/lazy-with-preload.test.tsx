import {
  Component,
  createRef,
  forwardRef,
  Suspense,
  useImperativeHandle,
  useState,
  type ReactNode,
} from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { lazyForwardRefWithPreload, lazyWithPreload } from "@/lib/lazy-with-preload";

class TestErrorBoundary extends Component<
  { children: ReactNode; fallback: (retry: () => void) => ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  render() {
    if (this.state.hasError) {
      return this.props.fallback(() => this.setState({ hasError: false }));
    }
    return this.props.children;
  }
}

describe("lazyWithPreload", () => {
  it("renders preloaded components synchronously without showing the Suspense fallback", async () => {
    const Inner = ({ label }: { label: string }) => <div>{label}</div>;
    const loader = vi.fn(async () => ({ default: Inner }));
    const Preloadable = lazyWithPreload(loader);

    await Preloadable.preload();
    expect(loader).toHaveBeenCalledTimes(1);

    render(
      <Suspense fallback={<div>Loading fallback</div>}>
        <Preloadable label="Ready immediately" />
      </Suspense>,
    );

    expect(screen.getByText("Ready immediately")).toBeInTheDocument();
    expect(screen.queryByText("Loading fallback")).not.toBeInTheDocument();
  });

  it("keeps element identity stable across re-renders after non-preloaded async resolution", async () => {
    let mountCount = 0;
    const StatefulInner = ({ label }: { label: string }) => {
      const [instance] = useState(() => {
        mountCount += 1;
        return mountCount;
      });
      return <div>{`${label}#${instance}`}</div>;
    };

    let resolveLoad!: (mod: { default: typeof StatefulInner }) => void;
    const Preloadable = lazyWithPreload(
      () => new Promise<{ default: typeof StatefulInner }>((resolve) => { resolveLoad = resolve; }),
    );

    const { rerender } = render(
      <Suspense fallback={<div>Suspended</div>}>
        <Preloadable label="first" />
      </Suspense>,
    );
    expect(screen.getByText("Suspended")).toBeInTheDocument();

    await act(async () => {
      resolveLoad({ default: StatefulInner });
    });
    expect(screen.getByText("first#1")).toBeInTheDocument();

    rerender(
      <Suspense fallback={<div>Suspended</div>}>
        <Preloadable label="second" />
      </Suspense>,
    );
    expect(screen.getByText("second#1")).toBeInTheDocument();
    expect(mountCount).toBe(1);
  });

  it("allows a retry as soon as the error boundary commits, before any timers run", async () => {
    vi.useFakeTimers();
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const Recovered = () => <div>Recovered view</div>;
      let shouldFail = true;
      const loader = vi.fn(async () => {
        if (shouldFail) throw new Error("Chunk load failed");
        return { default: Recovered };
      });
      const Preloadable = lazyWithPreload(loader);

      await act(async () => {
        render(
          <TestErrorBoundary fallback={(retry) => <button type="button" onClick={retry}>Retry load</button>}>
            <Suspense fallback={<div>Loading</div>}>
              <Preloadable />
            </Suspense>
          </TestErrorBoundary>,
        );
      });

      const retryButton = screen.getByRole("button", { name: "Retry load" });
      expect(loader).toHaveBeenCalledTimes(1);

      shouldFail = false;
      await act(async () => { fireEvent.click(retryButton); });
      expect(screen.getByText("Recovered view")).toBeInTheDocument();
      expect(loader).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      errorSpy.mockRestore();
    }
  });

  it("forwards refs and recovers on retry in lazyForwardRefWithPreload", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      interface Handle {
        ping: () => string;
      }
      const RefTarget = forwardRef<Handle, { label: string }>(function RefTarget({ label }, ref) {
        useImperativeHandle(ref, () => ({ ping: () => `pong:${label}` }), [label]);
        return <div>{label}</div>;
      });

      let shouldFail = true;
      const loader = vi.fn(async () => {
        if (shouldFail) throw new Error("Network failure");
        return { default: RefTarget };
      });
      const PreloadableRef = lazyForwardRefWithPreload(loader);
      const ref = createRef<Handle>();

      render(
        <TestErrorBoundary
          fallback={(retry) => (
            <button type="button" onClick={retry}>
              Retry ref
            </button>
          )}
        >
          <Suspense fallback={<div>Loading ref</div>}>
            <PreloadableRef ref={ref} label="ok" />
          </Suspense>
        </TestErrorBoundary>,
      );

      const retryButton = await screen.findByRole("button", { name: "Retry ref" });
      expect(loader).toHaveBeenCalledTimes(1);
      shouldFail = false;
      fireEvent.click(retryButton);
      expect(await screen.findByText("ok")).toBeInTheDocument();
      expect(ref.current?.ping()).toBe("pong:ok");
      expect(loader).toHaveBeenCalledTimes(2);
    } finally {
      errorSpy.mockRestore();
    }
  });
});
