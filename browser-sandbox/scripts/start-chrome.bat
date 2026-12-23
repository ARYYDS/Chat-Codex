@echo off
setlocal EnableExtensions
for %%I in ("%~dp0..") do set "ROOT_DIR=%%~fI"

set "PORT=%~1"
if "%PORT%"=="" set "PORT=%SANDBOX_CDP_PORT%"
if "%PORT%"=="" set "PORT=9333"

set "PROFILE_DIR=%~2"
if "%PROFILE_DIR%"=="" set "PROFILE_DIR=%SANDBOX_PROFILE_DIR%"
if "%PROFILE_DIR%"=="" set "PROFILE_DIR=%ROOT_DIR%\chrome-profile"

set "START_URL=%~3"
if "%START_URL%"=="" set "START_URL=%SANDBOX_START_URL%"
if "%START_URL%"=="" set "START_URL=about:blank"

set "MODE=%~4"
if "%MODE%"=="" set "MODE=%SANDBOX_MODE%"
if "%MODE%"=="" set "MODE=clean"

set "NETLOG_PATH=%~5"
if "%NETLOG_PATH%"=="" set "NETLOG_PATH=%SANDBOX_NETLOG_PATH%"
if "%NETLOG_PATH%"=="" set "NETLOG_PATH=%PROFILE_DIR%\netlog.ndjson"

set "PROXY_SERVER=%~6"
if "%PROXY_SERVER%"=="" set "PROXY_SERVER=%SANDBOX_PROXY_SERVER%"

if /I not "%MODE%"=="clean" if /I not "%MODE%"=="debug" if /I not "%MODE%"=="forensic" (
  echo [ERROR] Invalid MODE "%MODE%". Expected clean, debug, or forensic.
  exit /b 2
)

if "%CHROME_EXE%"=="" set "CHROME_EXE=C:\Program Files\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME_EXE%" set "CHROME_EXE=C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
if not exist "%CHROME_EXE%" (
  echo [ERROR] Chrome executable not found. Set CHROME_EXE env var.
  exit /b 1
)

if not exist "%PROFILE_DIR%" mkdir "%PROFILE_DIR%"

set "EXTRA_FLAGS="
if not "%PROXY_SERVER%"=="" set "EXTRA_FLAGS=--proxy-server=%PROXY_SERVER%"

echo Starting isolated stock Chrome [%MODE%] on 127.0.0.1:%PORT%
echo Profile: %PROFILE_DIR%

if /I "%MODE%"=="clean" (
  start "" "%CHROME_EXE%" ^
    --remote-debugging-port=%PORT% ^
    --remote-debugging-address=127.0.0.1 ^
    --user-data-dir="%PROFILE_DIR%" ^
    --no-first-run ^
    --no-default-browser-check ^
    --hide-crash-restore-bubble ^
    %EXTRA_FLAGS% ^
    --new-window "%START_URL%"
  goto :done
)

if /I "%MODE%"=="debug" (
  start "" "%CHROME_EXE%" ^
    --remote-debugging-port=%PORT% ^
    --remote-debugging-address=127.0.0.1 ^
    --user-data-dir="%PROFILE_DIR%" ^
    --disable-background-networking ^
    --disable-component-update ^
    --disable-extensions ^
    --window-size=1280,720 ^
    --disable-features=OptimizationGuideModelDownloading,OnDeviceTailModel,OptimizationHints,AvoidCorsURLLoaderRestartOnRedirect,TcpPortRandomizationWin ^
    --no-first-run ^
    --no-default-browser-check ^
    --hide-crash-restore-bubble ^
    %EXTRA_FLAGS% ^
    --new-window "%START_URL%"
  goto :done
)

if /I "%MODE%"=="forensic" (
  start "" "%CHROME_EXE%" ^
    --remote-debugging-port=%PORT% ^
    --remote-debugging-address=127.0.0.1 ^
    --user-data-dir="%PROFILE_DIR%" ^
    --log-net-log="%NETLOG_PATH%" ^
    --net-log-capture-mode=Default ^
    --net-log-max-size-mb=50 ^
    --net-log-duration=60 ^
    --net-log-file-format=ndjson ^
    --no-first-run ^
    --no-default-browser-check ^
    --hide-crash-restore-bubble ^
    %EXTRA_FLAGS% ^
    --new-window "%START_URL%"
  goto :done
)

:done
endlocal
