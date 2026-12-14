"""Official API bases for connections with regional or subscription-specific keys.

The first entry is the default for configurations without an explicit apiBase.
Aliases only identify saved endpoints in the editor. Never rewrite a saved URL.
"""

from __future__ import annotations

from dataclasses import dataclass


@dataclass(frozen=True)
class ProviderEndpoint:
    region: str
    api_base: str
    plan: str = ""
    aliases: tuple[str, ...] = ()


PROVIDER_ENDPOINTS: dict[str, tuple[ProviderEndpoint, ...]] = {
    "minimax": (
        ProviderEndpoint("global", "https://api.minimax.io/v1"),
        ProviderEndpoint("cn", "https://api.minimax.cn/v1", aliases=("https://api.minimaxi.com/v1",)),
    ),
    "minimax_anthropic": (
        ProviderEndpoint("global", "https://api.minimax.io/anthropic"),
        ProviderEndpoint("cn", "https://api.minimax.cn/anthropic", aliases=("https://api.minimaxi.com/anthropic",)),
    ),
    "moonshot": (
        ProviderEndpoint("global", "https://api.moonshot.ai/v1"),
        ProviderEndpoint("cn", "https://api.moonshot.cn/v1"),
    ),
    "kimi_coding": (
        ProviderEndpoint("cn", "https://api.kimi.com/coding"),
        ProviderEndpoint("global", "https://api.kimi.ai/coding"),
    ),
    "siliconflow": (
        ProviderEndpoint("cn", "https://api.siliconflow.cn/v1"),
        ProviderEndpoint("global", "https://api.siliconflow.com/v1"),
    ),
    "zhipu": (
        ProviderEndpoint("cn", "https://open.bigmodel.cn/api/paas/v4"),
        ProviderEndpoint("cn", "https://open.bigmodel.cn/api/coding/paas/v4", "Coding Plan"),
        ProviderEndpoint("global", "https://api.z.ai/api/paas/v4"),
        ProviderEndpoint("global", "https://api.z.ai/api/coding/paas/v4", "Coding Plan"),
    ),
    "stepfun": (
        ProviderEndpoint("cn", "https://api.stepfun.com/v1"),
        ProviderEndpoint("cn", "https://api.stepfun.com/step_plan/v1", "Step Plan"),
        ProviderEndpoint("global", "https://api.stepfun.ai/v1"),
        ProviderEndpoint("global", "https://api.stepfun.ai/step_plan/v1", "Step Plan"),
    ),
    "xiaomi_mimo": (
        ProviderEndpoint("", "https://api.xiaomimimo.com/v1"),
        ProviderEndpoint("cn", "https://token-plan-cn.xiaomimimo.com/v1", "Token Plan"),
        ProviderEndpoint("sg", "https://token-plan-sgp.xiaomimimo.com/v1", "Token Plan"),
        ProviderEndpoint("eu", "https://token-plan-ams.xiaomimimo.com/v1", "Token Plan"),
    ),
    "dashscope": (
        ProviderEndpoint("beijing", "https://dashscope.aliyuncs.com/compatible-mode/v1"),
        ProviderEndpoint("sg", "https://dashscope-intl.aliyuncs.com/compatible-mode/v1"),
        ProviderEndpoint("hk", "https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1"),
        ProviderEndpoint("virginia", "https://dashscope-us.aliyuncs.com/compatible-mode/v1"),
        ProviderEndpoint("beijing", "https://coding.dashscope.aliyuncs.com/v1", "Coding Plan"),
        ProviderEndpoint("sg", "https://coding-intl.dashscope.aliyuncs.com/v1", "Coding Plan"),
        ProviderEndpoint("beijing", "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1", "Token Plan"),
        ProviderEndpoint("sg", "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1", "Token Plan"),
    ),
    "qianfan": (
        ProviderEndpoint("", "https://qianfan.baidubce.com/v2"),
        ProviderEndpoint("", "https://qianfan.baidubce.com/v2/coding", "Coding Plan"),
    ),
    "volcengine_coding_plan": (
        ProviderEndpoint("", "https://ark.cn-beijing.volces.com/api/coding/v3", "Coding Plan"),
        ProviderEndpoint("", "https://ark.cn-beijing.volces.com/api/plan/v3", "Agent Plan"),
    ),
    "byteplus_coding_plan": (
        ProviderEndpoint("", "https://ark.ap-southeast.bytepluses.com/api/coding/v3", "Coding Plan"),
        ProviderEndpoint("", "https://ark.ap-southeast.bytepluses.com/api/plan/v3", "Agent Plan"),
    ),
    "mistral": (
        ProviderEndpoint("worldwide", "https://api.mistral.ai/v1"),
        ProviderEndpoint("eu", "https://api.eu.mistral.ai/v1"),
        ProviderEndpoint("us", "https://api.us.mistral.ai/v1"),
    ),
    "assemblyai": (
        ProviderEndpoint("us", "https://api.assemblyai.com/v2"),
        ProviderEndpoint("eu", "https://api.eu.assemblyai.com/v2"),
    ),
}
