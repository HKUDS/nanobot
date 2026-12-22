param(
    [string]$InstallDir = ""
)

$ErrorActionPreference = "Stop"

. (Join-Path $PSScriptRoot "runtime-paths.ps1")
. (Join-Path $PSScriptRoot "smoke-process.ps1")
$InstallDir = Get-SmokeInstallDir $InstallDir

$dataDir = Join-Path $InstallDir "data"
$gatewayPort = 18791
$webUiPort = 8766
$trayExe = Join-Path $InstallDir "NanobotTray.exe"
$nanobotExe = Get-InstalledNanobotExe -InstallDir $InstallDir

function Wait-HttpOk([string]$Uri) {
    $deadline = (Get-Date).AddSeconds(35)
    $lastError = ""
    while ((Get-Date) -lt $deadline) {
        try {
            $response = Invoke-WebRequest -UseBasicParsing -Uri $Uri -TimeoutSec 5
            if ($response.StatusCode -ge 200 -and $response.StatusCode -lt 300) {
                return $response
            }
            $lastError = "HTTP $($response.StatusCode)"
        }
        catch {
            $lastError = $_.Exception.Message
        }

        Start-Sleep -Milliseconds 500
    }

    throw "$Uri did not return HTTP 2xx within 35 seconds. Last error: $lastError"
}

if (-not (Test-Path -LiteralPath $trayExe)) {
    throw "NanobotTray.exe is missing. Run scripts\smoke-bootstrap.ps1 first."
}
if (-not (Test-Path -LiteralPath $nanobotExe)) {
    throw "nanobot.exe is missing. Run scripts\smoke-bootstrap.ps1 first."
}

New-Item -ItemType Directory -Force -Path $dataDir | Out-Null
$customWorkspace = Join-Path $dataDir ".nanobot-custom-gateway-workspace"
New-Item -ItemType Directory -Force -Path $customWorkspace | Out-Null

$config = [ordered]@{
    agents = [ordered]@{
        defaults = [ordered]@{
            provider = "openai"
            model = "gpt-4o-mini"
            workspace = $customWorkspace
        }
    }
    providers = [ordered]@{
        openai = [ordered]@{
            apiKey = "test-only"
        }
    }
    gateway = [ordered]@{
        host = "127.0.0.1"
        port = $gatewayPort
    }
    channels = [ordered]@{
        websocket = [ordered]@{
            enabled = $true
            host = "127.0.0.1"
            port = $webUiPort
            websocketRequiresToken = $true
            allowFrom = @("*")
        }
    }
}

$config | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath (Join-Path $dataDir "config.json") -Encoding UTF8

$env:NANOBOT_DESKTOP_GATEWAY_PORT = [string]$gatewayPort
$env:NANOBOT_DESKTOP_WEBUI_PORT = [string]$webUiPort
$startedGateway = $false
$stoppedGateway = $false
try {
    $startExitCode = Invoke-ProcessOnly $trayExe @("--start-gateway")
    if ($startExitCode -ne 0) {
        throw "Gateway start failed with exit code $startExitCode"
    }
    $startedGateway = $true

    $health = Invoke-RestMethod -Uri "http://127.0.0.1:$gatewayPort/health" -TimeoutSec 5
    if ($health.status -ne "ok") {
        throw "Unexpected health payload: $($health | ConvertTo-Json -Compress)"
    }

    $webUiResponse = Wait-HttpOk "http://127.0.0.1:$webUiPort/"
    if ([string]::IsNullOrWhiteSpace($webUiResponse.Content)) {
        throw "WebUI response was empty."
    }
    if ($webUiResponse.Content -notmatch "nanobot") {
        throw "WebUI response did not look like Nanobot WebUI."
    }

    $restartExitCode = Invoke-ProcessOnly $trayExe @("--restart-gateway")
    if ($restartExitCode -ne 0) {
        throw "Gateway restart failed with exit code $restartExitCode"
    }
    [void](Wait-HttpOk "http://127.0.0.1:$gatewayPort/health")

    $stopExitCode = Invoke-ProcessOnly $trayExe @("--stop")
    if ($stopExitCode -ne 0) {
        throw "Gateway stop failed with exit code $stopExitCode"
    }
    $stoppedGateway = $true

    $savedConfig = Get-Content -Raw -LiteralPath (Join-Path $dataDir "config.json") | ConvertFrom-Json
    if ($savedConfig.agents.defaults.provider -ne "openai" -or
        $savedConfig.agents.defaults.workspace -ne $customWorkspace -or
        $savedConfig.gateway.port -ne $gatewayPort -or
        $savedConfig.channels.websocket.port -ne $webUiPort) {
        throw "Gateway lifecycle changed custom workspace, provider, or port configuration."
    }

    $trayLog = Get-Content -LiteralPath (Join-Path $dataDir "logs\tray.log") -Raw
    if ($trayLog -match "nanobot webui --background") {
        throw "Desktop invoked the deprecated WebUI background launcher."
    }
    if ($trayLog -notmatch "nanobot gateway --background") {
        throw "Desktop did not start the persistent gateway explicitly."
    }
}
finally {
    if ($startedGateway -and -not $stoppedGateway) {
        try {
            [void](Invoke-ProcessOnly $trayExe @("--stop"))
        }
        catch {
            Write-Warning "Gateway cleanup failed: $($_.Exception.Message)"
        }
    }

    Remove-Item Env:\NANOBOT_DESKTOP_GATEWAY_PORT -ErrorAction SilentlyContinue
    Remove-Item Env:\NANOBOT_DESKTOP_WEBUI_PORT -ErrorAction SilentlyContinue
}

Write-Host "Smoke gateway succeeded on ports webui=$webUiPort gateway=$gatewayPort"
