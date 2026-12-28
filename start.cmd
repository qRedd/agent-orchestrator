@echo off
setlocal
set "PROJECT_DIR=%~dp0"
if "%PROJECT_DIR:~-1%"=="\" set "PROJECT_DIR=%PROJECT_DIR:~0,-1%"
if not defined ORCH_PORT set "ORCH_PORT=4747"
set "URL=http://127.0.0.1:%ORCH_PORT%"

rem 0 = our server, 1 = port is free, 2 = another program uses the port
set "PROBE=$u='%URL%/api/health'; try { Invoke-WebRequest $u -UseBasicParsing -TimeoutSec 3 | Out-Null; exit 2 } catch { $r=$_.Exception.Response; if (-not $r) { try { $c=New-Object Net.Sockets.TcpClient('127.0.0.1',%ORCH_PORT%); $c.Close(); exit 2 } catch { exit 1 } }; $t=(New-Object IO.StreamReader($r.GetResponseStream())).ReadToEnd(); if ([int]$r.StatusCode -eq 401 -and ($t+$_.ErrorDetails.Message) -match 'orchestrator token') { exit 0 }; exit 2 }"

powershell -NoProfile -Command "%PROBE%"
if %ERRORLEVEL% EQU 0 goto open
if %ERRORLEVEL% EQU 2 goto busy

where node >nul 2>nul
if errorlevel 1 (
  echo Node.js was not found. Install it from https://nodejs.org and try again.
  goto fail
)
if not exist "%PROJECT_DIR%\dist\server.js" (
  echo dist\server.js is missing. First run: npm install, then npm run build
  goto fail
)

echo Starting Agent Orchestrator on %URL% ...
start "Agent Orchestrator" /min /D "%PROJECT_DIR%" node dist\server.js
for /L %%i in (1,1,15) do (
  powershell -NoProfile -Command "Start-Sleep -Milliseconds 400; %PROBE%"
  if errorlevel 2 goto busy
  if not errorlevel 1 goto open
)
echo The server did not respond in time.
goto fail

:busy
echo Port %ORCH_PORT% is used by another program. Close it and try again.

:fail
if not defined ORCH_NO_PAUSE pause
endlocal
exit /b 1

:open
if not defined ORCH_NO_BROWSER start "" "%URL%"
endlocal
exit /b 0
