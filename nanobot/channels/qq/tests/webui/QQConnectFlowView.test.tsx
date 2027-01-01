import { afterEach, describe, expect, it, vi } from "vitest";

import { loadAllLocaleResources, setAppLanguage } from "@/i18n";
import { act, cleanup, render, screen } from "@/tests/settings-test-utils";
import { QQConnectFlowView } from "../../webui/QQConnectFlowView";

describe("QQConnectFlowView", () => {
  afterEach(async () => {
    cleanup();
    await act(async () => {
      await setAppLanguage("en");
    });
  });

  const baseProps = () => ({
    busy: false,
    error: null as string | null,
    onStart: vi.fn(),
    onCancel: vi.fn(),
    onPoll: vi.fn(async () => null),
  });

  it("surfaces props.error cleanly for start and cancel failures while keeping poll retries quiet", async () => {
    await loadAllLocaleResources();

    const { rerender } = render(
      <QQConnectFlowView
        {...baseProps()}
        connect={null}
        error="Unable to start QQ QR login: portal 502"
        errorAction="start"
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Binding failed: Unable to start QQ QR login: portal 502");

    rerender(
      <QQConnectFlowView
        {...baseProps()}
        connect={{ session_id: "q1", status: "pending", qr_url: "https://example.invalid/qq" }}
        error="Gateway cancel timeout"
        errorAction="cancel"
      />,
    );
    await screen.findByRole("img", { name: "QQ binding QR code" });
    expect(screen.getByRole("alert")).toHaveTextContent("Could not cancel: Gateway cancel timeout");

    rerender(
      <QQConnectFlowView
        {...baseProps()}
        connect={{ session_id: "q1", status: "pending", qr_url: "https://example.invalid/qq" }}
        error="Temporary network blip"
        errorAction="poll"
      />,
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Retrying…");

    await act(async () => {
      await setAppLanguage("zh-CN");
    });
    rerender(
      <QQConnectFlowView
        {...baseProps()}
        connect={null}
        error="Portal unreachable"
        errorAction="start"
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("绑定失败: Portal unreachable");
  });
});
