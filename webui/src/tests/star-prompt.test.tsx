import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  STAR_PROMPT_COOLDOWN_MS,
  STAR_PROMPT_DEFER_MS,
  STAR_PROMPT_STORAGE_KEY,
  StarLink,
  StarPrompt,
} from "@/components/StarPrompt";
import { StarPromptView } from "@/components/StarPromptView";
import { starPromptAction } from "@/lib/api";
import i18n from "@/i18n";
import { supportedLocales } from "@/i18n/config";

vi.mock("@/lib/api", () => ({ starPromptAction: vi.fn() }));
const client = {
  onStatus: (handler: (status: string) => void) => { handler("open"); return () => {}; },
};
vi.mock("@/providers/ClientProvider", () => ({ useClient: () => ({ client }) }));
const action = vi.mocked(starPromptAction);
const starPromptStyles = readFileSync(resolve(process.cwd(), "src/components/StarPrompt.css"), "utf8");

async function drainUnmountTimers() {
  if (vi.isFakeTimers()) {
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
  } else {
    await act(async () => { await new Promise<void>((resolve) => { setTimeout(() => resolve(), 0); }); });
  }
}

async function resetSubtest() {
  cleanup();
  await drainUnmountTimers();
  localStorage.removeItem(STAR_PROMPT_STORAGE_KEY);
  action.mockReset().mockResolvedValue({ show: true });
  await i18n.changeLanguage("en");
}

beforeEach(async () => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  localStorage.removeItem(STAR_PROMPT_STORAGE_KEY);
  await i18n.changeLanguage("en");
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  action.mockResolvedValue({ show: true });
});
afterEach(async () => {
  cleanup();
  await drainUnmountTimers();
  localStorage.removeItem(STAR_PROMPT_STORAGE_KEY);
  vi.useRealTimers();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "visibilityState");
});

async function enter() {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(STAR_PROMPT_DEFER_MS);
    await vi.advanceTimersByTimeAsync(0);
  });
}

async function clickStarLink(link: HTMLElement) {
  link.addEventListener("click", (event) => event.preventDefault(), { once: true });
  await act(async () => fireEvent.click(link));
}

it("defers cold-open claim, skips active text editors, persists Maybe later cooldown, and stays hidden on decline/error", async () => {
  vi.useRealTimers();
  const star = vi.fn();
  const dismiss = vi.fn();
  const user = userEvent.setup();
  render(<StarPromptView open saving={false} error={false} onOpenChange={vi.fn()}
    onStar={star} onDismissForever={dismiss} />);
  await clickStarLink(screen.getByRole("link", { name: "Star on GitHub" }));
  expect(star).toHaveBeenCalledTimes(1);
  await user.click(screen.getByRole("button", { name: "Don't ask again" }));
  expect(dismiss).toHaveBeenCalledTimes(1);
  expect(action).not.toHaveBeenCalled();
  await resetSubtest();
  vi.useFakeTimers();

  // Never pops immediately upon WebSocket connect.
  const view = render(<StarPrompt ready />);
  await act(async () => { await vi.advanceTimersByTimeAsync(STAR_PROMPT_DEFER_MS - 1); });
  expect(action).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(screen.getByRole("dialog")).toHaveAccessibleName("Glad we could help.");
  fireEvent.click(screen.getByRole("button", { name: "Maybe later" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(action).toHaveBeenCalledTimes(1);
  expect(action).toHaveBeenCalledWith(client, "claim");

  // Remounting/reloading respects the persisted Maybe later cooldown.
  view.unmount();
  const reloaded = render(<StarPrompt ready />);
  await enter();
  expect(action).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  reloaded.unmount();

  // After cooldown expires, prompt may claim again.
  vi.setSystemTime(Date.now() + STAR_PROMPT_COOLDOWN_MS + 1);
  render(<StarPrompt ready />);
  await enter();
  expect(action).toHaveBeenCalledTimes(2);
  expect(screen.getByRole("dialog")).toBeVisible();
  await resetSubtest();

  // Never steals focus while an editable field (e.g., composer textarea) is focused.
  render(<><textarea aria-label="Message input" /><StarPrompt ready /></>);
  const input = screen.getByRole("textbox", { name: "Message input" });
  input.focus();
  await enter();
  expect(input).toHaveFocus();
  expect(action).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  await resetSubtest();

  action.mockResolvedValueOnce({ show: false });
  const hiddenView = render(<StarPrompt ready />);
  await enter();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  hiddenView.unmount();
  action.mockRejectedValueOnce(new Error("disk full"));
  render(<StarPrompt ready />);
  await enter();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  await resetSubtest();

  let statusChanged!: (status: string) => void;
  vi.spyOn(client, "onStatus").mockImplementationOnce((handler) => {
    statusChanged = handler;
    handler("connecting");
    return () => {};
  });
  render(<StarPrompt ready />);
  await enter();
  expect(action).not.toHaveBeenCalled();
  await act(async () => {
    statusChanged("open");
    await vi.advanceTimersByTimeAsync(STAR_PROMPT_DEFER_MS);
  });
  expect(screen.getByRole("dialog")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Maybe later" }));
  await act(async () => {
    statusChanged("open");
    await vi.advanceTimersByTimeAsync(STAR_PROMPT_DEFER_MS);
  });
  expect(action).toHaveBeenCalledTimes(1);
});

it("skips or discards invitation when user interacts before readiness or during a pending claim", async () => {
  for (const event of ["pointerdown", "keydown", "input", "wheel"] as const) {
    const view = render(<StarPrompt ready={false} />);
    fireEvent(document, new Event(event, { bubbles: true }));
    view.rerender(<StarPrompt ready />);
    await enter();
    expect(action, `before ready: ${event}`).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog"), `before ready: ${event}`).not.toBeInTheDocument();
    await resetSubtest();

    let resolve!: (value: { show: boolean }) => void;
    action.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const pendingView = render(<StarPrompt ready />);
    await enter();
    fireEvent(document, new Event(event, { bubbles: true }));
    await act(async () => resolve({ show: true }));
    pendingView.rerender(<StarPrompt ready />);
    expect(action, `while waiting: ${event}`).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog"), `while waiting: ${event}`).not.toBeInTheDocument();
    await resetSubtest();
  }
});

it("retries failed permanent dismissal, keeps GitHub link real and retryable, and persists About and middle-click dismissals", async () => {
  render(<StarPrompt ready />);
  await enter();
  action.mockRejectedValueOnce(new Error("offline"));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Don't ask again" })));
  expect(screen.getByRole("alert")).toHaveTextContent("There may be a network issue. This reminder may appear again.");
  expect(screen.getByRole("dialog")).toBeVisible();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Don't ask again" })));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(action).toHaveBeenLastCalledWith(client, "dismiss");
  await resetSubtest();

  render(<StarPrompt ready />);
  await enter();
  const promptLink = screen.getByRole("link", { name: "Star on GitHub" });
  expect(promptLink).toHaveAttribute("href", "https://github.com/HKUDS/nanobot");
  expect(promptLink).toHaveAttribute("target", "_blank");
  expect(promptLink.querySelector(".star-prompt-decoration")).toHaveAttribute("aria-hidden", "true");
  action.mockRejectedValueOnce(new Error("offline"));
  await clickStarLink(promptLink);
  expect(screen.getByRole("alert")).toBeVisible();
  expect(screen.getByRole("dialog")).toBeVisible();
  await clickStarLink(screen.getByRole("link", { name: "Star on GitHub" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(action.mock.calls.map(([, command]) => command)).toEqual(["claim", "dismiss", "dismiss"]);
  await resetSubtest();

  render(<StarLink />);
  const aboutLink = screen.getByRole("link", { name: "Star nanobot on GitHub" });
  expect(aboutLink).toHaveAttribute("href", "https://github.com/HKUDS/nanobot");
  expect(aboutLink).toHaveAttribute("target", "_blank");
  await clickStarLink(aboutLink);
  expect(action).toHaveBeenCalledWith(client, "dismiss");
  await resetSubtest();

  for (const fullWidth of [false, true]) {
    const saved = vi.fn();
    render(<StarLink fullWidth={fullWidth} onSaved={saved} />);
    const link = screen.getByRole("link");
    await act(async () => fireEvent(link, new MouseEvent("auxclick", { bubbles: true, button: 2 })));
    expect(action, `fullWidth=${fullWidth}`).not.toHaveBeenCalled();
    await act(async () => fireEvent(link, new MouseEvent("auxclick", { bubbles: true, button: 1 })));
    expect(action, `fullWidth=${fullWidth}`).toHaveBeenCalledWith(client, "dismiss");
    expect(saved, `fullWidth=${fullWidth}`).toHaveBeenCalledTimes(1);
    if (!fullWidth) expect(link.querySelector(".star-prompt-decoration")).toBeNull();
    await resetSubtest();
  }
});

it("localizes the complete invitation across all supported locales", async () => {
  for (const { code: locale } of supportedLocales) {
    await i18n.changeLanguage(locale);
    render(<StarPrompt ready />);
    await enter();
    expect(screen.getByRole("dialog"), locale).toHaveAccessibleName(i18n.t("starPrompt.title"));
    expect(screen.getByRole("dialog"), locale).toHaveAccessibleDescription([
      i18n.t("starPrompt.intro"), i18n.t("starPrompt.invitation"), i18n.t("starPrompt.thanks"),
    ].join(" "));
    expect(screen.getByRole("button", { name: i18n.t("starPrompt.later") }), locale).toBeVisible();
    expect(screen.getByRole("button", { name: i18n.t("starPrompt.never") }), locale).toBeVisible();
    expect(screen.getByRole("button", { name: i18n.t("common.close") }), locale).toBeVisible();
    expect(screen.getByRole("link", { name: i18n.t("starPrompt.action") }), locale).toHaveAttribute("rel", "noopener noreferrer");
    cleanup();
    await drainUnmountTimers();
    localStorage.removeItem(STAR_PROMPT_STORAGE_KEY);
    action.mockClear();
  }
});

it("persists dismissal and restores focus after close button or Escape and keeps decorative artwork safe on load error", async () => {
  const user = userEvent.setup();
  for (const method of ["close button", "Escape"] as const) {
    const view = render(<><button>Previous control</button><StarPrompt ready={false} /></>);
    screen.getByRole("button", { name: "Previous control" }).focus();
    view.rerender(<><button>Previous control</button><StarPrompt ready /></>);
    await enter();
    vi.useRealTimers();
    expect(screen.getByRole("heading", { name: "Glad we could help." }), method).toHaveFocus();
    if (method === "Escape") await user.keyboard("{Escape}");
    else await user.click(screen.getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog"), method).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Previous control" }), method).toHaveFocus();
    expect(action.mock.calls.map(([, command]) => command), method).toEqual(["claim", "dismiss"]);
    expect(localStorage.getItem(STAR_PROMPT_STORAGE_KEY), method).toBe("forever");

    view.unmount();
    vi.useFakeTimers();
    render(<StarPrompt ready />);
    await enter();
    expect(action, `after reload (${method})`).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("dialog"), `after reload (${method})`).not.toBeInTheDocument();
    await resetSubtest();
  }

  const view = render(<StarPrompt ready={false} />);
  expect(document.querySelector("img")).toBeNull();
  view.rerender(<StarPrompt ready />);
  await enter();
  const artwork = screen.getByRole("dialog").querySelector("img")!;
  expect(artwork).toHaveAttribute("alt", "");
  expect(artwork).toHaveAttribute("width", "1672");
  expect(artwork).toHaveAttribute("height", "941");
  expect(artwork.getAttribute("src")).toContain("star-invitation");
  fireEvent.error(artwork);
  fireEvent.click(screen.getByRole("button", { name: "Maybe later" }));
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
});

it("respects reduced motion for hover and focus-visible decorations", () => {
  for (const { input, reduced } of [
    { input: "hover", reduced: false },
    { input: "focus-visible", reduced: false },
    { input: "hover", reduced: true },
    { input: "focus-visible", reduced: true },
  ]) {
    const style = document.createElement("style");
    style.textContent = starPromptStyles
      .replaceAll(":hover", "[data-hover]")
      .replaceAll(":focus-visible", "[data-focus-visible]")
      .replace("(hover: hover) and (pointer: fine)", "all")
      .replace("(prefers-reduced-motion: reduce)", reduced ? "all" : "not all");
    document.head.append(style);
    try {
      render(<StarLink fullWidth />);
      const link = screen.getByRole("link");
      const star = link.querySelector(".star-prompt-decoration")!;
      expect(getComputedStyle(star).opacity, `${input}:${reduced}`).toBe("0");
      link.setAttribute(`data-${input}`, "");
      const decoration = getComputedStyle(star);
      expect(decoration.opacity, `${input}:${reduced}`).toBe("1");
      const sparkle = getComputedStyle(link.querySelector(".star-prompt-sparkle")!);
      if (reduced) {
        expect(decoration.animation, `${input}:${reduced}`).toBe("none");
        expect(decoration.transition, `${input}:${reduced}`).toBe("none");
        expect(decoration.transform, `${input}:${reduced}`).toBe("none");
        expect(sparkle.animation, `${input}:${reduced}`).toBe("none");
        expect(sparkle.display, `${input}:${reduced}`).toBe("none");
      } else {
        expect(decoration.transition, `${input}:${reduced}`).toContain("opacity");
        expect(sparkle.animation, `${input}:${reduced}`).toContain("star-prompt-twinkle");
      }
    } finally {
      cleanup();
      style.remove();
    }
  }
});
