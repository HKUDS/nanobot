import type { TFunction } from "i18next";

import type { SettingsSectionKey } from "@/components/settings/contracts";
import { RUNTIME_CONFIG_FIELDS } from "@/components/settings/system/runtime-config-fields";
import type { SettingsPayload } from "@/lib/types";

export interface SettingsSearchDestination {
  section: SettingsSectionKey;
  targetId?: string;
  fallbackTargetId?: string;
  featureDialog?: "image" | "voice" | "browser";
  openAdvanced?: boolean;
}

export interface SettingsSearchItem extends SettingsSearchDestination {
  id: string;
  title: string;
  sectionLabel: string;
  searchText: string;
  titleLower: string;
  pathLower: string;
  pathLeafLower: string;
}

export interface BuildSettingsSearchOptions {
  t: TFunction;
  englishT?: TFunction | null;
  settings: SettingsPayload | null;
  runtimeValue?: (path: string) => string | boolean;
  sandboxSupported?: boolean;
}

const RUNTIME_FIELD_KEYWORDS: Record<string, string> = {
  "agents.defaults.langfuse_enabled": "langfuse tracing observability 追踪 可观测 监控",
  "agents.defaults.timezone_mode": "timezone system auto manual 时区 自动 手动",
  "agents.defaults.timezone": "timezone utc region 时区",
  "agents.defaults.dream.enabled": "dream memory consolidation 记忆 整理",
  "agents.defaults.provider_retry_mode": "retry persistent 重试",
  "agents.defaults.max_tool_iterations": "max tool iterations rounds 工具轮次 轮数",
  "agents.defaults.max_concurrent_subagents": "subagents concurrency 子任务 并发",
  "agents.defaults.max_tool_result_chars": "tool result length chars 结果长度",
  "agents.defaults.tool_hint_max_length": "tool summary hint length 摘要长度",
  "tools.max_session_messages_per_minute": "rate limit messages 消息频率 限流",
  "agents.defaults.session_ttl_minutes": "idle compaction session ttl 空闲压缩 自动压缩",
  "tools.exec.enable": "shell exec bash terminal 命令 终端",
  "tools.file.enable": "file read write edit 文件 读写",
  "tools.web.enable": "web fetch search 联网 网页",
  "tools.my.enable": "inspect config 查看配置",
  "tools.my.allow_set": "edit config 修改配置",
  "tools.exec.timeout": "command runtime timeout 命令超时 运行时长 超时",
  "tools.exec.path_prepend": "path prepend environment PATH优先 环境变量",
  "tools.exec.path_append": "path append environment PATH追加 环境变量",
  "tools.exec.sandbox": "sandbox bwrap seatbelt 沙箱 沙盒 隔离",
  "tools.exec.sandbox_launcher": "sandbox launcher path 沙箱启动器 沙盒路径",
  "tools.exec.sandbox_ro_binds": "sandbox read-only binds 只读挂载 只读路径",
  "tools.exec.sandbox_rw_binds": "sandbox writable binds 可写挂载 可写路径",
  "tools.exec.allowed_env_keys": "env variables allowlist 环境变量",
  "tools.exec.allow_patterns": "allow patterns command 允许命令 白名单",
  "tools.exec.deny_patterns": "deny patterns command 禁止命令 黑名单",
  "network.proxy": "proxy http socks 代理 共享代理",
  "tools.web.use_proxy": "web proxy 网页代理 使用代理",
  "tools.web.user_agent": "user-agent ua 请求头",
  "tools.restrict_to_workspace": "restrict workspace 限制工作区 目录限制",
  "tools.webui_allow_remote_package_install": "remote package install 远程安装",
  "tools.ssrf_whitelist": "ssrf whitelist cidr ip 内网白名单 允许IP",
  "tools.cli_apps.install_timeout": "cli install timeout 安装超时",
  "tools.cli_apps.run_timeout": "cli run timeout 运行超时",
  "tools.cli_apps.catalog_ttl_seconds": "cli catalog ttl 目录缓存",
  "gateway.host": "gateway host bind address 网关地址 监听地址",
  "gateway.port": "gateway port 网关端口 端口",
  "gateway.restart_mode": "gateway restart mode 重启方式 重启模式",
  "tools.image_generation.save_dir": "image save directory 图片保存目录 保存目录",
};

function makeItem(raw: {
  id: string;
  section: SettingsSectionKey;
  title: string;
  sectionLabel: string;
  targetId?: string;
  fallbackTargetId?: string;
  featureDialog?: "image" | "voice" | "browser";
  openAdvanced?: boolean;
  configPath?: string;
  description?: string;
  englishText?: string;
  keywords?: string;
}): SettingsSearchItem {
  const configPath = raw.configPath ?? "";
  const pathLower = configPath.toLocaleLowerCase();
  const pathLeafLower = (configPath.split(".").at(-1) ?? "").toLocaleLowerCase();
  return {
    id: raw.id,
    section: raw.section,
    title: raw.title,
    sectionLabel: raw.sectionLabel,
    targetId: raw.targetId,
    fallbackTargetId: raw.fallbackTargetId,
    featureDialog: raw.featureDialog,
    openAdvanced: raw.openAdvanced,
    titleLower: raw.title.toLocaleLowerCase(),
    pathLower,
    pathLeafLower,
    searchText: [
      raw.title,
      raw.sectionLabel,
      raw.description ?? "",
      configPath,
      configPath.replaceAll(".", " ").replaceAll("_", " "),
      raw.englishText ?? "",
      raw.keywords ?? "",
    ]
      .join(" ")
      .toLocaleLowerCase(),
  };
}

export function buildSettingsSearchItems({
  t,
  englishT,
  settings,
  runtimeValue,
  sandboxSupported = false,
}: BuildSettingsSearchOptions): SettingsSearchItem[] {
  const tx = (key: string, fallback?: string) =>
    fallback !== undefined ? t(key, { defaultValue: fallback }) : t(key);
  const en = (key: string) => (englishT ? englishT(key, { defaultValue: "" }) : "");
  const nav = (section: SettingsSectionKey) => tx(`settings.nav.${section}`, section);

  const appearanceNav = nav("appearance");
  const notificationsNav = nav("notifications");
  const modelsNav = nav("models");
  const capabilitiesNav = nav("capabilities");
  const runtimeNav = nav("runtime");
  const advancedNav = nav("advanced");
  const aboutNav = nav("about");

  const items: SettingsSearchItem[] = [
    // Appearance
    makeItem({
      id: "appearance:theme",
      section: "appearance",
      targetId: "appearance:theme",
      title: tx("settings.rows.theme"),
      sectionLabel: appearanceNav,
      englishText: `${en("settings.rows.theme")} ${en("settings.values.light")} ${en("settings.values.dark")}`,
      keywords: "theme dark light mode 主题 深色 浅色 夜间",
    }),
    makeItem({
      id: "appearance:reading-size",
      section: "appearance",
      targetId: "appearance:reading-size",
      title: tx("settings.rows.readingTextSize"),
      sectionLabel: appearanceNav,
      description: tx("settings.appearance.readingHelp"),
      englishText: en("settings.rows.readingTextSize"),
      keywords: "font text size 字号 字体大小",
    }),
    makeItem({
      id: "appearance:code-wrap",
      section: "appearance",
      targetId: "appearance:code-wrap",
      title: tx("settings.rows.codeWrap"),
      sectionLabel: appearanceNav,
      description: tx("settings.help.codeWrap"),
      englishText: en("settings.rows.codeWrap"),
      keywords: "code wrap 代码换行",
    }),
    makeItem({
      id: "appearance:language",
      section: "appearance",
      targetId: "appearance:language",
      title: tx("settings.rows.language"),
      sectionLabel: appearanceNav,
      englishText: en("settings.rows.language"),
      keywords: "language locale i18n 语言 中文 英文",
    }),
    makeItem({
      id: "appearance:background",
      section: "appearance",
      targetId: "appearance:background",
      title: tx("settings.appearance.background"),
      sectionLabel: appearanceNav,
      englishText: en("settings.appearance.background"),
      keywords: "background wallpaper blur 背景 壁纸",
    }),
    makeItem({
      id: "appearance:brand-logos",
      section: "appearance",
      targetId: "appearance:brand-logos",
      title: tx("settings.rows.brandLogos"),
      sectionLabel: appearanceNav,
      englishText: en("settings.rows.brandLogos"),
      keywords: "brand logos icons 品牌图标",
    }),
    makeItem({
      id: "appearance:activity-mode",
      section: "appearance",
      targetId: "appearance:activity-mode",
      title: tx("settings.rows.activityMode"),
      sectionLabel: appearanceNav,
      description: tx("settings.appearance.processHelp"),
      englishText: en("settings.rows.activityMode"),
      keywords: "activity details thinking 处理过程 思考",
    }),
    makeItem({
      id: "appearance:file-edit-display",
      section: "appearance",
      targetId: "appearance:file-edit-display",
      title: tx("settings.rows.fileEditDisplay"),
      sectionLabel: appearanceNav,
      englishText: en("settings.rows.fileEditDisplay"),
      keywords: "edit diff preview 修改预览 代码差异",
    }),

    // Notifications
    makeItem({
      id: "notifications:browser",
      section: "notifications",
      targetId: "notifications:browser",
      title: tx("settings.rows.browserNotifications"),
      sectionLabel: notificationsNav,
      description: tx("settings.help.browserNotifications"),
      englishText: en("settings.rows.browserNotifications"),
      keywords: "browser notifications push 浏览器通知",
    }),
    makeItem({
      id: "notifications:reply-preview",
      section: "notifications",
      targetId: "notifications:reply-preview",
      fallbackTargetId: "notifications:browser",
      title: tx("settings.rows.notificationReplyPreview"),
      sectionLabel: notificationsNav,
      description: tx("settings.help.notificationReplyPreview"),
      englishText: en("settings.rows.notificationReplyPreview"),
      keywords: "reply preview 回复预览",
    }),
    makeItem({
      id: "notifications:sound",
      section: "notifications",
      targetId: "notifications:sound",
      title: tx("settings.rows.notificationSound"),
      sectionLabel: notificationsNav,
      description: tx("settings.help.notificationSound"),
      englishText: en("settings.rows.notificationSound"),
      keywords: "sound chime 完成音效 提示音",
    }),

    // Usage
    makeItem({
      id: "section:usage",
      section: "usage",
      title: nav("usage"),
      sectionLabel: tx("settings.sidebar.title"),
      englishText: en("settings.nav.usage"),
      keywords: "token usage cost cache 用量 统计 令牌",
    }),
  ];

  if (!settings) return items;

  const providerNames = settings.providers.map((p) => `${p.name} ${p.label}`).join(" ");
  const webSearchProviderNames = settings.web_search.providers.map((p) => `${p.name} ${p.label}`).join(" ");

  // Models & Providers
  items.push(
    makeItem({
      id: "models:presets",
      section: "models",
      targetId: "models:presets",
      title: tx("settings.models.presets"),
      sectionLabel: modelsNav,
      englishText: `${en("settings.models.presets")} ${en("settings.models.reasoningEffort")} ${en("settings.rows.contextWindow")} ${en("settings.models.temperature")}`,
      keywords: "model presets fallback reasoning temperature context window 模型预设 主模型 推理 温度 上下文",
    }),
    makeItem({
      id: "models:new-preset",
      section: "models",
      targetId: "models:new-preset",
      fallbackTargetId: "models:presets",
      title: tx("settings.models.newPreset", "New preset"),
      sectionLabel: modelsNav,
      englishText: en("settings.models.newPreset"),
      keywords: "new preset 新建预设 添加模型",
    }),
    makeItem({
      id: "models:providers",
      section: "models",
      targetId: "models:providers",
      fallbackTargetId: "models:presets",
      title: tx("settings.providers.manageProviders"),
      sectionLabel: modelsNav,
      englishText: `${en("settings.providers.manageProviders")} ${en("settings.byok.apiKey")}`,
      keywords: `providers api key oauth 提供商 密钥 ${providerNames}`,
    }),
  );

  // Capabilities & sub-dialogs
  const imageTitle = tx("settings.rows.imageGeneration");
  const voiceTitle = tx("settings.rows.transcription");
  const webTitle = tx("settings.runtimeConfig.groups.web.title");

  items.push(
    makeItem({
      id: "capabilities:image",
      section: "capabilities",
      targetId: "capabilities:image",
      title: imageTitle,
      sectionLabel: capabilitiesNav,
      englishText: en("settings.rows.imageGeneration"),
      keywords: "image generation 图片生成 生图",
    }),
    makeItem({
      id: "image:model",
      section: "capabilities",
      featureDialog: "image",
      targetId: "image:model",
      title: tx("settings.rows.imageModel"),
      sectionLabel: imageTitle,
      configPath: "tools.image_generation.model",
      englishText: en("settings.rows.imageModel"),
      keywords: "image model 图片模型 生图模型",
    }),
    makeItem({
      id: "image:aspect-ratio",
      section: "capabilities",
      featureDialog: "image",
      targetId: "image:aspect-ratio",
      title: tx("settings.rows.defaultAspectRatio"),
      sectionLabel: imageTitle,
      configPath: "tools.image_generation.default_aspect_ratio",
      englishText: en("settings.rows.defaultAspectRatio"),
      keywords: "aspect ratio 默认比例 宽高比",
    }),
    makeItem({
      id: "image:size",
      section: "capabilities",
      featureDialog: "image",
      targetId: "image:size",
      title: tx("settings.rows.defaultImageSize"),
      sectionLabel: imageTitle,
      configPath: "tools.image_generation.default_image_size",
      englishText: en("settings.rows.defaultImageSize"),
      keywords: "image size 默认尺寸 分辨率",
    }),
    makeItem({
      id: "image:max-images",
      section: "capabilities",
      featureDialog: "image",
      openAdvanced: true,
      targetId: "image:max-images",
      title: tx("settings.rows.maxImagesPerTurn"),
      sectionLabel: imageTitle,
      configPath: "tools.image_generation.max_images_per_turn",
      englishText: en("settings.rows.maxImagesPerTurn"),
      keywords: "max images 图片上限",
    }),

    makeItem({
      id: "capabilities:voice",
      section: "capabilities",
      targetId: "capabilities:voice",
      title: voiceTitle,
      sectionLabel: capabilitiesNav,
      description: tx("settings.help.transcription"),
      englishText: en("settings.rows.transcription"),
      keywords: "voice transcription whisper groq 语音转写 麦克风",
    }),
    makeItem({
      id: "voice:language",
      section: "capabilities",
      featureDialog: "voice",
      targetId: "voice:language",
      title: tx("settings.rows.transcriptionLanguage"),
      sectionLabel: voiceTitle,
      configPath: "tools.transcription.language",
      englishText: en("settings.rows.transcriptionLanguage"),
      keywords: "voice transcription language 转写语言 识别语言",
    }),
    makeItem({
      id: "voice:duration",
      section: "capabilities",
      featureDialog: "voice",
      openAdvanced: true,
      targetId: "voice:duration",
      title: tx("settings.rows.voiceDuration"),
      sectionLabel: voiceTitle,
      configPath: "tools.transcription.max_duration_sec",
      englishText: en("settings.rows.voiceDuration"),
      keywords: "voice max duration 最长时长 录音时长",
    }),
    makeItem({
      id: "voice:upload",
      section: "capabilities",
      featureDialog: "voice",
      openAdvanced: true,
      targetId: "voice:upload",
      title: tx("settings.rows.voiceUpload"),
      sectionLabel: voiceTitle,
      configPath: "tools.transcription.max_upload_mb",
      englishText: en("settings.rows.voiceUpload"),
      keywords: "voice max upload 最大上传",
    }),

    makeItem({
      id: "web:provider",
      section: "capabilities",
      featureDialog: "browser",
      targetId: "web:provider",
      title: tx("settings.byok.webSearch.provider"),
      sectionLabel: webTitle,
      configPath: "tools.web.search.provider",
      englishText: `${en("settings.sections.webSearch")} ${en("settings.byok.webSearch.provider")}`,
      keywords: `web search provider ${webSearchProviderNames} 网络搜索 搜索提供商`,
    }),
    makeItem({
      id: "web:max-results",
      section: "capabilities",
      featureDialog: "browser",
      openAdvanced: true,
      targetId: "web:max-results",
      title: tx("settings.rows.maxResults"),
      sectionLabel: webTitle,
      configPath: "tools.web.search.max_results",
      englishText: en("settings.rows.maxResults"),
      keywords: "max results 结果上限",
    }),
    makeItem({
      id: "web:timeout",
      section: "capabilities",
      featureDialog: "browser",
      openAdvanced: true,
      targetId: "web:timeout",
      title: tx("settings.rows.timeout"),
      sectionLabel: webTitle,
      configPath: "tools.web.search.timeout",
      englishText: en("settings.rows.timeout"),
      keywords: "search timeout 搜索超时",
    }),
    makeItem({
      id: "web:jina-reader",
      section: "capabilities",
      featureDialog: "browser",
      openAdvanced: true,
      targetId: "web:jina-reader",
      title: tx("settings.rows.jinaReader"),
      sectionLabel: webTitle,
      configPath: "tools.web.fetch.use_jina_reader",
      description: tx("settings.help.jinaReader"),
      englishText: en("settings.rows.jinaReader"),
      keywords: "jina reader 网页读取",
    }),

    // Advanced safety
    makeItem({
      id: "advanced:local-service-access",
      section: "advanced",
      targetId: "advanced:local-service-access",
      title: tx("settings.rows.localServiceAccess"),
      sectionLabel: advancedNav,
      configPath: "tools.webui_allow_local_service_access",
      description: tx("settings.help.localServiceAccess"),
      englishText: en("settings.rows.localServiceAccess"),
      keywords: "local service localhost 本机服务 本地服务",
    }),
    makeItem({
      id: "advanced:default-access",
      section: "advanced",
      targetId: "advanced:default-access",
      title: tx("settings.rows.webuiDefaultAccess"),
      sectionLabel: advancedNav,
      configPath: "tools.webui_default_access_mode",
      description: tx("settings.help.webuiDefaultAccess"),
      englishText: en("settings.rows.webuiDefaultAccess"),
      keywords: "default access permission 默认权限 完全访问",
    }),
  );

  // Runtime config fields
  if (settings.runtime_config) {
    const readRuntime = (path: string) =>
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

      const key = field.path.replaceAll(".", "_");
      let title: string;
      let description: string | undefined;
      let englishText: string;

      if (field.path === "agents.defaults.langfuse_enabled") {
        title = "Langfuse";
        description = tx("settings.observability.allow");
        englishText = `Langfuse ${en("settings.observability.title")}`;
      } else if (field.kind === "idle-compaction") {
        title = tx("settings.runtimeConfig.idleCompaction.label");
        description = tx("settings.runtimeConfig.idleCompaction.help");
        englishText = en("settings.runtimeConfig.idleCompaction.label");
      } else if (field.path === "tools.exec.sandbox_launcher") {
        title = tx("settings.sandbox.path");
        description = tx("settings.sandbox.pathHelp");
        englishText = en("settings.sandbox.path");
      } else {
        title = tx(`settings.runtimeConfig.fields.${key}.label`);
        description = tx(`settings.runtimeConfig.fields.${key}.help`);
        englishText = en(`settings.runtimeConfig.fields.${key}.label`);
      }

      let section: SettingsSectionKey = "advanced";
      let sectionLabel = advancedNav;
      let featureDialog: SettingsSearchDestination["featureDialog"];
      let openAdvanced = false;
      let targetId = `runtime-${field.path}`;
      let fallbackTargetId = field.when ? `runtime-${field.when.path}` : undefined;

      if (field.group === "observability" || field.group === "identity" || field.group === "sessions" || field.group === "tools") {
        section = "runtime";
        sectionLabel = runtimeNav;
        if (field.kind === "idle-compaction") {
          fallbackTargetId = "runtime-agents.defaults.session_ttl_minutes-enabled";
        }
      } else if (field.group === "memory" || field.group === "web") {
        section = "capabilities";
        sectionLabel = capabilitiesNav;
      } else if (field.group === "network") {
        section = "capabilities";
        featureDialog = "browser";
        openAdvanced = true;
        sectionLabel = webTitle;
      } else if (field.group === "storage") {
        section = "capabilities";
        featureDialog = "image";
        openAdvanced = true;
        sectionLabel = imageTitle;
        fallbackTargetId = "image:max-images";
      } else if (field.group === "shell") {
        if (!sandboxActive && !execEnabled) {
          section = "runtime";
          sectionLabel = runtimeNav;
          targetId = "runtime-tools.exec.enable";
          fallbackTargetId = undefined;
        } else if (sandboxActive && field.path !== "tools.exec.sandbox") {
          openAdvanced = true;
          fallbackTargetId = fallbackTargetId ?? "runtime-tools.exec.sandbox";
        }
      }

      items.push(
        makeItem({
          id: `runtime:${field.path}`,
          section,
          featureDialog,
          openAdvanced: openAdvanced || undefined,
          targetId,
          fallbackTargetId,
          title,
          sectionLabel,
          description,
          configPath: field.path,
          englishText,
          keywords: RUNTIME_FIELD_KEYWORDS[field.path],
        }),
      );
    }
  }

  // System & About
  items.push(
    makeItem({
      id: "runtime:config-path",
      section: "runtime",
      targetId: "runtime:config-path",
      title: tx("settings.rows.configPath"),
      sectionLabel: runtimeNav,
      englishText: en("settings.rows.configPath"),
      keywords: "config.json path 配置文件 路径",
    }),
    makeItem({
      id: "about:version",
      section: "about",
      targetId: "about:version",
      title: tx("settings.about.version"),
      sectionLabel: aboutNav,
      englishText: `${en("settings.about.version")} ${en("settings.about.checkForUpdates")}`,
      keywords: "version update 版本 检查更新",
    }),
  );

  return items;
}

function scoreItem(item: SettingsSearchItem, queryLower: string, words: readonly string[]): number {
  if (!words.every((word) => item.searchText.includes(word))) return -1;
  if (item.titleLower === queryLower || item.pathLower === queryLower || item.pathLeafLower === queryLower) return 0;
  if (item.titleLower.startsWith(queryLower) || item.pathLower.startsWith(queryLower) || item.pathLeafLower.startsWith(queryLower)) return 1;
  if (item.titleLower.includes(queryLower) || (item.pathLower && item.pathLower.includes(queryLower))) return 2;
  return 3;
}

export function matchSettingsSearchItems(
  items: readonly SettingsSearchItem[],
  rawQuery: string,
  limit = 8,
): SettingsSearchItem[] {
  const queryLower = rawQuery.trim().toLocaleLowerCase();
  if (!queryLower) return [];

  const words = queryLower.split(/\s+/).filter(Boolean);
  const scored: Array<{ item: SettingsSearchItem; score: number; index: number }> = [];
  items.forEach((item, index) => {
    const score = scoreItem(item, queryLower, words);
    if (score >= 0) scored.push({ item, score, index });
  });
  scored.sort((a, b) => a.score - b.score || a.index - b.index);
  return scored.slice(0, limit).map(({ item }) => item);
}
