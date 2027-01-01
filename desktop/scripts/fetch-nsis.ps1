$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "release-manifest.ps1")
$manifest = Get-ReleaseManifest -Root $root -ToolsOnly
$version = [string]$manifest.nsis.version
$sha256 = [string]$manifest.nsis.sha256
$tools = Join-Path $root ".tools"
$target = Join-Path $tools "nsis"
$tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("nanobot-nsis-" + [System.Guid]::NewGuid().ToString("N"))
$asset = [string]$manifest.nsis.asset
$url = [string]$manifest.nsis.url
$zip = Join-Path $tempRoot $asset

New-Item -ItemType Directory -Force -Path $tempRoot | Out-Null

try {
    Write-Host "Downloading $url"
    Invoke-WebRequest -Uri $url -OutFile $zip -MaximumRedirection 10 -Headers @{
        "User-Agent" = "nanobot-desktop-agent-build"
    }

    $header = [System.IO.File]::ReadAllBytes($zip)[0..3]
    if (-not ($header[0] -eq 0x50 -and $header[1] -eq 0x4B)) {
        throw "Downloaded $asset is not a zip archive."
    }

    Assert-FileSha256 -Path $zip -Expected $sha256

    Expand-Archive -LiteralPath $zip -DestinationPath $tempRoot -Force
    $makensis = Get-ChildItem -LiteralPath $tempRoot -Recurse -Filter "makensis.exe" | Select-Object -First 1
    if (-not $makensis) {
        throw "makensis.exe not found in $asset"
    }

    $sourceDir = $makensis.DirectoryName
    Remove-Item -LiteralPath $target -Recurse -Force -ErrorAction SilentlyContinue
    New-Item -ItemType Directory -Force -Path $target | Out-Null
    Get-ChildItem -LiteralPath $sourceDir -Force | ForEach-Object {
        Copy-Item -LiteralPath $_.FullName -Destination $target -Recurse -Force
    }
    Write-Host "NSIS $version copied to $target"
}
finally {
    if (Test-Path -LiteralPath $tempRoot) {
        Remove-Item -LiteralPath $tempRoot -Recurse -Force
    }
}
