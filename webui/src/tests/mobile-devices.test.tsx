import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { MobileDevicesSettings } from "@/components/settings/MobileDevicesSettings";

const { loadQr, start, cancel, read, remove, approve, copy, client } = vi.hoisted(() => ({
  loadQr: vi.fn(() => ({ default: { toDataURL: async (uri: string) => `data:${uri}` } })),
  start: vi.fn(), cancel: vi.fn(async () => {}), read: vi.fn(), remove: vi.fn(),
  approve: vi.fn(), copy: vi.fn(async () => true),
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
  deleteMobileDevice: remove, approveMobilePairing: approve,
}));
vi.mock("react-i18next", () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});

const empty = { devices: [], pending_pairs: [], can_manage: true, pairing_origin: "https://phone.example.test" };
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
afterEach(() => { cleanup(); });

it("loads the encoder only on demand, replaces an expired code and cancels the open one on close", async () => {
  render(<MobileDevicesSettings />);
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
  render(<MobileDevicesSettings />);
  await add();
  close();
  resolve({ pair_id: "late" });
  await waitFor(() => expect(cancel).toHaveBeenCalledWith(client, "late"));
});

it("keeps a copied code usable and syncs devices without refreshing or dismissing an unrelated invitation", async () => {
  render(<MobileDevicesSettings />);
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

it("only offers connection setup to owners when there is no usable address", async () => {
  read.mockResolvedValueOnce({ ...empty, can_manage: false, pairing_origin: "" });
  read.mockResolvedValue({ ...empty, pairing_origin: "" });
  render(<MobileDevicesSettings />);
  await screen.findByText("mobileDevices.emptyTitle");
  expect(screen.queryByText("mobileDevices.connect")).toBeNull();
  notify();
  await add();
  await screen.findByText("mobileDevices.httpsRequired");
  expect(start).not.toHaveBeenCalled();
  close();
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("warns before the first HTTP invitation and does not create one on dismissal", async () => {
  read.mockResolvedValue({ ...empty, pairing_origin: "http://192.168.1.5:8765" });
  render(<MobileDevicesSettings />);
  await add();
  await screen.findByText("mobileDevices.lanWarning");
  close();
  expect(start).not.toHaveBeenCalled();
  await add();
  fireEvent.click(await screen.findByText("mobileDevices.lanContinue"));
  await screen.findByAltText("mobileDevices.qrAlt");
  close();
  await add();
  await screen.findByAltText("mobileDevices.qrAlt");
  expect(start).toHaveBeenCalledTimes(2);
});

it("asks before granting access and keeps approval tied to the scanned invitation", async () => {
  render(<MobileDevicesSettings />);
  await add();
  await screen.findByAltText("mobileDevices.qrAlt");
  read.mockResolvedValue({ ...empty, pending_pairs: [
    { pair_id: "other", phone }, { pair_id: "first", phone },
  ] });
  notify();
  const dialog = await screen.findByRole("dialog");
  await waitFor(() => expect(dialog).toHaveTextContent("mobileDevices.access"));
  expect(approve).not.toHaveBeenCalled();
  expect(screen.queryByAltText("mobileDevices.qrAlt")).toBeNull();
  read.mockResolvedValue({ ...empty, devices: [phone] });
  fireEvent.click(within(dialog).getByText("mobileDevices.allow"));
  await waitFor(() => expect(approve).toHaveBeenCalledWith(client, "first"));
  await screen.findByText("Pixel");
  expect(cancel).not.toHaveBeenCalled();
});

it("does not cancel a scan when settings close immediately after approval", async () => {
  const { unmount } = render(<MobileDevicesSettings />);
  await add();
  await screen.findByAltText("mobileDevices.qrAlt");
  read.mockResolvedValue({ ...empty, pending_pairs: [{ pair_id: "first", phone }] });
  notify();
  const dialog = await screen.findByRole("dialog");
  approve.mockReturnValueOnce(new Promise(() => {}));
  fireEvent.click(await within(dialog).findByText("mobileDevices.allow"));
  unmount();
  expect(approve).toHaveBeenCalledWith(client, "first");
  expect(cancel).not.toHaveBeenCalled();
});

it("can decline a request from a copied code or another terminal", async () => {
  read.mockResolvedValue({ ...empty, pending_pairs: [{ pair_id: "terminal", phone }] });
  render(<MobileDevicesSettings />);
  const reject = await screen.findByText("app.pairing.deny");
  read.mockResolvedValue(empty);
  fireEvent.click(reject);
  await waitFor(() => expect(cancel).toHaveBeenCalledWith(client, "terminal"));
  await screen.findByText("mobileDevices.connect");
  expect(approve).not.toHaveBeenCalled();
});
