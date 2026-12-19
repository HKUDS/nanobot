import { useCallback } from "react";
import { useWorkspaceBrowser } from "@/hooks/useWorkspaceBrowser";
import { isLocalAttachment } from "../../../../packages/client-events/attachments";
import type { WorkspaceScopePayload, ProjectDirectory } from "@/lib/types";
import { useClient } from "@/providers/ClientProvider";

export function useThreadWorkspace(chatId: string | null, channelSession: boolean, workspaceScope: WorkspaceScopePayload | null) {
  const { client, getToken } = useClient();
  const favoriteWorkspaceProject = useCallback(
    async (path: string, pinned: boolean) => {
      const response = await client.requestMutation<{ favorite_projects: ProjectDirectory[] }>("workspace.favorite", { path, pinned });
      return response.favorite_projects;
    },
    [client],
  );
  const resolveWorkspaceProject = useCallback(
    (path: string) => client.requestMutation<ProjectDirectory>("workspace.resolve_project", { path }),
    [client],
  );
  const { loadWorkspaceProjects, browseWorkspaceDirectories } = useWorkspaceBrowser(getToken);
  const inspectAttachment = useCallback(async (path: string) => {
    const result = await client.requestMutation("attachment.inspect", {
      chat_id: chatId, path, ...(!channelSession && workspaceScope ? { workspace_scope: workspaceScope } : {}),
    });
    if (!isLocalAttachment(result)) throw new Error("Invalid attachment metadata");
    return result;
  }, [channelSession, chatId, client, workspaceScope]);

  return {
    favoriteWorkspaceProject, resolveWorkspaceProject, loadWorkspaceProjects,
    browseWorkspaceDirectories, inspectAttachment,
  };
}
