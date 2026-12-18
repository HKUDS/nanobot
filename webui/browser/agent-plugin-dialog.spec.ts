import { expect, test, type Locator } from "@playwright/test";

async function settledBox(locator: Locator) {
  await locator.evaluate((element) =>
    Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => {}))),
  );
  return (await locator.boundingBox())!;
}

test("AgentPluginDialog matches MCP dialog width, keeps header and footer pinned, and avoids overflow", async ({ context }) => {
  for (const width of [390, 1280]) {
    for (const locale of ["en", "zh-CN"] as const) {
      const page = await context.newPage();
      try {
        await page.setViewportSize({ width, height: 844 });
        await page.addInitScript((language) => localStorage.setItem("nanobot.locale", language), locale);
        await page.goto("/browser/fixture.html?case=apps&plugin-dialog");

        await page.getByRole("button", { name: "Linear", exact: true }).click();
        const mcpDialog = page.getByRole("dialog", { name: "Linear", exact: true });
        await expect(mcpDialog).toBeVisible();
        const mcpBox = await settledBox(mcpDialog);
        await mcpDialog.getByRole("button", { name: /^(Close|关闭)$/ }).click();
        await expect(mcpDialog).not.toBeVisible();

        await page.getByRole("button", { name: "Nanobot Workflows", exact: true }).click();
        const pluginDialog = page.getByRole("dialog", { name: "Nanobot Workflows", exact: true });
        await expect(pluginDialog).toBeVisible();
        const overviewBox = await settledBox(pluginDialog);

        expect(Math.abs(overviewBox.width - mcpBox.width)).toBeLessThanOrEqual(1);
        expect(await pluginDialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        expect(await pluginDialog.locator("li").count()).toBe(3);

        const disableButton = pluginDialog.getByRole("button", { name: /^(Disable|停用)$/ });
        await expect(disableButton).toBeVisible();
        const footerBefore = await settledBox(disableButton);
        expect(footerBefore.y + footerBefore.height).toBeLessThanOrEqual(844);

        const skillsTab = pluginDialog.getByRole("tab", { name: /^(Skills|技能)/ });
        await skillsTab.click();
        await expect(skillsTab).toHaveAttribute("aria-selected", "true");
        const skillsBox = await settledBox(pluginDialog);
        expect(Math.abs(skillsBox.height - overviewBox.height)).toBeLessThanOrEqual(1);
        await expect(pluginDialog.getByText("perf-profile")).toBeVisible();

        const search = pluginDialog.getByRole("textbox", { name: /^(Search skills|搜索技能)$/ });
        await search.fill("hotspots");
        await expect(pluginDialog.getByText("perf-profile")).toBeVisible();
        await expect(pluginDialog.getByText("review-pr")).not.toBeVisible();
        await expect(disableButton).toBeVisible();

        await pluginDialog.getByRole("button", { name: /^(Close|关闭)$/ }).click();
        await expect(pluginDialog).not.toBeVisible();

        await page.getByRole("button", { name: "Desktop Control", exact: true }).click();
        const compactDialog = page.getByRole("dialog", { name: "Desktop Control", exact: true });
        await expect(compactDialog).toBeVisible();
        await settledBox(compactDialog);
        await expect(compactDialog.getByRole("tab")).toHaveCount(0);
        expect(await compactDialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
        await expect(compactDialog.getByRole("button", { name: /^(Enable|启用)$/ })).toBeVisible();
      } finally {
        await page.close();
      }
    }
  }
});
