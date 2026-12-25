import { exec } from "node:child_process";
import qrcodeTerminal from "qrcode-terminal";
import { CodexAppServerClient } from "./codex-client.js";
import { discoverCodexBinary, loadConfig } from "./config.js";
import { detectNetwork } from "./network.js";
import { createMultiCodexServer } from "./server.js";
import { TunnelManager } from "./tunnel.js";

function parseArgs(argv: string[]) {
  const args = {
    port: undefined as number | undefined,
    tunnel: false,
    tunnelToken: undefined as string | undefined,
    rotateToken: false,
    openPair: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--port" && argv[i + 1]) {
      args.port = Number(argv[++i]);
    } else if (a === "--tunnel") {
      args.tunnel = true;
    } else if (a === "--tunnel-token" && argv[i + 1]) {
      args.tunnel = true;
      args.tunnelToken = argv[++i];
    } else if (a === "--rotate-token") {
      args.rotateToken = true;
    } else if (a === "--open") {
      args.openPair = true;
    }
  }
  return args;
}

function openBrowser(url: string): void {
  if (process.platform === "win32") {
    exec(`start "" "${url}"`);
  } else if (process.platform === "darwin") {
    exec(`open "${url}"`);
  } else {
    exec(`xdg-open "${url}"`);
  }
}

async function main() {
  const cli = parseArgs(process.argv.slice(2));
  const config = loadConfig({ port: cli.port, rotateToken: cli.rotateToken });
  const discovered = discoverCodexBinary(config.codexBin);

  console.log("");
  console.log("====================================================");
  console.log("  MultiCodex — Codex Desktop Mobile Companion");
  console.log("====================================================");
  console.log(`[*] Codex 二进制: ${discovered.binPath} (${discovered.source})`);

  const codex = new CodexAppServerClient(discovered);
  const tunnel = new TunnelManager();
  const server = createMultiCodexServer(config, codex, tunnel);

  codex.on("status", (st: { state: string; error?: string }) => {
    if (st.state === "ready") {
      console.log("[+] Codex app-server 已就绪，已复用本机登录态和会话记录");
    } else if (st.state === "error") {
      console.error(`[!] Codex app-server 错误: ${st.error}`);
    }
  });

  await Promise.all([codex.start(), server.start()]);

  const net = detectNetwork();
  const localPairPage = `http://127.0.0.1:${config.port}/pair`;
  const lanUrl = net.primaryLanIp ? `http://${net.primaryLanIp}:${config.port}` : null;
  const lanPairUrl = lanUrl ? `${lanUrl}/#token=${encodeURIComponent(config.token)}` : null;

  console.log("");
  console.log(`[+] 网关已启动: http://127.0.0.1:${config.port}`);
  console.log(`[+] 电脑配对控制页 (推荐浏览器打开): ${localPairPage}`);
  if (lanUrl) {
    console.log(`[+] 局域网地址 (同 Wi-Fi): ${lanUrl}`);
  }
  if (net.tailscaleIps.length > 0) {
    console.log(`[+] Tailscale 地址: http://${net.tailscaleIps[0].ip}:${config.port}`);
  }

  if (lanPairUrl && !cli.tunnel) {
    console.log("");
    console.log("[QR] 手机连同一 Wi-Fi 扫码直连 (免登录 ChatGPT):");
    qrcodeTerminal.generate(lanPairUrl, { small: true });
  }

  if (cli.tunnel) {
    console.log("");
    console.log("[*] 正在启动 Cloudflare Tunnel 外网穿透 (支持 4G/5G 远程控制)...");
    const publicUrl = await tunnel.start(config.port, {
      tunnelToken: cli.tunnelToken,
      autoInstall: true,
    });
    if (publicUrl && publicUrl.startsWith("https://")) {
      const publicPairUrl = `${publicUrl}/#token=${encodeURIComponent(config.token)}`;
      console.log(`[+] 外网 HTTPS 地址: ${publicUrl}`);
      console.log("[QR] 手机 4G/5G 任意网络扫码直连:");
      qrcodeTerminal.generate(publicPairUrl, { small: true });
    } else {
      const st = tunnel.getStatus();
      console.error(`[!] 外网穿透未就绪: ${st.error || "请检查网络或在配对页重试"}`);
    }
  } else {
    console.log("");
    console.log("[i] 提示: 需要出门 4G/5G 访问，可打开上方配对页一键开启 Cloudflare Tunnel，或运行 npm run start:tunnel");
  }

  if (cli.openPair) {
    openBrowser(localPairPage);
  }

  const shutdown = () => {
    console.log("\n[*] 正在关闭 MultiCodex...");
    tunnel.stop();
    server.stop();
    codex.stop();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("[!] 启动失败:", err);
  process.exit(1);
});
