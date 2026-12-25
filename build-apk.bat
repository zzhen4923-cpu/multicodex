@echo off
chcp 65001 >nul
cd /d "%~dp0"

if "%JAVA_HOME%"=="" (
  for /d %%D in ("C:\Program Files\Java\jdk-17*" "C:\Program Files\Java\jdk-21*" "C:\Program Files\Java\jdk-20*" "C:\Program Files\Eclipse Adoptium\jdk-17*") do (
    if exist "%%~D\bin\java.exe" set "JAVA_HOME=%%~D"
  )
)
if "%ANDROID_HOME%"=="" (
  if exist "%LOCALAPPDATA%\Android\Sdk" set "ANDROID_HOME=%LOCALAPPDATA%\Android\Sdk"
)
if not "%JAVA_HOME%"=="" set "PATH=%JAVA_HOME%\bin;%PATH%"

echo [*] JAVA_HOME=%JAVA_HOME%
echo [*] ANDROID_HOME=%ANDROID_HOME%
echo [*] 同步前端资源到 Android 工程...
call npm run build
call npx cap sync android
echo [*] 正在编译 Android APK...
cd /d "%~dp0android"
call gradlew.bat assembleDebug --no-daemon
if errorlevel 1 (
  echo [!] APK 编译失败，请确认已安装 JDK 17+ 与 Android SDK 34。
  pause
  exit /b 1
)
cd /d "%~dp0"
if not exist "releases" mkdir releases
copy /Y "android\app\build\outputs\apk\debug\app-debug.apk" "releases\MultiCodex.apk" >nul
echo [+] APK 编译完成: %~dp0releases\MultiCodex.apk
pause
