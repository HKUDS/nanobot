import { expect, test, type Locator } from "@playwright/test";
import { canonicalThreadPayload } from "../src/tests/thread-test-payload";

const cases = [
  { name: "phone", width: 390, height: 844, touch: true },
  { name: "reported viewport", width: 946, height: 936, touch: false },
  { name: "desktop", width: 1440, height: 936, touch: false },
  { name: "compact composer with mouse", width: 530, height: 936, touch: false },
  { name: "wide desktop", width: 1920, height: 1080, touch: false },
];

async function box(locator: Locator) {
  await expect(locator).toBeVisible();
  return (await locator.boundingBox())!;
}

function sameBox(actual: Awaited<ReturnType<typeof box>>, expected: typeof actual) {
  for (const key of ["x", "y", "width", "height"] as const) {
    // The live thread camera can retain its 1px scroll anchor after initial focus.
    expect(Math.abs(actual[key] - expected[key]), key).toBeLessThanOrEqual(1);
  }
}

test("keeps the space above the composer clear during startup and after loading across viewports and locales", async ({ browser, baseURL }) => {
  test.setTimeout(120_000);
  for (const c of cases) {
    const context = await browser.newContext({ baseURL, viewport: { width: c.width, height: c.height }, hasTouch: c.touch, reducedMotion: "reduce" });
    try {
      for (const locale of ["en", "zh-CN"]) {
        const page = await context.newPage();
        try {
          await page.addInitScript((language) => {
            localStorage.setItem("nanobot.locale", language);
          }, locale);
          await page.route("**/api/commands", (route) => route.fulfill({ json: { commands: [] } }));
          const url = `/browser/fixture.html?case=new-chat-skeleton${locale === "zh-CN" ? "&dark" : ""}`;
          await page.goto(url);
          await page.getByRole("main").waitFor();
          await expect(page.locator(".thread-composer-surface")).toBeVisible();
          await page.evaluate(async () => { await document.fonts.ready; });
          const loaded = {
            attach: await box(page.locator(".thread-composer-footer-primary button").first()),
            send: await box(page.locator(".composer-primary-action")),
            access: await box(page.locator(".thread-composer-access")),
            composer: await box(page.locator(".thread-composer-surface")),
            input: await box(page.locator(".thread-composer-input")),
            footer: await box(page.locator(".thread-composer-footer")),
            workspaceRow: await box(page.locator(".thread-composer-meta")),
            workspaceControl: await box(page.locator(".thread-composer-workspace")),
          };
          const empty = page.getByTestId("thread-empty-region");
          await expect(empty.getByRole("heading", {
            level: 1, name: locale === "en" ? "New topic" : "新建话题",
          })).toHaveClass("sr-only");
          await expect(empty.locator(":scope > :not(.sr-only)")).toHaveCount(0);
          await page.goto(`${url}&loading`);
          await expect(page.locator(".startup-conversation-layout > :visible")).toHaveClass("startup-composer");
          sameBox(await box(page.locator(".startup-attach")), loaded.attach);
          sameBox(await box(page.locator(".startup-send")), loaded.send);
          const access = await box(page.locator(".startup-access:visible"));
          expect(Math.abs(access.y + access.height / 2 - loaded.access.y - loaded.access.height / 2)).toBeLessThanOrEqual(1);
          sameBox(await box(page.locator(".startup-composer-surface")), loaded.composer);
          sameBox(await box(page.locator(".startup-composer-input")), loaded.input);
          sameBox(await box(page.locator(".startup-composer-footer")), loaded.footer);
          sameBox(await box(page.locator(".startup-workspace-row")), loaded.workspaceRow);
          expect((await box(page.locator(".startup-workspace-row .startup-workspace"))).x).toBeCloseTo(loaded.workspaceControl.x, 1);
          expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
          await expect(page.getByRole("status")).toHaveText("Loading nanobot…");
        } finally {
          await page.close();
        }
      }
    } finally {
      await context.close();
    }
  }
});

test("reserves existing conversation body and overview skeleton layouts across widths", async ({ browser, baseURL }) => {
  for (const width of [390, 1440]) {
    const context = await browser.newContext({ baseURL, viewport: { width, height: 900 }, hasTouch: width === 390, reducedMotion: "reduce" });
    try {
      {
        const page = await context.newPage();
        try {
          await page.route("**/api/commands", route => route.fulfill({ json: { commands: [] } }));
          let releaseHistory!: () => void;
          const gate = new Promise<void>(resolve => { releaseHistory = resolve; });
          await page.route("**/webui-thread?*", async route => {
            await gate;
            await route.fulfill({ json: canonicalThreadPayload({ schemaVersion: 3, messages: [
              { id: "question", role: "user", content: "A question", createdAt: 1_700_000_000_000 },
              { id: "answer", role: "assistant", content: "An answer", createdAt: 1_700_000_001_000 },
            ] }) });
          });
          const url = "/browser/fixture.html?case=new-chat-skeleton&existing";
          await page.goto(url);
          await expect(page.getByRole("status", { name: "Loading conversation" })).toBeVisible();
          const prompt = await box(page.locator(".conversation-prompt"));
          const composer = await box(page.locator(".thread-composer-surface"));
          const send = await box(page.locator(".composer-primary-action"));
          releaseHistory();
          const livePrompt = await box(page.locator(".user-message-surface"));
          expect(Math.abs(prompt.x + prompt.width - livePrompt.x - livePrompt.width)).toBeLessThanOrEqual(1);
          sameBox(await box(page.locator(".thread-composer-surface")), composer);
          await page.goto(`${url}&loading`);
          sameBox(await box(page.locator(".conversation-prompt")), prompt);
          sameBox(await box(page.locator(".startup-composer-surface")), composer);
          sameBox(await box(page.locator(".startup-send")), send);
        } finally {
          await page.close();
        }
      }
      {
        const page = await context.newPage();
        try {
          const url = "/browser/fixture.html?case=new-chat-skeleton&overview";
          await page.goto(url);
          const rail = await box(page.locator("[data-testid=mission-control-view] header"));
          const project = page.locator("section").filter({ has: page.locator("[data-mission-session-row]") });
          const heading = await box(project.locator(":scope > div").first());
          const firstRow = project.getByRole("listitem").first();
          const row = await box(firstRow);
          const select = firstRow.getByRole("button", { name: /^Select:/ });
          if (width === 390) {
            await select.tap();
            await page.mouse.move(0, 0);
            await expect(select).toHaveAttribute("aria-pressed", "true");
          } else {
            await select.hover();
          }
          const ring = await box(select.locator("span"));
          const mark = select.locator("svg path");
          await expect(mark).not.toHaveCSS("stroke", "rgba(0, 0, 0, 0)");
          await expect(async () => {
            const tick = await box(mark);
            expect(tick.width).toBeGreaterThanOrEqual(ring.width / 2);
            expect(Math.abs(tick.x + tick.width / 2 - ring.x - ring.width / 2)).toBeLessThan(0.5);
            expect(Math.abs(tick.y + tick.height / 2 - ring.y - ring.height / 2)).toBeLessThan(0.5);
          }).toPass({ timeout: 2000 });
          await page.goto(`${url}&loading`);
          sameBox(await box(page.locator(".startup-overview-tabs")), rail);
          sameBox(await box(page.locator(".conversation-project-heading")), heading);
          sameBox(await box(page.locator(".conversation-project-row").first()), row);
        } finally {
          await page.close();
        }
      }
    } finally {
      await context.close();
    }
  }
});

test("empty split panes keep only their screen reader headings", async ({ page }) => {
  await page.setViewportSize({ width: 946, height: 936 });
  await page.route("**/api/commands", (route) => route.fulfill({ json: { commands: [] } }));
  await page.goto("/browser/fixture.html?case=new-chat-skeleton&split");
  const empty = page.locator(".workbench-pane").getByTestId("thread-empty-region");
  await expect(empty).toHaveCount(3);
  await expect(empty.getByRole("heading", { level: 1 })).toHaveCount(3);
  await expect(empty.locator(":scope > :not(.sr-only)")).toHaveCount(0);
});
