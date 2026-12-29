import { useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Trans, useTranslation } from "react-i18next";

import { CapabilityMentionToken } from "@/components/CliAppMentionText";
import type { CapabilityMentionSegment } from "@/lib/composer-mention-text";
import { FileActions } from "@/components/FileActions";
import { InlineTokenHighlight, INLINE_TOKEN_HIGHLIGHT_COLOR } from "@/components/InlineTokenHighlight";
import { RenameDialog } from "@/components/RenameDialog";
import { SessionHandleLabel } from "@/components/SessionHandleLabel";
import { SlashCommandText } from "@/components/SlashCommandText";
import { StartupShell } from "@/components/StartupShell";
import type { StartupSurface } from "@/components/StartupSkeleton";
import "@/components/startup-skeleton.css";
import "@/components/startup-conversation.css";
import "@/components/startup-management.css";
import { UserMessageText } from "@/components/UserMessageText";
import * as NanobotIcons from "@/icons";
import { HostCompatibilityDialog } from "@/components/remote/HostCompatibilityDialog";
import { HostConnectionStatus } from "@/components/remote/HostConnectionStatus";
import type { HostConnectionState } from "@/components/remote/remote-context";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { PaneWorkbench, type WorkbenchPane } from "@/components/workbench/PaneWorkbench";
import type { HostCompatibility, RemoteProfile } from "@/lib/remote-instances";
import type { CliAppInfo, McpPresetInfo, SessionMention, WorkbenchLayout } from "@/lib/types";
import { cn } from "@/lib/utils";
import { Sample, StatePicker, type ComponentExample } from "./example";
import { useGalleryTranslation } from "./i18n";

const cliApp: CliAppInfo = {
  name: "nanobot", display_name: "Nanobot", category: "assistant", description: "Local assistant",
  requires: "Python", source: "local", entry_point: "nanobot", install_supported: true,
  installed: true, available: true, status: "installed", skill_installed: true,
  logo_url: "/brand/nanobot_icon_512.png", brand_color: "var(--inline-token-highlight)",
};
const mcpPreset: McpPresetInfo = {
  name: "files", display_name: "Workspace files", category: "files", description: "Workspace files",
  docs_url: "", transport: "stdio", requires: "", note: "", install_supported: true,
  installed: true, configured: true, available: true, status: "configured", required_fields: [],
  connection_summary: "Local files",
};
const sessionMention: SessionMention = {
  id: "gallery-session", name: "design", session_key: "webui:gallery-design", title: "组件设计",
};

function RenamePreview() {
  const { t } = useTranslation();
  const { t: g } = useGalleryTranslation();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("组件设计");
  return <div className="space-y-4">
    <p className="text-sm">{title}</p>
    <Button variant="outline" onClick={() => setOpen(true)}>{t("workbench.renameGroupTitle")}</Button>
    <RenameDialog open={open} title={title}
      dialogTitle={t("workbench.renameGroupTitle")}
      description={t("workbench.renameGroupDescription")}
      placeholder={t("workbench.renameGroupPlaceholder")}
      onCancel={() => setOpen(false)}
      onConfirm={(next) => { setTitle(next); setOpen(false); }} />
    <p role="status" className="text-xs text-muted-foreground">{g("previews.rename.hint")}</p>
  </div>;
}

function InlineTokensPreview() {
  const { t } = useGalleryTranslation();
  const [command, setCommand] = useState("/status");
  const [handle, setHandle] = useState("gallery-session");
  return <div className="space-y-5">
    <Sample label={t("previews.inlineTokens.command")}><Input aria-label={t("previews.inlineTokens.command")} value={command} onChange={(event) => setCommand(event.target.value)} />
      <p className="text-sm"><Trans t={t} i18nKey="previews.inlineTokens.run" components={{ command: <SlashCommandText command={command} /> }} /></p></Sample>
    <Sample label={t("previews.inlineTokens.handle")}><Input aria-label={t("previews.inlineTokens.handle")} value={handle} onChange={(event) => setHandle(event.target.value)} />
      <p className="text-sm"><Trans t={t} i18nKey="previews.inlineTokens.continue" components={{ session: <SessionHandleLabel id={handle}>@design</SessionHandleLabel> }} /></p></Sample>
    <Sample label={t("previews.inlineTokens.highlight")}><p className="text-sm"><Trans t={t} i18nKey="previews.inlineTokens.review" components={{ skill: <InlineTokenHighlight color={INLINE_TOKEN_HIGHLIGHT_COLOR} title={t("previews.inlineTokens.skill", { name: "review" })}>review</InlineTokenHighlight> }} /></p></Sample>
  </div>;
}

function SessionLinksPreview({ children }: { children: ReactNode }) {
  const { t } = useGalleryTranslation();
  const [selected, setSelected] = useState(false);
  return <div className="space-y-4" onClick={(event) => {
    if (!(event.target instanceof Element)) return;
    const link = event.target.closest<HTMLAnchorElement>('a[href^="#/chat/"]');
    if (!link) return;
    event.preventDefault();
    setSelected(true);
  }}>
    {children}
    <p role="status" className="text-xs text-muted-foreground">{selected ? t("previews.sessionLinks.selected", { name: sessionMention.title }) : t("previews.sessionLinks.hint")}</p>
  </div>;
}

function UserTextPreview() {
  const { t } = useGalleryTranslation();
  const [text, setText] = useState("用 $review 检查 @nanobot 的修改，参考 @design 和 @files。");
  return <SessionLinksPreview>
    <label className="grid gap-2 text-xs text-muted-foreground">{t("previews.userText.message")}
      <Textarea value={text} onChange={(event) => setText(event.target.value)} />
    </label>
    <p className="whitespace-pre-wrap text-sm leading-7"><UserMessageText text={text} cliApps={[cliApp]}
      mcpPresets={[mcpPreset]} sessionMentions={[sessionMention]} /></p>
  </SessionLinksPreview>;
}

function CapabilityTokensPreview() {
  const { t } = useGalleryTranslation();
  const [variant, setVariant] = useState<"message" | "composer">("message");
  const segments: Array<Exclude<CapabilityMentionSegment, { kind: "text" }>> = [
    { kind: "cli", text: "@nanobot", app: cliApp },
    { kind: "mcp", text: "@files", preset: mcpPreset },
    { kind: "session", text: "@design", mention: sessionMention },
  ];
  return <SessionLinksPreview>
    <StatePicker label={t("previews.capabilityTokens.position")} value={variant} options={["message", "composer"]} onChange={setVariant} />
    <div className="flex flex-wrap gap-6 text-sm leading-7">{segments.map((segment) =>
      <CapabilityMentionToken key={segment.kind} segment={segment} variant={variant} />)}</div>
  </SessionLinksPreview>;
}

function ProductIconsPreview() {
  const { t } = useGalleryTranslation();
  const [size, setSize] = useState<"16" | "20" | "24">("16");
  const [selected, setSelected] = useState("ConversationIcon");
  const entries = Object.entries(NanobotIcons).filter(
    (entry): entry is [string, NanobotIcons.IconComponent] => typeof entry[1] === "object" && entry[1] !== null,
  );
  return <>
    <StatePicker label={t("previews.productIcons.size")} value={size} options={["16", "20", "24"]} onChange={setSize} />
    <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 lg:grid-cols-6">{entries.map(([name, Icon]) =>
      <button key={name} type="button" aria-pressed={selected === name} onClick={() => setSelected(name)}
        className={cn("icon-action relative flex min-w-0 flex-col items-center gap-2 rounded-control p-3 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring", selected === name && "text-foreground")}>
        <Icon size={Number(size)} /><span className="max-w-full break-all text-center text-[10px] leading-4">{name.replace(/Icon$/, "")}</span>
      </button>)}</div>
    <p role="status" className="mt-4 text-xs text-muted-foreground">{t("previews.productIcons.selected", { name: selected })}</p>
  </>;
}

const startupSurfaces: readonly StartupSurface[] = [
  "overview",
  "chat",
  "settings",
  "apps",
  "channels",
  "automations",
  "remote",
];

function StartupPreview() {
  const { t } = useGalleryTranslation();
  const [surface, setSurface] = useState<StartupSurface>("overview");
  return <div className="space-y-4">
    <StatePicker label={t("previews.viewport.state")} value={surface} options={startupSurfaces} onChange={setSurface} />
    <div className="gallery-startup-preview h-96 overflow-hidden rounded-panel border">
      <StartupShell embedded surface={surface} existingChat={surface === "chat"} />
    </div>
  </div>;
}

function FileActionsPreview() {
  const { t } = useGalleryTranslation();
  const [scope, setScope] = useState<"workspace" | "outside" | "unresolved">("workspace");
  const path = "src/app.tsx";
  return <>
    <StatePicker label={t("previews.fileActions.scope")} value={scope} options={["workspace", "outside", "unresolved"]} onChange={setScope} />
    <FileActions path={path} metadata={scope === "unresolved" ? undefined : {
      path: scope === "workspace" ? "D:/workspace/nanobot/src/app.tsx" : "D:/documents/report.tsx",
      relative_path: scope === "workspace" ? path : null,
    }}><Button variant="outline">{path}</Button></FileActions>
    <p className="mt-4 text-xs text-muted-foreground">{t("previews.fileActions.hint")}</p>
  </>;
}

const initialPanes: WorkbenchPane[] = [
  { key: "pane-1", title: "组件设计", handle: { id: "gallery-pane-1", name: "design" } },
  { key: "pane-2", title: "实现", handle: { id: "gallery-pane-2", name: "build" } },
  { key: "pane-3", title: "验证", handle: { id: "gallery-pane-3", name: "verify" } },
];

function WorkbenchPreview() {
  const { t } = useGalleryTranslation();
  const [panes, setPanes] = useState(initialPanes);
  const [detached, setDetached] = useState<WorkbenchPane[]>([
    { key: "pane-review", title: "代码评审", handle: { id: "gallery-pane-review", name: "review" } },
  ]);
  const [active, setActive] = useState("pane-1");
  const [layout, setLayout] = useState<WorkbenchLayout>("columns");
  const [ratios, setRatios] = useState<number[]>([]);
  return <>
    <StatePicker label={t("previews.workbench.layout")} value={layout} options={["columns", "rows", "grid", "bsp", "main-stack"]}
      onChange={(next) => { setLayout(next); setRatios([]); }} />
    <div className="h-[28rem] overflow-hidden rounded-panel border">
      <PaneWorkbench panes={panes} activePaneKey={active} layout={layout} showLayoutControl
        addPaneDisabled={panes.length >= 4} addPaneDisabledLabel={t("previews.workbench.limit")}
        attachableTopics={detached.map((pane) => ({ key: pane.key, title: pane.title, handle: pane.handle }))}
        onActivatePane={setActive} onLayoutChange={(next) => { setLayout(next); setRatios([]); }}
        onAddPane={() => {
          const index = panes.length + detached.length + 1;
          const next: WorkbenchPane = { key: `pane-${index}`, title: "补充笔记", handle: { id: `gallery-pane-${index}`, name: `notes-${index}` } };
          setPanes([...panes, next]); setActive(next.key);
        }}
        onAttachPane={(key) => {
          const topic = detached.find((pane) => pane.key === key);
          if (!topic || panes.length >= 4) return;
          setDetached((current) => current.filter((pane) => pane.key !== key));
          setPanes((current) => [...current, topic]);
          setActive(topic.key);
          setRatios([]);
        }}
        onDetachPane={panes.length > 1 ? (key) => {
          const target = panes.find((pane) => pane.key === key);
          const remaining = panes.filter((pane) => pane.key !== key);
          if (!target || !remaining.length) return;
          setPanes(remaining);
          setDetached((current) => [...current, target]);
          if (active === key) setActive(remaining[0].key);
          setRatios([]);
        } : undefined}
        onPaneOrderChange={(keys) => setPanes(keys.flatMap((key) => panes.filter((pane) => pane.key === key)))}
        splitRatios={ratios} onSplitRatiosChange={setRatios}
        renderPane={(pane, context) => {
          const header = <div className="pointer-events-auto flex h-10 items-center justify-between gap-2 px-3 text-xs">
            <span className="flex items-center gap-2">
              {pane.handle ? <SessionHandleLabel id={pane.handle.id}>@{pane.handle.name}</SessionHandleLabel> : null}
              <span>{pane.title}</span>
            </span>
            {context.headerActions}
          </div>;
          const composerTarget = context.active && context.composerPortalTarget && context.composerTargetControl
            ? createPortal(
                <div className="flex items-center justify-between rounded-2xl border bg-background/90 px-3 py-1.5 shadow-sm backdrop-blur-sm">
                  {context.composerTargetControl}
                </div>,
                context.composerPortalTarget,
              )
            : null;
          return <div className="flex min-w-0 flex-1 flex-col gap-3 p-3 pb-8">
            {context.active && context.headerPortalTarget ? createPortal(header, context.headerPortalTarget) : context.active ? header : <p className="flex h-10 items-center gap-2 text-xs text-muted-foreground">
              {pane.handle ? <SessionHandleLabel id={pane.handle.id}>@{pane.handle.name}</SessionHandleLabel> : null}
              <span>{pane.title}</span>
            </p>}
            {composerTarget}
            <label className="grid gap-2 text-xs text-muted-foreground">{t("previews.workbench.notes", { title: pane.title })}
              <Textarea defaultValue={`在${pane.title}窗格中编辑笔记。`} /></label>
            <p className="text-xs text-muted-foreground">{t(context.active ? "previews.workbench.active" : "previews.workbench.activate")}</p>
          </div>;
        }} />
    </div>
    <p role="status" className="mt-4 text-xs text-muted-foreground">{t("previews.workbench.hint", { title: panes.find((pane) => pane.key === active)?.title })}</p>
  </>;
}

function ConnectionPreview() {
  const { t } = useGalleryTranslation();
  const [state, setState] = useState<HostConnectionState>("open");
  return <>
    <StatePicker label={t("previews.hostConnection.state")} value={state} options={["open", "closed", "connecting", "error"]} onChange={setState} />
    <div className="flex flex-wrap gap-8"><Sample label={t("previews.hostConnection.withText")}><HostConnectionStatus state={state} /></Sample>
      <Sample label={t("previews.hostConnection.compact")}><HostConnectionStatus state={state} compact /></Sample></div>
  </>;
}

function CompatibilityPreview() {
  const { t } = useGalleryTranslation();
  const [status, setStatus] = useState<HostCompatibility["status"] | "unchecked">("compatible");
  const [open, setOpen] = useState(false);
  const profile: RemoteProfile = {
    id: "gallery-host", name: "开发主机", host: "dev.example", port: 22, ssh_config: "", identity_file: "",
    config_path: "~/.nanobot/config.json", runtime_user: "developer", connected: false,
    compatibility: status === "unchecked" ? undefined : {
      status, client_version: "0.3.0", host_version: status === "update_host" ? "0.2.0" : status === "update_client" ? "0.4.0" : "0.3.0",
    },
  };
  return <>
    <StatePicker label={t("previews.compatibility.state")} value={status} options={["compatible", "update_host", "update_client", "unknown", "unchecked"]} onChange={setStatus} />
    <Button variant="outline" onClick={() => setOpen(true)}>{t("previews.compatibility.open")}</Button>
    <HostCompatibilityDialog profile={open ? profile : undefined} clientVersion="0.3.0" onClose={() => setOpen(false)} />
  </>;
}

const components = "webui/src/components/";
export const shellExamples: ComponentExample[] = [
  { title: "previews.rename.title", files: ["RenameDialog"], Preview: RenamePreview,
    description: "previews.rename.description", options: "previews.rename.options",
    code: '<RenameDialog open={open} title={title} dialogTitle="Rename split group" description="Give this split group a name." placeholder="Split group name" onCancel={close} onConfirm={rename} />' },
  { title: "previews.inlineTokens.title", files: ["SlashCommandText", "InlineTokenHighlight", "SessionHandleLabel"], Preview: InlineTokensPreview,
    description: "previews.inlineTokens.description", options: "previews.inlineTokens.options",
    code: '<SlashCommandText command="/status" />\n<SessionHandleLabel id={session.id}>@design</SessionHandleLabel>\n<InlineTokenHighlight color="var(--inline-token-highlight)">review</InlineTokenHighlight>' },
  { title: "previews.userText.title", files: ["UserMessageText", "SkillReferenceText"], Preview: UserTextPreview,
    description: "previews.userText.description", options: "previews.userText.options",
    code: '<UserMessageText text={text} cliApps={apps} mcpPresets={presets} sessionMentions={sessions} />' },
  { title: "previews.capabilityTokens.title", files: ["CliAppMentionText"], Preview: CapabilityTokensPreview,
    description: "previews.capabilityTokens.description", options: "previews.capabilityTokens.options",
    code: '<CapabilityMentionToken segment={{ kind: "cli", text: "@nanobot", app }} variant="message" />' },
  { title: "previews.productIcons.title", files: ["../icons/index"], Preview: ProductIconsPreview,
    description: "previews.productIcons.description", options: "previews.productIcons.options",
    code: '<ConversationIcon className="h-4 w-4" />\n<SettingsIcon className="h-4 w-4 text-muted-foreground" />' },
  { title: "previews.startup.title", files: ["StartupShell", "StartupSkeleton", "StartupConversation", "StartupManagement"], Preview: StartupPreview,
    description: "previews.startup.description", options: "previews.startup.options",
    code: '<StartupShell embedded surface={surface} existingChat={surface === "chat"} />' },
  { title: "previews.fileActions.title", files: ["FileActions"], Preview: FileActionsPreview,
    description: "previews.fileActions.description", options: "previews.fileActions.options",
    code: '<FileActions path="src/app.tsx" metadata={{ path: "D:/workspace/src/app.tsx", relative_path: "src/app.tsx" }}><Button>app.tsx</Button></FileActions>' },
  { title: "previews.workbench.title", files: ["workbench/PaneWorkbench"], Preview: WorkbenchPreview,
    description: "previews.workbench.description", options: "previews.workbench.options",
    code: '<PaneWorkbench panes={panes} activePaneKey={active} layout={layout} showLayoutControl onActivatePane={setActive} onAddPane={addPane} onLayoutChange={setLayout} onPaneOrderChange={reorder} renderPane={renderPane} />' },
  { title: "previews.hostConnection.title", files: ["remote/HostConnectionStatus"], Preview: ConnectionPreview,
    description: "previews.hostConnection.description", options: "previews.hostConnection.options",
    code: '<HostConnectionStatus state="connecting" />\n<HostConnectionStatus state="open" compact />' },
  { title: "previews.compatibility.title", files: ["remote/HostCompatibilityDialog"], Preview: CompatibilityPreview,
    description: "previews.compatibility.description", options: "previews.compatibility.options",
    code: '<HostCompatibilityDialog profile={selectedProfile} clientVersion="0.3.0" onClose={close} />' },
].map((example) => ({
  ...example,
  files: example.files.map((file) =>
    file.startsWith("../") ? `webui/src/${file.slice(3)}.tsx` : `${components}${file}.tsx`,
  ),
}));
