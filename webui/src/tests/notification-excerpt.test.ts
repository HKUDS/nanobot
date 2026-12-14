import { describe, expect, it } from "vitest";

import { notificationExcerpt, notificationTitleExcerpt } from "@/lib/notification-excerpt";

describe("notificationExcerpt", () => {
  it("joins two visible lines without exposing reasoning or link targets", () => {
    const reply = "<think>private</think>\n## **Done**\n\n![plot](plot.png)\n[Report](https://host/?token=secret) is `ready`.\nDetails follow.";
    expect(notificationExcerpt(reply)).toBe("Done Report is ready.…");
    expect(notificationExcerpt("Ready ![plot](plot.png) [File #2: local.txt] now.")).toBe("Ready now.");
    expect(notificationExcerpt("Updated `items[0]` when x < 3.")).toBe("Updated items[0] when x < 3.");
  });

  it("previews technical replies with code generics, comparisons, and underscored identifiers", () => {
    expect(notificationExcerpt("<think>check a < b</think>\nFixed `Promise<string>` and `<Button />`."))
      .toBe("Fixed Promise<string> and <Button />.");
    expect(notificationExcerpt("Checked `matrix[i][j]` and `handlers[0](event)` when x<y && a>b."))
      .toBe("Checked matrix[i][j] and handlers[0](event) when x<y && a>b.");
    expect(notificationExcerpt("Set _private_var and `__init__` for 2 * 3 * 4 with _italic_ and ***both***."))
      .toBe("Set _private_var and __init__ for 2 * 3 * 4 with italic and both.");
    expect(notificationExcerpt("All tests passed.\n\n```tsx\nconst m = new Map<string, number>();\nreturn <App />;\n```"))
      .toBe("All tests passed. const m = new Map<string, number>();…");
  });

  it("counts Unicode code points including the ellipsis", () => {
    const exact = "🚀".repeat(120);
    expect(notificationExcerpt(exact)).toBe(exact);
    expect(notificationExcerpt(exact + "!")).toBe("🚀".repeat(119) + "…");
  });

  it("formats single-line prompt titles without quoted context", () => {
    expect(notificationTitleExcerpt("南京今天天气怎么样")).toBe("南京今天天气怎么样");
    expect(notificationTitleExcerpt("南京今天天气怎么样\n顺便看明天")).toBe("南京今天天气怎么样…");
    expect(notificationTitleExcerpt("> [!QUOTE]\n> Previous reply\n\nExplain this part.")).toBe("Explain this part.");
    expect(notificationTitleExcerpt("> [!QUOTE]\n> Previous reply only")).toBeUndefined();
    const exactTitle = "🚀".repeat(60);
    expect(notificationTitleExcerpt(exactTitle)).toBe(exactTitle);
    expect(notificationTitleExcerpt(exactTitle + "!")).toBe("🚀".repeat(59) + "…");
  });

  it.each([undefined, " \n ", "![report](/api/media/report.pdf)", "[Image #1: local.png]"])(
    "offers no preview when there is no visible text (%s)", raw => {
      expect(notificationExcerpt(raw)).toBeUndefined();
    },
  );

  it("prefers a generic notification to leaking private or incomplete markup", () => {
    for (const raw of [
      "answer <thi",
      "<think>private",
      "<think>outer <think>inner</think> secret</think>Public",
      "<!-- hidden -->Done",
      "See <https://host/?token=secret> now",
      "See <a href=\"https://host/?token=secret\">Report</a>",
      "See <a href=\"https://host/?token=secret",
      "<details><summary>Info</summary>secret</details>",
      "[Report](https://secret",
      "![](data:image/png;base64," + "x".repeat(8_000) + ")",
    ]) {
      expect(notificationExcerpt(raw)).toBeUndefined();
    }
  });
});
