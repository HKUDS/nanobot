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

test("aligns the startup body with the real welcome mark and composer across viewports and locales", async ({ browser, baseURL }) => {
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
            mark: await box(page.getByTestId("thread-welcome-mark")),
            input: await box(page.locator(".thread-composer-input")),
            footer: await box(page.locator(".thread-composer-footer")),
            workspaceRow: await box(page.locator(".thread-composer-meta")),
            workspaceControl: await box(page.locator(".thread-composer-workspace")),
          };
          await expect(page.getByTestId("thread-empty-region").getByRole("heading", {
            level: 1, name: locale === "en" ? "New topic" : "新建话题",
          })).toHaveClass("sr-only");
          await expect(page.getByTestId("thread-welcome-mark").locator(".thread-welcome-mark__focus")).toHaveCSS("mask-image", /nanobot_mark_outline\.svg/);
          await expect(page.getByTestId("thread-welcome-mark").locator(".thread-welcome-mark__fill")).toHaveCSS("background-image", /nanobot_mark\.svg/);
          await expect(page.getByTestId("thread-welcome-mark").locator(".thread-welcome-mark__fill")).toHaveCSS("filter", /grayscale\(1\).*drop-shadow/);
          expect(Math.abs(loaded.mark.x + loaded.mark.width / 2 - loaded.composer.x - loaded.composer.width / 2)).toBeLessThanOrEqual(1);
          expect(loaded.mark.width).toBeLessThanOrEqual(136);
          // The nose ends 80% down the mark. Only the chin should sit behind the composer.
          expect(loaded.mark.y + loaded.mark.height * 0.8).toBeLessThan(loaded.composer.y);
          expect(loaded.mark.y + loaded.mark.height).toBeGreaterThan(loaded.composer.y);
          await expect(page.getByTestId("thread-welcome-mark")).toHaveCSS("pointer-events", "none");
          await page.goto(`${url}&loading`);
          sameBox(await box(page.locator(".startup-chat-empty .thread-welcome-mark")), loaded.mark);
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

test("welcome mark scales in split panes, draws nose/cheek strokes, and tracks pointer focus across motion modes", async ({ context }) => {
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1100, height: 936 });
      await page.route("**/api/commands", (route) => route.fulfill({ json: { commands: [] } }));
      await page.goto("/browser/fixture.html?case=new-chat-skeleton&split");
      const panes = page.locator(".workbench-pane");
      await expect(panes).toHaveCount(3);

      for (const width of [1100, 946]) {
        await page.setViewportSize({ width, height: 936 });
        await expect(async () => {
          for (const pane of await panes.all()) {
            const region = await box(pane.getByTestId("thread-empty-region"));
            const mark = await box(pane.getByTestId("thread-welcome-mark"));
            expect(mark.x).toBeGreaterThanOrEqual(region.x - 0.1);
            expect(mark.x + mark.width).toBeLessThanOrEqual(region.x + region.width + 0.1);
            expect(mark.width / mark.height).toBeCloseTo(783 / 742, 2);
          }
        }).toPass({ timeout: 2000 });
      }
    } finally {
      await page.close();
    }
  }
  {
    const page = await context.newPage();
    try {
      await page.route("**/api/commands", (route) => route.fulfill({ json: { commands: [] } }));
      await page.goto("/browser/fixture.html?case=new-chat-skeleton");
      await expect(page.getByTestId("thread-welcome-mark")).toBeVisible();
      const pixels = await page.evaluate(async () => {
        const image = new Image();
        image.src = "/brand/nanobot_mark_outline.svg";
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = 783;
        canvas.height = 742;
        const ctx = canvas.getContext("2d")!;
        ctx.drawImage(image, 0, 0);
        return [[379, 200], [379, 400], [379, 650], [80, 497], [680, 497]]
          .map(([x, y]) => ctx.getImageData(x + 12, y + 12, 1, 1).data[3]);
      });
      expect(pixels[0]).toBe(0);
      expect(pixels[1]).toBeGreaterThan(0);
      expect(pixels[2]).toBe(0);
      expect(pixels[3]).toBeGreaterThan(0);
      expect(pixels[4]).toBeGreaterThan(0);
    } finally {
      await page.close();
    }
  }
  for (const reducedMotion of ["no-preference", "reduce"] as const) {
    const page = await context.newPage();
    try {
      await page.emulateMedia({ reducedMotion });
      await page.route("**/api/commands", (route) => route.fulfill({ json: { commands: [] } }));
      await page.goto("/browser/fixture.html?case=new-chat-skeleton");
      const mark = page.getByTestId("thread-welcome-mark");
      const bounds = await box(mark);
      const focus = mark.locator(".thread-welcome-mark__focus");
      const position = () => mark.evaluate((element) => ({
        x: Number.parseFloat(element.style.getPropertyValue("--mark-x")),
        y: Number.parseFloat(element.style.getPropertyValue("--mark-y")),
      }));

      await page.mouse.move(bounds.x + 40, bounds.y + 50);
      await expect.poll(async () => Math.abs((await position()).x - 40)).toBeLessThan(1);
      await expect(focus).toHaveCSS("opacity", "1");
      await page.mouse.move(bounds.x + bounds.width - 40, bounds.y + 70);
      await expect.poll(async () => Math.abs((await position()).x - (bounds.width - 40))).toBeLessThan(1);
      expect(Math.abs((await position()).y - 70)).toBeLessThan(1);

      await page.evaluate(() => window.dispatchEvent(new Event("blur")));
      await expect(focus).toHaveCSS("opacity", "0");
    } finally {
      await page.close();
    }
  }
});
