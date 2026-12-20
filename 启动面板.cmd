chcp 65001 >nul
@echo off
rem 仅排错用：双击仍会显示黑框，可直接看到报错。平时请双击桌面的「游戏编译器面板.vbs」。
setlocal
cd /d "%~dp0"

title game-compiler 本地面板（关掉此窗口即停止服务）

where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo   没找到 node。
  echo   请先安装 Node.js 20 或更高版本，装完再双击本文件。
  echo.
  pause
  exit /b 1
)

set "PORT=7788"

echo   正在启动本地面板...

rem 端口已被占用说明服务已经在跑，直接开窗口
netstat -ano | findstr /C:":%PORT% " | findstr /C:"LISTENING" >nul 2>nul
if not errorlevel 1 goto open

start "" /b node src\server.js

rem 最多等 15 秒，每 0.5 秒探一次
for /l %%i in (1,1,30) do (
  netstat -ano | findstr /C:":%PORT% " | findstr /C:"LISTENING" >nul 2>nul
  if not errorlevel 1 goto open
  ping -n 2 127.0.0.1 >nul
)
echo.
echo   服务没能起来。窗口里上面的报错就是原因。
echo.
pause
exit /b 1

:open
set "EDGE=%ProgramFiles(x86)%\Microsoft\Edge\Application\msedge.exe"
if not exist "%EDGE%" set "EDGE=%ProgramFiles%\Microsoft\Edge\Application\msedge.exe"

if exist "%EDGE%" (
  start "" "%EDGE%" --app=http://127.0.0.1:%PORT%
) else (
  start "" http://127.0.0.1:%PORT%
)

echo.
echo   面板已打开：http://127.0.0.1:%PORT%
echo.
echo   关掉这个黑窗口，服务就停了。
echo.
pause >nul
