import { expect, test } from "@playwright/test";

test("reading idle conversations keeps them active in this tab until eight hours after selection", async ({ page }) => {
  const topics = [
    { id: "release", title: "Release notes", prompt: "What changed in this release?", answer: "The release notes are ready for review." },
    { id: "guide", title: "Onboarding guide", prompt: "Where should new teammates start?", answer: "Start with the onboarding checklist." },
  ];
  const sessions = topics.map(({ id, title, prompt }) => ({ key: `websocket:${id}`, title, preview: prompt,
    created_at: "2025-01-02T10:00:00Z", updated_at: "2025-01-02T10:05:00Z" }));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  const context = page.context();
  await context.addInitScript(() => localStorage.setItem("nanobot.locale", "en"));
  await page.clock.install({ time: new Date("2025-02-01T08:00:00Z") });
  await context.route("**/webui/bootstrap*", route => route.fulfill({ json: {
    token: "fixture", api_token: "fixture", ws_path: "/dialogue-events", expires_in: 300,
    terminal: { webui: { capabilities: ["webui.core.v1"] } },
  } }));
  await context.routeWebSocket("**/dialogue-events*", () => {});
  await context.route("**/api/**", route => {
    const { pathname, searchParams } = new URL(route.request().url());
    if (pathname === "/api/sessions") return route.fulfill({ json: searchParams.has("view")
      ? { keys: sessions.map(s => s.key) } : { sessions: searchParams.get("archived") === "true" ? [] : sessions } });
    if (pathname.endsWith("/webui-thread")) {
      const topic = topics.find(t => decodeURIComponent(pathname).includes(`/websocket:${t.id}/`))!;
      return route.fulfill({ json: { schemaVersion: 3, projection: "events", events: [
        { event: "user_message", chat_id: topic.id, projection_id: "prompt", turn_id: "turn", starts_turn: true, text: topic.prompt },
        { event: "message", chat_id: topic.id, projection_id: "answer", turn_id: "turn", text: topic.answer },
      ] } });
    }
    if (pathname === "/api/webui/sidebar-state") return route.fulfill({ json: {} });
    return route.fulfill({ status: 404, json: {} });
  });

  const [release, guide] = topics;
  const read = async (topic: typeof release) => {
    await expect(page).toHaveURL(new RegExp(`${topic.id}$`));
    await expect(page.getByText(topic.answer, { exact: true })).toBeVisible();
  };
  const select = async (topic: typeof release) => {
    await page.getByTestId("topbar-session-switcher").click();
    await page.getByRole("menuitem", { name: new RegExp(topic.title) }).click();
    await read(topic);
  };
  const panel = page.getByRole("region", { name: "Active conversations" });
  const viewed = (title: string) => panel.getByRole("button", { name: `${title} Recently viewed` });
  await page.goto("/#/chat/websocket%3Arelease");
  await read(release);
  await expect(page.getByTestId("live-pulse-trigger")).toHaveCount(0); // Deep link alone is not a selection.
  await select(guide);
  await expect(page.getByRole("button", { name: "Active conversations: 1" })).toBeVisible();
  await page.clock.fastForward("01:00:00");
  await select(release);
  await page.getByRole("button", { name: "Active conversations: 2" }).click();
  await page.getByRole("button", { name: "Pin panel" }).click();
  await expect(viewed(guide.title)).toBeVisible();
  await expect(viewed(release.title)).toHaveAttribute("aria-current", "page");
  await page.clock.fastForward("06:59:00");
  await page.reload();
  await read(release);
  await expect(viewed(guide.title)).toBeVisible();
  await expect(viewed(release.title)).toBeVisible();
  const freshTab = await context.newPage();
  await freshTab.goto(page.url());
  await expect(freshTab.getByText(release.answer, { exact: true })).toBeVisible();
  await expect(freshTab.getByRole("button", { name: /Active conversations: [1-9]/ })).toHaveCount(0);
  await freshTab.close();
  await page.clock.fastForward("00:02:00");
  await expect(viewed(guide.title)).toHaveCount(0);
  await expect(viewed(release.title)).toBeVisible();
  await page.clock.fastForward("01:00:00");
  await expect(panel.getByRole("listitem")).toHaveCount(0); // Refresh did not renew even the open thread.
  await read(release);
});
