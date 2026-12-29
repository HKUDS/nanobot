import { expect, test, type Page } from "@playwright/test";

const wheelPath = "/browser/fixture.html?case=activity-wheel";
const trajectoryUrl = "/browser/fixture.html?case=trajectory-growth";
const tile = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#171717"/><circle cx="16" cy="16" r="10" fill="white"/></svg>';
const mark = '<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><circle cx="16" cy="16" r="12" fill="#E87D0D"/></svg>';

async function stubFavicon(page: Page) {
  await page.route(/https:\/\/favicon\.im\//, (route) => route.fulfill({
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16" rx="3" fill="#17624c"/></svg>',
  }));
}

test("activity wheel, logos, trajectory growth, and exec session behaviors", async ({ context }) => {
  test.setTimeout(120_000);
  // 1. Collapsed activity wheel rolls with its icon and burst lands on latest
  {
    const page = await context.newPage();
    try {
      await stubFavicon(page);
      await page.goto(wheelPath);
      await page.getByRole("main").waitFor();
      const toggle = page.locator("button[data-thread-disclosure]");
      const wheel = page.getByTestId("latest-activity-wheel");
      const next = page.getByRole("button", { name: "下一条" });
      await expect(toggle).toHaveAccessibleName(/^读取中/);
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(page.getByTestId("agent-activity-content")).toHaveCount(0);
      await expect(wheel).toContainText("brief.md");
      const headerBox = (await toggle.boundingBox())!;
      const wheelBox = (await wheel.boundingBox())!;
      expect(wheelBox.x).toBeGreaterThan(headerBox.x + headerBox.width);
      expect(wheelBox.y + wheelBox.height / 2).toBeCloseTo(headerBox.y + headerBox.height / 2, 0);
      const line = (await wheel.getByTestId("activity-line").boundingBox())!;
      const label = (await toggle.locator("[data-sheen-text]").boundingBox())!;
      expect(Math.abs(line.y + line.height / 2 - (label.y + label.height / 2))).toBeLessThan(0.2);
      const height = (await toggle.boundingBox())!.height;

      await next.click();
      await expect(wheel).toContainText("读取");
      await expect(wheel.getByTestId("activity-step")).toHaveCount(1);

      await next.click();
      await expect(wheel).toContainText("夜间列车旅行指南");
      const motion = await wheel.evaluate(async (element) => {
        const button = [...document.querySelectorAll("button")].find((item) => item.textContent === "下一条")!;
        button.click();
        const end = performance.now() + 1000;
        do {
          await new Promise(requestAnimationFrame);
          const rows = element.querySelectorAll<HTMLElement>('[data-testid="activity-step"]');
          const incoming = rows[1];
          if (!incoming?.querySelector("img")) continue;
          const top = incoming.parentElement!.getBoundingClientRect().top - element.getBoundingClientRect().top;
          if (top > 1 && top < element.clientHeight) {
            return {
              gap: top + element.getBoundingClientRect().top - rows[0].parentElement!.getBoundingClientRect().top,
              height: element.clientHeight,
            };
          }
        } while (performance.now() < end);
        return null;
      });
      expect(motion).not.toBeNull();
      expect(motion!.gap).toBeCloseTo(motion!.height, 0);
      await expect(wheel.getByTestId("activity-step")).toHaveCount(1);
      await expect(wheel).toContainText("Planning an overnight rail trip");
      await expect(wheel.locator("img")).toHaveJSProperty("complete", true);
      expect((await toggle.boundingBox())!.height).toBe(height);

      await page.getByRole("button", { name: "快速播放" }).click();
      await expect(wheel).toContainText("A better way to travel overnight", { timeout: 2200 });
      await expect(wheel.getByTestId("activity-step")).toHaveCount(1, { timeout: 800 });
      await toggle.focus();
      await toggle.press("Enter");
      await expect(toggle).toHaveAttribute("aria-expanded", "true");
      await expect(wheel).toHaveCount(0);
      await expect(toggle).toBeFocused();
      await expect(page.getByRole("link", { name: /Night train routes across Europe/ })).toBeVisible();
      await expect(page.getByRole("link", { name: /A better way to travel overnight/ })).toBeVisible();
      await toggle.press("Enter");
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(wheel).toContainText("A better way to travel overnight");
    } finally {
      await page.close();
    }
  }

  // 2. Narrow preview is a single tappable row and honors reduced motion
  {
    const page = await context.newPage();
    try {
      await stubFavicon(page);
      await page.setViewportSize({ width: 360, height: 740 });
      await page.goto(wheelPath);
      await page.getByRole("main").waitFor();
      const wheel = page.getByTestId("latest-activity-wheel");
      await expect(wheel).toContainText("brief.md");
      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.getByRole("button", { name: "切换主题" }).click();
      const toggle = page.locator("button[data-thread-disclosure]");
      await expect(toggle).toHaveAccessibleName("读取中");
      await expect(toggle).toHaveAttribute("aria-expanded", "false");
      await expect(toggle).toHaveText("");
      const next = page.getByRole("button", { name: "下一条" });
      await next.click({ clickCount: 2 });
      await expect(wheel).toContainText("夜间列车旅行指南");
      const maxTravel = await next.evaluate(async (button) => {
        (button as HTMLButtonElement).click();
        let travel = 0;
        for (let frame = 0; frame < 6; frame += 1) {
          await new Promise(requestAnimationFrame);
          const strip = document.querySelector('[data-testid="latest-activity-wheel"]')!;
          const rows = strip.querySelectorAll('[data-testid="activity-step"]');
          const row = rows[rows.length - 1]?.parentElement;
          if (row) travel = Math.max(travel, Math.abs(row.getBoundingClientRect().top - strip.getBoundingClientRect().top));
        }
        return travel;
      });
      expect(maxTravel).toBeLessThan(1);
      await expect(wheel).toContainText("Planning an overnight rail trip");
      await expect(wheel.getByTestId("activity-step")).toHaveCount(1);
      expect(await wheel.evaluate((element) => {
        const row = element.firstElementChild!;
        return Math.abs(row.getBoundingClientRect().top - element.getBoundingClientRect().top);
      })).toBeLessThan(1);
      const header = (await toggle.boundingBox())!;
      const row = (await wheel.boundingBox())!;
      expect(row.y + row.height / 2).toBeCloseTo(header.y + header.height / 2, 0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(360);

      await toggle.click({ position: { x: row.x - header.x + 48, y: header.height / 2 } });
      const expanded = page.getByRole("button", { name: "搜索网页, 收起过程", exact: true });
      await expect(expanded).toHaveAttribute("aria-expanded", "true");
      await expect(expanded).toHaveText("搜索网页");
      await expect(page.getByRole("link", { name: /Planning an overnight rail trip/ })).toBeVisible();
    } finally {
      await page.close();
    }
  }

  // 3. Activity disclosure stays anchored through resize and expansion
  {
    const page = await context.newPage();
    try {
      await stubFavicon(page);
      await page.goto(wheelPath);
      await page.getByRole("main").waitFor();
      for (const width of [960, 360]) {
        await page.setViewportSize({ width, height: 740 });
        await expect(page.locator("[data-message-mobile-actions]")).toBeVisible();
        const mobile = width < 640;
        const toggle = page.getByRole("button", { name: mobile ? /^读取中/ : /^读取中 \d/ });
        const anchor = toggle.locator(mobile ? 'svg[data-icon="trajectory-mini-graph"]' : "[data-sheen-text]");
        const labelPosition = async () => (await anchor.boundingBox())!;
        const collapsed = await labelPosition();
        await toggle.click();
        await expect(toggle).toHaveAttribute("aria-expanded", "true");
        const expanded = await labelPosition();
        expect(Math.abs(expanded.x - collapsed.x)).toBeLessThan(0.2);
        expect(Math.abs(expanded.y - collapsed.y)).toBeLessThan(0.2);
        expect(Math.abs(expanded.width - collapsed.width)).toBeLessThan(0.2);
        await toggle.click();
        await expect(toggle).toHaveAttribute("aria-expanded", "false");
        const collapsedAgain = await labelPosition();
        expect(Math.abs(collapsedAgain.x - collapsed.x)).toBeLessThan(0.2);
        expect(Math.abs(collapsedAgain.y - collapsed.y)).toBeLessThan(0.2);
      }
    } finally {
      await page.close();
    }
  }

  // 4. Activity logos fit directly to marker across widths & themes + fallback logos
  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => {
        if (!sessionStorage.getItem("__logosSeed")) {
          sessionStorage.setItem("__logosSeed", "1");
          localStorage.clear();
          localStorage.setItem("nanobot.locale", "en");
        }
      });
      await page.route("https://activity.example/mark.svg", route => route.fulfill({ contentType: "image/svg+xml", body: tile }));
      await page.route("https://cdn.simpleicons.org/blender", route => route.fulfill({ contentType: "image/svg+xml", body: mark }));
      await page.route("**/api/**", route => route.fulfill({ json: {} }));
      await page.setViewportSize({ width: 1280, height: 700 });
      await page.goto("/browser/fixture.html?case=activity-logos");
      for (const [width, themes] of [[1280, [false, true]], [360, [true, false]]] as const) {
        await page.setViewportSize({ width, height: 700 });
        for (const dark of themes) {
          if (await page.evaluate(() => document.documentElement.classList.contains("dark")) !== dark) {
            await page.getByRole("button", { name: "Toggle theme" }).click();
            await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains("dark"))).toBe(dark);
          }
          const preview = page.getByTestId("latest-activity-wheel");
          const action = preview.getByText("Get workspace", { exact: true });
          await expect(action).toBeVisible();
          const source = preview.getByText("Linear", { exact: true });
          if (width === 360) {
            await expect(source).toBeVisible();
            const gap = await source.evaluate(node =>
              node.getBoundingClientRect().left - node.previousElementSibling!.getBoundingClientRect().right);
            expect(gap).toBeCloseTo(8, 0);
          } else {
            const header = page.getByRole("button", { name: /^Calling Linear/ });
            const baseline = (node: Element) => {
              const probe = document.createElement("span");
              probe.style.display = "inline-block";
              node.appendChild(probe);
              const y = probe.getBoundingClientRect().y;
              probe.remove();
              return y;
            };
            const titleY = await header.locator("[data-sheen-text]").evaluate(baseline);
            expect(await action.evaluate(baseline)).toBeCloseTo(titleY, 0);
            await expect(source).toHaveCount(0);
          }
          for (const phase of ["end", "start", "error"]) {
            const section = page.getByRole("region", { name: phase, exact: true });
            const positions: number[] = [];
            for (const id of ["activity-mcp-logo-linear", "activity-cli-logo-blender"]) {
              const logo = section.getByTestId(id);
              const image = logo.locator("img");
              await expect(image).toBeVisible();
              await expect.poll(() => image.evaluate(node => (node as HTMLImageElement).naturalWidth)).toBe(32);
              await logo.evaluate(async (node) => {
                const row = node.closest(".trajectory-row-enter");
                if (row) await Promise.all(row.getAnimations().map((animation) => animation.finished));
              });
              const imageBox = (await image.boundingBox())!;
              const frame = (await logo.boundingBox())!;
              const markerBox = (await logo.locator("xpath=ancestor::*[@data-activity-marker]").boundingBox())!;
              expect(frame.width).toBe(16);
              expect(frame.height).toBe(16);
              expect(imageBox).toEqual(frame);
              expect(Math.abs((frame.y + frame.height / 2) - (markerBox.y + markerBox.height / 2))).toBeLessThan(0.2);
              await expect(logo).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
              await expect(logo).toHaveCSS("border-top-width", "0px");
              await expect(logo).toHaveCSS("box-shadow", "none");
              if (id === "activity-cli-logo-blender") {
                await expect(logo).toHaveCSS("animation-name", phase === "start" ? "pulse" : "none");
                expect(await logo.evaluate(node => parseFloat(getComputedStyle(node).borderRadius))).toBeGreaterThan(0);
              }
              positions.push(frame.x);
            }
            expect(positions[0]).toBe(positions[1]);
          }
          await expect(page.getByRole("region", { name: "end", exact: true })).toContainText("Blender");
          await expect(page.getByRole("region", { name: "start", exact: true })).toContainText("Running Blender");
          await expect(page.getByRole("region", { name: "error", exact: true })).toContainText("Blender failed");
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
        }
      }

      await page.route("https://activity.example/missing.svg", route => route.fulfill({ status: 404, body: "" }));
      await page.setViewportSize({ width: 1280, height: 700 });
      await page.goto("/browser/fixture.html?case=activity-logos&fallback");
      for (const dark of [false, true]) {
        if (dark) await page.getByRole("button", { name: "Toggle theme" }).click();
        for (const phase of ["end", "start", "error"]) {
          const section = page.getByRole("region", { name: phase, exact: true });
          const mcp = section.getByTestId("activity-mcp-logo-linear");
          await expect(mcp.locator('svg[data-product-icon="mcp"]')).toBeVisible();
          await expect(mcp).toHaveCSS("width", "16px");
          await expect(mcp).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
          const cli = section.getByTestId("activity-cli-logo-blender");
          await expect(cli).toHaveText("B");
          await expect(cli).toHaveCSS("width", "16px");
          await expect(cli).toHaveCSS("color", "rgb(255, 255, 255)");
          expect(await cli.evaluate(node => getComputedStyle(node).backgroundColor)).not.toBe("rgba(0, 0, 0, 0)");
        }
      }
    } finally {
      await page.close();
    }
  }

  // 5. Trajectory growth: progressive trunk/forks/merges + reduced-motion settled strokes
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 680, height: 580 });
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.goto(trajectoryUrl);

      const stage = page.getByTestId("trajectory-capture-stage");
      const next = page.getByRole("button", { name: "Next", exact: true });
      const svg = stage.getByTestId("trajectory-graph-svg");
      const settled = (selector: string) =>
        svg.locator(selector).evaluateAll((els) => els.every((el) => el.getAnimations().length === 0));

      await expect(svg).toBeVisible();
      await expect.poll(() => settled('[data-trajectory-stroke="trunk"]')).toBe(true);

      const trunkGrowth = await page.evaluate(async () => {
        const btn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Next") as HTMLButtonElement;
        const beforeLen = (document.querySelector('[data-trajectory-stroke="trunk"]') as SVGPathElement).getTotalLength();
        btn.click();
        await new Promise(requestAnimationFrame);
        const trunk = document.querySelector('[data-trajectory-stroke="trunk"]') as SVGPathElement;
        return {
          beforeLen,
          afterLen: trunk.getTotalLength(),
          offset: parseFloat(getComputedStyle(trunk).strokeDashoffset || "0"),
          animCount: trunk.getAnimations().length,
        };
      });
      expect(trunkGrowth.afterLen).toBeGreaterThan(trunkGrowth.beforeLen);
      expect(trunkGrowth.animCount).toBeGreaterThan(0);
      expect(trunkGrowth.offset).toBeGreaterThan(0);
      expect(trunkGrowth.offset).toBeLessThan(trunkGrowth.afterLen);
      await expect.poll(() => settled('[data-trajectory-stroke="trunk"]')).toBe(true);

      await next.click();
      await expect.poll(() => settled('[data-trajectory-stroke="trunk"]')).toBe(true);
      await next.click();
      await expect(svg.locator('[data-trajectory-stroke="parallel"]')).toHaveCount(2);
      await expect.poll(() => settled('[data-trajectory-stroke="parallel"]')).toBe(true);

      const outerMerge = await page.evaluate(async () => {
        const btn = [...document.querySelectorAll("button")].find((b) => b.textContent?.trim() === "Next") as HTMLButtonElement;
        const outer = document.querySelectorAll<SVGPathElement>('[data-trajectory-stroke="parallel"]')[1];
        const forkLen = outer.getTotalLength();
        btn.click();
        await new Promise(requestAnimationFrame);
        return {
          forkLen,
          mergedLen: outer.getTotalLength(),
          offset: parseFloat(getComputedStyle(outer).strokeDashoffset || "0"),
          animCount: outer.getAnimations().length,
        };
      });
      expect(outerMerge.mergedLen).toBeGreaterThan(outerMerge.forkLen);
      expect(outerMerge.animCount).toBeGreaterThan(0);
      expect(outerMerge.offset).toBeGreaterThan(0);
      expect(outerMerge.offset).toBeLessThan(outerMerge.mergedLen - outerMerge.forkLen * 0.5);

      await page.getByRole("button", { name: "Final", exact: true }).click();
      await expect.poll(() => settled("[data-trajectory-stroke]")).toBe(true);
      const heightBefore = Number(await svg.getAttribute("height"));
      await stage.locator("[data-trajectory-command]").filter({ hasText: "bun run typecheck" }).first().click();
      await expect(stage.getByTestId("trajectory-terminal-drawer")).toBeVisible();
      await expect.poll(async () => Number(await svg.getAttribute("height"))).toBeGreaterThan(heightBefore + 20);
      expect(await settled("[data-trajectory-stroke]")).toBe(true);

      await page.emulateMedia({ reducedMotion: "reduce" });
      await page.goto(trajectoryUrl);
      await expect(svg).toBeVisible();
      await page.getByRole("button", { name: "Next", exact: true }).click({ clickCount: 3 });
      await expect(page.getByTestId("growth-stage-label")).toHaveText("stage 3/14");
      const animCounts = await svg.locator("[data-trajectory-stroke]").evaluateAll((els) => els.map((el) => el.getAnimations().length));
      expect(animCounts.length).toBeGreaterThan(1);
      expect(animCounts.every((count) => count === 0)).toBe(true);

      await page.goto(`${trajectoryUrl}&stage=1&tasks`);
      const tasks = stage.getByTestId("trajectory-subagent-row");
      await expect(tasks).toHaveCount(10);
      await expect(svg.locator('[data-trajectory-stroke="async"]')).toHaveCount(10);
      await expect.poll(async () => (await svg.boundingBox())?.width).toBeLessThanOrEqual(96);
      await page.setViewportSize({ width: 390, height: 844 });
      await expect(svg).toHaveCSS("width", "60px");
      await expect(tasks.last()).toContainText("Review section 10");
      await expect(stage.locator(".trajectory-rows-column")).toHaveCSS("padding-inline-start", "66px");
      const forks = svg.locator('g:has(> [data-trajectory-stroke="async"])');
      await tasks.last().hover();
      await expect(forks.first()).not.toHaveCSS("opacity", "1");
      await expect(forks.last()).toHaveCSS("opacity", "1");
      await page.mouse.move(0, 0);
      await expect(forks.first()).toHaveCSS("opacity", "1");
      await page.setViewportSize({ width: 680, height: 580 });
      await expect.poll(async () => (await svg.boundingBox())?.width).toBeGreaterThan(60);
    } finally {
      await page.close();
    }
  }

  // 6. Exec session command activity and long check histories at 1280px and 360px
  for (const width of [1280, 360]) {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width, height: 720 });
      await page.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
      await page.goto("/browser/fixture.html?case=exec-session");
      const activity = page.getByRole("region", { name: "Command activity" });
      await expect(activity).toContainText("$ curl -u •••• https://example.invalid");
      await page.getByRole("button", { name: "running", exact: true }).click();
      await expect(activity).toContainText("$ curl -u •••• https://example.invalid");
      await page.getByRole("button", { name: "input", exact: true }).click();
      await expect(activity).toContainText("Sent input curl -u •••• https://example.invalid");
      await page.getByRole("button", { name: "failed", exact: true }).click();
      await expect(activity).toContainText("$ curl -u •••• https://example.invalid exit 7");
      await page.getByRole("button", { name: "many", exact: true }).click();
      await expect(activity.getByTestId("latest-activity-wheel")).toContainText("$ curl -u •••• https://example.invalid");
      await activity.getByRole("button", { name: /^Running command/ }).click();
      const content = activity.getByTestId("agent-activity-content");
      const scrollport = activity.locator(".trajectory-scrollport").first();
      const disclosure = activity.getByRole("button", { name: "Show 24 earlier checks" });
      await expect(content.getByTestId("activity-line")).toHaveCount(1);
      const initialScrollHeight = await scrollport.evaluate((el) => el.scrollHeight);
      await disclosure.click();
      await expect(content.getByTestId("activity-line")).toHaveCount(25);
      await expect.poll(() => scrollport.evaluate((el) => el.scrollHeight)).toBeGreaterThan(initialScrollHeight + 200);
      await activity.getByRole("button", { name: "Hide 24 earlier checks" }).click();
      await expect(content.getByTestId("activity-line")).toHaveCount(1);
      await expect.poll(() => scrollport.evaluate((el) => {
        const svgHeight = Number(el.querySelector('[data-testid="trajectory-graph-svg"]')?.getAttribute("height") ?? 0);
        const rowsHeight = (el.querySelector(".trajectory-rows-column") as HTMLElement | null)?.offsetHeight ?? 0;
        return {
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
          svgMatchesRows: svgHeight > 0 && svgHeight === rowsHeight,
        };
      })).toEqual({
        scrollHeight: initialScrollHeight,
        clientHeight: initialScrollHeight,
        svgMatchesRows: true,
      });
      await expect(activity).not.toContainText("012345abcdef");
      await expect(activity).not.toContainText("private-stdin");
      await expect(activity).not.toContainText("secret-value");
      expect(await activity.innerHTML()).not.toContain("secret-value");
      expect(await activity.innerHTML()).not.toContain("012345abcdef");
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
    } finally {
      await page.close();
    }
  }

  // 7. Elapsed label keeps a compact gap before the collapsed activity (last: installs fake clock on context)
  {
    const page = await context.newPage();
    try {
      await stubFavicon(page);
      await page.setViewportSize({ width: 960, height: 740 });
      const start = new Date("2026-01-01T00:00:00Z");
      await page.clock.install({ time: start });
      await page.clock.pauseAt(new Date(start.getTime() + 60_000));
      await page.goto(wheelPath);
      await page.getByRole("main").waitFor();
      const toggle = page.getByRole("button", { name: /^读取中/ });
      const wheel = page.getByTestId("latest-activity-wheel");
      await expect(wheel).toBeVisible();

      const sheen = toggle.locator("[data-sheen-text]");
      const labelWidth = (await sheen.boundingBox())!.width;
      let initialGap: number | undefined;
      let elapsed = 0;
      for (const [seconds, label] of [[1, "1s"], [9, "9s"], [10, "10s"], [20, "20s"], [59, "59s"], [60, "1m"], [61, "1m 1s"]] as const) {
        await page.clock.fastForward((seconds - elapsed) * 1000);
        elapsed = seconds;
        await expect(toggle).toHaveAccessibleName(`读取中 ${label}`);
        expect((await sheen.boundingBox())!.width, `sheen width at ${label}`).toBeCloseTo(labelWidth, 1);
        const wheelBox = (await wheel.boundingBox())!;
        const headerBox = (await toggle.boundingBox())!;
        const gap = wheelBox.x - (headerBox.x + headerBox.width);
        initialGap ??= gap;
        expect(Math.abs(gap - initialGap), `activity gap at ${label}`).toBeLessThan(0.2);
        expect(gap).toBeLessThanOrEqual(20);
      }
    } finally {
      await page.clock.resume().catch(() => {});
      await page.close();
    }
  }
});

test.describe("clock activity", () => {
  test.use({ timezoneId: "Asia/Shanghai" });

  test("renders custom clock icon, local time, wait states, and live header at 1280px and 360px", async ({ context }) => {
    for (const width of [1280, 360]) {
      const page = await context.newPage();
      try {
        await page.setViewportSize({ width, height: 720 });
        await page.goto("/browser/fixture.html?case=clock-activity&mode=timeline&theme=dark&lang=en");

        const region = page.getByRole("region", { name: "Clock activity" });
        const clockRows = region.locator('[data-testid="activity-line"]:has([data-icon="clock-activity"])');
        await expect(clockRows).toHaveCount(4);

        await expect(clockRows.nth(0)).toContainText("Checked time");
        await expect(clockRows.nth(0)).toContainText("17:52:12");
        await expect(clockRows.nth(0).locator('[data-icon="clock-activity"]')).toHaveAttribute("data-clock-mode", "read");

        await expect(clockRows.nth(1)).toContainText("Waited");
        await expect(clockRows.nth(1)).toContainText("30s");
        await expect(clockRows.nth(1)).not.toContainText("17:52:42");

        await expect(clockRows.nth(2)).toContainText("Wait interrupted");
        await expect(clockRows.nth(2)).toContainText("8s");
        await expect(clockRows.nth(2).locator('[data-icon="clock-activity"]')).toHaveAttribute("data-clock-state", "woken");

        await expect(clockRows.nth(3)).toContainText("Wait failed");
        await expect(clockRows.nth(3).locator('[data-icon="clock-activity"]')).toHaveAttribute("data-clock-state", "error");

        const alignment = await region.evaluate((el) => {
          const readLine = Array.from(el.querySelectorAll<HTMLElement>('[data-testid="activity-line"]'))
            .find((line) => line.textContent?.includes("Read"));
          const readLeft = readLine?.firstElementChild?.getBoundingClientRect().left ?? 0;
          const icons = Array.from(el.querySelectorAll<SVGSVGElement>('[data-icon="clock-activity"]'));
          return { readLeft, maxDrift: Math.max(...icons.map((svg) => Math.abs(svg.getBoundingClientRect().left - readLeft))) };
        });
        expect(alignment.readLeft).toBeGreaterThan(0);
        expect(alignment.maxDrift).toBeLessThanOrEqual(0.5);

        await page.getByRole("button", { name: "waiting-live", exact: true }).click();
        await expect(region.locator(".activity-shell-trigger")).toContainText("Waiting");
        await expect(clockRows.first()).toContainText("30s");
        await expect(clockRows.first()).toContainText("left");
        await expect(clockRows.first().locator('[data-icon="clock-activity"]')).toHaveAttribute("data-clock-state", "running");

        const wait = await clockRows.first().evaluate((row) => {
          const marker = row.querySelector("[data-activity-marker]")!;
          const baselines = Array.from(marker.nextElementSibling!.children, (part) => {
            const probe = document.createElement("span");
            probe.style.display = "inline-block";
            part.append(probe);
            const y = probe.getBoundingClientRect().top;
            probe.remove();
            return y;
          });
          const center = (el: Element) => {
            const { top, height } = el.getBoundingClientRect();
            return top + height / 2;
          };
          return {
            baselineDrift: Math.max(...baselines) - Math.min(...baselines),
            dialDrift: Math.abs(center(marker.querySelector("circle")!) - center(row)),
          };
        });
        expect(wait.baselineDrift).toBeLessThan(0.5);
        expect(wait.dialDrift).toBeLessThan(0.5);

        await page.getByRole("button", { name: "collapsed-wait", exact: true }).click();
        await expect(region.locator(".activity-shell-trigger")).toHaveAccessibleName(/^Waiting/);
        await expect(region.getByTestId("latest-activity-wheel")).toContainText("left");
        await expect(region.getByTestId("latest-activity-wheel")).not.toContainText("Waiting");

        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
      } finally {
        await page.close();
      }
    }
  });
});
