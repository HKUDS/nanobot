param(
    [string]$Configuration = "Release",
    [ValidateSet("stable", "beta")][string]$Channel = "stable",
    [switch]$SkipWheel,
    [switch]$SkipInstaller
)

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "release-manifest.ps1")
$manifest = Get-ReleaseManifest -Root $root
$runtime = [string]$manifest.runtimeIdentifier
$desktopVersion = [string]$manifest.desktopVersion
$project = Join-Path $root "windows\NanobotTray.csproj"
$paths = Get-DesktopPackagePaths $root $manifest $Channel
$publishDir = $paths.Publish
$installerScript = Join-Path $root "installer\NanobotSetup.nsi"
$distDir = Join-Path $root "dist"
$uvDir = Join-Path $root "resources\uv"
$wheelDir = Join-Path $root "resources\nanobot"
$localDotnet = Join-Path $root ".tools\dotnet\dotnet.exe"
$localMakensis = Join-Path $root ".tools\nsis\makensis.exe"
$constraints = Join-Path $root "artifacts\$runtime\constraints.txt"
$runtimeManifestPath = $paths.Manifest

$dotnetCommand = Get-Command dotnet -ErrorAction SilentlyContinue
if ($dotnetCommand) {
    $dotnet = $dotnetCommand.Source
}
elseif (Test-Path -LiteralPath $localDotnet) {
    $dotnet = $localDotnet
}
else {
    throw ".NET SDK was not found. Install .NET SDK 8 or newer, or install it locally into .tools\dotnet."
}

foreach ($name in @("uv.exe", "uvx.exe", "uvw.exe")) {
    if (-not (Test-Path -LiteralPath (Join-Path $uvDir $name))) {
        throw "Missing resources\uv\$name. Run scripts\fetch-uv.ps1 first."
    }
}

if (-not $SkipWheel) {
    & python (Join-Path $PSScriptRoot "build_core_wheel.py") --uv (Join-Path $uvDir "uv.exe") --store
    if ($LASTEXITCODE -ne 0) { throw "Desktop wheel build failed." }
}

$wheels = @(Get-ChildItem -LiteralPath $wheelDir -Filter "nanobot_ai-*.whl" -File)
if ($wheels.Count -eq 0) {
    throw "Missing bundled nanobot-ai wheel. Run scripts\build.ps1 without -SkipWheel."
}

if ($wheels.Count -ne 1) {
    throw "Expected exactly one bundled nanobot-ai wheel; found $($wheels.Count)."
}
if (-not (Test-Path -LiteralPath $constraints)) {
    throw "Missing locked dependency constraints: $constraints"
}
Assert-FileSha256 -Path $constraints -Expected ([string]$manifest.nanobot.constraintsSha256)

$offline = Join-Path (Split-Path $runtimeManifestPath) "offline.zip"
python (Join-Path $PSScriptRoot "windows_runtime.py") --uv (Join-Path $uvDir "uv.exe") --output $offline
if ($LASTEXITCODE -ne 0) { throw "Windows offline runtime preparation failed." }

python (Join-Path $PSScriptRoot "release_manifest.py") runtime `
    --target $runtime --wheel $wheels[0].FullName --uv (Join-Path $uvDir "uv.exe") --output $runtimeManifestPath
if ($LASTEXITCODE -ne 0) { throw "Desktop runtime manifest generation failed." }
$runtimeManifest = Get-Content -LiteralPath $runtimeManifestPath -Raw | ConvertFrom-Json

Remove-Item -LiteralPath $publishDir -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force -Path $publishDir | Out-Null
New-Item -ItemType Directory -Force -Path $distDir | Out-Null

# Let NSIS compress assemblies together instead of deflating each one first.
& $dotnet publish $project `
    -c $Configuration `
    -r $Runtime `
    --self-contained true `
    -p:PublishSingleFile=true `
    -p:DebugType=None `
    -p:DebugSymbols=false `
    -p:IncludeNativeLibrariesForSelfExtract=true `
    -p:PublishTrimmed=false `
    "-p:DesktopChannel=$Channel" `
    "-p:DesktopVersion=$desktopVersion" `
    -o $publishDir
if ($LASTEXITCODE -ne 0) {
    throw "dotnet publish failed with exit code $LASTEXITCODE."
}

$trayExe = Join-Path $publishDir "NanobotTray.exe"
if (-not [string]::IsNullOrWhiteSpace($env:NANOBOT_SIGNING_THUMBPRINT)) {
    & (Join-Path $PSScriptRoot "sign-file.ps1") -Path $trayExe
}

if (-not $SkipInstaller) {
    $makensisCommand = Get-Command makensis -ErrorAction SilentlyContinue
    if ($makensisCommand) {
        $makensis = $makensisCommand.Source
    }
    elseif (Test-Path -LiteralPath $localMakensis) {
        $makensis = $localMakensis
    }
    else {
        throw "makensis was not found. Install NSIS 3, install it locally into .tools\nsis, or run with -SkipInstaller."
    }

    Push-Location (Join-Path $root "installer")
    try {
        $makensisArgs = @("/DAPP_VERSION=$desktopVersion", "/DCORE_WHEEL=$($runtimeManifest.nanobot.wheel)")
        if ($Channel -eq "beta") { $makensisArgs += "/DBETA" }
        if (-not [string]::IsNullOrWhiteSpace($env:NANOBOT_SIGNING_THUMBPRINT)) {
            $makensisArgs += "/DSIGN_ARTIFACTS=1"
        }
        $makensisArgs += $installerScript
        & $makensis $makensisArgs
        if ($LASTEXITCODE -ne 0) {
            throw "makensis failed with exit code $LASTEXITCODE."
        }
    }
    finally {
        Pop-Location
    }
}

$installer = $paths.Installer
if (-not $SkipInstaller) {
    if (-not (Test-Path -LiteralPath $installer)) {
        throw "Installer was not created: $installer"
    }
    $installerHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $installer).Hash.ToLowerInvariant()
    "$installerHash  $([System.IO.Path]::GetFileName($installer))" |
        Set-Content -LiteralPath "$installer.sha256" -Encoding ascii
    if (-not [string]::IsNullOrWhiteSpace($env:NANOBOT_SIGNING_THUMBPRINT)) {
        $signature = Get-AuthenticodeSignature -LiteralPath $installer
        if ($signature.Status -ne "Valid") {
            throw "Installer signature verification failed: $($signature.StatusMessage)"
        }
    }
}

$installerHashText = if ($SkipInstaller) { "not-built" } else { $installerHash }
$desktopCommit = (& git -C $root rev-parse HEAD).Trim()
$buildSummary = @(
    "Nanobot Desktop build summary"
    "desktop_channel=$Channel"
    "desktop_version=$desktopVersion"
    "desktop_commit=$desktopCommit"
    "runtime_identifier=$runtime"
    "python_platform=$($manifest.pythonPlatform)"
    "nanobot_version=$($manifest.nanobot.version)"
    "nanobot_commit=$($manifest.nanobot.commit)"
    "nanobot_wheel_sha256=$($runtimeManifest.nanobot.wheelSha256)"
    "python_version=$($manifest.pythonVersion)"
    "offline_sha256=$($runtimeManifest.offlineSha256)"
    "uv_version=$($manifest.uv.version)"
    "uv_executable_sha256=$($runtimeManifest.uv.executableSha256)"
    "nsis_version=$($runtimeManifest.nsis.version)"
    "installer_sha256=$installerHashText"
    if (-not $SkipInstaller) { "installer_size_bytes=$((Get-Item -LiteralPath $installer).Length)" }
    "signed=$(-not [string]::IsNullOrWhiteSpace($env:NANOBOT_SIGNING_THUMBPRINT))"
)
$buildSummary | Set-Content -LiteralPath $paths.Summary -Encoding utf8
if (-not [string]::IsNullOrWhiteSpace($env:GITHUB_STEP_SUMMARY)) {
    Add-Content -LiteralPath $env:GITHUB_STEP_SUMMARY -Value @(
        "## Nanobot Desktop build"
        '```text'
        ($buildSummary -join [Environment]::NewLine)
        '```'
    )
}

Write-Host "Build complete."
