import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import QRCode from "qrcode";

import type { NanobotFeatureInfo } from "@/lib/types";
import { WeixinConnectFlow } from "../../../nanobot/channels/weixin/webui/WeixinConnectFlow";
import { WeixinConnectFlowView, type WeixinConnectFlowViewProps } from "../../../nanobot/channels/weixin/webui/WeixinConnectFlowView";
import { WeixinPanelView } from "../../../nanobot/channels/weixin/webui/WeixinPanelView";
import {
  weixinSetupFields,
  type WeixinVerificationPayload,
} from "../../../nanobot/channels/weixin/webui/presentation";

const { requestMutation, useClientMock } = vi.hoisted(() => ({
  requestMutation: vi.fn(), useClientMock: vi.fn(),
}));
vi.mock("@/providers/ClientProvider", () => ({ useClient: useClientMock }));

const challenge = {
  session_id: "weixin-verification", status: "pending",
  qr_url: "https://example.com/weixin", challenge: "verify_code",
} satisfies WeixinVerificationPayload;
const rejectedChallenge = { ...challenge, verification_failed: true } satisfies WeixinVerificationPayload;
const feature: NanobotFeatureInfo = {
  name: "weixin", display_name: "WeChat", type: "channel", webui: "webui/index.tsx",
  enabled: false, configured: false, installed: true, ready: true, status: "not_enabled",
  install_supported: true, requires_restart: false,
};

beforeEach(() => {
  requestMutation.mockReset();
  useClientMock.mockReset().mockReturnValue({ client: { requestMutation } });
  vi.spyOn(QRCode, "toDataURL").mockImplementation(async () => "data:image/png;base64,preview");
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe("WeChat verification views", () => {
  it("renders without a runtime client and retains the verification draft after a rejected code", async () => {
    const onPoll = vi.fn<WeixinConnectFlowViewProps["onPoll"]>().mockResolvedValue(rejectedChallenge);
    const props = {
      connect: challenge, busy: false, error: null, minimalPending: true,
      onStart: vi.fn(), onCancel: vi.fn(), onPoll,
    };
    const view = render(<WeixinConnectFlowView {...props} />);
    const code = screen.getByRole("textbox", { name: "Code" });
    fireEvent.change(code, { target: { value: " 987654 " } });
    fireEvent.click(screen.getByRole("button", { name: "Verify" }));
    await waitFor(() => expect(onPoll).toHaveBeenCalledWith({ verify_code: "987654" }));
    view.rerender(<WeixinConnectFlowView {...props} connect={rejectedChallenge} busy />);
    expect(code).toHaveValue(" 987654 ");
    expect(code).toHaveAttribute("aria-invalid", "true");
    const verificationAlert = screen.getByRole("alert");
    expect(code).toHaveAttribute("aria-describedby", verificationAlert.id);
    expect(verificationAlert).toHaveClass("text-destructive");
    expect(screen.getByRole("button", { name: "Verify" })).toBeDisabled();
    expect(useClientMock).not.toHaveBeenCalled();
    expect(requestMutation).not.toHaveBeenCalled();
  });

  it("pauses automatic polling for verification and submits the code through the real adapter", async () => {
    requestMutation.mockResolvedValueOnce(challenge);
    const onFeaturesUpdate = vi.fn();
    render(<WeixinConnectFlow token="tok" feature={feature} onFeaturesUpdate={onFeaturesUpdate} />);
    const code = await screen.findByRole("textbox", { name: "Code" });
    vi.useFakeTimers();
    await act(async () => { await vi.advanceTimersByTimeAsync(6000); });
    expect(requestMutation).toHaveBeenCalledTimes(1);
    expect(requestMutation).toHaveBeenCalledWith("settings.channel.connect.start", { channel: "weixin" }, 150_000);

    requestMutation.mockResolvedValueOnce(rejectedChallenge);
    fireEvent.change(code, { target: { value: "123456" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Verify" })); });
    expect(requestMutation).toHaveBeenLastCalledWith("settings.channel.connect.poll", {
      channel: "weixin", session_id: "weixin-verification", verify_code: "123456",
    }, 150_000);
    expect(code).toHaveValue("123456");
    expect(code).toHaveAttribute("aria-invalid", "true");

    const features = { features: [{ ...feature, configured: true }], enabled_count: 0 };
    requestMutation.mockResolvedValueOnce({ ...challenge, status: "succeeded", nanobot_features: features });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Verify" })); });
    expect(onFeaturesUpdate).toHaveBeenCalledWith(features);
    expect(screen.getByText("WeChat is connected.")).toBeVisible();
    expect(screen.queryByRole("textbox", { name: "Code" })).not.toBeInTheDocument();
  });

  it("maps url, float, and non-inheritable boolean controls in WeChat setup fields", () => {
    const resolved = weixinSetupFields({
      ...feature,
      setup: {
        fields: [
          { key: "channels.weixin.baseUrl", field: "baseUrl", kind: "string", choices: [], required: false },
          { key: "channels.weixin.pollTimeout", field: "pollTimeout", kind: "float", choices: [], required: false },
          { key: "channels.weixin.sendProgress", field: "sendProgress", kind: "bool", choices: [], required: false },
          { key: "channels.weixin.showCompactionNotices", field: "showCompactionNotices", kind: "bool", choices: [], required: false, inheritable: true },
        ],
      },
    }, "en");
    const byKey = new Map(resolved.advanced.map((item) => [item.key, item]));
    expect(byKey.get("channels.weixin.baseUrl")?.inputType).toBe("url");
    expect(byKey.get("channels.weixin.pollTimeout")).toMatchObject({ kind: "float", inputType: "number" });
    expect(byKey.get("channels.weixin.sendProgress")?.control).toBe("switch");
    expect(byKey.get("channels.weixin.showCompactionNotices")?.control).toBeUndefined();
  });

  it("keeps a stable switch label in WeixinPanelView when toggling enabled state", () => {
    const configuredFeature: NanobotFeatureInfo = {
      ...feature,
      configured: true,
      enabled: false,
      runtime_status: "stopped",
    };
    const baseProps = {
      actionKey: null,
      primaryFields: [],
      advancedFields: [],
      fieldValues: {},
      configuredFields: new Set<string>(),
      secretVisibilityKey: "weixin",
      saving: false,
      saveState: "idle" as const,
      saveError: null,
      connectFlow: null,
      onInstall: vi.fn(),
      onFieldChange: vi.fn(),
      onToggleEnabled: vi.fn(),
    };
    const view = render(<WeixinPanelView {...baseProps} feature={configuredFeature} enabled={false} />);
    const toggle = screen.getByRole("switch", { name: "Enable channel" });
    expect(toggle.closest("label")).toHaveTextContent("Enable channel");

    view.rerender(<WeixinPanelView {...baseProps} feature={{ ...configuredFeature, enabled: true, runtime_status: "running" }} enabled />);
    expect(screen.getByRole("switch", { name: "Enable channel" }).closest("label")).toHaveTextContent("Enable channel");
  });
});
