import { act, cleanup, render, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { useLocalPreferences } from "@/hooks/useLocalPreferences";
import {
  DEFAULT_LOCAL_PREFS,
  LOCAL_PREFS_CHANGED_EVENT,
  LOCAL_PREFS_STORAGE_KEY,
  type LocalPreferences,
  writeLocalPreferences,
} from "@/lib/local-preferences";

const PREFS_EVENTS = new Set(["storage", "focus", LOCAL_PREFS_CHANGED_EVENT]);

interface SubscriberProbeProps {
  index: number;
  renderCounts: number[];
  snapshots: (LocalPreferences | undefined)[];
}

function SubscriberProbe({ index, renderCounts, snapshots }: SubscriberProbeProps) {
  const preferences = useLocalPreferences();
  renderCounts[index] = (renderCounts[index] ?? 0) + 1;
  snapshots[index] = preferences;
  return <span data-testid={`sub-${index}`}>{preferences.themeStyle}:{String(preferences.codeWrap)}</span>;
}

function SubscriberGroup({
  count,
  renderCounts,
  snapshots,
}: {
  count: number;
  renderCounts: number[];
  snapshots: (LocalPreferences | undefined)[];
}) {
  return (
    <>
      {Array.from({ length: count }, (_, index) => (
        <SubscriberProbe
          key={index}
          index={index}
          renderCounts={renderCounts}
          snapshots={snapshots}
        />
      ))}
    </>
  );
}

describe("useLocalPreferences", () => {
  beforeEach(() => {
    localStorage.removeItem(LOCAL_PREFS_STORAGE_KEY);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.removeItem(LOCAL_PREFS_STORAGE_KEY);
  });

  it("shares a single set of window listeners across subscribers and detaches on last unmount", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const countEventCalls = (calls: ReadonlyArray<readonly unknown[]>, type: string) =>
      calls.filter(([eventType]) => eventType === type).length;
    const countPrefsEventCalls = (calls: ReadonlyArray<readonly unknown[]>) =>
      calls.filter(([eventType]) => typeof eventType === "string" && PREFS_EVENTS.has(eventType)).length;

    const renderCounts: number[] = [];
    const snapshots: (LocalPreferences | undefined)[] = [];
    const { rerender, unmount } = render(
      <SubscriberGroup count={5} renderCounts={renderCounts} snapshots={snapshots} />,
    );

    expect(countEventCalls(addSpy.mock.calls, "storage")).toBe(1);
    expect(countEventCalls(addSpy.mock.calls, "focus")).toBe(1);
    expect(countEventCalls(addSpy.mock.calls, LOCAL_PREFS_CHANGED_EVENT)).toBe(1);
    expect(countPrefsEventCalls(addSpy.mock.calls)).toBe(3);
    expect(snapshots[0]).toBeDefined();
    expect(new Set(snapshots.slice(0, 5)).size).toBe(1);

    rerender(<SubscriberGroup count={1} renderCounts={renderCounts} snapshots={snapshots} />);
    expect(countPrefsEventCalls(removeSpy.mock.calls)).toBe(0);

    unmount();
    expect(countEventCalls(removeSpy.mock.calls, "storage")).toBe(1);
    expect(countEventCalls(removeSpy.mock.calls, "focus")).toBe(1);
    expect(countEventCalls(removeSpy.mock.calls, LOCAL_PREFS_CHANGED_EVENT)).toBe(1);
  });

  it("parses stored localStorage once when multiple subscribers mount together", () => {
    localStorage.setItem(
      LOCAL_PREFS_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        themeStyle: "sunset",
        customReadingTextSize: 23,
        codeWrap: false,
      }),
    );
    const parseSpy = vi.spyOn(JSON, "parse");
    const renderCounts: number[] = [];
    const snapshots: (LocalPreferences | undefined)[] = [];

    render(<SubscriberGroup count={10} renderCounts={renderCounts} snapshots={snapshots} />);

    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(new Set(snapshots.slice(0, 10)).size).toBe(1);
    expect(snapshots[0]).toMatchObject({
      themeStyle: "sunset",
      customReadingTextSize: 23,
      codeWrap: false,
    });
  });

  it("avoids re-renders and JSON.parse on window focus when preferences are unchanged", () => {
    localStorage.setItem(
      LOCAL_PREFS_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        themeStyle: "paper",
        codeWrap: false,
      }),
    );

    const renderCounts: number[] = [];
    const snapshots: (LocalPreferences | undefined)[] = [];
    render(<SubscriberGroup count={3} renderCounts={renderCounts} snapshots={snapshots} />);

    const initialCounts = renderCounts.slice(0, 3);
    const initialSnapshot = snapshots[0];
    expect(snapshots[1]).toBe(initialSnapshot);
    expect(snapshots[2]).toBe(initialSnapshot);

    const parseSpy = vi.spyOn(JSON, "parse");
    act(() => {
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("focus"));
    });

    expect(parseSpy).not.toHaveBeenCalled();
    expect(renderCounts.slice(0, 3)).toEqual(initialCounts);
    expect(snapshots[0]).toBe(initialSnapshot);
    expect(snapshots[1]).toBe(initialSnapshot);
    expect(snapshots[2]).toBe(initialSnapshot);

    localStorage.setItem(
      LOCAL_PREFS_STORAGE_KEY,
      JSON.stringify(
        {
          schemaVersion: 1,
          themeStyle: "paper",
          codeWrap: false,
        },
        null,
        2,
      ),
    );
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    expect(parseSpy).toHaveBeenCalledTimes(1);
    expect(renderCounts.slice(0, 3)).toEqual(initialCounts);
    expect(snapshots[0]).toBe(initialSnapshot);

    localStorage.setItem(
      LOCAL_PREFS_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        themeStyle: "paper",
        codeWrap: true,
      }),
    );
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });

    expect(renderCounts.slice(0, 3)).toEqual(initialCounts.map((count) => count + 1));
    expect(snapshots[0]?.codeWrap).toBe(true);
    expect(snapshots[1]).toBe(snapshots[0]);
    expect(snapshots[2]).toBe(snapshots[0]);
  });

  it("updates immediately on LOCAL_PREFS_CHANGED_EVENT and storage events while ignoring unrelated keys", () => {
    const renderCounts: number[] = [];
    const snapshots: (LocalPreferences | undefined)[] = [];
    render(<SubscriberGroup count={2} renderCounts={renderCounts} snapshots={snapshots} />);

    const nextPrefs: LocalPreferences = {
      ...DEFAULT_LOCAL_PREFS,
      activityMode: "expanded",
      fileEditDisplayMode: "diff",
    };
    act(() => {
      writeLocalPreferences(nextPrefs);
    });

    expect(snapshots[0]).toEqual(nextPrefs);
    expect(snapshots[1]).toBe(snapshots[0]);

    const afterWriteCounts = renderCounts.slice(0, 2);
    const afterWriteSnapshot = snapshots[0];
    act(() => {
      writeLocalPreferences({ ...nextPrefs });
    });

    expect(renderCounts.slice(0, 2)).toEqual(afterWriteCounts);
    expect(snapshots[0]).toBe(afterWriteSnapshot);

    localStorage.setItem(
      LOCAL_PREFS_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        ...nextPrefs,
        streamingTextMode: "phrase",
      }),
    );
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: "nanobot-webui.unrelated" }));
    });

    expect(renderCounts.slice(0, 2)).toEqual(afterWriteCounts);
    expect(snapshots[0]?.streamingTextMode).toBe("letter");

    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: LOCAL_PREFS_STORAGE_KEY }));
    });

    expect(snapshots[0]?.streamingTextMode).toBe("phrase");
    expect(snapshots[1]).toBe(snapshots[0]);

    localStorage.removeItem(LOCAL_PREFS_STORAGE_KEY);
    act(() => {
      window.dispatchEvent(new StorageEvent("storage", { key: null }));
    });

    expect(snapshots[0]).toEqual(DEFAULT_LOCAL_PREFS);
    expect(snapshots[1]).toBe(snapshots[0]);
  });

  it("detects direct localStorage.setItem and localStorage.clear mutations before mount", () => {
    const first = renderHook(useLocalPreferences);
    expect(first.result.current).toEqual(DEFAULT_LOCAL_PREFS);
    first.unmount();

    localStorage.setItem(
      LOCAL_PREFS_STORAGE_KEY,
      JSON.stringify({
        schemaVersion: 1,
        readingTextSize: "large",
        brandLogos: false,
      }),
    );

    const second = renderHook(useLocalPreferences);
    expect(second.result.current).toMatchObject({
      readingTextSize: "large",
      brandLogos: false,
    });
    second.unmount();

    localStorage.clear();

    const third = renderHook(useLocalPreferences);
    expect(third.result.current).toEqual(DEFAULT_LOCAL_PREFS);
    third.unmount();
  });

  it("handles synthetic preference events with or without detail without leaking across unmounts", () => {
    const first = renderHook(useLocalPreferences);
    expect(first.result.current.codeWrap).toBe(true);

    act(() => {
      window.dispatchEvent(
        new CustomEvent<LocalPreferences>(LOCAL_PREFS_CHANGED_EVENT, {
          detail: { ...DEFAULT_LOCAL_PREFS, codeWrap: false },
        }),
      );
    });
    expect(first.result.current.codeWrap).toBe(false);
    first.unmount();

    const second = renderHook(useLocalPreferences);
    expect(second.result.current).toEqual(DEFAULT_LOCAL_PREFS);

    localStorage.setItem(
      LOCAL_PREFS_STORAGE_KEY,
      JSON.stringify({ schemaVersion: 1, notificationSound: true }),
    );
    act(() => {
      window.dispatchEvent(new CustomEvent(LOCAL_PREFS_CHANGED_EVENT));
    });
    expect(second.result.current.notificationSound).toBe(true);
    second.unmount();
  });

  it("falls back to defaults cleanly when localStorage access throws", () => {
    vi.spyOn(window.localStorage, "getItem").mockImplementation(() => {
      throw new Error("storage blocked");
    });

    const { result } = renderHook(useLocalPreferences);
    expect(result.current).toEqual(DEFAULT_LOCAL_PREFS);
  });
});
