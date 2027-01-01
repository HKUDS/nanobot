param(
    [string]$InstallDir = "",
    [ValidateSet("stable", "beta")][string]$Channel = "stable"
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "runtime-paths.ps1")
. (Join-Path $PSScriptRoot "smoke-process.ps1")
. (Join-Path $PSScriptRoot "release-manifest.ps1")
$paths = Get-DesktopPackagePaths $root (Get-ReleaseManifest -Root $root) $Channel
$publishDir = $paths.Publish
$uvDir = Join-Path $root "resources\uv"
$wheelDir = Join-Path $root "resources\nanobot"
$releaseManifest = $paths.Manifest

$InstallDir = Get-SmokeInstallDir $InstallDir -New

$dataDir = Join-Path $InstallDir "data"
$gatewayPort = "18791"
$webUiPort = "8766"

if (-not (Test-Path -LiteralPath (Join-Path $publishDir "NanobotTray.exe"))) {
    throw "NanobotTray.exe is missing. Run scripts\build.ps1 -SkipInstaller first."
}

$uvFiles = @("uv.exe", "uvx.exe", "uvw.exe")
foreach ($name in $uvFiles) {
    if (-not (Test-Path -LiteralPath (Join-Path $uvDir $name))) {
        throw "Missing resources\uv\$name. Run scripts\fetch-uv.ps1 first."
    }
}

$wheels = @(Get-ChildItem -LiteralPath $wheelDir -Filter "nanobot_ai-*.whl" -File)
if ($wheels.Count -ne 1) {
    throw "Expected one bundled nanobot-ai wheel. Run scripts\build.ps1 without -SkipWheel."
}

New-Item -ItemType Directory -Path $InstallDir | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $InstallDir "resources\uv") | Out-Null
$installedWheelDir = Join-Path $InstallDir "resources\nanobot\webui"
New-Item -ItemType Directory -Force -Path $installedWheelDir | Out-Null
New-Item -ItemType Directory -Force -Path (Join-Path $InstallDir "runtime") | Out-Null

Copy-Item -LiteralPath (Join-Path $publishDir "NanobotTray.exe") -Destination $InstallDir -Force
foreach ($name in $uvFiles) {
    Copy-Item -LiteralPath (Join-Path $uvDir $name) -Destination (Join-Path $InstallDir "resources\uv") -Force
}
Copy-Item -LiteralPath $wheels[0].FullName -Destination $installedWheelDir -Force
Copy-Item -LiteralPath (Join-Path $root "artifacts\win-x64\constraints.txt") `
    -Destination $installedWheelDir -Force
Copy-Item -LiteralPath $releaseManifest `
    -Destination (Join-Path $InstallDir "resources\release-manifest.json") -Force
Copy-Item -LiteralPath (Join-Path (Split-Path $releaseManifest) "offline.zip") -Destination (Join-Path $InstallDir "resources")

$isolatedHome = Join-Path $InstallDir "smoke-profile"
New-Item -ItemType Directory -Path $isolatedHome | Out-Null
$oldUserProfile = $env:USERPROFILE
$oldHome = $env:HOME
$env:USERPROFILE = $isolatedHome
$env:HOME = $isolatedHome
$env:NANOBOT_DESKTOP_GATEWAY_PORT = $gatewayPort
$env:NANOBOT_DESKTOP_WEBUI_PORT = $webUiPort
try {
    $exitCode = Invoke-ProcessOnly (Join-Path $InstallDir "NanobotTray.exe") @("--bootstrap")
    if ($exitCode -ne 0) {
        throw "Bootstrap failed with exit code $exitCode"
    }
}
finally {
    $env:USERPROFILE = $oldUserProfile
    $env:HOME = $oldHome
    Remove-Item Env:\NANOBOT_DESKTOP_GATEWAY_PORT -ErrorAction SilentlyContinue
    Remove-Item Env:\NANOBOT_DESKTOP_WEBUI_PORT -ErrorAction SilentlyContinue
}

Assert-IsolatedProfile $isolatedHome (Get-InstalledLeaseId $InstallDir)

$nanobotExe = Get-InstalledNanobotExe -InstallDir $InstallDir
if (-not (Test-Path -LiteralPath $nanobotExe)) {
    throw "Expected nanobot.exe was not created at $nanobotExe"
}

$layout = Get-InstalledRuntimeLayout -InstallDir $InstallDir
$enginePython = Join-Path $layout "tools\nanobot-ai\Scripts\python.exe"
& $enginePython -IB -c 'import sys; from nanobot.update_plan import inspect_installation; assert inspect_installation().owner == sys.argv[1]' application
if ($LASTEXITCODE -ne 0) { throw "The bundled Python environment is not recognized as desktop-owned." }
if (Test-Path -LiteralPath (Join-Path $layout "tools\nanobot-ai\Lib\site-packages\nanobot\tui\bin")) {
    throw "The installed Desktop engine unexpectedly includes a native TUI."
}

& $nanobotExe --version
if ($LASTEXITCODE -ne 0) {
    throw "nanobot.exe --version failed with exit code $LASTEXITCODE"
}

$trayLog = Join-Path $dataDir "logs\tray.log"
if (-not (Test-Path -LiteralPath $trayLog)) {
    throw "Expected tray log was not created at $trayLog"
}

$logText = Get-Content -Raw -LiteralPath $trayLog
if ($logText.Contains($dataDir) -or $logText -match '\[(OUT|ERR)\]|\.onboard\.tmp|file:/') {
    throw "Bootstrap recorded private arguments or raw subprocess output in the tray log."
}
if ($logText -notmatch '--offline python install .*--mirror file:' -or
    $logText -notmatch '--offline tool install .*--no-index .*--find-links') {
    throw "Bootstrap did not use the offline Python mirror and wheelhouse."
}
if (Test-Path -LiteralPath (Join-Path $layout "offline")) {
    throw "Runtime still contains temporary setup inputs."
}

$configPath = Join-Path $dataDir "config.json"
if (-not (Test-Path -LiteralPath $configPath)) {
    throw "Expected config.json was not created at $configPath"
}

$config = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json
$expectedWorkspace = Join-Path $dataDir "workspace"
if ($config.agents.defaults.workspace -ne $expectedWorkspace) {
    throw "Unexpected workspace in config.json: $($config.agents.defaults.workspace)"
}

if ($config.agents.defaults.provider -ne "auto" -or
    -not [string]::IsNullOrWhiteSpace($config.providers.ollama.apiBase)) {
    throw "Desktop must not select a provider for new users."
}

if ($config.channels.websocket.port -ne [int]$webUiPort) {
    throw "Unexpected WebUI port in config.json: $($config.channels.websocket.port)"
}

if ($config.gateway.port -ne [int]$gatewayPort) {
    throw "Unexpected gateway port in config.json: $($config.gateway.port)"
}

if (-not $config.channels.websocket.websocketRequiresToken) {
    throw "WebSocket token protection must be enabled."
}
if ([string]::IsNullOrWhiteSpace($config.channels.websocket.tokenIssueSecret)) {
    throw "WebUI bootstrap secret must be generated."
}

# A hard link is not marked as a reparse point. Test the native link-count check.
$aliasPath = Join-Path $dataDir "shared-config.json"
$digest = (Get-FileHash -LiteralPath $configPath).Hash
New-Item -ItemType HardLink -Path $aliasPath -Target $configPath | Out-Null
try {
    if ((Invoke-ProcessOnly (Join-Path $InstallDir "NanobotTray.exe") @("--bootstrap")) -ne 1 -or
        (Get-FileHash -LiteralPath $configPath).Hash -ne $digest -or
        (Get-FileHash -LiteralPath $aliasPath).Hash -ne $digest) {
        throw "Bootstrap accepted or modified a shared config."
    }
}
finally { Remove-Item -LiteralPath $aliasPath }

$config.agents.defaults.model = "llama3.2"
$config.providers.ollama.apiBase = "http://localhost:11434/v1"
$config | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $configPath -Encoding utf8
if ((Invoke-ProcessOnly (Join-Path $InstallDir "NanobotTray.exe") @("--bootstrap")) -ne 0) {
    throw "Configuration preservation bootstrap failed to run."
}
$migrated = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json
if ($migrated.agents.defaults.model -ne "llama3.2" -or
    $migrated.providers.ollama.apiBase -ne "http://localhost:11434/v1") {
    throw "Desktop must not overwrite an existing user's model configuration."
}

$installStatePath = Join-Path $InstallDir "runtime\install-state.json"
if (-not (Test-Path -LiteralPath $installStatePath)) {
    throw "Runtime install state was not written: $installStatePath"
}
$release = Get-Content -Raw -LiteralPath $releaseManifest | ConvertFrom-Json
$installState = Get-Content -Raw -LiteralPath $installStatePath | ConvertFrom-Json
if ($installState.nanobotCommit -ne $release.nanobot.commit -or
    $installState.wheelSha256 -ne $release.nanobot.wheelSha256 -or
    $installState.offlineSha256 -ne $release.offlineSha256 -or
    $installState.pythonVersion -ne $release.pythonVersion -or
    $installState.schemaVersion -ne 2 -or
    [string]::IsNullOrWhiteSpace([string]$installState.runtimeRelease)) {
    throw "Runtime install state does not match the release manifest."
}

if (-not (Test-Path -LiteralPath $expectedWorkspace)) {
    throw "Expected workspace was not created at $expectedWorkspace"
}

[IO.File]::WriteAllText((Join-Path $InstallDir ".nanobot-smoke"), $InstallDir)
Write-Host "Smoke bootstrap succeeded:"
Write-Host "  InstallDir: $InstallDir"
Write-Host "  DataDir:    $dataDir"
Write-Host "  Config:     $configPath"
Write-Host "  Private Python and dependencies installed offline"
