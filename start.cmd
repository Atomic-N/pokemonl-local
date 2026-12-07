@echo off
chcp 65001 >nul
title pokemonl 本地版
cd /d "%~dp0"
set PORT=8420

rem ---- 已经在跑就直接开浏览器 ----
powershell -NoProfile -Command "try { $c=New-Object Net.Sockets.TcpClient; $c.Connect('127.0.0.1',%PORT%); $c.Close(); exit 0 } catch { exit 1 }"
if %errorlevel%==0 (
  echo 本地服务已经在运行，直接打开页面。
  start "" "http://127.0.0.1:%PORT%/?online=1"
  timeout /t 3 >nul
  exit /b 0
)

rem ---- 找 node ----
where node >nul 2>nul
if errorlevel 1 (
  echo.
  echo 没找到 node.exe。请先安装 Node.js 18 以上版本，安装时勾选 "Add to PATH"。
  echo 下载：https://nodejs.org/
  echo.
  pause
  exit /b 1
)

echo 正在启动本地服务 http://127.0.0.1:%PORT% ...
start "pokemonl 本地服务" /min cmd /c "node server\server.mjs"
timeout /t 2 >nul
start "" "http://127.0.0.1:%PORT%/?online=1"

echo.
echo ================================================
echo  pokemonl 本地版已启动
echo  地址：http://127.0.0.1:%PORT%/?online=1  (走真实本地服务端)
echo  纯离线单人：http://127.0.0.1:%PORT%/  (不带 ?online=1)
echo.
echo  关掉那个最小化的 "pokemonl 本地服务" 窗口即可停止。
echo ================================================
echo.
pause