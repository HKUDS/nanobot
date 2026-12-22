# These scripts rewrite config and runtime files. Only continue a completed test install.
function Get-SmokeInstallDir([string]$Path, [switch]$New) {
    if ($env:NANOBOT_DESKTOP_DATA_DIR) { throw "Unset NANOBOT_DESKTOP_DATA_DIR before smoke tests." }
    if (!$Path) { $Path = Join-Path $PSScriptRoot "..\artifacts\smoke-install" }
    $Path = [IO.Path]::TrimEndingDirectorySeparator([IO.Path]::GetFullPath($Path, $PWD.ProviderPath))
    if ($New) {
        if (Test-Path -LiteralPath $Path) { throw "Smoke bootstrap requires a new directory." }
        return $Path
    }

    foreach ($item in ".", ".nanobot-smoke", "data", "data\config.json", "resources", "runtime") {
        $entry = Get-Item -LiteralPath (Join-Path $Path $item) -Force -ErrorAction SilentlyContinue
        if (!$entry -or $entry.LinkType -or ($entry.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "Missing or redirected smoke fixture. Run smoke-bootstrap.ps1 in a new directory."
        }
    }
    if ([IO.File]::ReadAllText((Join-Path $Path ".nanobot-smoke")) -cne $Path) {
        throw "Smoke fixture belongs to a different installation."
    }
    return $Path
}

function Invoke-ProcessOnly([string]$FilePath, [string[]]$ArgumentList) {
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $FilePath
    foreach ($argument in $ArgumentList) {
        [void]$psi.ArgumentList.Add($argument)
    }
    $psi.UseShellExecute = $false
    $process = [System.Diagnostics.Process]::Start($psi)
    $process.WaitForExit()
    return $process.ExitCode
}

# Even --version takes an installation lease before dispatch.
function Get-InstalledLeaseId([string]$InstallDir) {
    $python = Join-Path (Get-InstalledRuntimeLayout $InstallDir) "tools\nanobot-ai\Scripts\python.exe"
    $id = & $python -IB -c 'from nanobot.installation_lock import installation_id; print(installation_id())'
    if ($LASTEXITCODE -ne 0 -or $id -cnotmatch '^[a-f0-9]{32}$') { throw "Invalid installed runtime ID." }
    return $id
}

function Assert-IsolatedProfile([string]$ProfileDir, [string[]]$LeaseIds, [hashtable]$GatewayFiles = @{}) {
    $root = Join-Path $ProfileDir ".nanobot"
    $profileRoot = Get-ChildItem -LiteralPath $ProfileDir -Filter ".nanobot" -Force
    if (!$profileRoot -and !$GatewayFiles.Count) { return }
    if (!$profileRoot.PSIsContainer -or $profileRoot.LinkType) { throw "Invalid .nanobot directory." }
    $dirs = @("updates")
    foreach ($id in $LeaseIds) { $dirs += "updates\$id" }
    $dirs += @($GatewayFiles.Keys | ForEach-Object { [IO.Path]::GetDirectoryName($_) } | Select-Object -Unique)
    foreach ($item in Get-ChildItem -LiteralPath $root -Force -Recurse) {
        $path = [IO.Path]::GetRelativePath($root, $item.FullName)
        if ($item.LinkType) { throw "Unexpected link in .nanobot: $path" }
        if ($item.PSIsContainer -and $path -cin $dirs) { continue }
        if (!$item.PSIsContainer -and $path -cin $GatewayFiles.Keys) {
            $digest = if ($item.Length) { (Get-FileHash -LiteralPath $item.FullName).Hash } else { "" }
            if ($digest -eq $GatewayFiles[$path]) { continue }
        }
        if (!$item.PSIsContainer -and !$item.Length -and
            $path -cmatch '^updates\\([a-f0-9]{32})\\runtime\.lock$' -and $Matches[1] -cin $LeaseIds) {
            continue
        }
        throw "Unexpected write in the user's .nanobot directory: $path"
    }
}
