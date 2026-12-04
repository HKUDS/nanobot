import { useState } from "react";

import { AutomationDetailDialog } from "@/components/settings/system/AutomationsSettings";
import { ThreadMessages } from "@/components/thread/ThreadMessages";
import { Button } from "@/components/ui/button";
import { ToastProvider } from "@/components/ui/toast";
import { currentLocale } from "@/i18n";
import { parseWebuiThreadPayload } from "@/lib/api";
import { projectWebuiThreadMessages } from "@/lib/thread-display-projection";
import { projectThreadEvents } from "@/lib/thread-event-projection";
import type { SessionAutomationJob } from "@/lib/types";

const TRIGGER_COMMAND = `nanobot trigger trg_release --workspace "/tmp/team's workspace" "message"`;
const MULTILINE_MESSAGE = "**Deploy #42** finished\nCheck [release notes](https://example.invalid/42)\n- status: ok";

const THREAD_MESSAGES = projectWebuiThreadMessages(
  projectThreadEvents(
    parseWebuiThreadPayload({
      schemaVersion: 3,
      projection: "events",
      events: [
        {
          event: "user_message",
          chat_id: "local-trigger-chat",
          text: "/trigger Release monitor",
          starts_turn: false,
          turn_id: "trg-1",
          turn_seq: 1,
        },
        {
          event: "message",
          chat_id: "local-trigger-chat",
          text: "Fallback text that should not be parsed: decoy-command",
          render_as: "text",
          side_channel: true,
          turn_id: "trg-1",
          turn_seq: 2,
          command_result: {
            command: "/trigger",
            trigger: {
              id: "trg_release",
              name: "Release monitor",
              command: TRIGGER_COMMAND,
            },
          },
        },
        {
          event: "message",
          chat_id: "local-trigger-chat",
          text: "Switched model preset to `fast`.",
          side_channel: true,
          turn_id: "model-1",
          turn_seq: 1,
          command_result: {
            command: "/model",
            switched_preset: "fast",
          },
        },
        {
          event: "message",
          chat_id: "local-trigger-chat",
          text: "**Normal reply** stays formatted.",
          turn_id: "normal-1",
          turn_seq: 1,
        },
      ],
    }).events,
  ),
);

const EMPTY_TRIGGER_JOB: SessionAutomationJob = {
  id: "trg_empty",
  name: "Release monitor",
  enabled: true,
  kind: "local_trigger",
  schedule: { kind: "local" },
  payload: {
    kind: "local_trigger",
    message: "",
    command: TRIGGER_COMMAND,
  },
  state: {},
  origin: { channel: "websocket", session_key: "websocket:local-trigger-chat" },
};

const POPULATED_TRIGGER_JOB: SessionAutomationJob = {
  id: "trg_populated",
  name: "Deploy watcher",
  enabled: true,
  kind: "local_trigger",
  schedule: { kind: "local" },
  payload: {
    kind: "local_trigger",
    message: MULTILINE_MESSAGE,
    command: TRIGGER_COMMAND,
  },
  state: { last_status: "ok", last_run_at_ms: 1_700_000_000_000 },
  origin: { channel: "websocket", session_key: "websocket:local-trigger-chat" },
};

export function LocalTriggerFixture() {
  const [selectedJob, setSelectedJob] = useState<SessionAutomationJob | null>(null);
  const [open, setOpen] = useState(false);

  const openDialog = (job: SessionAutomationJob) => {
    setSelectedJob(job);
    setOpen(true);
  };

  return (
    <ToastProvider>
      <main className="mx-auto max-w-3xl space-y-6 px-4 py-6 sm:px-6" aria-label="Local trigger preview">
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="secondary" size="sm" onClick={() => openDialog(EMPTY_TRIGGER_JOB)}>
            Open empty trigger
          </Button>
          <Button type="button" variant="secondary" size="sm" onClick={() => openDialog(POPULATED_TRIGGER_JOB)}>
            Open populated trigger
          </Button>
        </div>
        <ThreadMessages messages={THREAD_MESSAGES} isStreaming={false} />
        <AutomationDetailDialog
          job={selectedJob}
          open={open}
          locale={currentLocale()}
          actionKey={null}
          error={null}
          onOpenChange={setOpen}
          onAction={() => {}}
          onRequestEdit={() => {}}
          onRequestDelete={() => {}}
        />
      </main>
    </ToastProvider>
  );
}
