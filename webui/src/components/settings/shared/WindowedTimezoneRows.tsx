import {
  defaultRangeExtractor,
  measureElement,
  observeElementRect,
  useVirtualizer,
  type Range,
  type Rect,
  type Virtualizer,
} from "@tanstack/react-virtual";
import { useCallback, type CSSProperties, type ReactNode, type RefCallback, type RefObject } from "react";

export interface WindowedTimezoneRowsProps {
  list: RefObject<HTMLDivElement>;
  values: readonly string[];
  activeIndex: number;
  children: (index: number, position?: { ref: RefCallback<HTMLButtonElement>; style: CSSProperties }) => ReactNode;
}

const ESTIMATED_ROW_HEIGHT = 48;
const INITIAL_RECT: Rect = { width: 300, height: 256 };

function observeTimezoneListRect(
  instance: Virtualizer<HTMLDivElement, HTMLButtonElement>,
  cb: (rect: Rect) => void,
) {
  return observeElementRect(instance, (rect) => {
    cb(rect.height > 0 ? rect : INITIAL_RECT);
  });
}

function measureTimezoneRow(
  element: HTMLButtonElement,
  entry: ResizeObserverEntry | undefined,
  instance: Virtualizer<HTMLDivElement, HTMLButtonElement>,
) {
  const measured = measureElement(element, entry, instance);
  return measured > 0 ? measured : ESTIMATED_ROW_HEIGHT;
}

export function WindowedTimezoneRows({ list, values, activeIndex, children }: WindowedTimezoneRowsProps) {
  const virtual = useVirtualizer<HTMLDivElement, HTMLButtonElement>({
    count: values.length,
    getScrollElement: () => list.current,
    estimateSize: () => ESTIMATED_ROW_HEIGHT,
    initialRect: INITIAL_RECT,
    observeElementRect: observeTimezoneListRect,
    measureElement: measureTimezoneRow,
    overscan: 4,
    getItemKey: useCallback((index: number) => values[index], [values]),
    rangeExtractor: useCallback((range: Range) => {
      const visible = defaultRangeExtractor(range);
      return activeIndex < 0 || visible.includes(activeIndex) ? visible : [...visible, activeIndex].sort((a, b) => a - b);
    }, [activeIndex]),
  });
  return <div className="relative" style={{ height: virtual.getTotalSize() }}>
    {virtual.getVirtualItems().map(item => children(item.index, { ref: virtual.measureElement, style: { transform: `translateY(${item.start}px)` } }))}
  </div>;
}
