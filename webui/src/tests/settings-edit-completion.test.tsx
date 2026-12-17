import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { installSettingsViewTestHooks, renderSettingsView, requestMutationMock, settingsPayload } from "@/tests/settings-test-utils";
import { describe, expect, it, vi } from "vitest";
import { useEditCompletion, type EditCompletion } from "@/components/settings/shared/useEditCompletion";
import type { SettingsExitGuard } from "@/components/settings/contracts";
import { NumberInput } from "@/components/settings/shared/SettingsControls";
import { ReasoningEffortPicker } from "@/components/settings/models/ReasoningEffortPicker";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function Editor({ save, identity = "a", expose }: {
  save: (identity: string, value: string) => Promise<boolean>;
  identity?: string;
  expose?: (edits: EditCompletion) => void;
}) {
  const [value, setValue] = useState("");
  const edits = useEditCompletion(value, value !== "", () => save(identity, value), value !== "invalid", identity);
  expose?.(edits);
  return <div onChangeCapture={edits.onChangeCapture} onFocusCapture={edits.onFocusCapture} onBlurCapture={edits.onBlurCapture}>
    <input aria-label="Draft" value={value} onChange={(event) => setValue(event.target.value)} />
    <button onClick={() => setValue("selected")}>Select</button>
    <button onClick={() => void edits.commit()}>Close</button>
  </div>;
}

async function resetSettingsSubtest() {
  cleanup();
  await act(async () => {});
  localStorage.removeItem("nanobot-webui.settings-preferences");
  vi.useRealTimers();
  requestMutationMock.mockReset().mockResolvedValue(settingsPayload());
  vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>(() => {})));
}

describe("settings edit completion", () => {
  it("protects newer focus on picker close, holds drafts through pauses, deduplicates blur/close, and serializes discrete edits", async () => {
    vi.useFakeTimers();
    try {
      render(<Dialog open><DialogContent aria-describedby={undefined}><DialogTitle>Model</DialogTitle>
        <ReasoningEffortPicker token="test" provider={undefined} model="test" value="" onChange={() => {}} />
        <input aria-label="Next field" />
      </DialogContent></Dialog>);
      const effort = screen.getByRole("combobox", { name: "Reasoning effort" });
      effort.focus();
      fireEvent.click(effort);
      const option = screen.getByRole("option", { name: "Default" });
      option.focus();
      fireEvent.click(option);
      // The enclosing Radix focus scope recovers here after the option is removed.
      screen.getByRole("dialog").focus();
      await act(async () => { vi.runOnlyPendingTimers(); });
      expect(effort).toHaveFocus();
      fireEvent.click(effort);
      const selected = screen.getByRole("option", { name: "Default" });
      selected.focus();
      fireEvent.click(selected);
      const next = screen.getByRole("textbox", { name: "Next field" });
      next.focus();
      await act(async () => { vi.runOnlyPendingTimers(); });
      expect(next).toHaveFocus();
    } finally {
      vi.useRealTimers();
    }
    cleanup();

    const pending = deferred<boolean>();
    const dedupSave = vi.fn(() => pending.promise);
    render(<Editor save={dedupSave} />);
    const dedupInput = screen.getByRole("textbox");
    fireEvent.focus(dedupInput);
    fireEvent.change(dedupInput, { target: { value: "first" } });
    await act(async () => { await new Promise((done) => setTimeout(done, 700)); });
    expect(dedupSave).not.toHaveBeenCalled();
    fireEvent.change(dedupInput, { target: { value: "latest" } });
    fireEvent.blur(dedupInput);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(dedupSave).toHaveBeenCalledWith("a", "latest"));
    expect(dedupSave).toHaveBeenCalledTimes(1);
    await act(async () => pending.resolve(true));
    cleanup();

    const first = deferred<boolean>();
    const serialSave = vi.fn().mockReturnValueOnce(first.promise).mockResolvedValue(true);
    render(<Editor save={serialSave} />);
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    await waitFor(() => expect(serialSave).toHaveBeenCalledWith("a", "selected"));
    expect(serialSave).toHaveBeenCalledTimes(1);
    const serialInput = screen.getByRole("textbox");
    fireEvent.focus(serialInput);
    fireEvent.change(serialInput, { target: { value: "second" } });
    fireEvent.blur(serialInput);
    await act(async () => {});
    expect(serialSave).toHaveBeenCalledTimes(1);
    await act(async () => first.resolve(true));
    await waitFor(() => expect(serialSave).toHaveBeenLastCalledWith("a", "second"));
  });

  it("handles repeated-text edits, unmount flush, pending reverts, focused drafts after discrete saves, and object switches", async () => {
    // Does not confuse a later edit with an earlier successful draft containing the same text.
    const sameTextPending = deferred<boolean>();
    const sameTextSave = vi.fn().mockResolvedValueOnce(true).mockReturnValueOnce(sameTextPending.promise).mockResolvedValue(true);
    render(<Editor save={sameTextSave} />);
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    await waitFor(() => expect(sameTextSave).toHaveBeenCalledTimes(1));
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "different" } });
    fireEvent.blur(input);
    await waitFor(() => expect(sameTextSave).toHaveBeenCalledTimes(2));
    fireEvent.change(input, { target: { value: "selected" } });
    fireEvent.blur(input);
    await act(async () => sameTextPending.resolve(true));
    await waitFor(() => expect(sameTextSave).toHaveBeenCalledTimes(3));
    expect(sameTextSave).toHaveBeenLastCalledWith("a", "selected");
    cleanup();

    // Flushes the focused version on unmount, including after a request already in flight.
    const unmountFirst = deferred<boolean>();
    const unmountSave = vi.fn().mockReturnValueOnce(unmountFirst.promise).mockResolvedValue(true);
    const unmountView = render(<Editor save={unmountSave} />);
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    await waitFor(() => expect(unmountSave).toHaveBeenCalledTimes(1));
    fireEvent.focus(screen.getByRole("textbox"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "unmounted" } });
    unmountView.unmount();
    await act(async () => unmountFirst.resolve(true));
    await waitFor(() => expect(unmountSave).toHaveBeenLastCalledWith("a", "unmounted"));
    cleanup();

    // Persists a revert to the old baseline when an earlier save is still pending.
    const revertFirst = deferred<boolean>();
    const revertSave = vi.fn().mockReturnValueOnce(revertFirst.promise).mockResolvedValue(true);
    render(<Editor save={revertSave} />);
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    await waitFor(() => expect(revertSave).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await act(async () => revertFirst.resolve(true));
    await waitFor(() => expect(revertSave).toHaveBeenLastCalledWith("a", ""));
    cleanup();

    // Does not flush a newer focused text draft when a discrete save finishes.
    const focusedFirst = deferred<boolean>();
    const focusedSave = vi.fn().mockReturnValueOnce(focusedFirst.promise).mockResolvedValue(true);
    render(<Editor save={focusedSave} />);
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    await waitFor(() => expect(focusedSave).toHaveBeenCalledWith("a", "selected"));
    fireEvent.focus(screen.getByRole("textbox"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "still typing" } });
    await act(async () => focusedFirst.resolve(true));
    expect(focusedSave).toHaveBeenCalledTimes(1);
    fireEvent.blur(screen.getByRole("textbox"));
    await waitFor(() => expect(focusedSave).toHaveBeenLastCalledWith("a", "still typing"));
    cleanup();

    // Retains each source object when blur and an object switch share a turn.
    const switchFirst = deferred<boolean>();
    const switchSave = vi.fn().mockReturnValueOnce(switchFirst.promise).mockResolvedValue(true);
    let edits!: EditCompletion;
    const switchView = render(<Editor save={switchSave} expose={(current) => { edits = current; }} />);
    fireEvent.focus(screen.getByRole("textbox"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "object-a" } });
    fireEvent.blur(screen.getByRole("textbox"));
    switchView.rerender(<Editor save={switchSave} identity="b" expose={(current) => { edits = current; }} />);
    fireEvent.focus(screen.getByRole("textbox"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "object-b" } });
    const completion = edits.commit();
    await waitFor(() => expect(switchSave).toHaveBeenCalledWith("a", "object-a"));
    await act(async () => switchFirst.resolve(true));
    expect(await completion).toBe(true);
    expect(switchSave).toHaveBeenLastCalledWith("b", "object-b");
  });

  it("retains empty numeric drafts and blocks completion for invalid or rejected drafts until retry", async () => {
    const numSave = vi.fn().mockResolvedValue(true);
    function NumericEditor() {
      const [value, setValue] = useState(1);
      const edits = useEditCompletion(value, value !== 1, () => numSave(value), Number.isFinite(value));
      return <div onChangeCapture={edits.onChangeCapture} onFocusCapture={edits.onFocusCapture} onBlurCapture={edits.onBlurCapture}>
        <NumberInput value={value} min={0} max={2} onChange={setValue} />
      </div>;
    }
    render(<NumericEditor />);
    const input = screen.getByRole("spinbutton");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "" } });
    fireEvent.blur(input);
    await act(async () => {});
    expect(input).toHaveValue(null);
    expect(numSave).not.toHaveBeenCalled();
    fireEvent.change(input, { target: { value: "0" } });
    fireEvent.blur(input);
    await waitFor(() => expect(numSave).toHaveBeenCalledWith(0));
    cleanup();

    const save = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true);
    let edits!: EditCompletion;
    render(<Editor save={save} expose={(current) => { edits = current; }} />);
    fireEvent.focus(screen.getByRole("textbox"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "invalid" } });
    expect(await edits.commit()).toBe(false);
    expect(save).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "valid" } });
    expect(await edits.commit()).toBe(false);
    expect(screen.getByRole("textbox")).toHaveValue("valid");
    expect(await edits.commit()).toBe(true);
    expect(save).toHaveBeenCalledTimes(2);
  });
});

describe("model editor completion boundaries", () => {
  installSettingsViewTestHooks();

  it("retains drafts across pauses/failed closes, failed advanced saves, and unchanged reasoning selections", async () => {
    const payload = settingsPayload();
    const saved = {
      ...payload,
      model_presets: payload.model_presets.map((preset) => ({ ...preset, name: "Renamed", label: "Renamed" })),
      model_call_order: ["Renamed"],
    };
    requestMutationMock.mockRejectedValueOnce(new Error("Save failed")).mockResolvedValueOnce(saved);
    renderSettingsView({ initialSection: "models", initialSettings: payload });
    fireEvent.click(within(screen.getByTestId("model-call-order-row-primary")).getAllByRole("button")[0]);
    const name = screen.getByRole("textbox", { name: "Preset name" });
    fireEvent.focus(name);
    fireEvent.change(name, { target: { value: "Renamed" } });
    await act(async () => { await new Promise((done) => setTimeout(done, 700)); });
    expect(requestMutationMock).not.toHaveBeenCalled();
    fireEvent.blur(name);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledTimes(1));
    await act(async () => {});
    expect(screen.getByRole("textbox", { name: "Preset name" })).toHaveValue("Renamed");
    expect(within(screen.getByRole("dialog")).getByRole("alert")).toHaveTextContent("Save failed");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(requestMutationMock).toHaveBeenCalledTimes(2);
    await resetSettingsSubtest();

    // Failed context-window save stays visible in the advanced dialog.
    requestMutationMock.mockRejectedValueOnce(new Error("Save failed"));
    renderSettingsView({ initialSection: "models", initialSettings: settingsPayload() });
    fireEvent.click(within(screen.getByTestId("model-call-order-row-primary")).getAllByRole("button")[0]);
    fireEvent.click(screen.getByRole("button", { name: /Advanced options/ }));
    const context = screen.getByRole("textbox", { name: "Context window" });
    fireEvent.focus(context);
    fireEvent.change(context, { target: { value: "500k" } });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledTimes(1));
    expect(within(screen.getByRole("dialog", { name: "Advanced options" })).getByRole("alert")).toHaveTextContent("Save failed");
    expect(context).toHaveValue("500k");
    await resetSettingsSubtest();

    // Unchanged reasoning selection does not complete subsequent typing.
    renderSettingsView({ initialSection: "models", initialSettings: settingsPayload() });
    fireEvent.click(within(screen.getByTestId("model-call-order-row-primary")).getAllByRole("button")[0]);
    const effort = screen.getByRole("combobox", { name: "Reasoning effort" });
    fireEvent.click(effort);
    fireEvent.click(await screen.findByRole("option", { name: "Default" }));
    fireEvent.focus(effort);
    fireEvent.change(effort, { target: { value: "m" } });
    await act(async () => {});
    expect(effort).toHaveValue("m");
    expect(requestMutationMock).not.toHaveBeenCalled();
    fireEvent.blur(effort);
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.model_configuration.update", { include_usage: false, name: "primary", reasoning_effort: "m" }, 20_000,
    ));
  });

  it("queues overlapping model renames and flushes/guards runtime config edits on exit", async () => {
    // Queues a rename back to its original name using the latest catalog.
    const revertPayload = settingsPayload();
    const revertFirst = deferred<ReturnType<typeof settingsPayload>>();
    requestMutationMock.mockReturnValueOnce(revertFirst.promise).mockResolvedValueOnce(revertPayload);
    renderSettingsView({ initialSection: "models", initialSettings: revertPayload });
    fireEvent.click(within(screen.getByTestId("model-call-order-row-primary")).getAllByRole("button")[0]);
    const revertName = screen.getByRole("textbox", { name: "Preset name" });
    fireEvent.focus(revertName);
    fireEvent.change(revertName, { target: { value: "First" } });
    fireEvent.blur(revertName);
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledTimes(1));
    fireEvent.focus(revertName);
    fireEvent.change(revertName, { target: { value: "primary" } });
    fireEvent.blur(revertName);
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    await act(async () => revertFirst.resolve({
      ...revertPayload, model_presets: revertPayload.model_presets.map((preset) => ({ ...preset, name: "First", label: "First" })),
      model_call_order: ["First"],
    }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.model_configuration.update", { include_usage: false, name: "First", new_name: "primary" }, 20_000,
    ));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByTestId("model-call-order-row-primary")).toBeInTheDocument();
    expect(requestMutationMock).toHaveBeenCalledTimes(2);
    await resetSettingsSubtest();

    // Preserves and queues a later rename while the previous rename response is pending.
    const nextPayload = settingsPayload();
    const nextFirst = deferred<ReturnType<typeof settingsPayload>>();
    requestMutationMock.mockReturnValueOnce(nextFirst.promise).mockImplementationOnce(async (_action, args) => ({
      ...nextPayload,
      model_presets: nextPayload.model_presets.map((preset) => ({ ...preset, name: args.new_name, label: args.new_name })),
      model_call_order: [args.new_name],
    }));
    renderSettingsView({ initialSection: "models", initialSettings: nextPayload });
    fireEvent.click(within(screen.getByTestId("model-call-order-row-primary")).getAllByRole("button")[0]);
    const nextName = screen.getByRole("textbox", { name: "Preset name" });
    fireEvent.focus(nextName);
    fireEvent.change(nextName, { target: { value: "First" } });
    fireEvent.blur(nextName);
    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.focus(nextName);
    fireEvent.change(nextName, { target: { value: "Latest" } });
    await act(async () => nextFirst.resolve({
      ...nextPayload,
      model_presets: nextPayload.model_presets.map((preset) => ({ ...preset, name: "First", label: "First" })),
      model_call_order: ["First"],
    }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.model_configuration.update", { include_usage: false, name: "First", new_name: "Latest" }, 20_000,
    ));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByTestId("model-call-order-row-Latest")).toBeInTheDocument();
    await resetSettingsSubtest();

    // Flushes debounced runtime config edits and intercepts unsaved manual edits through the exit guard.
    const base = settingsPayload();
    const runtimePayload = {
      ...base,
      runtime_config: {
        "agents.defaults.max_tool_iterations": 200,
        "gateway.host": "127.0.0.1",
        "gateway.port": 18790,
      },
    };
    requestMutationMock.mockImplementation(async (_action, update) => ({
      ...runtimePayload,
      runtime_config: { ...runtimePayload.runtime_config, ...update.values },
    }));
    let exitGuard: SettingsExitGuard | null = null;
    renderSettingsView({
      initialSection: "advanced",
      initialSettings: runtimePayload,
      registerExitGuard: (guard) => { exitGuard = guard; },
    });

    fireEvent.change(screen.getByRole("spinbutton", { name: "Tool rounds" }), { target: { value: "120" } });
    fireEvent.change(screen.getByRole("spinbutton", { name: "Gateway port" }), { target: { value: "18799" } });
    const leave = vi.fn();
    act(() => { exitGuard?.(leave); });

    await waitFor(() => expect(requestMutationMock).toHaveBeenCalledWith(
      "settings.runtime_config.update", { values: { "agents.defaults.max_tool_iterations": 120 } }, 20_000,
    ));
    const dialog = await screen.findByRole("dialog", { name: "Unsaved changes" });
    expect(leave).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole("button", { name: "Save changes" }));
    await waitFor(() => expect(requestMutationMock).toHaveBeenLastCalledWith(
      "settings.runtime_config.update", { values: { "gateway.port": 18799 } }, 20_000,
    ));
    await waitFor(() => expect(leave).toHaveBeenCalledTimes(1));
  });

  it("closes ReasoningEffortPicker on Tab out and labels its listbox", () => {
    render(<Dialog open><DialogContent aria-describedby={undefined}><DialogTitle>Model</DialogTitle>
      <ReasoningEffortPicker token="test" provider={undefined} model="test" value="" onChange={() => {}} />
      <input aria-label="Next field" />
    </DialogContent></Dialog>);
    const effort = screen.getByRole("combobox", { name: "Reasoning effort" });
    effort.focus();
    fireEvent.click(effort);
    expect(screen.getByRole("listbox", { name: "Reasoning effort" })).toBeVisible();
    fireEvent.keyDown(effort, { key: "Tab" });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });
});
