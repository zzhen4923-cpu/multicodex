(() => {
  const TOKEN_KEY = "multicodex_token_v1";
  const SERVER_URL_KEY = "multicodex_server_url_v1";

  const isNativeApp = Boolean(
    window.Capacitor?.isNativePlatform?.() ||
      (window.location.hostname === "localhost" && !window.location.port),
  );

  const state = {
    serverUrl: null,
    token: null,
    ws: null,
    wsReconnectTimer: null,
    status: null,
    models: [],
    threads: [],
    workspaces: [],
    currentThreadId: null,
    currentThread: null,
    activeTurns: {},
    pendingApprovals: [],
    turnDiffs: {},
    attachments: [], // { path, filename, previewUrl }
    dirBrowserPath: "",
    isSending: false,
    openCards: new Set(),
    closedCards: new Set(),
    qrStream: null,
    qrRaf: null,
  };

  function normalizeServerUrl(raw) {
    let s = String(raw || "").trim();
    if (!s) return "";
    if (!/^https?:\/\//i.test(s)) {
      s = "http://" + s;
    }
    try {
      const u = new URL(s);
      return u.origin;
    } catch {
      return s.replace(/\/+$/, "");
    }
  }

  function getApiBase() {
    if (state.serverUrl) return state.serverUrl;
    if (!isNativeApp) return window.location.origin;
    return "";
  }

  function getWsUrl() {
    const base = getApiBase();
    if (!base) return "";
    const u = new URL(base);
    const proto = u.protocol === "https:" ? "wss:" : "ws:";
    return `${proto}//${u.host}/ws`;
  }

  const $ = (id) => document.getElementById(id);

  // Register Service Worker for browser PWA only (skip inside Capacitor native WebView)
  if (!isNativeApp && "serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }

  // Toast helper
  let toastTimer = null;
  function showToast(msg, duration = 2600) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), duration);
  }

  // Escape & Safe Markdown Renderer
  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function renderMarkdown(raw) {
    if (!raw) return "";
    const text = String(raw);
    const codeBlocks = [];

    // Extract fenced code blocks first
    let work = text.replace(/```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push({ lang: lang || "text", code });
      return `@@CODEBLOCK_${idx}@@`;
    });

    work = escapeHtml(work);

    // Inline code
    work = work.replace(/`([^`\n]+)`/g, '<code class="inline-code">$1</code>');
    // Bold & Italic
    work = work.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    work = work.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
    // Links
    work = work.replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
    );

    // Line-level blocks
    const lines = work.split(/\r?\n/);
    const out = [];
    let inUl = false;
    let inOl = false;

    const closeLists = () => {
      if (inUl) { out.push("</ul>"); inUl = false; }
      if (inOl) { out.push("</ol>"); inOl = false; }
    };

    for (const line of lines) {
      if (/^@@CODEBLOCK_\d+@@$/.test(line.trim())) {
        closeLists();
        out.push(line.trim());
        continue;
      }
      const h3 = line.match(/^###\s+(.+)$/);
      const h2 = line.match(/^##\s+(.+)$/);
      const h1 = line.match(/^#\s+(.+)$/);
      const bq = line.match(/^&gt;\s?(.*)$/);
      const ul = line.match(/^\s*[-*]\s+(.+)$/);
      const ol = line.match(/^\s*\d+\.\s+(.+)$/);

      if (h3) { closeLists(); out.push(`<h3>${h3[1]}</h3>`); }
      else if (h2) { closeLists(); out.push(`<h2>${h2[1]}</h2>`); }
      else if (h1) { closeLists(); out.push(`<h1>${h1[1]}</h1>`); }
      else if (bq) { closeLists(); out.push(`<blockquote>${bq[1]}</blockquote>`); }
      else if (ul) {
        if (inOl) { out.push("</ol>"); inOl = false; }
        if (!inUl) { out.push("<ul>"); inUl = true; }
        out.push(`<li>${ul[1]}</li>`);
      } else if (ol) {
        if (inUl) { out.push("</ul>"); inUl = false; }
        if (!inOl) { out.push("<ol>"); inOl = true; }
        out.push(`<li>${ol[1]}</li>`);
      } else if (!line.trim()) {
        closeLists();
      } else {
        closeLists();
        out.push(`<p>${line}</p>`);
      }
    }
    closeLists();

    let html = out.join("\n");
    codeBlocks.forEach((b, idx) => {
      const encoded = encodeURIComponent(b.code);
      const blockHtml = `<div class="code-block"><div class="code-head"><span>${escapeHtml(
        b.lang,
      )}</span><button class="copy-code-btn" data-code="${encoded}">复制</button></div><pre><code>${escapeHtml(
        b.code,
      )}</code></pre></div>`;
      html = html.replace(`@@CODEBLOCK_${idx}@@`, blockHtml);
    });

    return html;
  }

  function renderUnifiedDiff(diffText) {
    if (!diffText) return "";
    return String(diffText)
      .split(/\r?\n/)
      .map((line) => {
        const esc = escapeHtml(line);
        if (line.startsWith("+") && !line.startsWith("+++")) {
          return `<span class="diff-line diff-add">${esc}</span>`;
        }
        if (line.startsWith("-") && !line.startsWith("---")) {
          return `<span class="diff-line diff-del">${esc}</span>`;
        }
        if (line.startsWith("@@")) {
          return `<span class="diff-line diff-hunk">${esc}</span>`;
        }
        return `<span class="diff-line">${esc}</span>`;
      })
      .join("");
  }

  function shortFolder(cwd) {
    if (!cwd) return "";
    const parts = String(cwd).replace(/[\\/]+$/, "").split(/[\\/]/);
    return parts.slice(-2).join("/") || cwd;
  }

  function formatRelTime(unixSec) {
    if (!unixSec) return "";
    const diff = Math.max(0, Math.floor(Date.now() / 1000 - unixSec));
    if (diff < 60) return "刚刚";
    if (diff < 3600) return `${Math.floor(diff / 60)}分钟前`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}小时前`;
    return `${Math.floor(diff / 86400)}天前`;
  }

  // API Helper
  async function api(url, opts = {}) {
    const base = getApiBase();
    if (!base) throw new Error("请先设置或扫码连接电脑网关地址");
    const fullUrl = /^https?:\/\//i.test(url) ? url : `${base}${url}`;
    const headers = { ...(opts.headers || {}) };
    if (state.token) {
      headers["Authorization"] = `Bearer ${state.token}`;
    }
    if (opts.body && !(opts.body instanceof FormData) && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    const res = await fetch(fullUrl, {
      ...opts,
      headers,
      body: opts.body && typeof opts.body !== "string" ? JSON.stringify(opts.body) : opts.body,
    });
    if (res.status === 401) {
      clearAuth();
      throw new Error("登录令牌已失效，请重新配对");
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || `请求失败 (${res.status})`);
      err.status = res.status;
      err.code = data.code || null;
      throw err;
    }
    return data;
  }

  // Auth Bootstrap & Pair URL parsing
  function parsePairUrl(raw) {
    const str = String(raw || "").trim();
    if (!str) return null;
    try {
      const u = new URL(str);
      const hashMatch = (u.hash || "").match(/token=([^&]+)/);
      const queryToken = u.searchParams.get("token");
      const token = hashMatch ? decodeURIComponent(hashMatch[1]) : queryToken;
      return { serverUrl: u.origin, token: token || null };
    } catch {
      return null;
    }
  }

  function readSavedCredentials() {
    const hash = window.location.hash || "";
    const m = hash.match(/token=([^&]+)/);
    if (m && m[1]) {
      const token = decodeURIComponent(m[1]);
      localStorage.setItem(TOKEN_KEY, token);
      if (!isNativeApp) {
        localStorage.setItem(SERVER_URL_KEY, window.location.origin);
      }
      history.replaceState(null, "", window.location.pathname + window.location.search);
    }
    const savedToken = localStorage.getItem(TOKEN_KEY);
    const savedServer = localStorage.getItem(SERVER_URL_KEY) || (!isNativeApp ? window.location.origin : "");
    return { token: savedToken, serverUrl: savedServer };
  }

  function showAuthScreen(keepServerInput = true) {
    stopQrScanner();
    if (state.ws) {
      try { state.ws.close(); } catch {}
      state.ws = null;
    }
    $("appShell").classList.add("hidden");
    $("authScreen").classList.remove("hidden");
    if (keepServerInput) {
      $("serverUrlInput").value = state.serverUrl || (!isNativeApp ? window.location.origin : "");
    }
  }

  function clearAuth() {
    localStorage.removeItem(TOKEN_KEY);
    state.token = null;
    showAuthScreen(true);
  }

  async function initAuthedSession() {
    stopQrScanner();
    $("authScreen").classList.add("hidden");
    $("appShell").classList.remove("hidden");
    $("serverOriginLabel").textContent = getApiBase();
    connectWebSocket();
    await Promise.all([loadStatus(), loadThreads()]);
  }

  // In-App Camera QR Scanner
  function stopQrScanner() {
    if (state.qrRaf) {
      cancelAnimationFrame(state.qrRaf);
      state.qrRaf = null;
    }
    if (state.qrStream) {
      state.qrStream.getTracks().forEach((t) => t.stop());
      state.qrStream = null;
    }
    const modal = $("qrScannerModal");
    if (modal) modal.classList.add("hidden");
  }

  async function startQrScanner() {
    const modal = $("qrScannerModal");
    const video = $("qrVideo");
    const canvas = $("qrCanvas");
    const hint = $("qrScanHint");
    modal.classList.remove("hidden");
    hint.textContent = "正在启动手机摄像头...";

    if (!navigator.mediaDevices?.getUserMedia) {
      hint.textContent = "当前环境不支持调用摄像头，请返回手动输入电脑网址和 6 位配对码。";
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } },
        audio: false,
      });
      state.qrStream = stream;
      video.srcObject = stream;
      await video.play();
      hint.textContent = "请对准电脑配对页上的局域网或外网穿透二维码";

      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      const scanFrame = () => {
        if (!state.qrStream) return;
        if (video.readyState === video.HAVE_ENOUGH_DATA && video.videoWidth > 0) {
          canvas.width = video.videoWidth;
          canvas.height = video.videoHeight;
          ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
          const imgData = ctx.getImageData(0, 0, canvas.width, canvas.height);
          if (typeof window.jsQR === "function") {
            const code = window.jsQR(imgData.data, imgData.width, imgData.height, {
              inversionAttempts: "dontInvert",
            });
            if (code && code.data) {
              const parsed = parsePairUrl(code.data);
              if (parsed && parsed.serverUrl && parsed.token) {
                stopQrScanner();
                state.serverUrl = parsed.serverUrl;
                state.token = parsed.token;
                localStorage.setItem(SERVER_URL_KEY, state.serverUrl);
                localStorage.setItem(TOKEN_KEY, state.token);
                showToast("扫码成功，正在连接电脑...");
                initAuthedSession().catch((err) => {
                  const errEl = $("authError");
                  errEl.textContent = "连接失败：" + err.message + "（若用局域网码请确认电脑已放行防火墙，或改扫外网穿透码）";
                  errEl.classList.remove("hidden");
                  showAuthScreen(true);
                });
                return;
              } else if (parsed && parsed.serverUrl) {
                stopQrScanner();
                $("serverUrlInput").value = parsed.serverUrl;
                showToast("已识别电脑地址，请输入 6 位配对码");
                return;
              }
            }
          }
        }
        state.qrRaf = requestAnimationFrame(scanFrame);
      };
      state.qrRaf = requestAnimationFrame(scanFrame);
    } catch (err) {
      hint.textContent = "无法打开摄像头：" + (err?.message || err) + "。请在系统设置允许相机权限，或返回手动输入地址。";
    }
  }

  // WebSocket Real-Time Stream
  function setWsDot(cls, title) {
    const dot = $("wsStatusDot");
    dot.className = `status-dot ${cls}`;
    dot.title = title;
  }

  function connectWebSocket() {
    const wsUrl = getWsUrl();
    if (!state.token || !wsUrl) return;
    if (state.ws) {
      try { state.ws.close(); } catch {}
    }
    const ws = new WebSocket(wsUrl);
    state.ws = ws;
    setWsDot("warn", "连接中...");

    ws.onopen = () => {
      ws.send(JSON.stringify({ type: "auth", token: state.token }));
    };

    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }

      if (msg.type === "hello") {
        setWsDot("ok", "实时连接正常");
        state.activeTurns = msg.payload?.activeTurns || {};
        state.pendingApprovals = msg.payload?.pendingApprovals || [];
        renderThreadList();
        renderApprovals();
        updateComposerRunState();
        return;
      }

      if (msg.type === "codex/status") {
        const st = msg.payload?.state;
        if (st === "ready") {
          setWsDot("ok", "Codex 已就绪");
          showToast("Codex 服务已恢复");
        } else if (st === "error" || st === "exited") {
          setWsDot("err", "Codex 引擎重启中...");
        }
        return;
      }

      if (msg.type === "codex/approvalRequest") {
        const req = msg.payload;
        if (req && !state.pendingApprovals.some((a) => a.requestId === req.requestId)) {
          state.pendingApprovals.push(req);
        }
        renderApprovals();
        renderThreadList();
        notifyUser("Codex 需要你的审批", req?.params?.command || req?.params?.reason || req?.method);
        return;
      }

      if (msg.type === "codex/approvalResolved") {
        const reqId = msg.payload?.requestId;
        state.pendingApprovals = state.pendingApprovals.filter((a) => a.requestId !== reqId);
        renderApprovals();
        renderThreadList();
        return;
      }

      if (msg.type === "codex/notification") {
        handleCodexNotification(msg.method, msg.params || {});
      }
    };

    ws.onclose = (ev) => {
      setWsDot("err", "连接断开，重连中...");
      if (ev.code === 4401 || ev.code === 4001) {
        clearAuth();
        return;
      }
      clearTimeout(state.wsReconnectTimer);
      state.wsReconnectTimer = setTimeout(() => {
        if (state.token) connectWebSocket();
      }, 2500);
    };
  }

  function notifyUser(title, body) {
    if ("vibrate" in navigator) {
      try { navigator.vibrate([80, 60, 80]); } catch {}
    }
    if ("Notification" in window && Notification.permission === "granted" && document.hidden) {
      try {
        new Notification(title, { body: String(body || "").slice(0, 120), icon: "/icon.svg" });
      } catch {}
    }
  }

  // Handle Live Codex Streaming Notifications
  function ensureTurnInCurrent(turnId) {
    if (!state.currentThread) return null;
    if (!Array.isArray(state.currentThread.turns)) state.currentThread.turns = [];
    let turn = state.currentThread.turns.find((t) => t.id === turnId);
    if (!turn) {
      turn = { id: turnId, items: [], status: "inProgress" };
      state.currentThread.turns.push(turn);
    }
    if (!Array.isArray(turn.items)) turn.items = [];
    return turn;
  }

  function ensureItemInTurn(turn, itemId, defaultObj) {
    let item = turn.items.find((i) => i.id === itemId);
    if (!item) {
      item = { id: itemId, ...defaultObj };
      turn.items.push(item);
    }
    return item;
  }

  let renderScheduled = false;
  function scheduleTimelineRender(scrollBottom = true) {
    if (renderScheduled) return;
    renderScheduled = true;
    requestAnimationFrame(() => {
      renderScheduled = false;
      renderTimeline(scrollBottom);
    });
  }

  function handleCodexNotification(method, params) {
    if (method === "account/rateLimits/updated") {
      renderQuota(params.rateLimits || params);
      return;
    }

    const threadId = params.threadId;

    if (method === "turn/started") {
      const turnId = params.turn?.id || params.turnId;
      if (threadId && turnId) {
        state.activeTurns[threadId] = { threadId, turnId };
        if (threadId === state.currentThreadId) {
          const turn = ensureTurnInCurrent(turnId);
          if (turn) turn.status = "inProgress";
          scheduleTimelineRender(true);
        }
        renderThreadList();
        updateComposerRunState();
      }
      return;
    }

    if (method === "turn/completed") {
      if (threadId) {
        delete state.activeTurns[threadId];
        if (threadId === state.currentThreadId && state.currentThread) {
          const turnId = params.turn?.id || params.turnId;
          const turn = state.currentThread.turns?.find((t) => t.id === turnId);
          if (turn) {
            turn.status = params.turn?.status || "completed";
            if (params.turn?.error) turn.error = params.turn.error;
          }
          scheduleTimelineRender(true);
          notifyUser("Codex 任务已完成", state.currentThread.name || "点击查看结果");
        }
        renderThreadList();
        updateComposerRunState();
        // Refresh quota softly
        loadStatus(true).catch(() => {});
      }
      return;
    }

    if (method === "thread/name/updated" && threadId) {
      const t = state.threads.find((x) => x.id === threadId);
      if (t) t.name = params.threadName || params.name;
      if (state.currentThread && state.currentThread.id === threadId) {
        state.currentThread.name = params.threadName || params.name;
        $("activeTitle").textContent = state.currentThread.name || state.currentThread.preview || "未命名会话";
      }
      renderThreadList();
      return;
    }

    if (!threadId || threadId !== state.currentThreadId || !state.currentThread) {
      return;
    }

    const turnId = params.turnId || state.activeTurns[threadId]?.turnId || "live";
    const turn = ensureTurnInCurrent(turnId);
    if (!turn) return;

    if (method === "item/started" && params.item) {
      const idx = turn.items.findIndex((i) => i.id === params.item.id);
      if (idx >= 0) turn.items[idx] = { ...turn.items[idx], ...params.item };
      else turn.items.push(params.item);
      scheduleTimelineRender(true);
      return;
    }

    if (method === "item/completed" && params.item) {
      const idx = turn.items.findIndex((i) => i.id === params.item.id);
      if (idx >= 0) {
        const prev = turn.items[idx];
        turn.items[idx] = { ...prev, ...params.item };
      } else {
        turn.items.push(params.item);
      }
      scheduleTimelineRender(true);
      return;
    }

    if (method === "item/agentMessage/delta") {
      const item = ensureItemInTurn(turn, params.itemId, { type: "agentMessage", text: "" });
      item.text = (item.text || "") + (params.delta || "");
      scheduleTimelineRender(true);
      return;
    }

    if (method === "item/plan/delta") {
      const item = ensureItemInTurn(turn, params.itemId, { type: "plan", text: "" });
      item.text = (item.text || "") + (params.delta || "");
      scheduleTimelineRender(true);
      return;
    }

    if (method === "item/reasoning/summaryTextDelta") {
      const item = ensureItemInTurn(turn, params.itemId, { type: "reasoning", summary: [], content: [] });
      const sIdx = Number(params.summaryIndex || 0);
      if (!Array.isArray(item.summary)) item.summary = [];
      item.summary[sIdx] = (item.summary[sIdx] || "") + (params.delta || "");
      scheduleTimelineRender(true);
      return;
    }

    if (method === "item/reasoning/textDelta") {
      const item = ensureItemInTurn(turn, params.itemId, { type: "reasoning", summary: [], content: [] });
      if (!Array.isArray(item.content)) item.content = [""];
      const last = Math.max(0, item.content.length - 1);
      item.content[last] = (item.content[last] || "") + (params.delta || "");
      scheduleTimelineRender(true);
      return;
    }

    if (method === "item/commandExecution/outputDelta") {
      const item = ensureItemInTurn(turn, params.itemId, {
        type: "commandExecution",
        command: "",
        status: "inProgress",
        aggregatedOutput: "",
      });
      item.aggregatedOutput = (item.aggregatedOutput || "") + (params.delta || "");
      scheduleTimelineRender(true);
      return;
    }

    if (method === "item/fileChange/outputDelta") {
      const item = ensureItemInTurn(turn, params.itemId, {
        type: "fileChange",
        changes: [],
        status: "inProgress",
        _streamOutput: "",
      });
      item._streamOutput = (item._streamOutput || "") + (params.delta || "");
      scheduleTimelineRender(true);
      return;
    }

    if (method === "turn/diff/updated") {
      state.turnDiffs[turnId] = params.diff || "";
      scheduleTimelineRender(true);
    }
  }

  // Data Loading
  async function loadStatus(silent = false) {
    try {
      const data = await api("/api/status");
      state.status = data;
      state.models = (data.models || []).filter((m) => !m.hidden);
      state.activeTurns = data.activeTurns || {};
      state.pendingApprovals = data.pendingApprovals || [];

      const email = data.account?.account?.email || "本机 Codex";
      const plan = data.account?.account?.planType ? ` (${data.account.account.planType})` : "";
      $("accountLabel").textContent = email + plan;

      renderModels();
      renderQuota(data.rateLimits?.rateLimits || data.rateLimits);
      renderApprovals();
      updateComposerRunState();
    } catch (err) {
      if (!silent) showToast(err.message);
    }
  }

  function renderModels() {
    const selects = [$("modelSelect"), $("newModelSelect")];
    for (const sel of selects) {
      const prev = sel.value;
      sel.innerHTML = `<option value="">默认模型</option>`;
      for (const m of state.models) {
        const opt = document.createElement("option");
        opt.value = m.id;
        opt.textContent = m.displayName || m.id;
        if (m.isDefault && !prev) opt.textContent += " ★";
        sel.appendChild(opt);
      }
      if (prev) sel.value = prev;
    }
  }

  function renderQuota(rl) {
    if (!rl) return;
    const p = rl.primary;
    const s = rl.secondary;
    if (p && typeof p.usedPercent === "number") {
      $("quota5h").textContent = `${p.usedPercent}%`;
      $("quota5hBar").style.width = `${Math.min(100, p.usedPercent)}%`;
      const pill = $("quotaPill");
      pill.textContent = `5h ${p.usedPercent}%${s ? ` · 7d ${s.usedPercent}%` : ""}`;
      pill.classList.remove("hidden");
    }
    if (s && typeof s.usedPercent === "number") {
      $("quota7d").textContent = `${s.usedPercent}%`;
      $("quota7dBar").style.width = `${Math.min(100, s.usedPercent)}%`;
    }
  }

  async function loadThreads(searchTerm = "") {
    try {
      const q = new URLSearchParams({ limit: "50" });
      if (searchTerm.trim()) q.set("searchTerm", searchTerm.trim());
      const res = await api(`/api/threads?${q.toString()}`);
      state.threads = res.data || [];
      state.workspaces = res.workspaces || [];
      if (res.activeTurns) state.activeTurns = res.activeTurns;
      if (res.pendingApprovals) state.pendingApprovals = res.pendingApprovals;
      renderThreadList();
      renderApprovals();
    } catch (err) {
      showToast(err.message);
    }
  }

  function renderThreadList() {
    const list = $("threadList");
    if (!state.threads.length) {
      list.innerHTML = `<div style="padding:20px;text-align:center;color:var(--muted);font-size:13px">暂无会话，点击上方新建</div>`;
      return;
    }

    const totalPending = state.pendingApprovals.length;
    const badge = $("drawerBadge");
    if (totalPending > 0) {
      badge.textContent = String(totalPending);
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }

    list.innerHTML = "";
    for (const t of state.threads) {
      const btn = document.createElement("button");
      btn.className = `thread-item${t.id === state.currentThreadId ? " active" : ""}`;
      const isRunning = Boolean(state.activeTurns[t.id]);
      const hasApproval = state.pendingApprovals.some((a) => a.params?.threadId === t.id);
      const title = t.name || t.preview || "未命名会话";

      btn.innerHTML = `
        <div class="thread-item-top">
          <span class="thread-item-title">${escapeHtml(title)}</span>
          ${hasApproval ? '<span class="warn-dot" title="等待审批"></span>' : isRunning ? '<span class="pulse-dot" title="运行中"></span>' : ""}
        </div>
        <div class="thread-item-meta">
          <span class="cwd-tag">${escapeHtml(shortFolder(t.cwd))}</span>
          <span>${escapeHtml(formatRelTime(t.updatedAt))}</span>
        </div>
      `;
      btn.onclick = () => {
        selectThread(t.id);
        closeDrawer();
      };
      list.appendChild(btn);
    }
  }

  async function selectThread(threadId) {
    state.currentThreadId = threadId;
    state.openCards.clear();
    state.closedCards.clear();
    hideLockBanner();
    renderThreadList();
    $("emptyState").classList.add("hidden");
    $("messagesWrap").classList.remove("hidden");
    $("threadMoreBtn").classList.remove("hidden");
    $("messagesWrap").innerHTML = `<div style="padding:30px;text-align:center;color:var(--muted);font-size:13px">正在同步桌面端会话内容...</div>`;

    try {
      const data = await api(`/api/threads/${encodeURIComponent(threadId)}`);
      state.currentThread = data.thread || data;
      if (data.activeTurn) {
        state.activeTurns[threadId] = data.activeTurn;
      }
      $("activeTitle").textContent =
        state.currentThread.name || state.currentThread.preview || "未命名会话";
      $("activeCwd").textContent = state.currentThread.cwd || "";
      if (state.currentThread.model) {
        $("modelSelect").value = state.currentThread.model;
      }
      renderTimeline("force");
      updateComposerRunState();
      renderApprovals();
    } catch (err) {
      showToast(err.message);
    }
  }

  function isCardOpen(cardId, defaultOpen = false) {
    if (state.openCards.has(cardId)) return true;
    if (state.closedCards.has(cardId)) return false;
    return defaultOpen;
  }

  function renderTimeline(scrollMode = false) {
    const wrap = $("messagesWrap");
    const tl = $("timeline");
    const wasNearBottom = tl.scrollHeight - tl.scrollTop - tl.clientHeight < 130;

    if (!state.currentThread) {
      $("emptyState").classList.remove("hidden");
      wrap.classList.add("hidden");
      return;
    }

    const turns = state.currentThread.turns || [];
    const htmlParts = [];

    if (turns.length === 0) {
      htmlParts.push(
        `<div style="padding:28px 12px;text-align:center;color:var(--muted);font-size:13px">新会话已准备就绪，在下方输入指令让电脑上的 Codex 开始干活吧。</div>`,
      );
    }

    for (const turn of turns) {
      const items = turn.items || [];
      for (const item of items) {
        htmlParts.push(renderThreadItem(item));
      }

      if (state.turnDiffs[turn.id]) {
        const diffId = `diff:${turn.id}`;
        htmlParts.push(`
          <details class="tool-card" data-card-id="${escapeHtml(diffId)}"${isCardOpen(diffId, false) ? " open" : ""}>
            <summary>
              <span class="tool-icon">±</span>
              <span class="tool-title">本轮汇总代码变更 (Unified Diff)</span>
              <span class="tool-badge ok">Diff</span>
            </summary>
            <div class="tool-body">${renderUnifiedDiff(state.turnDiffs[turn.id])}</div>
          </details>
        `);
      }

      if (turn.status === "inProgress") {
        htmlParts.push(
          `<div class="turn-status-row"><span class="pulse-dot"></span><span>Codex 正在电脑上执行中...</span></div>`,
        );
      } else if (turn.error) {
        htmlParts.push(
          `<div class="error-banner">执行出错: ${escapeHtml(turn.error.message || JSON.stringify(turn.error))}</div>`,
        );
      }
    }

    wrap.innerHTML = htmlParts.join("\n");

    // Preserve user accordion toggle state across streaming re-renders
    wrap.querySelectorAll("details.tool-card[data-card-id]").forEach((det) => {
      det.addEventListener("toggle", () => {
        const cid = det.dataset.cardId;
        if (!cid) return;
        if (det.open) {
          state.openCards.add(cid);
          state.closedCards.delete(cid);
        } else {
          state.closedCards.add(cid);
          state.openCards.delete(cid);
        }
      });
    });

    // Bind copy buttons
    wrap.querySelectorAll(".copy-code-btn").forEach((btn) => {
      btn.onclick = () => {
        const code = decodeURIComponent(btn.dataset.code || "");
        navigator.clipboard.writeText(code).then(() => {
          btn.textContent = "已复制";
          setTimeout(() => (btn.textContent = "复制"), 1400);
        });
      };
    });

    if (scrollMode === "force" || (scrollMode === true && wasNearBottom)) {
      tl.scrollTop = tl.scrollHeight;
    }
  }

  function renderThreadItem(item) {
    if (!item || !item.type) return "";

    if (item.type === "userMessage") {
      const chunks = [];
      for (const c of item.content || []) {
        if (c.type === "text" && c.text) {
          chunks.push(escapeHtml(c.text));
        } else if (c.type === "localImage" || c.type === "image") {
          chunks.push(`<span class="msg-user-img-tag">🖼 图片附件</span>`);
        }
      }
      return `<div class="msg-user">${chunks.join("\n")}</div>`;
    }

    if (item.type === "agentMessage") {
      return `<div class="msg-agent">${renderMarkdown(item.text || "")}</div>`;
    }

    const cardId = `item:${item.id || item.type}`;

    if (item.type === "plan") {
      return `
        <details class="tool-card" data-card-id="${escapeHtml(cardId)}"${isCardOpen(cardId, true) ? " open" : ""}>
          <summary>
            <span class="tool-icon">📋</span>
            <span class="tool-title">执行计划</span>
            <span class="tool-badge">Plan</span>
          </summary>
          <div class="tool-body reasoning-body">${renderMarkdown(item.text || "")}</div>
        </details>
      `;
    }

    if (item.type === "reasoning") {
      const summary = Array.isArray(item.summary) ? item.summary.join("\n") : "";
      const content = Array.isArray(item.content) ? item.content.join("\n") : "";
      const bodyText = summary || content;
      if (!bodyText.trim()) return "";
      return `
        <details class="tool-card" data-card-id="${escapeHtml(cardId)}"${isCardOpen(cardId, false) ? " open" : ""}>
          <summary>
            <span class="tool-icon">💭</span>
            <span class="tool-title">思考过程</span>
            <span class="tool-badge">Reasoning</span>
          </summary>
          <div class="tool-body reasoning-body">${escapeHtml(bodyText)}</div>
        </details>
      `;
    }

    if (item.type === "commandExecution") {
      const st = item.status || "completed";
      const badgeCls = st === "inProgress" ? "running" : item.exitCode === 0 || st === "completed" ? "ok" : "err";
      const badgeTxt =
        st === "inProgress" ? "运行中" : item.exitCode !== null && item.exitCode !== undefined ? `exit ${item.exitCode}` : st;
      const out = item.aggregatedOutput || "(无输出)";
      return `
        <details class="tool-card" data-card-id="${escapeHtml(cardId)}"${isCardOpen(cardId, st === "inProgress") ? " open" : ""}>
          <summary>
            <span class="tool-icon">❯</span>
            <span class="tool-title">${escapeHtml(item.command || "执行命令")}</span>
            <span class="tool-badge ${badgeCls}">${escapeHtml(badgeTxt)}</span>
          </summary>
          <div class="tool-body">${escapeHtml(out)}</div>
        </details>
      `;
    }

    if (item.type === "fileChange") {
      const changes = item.changes || [];
      const paths = changes.map((c) => c.path).join(", ") || "文件修改";
      const diffBody =
        changes.length > 0
          ? changes
              .map(
                (c) =>
                  `<div style="margin-bottom:8px"><strong style="color:#a5b4fc">${escapeHtml(c.path)}</strong>\n${renderUnifiedDiff(
                    c.diff || "",
                  )}</div>`,
              )
              .join("")
          : escapeHtml(item._streamOutput || "");
      return `
        <details class="tool-card" data-card-id="${escapeHtml(cardId)}"${isCardOpen(cardId, false) ? " open" : ""}>
          <summary>
            <span class="tool-icon">✎</span>
            <span class="tool-title">${escapeHtml(paths)}</span>
            <span class="tool-badge ok">${escapeHtml(item.status || "已应用")}</span>
          </summary>
          <div class="tool-body">${diffBody}</div>
        </details>
      `;
    }

    if (item.type === "mcpToolCall" || item.type === "dynamicToolCall") {
      const name = item.server ? `${item.server}.${item.tool}` : item.tool || "工具调用";
      const st = item.status || "completed";
      const body = JSON.stringify({ arguments: item.arguments, result: item.result, error: item.error }, null, 2);
      return `
        <details class="tool-card" data-card-id="${escapeHtml(cardId)}"${isCardOpen(cardId, false) ? " open" : ""}>
          <summary>
            <span class="tool-icon">⚙</span>
            <span class="tool-title">${escapeHtml(name)}</span>
            <span class="tool-badge ${st === "inProgress" ? "running" : "ok"}">${escapeHtml(st)}</span>
          </summary>
          <div class="tool-body">${escapeHtml(body)}</div>
        </details>
      `;
    }

    if (item.type === "webSearch") {
      const query = item.query || item.action?.query || item.action?.url || "网页查询";
      return `
        <details class="tool-card" data-card-id="${escapeHtml(cardId)}"${isCardOpen(cardId, false) ? " open" : ""}>
          <summary>
            <span class="tool-icon">🌐</span>
            <span class="tool-title">联网检索: ${escapeHtml(query)}</span>
            <span class="tool-badge">Web</span>
          </summary>
          <div class="tool-body">${escapeHtml(JSON.stringify(item.action || item, null, 2))}</div>
        </details>
      `;
    }

    return "";
  }

  // Interactive Approvals & User Input Tray
  function renderApprovals() {
    const tray = $("approvalTray");
    const items = state.pendingApprovals;
    if (!items.length) {
      tray.classList.add("hidden");
      tray.innerHTML = "";
      return;
    }

    tray.classList.remove("hidden");
    tray.innerHTML = "";

    for (const req of items) {
      const card = document.createElement("div");
      card.className = "approval-card";
      const p = req.params || {};

      if (req.method === "item/commandExecution/requestApproval") {
        card.innerHTML = `
          <div class="approval-head">
            <span>⚠ 电脑请求执行命令审批</span>
            <span style="font-size:11px;color:var(--muted)">${escapeHtml(shortFolder(p.cwd || ""))}</span>
          </div>
          ${p.reason ? `<div class="approval-reason">${escapeHtml(p.reason)}</div>` : ""}
          <div class="approval-cmd">${escapeHtml(p.command || JSON.stringify(p.commandActions || p))}</div>
          <div class="approval-actions">
            <button class="btn primary" data-dec="accept">允许一次</button>
            <button class="btn warn" data-dec="acceptForSession">本会话放行</button>
            <button class="btn danger" data-dec="decline">拒绝</button>
          </div>
        `;
        card.querySelectorAll("button[data-dec]").forEach((btn) => {
          btn.onclick = () =>
            respondApproval(req.requestId, { decision: btn.dataset.dec });
        });
      } else if (req.method === "item/fileChange/requestApproval") {
        card.innerHTML = `
          <div class="approval-head"><span>✎ 电脑请求修改文件审批</span></div>
          ${p.reason ? `<div class="approval-reason">${escapeHtml(p.reason)}</div>` : ""}
          ${p.grantRoot ? `<div class="approval-cmd">目录: ${escapeHtml(p.grantRoot)}</div>` : ""}
          <div class="approval-actions">
            <button class="btn primary" data-dec="accept">允许修改</button>
            <button class="btn warn" data-dec="acceptForSession">本会话放行</button>
            <button class="btn danger" data-dec="decline">拒绝</button>
          </div>
        `;
        card.querySelectorAll("button[data-dec]").forEach((btn) => {
          btn.onclick = () =>
            respondApproval(req.requestId, { decision: btn.dataset.dec });
        });
      } else if (req.method === "item/permissions/requestApproval") {
        const granted = {};
        if (p.permissions?.network) granted.network = p.permissions.network;
        if (p.permissions?.fileSystem) granted.fileSystem = p.permissions.fileSystem;
        card.innerHTML = `
          <div class="approval-head">
            <span>🔐 电脑请求额外权限审批</span>
            <span style="font-size:11px;color:var(--muted)">${escapeHtml(shortFolder(p.cwd || ""))}</span>
          </div>
          ${p.reason ? `<div class="approval-reason">${escapeHtml(p.reason)}</div>` : ""}
          <div class="approval-cmd">${escapeHtml(JSON.stringify(p.permissions || {}, null, 2))}</div>
          <div class="approval-actions">
            <button class="btn primary" data-scope="turn">本轮允许</button>
            <button class="btn warn" data-scope="session">本会话允许</button>
            <button class="btn danger" data-scope="deny">拒绝</button>
          </div>
        `;
        card.querySelectorAll("button[data-scope]").forEach((btn) => {
          btn.onclick = () => {
            const sc = btn.dataset.scope;
            if (sc === "deny") {
              respondApproval(req.requestId, { permissions: {}, scope: "turn" });
            } else {
              respondApproval(req.requestId, { permissions: granted, scope: sc });
            }
          };
        });
      } else if (req.method === "execCommandApproval" || req.method === "applyPatchApproval") {
        card.innerHTML = `
          <div class="approval-head"><span>⚠ 电脑请求操作审批 (${escapeHtml(req.method)})</span></div>
          ${p.reason ? `<div class="approval-reason">${escapeHtml(p.reason)}</div>` : ""}
          <div class="approval-cmd">${escapeHtml(p.command ? (Array.isArray(p.command) ? p.command.join(" ") : p.command) : JSON.stringify(p, null, 2))}</div>
          <div class="approval-actions">
            <button class="btn primary" data-v1="approved">允许一次</button>
            <button class="btn warn" data-v1="approved_for_session">本会话放行</button>
            <button class="btn danger" data-v1="denied">拒绝</button>
          </div>
        `;
        card.querySelectorAll("button[data-v1]").forEach((btn) => {
          btn.onclick = () => {
            const v = btn.dataset.v1;
            const decision = v === "denied" ? { denied: { rejection: "User declined on mobile" } } : v;
            respondApproval(req.requestId, { decision });
          };
        });
      } else if (req.method === "item/tool/requestUserInput") {
        const questions = Array.isArray(p.questions) ? p.questions : [];
        const qHtml = questions
          .map((q) => {
            const opts = Array.isArray(q.options)
              ? `<div class="chip-group" style="margin:6px 0">${q.options
                  .map(
                    (o) =>
                      `<button type="button" class="chip q-opt-chip" data-qid="${escapeHtml(q.id)}" data-val="${escapeHtml(
                        o.label || o.value || o,
                      )}">${escapeHtml(o.label || o.value || o)}</button>`,
                  )
                  .join("")}</div>`
              : "";
            return `
              <div style="margin-bottom:8px">
                <div class="approval-reason"><strong>${escapeHtml(q.header || "")}</strong> ${escapeHtml(q.question || "")}</div>
                ${opts}
                <input class="input q-input" data-qid="${escapeHtml(q.id)}" placeholder="输入回答或点击上方选项..." />
              </div>
            `;
          })
          .join("");
        card.innerHTML = `
          <div class="approval-head"><span>💬 Codex 需要你的回复</span></div>
          ${qHtml}
          <div class="approval-actions">
            <button class="btn primary submit-q-btn">提交回复</button>
          </div>
        `;
        card.querySelectorAll(".q-opt-chip").forEach((chip) => {
          chip.onclick = () => {
            const input = card.querySelector(`.q-input[data-qid="${CSS.escape(chip.dataset.qid)}"]`);
            if (input) input.value = chip.dataset.val;
          };
        });
        card.querySelector(".submit-q-btn").onclick = () => {
          const answers = {};
          card.querySelectorAll(".q-input").forEach((inp) => {
            answers[inp.dataset.qid] = { answers: [inp.value.trim()] };
          });
          respondApproval(req.requestId, { answers });
        };
      } else {
        card.innerHTML = `
          <div class="approval-head"><span>🔔 请求确认 (${escapeHtml(req.method)})</span></div>
          <div class="approval-cmd">${escapeHtml(JSON.stringify(p, null, 2))}</div>
          <div class="approval-actions">
            <button class="btn primary" data-dec="accept">批准</button>
            <button class="btn danger" data-dec="decline">拒绝</button>
          </div>
        `;
        card.querySelectorAll("button[data-dec]").forEach((btn) => {
          btn.onclick = () => respondApproval(req.requestId, { decision: btn.dataset.dec });
        });
      }

      tray.appendChild(card);
    }
  }

  async function respondApproval(requestId, result) {
    try {
      await api(`/api/approvals/${encodeURIComponent(requestId)}/respond`, {
        method: "POST",
        body: { result },
      });
      state.pendingApprovals = state.pendingApprovals.filter((a) => a.requestId !== requestId);
      renderApprovals();
      renderThreadList();
      showToast("已提交审批");
    } catch (err) {
      showToast(err.message);
    }
  }

  // Composer Actions
  function updateComposerRunState() {
    const running = Boolean(state.currentThreadId && state.activeTurns[state.currentThreadId]);
    $("stopBtn").classList.toggle("hidden", !running);
  }

  function formatBytes(bytes) {
    if (!bytes && bytes !== 0) return "";
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  function fileIconFor(filename) {
    const lower = String(filename || "").toLowerCase();
    if (/\.pdf$/.test(lower)) return "📕";
    if (/\.(xlsx?|csv)$/.test(lower)) return "📊";
    if (/\.(docx?|txt|md)$/.test(lower)) return "📄";
    if (/\.(zip|rar|7z|tar|gz)$/.test(lower)) return "📦";
    if (/\.(mp3|wav|m4a|ogg)$/.test(lower)) return "🎵";
    if (/\.(mp4|mov|webm)$/.test(lower)) return "🎬";
    if (/\.(js|ts|py|java|go|rs|c|cpp|json|html|css|sql|sh)$/.test(lower)) return "💻";
    return "📎";
  }

  function renderAttachments() {
    const strip = $("attachmentStrip");
    if (!state.attachments.length) {
      strip.classList.add("hidden");
      strip.innerHTML = "";
      return;
    }
    strip.classList.remove("hidden");
    strip.innerHTML = "";
    state.attachments.forEach((a, idx) => {
      const chip = document.createElement("div");
      chip.className = "attach-chip";
      const thumb = a.isImage && a.previewUrl
        ? `<img src="${a.previewUrl}" alt="" />`
        : `<span class="attach-file-icon">${fileIconFor(a.filename)}</span>`;
      chip.innerHTML = `${thumb}<div class="attach-meta"><span class="attach-name">${escapeHtml(
        a.filename,
      )}</span><span class="attach-size">${escapeHtml(formatBytes(a.size))}</span></div><button title="移除">✕</button>`;
      chip.querySelector("button").onclick = () => {
        state.attachments.splice(idx, 1);
        renderAttachments();
      };
      strip.appendChild(chip);
    });
  }

  function hideLockBanner() {
    const lb = $("lockBanner");
    lb.classList.add("hidden");
    lb.innerHTML = "";
  }

  function showLockBanner(pendingText, pendingImages, pendingFiles) {
    const lb = $("lockBanner");
    lb.classList.remove("hidden");
    lb.innerHTML = `
      <div class="approval-card">
        <div class="approval-head"><span>🔒 该会话正被电脑 Codex 桌面端打开占用</span></div>
        <div class="approval-reason">Codex 桌面端会锁定正在打开的会话写入权。你可以点下方「分支继续」保留完整上下文并立刻发送刚才的消息；或在电脑上退出 Codex 桌面端后直接原会话续写。</div>
        <div class="approval-actions">
          <button id="autoForkSendBtn" class="btn primary">⑂ 分支继续并立即发送</button>
          <button id="dismissLockBtn" class="btn">取消</button>
        </div>
      </div>
    `;
    $("dismissLockBtn").onclick = hideLockBanner;
    $("autoForkSendBtn").onclick = () => {
      hideLockBanner();
      sendMessage({
        autoForkIfLocked: true,
        overrideText: pendingText,
        overrideImages: pendingImages,
        overrideFiles: pendingFiles,
      });
    };
  }

  async function sendMessage(opts = {}) {
    const input = $("promptInput");
    const text = opts.overrideText !== undefined ? opts.overrideText : input.value.trim();
    const images =
      opts.overrideImages !== undefined
        ? opts.overrideImages
        : state.attachments.filter((a) => a.isImage).map((a) => a.path);
    const files =
      opts.overrideFiles !== undefined
        ? opts.overrideFiles
        : state.attachments
            .filter((a) => !a.isImage)
            .map((a) => ({ path: a.path, filename: a.filename, size: a.size }));

    if (!text && !images.length && !files.length) return;
    if (state.isSending) return;

    if (!state.currentThreadId) {
      openNewThreadModal();
      showToast("请先选择或新建一个会话");
      return;
    }

    state.isSending = true;
    $("sendBtn").disabled = true;
    hideLockBanner();

    const prevAttachments = [...state.attachments];
    try {
      if (opts.overrideText === undefined) {
        input.value = "";
        input.style.height = "auto";
        state.attachments = [];
        renderAttachments();
      }

      const res = await api(`/api/threads/${encodeURIComponent(state.currentThreadId)}/turn`, {
        method: "POST",
        body: {
          text,
          images,
          files,
          model: $("modelSelect").value || undefined,
          effort: $("effortSelect").value || undefined,
          approvalPolicy: $("approvalSelect").value || undefined,
          autoForkIfLocked: Boolean(opts.autoForkIfLocked),
        },
      });

      if (res.forked && res.forkedThread?.id) {
        state.currentThreadId = res.forkedThread.id;
        state.currentThread = res.forkedThread;
        $("activeTitle").textContent =
          (state.currentThread.name || state.currentThread.preview || "分支会话") + " (分支)";
        $("activeCwd").textContent = state.currentThread.cwd || "";
        if (res.turn?.id) {
          state.activeTurns[state.currentThreadId] = { threadId: state.currentThreadId, turnId: res.turn.id };
        }
        renderTimeline("force");
        loadThreads().catch(() => {});
        showToast("已从桌面会话分支并发送");
      }
    } catch (err) {
      if (err.code === "THREAD_LOCKED_BY_DESKTOP") {
        input.value = text;
        state.attachments = prevAttachments;
        renderAttachments();
        showLockBanner(text, images, files);
      } else {
        showToast(err.message);
        input.value = text;
        state.attachments = prevAttachments;
        renderAttachments();
      }
    } finally {
      state.isSending = false;
      $("sendBtn").disabled = false;
      updateComposerRunState();
    }
  }

  async function interruptCurrentTurn() {
    if (!state.currentThreadId) return;
    try {
      await api(`/api/threads/${encodeURIComponent(state.currentThreadId)}/interrupt`, {
        method: "POST",
        body: {},
      });
      showToast("已发送中断指令");
    } catch (err) {
      showToast(err.message);
    }
  }

  // New Thread Modal & Windows Directory Browser
  function openNewThreadModal() {
    $("newThreadModal").classList.remove("hidden");
    $("dirBrowser").classList.add("hidden");
    const cwdInput = $("newCwdInput");
    if (!cwdInput.value && state.workspaces.length > 0) {
      cwdInput.value = state.workspaces[0];
    }
    const box = $("recentDirsBox");
    box.innerHTML = "";
    state.workspaces.slice(0, 6).forEach((w) => {
      const c = document.createElement("button");
      c.type = "button";
      c.className = "chip";
      c.textContent = shortFolder(w);
      c.title = w;
      c.onclick = () => (cwdInput.value = w);
      box.appendChild(c);
    });
  }

  async function loadDirBrowser(targetPath) {
    try {
      const q = targetPath ? `?path=${encodeURIComponent(targetPath)}` : "";
      const data = await api(`/api/fs/dirs${q}`);
      state.dirBrowserPath = data.current;
      $("dirCurrentPath").textContent = data.current;
      $("dirUpBtn").disabled = !data.parent;
      $("dirUpBtn").onclick = () => data.parent && loadDirBrowser(data.parent);

      const sc = $("dirShortcuts");
      sc.innerHTML = "";
      for (const s of data.shortcuts || []) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "chip";
        b.textContent = s.name;
        b.onclick = () => loadDirBrowser(s.path);
        sc.appendChild(b);
      }

      const list = $("dirList");
      list.innerHTML = "";
      for (const d of data.dirs || []) {
        const b = document.createElement("button");
        b.type = "button";
        b.className = "dir-entry";
        b.textContent = `📁 ${d.name}`;
        b.onclick = () => loadDirBrowser(d.path);
        list.appendChild(b);
      }
      if (!data.dirs?.length) {
        list.innerHTML = `<div style="padding:10px;color:var(--muted);font-size:12px">没有子文件夹</div>`;
      }
    } catch (err) {
      showToast(err.message);
    }
  }

  // Drawer helpers
  function openDrawer() {
    $("sidebar").classList.add("open");
    $("drawerBackdrop").classList.remove("hidden");
  }
  function closeDrawer() {
    $("sidebar").classList.remove("open");
    $("drawerBackdrop").classList.add("hidden");
  }

  // Wire Event Listeners
  $("scanQrBtn").onclick = startQrScanner;
  $("closeQrBtn").onclick = stopQrScanner;

  $("pairCodeForm").onsubmit = async (e) => {
    e.preventDefault();
    const errEl = $("authError");
    errEl.classList.add("hidden");
    const serverUrl = normalizeServerUrl($("serverUrlInput").value || (!isNativeApp ? window.location.origin : ""));
    const code = $("pairCodeInput").value.trim();
    if (!serverUrl) {
      errEl.textContent = "请先填写电脑网关地址，或点击上方「扫一扫」";
      errEl.classList.remove("hidden");
      return;
    }
    if (!code) {
      errEl.textContent = "请输入电脑配对页显示的 6 位数字配对码";
      errEl.classList.remove("hidden");
      return;
    }
    try {
      const res = await fetch(`${serverUrl}/api/pair/exchange`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "配对失败");
      state.serverUrl = serverUrl;
      state.token = data.token;
      localStorage.setItem(SERVER_URL_KEY, serverUrl);
      localStorage.setItem(TOKEN_KEY, state.token);
      await initAuthedSession();
    } catch (err) {
      errEl.textContent = (err.message || "连接失败") + "（请确认电脑已启动 MultiCodex；局域网模式需放行防火墙）";
      errEl.classList.remove("hidden");
    }
  };

  $("tokenForm").onsubmit = async (e) => {
    e.preventDefault();
    const errEl = $("authError");
    errEl.classList.add("hidden");
    const raw = $("tokenInput").value.trim();
    if (!raw) return;

    const parsed = parsePairUrl(raw);
    const serverUrl = parsed?.serverUrl || normalizeServerUrl($("serverUrlInput").value || (!isNativeApp ? window.location.origin : ""));
    const tok = parsed?.token || raw;

    if (!serverUrl) {
      errEl.textContent = "请先填写电脑网关地址，或直接粘贴完整的配对链接";
      errEl.classList.remove("hidden");
      return;
    }
    state.serverUrl = serverUrl;
    state.token = tok;
    localStorage.setItem(SERVER_URL_KEY, serverUrl);
    localStorage.setItem(TOKEN_KEY, tok);
    try {
      await api("/api/status");
      await initAuthedSession();
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove("hidden");
    }
  };

  $("openDrawerBtn").onclick = openDrawer;
  $("closeDrawerBtn").onclick = closeDrawer;
  $("drawerBackdrop").onclick = closeDrawer;
  $("emptyPickBtn").onclick = openDrawer;

  $("newThreadBtn").onclick = () => {
    closeDrawer();
    openNewThreadModal();
  };
  $("emptyNewBtn").onclick = openNewThreadModal;
  $("closeNewModalBtn").onclick = () => $("newThreadModal").classList.add("hidden");
  $("cancelNewBtn").onclick = () => $("newThreadModal").classList.add("hidden");

  $("browseDirBtn").onclick = () => {
    const b = $("dirBrowser");
    b.classList.toggle("hidden");
    if (!b.classList.contains("hidden")) {
      loadDirBrowser($("newCwdInput").value || "");
    }
  };
  $("dirSelectBtn").onclick = () => {
    $("newCwdInput").value = state.dirBrowserPath;
    $("dirBrowser").classList.add("hidden");
  };

  $("confirmNewBtn").onclick = async () => {
    const btn = $("confirmNewBtn");
    btn.disabled = true;
    try {
      const res = await api("/api/threads", {
        method: "POST",
        body: {
          cwd: $("newCwdInput").value.trim() || undefined,
          model: $("newModelSelect").value || undefined,
          approvalPolicy: $("newApprovalSelect").value,
          sandbox: $("newSandboxSelect").value,
        },
      });
      $("newThreadModal").classList.add("hidden");
      await loadThreads();
      if (res.thread?.id) {
        await selectThread(res.thread.id);
      }
      showToast("已创建新会话");
    } catch (err) {
      showToast(err.message);
    } finally {
      btn.disabled = false;
    }
  };

  let searchDebounce = null;
  $("threadSearch").oninput = (e) => {
    clearTimeout(searchDebounce);
    searchDebounce = setTimeout(() => loadThreads(e.target.value), 300);
  };
  $("refreshThreadsBtn").onclick = () => loadThreads($("threadSearch").value);

  $("sendBtn").onclick = sendMessage;
  $("stopBtn").onclick = interruptCurrentTurn;

  $("promptInput").addEventListener("input", (e) => {
    e.target.style.height = "auto";
    e.target.style.height = Math.min(140, e.target.scrollHeight) + "px";
  });
  $("promptInput").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendMessage();
    }
  });

  $("fileInput").onchange = async (e) => {
    const picked = Array.from(e.target.files || []);
    e.target.value = "";
    if (!picked.length) return;
    const base = getApiBase();
    if (!base || !state.token) {
      showToast("请先连接电脑后再上传文件");
      return;
    }

    for (const file of picked) {
      try {
        showToast(`正在上传 ${file.name} (${formatBytes(file.size)})...`);
        const res = await fetch(
          `${base}/api/uploads/raw?filename=${encodeURIComponent(file.name)}`,
          {
            method: "POST",
            headers: {
              Authorization: `Bearer ${state.token}`,
              "Content-Type": file.type || "application/octet-stream",
              "X-Filename": encodeURIComponent(file.name),
            },
            body: file,
          },
        );
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.error || `上传失败 (${res.status})`);

        let previewUrl = null;
        if (data.isImage) {
          previewUrl = URL.createObjectURL(file);
        }
        state.attachments.push({
          path: data.path,
          filename: data.filename || file.name,
          size: data.size ?? file.size,
          isImage: Boolean(data.isImage),
          previewUrl,
        });
        renderAttachments();
        showToast(`已上传: ${file.name}`);
      } catch (err) {
        showToast(`上传 ${file.name} 失败: ${err.message}`);
      }
    }
  };

  // Click-to-copy WeChat contact pills
  document.querySelectorAll("[data-copy-wechat]").forEach((el) => {
    el.addEventListener("click", () => {
      const wx = el.getAttribute("data-copy-wechat");
      if (!wx) return;
      if (navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(wx).then(
          () => showToast(`已复制微信号: ${wx}`),
          () => showToast(`交流微信号: ${wx}`),
        );
      } else {
        showToast(`交流微信号: ${wx}`);
      }
    });
  });

  // Thread Menu Popover
  $("threadMoreBtn").onclick = (e) => {
    e.stopPropagation();
    $("threadMenu").classList.toggle("hidden");
  };
  document.addEventListener("click", () => $("threadMenu").classList.add("hidden"));

  $("reloadThreadBtn").onclick = () => {
    if (state.currentThreadId) selectThread(state.currentThreadId);
  };
  $("forkThreadBtn").onclick = async () => {
    if (!state.currentThreadId) return;
    try {
      showToast("正在分支会话...");
      const res = await api(`/api/threads/${encodeURIComponent(state.currentThreadId)}/fork`, {
        method: "POST",
        body: {},
      });
      await loadThreads();
      if (res.thread?.id) {
        await selectThread(res.thread.id);
      }
      showToast("分支会话创建成功");
    } catch (err) {
      showToast(err.message);
    }
  };
  $("unsubscribeThreadBtn").onclick = async () => {
    if (!state.currentThreadId) return;
    try {
      await api(`/api/threads/${encodeURIComponent(state.currentThreadId)}/unsubscribe`, {
        method: "POST",
        body: {},
      });
      showToast("已释放会话写入锁，现在可在电脑桌面端继续");
    } catch (err) {
      showToast(err.message);
    }
  };
  $("renameThreadBtn").onclick = async () => {
    if (!state.currentThreadId) return;
    const next = prompt("输入新的会话名称：", state.currentThread?.name || "");
    if (!next || !next.trim()) return;
    try {
      await api(`/api/threads/${encodeURIComponent(state.currentThreadId)}/rename`, {
        method: "POST",
        body: { name: next.trim() },
      });
      await loadThreads();
      showToast("已重命名");
    } catch (err) {
      showToast(err.message);
    }
  };
  $("archiveThreadBtn").onclick = async () => {
    if (!state.currentThreadId) return;
    if (!confirm("确定归档当前会话？")) return;
    try {
      await api(`/api/threads/${encodeURIComponent(state.currentThreadId)}/archive`, {
        method: "POST",
        body: {},
      });
      state.currentThreadId = null;
      state.currentThread = null;
      renderTimeline();
      await loadThreads();
      showToast("已归档");
    } catch (err) {
      showToast(err.message);
    }
  };

  $("switchServerBtn").onclick = () => {
    closeDrawer();
    showAuthScreen(true);
  };

  $("logoutBtn").onclick = () => {
    if (confirm("确定断开与电脑的配对？")) clearAuth();
  };

  // Android Hardware Back Button support in Capacitor
  if (window.Capacitor?.Plugins?.App?.addListener) {
    window.Capacitor.Plugins.App.addListener("backButton", () => {
      if (!$("qrScannerModal").classList.contains("hidden")) {
        stopQrScanner();
      } else if (!$("newThreadModal").classList.contains("hidden")) {
        $("newThreadModal").classList.add("hidden");
      } else if ($("sidebar").classList.contains("open")) {
        closeDrawer();
      } else {
        window.Capacitor.Plugins.App.minimizeApp?.();
      }
    });
  }

  // Boot
  const saved = readSavedCredentials();
  state.serverUrl = saved.serverUrl || "";
  if (saved.token && state.serverUrl) {
    state.token = saved.token;
    initAuthedSession().catch(() => showAuthScreen(true));
  } else {
    showAuthScreen(true);
  }
})();
