import { beforeEach, describe, expect, it } from "vitest";

import {
  DEFAULT_LOCAL_PREFS,
  LOCAL_PREFS_STORAGE_KEY,
  readLocalPreferences,
  writeLocalPreferences,
} from "@/lib/local-preferences";

describe("local preferences", () => {
  beforeEach(() => localStorage.clear());

  it("enables brand logos by default, migrates the legacy default, and preserves explicit opt-outs", () => {
    expect(DEFAULT_LOCAL_PREFS.brandLogos).toBe(true);
    expect(readLocalPreferences().brandLogos).toBe(true);

    localStorage.setItem(
      LOCAL_PREFS_STORAGE_KEY,
      JSON.stringify({ brandLogos: false }),
    );
    expect(readLocalPreferences().brandLogos).toBe(true);

    localStorage.clear();
    writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, brandLogos: false });
    expect(readLocalPreferences().brandLogos).toBe(false);
  });

  it("keeps the default style for older or unknown preferences and remembers built-in styles", () => {
    for (const themeStyle of [undefined, "unknown", null]) {
      localStorage.setItem(LOCAL_PREFS_STORAGE_KEY, JSON.stringify({ themeStyle }));
      expect(readLocalPreferences().themeStyle).toBe("default");
    }
    for (const themeStyle of ["paper", "sunset", "custom", "plain"] as const) {
      writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, themeStyle });
      expect(readLocalPreferences().themeStyle).toBe(themeStyle);
    }
  });

  it("validates reading text sizes, round-trips custom sizes, and normalizes persisted bounds", () => {
    for (const readingTextSize of [undefined, "obsolete", 24]) {
      localStorage.clear();
      localStorage.setItem(LOCAL_PREFS_STORAGE_KEY, JSON.stringify({
        schemaVersion: 1,
        readingTextSize,
        activityMode: "expanded",
        codeWrap: false,
        brandLogos: false,
        notificationSound: true,
        fileEditDisplayMode: "diff",
      }));
      expect(readLocalPreferences(), `readingTextSize=${String(readingTextSize)}`).toEqual({
        ...DEFAULT_LOCAL_PREFS,
        readingTextSize: "standard",
        activityMode: "expanded",
        codeWrap: false,
        brandLogos: false,
        notificationSound: true,
        fileEditDisplayMode: "diff",
      });
    }

    localStorage.clear();
    const preferences = {
      ...DEFAULT_LOCAL_PREFS,
      readingTextSize: "custom" as const,
      customReadingTextSize: 24,
      notificationSound: true,
      codeWrap: false,
    };
    writeLocalPreferences(preferences);
    expect(readLocalPreferences()).toEqual(preferences);

    const customSizeCases: [unknown, number][] = [[40, 28], [8, 14], [19.6, 20], ["22", 18], [null, 18]];
    for (const [stored, expected] of customSizeCases) {
      localStorage.clear();
      localStorage.setItem(LOCAL_PREFS_STORAGE_KEY, JSON.stringify({
        schemaVersion: 1, readingTextSize: "custom", customReadingTextSize: stored, codeWrap: false,
      }));
      expect(readLocalPreferences(), `stored=${JSON.stringify(stored)}`).toMatchObject({
        readingTextSize: "custom", customReadingTextSize: expected, codeWrap: false,
      });
    }
  });

  it("keeps browser notifications and reply previews opt-in and ignores non-boolean values", () => {
    expect(DEFAULT_LOCAL_PREFS.browserNotifications).toBe(false);
    expect(readLocalPreferences().browserNotifications).toBe(false);
    expect(readLocalPreferences().notificationReplyPreview).toBe(false);

    localStorage.setItem(LOCAL_PREFS_STORAGE_KEY, JSON.stringify({ schemaVersion: 1, browserNotifications: true }));
    expect(readLocalPreferences()).toMatchObject({ browserNotifications: true, notificationReplyPreview: false });

    localStorage.clear();
    localStorage.setItem(LOCAL_PREFS_STORAGE_KEY, JSON.stringify({ notificationReplyPreview: "true" }));
    expect(readLocalPreferences().notificationReplyPreview).toBe(false);

    writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, notificationReplyPreview: true });
    expect(readLocalPreferences()).toMatchObject({ browserNotifications: false, notificationReplyPreview: true });

    localStorage.clear();
    writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, browserNotifications: true });
    expect(readLocalPreferences().browserNotifications).toBe(true);
  });

  it("validates streaming text modes and falls back to letter for unknown values", () => {
    expect(DEFAULT_LOCAL_PREFS.streamingTextMode).toBe("letter");
    expect(readLocalPreferences().streamingTextMode).toBe("letter");

    for (const mode of ["letter", "word", "phrase"] as const) {
      localStorage.clear();
      writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, streamingTextMode: mode });
      expect(readLocalPreferences().streamingTextMode).toBe(mode);
    }

    for (const invalid of [undefined, "off", "decode", "rise", 42, null]) {
      localStorage.clear();
      localStorage.setItem(
        LOCAL_PREFS_STORAGE_KEY,
        JSON.stringify({ schemaVersion: 1, streamingTextMode: invalid }),
      );
      expect(readLocalPreferences().streamingTextMode).toBe("letter");
    }
  });
});
