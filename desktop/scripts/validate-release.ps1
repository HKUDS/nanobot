$ErrorActionPreference = "Stop"

# Check signing and other optional steps even on unsigned builds, without running them.
foreach ($scriptFile in Get-ChildItem -LiteralPath $PSScriptRoot -File -Filter "*.ps1") {
    $parseErrors = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile($scriptFile.FullName, [ref]$null, [ref]$parseErrors)
    if ($parseErrors) { throw $parseErrors[0] }
}

$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "release-manifest.ps1")
$manifest = Get-ReleaseManifest -Root $root
& python (Join-Path $PSScriptRoot "release_manifest.py") validate --target $manifest.runtimeIdentifier
if ($LASTEXITCODE -ne 0) { throw "Desktop release input validation failed." }

Write-Host "Release inputs are internally consistent."
Write-Host "  desktop: $($manifest.desktopVersion)"
Write-Host "  nanobot: $($manifest.nanobot.version) @ $($manifest.nanobot.commit)"
Write-Host "  target:   $($manifest.pythonVersion) / $($manifest.pythonPlatform)"
