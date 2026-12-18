import { expect, test } from "@playwright/test";

test("selected and hovered directories keep separate rows when the root font changes", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.route("**/api/workspaces/directories?**", route => {
    const path = new URL(route.request().url()).searchParams.get("path")!;
    const names = ["cron", "memory", ...Array.from({ length: 40 }, (_, i) => `project-${i}`)];
    return route.fulfill({ json: { path, parent: "/srv", host: "fixture", platform: "Linux", truncated: false,
      entries: names.map(name => ({ name, path: `${path}/${name}` })) } });
  });
  await page.goto("/browser/fixture.html?case=skeleton&surface=workspace");
  await page.getByTestId("skeleton-fixture").getByRole("button").first().click();
  const column = page.getByRole("listbox").first();
  const selected = column.getByRole("option", { name: "/srv/workspace/cron", exact: true });
  const adjacent = column.getByRole("option", { name: "/srv/workspace/memory", exact: true });
  await selected.click();
  for (const size of [16, 20, 17]) {
    await page.evaluate(px => { document.documentElement.style.fontSize = `${px}px`; }, size);
    await adjacent.hover();
    await expect(selected).toHaveAttribute("aria-selected", "true");
    const row = (await selected.boundingBox())!;
    expect(row.height).toBe(size * 2.75);
    await expect.poll(async () => {
      const highlight = (await column.getByTestId("workspace-directory-selection-highlight").boundingBox())!;
      return Math.abs(highlight.y + highlight.height - (await adjacent.boundingBox())!.y);
    }).toBeLessThan(0.1);
  }
  await column.focus();
  await column.press("End");
  await expect(column.getByRole("option", { name: "/srv/workspace/project-39", exact: true })).toBeInViewport({ ratio: 0.99 });
});
