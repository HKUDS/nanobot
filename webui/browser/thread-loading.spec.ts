import { expect, test } from "@playwright/test";
import { canonicalThreadPayload } from "../src/tests/thread-test-payload";

const history = canonicalThreadPayload({
  schemaVersion: 3,
  messages: [
    { id: "question", role: "user", content: "Preview question", createdAt: 1_700_000_000_000 },
    { id: "answer", role: "assistant", content: "Preview answer", createdAt: 1_700_000_001_000 },
  ],
});

test("history skeleton preserves live controls across widths, themes, late viewport, and paced blur-in streaming", async ({ context }) => {
  test.setTimeout(120_000);

  for (const width of [314, 390, 1440]) {
    for (const dark of [false, true]) {
      const page = await context.newPage();
      try {
        await page.setViewportSize({ width, height: width === 314 ? 647 : 844 });
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await page.addInitScript(() => { localStorage.setItem("nanobot.locale", "en"); });
        await page.route("**/api/commands", (route) => route.fulfill({ json: { commands: [] } }));
        let releaseHistory!: () => void;
        const historyGate = new Promise<void>((resolve) => { releaseHistory = resolve; });
        await page.route("**/api/sessions/*/webui-thread?*", async (route) => {
          await historyGate;
          await route.fulfill({ json: history });
        });
        await page.goto(`/browser/fixture.html?case=thread-loading${dark ? "&dark" : ""}`);
        const loading = page.getByRole("status", { name: "Loading conversation" });
        await expect(loading).toBeVisible();
        await expect(loading).toHaveAttribute("aria-busy", "true");
        await expect(page.getByRole("textbox", { name: "Message input" })).toBeEnabled();
        await expect(page.locator(".startup-shell")).toHaveCount(0);
        await expect(loading.locator("[aria-hidden] > div")).toHaveCount(3);
        await page.evaluate(async () => { await document.fonts.ready; });
        const header = await page.getByTestId("thread-header").boundingBox();
        const composer = page.locator(".thread-composer-surface");
        const before = (await composer.boundingBox())!;
        const loadingBox = (await loading.boundingBox())!;
        expect(loadingBox.width).toBeGreaterThan(0);
        expect(loadingBox.y + loadingBox.height).toBeLessThanOrEqual(before.y);
        expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
        const pulse = loading.locator("[aria-hidden]");
        await expect(pulse).toHaveCSS("animation-name", "pulse");
        await page.emulateMedia({ reducedMotion: "reduce" });
        await expect(pulse).toHaveCSS("animation-name", "none");
        await page.emulateMedia({ reducedMotion: "no-preference" });
        await page.evaluate(() => {
          const layout = document.querySelector(".thread-layout")!;
          const transitions: (string | null)[] = [];
          Object.defineProperty(window, "loadingLayoutTransitions", { value: transitions });
          new MutationObserver((records) => {
            for (const record of records) transitions.push(record.oldValue);
          }).observe(layout, { attributes: true, attributeFilter: ["data-layout"], attributeOldValue: true });
        });

        await page.getByRole("textbox", { name: "Message input" }).fill("Draft survives loading");
        releaseHistory();
        await expect(page.getByText("Preview answer", { exact: true })).toBeVisible();
        await expect(loading).toHaveCount(0);
        expect(await page.evaluate(() => (window as Window & { loadingLayoutTransitions?: (string | null)[] }).loadingLayoutTransitions)).not.toContain("hero");
        await expect(page.getByRole("textbox", { name: "Message input" })).toHaveValue("Draft survives loading");
        await expect(page.getByRole("textbox", { name: "Message input" })).toBeFocused();
        const after = (await composer.boundingBox())!;
        for (const dimension of ["x", "y", "width", "height"] as const) {
          expect(Math.abs(before[dimension] - after[dimension]), dimension).toBeLessThanOrEqual(1);
        }
        expect(await page.getByTestId("thread-header").boundingBox()).toEqual(header);
        expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    }
  }

  // Keeps the loading layout and focused draft when history arrives before the viewport
  {
    const page = await context.newPage();
    try {
      let releaseViewport!: () => void;
      const viewportGate = new Promise<void>((resolve) => { releaseViewport = resolve; });
      await page.route("**/components/thread/ThreadConversationViewport.tsx*", async (route) => {
        await viewportGate;
        await route.continue();
      });
      await page.route("**/api/commands", (route) => route.fulfill({ json: { commands: [] } }));
      await page.route("**/api/sessions/*/webui-thread?*", (route) => route.fulfill({ json: history }));
      const historyResponse = page.waitForResponse("**/api/sessions/*/webui-thread?*");
      await page.goto("/browser/fixture.html?case=thread-loading");
      await (await historyResponse).finished();
      const input = page.getByRole("textbox", { name: "Message input" });
      await input.fill("Draft before the viewport");
      await expect(page.locator(".thread-layout")).toHaveAttribute("data-layout", "thread");
      await expect(page.getByRole("status", { name: "Loading conversation" })).toBeVisible();
      releaseViewport();
      await expect(page.getByText("Preview answer", { exact: true })).toBeVisible();
      await expect(input).toBeFocused();
      await expect(input).toHaveValue("Draft before the viewport");
    } finally {
      await page.close();
    }
  }

  // Paced crisp opacity reveal (no Gaussian blur), settled plain text, and zero reduced-motion flashing
  {
    const page = await context.newPage();
    try {
      await page.goto("/browser/fixture.html?case=streaming-blur-in&mode=word");
      await page.evaluate(() => {
        let sawBlur = false;
        let active = true;
        const sample = () => {
          const spans = Array.from(document.querySelectorAll<HTMLElement>("[data-stream-blur-unit]"));
          if (spans.some((el) => getComputedStyle(el).filter.includes("blur("))) sawBlur = true;
          if (active) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
        Object.assign(window, { __stopNormalBlurProbe: () => { active = false; return sawBlur; } });
      });
      await page.getByTestId("start-fast-stream").click();
      await page.waitForFunction(() => {
        const spans = Array.from(document.querySelectorAll<HTMLElement>("[data-stream-blur-unit]"));
        return spans.some((el) => {
          const style = getComputedStyle(el);
          return style.animationName === "nanobot-stream-fade-in" && style.filter === "none";
        });
      }, undefined, { timeout: 4000 });
      const stage = page.getByTestId("stream-stage");
      await expect(stage).toContainText("110 cps", { timeout: 6000 });
      await page.waitForFunction(
        () => document.querySelectorAll("[data-stream-blur-unit]").length === 0,
        undefined,
        { timeout: 3000 },
      );
      expect(await page.evaluate(() => (window as unknown as { __stopNormalBlurProbe: () => boolean }).__stopNormalBlurProbe())).toBe(false);
      await expect(stage.locator("table")).toBeVisible();
      await expect(stage.locator("pre code")).toContainText("const pace = 110;");
      await expect(stage.locator("[data-assistant-message]")).not.toHaveAttribute("aria-busy", "true");
      await expect(stage).toContainText("春风拂面，文字如水般自然展开。");
    } finally {
      await page.close();
    }
  }

  {
    const page = await context.newPage();
    try {
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto("/browser/fixture.html?case=streaming-blur-in&mode=letter");
      await page.evaluate(() => {
        let sawUnit = false;
        let sawBlur = false;
        let active = true;
        const sample = () => {
          const spans = Array.from(document.querySelectorAll<HTMLElement>("[data-stream-blur-unit]"));
          if (spans.length > 0) sawUnit = true;
          if (spans.some((el) => getComputedStyle(el).filter.includes("blur("))) sawBlur = true;
          if (active) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
        Object.assign(window, { __stopBlurProbe: () => { active = false; return { sawUnit, sawBlur }; } });
      });
      await page.getByTestId("start-fast-stream").click();
      const stage = page.getByTestId("stream-stage");
      await expect(stage).toContainText("110 cps", { timeout: 6000 });
      await page.waitForFunction(
        () => document.querySelectorAll("[data-stream-blur-unit]").length === 0,
        undefined,
        { timeout: 3000 },
      );
      expect(await page.evaluate(() => (window as unknown as { __stopBlurProbe: () => { sawUnit: boolean; sawBlur: boolean } }).__stopBlurProbe())).toEqual({
        sawUnit: false,
        sawBlur: false,
      });
    } finally {
      await page.close();
    }
  }
});
