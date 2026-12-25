import { ChildProcessWithoutNullStreams, spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import https from "node:https";
import path from "node:path";
import { BIN_DIR, ensureDirs } from "./config.js";

export type TunnelState = "idle" | "installing" | "starting" | "ready" | "error";

export interface TunnelStatus {
  state: TunnelState;
  url: string | null;
  error: string | null;
  installed: boolean;
  binPath: string | null;
}

const CLOUDFLARED_WIN_URL =
  "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe";

export function findCloudflared(): string | null {
  const localExe = path.join(BIN_DIR, process.platform === "win32" ? "cloudflared.exe" : "cloudflared");
  if (fs.existsSync(localExe)) {
    return localExe;
  }

  const probe = spawnSync(process.platform === "win32" ? "where.exe" : "which", ["cloudflared"], {
    encoding: "utf8",
    windowsHide: true,
  });
  if (probe.status === 0 && probe.stdout) {
    const first = probe.stdout.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
    if (first && fs.existsSync(first)) return first;
  }

  return null;
}

function downloadFile(url: string, dest: string, maxRedirects = 6): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = https.get(
      url,
      { headers: { "User-Agent": "MultiCodex/0.1.0" } },
      (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          if (maxRedirects <= 0) {
            reject(new Error("Too many redirects while downloading cloudflared"));
            return;
          }
          res.resume();
          downloadFile(res.headers.location, dest, maxRedirects - 1).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          reject(new Error(`Download failed with HTTP ${res.statusCode}`));
          return;
        }
        const tmp = `${dest}.download`;
        const file = fs.createWriteStream(tmp);
        res.pipe(file);
        file.on("finish", () => {
          file.close(() => {
            fs.renameSync(tmp, dest);
            resolve();
          });
        });
        file.on("error", (err) => {
          try {
            fs.unlinkSync(tmp);
          } catch {
            // ignore
          }
          reject(err);
        });
      },
    );
    req.on("error", reject);
  });
}

export async function installCloudflared(): Promise<string> {
  ensureDirs();
  if (process.platform !== "win32") {
    throw new Error("Automatic cloudflared download is configured for Windows. Please install cloudflared via your package manager.");
  }
  const dest = path.join(BIN_DIR, "cloudflared.exe");
  await downloadFile(CLOUDFLARED_WIN_URL, dest);
  return dest;
}

export class TunnelManager extends EventEmitter {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private status: TunnelStatus;

  constructor() {
    super();
    const binPath = findCloudflared();
    this.status = {
      state: "idle",
      url: null,
      error: null,
      installed: Boolean(binPath),
      binPath,
    };
  }

  getStatus(): TunnelStatus {
    if (!this.status.binPath) {
      const found = findCloudflared();
      if (found) {
        this.status.binPath = found;
        this.status.installed = true;
      }
    }
    return { ...this.status };
  }

  private setStatus(partial: Partial<TunnelStatus>): void {
    this.status = { ...this.status, ...partial };
    this.emit("status", this.getStatus());
  }

  async ensureInstalled(): Promise<string> {
    const existing = findCloudflared();
    if (existing) {
      this.setStatus({ installed: true, binPath: existing });
      return existing;
    }
    this.setStatus({ state: "installing", error: null });
    try {
      const bin = await installCloudflared();
      this.setStatus({ state: "idle", installed: true, binPath: bin, error: null });
      return bin;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatus({ state: "error", error: `下载 cloudflared 失败: ${msg}` });
      throw err;
    }
  }

  async start(port: number, opts?: { tunnelToken?: string; autoInstall?: boolean }): Promise<string | null> {
    this.stop();

    let bin = findCloudflared();
    if (!bin) {
      if (opts?.autoInstall) {
        bin = await this.ensureInstalled();
      } else {
        this.setStatus({
          state: "error",
          installed: false,
          binPath: null,
          error: "未找到 cloudflared，请点击安装或运行 npm run install-tunnel",
        });
        return null;
      }
    }

    this.setStatus({ state: "starting", url: null, error: null, installed: true, binPath: bin });

    const args = opts?.tunnelToken
      ? ["tunnel", "--no-autoupdate", "--protocol", "http2", "run", "--token", opts.tunnelToken]
      : ["tunnel", "--no-autoupdate", "--protocol", "http2", "--url", `http://127.0.0.1:${port}`];

    return new Promise((resolve) => {
      const proc = spawn(bin!, args, {
        stdio: ["pipe", "pipe", "pipe"],
        windowsHide: true,
      });
      this.proc = proc;

      let settled = false;
      let discoveredUrl: string | null = opts?.tunnelToken ? "(Named Cloudflare Tunnel)" : null;
      let registered = false;

      const finish = (url: string | null) => {
        if (!settled) {
          settled = true;
          resolve(url);
        }
      };

      const checkReady = () => {
        if (discoveredUrl && registered) {
          this.setStatus({ state: "ready", url: discoveredUrl, error: null });
          finish(discoveredUrl);
        }
      };

      const urlRegex = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
      const onOutput = (chunk: Buffer) => {
        const text = chunk.toString("utf8");
        const match = text.match(urlRegex);
        if (match && !discoveredUrl) {
          discoveredUrl = match[0];
          checkReady();
        }
        if (/Registered tunnel connection/i.test(text)) {
          registered = true;
          checkReady();
        }
      };

      proc.stdout.on("data", onOutput);
      proc.stderr.on("data", onOutput);

      proc.on("error", (err) => {
        this.setStatus({ state: "error", error: err.message, url: null });
        finish(null);
      });

      proc.on("exit", (code) => {
        if (this.proc === proc) {
          this.proc = null;
        }
        if (this.status.state !== "idle") {
          this.setStatus({
            state: "error",
            url: null,
            error: `cloudflared 退出 (code=${code})`,
          });
        }
        finish(null);
      });

      setTimeout(() => {
        if (!settled) {
          finish(this.status.url);
        }
      }, 20_000);
    });
  }

  stop(): void {
    if (this.proc) {
      const p = this.proc;
      this.proc = null;
      this.setStatus({ state: "idle", url: null, error: null });
      try {
        p.kill();
      } catch {
        // ignore
      }
    } else {
      this.setStatus({ state: "idle", url: null, error: null });
    }
  }
}
