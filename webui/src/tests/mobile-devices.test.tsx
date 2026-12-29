import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { MobileDevicesSettings } from "@/components/settings/MobileDevicesSettings";
import { clearSavedSecret, loadSavedSecret } from "@/lib/bootstrap";

const { loadQr, start, cancel, read, remove, enable, copy, client } = vi.hoisted(() => ({
  loadQr: vi.fn(() => ({ default: { toDataURL: async (uri: string) => `data:${uri}` } })),
  start: vi.fn(), cancel: vi.fn(async () => ({ cancelled: true })), read: vi.fn(), remove: vi.fn(),
  enable: vi.fn(), copy: vi.fn(async () => true),
  client: {
    onMobileDevicesChanged: vi.fn<(listener: () => void) => () => void>(() => () => {}),
    onStatus: vi.fn((listener: (state: string) => void) => { listener("open"); return () => {}; }),
  },
}));
vi.mock("qrcode", () => loadQr());
vi.mock("@/providers/ClientProvider", () => {
  const context = { client, getToken: () => "token" };
  return { useClient: () => context };
});
vi.mock("@/lib/clipboard", () => ({ copyTextToClipboard: copy }));
vi.mock("@/lib/api", () => ({
  fetchMobileDevices: read, startMobilePairing: start, cancelMobilePairing: cancel,
  deleteMobileDevice: remove, enableMobileLanAccess: enable,
}));
vi.mock("react-i18next", () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});

const empty = { devices: [], pending_pairs: [], gateway_id: "current", lan_reachable: true };
const phone = { device_id: "phone", pair_id: "first", name: "Pixel", platform: "android", last_seen_at: 10, revoked_at: null };
const invite = (id: string) => ({ pair_id: id, pairing_uri: id, pairing_code: id, created_at: 10, expires_at: 310 });
const add = async () => {
  const button = await screen.findByText(/^mobileDevices\.(connect|add)$/);
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
};
const close = () => fireEvent.click(screen.getByLabelText("common.close"));
const image = () => screen.getByAltText("mobileDevices.qrAlt");
const notify = () => act(() => client.onMobileDevicesChanged.mock.calls.at(-1)![0]());

beforeEach(() => {
  vi.clearAllMocks();
  read.mockResolvedValue(empty);
  start.mockResolvedValue(invite("first"));
});
afterEach(() => { cleanup(); sessionStorage.clear(); clearSavedSecret(); });

it("loads the encoder only on demand, replaces an expired code and cancels the open one on close", async () => {
  render(<MobileDevicesSettings onRestart={vi.fn()} />);
  expect(await screen.findByText("mobileDevices.connect")).toBeEnabled();
  expect(loadQr).not.toHaveBeenCalled();
  await add();
  await waitFor(() => expect(image()).toHaveAttribute("src", "data:first"));
  notify();
  await screen.findByText("mobileDevices.expired");
  start.mockResolvedValueOnce(invite("second"));
  fireEvent.click(screen.getByText("mobileDevices.regenerate"));
  await waitFor(() => expect(image()).toHaveAttribute("src", "data:second"));
  close();
  await waitFor(() => expect(cancel).toHaveBeenCalledWith(client, "second"));
});

it("cancels an invitation that arrives after dismissal", async () => {
  let resolve!: (value: object) => void;
  start.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  render(<MobileDevicesSettings onRestart={vi.fn()} />);
  await add();
  close();
  resolve({ pair_id: "late" });
  await waitFor(() => expect(cancel).toHaveBeenCalledWith(client, "late"));
});

it("keeps a copied code usable and syncs devices without refreshing or dismissing an unrelated invitation", async () => {
  render(<MobileDevicesSettings onRestart={vi.fn()} />);
  await add();
  fireEvent.click(await screen.findByText("mobileDevices.copyCode"));
  await screen.findByText("mobileDevices.copied");
  expect(copy).toHaveBeenCalledWith("first");
  close();
  expect(cancel).not.toHaveBeenCalled();
  read.mockResolvedValue({ ...empty, pending_pairs: [{ pair_id: "first" }], devices: [{ ...phone, pair_id: "other" }] });
  notify();
  await screen.findByText("Pixel");
  expect(screen.getByText("mobileDevices.add")).toBeEnabled();
  await add();
  expect(start).toHaveBeenCalledTimes(1);
  expect(image()).toBeVisible();
  read.mockResolvedValue({ ...empty, devices: [phone] });
  notify();
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(screen.getByLabelText("mobileDevices.removeTitle"));
  read.mockResolvedValue(empty);
  fireEvent.click(screen.getByText("mobileDevices.remove"));
  await waitFor(() => expect(remove).toHaveBeenCalledWith(client, "phone"));
  await waitFor(() => expect(screen.queryByText("Pixel")).toBeNull());
  expect(screen.getByText("mobileDevices.connect")).toBeEnabled();
});

it("asks for LAN access only after Add and resumes once after the gateway restarts", async () => {
  const local = { ...empty, lan_reachable: false };
  read.mockResolvedValue(local);
  enable.mockResolvedValue({ ...local, requires_restart: true, new_webui_password: "generated" });
  const restart = vi.fn();
  const page = render(<MobileDevicesSettings onRestart={restart} />);
  await add();
  expect(enable).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("mobileDevices.enableLan"));
  await waitFor(() => expect(restart).toHaveBeenCalledTimes(1));
  expect(loadSavedSecret()).toBe("generated");
  expect(start).not.toHaveBeenCalled();
  page.unmount();
  read.mockResolvedValue({ ...empty, gateway_id: "next" });
  render(<MobileDevicesSettings onRestart={restart} />);
  await screen.findByAltText("mobileDevices.qrAlt");
  expect(start).toHaveBeenCalledTimes(1);
});
