import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN_DIR = path.resolve(__dirname, "..", "bin");
const DEST = path.join(BIN_DIR, "cloudflared.exe");
const URL = "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe";

fs.mkdirSync(BIN_DIR, { recursive: true });

function download(url, dest, redirects = 6) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { "User-Agent": "MultiCodex/0.1.0" } }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        if (redirects <= 0) return reject(new Error("Too many redirects"));
        res.resume();
        return download(res.headers.location, dest, redirects - 1).then(resolve, reject);
      }
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode}`));
      }
      const total = Number(res.headers["content-length"] || 0);
      let loaded = 0;
      const tmp = `${dest}.download`;
      const out = fs.createWriteStream(tmp);
      res.on("data", (c) => {
        loaded += c.length;
        if (total > 0) {
          const pct = Math.floor((loaded / total) * 100);
          process.stdout.write(`\r下载 cloudflared.exe ... ${pct}% (${(loaded / 1048576).toFixed(1)} MB)`);
        }
      });
      res.pipe(out);
      out.on("finish", () => {
        out.close(() => {
          fs.renameSync(tmp, dest);
          console.log("\n[+] 下载完成:", dest);
          resolve();
        });
      });
      out.on("error", reject);
    }).on("error", reject);
  });
}

console.log("[*] 正在下载 Cloudflare Tunnel 官方客户端 (cloudflared)...");
download(URL, DEST).catch((err) => {
  console.error("\n[!] 下载失败:", err.message);
  process.exit(1);
});
