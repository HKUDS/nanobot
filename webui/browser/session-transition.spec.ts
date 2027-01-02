import { expect, test, type Locator, type Page } from "@playwright/test";
import { installArchiveCatalog } from "./archive-rows-fixture";

async function installPreview(page: Page) {
  await page.addInitScript(() => {
    if (!sessionStorage.getItem("__seeded_session_transition")) {
      sessionStorage.setItem("__seeded_session_transition", "1");
      localStorage.clear();
      localStorage.setItem("nanobot.locale", "en");
    }
  });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-transparency", value: "no-preference" }] });
  await page.route("**/api/commands", route => route.fulfill({ json: { commands: [] } }));
  await page.route("**/api/sessions/*/webui-thread?*", route => {
    const topic = decodeURIComponent(new URL(route.request().url()).pathname.split("/")[3]).split(":")[1];
    return route.fulfill({ json: { schemaVersion: 3, projection: "events",
      page: { user_message_offset: 0, has_more_before: false, has_more_after: false, history_generation: "g" }, events: [
      { event: "user_message", chat_id: topic, projection_id: `${topic}-prompt`, turn_id: "fixture-turn", starts_turn: true, text: `Question for ${topic}` },
      { event: "message", chat_id: topic, projection_id: `${topic}-answer`, turn_id: "fixture-turn", text: `Answer for ${topic}\n\n` + "A long conversation stays at its reading position.\n\n".repeat(25) },
    ] } });
  });
}

async function select(page: Page, topic: string) {
  await page.getByRole("button", { name: topic, exact: true }).click();
  await expect(page.locator("main[data-session]")).toHaveAttribute("data-session", topic);
  await expect(page.getByText(`Question for ${topic}`, { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.hasAttribute("data-session-transition"))).toBe(false);
}

async function armGoalMotionFreeze(page: Page, state: "open" | "closed", time: number) {
  await page.evaluate(({ state, time }) => {
    document.addEventListener("animationstart", function pauseMotion(event) {
      const el = event.target;
      if (!(el instanceof HTMLElement) || !el.matches(`.goal-island-panel[data-state="${state}"]`)) return;
      for (const animation of el.getAnimations({ subtree: true })) { animation.pause(); animation.currentTime = time; }
      document.removeEventListener("animationstart", pauseMotion);
    });
  }, { state, time });
}

async function disableGoalPropertyRegistration(page: Page) {
  await page.route("**/goal-island.css", async route => {
    const response = await route.fetch();
    const source = await response.text();
    const declarations = source.match(/@property --goal-island-/g) ?? [];
    expect(declarations).toHaveLength(3);
    await route.fulfill({ response, body: source.replaceAll("@property --goal-island-", "@unknown --goal-island-") });
  });
}

async function expectBackgroundToCover(page: Page, owner: Locator) {
  const surface = owner.locator(":scope > .goal-island-surface");
  const [ownerBox, surfaceBox, background] = await Promise.all([
    owner.boundingBox(),
    surface.boundingBox(),
    surface.evaluate(el => {
      const style = getComputedStyle(el, "::before");
      return { color: style.backgroundColor, radius: style.borderRadius };
    }),
  ]);
  expect(ownerBox).not.toBeNull();
  expect(surfaceBox).not.toBeNull();
  expect(surfaceBox!.width).toBeCloseTo(ownerBox!.width, 1);
  expect(surfaceBox!.height).toBeCloseTo(ownerBox!.height, 1);
  expect(background.color).not.toBe("rgba(0, 0, 0, 0)");
  expect(background.radius).not.toBe("0px");

  const image = await page.screenshot({ clip: { x: ownerBox!.x + 5, y: ownerBox!.y + ownerBox!.height / 2, width: 1, height: 1 } });
  const pixel = await page.evaluate(async bytes => {
    const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: "image/png" }));
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const context = canvas.getContext("2d")!;
    context.drawImage(bitmap, 0, 0);
    return Array.from(context.getImageData(0, 0, 1, 1).data);
  }, Array.from(image));
  expect(pixel.slice(0, 3).every(channel => channel > 180)).toBe(true);
}

test("hero-to-conversation transitions keep the composer centered, preserve draft input, and fade the overview panel", async ({ context }) => {
  test.setTimeout(120_000);
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await installArchiveCatalog(page);
      let assignChat: (() => void) | undefined;
      const sentTo: string[] = [];
      await page.routeWebSocket("**/archive-events*", socket => socket.onMessage(raw => {
        const frame = JSON.parse(String(raw)) as { type: string; request_id: string; chat_id: string };
        if (frame.type === "new_chat") {
          assignChat = () => socket.send(JSON.stringify({ event: "attached", chat_id: "new-topic", request_id: frame.request_id }));
        }
        if (frame.type === "message") sentTo.push(frame.chat_id);
      }));
      await page.goto("/#/overview");
      await expect(page.getByTestId("mission-control-glass-panel")).toBeVisible();
      await page.evaluate(() => document.fonts.ready);
      const pause = await page.addStyleTag({ content: `
        :root::view-transition-group(session-composer) { animation-play-state: paused; animation-delay: -50ms; }
      ` });
      const composer = page.locator("[data-active-composer] .thread-composer-surface");
      const start = (await composer.boundingBox())!.y;
      const position = () => page.evaluate(() => {
        const style = getComputedStyle(document.documentElement, "::view-transition-group(session-composer)");
        return style.transform === "none" ? null : new DOMMatrix(style.transform).m42;
      });
      const input = composer.locator("textarea");
      await input.fill("How does this work?");
      const original = await input.elementHandle();
      await page.keyboard.press("Enter");
      await expect.poll(position).toBeGreaterThan(start);
      await expect(page.getByTestId("thread-message-region")).toContainText("How does this work?");
      await expect.poll(() => assignChat).toBeDefined();
      assignChat!();
      await expect.poll(() => sentTo).toEqual(["new-topic"]);
      await expect(page).toHaveURL(/new-topic$/);
      const mid = await position();
      expect(mid).toBeGreaterThan(start);
      expect(mid).toBeLessThan((await composer.boundingBox())!.y);
      await pause.evaluate(style => { style.textContent = ""; });
      await expect.poll(position).toBeNull();
      expect(await input.evaluate((current, before) => current === before, original)).toBe(true);
      await expect(input).toHaveValue("");
      expect(sentTo).toEqual(["new-topic"]);
      await input.fill("A follow-up for this topic");
      await page.getByTestId("topbar-new-chat-button").click();
      await expect(page).toHaveURL(/#\/new$/);
      await expect(input).toHaveValue("");
      expect(await original.evaluate(el => el.isConnected)).toBe(false);
    } finally {
      await page.close();
    }
  }

  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await installArchiveCatalog(page);
      await page.route("**/api/sessions/*/webui-thread?*", route => route.fulfill({ json: {
        schemaVersion: 3,
        projection: "events",
        page: { user_message_offset: 0, has_more_before: false, has_more_after: false, history_generation: "g" },
        events: [
          { event: "user_message", chat_id: "sample-0", projection_id: "p1", turn_id: "t1", starts_turn: true, text: "Review the outline" },
          { event: "message", chat_id: "sample-0", projection_id: "a1", turn_id: "t1", text: "Outline looks solid." },
        ],
      } }));
      await page.goto("/#/overview");
      await expect(page.getByTestId("mission-control-glass-panel")).toBeVisible();
      await page.evaluate(() => document.fonts.ready);

      const composer = page.locator("[data-active-composer] .thread-composer-surface");
      const startBox = (await composer.boundingBox())!;
      const startCenterX = startBox.x + startBox.width / 2;

      const pause = await page.addStyleTag({ content: `
        :root::view-transition-group(session-composer),
        :root[data-session-transition][data-session-hero]::view-transition-old(session-overview-panel) {
          animation-play-state: paused !important;
          animation-delay: -60ms !important;
        }
      ` });

      await page.getByRole("button", { name: "Review the outline", exact: true }).click();

      await page.waitForFunction(() => getComputedStyle(document.documentElement,
        "::view-transition-group(session-composer)").transform !== "none");
      const snapshot = await page.evaluate(() => {
        const image = getComputedStyle(document.documentElement, "::view-transition-new(session-composer)");
        const composerGroup = getComputedStyle(document.documentElement, "::view-transition-group(session-composer)");
        const overviewOld = getComputedStyle(document.documentElement, "::view-transition-old(session-overview-panel)");
        const matrix = new DOMMatrix(composerGroup.transform);
        const width = Number.parseFloat(composerGroup.width);
        return {
          objectPosition: image.objectPosition,
          oldForm: getComputedStyle(document.documentElement, "::view-transition-old(session-composer)").display,
          centerX: matrix.m41 + width / 2,
          y: matrix.m42,
          overviewAnimation: overviewOld.animationName,
          overviewOpacity: Number.parseFloat(overviewOld.opacity),
        };
      });

      expect(snapshot.objectPosition).toBe("50% 0%");
      expect(snapshot.oldForm).toBe("none");
      expect(Math.abs(snapshot.centerX - startCenterX)).toBeLessThan(3);
      expect(snapshot.y).toBeGreaterThan(startBox.y);
      expect(snapshot.overviewAnimation).toBe("session-overview-out");
      expect(snapshot.overviewOpacity).toBeGreaterThan(0);
      expect(snapshot.overviewOpacity).toBeLessThan(1);

      await pause.evaluate(style => { style.textContent = ""; });
      await expect.poll(() => page.evaluate(() => document.documentElement.hasAttribute("data-session-transition"))).toBe(false);

      // Return to Hero Overview and verify transition runs and cleans up.
      await page.getByTestId("topbar-overview-button").click();
      await expect(page.getByTestId("mission-control-glass-panel")).toBeVisible();
      await expect.poll(() => page.evaluate(() => document.documentElement.hasAttribute("data-session-transition"))).toBe(false);
    } finally {
      await page.close();
    }
  }
});

test("selection quoting, blocked/cancelled/long goals, rapid navigation, and workbench transitions preserve drafts and layout", async ({ context }) => {
  test.setTimeout(120_000);
  {
    const page = await context.newPage();
    try {
      await installPreview(page);
      await page.goto("/browser/fixture.html?case=session-transition");
      const paragraphs = page.locator("[data-assistant-selectable] p");
      // The plain-text fallback has no paragraphs until the Markdown renderer loads.
      await paragraphs.first().waitFor({ state: "attached" });
      const start = paragraphs.nth(20);
      const end = paragraphs.nth(22);
      const add = page.getByRole("button", { name: "Add quote and keep reading" });
      await expect(start).toBeInViewport();
      await start.hover({ position: { x: 24, y: 10 } });
      await page.mouse.down();
      await start.hover({ position: { x: 120, y: 10 } });
      await expect(start.locator('[data-ink="selection"] rect')).toHaveAttribute("rx", "4");
      await expect(add).toBeHidden();
      await end.hover({ position: { x: 120, y: 10 } });
      const ink = page.locator('[data-ink="selection"] rect');
      await expect(ink).toHaveCount(3);
      await expect(add).toBeHidden();
      await page.mouse.up();
      await expect(add).toBeVisible();
      await expect(ink).toHaveCount(3);
      const middle = paragraphs.nth(21);
      expect((await ink.nth(1).boundingBox())!.width).toBeLessThan((await middle.boundingBox())!.width);
      await add.click();
      await expect(page.locator('[data-ink="quote"] rect')).toHaveCount(3);
      await page.evaluate(() => localStorage.clear());
    } finally {
      await page.close();
    }
  }

  {
    const page = await context.newPage();
    try {
      await installPreview(page);
      await page.goto("/browser/fixture.html?case=session-transition");
      const input = page.getByLabel("Message input");
      const quotes = page.getByLabel("Quoted context");
      const lines = page.locator("[data-assistant-selectable] p");
      const pick = async (line: number, ask = false) => {
        const passage = lines.nth(line);
        await passage.click({ clickCount: 3 });
        await page.getByRole("button", { name: ask ? "Ask about selection" : "Add quote and keep reading" }).click();
      };
      await input.fill("Compare these");
      await pick(1);
      const firstInk = lines.nth(1).locator(".selection-ink rect");
      await expect(firstInk).toHaveAttribute("rx", "4");
      await expect(input).not.toBeFocused();
      await pick(1);
      await pick(24, true);
      await expect(input).toBeFocused();
      await expect(quotes.getByRole("button", { name: /Remove quote/ })).toHaveCount(2);
      await select(page, "cold");
      await expect(quotes).toBeHidden();
      await select(page, "plain");
      await expect(input).toHaveValue("Compare these");
      await quotes.getByRole("button", { name: /A long conversation/ }).first().click();
      await expect(lines.nth(1)).toBeInViewport();
      await expect(firstInk).toBeVisible();
      await lines.nth(1).evaluate(p => { p.style.maxWidth = "20ch"; });
      await expect(firstInk.nth(1)).toHaveAttribute("rx", "4");
      await page.getByRole("button", { name: "Remove quote 1" }).click();
      await expect(firstInk).toHaveCount(0);
      await expect(lines.nth(24).locator(".selection-ink rect")).toHaveAttribute("rx", "4");
      await quotes.getByRole("button", { name: /A long conversation/ }).click();
      await expect(lines.nth(24)).toBeInViewport();
      await page.evaluate(() => localStorage.clear());
    } finally {
      await page.close();
    }
  }

  {
    const page = await context.newPage();
    try {
      await installPreview(page);
      await page.goto("/browser/fixture.html?case=session-transition");
      await select(page, "goal");
      await page.getByRole("button", { name: "Show full goal" }).click();
      const dialog = page.getByRole("dialog", { name: "Goal", exact: true });
      const body = dialog.locator(".goal-island-body");
      await body.evaluate(el => { el.scrollTop = el.scrollHeight; });
      expect(await body.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
      await page.getByRole("button", { name: "Block goal" }).evaluate(button => (button as HTMLButtonElement).click());
      await expect(page.getByRole("status", { name: "Blocked: Waiting for a workspace permission decision." })).toBeVisible();
      await expect.poll(() => body.evaluate(el => el.scrollTop)).toBe(0);
      await expect(dialog.locator(".goal-island-status-icon")).toBeVisible();
      await expect(body.getByText("Waiting for a workspace permission decision.", { exact: true })).toBeVisible();
      await expect.poll(() => body.evaluate(el => {
        const reason = el.querySelector(".goal-island-reason");
        return !!reason && reason.getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom;
      })).toBe(true);
      await page.keyboard.press("Escape");
      await select(page, "plain");
      await expect(page.locator(".goal-island")).toHaveCount(0);
      await select(page, "goal");
      await expect(page.locator('.goal-island[data-goal-status="blocked"]')).toBeVisible();
      await page.getByRole("button", { name: "Clear goal" }).click();
      await expect(page.locator(".goal-island")).toHaveCount(0);
    } finally {
      await page.close();
    }
  }

  for (const { width, topic } of [{ width: 1440, topic: "goal" }, { width: 390, topic: "blocked" }]) {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width, height: 844 });
      await installPreview(page);
      await page.goto("/browser/fixture.html?case=session-transition&cancel-goal");
      await select(page, topic);
      await page.getByRole("textbox").fill("Keep this draft");
      await page.getByRole("button", { name: "Show full goal" }).click();
      const dialog = page.getByRole("dialog", { name: "Goal", exact: true });
      await dialog.evaluate(async el => { await Promise.all(el.getAnimations({ subtree: true }).map(animation => animation.finished)); });
      const cancel = dialog.getByRole("button", { name: "Cancel goal", exact: true });
      const panelBounds = await dialog.boundingBox();
      const buttonBounds = await cancel.boundingBox();
      expect(buttonBounds!.y).toBeGreaterThanOrEqual(panelBounds!.y);
      expect(buttonBounds!.y + buttonBounds!.height).toBeLessThanOrEqual(panelBounds!.y + panelBounds!.height);
      await cancel.focus();
      await page.keyboard.press("Enter");
      const confirmDialog = page.getByRole("alertdialog", { name: "Cancel this goal?" });
      await expect(confirmDialog).toBeVisible();
      await confirmDialog.getByRole("button", { name: "Cancel goal", exact: true }).click();
      await expect(confirmDialog).toHaveCount(0);
      const confirm = page.getByRole("button", { name: "Confirm cancellation", exact: true });
      await expect(confirm).toBeEnabled();
      await confirm.click();
      await expect(page.locator(".goal-island")).toHaveCount(0);
      await expect(page.getByRole("textbox")).toHaveValue("Keep this draft");
      expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);
    } finally {
      await page.close();
    }
  }

  for (const viewport of [{ width: 390, height: 844 }, { width: 844, height: 390 }]) {
    const page = await context.newPage();
    try {
      await page.setViewportSize(viewport);
      await installPreview(page);
      await page.goto("/browser/fixture.html?case=session-transition&long-goal");
      await select(page, "goal");
      await page.getByRole("button", { name: "Show full goal" }).click();
      const dialog = page.getByRole("dialog", { name: "Goal", exact: true });
      await dialog.evaluate(async el => { await Promise.all(el.getAnimations({ subtree: true }).map(animation => animation.finished)); });
      const bounds = await dialog.evaluate(el => {
        const title = el.querySelector(".goal-island-summary")!.getBoundingClientRect();
        const body = el.querySelector(".goal-island-body")!;
        const paragraph = body.querySelector("p")!;
        return { titleBottom: title.bottom, panel: el.getBoundingClientRect().toJSON(), body: body.getBoundingClientRect().toJSON(), lineHeight: Number.parseFloat(getComputedStyle(paragraph).lineHeight) };
      });
      expect(bounds.panel.height).toBeLessThanOrEqual(viewport.height / 4);
      expect(bounds.body.height).toBeGreaterThanOrEqual(bounds.lineHeight);
      expect(bounds.titleBottom).toBeLessThanOrEqual(bounds.body.top);
      expect(bounds.body.bottom).toBeLessThanOrEqual(bounds.panel.bottom);
      const body = dialog.locator(".goal-island-body");
      await body.hover();
      await page.mouse.wheel(0, 10_000);
      await expect(body).toHaveAttribute("data-overflow-top");
      await expect(body).not.toHaveAttribute("data-overflow-bottom");
    } finally {
      await page.close();
    }
  }

  {
    const page = await context.newPage();
    try {
      await installPreview(page);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      await page.route("**/api/sessions/websocket%3Acold/webui-thread?*", async route => { await gate; await route.fallback(); });
      await page.goto("/browser/fixture.html?case=session-transition");
      await expect(page.getByText("Question for plain", { exact: true })).toBeVisible();
      await page.evaluate(() => {
        const buttons = [...document.querySelectorAll<HTMLButtonElement>("nav button")];
        for (const name of ["goal", "tasks", "plain", "cold"]) buttons.find(button => button.textContent === name)!.click();
      });
      await expect(page.locator("main[data-session]")).toHaveAttribute("data-session", "cold");
      await expect(page.getByRole("status", { name: "Loading conversation" })).toBeVisible();
      await page.getByRole("textbox").fill("Cold draft remains editable");
      release();
      await expect(page.getByText("Question for cold", { exact: true })).toBeVisible();
      await expect(page.getByRole("textbox")).toHaveValue("Cold draft remains editable");
      await expect(page.locator("main[data-session]")).toHaveAttribute("data-session", "cold");
    } finally {
      await page.close();
    }
  }
  {
    const page = await context.newPage();
    try {
      await page.setViewportSize({ width: 1440, height: 900 });
      await installPreview(page);
      await page.goto("/browser/fixture.html?case=session-transition&workbench");
      const pane = page.getByTestId("workbench-pane-goal");
      const transcript = pane.getByTestId("thread-message-region");
      const composer = page.getByTestId("active-pane-composer");
      const input = composer.getByRole("textbox");
      await transcript.waitFor();
      const original = (await composer.boundingBox())!;
      expect(await transcript.evaluate(el => el.getBoundingClientRect().bottom)).toBeGreaterThan(original.y + 50);
      await input.fill("Draft line\n".repeat(6));
      await expect.poll(async () => (await composer.boundingBox())!.height).toBeGreaterThan(original.height + 50);
      await transcript.evaluate(el => { el.scrollTop = el.scrollHeight; });
      const lastLine = transcript.getByText("A long conversation stays at its reading position.", { exact: true }).last();
      await expect.poll(async () => (await lastLine.evaluate(el => el.getBoundingClientRect().bottom)) - (await composer.boundingBox())!.y)
        .toBeLessThanOrEqual(0);
    } finally {
      await page.close();
    }
  }
  {
    const page = await context.newPage();
    try {
      await installPreview(page);
      await page.goto("/browser/fixture.html?case=session-transition&workbench&topic=plain");
      await expect(page.getByText("Question for plain", { exact: true })).toBeVisible();
      for (const topic of ["goal", "tasks", "goal", "plain"]) {
        const sample = await page.evaluate(async topic => {
          const pane = () => document.querySelector<HTMLElement>(".workbench-pane")!;
          const start = document.startViewTransition.bind(document);
          const ready = new Promise<void>((resolve, reject) => {
            document.startViewTransition = callback => {
              const transition = start(callback);
              void transition.ready.then(resolve, reject);
              return transition;
            };
          });
          const button = [...document.querySelectorAll("nav button")].find(el => el.textContent === topic) as HTMLButtonElement;
          button.click();
          await ready;
          document.startViewTransition = start;
          const viewport = pane().querySelector<HTMLElement>(".thread-message-viewport, .thread-empty-region")!;
          const viewportStyle = getComputedStyle(viewport);
          return {
            newWidth: pane().offsetWidth,
            viewportWidth: viewport.offsetWidth,
            incomingAnimation: viewportStyle.animationName,
            viewTransitionName: viewportStyle.viewTransitionName,
            paneMotion: [...document.querySelectorAll(".workbench-pane")].some(el => el.getAnimations().length > 0),
          };
        }, topic);
        expect(sample.paneMotion).toBe(false);
        expect(sample.incomingAnimation).toBe("session-thread-in");
        expect(sample.viewTransitionName).toBe("none");
        expect(Math.abs(sample.viewportWidth - sample.newWidth)).toBeLessThanOrEqual(1);
        await expect.poll(() => page.evaluate(() => document.documentElement.hasAttribute("data-session-transition"))).toBe(false);
      }
    } finally {
      await page.close();
    }
  }
});

test("session motion, goal notch collapse/interruption, and unregistered property fallback work across widths and themes", async ({ context }) => {
  test.setTimeout(120_000);
  for (const dark of [false, true]) {
    for (const width of [320, 390, 1440]) {
      const page = await context.newPage();
      try {
        await page.setViewportSize({ width, height: 844 });
        await installPreview(page);
        await page.goto(`/browser/fixture.html?case=session-transition${dark ? "&dark" : ""}`);
        await expect(page.getByText("Question for plain", { exact: true })).toBeVisible();
        await select(page, "goal");
        await expect(page.getByRole("status", { name: "Goal: Keep the composer stable", exact: true })).toBeVisible();
        await select(page, "tasks");
        await select(page, "plain");
        await page.getByRole("textbox").fill("Plain draft");
        const composer = await page.locator(".thread-composer-surface").boundingBox();
        const toolbar = await page.locator(".thread-composer-footer").boundingBox();
        const input = await page.locator(".thread-composer-input").boundingBox();
        expect(input!.y).toBeGreaterThan(0);
        expect(toolbar!.y + toolbar!.height).toBeLessThanOrEqual(844);
        expect((await page.getByTestId("thread-message-region").boundingBox())!.height).toBeGreaterThan(100);

        const sample = await page.evaluate(async () => {
          const start = document.startViewTransition.bind(document);
          let ready!: () => void;
          const captured = new Promise<void>(resolve => { ready = resolve; });
          document.startViewTransition = callback => {
            const transition = start(callback);
            void transition.ready.then(ready);
            return transition;
          };
          const goal = [...document.querySelectorAll("nav button")].find(button => button.textContent === "goal") as HTMLButtonElement;
          goal.click();
          await captured;
          document.startViewTransition = start;
          const animations = document.getAnimations();
          const frames = animations
            .filter(animation => animation.effect instanceof KeyframeEffect && animation.effect.pseudoElement)
            .map(animation => ({
              target: (animation.effect as KeyframeEffect).pseudoElement,
              keyframes: (animation.effect as KeyframeEffect).getKeyframes(),
            }));
          for (const animation of animations) { animation.pause(); animation.currentTime = 100; }
          await new Promise(requestAnimationFrame);
          const transform = getComputedStyle(document.documentElement, "::view-transition-group(session-input)").transform;
          const inputMatrix = new DOMMatrix(transform);
          const frameHeight = Number.parseFloat(getComputedStyle(document.documentElement, "::view-transition-group(session-composer)").height);
          const viewport = document.querySelector<HTMLElement>(".thread-message-viewport")!;
          const viewportStyle = getComputedStyle(viewport);
          const threadIn = viewportStyle.opacity;
          const threadAnimation = viewportStyle.animationName;
          const threadTransitionName = viewportStyle.viewTransitionName;
          for (const animation of animations) animation.play();
          return { frames, scale: [inputMatrix.a, inputMatrix.d], frameHeight, threadIn: Number(threadIn), threadAnimation, threadTransitionName };
        });
        expect(sample.scale).toEqual([1, 1]);
        expect(Math.abs(sample.frameHeight - composer!.height)).toBeLessThanOrEqual(1);
        expect(sample.threadAnimation).toBe("session-thread-in");
        expect(sample.threadTransitionName).toBe("none");
        expect(sample.threadIn).toBeGreaterThan(0);
        expect(sample.threadIn).toBeLessThan(1);
        await expect.poll(() => page.evaluate(() => document.documentElement.hasAttribute("data-session-transition"))).toBe(false);
        const goalInput = await page.locator(".thread-composer-input").boundingBox();
        const goalToolbar = await page.locator(".thread-composer-footer").boundingBox();
        expect(Math.abs(goalInput!.y - input!.y)).toBeLessThanOrEqual(1);
        expect(Math.abs(goalToolbar!.y - toolbar!.y)).toBeLessThanOrEqual(1);
        await page.getByRole("textbox").fill("Goal draft\nsecond line\nthird line");
        await select(page, "tasks");
        await page.getByRole("textbox").fill("Tasks draft");
        await select(page, "plain");
        await expect(page.getByRole("textbox")).toHaveValue("Plain draft");
        await select(page, "goal");
        await expect(page.getByRole("textbox")).toHaveValue("Goal draft\nsecond line\nthird line");
        expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth)).toBe(false);

        await select(page, "together");
        await page.getByRole("textbox").fill("Draft beside a running task");
        const beforeOpen = await page.locator(".thread-composer-surface").boundingBox();
        const goalTrigger = page.getByRole("button", { name: "Show full goal" });
        const footerGoal = width < 768;
        const placement = page.locator(`[data-goal-placement="${footerGoal ? "footer" : "header"}"]`);
        await expect(placement.getByRole("button", { name: "Show full goal" })).toBeVisible();
        const island = await goalTrigger.boundingBox();
        const controls = await page.locator('[data-header-controls="end"]').boundingBox();
        expect(island!.y + island!.height < controls!.y || island!.y >= controls!.y + controls!.height || island!.x + island!.width <= controls!.x).toBe(true);
        await page.getByRole("button", { name: "Show full goal" }).click();
        const dialog = page.getByRole("dialog", { name: "Goal", exact: true });
        await expect(dialog).toBeVisible();
        await expect(dialog).toContainText("Verify session navigation with real components.");
        await dialog.evaluate(async el => { await Promise.all(el.getAnimations({ subtree: true }).map(animation => animation.finished)); });
        if (!footerGoal) {
          expect(await dialog.locator(":scope > .goal-island-surface").evaluate(el => getComputedStyle(el, "::before").backdropFilter)).toContain("blur(20px)");
        }
        const panel = await dialog.boundingBox();
        if (footerGoal) expect(panel!.y + panel!.height).toBeLessThanOrEqual(island!.y);
        const inset = footerGoal ? 12 : 24;
        expect(panel!.x).toBeGreaterThanOrEqual(inset);
        expect(panel!.x + panel!.width).toBeLessThanOrEqual(width - inset);
        expect(panel!.y + panel!.height).toBeLessThan(844);
        expect(panel!.height).toBeLessThanOrEqual(844 / 4);
        const heading = dialog.getByRole("heading", { name: "Keep the composer stable" });
        const headingPosition = await heading.boundingBox();
        if (width < 768) {
          expect(headingPosition!.y).toBeGreaterThanOrEqual(controls!.y + controls!.height);
          expect(await page.locator('[data-header-controls="end"] button').evaluateAll(buttons => buttons.every(button => {
            const rect = button.getBoundingClientRect();
            return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
          }))).toBe(true);
        }
        const typography = await dialog.evaluate(el => {
          const title = getComputedStyle(el.querySelector("h2")!);
          const body = getComputedStyle(el.querySelector(".goal-island-document p")!);
          return { title: Number.parseFloat(title.fontSize), body: Number.parseFloat(body.fontSize), titleFont: title.fontFamily, bodyFont: body.fontFamily };
        });
        expect(typography.title).toBeGreaterThan(typography.body);
        expect(typography.titleFont).toBe(typography.bodyFont);
        const scrollBody = page.locator(".goal-island-body");
        expect(await scrollBody.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
        await expect(scrollBody).toHaveAttribute("data-overflow-bottom");
        await scrollBody.hover();
        await page.mouse.wheel(0, 10_000);
        await expect(scrollBody).toHaveAttribute("data-overflow-top");
        await expect(scrollBody).not.toHaveAttribute("data-overflow-bottom");
        expect(await heading.boundingBox()).toEqual(headingPosition);
        await page.keyboard.press("Escape");
        await expect(dialog).not.toBeVisible();
        await expect(page.getByRole("textbox")).toBeFocused();
        expect(await page.locator(".thread-composer-surface").boundingBox()).toEqual(beforeOpen);
        await expect(page.getByRole("textbox")).toHaveValue("Draft beside a running task");

        await select(page, "blocked");
        await expect(placement).toHaveAttribute("data-goal-status", "blocked");
        await page.getByRole("button", { name: "Show full goal" }).click();
        await expect(dialog.locator(".goal-island-reason p")).toHaveText("Waiting for a workspace permission decision.");
        const reasonColor = await dialog.locator(".goal-island-reason p").evaluate(el => getComputedStyle(el).color);
        expect(await dialog.locator(".goal-island-status-icon").evaluate(el => getComputedStyle(el).color)).toBe(reasonColor);
        if (footerGoal) await goalTrigger.click();
        else await page.getByRole("textbox").click();
        await expect(dialog).not.toBeVisible();

        await page.emulateMedia({ reducedMotion: "reduce", contrast: "more" });
        await page.getByRole("button", { name: "Show full goal" }).click();
        await expect(dialog).toBeVisible();
        const surface = footerGoal ? dialog : dialog.locator(":scope > .goal-island-surface");
        expect(await surface.evaluate(el => getComputedStyle(el, "::before").backdropFilter)).toBe("none");
        await page.keyboard.press("Escape");
        await select(page, "plain");
        await expect(page.getByRole("textbox")).toHaveValue("Plain draft");
        await page.getByRole("button", { name: "Stream reply" }).click();
        await expect(page.getByText("Live reply continues", { exact: true })).toBeVisible();
        await page.evaluate(() => localStorage.clear());
      } finally {
        await page.close();
      }
    }
  }

  for (const width of [390, 1440]) {
    {
      const page = await context.newPage();
      try {
        await page.setViewportSize({ width, height: 844 });
        await installPreview(page);
        await page.goto("/browser/fixture.html?case=session-transition&workbench");
        const placement = page.locator(`[data-goal-placement="${width < 768 ? "footer" : "header"}"]`);
        await expect(placement).toHaveCount(1);
        await expect(page.getByTestId("active-pane-composer").getByRole("textbox")).toBeVisible();
        await page.getByRole("button", { name: "Show full goal" }).click();
        await expect(page.getByRole("dialog", { name: "Goal", exact: true })).toBeVisible();
        await page.getByRole("button", { name: "blocked", exact: true }).click();
        await expect(page.getByRole("dialog", { name: "Goal", exact: true })).toHaveCount(0);
        await expect(placement).toHaveAttribute("data-goal-status", "blocked");
        await page.getByRole("button", { name: "Show full goal" }).click();
        await expect(page.getByRole("dialog", { name: "Goal", exact: true })).toContainText("Waiting for a workspace permission decision.");
        const panel = await page.getByRole("dialog", { name: "Goal", exact: true }).boundingBox();
        expect(panel!.x).toBeGreaterThanOrEqual(0);
        expect(panel!.x + panel!.width).toBeLessThanOrEqual(width);
        expect(panel!.height).toBeLessThanOrEqual(844 / 4);
        if (width < 768) await placement.getByRole("button", { name: "Show full goal" }).click();
        else await page.getByTestId("active-pane-composer").getByRole("textbox").click();
        await expect(page.getByRole("dialog", { name: "Goal", exact: true })).toHaveCount(0);
      } finally {
        await page.close();
      }
    }
    {
      const page = await context.newPage();
      try {
        await page.setViewportSize({ width, height: 844 });
        await installPreview(page);
        await page.goto("/browser/fixture.html?case=session-transition");
        await select(page, "goal");
        const trigger = page.getByRole("button", { name: "Show full goal" });
        const input = page.getByRole("textbox");
        await input.fill("Keep editing after closing the goal");
        const compact = await trigger.boundingBox();
        await trigger.click();
        if (width < 768) {
          const details = page.getByRole("dialog", { name: "Goal", exact: true });
          await expect(details).toBeVisible();
          await page.keyboard.press("Escape");
          await expect(details).toHaveCount(0);
          expect(await trigger.boundingBox()).toEqual(compact);
          await expect(input).toBeFocused();
          await expect(input).toHaveValue("Keep editing after closing the goal");
        } else {
          const panel = page.locator(".goal-island-panel");
          await panel.evaluate(async el => { await Promise.all(el.getAnimations({ subtree: true }).map(animation => animation.finished)); });
          const expanded = await panel.locator(":scope > .goal-island-surface").boundingBox();
          await armGoalMotionFreeze(page, "closed", 0);
          await input.click();
          await expect(panel).toHaveAttribute("data-state", "closed");
          await expect.poll(() => panel.evaluate(el => el.getAnimations().some(animation => animation.playState === "paused"))).toBe(true);
          await panel.evaluate(el => { for (const animation of el.getAnimations({ subtree: true })) animation.currentTime = 120; });
          const surface = panel.locator(":scope > .goal-island-surface");
          const middle = await surface.boundingBox();
          const layout = await surface.evaluate(el => ({ width: el.clientWidth, height: el.clientHeight }));
          expect(Math.abs(layout.width - expanded!.width)).toBeLessThan(1);
          expect(Math.abs(layout.height - expanded!.height)).toBeLessThan(1);
          expect(middle!.height).toBeGreaterThan(compact!.height);
          expect(middle!.height).toBeLessThan(expanded!.height);
          expect(middle!.width).toBeGreaterThan(compact!.width);
          expect(middle!.width).toBeLessThan(expanded!.width);
          expect(await trigger.evaluate(el => getComputedStyle(el).opacity)).toBe("0");
          await expect(input).toBeFocused();
          await expect(input).toHaveValue("Keep editing after closing the goal");
          await panel.evaluate(el => { for (const animation of el.getAnimations({ subtree: true })) animation.finish(); });
          await expect(panel).toHaveCount(0);
          await expect(trigger).toBeVisible();
          expect(await trigger.evaluate(el => getComputedStyle(el).opacity)).toBe("1");
          await expect(input).toBeFocused();
        }
      } finally {
        await page.close();
      }
    }
  }
  {
    const page = await context.newPage();
    try {
      await installPreview(page);
      await page.goto("/browser/fixture.html?case=session-transition");
      await select(page, "goal");
      const trigger = page.getByRole("button", { name: "Show full goal" });
      const panel = page.locator(".goal-island-panel");
      const surface = panel.locator(":scope > .goal-island-surface");
      const input = page.getByRole("textbox");
      await input.fill("Interruptible goal details");
      await armGoalMotionFreeze(page, "open", 150);
      await trigger.click();
      await expect.poll(() => panel.evaluate(el => el.getAnimations().some(animation => animation.playState === "paused"))).toBe(true);
      const opening = await surface.boundingBox();
      await armGoalMotionFreeze(page, "closed", 0);
      await page.keyboard.press("Escape");
      await expect(panel).toHaveAttribute("data-state", "closed");
      await expect.poll(() => panel.evaluate(el => el.getAnimations().some(animation => animation.playState === "paused"))).toBe(true);
      const closingStart = await surface.boundingBox();
      expect(Math.abs(closingStart!.width - opening!.width)).toBeLessThan(1);
      expect(Math.abs(closingStart!.height - opening!.height)).toBeLessThan(1);
      await panel.evaluate(el => { for (const animation of el.getAnimations({ subtree: true })) animation.currentTime = 120; });
      const closing = await surface.boundingBox();
      await armGoalMotionFreeze(page, "open", 0);
      await trigger.click();
      await expect(panel).toHaveAttribute("data-state", "open");
      await expect.poll(() => panel.evaluate(el => el.getAnimations().some(animation => animation.playState === "paused"))).toBe(true);
      const reopening = await surface.boundingBox();
      expect(Math.abs(reopening!.width - closing!.width)).toBeLessThan(1);
      expect(Math.abs(reopening!.height - closing!.height)).toBeLessThan(1);
      await panel.evaluate(el => { for (const animation of el.getAnimations({ subtree: true })) animation.finish(); });
      await page.keyboard.press("Escape");
      await expect(panel).toHaveCount(0);
      await expect(input).toBeFocused();
      await expect(input).toHaveValue("Interruptible goal details");
    } finally {
      await page.close();
    }
  }

  // Goal background covers content without @property registration (merged from goal-island-background.spec.ts)
  for (const reducedMotion of ["no-preference", "reduce"] as const) {
    const page = await context.newPage();
    try {
      await page.emulateMedia({ reducedMotion });
      await page.addInitScript(() => { localStorage.setItem("nanobot.locale", "en"); });
      await disableGoalPropertyRegistration(page);
      await page.goto("/browser/fixture.html?case=session-transition&preview&topic=goal");
      await page.addStyleTag({ content: '[data-testid="thread-header"] { background: black !important; }' });

      const trigger = page.getByRole("button", { name: "Show full goal" });
      await expect(trigger).toBeVisible();
      await page.locator(".goal-island").evaluate(async el => { await Promise.all(el.getAnimations().map(animation => animation.finished)); });
      await expectBackgroundToCover(page, trigger);

      await trigger.click();
      const panel = page.getByRole("dialog", { name: "Goal", exact: true });
      await expect(panel).toBeVisible();
      await panel.evaluate(async el => { await Promise.all(el.getAnimations({ subtree: true }).map(animation => animation.finished)); });
      await expectBackgroundToCover(page, panel);

      await page.keyboard.press("Escape");
      await expect(panel).toHaveCount(0);
      await expectBackgroundToCover(page, trigger);
    } finally {
      await page.close();
    }
  }
});

test.describe("touch message actions", () => {
  test.use({ hasTouch: true, isMobile: true, viewport: { width: 390, height: 844 } });

  test("keeps quote actions in the toolbar and opens message navigation without a hardware keyboard", async ({ context }) => {
    {
      const page = await context.newPage();
      try {
        await installPreview(page);
        await page.goto("/browser/fixture.html?case=session-transition");
        const paragraphs = page.locator("[data-assistant-selectable] p");
        await paragraphs.first().waitFor({ state: "attached" });
        const line = paragraphs.nth(20);
        const input = page.getByLabel("Message input");
        const toolbar = page.locator(".thread-composer-meta");
        const ask = toolbar.getByRole("button", { name: "Ask about selection" });
        const model = toolbar.getByText("Set up model");
        await expect(line).toBeInViewport();
        await expect(model).toBeVisible();
        const before = await input.boundingBox();
        const selectText = (end: number) => line.evaluate((p, n) => {
          const text = p.firstChild!;
          window.getSelection()!.setBaseAndExtent(text, 0, text, n);
        }, end);
        await selectText(6);
        await expect(ask).toBeVisible();
        await expect(model).toBeHidden();
        const capsule = toolbar.locator("[data-selection-follow-up]");
        await expect(capsule).toHaveCSS("backdrop-filter", "none");
        await expect(capsule).not.toHaveAttribute("data-lg-refract");
        await page.evaluate(() => { document.documentElement.dataset.themeStyle = "sunset"; });
        await expect(capsule).toHaveCSS("backdrop-filter", /blur\(/);
        await expect(capsule).toHaveAttribute("data-lg-refract", "");
        await page.evaluate(() => { delete document.documentElement.dataset.themeStyle; });
        await expect(capsule).toHaveCSS("backdrop-filter", "none");
        await expect(capsule).not.toHaveAttribute("data-lg-refract");
        expect(await input.boundingBox()).toEqual(before);
        await selectText(19);
        const top = (await line.boundingBox())!.y;
        await page.mouse.move(170, 350);
        await page.mouse.wheel(0, -50);
        await expect.poll(async () => (await line.boundingBox())!.y).toBeGreaterThan(top);
        await page.setViewportSize({ width: 390, height: 839 });
        await toolbar.getByRole("button", { name: "Add quote and keep reading" }).tap();
        await expect(input).not.toBeFocused();
        await expect(page.getByLabel("Quoted context")).toContainText("A long conversation");
        await expect(ask).toBeHidden();
        await expect(model).toBeVisible();
        await selectText(6);
        await expect(ask).toBeVisible();
        await page.evaluate(() => getSelection()?.removeAllRanges());
        await expect(ask).toBeHidden();
        await expect(model).toBeVisible();
        await selectText(6);
        await ask.tap();
        await expect(input).toBeFocused();
        await expect(ask).toBeHidden();
      } finally {
        await page.close();
      }
    }

    {
      const page = await context.newPage();
      try {
        await installPreview(page);
        await page.route("**/api/session-search", route => {
          expect(route.request().postDataJSON()).toEqual({ query: "question for plain", chatIds: ["plain"], mode: "messages" });
          return route.fulfill({ json: { matches: [
            { chatId: "plain", messageId: "plain-prompt", preview: "Question for plain", cursor: "c", generation: "g" },
          ] } });
        });
        await page.goto("/browser/fixture.html?case=session-transition");
        const dialog = page.getByRole("dialog", { name: "My messages" });
        const search = dialog.getByRole("combobox", { name: "Search messages" });
        const hit = page.locator('[data-search-hit-id="plain-prompt"] > div');
        const ink = hit.locator('[data-ink="search"]');
        for (const keyboard of [false, true]) {
          await page.getByRole("button", { name: "Message navigation" }).tap();
          await search.fill("Question for plain");
          await expect(dialog.getByRole("listbox")).toHaveAttribute("aria-busy", "false");
          if (keyboard) await search.press("Enter");
          else await dialog.getByRole("option", { name: /Jump to message: Question for plain/ }).tap();
          await expect(dialog).not.toBeVisible();
          await expect(hit.getByText("Question for plain", { exact: true })).toBeInViewport();
          await expect(ink.locator("rect").first()).toBeInViewport();
          if (keyboard) await expect(hit).toBeFocused();
          else {
            await expect(hit).not.toBeFocused();
            await expect(ink).toHaveCount(0);
          }
        }
      } finally {
        await page.close();
      }
    }
  });
});
