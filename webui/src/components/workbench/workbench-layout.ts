import type { CSSProperties } from "react";

import type { WorkbenchLayout } from "@/application/shell/workbench-model";

export interface WorkbenchResizeHandle {
  axis: "horizontal" | "vertical";
  ratioIndex: number;
  position: number;
  crossStart: number;
  crossEnd: number;
  localStart: number;
  localEnd: number;
  beforeUnitCount: number;
  afterUnitCount: number;
}

interface WorkbenchLayoutGeometry {
  gridStyle: CSSProperties;
  paneStyles: Array<CSSProperties | undefined>;
  resizeHandles: WorkbenchResizeHandle[];
  splitRatios: number[];
}

const MIN_RATIO = 0.05;
const MAX_RATIO = 0.95;
export const MIN_PANE_EXTENT_PX = 280;
const MAIN_PANE_RATIO = 1.65 / 2.65;
const SINGLE_TRACK = "minmax(0, 1fr)";

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function gridSize(layout: WorkbenchLayout, count: number) {
  switch (layout) {
    case "columns": return { columns: count, rows: 1 };
    case "rows": return { columns: 1, rows: count };
    case "main-stack": return { columns: 2, rows: count - 1 };
    case "bsp": return { columns: Math.floor(count / 2) + 1, rows: Math.ceil(count / 2) };
    case "grid": {
      const columns = Math.ceil(Math.sqrt(count));
      return { columns, rows: Math.ceil(count / columns) };
    }
  }
}

function tracksTemplate(layout: WorkbenchLayout, starts: number[]): string {
  if (starts.length === 1 && (layout === "columns" || layout === "rows")) return SINGLE_TRACK;
  const boundaries = layout === "bsp" ? starts.map(value => Number(value.toFixed(8))) : starts;
  return boundaries.map((start, index) => {
    const end = boundaries[index + 1] ?? 1;
    const weight = Number(((end - start) * 1000).toFixed(6));
    return `minmax(0, ${weight}fr)`;
  }).join(" ");
}

export function createWorkbenchLayoutGeometry(
  layout: WorkbenchLayout,
  paneCount: number,
  ratios: readonly number[],
  containerExtent?: { width?: number; height?: number },
): WorkbenchLayoutGeometry {
  const resizeHandles: WorkbenchResizeHandle[] = [];
  const splitRatios: number[] = [];
  if (paneCount <= 1) {
    return {
      gridStyle: { gridTemplateColumns: SINGLE_TRACK, gridTemplateRows: SINGLE_TRACK },
      paneStyles: [undefined],
      resizeHandles,
      splitRatios,
    };
  }

  const { columns, rows } = gridSize(layout, paneCount);
  const columnStarts = [0];
  const rowStarts = [0];
  const paneStyles: CSSProperties[] = [];
  function place(column: number, row: number, lastColumn = column, lastRow = row) {
    paneStyles.push({
      ...(row > 1 && { "--pane-topbar-inset": "0px" }),
      ...(lastRow < rows && { "--pane-composer-overlap": "0px" }),
      gridColumn: `${column} / ${lastColumn + 1}`,
      gridRow: `${row} / ${lastRow + 1}`,
    });
  }

  // Each split cuts the remaining rectangle from the left or top. BSP alternates
  // axes. Only a grid cuts all the way across and fills cells in row-major order.
  for (let ratioIndex = 0; ratioIndex < columns + rows - 2; ratioIndex++) {
    const column = columnStarts.length;
    const row = rowStarts.length;
    const vertical = layout === "bsp" ? ratioIndex % 2 === 0 : column < columns;
    const starts = vertical ? columnStarts : rowStarts;
    const remaining = (vertical ? columns : rows) - starts.length;
    const localStart = starts[starts.length - 1];
    const crossStart = vertical ? rowStarts[row - 1] : columnStarts[column - 1];
    const fallback = layout === "bsp" ? 0.5
      : layout === "main-stack" && vertical ? MAIN_PANE_RATIO : 1 / (remaining + 1);
    const axis = vertical ? "vertical" : "horizontal";
    const beforeUnitCount = layout === "grid" ? starts.length : 1;
    const afterUnitCount = remaining;
    const axisExtentPx = vertical ? containerExtent?.width : containerExtent?.height;
    const bounds = axisExtentPx && axisExtentPx > 0
      ? splitRatioBounds({
          axis,
          ratioIndex,
          position: 0,
          crossStart: layout === "grid" ? 0 : crossStart,
          crossEnd: 1,
          localStart,
          localEnd: 1,
          beforeUnitCount,
          afterUnitCount,
        }, axisExtentPx)
      : { min: MIN_RATIO, max: MAX_RATIO };
    const value = ratios[ratioIndex];
    const ratio = Number.isFinite(value)
      ? clamp(value, bounds.min, bounds.max)
      : clamp(fallback, bounds.min, bounds.max);
    const position = localStart + (1 - localStart) * ratio;
    splitRatios.push(ratio);
    resizeHandles.push({
      axis,
      ratioIndex,
      position,
      crossStart: layout === "grid" ? 0 : crossStart,
      crossEnd: 1,
      localStart,
      localEnd: 1,
      beforeUnitCount,
      afterUnitCount,
    });
    starts.push(position);
    if (layout !== "grid") {
      if (vertical) place(column, row, column, rows);
      else place(column, row, columns);
    }
  }

  if (layout === "grid") {
    for (let i = 0; i < paneCount; i++) place(i % columns + 1, Math.floor(i / columns) + 1);
  } else {
    place(columns, rows);
  }
  return {
    gridStyle: {
      gridTemplateColumns: tracksTemplate(layout, columnStarts),
      gridTemplateRows: tracksTemplate(layout, rowStarts),
    },
    paneStyles,
    resizeHandles,
    splitRatios,
  };
}

export function splitRatioBounds(
  handle: WorkbenchResizeHandle,
  axisExtentPx: number,
): { min: number; max: number } {
  const { localStart, localEnd, beforeUnitCount, afterUnitCount } = handle;
  const localExtentPx = Math.max(1, axisExtentPx * Math.max(0.01, localEnd - localStart));
  const paneCount = Math.max(2, beforeUnitCount + afterUnitCount);
  const paneExtentPx = Math.min(MIN_PANE_EXTENT_PX, localExtentPx * 0.8 / paneCount);
  const min = Math.max(MIN_RATIO, paneExtentPx * beforeUnitCount / localExtentPx);
  const max = Math.min(MAX_RATIO, 1 - paneExtentPx * afterUnitCount / localExtentPx);
  return min <= max ? { min, max } : { min: 0.4, max: 0.6 };
}

export function resizeHandleRatio(
  handle: WorkbenchResizeHandle,
  normalizedPosition: number,
  axisExtentPx: number,
): number {
  const localRatio = (normalizedPosition - handle.localStart)
    / Math.max(0.01, handle.localEnd - handle.localStart);
  const bounds = splitRatioBounds(handle, axisExtentPx);
  return Number(clamp(localRatio, bounds.min, bounds.max).toFixed(4));
}

export function resizeHandleStyle(handle: WorkbenchResizeHandle): CSSProperties {
  const vertical = handle.axis === "vertical";
  return {
    [vertical ? "left" : "top"]: `${handle.position * 100}%`,
    [vertical ? "top" : "left"]: `${handle.crossStart * 100}%`,
    [vertical ? "height" : "width"]: `${(handle.crossEnd - handle.crossStart) * 100}%`,
    transform: vertical ? "translateX(-50%)" : "translateY(-50%)",
  };
}
