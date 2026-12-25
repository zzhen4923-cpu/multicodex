@echo off
chcp 65001 >nul
echo [*] 正在请求管理员权限，为 MultiCodex 放行 Windows 防火墙入站端口 TCP 8787...
powershell -NoProfile -ExecutionPolicy Bypass -Command "Start-Process powershell -Verb RunAs -Wait -ArgumentList '-NoProfile -ExecutionPolicy Bypass -Command \"netsh advfirewall firewall delete rule name=''MultiCodex TCP 8787'' | Out-Null; netsh advfirewall firewall add rule name=''MultiCodex TCP 8787'' dir=in action=allow protocol=TCP localport=8787 profile=any; Write-Host ''[+] 防火墙规则 MultiCodex TCP 8787 已添加成功！'' -ForegroundColor Green; Start-Sleep -Seconds 2\"'"
echo [+] 完成！现在局域网同 Wi-Fi / 热点下手机即可直接扫码连接电脑。
pause
