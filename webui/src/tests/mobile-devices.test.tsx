import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { MobileDevicesSettings } from "@/components/settings/system/MobileDevicesSettings";

const { loadQr, start, cancel } = vi.hoisted(() => ({
  loadQr: vi.fn(() => ({ default: { toDataURL: async (uri: string) => `data:${uri}` } })),
  start: vi.fn(),
  cancel: vi.fn(async () => ({ cancelled: true })),
}));
vi.mock("qrcode", () => loadQr());
vi.mock("@/providers/ClientProvider", () => {
  const context = { client: {}, getToken: async () => "token" };
  return { useClient: () => context };
});
vi.mock("@/lib/api", () => ({
  fetchMobileDevices: async () => ({ devices: [], pending_pairs: [], lan_reachable: true }),
  startMobilePairing: start,
  cancelMobilePairing: cancel,
}));
vi.mock("react-i18next", () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});

afterEach(cleanup);

it("loads QR on demand, replaces the displayed invitation and cancels only the current one on close", async () => {
  const invite = (id: string) => ({ pair_id: id, pairing_uri: id, pairing_code: id, urls: [] });
  start.mockResolvedValueOnce(invite("first")).mockResolvedValueOnce(invite("second"));
  render(<MobileDevicesSettings />);
  await waitFor(() => expect(screen.getByText("mobileDevices.pairButton")).toBeEnabled());
  expect(loadQr).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("mobileDevices.pairButton"));
  const image = () => screen.getByAltText("mobileDevices.qrAlt");
  await waitFor(() => expect(image()).toHaveAttribute("src", "data:first"));
  fireEvent.click(screen.getByLabelText("mobileDevices.regenerate"));
  await waitFor(() => expect(image()).toHaveAttribute("src", "data:second"));
  expect(start).toHaveBeenLastCalledWith(expect.anything(), { replace_pair_id: "first" });
  fireEvent.click(screen.getByText("mobileDevices.done"));
  await waitFor(() => expect(cancel).toHaveBeenCalledWith(expect.anything(), "second"));
});

it("cancels an invitation that arrives after the dialog was dismissed", async () => {
  let resolve!: (value: object) => void;
  start.mockReturnValueOnce(new Promise(done => { resolve = done; }));
  render(<MobileDevicesSettings />);
  await waitFor(() => expect(screen.getByText("mobileDevices.pairButton")).toBeEnabled());
  fireEvent.click(screen.getByText("mobileDevices.pairButton"));
  fireEvent.click(await screen.findByText("mobileDevices.done"));
  resolve({ pair_id: "late" });
  await waitFor(() => expect(cancel).toHaveBeenCalledWith(expect.anything(), "late"));
});
