@echo off
rem Fake `tailscale` CLI for tests on win32 (the real tailscale is NEVER used).
rem State dir: %FAKE_TS_STATE% (default %TEMP%\tapin-fake-ts). DNS name: %FAKE_TS_DNS%.
if "%FAKE_TS_STATE%"=="" (set "FAKE_TS_STATE=%TEMP%\tapin-fake-ts")
if not exist "%FAKE_TS_STATE%" mkdir "%FAKE_TS_STATE%"
if "%1"=="status" (
  if "%FAKE_TS_DNS%"=="" (set "dns=fakehost.tail1234.ts.net.") else (set "dns=%FAKE_TS_DNS%")
  echo {"BackendState":"Running","CertDomains":["tail1234.ts.net"],"Self":{"Online":true,"DNSName":"%dns%","HostName":"fakehost"}}
  exit /b 0
)
if "%1"=="serve" (
  if "%3"=="off" (echo off %2>>"%FAKE_TS_STATE%\off.log" & exit /b 0)
  echo serve %2 %3>>"%FAKE_TS_STATE%\serve.log"
  :loop
  timeout /t 3600 >nul
  goto loop
)
exit /b 1
