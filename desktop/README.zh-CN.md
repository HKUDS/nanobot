# nanobot desktop

[English](README.md)

nanobot 桌面端在本机运行 [Python 网关](../nanobot/)，用系统自带的浏览器组件在原生窗口中打开[同一套 WebUI](../webui/)。不需要维护第二套界面，也不随应用打包 Chromium。

- [macOS 13+](macos/)（Apple 芯片或 Intel）：AppKit + WKWebView。关窗后网关继续运行，点 Dock 图标即可回到原窗口。
- [Windows 10/11](windows/)（x64）：WinForms + WebView2。关窗后网关继续运行，可从系统托盘重新打开窗口。
- [Linux](linux/)（glibc x64 或 ARM64）：GTK 4 + WebKitGTK。关窗即退出应用，并停止该版本的网关。

## 构建

三端一起打包：在 GitHub Actions 打开 [Build desktop candidates](../.github/workflows/desktop-candidate.yml)，
点击 **Run workflow**，选择分支和版本：**beta**（默认黑金版）、**stable**（普通版）或 **both**（两版）。
这只生成[测试安装包](docs/development.md#desktop-candidates)，不会发布新版本。

进入 `desktop/`，只执行当前平台的命令。需要 Git、Python 3.11+ 和 Bun 1.3.13。
首次构建会下载依赖，不会发布任何产物。

`--local` 从当前 Git **提交**构建网关和 WebUI，修改了这两部分要先提交。原生窗口代码直接从工作目录构建。
如需换用其他内核，把 `--local` 换成 `main`、正式版标签或完整的提交 SHA。

### macOS

安装 Xcode 命令行工具。Intel 机型请将 `mac_target` 设为 `macos-x64`。以下命令构建并测试应用，不生成磁盘映像：

```bash
mac_target=macos-arm64
python3 scripts/prepare_core.py --local
SKIP_DMG=1 scripts/macos/build.sh \
  "$mac_target"
scripts/macos/smoke.sh "$mac_target"
```

应用位于 `artifacts/macos/<target>/Nanobot.app`。如需 DMG，去掉 `SKIP_DMG=1`，构建后再运行 `scripts/macos/verify-artifacts.sh "$mac_target"`。
安装时先将应用拖到「应用程序」，再从那里打开。

### Windows

使用 PowerShell 7，安装 .NET 8 SDK，确保能直接运行 `python` 和 `curl`。

```powershell
python scripts/prepare_core.py --local
.\scripts\validate-release.ps1
.\scripts\fetch-nsis.ps1
.\scripts\build.ps1
```

`dist/` 中的[安装包](installer/)已包含 Python 和依赖，安装和修复都可离线完成。系统仍需安装 WebView2 Runtime。

### Linux

先安装 [GTK 依赖和指定版本的 uv](docs/development.md#build-the-core-on-linux)。
窗口使用系统自带的 `python3`，网关使用独立的 Python 环境。

```bash
python3 scripts/prepare_core.py --local
python3 scripts/build_linux.py
```

运行 `artifacts/linux-x64/stable/nanobot`（ARM64 请将 `linux-x64` 换成 `linux-arm64`）。
如需 Debian 安装包，在构建命令末尾加上 `--deb`。

## 版本与数据

上面的命令默认构建普通版。同一份[内核锁文件](docs/development.md#release-inputs)也能用来[单独构建黑金 beta，或依次构建两个版本](docs/development.md#build-channels)。并行构建时请使用不同的工作目录。

只有 beta 提供 [Update to main…](docs/beta-main-updates.md)。当前 `main` 通过 CI 后，可在本机构建它的**内核和 WebUI**，需要联网和 Bun。
更新原生窗口仍需安装新版桌面端。不要用 `pip` 或 `uv` 更新桌面端自带的 Python 环境。

普通版和 beta 各自保存数据，不会修改 shell 配置，也不会自动导入 `~/.nanobot`。
如需复制历史对话或模型配置（含 API 密钥），在桌面窗口打开**设置 → 系统 → 本机数据**，选择可信来源。

- **macOS**：`~/Library/Application Support/` 下的 `Nanobot/data` 或 `NanobotBeta/data`。
- **Windows**：对应版本安装目录中的 `data`，卸载时默认保留。
- **Linux**：XDG 数据目录下的 `ai.nanobot.Desktop` 或 `ai.nanobot.Desktop.Beta`。

## 参与开发

窗口行为和系统集成放在[原生端](docs/host-contract.md)，智能体行为与权限由网关负责，共用控件放在 WebUI。
[构建脚本](scripts/)使用 [release.json](release.json) 中指定的工具版本。

改动后运行对应的[本地检查](docs/development.md#local-checks)。与独立安装的 CLI 联调时，参阅[本机多实例](docs/local-instance-coexistence.md)和[终端接入](docs/terminal-access.md)。
只有 macOS 和 Windows 支持终端接入。分享安装包前请先完成[分发检查](docs/development.md#distribution-checks)。
