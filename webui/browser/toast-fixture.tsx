import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { LocalToastViewport, PersistentToast, ThreadToastViewport, ToastProvider, useToast } from "@/components/ui/toast";

function ToastActions({ stack, longTitle, modal }: { stack: boolean; longTitle: boolean; modal: boolean }) {
  const { t } = useTranslation();
  const show = useToast();
  const [result, setResult] = useState<"undone" | "committed" | null>(null);

  const play = () => {
    setResult(null);
    show?.({
      message: t("toast.pendingDeleteSingle"),
      detail: longTitle ? "Research notes: cross-platform layout and keyboard accessibility verification" : "Research notes",
      tone: "pending",
      action: { label: t("toast.undo"), run: () => setResult("undone") },
      onExpire: () => setResult("committed"),
    });
    if (stack) show?.({ message: t("fileActions.copied"), tone: "success" });
  };

  return <main className="mx-auto max-w-3xl space-y-4 px-4" style={{ paddingTop: "8rem" }}>
    <h1>Toast fixtures</h1>
    <div className="flex flex-wrap gap-3">
      <Button variant="outline" onClick={play}>Play timing</Button>
      {modal && <>
        <span aria-live="polite" className="sr-only" />
        <Sheet>
          <SheetTrigger asChild><Button variant="outline">Open sheet</Button></SheetTrigger>
          <SheetContent>
            <SheetTitle>Navigation sheet</SheetTitle>
            <SheetDescription>Toast actions stay above this sheet while keyboard focus is trapped.</SheetDescription>
          </SheetContent>
        </Sheet>
      </>}
    </div>
    {result === "undone" && <p>Undo applied</p>}
    {result === "committed" && <p>Simulated delete committed</p>}
  </main>;
}

function ArchivePreview() {
  const { t } = useTranslation();
  const show = useToast();
  useEffect(() => {
    show?.({
      message: t("toast.archivedSingle"),
      detail: "查找 Shell 完整命令",
      tone: "success",
      persistent: true,
      dedupeKey: "archive-preview",
      action: { label: t("toast.undo"), run: () => {} },
    });
  }, [show, t]);
  return null;
}

function LayeringPreview() {
  const show = useToast();
  const [open, setOpen] = useState(false);
  return <div className="relative flex h-screen flex-col">
    <header className="relative z-30 -mb-12 flex h-12 items-center justify-center"><div data-testid="topbar-blocker" className="h-9 w-80 rounded-full bg-popover" /></header>
    <div className="workbench-body relative z-0 flex flex-1">
      {(["left", "right"] as const).map((pane) => <section key={pane} data-testid={`pane-${pane}`} className="relative flex-1 pt-16">
        <ThreadToastViewport><PersistentToast tone="error" message={`Notice ${pane}`} /></ThreadToastViewport>
      </section>)}
    </div>
    <DropdownMenu><DropdownMenuTrigger asChild><Button>Open menu</Button></DropdownMenuTrigger><DropdownMenuContent><DropdownMenuItem>Pin</DropdownMenuItem></DropdownMenuContent></DropdownMenu>
    <Button onClick={() => setOpen(true)}>Open dialog</Button>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-w-md overflow-hidden"><DialogTitle>MCP</DialogTitle><DialogDescription>Config</DialogDescription>
        <LocalToastViewport surface="catalog"><PersistentToast tone="success" message="Dialog catalog toast" /></LocalToastViewport>
        <Button onClick={() => show?.({ tone: "error", message: "Global error", action: { label: "Retry", run: () => {} } })}>Notify global</Button>
      </DialogContent>
    </Dialog>
  </div>;
}

export function ToastFixture({ parameters }: { parameters: URLSearchParams }) {
  document.documentElement.classList.toggle("dark", parameters.has("dark"));
  const scene = parameters.get("scene");
  return <ToastProvider>
    {scene === "archive" ? <ArchivePreview /> : scene === "layering" ? <LayeringPreview />
      : <ToastActions stack={scene === "stack"} longTitle={parameters.has("long-title")} modal={parameters.has("modal")} />}
  </ToastProvider>;
}
