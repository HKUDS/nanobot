import { channels, localeLoaders } from "virtual:nanobot-channel-locale-manifest";
import type { ChannelMessages } from "@/channel-plugins/i18n";
import { channelNamespace } from "@/channel-plugins/i18n";
import type { SupportedLocale } from "@/i18n/config";

const translationsByChannel = new Map<string, Map<SupportedLocale, ChannelMessages>>();
const loadedLocales = new Map<SupportedLocale, Promise<Record<string, ChannelMessages>>>();

export function channelLocaleNamespaces(): string[] {
  return channels.map(channelNamespace);
}

export async function channelLocaleResources(
  locale: SupportedLocale,
): Promise<Record<string, ChannelMessages>> {
  const byChannel = await loadChannelLocaleBundle(locale);
  return Object.fromEntries(
    channels.map((channel) => [channelNamespace(channel), byChannel[channel]]),
  );
}

export function channelLocaleMessages(
  channel: string,
  locale: SupportedLocale,
): ChannelMessages | undefined {
  const translations = translationsByChannel.get(channel);
  return translations?.get(locale) ?? translations?.get("en");
}

export function registeredChannelLocales(): ReadonlyMap<
  string,
  ReadonlyMap<SupportedLocale, ChannelMessages>
> {
  return translationsByChannel;
}

async function loadChannelLocaleBundle(
  locale: SupportedLocale,
): Promise<Record<string, ChannelMessages>> {
  const existing = loadedLocales.get(locale);
  if (existing) return existing;

  const loader = localeLoaders[locale] ?? localeLoaders.en;
  if (!loader) {
    throw new Error(`No channel locale bundle registered for '${locale}' or 'en'`);
  }

  const pending = loader()
    .then(({ default: bundle }) => {
      for (const channel of channels) {
        const messages = bundle[channel];
        if (!messages) {
          throw new Error(`Channel '${channel}' locale '${locale}' has no messages`);
        }
        // Get-or-create the shared per-channel map synchronously so concurrent locale
        // loads append to one Map instead of replacing each other's registration.
        let translations = translationsByChannel.get(channel);
        if (!translations) {
          translations = new Map();
          translationsByChannel.set(channel, translations);
        }
        translations.set(locale, messages);
      }
      return bundle;
    })
    .catch((error) => {
      loadedLocales.delete(locale);
      throw error;
    });
  loadedLocales.set(locale, pending);
  return pending;
}
