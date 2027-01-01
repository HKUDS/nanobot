import { afterEach, describe, expect, it, vi } from "vitest";

import { loadAllLocaleResources, setAppLanguage } from "@/i18n";
import { act, cleanup, render, screen } from "@/tests/settings-test-utils";
import { FeishuConnectFlowView } from "../../webui/FeishuConnectFlowView";

describe("FeishuConnectFlowView", () => {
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
      <FeishuConnectFlowView {...baseProps()} connect={{ session_id: "f1", status: "expired" }} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("This Feishu connection has expired. Start again.");
    expect(screen.queryByText("Connection stopped.")).not.toBeInTheDocument();

    rerender(<FeishuConnectFlowView {...baseProps()} connect={{ session_id: "f1", status: "failed" }} />);
    expect(screen.getByRole("status")).toHaveTextContent("Unable to connect Feishu. Try again.");
    expect(screen.queryByText("Connection stopped.")).not.toBeInTheDocument();

    rerender(
      <FeishuConnectFlowView
        {...baseProps()}
        connect={{ session_id: "f1", status: "failed", message: "Handshake rejected" }}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Handshake rejected");

    rerender(<FeishuConnectFlowView {...baseProps()} connect={{ session_id: "f1", status: "cancelled" }} />);
    expect(screen.getByRole("status")).toHaveTextContent("Connection stopped.");

    await act(async () => {
      await setAppLanguage("zh-CN");
    });
    rerender(<FeishuConnectFlowView {...baseProps()} connect={{ session_id: "f1", status: "expired" }} />);
    expect(screen.getByRole("status")).toHaveTextContent("此次飞书连接已过期，请重新开始。");

    rerender(<FeishuConnectFlowView {...baseProps()} connect={{ session_id: "f1", status: "failed" }} />);
    expect(screen.getByRole("status")).toHaveTextContent("无法连接飞书，请重试。");
  });
});
