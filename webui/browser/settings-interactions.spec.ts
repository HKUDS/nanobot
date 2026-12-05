import { expect, test } from "@playwright/test";

const fixture = "/browser/fixture.html?case=settings-interactions";

test.describe("coarse pointer settings controls", () => {
  test.use({ hasTouch: true, viewport: { width: 390, height: 844 } });
  test("the outer 23px still belongs to each action and not its neighbor", async ({ page }) => {
    await page.goto(fixture);
    const configure = page.getByRole("button", { name: "Configure", exact: true }).first();
    for (const control of [page.getByRole("button", { name: "Check again" }), page.getByRole("button", { name: "Reading size" }), configure, page.getByRole("switch").first()]) {
      await control.scrollIntoViewIfNeeded();
      expect(await control.evaluate(el => {
        const r = el.getBoundingClientRect();
        return [[23, 0], [-23, 0], [0, 23], [0, -23]].every(([x, y]) => el.contains(document.elementFromPoint(r.x + r.width / 2 + x, r.y + r.height / 2 + y)));
      })).toBe(true);
    }
    const busy = page.getByRole("button", { name: "Busy" });
    await expect(busy).toBeDisabled();
    await expect(busy).toHaveCSS("cursor", "not-allowed");
    expect(Number(await busy.evaluate(el => getComputedStyle(el).opacity))).toBeLessThan(1);
    await configure.tap();
    await expect(page.getByRole("textbox", { name: "Preset name" })).toBeVisible();
  });
});

test("hover waits, remains open over the hint, and focus opens immediately", async ({ page }) => {
  await page.goto(fixture);
  const trigger = page.getByRole("button", { name: "Check again" });
  await expect(trigger).toBeVisible();
  await page.clock.install();
  await trigger.hover();
  await page.clock.fastForward(799);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await page.clock.fastForward(201);
  const content = page.locator('[data-radix-popper-content-wrapper] > [data-state="delayed-open"]');
  await expect(content).toBeVisible();
  await content.hover();
  await page.clock.fastForward(1500);
  await expect(page.getByRole("tooltip")).toHaveText("Check again");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await trigger.focus();
  await expect(trigger).toHaveAttribute("data-state", "instant-open");
});

test.describe("settings shell exit guard, restart notice, and narrow sign out", () => {
  test("shows a persistent restart toast with Later/Restart actions on desktop and guards unsaved manual runtime config", async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(`${fixture}&mode=shell&restart=1`);

    const toast = page.locator('[data-toast-viewport="settings-restart"] .toast-card');
    const notice = toast.getByText("Changes take effect after restart");
    await expect(notice).toBeVisible();
    const box = await notice.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.width).toBeGreaterThan(20);
    expect(box!.height).toBeGreaterThan(10);

    await toast.getByRole("button", { name: "Restart nanobot" }).click();
    await expect(page.getByTestId("settings-fixture-events")).toHaveText("restart");

    await toast.getByRole("button", { name: "Later" }).click();
    await expect(toast).toHaveCount(0);

    const port = page.getByRole("spinbutton", { name: "Gateway port" });
    await port.fill("18791");
    await page.getByRole("button", { name: "Back to chat" }).click();

    const unsavedDialog = page.getByRole("dialog", { name: "Unsaved changes" });
    await expect(unsavedDialog).toBeVisible();
    await unsavedDialog.getByRole("button", { name: "Cancel" }).click();
    await expect(unsavedDialog).toHaveCount(0);
    await expect(port).toHaveValue("18791");

    await page.getByRole("button", { name: "Back to chat" }).click();
    await page.getByRole("dialog", { name: "Unsaved changes" }).getByRole("button", { name: "Discard changes" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(page.getByTestId("settings-fixture-events")).toHaveText("restart,back");
  });

  test("exposes Sign out below Restart in the <=1023px navigation menu", async ({ page }) => {
    await page.setViewportSize({ width: 1023, height: 800 });
    await page.goto(`${fixture}&mode=shell`);

    await page.getByRole("button", { name: "Settings: Advanced" }).click();
    const menu = page.getByRole("menu", { name: "Settings sections" });
    const restartItem = menu.getByRole("menuitem", { name: "Restart" });
    const signOutItem = menu.getByRole("menuitem", { name: "Sign out" });
    await expect(restartItem).toBeVisible();
    await expect(signOutItem).toBeVisible();
    const restartBox = await restartItem.boundingBox();
    const signOutBox = await signOutItem.boundingBox();
    expect(restartBox).not.toBeNull();
    expect(signOutBox).not.toBeNull();
    expect(signOutBox!.y).toBeGreaterThan(restartBox!.y);

    await signOutItem.click();
    await expect(page.getByTestId("settings-fixture-events")).toHaveText("logout");
  });
});
