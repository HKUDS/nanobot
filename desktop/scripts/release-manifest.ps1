$ErrorActionPreference = "Stop"

function Get-ReleaseManifest {
    param(
        [string]$Root,
        [switch]$ToolsOnly
    )

    $options = @()
    if ($ToolsOnly) { $options += "--tools-only" }
    $metadata = & python (Join-Path $Root "scripts\release_manifest.py") metadata --target win-x64 @options
    if ($LASTEXITCODE -ne 0) { throw "Desktop release manifest validation failed." }
    return ($metadata | ConvertFrom-Json)
}

function Assert-FileSha256 {
    param(
        [string]$Path,
        [string]$Expected
    )

    if ([string]::IsNullOrWhiteSpace($Expected)) {
        throw "A non-empty SHA256 is required for $Path"
    }

    $actual = (Get-FileHash -Algorithm SHA256 -LiteralPath $Path).Hash.ToLowerInvariant()
    if ($actual -ne $Expected.ToLowerInvariant()) {
        throw "SHA256 mismatch for $Path. Expected $Expected, got $actual."
    }
}

function Get-DesktopPackagePaths {
    param([string]$Root, $Manifest, [ValidateSet("stable", "beta")][string]$Channel)

    $artifacts = Join-Path $Root "artifacts"
    $name = "NanobotSetup"
    if ($Channel -eq "beta") {
        $artifacts = Join-Path $artifacts "beta"
        $name = "nanobot-beta"
    }
    @{
        Publish = Join-Path $artifacts "publish\$($Manifest.runtimeIdentifier)"
        Manifest = Join-Path $artifacts "release-manifest.json"
        Summary = Join-Path $artifacts "build-summary.txt"
        Installer = Join-Path $Root "dist\$name-$($Manifest.desktopVersion)-$($Manifest.runtimeIdentifier).exe"
    }
}
