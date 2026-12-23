# Isolated stock Google Chrome CDP launcher (Bridge-Only, direct Win32 process launch)
param(
    [ValidateSet('clean', 'debug', 'forensic')]
    [string]$Mode = 'clean',
    [ValidateRange(1024, 65535)]
    [int]$Port = 9333,
    [string]$ProfileDir = '',
    [string]$StartUrl = 'about:blank',
    [string]$NetLogPath = '',
    [string]$ProxyServer = '',
    [switch]$SsrfLock,
    [switch]$Supervise,
    [switch]$ValidateOnly
)

$ErrorActionPreference = 'Stop'

function Assert-SafeWinPath {
    param(
        [Parameter(Mandatory = $true)][string]$Value,
        [Parameter(Mandatory = $true)][string]$ParamName
    )
    if ([string]::IsNullOrWhiteSpace($Value)) {
        throw "Invalid ${ParamName}: value must not be empty."
    }
    if ($Value -match '[&|<>^%;"\r\n\x00]') {
        throw "Invalid ${ParamName}: disallowed shell metacharacter detected."
    }
    if ($Value -match '^\\\\[?.]\\') {
        throw "Invalid ${ParamName}: Win32 device/extended path prefix is not allowed."
    }
    $afterDrive = if ($Value -match '^[A-Za-z]:') { $Value.Substring(2) } else { $Value }
    if ($afterDrive.Contains(':')) {
        throw "Invalid ${ParamName}: NTFS Alternate Data Stream ':' is not allowed."
    }
    $segments = $afterDrive -split '[\\/]'
    if ($segments -contains '..') {
        throw "Invalid ${ParamName}: parent traversal '..' is not allowed."
    }
}

function Assert-SafeStartUrl {
    param([Parameter(Mandatory = $true)][string]$Value)
    if ($Value -eq 'about:blank') { return }
    if ($Value -match '[\s"<>|\^\r\n\x00]') {
        throw "Invalid StartUrl: disallowed control or shell metacharacter."
    }
    $uri = $null
    if (-not [System.Uri]::TryCreate($Value, [System.UriKind]::Absolute, [ref]$uri)) {
        throw "Invalid StartUrl: not a well-formed absolute URI."
    }
    if ($uri.Scheme -ne 'http' -and $uri.Scheme -ne 'https') {
        throw "Invalid StartUrl scheme '$($uri.Scheme)': only about:blank, http://, and https:// are allowed."
    }
}

function Assert-SafeProxyServer {
    param([string]$Value)
    if ([string]::IsNullOrEmpty($Value)) { return }
    if ($Value -match '[\s&|<>^%;"\r\n\x00]') {
        throw "Invalid ProxyServer: disallowed character detected."
    }
    if ($Value -notmatch '^((http|https|socks5)://)?(\[[0-9a-fA-F:]+\]|[A-Za-z0-9.-]+):\d{1,5}$') {
        throw "Invalid ProxyServer format: expected [scheme://]host:port."
    }
}

function Resolve-ChromeExe {
    $candidates = @()
    if ($env:CHROME_EXE) { $candidates += $env:CHROME_EXE }
    $candidates += 'C:\Program Files\Google\Chrome\Application\chrome.exe'
    $candidates += 'C:\Program Files (x86)\Google\Chrome\Application\chrome.exe'
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) {
            return $c
        }
    }
    throw 'Official Google Chrome executable not found. Set CHROME_EXE environment variable.'
}

function Resolve-GuardBin {
    if ($env:SANDBOX_GUARD_BIN -and (Test-Path -LiteralPath $env:SANDBOX_GUARD_BIN -PathType Leaf)) {
        return $env:SANDBOX_GUARD_BIN
    }
    $defaultBin = Join-Path $RootDir 'rust\sandbox-guard\target\release\sandbox-guard.exe'
    if (Test-Path -LiteralPath $defaultBin -PathType Leaf) {
        return $defaultBin
    }
    return $null
}

$RootDir = Split-Path -Parent $PSScriptRoot
if (-not $ProfileDir) { $ProfileDir = Join-Path $RootDir 'chrome-profile' }

# Strict validation MUST run before any network or filesystem side-effects
Assert-SafeWinPath -Value $ProfileDir -ParamName 'ProfileDir'
Assert-SafeStartUrl -Value $StartUrl
Assert-SafeProxyServer -Value $ProxyServer

if ($Mode -eq 'forensic') {
    if (-not $NetLogPath) {
        $NetLogPath = Join-Path $ProfileDir 'netlog.ndjson'
    }
    Assert-SafeWinPath -Value $NetLogPath -ParamName 'NetLogPath'
} elseif ($NetLogPath) {
    Assert-SafeWinPath -Value $NetLogPath -ParamName 'NetLogPath'
}

if ($ValidateOnly) {
    Write-Host "VALIDATION_OK mode=$Mode port=$Port profile=$ProfileDir startUrl=$StartUrl"
    exit 0
}

$ChromeExe = Resolve-ChromeExe
$GuardBin = Resolve-GuardBin

$listening = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue
if ($listening) {
    $ver = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 3
    Write-Host "CDP already listening on 127.0.0.1:$Port pid=$($listening.OwningProcess -join ',')"
    Write-Host $ver.Browser
    Write-Host $ver.webSocketDebuggerUrl
    exit 0
}

if (-not (Test-Path -LiteralPath $ProfileDir)) {
    New-Item -ItemType Directory -Path $ProfileDir -Force | Out-Null
}

# Apply per-profile NTFS ACL (prefer Rust SetNamedSecurityInfoW, fallback icacls.exe)
if ($GuardBin) {
    & $GuardBin acl --dir $ProfileDir | Out-Null
    if ($LASTEXITCODE -ne 0) {
        throw "sandbox-guard acl failed for $ProfileDir (exit=$LASTEXITCODE)"
    }
} else {
    $userGrant = "$($env:USERNAME):(OI)(CI)F"
    & icacls.exe $ProfileDir /inheritance:r /grant:r $userGrant 'SYSTEM:(OI)(CI)F' | Out-Null
}

function Format-SwitchArg {
    param([string]$Flag, [string]$Value)
    if ($Value -match '\s') {
        return "${Flag}=`"$Value`""
    }
    return "${Flag}=${Value}"
}

$chromeArgs = [System.Collections.Generic.List[string]]::new()
$chromeArgs.Add("--remote-debugging-port=$Port")
$chromeArgs.Add('--remote-debugging-address=127.0.0.1')
$chromeArgs.Add((Format-SwitchArg '--user-data-dir' $ProfileDir))

if ($Mode -eq 'debug') {
    $chromeArgs.Add('--disable-background-networking')
    $chromeArgs.Add('--disable-component-update')
    $chromeArgs.Add('--disable-extensions')
    $chromeArgs.Add('--window-size=1280,720')
    $chromeArgs.Add('--disable-features=OptimizationGuideModelDownloading,OnDeviceTailModel,OptimizationHints,AvoidCorsURLLoaderRestartOnRedirect,TcpPortRandomizationWin')
} elseif ($Mode -eq 'forensic') {
    $chromeArgs.Add((Format-SwitchArg '--log-net-log' $NetLogPath))
    $chromeArgs.Add('--net-log-capture-mode=Default')
    $chromeArgs.Add('--net-log-max-size-mb=50')
    $chromeArgs.Add('--net-log-duration=60')
    $chromeArgs.Add('--net-log-file-format=ndjson')
}

if ($ProxyServer) {
    $chromeArgs.Add((Format-SwitchArg '--proxy-server' $ProxyServer))
}
if ($SsrfLock) {
    $chromeArgs.Add('--disable-quic')
    $chromeArgs.Add('--webrtc-ip-handling-policy=disable_non_proxied_udp')
    $chromeArgs.Add('--force-webrtc-ip-handling-policy=disable_non_proxied_udp')
}

$chromeArgs.Add('--no-first-run')
$chromeArgs.Add('--no-default-browser-check')
$chromeArgs.Add('--hide-crash-restore-bubble')
$chromeArgs.Add('--new-window')
$chromeArgs.Add($StartUrl)

if ($Supervise -and $GuardBin) {
    $extra = [System.Collections.Generic.List[string]]::new()
    if ($SsrfLock) {
        $extra.Add('--disable-quic')
        $extra.Add('--webrtc-ip-handling-policy=disable_non_proxied_udp')
        $extra.Add('--force-webrtc-ip-handling-policy=disable_non_proxied_udp')
    }
    $payloadObj = [ordered]@{
        op = 'spawn'
        chromeExe = $ChromeExe
        profileDir = $ProfileDir
        port = $Port
        mode = $Mode
        startUrl = $StartUrl
        activeLimit = 128
        softMemMb = 4096
        hardMemMb = 8192
        extraArgs = $extra.ToArray()
    }
    if ($Mode -eq 'forensic' -and $NetLogPath) { $payloadObj.netLogPath = $NetLogPath }
    if ($ProxyServer) { $payloadObj.proxyServer = $ProxyServer }
    $payload = $payloadObj | ConvertTo-Json -Compress
    Write-Host "Supervising stock Chrome [$Mode] via sandbox-guard.exe on 127.0.0.1:$Port"
    $payload | & $GuardBin supervise
    exit $LASTEXITCODE
}

$proc = Start-Process -FilePath $ChromeExe -ArgumentList $chromeArgs.ToArray() -PassThru
Write-Host "Started stock Chrome [$Mode] pid=$($proc.Id) on 127.0.0.1:$Port"

$ready = $false
for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 350
    try {
        $ver = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/json/version" -TimeoutSec 2
        Write-Host "READY $($ver.Browser)"
        Write-Host "CDP: http://127.0.0.1:$Port"
        Write-Host "WS:  $($ver.webSocketDebuggerUrl)"
        $ready = $true
        break
    } catch {}
}

if (-not $ready) {
    throw "Chrome launched (pid=$($proc.Id)) but CDP 127.0.0.1:$Port did not respond within timeout."
}
