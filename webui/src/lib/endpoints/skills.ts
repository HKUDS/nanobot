import type {
  MarketplaceProvider, SkillDetail, SkillActionPayload, SkillInstallPayload, SkillsPayload,
  SkillsSearchPayload, SkillsTrendsPayload, SkillsTrendingPayload,
} from "../types";
import { mutationEndpoint, readEndpoint, resourceEndpoint, PACKAGE_MUTATION_TIMEOUT_MS } from "./transport";

const skills = "/api/webui/skills";

export const fetchSkills = /*#__PURE__*/ readEndpoint<SkillsPayload>(skills);

const sharedSkills = "/api/webui/shared-skills";

export const fetchSharedSkills = /*#__PURE__*/ resourceEndpoint<SkillsPayload, [scope: string]>(
  scope => `${sharedSkills}?${scope}`,
);

export const fetchSkillDetail = /*#__PURE__*/ resourceEndpoint<SkillDetail, [name: string, source?: string, scope?: string]>(
  (name, source, scope = "") => source === "project" || source === "shared"
    ? `${sharedSkills}/${source}/${encodeURIComponent(name)}?${scope}`
    : `${skills}/${encodeURIComponent(name)}`,
);

export const updateSkillEnabled = /*#__PURE__*/ mutationEndpoint<SkillActionPayload, [name: string, enabled: boolean]>(
  "skill.update", (name, enabled) => ({ name, enabled }),
);

export const deleteSkill = /*#__PURE__*/ mutationEndpoint<SkillActionPayload, [name: string]>(
  "skill.delete", name => ({ name }),
);

export const searchMarketplaceSkills = /*#__PURE__*/ resourceEndpoint<SkillsSearchPayload, [
  query: string, provider?: MarketplaceProvider,
]>((q, provider = "all") => `${skills}/search?${new URLSearchParams({ q, provider })}`);

export const fetchTrendingMarketplaceSkills = /*#__PURE__*/ resourceEndpoint<SkillsTrendingPayload, [
  provider?: MarketplaceProvider,
]>((provider = "all") => `${skills}/trending?${new URLSearchParams({ provider })}`);

export const fetchMarketplaceSkillTrends = /*#__PURE__*/ resourceEndpoint<SkillsTrendsPayload, [skillIds: string[]]>(
  (skillIds) => {
    const params = new URLSearchParams();
    skillIds.forEach(id => params.append("id", id));
    return `${skills}/trends?${params}`;
  },
);

export const installMarketplaceSkill = /*#__PURE__*/ mutationEndpoint<SkillInstallPayload, [
  provider: Exclude<MarketplaceProvider, "all">, source: string, skill: string, version?: string,
]>(
  "skill.install",
  (provider, source, skill, version) => ({ provider, source, skill, ...(version ? { version } : {}) }),
  PACKAGE_MUTATION_TIMEOUT_MS,
);
