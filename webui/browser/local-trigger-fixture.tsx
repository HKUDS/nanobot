import { useState } from "react";
import { useTranslation } from "react-i18next";

import { AutomationDetailDialog } from "@/components/settings/system/AutomationsSettings";
import { ThreadMessages } from "@/components/thread/ThreadMessages";
import { showTriggerCreatedToast } from "@/components/thread/trigger-created-toast";
import { Button } from "@/components/ui/button";
import { ThreadToastViewport, ToastProvider, useToast } from "@/components/ui/toast";
import { currentLocale } from "@/i18n";
import { parseWebuiThreadPayload } from "@/lib/api";
import { projectWebuiThreadMessages } from "@/lib/thread-display-projection";
import { projectThreadEvents } from "@/lib/thread-event-projection";
import type { SessionAutomationJob, TriggerCommandResultInfo } from "@/lib/types";

const TRIGGER_COMMAND = `nanobot trigger trg_release --workspace "/tmp/team's workspace" "message"`;
const TRIGGER_INFO: TriggerCommandResultInfo = {
  id: "trg_release",
  name: "Release monitor",
  command: TRIGGER_COMMAND,
};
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
          text: "Fallback text that should not render: decoy-command",
          render_as: "text",
          side_channel: true,
          turn_id: "trg-1",
          turn_seq: 2,
          command_result: {
            command: "/trigger",
            trigger: TRIGGER_INFO,
          },
        },
        {
          event: "message",
          chat_id: "local-trigger-chat",
          text: "Usage: /trigger <name>",
          render_as: "text",
          side_channel: true,
          turn_id: "usage-1",
          turn_seq: 1,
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

function LocalTriggerFixtureContent() {
  const { t, i18n } = useTranslation();
  const showToast = useToast();
  const [selectedJob, setSelectedJob] = useState<SessionAutomationJob | null>(null);
  const [open, setOpen] = useState(false);

  const openDialog = (job: SessionAutomationJob) => {
    setSelectedJob(job);
    setOpen(true);
  };

  const isZh = (i18n.resolvedLanguage ?? i18n.language).startsWith("zh");
  const replayToastLabel = isZh ? "演示触发器创建提示" : "Replay trigger toast";

  return (
    <main
      className="relative mx-auto min-h-dvh max-w-3xl space-y-6 px-4 pb-6 pt-16 sm:px-6"
      aria-label="Local trigger preview"
    >
      <ThreadToastViewport />
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          data-replay-trigger-toast
          onClick={() => showTriggerCreatedToast(showToast, TRIGGER_INFO, (key, values) => t(key, values))}
        >
          {replayToastLabel}
        </Button>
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
  );
}

export function LocalTriggerFixture() {
  return (
    <ToastProvider scopeKey="local-trigger-preview">
      <LocalTriggerFixtureContent />
    </ToastProvider>
  );
}
