import { memo, useCallback, useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";
import { branchCssColor, type BranchColorToken } from "./tool-event-utils";

export interface TrajectoryMinimapMarker {
  id: string;
  tone: "trunk" | "edit" | BranchColorToken;
  prominent?: boolean;
  ratio?: number;
}

interface TrajectoryScrollRailProps {
  scrollNode: HTMLDivElement;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  markers: TrajectoryMinimapMarker[];
  onUserScroll?: () => void;
  onDraggingChange?: (dragging: boolean) => void;
}

function markerColor(tone: TrajectoryMinimapMarker["tone"]): string {
  if (tone === "trunk") return "var(--traj-muted)";
  if (tone === "edit") return "var(--traj-edit)";
  return branchCssColor(tone);
}

/**
 * Graph-native miniature commit rail replacing the OS default scrollbar:
 * - Mirrors the 1.5px git trunk line on the right edge
 * - Plots subtle proportional commit pips (branch colors, edits, errors) across the full trajectory
 * - Shows a sleek draggable viewport capsule indicating the currently visible commit window
 */
export const TrajectoryScrollRail = memo(function TrajectoryScrollRail({
  scrollNode,
  scrollTop,
  scrollHeight,
  clientHeight,
  markers,
  onUserScroll,
  onDraggingChange,
}: TrajectoryScrollRailProps) {
  const trackRef = useRef<HTMLDivElement>(null);
  const dragRef = useRef<{ startY: number; startScrollTop: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  useEffect(() => () => {
    if (dragRef.current) {
      dragRef.current = null;
      onDraggingChange?.(false);
    }
  }, [onDraggingChange]);

  useEffect(() => {
    const track = trackRef.current;
    if (!track) return;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      event.preventDefault();
      onUserScroll?.();
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? scrollNode.clientHeight : 1;
      scrollNode.scrollTop += event.deltaY * unit;
    };
    track.addEventListener("wheel", onWheel, { passive: false });
    return () => track.removeEventListener("wheel", onWheel);
  }, [onUserScroll, scrollNode]);

  const maxScroll = Math.max(1, scrollHeight - clientHeight);
  const visibleRatio = Math.min(1, Math.max(0.14, clientHeight / Math.max(1, scrollHeight)));
  const scrollProgress = Math.min(1, Math.max(0, scrollTop / maxScroll));
  const thumbHeightPct = visibleRatio * 100;
  const thumbTopPct = scrollProgress * (100 - thumbHeightPct);

  const jumpToClientY = useCallback(
    (clientY: number, smooth: boolean) => {
      const track = trackRef.current;
      if (!track) return;
      const rect = track.getBoundingClientRect();
      if (rect.height <= 0) return;
      const ratio = Math.min(1, Math.max(0, (clientY - rect.top) / rect.height));
      const target = ratio * scrollHeight - clientHeight / 2;
      scrollNode.scrollTo({
        top: Math.min(maxScroll, Math.max(0, target)),
        behavior: smooth ? "smooth" : "auto",
      });
    },
    [clientHeight, maxScroll, scrollHeight, scrollNode],
  );

  const handleTrackPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    onUserScroll?.();
    jumpToClientY(event.clientY, true);
  };

  const handleThumbPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    onUserScroll?.();
    onDraggingChange?.(true);
    event.currentTarget.setPointerCapture(event.pointerId);
    dragRef.current = { startY: event.clientY, startScrollTop: scrollNode.scrollTop };
    setDragging(true);
  };

  const handleThumbPointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    const track = trackRef.current;
    if (!drag || !track) return;
    onUserScroll?.();
    const trackHeight = track.getBoundingClientRect().height;
    const travelHeight = Math.max(1, trackHeight * (1 - visibleRatio));
    const deltaY = event.clientY - drag.startY;
    const nextScroll = drag.startScrollTop + (deltaY / travelHeight) * maxScroll;
    scrollNode.scrollTop = Math.min(maxScroll, Math.max(0, nextScroll));
  };

  const handleThumbPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (dragRef.current) {
      dragRef.current = null;
      setDragging(false);
      onDraggingChange?.(false);
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    }
  };

  const resolveRatio = (marker: TrajectoryMinimapMarker, idx: number) =>
    typeof marker.ratio === "number" && Number.isFinite(marker.ratio)
      ? Math.min(1, Math.max(0, marker.ratio))
      : (idx + 0.5) / Math.max(1, markers.length);

  // Sample markers gently if extremely long so pips stay airy and legible
  const sampled = markers.length <= 28
    ? markers.map((m, idx) => ({ marker: m, ratio: resolveRatio(m, idx) }))
    : markers
        .map((m, idx) => ({ marker: m, ratio: resolveRatio(m, idx) }))
        .filter((entry, idx) => entry.marker.prominent || idx % Math.ceil(markers.length / 22) === 0);

  return (
    <div
      ref={trackRef}
      data-testid="trajectory-scroll-rail"
      aria-hidden="true"
      onPointerDown={handleTrackPointerDown}
      className={cn(
        "trajectory-scroll-rail group/rail absolute bottom-2 end-0.5 top-2 z-10 w-3.5 cursor-pointer select-none",
        dragging && "is-dragging",
      )}
    >
      {/* 1.5px hairline trunk spine mirroring the git graph */}
      <div
        className="pointer-events-none absolute bottom-1 top-1 left-1/2 w-[1.5px] -translate-x-1/2 rounded-full"
        style={{
          background: "linear-gradient(to bottom, transparent, var(--traj-trunk) 8%, var(--traj-trunk) 92%, transparent)",
        }}
      />

      {/* Proportional miniature commit pips along the spine */}
      <div className="pointer-events-none absolute inset-x-0 bottom-1.5 top-1.5">
        {sampled.map(({ marker, ratio }) => {
          const pct = ratio * 100;
          const inViewport = pct >= thumbTopPct && pct <= thumbTopPct + thumbHeightPct;
          const size = marker.prominent ? 4 : 2.5;
          return (
            <span
              key={marker.id}
              className="absolute left-1/2 -translate-x-1/2 -translate-y-1/2 transition-opacity duration-150"
              style={{
                top: `${pct}%`,
                width: `${size}px`,
                height: `${size}px`,
                borderRadius: marker.tone === "edit" ? "1px" : "9999px",
                transform: marker.tone === "edit"
                  ? "translate(-50%, -50%) rotate(45deg)"
                  : "translate(-50%, -50%)",
                backgroundColor: markerColor(marker.tone),
                opacity: marker.prominent ? (inViewport ? 0.9 : 0.65) : (inViewport ? 0.5 : 0.28),
              }}
            />
          );
        })}
      </div>

      {/* Translucent viewport lens framing the visible commit window along the miniature git rail */}
      <div
        onPointerDown={handleThumbPointerDown}
        onPointerMove={handleThumbPointerMove}
        onPointerUp={handleThumbPointerUp}
        onPointerCancel={handleThumbPointerUp}
        className="trajectory-scroll-lens absolute left-1/2 w-[9px] -translate-x-1/2 cursor-grab rounded-full active:cursor-grabbing"
        style={{
          top: `${thumbTopPct}%`,
          height: `${thumbHeightPct}%`,
        }}
      />
    </div>
  );
});
