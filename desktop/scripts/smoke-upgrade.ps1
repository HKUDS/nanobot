param([string]$InstallDir = "")

$ErrorActionPreference = "Stop"

. (Join-Path $PSScriptRoot "runtime-paths.ps1")
. (Join-Path $PSScriptRoot "smoke-process.ps1")
$InstallDir = Get-SmokeInstallDir $InstallDir

$trayExe = Join-Path $InstallDir "NanobotTray.exe"
$nanobotExe = Get-InstalledNanobotExe -InstallDir $InstallDir
$dataDir = Join-Path $InstallDir "data"
$configPath = Join-Path $dataDir "config.json"
$constraintsPath = Join-Path $InstallDir "resources\nanobot\webui\constraints.txt"
$customWorkspace = Join-Path $dataDir ".nanobot-custom-workspace"
$transcriptPath = Join-Path $dataDir "webui\upgrade-sentinel.jsonl"

if (-not (Test-Path -LiteralPath $nanobotExe)) {
    throw "Run scripts\smoke-bootstrap.ps1 first."
}

New-Item -ItemType Directory -Force -Path $customWorkspace | Out-Null
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $transcriptPath) | Out-Null
Set-Content -LiteralPath (Join-Path $customWorkspace "keep.txt") -Value "workspace-sentinel"
Set-Content -LiteralPath $transcriptPath -Value '{"type":"turn_end","sentinel":true}'

$config = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json
$config.agents.defaults.workspace = $customWorkspace
$config.agents.defaults.provider = "openai"
$config.agents.defaults.model = "desktop-smoke"
$config.providers | Add-Member -Force -NotePropertyName openai -NotePropertyValue ([pscustomobject]@{ apiKey = "test-only" })
$config.gateway.port = 18831
$config.channels.websocket.port = 8811
$config.channels.websocket.websocketRequiresToken = $false
$config | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $configPath -Encoding utf8

$exitCode = Invoke-ProcessOnly $trayExe @("--bootstrap")
if ($exitCode -ne 0) {
    throw "Compatibility bootstrap failed with exit code $exitCode"
}

$preserved = Get-Content -Raw -LiteralPath $configPath | ConvertFrom-Json
if ($preserved.agents.defaults.workspace -ne $customWorkspace -or
    $preserved.agents.defaults.provider -ne "openai" -or
    $preserved.gateway.port -ne 18831 -or
    $preserved.channels.websocket.port -ne 8811) {
    throw "Bootstrap overwrote custom workspace, provider, or ports."
}
if (-not $preserved.channels.websocket.websocketRequiresToken) {
    throw "Bootstrap did not restore required WebSocket token protection."
}
if (-not (Test-Path -LiteralPath $transcriptPath)) {
    throw "Bootstrap removed existing WebUI transcript data."
}

$beforeHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $nanobotExe).Hash
$beforeRuntime = Get-InstalledRuntimeLayout -InstallDir $InstallDir
$installLockPath = Join-Path $InstallDir "runtime\install.lock"
$heldInstallLock = [System.IO.File]::Open(
    $installLockPath,
    [System.IO.FileMode]::OpenOrCreate,
    [System.IO.FileAccess]::ReadWrite,
    [System.IO.FileShare]::None)
try {
    if ((Invoke-ProcessOnly $trayExe @("--repair")) -eq 0) {
        throw "Repair ignored the cross-process runtime install lock."
    }
}
finally {
    $heldInstallLock.Dispose()
}
if ((Get-InstalledRuntimeLayout -InstallDir $InstallDir) -ne $beforeRuntime) {
    throw "A concurrent repair attempt changed the active runtime."
}

# Settings are prepared after the CLI checks, but before the staged release becomes active.
$configBytes = [IO.File]::ReadAllBytes($configPath)
try {
    [IO.File]::WriteAllText($configPath, '{"agents":"invalid"}')
    if ((Invoke-ProcessOnly $trayExe @("--repair")) -eq 0 -or
        (Get-InstalledRuntimeLayout $InstallDir) -ne $beforeRuntime -or
        (Get-FileHash -LiteralPath $nanobotExe).Hash -ne $beforeHash -or
        [IO.File]::ReadAllText($configPath) -ne '{"agents":"invalid"}') {
        throw "Failed settings preparation changed the active runtime or rewrote the invalid settings."
    }
}
finally {
    [IO.File]::WriteAllBytes($configPath, $configBytes)
}

$offline = Join-Path $InstallDir "resources\offline.zip"
Move-Item -LiteralPath $offline -Destination "$offline.good"
try {
    Set-Content -LiteralPath $offline -Value "broken"
    if ((Invoke-ProcessOnly $trayExe @("--repair")) -eq 0) {
        throw "Repair accepted a corrupt offline package."
    }
    if ((Get-InstalledRuntimeLayout -InstallDir $InstallDir) -ne $beforeRuntime -or
        !(Test-Path -LiteralPath $transcriptPath)) {
        throw "Corrupt offline package changed the active runtime or lost chat data."
    }
}
finally {
    Move-Item -LiteralPath "$offline.good" -Destination $offline -Force
}

$constraintsBackup = Get-Content -LiteralPath $constraintsPath -Raw
$releaseManifestPath = Join-Path $InstallDir "resources\release-manifest.json"
$releaseManifestBackup = Get-Content -LiteralPath $releaseManifestPath -Raw
try {
    Add-Content -LiteralPath $constraintsPath -Value "anyio==0.0.0"
    $brokenConstraintsHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $constraintsPath).Hash.ToLowerInvariant()
    $brokenManifest = $releaseManifestBackup | ConvertFrom-Json
    $brokenManifest.nanobot.constraintsSha256 = $brokenConstraintsHash
    $brokenManifest | ConvertTo-Json -Depth 4 |
        Set-Content -LiteralPath $releaseManifestPath -Encoding utf8
    $repairExitCode = Invoke-ProcessOnly $trayExe @("--repair")
    if ($repairExitCode -eq 0) {
        throw "Repair unexpectedly succeeded with impossible dependency constraints."
    }
}
finally {
    Set-Content -LiteralPath $constraintsPath -Value $constraintsBackup -NoNewline -Encoding utf8
    Set-Content -LiteralPath $releaseManifestPath -Value $releaseManifestBackup -NoNewline -Encoding utf8
}

$afterFailureHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $nanobotExe).Hash
if ($afterFailureHash -ne $beforeHash -or
    (Get-InstalledRuntimeLayout -InstallDir $InstallDir) -ne $beforeRuntime) {
    throw "Failed repair changed the active nanobot runtime."
}
& $nanobotExe --version
if ($LASTEXITCODE -ne 0) {
    throw "The previous runtime is unusable after failed repair."
}

$unmanaged = New-Item -ItemType Directory -Path (Join-Path $InstallDir "runtime\releases\release-local-$([guid]::NewGuid())")
$repairExitCode = Invoke-ProcessOnly $trayExe @("--repair")
if ($repairExitCode -ne 0) {
    throw "Transactional repair failed with exit code $repairExitCode"
}
$afterRepairRuntime = Get-InstalledRuntimeLayout -InstallDir $InstallDir
if ($afterRepairRuntime -eq $beforeRuntime) {
    throw "Successful repair did not switch the active runtime release."
}
if (!(Test-Path -LiteralPath $unmanaged.FullName -PathType Container)) {
    throw "Repair removed an unrelated directory."
}
[IO.Directory]::Delete($unmanaged.FullName)
$runtimeReleases = @(Get-ChildItem -LiteralPath (Join-Path $InstallDir "runtime\releases") -Directory)
if ($runtimeReleases.Count -ne 1 -or $runtimeReleases[0].FullName -ne $afterRepairRuntime) {
    throw "Successful repair did not clean inactive runtime releases."
}
if (-not (Test-Path -LiteralPath $transcriptPath) -or
    (Get-Content -LiteralPath (Join-Path $customWorkspace "keep.txt") -Raw) -notmatch "workspace-sentinel") {
    throw "Successful repair removed user data."
}

$safeConfig = Get-Content -Raw -LiteralPath $configPath
$unsafeConfig = $safeConfig -replace '"host":\s*"127\.0\.0\.1"', '"host": "0.0.0.0"'
Set-Content -LiteralPath $configPath -Value $unsafeConfig -NoNewline -Encoding utf8
try {
    if ((Invoke-ProcessOnly $trayExe @("--start-gateway")) -eq 0) {
        throw "Desktop accepted a non-loopback gateway configuration."
    }
}
finally {
    Set-Content -LiteralPath $configPath -Value $safeConfig -NoNewline -Encoding utf8
}

Write-Host "Smoke upgrade and rollback succeeded."
