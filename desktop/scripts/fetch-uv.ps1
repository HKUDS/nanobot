$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "release-manifest.ps1")
$manifest = Get-ReleaseManifest -Root $root -ToolsOnly
$version = [string]$manifest.uv.version
$sha256 = [string]$manifest.uv.sha256
$target = Join-Path $root "resources\uv"
$tempRoot = Join-Path ([System.IO.Path]::GetTempPath()) ("nanobot-uv-" + [System.Guid]::NewGuid().ToString("N"))
$asset = [string]$manifest.uv.asset
$url = [string]$manifest.uv.url
$zip = Join-Path $tempRoot $asset

New-Item -ItemType Directory -Force -Path $tempRoot | Out-Null

try {
    Write-Host "Downloading $url"
    Invoke-WebRequest -Uri $url -OutFile $zip
    Assert-FileSha256 -Path $zip -Expected $sha256

    Expand-Archive -LiteralPath $zip -DestinationPath $tempRoot -Force
    $uvExe = Get-ChildItem -LiteralPath $tempRoot -Recurse -Filter "uv.exe" | Select-Object -First 1
    if (-not $uvExe) {
        throw "uv.exe not found in $asset"
    }

    $uvDir = $uvExe.DirectoryName
    $tools = @("uv.exe", "uvx.exe", "uvw.exe")
    foreach ($name in $tools) {
        if (-not (Test-Path -LiteralPath (Join-Path $uvDir $name) -PathType Leaf)) {
            throw "$name not found in $asset"
        }
    }

    # Replace just the tools, not the tracked README or unrelated local files.
    if ([IO.DirectoryInfo]::new($target).LinkTarget) { throw "Refusing linked uv directory" }
    New-Item -ItemType Directory -Force -Path $target | Out-Null
    foreach ($name in $tools) {
        [IO.File]::Move((Join-Path $uvDir $name), (Join-Path $target $name), $true)
    }

    Write-Host "uv $version copied to $target"
}
finally {
    if (Test-Path -LiteralPath $tempRoot) {
        Remove-Item -LiteralPath $tempRoot -Recurse -Force
    }
}
