# nanobot Icons

## Origin

Nano Squircle Precision: a bespoke monochrome stroked icon set built for nanobot's WebUI. Derived directly from nanobot's global `--corner-shape: superellipse(1.5)` token in `webui/src/styles/tokens.css`, the humanist stem weight of `Open Sans` and system CJK/Latin UI sans at 13–14px, and nanobot's quiet neutral studio palette in both light and dark modes.

## Rules

- **Canvas (primary 16px tier):** `viewBox="0 0 16 16"`, 1 unit = 1 display pixel at 16px. Horizontal and vertical walls snap to `.5` pixel centers (`2.5`, `6.5`, `9.5`, `13.5`) whenever symmetry permits.
- **Canvas (large 24px tier):** `viewBox="0 0 24 24"`, 1 unit = 1 display pixel at 24px, used for standalone 24–28px surfaces (empty states, attachment cards, composer primary button, channel fallbacks).
- **Live area:** `11×11` (`2.5..13.5`) for primary containers on `16×16`, expanding up to `13×13` (`1.5..14.5`) for optical overshoots (diagonal handles, gear teeth, circular arcs, binding pins). On `24×24`, `17×17` (`3.5..20.5`) for primary containers and up to `20×20` (`2..22`) for overshoots.
- **Keyshapes (`16×16`):** square/squircle container `11×11` (`2.5..13.5`), circle `r=5.65` (diameter `11.3`), horizontal rectangle `11×7` to `12×8`, vertical rectangle `9×11` to `10×11`, simple linear glyph (`+`, `×`) `9.5×9.5` (`3.25..12.75`) or `8.5×8.5` for compact chevrons.
- **Optical center:** geometric center `(8, 8)` on `16×16` and `(12, 12)` on `24×24`; asymmetric silhouettes (crescent moon, play triangle, speech bubble tail, magnifier) shift by `0.3–0.5` units toward their visual mass center.
- **View:** straight-on orthographic 2D for every icon; no perspective or isometric projection.
- **Weight:** uniform `stroke-width="1.25"` on `16×16` and `stroke-width="1.5"` on `24×24`. Never override `stroke-width` in CSS or props.
- **Caps and corners:** `stroke-linecap="round"`, `stroke-linejoin="round"`. Containers use continuous superellipse corners (`figma-squircle`, `cornerSmoothing: 0.7`): outer container `cornerRadius: 2.8` (`11×11`), medium container `1.85` (`11×7` / `9×11`), small tile `1.15` (`4×4`). On `24×24`, outer `cornerRadius: 4.2`, medium `2.8`.
- **Tones and layers:** single-tone `currentColor` only, `fill="none"` on `<svg>`. Closed body paths omit `fill` so CSS/prop `fill="currentColor"` fills only the body for selected/starred/stop states; open lines and interior details explicitly carry `fill="none"`; tiny indicator dots carry `fill="currentColor" stroke="none"` (`r=0.75` on `16×16`).
- **Minimum gaps:** at least `1.25` units clear open space between stroke edges on `16×16` (tested at 16px and 14px) and `1.75` units on `24×24`.
- **Modifiers:** badges (clock, plus, check, arrow, search) sit in the bottom-right corner (`cx=11.5, cy=11.5`, `r=3` or `4.5×4.5` glyph) with a `≥1.3` unit break cut cleanly from the base outline; disabled/off slashes run top-left to bottom-right (`2.25,2.25 -> 13.75,13.75`) with broken under-paths rather than `<mask>` cutouts.
- **Signature:** continuous `superellipse(0.7)` outer containers snapped onto `.5px` pixel rails, paired with uniform `1.25px` round-capped strokes and crisp open breathing gaps.

## Pipeline

SVG sources are generated and normalized from deterministic geometry helpers into `webui/src/icons/svg/*.svg` (`16×16`) and `webui/src/icons/svg-24/*.svg` (`24×24`), then compiled into typed React components in `webui/src/icons/index.tsx`:

```js
import { getSvgPath } from "figma-squircle";
import svgpath from "svgpath";

export const STROKE_16 = 1.25;
export const STROKE_24 = 1.5;
export const SQUIRCLE_SMOOTHING = 0.7;

export function squircle(x, y, w, h, r, smoothing = SQUIRCLE_SMOOTHING) {
  const raw = getSvgPath({ width: w, height: h, cornerRadius: r, cornerSmoothing: smoothing });
  return svgpath(raw).translate(x, y).round(2).toString();
}

export function gearPath({ cx = 8, cy = 8, teeth = 6, rOuter = 5.95, rInner = 4.55, toothHalfAngle = 0.23, valleyHalfAngle = 0.19, corner = 0.45 } = {}) {
  const pts = [];
  const step = (Math.PI * 2) / teeth;
  const r3 = (n) => Number(n.toFixed(3));
  for (let i = 0; i < teeth; i++) {
    const a = i * step - Math.PI / 2;
    pts.push(
      [cx + rOuter * Math.cos(a - toothHalfAngle), cy + rOuter * Math.sin(a - toothHalfAngle)],
      [cx + rOuter * Math.cos(a + toothHalfAngle), cy + rOuter * Math.sin(a + toothHalfAngle)],
      [cx + rInner * Math.cos(a + step / 2 - valleyHalfAngle), cy + rInner * Math.sin(a + step / 2 - valleyHalfAngle)],
      [cx + rInner * Math.cos(a + step / 2 + valleyHalfAngle), cy + rInner * Math.sin(a + step / 2 + valleyHalfAngle)],
    );
  }
  const n = pts.length;
  let d = "";
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - 1 + n) % n];
    const curr = pts[i];
    const next = pts[(i + 1) % n];
    const dx1 = prev[0] - curr[0], dy1 = prev[1] - curr[1], len1 = Math.hypot(dx1, dy1);
    const dx2 = next[0] - curr[0], dy2 = next[1] - curr[1], len2 = Math.hypot(dx2, dy2);
    const k1 = Math.min(corner, len1 * 0.42), k2 = Math.min(corner, len2 * 0.42);
    const p1 = [curr[0] + (dx1 / len1) * k1, curr[1] + (dy1 / len1) * k1];
    const p2 = [curr[0] + (dx2 / len2) * k2, curr[1] + (dy2 / len2) * k2];
    d += (i === 0 ? "M" : "L") + `${r3(p1[0])} ${r3(p1[1])}Q${r3(curr[0])} ${r3(curr[1])} ${r3(p2[0])} ${r3(p2[1])}`;
  }
  return d + "Z";
}

export function wrapSvg(body, { size = 16, strokeWidth = size === 24 ? STROKE_24 : STROKE_16 } = {}) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" fill="none" stroke="currentColor" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">${body}</svg>\n`;
}
```

## Sizes

- **Primary UI (`16×16` canvas, `stroke-width="1.25"`):** rendered at `16px` (`h-4 w-4`) in topbar, composer controls, settings navigation, and buttons; at `14px` (`h-3.5 w-3.5`) in menus, badges, chips, and list rows; at `12px` (`h-3 w-3`) for compact inline indicators and chevrons. Gaps are tested at `16px` (and dense badges/files checked at `14px`).
- **Large UI (`24×24` canvas, `stroke-width="1.5"`):** dedicated drawings in `webui/src/icons/svg-24/` for icons rendered at `24px–28px` (`h-6 w-6` / `h-7 w-7`): `archive`, `archive-restore`, `bot`, `composer-send`, `composer-stop`, `composer-voice`, `conversation`, `file-text`, `image`, `image-plus`, `mail`, `plug-zap`, `plus`, `video`.
- **Display size unification:** `WorkspaceTopBar` utility buttons were unified from patchwork `14px / 14.5px / 15px / 15.5px / 16px` overrides to a uniform `16px` (`h-4 w-4`) because every icon now shares calibrated optical keyshapes on `16×16`.

## Shared parts

- **Squircle container (`11×11`):** `squircle(2.5, 2.5, 11, 11, 2.8, 0.7)` — shared by `clock-box` (`automations`), `overview`, `app-actions`, `stop`, `square`.
- **Document / file page (`16×16`):** folded-corner page spanning `x=3.5..12.5`, `y=2..14`, corner fold from `(9, 2)` to `(12.5, 5.5)` with `M9 2H5.25C4.1 2 3.5 2.6 3.5 3.75V12.25C3.5 13.4 4.1 14 5.25 14H10.75C11.9 14 12.5 13.4 12.5 12.25V5.5L9 2Z` and fold crease `M9 2V4.5C9 5.1 9.4 5.5 10 5.5H12.5` — shared verbatim by every `file-*` icon (`file`, `file-text`, `file-code`, `file-json`, `file-image`, `file-video`, `file-audio`, `file-archive`, `file-spreadsheet`, `file-chart`, `file-search`).
- **Speech bubble (`16×16`):** `M4.5 3.15H11.5C12.9 3.15 13.5 3.75 13.5 5.15V10.35C13.5 11.75 12.9 12.35 11.5 12.35H6.25L3.35 13.95V12.15C2.8 11.75 2.5 11.15 2.5 10.35V5.15C2.5 3.75 3.1 3.15 4.5 3.15Z` — shared by `conversation`, `new-chat`, `temporary-chat`, `task-message`, `message-more`.
- **Folder (`16×16`):** `M2.5 4.5C2.5 3.55 3.05 3 4 3H6.4L7.75 4.5H12C12.95 4.5 13.5 5.05 13.5 6V11.5C13.5 12.45 12.95 13 12 13H4C3.05 13 2.5 12.45 2.5 11.5V4.5Z` — shared by `folder`, `folder-open`, `folder-search`, `file-list`.
- **Status circle (`16×16`):** `circle cx="8" cy="8" r="5.65"` — shared by `about`/`info`, `help`, `task-completed`, `task-cancelled`, `task-interrupted`, `task-error`, `task-queued`, `pause-circle`, `play-circle`, `goal`, `circle`.
- **Calendar frame (`16×16`):** `x=2.5..13.5`, `y=3.5..13.5`, header divider `y=6.5`, binding pins at `x=5.5` and `x=10.5` (`y=1.8..3.5`) — shared by `calendar` and `calendar-clock`.
- **Arrow / chevron primitives (`16×16`):** single canonical right-pointing chevron (`M6.25 4.25L10 8L6.25 11.75`) and optically centered right-pointing arrow (`M2.5 8H12.5M8.75 4.25L12.5 8L8.75 11.75`), rotated by `90° / 180° / 270°` for up/down/left variants.

## Decisions

- **No `<mask>` or `<clipPath>` anywhere (including `ThemeToggleIcon`):** avoids duplicate SVG ID failures when icons inline twice or sit in hidden containers. `ThemeToggleIcon` cross-fades and rotates the `sun` and `moon` paths cleanly on `16×16` at `stroke-width="1.25"`.
- **Settings gear stays 6-tooth mathematically symmetric `<path>` + independent `<circle cx="8" cy="8" r="1.8">`:** required so `.icon-action:hover [data-product-icon="settings"] > path` rotates smoothly 90° around the fixed center hub without wobble (covered by `webui/browser/product-icons.spec.ts`).
- **Official brand marks excluded:** GitHub Invertocat in `AboutSettingsView.tsx`, model provider logos in `webui/src/assets/providers/`, and chat channel brand logos in `webui/public/brand/channels/` remain official marks outside this set.
- **Merged duplicates:** 20 overlapping `lucide-react` / `product-icons` concepts (`Search`/`SearchIcon`, `Archive`/`ArchiveIcon`, `Pencil`/`EditIcon`, `SquarePen`/`ComposeIcon`, `AlertCircle`/`CircleAlert`/`ErrorTaskIcon`, `Clock`/`Clock3`/`QueuedTaskIcon`, `Layers`/`ModelsIcon`, `Zap`/`TriggerIcon`, `Wrench`/`ToolRunIcon`, `Info`/`AboutIcon`, `CircleHelp`/`HelpIcon`, `History`/`HistoryIcon`, `MessageSquare`/`MessageCircle`/`ConversationIcon`, `MessageCircleDashed`/`TemporaryChatIcon`, `Moon`/`Sun`) resolve to one canonical SVG per concept.

## Neighbors

Always render new `16×16` icons beside `apps.svg`, `search.svg`, and `settings.svg` on a `16px` contact sheet (light and `--dark`) before adding them. Render new `24×24` icons beside `archive.svg`, `conversation.svg`, and `image.svg` from `svg-24/` at `24px`.
