import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { setAppLanguage } from "@/i18n";
import {
  fmtDateTime,
  formatMessageEndTime,
  formatMessageHoverTime,
  formatTurnLatency,
  relativeTime,
} from "@/lib/format-time";

describe("localized format helpers", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-04-18T12:00:00Z"));
  });

  afterEach(async () => {
    vi.useRealTimers();
    await setAppLanguage("en");
  });

  it("formats relative time, date-time, completion end time, and turn latency using active locales", async () => {
    const relValue = "2026-04-18T11:59:00Z";
    await setAppLanguage("en");
    const englishRel = relativeTime(relValue);
    await setAppLanguage("zh-CN");
    const chineseRel = relativeTime(relValue);
    expect(englishRel).toBe(new Intl.RelativeTimeFormat("en", { numeric: "auto" }).format(-1, "minute"));
    expect(chineseRel).toBe(new Intl.RelativeTimeFormat("zh-CN", { numeric: "auto" }).format(-1, "minute"));
    expect(englishRel).not.toBe(chineseRel);

    const dtValue = "2026-04-18T08:30:00Z";
    const dtDate = new Date(dtValue);
    await setAppLanguage("en");
    const englishDt = fmtDateTime(dtValue);
    await setAppLanguage("fr");
    const frenchDt = fmtDateTime(dtValue);
    expect(englishDt).toBe(new Intl.DateTimeFormat("en", { dateStyle: "medium", timeStyle: "short" }).format(dtDate));
    expect(frenchDt).toBe(new Intl.DateTimeFormat("fr", { dateStyle: "medium", timeStyle: "short" }).format(dtDate));
    expect(englishDt).not.toBe(frenchDt);

    await setAppLanguage("zh-CN");
    const todayValue = Date.parse("2026-04-18T08:34:56Z");
    expect(formatMessageEndTime(todayValue)).toBe(
      new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit" }).format(new Date(todayValue)),
    );
    const earlierValue = Date.parse("2026-04-16T08:34:56Z");
    expect(formatMessageEndTime(earlierValue)).toBe(
      new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" }).format(new Date(earlierValue)),
    );

    await setAppLanguage("en");
    expect(formatTurnLatency(2400, "en")).toBe(
      new Intl.NumberFormat("en", {
        style: "unit", unit: "second", unitDisplay: "narrow",
        maximumFractionDigits: 1, minimumFractionDigits: 0,
      }).format(2.4),
    );
    const minutePlus = formatTurnLatency(90_000, "en");
    expect(minutePlus).toContain("m");
    expect(minutePlus).toContain("s");
  });

  it("formats hover time for same day, other dates, calendar and DST boundaries, and omits invalid values", () => {
    const now = new Date(2026, 8, 24, 16, 0);
    expect(formatMessageHoverTime(new Date(2026, 8, 24, 14, 32).getTime(), "zh-CN", now)).toBe("14:32");
    expect(formatMessageHoverTime(new Date(2026, 8, 24, 0, 5).getTime(), "en", now)).toBe("00:05");
    expect(formatMessageHoverTime(new Date(2026, 8, 23, 14, 32).getTime(), "zh-CN", now)).toBe("9/23");
    expect(formatMessageHoverTime(new Date(2026, 8, 23).getTime(), "fr", now)).toBe(
      new Intl.DateTimeFormat("fr", { month: "numeric", day: "numeric" }).format(new Date(2026, 8, 23)),
    );
    expect(formatMessageHoverTime(new Date(2025, 8, 22).getTime(), "zh-CN", now)).toBe("9/22");
    expect(formatMessageHoverTime(new Date(2026, 8, 25).getTime(), "zh-CN", now)).toBe("9/25");

    for (const [boundaryNow, previousDay] of [
      [new Date(2026, 0, 1, 0, 30), new Date(2025, 11, 31, 23, 55)],
      [new Date(2026, 2, 1, 0, 30), new Date(2026, 1, 28, 23, 55)],
      [new Date(2026, 2, 9, 0, 30), new Date(2026, 2, 8, 0, 15)],
      [new Date(2026, 10, 2, 0, 30), new Date(2026, 10, 1, 23, 55)],
    ] as const) {
      expect(formatMessageHoverTime(previousDay.getTime(), "en", boundaryNow), boundaryNow.toISOString()).toBe(
        new Intl.DateTimeFormat("en", { month: "numeric", day: "numeric" }).format(previousDay),
      );
    }

    for (const value of [null, undefined, NaN, Infinity, 9e15]) {
      expect(formatMessageHoverTime(value), String(value)).toBe("");
    }
  });
});
