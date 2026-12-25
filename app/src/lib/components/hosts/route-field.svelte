<script lang="ts">
  import Field from '#lib/components/settings/field.svelte'
  import Select from '#lib/components/ui/select.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import type { Hosts } from '#lib/state/hosts.svelte.js'
  import type { SavedHost } from '#lib/types/hosts.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { codeOf, hostProblem } from '#lib/utils/host-problem.js'

  interface Props {
    hosts: Hosts
    host: SavedHost
  }

  let { hosts, host }: Props = $props()

  /**
   * It has a route, but nobody remembers whose it was.
   */
  const SAVED = 'saved'

  let route = $derived(host.ssh_config ? SAVED : '')
  const options = $derived([
    { value: '', label: m.host_route_direct() },
    ...(host.ssh_config
      ? [{ value: SAVED, label: m.host_route_saved() }]
      : []),
    ...hosts.saved
      .filter(({ paired }) => !paired)
      .map(({ id, name }) => ({ value: id, label: name })),
  ])

  function take(next: string) {
    const before = route
    route = next
    if (next === SAVED) return
    void attempt(async () => {
      try {
        hosts.take(await hosts.api.route(host.id, next))
      } catch (error) {
        route = before
        throw new Error(hostProblem(codeOf(error)), { cause: error })
      }
    })
  }
</script>

<Field label={m.host_route()} hint={m.host_route_text()}>
  <Select
    value={route}
    {options}
    aria-label={m.host_route()}
    onValueChange={take}
  />
</Field>
