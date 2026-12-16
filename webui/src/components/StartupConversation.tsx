// Also rendered to static HTML by Vite. Keep this body independent of app modules and hooks.
export function TranscriptSkeleton() {
  return <>
    <div className="conversation-turn"><i className="conversation-prompt" /></div>
    <div className="conversation-turn conversation-reply"><i /><i /><i /></div>
    <div className="conversation-turn conversation-reply"><i /><i /></div>
  </>;
}

export function OverviewRowsSkeleton() {
  return <div className="conversation-project" aria-hidden="true">
    <div className="conversation-project-heading"><i /></div>
    {[0, 1, 2].map(row => <div className="conversation-project-row" key={row}><i /><i /><i /></div>)}
  </div>;
}

export function StartupConversation() {
  return <>
    <div className="startup-overview">
      <div className="startup-overview-column">
        <div className="startup-overview-tabs"><i /><i /><i /></div>
        <OverviewRowsSkeleton />
      </div>
    </div>
    <div className="startup-conversation">
      <div className="startup-conversation-layout">
        <div className="startup-chat-empty">
          <div className="thread-welcome-mark"><div className="thread-welcome-mark__fill" /></div>
        </div>
        <div className="conversation-transcript"><TranscriptSkeleton /></div>
        <div className="startup-composer">
          <div className="startup-composer-surface">
            <div className="startup-composer-input"><i /></div>
            <div className="startup-composer-footer"><i className="startup-attach" /><i className="startup-access" /><i className="startup-model" /><i className="startup-send" /></div>
          </div>
          <div className="startup-workspace-row"><i className="startup-workspace" /><i className="startup-access" /></div>
        </div>
      </div>
    </div>
  </>;
}
