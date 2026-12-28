import { EOL } from "node:os";

import { expect, test, type Locator } from "@playwright/test";

async function expectMatchingInputLayers(input: Locator) {
  const metrics = await input.evaluate((node: HTMLTextAreaElement) => {
    const overlay = node.previousElementSibling as HTMLElement;
    const readStyle = (element: Element) => {
      const style = getComputedStyle(element);
      return {
        fontFamily: style.fontFamily, fontSize: style.fontSize, fontWeight: style.fontWeight,
        lineHeight: style.lineHeight, letterSpacing: style.letterSpacing,
        padding: style.padding, autospace: style.getPropertyValue("text-autospace"),
      };
    };
    const glyphs = (element: Element) => {
      const origin = element.getBoundingClientRect();
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      const result: number[][] = [];
      while (walker.nextNode()) {
        const text = walker.currentNode;
        for (let index = 0; index < (text.textContent?.length ?? 0); index++) {
          const range = document.createRange();
          range.setStart(text, index);
          range.setEnd(text, index + 1);
          const rect = range.getBoundingClientRect();
          result.push([rect.x - origin.x, rect.y - origin.y, rect.width, rect.height]);
        }
      }
      return result;
    };
    const plain = overlay.cloneNode(false) as HTMLElement;
    plain.style.visibility = "hidden";
    plain.textContent = overlay.textContent;
    overlay.parentElement!.append(plain);
    plain.scrollTop = overlay.scrollTop;
    try {
      return {
        inputStyle: readStyle(node), overlayStyle: readStyle(overlay),
        overlayText: overlay.textContent, value: node.value,
        decoratedGlyphs: glyphs(overlay), plainGlyphs: glyphs(plain),
      };
    } finally {
      plain.remove();
    }
  });
  expect(metrics.overlayStyle).toEqual(metrics.inputStyle);
  expect(metrics.overlayText).toBe(metrics.value);
  expect(metrics.decoratedGlyphs.length).toBe(metrics.plainGlyphs.length);
  for (let index = 0; index < metrics.plainGlyphs.length; index++) {
    for (let dimension = 0; dimension < 4; dimension++) {
      expect(Math.abs(metrics.decoratedGlyphs[index][dimension] - metrics.plainGlyphs[index][dimension])).toBeLessThanOrEqual(0.5);
    }
  }
}

async function minimumHandleContrast(handle: Locator): Promise<number> {
  return handle.evaluate(node => {
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d", { willReadFrequently: true })!;
    const pixel = (color: string) => {
      context.clearRect(0, 0, 1, 1);
      context.fillStyle = color;
      context.fillRect(0, 0, 1, 1);
      return [...context.getImageData(0, 0, 1, 1).data];
    };
    const layers: number[][] = [];
    for (let element = node.parentElement; element; element = element.parentElement) {
      layers.push(pixel(getComputedStyle(element).backgroundColor));
    }
    let background = [255, 255, 255];
    for (const [r, g, b, alpha] of layers.reverse()) {
      const opacity = alpha / 255;
      background = [r, g, b].map((channel, index) => channel * opacity + background[index] * (1 - opacity));
    }
    const luminance = (rgb: number[]) => {
      const linear = rgb.map(value => {
        const channel = value / 255;
        return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2];
    };
    const style = getComputedStyle(node);
    const lightness = style.getPropertyValue("--session-handle-lightness").trim();
    const chroma = style.getPropertyValue("--session-handle-chroma").trim();
    const backgroundLuminance = luminance(background);
    return Math.min(...Array.from({ length: 360 }, (_, hue) => {
      const foreground = luminance(pixel(`oklch(${lightness} ${chroma} ${hue})`).slice(0, 3));
      return (Math.max(foreground, backgroundLuminance) + 0.05) / (Math.min(foreground, backgroundLuminance) + 0.05);
    }));
  });
}

test("mention, slash, and skill palettes preserve handles, icons, and layout across widths and themes", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 200, height: 844 });
  await page.addInitScript(() => {
    localStorage.setItem("nanobot.locale", "en");
    localStorage.setItem("nanobot-webui.theme", "light");
  });
  await page.goto("/browser/fixture.html?case=inline-references");
  const input = page.getByRole("textbox", { name: "Message input", exact: true });
  const surface = page.locator(".thread-composer-surface");
  const settledBox = async (locator: Locator) => {
    await locator.evaluate(async (node) => {
      await Promise.all(node.getAnimations().map((animation) => animation.finished.catch(() => {})));
    });
    return (await locator.boundingBox())!;
  };

  await input.fill("@adobe");
  const ultraNarrowOption = page.getByRole("option", { name: /@adobe-express-docs Adobe Express Developer/i });
  const ultraNarrowLabel = ultraNarrowOption.getByText("Adobe Express Developer", { exact: true });
  await expect(ultraNarrowLabel).toBeVisible();
  expect(await ultraNarrowLabel.evaluate(node => node.clientWidth)).toBeGreaterThanOrEqual(64);
  expect(await ultraNarrowOption.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
  await expect(ultraNarrowOption.locator("img")).toBeVisible();
  await expect(ultraNarrowOption.getByText("MCP", { exact: true })).toBeVisible();
  await input.fill("");

  for (const narrow of [false, true]) {
    await page.setViewportSize(narrow ? { width: 320, height: 844 } : { width: 1440, height: 1000 });
    for (const theme of ["light", "dark"]) {
      await page.evaluate((dark) => {
        document.documentElement.classList.toggle("dark", dark);
        localStorage.setItem("nanobot-webui.theme", dark ? "dark" : "light");
      }, theme === "dark");
      await page.mouse.move(0, 0);

      await input.fill("@");
      const conversation = page.getByRole("option", { name: /@typography Reference target/i });
      const app = page.getByRole("option", { name: /@drawio Draw.io/i });
      const mcp = page.getByRole("option", { name: /@linear Linear/i });
      const sessionHandle = conversation.locator(":scope > span").nth(0);
      await expect(sessionHandle).toHaveText("@typography");
      await expect(conversation.locator(":scope > span").nth(1)).toHaveText("Reference target");
      const sessionColor = await sessionHandle.evaluate(node => getComputedStyle(node).color);
      expect(await minimumHandleContrast(sessionHandle)).toBeGreaterThanOrEqual(4.5);
      for (const [option, id, name] of [[app, "@drawio", "Draw.io"], [mcp, "@linear", "Linear"]] as const) {
        await expect(option.locator(":scope > span").nth(0)).toHaveText(id);
        await expect(option.locator(":scope > span").nth(1).locator("img, svg")).toBeVisible();
        await expect(option.getByText(name, { exact: true })).toBeVisible();
      }
      const longHandle = page.getByRole("option", { name: /@mimamimamimamima/i }).getByText("@mimamimamimamima", { exact: true });
      await expect(longHandle).toBeVisible();
      expect(await longHandle.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      const palette = page.getByRole("listbox", { name: "Mentions" });
      expect(await palette.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);

      await input.fill("@adobe");
      const longApp = page.getByRole("option", { name: /@adobe-express-docs Adobe Express Developer/i });
      const longAppHandle = longApp.getByText("@adobe-express-docs", { exact: true });
      const longAppName = longApp.getByText("Adobe Express Developer", { exact: true });
      await expect(longAppHandle).toBeVisible();
      await expect(longAppName).toBeVisible();
      expect(await longAppHandle.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      expect(await longAppName.evaluate(node => node.clientWidth)).toBeGreaterThanOrEqual(64);
      expect(await longApp.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);

      await input.fill("@typography ");
      await expect(page.getByTestId("composer-session-mention-typography")).toHaveCSS("color", sessionColor);
      await input.fill("@draw");
      await input.press("Tab");
      await expect(page.getByTestId("composer-cli-mention-drawio")).toHaveText("@\u00a0Draw.io");
      await expect(page.getByTestId("composer-cli-mention-logo-drawio")).toBeVisible();
      await expectMatchingInputLayers(input);

      await input.fill("/");
      const slashPalette = page.getByRole("listbox", { name: "Slash commands" });
      await expect(slashPalette).toBeVisible();
      const slashBox = await settledBox(slashPalette);
      const options = slashPalette.getByRole("option");
      await options.nth(1).hover();
      await expect(options.nth(1).getByText("↵")).toBeVisible();
      await input.press("ArrowUp");
      const current = options.first();
      await expect(current).toHaveAttribute("aria-selected", "true");
      await expect(input).toBeFocused();
      await expect(input).toHaveAttribute("aria-activedescendant", (await current.getAttribute("id"))!);
      await expect(current.getByText("↵")).toBeVisible();
      await expect(options.nth(1).getByText("↵")).toBeHidden();
      for (const option of [options.nth(1), current]) {
        await expect(option).toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      }
      const surfaceBox = (await surface.boundingBox())!;
      expect(Math.abs(slashBox.x - surfaceBox.x)).toBeLessThanOrEqual(2);
      expect(Math.abs(slashBox.width - surfaceBox.width)).toBeLessThanOrEqual(2);
      const slashPreview = slashPalette.locator("[data-palette-preview]");
      if (narrow) await expect(slashPreview).toBeHidden();
      else await expect(slashPreview).toBeVisible();
      expect(await slashPalette.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      expect(await slashPalette.locator(":scope > div").first().evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);

      const command = (await current.getAttribute("aria-label"))!.split(" ")[0];
      await input.press("Enter");
      expect((await input.inputValue()).trim()).toBe(command);
      await input.fill("$");
      const skillPalette = page.getByRole("listbox", { name: "Skills" });
      await expect(skillPalette).toBeVisible();
      await expect(skillPalette.getByRole("group", { name: "Custom" })).toBeVisible();
      await expect(skillPalette.getByRole("group", { name: "Built-in" })).toBeVisible();
      const skillBox = await settledBox(skillPalette);
      expect(Math.abs(skillBox.x - surfaceBox.x)).toBeLessThanOrEqual(2);
      expect(Math.abs(skillBox.width - surfaceBox.width)).toBeLessThanOrEqual(2);
      const skillPreview = skillPalette.locator("[data-palette-preview]");
      if (narrow) await expect(skillPreview).toBeHidden();
      else await expect(skillPreview).toBeVisible();
      expect(await skillPalette.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      expect(await skillPalette.locator(":scope > div").first().evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true);
      await input.fill("");
    }
  }
});

test("inline references preserve native editing across widths and themes", async ({ context }) => {
  test.setTimeout(120_000);
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  for (const narrow of [false, true]) {
    for (const theme of ["light", "dark"]) {
      const page = await context.newPage();
      try {
        await page.setViewportSize(narrow ? { width: 390, height: 844 } : { width: 1440, height: 1000 });
        await page.addInitScript(theme => {
          if (!sessionStorage.getItem("__inlineRefSeed")) {
            sessionStorage.setItem("__inlineRefSeed", "1");
            localStorage.clear();
            localStorage.setItem("nanobot.locale", "en");
            localStorage.setItem("nanobot-webui.theme", theme);
          }
        }, theme);
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        await page.goto("/browser/fixture.html?case=inline-references");

        const sessionLink = page.getByRole("link", { name: "相关会话", exact: true });
        await sessionLink.waitFor({ state: "visible", timeout: 15_000 });
        await expect(sessionLink).toHaveAttribute("href", "#/chat/websocket%3Atypography");
        const referenceInk = theme === "light" ? "rgb(173, 69, 11)" : "rgb(244, 169, 73)";
        await expect(sessionLink.locator("span")).toHaveCSS("color", referenceInk);
        await sessionLink.click();
        await expect(page).toHaveURL(/#\/chat\/websocket%3Atypography$/);
        const externalLink = page.getByRole("link", { name: "外部文档", exact: true });
        await expect(externalLink).toHaveAttribute("href", "https://example.com/reference");
        await expect(externalLink).toHaveAttribute("target", "_blank");
        await expect(externalLink).toHaveCSS("color", theme === "light" ? "rgb(32, 119, 129)" : "rgb(145, 214, 222)");

        const input = page.getByRole("textbox", { name: "Message input", exact: true });
        const overlay = page.locator(".thread-composer-input > div[aria-hidden]");
        const text = "/goal like $workflow 和 $skill-creator，检查中文 English 与换行。";
        await input.focus();
        await input.pressSequentially("/goal ");
        const composerCommand = page.getByTestId("composer-slash-command");
        await expect(composerCommand).toHaveText("/goal");
        await expect(composerCommand).toHaveCSS("color", referenceInk);
        await expect(composerCommand).toHaveCSS("font-weight", "400");
        await expectMatchingInputLayers(input);
        await input.pressSequentially(text.slice("/goal ".length));
        const skill = page.getByTestId("composer-skill-reference-workflow");
        await expect(skill).toHaveText("$workflow");
        await expect(skill).toHaveCSS("color", referenceInk);
        await expect(skill).toHaveCSS("font-weight", "400");
        expect(await skill.getAttribute("title")).toBeNull();
        await expectMatchingInputLayers(input);

        const start = text.indexOf("workflow") + 1;
        const end = start + 4;
        await input.evaluate((node: HTMLTextAreaElement, range) => node.setSelectionRange(range.start, range.end), { start, end });
        await input.press("ControlOrMeta+c");
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text.slice(start, end));
        await input.press("ControlOrMeta+x");
        await expect(input).toHaveValue(text.slice(0, start) + text.slice(end));
        await input.press("ControlOrMeta+z");
        await expect(input).toHaveValue(text);
        expect(await input.evaluate((node: HTMLTextAreaElement) => [node.selectionStart, node.selectionEnd])).toEqual([start, end]);

        const mixed = "粘贴 $workflow 与 @typography，继续输入。";
        await input.fill("");
        await page.evaluate(text => navigator.clipboard.writeText(text), mixed);
        await input.press("ControlOrMeta+v");
        await expect(input).toHaveValue(mixed);
        await expect(skill).toHaveText("$workflow");
        await expect(page.getByTestId("composer-session-mention-typography")).toHaveText("@typography");
        await expect(overlay).toHaveText(mixed);

        const multiline = Array.from({ length: 18 }, (_, index) => `第 ${index + 1} 行 $workflow 中文 English 光标与装饰层保持一致。`).join("\n");
        await input.fill(multiline);
        await input.press("ControlOrMeta+End");
        await expect.poll(async () => Math.abs(await input.evaluate(node => node.scrollTop) - await overlay.evaluate(node => node.scrollTop))).toBeLessThanOrEqual(1);
        await expectMatchingInputLayers(input);
        await input.fill(text);
        await input.press("End");
        await page.getByRole("button", { name: "Send message", exact: true }).click();
        await expect(page.getByTestId("message-skill-reference-workflow")).toHaveText("$workflow");
        await expect(page.getByTestId("message-skill-reference-workflow")).toHaveCSS("color", referenceInk);
        const command = page.getByTestId("message-slash-command");
        const sentSkill = page.getByTestId("message-skill-reference-workflow");
        await expect(command).toHaveText("/goal");
        await expect(command).toHaveCSS("color", await sentSkill.evaluate(node => getComputedStyle(node).color));
        await expect(command).toHaveCSS("font-weight", "400");
        await expect(command.locator("span")).toHaveText("/");
        await expect(command.locator("span")).toHaveCSS("opacity", "0.9");
        await expect(page.locator("[data-user-message-body]").last()).toHaveText(text);

        const shellCommand = '  !echo "hello! $workflow @typography"\nWrite-Output "命令输出"';
        await input.fill(shellCommand);
        const bang = page.getByTestId("composer-shell-prefix");
        await expect(bang).toHaveText("!");
        await expect(bang).toHaveCSS("color", await page.getByTestId("message-skill-reference-workflow").evaluate(node => getComputedStyle(node).color));
        await expect(bang).toHaveCSS("font-weight", "400");
        await expectMatchingInputLayers(input);
        await input.press("ControlOrMeta+a");
        await input.press("ControlOrMeta+c");
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(shellCommand);
        await input.press("ArrowRight");
        const prefixColor = await bang.evaluate(node => getComputedStyle(node).color);
        await page.getByRole("button", { name: "Run Shell command", exact: true }).click();
        const sentPrefix = page.getByTestId("message-shell-prefix");
        await expect(sentPrefix).toHaveText("!");
        await expect(sentPrefix).toHaveCSS("color", prefixColor);
        await expect(sentPrefix).toHaveCSS("font-weight", "400");
        const sentCommand = page.locator("[data-user-message-body]").last();
        expect(await sentCommand.textContent()).toBe(shellCommand.trim());
        await sentCommand.click();
        await sentCommand.evaluate(node => {
          const range = document.createRange();
          range.selectNodeContents(node);
          const selection = window.getSelection()!;
          selection.removeAllRanges();
          selection.addRange(range);
        });
        await page.keyboard.press("ControlOrMeta+c");
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(shellCommand.trim().replaceAll("\n", EOL));
        await page.evaluate(() => window.getSelection()?.removeAllRanges());

        const output = page.getByTestId("plain-code-fallback");
        const literal = "  __pycache__\n```mermaid\nflowchart LR\n```\n![preview](local.png)\n<b>raw</b>\n";
        expect(await output.textContent()).toBe(literal);
        await expect(output.locator("img, b")).toHaveCount(0);
        await page.getByRole("button", { name: "Copy code", exact: true }).click();
        await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(literal.replaceAll("\n", EOL));
        expect(errors).toEqual([]);
      } finally {
        await page.close();
      }
    }
  }
});

test("inferred file references wrap cleanly and narrow preview copies tab paths", async ({ context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  {
    const page = await context.newPage();
    try {
      await page.addInitScript(() => {
        if (!sessionStorage.getItem("__inlineFileSeed")) {
          sessionStorage.setItem("__inlineFileSeed", "1");
          localStorage.clear();
          localStorage.setItem("nanobot.locale", "en");
        }
      });
      await page.goto("/browser/fixture.html?case=inline-file-reference");
      const files = page.getByRole("region", { name: "File references" }).getByTestId("inline-file-path");
      await expect(files).toHaveCount(9);

      for (const state of ["streaming", "complete"]) {
        if (state === "complete") await page.getByRole("button", { name: "Complete message" }).click();
        for (const width of [390, 1024]) {
          await page.setViewportSize({ width, height: 1000 });
          for (const index of [1, 7]) {
            const metrics = await files.nth(index).locator("code").evaluate(node => {
              const bounds = node.closest("p")!.getBoundingClientRect();
              return {
                lines: node.getClientRects().length,
                contained: [...node.getClientRects()].every(rect => rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1),
              };
            });
            expect(metrics.lines).toBeGreaterThan(1);
            expect(metrics.contained).toBe(true);
          }
          expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        }
      }

      for (const [index, text] of [
        [1, `notes/${"long directory/".repeat(16)}report.md`],
        [2, String.raw`C:\Users\reader\My Docs\report.md`],
        [4, "cat  \t~/My Docs/report.md"],
      ] as const) {
        const selected = await files.nth(index).locator("code").evaluate(node => {
          const range = document.createRange();
          range.selectNodeContents(node);
          const selection = window.getSelection()!;
          selection.removeAllRanges();
          selection.addRange(range);
          return selection.toString();
        });
        expect(selected).toBe(text);
        await page.keyboard.press("ControlOrMeta+c");
        expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(text);
      }
      await page.evaluate(() => window.getSelection()?.removeAllRanges());
      await expect(files.last()).toHaveText("Short report");

      await files.nth(1).click();
      await expect(page.getByLabel("Opened file")).toHaveText(`notes/${"long directory/".repeat(16)}report.md`);
      const first = files.first();
      await first.press("Enter");
      await expect(page.getByLabel("Opened file")).toHaveText("notes/ready.md");
      await first.click();
      await expect(first).toHaveCSS("box-shadow", "none");
      await page.keyboard.press("Shift+F10");
      const copyMenu = page.getByRole("menu");
      await expect(copyMenu).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(first).toBeFocused();
      await expect(first).not.toHaveCSS("box-shadow", "none");

      await page.keyboard.press("Shift+F10");
      await page.getByRole("menuitem", { name: "Copy absolute path", exact: true }).click();
      expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("notes/ready.md");
      await files.nth(6).hover();
      await expect(page.getByTestId("file-image-quick-look").locator("img")).toBeVisible();
    } finally {
      await page.close();
    }
  }

  for (const copied of [true, false]) {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.addInitScript((success) => {
        if (!sessionStorage.getItem("__previewCopySeed")) {
          sessionStorage.setItem("__previewCopySeed", "1");
          localStorage.clear();
          localStorage.setItem("nanobot.locale", "en");
        }
        if (!success) {
          navigator.clipboard.writeText = async () => { throw new Error("Clipboard denied"); };
          document.execCommand = () => false;
        }
      }, copied);
      await page.route("**/api/commands", route => route.fulfill({ json: { commands: [] } }));
      await page.route("**/api/sessions/*/webui-thread?*", route => route.fulfill({ json: {
        schemaVersion: 3, projection: "events", events: [{ event: "message", projection_id: "file", chat_id: "loading-preview", text: "See [notes.txt](notes.txt)." }],
      } }));
      await page.route("**/file-preview?*", route => {
        const query = new URL(route.request().url()).searchParams;
        return route.fulfill({ json: query.has("probe") ? { available: true } : query.has("metadata")
          ? { path: "/workspace/notes.txt", relative_path: "notes.txt" }
          : { path: "/workspace/notes.txt", display_path: "notes.txt", project_path: "/workspace", kind: "text", language: "text", content: "File contents", size: 13, truncated: false } });
      });
      await page.goto("/browser/fixture.html?case=thread-loading");
      await page.getByRole("button", { name: "notes.txt" }).click();
      const preview = page.getByTestId("preview-pane");
      await expect(page.locator(".thread-conversation")).toBeHidden();
      await preview.getByRole("tab", { name: "notes.txt" }).click({ button: "right" });
      await page.getByRole("menuitem", { name: "Copy absolute path" }).click();
      const feedback = page.locator('[data-toast-viewport="preview"]').getByRole(copied ? "status" : "alert").filter({ hasText: copied ? "Copied" : "Could not copy" });
      await expect(feedback).toBeVisible();
      await expect(feedback).toBeInViewport();
      if (copied) expect(await page.evaluate(() => navigator.clipboard.readText())).toBe("/workspace/notes.txt");
    } finally {
      await page.close();
    }
  }
});

test("HTML files open as interactive, isolated documents and can switch back to source", async ({ page }) => {
  const content = `<!doctype html><style>button { color: green }</style>
    <button onclick="this.textContent = window.origin">Show origin &amp; scope</button>
    <img src="https://preview.invalid/image"><iframe srcdoc="<p>Embedded</p>"></iframe>`;
  const requests: string[] = [];
  await page.route("https://preview.invalid/**", route => {
    requests.push(route.request().url());
    return route.abort();
  });
  await page.route("**/api/commands", route => route.fulfill({ json: { commands: [] } }));
  await page.route("**/api/sessions/*/webui-thread?*", route => route.fulfill({ json: {
    schemaVersion: 3, projection: "events", events: [{ event: "message", projection_id: "file", chat_id: "loading-preview",
      text: "[report.html](report.html) [partial.html](partial.html)" }],
  } }));
  await page.route("**/file-preview?*", route => {
    const query = new URL(route.request().url()).searchParams;
    const path = query.get("path")!;
    return route.fulfill({ json: query.has("probe") ? { available: true } : {
      path, display_path: path, project_path: "/workspace", kind: "text", language: "html", content,
      size: content.length, truncated: path.endsWith("partial.html"),
    } });
  });
  await page.goto("/browser/fixture.html?case=thread-loading");
  await page.getByRole("button", { name: "report.html" }).click();
  const preview = page.getByTestId("preview-pane");
  const document = preview.frameLocator('iframe[title="report.html"]').frameLocator("iframe");
  const button = document.getByRole("button");
  await expect(button).toHaveText("Show origin & scope");
  await expect(button).toHaveCSS("color", "rgb(0, 128, 0)");
  await button.click();
  await expect(button).toHaveText("null");
  await expect(document.frameLocator("iframe").getByText("Embedded")).toBeVisible();
  expect(requests).toEqual([]);
  await preview.getByRole("button", { name: "Source" }).click();
  await expect(preview.locator("code")).toContainText("<!doctype html>");
  await expect(preview.locator("iframe")).toHaveCount(0);
  await preview.getByRole("button", { name: "Preview" }).click();
  await expect(button).toHaveText("Show origin & scope");
  await page.getByRole("button", { name: "partial.html" }).click();
  await expect(preview.getByText("Preview is truncated because this file is large.")).toBeVisible();
  await expect(preview.locator("iframe")).toHaveCount(0);
});
