import { readFileSync } from "node:fs";
import { expect, test, type WebSocketRoute } from "@playwright/test";
import { supportedLocales } from "../src/i18n/config";
import type { ThreadProjectionEvent } from "../src/lib/types";

const reasons = ["idle", "context_pressure", "manual", "provider_native"] as const;
const phases = ["started", "succeeded", "failed", "cancelled"] as const;

const legacy: ThreadProjectionEvent = { event: "context_compaction", chat_id: "answer-order",
  compaction_id: "legacy", phase: "succeeded", created_at_ms: 100,
  projection_id: "legacy", turn_id: "legacy-turn", turn_seq: 1 };

function makeSamples(prefix: string) {
  return reasons.map((reason, index) => {
    const start: ThreadProjectionEvent = { event: "context_compaction", chat_id: "answer-order",
      compaction_id: `${prefix}-${reason}`, phase: "started", reason,
      projection_id: `${prefix}-${reason}-start`, turn_id: `${prefix}-${reason}-turn`, turn_seq: 1 };
    const phase = phases[index === 3 ? 1 : index + 1]!;
    return { reason, start, finish: { ...start, phase, projection_id: `${prefix}-${reason}-finish`, turn_seq: 2 } };
  });
}

test("all historical localized compaction boundaries stay visible live and on replay across all supported locales", async ({ page }) => {
  test.setTimeout(120_000);
  await page.setViewportSize({ width: 390, height: 900 });
  await page.addInitScript(() => {
    if (!localStorage.getItem("nanobot.locale")) localStorage.setItem("nanobot.locale", "en");
  });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let history: ThreadProjectionEvent[] = [legacy];
  await page.route("**/api/**", (route) => route.fulfill({ status: 404, json: {} }));
  await page.route("**/api/commands", (route) => route.fulfill({ json: { commands: [] } }));
  await page.route("**/api/sessions/*/webui-thread?*", (route) => route.fulfill({ json: {
    schemaVersion: 3, projection: "events", has_more: false,
    events: decodeURIComponent(route.request().url()).includes("websocket:answer-order/") ? history : [],
  } }));
  let socket!: WebSocketRoute;
  const attached = new Set<string>();
  await page.routeWebSocket("**/answer-order-socket", (route) => {
    socket = route;
    route.onMessage((raw) => {
      const frame = JSON.parse(String(raw));
      if (frame.type === "attach") {
        attached.add(frame.chat_id);
        route.send(JSON.stringify({ event: "attached", chat_id: frame.chat_id }));
      }
    });
  });

  const reloadLocales = new Set(["en", "zh-CN", "he"]);
  await page.goto("/browser/fixture.html?case=answer-order");
  const chat = page.getByRole("main");
  await chat.waitFor();
  await expect.poll(() => attached.has("answer-order")).toBe(true);
  const notices = page.locator("[data-context-compaction]");

  for (const [localeIndex, { code }] of supportedLocales.entries()) {
    const messages: typeof import("../src/i18n/locales/en/common.json") = JSON.parse(
      readFileSync(new URL(`../src/i18n/locales/${code}/common.json`, import.meta.url), "utf8"),
    );
    const copy = messages.thread.compaction;
    await page.setViewportSize({ width: 390, height: 900 });
    await page.evaluate(async (locale) => {
      const mod = "/src/i18n/index.ts";
      const { setAppLanguage } = await import(/* @vite-ignore */ mod);
      await setAppLanguage(locale);
    }, code);

    const expectedTexts = [copy.succeeded];
    await expect(notices).toHaveText(expectedTexts);
    if (localeIndex === 0) {
      await expect(notices).not.toHaveAttribute("role", "status");
    }

    const samples = makeSamples(`loc-${localeIndex}`);
    for (const { reason, start, finish } of samples) {
      socket.send(JSON.stringify(start));
      expectedTexts.push(copy.reasons[reason].started);
      await expect(notices).toHaveText(expectedTexts);
      const latest = notices.last();
      await expect(latest).toHaveAttribute("aria-busy", "true");
      const handle = await latest.elementHandle();
      socket.send(JSON.stringify(finish));
      expectedTexts[expectedTexts.length - 1] = copy.reasons[reason][finish.phase];
      await expect(notices).toHaveText(expectedTexts);
      await expect(latest).toHaveAttribute("aria-busy", "false");
      expect(await latest.evaluate((node, original) => node === original, handle)).toBe(true);
      history.push(start, finish);
    }

    await page.getByRole("button", { name: "Switch topic" }).click();
    await expect(notices).toHaveCount(0);
    await page.getByRole("button", { name: "Switch topic" }).click();
    await expect(notices).toHaveText(expectedTexts);
    await expect(page.locator('[data-context-compaction][role="status"]')).toHaveCount(0);

    if (reloadLocales.has(code)) {
      attached.clear();
      await page.reload();
      await chat.waitFor();
      await expect.poll(() => attached.has("answer-order")).toBe(true);
      await expect(notices).toHaveText(expectedTexts);
      await expect(page.locator('[data-context-compaction][role="status"]')).toHaveCount(0);
    }

    for (const theme of ["light", "dark"]) {
      await page.evaluate((value) => document.documentElement.classList.toggle("dark", value === "dark"), theme);
      expect(await page.locator("html").evaluate((node) => node.classList.contains("dark"))).toBe(theme === "dark");
      await expect(notices).toHaveText(expectedTexts);
      for (const width of [390, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        expect(await notices.evaluateAll((nodes) => nodes.every((node) => {
          const rect = node.getBoundingClientRect();
          return rect.left >= 0 && rect.right <= innerWidth && node.scrollWidth <= node.clientWidth;
        }))).toBe(true);
      }
    }
    await page.evaluate(() => document.documentElement.classList.remove("dark"));
    history = [legacy];
    if (localeIndex < supportedLocales.length - 1) {
      await page.getByRole("button", { name: "Switch topic" }).click();
      await expect(notices).toHaveCount(0);
      await page.getByRole("button", { name: "Switch topic" }).click();
    }
  }
  expect(errors).toEqual([]);
});
