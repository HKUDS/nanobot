import { expect, test, type Locator, type Page } from "@playwright/test";

const paragraph = "The footbridge crosses a shallow bend in the river. From the middle of the span you can see the path curve past the old mill and follow the bank into the trees. A bench beside the last bend makes a quiet place to stop before the walk back. On the far bank, a narrow trail runs between willows and a low stone wall. Take the left fork at the gate and the path will bring you back to the village square.";

async function openConversation(page: Page) {
  await page.route("**/api/**", route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith("/webui-thread")) return route.fulfill({ json: { schemaVersion: 3, projection: "events", events: [
      { event: "user_message", chat_id: "plain", projection_id: "prompt", turn_id: "turn", starts_turn: true, text: "Describe the riverside walk." },
      { event: "message", chat_id: "plain", projection_id: "answer", turn_id: "turn", text: `${paragraph}\n\n[notes.txt](notes.txt)` },
    ] } });
    if (url.pathname.endsWith("/file-preview")) {
      const file = { path: "/workspace/notes.txt", relative_path: "notes.txt", display_path: "notes.txt" };
      return route.fulfill({ json: url.searchParams.has("probe") ? { available: true } : url.searchParams.has("metadata") ? file : {
        ...file, language: "text", content: "Walk east from the mill.\nFollow the river to the footbridge.", size: 59, truncated: false,
      } });
    }
    return route.fulfill({ json: { commands: [], tasks: [] } });
  });
  await page.goto("/browser/fixture.html?case=session-transition&lang=en");
  const link = page.getByRole("button", { name: "notes.txt", exact: true });
  await expect(link).toBeVisible();
  return link;
}

const width = (element: Locator) => element.evaluate(el => el.getBoundingClientRect().width);
test.use({ viewport: { width: 1100, height: 720 } });

test("opening and closing rewrap the conversation once; dragging still resizes it", async ({ page }) => {
  const link = await openConversation(page);
  const conversation = page.locator(".thread-conversation");
  const pane = page.getByTestId("preview-pane");
  const surface = pane.locator(".file-preview-content");
  const measurements = await conversation.evaluateHandle(el => {
    const widths = new Set([el.getBoundingClientRect().width]);
    new ResizeObserver(() => widths.add(el.getBoundingClientRect().width)).observe(el);
    return widths;
  });
  const full = await width(conversation);
  const text = page.getByText(paragraph, { exact: true });
  const height = () => text.evaluate(el => el.getBoundingClientRect().height);
  const initialHeight = await height();
  await link.click();
  await expect(surface).toHaveCSS("opacity", "1");
  const split = await width(conversation);
  expect(split).toBeLessThan(full);
  expect(await height()).toBeGreaterThan(initialHeight);
  // A fading surface inside a collapsed overflow-hidden slot would be invisible.
  const exit = await surface.evaluateHandle(el => {
    const sample = { visibleWidth: 0 };
    el.addEventListener("transitionstart", event => {
      if (event.target !== el || (event as TransitionEvent).propertyName !== "opacity") return;
      const clip = el.parentElement!.getBoundingClientRect();
      const rect = el.getBoundingClientRect();
      sample.visibleWidth = Math.min(clip.right, rect.right) - Math.max(clip.left, rect.left);
    });
    return sample;
  });
  const surfaceWidth = await width(surface);
  await page.getByRole("button", { name: "Close notes.txt" }).click();
  await expect(pane).toHaveCount(0);
  expect((await exit.jsonValue()).visibleWidth).toBeCloseTo(surfaceWidth, 0);
  expect(await width(conversation)).toBe(full);
  expect(await measurements.evaluate(widths => [...widths])).toEqual([full, split]);

  await link.click();
  await expect(surface).toHaveCSS("opacity", "1");
  const handle = page.getByRole("button", { name: "Resize file preview" });
  const bounds = (await handle.boundingBox())!;
  const target = Math.round(bounds.x - 48);
  await handle.hover();
  await page.mouse.down();
  await page.mouse.move(target, bounds.y + bounds.height / 2);
  await expect.poll(() => width(conversation)).toBe(target);
  await page.mouse.up();
  expect(await width(pane)).toBe(full - target);
});

test("an open preview crosses the split threshold without playing a slot tween", async ({ page }) => {
  const link = await openConversation(page);
  await link.click();
  const pane = page.getByTestId("preview-pane");
  await expect(pane.locator(".file-preview-content")).toHaveCSS("opacity", "1");
  const transitions = await pane.evaluateHandle(el => {
    const properties: string[] = [];
    el.addEventListener("transitionrun", event => {
      if (event.target === el) properties.push((event as TransitionEvent).propertyName);
    });
    return properties;
  });
  // Resize the container, not the desktop viewport, as when a sibling pane opens.
  const main = page.locator("main[data-session]");
  await main.evaluate(el => { el.style.width = "779px"; });
  await expect(pane).toHaveCSS("width", "779px");
  await expect(page.locator(".thread-conversation")).toBeHidden();
  await main.evaluate(el => { el.style.width = "780px"; });
  await expect(pane).toHaveCSS("width", "360px");
  await expect(page.locator(".thread-conversation")).toHaveCSS("width", "420px");
  expect(await transitions.jsonValue()).toEqual([]);
});
