import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const PROJECT_ROOT = path.resolve(__dirname, "..");
export const DATA_DIR = path.join(PROJECT_ROOT, "data");
export const UPLOADS_DIR = path.join(DATA_DIR, "uploads");
export const BIN_DIR = path.join(PROJECT_ROOT, "bin");
export const CONFIG_PATH = path.join(DATA_DIR, "config.json");

export interface GatewayConfig {
  port: number;
  token: string;
  codexBin?: string;
  defaultApprovalPolicy: "untrusted" | "on-failure" | "on-request" | "never";
  defaultSandbox: "read-only" | "workspace-write" | "danger-full-access";
}

export function ensureDirs(): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  fs.mkdirSync(BIN_DIR, { recursive: true });
}

export function generateToken(): string {
  return crypto.randomBytes(24).toString("base64url");
}

export function loadConfig(opts?: { port?: number; rotateToken?: boolean }): GatewayConfig {
  ensureDirs();
  let config: Partial<GatewayConfig> = {};
  if (fs.existsSync(CONFIG_PATH)) {
    try {
      config = JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as Partial<GatewayConfig>;
    } catch {
      config = {};
    }
  }

  const finalConfig: GatewayConfig = {
    port: opts?.port ?? config.port ?? Number(process.env.MULTICODEX_PORT || 8787),
    token: opts?.rotateToken || !config.token ? generateToken() : config.token,
    codexBin: process.env.CODEX_BIN || config.codexBin,
    defaultApprovalPolicy: config.defaultApprovalPolicy ?? "on-request",
    defaultSandbox: config.defaultSandbox ?? "workspace-write",
  };

  saveConfig(finalConfig);
  return finalConfig;
}

export function saveConfig(config: GatewayConfig): void {
  ensureDirs();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2), "utf8");
}

export interface DiscoveredCodex {
  binPath: string;
  source: "env" | "desktop" | "path";
  useShell: boolean;
}

export function discoverCodexBinary(overridePath?: string): DiscoveredCodex {
  if (overridePath && fs.existsSync(overridePath)) {
    return {
      binPath: overridePath,
      source: "env",
      useShell: /\.(cmd|bat|ps1)$/i.test(overridePath),
    };
  }

  // Prefer the exact binary bundled with Codex Desktop on Windows
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const desktopBinRoot = path.join(localAppData, "OpenAI", "Codex", "bin");
  if (fs.existsSync(desktopBinRoot)) {
    try {
      const candidates: Array<{ fullPath: string; mtimeMs: number }> = [];
      for (const entry of fs.readdirSync(desktopBinRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const exePath = path.join(desktopBinRoot, entry.name, "codex.exe");
        if (fs.existsSync(exePath)) {
          const stat = fs.statSync(exePath);
          candidates.push({ fullPath: exePath, mtimeMs: stat.mtimeMs });
        }
      }
      candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
      if (candidates.length > 0) {
        return {
          binPath: candidates[0].fullPath,
          source: "desktop",
          useShell: false,
        };
      }
    } catch {
      // ignore and fall through
    }
  }

  // Fallback: npm global codex.cmd on Windows or codex on PATH
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    const npmCmd = path.join(appData, "npm", "codex.cmd");
    if (fs.existsSync(npmCmd)) {
      return {
        binPath: npmCmd,
        source: "path",
        useShell: true,
      };
    }
  }

  return {
    binPath: "codex",
    source: "path",
    useShell: process.platform === "win32",
  };
}

export interface PairingCodeRecord {
  code: string;
  expiresAt: number;
}

export class PairingCodeManager {
  private current: PairingCodeRecord | null = null;
  private readonly ttlMs = 10 * 60 * 1000; // 10 minutes

  getOrCreate(): PairingCodeRecord {
    const now = Date.now();
    if (!this.current || this.current.expiresAt <= now + 30_000) {
      return this.rotate();
    }
    return this.current;
  }

  rotate(): PairingCodeRecord {
    const num = crypto.randomInt(100000, 1000000);
    this.current = {
      code: String(num),
      expiresAt: Date.now() + this.ttlMs,
    };
    return this.current;
  }

  verify(input: string): boolean {
    if (!this.current) return false;
    if (Date.now() > this.current.expiresAt) {
      this.current = null;
      return false;
    }
    const clean = input.replace(/\s|-/g, "");
    if (clean.length !== this.current.code.length) return false;
    const match = crypto.timingSafeEqual(Buffer.from(clean), Buffer.from(this.current.code));
    if (match) {
      // Rotate after successful pairing for security
      this.rotate();
    }
    return match;
  }
}
