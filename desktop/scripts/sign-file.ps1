param([Parameter(Mandatory = $true)][string]$Path)

$ErrorActionPreference = "Stop"

$thumbprint = $env:NANOBOT_SIGNING_THUMBPRINT
if ([string]::IsNullOrWhiteSpace($thumbprint)) {
    throw "NANOBOT_SIGNING_THUMBPRINT is required for signing."
}

$signtool = Get-ChildItem `
    -Path "${env:ProgramFiles(x86)}\Windows Kits\10\bin\*\x64\signtool.exe" `
    -File -ErrorAction SilentlyContinue |
    Sort-Object FullName -Descending |
    Select-Object -First 1
if (-not $signtool) {
    throw "signtool.exe was not found in the Windows SDK."
}

& $signtool.FullName sign `
    /sha1 $thumbprint `
    /fd SHA256 `
    /tr http://timestamp.digicert.com `
    /td SHA256 `
    $Path
if ($LASTEXITCODE -ne 0) {
    throw "signtool failed for $Path with exit code $LASTEXITCODE."
}

$signature = Get-AuthenticodeSignature -LiteralPath $Path
if ($signature.Status -ne "Valid") {
    throw "Authenticode verification failed for ${Path}: $($signature.StatusMessage)"
}

Write-Host "Signed and verified: $Path"
