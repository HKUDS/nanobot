import { CircleAlert, X } from "@/icons";
import { useLayoutEffect, useRef, useState } from "react";
import { useNarrowGoalViewport } from "./useNarrowGoalViewport";
import { useTranslation } from "react-i18next";

import { MarkdownText, preloadMarkdownText } from "@/components/MarkdownText";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle, compactAlert,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { LoadingRing } from "@/components/ui/loading-ring";
import { BlurMorph } from "@/components/ui/motion-primitives";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useToastAttempt } from "@/hooks/useToastAttempt";
import { useOverlayEscapeFocus } from "@/hooks/useOverlayEscapeFocus";
import type { GoalStateWsPayload } from "@/lib/types";

import "./goal-island.css";

export function GoalIsland({ goal, cancelDisabled, onCancel, placement = "header" }: {
  goal: GoalStateWsPayload;
  cancelDisabled: boolean;
  onCancel: () => Promise<void>;
  placement?: "header" | "footer";
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [animateEnter] = useState(() => (
    typeof document === "undefined" || !document.documentElement.hasAttribute("data-session-transition")
  ));
  const beginCancel = useToastAttempt(goal);
  const [scrollBody, setScrollBody] = useState<HTMLDivElement | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const escapeFocus = useOverlayEscapeFocus();
  const narrow = useNarrowGoalViewport();
  const syncGeometry = (panel: HTMLDivElement) => {
    const triggerRect = triggerRef.current?.getBoundingClientRect();
    const panelRect = panel.getBoundingClientRect();
    if (triggerRect && panelRect.width > 0 && panelRect.height > 0) {
      panel.style.setProperty("--goal-trigger-x", String(triggerRect.width / panelRect.width));
      panel.style.setProperty("--goal-trigger-y", String(triggerRect.height / panelRect.height));
    }
  };
  const changeOpen = (nextOpen: boolean) => {
    const panel = panelRef.current;
    const surface = panel?.querySelector<HTMLElement>(":scope > .goal-island-surface");
    const content = panel?.querySelector<HTMLElement>(".goal-island-panel-content");
    if (panel && surface && content) {
      syncGeometry(panel);
      const shape = getComputedStyle(surface);
      const text = getComputedStyle(content);
      panel.style.setProperty("--goal-from-x", shape.getPropertyValue("--goal-island-scale-x"));
      panel.style.setProperty("--goal-from-y", shape.getPropertyValue("--goal-island-scale-y"));
      panel.style.setProperty("--goal-from-radius", shape.getPropertyValue("--goal-island-radius"));
      panel.style.setProperty("--goal-from-opacity", text.opacity);
      panel.style.setProperty("--goal-from-transform", text.transform);
    }
    if (!nextOpen) setConfirmOpen(false);
    setOpen(nextOpen);
  };
  const summary = goal.ui_summary?.trim() ?? "";
  const objective = goal.objective?.trim() ?? "";
  const label = summary || objective || t("thread.composer.goalStateFallback");
  const blocked = goal.status === "blocked";
  const status = blocked ? "blocked" : "active";
  const recap = goal.recap?.trim();
  const blockedLabel = t("thread.composer.goalBlocked");
  const sheetTitle = t("thread.composer.goalStateSheetTitle");
  const expandLabel = () => t("thread.composer.goalStateExpandAria");
  const collapsedLabel = blocked ? recap || blockedLabel : label;
  const runCancel = async () => {
    if (cancelDisabled || cancelling) return;
    const attempt = beginCancel();
    setCancelling(true);
    try {
      await onCancel();
    } catch {
      attempt.show?.({ message: t("thread.composer.cancelGoalFailed"), tone: "error", dedupeKey: "cancel-goal",
        action: { label: expandLabel(), run: () => changeOpen(true) } });
    } finally {
      setCancelling(false);
    }
  };
  const closeButton = <Button type="button" variant="ghost" size="icon"
    className="goal-island-close -me-1 -mt-0.5 ml-auto h-6 w-6 shrink-0 rounded-full text-muted-foreground hover:bg-foreground/[0.06] hover:text-foreground"
    aria-label={t("common.close")}
    onClick={() => changeOpen(false)}
  ><X className="h-3.5 w-3.5" aria-hidden="true" /></Button>;
  const cancelButton = <Button type="button" variant="ghost" size="sm"
    className="goal-island-cancel h-6 shrink-0 rounded-full px-2.5 text-[11.5px] font-medium leading-none"
    disabled={cancelDisabled || cancelling}
    aria-busy={cancelling}
    title={cancelDisabled ? t("thread.composer.cancelGoalOffline") : undefined}
    onClick={() => setConfirmOpen(true)}
  >{t("thread.composer.cancelGoal")}</Button>;

  useLayoutEffect(() => {
    if (!scrollBody) return;
    if (blocked) scrollBody.scrollTop = 0;
    const measure = () => {
      scrollBody.toggleAttribute("data-overflow-top", scrollBody.scrollTop > 1);
      scrollBody.toggleAttribute("data-overflow-bottom", scrollBody.scrollHeight - scrollBody.clientHeight - scrollBody.scrollTop > 1);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(scrollBody);
    if (scrollBody.firstElementChild) observer.observe(scrollBody.firstElementChild);
    scrollBody.addEventListener("scroll", measure, { passive: true });
    return () => {
      observer.disconnect();
      scrollBody.removeEventListener("scroll", measure);
    };
  }, [scrollBody, blocked]);

  const isFooter = placement === "footer";

  return (
    <div className={isFooter ? "min-w-0 max-w-full" : "goal-island-position"}>
      <Popover open={open} onOpenChange={changeOpen}>
        <div
          className={isFooter ? "min-w-0 max-w-full" : "goal-island"}
          data-goal-status={status}
          data-goal-placement={placement}
          data-detail-mounted={!!scrollBody}
          data-animate-enter={!isFooter && animateEnter ? true : undefined}
          role="status"
          aria-label={blocked ? [blockedLabel, recap].filter(Boolean).join(": ") : t("thread.composer.goalStateStrip", { label })}
        >
          <PopoverTrigger asChild>
            <button
              ref={triggerRef}
              type="button"
              className={
                isFooter
                  ? "touch-target inline-flex h-7 max-w-full items-center gap-1.5 rounded-lg px-1.5 text-[12px] font-normal leading-none text-foreground/80 transition-colors hover:bg-foreground/[0.05] hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  : "goal-island-trigger"
              }
              aria-label={expandLabel()}
              {...escapeFocus.triggerProps}
              onPointerEnter={preloadMarkdownText}
              onFocus={preloadMarkdownText}
            >
              {!isFooter ? <span className="goal-island-surface" aria-hidden /> : null}
              <BlurMorph contentKey={status} variant="icon" className="shrink-0">
                {blocked
                  ? <CircleAlert className="goal-island-status-icon h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  : <LoadingRing className={isFooter ? "h-3.5 w-3.5 shrink-0 text-muted-foreground" : "h-3 w-3 shrink-0 text-muted-foreground"} />}
              </BlurMorph>
              {collapsedLabel ? (
                <span className={blocked ? "goal-island-label goal-island-reason min-w-0 truncate" : "goal-island-label min-w-0 truncate"}>
                  {collapsedLabel}
                </span>
              ) : null}
            </button>
          </PopoverTrigger>
        </div>
        <PopoverContent
          ref={isFooter ? undefined : node => {
            panelRef.current = node;
            if (node) syncGeometry(node);
          }}
          {...escapeFocus.contentProps}
          onEscapeKeyDown={event => {
            if (confirmOpen) {
              event.preventDefault();
              return;
            }
            escapeFocus.contentProps.onEscapeKeyDown();
          }}
          onPointerDownOutside={event => {
            if (confirmOpen) event.preventDefault();
          }}
          onInteractOutside={event => {
            if (confirmOpen) event.preventDefault();
          }}
          onFocusOutside={event => {
            if (confirmOpen) event.preventDefault();
          }}
          className={
            isFooter
              ? "goal-island-footer-panel w-[min(26rem,calc(100vw-24px))] max-h-[min(25dvh,16rem,var(--radix-popover-content-available-height))] overflow-hidden rounded-[16px] bg-popover p-0 text-left text-popover-foreground ring-1 ring-inset ring-border/70 shadow-[0_12px_32px_-8px_rgba(15,23,42,0.14),0_2px_6px_-1px_rgba(15,23,42,0.05)] dark:ring-white/[0.1] dark:shadow-[0_16px_36px_-8px_rgba(0,0,0,0.48)]"
              : "goal-island-panel max-h-[min(25dvh,16rem,var(--radix-popover-content-available-height))] overflow-visible rounded-[20px] bg-transparent p-0 shadow-none dark:shadow-none"
          }
          motionClassName={isFooter ? undefined : ""}
          data-goal-status={status}
          data-narrow={!isFooter && narrow ? true : undefined}
          side={isFooter ? "top" : "bottom"}
          align={isFooter ? "start" : "center"}
          sideOffset={isFooter || narrow ? 10 : -28}
          collisionPadding={isFooter ? 12 : { top: 8, bottom: 12, left: 24, right: 24 }}
          aria-label={sheetTitle}
        >
          {!isFooter ? <div className="goal-island-surface" aria-hidden /> : null}
          <div className="goal-island-panel-content">
            <div className="goal-island-summary">
              <div className="markdown-content min-w-0 flex-1">
                <h2>{summary || (blocked ? blockedLabel : sheetTitle)}</h2>
              </div>
              {closeButton}
            </div>
            <div ref={setScrollBody} className="goal-island-body">
              <div className="goal-island-document">
                {blocked && (
                  <div className="goal-island-blocked">
                    <CircleAlert className="goal-island-status-icon" aria-hidden="true" />
                    <span className="sr-only">{blockedLabel}</span>
                    {recap && <MarkdownText className="goal-island-reason flex-1">{recap}</MarkdownText>}
                  </div>
                )}
                {objective && <MarkdownText className={blocked ? "mt-2.5" : undefined}>{objective}</MarkdownText>}
                {!blocked && recap && <MarkdownText className="goal-island-recap mt-2.5">{recap}</MarkdownText>}
              </div>
            </div>
            <div className="goal-island-footer">
              {cancelButton}
            </div>
          </div>
        </PopoverContent>
      </Popover>
      <AlertDialog open={confirmOpen && !cancelDisabled} onOpenChange={setConfirmOpen}>
        <AlertDialogContent className={compactAlert.content}>
          <AlertDialogHeader className={compactAlert.header}>
            <AlertDialogTitle className={compactAlert.title}>
              {t("thread.composer.cancelGoalConfirmTitle")}
            </AlertDialogTitle>
            <AlertDialogDescription className="text-ui">
              {t("thread.composer.cancelGoalConfirmDescription")}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className={compactAlert.footer}>
            <AlertDialogCancel className={compactAlert.cancel}>
              {t("common.cancel")}
            </AlertDialogCancel>
            <AlertDialogAction
              className={compactAlert.destructive}
              disabled={cancelDisabled || cancelling}
              onClick={() => {
                setConfirmOpen(false);
                void runCancel();
              }}
            >
              {t("thread.composer.cancelGoal")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
