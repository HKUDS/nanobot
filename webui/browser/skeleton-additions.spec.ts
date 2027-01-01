import { expect, test, type Locator, type Page } from "@playwright/test";

const fixture = (surface: string, state = "loaded", extra = "") => `/browser/fixture.html?case=skeleton-additions&surface=${surface}&state=${state}${extra}`;
const status = (page: Page) => page.locator('[role="status"][aria-busy="true"]');
const locales = ["en", "zh-CN"] as const;
type Locale = (typeof locales)[number];
type Boxes = Array<{ x: number; y: number; width: number; height: number }>;

async function setLocale(page: Page, locale: Locale) {
  await page.evaluate(async (language) => {
    const mod = "/src/i18n/index.ts";
    const { setAppLanguage } = await import(/* @vite-ignore */ mod);
    await setAppLanguage(language);
  }, locale);
}

async function settle(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(document.getAnimations().filter((animation) => animation.effect?.getTiming().iterations !== Infinity)
      .map((animation) => animation.finished.catch(() => {})));
  });
}

async function boxes(locator: Locator): Promise<Boxes> {
  await expect(locator.first()).toBeVisible();
  return locator.evaluateAll((elements) => elements.map((element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x, y, width, height };
  }));
}

function sameBoxes(actual: Boxes, expected: Boxes, surface = "") {
  expect(actual).toHaveLength(expected.length);
  for (let index = 0; index < actual.length; index++) for (const key of ["x", "y", "width", "height"] as const) {
    expect(Math.abs(actual[index][key] - expected[index][key]), `${surface} row ${index} ${key}: ${JSON.stringify({ actual: actual[index], expected: expected[index] })}`).toBeLessThan(0.5);
  }
}

async function accessibleSkeleton(page: Page) {
  await expect(status(page).first()).toBeVisible();
  expect(await status(page).first().getAttribute("aria-label")).toBeTruthy();
  await expect(status(page).first().locator(".animate-pulse")).toHaveAttribute("aria-hidden", "true");
  expect(await status(page).first().locator(".animate-pulse").evaluate((element) => getComputedStyle(element).animationName)).toBe("none");
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
}

async function measureByLocale<T>(page: Page, measure: (locale: Locale) => Promise<T>): Promise<Record<Locale, T>> {
  const results = {} as Record<Locale, T>;
  for (const locale of locales) {
    if (locale !== "en") await setLocale(page, locale);
    await settle(page);
    results[locale] = await measure(locale);
  }
  return results;
}

for (const width of [390, 1440]) {
  test.describe(`${width}px new first-load skeletons`, () => {
    test.use({ viewport: { width, height: 1000 }, reducedMotion: "reduce", hasTouch: width === 390 });
    test.beforeEach(async ({ page }) => {
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.clock.setFixedTime(new Date("2026-10-19T12:00:00Z"));
    });

    test("settings sections, appearance route boundary, remote directory, automations, skills, session jobs, and linear members preserve loaded layouts across locales", async ({ page }, testInfo) => {
      test.setTimeout(120_000);

      await page.goto(fixture("settings", "loaded", "&section=appearance"));
      // The first navigation can finish before Vite loads the fixture and its locale.
      await page.getByTestId("skeleton-additions").waitFor({ state: "attached" });
      await expect(page.locator("[data-settings-section] .appearance-theme-grid")).toBeVisible();
      const appearanceBounds = await measureByLocale(page, () => boxes(page.locator("[data-settings-section] .appearance-theme-grid")));
      await page.goto(fixture("settings", "startup", "&section=appearance"));
      await expect(page.locator(".startup-themes")).toBeVisible();
      await measureByLocale(page, async (locale) => {
        sameBoxes(await boxes(page.locator(".startup-themes")), appearanceBounds[locale], `appearance ${locale}`);
      });

      await page.goto(fixture("remote", "loaded"));
      const localRows = await measureByLocale(page, () => boxes(page.locator("[data-settings-section='remote'] .settings-list-row")));
      for (const state of ["startup", "loading"]) {
        await page.goto(fixture("remote", state));
        await measureByLocale(page, async (locale) => {
          sameBoxes(await boxes(page.locator(".startup-directory-local")), localRows[locale], `${state} ${locale}`);
          if (state === "loading") await accessibleSkeleton(page);
        });
      }

      for (const [surface, firstCard, startupCard] of [
        ["sandbox"],
        ["capabilities", ".settings-row", ".startup-capabilities .startup-setting"],
        ["runtime", ".settings-row", ".startup-runtime .startup-setting"],
        ["advanced", ".settings-row", ".startup-advanced .startup-setting"],
        ["overview", "section.rounded-panel", ".startup-usage"],
        ["models", '[data-testid^="model-call-order-row"]', '.startup-setting[data-control="preset"]'],
        ["about", "img[src$='nanobot_mark.svg']", ".startup-about-brand > :first-child"],
      ]) {
        const section = surface === "sandbox" ? "advanced" : surface;
        const extra = `&section=${section}${surface === "sandbox" ? "&sandboxSettings" : ""}`;
        await page.goto(fixture("settings", "loaded", extra));
        const target = page.locator("[data-settings-section]");
        if (section === "runtime") await expect(target.getByText("Langfuse", { exact: true })).toBeVisible();
        const selector = section === "overview" ? "section button.group" : section === "models" ? '[data-testid^="model-call-order-row"], .settings-footer' : section === "about" ? ".settings-list-row" : ".settings-row:not([inert] *)";
        const proxyForm = section === "advanced" ? ", [data-shared-proxy-editor]" : "";
        const loadedByLocale = await measureByLocale(page, async () => ({
          firstBounds: firstCard ? await boxes(target.locator(firstCard).first()) : null,
          loaded: await boxes(target.locator(selector + proxyForm)),
          proxyAddress: section === "advanced" ? await boxes(target.locator('[data-shared-proxy-editor] input')) : null,
        }));

        await page.goto(fixture("settings", "loading", extra));
        const skeletonSelector = section === "overview" ? "[data-overview-skeleton-row]" : section === "models" ? "[data-model-preset-skeleton], .settings-footer" : section === "about" ? ".settings-list-row" : "[data-settings-skeleton-row]";
        const proxySkeleton = section === "advanced" ? ", [data-shared-proxy-skeleton]" : "";
        await measureByLocale(page, async (locale) => {
          const skeleton = await boxes(target.locator(skeletonSelector + proxySkeleton));
          sameBoxes(skeleton, loadedByLocale[locale].loaded, `${section} ${locale}`);
          if (loadedByLocale[locale].proxyAddress) {
            sameBoxes(await boxes(target.locator("[data-proxy-address-skeleton]")), loadedByLocale[locale].proxyAddress!, `shared proxy address ${locale}`);
          }
          await accessibleSkeleton(page);
        });
        if (firstCard) {
          await page.goto(fixture("settings", "startup", extra));
          await measureByLocale(page, async (locale) => {
            sameBoxes(await boxes(page.locator(startupCard!).first()), loadedByLocale[locale].firstBounds!, `${section} ${locale}`);
          });
        }
      }

      try {
        const seedCustomReadingSize = () => page.evaluate(() => {
          localStorage.setItem("nanobot.locale", "en");
          localStorage.setItem("nanobot-webui.settings-preferences", JSON.stringify({
            schemaVersion: 1, readingTextSize: "custom", customReadingTextSize: 24,
          }));
        });
        await seedCustomReadingSize();
        await page.goto(fixture("settings", "loaded", "&section=appearance"));
        const target = page.locator('[data-settings-section="appearance"]');
        const ready = async () => {
          await expect(target.locator("[data-reading-preview-content] .markdown-content p").first()).toBeVisible();
          await expect(target.locator("[data-reading-preview-content] .markdown-content p").first()).toHaveCSS("font-size", "24px");
          await settle(page);
        };
        const layout = ".appearance-theme-grid, .appearance-reading-card, .appearance-size-options, .settings-row";
        const loadedAppearance = await measureByLocale(page, async () => {
          await ready();
          return boxes(target.locator(layout));
        });
        for (const state of ["loading", "error", "refresh"]) {
          await seedCustomReadingSize();
          await page.goto(fixture("settings", state, "&section=appearance"));
          for (const locale of locales) {
            if (locale !== "en") await setLocale(page, locale);
            await ready();
            sameBoxes(await boxes(target.locator(layout)), loadedAppearance[locale], `appearance ${state} ${locale}`);
            await expect(status(page)).toHaveCount(0);
            const input = target.getByRole("spinbutton");
            await expect(input).toBeEnabled();
            await expect(input).toHaveValue("24");
            await input.fill("22");
            await input.press("Enter");
            await expect(target.locator("[data-reading-preview-content] .markdown-content p").first()).toHaveCSS("font-size", "22px");
            expect(await page.evaluate(() => JSON.parse(localStorage.getItem("nanobot-webui.settings-preferences")!).customReadingTextSize)).toBe(22);
            if (locale === "en") {
              await input.fill("24");
              await input.press("Enter");
            }
          }
        }
      } finally {
        await page.evaluate(() => localStorage.removeItem("nanobot-webui.settings-preferences"));
      }

      const automationFixture = "/browser/fixture.html?case=tools-catalog&layout&section=automations";
      const holdAutomations = () => {};
      await page.route("**/api/webui/automations", holdAutomations);
      try {
        await page.goto(automationFixture);
        const liveByLocale = await measureByLocale(page, () => Promise.all(
          [".thread-composer-surface", ".automation-panel-toolbar", width === 390 ? "[data-agenda-skeleton-row]" : ".automation-calendar-day"]
            .map((selector) => boxes(page.locator(selector).first())),
        ));
        await page.goto(`${automationFixture}&startup`);
        const startup = [".startup-automation-composer", ".startup-calendar-toolbar", width === 390 ? ".startup-agenda > div" : ".startup-calendar-days > div"];
        await measureByLocale(page, async (locale) => {
          for (const [index, selector] of startup.entries()) {
            sameBoxes(await boxes(page.locator(selector).first()), liveByLocale[locale][index], `${selector} ${locale}`);
          }
        });
      } finally {
        await page.unroute("**/api/webui/automations", holdAutomations);
      }

      for (const nextMonth of [false, true]) {
        const openAutomations = async (state: string) => {
          await page.goto(fixture("automations", state));
          if (nextMonth) await page.getByRole("button", { name: "Next month" }).click();
          await settle(page);
        };
        await openAutomations("loaded");
        const loadedByLocale = await measureByLocale(page, async () => {
          const calendarButton = page.locator(".automation-view-switch button").nth(1);
          if (await calendarButton.getAttribute("aria-pressed") === "false") {
            await calendarButton.click();
            await settle(page);
          }
          const toolbar = await boxes(page.locator(".automation-panel-toolbar"));
          const nav = await boxes(page.locator(".automation-calendar-navigation"));
          const grid = width === 1440 ? await boxes(page.locator(".automation-calendar-day")) : null;
          if (grid) expect(grid).toHaveLength(nextMonth ? 42 : 35);
          const agenda = !nextMonth && width === 390 ? await boxes(page.locator(".automation-calendar-agenda li")) : null;
          let tasks: Boxes | null = null;
          if (!nextMonth) {
            await page.locator(".automation-view-switch button").first().click();
            await settle(page);
            tasks = await boxes(page.locator('section[aria-label] button[aria-haspopup="dialog"]'));
            await calendarButton.click();
            await settle(page);
          }
          return { toolbar, nav, grid, agenda, tasks };
        });

        await openAutomations("loading");
        await measureByLocale(page, async (locale) => {
          const expected = loadedByLocale[locale];
          const calendarButton = page.locator(".automation-view-switch button").nth(1);
          if (await calendarButton.getAttribute("aria-pressed") === "false") {
            await calendarButton.click();
            await settle(page);
          }
          sameBoxes(await boxes(page.locator(".automation-panel-toolbar")), expected.toolbar, `automations toolbar ${locale}`);
          sameBoxes(await boxes(page.locator(".automation-calendar-navigation")), expected.nav, `automations nav ${locale}`);
          if (expected.grid) sameBoxes(await boxes(page.locator(".automation-calendar-day")), expected.grid, `automations grid ${locale}`);
          if (expected.agenda) sameBoxes(await boxes(page.locator("[data-agenda-skeleton-row]")), expected.agenda, `automations agenda ${locale}`);
          await accessibleSkeleton(page);
          if (expected.tasks) {
            await page.locator(".automation-view-switch button").first().click();
            await settle(page);
            sameBoxes(await boxes(page.locator("[data-automation-task-skeleton]")), expected.tasks, `automations tasks ${locale}`);
            await calendarButton.click();
            await settle(page);
          }
        });
      }

      const openSkill = async (state: string) => {
        await page.goto(fixture("skill-detail", state));
        await page.getByRole("button", { name: "Open details for project-review" }).click();
        await settle(page);
      };
      await openSkill("loaded");
      await expect(page.getByRole("dialog").getByRole("switch")).toBeEnabled();
      const loadedSkill = await measureByLocale(page, async () => ({
        toggle: await boxes(page.getByRole("dialog").getByRole("switch").locator("..")),
        instructions: await boxes(page.getByRole("dialog").locator("button[aria-expanded]")),
        title: await boxes(page.getByRole("dialog").getByRole("heading", { name: "project-review" })),
      }));
      if (width === 1440) {
        // Give the same catalog enough space for the inline reader while a drawer is open.
        await page.locator("main.settings-grid").evaluate(element => { element.style.maxInlineSize = "1112px"; });
        await expect(page.getByRole("dialog")).toHaveCount(0);
        const reader = page.getByRole("article", { name: "project-review" });
        await expect(reader.getByRole("heading", { name: "Project review" })).toBeVisible();
        await expect(reader.getByRole("switch")).toBeEnabled();
        await expect(page.locator("[data-skill-row]")).toHaveAttribute("aria-current", "true");
        await expect(reader.locator("[data-scrollbar=y]").first()).toBeAttached();
      }
      await openSkill("loading");
      await measureByLocale(page, async (locale) => {
        await expect(page.getByRole("dialog").getByText("Review the repository and summarize actionable changes.")).toBeVisible();
        sameBoxes(await boxes(page.locator("[data-skill-toggle-skeleton]")), loadedSkill[locale].toggle, `skill toggle ${locale}`);
        sameBoxes(await boxes(page.locator("[data-skill-instructions-skeleton]")), loadedSkill[locale].instructions, `skill instructions ${locale}`);
        sameBoxes(await boxes(page.getByRole("dialog").getByRole("heading", { name: "project-review" })), loadedSkill[locale].title, `skill title ${locale}`);
        await accessibleSkeleton(page);
      });

      for (const surface of ["session-jobs", "linear-members"]) {
        const open = async (state: string) => {
          await page.goto(fixture(surface, state));
          if (surface === "session-jobs") await page.getByRole("button", { name: "Automations for this chat" }).click();
          else await page.locator("button[aria-expanded]").first().click();
          await settle(page);
        };
        await open("loaded");
        const rowsByLocale = await measureByLocale(page, () => boxes(
          surface === "session-jobs" ? page.getByRole("dialog").locator('button[aria-haspopup="dialog"]') : page.locator(".settings-row"),
        ));
        await open("loading");
        await measureByLocale(page, async (locale) => {
          sameBoxes(await boxes(page.locator(surface === "session-jobs" ? "[data-session-job-skeleton]" : "[data-member-skeleton-row]")), rowsByLocale[locale], `${surface} ${locale}`);
          await accessibleSkeleton(page);
        });
      }

      for (const surface of ["settings", "automations", "session-jobs", "linear-members"]) {
        await page.goto(fixture(surface, "refresh"));
        if (surface === "session-jobs") await page.getByRole("button", { name: "Automations for this chat" }).click();
        if (surface === "linear-members") await page.locator("button[aria-expanded]").first().click();
        await measureByLocale(page, async () => {
          await expect(status(page)).toHaveCount(0);
          await expect(surface === "settings" || surface === "linear-members" ? page.getByRole("switch").first() : page.getByText("Project summary", { exact: true }).first()).toBeVisible();
        });
      }

      {
        const extra = "&section=notifications&notificationPermission=granted";
        await page.context().grantPermissions(["notifications"]);
        await page.goto(fixture("settings", "loaded", extra));
        const target = page.locator('[data-settings-section="notifications"]');
        await page.evaluate(async () => {
          await navigator.serviceWorker.register("/sw.js", { scope: "/browser/" });
          await navigator.serviceWorker.ready;
          window.dispatchEvent(new Event("focus"));
        });
        try {
          const layout = ".settings-row, .settings-list-inset > .border-t";
          const loadedByLocale = await measureByLocale(page, async () => {
            await expect(target.getByRole("status")).toBeEmpty();
            await expect(target.getByRole("switch")).toHaveCount(2);
            await expect(target.getByRole("switch").first()).toBeEnabled();
            return {
              loaded: await boxes(target.locator(layout)),
              loadedControls: await boxes(target.getByRole("switch")),
            };
          });
          for (const state of ["loading", "error"]) {
            await page.goto(fixture("settings", state, extra));
            await measureByLocale(page, async (locale) => {
              await expect(target.getByRole("status")).toBeEmpty();
              await expect(target.getByRole("switch")).toHaveCount(2);
              await expect(target.getByRole("switch").first()).toBeEnabled();
              sameBoxes(await boxes(target.locator(layout)), loadedByLocale[locale].loaded, `notifications ${state} ${locale}`);
              sameBoxes(await boxes(target.getByRole("switch")), loadedByLocale[locale].loadedControls, `notifications ${state} switches ${locale}`);
              await expect(status(page)).toHaveCount(0);
            });
          }
          await testInfo.attach("notifications-layout", { body: JSON.stringify(loadedByLocale, null, 2), contentType: "application/json" });
        } finally {
          await page.evaluate(async () => {
            const registrations = await navigator.serviceWorker.getRegistrations();
            await Promise.all(registrations.map((registration) => registration.unregister()));
          });
        }
      }
    });
  });
}
