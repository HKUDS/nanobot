import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const render = vi.fn();
const createRoot = vi.fn(() => ({ render }));

vi.mock("react-dom/client", () => ({
  default: { createRoot },
}));

vi.mock("@/App", () => ({
  default: () => null,
}));

describe("service worker registration in main entry", () => {
  const register = vi.fn(() => Promise.resolve());
  const loadListeners: EventListenerOrEventListenerObject[] = [];
  let addListenerSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    createRoot.mockClear();
    render.mockClear();
    register.mockClear();
    loadListeners.length = 0;
    const origAdd = window.addEventListener.bind(window);
    addListenerSpy = vi.spyOn(window, "addEventListener").mockImplementation((type, listener, options) => {
      if ((type as string) === "load") loadListeners.push(listener as EventListenerOrEventListenerObject);
      origAdd(type, listener, options);
    });
    document.body.innerHTML = '<div id="root"></div>';
    Object.defineProperty(navigator, "serviceWorker", {
      value: { register },
      configurable: true,
    });
  });

  afterEach(() => {
    for (const listener of loadListeners) window.removeEventListener("load", listener);
    addListenerSpy.mockRestore();
    document.body.innerHTML = "";
    Reflect.deleteProperty(navigator, "serviceWorker");
  });

  it("registers /sw.js with updateViaCache none only after window load", async () => {
    await import("../main");

    expect(register).not.toHaveBeenCalled();

    window.dispatchEvent(new Event("load"));

    expect(register).toHaveBeenCalledTimes(1);
    expect(register).toHaveBeenCalledWith("/sw.js", { updateViaCache: "none" });
  });
});

describe("service worker registration when unsupported", () => {
  beforeEach(() => {
    vi.resetModules();
    createRoot.mockClear();
    render.mockClear();
    document.body.innerHTML = '<div id="root"></div>';
    Reflect.deleteProperty(navigator, "serviceWorker");
  });

  afterEach(() => {
    document.body.innerHTML = "";
    Reflect.deleteProperty(navigator, "serviceWorker");
  });

  it("renders the app when the service worker API is missing", async () => {
    expect("serviceWorker" in navigator).toBe(false);

    await import("../main");
    window.dispatchEvent(new Event("load"));

    await waitFor(() => {
      expect(createRoot).toHaveBeenCalledWith(document.getElementById("root"));
      expect(render).toHaveBeenCalledTimes(1);
    });
  });
});

describe("main entry crypto shim", () => {
  const originalRandomUUID = globalThis.crypto.randomUUID;

  beforeEach(() => {
    vi.resetModules();
    createRoot.mockClear();
    render.mockClear();
    document.body.innerHTML = '<div id="root"></div>';
    Reflect.deleteProperty(globalThis.crypto, "randomUUID");
  });

  afterEach(() => {
    Object.defineProperty(globalThis.crypto, "randomUUID", {
      value: originalRandomUUID,
      configurable: true,
    });
    document.body.innerHTML = "";
  });

  it("installs a randomUUID fallback when the browser omits it", async () => {
    await import("../main");

    expect(globalThis.crypto.randomUUID).toEqual(expect.any(Function));
    expect(globalThis.crypto.randomUUID()).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    await waitFor(() => {
      expect(createRoot).toHaveBeenCalledWith(document.getElementById("root"));
    });
  });
});

describe("main entry startup failure recovery", () => {
  beforeEach(() => {
    vi.resetModules();
    createRoot.mockClear();
    render.mockClear();
    document.head.innerHTML = "";
    document.body.innerHTML = '<div id="root"><main class="startup-shell" aria-busy="true">Loading</main></div>';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    document.head.innerHTML = "";
    document.body.innerHTML = "";
  });

  it("replaces the startup skeleton with a reloadable error alert when stylesheet loading fails", async () => {
    const link = document.createElement("link");
    link.setAttribute("data-app-stylesheet", "");
    document.head.appendChild(link);
    const reload = vi.spyOn(window.location, "reload").mockImplementation(() => {});

    await import("../main");
    link.dispatchEvent(new Event("error"));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("This page couldn’t be loaded.");
    expect(alert).toHaveTextContent("Failed to load the WebUI stylesheet");
    expect(document.querySelector('[aria-busy="true"]')).toBeNull();
    expect(createRoot).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Reload page" }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
  });
});
