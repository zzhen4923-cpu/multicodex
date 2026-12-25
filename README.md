<div align="center">

<img src="public/icon.svg" alt="MultiCodex Logo" width="96" height="96" />

# 🚀 MultiCodex

### 手机登不上 ChatGPT？照样用手机随时随地远程操控你电脑上的 Codex！
**Open-Source Mobile App (Android APK + iOS + PWA) & Local Gateway for OpenAI Codex Desktop / CLI**

[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg?style=for-the-badge)](LICENSE)
[![Android APK](https://img.shields.io/badge/Android-APK%20Ready-34d399?style=for-the-badge&logo=android&logoColor=white)](https://github.com/zzhen4923-cpu/multicodex/releases/latest)
[![Node.js](https://img.shields.io/badge/Node.js-20%2B-6366f1?style=for-the-badge&logo=nodedotjs&logoColor=white)](package.json)
[![Codex Protocol](https://img.shields.io/badge/Codex-app--server%20JSON--RPC-0ea5e9?style=for-the-badge)](src/codex-client.ts)
[![WeChat](https://img.shields.io/badge/WeChat-%E4%BA%A4%E6%B5%81%E7%BE%A4%20weizc19491001-07c160?style=for-the-badge&logo=wechat&logoColor=white)](#-欢迎-star--交流共建)

**🔥 零手机端 ChatGPT 登录 · 扫码即连 · 安卓 APK + iPhone / iPad 主屏幕版 · 局域网 / 4G / 5G 穿透 · 一键远程审批命令**

[⬇️ 直接下载安卓 APK](https://github.com/zzhen4923-cpu/multicodex/releases/latest) · [📱 实机效果](#-实机演示截图) · [⚡ 30 秒极速上手](#-30-秒极速上手) · [💡 为什么做 MultiCodex](#-为什么需要-multicodex) · [❓ 常见问题](#-常见问题)

</div>

---

## v0.3.1 手机安装

| 平台 | 使用方式 |
|---|---|
| Android | 从 [v0.3.1 发布页](https://github.com/zzhen4923-cpu/multicodex/releases/tag/v0.3.1) 下载 `MultiCodex.apk`，安装后使用应用内扫一扫。此版沿用 v0.3.0 的调试签名。 |
| iPhone / iPad | 用系统相机扫码，Safari 打开后点「分享」→「添加到主屏幕」。详见 [苹果端安装指南](docs/iOS.md)。 |
| iOS 原生工程 | 在 Mac 上使用 Xcode 编译签名。未签名的 IPA 无法直接安装。 |

## v0.3.1 使用说明

- 在侧边栏点「任务」，查看网关报告的待审批和运行中会话。点卡片进入对应会话，审批前可以核对会话名称和命令。「最近结果」只保留本次连接收到的结果，每个会话保留最新一条，最多 40 个会话。
- 在「任务」中点「开启在线后台提醒」，按系统提示授权。安卓客户端和支持通知的浏览器可在连接存活时接收提醒。系统暂停或关闭应用、网关掉线时无法保证送达。系统通知仅显示状态。
- 未发送文字、附件和审批选项按会话独立暂存。切换会话可恢复，刷新页面、退出应用或切换电脑会清空内存中的草稿。发送失败后可在原会话修改并重试。
- 回到前台或网络恢复时重新同步当前会话。长对话首次加载最近 32 条可显示记录，点顶部按钮继续查看。侧边栏支持翻页，额度显示已用比例及网关提供的重置时间。

### 本地测试

安装依赖后运行 `npm test`。测试通过 Playwright 模拟手机视口以及网关 HTTP、WebSocket 响应，不会调用本机 Codex 或发送真实指令。Windows 默认使用已安装的 Edge。其他平台可以用 `npx playwright-core install chromium` 安装浏览器，也可以用环境变量 `BROWSER_CHANNEL` 指定浏览器通道。

## 📱 实机演示截图

<div align="center">
  <table>
    <tr>
      <td align="center" width="50%">
        <img src="docs/screenshots/mobile-sidebar.jpg" alt="MultiCodex 手机端会话列表与额度监控" width="320" /><br/>
        <sub><b>会话管理 · 5h / 7 天额度监控 · Cloudflare 外网直连</b></sub>
      </td>
      <td align="center" width="50%">
        <img src="docs/screenshots/mobile-chat.jpg" alt="MultiCodex 手机端远程对话与模型切换" width="320" /><br/>
        <sub><b>远程对话 · 切换模型 / 推理强度 / 审批策略 · 实时输出</b></sub>
      </td>
    </tr>
  </table>
</div>

---

## 💡 为什么需要 MultiCodex？

OpenAI 官方推出了 Codex 手机远程控制，但对很多开发者来说有几个绕不开的痛点：
- ❌ **手机上根本登不上 ChatGPT App**（网络限制、地区风控、商店受限，而电脑端 Codex 早已正常登录）
- ❌ **远程桌面（ToDesk/向日葵）在手机上极难用**（屏幕小、打字卡、看不清代码 Diff、点按钮像绣花）
- ❌ **第三方云端套壳不放心**（担心源码、Token 或 OpenAI 凭据被上传到别人服务器）

**MultiCodex 的思路很简单（致敬 Multigravity 的本地优先架构）：**
> 在你的电脑上跑一个超轻量本地网关，直接复用你电脑上 **Codex Desktop / CLI 已经登录好的状态与本地代码库**；你的手机装上 **MultiCodex 安卓 App（或浏览器 PWA）**，扫一下电脑上的二维码——**手机端完全不用登录 ChatGPT**，躺床上、通勤路上、喝咖啡时就能直接让电脑上的 Codex 写代码、跑测试、修 Bug、点审批！

---

## ✨ 核心亮点

| 特性 | MultiCodex | 官方 ChatGPT App | 传统远程桌面 | 手机 SSH 终端 |
|---|:---:|:---:|:---:|:---:|
| 手机端免登录 ChatGPT | ✅ **完全免登录** | ❌ 必须同账号登录 | ✅ | ✅ |
| 复用电脑 Codex Desktop 登录态与历史会话 | ✅ **原生桥接** | ✅ | ✅ | ⚠️ 仅终端 |
| 手机端专属 UI（流式输出 / 代码 Diff / 折叠思考） | ✅ **专为触屏优化** | ✅ | ❌ 缩放困难 | ❌ 纯字符 |
| 远程一键审批命令 / 文件修改 / 回答提问 | ✅ **实时推送卡片** | ✅ | ⚠️ 手动点屏幕 | ⚠️ 手敲终端 |
| 电脑桌面端会话被占用时一键分支续写 | ✅ **自动 Fork 保留上下文** | — | — | ❌ 锁冲突报错 |
| 局域网直连 + 4G/5G 一键外网 HTTPS 穿透 | ✅ **内置 Cloudflare Tunnel** | ✅ | ✅ | ❌ 需自配穿透 |
| 实时 5 小时 / 7 天 Codex 额度监控 | ✅ | ✅ | ❌ | ❌ |
| 开源免费 / 本机运行网关 | ✅ **MIT 开源** | ❌ 闭源 | ❌ | ✅ |

### 更多实用细节
- 📷 **App 内置摄像头扫码配对**：打开 MultiCodex 安卓 App 点「扫一扫」，扫一下电脑配对页二维码即自动填入地址与 Token，免去手敲网址。
- 📁 **手机浏览电脑文件夹新建会话**：不用死记 Windows 路径，直接在手机上点选电脑目录开新项目。
- 📎 **手机任意文件 / 图片直传电脑 Codex**：支持直接从手机多选上传 **PDF / Word / Excel / ZIP / 日志 / 代码 / 手机截图**（单文件最高 60MB，二进制流式直传），自动落盘到本机并交给电脑上的 Codex 读取分析。
- 🎨 **三套主题随心切换（浅色白底 / 经典深色 / 纯黑 OLED）**：顶部一键黑白切换，Android 端联动原生状态栏与导航栏配色，配合增量局部流式渲染与 GPU 硬件加速，长会话滑动依然丝滑流畅。
- 🔒 **安全边界清晰**：配对控制台（`/pair`）严格限定仅本机 `localhost` 访问（外网穿透访问自动拦截 `403`）；所有 API 与 WebSocket 均需高强度 Bearer Token 或 10 分钟一次性 6 位配对码鉴权，支持随时一键重置踢出旧设备。
- 🔀 **无缝兼容正在运行的 Codex 桌面端**：如果电脑开着 Codex 桌面端锁住了某个会话，手机端会自动识别并弹出 **「⑂ 分支继续并立即发送」**，保留 100% 历史上下文无缝续聊。

---

## 🏗️ 工作原理

```text
📱 手机端 (MultiCodex Android APK / 浏览器 PWA)
   │  局域网 Wi-Fi/热点直连  或  Cloudflare Tunnel (HTTPS/WSS) / Tailscale
   ▼
🖥️ 你的电脑 (MultiCodex 本地 Node.js 网关 :8787)
   │  Bearer Token / 6位配对码鉴权 · /pair 仅限本机 localhost
   ▼  stdio JSON-RPC 2.0
🤖 本机 Codex Desktop / CLI (codex app-server --stdio)
   └── 直接复用本机 ~/.codex 登录态、项目目录、MCP、Skills、本地终端与 Git
```

> 电脑端网关使用本地 Codex 登录状态。模型请求仍由 Codex 发送给配置的服务商，外网连接经过所选隧道服务。请仅在可信网络上使用局域网 HTTP，妥善保管配对链接和二维码。

---

## ⚡ 30 秒极速上手

### 第一步：电脑端启动（Windows）

**前置要求**：电脑已安装 **Node.js 20+** 且已登录 **Codex Desktop** 或 **Codex CLI**。

```bash
git clone https://github.com/zzhen4923-cpu/multicodex.git
cd multicodex
npm install
npm run build
```

然后按场景直接双击启动：
- 🏠 **同 Wi-Fi / 热点局域网使用**：
  1. 首次运行双击 `allow-firewall.bat` 一键放行 Windows 防火墙 `8787` 端口；
  2. 双击 `start-lan.bat`，电脑会自动打开配对控制台 `http://127.0.0.1:8787/pair`。
- 🌍 **出门 4G/5G 外网远程使用**：
  - 双击 `start-remote.bat`（或在配对页点击 **「一键开启外网穿透」**），首次会自动下载官方 `cloudflared` 并生成免费 HTTPS 外网二维码，无需公网 IP。

---

### 第二步：手机端连接（两种方式任选）

#### 方式 1：安卓独立 App（推荐，体验最像原生客户端）
1. 前往 [**GitHub Releases**](https://github.com/zzhen4923-cpu/multicodex/releases/latest) 下载 `MultiCodex.apk` 并安装到安卓手机；
2. 打开 **MultiCodex** → 点击 **「📷 扫一扫电脑二维码」** → 扫电脑配对页上的局域网或外网二维码即可直接开始操控！

#### 方式 2：iPhone / 安卓免安装浏览器 PWA
1. 直接用手机浏览器扫描电脑配对页的二维码打开；
2. 点击「**添加到主屏幕**」（iPhone Safari / Android Chrome），即可像独立 App 一样全屏运行。

---

## 🛠️ 自己从源码编译安卓 APK

如果你想修改前端界面并重新打出自己的 APK：

```bash
# 确保已安装 JDK 17+ 与 Android SDK 34
build-apk.bat
# 编译产物自动输出到 releases/MultiCodex.apk
```

---

## ❓ 常见问题

<details>
<summary><strong>1. 同 Wi-Fi 或连手机热点时，扫局域网二维码一直转圈超时？</strong></summary>

Windows 常把手机热点或新 Wi-Fi 归类为「公用网络」，防火墙默认拦截 `8787` 入站端口。双击运行根目录下的 `allow-firewall.bat`（同意管理员权限）即可一键放行；或直接使用「外网穿透」二维码（纯出站连接，不受防火墙限制）。
</details>

<details>
<summary><strong>2. 手机续写电脑桌面端已有会话时，提示「被电脑 Codex 桌面端占用」？</strong></summary>

Codex 桌面端运行期间会给已打开的会话加写入锁。直接点击手机界面弹出的 **「⑂ 分支继续并立即发送」** 即可保留全部上下文无缝继续；如果想直接写入原会话，在电脑上关闭 Codex 桌面端即可。
</details>

<details>
<summary><strong>3. 出门用国内 4G/5G 时，Cloudflare 免费外网域名偶尔连不上怎么办？</strong></summary>

国内部分移动网络对 `trycloudflare.com` 会有间歇性干扰。推荐两种更稳的替代方案：
- **Tailscale（最简单免费）**：电脑和手机各装一个 Tailscale 登录同一账号，MultiCodex 配对页会自动识别出 Tailscale IP 并生成直连地址；
- **固定域名 Named Tunnel**：如果你有自己的 Cloudflare 域名，运行 `node dist/index.js --tunnel-token <你的TunnelToken> --open` 即可使用永久固定域名。
</details>

<details>
<summary><strong>4. 电脑盖上盖子/休眠后会断连吗？</strong></summary>

会的，因为所有代码和 Codex 引擎都运行在你本地电脑上。出门前建议在 Windows 电源设置里把「接通电源时进入睡眠」设为 **从不**。
</details>

---

## 🤝 欢迎 Star & 交流共建

如果 **MultiCodex** 帮你在通勤、出差或躺平的时候顺畅用上了电脑里的 Codex，欢迎点一颗免费的 **⭐ Star** 支持一下！也欢迎提 Issue 或 PR 一起完善（后续计划支持：飞书/Bark 锁屏推送、多机切换、端到端加密自建中继等）。

### 💬 交流群 & 反馈联系
* **作者微信号**：`weizc19491001`（添加时备注 `MultiCodex`，欢迎交流使用体验、提需求或进交流群，软件内也支持一键复制）

<div align="center">
  <b>Made with ❤️ for Vibe Coding Everywhere</b>
</div>
