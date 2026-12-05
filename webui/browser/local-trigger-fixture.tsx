import { useState } from "react";
import { AutomationDetailDialog } from "@/components/settings/system/AutomationsSettings";
import { currentLocale } from "@/i18n";
import type { SessionAutomationJob } from "@/lib/types";

const job: SessionAutomationJob = {
  id: "trg_release", name: "Release monitor", enabled: true, kind: "local_trigger",
  schedule: { kind: "local" }, state: {},
  payload: { kind: "local_trigger", message: "**Deploy #42** finished\nCheck the release notes" },
  trigger: { id: "trg_release", command: `nanobot --home '/tmp/team workspace' trigger trg_release "message"` },
};

export function LocalTriggerFixture() {
  const [open, setOpen] = useState(true);
  return <AutomationDetailDialog job={job} open={open} onOpenChange={setOpen} locale={currentLocale()}
    actionKey={null} error={null} onAction={() => {}} onRequestEdit={() => {}} onRequestDelete={() => {}} />;
}
