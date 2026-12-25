@echo off
chcp 65001 >nul
cd /d "%~dp0"
if not exist "dist\index.js" (
  echo [*] 首次运行，正在编译...
  call npm run build
)
node dist/index.js --tunnel --open
pause
