import crypto from "node:crypto";
import fs from "node:fs";
import http, { IncomingMessage, ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import QRCode from "qrcode";
import { WebSocket, WebSocketServer } from "ws";
import { CodexAppServerClient } from "./codex-client.js";
import {
  GatewayConfig,
  PROJECT_ROOT,
  PairingCodeManager,
  UPLOADS_DIR,
  generateToken,
  saveConfig,
} from "./config.js";
import { checkWindowsFirewall, detectNetwork } from "./network.js";
import { TunnelManager } from "./tunnel.js";

const PUBLIC_DIR = path.join(PROJECT_ROOT, "public");

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".webmanifest": "application/manifest+json; charset=utf-8",
};

function sendJson(res: ServerResponse, status: number, data: unknown, cors = true): void {
  const body = JSON.stringify(data);
  const headers: Record<string, string> = {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  };
  if (cors) {
    headers["Access-Control-Allow-Origin"] = "*";
    headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Authorization, Content-Type, X-Filename";
  }
  res.writeHead(status, headers);
  res.end(body);
}

function readRawBody(req: IncomingMessage, maxBytes = 60 * 1024 * 1024): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error("文件过大（单文件上限 60MB）"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sanitizeUploadFilename(rawName: string): string {
  const base = path.basename(String(rawName || "file")).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim();
  if (!base || base === "." || base === "..") return "file";
  const ext = path.extname(base).slice(0, 16);
  const stem = path.basename(base, ext).slice(0, 60) || "file";
  return `${stem}${ext}`;
}

function readJsonBody<T = Record<string, unknown>>(req: IncomingMessage, maxBytes = 20 * 1024 * 1024): Promise<T> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error("Request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({} as T);
        return;
      }
      try {
        resolve(JSON.parse(raw) as T);
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });
    req.on("error", reject);
  });
}

function safeTokenEqual(provided: string, expected: string): boolean {
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isDirectLoopback(req: IncomingMessage): boolean {
  // Reject any proxied/tunneled request (e.g. Cloudflare Tunnel adds CF-Connecting-IP / X-Forwarded-For)
  if (
    req.headers["cf-connecting-ip"] ||
    req.headers["x-forwarded-for"] ||
    req.headers["x-forwarded-host"] ||
    req.headers["x-real-ip"]
  ) {
    return false;
  }
  const addr = req.socket.remoteAddress || "";
  return addr === "127.0.0.1" || addr === "::1" || addr === "::ffff:127.0.0.1";
}

function extractBearer(req: IncomingMessage, url: URL): string | null {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith("Bearer ")) {
    return auth.slice(7).trim();
  }
  const queryToken = url.searchParams.get("token");
  return queryToken ? queryToken.trim() : null;
}

export interface MultiCodexServer {
  httpServer: http.Server;
  start(): Promise<void>;
  stop(): void;
  getPairingSnapshot(): Promise<Record<string, unknown>>;
}

export function createMultiCodexServer(
  config: GatewayConfig,
  codex: CodexAppServerClient,
  tunnel: TunnelManager,
): MultiCodexServer {
  const pairingCodes = new PairingCodeManager();
  const loadedThreadIds = new Set<string>();
  const authedSockets = new Set<WebSocket>();
  const pairAttempts = new Map<string, { count: number; resetAt: number }>();
  let cachedFirewall: { value: ReturnType<typeof checkWindowsFirewall>; checkedAt: number } | null = null;

  function getFirewallHint() {
    const now = Date.now();
    if (!cachedFirewall || now - cachedFirewall.checkedAt > 15_000) {
      cachedFirewall = { value: checkWindowsFirewall(config.port), checkedAt: now };
    }
    return cachedFirewall.value;
  }

  // Reset loadedThreadIds whenever Codex app-server restarts
  codex.on("status", (ev: { state: string }) => {
    if (ev.state === "exited" || ev.state === "starting") {
      loadedThreadIds.clear();
    }
    broadcast({ type: "codex/status", payload: ev });
  });

  codex.on("notification", (ev: { method: string; params: Record<string, unknown> }) => {
    broadcast({ type: "codex/notification", method: ev.method, params: ev.params });
  });

  codex.on("serverRequest", (reqObj) => {
    broadcast({ type: "codex/approvalRequest", payload: reqObj });
  });

  codex.on("approvalResolved", (ev) => {
    broadcast({ type: "codex/approvalResolved", payload: ev });
  });

  tunnel.on("status", (st) => {
    broadcast({ type: "tunnel/status", payload: st });
  });

  function broadcast(message: unknown): void {
    const raw = JSON.stringify(message);
    for (const ws of authedSockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(raw);
      }
    }
  }

  function buildPairUrl(baseUrl: string): string {
    return `${baseUrl.replace(/\/$/, "")}/#token=${encodeURIComponent(config.token)}`;
  }

  async function getPairingSnapshot(): Promise<Record<string, unknown>> {
    const net = detectNetwork();
    const tunnelStatus = tunnel.getStatus();
    const pairCode = pairingCodes.getOrCreate();

    const lanUrl = net.primaryLanIp ? `http://${net.primaryLanIp}:${config.port}` : null;
    const lanPairUrl = lanUrl ? buildPairUrl(lanUrl) : null;
    const tailscaleUrl =
      net.tailscaleIps.length > 0 ? `http://${net.tailscaleIps[0].ip}:${config.port}` : null;
    const tailscalePairUrl = tailscaleUrl ? buildPairUrl(tailscaleUrl) : null;
    const tunnelUrl =
      tunnelStatus.url && tunnelStatus.url.startsWith("https://") ? tunnelStatus.url : null;
    const tunnelPairUrl = tunnelUrl ? buildPairUrl(tunnelUrl) : null;

    const [lanQr, tailscaleQr, tunnelQr] = await Promise.all([
      lanPairUrl ? QRCode.toDataURL(lanPairUrl, { margin: 1, width: 260 }) : Promise.resolve(null),
      tailscalePairUrl
        ? QRCode.toDataURL(tailscalePairUrl, { margin: 1, width: 260 })
        : Promise.resolve(null),
      tunnelPairUrl
        ? QRCode.toDataURL(tunnelPairUrl, { margin: 1, width: 260 })
        : Promise.resolve(null),
    ]);

    return {
      port: config.port,
      localUrl: `http://127.0.0.1:${config.port}`,
      localPairUrl: buildPairUrl(`http://127.0.0.1:${config.port}`),
      token: config.token,
      pairingCode: pairCode.code,
      pairingCodeExpiresAt: pairCode.expiresAt,
      connectedClients: authedSockets.size,
      codexReady: codex.isReady,
      codexBin: codex.binInfo,
      network: net,
      firewall: getFirewallHint(),
      lanUrl,
      lanPairUrl,
      lanQr,
      tailscaleUrl,
      tailscalePairUrl,
      tailscaleQr,
      tunnel: tunnelStatus,
      tunnelUrl,
      tunnelPairUrl,
      tunnelQr,
      apkAvailable: fs.existsSync(path.join(PROJECT_ROOT, "releases", "MultiCodex.apk")),
    };
  }

  async function ensureThreadLoaded(threadId: string, overrides?: Record<string, unknown>): Promise<void> {
    if (loadedThreadIds.has(threadId)) return;
    await codex.request("thread/resume", {
      threadId,
      excludeTurns: true,
      ...(overrides || {}),
    });
    loadedThreadIds.add(threadId);
  }

  function listDirectories(targetPath?: string): { current: string; parent: string | null; dirs: Array<{ name: string; path: string }>; shortcuts: Array<{ name: string; path: string }> } {
    const home = os.homedir();
    const shortcuts = [
      { name: "用户目录", path: home },
      { name: "Codex 文档", path: path.join(home, "Documents", "Codex") },
      { name: "桌面", path: path.join(home, "Desktop") },
      { name: "文档", path: path.join(home, "Documents") },
    ].filter((s) => fs.existsSync(s.path));

    const resolved = targetPath && targetPath.trim() ? path.resolve(targetPath.trim()) : home;
    if (!fs.existsSync(resolved)) {
      return { current: resolved, parent: path.dirname(resolved), dirs: [], shortcuts };
    }

    const dirs: Array<{ name: string; path: string }> = [];
    try {
      for (const entry of fs.readdirSync(resolved, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith(".") && entry.name !== ".gemini") continue;
        dirs.push({ name: entry.name, path: path.join(resolved, entry.name) });
      }
      dirs.sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      // permission denied
    }

    const parent = path.dirname(resolved);
    return {
      current: resolved,
      parent: parent !== resolved ? parent : null,
      dirs: dirs.slice(0, 120),
      shortcuts,
    };
  }

  const httpServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || "/", `http://${req.headers.host || "127.0.0.1"}`);
      const pathname = url.pathname;
      const method = req.method || "GET";

      // CORS preflight for mobile Android APK / cross-origin clients
      if (method === "OPTIONS" && pathname.startsWith("/api/") && !pathname.startsWith("/api/desktop/")) {
        res.writeHead(204, {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
          "Access-Control-Allow-Headers": "Authorization, Content-Type, X-Filename",
          "Access-Control-Max-Age": "86400",
        });
        res.end();
        return;
      }

      // Health check (unauthenticated)
      if (pathname === "/api/health" && method === "GET") {
        sendJson(res, 200, {
          ok: true,
          codexReady: codex.isReady,
          version: "0.1.0",
        });
        return;
      }

      // Pairing code exchange (unauthenticated, rate-limited)
      if (pathname === "/api/pair/exchange" && method === "POST") {
        const ip =
          String(req.headers["cf-connecting-ip"] || req.headers["x-forwarded-for"] || req.socket.remoteAddress || "unknown");
        const now = Date.now();
        const rec = pairAttempts.get(ip);
        if (rec && rec.resetAt > now && rec.count >= 8) {
          sendJson(res, 429, { error: "尝试次数过多，请 5 分钟后再试" });
          return;
        }
        const body = await readJsonBody<{ code?: string }>(req, 4096);
        const code = String(body.code || "").trim();
        if (!pairingCodes.verify(code)) {
          pairAttempts.set(ip, {
            count: rec && rec.resetAt > now ? rec.count + 1 : 1,
            resetAt: rec && rec.resetAt > now ? rec.resetAt : now + 5 * 60 * 1000,
          });
          sendJson(res, 401, { error: "配对码错误或已过期" });
          return;
        }
        pairAttempts.delete(ip);
        sendJson(res, 200, { token: config.token });
        return;
      }

      // Desktop-only management endpoints (loopback only, never exposed through tunnel)
      if (pathname.startsWith("/api/desktop/")) {
        if (!isDirectLoopback(req)) {
          sendJson(res, 403, { error: "仅允许在本机 localhost 访问桌面管理接口" });
          return;
        }
        if (pathname === "/api/desktop/pairing" && method === "GET") {
          sendJson(res, 200, await getPairingSnapshot());
          return;
        }
        if (pathname === "/api/desktop/rotate-code" && method === "POST") {
          pairingCodes.rotate();
          sendJson(res, 200, await getPairingSnapshot());
          return;
        }
        if (pathname === "/api/desktop/rotate-token" && method === "POST") {
          config.token = generateToken();
          saveConfig(config);
          for (const ws of authedSockets) {
            ws.close(4001, "Token rotated");
          }
          authedSockets.clear();
          sendJson(res, 200, await getPairingSnapshot());
          return;
        }
        if (pathname === "/api/desktop/tunnel/start" && method === "POST") {
          const body = await readJsonBody<{ autoInstall?: boolean; tunnelToken?: string }>(req, 8192);
          await tunnel.start(config.port, {
            autoInstall: body.autoInstall ?? true,
            tunnelToken: body.tunnelToken,
          });
          sendJson(res, 200, await getPairingSnapshot());
          return;
        }
        if (pathname === "/api/desktop/tunnel/stop" && method === "POST") {
          tunnel.stop();
          sendJson(res, 200, await getPairingSnapshot());
          return;
        }
        sendJson(res, 404, { error: "Not found" });
        return;
      }

      // Authenticated API routes
      if (pathname.startsWith("/api/")) {
        const token = extractBearer(req, url);
        if (!token || !safeTokenEqual(token, config.token)) {
          sendJson(res, 401, { error: "Unauthorized" });
          return;
        }

        if (pathname === "/api/status" && method === "GET") {
          const [account, rateLimits, models] = await Promise.all([
            codex.request("account/read", { refreshToken: false }).catch(() => null),
            codex.request("account/rateLimits/read", {}).catch(() => null),
            codex.request("model/list", { limit: 30 }).catch(() => ({ data: [] })),
          ]);
          sendJson(res, 200, {
            ready: codex.isReady,
            serverInfo: codex.serverInfo,
            codexBin: codex.binInfo,
            account,
            rateLimits,
            models: (models as { data?: unknown[] })?.data || [],
            activeTurns: codex.getActiveTurns(),
            pendingApprovals: codex.getPendingApprovals(),
            tunnel: tunnel.getStatus(),
            network: detectNetwork(),
            defaults: {
              approvalPolicy: config.defaultApprovalPolicy,
              sandbox: config.defaultSandbox,
            },
          });
          return;
        }

        if (pathname === "/api/threads" && method === "GET") {
          const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") || 40)));
          const cursor = url.searchParams.get("cursor") || undefined;
          const searchTerm = url.searchParams.get("searchTerm") || undefined;
          const archivedParam = url.searchParams.get("archived");
          const archived = archivedParam === "true" ? true : false;

          const result = (await codex.request("thread/list", {
            limit,
            cursor: cursor || null,
            searchTerm: searchTerm || null,
            archived,
            sortKey: "updated_at",
            sortDirection: "desc",
          })) as { data?: Array<Record<string, unknown>>; nextCursor?: string | null };

          const threads = result.data || [];
          const workspaces = Array.from(
            new Set(threads.map((t) => String(t.cwd || "")).filter(Boolean)),
          );
          sendJson(res, 200, {
            data: threads,
            nextCursor: result.nextCursor || null,
            workspaces,
            activeTurns: codex.getActiveTurns(),
            pendingApprovals: codex.getPendingApprovals(),
          });
          return;
        }

        if (pathname === "/api/threads" && method === "POST") {
          const body = await readJsonBody<{
            cwd?: string;
            model?: string;
            approvalPolicy?: string;
            sandbox?: string;
          }>(req);

          const cwd = body.cwd && body.cwd.trim() ? body.cwd.trim() : os.homedir();
          const result = (await codex.request("thread/start", {
            cwd,
            model: body.model || null,
            approvalPolicy: body.approvalPolicy || config.defaultApprovalPolicy,
            sandbox: body.sandbox || config.defaultSandbox,
          })) as { thread?: { id?: string } };

          if (result.thread?.id) {
            loadedThreadIds.add(result.thread.id);
          }
          sendJson(res, 200, result);
          return;
        }

        // Thread-specific routes: /api/threads/:id/...
        const threadMatch = pathname.match(/^\/api\/threads\/([^/]+)(?:\/([^/]+))?$/);
        if (threadMatch) {
          const threadId = decodeURIComponent(threadMatch[1]);
          const action = threadMatch[2];

          if (!action && method === "GET") {
            const readRes = (await codex.request("thread/read", {
              threadId,
              includeTurns: true,
            })) as Record<string, unknown>;
            sendJson(res, 200, {
              ...readRes,
              activeTurn: codex.getActiveTurns()[threadId] || null,
              pendingApprovals: codex
                .getPendingApprovals()
                .filter((a) => String(a.params.threadId || "") === threadId),
            });
            return;
          }

          if (action === "resume" && method === "POST") {
            const body = await readJsonBody<{
              model?: string;
              approvalPolicy?: string;
              sandbox?: string;
            }>(req);
            const result = await codex.request("thread/resume", {
              threadId,
              model: body.model || null,
              approvalPolicy: body.approvalPolicy || null,
              sandbox: body.sandbox || null,
              excludeTurns: false,
            });
            loadedThreadIds.add(threadId);
            sendJson(res, 200, result);
            return;
          }

          if (action === "turn" && method === "POST") {
            const body = await readJsonBody<{
              text?: string;
              images?: string[];
              files?: Array<{ path: string; filename?: string; size?: number }>;
              model?: string;
              effort?: string;
              approvalPolicy?: string;
              cwd?: string;
              autoForkIfLocked?: boolean;
            }>(req);

            const input: Array<Record<string, unknown>> = [];
            if (Array.isArray(body.images)) {
              for (const imgPath of body.images) {
                if (typeof imgPath === "string" && fs.existsSync(imgPath)) {
                  input.push({ type: "localImage", path: imgPath });
                }
              }
            }

            const attachedFiles: Array<{ path: string; filename: string; size?: number }> = [];
            if (Array.isArray(body.files)) {
              for (const f of body.files) {
                if (f && typeof f.path === "string" && fs.existsSync(f.path)) {
                  attachedFiles.push({
                    path: f.path,
                    filename: f.filename || path.basename(f.path),
                    size: f.size,
                  });
                }
              }
            }

            let finalText = (body.text || "").trim();
            if (attachedFiles.length > 0) {
              const fileListBlock = attachedFiles
                .map((f) => `- ${f.filename} (本地路径: ${f.path})`)
                .join("\n");
              const prefix = `[用户从手机上传了以下文件到本机，可直接读取处理]\n${fileListBlock}`;
              finalText = finalText ? `${prefix}\n\n${finalText}` : `${prefix}\n\n请查看并分析我上传的文件。`;
            }

            if (finalText) {
              input.push({ type: "text", text: finalText, text_elements: [] });
            }
            if (input.length === 0) {
              sendJson(res, 400, { error: "请输入内容或上传文件/图片" });
              return;
            }

            let targetThreadId = threadId;
            let forkedThread: Record<string, unknown> | null = null;

            try {
              await ensureThreadLoaded(threadId, {
                approvalPolicy: body.approvalPolicy || config.defaultApprovalPolicy,
              });
            } catch (err) {
              const msg = err instanceof Error ? err.message : String(err);
              if (/already has an active writer/i.test(msg)) {
                if (!body.autoForkIfLocked) {
                  sendJson(res, 409, {
                    code: "THREAD_LOCKED_BY_DESKTOP",
                    error: "该会话正被电脑上的 Codex 桌面端占用，点击「分支继续」可保留全部上下文继续对话，或在电脑端关闭 Codex 桌面端后原会话续写。",
                  });
                  return;
                }
                const forkRes = (await codex.request("thread/fork", {
                  threadId,
                  model: body.model || null,
                  approvalPolicy: body.approvalPolicy || config.defaultApprovalPolicy,
                  excludeTurns: false,
                })) as { thread?: Record<string, unknown> & { id?: string } };
                if (!forkRes?.thread?.id) {
                  throw new Error("分支会话失败，请重试");
                }
                targetThreadId = forkRes.thread.id;
                forkedThread = forkRes.thread;
                loadedThreadIds.add(targetThreadId);
              } else {
                throw err;
              }
            }

            const turnRes = (await codex.request("turn/start", {
              threadId: targetThreadId,
              input,
              model: body.model || null,
              effort: body.effort || null,
              approvalPolicy: body.approvalPolicy || null,
              cwd: body.cwd || null,
            })) as Record<string, unknown>;

            sendJson(res, 200, {
              ...turnRes,
              threadId: targetThreadId,
              forked: Boolean(forkedThread),
              forkedFromThreadId: forkedThread ? threadId : undefined,
              forkedThread: forkedThread || undefined,
            });
            return;
          }

          if (action === "fork" && method === "POST") {
            const body = await readJsonBody<{
              model?: string;
              approvalPolicy?: string;
              sandbox?: string;
            }>(req);
            const forkRes = (await codex.request("thread/fork", {
              threadId,
              model: body.model || null,
              approvalPolicy: body.approvalPolicy || config.defaultApprovalPolicy,
              sandbox: body.sandbox || null,
              excludeTurns: false,
            })) as { thread?: { id?: string } };
            if (forkRes?.thread?.id) {
              loadedThreadIds.add(forkRes.thread.id);
            }
            sendJson(res, 200, forkRes);
            return;
          }

          if (action === "unsubscribe" && method === "POST") {
            if (loadedThreadIds.has(threadId)) {
              await codex.request("thread/unsubscribe", { threadId }).catch(() => {});
              loadedThreadIds.delete(threadId);
            }
            sendJson(res, 200, { ok: true });
            return;
          }

          if (action === "interrupt" && method === "POST") {
            const body = await readJsonBody<{ turnId?: string }>(req);
            const active = codex.getActiveTurns()[threadId];
            const turnId = body.turnId || active?.turnId;
            if (!turnId) {
              sendJson(res, 400, { error: "当前会话没有正在运行的任务" });
              return;
            }
            const resObj = await codex.request("turn/interrupt", { threadId, turnId });
            sendJson(res, 200, resObj);
            return;
          }

          if (action === "rename" && method === "POST") {
            const body = await readJsonBody<{ name?: string }>(req);
            if (!body.name?.trim()) {
              sendJson(res, 400, { error: "名称不能为空" });
              return;
            }
            const resObj = await codex.request("thread/name/set", {
              threadId,
              name: body.name.trim(),
            });
            sendJson(res, 200, resObj);
            return;
          }

          if (action === "archive" && method === "POST") {
            const resObj = await codex.request("thread/archive", { threadId });
            loadedThreadIds.delete(threadId);
            sendJson(res, 200, resObj);
            return;
          }
        }

        // Approvals response: POST /api/approvals/:id/respond
        const approvalMatch = pathname.match(/^\/api\/approvals\/([^/]+)\/respond$/);
        if (approvalMatch && method === "POST") {
          const requestId = decodeURIComponent(approvalMatch[1]);
          const body = await readJsonBody<{ result?: unknown }>(req);
          const ok = codex.respondToServerRequest(requestId, body.result);
          if (!ok) {
            sendJson(res, 404, { error: "该审批请求已失效或已被处理" });
            return;
          }
          sendJson(res, 200, { ok: true, requestId });
          return;
        }

        // Upload any file via raw binary stream (fast & memory-safe on mobile, up to 60MB)
        if (pathname === "/api/uploads/raw" && method === "POST") {
          const rawNameHeader = req.headers["x-filename"];
          const rawName =
            url.searchParams.get("filename") ||
            (typeof rawNameHeader === "string" ? decodeURIComponent(rawNameHeader) : "file");
          const mimeType = String(req.headers["content-type"] || "application/octet-stream").split(";")[0].trim();
          const buf = await readRawBody(req, 60 * 1024 * 1024);
          if (buf.length === 0) {
            sendJson(res, 400, { error: "上传的文件为空" });
            return;
          }
          const safeName = sanitizeUploadFilename(rawName);
          const storedName = `${Date.now()}-${safeName}`;
          const fullPath = path.join(UPLOADS_DIR, storedName);
          fs.writeFileSync(fullPath, buf);
          const isImage =
            mimeType.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp|heic|heif)$/i.test(safeName);
          sendJson(res, 200, {
            path: fullPath,
            filename: safeName,
            size: buf.length,
            mimeType,
            isImage,
          });
          return;
        }

        // Upload file or image via base64 JSON dataUrl (backward-compatible)
        if (pathname === "/api/uploads" && method === "POST") {
          const body = await readJsonBody<{ filename?: string; dataUrl?: string }>(req, 60 * 1024 * 1024);
          if (!body.dataUrl || !body.dataUrl.startsWith("data:")) {
            sendJson(res, 400, { error: "文件数据格式无效" });
            return;
          }
          const match = body.dataUrl.match(/^data:([^;]+);base64,(.+)$/);
          if (!match) {
            sendJson(res, 400, { error: "文件编码格式无效" });
            return;
          }
          const mimeType = match[1];
          const safeName = sanitizeUploadFilename(body.filename || "upload");
          const storedName = `${Date.now()}-${safeName}`;
          const fullPath = path.join(UPLOADS_DIR, storedName);
          const buf = Buffer.from(match[2], "base64");
          fs.writeFileSync(fullPath, buf);
          const isImage =
            mimeType.startsWith("image/") || /\.(png|jpe?g|webp|gif|bmp|heic|heif)$/i.test(safeName);
          sendJson(res, 200, {
            path: fullPath,
            filename: safeName,
            size: buf.length,
            mimeType,
            isImage,
          });
          return;
        }

        // Directory browser for creating new project threads from phone
        if (pathname === "/api/fs/dirs" && method === "GET") {
          const dirPath = url.searchParams.get("path") || undefined;
          sendJson(res, 200, listDirectories(dirPath));
          return;
        }

        sendJson(res, 404, { error: "API route not found" });
        return;
      }

      // Direct Android APK download (if built in releases/MultiCodex.apk)
      if (pathname === "/download/MultiCodex.apk" && method === "GET") {
        const apkPath = path.join(PROJECT_ROOT, "releases", "MultiCodex.apk");
        if (!fs.existsSync(apkPath)) {
          sendJson(res, 404, { error: "尚未编译 APK 文件" });
          return;
        }
        const stat = fs.statSync(apkPath);
        res.writeHead(200, {
          "Content-Type": "application/vnd.android.package-archive",
          "Content-Disposition": 'attachment; filename="MultiCodex.apk"',
          "Content-Length": String(stat.size),
          "Cache-Control": "no-store",
        });
        fs.createReadStream(apkPath).pipe(res);
        return;
      }

      // Desktop pairing page (loopback only)
      if (pathname === "/pair" || pathname === "/pair/") {
        if (!isDirectLoopback(req)) {
          res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8" });
          res.end("配对控制页仅限在电脑本机 localhost 打开。请用手机访问主页面并扫码/输入配对码。");
          return;
        }
        const pairFile = path.join(PUBLIC_DIR, "pair.html");
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        fs.createReadStream(pairFile).pipe(res);
        return;
      }

      // Static PWA assets
      let relPath = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
      const fullStatic = path.resolve(PUBLIC_DIR, relPath);
      if (!fullStatic.startsWith(PUBLIC_DIR) || !fs.existsSync(fullStatic) || fs.statSync(fullStatic).isDirectory()) {
        // SPA fallback to index.html
        const fallback = path.join(PUBLIC_DIR, "index.html");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache" });
        fs.createReadStream(fallback).pipe(res);
        return;
      }

      const ext = path.extname(fullStatic).toLowerCase();
      res.writeHead(200, {
        "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
        "Cache-Control": ext === ".html" || ext === ".js" || ext === ".css" ? "no-cache" : "public, max-age=3600",
      });
      fs.createReadStream(fullStatic).pipe(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      sendJson(res, 500, { error: msg });
    }
  });

  // WebSocket server for real-time streaming & approvals
  const wss = new WebSocketServer({ server: httpServer, path: "/ws" });

  wss.on("connection", (ws, req) => {
    const url = new URL(req.url || "/ws", `http://${req.headers.host || "127.0.0.1"}`);
    const queryToken = url.searchParams.get("token");
    let authed = false;

    const onAuthenticated = () => {
      authed = true;
      authedSockets.add(ws);
      ws.send(
        JSON.stringify({
          type: "hello",
          payload: {
            codexReady: codex.isReady,
            activeTurns: codex.getActiveTurns(),
            pendingApprovals: codex.getPendingApprovals(),
            tunnel: tunnel.getStatus(),
          },
        }),
      );
    };

    if (queryToken && safeTokenEqual(queryToken, config.token)) {
      onAuthenticated();
    }

    const authTimer = setTimeout(() => {
      if (!authed) {
        ws.close(4401, "Auth timeout");
      }
    }, 8000);

    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString("utf8")) as { type?: string; token?: string };
        if (msg.type === "auth" && typeof msg.token === "string") {
          if (safeTokenEqual(msg.token, config.token)) {
            clearTimeout(authTimer);
            if (!authed) onAuthenticated();
          } else {
            ws.close(4401, "Invalid token");
          }
          return;
        }
        if (!authed) {
          ws.close(4401, "Unauthenticated");
          return;
        }
        if (msg.type === "ping") {
          ws.send(JSON.stringify({ type: "pong", ts: Date.now() }));
        }
      } catch {
        // ignore malformed frames
      }
    });

    ws.on("close", () => {
      clearTimeout(authTimer);
      authedSockets.delete(ws);
    });
  });

  const heartbeat = setInterval(() => {
    for (const ws of authedSockets) {
      if (ws.readyState === WebSocket.OPEN) {
        ws.ping();
      }
    }
  }, 25_000);

  return {
    httpServer,
    getPairingSnapshot,
    async start(): Promise<void> {
      await new Promise<void>((resolve, reject) => {
        httpServer.once("error", reject);
        httpServer.listen(config.port, "0.0.0.0", () => resolve());
      });
    },
    stop(): void {
      clearInterval(heartbeat);
      for (const ws of authedSockets) {
        ws.close();
      }
      authedSockets.clear();
      wss.close();
      httpServer.close();
    },
  };
}
