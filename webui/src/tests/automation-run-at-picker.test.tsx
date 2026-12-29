import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AutomationRunAtPicker, normalizeAutomationTime, parseAutomationRunAt } from "@/components/settings/system/AutomationRunAtPicker";
import { AutomationEditDialog, AutomationsSettings } from "@/components/settings/system/AutomationsSettings";
import i18n from "@/i18n";
import type { SessionAutomationJob } from "@/lib/types";

describe("automation-run-at-picker", () => {
  afterEach(async () => {
    cleanup();
    if (i18n.language !== "en") {
      await act(() => i18n.changeLanguage("en"));
    }
  });

  function Harness({ initial = "2032-09-12T09:37", timeZone }: { initial?: string; timeZone?: string }) {
    const [value, setValue] = useState(initial);
    return <AutomationRunAtPicker value={value} onChange={setValue} timeZone={timeZone} />;
  }

  function dayName(value: string) {
    return new Intl.DateTimeFormat("en", { dateStyle: "full" }).format(parseAutomationRunAt(`${value}T12:00`)!);
  }

  describe("Automation run time picker", () => {
    it("supports themed calendar selection, month boundary clamping, and week/Escape keyboard navigation", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });

      render(<Harness />);
      expect(screen.getByRole("textbox", { name: "Run date" })).toHaveValue("2032-09-12");
      expect(screen.getByRole("textbox", { name: "Run time" })).toHaveValue("09:37");
      expect(document.querySelector('input[type="datetime-local"], input[type="date"], input[type="time"]')).toBeNull();
      const trigger = screen.getByRole("button", { name: "Choose date" });
      await user.click(trigger);
      const calendar = screen.getByRole("dialog", { name: "Choose date" });
      expect(within(calendar).getByRole("grid", { name: "September 2032" })).toBeVisible();
      expect(within(calendar).getByRole("button", { name: dayName("2032-09-12") })).toHaveFocus();
      await user.click(within(calendar).getByRole("button", { name: dayName("2032-09-17") }));
      expect(screen.getByRole("textbox", { name: "Run date" })).toHaveValue("2032-09-17");
      expect(screen.getByRole("textbox", { name: "Run time" })).toHaveValue("09:37");
      await waitFor(() => expect(trigger).toHaveFocus());

      cleanup();

      render(<Harness initial="2032-01-31T09:37" />);
      await user.click(screen.getByRole("button", { name: "Choose date" }));
      await user.keyboard("{PageDown}");
      expect(screen.getByRole("button", { name: dayName("2032-02-29") })).toHaveFocus();
      await user.keyboard("{ArrowRight}");
      expect(screen.getByRole("button", { name: dayName("2032-03-01") })).toHaveFocus();
      await user.keyboard("{Enter}");
      expect(screen.getByRole("textbox", { name: "Run date" })).toHaveValue("2032-03-01");
      expect(screen.getByRole("textbox", { name: "Run time" })).toHaveValue("09:37");

      cleanup();

      render(<Harness initial="2032-03-03T09:37" />);
      const weekTrigger = screen.getByRole("button", { name: "Choose date" });
      await user.click(weekTrigger);
      // en starts weeks on Sunday (2032-02-29 .. 2032-03-06).
      await user.keyboard("{Home}");
      expect(screen.getByRole("button", { name: dayName("2032-02-29") })).toHaveFocus();
      await user.keyboard("{End}{ArrowDown}");
      expect(screen.getByRole("button", { name: dayName("2032-03-13") })).toHaveFocus();
      await user.keyboard("{Escape}");
      await waitFor(() => expect(weekTrigger).toHaveFocus());
      expect(screen.getByRole("textbox", { name: "Run date" })).toHaveValue("2032-03-03");

      cleanup();

      // zh-CN starts weeks on Monday (2032-03-01 .. 2032-03-07).
      await act(() => i18n.changeLanguage("zh-CN"));
      const zhDayName = (value: string) =>
        new Intl.DateTimeFormat("zh-CN", { dateStyle: "full" }).format(parseAutomationRunAt(`${value}T12:00`)!);
      render(<Harness initial="2032-03-03T09:37" />);
      await user.click(screen.getByRole("button", { name: "选择日期" }));
      await user.keyboard("{Home}");
      expect(screen.getByRole("button", { name: zhDayName("2032-03-01") })).toHaveFocus();
      await user.keyboard("{End}{ArrowDown}");
      expect(screen.getByRole("button", { name: zhDayName("2032-03-14") })).toHaveFocus();
    });

    it("preserves exact typed minutes across month switches and localizes labels in Chinese", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      render(<Harness />);
      const date = screen.getByRole("textbox", { name: "Run date" });
      const time = screen.getByRole("textbox", { name: "Run time" });
      await user.clear(date);
      await user.type(date, "2033-01-02");
      await user.clear(time);
      await user.type(time, "23:59");
      await user.click(screen.getByRole("button", { name: "Choose date" }));
      expect(screen.getByRole("grid", { name: "January 2033" })).toBeVisible();
      expect(screen.getByRole("button", { name: dayName("2033-01-02") })).toHaveFocus();
      expect(time).toHaveValue("23:59");

      cleanup();

      await act(() => i18n.changeLanguage("zh-CN"));
      render(<Harness />);
      expect(screen.getByRole("textbox", { name: "运行日期" })).toBeVisible();
      expect(screen.getByRole("textbox", { name: "运行时刻" })).toBeVisible();
      await user.click(screen.getByRole("button", { name: "选择日期" }));
      expect(screen.getByRole("grid", { name: "2032年9月" })).toBeVisible();
      expect(screen.getByRole("button", { name: "下个月" })).toBeVisible();
    });

    it("keeps the editor open when dismissing its calendar and saves a local timestamp", async () => {
      const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
      const save = vi.fn();
      const onOpenChange = vi.fn();
      const job: SessionAutomationJob = {
        id: "once", name: "One-time report", enabled: true,
        schedule: { kind: "at", at_ms: new Date(2099, 8, 12, 9, 37).getTime() },
        payload: { message: "Summarize project updates" }, state: {},
      };
      render(<AutomationEditDialog job={job} saving={false} onSave={save} onOpenChange={onOpenChange} />);
      await user.click(screen.getByRole("button", { name: "Choose date" }));
      await user.keyboard("{Escape}");
      expect(screen.getByRole("dialog", { name: "Edit task" })).toBeVisible();
      expect(onOpenChange).not.toHaveBeenCalled();
      await user.click(screen.getByRole("button", { name: "Choose date" }));
      await user.click(screen.getByRole("button", { name: dayName("2099-09-17") }));
      const time = screen.getByRole("textbox", { name: "Run time" });
      await user.clear(time);
      await user.type(time, "09:45");
      await user.click(screen.getByRole("button", { name: "Save" }));
      expect(save).toHaveBeenCalledWith(job, {
        name: job.name, message: job.payload.message,
        schedule: { kind: "at", at_ms: new Date(2099, 8, 17, 9, 45).getTime() },
      });
      fireEvent.change(screen.getByRole("textbox", { name: "Run date" }), { target: { value: "2099-02-31" } });
      expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
      expect(screen.getByRole("alert")).toHaveTextContent("Choose a run time.");

      fireEvent.change(screen.getByRole("textbox", { name: "Run date" }), { target: { value: "2099-05-01T10:15" } });
      expect(screen.getByRole("textbox", { name: "Run date" })).toHaveValue("2099-05-01");
      expect(screen.getByRole("textbox", { name: "Run time" })).toHaveValue("10:15");
      expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
      await user.click(screen.getByRole("button", { name: "Save" }));
      expect(save).toHaveBeenLastCalledWith(job, {
        name: job.name, message: job.payload.message,
        schedule: { kind: "at", at_ms: new Date(2099, 4, 1, 10, 15).getTime() },
      });
    });
  });

  describe("Automation local date validation", () => {
    it("accepts flexible time inputs, normalizes on blur, respects configured timezone, and rejects invalid dates/times", async () => {
      const invalidValues = [
        "", "2032-02-30T12:00", "2031-02-29T12:00", "2032-13-01T12:00", "2032-00-01T12:00",
        "2032-01-00T12:00", "2032-01-01T24:00", "2032-01-01T12:60", "2032-01-01T13:00 PM",
        "2032-01-01T0:30 AM", "2032-01-01T", "0000-01-01T12:00",
      ];
      for (const value of invalidValues) {
        expect(parseAutomationRunAt(value), `invalid ${JSON.stringify(value)}`).toBeNull();
      }

      expect(normalizeAutomationTime("9:30")).toBe("09:30");
      expect(normalizeAutomationTime("9:30 AM")).toBe("09:30");
      expect(normalizeAutomationTime("2:15 PM")).toBe("14:15");
      expect(normalizeAutomationTime("12:00 AM")).toBe("00:00");
      expect(normalizeAutomationTime("12:30 PM")).toBe("12:30");
      expect(parseAutomationRunAt("2032-01-01T9:00")?.getHours()).toBe(9);
      expect(parseAutomationRunAt("2032-01-01T2:15 PM")?.getHours()).toBe(14);
      expect(parseAutomationRunAt("2032-01-01T2:15 PM")?.getMinutes()).toBe(15);
      expect(parseAutomationRunAt("2032-02-29T00:00")?.getTime()).toBe(new Date(2032, 1, 29, 0, 0).getTime());
      expect(parseAutomationRunAt("0099-01-01T00:00")?.getFullYear()).toBe(99);
      expect(parseAutomationRunAt("2032-09-12T09:30", "Asia/Shanghai")?.toISOString()).toBe("2032-09-12T01:30:00.000Z");

      render(<Harness initial="2032-09-12T09:37" timeZone="Asia/Shanghai" />);
      expect(document.querySelector('[data-run-at-timezone="Asia/Shanghai"]')).toHaveTextContent("Asia/Shanghai");
      const time = screen.getByRole("textbox", { name: "Run time" });
      fireEvent.change(time, { target: { value: "9:30" } });
      expect(time).not.toHaveAttribute("aria-invalid", "true");
      fireEvent.blur(time);
      expect(time).toHaveValue("09:30");
      fireEvent.change(time, { target: { value: "2:15 PM" } });
      expect(time).not.toHaveAttribute("aria-invalid", "true");
      fireEvent.blur(time);
      expect(time).toHaveValue("14:15");
    });
  });
});

describe("settings-automations", () => {
  afterEach(cleanup);

  function renderAutomationDetail(channel: string) {
    render(
      <AutomationsSettings
        payload={{ jobs: [{
          id: "task-1",
          name: "Scheduled task",
          enabled: true,
          schedule: { kind: "every", every_ms: 60_000 },
          payload: { message: "Summarize updates" },
          state: { next_run_at_ms: Date.now() + 60_000 },
          origin: { channel },
        }] }}
        loading={false}
        filter="all"
        actionKey={null}
        error={null}
        onFilterChange={vi.fn()}
        onAction={vi.fn()}
        onRequestEdit={vi.fn()}
        onRequestDelete={vi.fn()}
      />,
    );
    const planned = i18n.t("settings.automations.calendar.planned");
    fireEvent.click(
      screen.getByRole("button", {
        name: (name, element) =>
          name.includes("Scheduled task") && name.includes(planned) && !element.hasAttribute("data-projected"),
      }),
    );
    return within(screen.getByRole("dialog", { name: "Scheduled task" }));
  }

  describe("automation channel identity", () => {
    it("uses channel-owned names in the detail when the language changes", async () => {
      const detail = renderAutomationDetail("email");
      expect(detail.getByText("Email")).toBeVisible();

      for (const [locale, name] of [
        ["zh-CN", "电子邮件"],
        ["ja", "メール"],
        ["es", "Correo electrónico"],
      ]) {
        await act(async () => { await i18n.changeLanguage(locale); });
        expect(detail.getByText(name)).toBeVisible();
        expect(detail.queryByText("Email")).not.toBeInTheDocument();
      }
    });

    it("resolves aliases through the owning channel namespace", async () => {
      await i18n.changeLanguage("zh-CN");
      const detail = renderAutomationDetail("wechat");
      expect(detail.getByText("微信")).toBeVisible();
    });

    it.each([
      ["api", "API"],
      ["cli", "CLI"],
      ["extension-chat", "extension-chat"],
    ])("preserves the label for %s", (channel, label) => {
      const detail = renderAutomationDetail(channel);
      expect(detail.getByText(label)).toBeVisible();
    });
  });
});
