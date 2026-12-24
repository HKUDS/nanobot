<script lang="ts">
  import { page } from '$app/state'

  import ModelList from '#lib/components/models/model-list.svelte'
  import ProviderList from '#lib/components/models/provider-list.svelte'
</script>

<ModelList />
<ProviderList asked={page.url.searchParams.get('provider')} />
