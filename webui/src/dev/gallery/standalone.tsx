import { useState } from "react";
import { useTranslation } from "react-i18next";

import { ConnectionBadge } from "@/components/ConnectionBadge";
import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import { HostSwitcherSheetView, HostSwitcherView } from "@/components/remote/HostSwitcherView";
import type { HostPicker } from "@/components/remote/host-navigation";
import { ChannelHelpMenu } from "@/components/settings/channels/ChannelHelpMenu";
import { Button } from "@/components/ui/button";
import { LinearAvatar } from "../../../../nanobot/channels/linear/webui/LinearAvatar";
import { LinearSecretField } from "../../../../nanobot/channels/linear/webui/LinearSecretField";
import { WebSocketIcon } from "../../../../nanobot/channels/websocket/webui/WebSocketIcon";
import type { ConnectionStatus } from "@/lib/types";
import { channelFeatures } from "./channel-fixtures";
import { Sample, StatePicker, type ComponentExample } from "./example";
import { useGalleryTranslation } from "./i18n";

function ConnectionPreview() {
  const { t } = useGalleryTranslation();
  const [status, setStatus] = useState<ConnectionStatus>("open");
  return <><StatePicker label={t("previews.connectionBadge.state")} value={status} options={["idle", "connecting", "open", "reconnecting", "closed", "error"]} onChange={setStatus} />
    <div className="flex items-center gap-3"><ConnectionBadge status={status} /><span className="text-sm">{t(`previews.connectionBadge.${status}`)}</span></div></>;
}

function HostPickerPreview() {
  const { t } = useTranslation();
  const { t: g } = useGalleryTranslation();
  const [mode, setMode] = useState<"ready" | "pending" | "reconnecting" | "offline" | "searchable" | "collapsed">("ready");
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [action, setAction] = useState("");
  const baseProfiles: HostPicker["profiles"] = [
    { id: "gallery-development", name: "开发主机", host: "developer@dev.example", state: "open" },
    { id: "gallery-build", name: "构建主机", host: "builder@build.example", state: "closed" },
  ];
  const profiles: HostPicker["profiles"] = mode === "searchable" ? [
    ...baseProfiles,
    { id: "gallery-staging", name: "预发布主机", host: "deploy@staging.example", state: "open" },
    { id: "gallery-gpu", name: "推理节点", host: "ml@gpu.example", state: "connecting" },
    { id: "gallery-sandbox", name: "沙盒节点", host: "runner@sandbox.example", state: "open" },
    { id: "gallery-archive", name: "归档主机", host: "ops@archive.example", state: "error" },
  ] : baseProfiles;
  const selected = profiles.find((profile) => profile.id === currentId);
  const picker: HostPicker = {
    kind: "shell", name: selected?.name ?? t("remote.local"), hostname: selected?.host ?? "gallery", localName: "gallery",
    currentId, profiles, recentIds: ["gallery-development"], pending: mode === "pending" ? { id: profiles[0].id, name: profiles[0].name } : null,
    error: mode === "offline" ? g("previews.hostPicker.offline") : "", offline: mode === "offline",
    select: (id) => { setCurrentId(id); if (mode === "pending" || mode === "offline") setMode("ready"); }, manage: () => setAction("previews.hostPicker.manage"),
    cancel: () => { setMode("ready"); setAction("previews.hostPicker.cancelled"); }, clearError: () => setMode("ready"), restoreFocus: () => {},
  };
  return <>
    <StatePicker label={g("previews.hostPicker.state")} value={mode} options={["ready", "pending", "reconnecting", "offline", "searchable", "collapsed"]} onChange={setMode} />
    <div className="flex flex-wrap items-center gap-3">
      <div className="max-w-sm rounded-panel bg-sidebar p-4">
        <HostSwitcherView key={mode === "searchable" ? "searchable" : "standard"} picker={picker} status={mode === "reconnecting" ? "reconnecting" : "open"} collapsed={mode === "collapsed"} />
      </div>
      <Button variant="outline" size="sm" onClick={() => setSheetOpen(true)}>{t("remote.switchHost")}</Button>
    </div>
    <HostSwitcherSheetView picker={picker} open={sheetOpen} onOpenChange={setSheetOpen} />
    <p role="status" className="mt-4 text-sm text-muted-foreground">{action ? g(action) : g("previews.hostPicker.selected", { name: picker.name })}</p>
  </>;
}

function ChannelMarksPreview() {
  const { t } = useGalleryTranslation();
  const [name, setName] = useState<"Nanobot" | "研发">("Nanobot");
  return <><StatePicker label={t("previews.channelMarks.name")} value={name} options={["Nanobot", "研发"]} onChange={setName} />
    <div className="flex items-start gap-8"><Sample label={t("previews.channelMarks.member")}><LinearAvatar name={name} /></Sample>
      <Sample label={t("previews.channelMarks.workspace")}><LinearAvatar name={name} workspace /></Sample><Sample label="WebSocket"><WebSocketIcon /></Sample></div></>;
}

function SecretPreview() {
  const { t } = useTranslation();
  const { t: g } = useGalleryTranslation();
  const [mode, setMode] = useState<"new" | "saved" | "disabled" | "error">("new");
  const [value, setValue] = useState("");
  const [editing, setEditing] = useState(false);
  const [failed, setFailed] = useState(false);
  const selectMode = (next: typeof mode) => {
    setMode(next);
    setValue("");
    setEditing(false);
    setFailed(false);
  };
  return <><StatePicker label={g("previews.secret.state")} value={mode} options={["new", "saved", "disabled", "error"]}
    onChange={selectMode} />
    <LinearSecretField field={{ key: "api_key", label: t("settings.byok.apiKey"), secret: true }}
      configured={mode === "saved"} disabled={mode === "disabled"} value={value} editing={editing}
      onChange={(_, next) => { setValue(next); setFailed(false); }} onEditingChange={(_, next) => setEditing(next)}
      error={failed ? g("previews.secret.error") : undefined} />
    <Button type="button" size="sm" className="mt-3" disabled={!value.trim() || mode === "disabled"}
      onClick={() => mode === "error" ? setFailed(true) : selectMode("saved")}>
      {t("settings.actions.save")}
    </Button>
    <p className="mt-4 text-xs text-muted-foreground">{g("previews.secret.hint")}</p></>;
}

function ChannelHelpPreview() {
  return <ChannelHelpMenu feature={channelFeatures.linear} />;
}

const components = "webui/src/components/";
export const standaloneExamples: ComponentExample[] = [
  { title: "previews.connectionBadge.title", files: [`${components}ConnectionBadge.tsx`], Preview: ConnectionPreview,
    description: "previews.connectionBadge.description", options: "previews.connectionBadge.options",
    code: '<ConnectionBadge status={status} />' },
  { title: "previews.hostPicker.title", files: [`${components}remote/HostSwitcherView.tsx`], Preview: HostPickerPreview,
    description: "previews.hostPicker.description", options: "previews.hostPicker.options",
    code: '<HostSwitcherView picker={picker} status="open" collapsed={false} />' },
  { title: "previews.language.title", files: [`${components}LanguageSwitcher.tsx`], Preview: LanguageSwitcher,
    description: "previews.language.description", options: "previews.language.options",
    code: '<LanguageSwitcher />' },
  { title: "previews.channelMarks.title", files: ["nanobot/channels/linear/webui/LinearAvatar.tsx", "nanobot/channels/websocket/webui/WebSocketIcon.tsx"], Preview: ChannelMarksPreview,
    description: "previews.channelMarks.description", options: "previews.channelMarks.options",
    code: '<LinearAvatar name="Nanobot" />\n<LinearAvatar name="Nanobot" workspace />\n<WebSocketIcon />' },
  { title: "previews.secret.title", files: ["nanobot/channels/linear/webui/LinearSecretField.tsx"], Preview: SecretPreview,
    description: "previews.secret.description", options: "previews.secret.options",
    code: '<LinearSecretField field={field} configured={configured} disabled={false} value={value} editing={editing} onChange={onChange} onEditingChange={onEditingChange} />' },
  { title: "previews.channelHelp.title", files: ["nanobot/channels/linear/webui/LinearHelpContent.tsx"], Preview: ChannelHelpPreview,
    description: "previews.channelHelp.description", options: "previews.channelHelp.options",
    code: '<ChannelHelpMenu feature={channelFeatures.linear} />' },
];
