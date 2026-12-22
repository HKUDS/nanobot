import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CLI_APPS, MCP_PRESETS, session, resetComposerTest } from "./thread-composer-fixtures";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { ToastProvider } from "@/components/ui/toast";
import { SESSION_DRAG_TYPE } from "@/lib/session-drag";
import type { ChatSummary } from "@/lib/types";

afterEach(resetComposerTest);

describe("ThreadComposer", () => {
  it("completes agents only at the start and keeps a conflicting chat handle separate", () => {
    const onSend = vi.fn();
    render(<ThreadComposer onSend={onSend} sessions={[session("review", "Review", "", "bime")]}
      agents={[{ name: "bime", description: "Reviewer" }]} />);
    const input = screen.getByLabelText("Message input");
    fireEvent.change(input, { target: { value: "ask @bi", selectionStart: 7 } });
    expect(screen.queryByRole("group", { name: "Agents" })).toBeNull();
    fireEvent.change(input, { target: { value: "@bi", selectionStart: 3 } });
    expect(screen.getByRole("option", { name: /@bime / })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: /@\[bime\]/ }));
    expect(input).toHaveValue("@[bime] ");
    fireEvent.change(input, { target: { value: "@[bime] review" } });
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onSend).toHaveBeenCalledWith("@[bime] review", undefined, undefined);
  });

  it("recognizes typed, pasted, punctuated, and palette-completed session handles while ignoring invalid handles", async () => {
    const user = userEvent.setup();
    for (const entry of ["typed", "pasted"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const targets = [session("pricing", "Pricing", "", "bime"), session("notes", "Notes", "", "bari")];
      render(<ThreadComposer onSend={onSend} sessions={targets} />);
      const input = screen.getByLabelText("Message input");
      const text = "参考 @bime @bime @BARI";
      if (entry === "typed") await user.type(input, text);
      else { await user.click(input); await user.paste(text); }
      expect(screen.getAllByTestId("composer-session-mention-bime"), entry).toHaveLength(2);
      expect(screen.getByTestId("composer-session-mention-bari"), entry).toHaveTextContent("@BARI");
      await user.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend, entry).toHaveBeenCalledWith(text, undefined, {
        sessionMentions: targets.map((target) => ({
          id: target.handle?.id, name: target.handle?.name, session_key: target.key, title: target.title,
        })),
      });
    }

    for (const entry of ["typed", "pasted"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const targets = [session("pricing", "Pricing", "", "bime"), session("notes", "Notes", "", "luma")];
      render(<ThreadComposer onSend={onSend} sessions={targets} />);
      const input = screen.getByLabelText("Message input");
      const text = "@bime、@luma，@luma";
      if (entry === "typed") await user.type(input, text);
      else { await user.click(input); await user.paste(text); }
      expect(screen.getByTestId("composer-session-mention-bime"), entry).toHaveTextContent("@bime");
      expect(screen.getAllByTestId("composer-session-mention-luma"), entry).toHaveLength(2);
      await user.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend, entry).toHaveBeenCalledWith(text, undefined, {
        sessionMentions: targets.map((target) => ({
          id: target.handle?.id, name: target.handle?.name, session_key: target.key, title: target.title,
        })),
      });
    }

    for (const separator of ["、", ",", "："] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const targets = [session("pricing", "Pricing", "", "bime"), session("notes", "Notes", "", "luma")];
      render(<ThreadComposer onSend={onSend} sessions={targets} />);
      const input = screen.getByLabelText("Message input");
      const text = `@bime${separator}@lu`;
      fireEvent.change(input, { target: { value: text, selectionStart: text.length } });
      expect(screen.getByRole("option", { name: /@luma/i }), separator).toBeInTheDocument();
      fireEvent.keyDown(input, { key: "Tab" });
      expect(input, separator).toHaveValue(`@bime${separator}@luma `);
      expect(screen.getByTestId("composer-session-mention-luma"), separator).toHaveTextContent("@luma");
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend, separator).toHaveBeenCalledWith(`@bime${separator}@luma`, undefined, {
        sessionMentions: targets.map((target) => ({
          id: target.handle?.id, name: target.handle?.name, session_key: target.key, title: target.title,
        })),
      });
    }

    resetComposerTest();
    const onInvalidSend = vi.fn();
    render(<ThreadComposer onSend={onInvalidSend} sessions={[session("pricing", "Pricing", "", "bime")]} />);
    const invalidText = "@missing @bi @bimex @Pricing mail@bime word@bime /tmp/@bime";
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: invalidText, selectionStart: invalidText.length } });
    expect(screen.queryByTestId("composer-session-mention-bime")).not.toBeInTheDocument();
    expect(screen.queryByRole("listbox", { name: "Mentions" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onInvalidSend).toHaveBeenCalledWith(invalidText, undefined, undefined);

    resetComposerTest();
    const onEditSend = vi.fn();
    const bariTarget = session("notes", "Notes", "", "bari");
    render(<ThreadComposer onSend={onEditSend} sessions={[session("pricing", "Pricing", "", "bime"), bariTarget]} />);
    const editInput = screen.getByLabelText("Message input");
    fireEvent.change(editInput, { target: { value: "@bime @bari" } });
    expect(screen.getByTestId("composer-session-mention-bime")).toBeInTheDocument();
    fireEvent.change(editInput, { target: { value: "@bim @bari" } });
    expect(screen.queryByTestId("composer-session-mention-bime")).not.toBeInTheDocument();
    expect(screen.getByTestId("composer-session-mention-bari")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onEditSend).toHaveBeenCalledWith("@bim @bari", undefined, {
      sessionMentions: [{ id: bariTarget.handle?.id, name: "bari", session_key: bariTarget.key, title: "Notes" }],
    });

    resetComposerTest();
    const onPrioSend = vi.fn();
    const prioTargets = [session("image-notes", "Image notes", "", "gimp"), session("browser-notes", "Browser notes", "", "bari")];
    render(<ThreadComposer onSend={onPrioSend} sessions={prioTargets} cliApps={CLI_APPS} mcpPresets={[{ ...MCP_PRESETS[0], name: "bari" }]} />);
    fireEvent.change(screen.getByLabelText("Message input"), { target: { value: "@gimp @bari" } });
    expect(screen.getByTestId("composer-session-mention-gimp")).toBeInTheDocument();
    expect(screen.getByTestId("composer-session-mention-bari")).toBeInTheDocument();
    expect(screen.queryByTestId("composer-cli-mention-gimp")).not.toBeInTheDocument();
    expect(screen.queryByTestId("composer-mcp-mention-bari")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onPrioSend).toHaveBeenCalledWith("@gimp @bari", undefined, {
      sessionMentions: prioTargets.map((target) => ({
        id: target.handle?.id, name: target.handle?.name, session_key: target.key, title: target.title,
      })),
    });
  });

  it("handles persisted session mentions, drag/drop previews, self-drop rejection, nine mentions, and handle reuse stability", () => {
    const onPaletteSend = vi.fn();
    render(<ThreadComposer onSend={onPaletteSend} placeholder="Type your message..." sessions={[session("pricing", "收费设计", "讨论云存储")]} />);
    const paletteInput = screen.getByLabelText("Message input");
    fireEvent.change(paletteInput, { target: { value: "参考 @收费", selectionStart: 6 } });
    expect(screen.getByRole("group", { name: "Nanobot conversations" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /@收费设计/i })).toBeInTheDocument();
    fireEvent.keyDown(paletteInput, { key: "Tab" });
    expect(paletteInput).toHaveValue("参考 @收费设计 ");
    const mention = screen.getByTestId("composer-session-mention-收费设计");
    expect(mention).toHaveTextContent("@收费设计");
    expect(mention).toHaveClass("font-normal");
    expect(mention).not.toHaveClass("font-[550]");
    expect(mention.closest("a")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onPaletteSend).toHaveBeenCalledWith("参考 @收费设计", undefined, {
      sessionMentions: [{ id: session("pricing", "收费设计").handle?.id, name: "收费设计", session_key: "websocket:pricing", title: "收费设计" }],
    });

    resetComposerTest();
    const onDropSend = vi.fn();
    render(<ThreadComposer onSend={onDropSend} placeholder="Type your message..." sessions={[session("pricing", "收费设计", "讨论云存储")]} />);
    const dropInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(dropInput, { target: { value: "Compare notes" } });
    dropInput.setSelectionRange(7, 7);
    const dataTransfer = {
      types: [SESSION_DRAG_TYPE], effectAllowed: "copy", dropEffect: "none", files: [],
      getData: (type: string) => (type === SESSION_DRAG_TYPE ? "websocket:pricing" : ""),
    };
    fireEvent.dragEnter(dropInput, { dataTransfer });
    fireEvent.dragOver(dropInput, { dataTransfer });
    expect(dropInput).toHaveValue("Compare notes");
    expect(screen.getByTestId("composer-session-drag-preview")).toHaveTextContent("@收费设计");
    fireEvent.dragEnd(document);
    expect(screen.queryByTestId("composer-session-drag-preview")).not.toBeInTheDocument();
    fireEvent.dragEnter(dropInput, { dataTransfer });
    fireEvent.dragOver(dropInput, { dataTransfer });
    fireEvent.drop(dropInput, { dataTransfer });
    expect(dropInput).toHaveValue("Compare @收费设计 notes");
    expect(screen.queryByTestId("composer-session-drag-preview")).not.toBeInTheDocument();
    expect(screen.getByTestId("composer-session-mention-收费设计")).toHaveTextContent("@收费设计");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onDropSend).toHaveBeenCalledWith("Compare @收费设计 notes", undefined, {
      sessionMentions: [{ id: session("pricing", "收费设计").handle?.id, name: "收费设计", session_key: "websocket:pricing", title: "收费设计" }],
    });

    resetComposerTest();
    const onPunctDrop = vi.fn();
    const punctTargets = [session("pricing", "Pricing", "", "bime"), session("notes", "Notes", "", "luma")];
    render(<ThreadComposer onSend={onPunctDrop} sessions={punctTargets} />);
    const punctInput = screen.getByLabelText("Message input") as HTMLTextAreaElement;
    fireEvent.change(punctInput, { target: { value: "@bime、", selectionStart: 6 } });
    const punctDt = { types: [SESSION_DRAG_TYPE], files: [], getData: () => punctTargets[1].key };
    fireEvent.dragOver(punctInput, { dataTransfer: punctDt });
    expect(screen.getByTestId("composer-session-drag-preview")).toHaveTextContent("@luma");
    expect(punctInput).toHaveValue("@bime、");
    fireEvent.drop(punctInput, { dataTransfer: punctDt });
    expect(punctInput).toHaveValue("@bime、@luma ");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(onPunctDrop).toHaveBeenCalledWith("@bime、@luma", undefined, {
      sessionMentions: punctTargets.map((target) => ({
        id: target.handle?.id, name: target.handle?.name, session_key: target.key, title: target.title,
      })),
    });

    resetComposerTest();
    render(<ThreadComposer onSend={vi.fn()} placeholder="Type your message..." sessions={[]} />);
    const selfInput = screen.getByLabelText("Message input");
    const selfDt = { types: [SESSION_DRAG_TYPE], effectAllowed: "copyMove", dropEffect: "copy", files: [], getData: () => "websocket:current" };
    expect(fireEvent.dragEnter(selfInput, { dataTransfer: selfDt })).toBe(true);
    expect(fireEvent.dragOver(selfInput, { dataTransfer: selfDt })).toBe(true);
    expect(screen.queryByTestId("composer-session-drag-preview")).not.toBeInTheDocument();

    for (const separator of [" ", "、"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const targets = Array.from({ length: 9 }, (_, index) => session(`topic-${index}`, `Topic${index}`));
      render(<ThreadComposer onSend={onSend} sessions={targets} />, { wrapper: ToastProvider });
      const input = screen.getByLabelText("Message input");
      fireEvent.change(input, { target: { value: targets.map((target) => `@${target.handle?.name}`).join(separator) } });
      for (const target of targets) {
        expect(screen.getByTestId(`composer-session-mention-${target.handle?.name}`), separator).toBeInTheDocument();
      }
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend.mock.calls[0]?.[2].sessionMentions.map((m: { session_key: string }) => m.session_key), separator)
        .toEqual(targets.map((target) => target.key));
    }

    for (const entry of ["palette", "drop"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const targets = Array.from({ length: 9 }, (_, index) => session(`topic-${index}`, `Topic${index}`, "", `ref${index}x`));
      render(<ThreadComposer onSend={onSend} sessions={targets} />);
      const input = screen.getByLabelText("Message input") as HTMLTextAreaElement;
      const text = `${targets.slice(0, 8).map((target) => `@${target.handle?.name}`).join(" ")} @ref8`;
      fireEvent.change(input, { target: { value: text, selectionStart: text.length } });
      expect(screen.getByRole("option", { name: /@ref8x/i }), entry).toBeInTheDocument();
      if (entry === "palette") fireEvent.keyDown(input, { key: "Tab" });
      else {
        const dt = { types: [SESSION_DRAG_TYPE], files: [], getData: () => targets[8].key };
        input.setSelectionRange(text.lastIndexOf("@"), text.length);
        fireEvent.dragOver(input, { dataTransfer: dt });
        expect(screen.getByTestId("composer-session-drag-preview"), entry).toHaveTextContent("@ref8x");
        fireEvent.drop(input, { dataTransfer: dt });
      }
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend.mock.calls[0]?.[2].sessionMentions.map((m: { session_key: string }) => m.session_key), entry)
        .toEqual(targets.map((target) => target.key));
    }

    for (const entry of ["typed", "selected"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const target = session("z-target", "Plan", "Original plan");
      const { rerender } = render(<ThreadComposer onSend={onSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." sessions={[target]} />);
      const input = screen.getByLabelText("Message input");
      if (entry === "typed") fireEvent.change(input, { target: { value: "@Plan " } });
      else { fireEvent.change(input, { target: { value: "@", selectionStart: 1 } }); fireEvent.keyDown(input, { key: "Tab" }); }
      const replacement = session("a-new", "New plan", "", "Plan");
      rerender(<ThreadComposer onSend={onSend} onStop={vi.fn()} isStreaming placeholder="Type your message..." sessions={[replacement]} />);
      expect(screen.getByTestId("composer-session-mention-Plan"), entry).toHaveTextContent("@Plan");
      fireEvent.keyDown(input, { key: "Enter" });
      fireEvent.click(screen.getByRole("button", { name: "Send now" }));
      expect(onSend, entry).toHaveBeenCalledWith("@Plan", undefined, {
        sessionMentions: [{ id: session("z-target", "Plan").handle?.id, name: "Plan", session_key: "websocket:z-target", title: "Plan" }],
        continueActiveTurn: true,
      });
    }

    for (const entry of ["palette", "drop"] as const) {
      resetComposerTest();
      const onSend = vi.fn();
      const original = session("original", "Original plan", "", "bime");
      const replacement = session("replacement", "New plan", "", "bime");
      const composer = (target: ChatSummary) => <ThreadComposer onSend={onSend} sessions={[target]} />;
      const { rerender } = render(composer(original));
      const input = screen.getByLabelText("Message input") as HTMLTextAreaElement;
      fireEvent.change(input, { target: { value: "@bime " } });
      rerender(composer(replacement));
      const dt = { types: [SESSION_DRAG_TYPE], files: [], getData: () => replacement.key };
      if (entry === "palette") {
        fireEvent.change(input, { target: { value: "@bime @bi", selectionStart: 9 } });
        expect(screen.queryByRole("option", { name: /@bime/i }), entry).not.toBeInTheDocument();
      } else {
        fireEvent.dragOver(input, { dataTransfer: dt });
        expect(screen.queryByTestId("composer-session-drag-preview"), entry).not.toBeInTheDocument();
        fireEvent.drop(input, { dataTransfer: dt });
        expect(input, entry).toHaveValue("@bime ");
      }
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend.mock.calls[0]?.[2].sessionMentions, entry).toEqual([{
        id: original.handle?.id, name: "bime", session_key: original.key, title: original.title,
      }]);
      if (entry === "palette") {
        fireEvent.change(input, { target: { value: "@bi", selectionStart: 3 } });
        expect(screen.getByRole("option", { name: /@bime/i }), entry).toBeInTheDocument();
        fireEvent.keyDown(input, { key: "Tab" });
      } else {
        fireEvent.dragOver(input, { dataTransfer: dt });
        expect(screen.getByTestId("composer-session-drag-preview"), entry).toHaveTextContent("@bime");
        fireEvent.drop(input, { dataTransfer: dt });
      }
      fireEvent.click(screen.getByRole("button", { name: "Send message" }));
      expect(onSend.mock.calls[1]?.[2].sessionMentions, entry).toEqual([{
        id: replacement.handle?.id, name: "bime", session_key: replacement.key, title: replacement.title,
      }]);
    }
  });
});
