import { Bot, Brain, Cloud, Cpu, Database, Gem, Grid3X3, Hexagon, Layers, Moon, Orbit, Search, Sparkles, Triangle,
  Waves, Zap, type IconComponent } from "@/icons";
export const PROVIDER_ICONS: Record<string, IconComponent> = {
  custom: Hexagon, openrouter: Sparkles, orcarouter: Sparkles, skywork: Sparkles, aihubmix: Triangle,
  aimlapi_gateway: Sparkles, anthropic: Brain, openai: Bot, deepseek: Waves, zhipu: Grid3X3, dashscope: Cloud,
  modelscope: Layers, moonshot: Moon, minimax: Zap, minimax_anthropic: Brain, groq: Cpu, huggingface: Layers,
  gemini: Gem, mistral: Orbit, siliconflow: Layers, volcengine: Cloud, volcengine_coding_plan: Cloud,
  byteplus: Cloud, byteplus_coding_plan: Cloud, qianfan: Database, ant_ling: Sparkles, azure_openai: Cloud,
  bedrock: Database, bocha: Search, brave: Search, duckduckgo: Search, exa: Search, jina: Search, kagi: Search,
  olostep: Search, searxng: Search, tavily: Search, vllm: Cpu, ollama: Cpu, lm_studio: Cpu, atomic_chat: Cpu,
  ovms: Cpu, nvidia: Zap
};
