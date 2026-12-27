import { expect, test, type Locator, type Page } from "@playwright/test";

async function setLocale(page: Page, locale: string) {
  await page.evaluate(async (language) => {
    const mod = "/src/i18n/index.ts";
    const { setAppLanguage } = await import(/* @vite-ignore */ mod);
    await setAppLanguage(language);
  }, locale);
}

async function rowGeometry(row: Locator) {
  return row.evaluate((element) => {
    const body = element.querySelector<HTMLButtonElement>("button")!;
    const actions = body.nextElementSibling!;
    const title = body.querySelector("h3")!;
    const rowBox = element.getBoundingClientRect();
    const bodyBox = body.getBoundingClientRect();
    const actionsBox = actions.getBoundingClientRect();
    return {
      height: rowBox.height,
      sameLine: Math.abs(bodyBox.y + bodyBox.height / 2 - actionsBox.y - actionsBox.height / 2) < 1,
      noOverlap: bodyBox.right <= actionsBox.left,
      titleFits: title.clientWidth >= title.scrollWidth,
      noOverflow: element.scrollWidth <= element.clientWidth,
    };
  });
}

async function settledBox(locator: Locator) {
  await locator.evaluate((element) =>
    Promise.all(element.getAnimations({ subtree: true }).map((animation) => animation.finished.catch(() => {}))),
  );
  return (await locator.boundingBox())!;
}

test("Apps MCP rows, runtime connections, AgentPluginDialog, MCP management, and unbranded icons stay aligned and readable", async ({ context }) => {
  test.setTimeout(120_000);

  // MCP connection controls stay on one row across widths and locales (reusing 1 page via live setLocale)
  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.setViewportSize({ width: 314, height: 850 });
      await page.goto("/browser/fixture.html?case=apps&connection-layout");
      const body = page.getByRole("button", { name: "Linear", exact: true });
      const row = page.locator("article").filter({ has: body });
      for (const width of [314, 390, 1280]) {
        await page.setViewportSize({ width, height: 850 });
        for (const locale of ["en", "zh-CN", "fr"] as const) {
          await setLocale(page, locale);
          const initial = await rowGeometry(row);
          await body.click();
          const dialog = page.getByRole("dialog", { name: "Linear", exact: true });
          await dialog.getByRole("tab").last().click();
          await dialog.getByRole("button", { name: /^(Connect|连接|Connecter)$/ }).click();
          await expect(dialog).not.toBeVisible();
          const cancel = row.getByRole("button", { name: /^(Cancel|取消|Annuler)$/ });
          await expect(cancel).toBeEnabled();
          await expect(body).toHaveAccessibleDescription({ en: "Connecting", "zh-CN": "正在连接", fr: "Connexion" }[locale]);
          const connecting = await rowGeometry(row);
          expect(connecting).toEqual({
            height: initial.height, sameLine: true, noOverlap: true, titleFits: true, noOverflow: true,
          });
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
          await body.focus();
          await page.keyboard.press("Tab");
          await expect(cancel).toBeFocused();
          await page.keyboard.press("Enter");
          await expect(cancel).not.toBeVisible();
          expect(await rowGeometry(row)).toEqual(initial);
        }
      }
      await setLocale(page, "en");
    } finally {
      await page.close();
    }
  }

  // Runtime MCP connection stays on one row across widths
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 314, height: 850 });
      await page.goto("/browser/fixture.html?case=apps&connection-layout&runtime");
      const body = page.getByRole("button", { name: "Linear", exact: true });
      const row = page.locator("article").filter({ has: body });
      for (const width of [314, 1280]) {
        await page.setViewportSize({ width, height: 850 });
        await expect(row.getByRole("button", { name: "Remove", exact: true })).toBeEnabled();
        expect(await rowGeometry(row)).toMatchObject({
          sameLine: true, noOverlap: true, titleFits: true, noOverflow: true,
        });
      }
    } finally {
      await page.close();
    }
  }

  // AgentPluginDialog matches MCP dialog width, keeps header/footer pinned, avoids overflow (merged from agent-plugin-dialog.spec.ts)
  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.setViewportSize({ width: 390, height: 844 });
      await page.goto("/browser/fixture.html?case=apps&plugin-dialog");
      for (const width of [390, 1280]) {
        await page.setViewportSize({ width, height: 844 });
        for (const locale of ["en", "zh-CN"] as const) {
          await setLocale(page, locale);
          await page.getByRole("button", { name: "Linear", exact: true }).click();
          const mcpDialog = page.getByRole("dialog", { name: "Linear", exact: true });
          await expect(mcpDialog).toBeVisible();
          const mcpBox = await settledBox(mcpDialog);
          await expect(mcpDialog.getByText("list_projects", { exact: true })).toBeInViewport({ ratio: 1 });
          await mcpDialog.getByRole("tab").last().click();
          const connectionBox = await settledBox(mcpDialog);
          expect(connectionBox.height).toBe(mcpBox.height);
          await expect(mcpDialog.getByRole("button", { name: /^(Reconnect|重新连接)$/ })).toBeInViewport({ ratio: 1 });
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
          await compactDialog.getByRole("button", { name: /^(Close|关闭)$/ }).click();
          await expect(compactDialog).not.toBeVisible();
        }
      }
      await setLocale(page, "en");
    } finally {
      await page.close();
    }
  }

  // MCP body opens management without connecting at 390px and 1100px (merged from mcp-management.spec.ts)
  for (const width of [390, 1100]) {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width, height: 850 });
      await page.goto("/browser/fixture.html?case=apps&manage");
      const actions = page.getByTestId("mcp-actions");
      const body = page.getByRole("button", { name: "Design MCP", exact: true });
      const dialog = page.getByRole("dialog", { name: "Design MCP", exact: true });
      await body.click();
      await expect(dialog).toBeVisible();
      await expect(dialog.getByRole("tab", { name: "Overview" })).toHaveAttribute("aria-selected", "true");
      await expect(actions).toHaveText("[]");
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
      await expect(dialog).not.toBeVisible();
      await body.focus();
      await page.keyboard.press(width === 390 ? "Enter" : "Space");
      await expect(dialog).toBeVisible();
      await expect(actions).toHaveText("[]");
      await dialog.getByRole("button", { name: "Close", exact: true }).click();
      await expect(dialog).not.toBeVisible();
      await page.getByRole("button", { name: "Connect Design MCP" }).click();
      await expect(dialog.getByRole("tab", { name: "Connection", exact: true })).toHaveAttribute("aria-selected", "true");
      await expect(actions).toHaveText("[]");
      await dialog.getByRole("button", { name: "Connect", exact: true }).click();
      await expect(actions).toHaveText(JSON.stringify([{
        action: "oauth", name: "design", reset: false, values: { use_proxy: "false" },
      }]));
    } finally {
      await page.close();
    }
  }

  // Unbranded Apps initials stay readable across light/dark and logos shown/hidden (merged from apps-icons.spec.ts)
  for (const logos of ["shown", "hidden"]) {
    const page = await context.newPage();
    try {
      await page.route("**/missing-app-icon.svg", (route) => route.fulfill({ status: 404, body: "" }));
      await page.goto(`/browser/fixture.html?case=apps&logos=${logos}`);
      for (const theme of ["light", "dark"]) {
        await page.locator("html").evaluate((element, dark) => element.classList.toggle("dark", dark), theme === "dark");
        for (const initials of ["NW", "TM"]) {
          const icon = page.getByText(initials, { exact: true });
          await expect(icon).toBeVisible();
          const contrast = await icon.evaluate((element) => {
            const style = getComputedStyle(element);
            const luminance = (color: string) => {
              const channels = color.match(/[\d.]+/g)!.slice(0, 3).map((value) => {
                const channel = Number(value) / 255;
                return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
              });
              return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
            };
            const foreground = luminance(style.color);
            const background = luminance(style.backgroundColor);
            return (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
          });
          expect(contrast).toBeGreaterThanOrEqual(4.5);
          await expect(icon).toHaveCSS("width", "36px");
          await expect(icon).toHaveCSS("height", "36px");
        }
        const branded = page.getByText("BE", { exact: true });
        await expect(branded).toHaveCSS("background-color", "rgb(94, 106, 210)");
        await expect(branded).toHaveCSS("color", "rgb(255, 255, 255)");
      }
    } finally {
      await page.close();
    }
  }
});
