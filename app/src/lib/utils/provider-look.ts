import anthropic from '#lib/assets/providers/anthropic.svg?raw'
import deepseek from '#lib/assets/providers/deepseek.svg?raw'
import gemini from '#lib/assets/providers/gemini.svg?raw'
import openai from '#lib/assets/providers/openai.svg?raw'

/**
 * Their own marks, which come with the app: nobody else is told which
 * providers are used here.
 */
const MARKS: Record<string, string> = {
  anthropic,
  deepseek,
  gemini,
  openai,
}

/**
 * The colour each is known by, and the letters that stand in for a mark.
 */
const LOOKS: Record<string, readonly [color: string, letters: string]> = {
  aihubmix: ['#64748b', 'AH'],
  aimlapi_gateway: ['#64748b', 'AI'],
  ant_ling: ['#7c3aed', 'AL'],
  anthropic: ['#d97757', 'A'],
  assemblyai: ['#4b6bfb', 'AA'],
  atomic_chat: ['#64748b', 'AC'],
  azure_openai: ['#0078d4', 'Az'],
  bedrock: ['#ff9900', 'Be'],
  byteplus: ['#325cff', 'BP'],
  dashscope: ['#ff6a00', 'DS'],
  deepseek: ['#4d6bfe', 'D'],
  edenai: ['#3b5bdb', 'Ed'],
  gemini: ['#4285f4', 'G'],
  github_copilot: ['#8b5cf6', 'Co'],
  groq: ['#f55036', 'Gq'],
  huggingface: ['#ff9d00', 'HF'],
  kimi_coding: ['#1783ff', 'K'],
  lm_studio: ['#6d5ef6', 'LM'],
  longcat: ['#4f8cff', 'LC'],
  minimax: ['#e5484d', 'MM'],
  mistral: ['#fa520f', 'Mi'],
  modelscope: ['#5b5bf6', 'MS'],
  moonshot: ['#1783ff', 'Mo'],
  novita: ['#7c3aed', 'No'],
  nvidia: ['#76b900', 'Nv'],
  ollama: ['#64748b', 'Ol'],
  openai: ['#10a37f', 'O'],
  opencode: ['#64748b', 'OC'],
  openrouter: ['#7c6cf0', 'OR'],
  orcarouter: ['#0ea5e9', 'Or'],
  ovms: ['#0071c5', 'OV'],
  qianfan: ['#2932e1', 'QF'],
  shengsuanyun: ['#5742ee', 'SY'],
  siliconflow: ['#7c3aed', 'SF'],
  skywork: ['#5b5bf6', 'Sk'],
  stepfun: ['#2f6bff', 'St'],
  vllm: ['#2563eb', 'vL'],
  volcengine: ['#1664ff', 'VE'],
  xai: ['#64748b', 'xA'],
  xiaomi_mimo: ['#ff6900', 'Mi'],
  zhipu: ['#155eef', 'Z'],
}

/**
 * Other ways to reach the same provider.
 */
const SAME: Record<string, string> = {
  byteplus_coding_plan: 'byteplus',
  minimax_anthropic: 'minimax',
  openai_codex: 'openai',
  opencode_go: 'opencode',
  opencode_zen: 'opencode',
  volcengine_coding_plan: 'volcengine',
  xai_grok: 'xai',
}

export interface ProviderLook {
  color: string
  letters: string
  /**
   * The drawing itself, as it came with the app.
   */
  mark?: string
}

export function providerLook(name: string, label: string): ProviderLook {
  const key = SAME[name] ?? name
  const [color, letters] = LOOKS[key] ?? ['#7a7a7a', label.slice(0, 1)]
  return { color, letters, mark: MARKS[key] }
}
