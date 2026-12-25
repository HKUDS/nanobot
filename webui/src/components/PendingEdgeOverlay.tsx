import "./pending-edge-overlay.css";

import { useCallback, useEffect, useState } from "react";
import type { InputProcessingStatus, MessageDeliveryStatus } from "@/lib/types";
import { cn } from "@/lib/utils";

export type PendingEdgeState = "solid" | "pending" | "sealing";
const SEAL_FALLBACK_MS = 560;

export function usePendingEdgeState(
  messageId: string,
  processingStatus: InputProcessingStatus | undefined,
  disabled: boolean,
  deliveryStatus?: MessageDeliveryStatus,
): { edgeState: PendingEdgeState; completeSeal: () => void } {
  const current = { messageId, processingStatus, deliveryStatus };
  const [previous, setPrevious] = useState({ ...current, sealing: false });
  const pending = deliveryStatus === "sending" || processingStatus === "pending";

  if (previous.messageId !== messageId || previous.processingStatus !== processingStatus ||
      previous.deliveryStatus !== deliveryStatus) {
    const consumed = previous.processingStatus === "pending" && processingStatus === "consumed";
    const accepted = previous.deliveryStatus === "sending" && deliveryStatus === "accepted" && processingStatus !== "pending";
    const continuing = previous.sealing && !pending && deliveryStatus !== "failed";
    const sealing = !disabled && previous.messageId === messageId && (consumed || accepted || continuing);
    setPrevious({ ...current, sealing });
  }

  const edgeState = disabled ? "solid" : pending ? "pending" : previous.sealing ? "sealing" : "solid";
  const completeSeal = useCallback(() => {
    setPrevious(prev => prev.sealing ? { ...prev, sealing: false } : prev);
  }, []);
  useEffect(() => {
    if (edgeState !== "sealing") return;
    const timer = window.setTimeout(completeSeal, SEAL_FALLBACK_MS);
    return () => window.clearTimeout(timer);
  }, [edgeState, completeSeal]);

  return { edgeState, completeSeal };
}

export function PendingEdgeOverlay({ state, solidTone = "bubble", inset = "inset-0", onSealEnd }: {
  state: PendingEdgeState;
  solidTone?: "bubble" | "card" | "media";
  inset?: string;
  onSealEnd?: () => void;
}) {
  if (state === "solid") return null;
  const sealing = state === "sealing";
  return (
    <span aria-hidden="true" data-pending-edge-overlay={state} data-solid-tone={solidTone}
      className={cn("pending-edge-overlay", inset)}
      onAnimationEnd={({ animationName }) => {
        if (sealing && (animationName === "pending-edge-seal" || animationName === "pending-edge-fade-out")) {
          onSealEnd?.();
        }
      }}>
      <span className="pending-edge-layer pending-edge-layer-dashed" />
      {sealing && <>
        <span className="pending-edge-layer pending-edge-layer-solid" />
        <span className="pending-edge-layer pending-edge-layer-sheen" />
      </>}
    </span>
  );
}
