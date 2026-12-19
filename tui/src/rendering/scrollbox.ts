import type { ScrollBoxRenderable } from "@opentui/core"

export function hideScrollbars(scrollBox: ScrollBoxRenderable): void {
  for (const bar of [scrollBox.verticalScrollBar, scrollBox.horizontalScrollBar]) {
    bar.visible = false
    bar.showArrows = false
    bar.slider.visible = false
    bar.startArrow.visible = false
    bar.endArrow.visible = false
  }
}
