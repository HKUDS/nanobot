import { devices, expect, test, type Page } from "@playwright/test";

const fixture = "/browser/fixture.html?case=idle-compaction";
const importTitle = "Import nanobot data";

function source(page: Page) {
  return page.getByRole("combobox", { name: "Data source" });
}

async function choose(page: Page, name: RegExp) {
  await source(page).press("Enter");
  await page.getByRole("option", { name }).click();
}

test("idle compaction, native restart, shared row wrapping, and regular browser import guard work cleanly", async ({ context }) => {
  test.setTimeout(120_000);

  // Saving a live setting leaves outstanding native restart to the user
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.goto(`${fixture}&native`);
      const pending = page.getByText("Changes take effect after restart");
      const localAccess = page.getByRole("switch", { name: "Local services" });
      await expect(pending).toHaveCount(1);
      await localAccess.click();
      await expect(page.getByRole("status", { name: "Saved local access" })).toHaveText("false");
      await expect(pending).toHaveCount(1);
      await page.getByRole("button", { name: "Restart", exact: true }).click();
      await expect(pending).toHaveCount(0);
      await expect(localAccess).not.toBeChecked();
    } finally {
      await page.close();
    }
  }

  // Idle compaction across locales and widths + regular browser has no local import action (merged from profile-import.spec.ts)
  for (const locale of ["en", "zh-CN"] as const) {
    for (const width of [390, 1280]) {
      const page = await context.newPage();
      try {
        await page.setViewportSize({ width, height: 900 });
        await page.addInitScript((language) => localStorage.setItem("nanobot.locale", language), locale);
        await page.goto(fixture);
        if (locale === "en" && width === 1280) {
          await expect(page.locator('button[id="runtime-agents.defaults.timezone"]')).toBeVisible();
          await expect(page.getByText(importTitle)).toHaveCount(0);
          await expect(page.getByRole("heading", { name: "Local data" })).toHaveCount(0);
        }
        const chinese = locale === "zh-CN";
        const input = page.getByRole("textbox", { name: chinese ? "空闲时限" : "Idle timeout" });
        const toggle = page.getByRole("switch", { name: chinese ? "空闲自动压缩" : "Auto-compact idle sessions" });
        const persisted = page.getByRole("status", { name: "Persisted minutes" });
        await expect(input).toHaveValue("720");
        const title = (await page.getByText(chinese ? "空闲时限" : "Idle timeout", { exact: true }).boundingBox())!;
        const field = (await input.boundingBox())!;
        expect(Math.abs(title.y + title.height / 2 - (field.y + field.height / 2))).toBeLessThan(1);
        for (const draft of ["37", "0"]) {
          await input.fill(draft);
          await page.getByRole("button", { name: chinese ? "取消" : "Cancel", exact: true }).click();
          await expect(input).toHaveValue("720");
          await expect(persisted).toHaveText("720");
        }
        await input.fill("721");
        await expect(persisted).toHaveText("720");
        await page.getByText(chinese ? "分钟" : "minutes", { exact: true }).click();
        await expect(persisted).toHaveText("721");
        await expect(toggle).toBeEnabled();
        await toggle.click();
        await expect(persisted).toHaveText("0");
        await expect(input).toHaveCount(0);
        await page.reload();
        await expect(toggle).not.toBeChecked();
        await toggle.click();
        await expect(input).toHaveValue("15");
        await expect(toggle).toBeEnabled();

        await input.fill("-1");
        await input.press("Enter");
        await expect(input).toHaveAttribute("aria-invalid", "true");
        await expect(input).toHaveValue("-1");
        await expect(persisted).toHaveText("15");
        await input.fill("37");
        await page.getByRole("button", { name: "Fail next save" }).evaluate((button: HTMLButtonElement) => button.click());
        await input.press("Enter");
        await expect(page.getByText("Fixture save failed")).toBeVisible();
        await expect(input).toHaveValue("37");
        await input.press("Enter");
        await expect(persisted).toHaveText("37");
        await expect(page.getByText("Fixture save failed")).toHaveCount(0);
        await page.reload();
        await expect(input).toHaveValue("37");
        await input.scrollIntoViewIfNeeded();
        const bounds = await input.boundingBox();
        expect(bounds).not.toBeNull();
        expect(bounds!.x).toBeGreaterThanOrEqual(0);
        expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(width);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        await page.evaluate(() => localStorage.clear());
      } finally {
        await page.close();
      }
    }
  }

  // Shared settings rows wrap a wider control only when panel needs the space
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 720, height: 900 });
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.goto("/browser/fixture.html?case=skeleton-additions&surface=settings&state=loaded&section=advanced");
      const label = page.getByRole("button", { name: "Default access", exact: true });
      const option = page.getByRole("button", { name: "Default Permission", exact: true });
      await expect(option).toBeVisible();
      const wide = (await label.boundingBox())!;
      expect((await option.boundingBox())!.y).toBeLessThan(wide.y + wide.height);
      await page.setViewportSize({ width: 320, height: 900 });
      const narrow = (await label.boundingBox())!;
      expect((await option.boundingBox())!.y).toBeGreaterThanOrEqual(narrow.y + narrow.height);
      const last = (await page.getByRole("button", { name: "Full Access", exact: true }).boundingBox())!;
      expect(last.x + last.width).toBeLessThanOrEqual(320);
    } finally {
      await page.close();
    }
  }
});

// Merged from profile-import.spec.ts
test.describe("desktop import", () => {
  test.use({ userAgent: devices["Desktop Chrome"].userAgent + " nanobot-window/overlay" });

  test("handles host without local import, source switching resets, temporary lists, disappearing sources, and custom directory browse", async ({ context, browserName }) => {
    test.setTimeout(120_000);

    // Host without local import has no import section
    {
      const page = await context.newPage();
      try {
        await page.goto(fixture + "&noImport");
        await expect(page.locator('button[id="runtime-agents.defaults.timezone"]')).toBeVisible();
        await expect(page.getByText(importTitle)).toHaveCount(0);
        await expect(page.getByRole("heading", { name: "Local data" })).toHaveCount(0);
      } finally {
        await page.close();
      }
    }

    // Changing source resets sensitive selections at 1160px and 390px dark
    for (const width of [1160, 390]) {
      const page = await context.newPage();
      try {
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
        const dialog = page.getByRole("dialog", { name: importTitle });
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
      } finally {
        await page.close();
      }
    }

    // Temporary sources stay unselected and last one is keyboard reachable
    {
      const page = await context.newPage();
      try {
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
      } finally {
        await page.close();
      }
    }

    // Refresh never arms replacement when selected source disappears
    {
      const page = await context.newPage();
      try {
        await page.goto(fixture);
        await page.getByRole("button", { name: "Choose source", exact: true }).click();
        const panel = page.getByRole("dialog", { name: importTitle });
        await expect(panel.getByRole("switch", { name: /Chats/ })).toBeChecked();
        await page.evaluate(() => { document.body.dataset.sourceRemoved = "yes"; });
        await panel.getByRole("button", { name: "Refresh" }).click();
        await expect(source(page)).toHaveText("Choose source");
        await expect(panel.getByRole("switch")).toHaveCount(0);
        await expect(panel.getByRole("button", { name: "Import", exact: true })).toBeDisabled();
        await choose(page, /personal/);
        await expect(panel.getByRole("switch", { name: /Chats/ })).toBeChecked();
      } finally {
        await page.close();
      }
    }

    // Browse without switching project, cancel, then preview custom directory
    {
      const page = await context.newPage();
      try {
        await page.goto(fixture);
        await page.getByRole("button", { name: "Choose source", exact: true }).click();
        const panel = page.getByRole("dialog", { name: importTitle });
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
      } finally {
        await page.close();
      }
    }
  });
});
