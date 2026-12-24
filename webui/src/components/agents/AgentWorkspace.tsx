import { useContext, useState, type ComponentProps } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { AgentWorkContext } from "./AgentWorkContext";
import AgentsView from "./AgentsView";
import AgentWorkBoard from "./AgentWorkBoard";

type Target = { taskId?: string; artifactId?: string };

export default function AgentWorkspace({ target, ...props }: ComponentProps<typeof AgentsView> & { target?: Target }) {
  const work = useContext(AgentWorkContext);
  const { t } = useTranslation();
  const [tab, setTab] = useState<{ target?: Target; manage: boolean }>();
  if (!work) return <AgentsView {...props} />;
  const manage = tab && tab.target === target ? tab.manage : !target && !work.loading && !work.error && !work.tasks.length;
  return (
    <div className="mx-auto flex h-full min-h-0 w-full max-w-6xl flex-col gap-3 px-3 pb-4 pt-4 sm:px-8 sm:pb-8">
      <div className="flex shrink-0 gap-1" role="group" aria-label={t("namedAgents.title")}>
        {[false, true].map(value => (
          <Button key={String(value)} size="sm" variant={value === manage ? "secondary" : "ghost"}
            aria-pressed={value === manage} onClick={() => setTab({ target, manage: value })}>
            {value ? t("agentWork.agents") : t("agentWork.work")}
          </Button>
        ))}
      </div>
      {manage ? <AgentsView {...props} /> : (
        <div className="min-h-0 flex-1 overflow-hidden rounded-2xl border border-border/65 bg-background shadow-sm">
          <AgentWorkBoard key={`${target?.taskId}/${target?.artifactId}`} {...target} />
        </div>
      )}
    </div>
  );
}
