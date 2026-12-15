import { cleanup, fireEvent, render as renderUI, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import type { ReactElement } from "react";
import { ThreadToastViewport } from "@/components/ui/toast";
import { RecoveryNotice } from "@/components/thread/RecoveryNotice";

const render = (element: ReactElement) => renderUI(element, { wrapper: ThreadToastViewport });
const openDetails = () => fireEvent.click(screen.getByRole("button", { name: "Details" }));

const INTERRUPTED = {
  status: "awaiting_user" as const,
  recovery_id: "recovery-1",
  reason: "tool_state_unknown",
};

describe("RecoveryNotice", () => {
  it("manages continuation lifecycle across acceptance, remount, uncertain tools, failure, unavailability, and re-entry", async () => {
    const onContinue = vi.fn().mockResolvedValue(undefined);
    const onDismiss = vi.fn().mockResolvedValue(undefined);

    // Uncertain tool explanation + acceptance hides resuming state + stays hidden after remount.
    const { unmount } = render(
      <RecoveryNotice state={INTERRUPTED} onContinue={onContinue} onDismiss={onDismiss} />,
    );
    const notice = screen.getByRole("alert");
    expect(notice).toHaveTextContent("A tool may already have run");
    expect(notice.closest(".toast-card")).toHaveAttribute("data-toast-timed", "false");
    openDetails();
    expect(screen.getByRole("dialog")).toHaveTextContent("Tools will not be replayed automatically.");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(onContinue).toHaveBeenCalledOnce();
    unmount();

    render(
      <RecoveryNotice
        state={{ status: "resuming", recovery_id: "recovery-1" }}
        onContinue={onContinue}
        onDismiss={onDismiss}
      />,
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    cleanup();

    // Failed Continue keeps the notice visible with retry guidance.
    const failingContinue = vi.fn().mockRejectedValue(new Error("offline"));
    render(
      <RecoveryNotice
        state={INTERRUPTED}
        onContinue={failingContinue}
        onDismiss={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("Try the recovery action again");
    });
    cleanup();

    // Shows the decision surface again when continuation returns to awaiting_user or failed.
    for (const status of ["awaiting_user", "failed"] as const) {
      const retryContinue = vi.fn().mockResolvedValue(undefined);
      const { rerender } = render(
        <RecoveryNotice
          state={INTERRUPTED}
          onContinue={retryContinue}
          onDismiss={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());

      rerender(
        <RecoveryNotice
          state={{ status: "resuming", recovery_id: "recovery-1" }}
          onContinue={retryContinue}
          onDismiss={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      rerender(
        <RecoveryNotice
          state={{ ...INTERRUPTED, status, reason: "loop_guard" }}
          onContinue={retryContinue}
          onDismiss={vi.fn().mockResolvedValue(undefined)}
        />,
      );
      await waitFor(() => expect(screen.getByRole("alert"), status).toBeInTheDocument());
      cleanup();
    }

    // Does not offer Continue when saved conversation context is unavailable.
    render(
      <RecoveryNotice
        state={{ ...INTERRUPTED, can_continue: false }}
        onContinue={vi.fn().mockResolvedValue(undefined)}
        onDismiss={vi.fn().mockResolvedValue(undefined)}
      />,
    );
    expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Dismiss" })).toBeInTheDocument();
  });

  it("handles blocked image recovery and saved-reply connection recovery", async () => {
    const onInspectImagePreset = vi.fn();
    const state = { ...INTERRUPTED, reason: "model_request_failed", failure_error_kind: "unsupported_image" };
    const actions = { onContinue: vi.fn(), onDismiss: vi.fn(), onInspectImagePreset };
    const { rerender } = render(<RecoveryNotice state={state} {...actions} imageInputBlocked />);
    openDetails();
    expect(screen.getByRole("dialog")).toHaveTextContent("This request includes images");
    expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "View preset" }));
    expect(onInspectImagePreset).toHaveBeenCalledOnce();

    rerender(<RecoveryNotice state={state} {...actions} imageInputBlocked={false} />);
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
    cleanup();

    const onContinue = vi.fn().mockResolvedValue(undefined);
    const onDismiss = vi.fn().mockResolvedValue(undefined);
    const view = render(
      <RecoveryNotice
        state={{ ...INTERRUPTED, reason: "model_request_failed", failure_error_kind: "connection", reply_preserved: true }}
        onContinue={onContinue}
        onDismiss={onDismiss}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Model connection failed");
    openDetails();
    expect(screen.getByRole("dialog")).toHaveTextContent("Reply saved. You can continue.");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(onContinue).toHaveBeenCalledOnce();

    view.rerender(
      <RecoveryNotice
        state={{ ...INTERRUPTED, recovery_id: "no-output", reason: "model_request_failed", failure_error_kind: "connection" }}
        onContinue={onContinue}
        onDismiss={onDismiss}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Model connection failed");
    openDetails();
    expect(screen.getByRole("dialog")).toHaveTextContent("Try again later or choose another model.");
  });

  it("promotes Open model settings for authorization, billing, and connection failures with diagnostics", () => {
    const onOpenAuthSettings = vi.fn();
    render(
      <RecoveryNotice
        state={{
          ...INTERRUPTED,
          reason: "model_request_failed",
          failure_error_kind: "authentication",
          failure_provider: "openai",
          failure_model: "openai/gpt-4o",
          failure_detail: "401 Incorrect API key provided",
        }}
        providerLabel="OpenAI"
        onContinue={vi.fn().mockResolvedValue(undefined)}
        onDismiss={vi.fn().mockResolvedValue(undefined)}
        onOpenSettings={onOpenAuthSettings}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Model provider authorization failed");
    expect(screen.getByRole("alert")).not.toHaveTextContent("Task interrupted");
    expect(screen.queryByRole("button", { name: "Continue" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open model settings" }));
    expect(onOpenAuthSettings).toHaveBeenCalledOnce();

    openDetails();
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent("OpenAI");
    expect(dialog).toHaveTextContent("openai/gpt-4o");
    expect(dialog).toHaveTextContent("401 Incorrect API key provided");
    expect(screen.getByRole("button", { name: "Continue" })).toBeEnabled();
    cleanup();

    for (const errorKind of ["billing", "connection"] as const) {
      const onOpenSettings = vi.fn();
      render(
        <RecoveryNotice
          state={{
            ...INTERRUPTED,
            reason: "model_request_failed",
            failure_error_kind: errorKind,
            failure_provider: "deepseek",
            failure_model: "deepseek-chat",
            failure_detail: "Connection refused by upstream",
          }}
          onContinue={vi.fn().mockResolvedValue(undefined)}
          onDismiss={vi.fn().mockResolvedValue(undefined)}
          onOpenSettings={onOpenSettings}
        />,
      );
      expect(screen.queryByRole("button", { name: "Continue" }), errorKind).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Open model settings" }));
      expect(onOpenSettings, errorKind).toHaveBeenCalledOnce();

      openDetails();
      const diagnostics = screen.getByTestId("recovery-diagnostics");
      expect(diagnostics, errorKind).toHaveTextContent("deepseek");
      expect(diagnostics, errorKind).toHaveTextContent("deepseek-chat");
      expect(diagnostics, errorKind).toHaveTextContent("Connection refused by upstream");
      expect(screen.getByRole("button", { name: "Continue" }), errorKind).toBeEnabled();
      cleanup();
    }
  });
});
