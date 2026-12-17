import type { WorkspaceScopePayload } from "../../../../packages/client-core/sessions";

export type WebuiDefaultAccessMode = "default" | "full";

export interface ProjectDirectory {
  name: string;
  path: string;
}

export interface WorkspaceDirectoriesPayload {
  partial?: boolean;
  path: string;
  parent: string | null;
  entries: ProjectDirectory[];
  truncated: boolean;
  host: string;
  platform: string;
}

export interface WorkspacesPayload {
  schema_version: number;
  default_access_mode: WebuiDefaultAccessMode;
  default_scope: WorkspaceScopePayload;
  recent_projects?: ProjectDirectory[];
  favorite_projects?: ProjectDirectory[];
  host?: { name: string; platform: string };
  locations?: { home: string; desktop: string | null; drives: (ProjectDirectory & { fixed: boolean })[] };
  controls: {
    can_change_project: boolean;
    can_browse_directories?: boolean;
    can_resolve_project?: boolean;
    can_manage_favorites?: boolean;
  };
}

export type SidebarDensity = "comfortable" | "compact";
export type SidebarSortMode = "updated_desc" | "created_desc" | "title_asc" | "manual";
export type WorkbenchLayout = "columns" | "rows" | "grid" | "bsp" | "main-stack";

export interface WorkbenchTabState {
  explicit: boolean;
  title: string | null;
  paneKeys: string[];
  layoutPaneKeys: string[];
  layout: WorkbenchLayout;
  splitRatios: number[];
}

export interface WorkbenchState {
  version: 1;
  tabs: Record<string, WorkbenchTabState>;
}

export interface SidebarViewState {
  density: SidebarDensity;
  show_archived: boolean;
  sort: SidebarSortMode;
}

export interface SidebarStatePayload {
  schema_version: number;
  pinned_keys: string[];
  session_order: string[];
  title_overrides: Record<string, string>;
  project_name_overrides: Record<string, string>;
  tags_by_key: Record<string, string[]>;
  collapsed_groups: Record<string, boolean>;
  workbench: WorkbenchState;
  view: SidebarViewState;
  updated_at?: string | null;
}
