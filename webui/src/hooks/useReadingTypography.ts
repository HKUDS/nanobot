import { useLayoutEffect } from "react";

import { useLocalPreferences } from "@/hooks/useLocalPreferences";

export function readingSizeToRem(sizePx: number): string {
  return `${sizePx / 16}rem`;
}

export function useReadingTypography(): void {
  const { readingTextSize, customReadingTextSize } = useLocalPreferences();
  useLayoutEffect(() => {
    document.documentElement.dataset.readingTextSize = readingTextSize;
    document.documentElement.style.setProperty("--custom-reading-size", readingSizeToRem(customReadingTextSize));
  }, [readingTextSize, customReadingTextSize]);
}
