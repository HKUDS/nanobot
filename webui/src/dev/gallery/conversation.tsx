import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { FallbackResponseSources } from "@/components/ResponseSourceBadge";
import { AgentActivityCluster } from "@/components/thread/AgentActivityCluster";
import { ComposerUsagePopover, type ComposerRoundUsage } from "@/components/thread/ComposerUsagePopover";
import type { ContextSnapshot } from "@/lib/types";
import { ContextCompactionNotice } from "@/components/thread/ContextCompactionNotice";
import { GoalIsland } from "@/components/thread/GoalIsland";
import { ModelFallbackNotice } from "@/components/thread/ModelFallbackNotice";
import { SandboxNotice, type SandboxIssue } from "@/components/thread/SandboxNotice";
import { ModelPresetBadge, type ModelPresetOption } from "@/components/thread/ModelPresetBadge";
import { PromptNavigator } from "@/components/thread/PromptNavigator";
import { RecoveryNotice } from "@/components/thread/RecoveryNotice";
import { StreamErrorNotice } from "@/components/thread/StreamErrorNotice";
import { SubagentTasksContext, type SubagentTasksContextValue } from "@/components/thread/subagent-tasks-context";
import type { DraftQuotes } from "@/lib/composer-draft";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { ThreadHeader } from "@/components/thread/ThreadHeader";
import { ThreadHistoryStatus } from "@/components/thread/ThreadHistoryStatus";
import { ThreadMessages } from "@/components/thread/ThreadMessages";
import { ThreadViewport, type ThreadViewportHandle } from "@/components/thread/ThreadViewport";
import { WorkspaceAccessMenu, WorkspaceProjectPicker } from "@/components/thread/WorkspaceControls";
import { WebActivityRow } from "@/components/thread/activity/WebActivityRow";
import { WebSearchActionRow } from "@/components/thread/activity/WebSearchRun";
import { ThreadToastViewport } from "@/components/ui/toast";
import { Button } from "@/components/ui/button";
import type { StreamError } from "@/lib/nanobot-client";
import type { ObservedSubagentTask } from "@/lib/subagent-tasks";
import { formatToolCallTrace } from "@/lib/tool-traces";
import type { RecoveryState, SkillSummary, SlashCommand, ToolProgressEvent, UIContextCompaction, UIFileEdit, UIMessage, WorkspaceScopePayload, WorkspacesPayload } from "@/lib/types";
import { Sample, StatePicker, type ComponentExample } from "./example";
import { useGalleryTranslation } from "./i18n";

const createdAt = Date.UTC(2026, 0, 1, 12);
const presets: ModelPresetOption[] = [
  { name: "日常", provider: "openai", model: "gpt-4.1", contextWindowTokens: 1_047_576 },
  { name: "推理", provider: "anthropic", model: "claude-sonnet-4", reasoningEffort: "high", contextWindowTokens: 200_000 },
];
const rounds: ComposerRoundUsage[] = [
  { inputTokens: 8_200, cachedTokens: 6_000, generationMs: 3_100 },
  { inputTokens: 12_000, cachedTokens: 8_200, generationMs: 5_400 },
  { inputTokens: 18_500, cachedTokens: 12_000, generationMs: 7_200 },
];
const commands: SlashCommand[] = [
  { command: "/status", title: "previews.composer.statusCommand", description: "previews.composer.statusDescription", icon: "activity", lifecycle: "side_channel", acceptsArgs: false },
  { command: "/compact", title: "previews.composer.compactCommand", description: "previews.composer.compactDescription", icon: "archive", lifecycle: "finalize_active_turn", acceptsArgs: false },
  { command: "/help", title: "previews.composer.helpCommand", description: "previews.composer.helpDescription", icon: "circle-help", lifecycle: "side_channel", acceptsArgs: false },
];
const gallerySkills: SkillSummary[] = [
  { name: "frontend-design", description: "Build refined interfaces with balanced typography, motion, and responsive layout.", source: "workspace", enabled: true, available: true },
  { name: "nanobot-document", description: "Look up nanobot configuration, architecture, and troubleshooting guides.", source: "builtin", enabled: true, available: true },
  { name: "skill-creator", description: "Create or update reusable AgentSkills in the workspace.", source: "builtin", enabled: true, available: true },
];
const projectScope: WorkspaceScopePayload = { project_path: "D:\\Projects\\nanobot", project_name: "nanobot", access_mode: "restricted" };
const workspaceCatalog: WorkspacesPayload = {
  schema_version: 1, default_access_mode: "default", default_scope: projectScope,
  recent_projects: [{ name: "nanobot", path: projectScope.project_path }, { name: "design-system", path: "D:\\Projects\\design-system" }],
  favorite_projects: [{ name: "nanobot", path: projectScope.project_path }],
  controls: { can_change_project: true },
};
const loadExampleProjects = () => Promise.resolve(workspaceCatalog);

const prompts: UIMessage[] = [
  { id: "gallery-prompt-1", role: "user", content: "整理组件的输入、状态和回调。", createdAt },
  { id: "gallery-answer-1", role: "assistant", content: "先从 **模型选择** 和 **消息输入** 开始。\n\n- 调用方提供数据\n- 组件显示状态\n- 回调更新当前选择", latencyMs: 4_200, createdAt: createdAt + 1_000 },
  { id: "gallery-prompt-2", role: "user", content: "给消息列表加入代码和引用示例。", createdAt: createdAt + 60_000 },
  { id: "gallery-answer-2", role: "assistant", content: "代码块支持复制：\n\n```tsx\n<ThreadMessages messages={messages} />\n```\n\n选中这段回复中的文字，可以试用引用操作。", latencyMs: 5_200, createdAt: createdAt + 61_000 },
  { id: "gallery-prompt-3", role: "user", content: "长会话如何跳转到之前的问题？", createdAt: createdAt + 120_000 },
  { id: "gallery-answer-3", role: "assistant", content: "打开问题导航后，可以搜索问题并跳转。\n\n滚动区域左侧的标记也对应每个问题。鼠标停留时会显示问题和回复摘要。", latencyMs: 2_600, createdAt: createdAt + 121_000 },
];
const longConversation: UIMessage[] = Array.from({ length: 8 }, (_, index) => [
  { id: `gallery-long-prompt-${index}`, role: "user" as const, content: `问题 ${index + 1}：${["模型配置", "工作目录", "消息排版", "工具活动"][index % 4]}如何展示？`, createdAt: createdAt + index * 60_000 },
  { id: `gallery-long-answer-${index}`, role: "assistant" as const, content: "组件接收已有状态，并把操作交给调用方。\n\n- 可以查看历史问题\n- 可以复制回复内容\n- 可以在回复后创建会话分支\n\n这段示例内容使预览产生真实滚动距离，便于体验问题标记和返回底部按钮。", latencyMs: 3_200, createdAt: createdAt + index * 60_000 + 1_000 },
]).flat();

function ComposerPreview() {
  const { t } = useGalleryTranslation();
  const [mode, setMode] = useState<"thread" | "hero" | "streaming" | "disabled">("thread");
  const [preset, setPreset] = useState(presets[0].name);
  const [sent, setSent] = useState<{ kind: "sent"; content: string; attachments: number } | { kind: "stopped" } | null>(null);
  const [quoted, setQuoted] = useState<DraftQuotes>(null);
  const selected = presets.find((option) => option.name === preset) ?? presets[0];
  return <div className="space-y-4">
    <StatePicker label={t("previews.composer.state")} value={mode} options={["thread", "hero", "streaming", "disabled"]} onChange={setMode} />
    <Button variant="outline" size="sm" data-gallery-harness="picker" onClick={() => setQuoted("组件接收状态，并把操作交给调用方。")}>{t("previews.composer.addQuote")}</Button>
    <ComposerUsagePopover context={{ contextTokens: 18_500, contextWindowTokens: 200_000 }} rounds={rounds}>
      {(renderContextUsage) => <ThreadComposer disabled={mode === "disabled"} isStreaming={mode === "streaming"} variant={mode === "hero" ? "hero" : "thread"}
        inputAriaLabel={t("previews.composer.input")} placeholder={t("previews.composer.placeholder")}
        modelLabel={selected.name} modelDetail={selected.model} modelProvider={selected.provider} modelPreset={preset}
        modelPresets={presets} onModelPresetChange={setPreset} slashCommands={commands.map((command) => ({ ...command, title: t(command.title), description: t(command.description) }))}
        skills={gallerySkills}
        renderContextUsage={renderContextUsage}
        workspaceScope={projectScope} workspaceControlsHidden quotedContext={quoted} onQuotedContextChange={setQuoted}
        onStop={() => { setMode("thread"); setSent({ kind: "stopped" }); }}
        onSend={(content, attachments) => { setSent({ kind: "sent", content, attachments: attachments?.length ?? 0 }); return true; }} />}
    </ComposerUsagePopover>
    <p role="status" className="text-sm text-muted-foreground">{sent?.kind === "stopped" ? t("previews.composer.stopped")
      : sent ? t("previews.composer.sent", { content: sent.content, attachments: sent.attachments ? t("previews.composer.attachments", { amount: sent.attachments }) : "" })
        : t("previews.composer.hint")}</p>
  </div>;
}

function GoalPreview() {
  const { t } = useGalleryTranslation();
  const [status, setStatus] = useState<"active" | "blocked">("active");
  const [cancelled, setCancelled] = useState(false);
  return <div>
    <StatePicker label={t("previews.goal.state")} value={status} options={["active", "blocked"]} onChange={(next) => { setStatus(next); setCancelled(false); }} />
    <div className="thread-header-container relative h-56 overflow-hidden rounded-control border bg-background">
      {!cancelled && <GoalIsland goal={{ active: status === "active", status, ui_summary: t("previews.goal.summary"), objective: t("previews.goal.objective"),
        ...(status === "blocked" ? { recap: t("previews.goal.recap") } : {}) }} cancelDisabled={false} onCancel={async () => setCancelled(true)} />}
    </div>
  </div>;
}

function ModelPresetPreview() {
  const { t } = useTranslation();
  const { t: g } = useGalleryTranslation();
  const [preset, setPreset] = useState(presets[0].name);
  const [mode, setMode] = useState<"ready" | "setup" | "hero">("ready");
  const [action, setAction] = useState("");
  const selected = presets.find((option) => option.name === preset) ?? presets[0];
  return <div className="space-y-4">
    <StatePicker label={g("previews.modelPreset.state")} value={mode} options={["ready", "setup", "hero"]} onChange={setMode} />
    <ModelPresetBadge label={mode === "setup" ? t("thread.composer.configureModel") : selected.name} modelPreset={preset} modelPresets={presets}
      provider={selected.provider} modelDetail={selected.model} isHero={mode === "hero"} needsSetup={mode === "setup"}
      onPresetChange={setPreset} onManageModels={() => setAction("previews.modelPreset.manage")}
      onClick={() => setAction("previews.modelPreset.settings")} />
    <p role="status" className="text-sm text-muted-foreground">{action ? g(action) : g("previews.modelPreset.hint", { preset })}</p>
  </div>;
}

const contextSnapshots: ContextSnapshot[] = [0, 1, 2].map((round) => ({
  id: `context-example-${round}`, contextWindowTokens: 128000,
  usage: { prompt_tokens: 28000 + round * 7300, context_tokens: 28000 + round * 7300, cached_tokens: 20000 + round * 7000, generation_ms: 8200 },
  graph: {
    nodes: [
      { path: "/workspace/MEMORY.md", name: "MEMORY.md", state: "loaded", tokens: 2100 },
      { path: "/workspace/SOUL.md", name: "SOUL.md", state: "loaded", tokens: 380 },
      { path: "/workspace/AGENTS.md", name: "AGENTS.md", state: "loaded", tokens: 1400 },
      { path: "/workspace/skills/nanobot-document/SKILL.md", name: "nanobot-document", state: "loaded", tokens: 550 },
      { path: "/workspace/skills/nanobot-document/references/concepts.md", name: "concepts.md", state: round ? "loaded" : "discovered", tokens: round * 1600 },
      { path: "/workspace/skills/nanobot-document/references/configuration.md", name: "configuration.md", state: "discovered", tokens: 0 },
    ],
    edges: ["concepts.md", "configuration.md"].map((name) => ({ source: "/workspace/skills/nanobot-document/SKILL.md", target: `/workspace/skills/nanobot-document/references/${name}` })),
  },
}));

function UsagePreview() {
  const { t } = useGalleryTranslation();
  const [mode, setMode] = useState<"normal" | "caution" | "critical" | "rounds_only">("normal");
  const tokens = mode === "critical" ? 192_000 : mode === "caution" ? 162_000 : 18_500;
  return <div className="space-y-4">
    <StatePicker label={t("previews.usage.state")} value={mode} options={["normal", "caution", "critical", "rounds_only"]} onChange={setMode} />
    <ComposerUsagePopover context={mode === "rounds_only" ? null : { contextTokens: tokens, contextWindowTokens: 200_000 }}
      rounds={rounds} snapshots={contextSnapshots} showLabel />
    <p className="text-sm text-muted-foreground">{t("previews.usage.hint")}</p>
  </div>;
}

function WorkspacePreview() {
  const { t } = useTranslation();
  const { t: g } = useGalleryTranslation();
  const [scope, setScope] = useState(projectScope);
  const [mode, setMode] = useState<"ready" | "disabled">("ready");
  const hintBoundaryRef = useRef<HTMLDivElement>(null);
  return <div className="space-y-4">
    <StatePicker label={g("previews.workspace.state")} value={mode} options={["ready", "disabled"]} onChange={setMode} />
    <div ref={hintBoundaryRef} className="flex min-w-0 flex-wrap items-center gap-1">
      <WorkspaceProjectPicker scope={scope} defaultScope={projectScope} controls={workspaceCatalog.controls}
        disabled={mode === "disabled"} onLoadProjects={loadExampleProjects} onChange={setScope} />
      <WorkspaceAccessMenu scope={scope} disabled={mode === "disabled"} onChange={setScope} hintBoundaryRef={hintBoundaryRef} />
    </div>
    <p role="status" className="text-sm text-muted-foreground">{scope.project_path} · {t("thread.composer.workspace.full")}: {t(scope.access_mode === "full" ? "settings.values.on" : "settings.values.off")}</p>
  </div>;
}

function NavigatorPreview() {
  const { t } = useGalleryTranslation();
  const [selected, setSelected] = useState("");
  return <div className="space-y-4">
    <div className="flex items-center gap-3"><PromptNavigator messages={prompts} onJumpToPrompt={setSelected} />
      <span className="text-sm text-muted-foreground">{t("previews.navigator.hint")}</span></div>
    <p role="status" className="text-sm text-muted-foreground">{prompts.find((message) => message.id === selected)?.content ?? t("previews.navigator.empty")}</p>
  </div>;
}

function HeaderPreview() {
  const { t } = useTranslation();
  const { t: g } = useGalleryTranslation();
  const [theme, setTheme] = useState<"light" | "dark">("light");
  const [temporary, setTemporary] = useState(false);
  const [action, setAction] = useState<{ kind: "sidebar" } | { kind: "jump"; id: string } | null>(null);
  return <div className="space-y-4">
    <div className="rounded-control border [--thread-header-position:relative]">
      <ThreadHeader title="组件使用示例" handle={{ id: "handle_11111111111111111111111111111111", name: "gallery" }}
        theme={theme} onToggleTheme={() => setTheme((value) => value === "light" ? "dark" : "light")}
        onToggleSidebar={() => setAction({ kind: "sidebar" })} temporaryChatEnabled={temporary} onTemporaryChatEnabledChange={setTemporary}
        promptNavigatorAction={<PromptNavigator messages={prompts} onJumpToPrompt={(id) => setAction({ kind: "jump", id })} />} />
    </div>
    <p role="status" className="text-sm text-muted-foreground">{action?.kind === "jump" ? g("previews.header.jump", { id: action.id })
      : g(action ? "previews.header.sidebar" : "previews.header.hint")} · {t(`settings.values.${theme}`)} · {g(temporary ? "previews.header.temporary" : "previews.header.regular")}</p>
  </div>;
}

function MessagesPreview() {
  const { t } = useGalleryTranslation();
  const [quoted, setQuoted] = useState("");
  const [fork, setFork] = useState<number | null>(null);
  return <div className="space-y-4">
    <div className="max-h-[30rem] overflow-y-auto rounded-control border px-4 py-5">
      <ThreadMessages messages={prompts} onQuoteSelection={setQuoted} onForkFromMessage={setFork} />
    </div>
    <p role="status" className="text-sm text-muted-foreground">{quoted ? t("previews.messages.quoted", { text: quoted }) : fork !== null ? t("previews.messages.forked", { index: fork + 1 }) : t("previews.messages.hint")}</p>
  </div>;
}

function ViewportPreview() {
  const { t } = useGalleryTranslation();
  const viewport = useRef<ThreadViewportHandle>(null);
  const [mode, setMode] = useState<"history" | "empty">("history");
  const [fork, setFork] = useState<number | null>(null);
  return <div className="space-y-4">
    <StatePicker label={t("previews.viewport.state")} value={mode} options={["history", "empty"]} onChange={setMode} />
    <div className="flex h-[28rem] flex-col overflow-hidden rounded-control border">
      <div className="shrink-0 border-b px-3 py-2"><PromptNavigator messages={mode === "history" ? longConversation : []}
        onJumpToPrompt={(id) => viewport.current?.jumpToUserPrompt(id)} /></div>
      <ThreadViewport ref={viewport} messages={mode === "history" ? longConversation : []} isStreaming={false}
        conversationKey={`gallery-${mode}`} conversationReady onForkFromMessage={setFork}
        emptyState={<p className="text-sm text-muted-foreground">{t("previews.viewport.empty")}</p>} />
    </div>
    <p role="status" className="text-sm text-muted-foreground">{fork !== null ? t("previews.messages.forked", { index: fork + 1 }) : t("previews.viewport.hint")}</p>
  </div>;
}

function HistoryPreview() {
  const { t } = useGalleryTranslation();
  const [mode, setMode] = useState<"loading" | "error" | "exhausted">("loading");
  const [retries, setRetries] = useState(0);
  return <div className="space-y-4">
    <StatePicker label={t("previews.history.state")} value={mode} options={["loading", "exhausted", "error"]} onChange={setMode} />
    <div className="relative h-20 rounded-control border">
      <ThreadHistoryStatus loading={mode === "loading"} error={mode === "error" ? t("previews.history.error") : null}
        exhausted={mode === "exhausted"} onRetry={() => { setRetries((value) => value + 1); setMode("loading"); }} />
    </div>
    <p role="status" className="text-sm text-muted-foreground">{t("previews.history.retries", { amount: retries })}</p>
  </div>;
}

function RecoveryPreview() {
  const { t } = useGalleryTranslation();
  const [mode, setMode] = useState<"awaiting_user" | "model_request_failed" | "failed" | "unavailable">("awaiting_user");
  const [action, setAction] = useState("");
  const [visible, setVisible] = useState(true);
  const state: RecoveryState = mode === "model_request_failed"
    ? {
        recovery_id: "gallery-recovery-model",
        status: "awaiting_user",
        reason: "model_request_failed",
        failure_error_kind: "rate_limit",
        failure_provider: "openai",
        failure_model: "gpt-4.1",
        failure_detail: "429 rate limit exceeded for workspace tier",
        can_continue: true,
      }
    : { recovery_id: `gallery-recovery-${mode}`, status: mode === "unavailable" ? "failed" : mode, can_continue: mode !== "unavailable" };
  return <div className="relative space-y-4 pt-16">
    <StatePicker label={t("previews.recovery.state")} value={mode} options={["awaiting_user", "model_request_failed", "failed", "unavailable"]}
      onChange={(value) => { setMode(value); setVisible(true); setAction(""); }} />
    <ThreadToastViewport>{visible ? <RecoveryNotice state={state} providerLabel={mode === "model_request_failed" ? "OpenAI" : undefined}
      onOpenSettings={mode === "model_request_failed" ? () => setAction("previews.modelPreset.settings") : undefined}
      onContinue={() => { setVisible(false); setAction("previews.recovery.continued"); return Promise.resolve(); }}
      onDismiss={() => { setVisible(false); setAction("previews.recovery.dismissed"); return Promise.resolve(); }} /> : null}</ThreadToastViewport>
    <Button variant="outline" size="sm" onClick={() => { setVisible(true); setAction(""); }}>{t("previews.recovery.reset")}</Button>
    <p role="status" className="text-sm text-muted-foreground">{t(action || "previews.recovery.hint")}</p>
  </div>;
}

function SandboxPreview() {
  const { t } = useGalleryTranslation();
  const [backend, setBackend] = useState<"bwrap" | "seatbelt" | null>("bwrap");
  const gateway = backend === "bwrap" ? "Linux / fnOS" : backend === "seatbelt" ? "macOS" : t("previews.sandbox.unknownGateway");
  const [issue, setIssue] = useState<SandboxIssue>("missing");
  const [dismissed, setDismissed] = useState(false);
  const [opened, setOpened] = useState(false);
  return <div className="relative space-y-4 pt-16">
    <StatePicker label={t("previews.sandbox.gateway")} value={gateway} options={["Linux / fnOS", "macOS", t("previews.sandbox.unknownGateway")]}
      onChange={(value) => setBackend(value === "Linux / fnOS" ? "bwrap" : value === "macOS" ? "seatbelt" : null)} />
    <div className="flex flex-wrap gap-2">
      {(["missing", "permissions", "startup"] as const).map((value) => <Button key={value}
        variant={issue === value ? "secondary" : "outline"} size="sm" className="rounded-full"
        onClick={() => { setIssue(value); setDismissed(false); setOpened(false); }}>{t(`previews.sandbox.${value}`)}</Button>)}
    </div>
    <ThreadToastViewport>
      {!dismissed ? <SandboxNotice issue={issue} backend={backend} onDismiss={() => setDismissed(true)} onOpenSettings={() => setOpened(true)} /> : null}
    </ThreadToastViewport>
    <div className="thread-composer-stack">
      <ThreadComposer workspaceControlsHidden onSend={() => false} onStop={() => {}} />
    </div>
    <Button variant="outline" size="sm" onClick={() => setDismissed(false)}>{t("previews.fallback.showAgain")}</Button>
    <p role="status" className="text-caption text-muted-foreground">{t(`previews.sandbox.${opened ? "settingsAction" : "hint"}`)}</p>
  </div>;
}

function FallbackPreview() {
  const { t } = useGalleryTranslation();
  const [mode, setMode] = useState<"fallback" | "reauth">("fallback");
  const [dismissed, setDismissed] = useState(false);
  const [action, setAction] = useState("");
  return <div className="relative space-y-4 pt-16">
    <StatePicker label={t("previews.fallback.state")} value={mode} options={["fallback", "reauth"]} onChange={(value) => { setMode(value); setDismissed(false); }} />
    <ThreadToastViewport>
      {!dismissed ? <ModelFallbackNotice model="gpt-4.1" reauthProvider={mode === "reauth" ? "openai" : undefined}
        reauthProviderLabel={mode === "reauth" ? "OpenAI" : undefined} onDismiss={() => setDismissed(true)}
        onOpenSettings={() => setAction("previews.modelPreset.settings")} /> : null}
    </ThreadToastViewport>
    <Button variant="outline" size="sm" onClick={() => setDismissed(false)}>{t("previews.fallback.showAgain")}</Button>
    <p role="status" className="text-sm text-muted-foreground">{t(action || "previews.fallback.hint")}</p>
  </div>;
}

function CompactionPreview() {
  const { t } = useGalleryTranslation();
  const [phase, setPhase] = useState<UIContextCompaction["phase"]>("started");
  return <><StatePicker label={t("previews.compaction.phase")} value={phase} options={["started", "succeeded", "failed", "cancelled"]} onChange={setPhase} />
    <ContextCompactionNotice compaction={{ id: "gallery-compaction", phase, announce: true }} /></>;
}

const errors: Record<StreamError["kind"], StreamError> = {
  message_too_big: { kind: "message_too_big" },
  workspace_scope_rejected: { kind: "workspace_scope_rejected" },
  turn_rejected: { kind: "turn_rejected", chatId: "gallery", turnId: "gallery-turn" },
  model_request_failed: { kind: "model_request_failed", chatId: "gallery", errorKind: "rate_limit", attempts: 3 },
};

function ErrorPreview() {
  const { t } = useGalleryTranslation();
  const [kind, setKind] = useState<StreamError["kind"]>("model_request_failed");
  const [dismissed, setDismissed] = useState(false);
  return <div className="relative space-y-4 pt-16">
    <StatePicker label={t("previews.streamError.kind")} value={kind} options={["message_too_big", "workspace_scope_rejected", "turn_rejected", "model_request_failed"]}
      onChange={(value) => { setKind(value); setDismissed(false); }} />
    <ThreadToastViewport>
      {!dismissed ? <StreamErrorNotice error={errors[kind]} onDismiss={() => setDismissed(true)} /> : null}
    </ThreadToastViewport>
    <Button variant="outline" size="sm" onClick={() => setDismissed(false)}>{t("previews.fallback.showAgain")}</Button>
  </div>;
}

type ClusterPreviewStatus = "done" | "running" | "stopped" | "error";

const CLUSTER_PREVIEW_DIFF = [
  "--- a/webui/src/components/thread/activity/TrajectoryGraphRail.tsx",
  "+++ b/webui/src/components/thread/activity/TrajectoryGraphRail.tsx",
  "@@ -8,3 +8,6 @@",
  " export function trajectoryRailWidth(maxLane: number): number {",
  "-  return Math.max(20, GRAPH_LANE_START_X + maxLane * GRAPH_LANE_STEP + 9);",
  "+  const clampedLane = Math.max(0, maxLane);",
  "+  const baseWidth = GRAPH_LANE_START_X + clampedLane * GRAPH_LANE_STEP + 9;",
  "+  return Math.max(20, baseWidth);",
  "+  // Keep parallel branch halos clear of adjacent trajectory rows.",
  " }",
].join("\n");

function buildClusterSubagentTasks(
  status: ClusterPreviewStatus,
  startedAt: number,
  observedAtMs: number,
  errorText: string,
): readonly ObservedSubagentTask[] {
  const createdSec = Math.floor(startedAt / 1000);
  return [
    {
      task_id: "gallery-task-rail",
      session_key: "subagent:gallery-task-rail",
      parent_session_key: "websocket:gallery",
      title: "Audit graph rail",
      task_description: "Inspect bezier fork and merge coordinates in TrajectoryGraphRail.tsx",
      model_preset: "daily",
      state: "done",
      promoted: false,
      revision: 2,
      origin_turn_id: "gallery-cluster-turn",
      origin_message_id: "gallery-cluster-trace",
      created_at: createdSec,
      completed_at: createdSec + 4,
      elapsed_seconds: 4,
      result: "Verified lane geometry and curve anchors.",
      stop_reason: null,
      error: null,
      observedAtMs,
    },
    {
      task_id: "gallery-task-styles",
      session_key: "subagent:gallery-task-styles",
      parent_session_key: "websocket:gallery",
      title: "Verify diff styles",
      task_description: "Check unified diff token contrast in activity-shell.css",
      model_preset: "daily",
      state: status === "running"
        ? "running"
        : status === "stopped"
          ? "cancelled"
          : status === "error"
            ? "error"
            : "done",
      promoted: false,
      revision: status === "running" ? 1 : 2,
      origin_turn_id: "gallery-cluster-turn",
      origin_message_id: "gallery-cluster-trace",
      created_at: createdSec + 1,
      completed_at: status === "running" ? null : createdSec + 4,
      elapsed_seconds: status === "running" ? 2 : 3,
      result: status === "done" ? "Confirmed light and dark contrast tokens." : null,
      stop_reason: status === "stopped" ? "user_cancelled" : null,
      error: status === "error" ? errorText : null,
      observedAtMs,
    },
  ];
}

function ClusterPreview() {
  const { t } = useGalleryTranslation();
  const [status, setStatus] = useState<ClusterPreviewStatus>("done");
  const [expanded, setExpanded] = useState(true);
  const [openedFile, setOpenedFile] = useState("");
  const [startedAt] = useState(() => Date.now() - 8_000);
  const [observedAtMs] = useState(() => performance.now());
  const errorText = t("previews.cluster.error");

  const tasks = useMemo(
    () => buildClusterSubagentTasks(status, startedAt, observedAtMs, errorText),
    [errorText, observedAtMs, startedAt, status],
  );
  const subagentContext = useMemo<SubagentTasksContextValue>(() => ({
    sessionKey: "websocket:gallery",
    available: true,
    detailOpen: false,
    tasks,
    stoppingId: null,
    answeringId: null,
    promotingId: null,
    decisionCardOpen: false,
    focusedDecisionTaskId: null,
    decisionFocusSignal: 0,
    open: () => {},
    openAsChat: null,
    stop: async () => {
      setStatus("stopped");
    },
    answer: async () => false,
    observe: () => {},
    focusDecision: () => {},
    selectDecision: () => {},
    collapseDecision: () => {},
    register: () => {},
  }), [tasks]);

  const messages = useMemo<UIMessage[]>(() => {
    const events: ToolProgressEvent[] = [
      {
        call_id: "gallery-sub-rail",
        name: "subagent",
        arguments: {
          action: "create",
          label: "Audit graph rail",
          task: "Inspect bezier fork and merge coordinates in TrajectoryGraphRail.tsx",
        },
        phase: "end",
        result: "Subagent [Audit graph rail] started (id: gallery-task-rail, session_key: subagent:gallery-task-rail).",
      },
      {
        call_id: "gallery-sub-styles",
        name: "subagent",
        arguments: {
          action: "create",
          label: "Verify diff styles",
          task: "Check unified diff token contrast in activity-shell.css",
        },
        phase: "end",
        result: "Subagent [Verify diff styles] started (id: gallery-task-styles, session_key: subagent:gallery-task-styles).",
      },
      {
        call_id: "gallery-read-rail",
        name: "read_file",
        arguments: { path: "webui/src/components/thread/activity/TrajectoryGraphRail.tsx" },
        phase: "end",
      },
      {
        call_id: "gallery-read-css",
        name: "read_file",
        arguments: { path: "webui/src/components/thread/activity/activity-shell.css" },
        phase: "end",
      },
      {
        call_id: "gallery-grep",
        name: "grep",
        arguments: { pattern: "trajectoryRailWidth" },
        phase: "end",
      },
      {
        call_id: "gallery-merge-rail",
        name: "read_session",
        arguments: { session_key: "subagent:gallery-task-rail" },
        phase: "end",
        result: JSON.stringify({ task_state: "done" }),
      },
    ];

    if (status === "done") {
      events.push(
        {
          call_id: "gallery-merge-styles",
          name: "read_session",
          arguments: { session_key: "subagent:gallery-task-styles" },
          phase: "end",
          result: JSON.stringify({ task_state: "done" }),
        },
        {
          call_id: "gallery-exec",
          name: "exec",
          arguments: { command: "bun run typecheck" },
          phase: "end",
          result: "Exit code: 0\nElapsed: 1.4s\npackages/client-events: ok\npackages/client-core: ok\nwebui: 0 errors",
        },
      );
    } else if (status === "running") {
      events.push({
        call_id: "gallery-exec",
        name: "exec",
        arguments: { command: "bun run typecheck" },
        phase: "end",
        result: "Exit code: 0\nElapsed: 1.4s\nAll TypeScript projects compiled cleanly.",
      });
    } else if (status === "error") {
      events.push(
        {
          call_id: "gallery-merge-styles",
          name: "read_session",
          arguments: { session_key: "subagent:gallery-task-styles" },
          phase: "error",
          error: errorText,
        },
        {
          call_id: "gallery-exec",
          name: "exec",
          arguments: { command: "bun run typecheck" },
          phase: "error",
          error: errorText,
          result: "Exit code: 1\nElapsed: 1.8s\nTrajectoryGraphRail.tsx:11:10 - error TS2322: Type 'string' is not assignable to type 'number'.",
        },
      );
    }

    const traces = events
      .map((event) => formatToolCallTrace(event))
      .filter((line): line is string => Boolean(line));

    const fileEdits: UIFileEdit[] = status === "stopped"
      ? []
      : [{
          call_id: "gallery-edit-rail",
          tool: "edit_file",
          path: "webui/src/components/thread/activity/TrajectoryGraphRail.tsx",
          operation: "edit",
          status: status === "running" ? "editing" : status === "error" ? "error" : "done",
          added: status === "error" ? 0 : 4,
          deleted: status === "error" ? 0 : 1,
          approximate: status === "running",
          error: status === "error" ? errorText : undefined,
          diff: { format: "unified", text: CLUSTER_PREVIEW_DIFF },
        }];

    return [
      {
        id: "gallery-cluster-reasoning",
        role: "assistant",
        content: "",
        reasoning: "Plan parallel checks for the trajectory rail and diff styles, then verify types and commit the layout guard.",
        reasoningStreaming: false,
        isStreaming: false,
        turnId: "gallery-cluster-turn",
        createdAt: startedAt,
      },
      {
        id: "gallery-cluster-trace",
        role: "tool",
        kind: "trace",
        content: traces.at(-1) ?? "",
        traces,
        toolEvents: events,
        fileEdits,
        turnId: "gallery-cluster-turn",
        createdAt: startedAt + 1_200,
      },
    ];
  }, [errorText, startedAt, status]);

  return (
    <div className="space-y-4">
      <StatePicker
        label={t("previews.cluster.state")}
        value={status}
        options={["done", "running", "stopped", "error"]}
        onChange={setStatus}
      />
      <SubagentTasksContext.Provider value={subagentContext}>
        <AgentActivityCluster
          messages={messages}
          isTurnStreaming={status === "running"}
          outcome={status === "stopped" ? "stopped" : undefined}
          hasBodyBelow={false}
          startedAtMs={startedAt}
          turnLatencyMs={status === "stopped" ? 6_200 : status === "error" ? 8_500 : 12_400}
          expanded={expanded}
          onExpandedChange={setExpanded}
          onOpenFilePreview={setOpenedFile}
        />
      </SubagentTasksContext.Provider>
      {openedFile ? (
        <p role="status" className="text-xs text-muted-foreground">
          {t("controls.files.selected", { path: openedFile })}
        </p>
      ) : null}
    </div>
  );
}

function SearchActivityPreview() {
  const { t } = useGalleryTranslation();
  const [status, setStatus] = useState<"running" | "done" | "error">("done");
  const [target, setTarget] = useState<"web" | "x">("web");
  const turnActive = status === "running";
  const sources = status === "done" && target === "web"
    ? [{ title: "React · Passing props to a component", href: "https://react.dev/learn/passing-props-to-a-component", host: "react.dev", displayUrl: "react.dev/learn/passing-props-to-a-component" }]
    : [];
  return <><StatePicker label={t("previews.search.state")} value={status} options={["running", "done", "error"]} onChange={setStatus} />
    <StatePicker label={t("previews.search.source")} value={target} options={["web", "x"]} onChange={setTarget} />
    <WebSearchActionRow turnActive={turnActive} run={{ key: "gallery-search", query: "React component composition", target, status, sources }} />
    {sources.map((source) => <WebActivityRow key={source.href} {...source} animateEnter={turnActive} />)}</>;
}

function ResponseSourcesPreview() {
  const { t } = useGalleryTranslation();
  return <Sample label={t("previews.responseSources.hint")}>
    <FallbackResponseSources sources={[
      { preset: "日常", model: "gpt-4.1", provider: "openai", fallback: true },
      { preset: "推理", model: "claude-sonnet-4", provider: "anthropic", fallback: true },
    ]} />
  </Sample>;
}

const components = "webui/src/components/";
export const conversationExamples: ComponentExample[] = [
  { title: "previews.goal.title", files: ["thread/GoalIsland"], Preview: GoalPreview,
    description: "previews.goal.description", options: "previews.goal.options",
    code: '<GoalIsland goal={{ active: true, status: "active", ui_summary: summary, objective }} />' },
  { title: "previews.composer.title", files: ["thread/ThreadComposer", "thread/ComposerPalette"], Preview: ComposerPreview,
    description: "previews.composer.description", options: "previews.composer.options",
    code: '<ThreadComposer onSend={send} modelPresets={presets} onModelPresetChange={setPreset} slashCommands={commands} />' },
  { title: "previews.modelPreset.title", files: ["thread/ModelPresetBadge"], Preview: ModelPresetPreview,
    description: "previews.modelPreset.description", options: "previews.modelPreset.options",
    code: '<ModelPresetBadge label={preset} modelPreset={preset} modelPresets={presets} onPresetChange={setPreset} isHero={false} />' },
  { title: "previews.usage.title", files: ["thread/ComposerUsagePopover", "thread/ContextInspector", "thread/ContextGraphScene", "thread/ContextReplayButton"], Preview: UsagePreview,
    description: "previews.usage.description", options: "previews.usage.options",
    code: '<ComposerUsagePopover context={{ contextTokens: 18500, contextWindowTokens: 200000 }} rounds={rounds} showLabel />' },
  { title: "previews.workspace.title", files: ["thread/WorkspaceControls"], Preview: WorkspacePreview,
    description: "previews.workspace.description", options: "previews.workspace.options",
    code: '<WorkspaceAccessMenu scope={scope} onChange={setScope} />\n<WorkspaceProjectPicker scope={scope} defaultScope={defaultScope} controls={controls} onLoadProjects={loadProjects} onChange={setScope} />' },
  { title: "previews.navigator.title", files: ["thread/PromptNavigator"], Preview: NavigatorPreview,
    description: "previews.navigator.description", options: "previews.navigator.options",
    code: '<PromptNavigator messages={messages} onJumpToPrompt={jumpToPrompt} />' },
  { title: "previews.header.title", files: ["thread/ThreadHeader"], Preview: HeaderPreview,
    description: "previews.header.description", options: "previews.header.options",
    code: '<ThreadHeader title="Component examples" theme={theme} onToggleTheme={toggleTheme} onToggleSidebar={toggleSidebar} />' },
  { title: "previews.messages.title", files: ["thread/ThreadMessages", "thread/AssistantSelectionAction"], Preview: MessagesPreview,
    description: "previews.messages.description", options: "previews.messages.options",
    code: '<ThreadMessages messages={messages} onForkFromMessage={forkFromMessage} onQuoteSelection={quoteText} />' },
  { title: "previews.viewport.title", files: ["thread/ThreadViewport", "thread/PromptRail"], Preview: ViewportPreview,
    description: "previews.viewport.description", options: "previews.viewport.options",
    code: '<div className="flex h-96 flex-col"><ThreadViewport ref={viewport} messages={messages} isStreaming={false} /></div>' },
  { title: "previews.history.title", files: ["thread/ThreadHistoryStatus"], Preview: HistoryPreview,
    description: "previews.history.description", options: "previews.history.options",
    code: '<ThreadHistoryStatus loading={loading} error={error} onRetry={retry} />' },
  { title: "previews.recovery.title", files: ["thread/RecoveryNotice"], Preview: RecoveryPreview,
    description: "previews.recovery.description", options: "previews.recovery.options",
    code: '<ThreadToastViewport><RecoveryNotice state={recoveryState} onContinue={continueTask} onDismiss={dismissRecovery} /></ThreadToastViewport>' },
  { title: "previews.fallback.title", files: ["thread/ModelFallbackNotice"], Preview: FallbackPreview,
    description: "previews.fallback.description", options: "previews.fallback.options",
    code: '<ThreadToastViewport><ModelFallbackNotice model="gpt-4.1" onDismiss={dismiss} onOpenSettings={openModelSettings} /></ThreadToastViewport>' },
  { title: "previews.sandbox.title", files: ["thread/SandboxNotice"], Preview: SandboxPreview,
    description: "previews.sandbox.description", options: "previews.sandbox.options",
    code: '<ThreadToastViewport><SandboxNotice issue="missing" backend="bwrap" onDismiss={dismiss} onOpenSettings={openSandboxSettings} /></ThreadToastViewport>' },
  { title: "previews.compaction.title", files: ["thread/ContextCompactionNotice"], Preview: CompactionPreview,
    description: "previews.compaction.description", options: "previews.compaction.options",
    code: '<ContextCompactionNotice compaction={{ id: "compaction-1", phase: "succeeded", announce: true }} />' },
  { title: "previews.streamError.title", files: ["thread/StreamErrorNotice"], Preview: ErrorPreview,
    description: "previews.streamError.description", options: "previews.streamError.options",
    code: '<ThreadToastViewport><StreamErrorNotice error={{ kind: "message_too_big" }} onDismiss={dismiss} /></ThreadToastViewport>' },
  { title: "previews.cluster.title", files: [
      "thread/AgentActivityCluster",
      "thread/activity/TrajectoryTimeline",
      "thread/activity/TrajectoryGraphRail",
      "thread/activity/TrajectoryMiniGraph",
      "thread/activity/TrajectoryScrollRail",
      "thread/activity/ThinkingReasoningShell",
      "thread/activity/GenericToolRun",
    ], Preview: ClusterPreview,
    description: "previews.cluster.description", options: "previews.cluster.options",
    code: '<AgentActivityCluster messages={activityMessages} isTurnStreaming={running} outcome={stopped ? "stopped" : undefined} hasBodyBelow={false} turnLatencyMs={12400} expanded={expanded} onExpandedChange={setExpanded} />' },
  { title: "previews.search.title", files: ["thread/activity/WebSearchRun", "thread/activity/WebActivityRow"], Preview: SearchActivityPreview,
    description: "previews.search.description", options: "previews.search.options",
    code: '<WebSearchActionRow run={searchRun} turnActive={running} />\n<WebActivityRow title={source.title} href={source.href} host={source.host} displayUrl={source.displayUrl} />' },
  { title: "previews.responseSources.title", files: ["ResponseSourceBadge"], Preview: ResponseSourcesPreview,
    description: "previews.responseSources.description", options: "previews.responseSources.options",
    code: '<FallbackResponseSources sources={[{ provider: "openai", model: "gpt-4.1", preset: "Daily", fallback: true }]} />' },
].map((example) => ({ ...example, files: example.files.map((file) => `${components}${file}.tsx`) }));
