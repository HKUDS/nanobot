import { useState } from "react";

import { AutomationDeletionProvider } from "@/components/AutomationDeletion";
import { ToastProvider } from "@/components/ui/toast";
import { FilePreviewPanelView, type FilePreviewPanelState } from "@/components/FilePreviewPanelView";
import { SessionInfoPopoverView } from "@/components/thread/SessionInfoPopoverView";
import type { AutomationUpdatePayload, SessionAutomationJob } from "@/lib/types";
import { StatePicker, type ComponentExample } from "./example";
import { useGalleryTranslation } from "./i18n";

function FilePreview() {
  const { t } = useGalleryTranslation();
  const [mode, setMode] = useState<"markdown" | "text" | "image" | "truncated" | "loading" | "error" | "route_missing">("markdown");
  const [imageOpen, setImageOpen] = useState(false);
  const path = mode === "image" ? "nanobot.png" : mode === "markdown" || mode === "truncated" ? "REPORT.md" : "greeting.ts";
  const state: FilePreviewPanelState = mode === "loading" ? { status: "loading" }
    : mode === "error" || mode === "route_missing" ? { status: "error", routeMissing: mode === "route_missing" }
      : { status: "ready", payload: mode === "image"
        ? { kind: "image", path, display_path: path, project_path: "/workspace", size: 24_576, mime_type: "image/png", data_url: "/brand/nanobot_icon_512.png" }
        : { path, display_path: path, project_path: "/workspace", size: 128, language: path.endsWith(".md") ? "markdown" : "typescript", truncated: mode === "truncated",
          content: path.endsWith(".md")
            ? '# Skills 迁移报告\n\n已完成迁移，**原文件保持不变**。\n\n## 验证结果\n\n| 项目 | 结果 |\n| --- | --- |\n| 文件数量 | 1,199 个 |\n| 校验 | SHA-256 一致 |\n\n- [x] 保留原目录\n- [x] 检查引用\n\n## 下一步\n\n打开技能目录，确认所需服务已连接。\n\n```sh\nls skills/\n```\n\n![示意图](https://example.com/chart.png)\n'
            : 'export const greeting = "Hello, Nanobot";\n\nexport function greet(name: string) {\n  return `${greeting}, ${name}`;\n}\n' } };
  return <div className="space-y-4">
    <StatePicker label={t("previews.filePreview.state")} value={mode} options={["markdown", "text", "image", "truncated", "loading", "error", "route_missing"]}
      onChange={(next) => { setMode(next); setImageOpen(false); }} />
    <div className="flex h-[32rem] flex-col overflow-hidden rounded-control border">
      <FilePreviewPanelView key={path} path={path} state={state} imageOpen={imageOpen} onImageOpenChange={setImageOpen}
        onImageError={() => { setMode("error"); setImageOpen(false); }} />
    </div>
  </div>;
}

function exampleJobs(now: number): SessionAutomationJob[] {
  return [
    { id: "gallery-daily-summary", name: "项目摘要", enabled: true, schedule: { kind: "every", every_ms: 3_600_000 },
      payload: { message: "整理当前项目的进展、风险和下一步。" }, state: { next_run_at_ms: now + 3_600_000 },
      origin: { channel: "websocket", chat_id: "gallery", session_key: "websocket:gallery" } },
    { id: "gallery-reminder", name: "代码检查", enabled: false, schedule: { kind: "cron", expr: "0 9 * * 1", tz: "Asia/Shanghai" },
      payload: { message: "检查本周变更并整理待办。" }, state: { last_status: "error", last_error: "previews.session.providerError" } },
    { id: "gallery-local-trigger", name: "发布检查", enabled: true, kind: "local_trigger", schedule: { kind: "local" },
      payload: { kind: "local_trigger", message: "检查发布结果。", command: 'nanobot trigger gallery-local-trigger "检查发布结果"' }, state: {} },
  ];
}

function SessionPreview() {
  const { t } = useGalleryTranslation();
  const [now] = useState(Date.now);
  const [mode, setMode] = useState<"ready" | "loading" | "error" | "empty" | "action_error">("ready");
  const [jobs, setJobs] = useState(() => exampleJobs(now));
  const [action, setAction] = useState<{ key: string; name?: string } | null>(null);
  const displayJobs = (items: SessionAutomationJob[]) => items.map((job) => ({ ...job,
    state: { ...job.state, last_error: job.state.last_error ? t(job.state.last_error) : undefined },
  }));
  const saveJob = (job: SessionAutomationJob, values: AutomationUpdatePayload) => {
    if (mode === "action_error") return Promise.reject(new Error(t("previews.session.saveError")));
    const next = jobs.map((item) => item.id !== job.id ? item : { ...item,
      name: values.name ?? item.name, schedule: values.schedule ?? item.schedule,
      payload: { ...item.payload, message: values.message ?? item.payload.message },
    });
    setJobs(next); setAction({ key: "previews.session.saved" }); return Promise.resolve(displayJobs(next));
  };
  return <div className="space-y-4" onClick={(event) => {
    const link = event.target instanceof Element ? event.target.closest('a[href^="#/chat/"]') : null;
    if (link) { event.preventDefault(); setAction({ key: "previews.session.openedChat" }); }
  }}>
    <StatePicker label={t("previews.session.state")} value={mode} options={["ready", "loading", "error", "empty", "action_error"]}
      onChange={(next) => { setMode(next); setJobs(exampleJobs(now)); setAction(null); }} />
    <ToastProvider><AutomationDeletionProvider><SessionInfoPopoverView jobs={mode === "ready" || mode === "action_error" ? displayJobs(jobs) : []} loading={mode === "loading"} loadFailed={mode === "error"} now={now}
      onOpenCalendar={() => setAction({ key: "previews.session.openedCalendar" })}
      onAction={(operation, job) => {
        if (mode === "action_error") return Promise.reject(new Error(t("previews.session.actionError")));
        const next = operation === "delete" ? jobs.filter((item) => item.id !== job.id) : jobs.map((item) => item.id !== job.id ? item
          : operation === "run" ? { ...item, state: { ...item.state, pending: true } }
            : { ...item, enabled: operation === "enable" });
        setJobs(next); setAction({ key: `previews.session.${operation}`, name: job.name }); return Promise.resolve(displayJobs(next));
      }} onEdit={saveJob} /></AutomationDeletionProvider></ToastProvider>
    <p role="status" className="text-sm text-muted-foreground">{action ? t(action.key, { name: action.name }) : t("previews.session.hint")}</p>
  </div>;
}

export const contentExamples: ComponentExample[] = [
  { title: "previews.filePreview.title", files: ["webui/src/components/FilePreviewPanelView.tsx"], Preview: FilePreview,
    description: "previews.filePreview.description", options: "previews.filePreview.options",
    code: '<FilePreviewPanelView path={path} state={previewState} imageOpen={imageOpen} onImageOpenChange={setImageOpen} onImageError={reportImageError} />' },
  { title: "previews.session.title", files: ["webui/src/components/thread/SessionInfoPopoverView.tsx"], Preview: SessionPreview,
    description: "previews.session.description", options: "previews.session.options",
    code: '<SessionInfoPopoverView jobs={jobs} loading={loading} loadFailed={failed} now={now} onAction={act} onEdit={edit} onOpenCalendar={openCalendar} />' },
];
