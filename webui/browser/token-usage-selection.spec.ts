import { expect, test } from "@playwright/test";

test("dragging across the usage chart does not select dashboard text", async ({ page }) => {
  await page.goto("/gallery.html#component=webui%2Fsrc%2Fcomponents%2Fsettings%2FTokenUsageCard.tsx");
  const preview = page.getByRole("region", { name: "Component preview" });
  const heading = preview.getByRole("heading", { name: /Token usage/i });
  const share = preview.getByLabel("Usage by source").locator("dd").first();
  await heading.dragTo(share, { sourcePosition: { x: 3, y: 8 } });
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("");

  await preview.getByRole("button", { name: "View details" }).click();
  const dialog = page.getByRole("dialog", { name: /Token usage/i });
  await dialog.getByText("Last 30 days").dblclick();
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("");
  const kpiHeading = dialog.getByText("30-day volume");
  const modelRow = dialog.getByRole("list", { name: "Favorite models" }).getByRole("listitem").first();
  await kpiHeading.dragTo(modelRow, { sourcePosition: { x: 4, y: 6 } });
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("");
  await dialog.locator('[role="img"][tabindex="0"]').first().focus();
  await expect(page.getByRole("tooltip")).toContainText("TTFT");
});
