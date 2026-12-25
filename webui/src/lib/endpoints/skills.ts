import type {
  MarketplaceProvider, SkillDetail, SkillActionPayload, SkillInstallPayload, SkillsPayload,
  SkillsSearchPayload, SkillsTrendsPayload, SkillsTrendingPayload,
} from "../types";
import { mutationEndpoint, readEndpoint, resourceEndpoint, PACKAGE_MUTATION_TIMEOUT_MS } from "./transport";

const skills = "/api/webui/skills";

export const fetchSkills = /*#__PURE__*/ readEndpoint<SkillsPayload>(skills);

export const fetchSkillDetail = /*#__PURE__*/ resourceEndpoint<SkillDetail, [name: string, base?: string]>(
  (name, base = "") => `${base}${skills}/${encodeURIComponent(name)}`,
);

export const updateSkillEnabled = /*#__PURE__*/ mutationEndpoint<SkillActionPayload, [name: string, enabled: boolean]>(
  "skill.update", (name, enabled) => ({ name, enabled }),
);

export const deleteSkill = /*#__PURE__*/ mutationEndpoint<SkillActionPayload, [name: string]>(
  "skill.delete", name => ({ name }),
);

export const searchMarketplaceSkills = /*#__PURE__*/ resourceEndpoint<SkillsSearchPayload, [
  query: string, provider?: MarketplaceProvider, base?: string,
]>((q, provider = "all", base = "") => `${base}${skills}/search?${new URLSearchParams({ q, provider })}`);

export const fetchTrendingMarketplaceSkills = /*#__PURE__*/ resourceEndpoint<SkillsTrendingPayload, [
  provider?: MarketplaceProvider, base?: string,
]>((provider = "all", base = "") => `${base}${skills}/trending?${new URLSearchParams({ provider })}`);

export const fetchMarketplaceSkillTrends = /*#__PURE__*/ resourceEndpoint<SkillsTrendsPayload, [skillIds: string[], base?: string]>(
  (skillIds, base = "") => {
    const params = new URLSearchParams();
    skillIds.forEach(id => params.append("id", id));
    return `${base}${skills}/trends?${params}`;
  },
);

export const installMarketplaceSkill = /*#__PURE__*/ mutationEndpoint<SkillInstallPayload, [
  provider: Exclude<MarketplaceProvider, "all">, source: string, skill: string, version?: string,
]>(
  "skill.install",
  (provider, source, skill, version) => ({ provider, source, skill, ...(version ? { version } : {}) }),
  PACKAGE_MUTATION_TIMEOUT_MS,
);
