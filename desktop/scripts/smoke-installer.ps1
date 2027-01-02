param(
    [string]$InstallDir = "",
    [string]$BaselineInstaller = "",
    [ValidateSet("stable", "beta")][string]$Channel = "stable",
    [switch]$ExpectRuntimeReuse
)

$ErrorActionPreference = "Stop"

if (-not $IsWindows) { throw "The installer smoke test requires native Windows." }
$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "release-manifest.ps1")
. (Join-Path $PSScriptRoot "runtime-paths.ps1")
. (Join-Path $PSScriptRoot "smoke-process.ps1")
$manifest = Get-ReleaseManifest -Root $root
$installer = (Get-DesktopPackagePaths $root $manifest $Channel).Installer
$profileName = if ($Channel -eq "beta") { "NanobotBeta" } else { "Nanobot" }
$fixtureRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("nanobot-installer-smoke-" + [guid]::NewGuid())
if (-not $InstallDir) {
    $InstallDir = Join-Path $fixtureRoot $(if ($BaselineInstaller) { "upgrade" } else { "fresh install" })
}
$InstallDir = [System.IO.Path]::GetFullPath($InstallDir)
$isolatedHome = Join-Path $fixtureRoot "profile"

function Write-InstallerLog([string]$AppDir) {
    $logPath = Join-Path $AppDir "data\logs\tray.log"
    if (Test-Path -LiteralPath $logPath) {
        Get-Content -LiteralPath $logPath -Tail 24 | ForEach-Object {
            $line = $_ -replace '(?i)(github_pat_|ghp_|sk-)[A-Za-z0-9_-]+', '[credential redacted]'
            $line -replace '(?i)(https?://)[^/@\s]+@', '$1[redacted]@' | Write-Host
        }
    }
    else {
        Write-Host "The installer did not produce a tray log."
    }
}

function Invoke-Checked([string]$FilePath, [string[]]$ArgumentList, [string]$Label, [int]$ExpectedExitCode = 0,
                        [string]$AppDir = "") {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $process = Start-Process -FilePath $FilePath -ArgumentList $ArgumentList -Wait -PassThru
    Write-Host "$Label took $($timer.ElapsedMilliseconds) ms"
    if ($process.ExitCode -ne $ExpectedExitCode) {
        if ($AppDir) { Write-InstallerLog $AppDir }
        throw "$Label returned exit code $($process.ExitCode); expected $ExpectedExitCode."
    }
}

$leaseIds = [Collections.Generic.HashSet[string]]::new()
$gatewayFiles = @{}
function Assert-InstalledRuntime([string]$AppDir) {
    $statePath = Join-Path $AppDir "runtime\install-state.json"
    if (-not (Test-Path -LiteralPath $statePath)) {
        Write-InstallerLog $AppDir
        throw "The installer did not bootstrap its private runtime."
    }
    $installed = Get-Content (Join-Path $AppDir "resources\release-manifest.json") -Raw | ConvertFrom-Json
    $state = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
    if ($state.wheelSha256 -ne $installed.nanobot.wheelSha256 -or
        $state.constraintsSha256 -ne $installed.nanobot.constraintsSha256) {
        throw "The active runtime does not match its installer manifest."
    }
    if (-not $BaselineInstaller) {
        foreach ($name in "primp-MIT.txt", "uv-MIT.txt", "uv-APACHE.txt") {
            $notice = Join-Path $AppDir "resources\ThirdPartyNotices\$name"
            $source = Join-Path $root "resources\notices\$name"
            if ((Get-FileHash $notice).Hash -ne (Get-FileHash $source).Hash) {
                throw "Installed notice differs: $name"
            }
        }
        $wheelDir = Join-Path $AppDir "resources\nanobot\webui"
        $wheels = @(Get-ChildItem -LiteralPath $wheelDir -File -Force -Filter "*.whl")
        if ($wheels.Count) { throw "A clean install should not duplicate the wheel." }
        $receipt = Join-Path (Get-InstalledRuntimeLayout $AppDir) "tools\nanobot-ai\factory.json"
        $factory = Get-Content -LiteralPath $receipt -Raw | ConvertFrom-Json
        if ($factory.wheelSha256 -ne $installed.nanobot.wheelSha256 -or
            $factory.constraintsSha256 -ne $installed.nanobot.constraintsSha256) {
            throw "The factory image does not match the release manifest."
        }
    }
    [void]$leaseIds.Add((Get-InstalledLeaseId $AppDir))
    $nanobot = Get-InstalledNanobotExe -InstallDir $AppDir
    if ((Invoke-ProcessOnly $nanobot @("--version")) -ne 0) {
        throw "The installed runtime is not usable."
    }
    Assert-IsolatedProfile $isolatedHome $leaseIds $gatewayFiles
}

function Assert-InstalledGateway([string]$AppDir, [int]$Port, [string]$Workspace) {
    $tray = Join-Path $AppDir "NanobotTray.exe"
    try {
        if ((Invoke-ProcessOnly $tray @("--start-gateway")) -ne 0) {
            throw "The installed app could not start its gateway."
        }
        $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 5
        if ($health.status -ne "ok") {
            throw "The installed gateway did not become healthy."
        }
    }
    finally {
        if ((Invoke-ProcessOnly $tray @("--stop")) -ne 0) {
            throw "The installed app could not stop its gateway."
        }
    }
    # A stopped gateway retains its receipt. Bind it to this launch, then use
    # the installed core's store inventory to identify only its empty leases.
    $python = Get-InstalledPythonExe $AppDir
    $check = @'
import hashlib, json, os, sys
from pathlib import Path
from nanobot.gateway.runtime import GatewayInstance
from nanobot.installation_lock import installation_state_dir
from nanobot.update_profiles import ProfileReceipt

_, app, workspace, instance_id, run_id = sys.argv
home = Path.home() / ".nanobot"
data = Path(app).resolve() / "data"
instance = GatewayInstance.resolve(config_path=data / "config.json")
directory = installation_state_dir() / "profiles"
path = directory / f"{instance_id}.json"
assert path.resolve() == home.parent.resolve() / path.relative_to(home.parent)
assert path.stat().st_size <= 32768
raw = path.read_bytes()
receipt = ProfileReceipt.model_validate_json(raw)
assert (receipt.id, receipt.run_id, receipt.active) == (instance_id, run_id, False)
assert Path(receipt.environment) == Path(sys.prefix).resolve()
assert Path(receipt.home) == home.resolve() and Path(receipt.data_dir) == data
assert Path(receipt.config) == instance.config_path and Path(receipt.workspace) == Path(workspace).resolve()
assert Path(receipt.state_path) == instance.paths.state_path
files = {str(path.relative_to(home)): hashlib.sha256(raw).hexdigest(),
         str((directory / "profiles.lock").relative_to(home)): ""}
for store in receipt.data_paths:
    root = store.resolve()
    for item in (root, *root.parents):
        digest = hashlib.sha256(os.fsencode(str(item).casefold())).hexdigest()
        files[fr"updates\data-locks\writers-{digest}.lock"] = ""
        if item == root:
            files[fr"updates\data-locks\maintenance-{digest}.lock"] = ""
print(json.dumps(files))
'@
    if ($health.runtime.instance_id -cnotmatch '^[a-f0-9]{64}$' -or $health.runtime.run_id -cnotmatch '^[a-f0-9]{32}$') {
        throw "The gateway did not return a valid runtime identity."
    }
    $inventory = & $python -IB -c $check $AppDir $Workspace $health.runtime.instance_id $health.runtime.run_id
    if ($LASTEXITCODE) { throw "Unexpected gateway profile for this installation." }
    foreach ($file in ($inventory | ConvertFrom-Json -AsHashtable).GetEnumerator()) {
        $gatewayFiles[$file.Key] = $file.Value
    }
    Assert-IsolatedProfile $isolatedHome $leaseIds $gatewayFiles
}

function Test-InstallerTransition([string]$upgradeDir) {
    Invoke-Checked $BaselineInstaller @("/S", "/D=$upgradeDir") "Baseline install" -AppDir $upgradeDir
    Assert-InstalledRuntime $upgradeDir
    $configPath = Join-Path $upgradeDir "data\config.json"
    $statePath = Join-Path $upgradeDir "runtime\install-state.json"
    $logPath = Join-Path $upgradeDir "data\logs\tray.log"
    $baselineState = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
    $workspace = Join-Path $upgradeDir "data\workspace with spaces"
    New-Item -ItemType Directory -Path $workspace | Out-Null
    $marker = Join-Path $workspace "keep.txt"
    $expectedData = "baseline workspace data"
    Set-Content -LiteralPath $marker -Value $expectedData
    $config = Get-Content -LiteralPath $configPath -Raw | ConvertFrom-Json
    $config.agents.defaults.workspace = $workspace
    $config.agents.defaults.provider = "openai"
    $config.agents.defaults.model = "desktop-smoke"
    $config.providers | Add-Member -Force -NotePropertyName openai -NotePropertyValue ([pscustomobject]@{ apiKey = "test-only" })
    $config.gateway.port = 18831
    $config.channels.websocket.port = 8811
    $config | ConvertTo-Json -Depth 20 | Set-Content -LiteralPath $configPath -Encoding utf8
    Assert-InstalledGateway $upgradeDir $config.gateway.port $workspace
    $configHash = (Get-FileHash -LiteralPath $configPath).Hash
    $baselineRuntime = Get-InstalledRuntimeLayout -InstallDir $upgradeDir
    $tray = Join-Path $upgradeDir "NanobotTray.exe"
    $oldHost = (Get-FileHash -LiteralPath $tray).Hash
    $baselineHash = (Get-FileHash -LiteralPath (Get-InstalledNanobotExe -InstallDir $upgradeDir)).Hash
    $assertData = {
        if ((Get-FileHash -LiteralPath $configPath).Hash -ne $configHash -or
            (Get-Content -LiteralPath $marker -Raw).Trim() -ne $expectedData) {
            throw "The in-place install did not preserve settings and workspace data."
        }
    }

    $heldTray = [IO.File]::OpenRead($tray)
    try {
        Invoke-Checked $installer @("/S", "/D=$upgradeDir") "Upgrade with locked launcher" 1 -AppDir $upgradeDir
    }
    finally {
        $heldTray.Dispose()
    }
    if ((Get-FileHash -LiteralPath $tray).Hash -ne $oldHost) {
        throw "A failed launcher replacement changed the installed executable."
    }

    $lock = [System.IO.File]::Open((Join-Path $upgradeDir "runtime\install.lock"), "OpenOrCreate", "ReadWrite", "None")
    try {
        Invoke-Checked $installer @("/S", "/D=$upgradeDir") "Upgrade with held runtime lock" 1 -AppDir $upgradeDir
        if ((Get-Content -LiteralPath $logPath -Raw) -notmatch "Another Nanobot runtime install or repair is already in progress") {
            throw "The actual installer did not reach the expected failed bootstrap."
        }
        $previous = Get-InstalledNanobotExe -InstallDir $upgradeDir
        if ((Get-InstalledRuntimeLayout -InstallDir $upgradeDir) -ne $baselineRuntime -or
            (Get-FileHash -LiteralPath $previous).Hash -ne $baselineHash -or
            (Invoke-ProcessOnly $previous @("--version")) -ne 0) {
            throw "The failed installer bootstrap did not preserve the old runtime."
        }
        & $assertData
    }
    finally {
        $lock.Dispose()
    }
    Assert-InstalledGateway $upgradeDir $config.gateway.port $workspace
    Write-Host "In-place installer failure kept the old runtime active."

    foreach ($package in @($installer, $BaselineInstaller, $installer)) {
        $label = if ($package -eq $BaselineInstaller) { "Rollback to baseline" } else { "Upgrade to candidate" }
        Write-Host $label
        Invoke-Checked $package @("/S", "/D=$upgradeDir") $label -AppDir $upgradeDir
        Assert-InstalledRuntime $upgradeDir
        $currentState = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
        if ($ExpectRuntimeReuse) {
            if (($currentState.runtimeRelease -ne $baselineState.runtimeRelease) -or
                (((Get-FileHash -LiteralPath $tray).Hash -eq $oldHost) -ne ($package -eq $BaselineInstaller))) {
                throw "A host-only upgrade must change the host and reuse the original runtime."
            }
        }
        elseif (($currentState.wheelSha256 -eq $baselineState.wheelSha256) -ne ($package -eq $BaselineInstaller)) {
            throw "The in-place install did not select the expected old or new wheel."
        }
        & $assertData
        Assert-InstalledGateway $upgradeDir $config.gateway.port $workspace
        if ($package -eq $installer) {
            $expectedData = "workspace data changed after upgrade"
            Set-Content -LiteralPath $marker -Value $expectedData
        }
    }
    Invoke-Checked (Join-Path $upgradeDir "Uninstall.exe") @("/S", "/REMOVEDATA") "Fixture uninstall"
    Write-Host "Baseline-to-candidate upgrade, candidate-to-baseline rollback, and re-upgrade passed."
}

if (-not (Test-Path -LiteralPath $installer)) {
    throw "Installer is missing: $installer"
}
if ($BaselineInstaller) {
    if ($InstallDir -match '\s') {
        throw "Use a space-free -InstallDir for the older baseline installer."
    }
    $BaselineInstaller = (Resolve-Path -LiteralPath $BaselineInstaller).Path
    if ((Get-FileHash -LiteralPath $BaselineInstaller).Hash -eq (Get-FileHash -LiteralPath $installer).Hash) {
        throw "The baseline and candidate installers must be different packages."
    }
}

if ($env:NANOBOT_DESKTOP_DATA_DIR) {
    throw "Unset NANOBOT_DESKTOP_DATA_DIR before testing installer data retention."
}
if ((Test-Path -LiteralPath $InstallDir) -or
    (Test-Path -LiteralPath "HKCU:\Software\$profileName\DesktopAgent") -or
    (Test-Path -LiteralPath "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\$profileName")) {
    throw "Use a fresh install path and a disposable Windows user account with no registered nanobot Desktop."
}
New-Item -ItemType Directory -Force -Path $isolatedHome | Out-Null
$oldUserProfile = $env:USERPROFILE
$oldHome = $env:HOME
$env:USERPROFILE = $isolatedHome
$env:HOME = $isolatedHome
function Test-CleanInstall {
    $unrelated = Join-Path $fixtureRoot "unrelated"
    New-Item -ItemType Directory -Path $unrelated | Out-Null
    $document = Join-Path $unrelated "notes.txt"
    [IO.File]::WriteAllText($document, "not an installation")
    Invoke-Checked $installer @("/S", "/D=$unrelated") "Reject occupied directory" 1
    if ([IO.File]::ReadAllText($document) -ne "not an installation" -or
        (Test-Path -LiteralPath (Join-Path $unrelated "NanobotTray.exe"))) {
        throw "Setup modified an unrelated folder."
    }

    Invoke-Checked $installer @("/S", "/D=$InstallDir") "Silent install" -AppDir $InstallDir
    $trayExe = Join-Path $InstallDir "NanobotTray.exe"
    $uninstaller = Join-Path $InstallDir "Uninstall.exe"
    if (-not (Test-Path -LiteralPath $trayExe) -or -not (Test-Path -LiteralPath $uninstaller)) {
        throw "Installer did not create the desktop app and uninstaller."
    }
    Assert-InstalledRuntime $InstallDir
    if (-not [string]::IsNullOrWhiteSpace($env:NANOBOT_SIGNING_THUMBPRINT)) {
        foreach ($signedPath in @($installer, $trayExe, $uninstaller)) {
            $signature = Get-AuthenticodeSignature -LiteralPath $signedPath
            if ($signature.Status -ne "Valid") {
                throw "Expected a valid Authenticode signature: $signedPath ($($signature.Status))"
            }
        }
    }

    # A stale copy must not uninstall the currently registered application.
    $stale = Join-Path $unrelated "Uninstall.exe"
    Copy-Item -LiteralPath $uninstaller -Destination $stale
    Start-Process -FilePath $stale -ArgumentList "/S" -Wait
    if (!(Test-Path -LiteralPath $trayExe) -or !(Test-Path -LiteralPath $stale)) {
        throw "An uninstaller in the wrong directory proceeded with removal."
    }

    $bin = New-Item -ItemType Directory -Path (Join-Path $InstallDir "bin")
    $extra = Join-Path $bin.FullName "unrelated.txt"
    [IO.File]::WriteAllText($extra, "keep")
    $sentinel = Join-Path $InstallDir "data\workspace\keep-after-uninstall.txt"
    Set-Content -LiteralPath $sentinel -Value "preserve"
    Invoke-Checked $uninstaller @("/S") "Default uninstall"
    if (-not (Test-Path -LiteralPath $sentinel)) {
        throw "Default uninstall removed user data."
    }
    if (Test-Path -LiteralPath $trayExe) {
        throw "Default uninstall left application binaries behind."
    }

    $probe = Join-Path $InstallDir ".nanobot-write-test"
    [IO.File]::WriteAllText($probe, "keep")
    Invoke-Checked $installer @("/S", "/D=$InstallDir") "Reinstall after default uninstall" -AppDir $InstallDir
    Assert-InstalledRuntime $InstallDir
    if (-not (Test-Path -LiteralPath $sentinel)) {
        throw "Reinstall removed preserved user data."
    }
    Invoke-Checked (Join-Path $InstallDir "Uninstall.exe") @("/S", "/REMOVEDATA") "Data-removing uninstall"
    if (Test-Path -LiteralPath (Join-Path $InstallDir "data")) {
        throw "Explicit data-removing uninstall left user data behind."
    }
    if ([IO.File]::ReadAllText($extra) -ne "keep" -or [IO.File]::ReadAllText($probe) -ne "keep") {
        throw "Setup or removal modified unrelated files next to the application."
    }
}

try {
    if ($BaselineInstaller) { Test-InstallerTransition $InstallDir } else { Test-CleanInstall }
    Assert-IsolatedProfile $isolatedHome $leaseIds $gatewayFiles
}
finally {
    $env:USERPROFILE = $oldUserProfile
    $env:HOME = $oldHome
}

Write-Host "Smoke installer lifecycle succeeded."
