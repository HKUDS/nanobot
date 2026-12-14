import type { ActiveDialogue } from "@/hooks/use-active-dialogues";
import type { ActiveDialogueGroupBy } from "./active-panel-position";

export type ActiveDialogueStatus = ActiveDialogue["reason"];
export type SubmenuSide = "left" | "right";
export type PointerPoint = { x: number; y: number };
export type SubmenuGraceIntent = { groupId: string; side: SubmenuSide; area: readonly PointerPoint[] };

export const ACTIVE_DIALOGUE_STATUSES: readonly ActiveDialogueStatus[] = [
  "recovery", "running", "queued", "updated", "pinned", "recent", "viewed",
];
export const NO_PROJECT_KEY = "";

export interface ActiveDialogueFilter {
  statuses: readonly ActiveDialogueStatus[];
  projects: readonly string[];
}
export const EMPTY_ACTIVE_DIALOGUE_FILTER: ActiveDialogueFilter = { statuses: [], projects: [] };

export type ProjectActivity = "running" | "updated" | null;
export type ActiveDialogueGroup =
  | { id: string; kind: "status"; status: ActiveDialogueStatus; label: string; items: ActiveDialogue[] }
  | { id: string; kind: "project"; projectKey: string; isGeneral: boolean; label: string; items: ActiveDialogue[]; needsAttention: boolean; activity: ProjectActivity };

export function dialogueNeedsAttention(reason: ActiveDialogueStatus): boolean {
  return reason === "recovery" || reason === "updated";
}

export function dialogueProjectKey(item: Pick<ActiveDialogue, "projectKey" | "projectName">): string {
  return item.projectKey || (item.projectName ? `name:${item.projectName}` : NO_PROJECT_KEY);
}

export function countActiveFilters(filter: ActiveDialogueFilter): number {
  return filter.statuses.length + filter.projects.length;
}

export function toggleFilterValue<T>(values: readonly T[], value: T): T[] {
  return values.includes(value) ? values.filter((v) => v !== value) : [...values, value];
}

const matchesStatus = (item: ActiveDialogue, statuses: readonly ActiveDialogueStatus[]) =>
  statuses.length === 0 || statuses.includes(item.reason);
const matchesProject = (item: ActiveDialogue, projects: readonly string[]) =>
  projects.length === 0 || projects.includes(dialogueProjectKey(item));

/** Union within the same dimension, intersection across dimensions; preserves feed order. */
export function filterActiveDialogues(items: readonly ActiveDialogue[], filter: ActiveDialogueFilter): ActiveDialogue[] {
  if (!countActiveFilters(filter)) return [...items];
  return items.filter((item) => matchesStatus(item, filter.statuses) && matchesProject(item, filter.projects));
}

/** Faceted counts reflect the other dimension's selection while preserving multi-select within a dimension. */
export function getActiveDialogueFilterFacets(
  items: readonly ActiveDialogue[],
  filter: ActiveDialogueFilter,
  generalLabel: string,
) {
  const presentStatuses = new Set<ActiveDialogueStatus>();
  const statusCounts = new Map<ActiveDialogueStatus, number>();
  const projectNames = new Map<string, string>();
  const projectCounts = new Map<string, number>();
  let hasGeneral = false;

  for (const item of items) {
    presentStatuses.add(item.reason);
    const key = dialogueProjectKey(item);
    if (key === NO_PROJECT_KEY) hasGeneral = true;
    else if (!projectNames.has(key)) projectNames.set(key, item.projectName || key);
    if (matchesProject(item, filter.projects)) statusCounts.set(item.reason, (statusCounts.get(item.reason) ?? 0) + 1);
    if (matchesStatus(item, filter.statuses)) projectCounts.set(key, (projectCounts.get(key) ?? 0) + 1);
  }

  const statusOptions = ACTIVE_DIALOGUE_STATUSES
    .filter((status) => presentStatuses.has(status) || filter.statuses.includes(status))
    .map((status) => ({ status, count: statusCounts.get(status) ?? 0 }));

  for (const key of filter.projects) {
    if (key !== NO_PROJECT_KEY && !projectNames.has(key)) {
      projectNames.set(key, key.startsWith("name:") ? key.slice(5) : key);
    }
  }
  const projectOptions = Array.from(projectNames, ([key, label]) => ({
    key, label, isGeneral: false, count: projectCounts.get(key) ?? 0,
  }));
  if (hasGeneral || filter.projects.includes(NO_PROJECT_KEY)) {
    projectOptions.push({ key: NO_PROJECT_KEY, label: generalLabel, isGeneral: true, count: projectCounts.get(NO_PROJECT_KEY) ?? 0 });
  }
  return { statusOptions, projectOptions };
}

export function buildActiveDialogueGroups(
  items: readonly ActiveDialogue[],
  groupBy: Exclude<ActiveDialogueGroupBy, "none">,
  labels: { statusLabel(status: ActiveDialogueStatus): string; generalLabel: string },
  allItems: readonly ActiveDialogue[],
): ActiveDialogueGroup[] {
  if (groupBy === "status") {
    const map = new Map<ActiveDialogueStatus, ActiveDialogue[]>();
    for (const item of items) (map.get(item.reason) ?? map.set(item.reason, []).get(item.reason)!).push(item);
    return ACTIVE_DIALOGUE_STATUSES.flatMap((status) => {
      const rows = map.get(status);
      return rows?.length ? [{ id: `status:${status}`, kind: "status", status, label: labels.statusLabel(status), items: rows }] : [];
    });
  }

  // Filtering changes the displayed rows, not the project's activity.
  const activity = new Map<string, ProjectActivity>();
  for (const item of allItems) {
    const key = dialogueProjectKey(item);
    if (item.running || item.reason === "running") activity.set(key, "running");
    else if ((item.unread || item.reason === "updated") && activity.get(key) !== "running") activity.set(key, "updated");
  }
  const map = new Map<string, { label: string; isGeneral: boolean; items: ActiveDialogue[] }>();
  for (const item of items) {
    const key = dialogueProjectKey(item);
    const existing = map.get(key);
    if (existing) existing.items.push(item);
    else map.set(key, { label: key === NO_PROJECT_KEY ? labels.generalLabel : (item.projectName || key), isGeneral: key === NO_PROJECT_KEY, items: [item] });
  }
  const groups: ActiveDialogueGroup[] = [];
  for (const [key, bucket] of map) {
    if (!bucket.isGeneral) {
      groups.push({
        id: `project:${key}`,
        kind: "project",
        projectKey: key,
        isGeneral: false,
        label: bucket.label,
        items: bucket.items,
        needsAttention: bucket.items.some((item) => dialogueNeedsAttention(item.reason)),
        activity: activity.get(key) ?? null,
      });
    }
  }
  const general = map.get(NO_PROJECT_KEY);
  if (general) {
    groups.push({
      id: `project:${NO_PROJECT_KEY}`,
      kind: "project",
      projectKey: NO_PROJECT_KEY,
      isGeneral: true,
      label: general.label,
      items: general.items,
      needsAttention: general.items.some((item) => dialogueNeedsAttention(item.reason)),
      activity: activity.get(NO_PROJECT_KEY) ?? null,
    });
  }
  return groups;
}

/** 5-point safe polygon from trigger exit point to open submenu corners for diagonal pointer sweeps. */
export function createSubmenuGraceArea(
  exitPoint: PointerPoint,
  rect: Pick<DOMRect, "left" | "right" | "top" | "bottom">,
  side: SubmenuSide,
): PointerPoint[] {
  const right = side === "right";
  const near = right ? rect.left : rect.right;
  const far = right ? rect.right : rect.left;
  return [
    { x: exitPoint.x, y: exitPoint.y },
    { x: near, y: rect.top - 4 },
    { x: far, y: rect.top - 4 },
    { x: far, y: rect.bottom + 4 },
    { x: near, y: rect.bottom + 4 },
  ];
}

export function isPointInPolygon(point: PointerPoint, polygon: readonly PointerPoint[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = [polygon[i].x, polygon[i].y];
    const [xj, yj] = [polygon[j].x, polygon[j].y];
    if ((yi > point.y) !== (yj > point.y) && point.x < ((xj - xi) * (point.y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
