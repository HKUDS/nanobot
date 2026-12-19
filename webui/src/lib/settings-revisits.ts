import type { AutomationsPayload, MarketplaceSkillSummary, SettingsPayload } from "./types";

// Keep only the last successful read of each view, never editable settings or search results.
interface SettingsRevisits {
  usage?: {
    day: string;
    timeZone?: string;
    data: NonNullable<SettingsPayload["usage"]>;
    expires: number;
  };
  marketplace?: {
    inventory: string;
    skills: MarketplaceSkillSummary[];
    trends: Record<string, number[]>;
    expires: number;
  };
  automations?: { data: AutomationsPayload; expires: number };
}

export const AUTOMATIONS_POLL_MS = 5_000;
const visits = new WeakMap<object, SettingsRevisits>();

export function settingsRevisits(client: object): SettingsRevisits {
  let entry = visits.get(client);
  if (!entry) {
    entry = {};
    visits.set(client, entry);
  }
  return entry;
}

export function rememberAutomations(client: object, data: AutomationsPayload) {
  settingsRevisits(client).automations = { data, expires: Date.now() + AUTOMATIONS_POLL_MS };
  return data;
}

export function expireSettingsRevisits(client: object) {
  const entry = visits.get(client);
  if (!entry) return;
  if (entry.usage) entry.usage.expires = 0;
  if (entry.marketplace) entry.marketplace.expires = 0;
  if (entry.automations) entry.automations.expires = 0;
}
