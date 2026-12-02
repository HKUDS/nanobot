import { expect, test } from "@playwright/test";
import { installArchiveCatalog } from "./archive-rows-fixture";

for (const reduced of [false, true]) {
  test(`archiving settles only siblings and leaves keyboard and Undo available (reduce=${reduced})`, async ({ page }) => {
    await page.emulateMedia({ reducedMotion: reduced ? "reduce" : "no-preference" });
    await installArchiveCatalog(page);
    await page.goto("/#/overview");
    const row = (i: number) => page.locator(`[data-mission-session-row="websocket:sample-${i}"]`);
    await row(1).focus();
    // Observe the first committed frame rather than racing the short animation in a remote assertion.
    const moving = page.evaluate(() => new Promise<string[]>(resolve => {
      const list = document.activeElement!.closest("ul")!;
      const observer = new MutationObserver(() => {
        observer.disconnect();
        resolve([...document.querySelectorAll("li")].filter(li => li.getAnimations().length)
          .map(li => li.querySelector<HTMLElement>("[data-mission-session-row]")?.dataset.missionSessionRow ?? ""));
      });
      observer.observe(list, { childList: true });
    }));
    await page.keyboard.press("e");
    expect(await moving).toEqual(reduced ? [] : ["websocket:sample-2", "websocket:sample-3"]);
    await expect(row(2)).toBeFocused();
    await page.keyboard.press("j");
    await expect(row(3)).toBeFocused();
    await page.getByRole("button", { name: "Undo", exact: true }).click();
    await expect(row(1)).toBeVisible();
  });
}
