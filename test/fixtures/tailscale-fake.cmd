@echo off
rem Fake `tailscale` CLI for tests on win32 (the real tailscale is NEVER used).
rem State dir: %FAKE_TS_STATE% (default %TEMP%\tapin-fake-ts). DNS name: %FAKE_TS_DNS%.
rem   status --json          -> healthy MagicDNS+HTTPS-certs status JSON
rem   serve --https=<p> <u>  -> records the mapping in serve.log, then blocks (foreground child)
rem   serve --https=<p> off  -> records the removal in off.log, exits 0
rem
rem cmd.exe splits an argument containing "=" for %1..%9 but keeps %* intact, so the
rem serve subcommand checks %* for " off" and rebuilds "--https=<p>" from %2 and %3.
if "%FAKE_TS_STATE%"=="" set "FAKE_TS_STATE=%TEMP%\tapin-fake-ts"
if not exist "%FAKE_TS_STATE%" mkdir "%FAKE_TS_STATE%"
if "%FAKE_TS_DNS%"=="" set "FAKE_TS_DNS=fakehost.tail1234.ts.net."
if "%1"=="status" goto status
if "%1"=="serve" goto serve
exit /b 1

:status
echo {"BackendState":"Running","CertDomains":["tail1234.ts.net"],"Self":{"Online":true,"DNSName":"%FAKE_TS_DNS%","HostName":"fakehost"}}
exit /b 0

:serve
echo %* | findstr /C:" off" >nul
if not errorlevel 1 goto serveoff
echo serve %2=%3 %4>>"%FAKE_TS_STATE%\serve.log"
rem foreground child: lives until killed (no --bg semantics needed here)
:loop
choice /C Y /T 3600 /D Y >nul
goto loop

:serveoff
echo off %2=%3>>"%FAKE_TS_STATE%\off.log"
exit /b 0
