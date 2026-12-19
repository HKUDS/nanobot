import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";

import { describeClockActivity, formatClockDuration, formatClockLocalTime } from "@/components/thread/activity/clock-activity-model";
import { parseGenericToolTrace } from "@/components/thread/activity/generic-tool-model";
import { buildTrajectoryGraph, describeLiveTrajectoryActivity } from "@/components/thread/activity/trajectory-graph-model";
import enCommon from "@/i18n/locales/en/common.json";
import { formatToolCallTrace } from "@/lib/tool-traces";
import type { ToolProgressEvent, UIMessage } from "@/lib/types";

const t = ((key: string, options?: Record<string, unknown>) => {
  let cur: unknown = enCommon;
  for (const part of key.split(".")) cur = cur && typeof cur === "object" ? (cur as Record<string, unknown>)[part] : undefined;
  let text = typeof cur === "string" ? cur : String(options?.defaultValue ?? key);
  for (const [k, v] of Object.entries(options ?? {})) {
    if (k !== "defaultValue" && (typeof v === "string" || typeof v === "number")) text = text.replaceAll(`{{${k}}}`, String(v));
  }
  return text;
}) as unknown as TFunction;

describe("clock-activity-model", () => {
  it("excludes clock from generic tool grouping", () => {
    expect(parseGenericToolTrace("clock()")).toBeNull();
    expect(parseGenericToolTrace('clock({"sleep_seconds":30})')).toBeNull();
  });

  it("formats durations across seconds, minutes, hours, and locales", () => {
    expect(formatClockDuration(30, "en")).toBe("30s");
    expect(formatClockDuration(90, "en")).toBe("1m 30s");
    expect(formatClockDuration(3600, "en")).toBe("1h");
    expect(formatClockDuration(30, "zh-CN")).toBe("30秒");
  });

  it("describes read, live wait, interrupted wait, and error states", () => {
    const readMs = Date.UTC(2026, 11, 18, 9, 52, 12);
    const utc = "2026-12-18 09:52:12 UTC";

    const read = describeClockActivity({
      event: { name: "clock", phase: "end", arguments: {}, result: utc },
      status: "done", turnActive: false, nowMs: readMs, locale: "en", t,
    });
    expect(read.action).toBe("Checked time");
    expect(read.target).toBe(formatClockLocalTime(readMs, "en", new Date(readMs)));
    expect(read.icon.handAngles).toBeDefined();
    expect(read.tooltip).toContain(utc);

    const live = describeClockActivity({
      event: { name: "clock", phase: "start", arguments: { sleep_seconds: 30 }, started_at_ms: readMs - 12_000 },
      status: "running", turnActive: true, nowMs: readMs, locale: "en", t,
    });
    expect(live.action).toBe("Waiting");
    expect(live.target).toBe("30s");
    expect(live.remaining).toEqual({ seconds: 18, label: "18s left" });
    expect(live.icon.progress).toBeCloseTo(0.4, 2);

    const interrupted = describeClockActivity({
      event: { name: "clock", phase: "end", arguments: { sleep_seconds: 60 }, result: `Interrupted by pending input at ${utc}`, elapsed_ms: 8_100 },
      status: "done", turnActive: false, nowMs: readMs, locale: "en", t,
    });
    expect(interrupted.action).toBe("Wait interrupted");
    expect(interrupted.target).toBe("8s");
    expect(interrupted.icon.interrupted).toBe(true);
    expect(interrupted.tooltip).toContain("1m");

    const err = describeClockActivity({
      event: { name: "clock", phase: "error", arguments: { sleep_seconds: 9999 }, error: "sleep_seconds must be <= 3600" },
      status: "error", error: "sleep_seconds must be <= 3600", turnActive: false, nowMs: readMs, locale: "en", t,
    });
    expect(err.error).toBe(true);
    expect(err.action).toBe("Wait failed");
    expect(err.tooltip).toContain("sleep_seconds must be <= 3600");
  });

  it("classifies reads, waits, interrupted rows, and live header verbs in the trajectory graph", () => {
    const mk = (id: string, event: ToolProgressEvent): UIMessage => {
      const trace = formatToolCallTrace(event)!;
      return { id, role: "tool", kind: "trace", content: trace, traces: [trace], toolEvents: [event], createdAt: 1 };
    };

    const readGraph = buildTrajectoryGraph([mk("r", { call_id: "1", name: "clock", arguments: {}, phase: "start" })], new Map(), true, undefined, new Map());
    expect(readGraph.rows[0].kind).toBe("inspect");
    expect(describeLiveTrajectoryActivity(readGraph, new Map(), t)).toBe("Checking time");

    const waitGraph = buildTrajectoryGraph([mk("w", { call_id: "2", name: "clock", arguments: { sleep_seconds: 30 }, phase: "start" })], new Map(), true, undefined, new Map());
    expect(waitGraph.rows[0].kind).toBe("tool");
    expect(describeLiveTrajectoryActivity(waitGraph, new Map(), t)).toBe("Waiting");

    const stoppedGraph = buildTrajectoryGraph([mk("s", { call_id: "3", name: "clock", arguments: { sleep_seconds: 60 }, phase: "end", result: "Interrupted by pending input at 2026-12-18 09:52:12 UTC", elapsed_ms: 5_000 })], new Map(), false, undefined, new Map());
    expect(stoppedGraph.rows[0].status).toBe("stopped");
  });
});
