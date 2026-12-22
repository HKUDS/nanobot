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

    return Join-Path (Get-InstalledRuntimeLayout -InstallDir $InstallDir) "bin\nanobot.exe"
}
