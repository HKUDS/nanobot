import { expect, test, type Locator, type Page } from "@playwright/test";

const fixture = (surface: string, state = "loaded", extra = "") => `/browser/fixture.html?case=skeleton-additions&surface=${surface}&state=${state}${extra}`;
const status = (page: Page) => page.locator('[role="status"][aria-busy="true"]');

async function settle(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(document.getAnimations().filter((animation) => animation.effect?.getTiming().iterations !== Infinity)
      .map((animation) => animation.finished.catch(() => {})));
  });
}

async function boxes(locator: Locator) {
  await expect(locator.first()).toBeVisible();
  return locator.evaluateAll((elements) => elements.map((element) => {
    const { x, y, width, height } = element.getBoundingClientRect();
    return { x, y, width, height };
  }));
}

function sameBoxes(actual: Awaited<ReturnType<typeof boxes>>, expected: typeof actual, surface = "") {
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

for (const width of [390, 1440]) for (const locale of ["en", "zh-CN"]) {
  test.describe(`${width}px ${locale} new first-load skeletons`, () => {
    test.use({ viewport: { width, height: 1000 }, reducedMotion: "reduce", hasTouch: width === 390 });
    test.beforeEach(async ({ page }) => {
      await page.addInitScript((language) => localStorage.setItem("nanobot.locale", language), locale);
      await page.clock.setFixedTime(new Date("2026-10-19T12:00:00Z"));
    });

    test("settings sections, appearance route boundary, and remote directory preserve loaded layouts", async ({ page, context }, testInfo) => {
      test.setTimeout(120_000);

      await page.goto(fixture("settings", "loaded", "&section=appearance"));
      await settle(page);
      const bounds = await boxes(page.locator("[data-settings-section] .appearance-theme-grid"));
      await page.goto(fixture("settings", "startup", "&section=appearance"));
      sameBoxes(await boxes(page.locator(".startup-themes")), bounds, "appearance");

      await page.goto(fixture("remote", "loaded"));
      await settle(page);
      const local = await boxes(page.locator("[data-settings-section='remote'] .settings-list-row"));
      for (const state of ["startup", "loading"]) {
        await page.goto(fixture("remote", state));
        await settle(page);
        sameBoxes(await boxes(page.locator(".startup-directory-local")), local, state);
        if (state === "loading") await accessibleSkeleton(page);
      }

      // Where both route and data loading have placeholders, compare them to the same live layout.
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
        await settle(page);
        const firstBounds = firstCard ? await boxes(target.locator(firstCard).first()) : null;
        // Collapsed options remain mounted for drafts but do not occupy the visible layout.
        const selector = section === "overview" ? "section button.group" : section === "models" ? '[data-testid^="model-call-order-row"], .settings-footer' : section === "about" ? ".settings-list-row" : ".settings-row:not([inert] *)";
        const proxyForm = section === "advanced" ? ", [data-shared-proxy-editor]" : "";
        const loaded = await boxes(target.locator(selector + proxyForm));
        const proxyAddress = section === "advanced" ? await boxes(target.locator('[data-shared-proxy-editor] input')) : null;
        await page.goto(fixture("settings", "loading", extra));
        await settle(page);
        const skeletonSelector = section === "overview" ? "[data-overview-skeleton-row]" : section === "models" ? "[data-model-preset-skeleton], .settings-footer" : section === "about" ? ".settings-list-row" : "[data-settings-skeleton-row]";
        const proxySkeleton = section === "advanced" ? ", [data-shared-proxy-skeleton]" : "";
        const skeleton = await boxes(target.locator(skeletonSelector + proxySkeleton));
        sameBoxes(skeleton, loaded, section);
        if (proxyAddress) sameBoxes(await boxes(target.locator("[data-proxy-address-skeleton]")), proxyAddress, "shared proxy address");
        await accessibleSkeleton(page);
        if (firstBounds) {
          await page.goto(fixture("settings", "startup", extra));
          sameBoxes(await boxes(page.locator(startupCard).first()), firstBounds, section);
        }
      }

      // Notifications is a browser-local section like Appearance and stays interactive during gateway load/error.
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
        await expect(target.getByRole("status")).toBeEmpty();
        await expect(target.getByRole("switch")).toHaveCount(2);
        await expect(target.getByRole("switch").first()).toBeEnabled();
        await settle(page);
        const layout = ".settings-row, .settings-list-inset > .border-t";
        const loaded = await boxes(target.locator(layout));
        const loadedControls = await boxes(target.getByRole("switch"));
        for (const state of ["loading", "error"]) {
          await page.goto(fixture("settings", state, extra));
          await expect(target.getByRole("status")).toBeEmpty();
          await expect(target.getByRole("switch")).toHaveCount(2);
          await expect(target.getByRole("switch").first()).toBeEnabled();
          await settle(page);
          sameBoxes(await boxes(target.locator(layout)), loaded, `notifications ${state}`);
          sameBoxes(await boxes(target.getByRole("switch")), loadedControls, `notifications ${state} switches`);
          await expect(status(page)).toHaveCount(0);
        }
        await testInfo.attach("notifications-layout", { body: JSON.stringify({ loaded, loadedControls }, null, 2), contentType: "application/json" });
      }

      const appearancePage = await context.newPage();
      try {
        await appearancePage.addInitScript((language) => {
          localStorage.setItem("nanobot.locale", language);
          localStorage.setItem("nanobot-webui.settings-preferences", JSON.stringify({
            schemaVersion: 1, readingTextSize: "custom", customReadingTextSize: 24,
          }));
        }, locale);
        await appearancePage.clock.setFixedTime(new Date("2026-10-19T12:00:00Z"));
        await appearancePage.goto(fixture("settings", "loaded", "&section=appearance"));
        const target = appearancePage.locator('[data-settings-section="appearance"]');
        const ready = async () => {
          await expect(target.locator("[data-reading-preview-content] .markdown-content p").first()).toBeVisible();
          await expect(target.locator("[data-reading-preview-content] .markdown-content p").first()).toHaveCSS("font-size", "24px");
          await settle(appearancePage);
        };
        await ready();
        const layout = ".appearance-theme-grid, .appearance-reading-card, .appearance-size-options, .settings-row";
        const loaded = await boxes(target.locator(layout));
        for (const state of ["loading", "error", "refresh"]) {
          await appearancePage.goto(fixture("settings", state, "&section=appearance"));
          await ready();
          sameBoxes(await boxes(target.locator(layout)), loaded, `appearance ${state}`);
          await expect(status(appearancePage)).toHaveCount(0);
          const input = target.getByRole("spinbutton");
          await expect(input).toBeEnabled();
          await expect(input).toHaveValue("24");
          await input.fill("22");
          await input.press("Enter");
          await expect(target.locator("[data-reading-preview-content] .markdown-content p").first()).toHaveCSS("font-size", "22px");
          expect(await appearancePage.evaluate(() => JSON.parse(localStorage.getItem("nanobot-webui.settings-preferences")!).customReadingTextSize)).toBe(22);
        }
      } finally {
        await appearancePage.close();
      }
    });

    test("automations, skills, session jobs, linear members, and cached refresh preserve skeleton layouts", async ({ page }) => {
      test.setTimeout(120_000);

      const automationFixture = "/browser/fixture.html?case=tools-catalog&layout&section=automations";
      const holdAutomations = () => {};
      await page.route("**/api/webui/automations", holdAutomations);
      try {
        await page.goto(automationFixture);
        await settle(page);
        const live = await Promise.all([".thread-composer-surface", ".automation-panel-toolbar", width === 390 ? "[data-agenda-skeleton-row]" : ".automation-calendar-day"].map(selector => boxes(page.locator(selector).first())));
        await page.goto(`${automationFixture}&startup`);
        const startup = [".startup-automation-composer", ".startup-calendar-toolbar", width === 390 ? ".startup-agenda > div" : ".startup-calendar-days > div"];
        for (const [index, selector] of startup.entries()) sameBoxes(await boxes(page.locator(selector).first()), live[index], selector);
      } finally {
        await page.unroute("**/api/webui/automations", holdAutomations);
      }

      const taskRows = async (selector: string) => {
        await page.locator(".automation-view-switch button").first().click();
        await settle(page);
        return boxes(page.locator(selector));
      };
      for (const nextMonth of [false, true]) {
        const open = async (state: string) => {
          await page.goto(fixture("automations", state));
          if (nextMonth) await page.getByRole("button", { name: locale === "en" ? "Next month" : "下个月" }).click();
          await settle(page);
        };
        await open("loaded");
        const toolbar = await boxes(page.locator(".automation-panel-toolbar"));
        const nav = await boxes(page.locator(".automation-calendar-navigation"));
        const grid = width === 1440 ? await boxes(page.locator(".automation-calendar-day")) : null;
        if (grid) expect(grid).toHaveLength(nextMonth ? 42 : 35);
        const agenda = !nextMonth && width === 390 ? await boxes(page.locator(".automation-calendar-agenda li")) : null;
        const tasks = !nextMonth ? await taskRows('section[aria-label] button[aria-haspopup="dialog"]') : null;
        await open("loading");
        sameBoxes(await boxes(page.locator(".automation-panel-toolbar")), toolbar);
        sameBoxes(await boxes(page.locator(".automation-calendar-navigation")), nav);
        if (grid) sameBoxes(await boxes(page.locator(".automation-calendar-day")), grid);
        if (agenda) sameBoxes(await boxes(page.locator("[data-agenda-skeleton-row]")), agenda);
        await accessibleSkeleton(page);
        if (tasks) sameBoxes(await taskRows("[data-automation-task-skeleton]"), tasks);
      }

      const openSkill = async (state: string) => {
        await page.goto(fixture("skill-detail", state));
        await page.getByRole("button", { name: locale === "en" ? "Open details for project-review" : "查看 project-review 详情" }).click();
        await settle(page);
      };
      await openSkill("loaded");
      await expect(page.getByRole("dialog").getByRole("switch")).toBeEnabled();
      const toggle = await boxes(page.getByRole("dialog").getByRole("switch").locator(".."));
      const instructions = await boxes(page.getByRole("dialog").getByRole("button", { name: /SKILL.md/ }).locator(".."));
      const title = await boxes(page.getByRole("dialog").getByRole("heading", { name: "project-review" }));
      await openSkill("loading");
      await expect(page.getByRole("dialog").getByText("Review the repository and summarize actionable changes.")).toBeVisible();
      sameBoxes(await boxes(page.locator("[data-skill-toggle-skeleton]")), toggle);
      sameBoxes(await boxes(page.locator("[data-skill-instructions-skeleton]")), instructions);
      sameBoxes(await boxes(page.getByRole("dialog").getByRole("heading", { name: "project-review" })), title);
      await accessibleSkeleton(page);

      for (const surface of ["session-jobs", "linear-members"]) {
        const open = async (state: string) => {
          await page.goto(fixture(surface, state));
          if (surface === "session-jobs") await page.getByRole("button", { name: locale === "en" ? "Automations for this chat" : "本会话的自动任务" }).click();
          else await page.locator("button[aria-expanded]").first().click();
          await settle(page);
        };
        await open("loaded");
        const rows = await boxes(surface === "session-jobs" ? page.getByRole("dialog").locator('button[aria-haspopup="dialog"]') : page.locator(".settings-row"));
        await open("loading");
        sameBoxes(await boxes(page.locator(surface === "session-jobs" ? "[data-session-job-skeleton]" : "[data-member-skeleton-row]")), rows);
        await accessibleSkeleton(page);
      }

      for (const surface of ["settings", "automations", "session-jobs", "linear-members"]) {
        await page.goto(fixture(surface, "refresh"));
        if (surface === "session-jobs") await page.getByRole("button", { name: locale === "en" ? "Automations for this chat" : "本会话的自动任务" }).click();
        if (surface === "linear-members") await page.locator("button[aria-expanded]").first().click();
        await settle(page);
        await expect(status(page)).toHaveCount(0);
        await expect(surface === "settings" || surface === "linear-members" ? page.getByRole("switch").first() : page.getByText("Project summary", { exact: true }).first()).toBeVisible();
      }
    });
  });
}
