import { getAgentPluginPackageName } from "@/lib/plugin-status";
import type { AgentPluginRuntimeServiceInfo, McpPresetInfo } from "@/lib/types";

export interface AuthorizedPluginViewEntry {
  key: string;
  plugin: string;
  displayName: string;
  viewId: string;
  viewTitle: string;
  fingerprint: string;
  fingerprintChanged: boolean;
  logoUrl?: string | null;
  brandColor?: string | null;
}

export interface BackgroundServiceEntry {
  plugin: string;
  presetName: string;
  displayName: string;
  description: string;
  fingerprint: string;
  logoUrl?: string | null;
  brandColor?: string | null;
  service: AgentPluginRuntimeServiceInfo;
}

export interface PluginStageSize {
  width: number;
  height: number;
}

export interface StageRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export interface PluginRailLayout {
  orientation: "vertical" | "horizontal";
  top: number;
  maxHeight: number;
  handleTop: number;
}

export interface OpenPluginWindow {
  key: string;
  plugin: string;
  displayName: string;
  viewId: string;
  viewTitle: string;
  fingerprint: string;
  logoUrl?: string | null;
  brandColor?: string | null;
  mode: "open" | "minimized";
  x: number;
  y: number;
  width: number;
  height: number;
  /** Target geometry preserved across temporary viewport shrinks (e.g. phone rotation). */
  preferredX: number;
  preferredY: number;
  preferredWidth: number;
  preferredHeight: number;
}

export interface PluginWindowManagerState {
  windows: OpenPluginWindow[];
  zOrder: string[];
}

export const INITIAL_PLUGIN_WINDOW_STATE: PluginWindowManagerState = {
  windows: [],
  zOrder: [],
};

export const NARROW_STAGE_BREAKPOINT = 720;
export const PLUGIN_WINDOW_HEADER_HEIGHT = 44;
const RAIL_RIGHT_RESERVE_DESKTOP = 84;
const RAIL_RIGHT_RESERVE_NARROW = 74;
const TOP_SAFE_INSET = 56;
const BOTTOM_SAFE_INSET = 16;
const NARROW_COMPOSER_RESERVE = 112;
const RAIL_BOTTOM_SAFE_INSET = 12;
const RAIL_OBSTACLE_GAP = 12;
const RAIL_HORIZONTAL_HEIGHT = 54;
const RAIL_HANDLE_WIDTH = 24;
const RAIL_HANDLE_HEIGHT = 80;

export function estimateVerticalRailHeight(shortcutCount: number): number {
  const clamped = Math.max(0, Math.min(6, shortcutCount));
  // Padding/border (~16) + All button (~46) + Fold button (~32) + shortcuts (54 each + divider 13).
  return 94 + (clamped > 0 ? clamped * 54 + 13 : 4);
}

function resolveBandPlacement(
  stageH: number,
  itemHeight: number,
  itemLeft: number,
  itemRight: number,
  obstacles: readonly StageRect[],
): {
  fits: boolean;
  top: number;
  maxHeight: number;
  aboveTop: number;
  aboveSpace: number;
  belowTop: number;
  belowSpace: number;
} {
  const usableBottom = Math.max(TOP_SAFE_INSET + 40, stageH - RAIL_BOTTOM_SAFE_INSET);
  const fullSpace = Math.max(40, usableBottom - TOP_SAFE_INSET);
  const maxTop = Math.max(TOP_SAFE_INSET, usableBottom - itemHeight);
  const centered = Math.min(maxTop, Math.max(TOP_SAFE_INSET, Math.round((stageH - itemHeight) / 2)));

  const overlapping = obstacles.filter(
    (obs) =>
      obs.right > obs.left
      && obs.bottom > obs.top
      && obs.left < itemRight + RAIL_OBSTACLE_GAP
      && obs.right > itemLeft - RAIL_OBSTACLE_GAP,
  );

  if (!overlapping.length) {
    return {
      fits: true,
      top: centered,
      maxHeight: fullSpace,
      aboveTop: TOP_SAFE_INSET,
      aboveSpace: fullSpace,
      belowTop: TOP_SAFE_INSET,
      belowSpace: 0,
    };
  }

  const blockTop = Math.min(...overlapping.map((obs) => obs.top)) - RAIL_OBSTACLE_GAP;
  const blockBottom = Math.max(...overlapping.map((obs) => obs.bottom)) + RAIL_OBSTACLE_GAP;

  const aboveTop = TOP_SAFE_INSET;
  const aboveBottom = Math.max(aboveTop, Math.min(usableBottom, blockTop));
  const aboveSpace = Math.max(0, aboveBottom - aboveTop);

  const belowTop = Math.min(usableBottom, Math.max(TOP_SAFE_INSET, blockBottom));
  const belowBottom = usableBottom;
  const belowSpace = Math.max(0, belowBottom - belowTop);

  // Already clear at default centered position: keep natural centered feel.
  if (centered + itemHeight <= blockTop) {
    return {
      fits: true,
      top: centered,
      maxHeight: Math.max(itemHeight, aboveSpace),
      aboveTop,
      aboveSpace,
      belowTop,
      belowSpace,
    };
  }
  if (centered >= blockBottom && centered + itemHeight <= usableBottom) {
    return {
      fits: true,
      top: centered,
      maxHeight: Math.max(itemHeight, belowSpace),
      aboveTop,
      aboveSpace,
      belowTop,
      belowSpace,
    };
  }

  // Prefer the clear band above the composer when the full rail fits; otherwise use the band below.
  if (aboveSpace >= itemHeight) {
    const top = Math.round(aboveTop + (aboveSpace - itemHeight) / 2);
    return {
      fits: true,
      top,
      maxHeight: aboveSpace,
      aboveTop,
      aboveSpace,
      belowTop,
      belowSpace,
    };
  }
  if (belowSpace >= itemHeight) {
    const top = Math.round(belowTop + (belowSpace - itemHeight) / 2);
    return {
      fits: true,
      top,
      maxHeight: belowSpace,
      aboveTop,
      aboveSpace,
      belowTop,
      belowSpace,
    };
  }

  return {
    fits: false,
    top: centered,
    maxHeight: Math.max(aboveSpace, belowSpace, 40),
    aboveTop,
    aboveSpace,
    belowTop,
    belowSpace,
  };
}

/**
 * Computes composer-avoidant rail and pull-handle placement within the chat stage.
 * Keeps the vertical rail centered on the right edge whenever clear, shifts into the
 * free vertical band above or below an overlapping composer (e.g. centered hero composer
 * on tablets/landscape phones), and switches to a compact right-aligned horizontal pill
 * in the free band when short screens cannot fit the full vertical rail without colliding.
 */
export function computePluginRailLayout(
  stage: PluginStageSize,
  railSize: { width: number; height: number },
  obstacles: readonly StageRect[],
  options: {
    rightInset?: number;
    hasOpenWindow?: boolean;
  } = {},
): PluginRailLayout {
  const stageW = Math.max(280, Math.round(stage.width || 960));
  const stageH = Math.max(280, Math.round(stage.height || 680));
  const rightInset = options.rightInset ?? 8;
  const railW = Math.max(48, Math.round(railSize.width || 60));
  const railH = Math.max(72, Math.round(railSize.height || 98));
  const railRight = stageW - rightInset;
  const railLeft = railRight - railW;

  const vertical = resolveBandPlacement(stageH, railH, railLeft, railRight, obstacles);
  const handleCheck = resolveBandPlacement(
    stageH,
    RAIL_HANDLE_HEIGHT,
    stageW - RAIL_HANDLE_WIDTH,
    stageW,
    obstacles,
  );
  const handleTop = handleCheck.fits
    ? handleCheck.top
    : handleCheck.belowSpace >= handleCheck.aboveSpace
      ? Math.max(
          TOP_SAFE_INSET,
          Math.min(
            stageH - RAIL_BOTTOM_SAFE_INSET - RAIL_HANDLE_HEIGHT,
            Math.round(handleCheck.belowTop + Math.max(0, handleCheck.belowSpace - RAIL_HANDLE_HEIGHT) / 2),
          ),
        )
      : TOP_SAFE_INSET;

  if (vertical.fits) {
    return {
      orientation: "vertical",
      top: vertical.top,
      maxHeight: vertical.maxHeight,
      handleTop,
    };
  }

  const useBelow = vertical.belowSpace >= vertical.aboveSpace;
  const bestBandTop = useBelow ? vertical.belowTop : vertical.aboveTop;
  const bestBandSpace = useBelow ? vertical.belowSpace : vertical.aboveSpace;

  if (!options.hasOpenWindow && bestBandSpace >= RAIL_HORIZONTAL_HEIGHT) {
    const top = Math.round(bestBandTop + (bestBandSpace - RAIL_HORIZONTAL_HEIGHT) / 2);
    return {
      orientation: "horizontal",
      top,
      maxHeight: bestBandSpace,
      handleTop,
    };
  }

  // Fallback when an open window occupies the main stage or viewport is extremely short:
  // clamp vertical rail strictly within the largest non-overlapping band.
  const clampedMaxH = Math.max(48, bestBandSpace);
  return {
    orientation: "vertical",
    top: bestBandTop,
    maxHeight: clampedMaxH,
    handleTop,
  };
}

export function pluginWindowKey(plugin: string, viewId: string): string {
  return `${plugin}\0${viewId}`;
}

export function extractAuthorizedPluginViews(
  presets: readonly McpPresetInfo[] | undefined,
): AuthorizedPluginViewEntry[] {
  if (!presets?.length) return [];
  const entries: AuthorizedPluginViewEntry[] = [];
  for (const preset of presets) {
    if (preset.source !== "agent-plugin" || !preset.webui_views?.length) continue;
    const plugin = getAgentPluginPackageName(preset);
    for (const view of preset.webui_views) {
      if (!view.authorized) continue;
      entries.push({
        key: pluginWindowKey(plugin, view.id),
        plugin,
        displayName: preset.display_name,
        viewId: view.id,
        viewTitle: view.title,
        fingerprint: preset.plugin_fingerprint ?? "",
        fingerprintChanged: Boolean(preset.webui_fingerprint_changed),
        logoUrl: preset.logo_url,
        brandColor: preset.brand_color,
      });
    }
  }
  return entries;
}

export function extractBackgroundServices(
  presets: readonly McpPresetInfo[] | undefined,
): BackgroundServiceEntry[] {
  if (!presets?.length) return [];
  const entries: BackgroundServiceEntry[] = [];
  for (const preset of presets) {
    if (preset.source !== "agent-plugin") continue;
    if (!preset.runtime_service?.declared) continue;
    if ((preset.webui_views?.length ?? 0) > 0) continue;
    const plugin = getAgentPluginPackageName(preset);
    entries.push({
      plugin,
      presetName: preset.name,
      displayName: preset.display_name,
      description: preset.description || preset.note || "",
      fingerprint: preset.plugin_fingerprint ?? "",
      logoUrl: preset.logo_url,
      brandColor: preset.brand_color,
      service: preset.runtime_service,
    });
  }
  return entries;
}

export function clampWindowGeometry(
  rect: { x: number; y: number; width: number; height: number },
  stage: PluginStageSize,
): { x: number; y: number; width: number; height: number } {
  const stageW = Math.max(280, Math.round(stage.width || 960));
  const stageH = Math.max(320, Math.round(stage.height || 680));
  const narrow = stageW < NARROW_STAGE_BREAKPOINT;
  const marginLeft = narrow ? 8 : 16;
  const marginRight = narrow ? RAIL_RIGHT_RESERVE_NARROW : RAIL_RIGHT_RESERVE_DESKTOP;
  const marginTop = TOP_SAFE_INSET;
  const marginBottom = BOTTOM_SAFE_INSET;

  const maxW = Math.max(200, stageW - marginLeft - marginRight);
  const maxH = Math.max(200, stageH - marginTop - marginBottom);
  const minW = Math.min(240, maxW);
  const minH = Math.min(220, maxH);
  const width = Math.min(Math.max(minW, Math.round(rect.width)), maxW);
  const height = Math.min(Math.max(minH, Math.round(rect.height)), maxH);

  const minX = marginLeft;
  const maxX = Math.max(minX, stageW - marginRight - width);
  const minY = marginTop;
  const maxY = Math.max(minY, stageH - marginBottom - height);

  return {
    x: Math.min(Math.max(Math.round(rect.x), minX), maxX),
    y: Math.min(Math.max(Math.round(rect.y), minY), maxY),
    width,
    height,
  };
}

export function computeInitialWindowGeometry(
  stage: PluginStageSize,
  existingCount: number,
): {
  x: number;
  y: number;
  width: number;
  height: number;
  preferredX: number;
  preferredY: number;
  preferredWidth: number;
  preferredHeight: number;
} {
  const stageW = Math.max(280, Math.round(stage.width || 960));
  const stageH = Math.max(320, Math.round(stage.height || 680));
  const narrow = stageW < NARROW_STAGE_BREAKPOINT;

  if (narrow) {
    const marginLeft = 8;
    const availW = Math.max(200, stageW - marginLeft - RAIL_RIGHT_RESERVE_NARROW);
    const preferredWidth = Math.min(340, availW);
    const comfortableTallSpace = Math.max(260, stageH - TOP_SAFE_INSET - NARROW_COMPOSER_RESERVE);
    const preferredHeight = Math.min(420, Math.max(340, Math.round(comfortableTallSpace * 0.62)));

    // Stagger vertically so multiple mobile windows expose each title bar while staying
    // clear of the right-edge rail and bottom chat composer.
    const slot = existingCount % 3;
    const secondOffset = Math.min(
      236,
      Math.max(PLUGIN_WINDOW_HEADER_HEIGHT + 12, comfortableTallSpace - preferredHeight),
    );
    const preferredY = slot === 0
      ? TOP_SAFE_INSET
      : slot === 1
        ? TOP_SAFE_INSET + secondOffset
        : TOP_SAFE_INSET + Math.round(secondOffset / 2);
    const preferredX = marginLeft;
    const clamped = clampWindowGeometry(
      { x: preferredX, y: preferredY, width: preferredWidth, height: preferredHeight },
      stage,
    );
    return {
      ...clamped,
      preferredX,
      preferredY,
      preferredWidth,
      preferredHeight,
    };
  }

  const offset = existingCount % 5;
  const preferredWidth = Math.min(460, Math.max(340, Math.round(stageW * 0.42)));
  const preferredHeight = Math.min(540, Math.max(420, Math.round(stageH * 0.68)));
  const preferredX = stageW - RAIL_RIGHT_RESERVE_DESKTOP - preferredWidth - offset * 48;
  const preferredY = TOP_SAFE_INSET + 12 + offset * PLUGIN_WINDOW_HEADER_HEIGHT;
  const clamped = clampWindowGeometry(
    { x: preferredX, y: preferredY, width: preferredWidth, height: preferredHeight },
    stage,
  );
  return {
    ...clamped,
    preferredX: clamped.x,
    preferredY: clamped.y,
    preferredWidth,
    preferredHeight,
  };
}

function bringToFrontZOrder(zOrder: string[], key: string): string[] {
  if (zOrder[zOrder.length - 1] === key) return zOrder;
  return [...zOrder.filter((item) => item !== key), key];
}

/**
 * Opens an authorized view as an independent floating window, or restores and brings
 * an already-open / minimized window to front WITHOUT changing its index in `windows`
 * (preserving iframe DOM identity and preventing reload).
 */
export function openOrFocusPluginWindow(
  state: PluginWindowManagerState,
  entry: AuthorizedPluginViewEntry,
  stage: PluginStageSize,
): PluginWindowManagerState {
  const existing = state.windows.find((win) => win.key === entry.key);
  if (existing) {
    const nextWindows = existing.mode === "minimized"
      ? state.windows.map((win) => (win.key === entry.key ? { ...win, mode: "open" as const } : win))
      : state.windows;
    return {
      windows: nextWindows,
      zOrder: bringToFrontZOrder(state.zOrder, entry.key),
    };
  }

  const geom = computeInitialWindowGeometry(stage, state.windows.length);
  const created: OpenPluginWindow = {
    key: entry.key,
    plugin: entry.plugin,
    displayName: entry.displayName,
    viewId: entry.viewId,
    viewTitle: entry.viewTitle,
    fingerprint: entry.fingerprint,
    logoUrl: entry.logoUrl,
    brandColor: entry.brandColor,
    mode: "open",
    ...geom,
  };
  return {
    windows: [...state.windows, created],
    zOrder: bringToFrontZOrder(state.zOrder, entry.key),
  };
}

export function focusPluginWindow(
  state: PluginWindowManagerState,
  key: string,
): PluginWindowManagerState {
  if (!state.windows.some((win) => win.key === key)) return state;
  const nextZ = bringToFrontZOrder(state.zOrder, key);
  return nextZ === state.zOrder ? state : { ...state, zOrder: nextZ };
}

export function minimizePluginWindow(
  state: PluginWindowManagerState,
  key: string,
): PluginWindowManagerState {
  let changed = false;
  const nextWindows = state.windows.map((win) => {
    if (win.key !== key || win.mode === "minimized") return win;
    changed = true;
    return { ...win, mode: "minimized" as const };
  });
  return changed ? { ...state, windows: nextWindows } : state;
}

export function closePluginWindow(
  state: PluginWindowManagerState,
  key: string,
): PluginWindowManagerState {
  if (!state.windows.some((win) => win.key === key)) return state;
  return {
    windows: state.windows.filter((win) => win.key !== key),
    zOrder: state.zOrder.filter((item) => item !== key),
  };
}

export function movePluginWindow(
  state: PluginWindowManagerState,
  key: string,
  x: number,
  y: number,
  stage: PluginStageSize,
): PluginWindowManagerState {
  let changed = false;
  const nextWindows = state.windows.map((win) => {
    if (win.key !== key) return win;
    const clamped = clampWindowGeometry({ x, y, width: win.width, height: win.height }, stage);
    if (
      clamped.x === win.x
      && clamped.y === win.y
      && clamped.width === win.width
      && clamped.height === win.height
      && clamped.x === win.preferredX
      && clamped.y === win.preferredY
    ) {
      return win;
    }
    changed = true;
    return {
      ...win,
      ...clamped,
      preferredX: clamped.x,
      preferredY: clamped.y,
    };
  });
  return changed ? { ...state, windows: nextWindows } : state;
}

/**
 * Re-clamps all windows from their preferred geometry so temporary shrinking on
 * short/narrow viewports (e.g. rotating to 844x390) restores cleanly when space returns.
 */
export function clampAllPluginWindows(
  state: PluginWindowManagerState,
  stage: PluginStageSize,
): PluginWindowManagerState {
  if (!state.windows.length) return state;
  let changed = false;
  const nextWindows = state.windows.map((win) => {
    const clamped = clampWindowGeometry(
      {
        x: win.preferredX,
        y: win.preferredY,
        width: win.preferredWidth,
        height: win.preferredHeight,
      },
      stage,
    );
    if (clamped.x === win.x && clamped.y === win.y && clamped.width === win.width && clamped.height === win.height) {
      return win;
    }
    changed = true;
    return { ...win, ...clamped };
  });
  return changed ? { ...state, windows: nextWindows } : state;
}

/**
 * Reconciles all open AND minimized windows against the latest authorized catalog.
 * Any window whose view was revoked, removed, or whose package fingerprint changed
 * is immediately dropped so its component unmounts and revokes its bridge.
 */
export function reconcileWindowsWithCatalog(
  state: PluginWindowManagerState,
  authorizedViews: readonly AuthorizedPluginViewEntry[],
): PluginWindowManagerState {
  if (!state.windows.length) return state;
  const byKey = new Map(authorizedViews.map((entry) => [entry.key, entry]));
  let changed = false;
  const surviving: OpenPluginWindow[] = [];
  for (const win of state.windows) {
    const current = byKey.get(win.key);
    if (!current || current.fingerprintChanged) {
      changed = true;
      continue;
    }
    if (win.fingerprint && current.fingerprint && win.fingerprint !== current.fingerprint) {
      changed = true;
      continue;
    }
    if (
      win.displayName !== current.displayName
      || win.viewTitle !== current.viewTitle
      || win.logoUrl !== current.logoUrl
      || win.brandColor !== current.brandColor
    ) {
      changed = true;
      surviving.push({
        ...win,
        displayName: current.displayName,
        viewTitle: current.viewTitle,
        logoUrl: current.logoUrl,
        brandColor: current.brandColor,
      });
    } else {
      surviving.push(win);
    }
  }
  if (!changed) return state;
  const survivingKeys = new Set(surviving.map((win) => win.key));
  return {
    windows: surviving,
    zOrder: state.zOrder.filter((key) => survivingKeys.has(key)),
  };
}
