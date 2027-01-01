param(
    [string]$InstallDir = ""
)

$ErrorActionPreference = "Stop"

. (Join-Path $PSScriptRoot "smoke-process.ps1")
$InstallDir = Get-SmokeInstallDir $InstallDir

$trayExe = Join-Path $InstallDir "NanobotTray.exe"
$valueName = "NanobotSmokeTest-$([guid]::NewGuid())"
$runKey = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Run"

if (-not (Test-Path -LiteralPath $trayExe)) {
    throw "NanobotTray.exe is missing. Run scripts\smoke-bootstrap.ps1 first."
}

$previous = $env:NANOBOT_DESKTOP_AUTOSTART_VALUE
$env:NANOBOT_DESKTOP_AUTOSTART_VALUE = $valueName
try {
    function Invoke-TrayCommand([string]$Arguments, [string]$Label) {
        $exitCode = Invoke-ProcessOnly $trayExe @($Arguments)
        if ($exitCode -ne 0) {
            throw "$Label failed with exit code $exitCode"
        }
    }

    Invoke-TrayCommand "--enable-autostart" "Enable autostart"

    $value = (Get-ItemProperty -LiteralPath $runKey -Name $valueName -ErrorAction Stop).$valueName
    if ($value -notlike "*NanobotTray.exe*--startup*") {
        throw "Unexpected Run key value: $value"
    }

    Invoke-TrayCommand "--autostart-status" "Autostart status"

    Invoke-TrayCommand "--disable-autostart" "Disable autostart"

    if (Get-ItemProperty -LiteralPath $runKey -Name $valueName -ErrorAction SilentlyContinue) {
        throw "Autostart Run key value was not removed."
    }
}
finally {
    Remove-ItemProperty -LiteralPath $runKey -Name $valueName -ErrorAction SilentlyContinue
    $env:NANOBOT_DESKTOP_AUTOSTART_VALUE = $previous
}

Write-Host "Smoke autostart succeeded."
