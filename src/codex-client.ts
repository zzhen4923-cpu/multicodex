import { ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { DiscoveredCodex } from "./config.js";

export type RpcId = number | string;

export interface PendingServerRequest {
  requestId: string;
  rawId: RpcId;
  method: string;
  params: Record<string, unknown>;
  receivedAt: number;
}

export interface ActiveTurnState {
  threadId: string;
  turnId: string;
  startedAt: number;
}

interface PendingOutbound {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
  method: string;
}

export class CodexAppServerClient extends EventEmitter {
  private proc: ChildProcessWithoutNullStreams | null = null;
  private buffer = "";
  private nextId = 1;
  private outbound = new Map<number, PendingOutbound>();
  private serverRequests = new Map<string, PendingServerRequest>();
  private activeTurns = new Map<string, ActiveTurnState>();
  private started = false;
  private stopping = false;
  private ready = false;
  private readyPromise: Promise<void> | null = null;
  private initResult: Record<string, unknown> | null = null;
  private restartAttempts = 0;
  private restartTimer: NodeJS.Timeout | null = null;

  constructor(private readonly discovered: DiscoveredCodex) {
    super();
  }

  get isReady(): boolean {
    return this.ready;
  }

  get serverInfo(): Record<string, unknown> | null {
    return this.initResult;
  }

  get binInfo(): DiscoveredCodex {
    return this.discovered;
  }

  getPendingApprovals(): PendingServerRequest[] {
    return Array.from(this.serverRequests.values());
  }

  getActiveTurns(): Record<string, ActiveTurnState> {
    const out: Record<string, ActiveTurnState> = {};
    for (const [k, v] of this.activeTurns.entries()) {
      out[k] = v;
    }
    return out;
  }

  async start(): Promise<void> {
    if (this.started && this.readyPromise) {
      return this.readyPromise;
    }
    this.stopping = false;
    this.started = true;
    return this.spawnProcess();
  }

  stop(): void {
    this.stopping = true;
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    if (this.proc) {
      try {
        this.proc.kill();
      } catch {
        // ignore
      }
      this.proc = null;
    }
    this.ready = false;
  }

  private spawnProcess(): Promise<void> {
    this.ready = false;
    this.buffer = "";
    this.emit("status", { state: "starting", bin: this.discovered.binPath });

    const proc = spawn(this.discovered.binPath, ["app-server", "--stdio"], {
      stdio: ["pipe", "pipe", "pipe"],
      shell: this.discovered.useShell,
      windowsHide: true,
    });
    this.proc = proc;

    proc.stdout.setEncoding("utf8");
    proc.stderr.setEncoding("utf8");

    proc.stdout.on("data", (chunk: string) => {
      this.buffer += chunk;
      let idx: number;
      while ((idx = this.buffer.indexOf("\n")) >= 0) {
        const line = this.buffer.slice(0, idx).trim();
        this.buffer = this.buffer.slice(idx + 1);
        if (!line) continue;
        this.handleLine(line);
      }
    });

    proc.stderr.on("data", (chunk: string) => {
      const trimmed = chunk.trim();
      if (trimmed) {
        this.emit("stderr", trimmed);
      }
    });

    proc.on("error", (err) => {
      this.ready = false;
      this.emit("status", { state: "error", error: err.message });
    });

    proc.on("exit", (code, signal) => {
      this.ready = false;
      this.proc = null;
      for (const [, req] of this.outbound.entries()) {
        clearTimeout(req.timer);
        req.reject(new Error(`Codex app-server exited (code=${code}, signal=${signal})`));
      }
      this.outbound.clear();
      this.activeTurns.clear();
      this.serverRequests.clear();
      this.emit("status", { state: "exited", code, signal });

      if (!this.stopping) {
        this.restartAttempts += 1;
        const delayMs = Math.min(30_000, 1000 * Math.pow(2, Math.min(this.restartAttempts - 1, 4)));
        this.restartTimer = setTimeout(() => {
          this.spawnProcess().catch(() => {
            // handled via status event
          });
        }, delayMs);
      }
    });

    this.readyPromise = this.performInitialize();
    return this.readyPromise;
  }

  private async performInitialize(): Promise<void> {
    const result = (await this.sendRawRequest(
      "initialize",
      {
        clientInfo: { name: "multicodex", version: "0.1.0" },
        capabilities: { experimentalApi: true },
      },
      20_000,
    )) as Record<string, unknown>;

    this.initResult = result;
    this.writeJson({ jsonrpc: "2.0", method: "initialized" });
    this.ready = true;
    this.restartAttempts = 0;
    this.emit("status", { state: "ready", info: result });
  }

  private writeJson(payload: unknown): void {
    if (!this.proc || !this.proc.stdin.writable) {
      throw new Error("Codex app-server process is not running");
    }
    this.proc.stdin.write(JSON.stringify(payload) + "\n");
  }

  private sendRawRequest(method: string, params: unknown, timeoutMs = 60_000): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.outbound.delete(id);
        reject(new Error(`RPC timeout (${timeoutMs}ms) for method ${method}`));
      }, timeoutMs);

      this.outbound.set(id, { resolve, reject, timer, method });
      try {
        this.writeJson({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.outbound.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async request<T = unknown>(method: string, params: unknown = {}, timeoutMs = 60_000): Promise<T> {
    if (!this.ready && this.readyPromise) {
      await this.readyPromise;
    }
    return (await this.sendRawRequest(method, params, timeoutMs)) as T;
  }

  respondToServerRequest(requestId: string, result: unknown): boolean {
    const req = this.serverRequests.get(requestId);
    if (!req) return false;
    this.writeJson({ jsonrpc: "2.0", id: req.rawId, result });
    this.serverRequests.delete(requestId);
    this.emit("approvalResolved", { requestId, method: req.method });
    return true;
  }

  private handleLine(line: string): void {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, "id") && msg.id !== undefined && msg.id !== null;
    const hasMethod = typeof msg.method === "string";

    // 1. Response to our outbound request
    if (hasId && !hasMethod) {
      const numId = Number(msg.id);
      const pending = this.outbound.get(numId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.outbound.delete(numId);

      if (msg.error) {
        const errObj = msg.error as { message?: string; code?: number };
        pending.reject(new Error(errObj.message || `RPC error ${errObj.code ?? ""}`));
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. Server-initiated request (approvals, user input, dynamic tools)
    if (hasId && hasMethod) {
      const rawId = msg.id as RpcId;
      const requestId = String(rawId);
      const record: PendingServerRequest = {
        requestId,
        rawId,
        method: msg.method as string,
        params: (msg.params as Record<string, unknown>) || {},
        receivedAt: Date.now(),
      };
      this.serverRequests.set(requestId, record);
      this.emit("serverRequest", record);
      return;
    }

    // 3. Server notification
    if (hasMethod) {
      const method = msg.method as string;
      const params = (msg.params as Record<string, unknown>) || {};

      if (method === "turn/started") {
        const threadId = String(params.threadId || "");
        const turn = params.turn as { id?: string } | undefined;
        const turnId = String(turn?.id || params.turnId || "");
        if (threadId && turnId) {
          this.activeTurns.set(threadId, { threadId, turnId, startedAt: Date.now() });
        }
      } else if (method === "turn/completed") {
        const threadId = String(params.threadId || "");
        if (threadId) {
          this.activeTurns.delete(threadId);
        }
      } else if (method === "serverRequest/resolved") {
        const reqId = String(params.requestId ?? "");
        if (reqId && this.serverRequests.has(reqId)) {
          this.serverRequests.delete(reqId);
          this.emit("approvalResolved", { requestId: reqId });
        }
      }

      this.emit("notification", { method, params });
    }
  }
}
