import { devices, expect, test, type Page } from "@playwright/test";

const fixture = "/browser/fixture.html?case=idle-compaction";
const title = "Import nanobot data";

function source(page: Page) {
  return page.getByRole("combobox", { name: "Data source" });
}

async function choose(page: Page, name: RegExp) {
  await source(page).press("Enter");
  await page.getByRole("option", { name }).click();
}

test("a regular browser has no local import action", async ({ page }) => {
  await page.goto(fixture);
  await expect(page.locator('button[id="runtime-agents.defaults.timezone"]')).toBeVisible();
  await expect(page.getByText(title)).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "Local data" })).toHaveCount(0);
});

test.describe("desktop import", () => {
  test.use({ userAgent: devices["Desktop Chrome"].userAgent + " nanobot-window/overlay" });

  test("a desktop window on a host without local import has no import section", async ({ page }) => {
    await page.goto(fixture + "&noImport");
    await expect(page.locator('button[id="runtime-agents.defaults.timezone"]')).toBeVisible();
    await expect(page.getByText(title)).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Local data" })).toHaveCount(0);
  });

  for (const width of [1160, 390]) {
    test(`changing the source resets sensitive selections at ${width}px`, async ({ page, browserName }) => {
      await page.setViewportSize({ width, height: 740 });
      await page.goto(fixture);
      if (width === 390) await page.evaluate(() => document.documentElement.classList.add("dark"));
      const section = page.getByRole("region", { name: "Local data" });
      const heading = section.getByRole("heading", { name: "Local data", level: 2 });
      const timezone = page.getByRole("heading", { name: "Timezone", level: 2 });
      await expect(heading).toBeVisible();
      await expect(timezone).toBeVisible();
      expect(await heading.evaluate(el => el.getBoundingClientRect().x)).toBe(await timezone.evaluate(el => el.getBoundingClientRect().x));
      const entry = section.getByRole("button", { name: "Choose source", exact: true });
      await expect(entry).toHaveAccessibleDescription(/chats.*model settings/);
      await expect(page.getByText(/chats.*model settings/i)).toBeVisible();
      await entry.click();
      const dialog = page.getByRole("dialog", { name: title });
      await expect(source(page)).toContainText("work");
      await expect(dialog.getByRole("switch", { name: /138/ })).toBeChecked();
      const models = dialog.getByRole("switch", { name: /API keys/ });
      await expect(models).not.toBeChecked();
      await expect(dialog.getByRole("switch")).toHaveCount(2);
      await models.click();
      await choose(page, /backups\/work/);
      await expect(models).not.toBeChecked();
      await models.click();
      await choose(page, /research/);
      await expect(source(page)).toContainText("research");
      await expect(dialog.getByText(/Already present: 6/)).toBeVisible();
      const details = dialog.getByRole("button", { name: "Data source", exact: true });
      await expect(source(page)).toBeFocused();
      // macOS WebKit can skip buttons during Tab navigation unless Option is held.
      const option = browserName === "webkit" && process.platform === "darwin";
      await page.keyboard.press(option ? "Alt+Shift+Tab" : "Shift+Tab");
      await expect(details).toBeFocused();
      const location = page.getByRole("tooltip");
      await expect(location).toBeVisible();
      await expect(location).toContainText("/Users/demo/Library/Application Support/nanobot (beta)/data");
      await expect(location).toContainText("/Users/demo/projects/research");
      await page.keyboard.press("Enter");
      await expect(location).toBeHidden();
      await expect(details).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(location).toBeVisible();
      await expect(page.locator('[data-radix-popper-content-wrapper] > [data-state="instant-open"]')).toBeInViewport();
      await page.keyboard.press("Escape");
      await expect(location).toBeHidden();
      await expect(details).toBeFocused();
      await expect(models).not.toBeChecked();
      await models.click();
      await choose(page, /personal/);
      await expect(models).not.toBeChecked();
      await expect(dialog.getByRole("switch", { name: /Chats/ })).toBeChecked();
      expect(await dialog.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
      await models.click();
      await dialog.getByRole("button", { name: "Import", exact: true }).click();
      await expect(dialog).toBeHidden();
      await expect(page.locator("body")).toHaveAttribute("data-refreshed", "yes");
      await expect(page.locator("body")).toHaveAttribute("data-imported", JSON.stringify({
        id: "personal", parts: ["chats", "models"],
      }));
    });
  }

  test("temporary sources stay unselected and the last one is reachable by keyboard", async ({ page }) => {
    await page.goto(fixture + "&temporaryOnly");
    await page.getByRole("button", { name: "Choose source", exact: true }).click();
    await expect(source(page)).toHaveText("Choose source");
    await expect(page.getByRole("button", { name: "Import", exact: true })).toBeDisabled();
    await source(page).press("Enter");
    await expect(page.getByRole("option", { name: /Choose data folder/ })).toBeFocused();
    await page.keyboard.press("End");
    await expect(page.getByRole("option", { name: /tmp-107/ })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(source(page)).toHaveText("tmp-107");
  });

  test("refresh never arms a replacement when the selected source disappears", async ({ page }) => {
    await page.goto(fixture);
    await page.getByRole("button", { name: "Choose source", exact: true }).click();
    const panel = page.getByRole("dialog", { name: title });
    await expect(panel.getByRole("switch", { name: /Chats/ })).toBeChecked();
    await page.evaluate(() => { document.body.dataset.sourceRemoved = "yes"; });
    await panel.getByRole("button", { name: "Refresh" }).click();
    await expect(source(page)).toHaveText("Choose source");
    await expect(panel.getByRole("switch")).toHaveCount(0);
    await expect(panel.getByRole("button", { name: "Import", exact: true })).toBeDisabled();
    await choose(page, /personal/);
    await expect(panel.getByRole("switch", { name: /Chats/ })).toBeChecked();
  });

  test("browse without switching project, cancel, then preview a custom directory", async ({ page }) => {
    await page.goto(fixture);
    await page.getByRole("button", { name: "Choose source", exact: true }).click();
    const panel = page.getByRole("dialog", { name: title });
    const browse = () => choose(page, /Choose data folder/);
    const picker = page.getByRole("dialog", { name: "Choose directory" });
    await browse();
    await expect(picker).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(source(page)).toBeFocused();
    await expect(source(page)).toContainText("work");
    await browse();
    await picker.getByRole("option", { name: "archive" }).click();
    await picker.getByRole("button", { name: "Confirm" }).click();
    await expect(source(page)).toContainText("archive");
    await expect(panel.getByRole("button", { name: "Import", exact: true })).toBeDisabled();
    const models = panel.getByRole("switch", { name: /API keys/ });
    await models.click();
    await panel.getByRole("button", { name: "Refresh" }).click();
    await expect(models).not.toBeChecked();
    await expect(source(page)).toContainText("archive");
    await choose(page, /Other sources/);
    await expect(source(page)).toContainText("work");
    await expect(models).not.toBeChecked();
    await panel.getByRole("button", { name: "Cancel" }).click();
    await expect(panel).toBeHidden();
    await expect(page.locator("body")).not.toHaveAttribute("data-imported");
    await page.getByRole("button", { name: "Choose source", exact: true }).click();
    await expect(source(page)).toContainText("work");
  });
});
