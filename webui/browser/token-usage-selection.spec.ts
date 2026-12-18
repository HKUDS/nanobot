import { expect, test } from "@playwright/test";

test("usage tabs keep a flat selection and dragging across the chart does not select text", async ({ page }) => {
  await page.goto("/gallery.html#component=webui%2Fsrc%2Fcomponents%2Fsettings%2FTokenUsageCard.tsx");
  const preview = page.getByRole("region", { name: "Component preview" });
  const tabs = preview.getByRole("tablist", { name: "Token activity view" });
  await expect(tabs).toHaveCSS("backdrop-filter", "none");
  await expect(tabs).toHaveCSS("box-shadow", "none");
  const selection = tabs.locator("[data-segmented-control-indicator]");
  await expect(selection).toHaveCSS("box-shadow", "none");
  await expect(selection).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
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

test("the mobile overview opens at today and keeps the reading position on refresh", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.clock.setFixedTime(new Date("2026-09-09T12:00:00Z"));
  let tokens = 100;
  await page.route("**/api/settings/usage", route => route.fulfill({ json: {
    days: [{ date: "2026-09-09", total_tokens: tokens, input_tokens: tokens, output_tokens: 0,
      cache_read_tokens: 0, cache_write_tokens: 0, cache_read_observed_input_tokens: 0,
      cache_write_observed_input_tokens: 0, requests: 1 }],
  } }));
  await page.goto("/browser/fixture.html?case=settings-interactions&mode=shell&section=overview");
  const viewport = page.locator(".token-heatmap-viewport");
  const today = viewport.locator('[data-today="true"]');
  await expect(today).toHaveAccessibleName(/100 tokens/);
  expect(await viewport.evaluate(el => el.scrollWidth - el.clientWidth)).toBeGreaterThan(0);
  await expect(today).toBeInViewport({ ratio: 1 });

  await viewport.evaluate(el => { el.scrollLeft = 0; });
  tokens = 200;
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await expect(today).toHaveAccessibleName(/200 tokens/);
  await expect(viewport).toHaveJSProperty("scrollLeft", 0);
});
