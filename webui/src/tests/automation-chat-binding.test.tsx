import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent, { PointerEventsCheckLevel } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AutomationDetailDialog, AutomationsSettings } from "@/components/settings/system/AutomationsSettings";
import { AutomationRunDialog } from "@/components/settings/system/AutomationRunDialog";
import { AutomationRunDialogView } from "@/components/settings/system/AutomationRunDialogView";
import { fetchAutomationChats, fetchAutomationRunResult } from "@/lib/api";
import i18n, { setAppLanguage } from "@/i18n";
import type { AutomationChatsPayload, ChatSummary, SessionAutomationJob } from "@/lib/types";

vi.mock("@/lib/api", () => ({ fetchAutomationChats: vi.fn(), fetchAutomationRunResult: vi.fn() }));
const source = { id: "source", title: "My planning", channel: "websocket" };
const target = { id: "target", title: "Product team", channel: "telegram" };
const choices: AutomationChatsPayload = { revision: "rev-1", current: source, chats: [source, target] };
const job: SessionAutomationJob = {
  id: "daily", name: "Daily report", enabled: true, chat_binding_revision: "rev-1",
  schedule: { kind: "every", every_ms: 86400000 }, state: {},
  payload: { message: "Summarize the work." }, origin: { ...source, session_key: "websocket:source" },
};
const props = { open: true, locale: "en", actionKey: null, error: null,
  onOpenChange: vi.fn(), onAction: vi.fn(), onRequestEdit: vi.fn(), onRequestDelete: vi.fn() };
beforeEach(() => { vi.mocked(fetchAutomationChats).mockResolvedValue(choices); });
afterEach(() => { cleanup(); vi.clearAllMocks(); });

function resetScenario() {
  cleanup();
  vi.clearAllMocks();
  vi.mocked(fetchAutomationChats).mockResolvedValue(choices);
}

const linkedChat = () => screen.getByRole("combobox", { name: "Linked chat" });

async function choose() {
  const control = await screen.findByRole("combobox", { name: "Linked chat" });
  await waitFor(() => expect(control).toBeEnabled());
  fireEvent.keyDown(control, { key: "ArrowDown" });
  fireEvent.click(await screen.findByRole("option", { name: /Product team/ }));
  await screen.findByRole("heading", { name: "Change chat" });
}

it("reviews, edits, saves, cancels, and changes back chat bindings in English and Chinese", async () => {
  let finish!: () => void;
  const save = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
  const { rerender } = render(<AutomationDetailDialog {...props} job={job} onChangeChat={save} />);
  await choose();
  expect(save).not.toHaveBeenCalled();
  expect(screen.getByRole("group", { name: "Now" })).toHaveTextContent("My planning");
  expect(screen.queryByRole("textbox", { name: "Task instructions" })).not.toBeInTheDocument();
  expect(screen.getByText(job.payload.message)).toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Edit instructions" }));
  expect(screen.getByRole("textbox", { name: "Task instructions" })).toHaveFocus();
  await user.clear(screen.getByRole("textbox", { name: "Task instructions" }));
  expect(screen.getByRole("textbox", { name: "Task instructions" })).toHaveAttribute("aria-invalid", "true");
  expect(screen.getByRole("alert")).toHaveTextContent("Enter a task message.");
  expect(screen.getByRole("button", { name: "Save and change" })).toBeDisabled();
  await user.type(screen.getByRole("textbox", { name: "Task instructions" }), "New instructions");
  await user.click(screen.getByRole("button", { name: "Save and change" }));
  expect(save).toHaveBeenCalledWith(job, { target_id: "target", revision: "rev-1", message: "New instructions" });
  expect(screen.getByRole("button", { name: "Changing" })).toBeDisabled();
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  let refresh!: (value: AutomationChatsPayload) => void;
  vi.mocked(fetchAutomationChats).mockImplementation(() => new Promise(resolve => { refresh = resolve; }));
  await act(async () => {
    rerender(<AutomationDetailDialog {...props} job={{ ...job, chat_binding_revision: "rev-2" }} onChangeChat={save} />);
    finish();
  });
  expect(await screen.findByRole("status")).toHaveTextContent("Applies from the next run");
  expect(linkedChat()).toHaveTextContent("Product team");
  expect(linkedChat()).toBeDisabled();
  await act(async () => refresh({ ...choices, current: target, revision: "rev-2" }));
  expect(linkedChat()).toHaveFocus();
  expect(props.onAction).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Change back to “My planning”" }));
  expect(save).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("group", { name: "Now" })).toHaveTextContent("Product team");
  expect(screen.getByRole("combobox", { name: "Change to" })).toHaveTextContent("My planning");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(linkedChat()).toHaveTextContent("Product team");
  await user.click(screen.getByRole("button", { name: "Change back to “My planning”" }));
  await user.click(screen.getByRole("button", { name: "Confirm change" }));
  expect(save.mock.calls[1]).toEqual([
    expect.objectContaining({ chat_binding_revision: "rev-2" }),
    { target_id: "source", revision: "rev-2", message: job.payload.message },
  ]);
  await act(async () => finish());

  resetScenario();
  const cancelSave = vi.fn();
  render(<AutomationDetailDialog {...props} job={job} onChangeChat={cancelSave} />);
  await choose();
  await user.click(screen.getByRole("button", { name: "Edit instructions" }));
  await user.clear(screen.getByRole("textbox", { name: "Task instructions" }));
  await user.type(screen.getByRole("textbox", { name: "Task instructions" }), "Discard this draft");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(cancelSave).not.toHaveBeenCalled();
  expect(linkedChat()).toHaveTextContent("My planning");
  expect(linkedChat()).toHaveFocus();
  await choose();
  expect(screen.queryByRole("textbox", { name: "Task instructions" })).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Edit instructions" }));
  expect(screen.getByRole("textbox", { name: "Task instructions" })).toHaveValue("Summarize the work.");

  resetScenario();
  await setAppLanguage("zh-CN");
  try {
    const zhSave = vi.fn();
    render(<AutomationDetailDialog {...props} locale="zh-CN" job={job} onChangeChat={zhSave} />);
    await user.click(screen.getByRole("button", { name: "更多操作" }));
    expect(screen.getByRole("menuitem", { name: "停用" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "删除" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    const picker = screen.getByRole("combobox", { name: "关联对话" });
    await waitFor(() => expect(picker).toBeEnabled());
    fireEvent.keyDown(picker, { key: "ArrowDown" });
    await user.click(await screen.findByRole("option", { name: /Product team/ }));
    expect(screen.getByRole("heading", { name: "更换聊天" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "确认并更换" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: "任务说明" })).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "修改说明" }));
    expect(screen.getByRole("textbox", { name: "任务说明" })).toHaveFocus();
    expect(screen.getByText("说明会与聊天更换一起保存。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "保存并更换" })).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "取消" }));
    expect(screen.getByRole("heading", { name: "Daily report" })).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "关联对话" })).toHaveFocus();
    expect(zhSave).not.toHaveBeenCalled();
  } finally {
    await setAppLanguage("en");
  }
});

it("manages change-back state across cancelled follow-ups, external changes, legacy hosts, and pending tasks", async () => {
  const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
  const saveCancel = vi.fn().mockResolvedValue(undefined);
  const { rerender: rerenderCancel } = render(<AutomationDetailDialog {...props} job={job} onChangeChat={saveCancel} />);
  await choose();
  vi.mocked(fetchAutomationChats).mockResolvedValue({ ...choices, current: target, revision: "rev-2" });
  await user.click(screen.getByRole("button", { name: "Confirm change" }));
  rerenderCancel(<AutomationDetailDialog {...props} job={{ ...job, chat_binding_revision: "rev-2" }} onChangeChat={saveCancel} />);
  const changeBack = await screen.findByRole("button", { name: "Change back to “My planning”" });
  await waitFor(() => expect(changeBack).toBeEnabled());
  fireEvent.keyDown(linkedChat(), { key: "ArrowDown" });
  await user.click(await screen.findByRole("option", { name: /My planning/ }));
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(linkedChat()).toHaveTextContent("Product team");
  expect(screen.getByRole("button", { name: "Change back to “My planning”" })).toBeEnabled();
  expect(saveCancel).toHaveBeenCalledTimes(1);

  resetScenario();
  const saveExternal = vi.fn().mockResolvedValue(undefined);
  const { rerender: rerenderExternal } = render(<AutomationDetailDialog {...props} job={job} onChangeChat={saveExternal} />);
  await choose();
  vi.mocked(fetchAutomationChats).mockResolvedValue({ ...choices, current: target, revision: "rev-2" });
  await user.click(screen.getByRole("button", { name: "Confirm change" }));
  rerenderExternal(<AutomationDetailDialog {...props} job={{ ...job, chat_binding_revision: "rev-2" }} onChangeChat={saveExternal} />);
  expect(await screen.findByRole("status")).toHaveTextContent("Product team");

  vi.mocked(fetchAutomationChats).mockResolvedValue({ ...choices, revision: "rev-3" });
  rerenderExternal(<AutomationDetailDialog {...props} job={{ ...job, chat_binding_revision: "rev-3" }} onChangeChat={saveExternal} />);
  await waitFor(() => expect(linkedChat()).toBeEnabled());
  expect(linkedChat()).toHaveTextContent("My planning");
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Change back/ })).not.toBeInTheDocument();
  expect(saveExternal).toHaveBeenCalledTimes(1);

  resetScenario();
  const saveGuard = vi.fn();
  const { rerender: rerenderGuard } = render(<AutomationDetailDialog {...props} job={{ ...job, chat_binding_revision: undefined }} onChangeChat={saveGuard} />);
  expect(fetchAutomationChats).not.toHaveBeenCalled();
  expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  rerenderGuard(<AutomationDetailDialog {...props} job={{ ...job, state: { pending: true } }} onChangeChat={saveGuard} />);
  expect(await screen.findByRole("combobox", { name: "Linked chat" })).toBeDisabled();
  expect(saveGuard).not.toHaveBeenCalled();
});

it("handles conflicts, missing target chats, discovery retries, and aborted task switches", async () => {
  const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
  const saveConflict = vi.fn().mockRejectedValue(new Error("automation_chat_conflict"));
  const { rerender: rerenderConflict } = render(<AutomationDetailDialog {...props} job={job} onChangeChat={saveConflict} />);
  await choose();
  await user.click(screen.getByRole("button", { name: "Edit instructions" }));
  await user.type(screen.getByRole("textbox", { name: "Task instructions" }), " Reviewed");
  rerenderConflict(<AutomationDetailDialog {...props} job={{ ...job, chat_binding_revision: "rev-2" }} onChangeChat={saveConflict} />);
  await user.click(screen.getByRole("button", { name: "Save and change" }));
  expect(saveConflict.mock.calls[0][1].revision).toBe("rev-1");
  expect(await screen.findByRole("alert")).toHaveTextContent("draft is kept");
  expect(screen.getByRole("textbox", { name: "Task instructions" })).toHaveValue("Summarize the work. Reviewed");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(linkedChat()).toHaveTextContent("My planning");

  resetScenario();
  const saveMissing = vi.fn();
  const { rerender: rerenderMissing } = render(<AutomationDetailDialog {...props} job={job} onChangeChat={saveMissing} />);
  await choose();
  await user.click(screen.getByRole("button", { name: "Edit instructions" }));
  await user.type(screen.getByRole("textbox", { name: "Task instructions" }), " Reviewed");
  vi.mocked(fetchAutomationChats).mockResolvedValue({
    revision: "rev-2", current: { ...source, title: "Renamed planning" }, chats: [source],
  });
  rerenderMissing(<AutomationDetailDialog {...props} job={{ ...job, chat_binding_revision: "rev-2" }} onChangeChat={saveMissing} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("no longer available");
  expect(screen.getByRole("combobox", { name: "Change to" })).toHaveTextContent("Product team");
  expect(screen.getByRole("group", { name: "Now" })).toHaveTextContent("My planning");
  expect(screen.getByRole("textbox", { name: "Task instructions" })).toHaveValue("Summarize the work. Reviewed");
  expect(screen.getByRole("button", { name: "Save and change" })).toBeDisabled();
  expect(saveMissing).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(linkedChat()).toHaveTextContent("Renamed planning");

  resetScenario();
  vi.mocked(fetchAutomationChats).mockRejectedValueOnce(new Error("offline"));
  render(<AutomationDetailDialog {...props} job={job} onChangeChat={vi.fn()} />);
  await user.click(await screen.findByRole("button", { name: "Retry loading chats" }));
  await waitFor(() => expect(linkedChat()).toBeEnabled());
  expect(fetchAutomationChats).toHaveBeenCalledTimes(2);

  resetScenario();
  let first!: (value: AutomationChatsPayload) => void;
  let second!: (value: AutomationChatsPayload) => void;
  vi.mocked(fetchAutomationChats).mockImplementationOnce(() => new Promise(resolve => { first = resolve; }));
  vi.mocked(fetchAutomationChats).mockImplementationOnce(() => new Promise(resolve => { second = resolve; }));
  const { rerender: rerenderAbort } = render(<AutomationDetailDialog {...props} job={job} onChangeChat={vi.fn()} />);
  const oldSignal = vi.mocked(fetchAutomationChats).mock.calls[0][2]!;
  rerenderAbort(<AutomationDetailDialog {...props} job={{ ...job, id: "another-task", chat_binding_revision: "rev-next" }} onChangeChat={vi.fn()} />);
  expect(oldSignal.aborted).toBe(true);
  await act(async () => first({ ...choices, current: target }));
  expect(linkedChat()).toBeDisabled();
  expect(linkedChat()).not.toHaveTextContent("Product team");
  await act(async () => second({ ...choices, current: target, revision: "rev-next" }));
  expect(linkedChat()).toHaveTextContent("Product team");
  expect(linkedChat()).toBeEnabled();
});

const webTarget = { ...target, channel: "websocket" };
const namedSessions: ChatSummary[] = [source, webTarget].map((chat) => ({
  key: `websocket:${chat.id}`, channel: "websocket", chatId: chat.id,
  title: chat.title, preview: "", createdAt: null, updatedAt: null,
  handle: { id: chat.id, name: chat.id === source.id ? "nime" : "jeno" },
}));

function NamedChats({ titles, onSave, task = job }: {
  titles: Record<string, string>;
  onSave: React.ComponentProps<typeof AutomationsSettings>["onChangeChat"];
  task?: SessionAutomationJob;
}) {
  return <AutomationsSettings payload={{ jobs: [task] }} sessions={namedSessions} titleOverrides={titles}
    loading={false} filter="all" actionKey={null} error={null} returnToDetailJob={task}
    onFilterChange={vi.fn()} onAction={vi.fn()} onRequestEdit={vi.fn()} onRequestDelete={vi.fn()}
    onChangeChat={onSave} />;
}

it("tracks live sidebar titles, disambiguates duplicate names by handle, and restores originals", async () => {
  const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
  const save = vi.fn().mockResolvedValue(undefined);
  let resolve!: (value: AutomationChatsPayload) => void;
  vi.mocked(fetchAutomationChats).mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const titles = { "websocket:source": "推特大战场", "websocket:target": "产品讨论" };
  const { rerender } = render(<NamedChats titles={titles} onSave={save} />);
  expect(await screen.findByRole("combobox", { name: "Linked chat" })).toHaveTextContent("推特大战场");
  expect(linkedChat()).toHaveAttribute("aria-busy", "true");
  await act(async () => resolve({ ...choices, chats: [source, webTarget] }));
  const control = linkedChat();
  expect(control).toHaveTextContent("推特大战场");
  expect(control).toHaveAttribute("aria-busy", "false");
  fireEvent.keyDown(control, { key: "ArrowDown" });
  expect(await screen.findByRole("option", { name: /推特大战场/ })).toBeInTheDocument();
  await user.click(screen.getByRole("option", { name: /产品讨论/ }));
  expect(screen.getByRole("group", { name: "Now" })).toHaveTextContent("推特大战场");
  const renamed = { "websocket:source": "工作笔记", "websocket:target": "研发讨论" };
  rerender(<NamedChats titles={renamed} onSave={save} />);
  expect(screen.getByRole("group", { name: "Now" })).toHaveTextContent("工作笔记");
  expect(screen.getByRole("combobox", { name: "Change to" })).toHaveTextContent("研发讨论");
  expect(save).not.toHaveBeenCalled();
  expect(fetchAutomationChats).toHaveBeenCalledTimes(1);
  vi.mocked(fetchAutomationChats).mockResolvedValue({ ...choices, current: webTarget, chats: [source, webTarget] });
  await user.click(screen.getByRole("button", { name: "Confirm change" }));
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ id: job.id }), {
    target_id: "target", revision: "rev-1", message: job.payload.message,
  });
  expect(await screen.findByRole("status")).toHaveTextContent("研发讨论");
  await user.click(await screen.findByRole("button", { name: "Change back to “工作笔记”" }));
  expect(screen.getByRole("group", { name: "Now" })).toHaveTextContent("研发讨论");
  expect(screen.getByRole("combobox", { name: "Change to" })).toHaveTextContent("工作笔记");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  expect(save).toHaveBeenCalledTimes(1);
  expect(job.origin?.session_key).toBe("websocket:source");
  expect(choices.current?.title).toBe("My planning");

  resetScenario();
  const duplicateSave = vi.fn();
  vi.mocked(fetchAutomationChats).mockResolvedValue({ ...choices, chats: [source, webTarget] });
  const { rerender: rerenderDuplicate } = render(<NamedChats titles={{ "websocket:source": "日报", "websocket:target": "日报" }} onSave={duplicateSave} />);
  const dupControl = await screen.findByRole("combobox", { name: "Linked chat" });
  await waitFor(() => expect(dupControl).toBeEnabled());
  expect(dupControl).toHaveTextContent("日报 (@nime)");
  fireEvent.keyDown(dupControl, { key: "ArrowDown" });
  expect(await screen.findByRole("option", { name: /日报 \(@nime\)/ })).toBeInTheDocument();
  await user.click(screen.getByRole("option", { name: /日报 \(@jeno\)/ }));
  expect(screen.getByRole("combobox", { name: "Change to" })).toHaveTextContent("日报 (@jeno)");
  await user.click(screen.getByRole("button", { name: "Cancel" }));
  rerenderDuplicate(<NamedChats titles={{}} onSave={duplicateSave} />);
  expect(linkedChat()).toHaveTextContent("My planning");
  expect(duplicateSave).not.toHaveBeenCalled();
});

it("guards dirty chat binding review against accidental Escape and backdrop dismissal", async () => {
  const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
  const onOpenChange = vi.fn();
  render(<AutomationDetailDialog {...props} onOpenChange={onOpenChange} job={job} onChangeChat={vi.fn()} />);
  await choose();
  await user.click(screen.getByRole("button", { name: "Edit instructions" }));
  const instructions = screen.getByRole("textbox", { name: "Task instructions" });
  await user.type(instructions, " Keep me safe");

  const dialog = screen.getByRole("dialog", { name: "Change chat" });
  fireEvent.keyDown(dialog, { key: "Escape" });
  await screen.findByRole("alertdialog", { name: "Unsaved changes" });
  expect(onOpenChange).not.toHaveBeenCalled();
  fireEvent.click(screen.getAllByRole("button", { name: "Cancel" }).at(-1)!);
  await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
  expect(instructions).toHaveValue("Summarize the work. Keep me safe");

  fireEvent.pointerDown(dialog.closest("[data-dialog-backdrop]")!);
  const confirm = await screen.findByRole("alertdialog", { name: "Unsaved changes" });
  fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  expect(confirm).not.toBeInTheDocument();
});

describe("Automation run response", () => {
  const fetchResult = vi.mocked(fetchAutomationRunResult);
  const runJob: SessionAutomationJob = {
    id: "reminder", name: "Water reminder", enabled: true,
    schedule: { kind: "every", every_ms: 60000 }, payload: { message: "Current instructions" },
    state: {}, origin: { channel: "websocket", session_key: "websocket:one" },
  };
  const run = { run_at_ms: 1000, status: "ok", duration_ms: 3000 };
  const runProps = { token: "test-token", job: runJob, run, locale: "en", open: true,
    onOpenChange: vi.fn(), onCloseAutoFocus: vi.fn() };

  beforeEach(async () => {
    vi.clearAllMocks();
    await i18n.changeLanguage("en");
  });

  it("renders caller-owned results and delegates retry without loading a run", async () => {
    const retry = vi.fn();
    const { rerender } = render(<AutomationRunDialogView job={runJob} run={run} locale="en" open
      result={{ status: "error", response: null }} onRetry={retry}
      onOpenChange={runProps.onOpenChange} onCloseAutoFocus={runProps.onCloseAutoFocus} />);
    await userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never }).click(screen.getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalledTimes(1);
    expect(fetchResult).not.toHaveBeenCalled();
    rerender(<AutomationRunDialogView job={runJob} run={run} locale="en" open
      result={{ status: "loaded", response: "A supplied result" }} onRetry={retry}
      onOpenChange={runProps.onOpenChange} onCloseAutoFocus={runProps.onCloseAutoFocus} />);
    expect(await screen.findByText("A supplied result")).toBeVisible();
    expect(fetchResult).not.toHaveBeenCalled();
  });

  it("loads only the selected run and renders its Markdown response", async () => {
    let complete!: (value: { response: string }) => void;
    fetchResult.mockReturnValue(new Promise((resolve) => { complete = resolve; }));
    render(<AutomationRunDialog {...runProps} />);
    expect(screen.getByRole("status")).toHaveTextContent("Loading response");
    expect(screen.queryByText("This record doesn’t include the response text.")).not.toBeInTheDocument();
    expect(fetchResult).toHaveBeenCalledWith("test-token", "reminder", 1000, "cron", expect.any(AbortSignal));
    await act(async () => complete({ response: "**Drink water**" }));
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(await screen.findByText("Drink water")).toBeVisible();
    expect(screen.getByText("Drink water").tagName).toBe("STRONG");
    expect(screen.queryByText("Current instructions")).not.toBeInTheDocument();
  });

  it("shows a retryable loading error instead of claiming no response exists", async () => {
    fetchResult.mockRejectedValueOnce(new Error("Network error"));
    fetchResult.mockResolvedValueOnce({ response: "Recovered response" });
    const user = userEvent.setup({ pointerEventsCheck: PointerEventsCheckLevel.Never });
    render(<AutomationRunDialog {...runProps} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Couldn’t load the response.");
    expect(screen.queryByText("This record doesn’t include the response text.")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Recovered response")).toBeVisible();
    expect(fetchResult).toHaveBeenCalledTimes(2);
  });

  it("aborts stale requests and never shows an earlier run's reply", async () => {
    let first!: (value: { response: string }) => void;
    let second!: (value: { response: string }) => void;
    fetchResult.mockReturnValueOnce(new Promise((resolve) => { first = resolve; }));
    fetchResult.mockReturnValueOnce(new Promise((resolve) => { second = resolve; }));
    const { rerender, unmount } = render(<AutomationRunDialog {...runProps} />);
    const firstSignal = fetchResult.mock.calls[0][4]!;
    rerender(<AutomationRunDialog {...runProps} run={{ ...run, run_at_ms: 2000 }} />);
    expect(firstSignal.aborted).toBe(true);
    await act(async () => first({ response: "Wrong run" }));
    expect(screen.queryByText("Wrong run")).not.toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Loading response");
    await act(async () => second({ response: "Selected run" }));
    expect(await screen.findByText("Selected run")).toBeVisible();
    const secondSignal = fetchResult.mock.calls[1][4]!;
    unmount();
    expect(secondSignal.aborted).toBe(true);
  });

  it.each([
    [null, "This record doesn’t include the response text."],
    ["", "No reply was generated."],
  ])("distinguishes unavailable and empty response: %s", async (response, message) => {
    fetchResult.mockResolvedValue({ response });
    render(<AutomationRunDialog {...runProps} job={{ ...runJob, kind: "local_trigger" }} />);
    expect(await screen.findByText(message)).toBeVisible();
    expect(fetchResult).toHaveBeenCalledWith("test-token", "reminder", 1000, "local_trigger", expect.any(AbortSignal));
  });

  it("does not fetch a closed result panel", async () => {
    render(<AutomationRunDialog {...runProps} open={false} />);
    await waitFor(() => expect(fetchResult).not.toHaveBeenCalled());
  });
});
