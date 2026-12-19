import { useLayoutEffect } from "react";

import { useLocalPreferences } from "@/hooks/useLocalPreferences";

export function useReadingTypography(): void {
  const { readingTextSize, customReadingTextSize } = useLocalPreferences();
  useLayoutEffect(() => {
    document.documentElement.dataset.readingTextSize = readingTextSize;
    document.documentElement.style.setProperty("--custom-reading-size", `${customReadingTextSize}px`);
  }, [readingTextSize, customReadingTextSize]);
}
