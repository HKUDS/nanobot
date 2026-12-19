import { useCallback } from "react";

import { fetchWorkspaceDirectories, fetchWorkspaces } from "@/lib/api";
import type { BrowseWorkspaceDirectories } from "@/lib/workspace";

export function useWorkspaceBrowser(getToken: () => string) {
  const loadWorkspaceProjects = useCallback(() => fetchWorkspaces(getToken(), { locations: true }), [getToken]);
  const browseWorkspaceDirectories = useCallback<BrowseWorkspaceDirectories>(
    (path, query, showHidden, allowPartial) => fetchWorkspaceDirectories(getToken(), path, query, showHidden, allowPartial),
    [getToken],
  );
  return { loadWorkspaceProjects, browseWorkspaceDirectories };
}
