import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { preloadMarkdownText } from "@/components/MarkdownText";
import { ThreadShell } from "@/components/thread/ThreadShell";
import type { UIMessage } from "@/lib/types";
import { makeClient, wrap, session, resetThreadSubtest, setupThreadShell } from "./thread-shell-fixtures";
import { transcriptFromSimpleMessages, httpJson } from "./thread-shell-payloads";
import { modelSettings } from "./thread-shell-settings";

describe("ThreadShell", () => {
  beforeEach(setupThreadShell);

  it("shows legacy and live context usage, clears on compaction, closes on new chat, and restores only with newer usage", async () => {
    // Legacy history usage and compaction clearing.
    {
      const client = makeClient();
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => {
        if (String(input).includes("websocket%3Ausage-chart/webui-thread")) {
          return Promise.resolve(httpJson({
            schemaVersion: 3,
            messages: [
              {
                id: "assistant-1", role: "assistant", content: "First response", turnId: "turn-1", createdAt: 1_000,
                usage: { prompt_tokens: 18_000, completion_tokens: 280, cached_tokens: 12_000, request_count: 2 },
                roundUsages: [
                  { prompt_tokens: 8_000, completion_tokens: 120, cached_tokens: 2_000 },
                  { prompt_tokens: 10_000, completion_tokens: 160, cached_tokens: 10_000 },
                ],
              },
              {
                id: "assistant-2", role: "assistant", content: "Second response", turnId: "turn-2", createdAt: 2_000,
                contextWindowTokens: 65_536,
                usage: { prompt_tokens: 29_400, completion_tokens: 416, cached_tokens: 26_180, context_tokens: 14_700, request_count: 2 },
                roundUsages: [
                  { prompt_tokens: 13_000, completion_tokens: 180, cached_tokens: 10_000 },
                  { prompt_tokens: 16_400, completion_tokens: 236, cached_tokens: 16_180 },
                ],
              },
            ] satisfies UIMessage[],
          }));
        }
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
      }));
      render(wrap(client, <ThreadShell session={session("usage-chart")} title="Usage chart" onToggleSidebar={() => {}}
        settingsSnapshot={modelSettings("openai-codex/gpt-5.5", "openai_codex")} />, "openai-codex/gpt-5.5"));
      const trigger = await screen.findByTestId("composer-context-usage");
      fireEvent.click(trigger);
      expect(screen.getByRole("progressbar", { name: "Context" })).toHaveAttribute("aria-valuenow", "22");
      expect(screen.getByRole("button", { name: "Play context history" })).toBeDisabled();
      expect(screen.getByTestId("composer-context-meter")).toBeInTheDocument();
      for (const phase of ["started", "failed"] as const) {
        act(() => client._emitChat("usage-chart", {
          event: "context_compaction", chat_id: "usage-chart", compaction_id: "failed", phase,
        }));
        expect(screen.getByTestId("composer-context-meter")).toBeInTheDocument();
      }
      act(() => client._emitChat("usage-chart", {
        event: "context_compaction", chat_id: "usage-chart", compaction_id: "success", phase: "succeeded",
      }));
      expect(screen.getByTestId("composer-context-usage")).toHaveAttribute("aria-expanded", "true");
      expect(screen.getByRole("progressbar", { name: "Context" })).not.toHaveAttribute("aria-valuenow");
      expect(screen.queryByTestId("composer-context-meter")).not.toBeInTheDocument();
      fireEvent.click(screen.getByTestId("composer-context-usage"));
      await waitFor(() => expect(screen.getByTestId("composer-context-usage")).toHaveAttribute("aria-expanded", "false"));
      expect(screen.getByTestId("composer-context-usage")).toHaveAccessibleName("Open context usage");
      expect(screen.queryByTestId("composer-context-meter")).not.toBeInTheDocument();
      await resetThreadSubtest();
    }

    // Closes the context sidebar when starting a new conversation.
    {
      const client = makeClient();
      const envelope = { chat_id: "live-usage", turn_id: "live-turn" };
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => Promise.resolve(
        String(input).includes("websocket%3Alive-usage/webui-thread")
          ? httpJson({ schemaVersion: 3, projection: "events", active_turn_id: "live-turn", has_pending_tool_calls: true,
              events: [{ ...envelope, event: "user_message", text: "Waiting for answer", starts_turn: true, turn_seq: 0 }] })
          : { ok: false, status: 404, json: async () => ({}) },
      )));
      const footer = document.createElement("div");
      document.body.append(footer);
      try {
        const view = render(wrap(client, <ThreadShell composerPortalTarget={footer}
          session={session("live-usage")} title="Live usage" onToggleSidebar={() => {}}
          settingsSnapshot={modelSettings("test-model", "deepseek")} />));
        await screen.findByText("Waiting for answer");
        act(() => client._emitChat("live-usage", { ...envelope, event: "model_request", request_id: "first", run_id: "run",
          phase: "completed", sequence: 1, turn_seq: 1, context_window_tokens: 1000,
          usage: { prompt_tokens: 100, context_tokens: 100 },
          context_graph: { nodes: [{ path: "/first.md", name: "first.md", state: "loaded", tokens: 40 }], edges: [] },
        }));
        const trigger = await screen.findByTestId("composer-context-usage");
        const host = document.querySelector(".thread-preview-layout")!;
        Object.defineProperty(host, "clientWidth", { value: 1000 });
        fireEvent(window, new Event("resize"));
        fireEvent.click(trigger);
        expect(await screen.findByRole("button", { name: "first.md" })).toBeInTheDocument();
        expect(screen.getByTestId("context-sidebar")).toBeInTheDocument();
        await act(async () => view.rerender(wrap(client, <ThreadShell composerPortalTarget={footer}
          session={null} title="New conversation" onToggleSidebar={() => {}}
          settingsSnapshot={modelSettings("test-model", "deepseek")} />)));
        await waitFor(() => expect(screen.queryByTestId("context-sidebar")).not.toBeInTheDocument());
        expect(footer).toContainElement(screen.getByRole("textbox"));
      } finally {
        footer.remove();
      }
      await resetThreadSubtest();
    }

    // Updates composer usage from active model snapshots without changing the body.
    {
      const client = makeClient();
      const envelope = { chat_id: "live-usage", turn_id: "live-turn" };
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => Promise.resolve(
        String(input).includes("websocket%3Alive-usage/webui-thread")
          ? httpJson({ schemaVersion: 3, projection: "events", active_turn_id: "live-turn", has_pending_tool_calls: true,
              events: [{ ...envelope, event: "user_message", text: "Waiting for answer", starts_turn: true, turn_seq: 0 }] })
          : { ok: false, status: 404, json: async () => ({}) },
      )));
      const footer = document.createElement("div");
      document.body.append(footer);
      try {
        const view = render(wrap(client, <ThreadShell
          composerPortalTarget={footer}
          session={session("live-usage")} title="Live usage" onToggleSidebar={() => {}}
          settingsSnapshot={modelSettings("test-model", "deepseek")}
        />));
        await screen.findByText("Waiting for answer");
        act(() => client._emitChat("live-usage", { ...envelope, event: "model_request", request_id: "first", run_id: "run",
          phase: "completed", sequence: 1, turn_seq: 1, context_window_tokens: 1000,
          usage: { prompt_tokens: 100, completion_tokens: 10, context_tokens: 100, request_count: 1 },
          round_usages: [{ prompt_tokens: 100, completion_tokens: 10 }],
          context_graph: { nodes: [{ path: "/first.md", name: "first.md", state: "loaded", tokens: 40 }], edges: [] },
        }));
        const trigger = await screen.findByTestId("composer-context-usage");
        expect(trigger).toHaveAccessibleName("Context 10%. Open context usage");
        act(() => client._emitChat("live-usage", { ...envelope, event: "model_request", request_id: "second", run_id: "run",
          phase: "completed", sequence: 2, turn_seq: 2, context_window_tokens: 1000,
          usage: { prompt_tokens: 300, completion_tokens: 20, context_tokens: 200, request_count: 2 },
          round_usages: [{ prompt_tokens: 100, completion_tokens: 10 }, { prompt_tokens: 200, completion_tokens: 10 }],
          context_graph: { nodes: [{ path: "/second.md", name: "second.md", state: "loaded", tokens: 60 }], edges: [] },
        }));
        expect(trigger).toHaveAccessibleName("Context 20%. Open context usage");
        const input = screen.getByRole("textbox");
        expect(footer).toContainElement(input);
        fireEvent.change(input, { target: { value: "Preserve this draft" } });
        const host = document.querySelector(".thread-preview-layout")!;
        Object.defineProperty(host, "clientWidth", { value: 1000 });
        fireEvent(window, new Event("resize"));
        act(() => input.focus());
        fireEvent.click(trigger);
        expect(host.querySelector(".thread-conversation")).toContainElement(input);
        expect(footer).not.toContainElement(input);
        expect(input).toHaveValue("Preserve this draft");
        expect(input).toHaveFocus();
        expect(screen.getByRole("progressbar", { name: "Context" })).toHaveAttribute("aria-valuenow", "20");
        expect(await screen.findByRole("button", { name: "second.md" })).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Play context history" })).toBeEnabled();
        expect(screen.getByText("Waiting for answer")).toBeInTheDocument();
        const sidebar = screen.getByTestId("context-sidebar");
        let finishExit!: () => void;
        const finished = new Promise<void>((resolve) => { finishExit = resolve; });
        Object.defineProperty(sidebar, "getAnimations", { value: () => [{ finished }] });
        fireEvent.click(trigger);
        expect(screen.getByTestId("context-sidebar")).toBe(sidebar);
        expect(sidebar).toHaveAttribute("data-closing");
        expect(footer).toContainElement(input);
        expect(input).toHaveValue("Preserve this draft");
        await act(async () => finishExit());
        await waitFor(() => expect(screen.queryByTestId("context-sidebar")).not.toBeInTheDocument());
        view.unmount();
      } finally {
        footer.remove();
      }
      await resetThreadSubtest();
    }

    // Restores context after compaction only with newer usage.
    for (const newReply of [false, true]) {
      const client = makeClient();
      const messages: UIMessage[] = [
        {
          id: "old", role: "assistant", content: "Before compact", createdAt: 1_000,
          contextWindowTokens: 1_000_000, usage: { context_tokens: 170_000 },
          roundUsages: [{ prompt_tokens: 170_000 }],
        },
        {
          id: "compact", role: "assistant", kind: "compaction", content: "", createdAt: 2_000,
          compaction: { id: "compact", phase: "succeeded" },
        },
      ];
      if (newReply) messages.push({
        id: "new", role: "assistant", content: "After compact", createdAt: 3_000,
        contextWindowTokens: 1_000_000, usage: { context_tokens: 20_700 },
      });
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => Promise.resolve(
        String(input).includes("websocket%3Acompact-usage/webui-thread")
          ? httpJson({ schemaVersion: 3, messages })
          : { ok: false, status: 404, json: async () => ({}) },
      )));
      render(wrap(client, <ThreadShell
        session={session("compact-usage")} title="Compact usage" onToggleSidebar={() => {}}
        settingsSnapshot={modelSettings("test-model", "deepseek")}
      />));
      await screen.findByText("Before compact");
      const trigger = await screen.findByTestId("composer-context-usage");
      if (newReply) {
        expect(trigger).toHaveAccessibleName("Context 2%. Open context usage");
        expect(screen.getByTestId("composer-context-meter")).toBeInTheDocument();
      } else {
        expect(trigger).toHaveAccessibleName("Open context usage");
        expect(screen.queryByTestId("composer-context-meter")).not.toBeInTheDocument();
      }
      await resetThreadSubtest();
    }
  });

  it("switches context in the same side slot unless multiple panes are visible", async () => {
    for (const multiplePanes of [false, true]) {
      const geometry = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
        const bottom = this.classList.contains("thread-preview-layout") ? 900
          : this.classList.contains("thread-composer-surface") && this.isConnected ? 880 : 0;
        return DOMRect.fromRect({ x: 0, y: 0, width: 1000, height: bottom });
      });
      const client = makeClient();
      const envelope = { chat_id: "live-usage", turn_id: "live-turn" };
      vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL) => Promise.resolve(
        String(input).includes("websocket%3Alive-usage/webui-thread")
          ? httpJson({ schemaVersion: 3, projection: "events", active_turn_id: "live-turn", has_pending_tool_calls: true,
              events: [{ ...envelope, event: "user_message", text: "Waiting for answer", starts_turn: true, turn_seq: 0 }] })
          : { ok: false, status: 404, json: async () => ({}) },
      )));
      const footer = document.createElement("div");
      document.body.append(footer);
      try {
        const view = render(wrap(client, <ThreadShell
          composerPortalTarget={footer} multiplePanes={multiplePanes}
          session={session("live-usage")} title="Live usage" onToggleSidebar={() => {}}
          settingsSnapshot={modelSettings("test-model", "deepseek")}
        />));
        await screen.findByText("Waiting for answer");
        act(() => client._emitChat("live-usage", { ...envelope, event: "model_request", request_id: "first", run_id: "run",
          phase: "completed", sequence: 1, turn_seq: 1, context_window_tokens: 1000,
          usage: { prompt_tokens: 100, completion_tokens: 10, context_tokens: 100, request_count: 1 },
          round_usages: [{ prompt_tokens: 100, completion_tokens: 10 }],
          context_graph: { nodes: [{ path: "/first.md", name: "first.md", state: "loaded", tokens: 40 }], edges: [] },
        }));
        const trigger = await screen.findByTestId("composer-context-usage");
        const input = screen.getByRole("textbox");
        expect(footer).toContainElement(input);
        const host = document.querySelector(".thread-preview-layout")!;
        Object.defineProperty(host, "clientWidth", { value: 1000 });
        fireEvent(window, new Event("resize"));
        fireEvent.click(trigger);
        expect(await screen.findByRole("button", { name: "first.md" })).toBeInTheDocument();
        if (!multiplePanes) {
          expect((host as HTMLElement).style.getPropertyValue("--sidebar-bottom-inset")).toBe("20px");
        } else {
          expect(footer).toContainElement(input);
        }
        const sidebar = screen.getByTestId("context-sidebar");
        await act(async () => view.rerender(wrap(client, <ThreadShell
          composerPortalTarget={footer} multiplePanes={multiplePanes}
          session={session("other-usage")} title="Other usage" onToggleSidebar={() => {}}
          settingsSnapshot={modelSettings("test-model", "deepseek")}
        />)));
        expect(screen.queryByRole("button", { name: "first.md" })).not.toBeInTheDocument();
        if (!multiplePanes) {
          expect(screen.getByTestId("context-sidebar")).toBe(sidebar);
          expect(screen.getByRole("progressbar", { name: "Context" })).not.toHaveAttribute("aria-valuenow");
          expect((host as HTMLElement).style.getPropertyValue("--sidebar-bottom-inset")).toBe("20px");
        }
        act(() => client._emitChat("other-usage", {
          event: "model_request", chat_id: "other-usage", turn_id: "other-turn", request_id: "other", run_id: "other-run",
          phase: "completed", sequence: 1, turn_seq: 1, context_window_tokens: 1000,
          usage: { prompt_tokens: 200, context_tokens: 200 },
          request_usage: { prompt_tokens: 200, context_tokens: 200 },
          context_graph: { nodes: [{ path: "/other.md", name: "other.md", state: "loaded", tokens: 60 }], edges: [] },
        }));
        const newInput = screen.getByRole("textbox");
        expect(newInput).not.toBe(input);
        if (multiplePanes) {
          await waitFor(() => expect(screen.queryByTestId("context-sidebar")).not.toBeInTheDocument());
          expect(host).not.toHaveAttribute("data-preview-open");
          expect(footer).toContainElement(newInput);
          fireEvent.click(screen.getByTestId("composer-context-usage"));
        } else {
          expect(screen.getByTestId("context-sidebar")).toBe(sidebar);
        }
        expect(await screen.findByRole("button", { name: "other.md" })).toBeInTheDocument();
        expect(screen.getByRole("progressbar", { name: "Context" })).toHaveAttribute("aria-valuenow", "20");
        if (multiplePanes) {
          expect(footer).toContainElement(newInput);
        } else {
          expect((host as HTMLElement).style.getPropertyValue("--sidebar-bottom-inset")).toBe("20px");
          expect(host.querySelector(".thread-conversation")).toContainElement(newInput);
        }
        fireEvent.click(screen.getByTestId("composer-context-usage"));
        await waitFor(() => expect(screen.queryByTestId("context-sidebar")).not.toBeInTheDocument());
        await act(async () => view.rerender(wrap(client, <ThreadShell
          composerPortalTarget={footer} multiplePanes={multiplePanes}
          session={session("live-usage")} title="Live usage" onToggleSidebar={() => {}}
          settingsSnapshot={modelSettings("test-model", "deepseek")}
        />)));
        expect(host).not.toHaveAttribute("data-preview-open");
        expect(screen.queryByTestId("context-sidebar")).not.toBeInTheDocument();
        view.unmount();
      } finally {
        footer.remove();
        geometry.mockRestore();
      }
      await resetThreadSubtest();
    }
  });

  it("moves session handles into split panes and keeps unreadable inferred/explicit file references non-interactive", async () => {
    {
      const client = makeClient();
      const portal = document.createElement("div");
      document.body.append(portal);
      try {
        const activeSession = {
          ...session("pane-handle"),
          handle: { id: "handle_11111111111111111111111111111111", name: "soro" },
        };
        const { unmount } = render(wrap(client, <ThreadShell
          session={activeSession} title="Single pane" onToggleSidebar={() => {}}
          hideHeaderTitle headerPortalTarget={portal}
        />));
        expect(within(portal).queryByText("@soro")).not.toBeInTheDocument();
        expect(screen.queryByLabelText("Session @soro")).not.toBeInTheDocument();
        unmount();

        const splitView = render(wrap(client, <ThreadShell
          session={activeSession} title="Split pane" onToggleSidebar={() => {}}
          hideHeaderTitle multiplePanes headerPortalTarget={portal}
        />));
        expect(screen.getByLabelText("Session @soro")).toHaveTextContent(/^@soro$/);
        expect(within(portal).queryByText("@soro")).not.toBeInTheDocument();
        splitView.unmount();
      } finally {
        portal.remove();
      }
      await resetThreadSubtest();
    }

    await preloadMarkdownText();
    for (const { kind, content, path } of [
      { kind: "inferred", content: "Unreadable file: `prompts/dream.md`", path: "prompts/dream.md" },
      { kind: "explicit", content: "[Python code](／home/example/workspace/model_check.py)", path: "／home/example/workspace/model_check.py" },
    ]) {
      const client = makeClient();
      let resolveProbe!: (value: Response) => void;
      const probe = new Promise<Response>((resolve) => { resolveProbe = resolve; });
      const fetchMock = vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("websocket%3Apreview-error/webui-thread")) {
          return Promise.resolve(httpJson(transcriptFromSimpleMessages([{ role: "assistant", content }])));
        }
        if (url.includes("websocket%3Apreview-error/file-preview?")) return probe;
        return Promise.resolve({ ok: false, status: 404, json: async () => ({}) });
      });
      vi.stubGlobal("fetch", fetchMock);
      render(wrap(client, <ThreadShell session={session("preview-error")} title="Preview error" onToggleSidebar={() => {}} />));
      const reference = await screen.findByTestId("inline-file-path");
      await waitFor(() => expect(fetchMock, kind).toHaveBeenCalledWith(
        expect.stringContaining(`file-preview?path=${encodeURIComponent(path)}&probe=1`),
        expect.anything(),
      ));
      await act(async () => {
        resolveProbe({ ok: false, status: 500, text: async () => "failed to read file", json: async () => ({}) } as Response);
        await probe;
        await Promise.resolve();
      });
      expect(reference, kind).not.toHaveAttribute("role");
      expect(reference, kind).not.toHaveAttribute("tabindex");
      fireEvent.click(reference);
      expect(screen.queryByText("failed to read file"), kind).not.toBeInTheDocument();
      await resetThreadSubtest();
    }
  });
});
