import { expect, test, type Locator, type Page } from "@playwright/test";

const clear = "rgba(0, 0, 0, 0)";

async function openChat(page: Page) {
  await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
  await page.goto("/browser/fixture.html?case=theme-toggle");
  const more = page.getByTestId("topbar-global-menu");
  await expect(more).toBeVisible();
  return more;
}

const fill = (more: Locator) => more.evaluate(element => getComputedStyle(element).backgroundColor);

for (const width of [360, 700]) {
  test.describe(`More button on a ${width}px touchscreen`, () => {
    test.use({ viewport: { width, height: 740 }, hasTouch: true, isMobile: true });

    test("stays centered and shows only a brief tap effect", async ({ page }) => {
      const more = await openChat(page);
      const capsule = (await page.getByTestId("topbar-right-capsule").boundingBox())!;
      const button = (await more.boundingBox())!;
      expect(button.x + button.width / 2).toBeCloseTo(capsule.x + capsule.width / 2, 1);
      expect(button.y + button.height / 2).toBeCloseTo(capsule.y + capsule.height / 2, 1);
      expect(await more.evaluate(element => Number.parseFloat(getComputedStyle(element, "::before").width))).toBeGreaterThanOrEqual(44);

      await more.evaluate(element => element.addEventListener("transitionrun", event => {
        if ((event as TransitionEvent).propertyName === "background-color") element.dataset.tapped = "";
      }));
      await more.tap();
      await expect(more).toHaveAttribute("data-tapped", "");
      await expect(more).toHaveAttribute("aria-expanded", "true");
      await expect.poll(() => fill(more)).toBe(clear);
    });
  });
}

test("the More button keeps its desktop hover, open and keyboard focus styles", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const more = await openChat(page);
  expect(await fill(more)).toBe(clear);
  await more.hover();
  await expect.poll(() => fill(more)).not.toBe(clear);
  await page.mouse.move(400, 500);
  await expect.poll(() => fill(more)).toBe(clear);
  await more.press("Enter");
  await expect(more).toHaveAttribute("aria-expanded", "true");
  await expect.poll(() => fill(more)).not.toBe(clear);
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();
  expect(await more.evaluate(element => getComputedStyle(element).boxShadow)).not.toBe("none");
});
