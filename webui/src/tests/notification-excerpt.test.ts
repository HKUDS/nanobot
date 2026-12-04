import { describe, expect, it } from "vitest";

import { notificationExcerpt } from "@/lib/notification-excerpt";

describe("notificationExcerpt", () => {
  it("joins two visible lines without exposing reasoning or link targets", () => {
    const reply = "<think>private</think>\n## **Done**\n\n![plot](plot.png)\n[Report](https://host/?token=secret) is `ready`.\nDetails follow.";
    expect(notificationExcerpt(reply)).toBe("Done Report is ready.…");
    expect(notificationExcerpt("Ready ![plot](plot.png) [File #2: local.txt] now.")).toBe("Ready now.");
    expect(notificationExcerpt("Updated `items[0]` when x < 3.")).toBe("Updated items[0] when x < 3.");
  });

  it("counts Unicode code points including the ellipsis", () => {
    const exact = "🚀".repeat(120);
    expect(notificationExcerpt(exact)).toBe(exact);
    expect(notificationExcerpt(exact + "!")).toBe("🚀".repeat(119) + "…");
  });

  it.each([undefined, " \n ", "![report](/api/media/report.pdf)", "[Image #1: local.png]"])(
    "offers no preview when there is no visible text (%s)", raw => {
      expect(notificationExcerpt(raw)).toBeUndefined();
    },
  );

  it("prefers a generic notification to leaking private or incomplete markup", () => {
    for (const raw of ["answer <thi", "<think>private", "[Report](https://secret",
      "![](data:image/png;base64," + "x".repeat(8_000) + ")"]) {
      expect(notificationExcerpt(raw)).toBeUndefined();
    }
  });
});
