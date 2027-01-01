import type { ActiveDialogue } from "@/hooks/use-active-dialogues";
import type { ActiveDialogueGroupBy } from "./active-panel-position";

export type ActiveDialogueStatus = ActiveDialogue["reason"];
export type SubmenuSide = "left" | "right";
type PointerPoint = { x: number; y: number };
export type SubmenuGraceIntent = { groupId: string; side: SubmenuSide; area: readonly PointerPoint[] };

const ACTIVE_DIALOGUE_STATUSES: readonly ActiveDialogueStatus[] = [
  "recovery", "running", "queued", "updated", "pinned", "recent", "viewed",
];
const NO_PROJECT_KEY = "";

export interface ActiveDialogueFilter {
  statuses: readonly ActiveDialogueStatus[];
  projects: readonly string[];
}
export const EMPTY_ACTIVE_DIALOGUE_FILTER: ActiveDialogueFilter = { statuses: [], projects: [] };

export type ProjectActivity = "running" | "updated" | null;
export type ActiveDialogueGroup =
  | { id: string; kind: "status"; status: ActiveDialogueStatus; label: string; items: ActiveDialogue[] }
  | { id: string; kind: "project"; projectKey: string; isGeneral: boolean; label: string; items: ActiveDialogue[]; needsAttention: boolean; activity: ProjectActivity };

function dialogueProjectKey(item: ActiveDialogue): string {
  return item.projectKey || (item.projectName ? `name:${item.projectName}` : NO_PROJECT_KEY);
}

function generalLast<T>(projects: Map<string, T>) {
  const general = projects.get(NO_PROJECT_KEY);
  if (general) {
    projects.delete(NO_PROJECT_KEY);
    projects.set(NO_PROJECT_KEY, general);
  }
  return projects;
}

export function countActiveFilters(filter: ActiveDialogueFilter): number {
  return filter.statuses.length + filter.projects.length;
}

export function toggleFilterValue<T>(values: readonly T[], value: T): T[] {
  return values.includes(value) ? values.filter((v) => v !== value) : [...values, value];
}

function matches(values: readonly string[], value: string) {
  return !values.length || values.includes(value);
}

export function filterActiveDialogues(items: readonly ActiveDialogue[], filter: ActiveDialogueFilter): ActiveDialogue[] {
  if (!countActiveFilters(filter)) return [...items];
  return items.filter(item => matches(filter.statuses, item.reason) && matches(filter.projects, dialogueProjectKey(item)));
}

export function getActiveDialogueFilterFacets(
  items: readonly ActiveDialogue[],
  filter: ActiveDialogueFilter,
  generalLabel: string,
) {
  const counts = new Map<ActiveDialogueStatus, number>();
  const projects = new Map<string, { key: string; label: string; isGeneral: boolean; count: number }>();
  function project(key: string, label: string) {
    const existing = projects.get(key);
    if (existing) return existing;
    const isGeneral = key === NO_PROJECT_KEY;
    const option = { key, label: isGeneral ? generalLabel : label, isGeneral, count: 0 };
    projects.set(key, option);
    return option;
  }

  for (const item of items) {
    const key = dialogueProjectKey(item);
    const option = project(key, item.projectName || key);
    if (matches(filter.statuses, item.reason)) option.count++;
    const count = counts.get(item.reason) ?? 0;
    counts.set(item.reason, matches(filter.projects, key) ? count + 1 : count);
  }
  for (const key of filter.projects) project(key, key.replace(/^name:/, ""));
  const statusOptions = ACTIVE_DIALOGUE_STATUSES
    .filter(status => counts.has(status) || filter.statuses.includes(status))
    .map(status => ({ status, count: counts.get(status) ?? 0 }));
  return { statusOptions, projectOptions: [...generalLast(projects).values()] };
}

function buckets<K>(items: readonly ActiveDialogue[], keyOf: (item: ActiveDialogue) => K) {
  const map = new Map<K, ActiveDialogue[]>();
  for (const item of items) {
    const key = keyOf(item);
    const rows = map.get(key);
    if (rows) rows.push(item);
    else map.set(key, [item]);
  }
  return map;
}

export function splitGroups(items: readonly ActiveDialogue[]) {
  const groups = buckets(items, item => item.workbenchTabKey || "");
  for (const [key, group] of groups) if (!key || group.length < 2) groups.delete(key);
  return groups;
}

export function splitStatus(items: readonly ActiveDialogue[]) {
  return ACTIVE_DIALOGUE_STATUSES.find(status => items.some(item => item.reason === status))!;
}

export function buildActiveDialogueGroups(
  items: readonly ActiveDialogue[],
  groupBy: Exclude<ActiveDialogueGroupBy, "none">,
  labels: { statusLabel(status: ActiveDialogueStatus): string; generalLabel: string },
  allItems: readonly ActiveDialogue[],
): ActiveDialogueGroup[] {
  if (groupBy === "status") {
    const map = buckets(items, item => item.reason);
    return ACTIVE_DIALOGUE_STATUSES.flatMap((status) => {
      const rows = map.get(status);
      return rows?.length ? [{ id: `status:${status}`, kind: "status", status, label: labels.statusLabel(status), items: rows }] : [];
    });
  }

  const activity = new Map<string, ProjectActivity>();
  for (const item of allItems) {
    const key = dialogueProjectKey(item);
    if (item.running || item.reason === "running") activity.set(key, "running");
    else if ((item.unread || item.reason === "updated") && activity.get(key) !== "running") activity.set(key, "updated");
  }
  const groups = generalLast(buckets(items, dialogueProjectKey));
  return Array.from(groups, ([key, rows]) => ({
    id: `project:${key}`,
    kind: "project",
    projectKey: key,
    isGeneral: key === NO_PROJECT_KEY,
    label: key === NO_PROJECT_KEY ? labels.generalLabel : rows[0].projectName || key,
    items: rows,
    needsAttention: rows.some(({ reason }) => reason === "recovery" || reason === "updated"),
    activity: activity.get(key) ?? null,
  }));
}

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
