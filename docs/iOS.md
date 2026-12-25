# MultiCodex 苹果端安装指南

## iPhone 或 iPad 直接使用

1. 电脑按 [项目说明](../README.md) 启动网关，在电脑浏览器打开 [配对控制台](http://127.0.0.1:8787/pair)。保持电脑联网和唤醒。
2. 手机和电脑连接同一个可信 Wi-Fi 或热点，使用系统相机扫描「局域网扫码直连」二维码。远程使用时，扫描电脑端已启用的 HTTPS 外网二维码。
3. 在 Safari 里打开链接，确认显示自己的电脑会话。轻点「分享」→「添加到主屏幕」，如有「作为网页 App 打开」开关，请开启后添加。
4. 从主屏幕打开。如需再次配对，请在电脑配对页刷新 6 位配对码，填入手机页面。电脑地址改变时，请重新扫码。

二维码包含连接凭据，请勿截图分享。局域网 HTTP 适用于受信任的网络，部分浏览器功能要求 HTTPS。iOS 可能暂停后台网页，回到前台时应用会尝试重新同步。

## 原生 iOS 工程

原生客户端需要 Apple 签名。未签名 IPA 供开发者使用，不能在 Safari 里直接点击安装。无需开发环境时可按上面的主屏幕方式使用。

在安装了 Xcode、CocoaPods 和 Node.js 22 的 Mac 上，于项目根目录运行

```sh
npm ci
npm run build
npx cap sync ios
npx cap open ios
```

在 Xcode 中选择 App target，进入 Signing & Capabilities，选择自己的开发团队和可用的 Bundle Identifier。连接自己的 iPhone 或 iPad，选择对应设备并运行。首次扫码时允许访问相机，连接本地电脑时允许访问局域网。

参见 [Apple 主屏幕网页 App 指南](https://support.apple.com/zh-cn/guide/iphone/iphea86e5236/ios) 和 [Apple App 签名说明](https://developer.apple.com/support/code-signing/)。
