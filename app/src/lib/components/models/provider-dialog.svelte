<script lang="ts">
  import { testProvider } from '#lib/api/models.js'
  import Field from '#lib/components/settings/field.svelte'
  import PlainField from '#lib/components/settings/plain-field.svelte'
  import Button from '#lib/components/ui/button.svelte'
  import Collapsible from '#lib/components/ui/collapsible.svelte'
  import Dialog from '#lib/components/ui/dialog.svelte'
  import Select from '#lib/components/ui/select.svelte'
  import Switch from '#lib/components/ui/switch.svelte'
  import { m } from '#lib/paraglide/messages.js'
  import { getHost } from '#lib/state/host.svelte.js'
  import type { ProviderForm } from '#lib/state/provider-form.svelte.js'
  import type { ProviderConnectionTestPayload } from '#lib/types/models.js'
  import type { ProviderEndpoint } from '#lib/types/settings.js'
  import { attempt } from '#lib/utils/attempt.js'
  import { apiOptions } from '#lib/utils/request-api.js'

  import ProviderMark from './provider-mark.svelte'

  interface Props {
    form: ProviderForm | undefined
    /**
     * With what was saved, if it was.
     */
    onClose: (saved?: ProviderForm) => void
  }

  let { form, onClose }: Props = $props()

  const THINKING = ['thinking_type', 'enable_thinking', 'reasoning_split']
  const EVERYTHING = [
    'extra_headers',
    'extra_query',
    'extra_body',
    'use_proxy',
    'thinking_style',
  ]

  const host = getHost()
  const row = $derived(form?.row)
  const endpoints = $derived(row?.endpoint_presets?.choices ?? [])
  const extras = $derived<readonly string[]>(
    row ? (row.advanced_fields ?? []) : EVERYTHING,
  )
  const apis = $derived(
    row
      ? row.adapter_request_apis
      : (['chat_completions', 'responses', 'anthropic_messages'] as const),
  )
  const signsIn = $derived(row?.auth_type === 'oauth')

  let busy = $state<'saving' | 'testing'>()
  let outcome = $derived.by<ProviderConnectionTestPayload | undefined>(
    () => {
      void form
      return undefined
    },
  )

  const REGIONS: Record<string, () => string> = {
    cn: m.provider_region_cn,
    global: m.provider_region_global,
    us: m.provider_region_us,
    eu: m.provider_region_eu,
  }

  function endpointName({ region, plan }: ProviderEndpoint): string {
    const place = REGIONS[region]?.() ?? region
    return (
      [place, plan].filter(Boolean).join(' · ') || m.provider_standard()
    )
  }

  function verdict(result: ProviderConnectionTestPayload): string {
    if (result.verification === 'reachable') return m.provider_test_reach()
    if (result.ok) {
      return m.provider_test_ok({ count: result.model_count })
    }
    return result.status === 'auth_error'
      ? m.provider_test_key()
      : (result.message ?? m.provider_test_failed())
  }

  async function test() {
    busy = 'testing'
    await attempt(async () => {
      if (!form) return
      outcome = await testProvider(host().gateway, form.connection)
    })
    busy = undefined
  }

  async function save() {
    busy = 'saving'
    const verb = row ? 'update' : 'create'
    const saved = await attempt(async () =>
      host().change(`provider.${verb}`, form?.payload),
    )
    busy = undefined
    if (saved) onClose(form)
  }
</script>

<Dialog
  open={form !== undefined}
  title={row?.label ?? m.providers_own()}
  description={row ? undefined : m.providers_own_note()}
  onOpenChange={(open) => {
    if (!open) onClose()
  }}
>
  {#if form}
    {#if row}
      <div class="who">
        <ProviderMark name={row.name} label={row.label} size={40} />
        <p>{row.api_key_hint ?? form.address}</p>
      </div>
    {/if}
    {#if !row || row.is_custom}
      <PlainField label={m.provider_name()} bind:value={form.name} />
    {/if}
    {#if endpoints.length > 1}
      <Field label={m.provider_endpoint()} wide>
        <!-- Each is another door, and a key fits only one of them. -->
        <div class="doors" role="group" aria-label={m.provider_endpoint()}>
          {#each endpoints as endpoint (endpoint.api_base)}
            <button
              type="button"
              aria-pressed={form.endpoint === endpoint}
              onclick={() => (form.address = endpoint.api_base)}
            >
              <span>{endpointName(endpoint)}</span>
              <span class="ui-fact">
                {endpoint.api_base.replace(/^https?:\/\//u, '')}
              </span>
            </button>
          {/each}
        </div>
      </Field>
    {/if}
    {#if !signsIn}
      <PlainField
        label={m.provider_key()}
        bind:value={form.key}
        type="password"
        placeholder={
          row?.api_key_hint
            ? m.abilities_key_saved({ hint: row.api_key_hint })
            : row?.api_key_required
              ? ''
              : m.provider_key_optional()
        }
      />
      <PlainField
        label={m.provider_url()}
        bind:value={form.address}
        type="url"
        placeholder={row?.default_api_base ?? 'https://'}
      />
    {/if}
    {#if (!row || row.provider_api_configurable) && (apis?.length ?? 0) > 1}
      <Field label={m.model_api()}>
        <Select
          value={form.api || 'auto'}
          options={apiOptions(apis, Boolean(row))}
          aria-label={m.model_api()}
          onValueChange={(value) => {
            form.api = value === 'auto' ? '' : value
          }}
        />
      </Field>
    {/if}
    {#if extras.length > 0}
      <Collapsible label={m.model_details()}>
        {#if extras.includes('region')}
          <PlainField
            label={m.provider_region()}
            bind:value={form.region}
          />
        {/if}
        {#if extras.includes('profile')}
          <PlainField
            label={m.provider_profile()}
            bind:value={form.profile}
          />
        {/if}
        {#if extras.includes('use_proxy')}
          <Field label={m.provider_proxy()}>
            <Switch
              bind:checked={form.proxy}
              aria-label={m.provider_proxy()}
            />
          </Field>
        {/if}
        {#if extras.includes('thinking_style')}
          <Field label={m.provider_thinking()}>
            <Select
              value={form.thinking || 'auto'}
              options={[
                { value: 'auto', label: m.effort_auto() },
                ...THINKING.map((value) => ({ value, label: value })),
              ]}
              aria-label={m.provider_thinking()}
              onValueChange={(value) => {
                form.thinking = value === 'auto' ? '' : value
              }}
            />
          </Field>
        {/if}
        {#if extras.includes('extra_headers')}
          <PlainField
            label={m.model_headers()}
            bind:value={form.headers}
            code
          />
        {/if}
        {#if extras.includes('extra_query')}
          <PlainField
            label={m.model_query()}
            bind:value={form.query}
            code
          />
        {/if}
        {#if extras.includes('extra_body')}
          <PlainField label={m.model_body()} bind:value={form.body} code />
        {/if}
      </Collapsible>
    {/if}
  {/if}

  {#snippet footer()}
    {#if row?.connection_test_supported || !row}
      <div class="test">
        <Button
          variant="ghost"
          disabled={!form?.ready || busy !== undefined}
          onclick={() => void test()}
        >
          {busy === 'testing' ? m.provider_testing() : m.provider_test()}
        </Button>
        {#if outcome}
          <p
            class="ui-enter"
            data-ok={outcome.ok || undefined}
            role="status"
          >
            {verdict(outcome)}
          </p>
        {/if}
      </div>
    {/if}
    <Button variant="ghost" onclick={() => onClose()}>
      {m.ui_cancel()}
    </Button>
    <Button
      variant="primary"
      disabled={!form?.ready || busy !== undefined}
      onclick={() => void save()}
    >
      {m.ui_save()}
    </Button>
  {/snippet}
</Dialog>

<style>
  @layer components {
    .who {
      display: flex;
      gap: 0.75rem;
      align-items: center;
      margin-block-end: 0.75rem;

      & > p {
        overflow: hidden;
        font-family: var(--font-mono);
        font-size: var(--text-xs);
        text-overflow: ellipsis;
        white-space: nowrap;
        color: var(--ink-3);
      }
    }

    .doors {
      display: grid;
      flex: 1;
      grid-template-columns: repeat(auto-fit, minmax(11rem, 1fr));
      gap: 0.375rem;

      & > button {
        display: grid;
        min-width: 0;
        padding: 0.5rem 0.625rem;
        border-radius: var(--radius-lg);
        background: var(--well);
        font-size: var(--text-sm);
        font-weight: 550;
        line-height: var(--line-sm);
        text-align: start;
        cursor: default;

        &:hover {
          background: var(--well-hover);
        }

        &[aria-pressed='true'] {
          box-shadow: inset 0 0 0 1.5px var(--ink);
        }

        & > .ui-fact {
          overflow: hidden;
          text-overflow: ellipsis;
        }
      }
    }

    .test {
      display: flex;
      flex: 1;
      gap: 0.5rem;
      align-items: center;
      min-width: 0;

      & p {
        font-size: var(--text-sm);
        line-height: var(--line-sm);
        color: var(--danger);

        &[data-ok] {
          color: var(--success);
        }
      }
    }
  }
</style>
