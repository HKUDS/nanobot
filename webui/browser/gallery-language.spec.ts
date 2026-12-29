import { expect, test } from "@playwright/test";

const locales = [
  { code: "en", label: "English", title: "Component gallery", search: "Search components", preview: "Component preview" },
  { code: "zh-CN", label: "简体中文", title: "组件图鉴", search: "搜索组件", preview: "组件预览" },
  { code: "zh-TW", label: "繁體中文", title: "元件圖鑑", search: "搜尋元件", preview: "元件預覽" },
  { code: "fr", label: "Français", title: "Galerie de composants", search: "Rechercher des composants", preview: "Aperçu du composant" },
  { code: "ja", label: "日本語", title: "コンポーネントギャラリー", search: "コンポーネントを検索", preview: "コンポーネントのプレビュー" },
  { code: "ko", label: "한국어", title: "컴포넌트 갤러리", search: "컴포넌트 검색", preview: "컴포넌트 미리보기" },
  { code: "es", label: "Español", title: "Galería de componentes", search: "Buscar componentes", preview: "Vista previa del componente" },
  { code: "pt-BR", label: "Português (Brasil)", title: "Galeria de componentes", search: "Buscar componentes", preview: "Prévia do componente" },
  { code: "vi", label: "Tiếng Việt", title: "Thư viện thành phần", search: "Tìm thành phần", preview: "Xem trước thành phần" },
  { code: "id", label: "Bahasa Indonesia", title: "Galeri komponen", search: "Cari komponen", preview: "Pratinjau komponen" },
  { code: "he", label: "עברית", title: "גלריית רכיבים", search: "חיפוש רכיבים", preview: "תצוגה מקדימה של הרכיב" },
  { code: "ru", label: "Русский", title: "Галерея компонентов", search: "Поиск компонентов", preview: "Предпросмотр компонента" },
  { code: "sv", label: "Svenska", title: "Komponentgalleri", search: "Sök komponenter", preview: "Komponentförhandsvisning" },
  { code: "lv", label: "Latviešu", title: "Komponentu galerija", search: "Meklēt komponentus", preview: "Komponenta priekšskatījums" },
  { code: "pl", label: "Polski", title: "Galeria komponentów", search: "Szukaj komponentów", preview: "Podgląd komponentu" },
];

test("gallery switches across all supported locales without replacing preview state and persists selection", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 1280, height: 960 });
  let inventoryRequests = 0;
  page.on("request", (request) => { if (new URL(request.url()).pathname === "/__nanobot_components") inventoryRequests += 1; });
  await page.goto("/gallery.html#component=webui%2Fsrc%2Fcomponents%2Fui%2Finput.tsx");

  const input = page.getByRole("region", { name: "Component preview", exact: true }).getByRole("textbox").first();
  await input.fill("Keep this draft 中文");
  const invalid = page.getByRole("region", { name: "Component preview", exact: true }).locator('input[aria-invalid="true"]');
  await expect(invalid).toHaveCSS("border-color", await page.locator("#gallery-input-error").evaluate(node => getComputedStyle(node).color));
  const originalInput = await input.elementHandle();
  const code = await page.locator(".gallery-code").first().innerText();
  const originalHash = new URL(page.url()).hash;

  for (const locale of locales) {
    await page.setViewportSize({
      width: locale.code === "en" || locale.code.startsWith("zh") ? 1280 : 390,
      height: 960,
    });
    await page.locator(".gallery-header").getByRole("combobox").click();
    await page.getByRole("option", { name: locale.label, exact: true }).click();

    await expect(page.getByRole("heading", { name: locale.title, exact: true })).toBeVisible();
    await expect(page.getByRole("searchbox", { name: locale.search })).toBeVisible();
    await expect(page.getByRole("region", { name: locale.preview, exact: true }).getByRole("textbox").first()).toHaveValue("Keep this draft 中文");
    expect(await originalInput!.evaluate((element) => element.isConnected)).toBe(true);
    expect(new URL(page.url()).hash).toBe(originalHash);
    await expect(page.locator(".gallery-code").first()).toHaveText(code);
    expect(inventoryRequests).toBe(1);
    await expect(page.locator("html")).toHaveAttribute("lang", locale.code);
    await expect(page.locator("html")).toHaveAttribute("dir", locale.code === "he" ? "rtl" : "ltr");
    await expect(page.locator("html")).toHaveCSS("direction", locale.code === "he" ? "rtl" : "ltr");
    expect(await page.evaluate(() => localStorage.getItem("nanobot.locale"))).toBe(locale.code);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  }

  for (const locale of [locales[1], locales[10], locales[0]]) {
    await page.locator(".gallery-header").getByRole("combobox").click();
    await page.getByRole("option", { name: locale.label, exact: true }).click();
    await expect(page.locator("html")).toHaveAttribute("lang", locale.code);
    await expect.poll(() => page.evaluate(() => localStorage.getItem("nanobot.locale"))).toBe(locale.code);
    await page.reload();
    await expect(page.getByRole("heading", { name: locale.title, exact: true })).toBeVisible();
    await expect(page.locator(".gallery-header").getByRole("combobox")).toHaveText(locale.label);
    await expect(page.locator("html")).toHaveAttribute("dir", locale.code === "he" ? "rtl" : "ltr");
  }
});

test("language picker handles entry motion, keyboard reselection, typing space, errors, dark model labels, history, parameters, and usage tabs", async ({ context }) => {
  test.setTimeout(120_000);
  {
    const page = await context.newPage();
    try {
      await page.goto("/gallery.html#component=webui%2Fsrc%2Fcomponents%2Fui%2Fselect.tsx");
      const select = page.locator('button.glass-control[role="combobox"]:enabled:not(.gallery-lang-trigger)').first();
      const border = await select.evaluate(node => getComputedStyle(node).borderColor);
      await select.press("Enter");
      await expect(select).not.toHaveCSS("border-color", border);
      await page.keyboard.press("Escape");
      const trigger = page.locator(".gallery-header").getByRole("combobox");
      const list = page.getByRole("listbox");
      for (const reducedMotion of ["no-preference", "reduce"] as const) {
        await page.emulateMedia({ reducedMotion });
        await trigger.press("Enter");
        await expect(list).toHaveCSS("animation-name", reducedMotion === "reduce" ? "none" : "enter");
        await page.keyboard.press("ArrowDown");
        await page.keyboard.press("Escape");
        await expect(list).toBeHidden();
        await expect(trigger).toBeFocused();
      }
      await page.emulateMedia({ reducedMotion: "no-preference" });

      for (const key of ["Enter", "Space"]) {
        await page.evaluate(() => localStorage.removeItem("nanobot.locale"));
        expect(await page.evaluate(() => localStorage.getItem("nanobot.locale"))).toBeNull();
        await trigger.focus();
        await page.keyboard.press("Enter");
        await page.keyboard.press(key);
        await expect.poll(() => page.evaluate(() => localStorage.getItem("nanobot.locale"))).toBe("en");
        await page.reload();
        await expect(trigger).toHaveText("English");
      }

      await page.evaluate(() => localStorage.removeItem("nanobot.locale"));
      await trigger.focus();
      await page.keyboard.press("Enter");
      await page.keyboard.type("e ");
      expect(await page.evaluate(() => localStorage.getItem("nanobot.locale"))).toBeNull();
    } finally {
      await page.close();
    }
  }

  {
    const page = await context.newPage();
    try {
      await page.route("**/__nanobot_components", (route) => route.fulfill({ status: 503, body: "unavailable" }));
      await page.goto("/gallery.html");
      await expect(page.getByRole("alert")).toContainText("Could not load the inventory");
      await page.locator(".gallery-header").getByRole("combobox").click();
      await page.getByRole("option", { name: "简体中文", exact: true }).click();
      await expect(page.getByRole("alert")).toContainText("无法加载组件目录");

      await page.unroute("**/__nanobot_components");
      await page.getByRole("button", { name: "刷新目录" }).click();
      await expect(page.getByRole("region", { name: "组件预览", exact: true })).toBeVisible();
      await page.getByRole("button", { name: "全部源码", exact: true }).click();
      await page.getByRole("searchbox", { name: "搜索组件" }).fill("SettingsView");
      await page.locator('a[href="#component=webui%2Fsrc%2Fcomponents%2Fsettings%2FSettingsView.tsx"]').click();
      await expect(page.getByRole("heading", { name: "暂无独立预览", exact: true })).toBeVisible();
      await page.getByRole("button", { name: "预览", exact: true }).click();
      await expect(page.getByRole("region", { name: "组件预览", exact: true })).toBeVisible();
      await page.evaluate(() => localStorage.removeItem("nanobot.locale"));
    } finally {
      await page.close();
    }
  }

  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 390, height: 960 });
      await page.emulateMedia({ colorScheme: "dark" });
      await page.goto("/gallery.html#component=webui%2Fsrc%2Fcomponents%2Fsettings%2Fshared%2FModelControls.tsx");
      const preview = page.locator(".gallery-preview");
      await expect(preview.getByText("Provider", { exact: true })).toBeVisible();
      await expect(preview.getByText("Model", { exact: true })).toBeVisible();
      await page.locator(".gallery-header").getByRole("combobox").click();
      await page.getByRole("option", { name: "简体中文", exact: true }).click();
      await expect(preview.getByText("提供商", { exact: true })).toBeVisible();
      await expect(preview.getByText("模型", { exact: true })).toBeVisible();
      await expect(preview.getByText("推理强度", { exact: true })).toBeVisible();
      await expect(page.locator("html")).toHaveClass(/dark/);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);

      await page.locator('a[href="#component=webui%2Fsrc%2Fcomponents%2Fui%2Fbutton.tsx"]').click();
      await preview.getByRole("button", { name: "destructive", exact: true }).click();
      await expect(preview.getByRole("status")).toHaveText("按钮点击次数：1");
      await page.locator(".gallery-header").getByRole("combobox").click();
      await page.getByRole("option", { name: "English", exact: true }).click();
      await expect(preview.getByRole("status")).toHaveText("Button clicks: 1");

      await page.emulateMedia({ colorScheme: "light" });
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.evaluate(() => { location.hash = "#component=webui%2Fsrc%2Fcomponents%2Fthread%2FThreadHistoryStatus.tsx"; });
      await expect(preview.getByRole("combobox", { name: "History state" })).toHaveText("loading");
      await preview.getByRole("combobox").click();
      await page.getByRole("option", { name: "exhausted", exact: true }).click();
      await expect(preview.getByText("No earlier messages", { exact: true })).toBeVisible();

      await page.locator(".gallery-header").getByRole("combobox").click();
      await page.getByRole("option", { name: "简体中文", exact: true }).click();
      await expect(preview.getByRole("combobox", { name: "历史状态" })).toHaveText("exhausted");
      await expect(preview.getByText("没有更早的消息", { exact: true })).toBeVisible();
      await preview.getByRole("combobox").click();
      await page.getByRole("option", { name: "error", exact: true }).click();
      await preview.getByRole("button", { name: "加载失败，重试" }).click();
      await expect(preview.getByRole("combobox")).toHaveText("loading");
      await expect(preview.getByText("重试次数：1", { exact: true })).toBeVisible();

      // ProviderParameterFields text alignment across locales and widths (merged from provider-parameters.spec.ts)
      await page.evaluate(() => { location.hash = "#component=webui%2Fsrc%2Fcomponents%2Fsettings%2Fmodels%2FProviderParameterFields.tsx"; });
      for (const [label, previewName] of [["English", "Component preview"], ["简体中文", "组件预览"]] as const) {
        await page.locator(".gallery-header").getByRole("combobox").click();
        await page.getByRole("option", { name: label, exact: true }).click();
        const paramPreview = page.getByRole("region", { name: previewName });
        const rows = paramPreview.getByRole("button");
        await expect(rows).toHaveCount(3);
        for (const width of [390, 1280]) {
          await page.setViewportSize({ width, height: 900 });
          for (const row of await rows.all()) {
            const text = await row.locator(":scope > span").evaluateAll((elements) => elements.map((element) => {
              const style = getComputedStyle(element);
              const bounds = element.getBoundingClientRect();
              return { fontSize: style.fontSize, lineHeight: style.lineHeight, top: bounds.top, height: bounds.height };
            }));
            expect(text).toHaveLength(3);
            for (const item of text.slice(1)) {
              expect(item.fontSize).toBe(text[0].fontSize);
              expect(item.lineHeight).toBe(text[0].lineHeight);
              expect(item.top).toBeCloseTo(text[0].top, 2);
              expect(item.height).toBeCloseTo(text[0].height, 2);
            }
          }
        }
      }

      // TokenUsageCard flat selection and non-selectable drag (merged from token-usage-selection.spec.ts)
      await page.locator(".gallery-header").getByRole("combobox").click();
      await page.getByRole("option", { name: "English", exact: true }).click();
      await page.evaluate(() => { location.hash = "#component=webui%2Fsrc%2Fcomponents%2Fsettings%2FTokenUsageCard.tsx"; });
      const usagePreview = page.getByRole("region", { name: "Component preview" });
      const tabs = usagePreview.getByRole("tablist", { name: "Token activity view" });
      await expect(tabs).toHaveCSS("backdrop-filter", "none");
      await expect(tabs).toHaveCSS("box-shadow", "none");
      const trackFill = await tabs.evaluate((element) => getComputedStyle(element).backgroundColor);
      const selection = tabs.locator("[data-segmented-control-indicator]");
      await expect(selection).toHaveCSS("backdrop-filter", "none");
      await expect(selection).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)");
      await expect(selection).not.toHaveCSS("background-color", trackFill);
      await expect(selection).not.toHaveCSS("border-color", "rgba(0, 0, 0, 0)");
      const heading = usagePreview.getByRole("heading", { name: /Token usage/i });
      const share = usagePreview.getByLabel("Usage by source").locator("dd").first();
      await heading.dragTo(share, { sourcePosition: { x: 3, y: 8 } });
      expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("");

      await usagePreview.getByRole("button", { name: "View details" }).click();
      const dialog = page.getByRole("dialog", { name: /Token usage/i });
      await dialog.getByText("Last 30 days").dblclick();
      expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("");
      const kpiHeading = dialog.getByText("30-day volume");
      const modelRow = dialog.getByRole("list", { name: "Favorite models" }).getByRole("listitem").first();
      await kpiHeading.dragTo(modelRow, { sourcePosition: { x: 4, y: 6 } });
      expect(await page.evaluate(() => window.getSelection()?.toString())).toBe("");
      await dialog.locator('[role="img"][tabindex="0"]').first().focus();
      await expect(page.getByRole("tooltip")).toContainText("TTFT");
    } finally {
      await page.close();
    }
  }
});

test.describe("touch language selection", () => {
  test.use({ hasTouch: true });

  test("reselecting the detected language saves it", async ({ page }) => {
    await page.goto("/gallery.html");
    await page.locator(".gallery-header").getByRole("combobox").tap();
    await page.getByRole("option", { name: "English", exact: true }).tap();
    await expect.poll(() => page.evaluate(() => localStorage.getItem("nanobot.locale"))).toBe("en");
  });
});
