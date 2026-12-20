import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { useCallback, type CSSProperties, type ReactNode, type RefCallback, type RefObject } from "react";

export interface WindowedTimezoneRowsProps {
  list: RefObject<HTMLDivElement>;
  values: readonly string[];
  activeIndex: number;
  children: (index: number, position?: { ref: RefCallback<HTMLButtonElement>; style: CSSProperties }) => ReactNode;
}

export function WindowedTimezoneRows({ list, values, activeIndex, children }: WindowedTimezoneRowsProps) {
  const virtual = useVirtualizer<HTMLDivElement, HTMLButtonElement>({
    count: values.length,
    getScrollElement: () => list.current,
    estimateSize: () => 48,
    initialRect: { width: 300, height: 256 },
    overscan: 4,
    getItemKey: useCallback((index: number) => values[index], [values]),
    rangeExtractor: useCallback((range: Range) => {
      const visible = defaultRangeExtractor(range);
      // Keep aria-activedescendant valid when keyboard navigation wraps to the opposite end.
      return activeIndex < 0 || visible.includes(activeIndex) ? visible : [...visible, activeIndex].sort((a, b) => a - b);
    }, [activeIndex]),
  });
  return <div className="relative" style={{ height: virtual.getTotalSize() }}>
    {virtual.getVirtualItems().map(item => children(item.index, { ref: virtual.measureElement, style: { transform: `translateY(${item.start}px)` } }))}
  </div>;
}
