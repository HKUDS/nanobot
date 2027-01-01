import { afterEach, describe, expect, it, vi } from "vitest";

import { loadAllLocaleResources, setAppLanguage } from "@/i18n";
import { act, cleanup, render, screen } from "@/tests/settings-test-utils";
import { WhatsAppConnectFlowView } from "../../webui/WhatsAppConnectFlowView";

describe("WhatsAppConnectFlowView", () => {
  afterEach(async () => {
    cleanup();
    await act(async () => {
      await setAppLanguage("en");
    });
  });

  const baseProps = () => ({
    busy: false,
    error: null,
    onStart: vi.fn(),
    onCancel: vi.fn(),
    onPoll: vi.fn(async () => null),
  });

  it("maps expired and failed states distinctly from user-initiated cancellation", async () => {
    await loadAllLocaleResources();

    const { rerender } = render(
      <WhatsAppConnectFlowView {...baseProps()} connect={{ session_id: "w1", status: "expired" }} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("This WhatsApp login has expired. Start again.");
    expect(screen.queryByText(/connection attempt stopped/i)).not.toBeInTheDocument();

    rerender(<WhatsAppConnectFlowView {...baseProps()} connect={{ session_id: "w1", status: "failed" }} />);
    expect(screen.getByRole("status")).toHaveTextContent("Unable to connect WhatsApp. Try again.");
    expect(screen.queryByText(/connection attempt stopped/i)).not.toBeInTheDocument();

    rerender(
      <WhatsAppConnectFlowView
        {...baseProps()}
        connect={{ session_id: "w1", status: "failed", message: "WhatsApp QR login failed: timeout" }}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("WhatsApp QR login failed: timeout");

    rerender(<WhatsAppConnectFlowView {...baseProps()} connect={{ session_id: "w1", status: "cancelled" }} />);
    expect(screen.getByRole("status")).toHaveTextContent(
      "The WhatsApp connection attempt stopped. Start again to get a new code.",
    );

    await act(async () => {
      await setAppLanguage("zh-CN");
    });
    rerender(<WhatsAppConnectFlowView {...baseProps()} connect={{ session_id: "w1", status: "expired" }} />);
    expect(screen.getByRole("status")).toHaveTextContent("此次 WhatsApp 登录已过期，请重新开始。");

    rerender(<WhatsAppConnectFlowView {...baseProps()} connect={{ session_id: "w1", status: "failed" }} />);
    expect(screen.getByRole("status")).toHaveTextContent("无法连接 WhatsApp，请重试。");
  });
});
