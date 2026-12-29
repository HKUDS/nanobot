import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ThemeArtwork } from "@/hooks/useThemeArtwork";
import { DEFAULT_LOCAL_PREFS, LOCAL_PREFS_STORAGE_KEY, writeLocalPreferences } from "@/lib/local-preferences";
import { BackgroundProvider, useBackground } from "@/providers/BackgroundProvider";

const state = vi.hoisted(() => ({
  token: "test",
  getToken: () => state.token,
  client: {
    requestMutation: vi.fn(),
    uploadBackground: vi.fn(),
  },
  artwork: null as ThemeArtwork | null,
  saveArtwork: vi.fn(),
  objectUrls: new Map<Blob, string>(),
}));
vi.mock("@/providers/ClientProvider", () => ({
  useClient: () => ({ client: state.client, token: state.token, getToken: state.getToken }),
}));
vi.mock("@/hooks/useObjectUrl", () => ({
  useObjectUrl: (blob: Blob | null) => (blob ? state.objectUrls.get(blob) ?? null : null),
}));
vi.mock("@/hooks/useThemeArtwork", () => ({
  useThemeArtwork: () => ({ artwork: state.artwork, saveArtwork: state.saveArtwork }),
}));

function Probe({ name = "current" }: { name?: string }) {
  const background = useBackground()!;
  return <div data-testid={name}>
    <span data-testid="style">{background.blur}/{background.veil}</span>
    <span data-testid="image">{background.hasBackground ? "present" : "absent"}</span>
    <span data-testid="state">{background.ready ? "ready" : background.loadError ? "error" : "loading"}</span>
    <button onClick={background.retry}>Retry</button>
    <button disabled={!background.ready} onClick={() => void background.upload(new File(["image"], "image.png", { type: "image/png" }))}>Upload</button>
    <button disabled={!background.ready} onClick={() => void background.setStyle(10, 50)}>Save</button>
    <button disabled={!background.ready} onClick={() => void background.remove()}>Remove</button>
  </div>;
}

beforeEach(() => {
  state.token = "test";
  state.artwork = null;
  state.objectUrls.clear();
  state.saveArtwork.mockReset().mockResolvedValue(undefined);
  localStorage.removeItem(LOCAL_PREFS_STORAGE_KEY);
  state.client.requestMutation.mockReset().mockResolvedValue({});
  state.client.uploadBackground.mockReset().mockResolvedValue(undefined);
});
afterEach(() => {
  localStorage.removeItem(LOCAL_PREFS_STORAGE_KEY);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it("does not let an earlier read overwrite a saved style after retry", async () => {
  let resolveStyle!: (response: Response) => void;
  const firstStyle = new Promise<Response>(resolve => { resolveStyle = resolve; });
  let imageReads = 0;
  let styleReads = 0;
  vi.stubGlobal("fetch", vi.fn((url: string) => url.endsWith("background-style")
    ? ++styleReads === 1 ? firstStyle : Promise.resolve(Response.json({ blur: 5, veil: 88 }))
    : Promise.resolve(new Response(null, { status: ++imageReads === 1 ? 503 : 404 }))));
  render(<BackgroundProvider><Probe /></BackgroundProvider>);
  await waitFor(() => expect(screen.getByTestId("state").textContent).toBe("error"));
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(screen.getByTestId("state").textContent).toBe("ready"));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(screen.getByTestId("style").textContent).toBe("10/50"));
  await act(async () => { resolveStyle(Response.json({ blur: 2, veil: 26 })); await firstStyle; });
  expect(screen.getByTestId("style").textContent).toBe("10/50");
});

it("updates the saving client and loads shared changes when another client refreshes", async () => {
  let value = { blur: 2, veil: 26 };
  let image: Blob | null = null;
  vi.stubGlobal("fetch", vi.fn((url: string) => Promise.resolve(url.endsWith("background-style")
    ? Response.json(value) : image ? new Response(image) : new Response(null, { status: 404 }))));
  state.client.uploadBackground.mockImplementation(async (file) => { image = file; });
  state.client.requestMutation.mockImplementation(async (action, payload) => {
    if (action === "background.style") value = payload as typeof value;
    if (action === "background.delete") image = null;
    return {};
  });
  render(<BackgroundProvider><Probe name="first" /></BackgroundProvider>);
  let second = render(<BackgroundProvider><Probe name="second" /></BackgroundProvider>);
  const firstView = () => within(screen.getByTestId("first"));
  const secondView = () => within(screen.getByTestId("second"));
  await waitFor(() => expect(firstView().getByTestId("state").textContent).toBe("ready"));
  await waitFor(() => expect(secondView().getByTestId("state").textContent).toBe("ready"));
  fireEvent.click(firstView().getByRole("button", { name: "Upload" }));
  await waitFor(() => expect(firstView().getByTestId("image").textContent).toBe("present"));
  fireEvent.click(firstView().getByRole("button", { name: "Save" }));
  await waitFor(() => expect(firstView().getByTestId("style").textContent).toBe("10/50"));
  expect(secondView().getByTestId("style").textContent).toBe("2/26");
  expect(secondView().getByTestId("image").textContent).toBe("absent");
  second.unmount();
  second = render(<BackgroundProvider><Probe name="second" /></BackgroundProvider>);
  await waitFor(() => expect(secondView().getByTestId("state").textContent).toBe("ready"));
  expect(secondView().getByTestId("style").textContent).toBe("10/50");
  expect(secondView().getByTestId("image").textContent).toBe("present");
  fireEvent.click(firstView().getByRole("button", { name: "Remove" }));
  await waitFor(() => expect(firstView().getByTestId("image").textContent).toBe("absent"));
  expect(secondView().getByTestId("image").textContent).toBe("present");
  second.unmount();
  render(<BackgroundProvider><Probe name="second" /></BackgroundProvider>);
  await waitFor(() => expect(secondView().getByTestId("state").textContent).toBe("ready"));
  expect(secondView().getByTestId("image").textContent).toBe("absent");
});

it("treats image read failures as unknown until retry succeeds", async () => {
  let fail = true;
  vi.stubGlobal("fetch", vi.fn((url: string) => Promise.resolve(url.endsWith("background-style")
    ? Response.json({ blur: 5, veil: 88 }) : new Response(null, { status: fail ? 503 : 404 }))));
  render(<BackgroundProvider><Probe /></BackgroundProvider>);
  await waitFor(() => expect(screen.getByTestId("state").textContent).toBe("error"));
  fail = false;
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(screen.getByTestId("state").textContent).toBe("ready"));
});

it("allows retry with the latest token when a background read times out", async () => {
  vi.useFakeTimers();
  let stalled = true;
  const fetcher = vi.fn((url: string, init: RequestInit) => {
    expect(init.headers).toEqual({ Authorization: `Bearer ${state.token}` });
    return url.endsWith("background-style")
      ? Promise.resolve(Response.json({ blur: 5, veil: 88 }))
      : stalled ? new Promise<Response>(() => {}) : Promise.resolve(new Response(null, { status: 404 }));
  });
  vi.stubGlobal("fetch", fetcher);
  render(<BackgroundProvider><Probe /></BackgroundProvider>);
  await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
  expect(screen.getByTestId("state").textContent).toBe("error");
  stalled = false;
  state.token = "refreshed";
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Retry" })); });
  expect(screen.getByTestId("state").textContent).toBe("ready");
  expect(fetcher.mock.lastCall?.[1].headers).toEqual({ Authorization: "Bearer refreshed" });
});

it("previews the new background style while saving and restores the previous one on rejection", async () => {
  let reject!: (reason: Error) => void;
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("background-style")
    ? Response.json({ blur: 3, veil: 20 }) : new Response(null, { status: 404 })));
  state.client.requestMutation.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
  render(<BackgroundProvider><Probe /></BackgroundProvider>);
  await waitFor(() => expect(screen.getByTestId("state")).toHaveTextContent("ready"));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.getByTestId("style")).toHaveTextContent("10/50");
  await act(async () => reject(new Error("offline")));
  expect(screen.getByTestId("style")).toHaveTextContent("3/20");
});

it("clamps legacy low wallpaper veil on the document root while preserving stored style", async () => {
  vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("background-style")
    ? Response.json({ blur: 3, veil: 20 }) : new Response(null, { status: 404 })));
  render(<BackgroundProvider><Probe /></BackgroundProvider>);
  await waitFor(() => expect(screen.getByTestId("state")).toHaveTextContent("ready"));
  expect(screen.getByTestId("style")).toHaveTextContent("3/20");
  expect(document.documentElement.style.getPropertyValue("--custom-background-tint")).toBe("0.7");
});

it("isolates light and dark custom textures without cross-theme fallback and applies texture fade opacity", () => {
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
  writeLocalPreferences({ ...DEFAULT_LOCAL_PREFS, themeStyle: "custom" });

  const darkBlob = new Blob(["dark"], { type: "image/png" });
  state.objectUrls.set(darkBlob, "blob:dark-stars");
  state.artwork = { light: null, dark: darkBlob, veil: 80 };
  const darkOnly = render(<BackgroundProvider><Probe /></BackgroundProvider>);
  expect(document.documentElement.dataset.themeStyle).toBe("custom");
  expect(document.documentElement.style.getPropertyValue("--art-dark")).toBe('url("blob:dark-stars")');
  expect(document.documentElement.style.getPropertyValue("--art-light")).toBe("");
  expect(document.documentElement.style.getPropertyValue("--custom-texture-opacity")).toBe("0.2");
  expect(document.documentElement.style.getPropertyValue("--custom-texture-hero-opacity")).toBe("0.3");
  darkOnly.unmount();

  const lightBlob = new Blob(["light"], { type: "image/png" });
  state.objectUrls.clear();
  state.objectUrls.set(lightBlob, "blob:light-paper");
  state.artwork = { light: lightBlob, dark: null, veil: 88 };
  render(<BackgroundProvider><Probe /></BackgroundProvider>);
  expect(document.documentElement.dataset.themeStyle).toBe("custom");
  expect(document.documentElement.style.getPropertyValue("--art-light")).toBe('url("blob:light-paper")');
  expect(document.documentElement.style.getPropertyValue("--art-dark")).toBe("");
  expect(document.documentElement.style.getPropertyValue("--custom-texture-opacity")).toBe("0.12");
  expect(document.documentElement.style.getPropertyValue("--custom-texture-hero-opacity")).toBe("0.18");
});
