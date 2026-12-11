import type { TFunction } from "i18next";

import type { SettingsSectionKey } from "@/components/settings/contracts";
import {
  RUNTIME_CONFIG_FIELDS,
  type RuntimeConfigField,
} from "@/components/settings/system/runtime-config-fields";
import type { ThemePreference } from "@/hooks/useTheme";
import { supportedLocales } from "@/i18n/config";
import type { LocalPreferences } from "@/lib/local-preferences";
import { splitProxyUrl } from "@/lib/proxy-url";
import type { RuntimeConfigValue, SettingsPayload } from "@/lib/types";

export interface SettingsSearchDestination {
  section: SettingsSectionKey;
  targetId?: string;
  fallbackTargetId?: string;
  featureDialog?: "image" | "voice" | "browser";
  openAdvanced?: boolean;
}

export interface SettingsSearchItem extends SettingsSearchDestination {
  id: string;
  kind: "section" | "setting";
  title: string;
  breadcrumb: string;
  description?: string;
  value?: string;
  configPath?: string;
  defaultQuickJump?: boolean;
  searchText: string;
  titleLower: string;
  breadcrumbLower: string;
  pathLower: string;
  pathLeafLower: string;
}

export interface BuildSettingsSearchOptions {
  t: TFunction;
  englishT?: TFunction | null;
  locale: string;
  settings: SettingsPayload | null;
  localPrefs: LocalPreferences;
  themePreference: ThemePreference;
  runtimeValue?: (path: string) => string | boolean;
  sandboxSupported?: boolean;
  includeWorkspaceSurfaces?: boolean;
}

const RUNTIME_FIELD_KEYWORDS: Record<string, string> = {
  "agents.defaults.langfuse_enabled": "langfuse tracing observability telemetry 运行追踪 可观测性 监控 链路",
  "agents.defaults.timezone_mode": "timezone system auto manual clock 时区 自动 手动 系统时区",
  "agents.defaults.timezone": "timezone utc clock region 时区 城市 时间",
  "agents.defaults.dream.enabled": "dream memory consolidation long-term 记忆 整理 长期记忆 睡眠整理",
  "agents.defaults.provider_retry_mode": "retry persistent backoff error recovery 重试 持续重试 错误恢复",
  "agents.defaults.max_tool_iterations": "max tool iterations rounds steps loop 工具轮次 最大轮数 循环步数",
  "agents.defaults.max_concurrent_subagents": "subagents concurrency parallel workers 子智能体 子任务 并发 并行",
  "agents.defaults.max_tool_result_chars": "tool result length chars limit truncate 结果长度 字符上限 截断",
  "agents.defaults.tool_hint_max_length": "tool summary hint length activity 摘要长度 提示长度",
  "tools.max_session_messages_per_minute": "rate limit messages per minute throttle 消息频率 速率限制 限流",
  "agents.defaults.session_ttl_minutes": "idle compaction session ttl compact context 空闲压缩 自动压缩 会话过期 上下文压缩",
  "tools.exec.enable": "shell exec bash terminal command 命令 终端 执行",
  "tools.file.enable": "file read write edit tools 文件 读写 编辑",
  "tools.web.enable": "web fetch search internet browser 联网 网页 网络访问",
  "tools.my.enable": "inspect config runtime self 查看配置 自检",
  "tools.my.allow_set": "edit config self modify 修改配置 自管理",
  "tools.exec.timeout": "command runtime timeout seconds limit 命令超时 运行时长 超时时间",
  "tools.exec.path_prepend": "path prepend environment priority bin PATH优先 环境变量 路径",
  "tools.exec.path_append": "path append environment additions bin PATH追加 环境变量 路径",
  "tools.exec.sandbox": "sandbox bwrap bubblewrap seatbelt isolation security 沙箱 沙盒 命令隔离 容器隔离",
  "tools.exec.sandbox_launcher": "sandbox launcher binary path bwrap seatbelt 沙箱启动器 沙盒路径",
  "tools.exec.sandbox_ro_binds": "sandbox read-only binds mounts paths 只读挂载 只读路径 沙箱目录",
  "tools.exec.sandbox_rw_binds": "sandbox writable binds mounts paths 可写挂载 可写路径 沙箱目录",
  "tools.exec.allowed_env_keys": "env environment variables allowlist keys 环境变量 允许变量",
  "tools.exec.allow_patterns": "allow patterns regex command filter 允许命令 命令白名单 正则",
  "tools.exec.deny_patterns": "deny patterns block regex command filter 禁止命令 命令黑名单 拦截",
  "network.proxy": "proxy http https socks socks5 network 代理 共享代理 网络代理",
  "tools.web.use_proxy": "web proxy fetch search 网页代理 搜索代理 使用代理",
  "tools.web.user_agent": "user-agent ua http header 浏览器标识 请求头",
  "tools.restrict_to_workspace": "restrict workspace isolation directory boundary 限制工作区 目录隔离 越权防护",
  "tools.webui_allow_remote_package_install": "remote package install plugin channel 远程安装 依赖安装",
  "tools.ssrf_whitelist": "ssrf whitelist allowlist cidr private ip 内网白名单 私有地址 IP白名单",
  "tools.cli_apps.install_timeout": "cli app install timeout 安装超时",
  "tools.cli_apps.run_timeout": "cli app run execution timeout 运行超时",
  "tools.cli_apps.catalog_ttl_seconds": "cli app catalog cache ttl 目录缓存 刷新周期",
  "gateway.host": "gateway host bind address ip listen 网关地址 监听地址 绑定IP",
  "gateway.port": "gateway port listen 网关端口 监听端口",
  "gateway.restart_mode": "gateway restart mode auto exec spawn exit 重启方式 重启模式",
  "tools.image_generation.save_dir": "image save directory folder media storage 图片保存目录 存储路径",
};

function firstParagraph(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const paragraph = text.split(/\n\s*\n/)[0]?.replace(/\s+/g, " ").trim();
  return paragraph || undefined;
}

function makeSearchItem(
  raw: Omit<SettingsSearchItem, "searchText" | "titleLower" | "breadcrumbLower" | "pathLower" | "pathLeafLower"> & {
    keywords?: string;
    englishText?: string;
  },
): SettingsSearchItem {
  const { keywords, englishText, ...item } = raw;
  const configPath = item.configPath ?? "";
  const pathLower = configPath.toLocaleLowerCase();
  const pathLeafLower = (configPath.split(".").at(-1) ?? "").toLocaleLowerCase();
  const searchText = [
    item.title,
    item.breadcrumb,
    item.description ?? "",
    item.value ?? "",
    configPath,
    configPath.replaceAll(".", " ").replaceAll("_", " "),
    englishText ?? "",
    keywords ?? "",
  ]
    .join(" ")
    .toLocaleLowerCase();

  return {
    ...item,
    description: firstParagraph(item.description),
    searchText,
    titleLower: item.title.toLocaleLowerCase(),
    breadcrumbLower: item.breadcrumb.toLocaleLowerCase(),
    pathLower,
    pathLeafLower,
  };
}

function formatRuntimeSummary(
  field: RuntimeConfigField,
  raw: RuntimeConfigValue | string | boolean | undefined,
  t: TFunction,
): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (field.path === "network.proxy") {
    const address = splitProxyUrl(String(raw)).address.trim();
    return address || t("settings.runtimeConfig.none");
  }
  if (field.kind === "idle-compaction") {
    const minutes = Number(raw);
    return Number.isFinite(minutes) && minutes > 0
      ? `${minutes} ${t("settings.runtimeConfig.idleCompaction.minutes")}`
      : t("settings.values.off");
  }
  if (field.kind === "boolean") {
    return t(raw === true || raw === "true" ? "settings.values.on" : "settings.values.off");
  }
  if (field.kind === "toggle") {
    const active = raw === field.options?.[1] || raw === true;
    const option = typeof raw === "string" ? raw : field.options?.[active ? 1 : 0];
    if (option && ["auto", "manual", "standard", "persistent"].includes(option)) {
      return t(`settings.runtimeConfig.${option}`);
    }
    return t(active ? "settings.values.on" : "settings.values.off");
  }
  if (field.kind === "duration") {
    const seconds = Number(raw);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      return t("settings.runtimeConfig.commandRuntime.noLimit");
    }
    return `${seconds}s`;
  }
  if (field.kind === "select") {
    const text = String(raw).trim();
    if (!text) return t("settings.runtimeConfig.none");
    if (["auto", "manual", "standard", "persistent"].includes(text)) {
      return t(`settings.runtimeConfig.${text}`);
    }
    return text;
  }
  if (Array.isArray(raw)) {
    return raw.length > 0 ? String(raw.length) : t("settings.runtimeConfig.none");
  }
  const text = String(raw).trim();
  if (!text) return undefined;
  if (field.kind === "list") {
    const lines = text.split("\n").map((line) => line.trim()).filter(Boolean);
    return lines.length > 0 ? String(lines.length) : t("settings.runtimeConfig.none");
  }
  return text;
}

export function buildSettingsSearchItems({
  t,
  englishT,
  locale,
  settings,
  localPrefs,
  themePreference,
  runtimeValue,
  sandboxSupported = false,
  includeWorkspaceSurfaces = true,
}: BuildSettingsSearchOptions): SettingsSearchItem[] {
  const tx = (key: string, fallback?: string) =>
    fallback !== undefined ? t(key, { defaultValue: fallback }) : t(key);
  const en = (key: string) => (englishT ? englishT(key, { defaultValue: "" }) : "");
  const nav = (section: SettingsSectionKey) => tx(`settings.nav.${section}`, section);
  const items: SettingsSearchItem[] = [];

  // 1. Settings sections (top-level destinations)
  const sectionSpecs: Array<{
    section: SettingsSectionKey;
    description?: string;
    keywords: string;
  }> = [
    {
      section: "overview",
      keywords: "overview home summary status 总览 概览 首页 状态",
    },
    {
      section: "usage",
      keywords: "usage tokens cost cache hit trend statistics 用量 统计 令牌 缓存 趋势 消耗",
    },
    {
      section: "appearance",
      keywords: "appearance theme dark light font size language background UI 外观 主题 界面 字体 语言 背景",
    },
    {
      section: "notifications",
      keywords: "notifications alerts sound chime browser push 通知 提醒 声音 提示音",
    },
    {
      section: "models",
      keywords: "models llm presets fallback providers api key oauth 模型 预设 提供商 密钥",
    },
    {
      section: "capabilities",
      keywords: "capabilities tools web search image voice transcription memory 功能 能力 联网 生图 语音 记忆",
    },
    {
      section: "runtime",
      keywords: "system runtime timezone gateway logs langfuse compaction 系统 运行时 时区 网关 日志",
    },
    {
      section: "advanced",
      keywords: "advanced security sandbox proxy shell execution limits safety 高级 安全 沙箱 沙盒 代理 权限",
    },
    {
      section: "about",
      keywords: "about version update release github docs issue 关于 版本 更新 文档 反馈",
    },
  ];

  for (const spec of sectionSpecs) {
    const title = nav(spec.section);
    items.push(
      makeSearchItem({
        id: `section:${spec.section}`,
        kind: "section",
        section: spec.section,
        title,
        breadcrumb: tx("settings.sidebar.title"),
        englishText: en(`settings.nav.${spec.section}`),
        keywords: spec.keywords,
      }),
    );
  }

  if (includeWorkspaceSurfaces) {
    const workspaceSpecs: Array<{ section: SettingsSectionKey; keywords: string }> = [
      {
        section: "channels",
        keywords: "channels chat apps telegram discord slack feishu lark wechat weixin whatsapp qq dingtalk linear matrix 聊天平台 渠道 机器人 飞书 微信 钉钉",
      },
      {
        section: "apps",
        keywords: "apps mcp servers cli tools integrations plugins 应用 工具 插件 集成",
      },
      {
        section: "skills",
        keywords: "skills marketplace prompts workflows 技能 技能市场",
      },
      {
        section: "automations",
        keywords: "automations cron schedule jobs triggers tasks 定时任务 自动化 计划任务 触发器",
      },
    ];
    for (const spec of workspaceSpecs) {
      items.push(
        makeSearchItem({
          id: `section:${spec.section}`,
          kind: "section",
          section: spec.section,
          title: nav(spec.section),
          breadcrumb: tx("settings.sidebar.title"),
          englishText: en(`settings.nav.${spec.section}`),
          keywords: spec.keywords,
        }),
      );
    }
  }

  // 2. Appearance settings (always available without gateway snapshot)
  const appearanceNav = nav("appearance");
  const themeValue =
    themePreference === "system"
      ? tx("settings.appearance.system")
      : themePreference === "light"
        ? tx("settings.values.light")
        : tx("settings.values.dark");

  items.push(
    makeSearchItem({
      id: "setting:appearance:theme",
      kind: "setting",
      section: "appearance",
      targetId: "appearance:theme",
      title: tx("settings.rows.theme"),
      breadcrumb: appearanceNav,
      value: themeValue,
      defaultQuickJump: true,
      englishText: `${en("settings.rows.theme")} ${en("settings.appearance.system")} ${en("settings.values.light")} ${en("settings.values.dark")}`,
      keywords: "theme dark light system mode color scheme 主题 深色 浅色 暗黑 夜间 日间 跟随系统",
    }),
    makeSearchItem({
      id: "setting:appearance:reading-size",
      kind: "setting",
      section: "appearance",
      targetId: "appearance:reading-size",
      title: tx("settings.rows.readingTextSize"),
      breadcrumb: `${appearanceNav} › ${tx("settings.appearance.reading")}`,
      description: tx("settings.appearance.readingHelp"),
      value:
        localPrefs.readingTextSize === "custom"
          ? `${localPrefs.customReadingTextSize}px`
          : tx(`settings.readingTextSize.${localPrefs.readingTextSize}`),
      englishText: `${en("settings.rows.readingTextSize")} ${en("settings.appearance.readingHelp")}`,
      keywords: "font text size typography zoom px 阅读字号 字体大小 字号 缩放",
    }),
    makeSearchItem({
      id: "setting:appearance:code-wrap",
      kind: "setting",
      section: "appearance",
      targetId: "appearance:code-wrap",
      title: tx("settings.rows.codeWrap"),
      breadcrumb: `${appearanceNav} › ${tx("settings.appearance.reading")}`,
      description: tx("settings.help.codeWrap"),
      value: tx(localPrefs.codeWrap ? "settings.values.on" : "settings.values.off"),
      englishText: `${en("settings.rows.codeWrap")} ${en("settings.help.codeWrap")}`,
      keywords: "code wrap line break horizontal scroll 代码换行 自动换行",
    }),
    makeSearchItem({
      id: "setting:appearance:language",
      kind: "setting",
      section: "appearance",
      targetId: "appearance:language",
      title: tx("settings.rows.language"),
      breadcrumb: `${appearanceNav} › ${tx("settings.sections.interface")}`,
      value: supportedLocales.find((entry) => entry.code === locale)?.nativeLabel ?? locale,
      defaultQuickJump: true,
      englishText: `${en("settings.rows.language")} ${en("sidebar.language.ariaLabel")}`,
      keywords: "language locale i18n english chinese traducción 语言 界面语言 中文 英文 多语言",
    }),
    makeSearchItem({
      id: "setting:appearance:background",
      kind: "setting",
      section: "appearance",
      targetId: "appearance:background",
      title: tx("settings.appearance.background"),
      breadcrumb: `${appearanceNav} › ${tx("settings.sections.interface")}`,
      englishText: `${en("settings.appearance.background")} ${en("settings.appearance.backgroundBlur")} ${en("settings.appearance.backgroundFade")}`,
      keywords: "background wallpaper image blur fade 背景图片 壁纸 模糊 背景淡化",
    }),
    makeSearchItem({
      id: "setting:appearance:brand-logos",
      kind: "setting",
      section: "appearance",
      targetId: "appearance:brand-logos",
      title: tx("settings.rows.brandLogos"),
      breadcrumb: `${appearanceNav} › ${tx("settings.sections.interface")}`,
      description: tx("settings.legal.thirdPartyBrands"),
      value: tx(localPrefs.brandLogos ? "settings.values.on" : "settings.values.off"),
      englishText: en("settings.rows.brandLogos"),
      keywords: "brand logos provider icons 品牌图标 商标 图标",
    }),
    makeSearchItem({
      id: "setting:appearance:activity-mode",
      kind: "setting",
      section: "appearance",
      targetId: "appearance:activity-mode",
      title: tx("settings.rows.activityMode"),
      breadcrumb: `${appearanceNav} › ${tx("settings.appearance.process")}`,
      description: tx("settings.appearance.processHelp"),
      value: tx(localPrefs.activityMode === "auto" ? "settings.values.collapsed" : "settings.values.expanded"),
      englishText: `${en("settings.rows.activityMode")} ${en("settings.appearance.processHelp")}`,
      keywords: "activity details thinking tool calls trajectory collapse expand 处理过程 思考过程 工具详情 展开 收起",
    }),
    makeSearchItem({
      id: "setting:appearance:file-edit-display",
      kind: "setting",
      section: "appearance",
      targetId: "appearance:file-edit-display",
      title: tx("settings.rows.fileEditDisplay"),
      breadcrumb: `${appearanceNav} › ${tx("settings.appearance.process")}`,
      description: tx("settings.appearance.diffHelp"),
      value:
        localPrefs.fileEditDisplayMode === "summary"
          ? tx("settings.values.summary")
          : localPrefs.fileEditDisplayMode === "diff"
            ? tx("settings.values.diff")
            : tx("settings.values.collapsedDiff"),
      englishText: `${en("settings.rows.fileEditDisplay")} ${en("settings.appearance.diffHelp")}`,
      keywords: "file edit diff preview summary patch 修改预览 代码差异 文件改动",
    }),
  );

  // 3. Notifications settings (local preferences)
  const notificationsNav = nav("notifications");
  items.push(
    makeSearchItem({
      id: "setting:notifications:browser",
      kind: "setting",
      section: "notifications",
      targetId: "notifications:browser",
      title: tx("settings.rows.browserNotifications"),
      breadcrumb: notificationsNav,
      description: tx("settings.help.browserNotifications"),
      value: tx(localPrefs.browserNotifications ? "settings.values.on" : "settings.values.off"),
      englishText: `${en("settings.rows.browserNotifications")} ${en("settings.help.browserNotifications")}`,
      keywords: "browser notifications desktop push background alert 浏览器通知 桌面通知 后台提醒",
    }),
    makeSearchItem({
      id: "setting:notifications:reply-preview",
      kind: "setting",
      section: "notifications",
      targetId: "notifications:reply-preview",
      fallbackTargetId: "notifications:browser",
      title: tx("settings.rows.notificationReplyPreview"),
      breadcrumb: notificationsNav,
      description: tx("settings.help.notificationReplyPreview"),
      value: tx(localPrefs.notificationReplyPreview ? "settings.values.on" : "settings.values.off"),
      englishText: `${en("settings.rows.notificationReplyPreview")} ${en("settings.help.notificationReplyPreview")}`,
      keywords: "reply preview lock screen privacy notification 回复预览 锁屏通知 隐私",
    }),
    makeSearchItem({
      id: "setting:notifications:sound",
      kind: "setting",
      section: "notifications",
      targetId: "notifications:sound",
      title: tx("settings.rows.notificationSound"),
      breadcrumb: notificationsNav,
      description: tx("settings.help.notificationSound"),
      value: tx(localPrefs.notificationSound ? "settings.values.on" : "settings.values.off"),
      englishText: `${en("settings.rows.notificationSound")} ${en("settings.help.notificationSound")}`,
      keywords: "completion sound audio chime bell ding 完成音效 提示音 声音",
    }),
  );

  if (!settings) {
    return items;
  }

  // 4. Models & Providers
  const modelsNav = nav("models");
  const providerNames = settings.providers.map((provider) => `${provider.name} ${provider.label}`).join(" ");
  const configuredProviderCount = settings.providers.filter((provider) => provider.configured).length;

  items.push(
    makeSearchItem({
      id: "setting:models:presets",
      kind: "setting",
      section: "models",
      targetId: "models:presets",
      title: tx("settings.models.presets"),
      breadcrumb: modelsNav,
      description: tx("settings.models.newPresetHelp"),
      value: settings.agent.model || undefined,
      defaultQuickJump: true,
      englishText: `${en("settings.models.presets")} ${en("settings.models.reasoningEffort")} ${en("settings.rows.contextWindow")} ${en("settings.models.temperature")} ${en("settings.models.maxTokens")} ${en("settings.models.imageInput")}`,
      keywords: "model presets primary fallback order reasoning effort temperature context window max tokens image input 模型预设 主模型 备选模型 调用顺序 推理强度 温度 上下文窗口 最大输出 图片输入",
    }),
    makeSearchItem({
      id: "setting:models:new-preset",
      kind: "setting",
      section: "models",
      targetId: "models:new-preset",
      fallbackTargetId: "models:presets",
      title: tx("settings.models.newPreset", "New preset"),
      breadcrumb: modelsNav,
      description: tx("settings.models.newPresetHelp"),
      englishText: `${en("settings.models.newPreset")} ${en("settings.models.newPresetHelp")}`,
      keywords: "new add create model preset 新建预设 添加模型 创建预设",
    }),
    makeSearchItem({
      id: "setting:models:providers",
      kind: "setting",
      section: "models",
      targetId: "models:providers",
      fallbackTargetId: "models:presets",
      title: tx("settings.providers.manageProviders"),
      breadcrumb: modelsNav,
      value: configuredProviderCount > 0 ? String(configuredProviderCount) : tx("settings.values.notConfigured"),
      defaultQuickJump: true,
      englishText: `${en("settings.providers.manageProviders")} ${en("settings.nav.providers")} ${en("settings.byok.apiKey")}`,
      keywords: `providers api key token oauth sign in custom endpoint base url byok 提供商 供应商 接口密钥 登录 ${providerNames}`,
    }),
  );

  for (const preset of settings.model_presets) {
    if (preset.is_default) continue;
    items.push(
      makeSearchItem({
        id: `setting:models:preset:${preset.name}`,
        kind: "setting",
        section: "models",
        targetId: `models:preset:${preset.name}`,
        fallbackTargetId: "models:presets",
        title: preset.name,
        breadcrumb: `${modelsNav} › ${tx("settings.models.presets")}`,
        description: preset.provider ? `${preset.provider}: ${preset.model}` : preset.model,
        value: settings.model_call_order?.[0] === preset.name ? tx("settings.models.primary") : undefined,
        keywords: `preset model ${preset.provider} ${preset.model}`,
      }),
    );
  }

  // 5. Capabilities & nested capability dialogs
  const capabilitiesNav = nav("capabilities");
  const imageTitle = tx("settings.rows.imageGeneration");
  const voiceTitle = tx("settings.rows.transcription");
  const webTitle = tx("settings.runtimeConfig.groups.web.title");
  const webSearchProviderNames = settings.web_search.providers
    .map((provider) => `${provider.name} ${provider.label}`)
    .join(" ");

  items.push(
    makeSearchItem({
      id: "setting:capabilities:image",
      kind: "setting",
      section: "capabilities",
      targetId: "capabilities:image",
      title: imageTitle,
      breadcrumb: capabilitiesNav,
      value: tx(settings.image_generation.enabled ? "settings.values.on" : "settings.values.off"),
      englishText: en("settings.rows.imageGeneration"),
      keywords: "image generation draw picture dalle flux 图片生成 生图 绘图 画图",
    }),
    makeSearchItem({
      id: "setting:image:provider",
      kind: "setting",
      section: "capabilities",
      featureDialog: "image",
      targetId: "image:provider",
      title: tx("settings.rows.imageProvider"),
      breadcrumb: `${capabilitiesNav} › ${imageTitle}`,
      description: tx("settings.help.imageProviderStatus"),
      value: settings.image_generation.provider || undefined,
      configPath: "tools.image_generation.provider",
      englishText: `${en("settings.rows.imageGeneration")} ${en("settings.rows.imageProvider")}`,
      keywords: "image provider openrouter openai gemini 图片提供商 生图服务",
    }),
    makeSearchItem({
      id: "setting:image:model",
      kind: "setting",
      section: "capabilities",
      featureDialog: "image",
      targetId: "image:model",
      title: tx("settings.rows.imageModel"),
      breadcrumb: `${capabilitiesNav} › ${imageTitle}`,
      value: settings.image_generation.model || undefined,
      configPath: "tools.image_generation.model",
      englishText: en("settings.rows.imageModel"),
      keywords: "image model 生图模型 图片模型",
    }),
    makeSearchItem({
      id: "setting:image:aspect-ratio",
      kind: "setting",
      section: "capabilities",
      featureDialog: "image",
      targetId: "image:aspect-ratio",
      title: tx("settings.rows.defaultAspectRatio"),
      breadcrumb: `${capabilitiesNav} › ${imageTitle}`,
      value: settings.image_generation.default_aspect_ratio,
      configPath: "tools.image_generation.default_aspect_ratio",
      englishText: en("settings.rows.defaultAspectRatio"),
      keywords: "aspect ratio 16:9 1:1 4:3 图片比例 宽高比 默认比例",
    }),
    makeSearchItem({
      id: "setting:image:size",
      kind: "setting",
      section: "capabilities",
      featureDialog: "image",
      targetId: "image:size",
      title: tx("settings.rows.defaultImageSize"),
      breadcrumb: `${capabilitiesNav} › ${imageTitle}`,
      value: settings.image_generation.default_image_size,
      configPath: "tools.image_generation.default_image_size",
      englishText: en("settings.rows.defaultImageSize"),
      keywords: "image size resolution 1K 2K 4K 1024x1024 图片尺寸 分辨率 默认尺寸",
    }),
    makeSearchItem({
      id: "setting:image:max-images",
      kind: "setting",
      section: "capabilities",
      featureDialog: "image",
      openAdvanced: true,
      targetId: "image:max-images",
      title: tx("settings.rows.maxImagesPerTurn"),
      breadcrumb: `${capabilitiesNav} › ${imageTitle}`,
      value: String(settings.image_generation.max_images_per_turn),
      configPath: "tools.image_generation.max_images_per_turn",
      englishText: en("settings.rows.maxImagesPerTurn"),
      keywords: "max images per turn limit 单次图片数量 图片上限",
    }),
  );

  const transcription = settings.transcription;
  items.push(
    makeSearchItem({
      id: "setting:capabilities:voice",
      kind: "setting",
      section: "capabilities",
      targetId: "capabilities:voice",
      title: voiceTitle,
      breadcrumb: capabilitiesNav,
      description: tx("settings.help.transcription"),
      value: tx(transcription?.enabled !== false ? "settings.values.on" : "settings.values.off"),
      englishText: `${en("settings.rows.transcription")} ${en("settings.help.transcription")}`,
      keywords: "voice input transcription speech to text stt microphone whisper groq 语音转写 语音输入 麦克风 录音",
    }),
    makeSearchItem({
      id: "setting:voice:provider",
      kind: "setting",
      section: "capabilities",
      featureDialog: "voice",
      targetId: "voice:provider",
      title: tx("settings.rows.transcriptionProvider"),
      breadcrumb: `${capabilitiesNav} › ${voiceTitle}`,
      description: tx("settings.help.transcriptionProviderStatus"),
      value: transcription?.provider,
      configPath: "tools.transcription.provider",
      englishText: `${en("settings.rows.transcription")} ${en("settings.rows.transcriptionProvider")}`,
      keywords: "transcription voice provider groq openai whisper 语音提供商 转写服务",
    }),
    makeSearchItem({
      id: "setting:voice:model",
      kind: "setting",
      section: "capabilities",
      featureDialog: "voice",
      targetId: "voice:model",
      title: tx("settings.rows.transcriptionModel"),
      breadcrumb: `${capabilitiesNav} › ${voiceTitle}`,
      description: tx("settings.help.transcriptionModel"),
      value: transcription?.model,
      configPath: "tools.transcription.model",
      englishText: `${en("settings.rows.transcriptionModel")} ${en("settings.help.transcriptionModel")}`,
      keywords: "whisper transcription voice model 语音模型 转写模型",
    }),
    makeSearchItem({
      id: "setting:voice:language",
      kind: "setting",
      section: "capabilities",
      featureDialog: "voice",
      targetId: "voice:language",
      title: tx("settings.rows.transcriptionLanguage"),
      breadcrumb: `${capabilitiesNav} › ${voiceTitle}`,
      description: tx("settings.help.transcriptionLanguage"),
      value: transcription?.language || tx("settings.voice.languageAuto", "Auto"),
      configPath: "tools.transcription.language",
      englishText: `${en("settings.rows.transcriptionLanguage")} ${en("settings.help.transcriptionLanguage")}`,
      keywords: "voice transcription language code zh en ja ko 识别语言 转写语言",
    }),
    makeSearchItem({
      id: "setting:voice:duration",
      kind: "setting",
      section: "capabilities",
      featureDialog: "voice",
      openAdvanced: true,
      targetId: "voice:duration",
      title: tx("settings.rows.voiceDuration"),
      breadcrumb: `${capabilitiesNav} › ${voiceTitle}`,
      value: transcription ? `${transcription.max_duration_sec}s` : undefined,
      configPath: "tools.transcription.max_duration_sec",
      englishText: en("settings.rows.voiceDuration"),
      keywords: "voice recording max duration seconds 录音时长 最长时长",
    }),
    makeSearchItem({
      id: "setting:voice:upload",
      kind: "setting",
      section: "capabilities",
      featureDialog: "voice",
      openAdvanced: true,
      targetId: "voice:upload",
      title: tx("settings.rows.voiceUpload"),
      breadcrumb: `${capabilitiesNav} › ${voiceTitle}`,
      value: transcription ? `${transcription.max_upload_mb} MB` : undefined,
      configPath: "tools.transcription.max_upload_mb",
      englishText: en("settings.rows.voiceUpload"),
      keywords: "voice audio max upload size mb 音频大小 最大上传",
    }),
  );

  items.push(
    makeSearchItem({
      id: "setting:web:provider",
      kind: "setting",
      section: "capabilities",
      featureDialog: "browser",
      targetId: "web:provider",
      title: tx("settings.byok.webSearch.provider"),
      breadcrumb: `${capabilitiesNav} › ${webTitle}`,
      value: settings.web_search.provider,
      configPath: "tools.web.search.provider",
      defaultQuickJump: true,
      englishText: `${en("settings.sections.webSearch")} ${en("settings.byok.webSearch.provider")}`,
      keywords: `web search engine provider ${webSearchProviderNames} 网络搜索 搜索引擎`,
    }),
    makeSearchItem({
      id: "setting:web:credentials",
      kind: "setting",
      section: "capabilities",
      featureDialog: "browser",
      targetId: "web:credentials",
      title: tx("settings.byok.apiKey"),
      breadcrumb: `${capabilitiesNav} › ${webTitle}`,
      description: tx("settings.byok.webSearch.apiKeyHelp"),
      value: settings.web_search.api_key_hint
        ? tx("settings.values.configured")
        : settings.web_search.base_url || undefined,
      configPath: "tools.web.search.api_key",
      englishText: `${en("settings.sections.webSearch")} ${en("settings.byok.apiKey")} ${en("settings.byok.webSearch.baseUrl")}`,
      keywords: `web search api key base url searxng tavily brave exa serper 搜索密钥 搜索地址`,
    }),
    makeSearchItem({
      id: "setting:web:max-results",
      kind: "setting",
      section: "capabilities",
      featureDialog: "browser",
      openAdvanced: true,
      targetId: "web:max-results",
      title: tx("settings.rows.maxResults"),
      breadcrumb: `${capabilitiesNav} › ${webTitle}`,
      value: String(settings.web_search.max_results),
      configPath: "tools.web.search.max_results",
      englishText: en("settings.rows.maxResults"),
      keywords: "web search max results count limit 搜索结果数量 结果上限",
    }),
    makeSearchItem({
      id: "setting:web:timeout",
      kind: "setting",
      section: "capabilities",
      featureDialog: "browser",
      openAdvanced: true,
      targetId: "web:timeout",
      title: tx("settings.rows.timeout"),
      breadcrumb: `${capabilitiesNav} › ${webTitle}`,
      value: `${settings.web_search.timeout}s`,
      configPath: "tools.web.search.timeout",
      englishText: en("settings.rows.timeout"),
      keywords: "web search timeout seconds 搜索超时",
    }),
    makeSearchItem({
      id: "setting:web:jina-reader",
      kind: "setting",
      section: "capabilities",
      featureDialog: "browser",
      openAdvanced: true,
      targetId: "web:jina-reader",
      title: tx("settings.rows.jinaReader"),
      breadcrumb: `${capabilitiesNav} › ${webTitle}`,
      description: tx("settings.help.jinaReader"),
      value: tx(settings.web.fetch.use_jina_reader ? "settings.values.on" : "settings.values.off"),
      configPath: "tools.web.fetch.use_jina_reader",
      englishText: `${en("settings.rows.jinaReader")} ${en("settings.help.jinaReader")}`,
      keywords: "jina reader web fetch markdown extract 网页提取 网页阅读",
    }),
  );

  // 6. Advanced Web/App safety
  const advancedNav = nav("advanced");
  const isNative = (settings.surface ?? settings.runtime_surface) === "native";
  const safetySectionTitle = tx(
    isNative ? "settings.sections.hostSafety" : "settings.sections.webuiSafety",
  );
  const localServiceAllowed =
    settings.advanced.webui_allow_local_service_access ??
    settings.advanced.allow_local_preview_access ??
    true;
  const defaultAccessFull = settings.advanced.webui_default_access_mode === "full";

  items.push(
    makeSearchItem({
      id: "setting:advanced:local-service-access",
      kind: "setting",
      section: "advanced",
      targetId: "advanced:local-service-access",
      title: tx("settings.rows.localServiceAccess"),
      breadcrumb: `${advancedNav} › ${safetySectionTitle}`,
      description: tx(
        isNative ? "settings.help.localServiceAccessNative" : "settings.help.localServiceAccess",
      ),
      value: tx(localServiceAllowed ? "settings.values.on" : "settings.values.off"),
      configPath: "tools.webui_allow_local_service_access",
      englishText: `${en("settings.rows.localServiceAccess")} ${en("settings.help.localServiceAccess")}`,
      keywords: "local service localhost 127.0.0.1 loopback shell access 本机服务 本地服务",
    }),
    makeSearchItem({
      id: "setting:advanced:default-access",
      kind: "setting",
      section: "advanced",
      targetId: "advanced:default-access",
      title: tx("settings.rows.webuiDefaultAccess"),
      breadcrumb: `${advancedNav} › ${safetySectionTitle}`,
      description: tx(
        isNative ? "settings.help.webuiDefaultAccessNative" : "settings.help.webuiDefaultAccess",
      ),
      value: tx(defaultAccessFull ? "settings.values.fullAccess" : "settings.values.defaultPermission"),
      configPath: "tools.webui_default_access_mode",
      englishText: `${en("settings.rows.webuiDefaultAccess")} ${en("settings.help.webuiDefaultAccess")}`,
      keywords: "default access permission full access workspace mode 默认权限 完全访问 工作区权限",
    }),
  );

  // 7. Gateway runtime_config fields
  const runtimeNav = nav("runtime");
  if (settings.runtime_config) {
    const readRuntime = (path: string): RuntimeConfigValue | string | boolean | undefined =>
      runtimeValue ? runtimeValue(path) : settings.runtime_config?.[path];
    const sandboxActive = Boolean(sandboxSupported && settings.advanced.exec_sandbox_status);
    const execEnabled = readRuntime("tools.exec.enable") !== false;
    const cliAppsEnabled = readRuntime("tools.cli_apps.enable") !== false;

    for (const field of RUNTIME_CONFIG_FIELDS) {
      if (field.group === "cli" && !cliAppsEnabled) continue;
      if (
        field.path === "tools.exec.sandbox_launcher" &&
        (!sandboxActive || !settings.advanced.exec_sandbox_status?.supported_backend)
      ) {
        continue;
      }

      const rawVal = readRuntime(field.path);
      const key = field.path.replaceAll(".", "_");
      let title: string;
      let description: string | undefined;
      let englishText: string;

      if (field.path === "agents.defaults.langfuse_enabled") {
        title = "Langfuse";
        description = settings.observability?.configured
          ? tx("settings.observability.configured")
          : tx("settings.observability.environment");
        englishText = `Langfuse ${en("settings.observability.title")} ${en("settings.observability.allow")}`;
      } else if (field.kind === "idle-compaction") {
        title = tx("settings.runtimeConfig.idleCompaction.label");
        description = tx("settings.runtimeConfig.idleCompaction.help");
        englishText = `${en("settings.runtimeConfig.idleCompaction.label")} ${en("settings.runtimeConfig.idleCompaction.help")}`;
      } else if (field.path === "tools.exec.sandbox_launcher") {
        title = tx("settings.sandbox.path");
        description = tx("settings.sandbox.pathHelp");
        englishText = `${en("settings.sandbox.path")} ${en("settings.sandbox.pathHelp")}`;
      } else {
        title = tx(`settings.runtimeConfig.fields.${key}.label`);
        description = tx(`settings.runtimeConfig.fields.${key}.help`);
        englishText = `${en(`settings.runtimeConfig.fields.${key}.label`)} ${en(`settings.runtimeConfig.fields.${key}.help`)}`;
      }

      let section: SettingsSectionKey = "advanced";
      let breadcrumb = advancedNav;
      let featureDialog: SettingsSearchDestination["featureDialog"];
      let openAdvanced = false;
      let targetId = `runtime-${field.path}`;
      let fallbackTargetId = field.when ? `runtime-${field.when.path}` : undefined;

      if (field.group === "observability") {
        section = "runtime";
        breadcrumb = `${runtimeNav} › ${tx("settings.observability.title")}`;
      } else if (field.group === "identity" || field.group === "sessions" || field.group === "tools") {
        section = "runtime";
        breadcrumb = `${runtimeNav} › ${tx(`settings.runtimeConfig.groups.${field.group}.title`)}`;
        if (field.kind === "idle-compaction") {
          fallbackTargetId = "runtime-agents.defaults.session_ttl_minutes-enabled";
        }
      } else if (field.group === "memory" || field.group === "web") {
        section = "capabilities";
        breadcrumb = capabilitiesNav;
      } else if (field.group === "network") {
        section = "capabilities";
        featureDialog = "browser";
        openAdvanced = true;
        breadcrumb = `${capabilitiesNav} › ${webTitle}`;
      } else if (field.group === "storage") {
        section = "capabilities";
        featureDialog = "image";
        openAdvanced = true;
        breadcrumb = `${capabilitiesNav} › ${imageTitle}`;
        fallbackTargetId = "image:max-images";
      } else if (field.group === "shell") {
        if (!sandboxActive && !execEnabled) {
          section = "runtime";
          targetId = "runtime-tools.exec.enable";
          fallbackTargetId = undefined;
        } else if (sandboxActive) {
          breadcrumb = `${advancedNav} › ${tx("settings.sandbox.title")}`;
          if (field.path !== "tools.exec.sandbox") {
            openAdvanced = true;
            fallbackTargetId = fallbackTargetId ?? "runtime-tools.exec.sandbox";
          }
        } else {
          breadcrumb = `${advancedNav} › ${tx("settings.runtimeConfig.groups.shell.title")}`;
        }
      } else {
        breadcrumb = `${advancedNav} › ${tx(`settings.runtimeConfig.groups.${field.group}.title`)}`;
      }

      items.push(
        makeSearchItem({
          id: `setting:runtime:${field.path}`,
          kind: "setting",
          section,
          featureDialog,
          openAdvanced: openAdvanced || undefined,
          targetId,
          fallbackTargetId,
          title,
          breadcrumb,
          description,
          value: formatRuntimeSummary(field, rawVal, t),
          configPath: field.path,
          defaultQuickJump:
            field.path === "tools.exec.sandbox" || field.path === "network.proxy" || undefined,
          englishText,
          keywords: RUNTIME_FIELD_KEYWORDS[field.path],
        }),
      );
    }
  }

  // 8. System info & About rows
  items.push(
    makeSearchItem({
      id: "setting:runtime:config-path",
      kind: "setting",
      section: "runtime",
      targetId: "runtime:config-path",
      title: tx("settings.rows.configPath"),
      breadcrumb: `${runtimeNav} › ${tx("settings.sections.system")}`,
      value: settings.runtime.config_path,
      englishText: en("settings.rows.configPath"),
      keywords: "config.json configuration file path location 配置文件 路径 位置",
    }),
  );
  if (!isNative) {
    items.push(
      makeSearchItem({
        id: "setting:runtime:gateway",
        kind: "setting",
        section: "runtime",
        targetId: "runtime:gateway",
        title: tx("settings.rows.gateway"),
        breadcrumb: `${runtimeNav} › ${tx("settings.sections.system")}`,
        value: `${settings.runtime.gateway_host}:${settings.runtime.gateway_port}`,
        englishText: en("settings.rows.gateway"),
        keywords: "gateway endpoint status host port 网关状态 当前网关",
      }),
    );
  }

  const aboutNav = nav("about");
  items.push(
    makeSearchItem({
      id: "setting:about:version",
      kind: "setting",
      section: "about",
      targetId: "about:version",
      title: tx("settings.about.version"),
      breadcrumb: aboutNav,
      value: settings.version?.current ? `v${settings.version.current}` : undefined,
      englishText: `${en("settings.about.version")} ${en("settings.about.checkForUpdates")} ${en("updates.channel.receivePreview")}`,
      keywords: "version update upgrade check preview channel beta 版本 检查更新 升级 预览版",
    }),
    makeSearchItem({
      id: "setting:about:documentation",
      kind: "setting",
      section: "about",
      targetId: "about:documentation",
      title: tx("settings.about.documentation"),
      breadcrumb: aboutNav,
      englishText: `${en("settings.about.documentation")} ${en("settings.about.sourceCode")} ${en("settings.about.reportIssue")}`,
      keywords: "documentation wiki guide help github source issue bug 官方文档 帮助 源码 问题反馈",
    }),
  );

  return items;
}

function scoreItem(item: SettingsSearchItem, queryLower: string, words: readonly string[]): number {
  if (!words.every((word) => item.searchText.includes(word))) return -1;

  if (item.titleLower === queryLower || item.pathLower === queryLower || item.pathLeafLower === queryLower) {
    return item.kind === "setting" ? 0 : 1;
  }
  if (
    item.titleLower.startsWith(queryLower) ||
    item.pathLower.startsWith(queryLower) ||
    item.pathLeafLower.startsWith(queryLower)
  ) {
    return item.kind === "setting" ? 2 : 3;
  }
  if (item.titleLower.includes(queryLower) || (item.pathLower && item.pathLower.includes(queryLower))) {
    return item.kind === "setting" ? 4 : 5;
  }
  if (
    words.every(
      (word) =>
        item.titleLower.includes(word) ||
        item.pathLower.includes(word) ||
        item.breadcrumbLower.includes(word),
    )
  ) {
    return item.kind === "setting" ? 6 : 7;
  }
  return item.kind === "setting" ? 8 : 9;
}

export function searchSettingsItems(
  items: readonly SettingsSearchItem[],
  rawQuery: string,
): { sections: SettingsSearchItem[]; settings: SettingsSearchItem[]; flat: SettingsSearchItem[] } {
  const queryLower = rawQuery.trim().toLocaleLowerCase();
  if (!queryLower) {
    const sections = items.filter((item) => item.kind === "section" && !["channels", "apps", "skills", "automations"].includes(item.section));
    const settings = items.filter((item) => item.defaultQuickJump);
    return { sections, settings, flat: [...sections, ...settings] };
  }

  const words = queryLower.split(/\s+/).filter(Boolean);
  const scored: Array<{ item: SettingsSearchItem; score: number; index: number }> = [];
  items.forEach((item, index) => {
    const score = scoreItem(item, queryLower, words);
    if (score >= 0) scored.push({ item, score, index });
  });
  scored.sort((a, b) => a.score - b.score || a.index - b.index);

  const sections = scored.filter(({ item }) => item.kind === "section").map(({ item }) => item);
  const settings = scored.filter(({ item }) => item.kind === "setting").map(({ item }) => item);
  // When searching for a specific setting, list matched settings first so Enter jumps directly to the top control.
  const exactSectionFirst = sections.length > 0 && sections[0].titleLower === queryLower;
  const flat = exactSectionFirst ? [...sections, ...settings] : [...settings, ...sections];
  return { sections, settings, flat };
}
