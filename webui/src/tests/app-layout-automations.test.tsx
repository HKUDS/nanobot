import {
  scenario, connectSpy, requestMutationSpy, sidebarStateUpdateHandlers, getTopBar,
  clickTopBarMenuItem, findDrawerButton, mockFetchRoutes, currentMonthTimestamp,
  baseSettingsPayload, resetAppScenario,
} from "./app-layout-fixture";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import i18n from "@/i18n";
import type { SidebarStatePayload } from "@/lib/types";
import App from "@/App";
import { openOverview } from "./open-overview";

describe("App layout", () => {
  it("renders Automations surface, stable chat links, one-shot editing, expandable details, and zh-CN localization", async () => {
    {
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/webui/automations": {
          jobs: [
            {
              id: "job-1",
              name: "Daily repo check",
              enabled: true,
              protected: false,
              delete_after_run: false,
              schedule: { kind: "every", every_ms: 86_400_000 },
              payload: {
                message: "Check the repo status",
                kind: "agent_turn",
              },
              state: {
                next_run_at_ms: currentMonthTimestamp(17),
                last_status: "ok",
                pending: false,
                run_history: [],
              },
              origin: {
                session_key: "websocket:chat-a",
                channel: "websocket",
                chat_id: "chat-a",
                title: "Release prep",
                preview: "Check release blockers",
              },
            },
            {
              id: "external-quiz",
              name: "WeChat quiz",
              enabled: true,
              protected: false,
              delete_after_run: false,
              schedule: { kind: "cron", expr: "30 9-23 * * *", tz: "Asia/Shanghai" },
              payload: {
                message: "Send a quiz",
                kind: "agent_turn",
              },
              state: {
                next_run_at_ms: currentMonthTimestamp(17, 11, 30),
                last_status: "ok",
                pending: false,
                run_history: [],
              },
              origin: {
                channel: "weixin",
                title: "",
                preview: "",
              },
            },
            {
              id: "dream",
              name: "dream",
              enabled: true,
              protected: true,
              schedule: { kind: "every", every_ms: 60_000 },
              payload: { message: "", kind: "system_event" },
              state: { next_run_at_ms: null, pending: false, run_history: [] },
              origin: null,
            },
          ],
        },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      const topBar = getTopBar();
      await clickTopBarMenuItem(/^Automations/, topBar);

      const heading = await screen.findByRole(
        "heading",
        { name: "Automations" },
        { timeout: 5_000 },
      );
      expect(heading).toBeInTheDocument();
      const automationsMain = heading.closest("main");
      expect(automationsMain).not.toBeNull();
      expect(within(automationsMain as HTMLElement).queryByText("Settings")).not.toBeInTheDocument();
      expect((await screen.findAllByText(
        "Daily repo check",
        {},
        { timeout: 5_000 },
      )).length).toBeGreaterThanOrEqual(1);
      expect(screen.queryByText("Check the repo status")).not.toBeInTheDocument();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /Daily repo check/ }));
      expect(within(screen.getByRole("dialog", { name: "Daily repo check" })).getByText("Check the repo status")).toBeVisible();
      const detail = within(screen.getByRole("dialog", { name: "Daily repo check" }));
      expect(detail.queryByText("Release prep")).not.toBeInTheDocument();
      const user = userEvent.setup();
      await user.click(detail.getByRole("button", { name: "More actions" }));
      expect(screen.getByRole("menuitem", { name: "Open a chat" })).toHaveAttribute(
        "href", "#/chat/websocket%3Achat-a",
      );
      await user.keyboard("{Escape}");
      expect(detail.getByRole("button", { name: "More actions" })).toHaveFocus();
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(screen.getByText("WeChat quiz")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /WeChat quiz/ }));
      expect(screen.getByText("WeChat")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(screen.queryByText("weixin:wx-chat")).not.toBeInTheDocument();
      expect(screen.queryByText("memory with dream state")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /dream/ })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "System tasks 1" })).not.toBeInTheDocument();
      expect(screen.queryByText("dream")).not.toBeInTheDocument();
      expect(within(topBar).getByRole("navigation", { name: "Breadcrumb" })).toHaveTextContent("Automations");
      expect(document.title).toBe("Automations");
    }

    await resetAppScenario();
    {
      const key = "websocket:linked-chat";
      scenario.mockSessions = [{
        key, channel: "websocket", chatId: "linked-chat", createdAt: null, updatedAt: null,
        title: "Stored title", preview: "Original preview",
      }];
      const sidebarState: SidebarStatePayload = {
        schema_version: 1, pinned_keys: [], session_order: [],
        title_overrides: { [key]: "推特大战场" }, project_name_overrides: {},
        tags_by_key: {}, collapsed_groups: {}, workbench: { version: 1, tabs: {} },
        view: { density: "comfortable", show_archived: false, sort: "updated_desc" },
      };
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/webui/sidebar-state": sidebarState,
        "/api/webui/automations": { jobs: [{
          id: "reminder", name: "Drink water", enabled: true,
          schedule: { kind: "every", every_ms: 60_000 },
          payload: { message: "Take a break" },
          state: { next_run_at_ms: currentMonthTimestamp(17) },
          origin: { session_key: key, channel: "websocket", chat_id: "linked-chat",
            title: "Stored title", preview: "Original preview" },
        }] },
      });
      render(<App />);
      const topBar = await screen.findByTestId("workspace-top-bar");
      const drawer = await openOverview();
      await findDrawerButton(drawer, "推特大战场");
      await clickTopBarMenuItem(/^Automations/, topBar);
      fireEvent.click(await screen.findByRole("button", { name: /Drink water/ }));
      const dialog = screen.getByRole("dialog", { name: "Drink water" });
      expect(within(dialog).queryByText("推特大战场")).not.toBeInTheDocument();
      expect(within(dialog).queryByText("Stored title")).not.toBeInTheDocument();
      const user = userEvent.setup();
      await user.click(within(dialog).getByRole("button", { name: "More actions" }));
      expect(screen.getByRole("menuitem", { name: "Open a chat" })).toHaveAttribute(
        "href", "#/chat/websocket%3Alinked-chat",
      );
      for (const title of ["新会话名称", ""]) {
        act(() => {
          sidebarStateUpdateHandlers.forEach((handler) => handler({
            ...sidebarState, title_overrides: title ? { [key]: title } : {},
          }));
        });
        const expected = title || "Stored title";
        expect(within(dialog).queryByText(expected)).not.toBeInTheDocument();
        expect(screen.getByRole("menuitem", { name: "Open a chat" })).toHaveAttribute(
          "href", "#/chat/websocket%3Alinked-chat",
        );
      }
      await user.keyboard("{Escape}");
      expect(within(dialog).getByRole("button", { name: "More actions" })).toHaveFocus();
      expect(requestMutationSpy).not.toHaveBeenCalled();
    }

    await resetAppScenario();
    {
      const pastOneShot = {
        id: "past-one-shot",
        name: "Past one-shot",
        enabled: true,
        protected: false,
        delete_after_run: true,
        schedule: { kind: "at", at_ms: 1 },
        payload: {
          message: "Old one-shot message",
          kind: "agent_turn",
        },
        state: {
          next_run_at_ms: null,
          last_run_at_ms: currentMonthTimestamp(12),
          last_status: "ok",
          pending: false,
          run_history: [],
        },
        origin: {
          session_key: "websocket:chat-a",
          channel: "websocket",
          chat_id: "chat-a",
          title: "Release prep",
          preview: "Check release blockers",
        },
      };
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/webui/automations": { jobs: [pastOneShot] },
      });
      requestMutationSpy.mockResolvedValueOnce({
        jobs: [{
          ...pastOneShot,
          payload: { ...pastOneShot.payload, message: "Updated one-shot message" },
        }],
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await clickTopBarMenuItem(/^Automations/);

      expect((await screen.findAllByText("Past one-shot")).length).toBeGreaterThanOrEqual(1);
      fireEvent.click(screen.getByRole("button", { name: /Past one-shot/ }));
      const runDetail = within(screen.getByRole("dialog", { name: "Past one-shot" }));
      expect(runDetail.getByText("Completed")).toBeVisible();
      expect(runDetail.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
      fireEvent.click(runDetail.getByRole("button", { name: "Close" }));
      fireEvent.click(screen.getByRole("button", { name: "Tasks" }));
      fireEvent.click(screen.getByRole("button", { name: /Past one-shot/ }));
      fireEvent.click(screen.getByRole("button", { name: "Edit" }));
      await screen.findByRole("dialog", { name: "Edit task" });
      expect(screen.queryByText("Run time must be in the future.")).not.toBeInTheDocument();
      expect(
        screen.queryByText("Update the prompt and schedule. The linked chat stays unchanged."),
      ).not.toBeInTheDocument();
      expect(screen.getByDisplayValue("Old one-shot message")).toHaveClass(
        "min-h-[160px]",
        "resize-none",
      );

      fireEvent.change(screen.getByDisplayValue("Old one-shot message"), {
        target: { value: "Updated one-shot message" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));

      await waitFor(() => {
        expect(requestMutationSpy).toHaveBeenCalledWith(
          "automation.update",
          {
            id: "past-one-shot",
            values: {
              name: "Past one-shot",
              message: "Updated one-shot message",
            },
          },
          20_000,
        );
      });
    }

    await resetAppScenario();
    {
      const longMessage = [
        "Review the release plan and prepare a concise status update for the channel.",
        "Include blockers, owners, follow-up dates, and any risky assumptions that changed since yesterday.",
        "Keep the output actionable and avoid repeating context that the team already confirmed in the thread.",
        "If a dependency looks stale, call it out explicitly and ask for a fresh owner update.",
        "This message is intentionally long enough to require progressive disclosure in the automation details panel.",
        "The full content should remain available without forcing the user into a small nested scroll area.",
      ].join("\n");
      const history = [
        { run_at_ms: currentMonthTimestamp(12), status: "error", duration_ms: 900, error: "oldest failure" },
        { run_at_ms: currentMonthTimestamp(13), status: "error", duration_ms: 800, error: "second oldest failure" },
        { run_at_ms: currentMonthTimestamp(14), status: "ok", duration_ms: 700 },
        { run_at_ms: currentMonthTimestamp(15), status: "ok", duration_ms: 600 },
        { run_at_ms: currentMonthTimestamp(16), status: "ok", duration_ms: 500 },
        { run_at_ms: currentMonthTimestamp(17), status: "ok", duration_ms: 400 },
      ];
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/webui/automations": {
          jobs: [
            {
              id: "long-details",
              name: "Long detail automation",
              enabled: true,
              protected: false,
              delete_after_run: false,
              schedule: { kind: "every", every_ms: 3_600_000 },
              payload: {
                message: longMessage,
                kind: "agent_turn",
              },
              state: {
                next_run_at_ms: currentMonthTimestamp(18),
                last_status: "ok",
                pending: false,
                run_history: history,
              },
              origin: {
                session_key: "websocket:chat-a",
                channel: "websocket",
                chat_id: "chat-a",
                title: "Release prep",
                preview: "Check release blockers",
              },
            },
          ],
        },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await clickTopBarMenuItem(/^Automations/);

      fireEvent.click(await screen.findByRole(
        "button",
        { name: /Long detail automation.*Planned/ },
        { timeout: 5_000 },
      ));
      const detailPanel = await screen.findByRole("dialog", { name: "Long detail automation" });
      const message = Array.from(detailPanel.querySelectorAll("section p")).find(
        (node) => node.textContent === longMessage,
      ) as HTMLElement | undefined;
      expect(message).toBeTruthy();
      const preview = message!.closest(".expandable-text")!;
      expect(preview).toHaveAttribute("data-state", "closed");

      fireEvent.click(within(detailPanel).getByRole("button", { name: "Show more" }));
      expect(within(detailPanel).getByRole("button", { name: "Show less" })).toBeInTheDocument();
      expect(preview).toHaveAttribute("data-state", "open");
      expect(preview).toContainElement(message!);

      expect(within(detailPanel).queryByText("Recent health")).not.toBeInTheDocument();
      expect(within(detailPanel).queryByRole("button", { name: /Run history/ })).not.toBeInTheDocument();
      expect(within(detailPanel).queryByText(/oldest failure/)).not.toBeInTheDocument();
      expect(within(detailPanel).queryByText("No error recorded")).not.toBeInTheDocument();
    }

    await resetAppScenario();
    {
      await i18n.changeLanguage("zh-CN");
      mockFetchRoutes({
        "/api/settings": baseSettingsPayload(),
        "/api/webui/automations": {
          jobs: [
            {
              id: "job-zh",
              name: "每日检查",
              enabled: true,
              protected: false,
              delete_after_run: false,
              schedule: { kind: "every", every_ms: 86_400_000 },
              payload: {
                message: "检查仓库状态",
                kind: "agent_turn",
              },
              state: {
                next_run_at_ms: currentMonthTimestamp(17),
                last_run_at_ms: currentMonthTimestamp(16),
                last_status: "ok",
                pending: false,
                run_history: [
                  {
                    run_at_ms: currentMonthTimestamp(16),
                    status: "ok",
                    duration_ms: 500,
                  },
                ],
              },
              origin: {
                session_key: "websocket:chat-a",
                channel: "websocket",
                chat_id: "chat-a",
                title: "发布准备",
                preview: "检查发布阻塞项",
              },
            },
          ],
        },
      });

      render(<App />);

      await waitFor(() => expect(connectSpy).toHaveBeenCalled());
      await clickTopBarMenuItem(/^任务/);

      const heading = await screen.findByRole("heading", { name: "任务" });
      expect(heading).toBeInTheDocument();
      const automationsMain = heading.closest("main");
      expect(automationsMain).not.toBeNull();
      expect(within(automationsMain as HTMLElement).queryByText("设置")).not.toBeInTheDocument();
      expect(screen.queryByText("任务队列")).not.toBeInTheDocument();
      expect(screen.getAllByText("每日检查").length).toBeGreaterThanOrEqual(1);
      expect(screen.queryByText("检查仓库状态")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /每日检查.*计划运行/ }));
      const detail = within(screen.getByRole("dialog", { name: "每日检查" }));
      expect(detail.getByText("检查仓库状态")).toBeVisible();
      expect(detail.queryByText(/每 1天/)).not.toBeInTheDocument();
      fireEvent.click(detail.getByRole("button", { name: "任务信息" }));
      expect(within(screen.getByRole("dialog", { name: "任务信息" })).getByText(/每 1天/)).toBeVisible();
      expect(screen.queryByText("最近健康状态")).not.toBeInTheDocument();
      expect(screen.queryByText("近期无问题")).not.toBeInTheDocument();
      expect(screen.queryByText("Workspace automations")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "刷新" })).not.toBeInTheDocument();
      expect(document.title).toBe("任务");
    }
  }, 25_000);
});
