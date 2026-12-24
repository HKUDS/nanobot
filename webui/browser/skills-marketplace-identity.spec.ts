import { expect, test } from "@playwright/test";

test("marketplace source states remain distinct across widths, themes, and locales, and workspace directory rows stay aligned", async ({ context }) => {
  test.setTimeout(120_000);
  {
    const page = await context.newPage();
    try {
      const rows = ["installed", "conflict", "unknown", "available"].map((status, index) => ({
        id: `owner-${index}/skills/agent-browser`, skill_id: "agent-browser", name: "agent-browser",
        source: `owner-${index}/skills`, provider: "skills_sh", installs: 120,
        url: `https://skills.sh/owner-${index}/skills/agent-browser`,
        installed: status === "installed", installation_status: status,
        install_supported: true, metric: "installs_total",
      }));
      let trendReads = 0;
      await page.route("**/api/webui/skills/trending?**", (route) => route.fulfill({
        json: { period: "mixed", provider: "all", install_supported: true, skills: rows },
      }));
      await page.route("**/api/webui/skills/search?**", (route) => route.fulfill({
        json: { query: "agent-browser", provider: "all", install_supported: true, skills: rows },
      }));
      await page.route("**/api/webui/skills/trends?**", (route) => {
        trendReads += 1;
        return route.fulfill({ json: { trends: {} } });
      });

      for (const locale of ["en", "zh-CN"] as const) {
        trendReads = 0;
        await page.setViewportSize({ width: 390, height: 900 });
        await page.addInitScript((language) => localStorage.setItem("nanobot.locale", language), locale);
        await page.goto("/browser/fixture.html?case=skeleton&surface=marketplace");
        if (locale === "zh-CN") {
          await page.evaluate(async (language) => {
            const mod = "/src/i18n/index.ts";
            const { setAppLanguage } = await import(/* @vite-ignore */ mod);
            await setAppLanguage(language);
          }, locale);
        }
        const labels = locale === "en"
          ? { installed: "Installed", conflict: "Name already in use", unknown: "Installed source unknown", search: "Search skills", trending: "Popular skills", install: "Install", cancel: "Cancel" }
          : { installed: "已安装", conflict: "技能名称已占用", unknown: "已装技能来源未知", search: "搜索技能", trending: "热门技能", install: "安装", cancel: "取消" };

        const searchInput = page.getByRole("textbox", { name: labels.search });
        const trending = page.getByRole("heading", { name: labels.trending });
        await expect(trending).toHaveCount(1);

        for (const width of [390, 1440]) {
          await page.setViewportSize({ width, height: 900 });
          for (const theme of ["light", "dark"]) {
            await page.locator("html").evaluate((element, dark) => element.classList.toggle("dark", dark), theme === "dark");
            expect(await page.locator("html").evaluate((element) => element.classList.contains("dark"))).toBe(theme === "dark");
            await expect(page.getByRole("button", { name: `${labels.installed} agent-browser`, exact: true })).toHaveCount(1);
            await expect(page.getByRole("button", { name: `${labels.conflict} agent-browser` })).toHaveCount(2);
            await expect(page.getByText(labels.unknown, { exact: true })).toBeVisible();
            await expect(trending).toHaveCount(1);

            await searchInput.fill("agent-browser");
            await expect(trending).toHaveCount(0);
            const installLabel = `${labels.install} agent-browser`;
            const install = page.getByRole("button", { name: installLabel, exact: true });
            await install.hover();
            await expect(page.getByRole("tooltip")).toHaveText(installLabel);
            await expect(install).not.toHaveAttribute("title");
            await install.click();
            await expect(page.getByRole("alertdialog")).toContainText("owner-3/skills");
            await page.getByRole("button", { name: labels.cancel, exact: true }).click();
            await expect(page.getByRole("alertdialog")).toHaveCount(0);
            await expect(page.locator('.fixed[data-state="closed"]')).toHaveCount(0);
            await expect(install).toBeFocused();
            expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
            await searchInput.fill("");
            await expect(trending).toHaveCount(1);
          }
        }
        await expect.poll(() => trendReads).toBe(1);
      }
    } finally {
      await page.close();
    }
  }

  // Selected and hovered directories keep separate rows when root font changes (merged from workspace-directory-geometry.spec.ts)
  {
    const page = await context.newPage();
    try {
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
    } finally {
      await page.close();
    }
  }
});
