# nanobot desktop

> 面向 Windows、macOS 和 Linux 的轻量原生 nanobot 桌面端。

<div align="center">
  <a href="./README.md">English</a> |
  <a href="./README.zh-CN.md">简体中文</a>
</div>

nanobot desktop 不打包 Chromium，也不复制 WebUI。Windows 宿主使用系统安装的
Edge WebView2 Runtime，macOS 使用系统 WKWebView，Linux 使用 GTK 4 与 WebKitGTK。
三个宿主都通过 nanobot 公开 CLI 控制同一个 `nanobot-ai` wheel。
Windows 和 Linux 将它安装到 uv 管理的私有环境；macOS App 直接携带完整的
Python 环境。三者都不会修改全局 Python、uv、virtualenv、
shell profile 或用户 `PATH`。

| 改动范围 | 代码位置 |
| --- | --- |
| 原生窗口与系统集成 | [macOS](macos/) · [Windows](windows/) · [Linux](linux/) |
| 运行环境与打包 | [脚本](scripts/) · [Windows 安装器](installer/) · [工具版本](release.json) |
| 智能体、权限或共享界面 | [Python 网关](../nanobot/) · [WebUI](../webui/) |

## 支持平台

- Windows 10/11 x64：原生 C# WinForms 托盘和 per-user NSIS 安装包。
- macOS 13 及以上：原生 AppKit/WKWebView 窗口与 SwiftUI 菜单栏应用，Apple
  Silicon 与 Intel 分别提供 DMG。
- macOS 直接携带 Python 环境。Windows 从安装包离线安装私有 Python 环境，
  仍需系统已安装 WebView2 Runtime。
- Linux（glibc x64 和 ARM64）：[从源码运行 GTK 桌面端或构建 Debian 安装包](docs/development.md#build-the-core-on-linux)。

## 产品形态

- [nanobot (beta)](docs/beta-main-updates.md) 可从 macOS Dock、Windows 托盘或 Linux 窗口菜单选择 **Update to main…**，在本机构建已通过 CI 的最新内核。
- Windows 和 macOS 可从系统托盘或菜单栏打开共享 WebUI、管理网关。
- Windows 和 macOS 关闭窗口不会停止网关。在 macOS 上，点 Dock 图标就能回到原窗口，未发送的草稿也还在。Linux 关闭窗口会退出对应版本并停止它的网关。
- 手动打开 macOS 应用时默认显示桌面窗口；登录时启动则只在菜单栏静默驻留。
- Windows 和 macOS 支持在浏览器中打开界面及登录时启动。macOS 还提供原生项目目录选择器。
- macOS 可校验随 App 携带的安装内容，Windows 可修复私有 runtime；两种操作
  都不覆盖 config、workspace、transcripts 或 logs。
- 桌面端不内置 TUI，也不安装终端命令。Windows 和 macOS 可用单独安装的 nanobot CLI 连接正在运行的桌面端。
- gateway 与 WebSocket 只监听 loopback，并强制 token authentication。
- wheel 来自构建时选定的 nanobot 提交；uv、Python、依赖版本
  和校验值也全部固定。

## 数据与运行时

Windows 把程序和数据放在用户选择的安装目录。macOS 把只读的 Python 与
nanobot runtime 放进 `/Applications/Nanobot.app`，只有可变数据位于
`~/Library/Application Support/Nanobot`：

```text
Nanobot/
  data/
    config.json
    workspace/
    webui/
    logs/
    desktop-state.json
```

首次配置通过显式 config 与 workspace 路径创建；后续命令继续显式传入 config，
不会覆盖用户自定义的 workspace 或 provider。替换 macOS 应用前请先退出；
`Verify Installation` 会校验应用自带的命令并补齐缺失的桌面设置。
删除桌面应用默认保留用户数据。

## 构建

先进入 `desktop/`。可指定 HKUDS/nanobot 的 `main`、正式版标签或完整提交号。
内核与桌面端在同一仓库时，可以把 `main` 换成 `--local` 联调当前分支已提交的内核和 WebUI。
所有平台[共用一份锁文件](docs/development.md#release-inputs)，换内核不需要改 desktop 源码。
并行构建请使用独立的工作目录。
下列命令默认打白底普通版。同一条桌面 `main`、同一份内核锁也能
[单独打黑金 beta，或一次打两个包](docs/development.md#build-channels)，不用切分支。

Windows（PowerShell 7、.NET 8、Python 3.11+〔PATH 中的 `python`〕、curl、Bun 1.3.13）：

```powershell
python scripts/prepare_core.py main
.\scripts\validate-release.ps1
.\scripts\fetch-nsis.ps1
.\scripts\build.ps1
```

macOS（Xcode command line tools、Python 3.11+、Bun 1.3.13）：

```bash
python3 scripts/prepare_core.py main
scripts/macos/build.sh macos-arm64   # Intel 使用 macos-x64
scripts/macos/smoke.sh macos-arm64
scripts/macos/verify-artifacts.sh macos-arm64
```

本地构建生成 unsigned/ad-hoc signed 测试产物；`SKIP_DMG=1` 可只构建能直接运行的
macOS App，不生成安装包。本地构建不会发布。
对外分发前须完成[分发检查](docs/development.md#distribution-checks)。

## 离线安装

Windows 普通版和 beta 都自带锁定版本的 nanobot、Python 和依赖。
安装后保留一份压缩包以便修复，两项操作均无需访问 GitHub 或 PyPI。
beta 手动更新到 main 仍需网络和 Bun。

## 开发者文档

按改动的平台执行[桌面端检查](docs/development.md#local-checks)。

- [桌面端开发](docs/development.md)
- [Native host 边界](docs/host-contract.md)
- [Desktop/Python 共存](docs/local-instance-coexistence.md)
- [终端接入与本地验证](docs/terminal-access.md)
