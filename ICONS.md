# nanobot product icons

Use one drawing per concept and size tier. Official provider and channel marks and the GitHub logo stay outside this set.

| Drawing | Display size | Stroke | Minimum gap between strokes | Compare alongside |
| --- | --- | --- | --- | --- |
| 16 × 16 | 12–16 px | 1.25 | 1.25 | `apps`, `search`, `settings` |
| 24 × 24 | 24–28 px | 1.5 | 1.75 | `bot`, `conversation`, `image` |

- Draw the large tier separately. Use front views, round caps and joins, and `currentColor` only. Never override stroke width in CSS or props.
- Use an 11 × 11 main container with corner radius 2.8 on the 16 grid, or 17 × 17 with radius 4.2 on the 24 grid. Use 0.7 corner smoothing. Snap straight edges to half-pixel centers where symmetry permits.
- Keep open lines and interior details unfilled when a selected state fills the body. Place modifier badges at bottom right. Break the underlying paths for badges and off-state slashes. No `mask` or `clipPath` — inline copies can collide on SVG IDs.
- Keep the settings gear's six teeth symmetric and the center circle separate so only the outline rotates on hover.
- Before adding an icon, render it beside the reference icons above at the drawing's native size in light and dark themes. Check dense 16 × 16 drawings at 14 px too.
