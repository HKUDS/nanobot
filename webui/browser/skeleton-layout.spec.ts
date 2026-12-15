import { expect, test, type Locator, type Page } from "@playwright/test";

const fixture = (surface: string, loading = false) => `/browser/fixture.html?case=skeleton&surface=${surface}${loading ? "&loading" : ""}`;
const status = (page: Page) => page.locator('[role="status"][aria-busy="true"]');
const catalogRows = {
  channels: [".settings-list-row", ".settings-list-row"],
  apps: ["article > .group", ".px-3.py-3"],
  cli: [".apps-catalog-row", ".px-3.py-3"],
  skills: ["button:has(h3)", ".px-2.py-3"],
};

async function settle(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(document.getAnimations()
      .filter((animation) => animation.effect?.getTiming().iterations !== Infinity)
      .map((animation) => animation.finished.catch(() => {})));
  });
}

async function box(locator: Locator) {
  await expect(locator).toBeVisible();
  return (await locator.boundingBox())!;
}

function sameBox(actual: { x: number; y: number; width: number; height: number }, expected: typeof actual) {
  for (const key of ["x", "y", "width", "height"] as const) {
    expect(Math.abs(actual[key] - expected[key]), key).toBeLessThan(0.5);
  }
}

async function noOverflow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
}

const marketplaceSkills = ["skills_sh", "skillhub"].flatMap((provider) => Array.from({ length: 5 }, (_, index) => ({
  id: `${provider}:project-${index}`, skill_id: `project-${index}`, name: `Project Skill ${index + 1}`,
  source: "team/project-skills", provider, installs: 200, url: "https://example.com/skill",
  installed: false, install_supported: true, metric: "installs_total", rank: index + 1,
})));

for (const width of [390, 1440]) {
  for (const locale of ["en", "zh-CN"]) {
    test.describe(`${width}px ${locale}`, () => {
      test.use({ viewport: { width, height: 900 }, reducedMotion: "reduce", hasTouch: width === 390 });
      test.beforeEach(async ({ page }) => {
        await page.addInitScript((language) => localStorage.setItem("nanobot.locale", language), locale);
      });

      test("catalog, tools, and content skeletons preserve loaded geometry", async ({ page, context }) => {
        test.setTimeout(120_000);
        for (const [surface, [loadedSelector, loadingSelector]] of Object.entries(catalogRows)) {
          await page.goto(fixture(surface));
          const loaded = page.locator(loadedSelector).first();
          const search = await box(page.locator(".catalog-search input"));
          const toolbarControls = page.locator(".catalog-controls");
          const controls = await box(toolbarControls);
          const row = await box(loaded);
          const icon = await box(surface === "channels" ? loaded.locator('[data-testid^="channel-logo"]')
            : loaded.locator(surface === "apps" ? ":scope > :first-child > :first-child" : ":scope > :first-child"));
          const title = await box(loaded.locator("h3"));
          const action = width === 1440 || surface !== "skills" ? await box(loaded.locator(":scope > :last-child")) : null;
          await page.goto(fixture(surface, true));
          const skeleton = status(page).locator(loadingSelector).first();
          sameBox(await box(page.locator(".catalog-search input")), search);
          sameBox(await box(toolbarControls), controls);
          sameBox(await box(skeleton), row);
          sameBox(await box(skeleton.locator(surface === "apps" ? ":scope > :first-child > :first-child" : ":scope > :first-child")), icon);
          const placeholder = await box(skeleton.locator(surface === "apps"
            ? ":scope > :first-child > :nth-child(2) [class*='bg-muted-foreground']"
            : ":scope > :nth-child(2) [class*='bg-muted-foreground']").first());
          expect(placeholder.x).toBe(title.x);
          expect(placeholder.y + placeholder.height / 2).toBe(title.y + title.height / 2);
          if (action) sameBox(await box(skeleton.locator(":scope > :last-child")), action);
          await noOverflow(page);
        }

        await page.goto(fixture("tools"));
        const loadedTools = page.getByRole("tabpanel");
        await expect(loadedTools.getByRole("checkbox")).toHaveCount(6);
        await settle(page);
        const toolRow = await box(loadedTools.locator("label:has(input[type=checkbox])").first());
        const toolSearch = await box(loadedTools.locator("input:not([type=checkbox])"));
        await page.goto(fixture("tools", true));
        await expect(status(page)).toBeVisible();
        await settle(page);
        sameBox(await box(status(page).locator(".min-h-11").first()), toolRow);
        sameBox(await box(status(page).locator("[aria-hidden] > .flex > :first-child")), toolSearch);
        await noOverflow(page);

        // The toolbars above size to translated controls. The rows and files below use
        // fixed fixture content: cover both layouts and locales without crossing them.
        if (locale !== (width === 390 ? "zh-CN" : "en")) return;

        {
          const mpPage = await context.newPage();
          try {
            await mpPage.addInitScript((language) => localStorage.setItem("nanobot.locale", language), locale);
            let release = () => {};
            let pending: Promise<void> | undefined;
            await mpPage.route("**/api/webui/skills/trending?**", async (route) => {
              await pending;
              await route.fulfill({ json: { period: "mixed", provider: "all", install_supported: true, skills: marketplaceSkills } });
            });
            await mpPage.route("**/api/webui/skills/search?**", async (route) => {
              await pending;
              await route.fulfill({ json: { query: "project", provider: "all", install_supported: true,
                skills: marketplaceSkills.map((skill) => ({ ...skill, rank: undefined })) } });
            });
            await mpPage.route("**/api/webui/skills/trends?**", (route) => route.fulfill({ json: { trends: {} } }));
            for (const view of ["grouped", "single", "search"]) {
              pending = new Promise<void>((resolve) => { release = resolve; });
              const requested = mpPage.waitForRequest(view === "search" ? "**/api/webui/skills/search?**" : "**/api/webui/skills/trending?**");
              try {
                await mpPage.goto(fixture("marketplace"));
                if (view === "single") {
                  await mpPage.getByRole("radio", { name: "skills.sh", exact: true }).locator("..").click();
                }
                if (view === "search") await mpPage.getByRole("textbox").fill("project");
                await requested;
                const skeletons = status(mpPage).locator(".py-3\\.5");
                const count = view === "single" ? 5 : 10;
                await expect(skeletons).toHaveCount(count);
                const placeholders = [];
                for (let index = 0; index < count; index++) {
                  const row = await box(skeletons.nth(index));
                  const text = await box(skeletons.nth(index).locator(".flex-1"));
                  placeholders.push({ row, text });
                }
                await noOverflow(mpPage);
                release();
                const loaded = mpPage.locator(".group.py-3\\.5");
                await expect(loaded).toHaveCount(count);
                const rows = await loaded.evaluateAll((elements) => elements.map((element) => {
                  const r = element.getBoundingClientRect();
                  const text = element.querySelector("h3")!.parentElement!.parentElement!.getBoundingClientRect();
                  return { row: { x: r.x, y: r.y, width: r.width, height: r.height }, text: { x: text.x, width: text.width } };
                }));
                for (let index = 0; index < count; index++) {
                  sameBox(placeholders[index].row, rows[index].row);
                  expect(placeholders[index].text.x).toBe(rows[index].text.x);
                  expect(placeholders[index].text.width).toBe(rows[index].text.width);
                }
              } finally { release(); pending = undefined; }
            }
          } finally {
            await mpPage.close();
          }
        }

        {
          const modelPage = await context.newPage();
          try {
            await modelPage.addInitScript((language) => localStorage.setItem("nanobot.locale", language), locale);
            let release = () => {};
            let pending: Promise<void> | undefined;
            await modelPage.route("**/api/settings/provider-models?**", async (route) => {
              await pending;
              const provider = new URL(route.request().url()).searchParams.get("provider");
              await route.fulfill({ json: { provider, status: "available", source: "api", catalog_kind: "live",
                models: [0, 1, 2].map((index) => ({ id: `project-${index}`,
                  ...(provider === "anthropic" ? { label: `Project ${index}`, description: "Code assistance" } : {}) })) } });
            });
            for (const surface of ["models", "models-compact"]) {
              pending = new Promise<void>((resolve) => { release = resolve; });
              try {
                await modelPage.goto(fixture(surface));
                const requested = modelPage.waitForRequest("**/api/settings/provider-models?**");
                await modelPage.getByRole("combobox").click();
                await requested;
                await expect(status(modelPage)).toBeVisible();
                await settle(modelPage);
                const skeleton = status(modelPage).locator(".px-2.py-1\\.5").first();
                const row = await box(skeleton);
                const icon = await box(skeleton.locator(":scope > :first-child"));
                await noOverflow(modelPage);
                release();
                const loaded = modelPage.getByRole("option").first();
                await expect(loaded).toBeVisible();
                await settle(modelPage);
                sameBox(row, await box(loaded));
                sameBox(icon, await box(loaded.locator(":scope > :first-child > :first-child")));
              } finally { release(); pending = undefined; }
            }
          } finally {
            await modelPage.close();
          }
        }

        {
          const dirPage = await context.newPage();
          try {
            await dirPage.addInitScript((language) => localStorage.setItem("nanobot.locale", language), locale);
            let release = () => {};
            let blocked = false;
            const pending = new Promise<void>((resolve) => { release = resolve; });
            await dirPage.route("**/api/workspaces/directories?**", async (route) => {
              if (blocked) await pending;
              const directory = new URL(route.request().url()).searchParams.get("path")!;
              await route.fulfill({ json: { path: directory, parent: "/srv", host: "dev-server", platform: "Linux", truncated: false,
                entries: Array.from({ length: 30 }, (_, index) => ({ name: `project-${index}`, path: `${directory}/project-${index}` })) } });
            });
            const open = async () => {
              await dirPage.goto(fixture("workspace"));
              await dirPage.getByTestId("skeleton-fixture").getByRole("button").first().click();
            };
            await open();
            await expect(dirPage.getByRole("option").first()).toBeVisible();
            await settle(dirPage);
            const row = await box(dirPage.getByRole("option").first());
            blocked = true;
            try {
              await open();
              await expect(dirPage.locator(".workspace-directory-loading")).toBeVisible();
              await settle(dirPage);
              sameBox(await box(dirPage.locator(".workspace-directory-loading [aria-hidden] > div").first()), row);
              await noOverflow(dirPage);
            } finally { release(); }
          } finally {
            await dirPage.close();
          }
        }

        for (const readingTextSize of ["small", "standard", "large"] as const) {
          const filePage = await context.newPage();
          try {
            await filePage.addInitScript(({ language, size }) => {
              localStorage.setItem("nanobot.locale", language);
              localStorage.setItem("nanobot-webui.settings-preferences", JSON.stringify({ schemaVersion: 1, readingTextSize: size }));
            }, { language: locale, size: readingTextSize });
            await filePage.goto(fixture("file"));
            await expect(filePage.locator("html")).toHaveAttribute("data-reading-text-size", readingTextSize);
            await expect(filePage.getByTestId("viewport-code-rows")).toBeVisible();
            const source = await box(filePage.locator("pre"));
            const code = await box(filePage.locator("[data-highlighted]"));
            await filePage.goto(fixture("file", true));
            sameBox(await box(status(filePage).locator(".font-mono")), source);
            const line = await box(status(filePage).locator(".font-mono > div > :last-child").first());
            expect(line.x).toBeCloseTo(code.x, 1);
            await noOverflow(filePage);
            await filePage.goto(fixture("markdown", true));
            const controls = await box(status(filePage).locator("[aria-hidden] > .flex").first());
            const title = await box(status(filePage).locator("[data-file-preview-heading-skeleton]"));
            await noOverflow(filePage);
            await filePage.goto(fixture("markdown"));
            const heading = await box(filePage.getByRole("heading", { name: "Project overview" }));
            sameBox(controls, await box(filePage.getByTestId("file-preview-panel").locator(":scope > div").first()));
            sameBox(title, heading);
            expect(title.x).toBe(heading.x);
            expect(title.y + title.height / 2).toBe(heading.y + heading.height / 2);
            await filePage.getByTestId("file-preview-panel").getByRole("button", { name: locale === "en" ? "Source" : "原文", exact: true }).click();
            await expect(filePage.getByTestId("viewport-code-rows")).toBeVisible();
            const markdownSource = await box(filePage.locator("pre"));
            await filePage.getByTestId("reload-preview").click();
            const markdownLoading = await box(status(filePage).locator(".font-mono"));
            for (const key of ["x", "y", "width"] as const) expect(markdownLoading[key]).toBe(markdownSource[key]);
          } finally {
            await filePage.close();
          }
        }
      });
    });
  }
}
