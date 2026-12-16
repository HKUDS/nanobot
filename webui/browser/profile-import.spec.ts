import { devices, expect, test, type Page } from "@playwright/test";

const fixture = "/browser/fixture.html?case=idle-compaction";
const title = "Import nanobot data";

async function checkLocation(page: Page, path: string, workspace?: string) {
  const panel = page.getByRole("dialog", { name: title });
  await expect(panel.getByText(path)).toBeHidden();
  const trigger = panel.getByRole("button", { name: "Data source", exact: true });
  await trigger.press("Enter");
  const details = page.getByRole("dialog", { name: "Data source", exact: true });
  await expect(details).toBeFocused();
  await expect(details).toHaveCSS("pointer-events", "auto");
  await expect(details).toContainText(path);
  if (workspace) await expect(details).toContainText(workspace);
  expect(await details.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await page.keyboard.press("Escape");
  await expect(details).toBeHidden();
  await expect(trigger).toBeFocused();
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
    test(`changing the source resets sensitive selections at ${width}px`, async ({ page }) => {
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
      const other = dialog.getByRole("button", { name: /Other sources/ });
      await expect(other).toHaveAttribute("aria-expanded", "false");
      await expect(dialog.getByRole("button", { name: /work.*138/ })).toBeEnabled();
      await expect(dialog.getByRole("button", { name: /research/ })).toHaveCount(0);
      await expect(dialog.getByRole("button", { name: "Import", exact: true })).toHaveCount(0);
      await dialog.getByRole("button", { name: /work.*138/ }).click();
      const models = dialog.getByRole("switch", { name: /API keys/ });
      await expect(models).not.toBeChecked();
      await expect(dialog.getByRole("switch")).toHaveCount(2);
      await models.click();
      const back = dialog.getByRole("button", { name: "Choose source", exact: true });
      await checkLocation(page, "/profiles/work");
      await back.press("Enter");
      await other.click();
      await dialog.getByRole("button", { name: /research/ }).click();
      await checkLocation(page, "/Users/demo/Library/Application Support/nanobot (beta)/data", "/Users/demo/projects/research");
      await expect(dialog.getByText(/Already present: 6/)).toBeVisible();
      await expect(models).not.toBeChecked();
      await models.click();
      await back.click();
      await dialog.getByRole("button", { name: /personal/ }).click();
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

  test("a single source opens a preview, but returning and refreshing stays in the chooser", async ({ page }) => {
    await page.goto(fixture);
    await page.evaluate(() => { document.body.dataset.sourceRemoved = "yes"; });
    await page.getByRole("button", { name: "Choose source", exact: true }).click();
    const panel = page.getByRole("dialog", { name: title });
    await checkLocation(page, "/profiles/personal");
    await expect(panel.getByRole("switch", { name: /Chats/ })).toBeChecked();
    await panel.getByRole("button", { name: "Choose source", exact: true }).click();
    await panel.getByRole("button", { name: "Refresh" }).click();
    await expect(panel.getByRole("button", { name: /personal/ })).toBeVisible();
    await expect(panel.getByRole("button", { name: "Choose data folder" })).toBeVisible();
    await expect(page.locator("body")).not.toHaveAttribute("data-imported");
  });

  test("refresh never arms a replacement when the selected source disappears", async ({ page }) => {
    await page.goto(fixture);
    await page.getByRole("button", { name: "Choose source", exact: true }).click();
    const panel = page.getByRole("dialog", { name: title });
    await panel.getByRole("button", { name: /work.*138/ }).click();
    await expect(panel.getByRole("switch", { name: /Chats/ })).toBeChecked();
    await page.evaluate(() => { document.body.dataset.sourceRemoved = "yes"; });
    await panel.getByRole("button", { name: "Refresh" }).click();
    await expect(panel.getByRole("button", { name: /personal/ })).toBeVisible();
    await expect(panel.getByRole("switch")).toHaveCount(0);
    await expect(panel.getByRole("button", { name: "Import", exact: true })).toHaveCount(0);
  });

  test("browse without switching project, cancel, then preview a custom directory", async ({ page }) => {
    await page.goto(fixture);
    await page.getByRole("button", { name: "Choose source", exact: true }).click();
    const panel = page.getByRole("dialog", { name: title });
    const folder = panel.getByRole("button", { name: "Choose data folder" });
    const picker = page.getByRole("dialog", { name: "Choose directory" });
    const source = panel.getByRole("button", { name: /work.*138/ });
    await folder.press("Enter");
    await expect(picker).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(folder).toBeFocused();
    await expect(source).toBeVisible();
    await folder.click();
    await picker.getByRole("option", { name: "archive" }).click();
    await picker.getByRole("button", { name: "Confirm" }).click();
    await checkLocation(page, "/profiles/work/archive");
    await expect(panel.getByRole("button", { name: "Import", exact: true })).toBeDisabled();
    const models = panel.getByRole("switch", { name: /API keys/ });
    await models.click();
    await panel.getByRole("button", { name: "Refresh" }).click();
    await expect(models).not.toBeChecked();
    await checkLocation(page, "/profiles/work/archive");
    await panel.getByRole("button", { name: "Cancel" }).click();
    await expect(panel).toBeHidden();
    await expect(page.locator("body")).not.toHaveAttribute("data-imported");
    await page.getByRole("button", { name: "Choose source", exact: true }).click();
    await expect(source).toBeVisible();
  });
});
