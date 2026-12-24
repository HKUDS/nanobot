<script lang="ts">
  import Folder from '@lucide/svelte/icons/folder'
  import FolderOpen from '@lucide/svelte/icons/folder-open'
  import LockKeyhole from '@lucide/svelte/icons/lock-keyhole'
  import LockKeyholeOpen from '@lucide/svelte/icons/lock-keyhole-open'

  import Button from '#lib/components/ui/button.svelte'
  import DropdownMenu from '#lib/components/ui/dropdown-menu.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { MenuEntry } from '#lib/types/ui.js'
  import { fileName, samePath } from '#lib/utils/path.js'

  import type { WorkspaceScopePayload } from '../../../../../packages/client-core/sessions'
  import FolderDialog from './folder-dialog.svelte'

  interface Props {
    scope: WorkspaceScopePayload
    /**
     * The topic already belongs to a project and stays there.
     */
    settled?: boolean
    onScope: (scope: WorkspaceScopePayload) => void
  }

  let { scope, settled = false, onScope }: Props = $props()

  const host = getHost()

  const SHOWN = 6

  let browsing = $state(false)

  const controls = $derived(host().workspaces?.controls)
  const movable = $derived(
    !settled && controls?.can_change_project === true,
  )
  const projects = $derived.by(() => {
    const { favorite_projects: favourites = [], recent_projects = [] } =
      host().workspaces ?? {}
    const all = [
      { name: fileName(scope.project_path), path: scope.project_path },
      ...favourites,
      ...recent_projects,
    ]
    return all
      .filter(
        ({ path }, index) =>
          all.findIndex((other) => samePath(other.path, path)) === index,
      )
      .slice(0, SHOWN)
  })

  function move(path: string) {
    onScope({ project_path: path, access_mode: scope.access_mode })
  }

  const places = $derived.by((): MenuEntry[] => {
    if (!movable) return []
    return [
      { type: 'label', id: 'project', label: m.place_project() },
      ...projects.map(({ name, path }) => ({
        id: path,
        label: name,
        checked: samePath(path, scope.project_path),
        onSelect: () => move(path),
      })),
      {
        id: 'browse',
        label: m.place_browse(),
        icon: FolderOpen,
        onSelect: () => (browsing = true),
      },
      { type: 'separator', id: 'access' },
    ]
  })

  const items = $derived.by((): MenuEntry[] => {
    const access = (
      mode: WorkspaceScopePayload['access_mode'],
      label: string,
    ): MenuEntry => ({
      id: mode,
      label,
      checked: scope.access_mode === mode,
      onSelect: () =>
        onScope({ project_path: scope.project_path, access_mode: mode }),
    })
    return [
      ...places,
      { type: 'label', id: 'access-label', label: m.place_access() },
      access('restricted', m.place_restricted()),
      access('full', m.place_full()),
    ]
  })
</script>

<DropdownMenu {items} side="top" align="start">
  {#snippet trigger(props)}
    <Button
      {...props}
      variant="ghost"
      aria-label={m.place_label()}
      title={scope.project_path}
    >
      {#if movable}
        <Folder size={16} aria-hidden="true" />
        <span class="name">{fileName(scope.project_path)}</span>
      {:else if scope.access_mode === 'full'}
        <LockKeyholeOpen size={16} aria-hidden="true" />
        <span class="name">{m.place_full_short()}</span>
      {:else}
        <LockKeyhole size={16} aria-hidden="true" />
        <span class="name">{m.place_restricted_short()}</span>
      {/if}
    </Button>
  {/snippet}
</DropdownMenu>

{#if movable}
  <FolderDialog
    bind:open={browsing}
    from={scope.project_path}
    onChoose={move}
  />
{/if}

<style>
  @layer components {
    .name {
      max-width: 8rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;

      @container composer (width < 26rem) {
        display: none;
      }
    }
  }
</style>
