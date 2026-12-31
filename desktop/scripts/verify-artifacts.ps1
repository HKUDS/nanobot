param([ValidateSet("stable", "beta")][string]$Channel = "stable")

$ErrorActionPreference = "Stop"

$root = Split-Path -Parent $PSScriptRoot
. (Join-Path $PSScriptRoot "release-manifest.ps1")
$manifest = Get-ReleaseManifest -Root $root
$wheelDir = Join-Path $root "resources\nanobot"
$paths = Get-DesktopPackagePaths $root $manifest $Channel
$publishDir = $paths.Publish
$installer = $paths.Installer
$runtimeManifest = $paths.Manifest
$buildSummary = $paths.Summary

# Exclude only the exact quoted mask-image class group names emitted by the
# Markdown bundle. A standalone provider key or a longer value still matches.
$providerKeyPattern = '(?!(?-i:(?<="ma)sk-image-(?:linear|radial|conic)-(?:from-(?:pos|color)|to-color)"))sk-[A-Za-z0-9_-]{20,}'
# These pipe-delimited Emacs Lisp function names contain a literal "sk-".
$emacsSymbols = '(?<=\|)(?:(?:userlock--)?ask-user-about-supersession-threat|files--ask-user-about-large-file|erilog-sk-prompt-state-selector)(?=\|)'
$patterns = @(
    'github_pat_[A-Za-z0-9_]+',
    'ghp_[A-Za-z0-9]{20,}',
    $providerKeyPattern,
    '-----BEGIN [A-Z ]*PRIVATE KEY-----',
    '\.git-credentials',
    'https://[^/\s:@]+:[^@\s/]+@github\.com'
)
foreach ($path in @($root, $env:USERPROFILE, $env:HOME, $env:GITHUB_WORKSPACE)) {
    if (-not [string]::IsNullOrWhiteSpace($path)) {
        $fullPath = [System.IO.Path]::GetFullPath($path).TrimEnd(
            [System.IO.Path]::DirectorySeparatorChar,
            [System.IO.Path]::AltDirectorySeparatorChar)
        $patterns += [regex]::Escape($fullPath)
    }
}

function Assert-NoSensitiveBytes {
    param(
        [byte[]]$Bytes,
        [string]$Source
    )

    $texts = @(
        [System.Text.Encoding]::UTF8.GetString($Bytes),
        [System.Text.Encoding]::Unicode.GetString($Bytes)
    )
    # A stored wheel also contains the same plaintext as its entries.
    if ($Source -cmatch '(?:\.whl|:nanobot/web/dist/assets/emacs-lisp-[\w-]+\.js)$') {
        $texts[0] = $texts[0] -creplace $emacsSymbols, ''
    }
    if ($Source -cmatch '(?:\.whl|\.dist-info/RECORD)$') {
        foreach ($field in $verifiedDigests) {
            $texts[0] = $texts[0].Replace($field, ',,')
        }
    }
    if ($Source -ceq (Join-Path $publishDir 'NanobotTray.exe')) {
        # System.Private.CoreLib's packed locale table contains sk-sk followed by sl-si.
        # Pin the complete matching span, not a generic prefix or length exception.
        $texts[0] = $texts[0] -creplace 'sk-sksl-[a-z0-9_-]+', {
            $hash = [Security.Cryptography.SHA256]::HashData([Text.Encoding]::ASCII.GetBytes($_.Value))
            if ([Convert]::ToHexString($hash) -eq '2c824f99075a502f2a79a83bc9142a77d094f6cd3c797d6d30490ee5392f89d6') {
                $_.Value.Substring(3)
            } else { $_.Value }
        }
    }
    foreach ($pattern in $patterns) {
        if ($texts -match $pattern) {
            throw "Potential personal data or secret matched '$pattern' in $Source"
        }
    }
}

$wheels = @(Get-ChildItem -LiteralPath $wheelDir -Filter "nanobot_ai-*.whl" -File)
if ($wheels.Count -ne 1) {
    throw "Expected exactly one wheel for artifact verification; found $($wheels.Count)."
}

Add-Type -AssemblyName System.IO.Compression.FileSystem
$verifiedDigests = [Collections.Generic.List[string]]::new()
$archive = [System.IO.Compression.ZipFile]::OpenRead($wheels[0].FullName)
try {
    $forbiddenEntry = $archive.Entries | Where-Object {
        $_.FullName -match '(^|[\\/])(\.git|\.git-credentials|\.env(?:\.[^\\/]*)?|node_modules|tests?)([\\/]|$)' -or
            $_.FullName -match '\.(pem|pfx|key|p8|p12|keychain-db)$'
    } | Select-Object -First 1
    if ($forbiddenEntry) {
        throw "Wheel contains a forbidden development or secret file: $($forbiddenEntry.FullName)"
    }

    foreach ($entry in $archive.Entries) {
        if ([string]::IsNullOrEmpty($entry.Name)) {
            continue
        }
        $entryStream = $entry.Open()
        $memory = [System.IO.MemoryStream]::new()
        try {
            $entryStream.CopyTo($memory)
            $bytes = $memory.ToArray()
            if ($entry.FullName -cmatch '\.dist-info/RECORD$') {
                # A base64url digest can contain "sk-". Only exempt a matching file digest.
                foreach ($row in [Text.Encoding]::UTF8.GetString($bytes) -split '\r?\n') {
                    if ($row -notmatch $providerKeyPattern) { continue }
                    $path, $field, $size = $row -split ',', 3
                    $stream = $archive.GetEntry($path).Open()
                    try { $hash = [Security.Cryptography.SHA256]::HashData($stream) }
                    finally { $stream.Dispose() }
                    $digest = [Convert]::ToBase64String($hash).TrimEnd('=').Replace('+', '-').Replace('/', '_')
                    if ($field -ceq "sha256=$digest") { $verifiedDigests.Add(",$field,") }
                }
            }
            Assert-NoSensitiveBytes -Bytes $bytes -Source "$($wheels[0].Name):$($entry.FullName)"
        }
        finally {
            $memory.Dispose()
            $entryStream.Dispose()
        }
    }
}
finally {
    $archive.Dispose()
}

$offline = Join-Path (Split-Path $runtimeManifest) "offline.zip"
$release = Get-Content -LiteralPath $runtimeManifest -Raw | ConvertFrom-Json
Assert-FileSha256 -Path $offline -Expected $release.offlineSha256
Assert-FileSha256 -Path $wheels[0].FullName -Expected $release.nanobot.wheelSha256

$required = @(
    (Join-Path $publishDir "NanobotTray.exe"),
    $installer,
    "$installer.sha256",
    $runtimeManifest,
    $buildSummary
)
foreach ($path in $required) {
    if (-not (Test-Path -LiteralPath $path)) {
        throw "Required release artifact is missing: $path"
    }
}

$scanFiles = @(
    $wheels[0].FullName,
    (Join-Path $publishDir "NanobotTray.exe"),
    $installer,
    $runtimeManifest,
    $buildSummary
)
foreach ($path in $scanFiles) {
    $bytes = [System.IO.File]::ReadAllBytes($path)
    Assert-NoSensitiveBytes -Bytes $bytes -Source $path
}

$expectedHash = (Get-FileHash -Algorithm SHA256 -LiteralPath $installer).Hash.ToLowerInvariant()
$hashFile = Get-Content -LiteralPath "$installer.sha256" -Raw
if ($hashFile -notmatch [regex]::Escape($expectedHash)) {
    throw "Installer SHA256 sidecar does not match the installer."
}

Write-Host "Artifact integrity and secret scan succeeded."
