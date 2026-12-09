import { useState } from "react";
import { useTranslation } from "react-i18next";
import { LanguageSwitcher } from "@/components/LanguageSwitcher";
import { ThreadComposer } from "@/components/thread/ThreadComposer";
import { MessageBubble } from "@/components/MessageBubble";
import { ComposerDraftStore } from "@/lib/composer-draft";
import type { UIMessage } from "@/lib/types";
import { ToastProvider } from "@/components/ui/toast";

export function installMissingMicrophonePreview() {
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: async () => { throw new DOMException("No microphone", "NotFoundError"); } },
  });
}

export function ComposerActionFixture({ parameters }: { parameters: URLSearchParams }) {
  const { t } = useTranslation();
  const [running, setRunning] = useState(false);
  const [stopRequested, setStopRequested] = useState(false);
  const [message, setMessage] = useState<UIMessage>();
  const [draftStore] = useState(() => new ComposerDraftStore());
  const paths = parameters.has("paths");
  const simulateSetup = parameters.has("modelSetup");
  const [needsModel, setNeedsModel] = useState(simulateSetup);
  return <ToastProvider><main className="mx-auto w-full max-w-5xl px-4" style={{ paddingTop: "6rem" }}>
    {simulateSetup && <div className="mb-4 flex justify-end"><LanguageSwitcher className="w-auto" /></div>}
    {message && <MessageBubble message={message} />}
    <ThreadComposer
      variant={parameters.get("composerVariant") === "thread" ? "thread" : "hero"}
      placeholder={parameters.has("opening") ? t("thread.composer.placeholderOpening") : undefined}
      modelLabel={needsModel ? t("thread.composer.configureModel") : "Preview"}
      modelNeedsSetup={needsModel}
      onModelBadgeClick={needsModel ? () => setNeedsModel(false) : undefined}
      isStreaming={running}
      onTranscribeAudio={async () => "Voice draft"}
      draftKey={paths ? "browser-paths" : undefined} draftStore={draftStore} persistDraft={paths}
      onInspectAttachment={paths ? async (path) => ({
        path, name: "chart.png", kind: "image", mime: "image/png", size: 12, url: "/api/media/" + path.slice(2),
      }) : undefined}
      onSend={(content, attachments) => {
        if (paths || simulateSetup) setMessage({ id: "sent", role: "user", content, media: attachments?.map(a => a.preview), createdAt: 1 });
        setStopRequested(false); setRunning(true);
      }}
      onStop={() => setStopRequested(true)}
    />
    {!simulateSetup && <div className="mt-6 flex gap-4 text-sm">
      <output aria-label="Execution status">{stopRequested ? "Stop requested" : running ? "Working" : "Idle"}</output>
      <button onClick={() => { setRunning(false); setStopRequested(false); }}>Finish response</button>
      <button onClick={() => document.documentElement.classList.toggle("dark")}>Toggle theme</button>
    </div>}
  </main></ToastProvider>;
}
