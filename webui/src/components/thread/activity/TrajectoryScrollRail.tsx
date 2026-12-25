import { memo, useEffect, useMemo, useRef, useState } from "react";
import type { TrajectoryRow } from "./trajectory-graph-model";
import type { MeasuredTrajectoryGeometry } from "./TrajectoryGraphRail";
import { cn } from "@/lib/utils";
import { branchCssColor, type BranchColorToken } from "./tool-event-utils";

export interface TrajectoryMinimapMarker {
  id: string;
  tone: "trunk" | "edit" | BranchColorToken;
  prominent?: boolean;
  ratio?: number;
}

interface TrajectoryScrollRailProps extends Pick<HTMLDivElement, "scrollTop" | "scrollHeight" | "clientHeight"> {
  scrollNode: HTMLDivElement;
  markers?: TrajectoryMinimapMarker[];
  rows?: TrajectoryRow[];
  geometry?: MeasuredTrajectoryGeometry;
  onUserScroll?: () => void;
  onDraggingChange?: (dragging: boolean) => void;
}

const clamp = (value: number, max = 1) => Math.min(max, Math.max(0, value));

export const TrajectoryScrollRail = memo(function TrajectoryScrollRail({
  scrollNode, scrollTop, scrollHeight, clientHeight, markers, rows, geometry, onUserScroll, onDraggingChange,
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
  const thumbHeightPct = visibleRatio * 100;
  const thumbTopPct = clamp(scrollTop / maxScroll) * (100 - thumbHeightPct);

  const pointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const track = event.currentTarget === trackRef.current;
    if (!track) event.stopPropagation();
    onUserScroll?.();
    if (track) {
      const { top, height } = event.currentTarget.getBoundingClientRect();
      if (height <= 0) return;
      const target = clamp((event.clientY - top) / height) * scrollHeight - clientHeight / 2;
      return scrollNode.scrollTo({ top: clamp(target, maxScroll), behavior: "smooth" });
    }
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
    const travel = Math.max(1, track.getBoundingClientRect().height * (1 - visibleRatio));
    const fraction = (event.clientY - drag.startY) / travel;
    scrollNode.scrollTop = clamp(drag.startScrollTop + fraction * maxScroll, maxScroll);
  };

  const handleThumbPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    if (!dragRef.current) return;
    dragRef.current = null;
    setDragging(false);
    onDraggingChange?.(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  };

  const sampled = useMemo(() => {
    const source = markers ?? rows ?? [];
    const stride = source.length <= 28 ? 1 : Math.ceil(source.length / 22);
    const points = [];
    for (const [index, entry] of source.entries()) {
      const tone = "tone" in entry ? entry.tone : entry.status === "error" ? "error"
        : entry.kind === "file-edit" ? "edit" : entry.mergeColor ?? entry.branchColor ?? "trunk";
      const prominent = "tone" in entry ? entry.prominent : tone !== "trunk";
      if (!prominent && index % stride) continue;
      const measured = "tone" in entry ? entry.ratio
        : geometry && geometry.height > 0 ? geometry.rowY[index] / geometry.height : undefined;
      const ratio = measured !== undefined && Number.isFinite(measured) ? clamp(measured) : (index + 0.5) / source.length;
      const pct = ratio * 100;
      const size = prominent ? "4px" : "2.5px";
      const style = {
        top: `${pct}%`, width: size, height: size,
        borderRadius: tone === "edit" ? "1px" : "9999px",
        transform: tone === "edit" ? "translate(-50%, -50%) rotate(45deg)" : "translate(-50%, -50%)",
        backgroundColor: tone === "edit" ? "var(--traj-edit)" : tone === "trunk" ? "var(--traj-muted)" : branchCssColor(tone),
      };
      points.push({ id: entry.id, pct, prominent, style });
    }
    return points;
  }, [markers, rows, geometry]);

  return (
    <div
      ref={trackRef}
      data-testid="trajectory-scroll-rail"
      aria-hidden="true"
      onPointerDown={pointerDown}
      className={cn(
        "trajectory-scroll-rail group/rail absolute bottom-2 end-0.5 top-2 z-10 w-3.5 cursor-pointer select-none",
        dragging && "is-dragging",
      )}
    >
      <div
        className="pointer-events-none absolute bottom-1 top-1 left-1/2 w-[1.5px] -translate-x-1/2 rounded-full"
        style={{
          background: "linear-gradient(to bottom, transparent, var(--traj-trunk) 8%, var(--traj-trunk) 92%, transparent)",
        }}
      />

      <div className="pointer-events-none absolute inset-x-0 bottom-1.5 top-1.5">
        {sampled.map(({ id, pct, prominent, style }) => {
          const inViewport = pct >= thumbTopPct && pct <= thumbTopPct + thumbHeightPct;
          const opacity = prominent ? (inViewport ? 0.9 : 0.65) : (inViewport ? 0.5 : 0.28);
          return (
            <span
              key={id}
              className="absolute left-1/2 -translate-x-1/2 -translate-y-1/2 transition-opacity duration-150"
              style={{ ...style, opacity }}
            />
          );
        })}
      </div>

      <div
        onPointerDown={pointerDown}
        onPointerMove={handleThumbPointerMove}
        onPointerUp={handleThumbPointerUp}
        onPointerCancel={handleThumbPointerUp}
        className="trajectory-scroll-lens absolute left-1/2 w-[9px] -translate-x-1/2 cursor-grab rounded-full active:cursor-grabbing"
        style={{ top: `${thumbTopPct}%`, height: `${thumbHeightPct}%` }}
      />
    </div>
  );
});
