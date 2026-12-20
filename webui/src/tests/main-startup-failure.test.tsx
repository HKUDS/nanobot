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
