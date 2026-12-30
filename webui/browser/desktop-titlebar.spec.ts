import { devices, expect, test, type Page } from "@playwright/test";
import { installArchiveCatalog } from "./archive-rows-fixture";

const settings = "/#/settings?section=appearance";
const sections = { name: "Settings sections" };
const signOut = { name: "Sign out", exact: true };

async function recordTitlebarMessages(page: Page, linux = false) {
  await page.addInitScript(linux => {
    const record = (key: string) => () => {
      const { dataset } = document.documentElement;
      dataset[key] = String(Number(dataset[key] ?? 0) + 1);
    };
    window.webkit = { messageHandlers: {
      nanobotTitlebarDrag: { postMessage: record("drags") },
      nanobotTitlebarMenu: linux ? { postMessage: record("windowMenus") } : undefined,
    } };
  }, linux);
}

async function verifyTitlebar(page: Page, { layout, left, right, top = 0, narrow = [left, right] }: {
  layout: string;
  left: number;
  right: number;
  top?: number;
  narrow?: number[];
}) {
  await page.setViewportSize({ width: 800, height: 600 });
  const linux = layout === "overlay" && !top;
  if (layout) await recordTitlebarMessages(page, linux);
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  await page.route("**/webui/bootstrap*", async route => {
    await gate;
    await route.fulfill({ json: { token: "fixture", api_token: "fixture", ws_path: "/window-events" } });
  });
  await page.routeWebSocket("**/window-events*", () => {});
  await page.route("**/api/**", route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === "/api/sessions") return route.fulfill({ json: searchParams.has("view")
      ? { keys: ["websocket:demo"] }
      : { sessions: searchParams.get("archived") === "true" ? [] : [{ key: "websocket:demo", title: "Demo topic", preview: "Demo topic" }] } });
    if (pathname === "/api/webui/sidebar-state") return route.fulfill({ json: {} });
    return route.fulfill({ status: 404, json: {} });
  });

  await page.goto("/#/new", { waitUntil: "domcontentloaded" });
  try {
    if (layout === "overlay") {
      await page.addStyleTag({ content: top
        ? `:root { --window-controls-top: ${top}px; }`
        : `:root { --window-controls-left: ${left}px; --window-controls-right: ${right}px; }` });
    }
    const startup = page.locator(".startup-topbar");
    await expect(startup).toBeVisible();
    await expect(startup).toHaveCSS("padding-left", `${left}px`);
    await expect(startup).toHaveCSS("padding-right", `${right}px`);
    await expect(startup).toHaveCSS("height", `${48 + top}px`);
    await expect.poll(() => startup.locator(".startup-mark, .startup-utilities").evaluateAll(items => items.map(item => {
      const { y, height } = item.getBoundingClientRect();
      return y + height / 2;
    }))).toEqual([20 + top, 20 + top]);
    if (layout) {
      await startup.click({ position: { x: 400, y: 12 + top } });
      await expect(page.locator("html")).toHaveAttribute("data-drags", "1");
      await startup.click({ button: "right", position: { x: 400, y: 12 + top } });
      expect(await page.locator("html").getAttribute("data-window-menus")).toBe(linux ? "1" : null);
    }
  } finally {
    resume();
  }
  const leftCapsule = page.getByTestId("topbar-left-capsule");
  const rightCapsule = page.getByTestId("topbar-right-capsule");
  const cat = page.getByTestId("topbar-overview-button");
  await expect(cat).toBeVisible();
  const topbar = page.getByTestId("workspace-top-bar");
  await expect(topbar).toHaveCSS("height", `${48 + top}px`);
  for (const width of [800, 1280, 768, 470, 420, 800]) {
    await page.setViewportSize({ width, height: 600 });
    const [x, end] = width < 640 ? narrow : [left, right];
    await expect.poll(() => leftCapsule.boundingBox()).toMatchObject({ x, y: 6 + top });
    await expect.poll(async () => {
      const box = await rightCapsule.boundingBox();
      return box && { right: Math.round(width - box.x - box.width), y: box.y };
    }).toEqual({ right: end, y: 6 + top });
  }
  if (layout) {
    await topbar.click({ position: { x: 400, y: 2 } });
    await expect(page.locator("html")).toHaveAttribute("data-drags", "2");
    // Clicking a non-interactive flex wrapper gap inside the topbar also triggers window drag.
    await page.mouse.click(400, 24 + top);
    await expect(page.locator("html")).toHaveAttribute("data-drags", "3");
    await cat.click({ button: "right" });
    expect(await page.locator("html").getAttribute("data-window-menus")).toBe(linux ? "1" : null);
    await page.mouse.click(400, 24 + top, { button: "right" });
    expect(await page.locator("html").getAttribute("data-window-menus")).toBe(linux ? "2" : null);
  }
  await cat.click();
  await expect(page.getByTestId("mission-control-view")).toBeVisible();
  if (layout) {
    await page.getByTestId("topbar-global-menu").click();
    const menu = page.getByRole("menu");
    await expect(menu).toBeVisible();
    await page.mouse.click(400, 12 + top);
    await expect(menu).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-drags", "4");
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
  }
  await page.getByTestId("topbar-search-button").click();
  const searchBox = page.getByRole("dialog").getByRole("combobox");
  await expect(searchBox).toBeVisible();
  if (layout) {
    await expect(page.locator("html")).toHaveAttribute("data-drags", "4");
    await searchBox.click();
    await expect(page.locator("html")).toHaveAttribute("data-drags", "4");
    await page.mouse.click(400, 10);
    await expect(searchBox).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-drags", "5");
  }
}

async function verifySignOut(page: Page, nativeWindow: boolean) {
  await installArchiveCatalog(page);
  await page.route("**/webui/bootstrap*", route => {
    if (route.request().headers()["x-nanobot-auth"] !== "fixture") return route.fulfill({ status: 401 });
    return route.fulfill({ json: { token: "fixture", api_token: "fixture", ws_path: "/archive-events", runtime_surface: "native" } });
  });
  await page.goto(settings + "&bootstrapSecret=fixture");
  await page.locator("[data-settings-scrollport]").waitFor();
  await expect(page.getByRole("navigation", sections)).toBeVisible();
  if (nativeWindow) {
    await expect(page.getByRole("button", signOut)).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("navigation", sections)).toBeVisible();
    await expect(page.getByRole("button", signOut)).toHaveCount(0);
  } else {
    await page.getByRole("button", signOut).click();
    const password = page.locator("#webui-access-password");
    await expect(password).toBeVisible();
    await page.reload();
    await expect(password).toBeVisible();
    await password.fill("fixture");
    await password.press("Enter");
    await expect(page.getByRole("button", signOut)).toBeVisible();
  }
}

// Grouped by userAgent token (merged from desktop-signout.spec.ts)
test.describe("ordinary browser", () => {
  test.use({ viewport: { width: 800, height: 600 }, userAgent: devices["Desktop Safari"].userAgent });

  test("reserves standard titlebar spacing and offers sign-out for a user-managed session", async ({ context }) => {
    const titlePage = await context.newPage();
    try {
      await verifyTitlebar(titlePage, { layout: "", left: 16, right: 16, narrow: [12, 12] });
    } finally {
      await titlePage.close();
    }
    const authPage = await context.newPage();
    try {
      await authPage.setViewportSize({ width: 1280, height: 720 });
      await verifySignOut(authPage, false);
    } finally {
      await authPage.close();
    }
  });
});

test.describe("overlay-left desktop window", () => {
  test.use({
    viewport: { width: 800, height: 600 },
    userAgent: devices["Desktop Safari"].userAgent + " nanobot-window/overlay-left",
  });

  test("reserves left controls space and hides sign-out in native window", async ({ context }) => {
    const titlePage = await context.newPage();
    try {
      await verifyTitlebar(titlePage, { layout: "overlay-left", left: 76, right: 16, narrow: [76, 12] });
    } finally {
      await titlePage.close();
    }
    const authPage = await context.newPage();
    try {
      await authPage.setViewportSize({ width: 1280, height: 720 });
      await verifySignOut(authPage, true);
    } finally {
      await authPage.close();
    }
  });
});

test.describe("overlay desktop window", () => {
  test.use({
    viewport: { width: 800, height: 600 },
    userAgent: devices["Desktop Safari"].userAgent + " nanobot-window/overlay",
  });

  test("handles trusted blank presses before the app downloads, without intercepting controls", async ({ page }) => {
    await recordTitlebarMessages(page, true);
    await page.route(/\/(?:src\/main\.tsx|assets\/index-[^/]+\.(?:js|css))$/, route => route.abort());
    await page.goto("/#/new");
    const root = page.locator("html");
    const bar = page.locator(".startup-topbar");
    await bar.click();
    await expect(root).toHaveAttribute("data-drags", "1");
    await bar.dispatchEvent("mousedown");
    await bar.dispatchEvent("contextmenu");
    await bar.click({ button: "middle" });
    await bar.evaluate(el => {
      el.addEventListener("mousedown", event => event.preventDefault(), { once: true });
      el.addEventListener("contextmenu", event => event.preventDefault(), { once: true });
    });
    await bar.click();
    await bar.click({ button: "right" });
    await bar.evaluate(el => {
      el.innerHTML = `<span>Title</span><span data-no-drag>Editor</span><span contenteditable>Input</span>`;
      document.body.insertAdjacentHTML("beforeend", '<div role="menu" style="position:fixed;top:0;right:0">Popup</div>');
    });
    for (const label of ["Editor", "Input", "Popup"]) {
      await page.getByText(label).click();
      await page.getByText(label).click({ button: "right" });
    }
    await expect(root).toHaveAttribute("data-drags", "1");
    expect(await root.getAttribute("data-window-menus")).toBeNull();
    await page.getByText("Title").click();
    await expect(root).toHaveAttribute("data-drags", "2");
    await page.getByText("Title").click({ button: "right" });
    await expect(root).toHaveAttribute("data-window-menus", "1");
  });

  test("reserves side insets and top inset below window controls through resize", async ({ context }) => {
    for (const spec of [
      { layout: "overlay", left: 96, right: 82 },
      { layout: "overlay", left: 16, right: 16, top: 22 },
    ]) {
      const page = await context.newPage();
      try {
        await verifyTitlebar(page, spec);
      } finally {
        await page.close();
      }
    }
  });
});

test.describe("standard desktop window and embedded remote view", () => {
  test.use({ userAgent: devices["Desktop Chrome"].userAgent + " nanobot-window/standard" });

  test("hides local sign-out while keeping remote iframe sign-out", async ({ context }) => {
    const framePage = await context.newPage();
    try {
      await framePage.addInitScript(() => {
        if (!sessionStorage.getItem("__frameSignoutSeed")) {
          sessionStorage.setItem("__frameSignoutSeed", "1");
          localStorage.clear();
        }
      });
      await recordTitlebarMessages(framePage, true);
      await installArchiveCatalog(framePage);
      await framePage.route("**/host-fixture", route => route.fulfill({
        contentType: "text/html", body: `<iframe width="1200" height="768" src="${settings}"></iframe>`,
      }));
      await framePage.goto("/host-fixture");
      const frame = framePage.frameLocator("iframe");
      const header = frame.getByTestId("workspace-top-bar");
      await header.click({ position: { x: 600, y: 2 } });
      await header.click({ button: "right", position: { x: 600, y: 2 } });
      expect(await frame.locator("html").getAttribute("data-drags")).toBeNull();
      expect(await frame.locator("html").getAttribute("data-window-menus")).toBeNull();
      await frame.getByRole("button", signOut).click();
      await expect(frame.locator("#webui-access-password")).toBeVisible();
    } finally {
      await framePage.close();
    }
    const authPage = await context.newPage();
    try {
      await authPage.addInitScript(() => {
        if (!sessionStorage.getItem("__authSignoutSeed")) {
          sessionStorage.setItem("__authSignoutSeed", "1");
          localStorage.clear();
        }
      });
      await verifySignOut(authPage, true);
    } finally {
      await authPage.close();
    }
  });
});
