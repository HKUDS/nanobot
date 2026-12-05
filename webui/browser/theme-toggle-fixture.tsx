import { useState } from "react";
import { createPortal } from "react-dom";
import { WorkspaceTopBar } from "@/components/session/WorkspaceTopBar";
import { workspaceTopBarProps } from "@/tests/fixtures/workspace-top-bar";
import { PaneWorkbench } from "@/components/workbench/PaneWorkbench";
import { ThreadViewport } from "@/components/thread/ThreadViewport";
import { ThreadHistoryStatus } from "@/components/thread/ThreadHistoryStatus";
import { formatQuotedUserMessage } from "@/lib/user-message-quote";
import type { ChatSummary, UIMessage } from "@/lib/types";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { ThemeProvider, useTheme } from "@/hooks/useTheme";
import { StarPromptView } from "@/components/StarPromptView";
import { Button } from "@/components/ui/button";

export function ThemeToggleFixture() {
  const { theme, toggle } = useTheme();
  return (
    <ThemeProvider theme={theme}>
      {new URLSearchParams(location.search).has("star")
        ? <ThemeInvitationFixture toggle={toggle} />
        : <ThemeChatFixture theme={theme} toggle={toggle} />}
    </ThemeProvider>
  );
}

function ThemeInvitationFixture({ toggle }: { toggle: () => void }) {
  const [open, setOpen] = useState(false);
  return <main className="flex h-full flex-col items-center justify-center gap-4 bg-background">
    <Button onClick={toggle}>Toggle theme</Button>
    <Button onClick={() => setOpen(true)}>Open invitation</Button>
    <StarPromptView open={open} saving={false} error={false} onOpenChange={setOpen}
      onDismissForever={() => setOpen(false)} onStar={() => {}} />
  </main>;
}

const sessions: ChatSummary[] = ["Theme chat", "Another chat"].map((title, index) => ({
  key: `websocket:theme-${index}`, channel: "websocket", chatId: `theme-${index}`,
  title, preview: "", createdAt: null, updatedAt: null,
}));
const chatTopBar = workspaceTopBarProps(sessions);
const messages: UIMessage[] = [
  { id: "user", role: "user", content: formatQuotedUserMessage("Keep the surface layers in sync.", "Quoted context has its own translucent fill."), createdAt: 1 },
  { id: "answer", role: "assistant", content: "An existing conversation with a portaled composer.", createdAt: 2 },
  { id: "session", role: "user", content: "An incoming session message.", createdAt: 3,
    sessionMessage: { message_id: "incoming", session: { id: "handle_0123456789abcdef0123456789abcdef", name: "nori" } } },
];
const noop = () => {};

function ThemeChatFixture({ theme, toggle }: { theme: "light" | "dark"; toggle: () => void }) {
  const split = new URLSearchParams(location.search).has("split");
  const composer = <ThreadComposer onSend={noop} />;
  const panes = (split ? sessions : sessions.slice(0, 1)).map(session => ({ key: session.key, title: session.title! }));
  return <main data-theme-surface className="flex flex-col bg-background" style={{ height: "100vh" }}>
    <WorkspaceTopBar {...chatTopBar} theme={theme} onToggleTheme={toggle} visibleSessionKeys={new Set(panes.map(pane => pane.key))} />
    <div className="min-h-0 min-w-0 flex-1">
      <PaneWorkbench panes={panes} activePaneKey={panes[0].key} layout="columns"
        showLayoutControl={false} onActivatePane={noop} onAddPane={noop} onLayoutChange={noop} onPaneOrderChange={noop}
        renderPane={(pane, context) => <div className="relative flex min-h-0 flex-1 flex-col">
          <ThreadViewport messages={messages} isStreaming={false} conversationKey={pane.key}
            navigationFrame={context.navigationFrame} composer={context.composerPortalTarget === undefined ? composer : null} />
          <ThreadHistoryStatus loading={false} error={null} exhausted onRetry={noop} />
          {context.active && context.composerPortalTarget && createPortal(<div data-active-composer>{composer}</div>, context.composerPortalTarget)}
        </div>} />
    </div>
  </main>;
}
