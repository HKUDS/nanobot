function Get-InstalledRuntimeLayout {
    param([Parameter(Mandatory = $true)][string]$InstallDir)

    $statePath = Join-Path $InstallDir "runtime\install-state.json"
    if (-not (Test-Path -LiteralPath $statePath)) {
        throw "Runtime install state is missing: $statePath"
    }

    $state = Get-Content -Raw -LiteralPath $statePath | ConvertFrom-Json
    $release = [string]$state.runtimeRelease
    if ([string]::IsNullOrWhiteSpace($release) -or
        $release -match '[/\\:]' -or
        $release -in @(".", "..")) {
        throw "Runtime install state contains an invalid release directory."
    }

    return Join-Path $InstallDir "runtime\releases\$release"
}

function Get-InstalledNanobotExe {
    param([Parameter(Mandatory = $true)][string]$InstallDir)

    $layout = Get-InstalledRuntimeLayout -InstallDir $InstallDir
    $legacy = Join-Path $layout "bin\nanobot.exe"
    if (Test-Path -LiteralPath $legacy) { return $legacy }
    return Join-Path $layout "tools\nanobot-ai\nanobot.exe"
}

function Get-InstalledPythonExe {
    param([Parameter(Mandatory = $true)][string]$InstallDir)

    $app = Join-Path (Get-InstalledRuntimeLayout $InstallDir) "tools\nanobot-ai"
    $legacy = Join-Path $app "Scripts\python.exe"
    if (Test-Path -LiteralPath $legacy) { return $legacy }
    return Join-Path $app "python.exe"
}
