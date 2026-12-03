import { expect, test, type Locator } from "@playwright/test";

async function loadedImage(image: Locator) {
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.complete && element.naturalWidth > 0)).toBe(true);
}

test("closing the fence loads a real Pele image while the message streams, with source/copy/viewer controls", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  const requests: string[] = [];
  page.on("request", (request) => requests.push(request.url()));
  await page.goto("/browser/fixture.html?case=diagrams&stream");
  await expect(page.getByText("开始：接收用户请求", { exact: false })).toBeVisible();
  expect(requests.some((url) => /pele\.worker|node_modules\/pele\//.test(url))).toBe(false);
  await page.getByRole("button", { name: "Close fence" }).click();
  const block = page.getByTestId("mermaid-block");
  const image = block.locator("img");
  await loadedImage(image);
  expect(requests.some((url) => url.includes("pele.worker"))).toBe(true);
  const content = await image.evaluate(async (element: HTMLImageElement) => fetch(element.src).then((response) => response.text()));
  expect(content).toContain("<path");
  expect(content).toContain("接收用户请求");
  const copyButton = block.getByRole("button", { name: "Copy source" });
  await copyButton.hover();
  await expect(page.getByRole("tooltip", { name: "Copy source", exact: true })).toBeVisible();
  await copyButton.click();
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain("flowchart LR");
  await block.getByRole("button", { name: "Source", exact: true }).click();
  await expect(block.locator("pre")).toContainText("检查权限");
  await block.getByRole("button", { name: "Diagram", exact: true }).click();
  await loadedImage(image);
  const opener = block.getByRole("button", { name: "Enlarge diagram" });
  await opener.hover();
  await expect(page.getByRole("tooltip", { name: "Enlarge diagram", exact: true })).toBeVisible();
  await page.mouse.move(0, 0, { steps: 10 });
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await opener.focus();
  await expect(page.getByRole("tooltip", { name: "Enlarge diagram", exact: true })).toBeVisible();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog");
  await expect(dialog).toBeVisible();
  for (let step = 0; step < 3; step++) await dialog.getByRole("button", { name: "Zoom in" }).click();
  await expect(dialog.getByRole("button", { name: "Fit image" })).toHaveText("338%");
  // CDP screenshots can hide fit-size raster caching, so check the compositor hint.
  await expect(dialog.locator("img")).toHaveCSS("will-change", "auto");
  const viewport = dialog.getByTestId("image-viewport");
  await viewport.focus();
  await page.keyboard.press("0");
  await expect(dialog.getByRole("button", { name: "Fit image" })).toHaveText("100%");
  await page.keyboard.press("Escape");
  await expect(dialog).not.toBeVisible();
  await expect(opener).toBeFocused();
  await page.screenshot({ path: test.info().outputPath("flowchart-light.png"), fullPage: true });
});

test("flowchart, sequence and state images remain readable across theme and narrow-width changes", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1400 });
  await page.goto("/browser/fixture.html?case=diagrams&multiple");
  const blocks = page.getByTestId("mermaid-block");
  const images = blocks.locator("img");
  await expect(images).toHaveCount(3);
  for (const image of await images.all()) await loadedImage(image);
  const before = await images.evaluateAll((elements) => elements.map((element) => (element as HTMLImageElement).src));
  await page.getByRole("button", { name: "Toggle theme" }).click();
  await expect.poll(() => images.evaluateAll((elements) => elements.map((element) => (element as HTMLImageElement).src))).not.toEqual(before);
  await page.screenshot({ path: test.info().outputPath("multiple-dark-desktop.png"), fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  for (const block of await blocks.all()) { await block.scrollIntoViewIfNeeded(); await loadedImage(block.locator("img")); }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: test.info().outputPath("multiple-dark-mobile.png"), fullPage: true });
});

test("twelve visible small diagrams render together and recolor without exhausting the shared budget", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 2300 });
  await page.goto("/browser/fixture.html?case=diagrams&many");
  const blocks = page.getByTestId("mermaid-block");
  const images = blocks.locator("img");
  await expect(blocks).toHaveCount(12);
  await expect(images).toHaveCount(12);
  for (const image of await images.all()) await loadedImage(image);
  await expect(blocks.last()).toBeInViewport();
  const before = await images.evaluateAll((elements) => elements.map((element) => (element as HTMLImageElement).src));
  await page.getByRole("button", { name: "Toggle theme" }).click();
  await expect.poll(() => images.evaluateAll((elements, previous) => elements.length === previous.length
    && elements.every((element, index) => {
      const image = element as HTMLImageElement;
      return image.src !== previous[index] && image.complete && image.naturalWidth > 0;
    }), before)).toBe(true);
  await expect(blocks.getByRole("status")).toHaveCount(0);
  await page.screenshot({ path: test.info().outputPath("twelve-diagrams-dark.png"), fullPage: true });
  await blocks.first().getByRole("button", { name: "Source", exact: true }).click();
  await expect(images).toHaveCount(11);
  await blocks.first().getByRole("button", { name: "Diagram", exact: true }).click();
  await expect(images).toHaveCount(12);
  await loadedImage(blocks.first().locator("img"));
});

test("syntax and source limits stay local; replacing source and switching conversations discards old images", async ({ page }) => {
  await page.goto("/browser/fixture.html?case=diagrams&type=invalid&edit");
  const block = page.getByTestId("mermaid-block");
  await expect(block.getByRole("status")).toContainText("syntax");
  await expect(block.locator("pre")).toContainText("A[Unclosed");
  await page.getByRole("textbox", { name: "Diagram source" }).fill(`flowchart LR\n${" ".repeat(50_001)}`);
  await expect(block.getByRole("status")).toContainText("limit");
  await page.getByRole("textbox", { name: "Diagram source" }).fill("flowchart LR\nA[First] --> B[Result]");
  await loadedImage(block.locator("img"));
  await block.getByRole("button", { name: "Enlarge diagram" }).click();
  await page.getByRole("dialog").press("Escape");
  await page.getByRole("button", { name: "Switch conversation" }).click();
  await loadedImage(block.locator("img"));
  const svg = await block.locator("img").evaluate(async (element: HTMLImageElement) => fetch(element.src).then((response) => response.text()));
  expect(svg).toContain("处理中");
  expect(svg).not.toContain("First");
});

test("author directives, links, HTML and external images cannot execute or fetch resources", async ({ page }) => {
  const external: string[] = [];
  const dialogs: string[] = [];
  page.on("request", (request) => { if (/^https?:/.test(request.url()) && !request.url().startsWith("http://127.0.0.1:")) external.push(request.url()); });
  page.on("dialog", (dialog) => { dialogs.push(dialog.message()); void dialog.dismiss(); });
  await page.goto("/browser/fixture.html?case=diagrams&edit");
  const source = [
    '%%{init: {"securityLevel":"loose","themeVariables":{"fontFamily":"evil"}}}%%',
    'flowchart LR',
    'A["<img src=https://example.invalid/spy onerror=alert(1)>"] --> B["<script>alert(2)</script>"]',
    'click A "https://example.invalid/click"',
  ].join("\n");
  await page.getByRole("textbox", { name: "Diagram source" }).fill(source);
  const block = page.getByTestId("mermaid-block");
  await expect.poll(() => block.evaluate((element) => {
    const image = element.querySelector("img");
    if (image) return image.complete && image.naturalWidth > 0;
    const status = element.querySelector('[role="status"]');
    return !!status && !status.textContent?.includes("Preparing");
  })).toBe(true);
  expect(external).toEqual([]);
  expect(dialogs).toEqual([]);
  expect(page.url()).toContain("case=diagrams");
  if (await block.locator("img").count()) {
    const svg = await block.locator("img").evaluate(async (element: HTMLImageElement) => fetch(element.src).then((response) => response.text()));
    expect(svg).not.toMatch(/<(?:script|image|foreignObject|a)\b/i);
  }
});

test("the retry icon beside Copy explains the load failure and retries in place", async ({ page }) => {
  const renderer = "**/MermaidBlock.tsx*";
  await page.route(renderer, (route) => route.abort());
  await page.goto("/browser/fixture.html?case=diagrams");
  const retry = page.getByRole("button", { name: "Couldn't load the diagram renderer. Try again." });
  await expect(retry).toBeVisible();
  const copy = page.getByRole("button", { name: "Copy code" });
  const retryBox = (await retry.boundingBox())!;
  const copyBox = (await copy.boundingBox())!;
  expect(retryBox.y).toBe(copyBox.y);
  const gap = copyBox.x - (retryBox.x + retryBox.width);
  expect(gap).toBeGreaterThanOrEqual(0);
  expect(gap).toBeLessThanOrEqual(8);
  await retry.hover();
  await expect(page.getByRole("tooltip", { name: "Couldn't load the diagram renderer. Try again." })).toBeVisible();
  await expect(page.getByText("开始：接收用户请求", { exact: false })).toBeVisible();
  await page.unroute(renderer);
  await retry.click();
  await loadedImage(page.getByTestId("mermaid-block").locator("img"));
});

test("a real blocked Worker hits its deadline while sibling diagrams finish", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1400 });
  let held = false;
  await page.route("**/pele.worker.ts?*", async (route) => {
    if (held) { await route.continue(); return; }
    held = true;
    await route.fulfill({ contentType: "application/javascript", body: `
      self.onmessage = () => {
        postMessage({ kind: "started" });
        console.debug("blocking diagram worker");
        while (true) {}
      };` });
  });
  // The render deadline starts at the worker's handshake, not at page load.
  await Promise.all([
    page.waitForEvent("console", (message) => message.text() === "blocking diagram worker"),
    page.goto("/browser/fixture.html?case=diagrams&multiple"),
  ]);
  const blocks = page.getByTestId("mermaid-block");
  await expect(page.getByText("The diagram took too long", { exact: false })).toBeVisible();
  await expect(blocks.locator("img")).toHaveCount(2);
  for (const image of await blocks.locator("img").all()) await loadedImage(image);
  await page.getByRole("button", { name: "Retry", exact: true }).click();
  await expect(blocks.locator("img")).toHaveCount(3);
  for (const image of await blocks.locator("img").all()) await loadedImage(image);
});
async function expectOpaque(surface: Locator) {
  // A change of wallpaper must not change the pixels at the reading surface.
  const box = (await surface.boundingBox())!;
  const clip = { x: Math.ceil(box.x + 16), y: Math.ceil(box.y + 16), width: 24, height: 24 };
  const sample = (color: string) => surface.page().screenshot({ clip, animations: "disabled",
    style: `html[data-custom-background] { --custom-background-image: linear-gradient(${color}, ${color}) !important; }` });
  expect((await sample("red")).equals(await sample("blue")), "wallpaper bled through the diagram canvas").toBe(true);
}

test("a long Chinese sequence opens as a centered overview and can be read at original size", async ({ page }) => {
  await page.setViewportSize({ width: 1080, height: 800 });
  await page.goto("/browser/fixture.html?case=diagrams&reading");
  const block = page.getByTestId("mermaid-block");
  await loadedImage(block.locator("img"));
  await expectOpaque(block.locator("img"));
  await block.getByRole("button", { name: "Enlarge diagram" }).click();
  const dialog = page.getByRole("dialog");
  const viewport = dialog.getByTestId("image-viewport");
  const image = viewport.locator("img");
  await loadedImage(image);
  const camera = () => viewport.evaluate((element) => {
    const img = element.querySelector("img")!;
    const r = img.getBoundingClientRect();
    const frame = element.getBoundingClientRect();
    return { top: r.top - frame.top, left: r.left - frame.left, scale: r.width / img.naturalWidth,
      bottom: r.bottom - frame.bottom, right: r.right - frame.right };
  });
  const original = async () => {
    // The dialog scales in; measure the reading camera after the entrance transition.
    await expect.poll(async () => (await camera()).scale).toBeCloseTo(1, 2);
    const view = await camera();
    expect(Math.abs(view.top)).toBeLessThan(1);
    expect(view.bottom).toBeGreaterThan(100);
  };
  const expectOverview = async () => {
    await expect.poll(async () => {
      const { top, left, bottom, right, scale } = await camera();
      return scale < 1 && top >= -1 && left >= -1 && Math.abs(top + bottom) < 1 && Math.abs(left + right) < 1;
    }).toBe(true);
  };
  await expectOverview();
  await expectOpaque(viewport);
  await dialog.getByRole("button", { name: "Original size" }).click();
  await original();
  await viewport.hover();
  await page.mouse.wheel(0, 220);
  await expect.poll(async () => (await camera()).top).toBeLessThan(-100);

  const fit = dialog.getByRole("button", { name: "Fit image" });
  await dialog.getByRole("button", { name: "Zoom in" }).click();
  await expect(fit).toHaveText("150%");
  const reading = await camera();
  const src = await image.getAttribute("src");
  await page.emulateMedia({ colorScheme: "dark" });
  await expect(image).not.toHaveAttribute("src", src!);
  await loadedImage(image);
  expect(await camera()).toEqual(reading);

  await page.setViewportSize({ width: 390, height: 844 });
  await fit.click();
  await expectOverview();
  const fitted = await camera();
  await expect(fit).toHaveText(`${Math.round(fitted.scale * 100)}%`);
  await dialog.getByRole("button", { name: "Original size" }).click();
  await expect(fit).toHaveText("100%");
  await original();
  expect(Math.abs((await camera()).left)).toBeLessThan(1);
  await viewport.hover();
  await page.mouse.wheel(2000, 2000);
  await expect.poll(async () => {
    const { bottom, right } = await camera();
    return Math.max(Math.abs(bottom), Math.abs(right));
  }).toBeLessThan(1);
  await dialog.press("Escape");
  await loadedImage(block.locator("img"));
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test("published Pele renders Chinese wrapping and mixed measured styles across widths and themes", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 1000 });
  await page.goto("/browser/fixture.html?case=diagrams&edit");
  const chinese = "接收用户请求并检查工作区权限保留中文长标签以及多语言自动换行";
  const source = `%%{init: {"flowchart":{"wrappingWidth":140}}}%%\nflowchart TD\nsubgraph 审核流程[中文子图：权限审核与结果交付]\nA["${chinese}"] --> B["H<sub>2</sub>O x<sup>2</sup> <u>下划线</u> <b><i><code>List<T></code></i></b> <kbd>键</kbd> <samp>输出</samp> <tt>类型</tt> emoji ✅"]\nend\nclassDef measured font-size:18px,font-weight:bold,font-style:italic\nclass B measured`;
  await page.getByRole("textbox", { name: "Diagram source" }).fill(source);
  const image = page.getByTestId("mermaid-block").locator("img");
  await loadedImage(image);
  for (const width of [1280, 390]) {
    if (width === 390) {
      const previous = await image.getAttribute("src");
      await page.setViewportSize({ width, height: 844 });
      await expect(image).not.toHaveAttribute("src", previous!);
    }
    for (const theme of ["light", "dark"]) {
      if (await page.evaluate(() => document.documentElement.classList.contains("dark")) !== (theme === "dark")) {
        await expect(page.locator("html")).not.toHaveAttribute("data-theme-transition");
        const previous = await image.getAttribute("src");
        await page.getByRole("button", { name: "Toggle theme" }).click();
        await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains("dark"))).toBe(theme === "dark");
        await expect(image).not.toHaveAttribute("src", previous!);
      }
      await image.scrollIntoViewIfNeeded();
      await loadedImage(image);
      const rendered = await image.evaluate(async (element: HTMLImageElement) => {
        const svg = await fetch(element.src).then((response) => response.text());
        const document = new DOMParser().parseFromString(svg, "image/svg+xml");
        const lines = Array.from(document.querySelector('g[data-id="A"] text')!.querySelectorAll("tspan"), (span) => span.textContent);
        return { svg, lines };
      });
      expect(rendered.svg).toContain("中文子图");
      expect(rendered.svg).toContain("✅");
      expect(rendered.svg).toContain('font-weight="var(--_w)"');
      expect(rendered.svg).toContain('baseline-shift="sub" font-size="smaller"');
      expect(rendered.svg).toContain('baseline-shift="super" font-size="smaller"');
      expect(rendered.svg).toContain('text-decoration="underline"');
      expect(rendered.svg).toContain('font-family="var(--_fm)"');
      expect(rendered.svg).toContain("List&lt;T&gt;");
      expect(rendered.lines.length).toBeGreaterThan(1);
      expect(rendered.lines.join("")).toBe(chinese);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: test.info().outputPath(`chinese-mixed-${theme}-${width}.png`), fullPage: true });
    }
  }
});
