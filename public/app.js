(() => {
  const TOKEN_KEY = "multicodex_token_v1";
  const SERVER_URL_KEY = "multicodex_server_url_v1";
  const THEME_KEY = "multicodex_theme_v1";
  const LAST_DARK_THEME_KEY = "multicodex_last_dark_v1";
  const INITIAL_VISIBLE_ITEMS = 32;

  const isNativeApp = Boolean(
    window.Capacitor?.isNativePlatform?.() ||
      (window.location.hostname === "localhost" && !window.location.port),
  );

  const state = {
    serverUrl: null,
    token: null,
    theme: localStorage.getItem(THEME_KEY) || "dark",
    ws: null,
    wsReconnectTimer: null,
    status: null,
    models: [],
    threads: [],
    workspaces: [],
    threadCache: new Map(),
    currentThreadId: null,
    currentThread: null,
    visibleItemLimit: INITIAL_VISIBLE_ITEMS,
    activeTurns: {},
    pendingApprovals: [],
    turnDiffs: {},
    drafts: new Map(),
    session: 0,
    threadRead: 0,
    turnVersion: 0,
    listRead: 0,
    nextCursor: null,
    historyQuery: "",
    results: new Map(),
    socketReady: false,
    activityVersion: 0,
    dirBrowserPath: "",
    openCards: new Set(),
    closedCards: new Set(),
    qrStream: null,
    qrRaf: null,
  };

  const $ = (id) => document.getElementById(id);

  // Register Service Worker for browser PWA only (skip inside Capacitor native WebView)
  if (!isNativeApp && "serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js").catch(() => {});
  }

  // ===== Theme Management (Light / Dark / Pure Black OLED) =====
  function applyTheme(theme) {
    const valid = theme === "light" || theme === "oled" ? theme : "dark";
    state.theme = valid;
    if (valid !== "light") {
      localStorage.setItem(LAST_DARK_THEME_KEY, valid);
    }
    localStorage.setItem(THEME_KEY, valid);
    document.documentElement.setAttribute("data-theme", valid);

    const barColor = valid === "light" ? "#ffffff" : valid === "oled" ? "#000000" : "#0b0e14";
    const meta = $("themeColorMeta");
    if (meta) meta.setAttribute("content", barColor);

    const toggleBtn = $("themeToggleBtn");
    if (toggleBtn) {
      toggleBtn.textContent = valid === "light" ? "☀️" : valid === "oled" ? "🖤" : "🌙";
      toggleBtn.title = valid === "light" ? "当前浅色，点击切换深色" : "当前深色，点击切换浅色";
    }

    document.querySelectorAll(".theme-opt[data-theme-set]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-theme-set") === valid);
    });

    if (window.MultiCodexNative?.setTheme) {
      try { window.MultiCodexNative.setTheme(valid); } catch {}
    }
  }

  function toggleLightDark() {
    if (state.theme === "light") {
      const prevDark = localStorage.getItem(LAST_DARK_THEME_KEY) || "dark";
      applyTheme(prevDark);
    } else {
      applyTheme("light");
    }
  }

  // ===== URL & Format Helpers =====
  function normalizeServerUrl(raw) {
    let s = String(raw || "").trim();
    if (!s) return "";
    if (!/^https?:\/\//i.test(s)) s = "http://" + s;
    try {
      return new URL(s).origin;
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

  let toastTimer = null;
  function showToast(msg, duration = 2400) {
    const el = $("toast");
    el.textContent = msg;
    el.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add("hidden"), duration);
  }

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

    let work = text.replace(/```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
      const idx = codeBlocks.length;
      codeBlocks.push({ lang: lang || "text", code });
      return `@@CODEBLOCK_${idx}@@`;
    });

    work = escapeHtml(work);
    work = work.replace(/`([^`\n]+)`/g, '<code class="inline-code">$1</code>');
    work = work.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    work = work.replace(/\*([^*\n]+)\*/g, "<em>$1</em>");
    work = work.replace(
      /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
      '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>',
    );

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
      )}</span><button type="button" class="copy-code-btn" data-code="${encoded}">复制</button></div><pre><code>${escapeHtml(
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
        if (line.startsWith("+") && !line.startsWith("+++")) return `<span class="diff-line diff-add">${esc}</span>`;
        if (line.startsWith("-") && !line.startsWith("---")) return `<span class="diff-line diff-del">${esc}</span>`;
        if (line.startsWith("@@")) return `<span class="diff-line diff-hunk">${esc}</span>`;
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

  // ===== API Helper =====
  async function api(url, opts = {}) {
    const base = getApiBase();
    if (!base) throw new Error("请先设置或扫码连接电脑网关地址");
    const fullUrl = /^https?:\/\//i.test(url) ? url : `${base}${url}`;
    const headers = { ...(opts.headers || {}) };
    if (state.token) headers["Authorization"] = `Bearer ${state.token}`;
    if (opts.body && !(opts.body instanceof FormData) && !headers["Content-Type"]) {
      headers["Content-Type"] = "application/json";
    }
    const session = state.session;
    const res = await fetch(fullUrl, {
      ...opts,
      headers,
      body: opts.body && typeof opts.body !== "string" ? JSON.stringify(opts.body) : opts.body,
    });
    if (session !== state.session) throw new Error("连接已切换");
    if (res.status === 401) {
      clearAuth();
      throw new Error("登录令牌已失效，请重新配对");
    }
    const data = await res.json().catch(() => ({}));
    if (session !== state.session) throw new Error("连接已切换");
    if (!res.ok) {
      const err = new Error(data.error || `请求失败 (${res.status})`);
      err.status = res.status;
      err.code = data.code || null;
      throw err;
    }
    return data;
  }

  // ===== Auth & Pairing =====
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
      if (!isNativeApp) localStorage.setItem(SERVER_URL_KEY, window.location.origin);
      history.replaceState(null, "", window.location.pathname + window.location.search);
    }
    const savedToken = localStorage.getItem(TOKEN_KEY);
    const savedServer = localStorage.getItem(SERVER_URL_KEY) || (!isNativeApp ? window.location.origin : "");
    return { token: savedToken, serverUrl: savedServer };
  }

  function showAuthScreen(keepServerInput = true) {
    stopQrScanner();
    state.session++;
    state.listRead++;
    clearTimeout(state.wsReconnectTimer);
    clearTimeout(searchDebounce);
    state.socketReady = false;
    for (const draft of state.drafts.values()) releasePreviews(draft);
    state.drafts.clear();
    state.results.clear();
    state.threadCache.clear();
    state.turnDiffs = {};
    dirtyQueue.clear();
    state.threads = [];
    state.activeTurns = {};
    state.pendingApprovals = [];
    state.workspaces = [];
    state.nextCursor = null;
    state.status = null;
    $("threadSearch").value = "";
    $("newCwdInput").value = "";
    $("newThreadModal").classList.add("hidden");
    $("dirBrowser").classList.add("hidden");
    $("threadMenu").classList.add("hidden");
    $("toast").classList.add("hidden");
    $("tokenInput").value = "";
    $("pairCodeInput").value = "";
    $("approvalSelect").value = "on-request";
    state.models = [];
    renderModels();
    $("newApprovalSelect").value = "on-request";
    $("newSandboxSelect").value = "workspace-write";
    $("messagesWrap").replaceChildren();
    $("accountLabel").textContent = "连接中...";
    renderQuota({});
    renderApprovals();
    renderThreadList();
    setTaskView(false);
    resetSelection();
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

  // ===== In-App Camera QR Scanner =====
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

  // ===== WebSocket Real-Time Stream =====
  function setWsDot(cls, title) {
    const dot = $("wsStatusDot");
    dot.className = `status-dot ${cls}`;
    dot.title = title;
  }

  function connectWebSocket() {
    const wsUrl = getWsUrl();
    if (!state.token || !wsUrl) return;
    clearTimeout(state.wsReconnectTimer);
    state.socketReady = false;
    if (state.ws) {
      try { state.ws.close(); } catch {}
    }
    const ws = new WebSocket(wsUrl);
    state.ws = ws;
    setWsDot("warn", "连接中...");

    ws.onopen = () => {
      if (state.ws !== ws) return;
      ws.send(JSON.stringify({ type: "auth", token: state.token }));
    };

    ws.onmessage = (ev) => {
      if (state.ws !== ws) return;
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }

      if (msg.type === "hello") {
        state.socketReady = true;
        state.activityVersion++;
        setWsDot("ok", "实时连接正常");
        state.activeTurns = msg.payload?.activeTurns || {};
        state.pendingApprovals = msg.payload?.pendingApprovals || [];
        syncThreadListIndicators();
        renderApprovals();
        updateComposerRunState();
        if (state.currentThreadId) refreshThread(state.currentThreadId, true);
        return;
      }

      if (msg.type === "codex/status") {
        const st = msg.payload?.state;
        if (st === "ready") {
          setWsDot("ok", "Codex 已就绪");
          showToast("Codex 服务已恢复");
          loadStatus(true);
          if (state.currentThreadId) refreshThread(state.currentThreadId, true);
        } else if (st === "error" || st === "exited") {
          setWsDot("err", "Codex 引擎重启中...");
        }
        return;
      }

      if (msg.type === "codex/approvalRequest") {
        state.activityVersion++;
        const req = msg.payload;
        if (req && !state.pendingApprovals.some((a) => a.requestId === req.requestId)) {
          state.pendingApprovals.push(req);
          notifyUser("approval", "Codex 需要你的审批", threadTitle(req.params?.threadId));
        }
        renderApprovals();
        syncThreadListIndicators();
        return;
      }

      if (msg.type === "codex/approvalResolved") {
        state.activityVersion++;
        const reqId = msg.payload?.requestId;
        state.pendingApprovals = state.pendingApprovals.filter((a) => a.requestId !== reqId);
        renderApprovals();
        syncThreadListIndicators();
        return;
      }

      if (msg.type === "codex/notification") {
        handleCodexNotification(msg.method, msg.params || {});
      }
    };

    ws.onclose = (ev) => {
      if (state.ws !== ws) return;
      state.socketReady = false;
      renderTasks();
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

  // Re-establish suspended mobile sockets and reconcile output missed while away.
  function resumeConnection() {
    if (!state.token || document.hidden || $("appShell").classList.contains("hidden")) return;
    updateNotifyButton();
    connectWebSocket();
  }
  document.addEventListener("visibilitychange", resumeConnection);
  window.addEventListener("online", resumeConnection);

  const NOTIFY_KEY = "multicodex_task_reminders";
  function remindersEnabled() {
    return localStorage.getItem(NOTIFY_KEY) === "1";
  }

  function updateNotifyButton() {
    const enabled = remindersEnabled();
    const allowed = window.MultiCodexNative?.notificationsAllowed?.() ?? (window.Notification?.permission === "granted");
    $("notifyToggle").textContent = enabled
      ? (allowed ? "在线后台提醒已开启 · 关闭" : "通知权限未开启 · 重新设置")
      : "开启在线后台提醒";
    $("notifyToggle").setAttribute("aria-pressed", String(enabled && allowed));
  }

  $("notifyToggle").onclick = async () => {
    const native = window.MultiCodexNative;
    const allowed = native?.notificationsAllowed?.() ?? (window.Notification?.permission === "granted");
    if (remindersEnabled() && allowed) {
      localStorage.removeItem(NOTIFY_KEY);
    } else if (native?.requestTaskNotifications) {
      localStorage.setItem(NOTIFY_KEY, "1");
      if (!allowed) {
        native.requestTaskNotifications();
        showToast("如未弹出授权提示，请在系统设置中开启通知");
      }
    } else if (window.Notification?.requestPermission) {
      const permission = await Notification.requestPermission();
      if (permission === "granted") localStorage.setItem(NOTIFY_KEY, "1");
      else showToast("请在浏览器设置中开启通知权限");
    } else {
      showToast("当前浏览器不支持通知，请使用新版安卓客户端或 HTTPS");
    }
    updateNotifyButton();
  };
  window.addEventListener("focus", updateNotifyButton);

  function notifyUser(event, title, body) {
    if (!document.hidden) {
      showToast(body ? title + " · " + body : title, 3200);
      try { navigator.vibrate?.([60, 40, 60]); } catch {}
      return;
    }
    if (!remindersEnabled()) return;
    // Keep project names, commands and file paths off the lock screen.
    if (window.MultiCodexNative?.notifyTask) {
      window.MultiCodexNative.notifyTask(event);
    } else if (window.Notification?.permission === "granted") {
      const options = { body: "打开 MultiCodex 查看任务", icon: "/icon.svg" };
      if (navigator.serviceWorker?.controller) {
        navigator.serviceWorker.ready.then(reg => reg.showNotification(title, options)).catch(() => {});
      } else {
        try { new Notification(title, options); } catch {}
      }
    }
  }

  // ===== O(1) Incremental Streaming Engine =====
  const dirtyQueue = new Map(); // nodeKey -> { kind, turnId, item, replace }
  let flushTimer = null;

  function queuePatch(key, task) {
    const prev = dirtyQueue.get(key);
    if (prev && prev.replace) {
      task.replace = true;
    }
    dirtyQueue.set(key, task);
    if (!flushTimer) {
      flushTimer = setTimeout(flushDirtyPatches, 65);
    }
  }

  function isNearBottom() {
    const tl = $("timeline");
    return tl.scrollHeight - tl.scrollTop - tl.clientHeight < 130;
  }

  function scrollTimelineBottom() {
    const tl = $("timeline");
    tl.scrollTop = tl.scrollHeight;
  }

  function createElementFromHtml(html) {
    const tpl = document.createElement("template");
    tpl.innerHTML = html.trim();
    return tpl.content.firstElementChild;
  }

  function flushDirtyPatches() {
    flushTimer = null;
    if (!dirtyQueue.size || !state.currentThread) {
      dirtyQueue.clear();
      return;
    }

    const wrap = $("messagesWrap");
    const shouldScroll = isNearBottom();

    // Remove empty placeholder if present
    const emptyHint = wrap.querySelector(".empty-thread-hint");
    if (emptyHint) emptyHint.remove();

    for (const [key, task] of dirtyQueue.entries()) {
      const existing = wrap.querySelector(`[data-node-key="${CSS.escape(key)}"]`);

      if (task.kind === "status") {
        const turn = task.turn;
        if (turn.status === "inProgress") {
          if (!existing) {
            const el = createElementFromHtml(
              `<div class="turn-status-row" data-node-key="${escapeHtml(key)}"><span class="pulse-dot"></span><span>Codex 正在电脑上执行中...</span></div>`,
            );
            if (el) wrap.appendChild(el);
          }
        } else {
          if (existing) existing.remove();
          if (turn.error) {
            const errKey = `err:${turn.id}`;
            if (!wrap.querySelector(`[data-node-key="${CSS.escape(errKey)}"]`)) {
              const el = createElementFromHtml(
                `<div class="error-banner" data-node-key="${escapeHtml(errKey)}">执行出错: ${escapeHtml(
                  turn.error.message || JSON.stringify(turn.error),
                )}</div>`,
              );
              if (el) wrap.appendChild(el);
            }
          }
        }
        continue;
      }

      if (task.kind === "diff") {
        const html = buildTurnDiffHtml(task.turnId, task.diff);
        const nextEl = createElementFromHtml(html);
        if (!nextEl) continue;
        if (existing) existing.replaceWith(nextEl);
        else insertBeforeActiveStatus(wrap, task.turnId, nextEl);
        continue;
      }

      if (task.kind === "item") {
        const item = task.item;
        // Fast O(1) text-only patch for streaming items that already exist in DOM!
        if (existing && !task.replace) {
          if (item.type === "agentMessage") {
            existing.innerHTML = renderMarkdown(item.text || "");
            continue;
          }
          if (item.type === "plan") {
            const body = existing.querySelector(".tool-body");
            if (body) { body.innerHTML = renderMarkdown(item.text || ""); continue; }
          }
          if (item.type === "commandExecution") {
            const body = existing.querySelector(".tool-body");
            if (body) { body.textContent = item.aggregatedOutput || "(无输出)"; continue; }
          }
          if (item.type === "reasoning") {
            const body = existing.querySelector(".tool-body");
            const txt =
              (Array.isArray(item.summary) ? item.summary.join("\n") : "") ||
              (Array.isArray(item.content) ? item.content.join("\n") : "");
            if (body) { body.textContent = txt; continue; }
          }
          if (item.type === "fileChange" && (!item.changes || !item.changes.length)) {
            const body = existing.querySelector(".tool-body");
            if (body) { body.textContent = item._streamOutput || ""; continue; }
          }
        }

        const html = buildThreadItemHtml(task.turnId, item);
        if (!html) continue;
        const nextEl = createElementFromHtml(html);
        if (!nextEl) continue;
        if (existing) {
          existing.replaceWith(nextEl);
        } else {
          insertBeforeActiveStatus(wrap, task.turnId, nextEl);
        }
      }
    }

    dirtyQueue.clear();
    if (shouldScroll) scrollTimelineBottom();
  }

  function insertBeforeActiveStatus(wrap, turnId, el) {
    const statusNode = wrap.querySelector(`[data-node-key="${CSS.escape("status:" + turnId)}"]`);
    if (statusNode) wrap.insertBefore(el, statusNode);
    else wrap.appendChild(el);
  }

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

  function handleCodexNotification(method, params) {
    if (method === "account/rateLimits/updated") {
      renderQuota(params.rateLimits || params);
      return;
    }

    const threadId = params.threadId;
    if (threadId && threadId === state.currentThreadId &&
        (method === "turn/started" || method === "turn/completed")) {
      state.turnVersion++;
    }

    if (method === "turn/started") {
      const turnId = params.turn?.id || params.turnId;
      if (threadId && turnId) {
        state.activityVersion++;
        state.results.delete(threadId);
        state.activeTurns[threadId] = { threadId, turnId, startedAt: Date.now() };
        if (threadId === state.currentThreadId) {
          const turn = ensureTurnInCurrent(turnId);
          if (turn) {
            turn.status = "inProgress";
            queuePatch(`status:${turnId}`, { kind: "status", turnId, turn });
          }
        }
        syncThreadListIndicators();
        updateComposerRunState();
      }
      return;
    }

    if (method === "turn/completed") {
      if (threadId) {
        const finishedId = params.turn?.id || params.turnId;
        if (finishedId && state.activeTurns[threadId]?.turnId &&
            state.activeTurns[threadId].turnId !== finishedId) return;
        state.activityVersion++;
        delete state.activeTurns[threadId];
        const status = params.turn?.status === "interrupted" ? "interrupted"
          : params.turn?.error || params.turn?.status === "failed" ? "failed" : "completed";
        const label = { interrupted: "已中断", failed: "失败", completed: "已完成" }[status];
        const title = threadTitle(threadId);
        state.results.delete(threadId);
        state.results.set(threadId, { status, label, title, time: Date.now() });
        if (state.results.size > 40) state.results.delete(state.results.keys().next().value);
        notifyUser(status, "Codex 任务" + label, title);
        if (threadId === state.currentThreadId && state.currentThread) {
          const turnId = params.turn?.id || params.turnId;
          const turn = state.currentThread.turns?.find((t) => t.id === turnId);
          if (turn) {
            turn.status = status;
            if (params.turn?.error) turn.error = params.turn.error;
            else if (status !== "completed") turn.error = { message: label };
            queuePatch(`status:${turnId}`, { kind: "status", turnId, turn });
          }
          state.threadCache.set(threadId, state.currentThread);
        } else {
          state.threadCache.delete(threadId);
        }
        syncThreadListIndicators();
        updateComposerRunState();
        loadStatus(true).catch(() => {});
      }
      return;
    }

    if (method === "thread/name/updated" && threadId) {
      const nextName = params.threadName || params.name;
      const t = state.threads.find((x) => x.id === threadId);
      if (t) t.name = nextName;
      if (state.currentThread && state.currentThread.id === threadId) {
        state.currentThread.name = nextName;
        $("activeTitle").textContent = nextName || state.currentThread.preview || "未命名会话";
      }
      renderThreadList();
      return;
    }

    if (!threadId || threadId !== state.currentThreadId || !state.currentThread) return;

    const turnId = params.turnId || state.activeTurns[threadId]?.turnId || "live";
    const turn = ensureTurnInCurrent(turnId);
    if (!turn) return;

    if (method === "item/started" && params.item) {
      const idx = turn.items.findIndex((i) => i.id === params.item.id);
      const merged = idx >= 0 ? { ...turn.items[idx], ...params.item } : params.item;
      if (idx >= 0) turn.items[idx] = merged;
      else turn.items.push(merged);
      queuePatch(`item:${turnId}:${merged.id}`, { kind: "item", turnId, item: merged, replace: true });
      return;
    }

    if (method === "item/completed" && params.item) {
      const idx = turn.items.findIndex((i) => i.id === params.item.id);
      const merged = idx >= 0 ? { ...turn.items[idx], ...params.item } : params.item;
      if (idx >= 0) turn.items[idx] = merged;
      else turn.items.push(merged);
      queuePatch(`item:${turnId}:${merged.id}`, { kind: "item", turnId, item: merged, replace: true });
      return;
    }

    if (method === "item/agentMessage/delta") {
      const item = ensureItemInTurn(turn, params.itemId, { type: "agentMessage", text: "" });
      item.text = (item.text || "") + (params.delta || "");
      queuePatch(`item:${turnId}:${item.id}`, { kind: "item", turnId, item, replace: false });
      return;
    }

    if (method === "item/plan/delta") {
      const item = ensureItemInTurn(turn, params.itemId, { type: "plan", text: "" });
      item.text = (item.text || "") + (params.delta || "");
      queuePatch(`item:${turnId}:${item.id}`, { kind: "item", turnId, item, replace: false });
      return;
    }

    if (method === "item/reasoning/summaryTextDelta") {
      const item = ensureItemInTurn(turn, params.itemId, { type: "reasoning", summary: [], content: [] });
      const sIdx = Number(params.summaryIndex || 0);
      if (!Array.isArray(item.summary)) item.summary = [];
      item.summary[sIdx] = (item.summary[sIdx] || "") + (params.delta || "");
      queuePatch(`item:${turnId}:${item.id}`, { kind: "item", turnId, item, replace: false });
      return;
    }

    if (method === "item/reasoning/textDelta") {
      const item = ensureItemInTurn(turn, params.itemId, { type: "reasoning", summary: [], content: [] });
      if (!Array.isArray(item.content)) item.content = [""];
      const last = Math.max(0, item.content.length - 1);
      item.content[last] = (item.content[last] || "") + (params.delta || "");
      queuePatch(`item:${turnId}:${item.id}`, { kind: "item", turnId, item, replace: false });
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
      queuePatch(`item:${turnId}:${item.id}`, { kind: "item", turnId, item, replace: false });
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
      queuePatch(`item:${turnId}:${item.id}`, { kind: "item", turnId, item, replace: false });
      return;
    }

    if (method === "turn/diff/updated") {
      state.turnDiffs[turnId] = params.diff || "";
      queuePatch(`diff:${turnId}`, { kind: "diff", turnId, diff: state.turnDiffs[turnId] });
    }
  }

  // ===== Data Loading =====
  async function loadStatus(silent = false) {
    try {
      const version = state.activityVersion;
      const data = await api("/api/status");
      state.status = data;
      state.models = (data.models || []).filter((m) => !m.hidden);
      if (version === state.activityVersion) {
        state.activeTurns = data.activeTurns || {};
        state.pendingApprovals = data.pendingApprovals || [];
      }

      const email = data.account?.account?.email || "本机 Codex";
      const plan = data.account?.account?.planType ? ` (${data.account.account.planType})` : "";
      $("accountLabel").textContent = email + plan;

      renderModels();
      renderQuota(data.rateLimits?.rateLimits || data.rateLimits);
      renderApprovals();
      syncThreadListIndicators();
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
    const pills = [];
    for (const [id, label, window] of [["5h", "5h", rl?.primary], ["7d", "7d", rl?.secondary]]) {
      const used = window?.usedPercent;
      const available = Number.isFinite(used);
      const percent = available ? Math.max(0, Math.min(100, used)) : 0;
      const reset = window?.resetsAt ? new Date(window.resetsAt * 1000).toLocaleString("zh-CN", {
        month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit",
      }) : "";
      $("quota" + id).textContent = available
        ? (reset ? reset + " 重置 · " : "") + percent + "%" : "—";
      $("quota" + id + "Bar").style.width = percent + "%";
      if (available) pills.push(label + " " + percent + "%");
    }
    $("quotaPill").textContent = "已用 " + pills.join(" · ");
    $("quotaPill").classList.toggle("hidden", !pills.length);
  }

  async function loadThreads(searchTerm = $("threadSearch").value, more = false) {
    const query = searchTerm.trim();
    const cursor = more && query === state.historyQuery ? state.nextCursor : null;
    if (more && !cursor) return;
    const request = ++state.listRead;
    const version = state.activityVersion;
    try {
      const q = new URLSearchParams({ limit: "50" });
      if (query) q.set("searchTerm", query);
      if (cursor) q.set("cursor", cursor);
      const res = await api("/api/threads?" + q);
      if (request !== state.listRead || query !== $("threadSearch").value.trim()) return;
      state.historyQuery = query;
      const pages = cursor ? state.threads.concat(res.data || []) : res.data || [];
      state.threads = [...new Map(pages.map(t => [t.id, t])).values()];
      state.nextCursor = res.nextCursor && res.nextCursor !== cursor ? res.nextCursor : null;
      state.workspaces = [...new Set([...(cursor ? state.workspaces : []), ...(res.workspaces || [])])];
      if (version === state.activityVersion) {
        if (res.activeTurns) state.activeTurns = res.activeTurns;
        if (res.pendingApprovals) state.pendingApprovals = res.pendingApprovals;
      }
      renderThreadList();
      renderApprovals();
      updateComposerRunState();
    } catch (err) {
      if (request === state.listRead) showToast(err.message);
    }
  }

  function threadTitle(id) {
    const thread = state.threads.find(t => t.id === id) || state.threadCache.get(id);
    return thread?.name || thread?.preview || (id ? "会话 " + id.slice(-6) : "电脑会话");
  }

  function setTaskView(show) {
    $("threadList").classList.toggle("hidden", show);
    $("historySearch").classList.toggle("hidden", show);
    $("taskList").classList.toggle("hidden", !show);
    $("historyTab").setAttribute("aria-pressed", String(!show));
    $("taskTab").setAttribute("aria-pressed", String(show));
    $("notifyToggle").classList.toggle("hidden", !show);
    if (show) {
      updateNotifyButton();
      renderTasks();
    }
  }

  function renderTasks() {
    const list = $("taskList");
    const waiting = new Set(state.pendingApprovals.map(a => a.params?.threadId).filter(Boolean));
    const running = Object.keys(state.activeTurns).filter(id => !waiting.has(id));
    const total = waiting.size + running.length;
    $("taskTab").textContent = total ? "任务 (" + total + ")" : "任务";
    if (list.classList.contains("hidden")) return;
    const frag = document.createDocumentFragment();
    function heading(title) {
      const h = document.createElement("h3");
      h.className = "task-heading";
      h.textContent = title;
      frag.appendChild(h);
    }
    function row(id, label, type, result) {
      const btn = document.createElement("button");
      btn.className = "thread-item task-row";
      btn.type = "button";
      const title = document.createElement("span");
      title.className = "thread-item-title";
      title.textContent = result?.title || threadTitle(id);
      const meta = document.createElement("span");
      meta.className = "task-label " + type;
      meta.textContent = label;
      btn.append(title, meta);
      btn.onclick = () => { closeDrawer(); selectThread(id); };
      frag.appendChild(btn);
    }
    if (!state.socketReady) heading("连接中断，以下为上次同步的状态");
    if (waiting.size) heading("待审批 · " + waiting.size);
    for (const id of waiting) row(id, "查看审批", "waiting");
    if (running.length) heading("运行中 · " + running.length);
    for (const id of running) {
      const start = state.activeTurns[id].startedAt;
      row(id, start ? new Date(start).toLocaleTimeString("zh-CN", {hour:"2-digit", minute:"2-digit"}) + " 开始" : "执行中", "running");
    }
    const recent = [...state.results].reverse().filter(([id]) => !waiting.has(id) && !state.activeTurns[id]);
    if (recent.length) heading("最近结果 · 本次连接");
    for (const [id, result] of recent) {
      const time = new Date(result.time).toLocaleTimeString("zh-CN", {hour:"2-digit", minute:"2-digit"});
      row(id, result.label + " · " + time, result.status, result);
    }
    if (!total && !recent.length) heading("暂无任务，发送指令后可在这里查看进度");
    list.replaceChildren(frag);
  }

  $("historyTab").onclick = () => setTaskView(false);
  $("taskTab").onclick = () => setTaskView(true);

  function updateDrawerBadge() {
    renderTasks();
    const totalPending = state.pendingApprovals.length;
    const badge = $("drawerBadge");
    if (totalPending > 0) {
      badge.textContent = String(totalPending);
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }
  }

  // O(1) update of active/running/approval dots without rebuilding sidebar DOM
  function syncThreadListIndicators() {
    updateDrawerBadge();
    const list = $("threadList");
    list.querySelectorAll(".thread-item[data-tid]").forEach((btn) => {
      const tid = btn.dataset.tid;
      btn.classList.toggle("active", tid === state.currentThreadId);
      const slot = btn.querySelector(".thread-dot-slot");
      if (!slot) return;
      const isRunning = Boolean(state.activeTurns[tid]);
      const hasApproval = state.pendingApprovals.some((a) => a.params?.threadId === tid);
      slot.innerHTML = hasApproval
        ? '<span class="warn-dot" title="等待审批"></span>'
        : isRunning
        ? '<span class="pulse-dot" title="运行中"></span>'
        : "";
    });
  }

  function renderThreadList() {
    const list = $("threadList");
    updateDrawerBadge();

    if (!state.threads.length && !state.nextCursor) {
      list.innerHTML = `<div style="padding:20px;text-align:center;color:var(--muted);font-size:13px">暂无会话，点击上方新建</div>`;
      return;
    }

    const frag = document.createDocumentFragment();
    for (const t of state.threads) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `thread-item${t.id === state.currentThreadId ? " active" : ""}`;
      btn.dataset.tid = t.id;
      const isRunning = Boolean(state.activeTurns[t.id]);
      const hasApproval = state.pendingApprovals.some((a) => a.params?.threadId === t.id);
      const title = t.name || t.preview || "未命名会话";

      btn.innerHTML = `
        <div class="thread-item-top">
          <span class="thread-item-title">${escapeHtml(title)}</span>
          <span class="thread-dot-slot">${hasApproval ? '<span class="warn-dot" title="等待审批"></span>' : isRunning ? '<span class="pulse-dot" title="运行中"></span>' : ""}</span>
        </div>
        <div class="thread-item-meta">
          <span class="cwd-tag">${escapeHtml(shortFolder(t.cwd))}</span>
          <span>${escapeHtml(formatRelTime(t.updatedAt))}</span>
        </div>
      `;
      frag.appendChild(btn);
    }
    list.innerHTML = "";
    if (state.nextCursor) {
      const more = document.createElement("button");
      more.type = "button";
      more.className = "btn small";
      more.id = "moreThreads";
      more.textContent = "加载更多会话";
      more.onclick = async () => {
        more.disabled = true;
        try { await loadThreads($("threadSearch").value, true); }
        finally { more.disabled = false; }
      };
      frag.appendChild(more);
    }
    list.appendChild(frag);
  }

  function resetSelection() {
    state.currentThread = null;
    state.currentThreadId = null;
    state.threadRead++;
    dirtyQueue.clear();
    hideLockBanner();
    $("activeTitle").textContent = "MultiCodex";
    $("activeCwd").textContent = "请选择或新建一个电脑会话";
    $("threadMoreBtn").classList.add("hidden");
    renderFullTimeline(false);
    restoreComposer();
  }

  async function selectThread(threadId, forceRefresh = false) {
    if (threadId === state.currentThreadId) return refreshThread(threadId, true);
    state.currentThreadId = threadId;
    state.currentThread = forceRefresh ? null : state.threadCache.get(threadId) || null;
    state.visibleItemLimit = INITIAL_VISIBLE_ITEMS;
    state.openCards.clear();
    state.closedCards.clear();
    dirtyQueue.clear();
    hideLockBanner();
    restoreComposer();
    syncThreadListIndicators();
    $("emptyState").classList.add("hidden");
    $("messagesWrap").classList.remove("hidden");
    $("threadMoreBtn").classList.remove("hidden");
    applyThreadHeader(state.currentThread || state.threads.find(t => t.id === threadId) || {});
    if (state.currentThread) renderFullTimeline(true);
    else $("messagesWrap").textContent = "正在同步桌面端会话…";
    await refreshThread(threadId, Boolean(state.currentThread));
  }

  async function refreshThread(threadId, keepPosition) {
    const request = ++state.threadRead;
    const turnVersion = state.turnVersion;
    const version = state.activityVersion;
    try {
      const data = await api("/api/threads/" + encodeURIComponent(threadId));
      if (request !== state.threadRead || state.currentThreadId !== threadId) return;
      // A turn started or ended while this older snapshot was in flight.
      if (turnVersion !== state.turnVersion) return refreshThread(threadId, keepPosition);
      const fresh = data.thread || data;
      const timeline = $("timeline");
      const scrollBottom = !keepPosition || isNearBottom();
      const offset = timeline.scrollTop;
      dirtyQueue.clear();
      state.threadCache.set(threadId, fresh);
      state.currentThread = fresh;
      if (version === state.activityVersion) {
        if (data.activeTurn) state.activeTurns[threadId] = data.activeTurn;
        else delete state.activeTurns[threadId];
      }
      if (!keepPosition) applyThreadHeader(fresh);
      else {
        $("activeTitle").textContent = fresh.name || fresh.preview || "未命名会话";
        $("activeCwd").textContent = fresh.cwd || "";
      }
      renderFullTimeline(scrollBottom);
      if (!scrollBottom) timeline.scrollTop = offset;
      syncThreadListIndicators();
      updateComposerRunState();
      renderApprovals();
    } catch (err) {
      if (request !== state.threadRead) return;
      if (!state.currentThread) $("messagesWrap").textContent = "同步失败，请在右上角菜单中刷新会话";
      showToast(err.message);
    }
  }

  function applyThreadHeader(t) {
    $("activeTitle").textContent = t.name || t.preview || "未命名会话";
    $("activeCwd").textContent = t.cwd || "";
    $("modelSelect").value = t.model || "";
  }

  function isCardOpen(cardId, defaultOpen = false) {
    if (state.openCards.has(cardId)) return true;
    if (state.closedCards.has(cardId)) return false;
    return defaultOpen;
  }

  function buildTurnDiffHtml(turnId, diff) {
    const diffKey = `diff:${turnId}`;
    return `
      <details class="tool-card" data-node-key="${escapeHtml(diffKey)}" data-card-id="${escapeHtml(diffKey)}"${
        isCardOpen(diffKey, false) ? " open" : ""
      }>
        <summary>
          <span class="tool-icon">±</span>
          <span class="tool-title">本轮汇总代码变更 (Unified Diff)</span>
          <span class="tool-badge ok">Diff</span>
        </summary>
        <div class="tool-body">${renderUnifiedDiff(diff)}</div>
      </details>
    `;
  }

  function buildThreadItemHtml(turnId, item) {
    if (!item || !item.type) return "";
    const nodeKey = `item:${turnId}:${item.id || item.type}`;

    if (item.type === "userMessage") {
      const chunks = [];
      for (const c of item.content || []) {
        if (c.type === "text" && c.text) chunks.push(escapeHtml(c.text));
        else if (c.type === "localImage" || c.type === "image") {
          chunks.push(`<span class="msg-user-img-tag">🖼 图片附件</span>`);
        }
      }
      return `<div class="msg-user" data-node-key="${escapeHtml(nodeKey)}">${chunks.join("\n")}</div>`;
    }

    if (item.type === "agentMessage") {
      return `<div class="msg-agent" data-node-key="${escapeHtml(nodeKey)}">${renderMarkdown(item.text || "")}</div>`;
    }

    const cardId = nodeKey;

    if (item.type === "plan") {
      return `
        <details class="tool-card" data-node-key="${escapeHtml(nodeKey)}" data-card-id="${escapeHtml(cardId)}"${isCardOpen(cardId, true) ? " open" : ""}>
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
        <details class="tool-card" data-node-key="${escapeHtml(nodeKey)}" data-card-id="${escapeHtml(cardId)}"${isCardOpen(cardId, false) ? " open" : ""}>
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
        <details class="tool-card" data-node-key="${escapeHtml(nodeKey)}" data-card-id="${escapeHtml(cardId)}"${isCardOpen(cardId, st === "inProgress") ? " open" : ""}>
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
                  `<div style="margin-bottom:8px"><strong style="color:var(--indigo)">${escapeHtml(c.path)}</strong>\n${renderUnifiedDiff(
                    c.diff || "",
                  )}</div>`,
              )
              .join("")
          : escapeHtml(item._streamOutput || "");
      return `
        <details class="tool-card" data-node-key="${escapeHtml(nodeKey)}" data-card-id="${escapeHtml(cardId)}"${isCardOpen(cardId, false) ? " open" : ""}>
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
        <details class="tool-card" data-node-key="${escapeHtml(nodeKey)}" data-card-id="${escapeHtml(cardId)}"${isCardOpen(cardId, false) ? " open" : ""}>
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
        <details class="tool-card" data-node-key="${escapeHtml(nodeKey)}" data-card-id="${escapeHtml(cardId)}"${isCardOpen(cardId, false) ? " open" : ""}>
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

  // Full windowed render (only used on thread open / load-more, NEVER during streaming!)
  function renderFullTimeline(scrollBottom = false) {
    const wrap = $("messagesWrap");
    if (!state.currentThread) {
      $("emptyState").classList.remove("hidden");
      wrap.classList.add("hidden");
      return;
    }

    const turns = state.currentThread.turns || [];
    // Walk backwards and stop before formatting off-screen Markdown and tool logs.
    const entries = [];
    let hasEarlier = false;
    function add(html) {
      if (!html) return true;
      if (entries.length === state.visibleItemLimit) {
        hasEarlier = true;
        return false;
      }
      entries.push(html);
      return true;
    }
    outer: for (let i = turns.length - 1; i >= 0; i--) {
      const turn = turns[i];
      const id = escapeHtml(turn.id);
      if (turn.status === "inProgress") {
        if (!add('<div class="turn-status-row" data-node-key="status:' + id + '"><span class="pulse-dot"></span><span>Codex 正在电脑上执行中...</span></div>')) break;
      } else if (turn.error || ["failed", "interrupted"].includes(turn.status)) {
        const reason = turn.error?.message || (turn.status === "interrupted" ? "已中断" : "执行失败");
        if (!add('<div class="error-banner" data-node-key="err:' + id + '">' + escapeHtml(reason) + '</div>')) break;
      }
      const diff = state.turnDiffs[turn.id];
      if (diff && !add(buildTurnDiffHtml(turn.id, diff))) break;
      const items = turn.items || [];
      for (let j = items.length - 1; j >= 0; j--) {
        if (!add(buildThreadItemHtml(turn.id, items[j]))) break outer;
      }
    }
    entries.reverse();

    if (entries.length === 0) {
      wrap.innerHTML = `<div class="empty-thread-hint" style="padding:28px 12px;text-align:center;color:var(--muted);font-size:13px">新会话已准备就绪，在下方输入指令或点 📎 上传文件让电脑上的 Codex 开始干活吧。</div>`;
      return;
    }

    const prefix = hasEarlier
      ? '<button type="button" class="btn small load-more-btn" data-load-more="1">↑ 加载更早的记录</button>'
      : "";
    wrap.innerHTML = prefix + entries.join("\n");

    if (scrollBottom) scrollTimelineBottom();
  }

  // ===== Event Delegation on Timeline & Thread List (Zero per-item listener overhead!) =====
  $("messagesWrap").addEventListener("click", (e) => {
    const copyBtn = e.target.closest(".copy-code-btn");
    if (copyBtn) {
      const code = decodeURIComponent(copyBtn.dataset.code || "");
      navigator.clipboard?.writeText(code).then(() => {
        copyBtn.textContent = "已复制";
        setTimeout(() => (copyBtn.textContent = "复制"), 1400);
      });
      return;
    }
    const moreBtn = e.target.closest("[data-load-more]");
    if (moreBtn) {
      const tl = $("timeline");
      const oldHeight = tl.scrollHeight;
      const oldTop = tl.scrollTop;
      state.visibleItemLimit += 40;
      renderFullTimeline(false);
      tl.scrollTop = oldTop + tl.scrollHeight - oldHeight;
    }
  });

  $("messagesWrap").addEventListener(
    "toggle",
    (e) => {
      const det = e.target;
      if (det && det.matches && det.matches("details.tool-card[data-card-id]")) {
        const cid = det.dataset.cardId;
        if (!cid) return;
        if (det.open) {
          state.openCards.add(cid);
          state.closedCards.delete(cid);
        } else {
          state.closedCards.add(cid);
          state.openCards.delete(cid);
        }
      }
    },
    true,
  );

  $("threadList").addEventListener("click", (e) => {
    const item = e.target.closest(".thread-item[data-tid]");
    if (!item) return;
    closeDrawer();
    selectThread(item.dataset.tid);
  });

  // ===== Interactive Approvals =====
  function renderApprovals() {
    const tray = $("approvalTray");
    const items = [...state.pendingApprovals].sort((a, b) =>
      Number(b.params?.threadId === state.currentThreadId) - Number(a.params?.threadId === state.currentThreadId)
    );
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
          btn.onclick = () => respondApproval(req.requestId, { decision: btn.dataset.dec });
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
          btn.onclick = () => respondApproval(req.requestId, { decision: btn.dataset.dec });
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
            respondApproval(
              req.requestId,
              sc === "deny" ? { permissions: {}, scope: "turn" } : { permissions: granted, scope: sc },
            );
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

      if (p.threadId) {
        const source = document.createElement("button");
        source.className = "approval-source";
        source.textContent = "来自 " + threadTitle(p.threadId);
        source.onclick = () => selectThread(p.threadId);
        card.prepend(source);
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
      state.activityVersion++;
      state.pendingApprovals = state.pendingApprovals.filter((a) => a.requestId !== requestId);
      renderApprovals();
      syncThreadListIndicators();
      showToast("已提交审批");
    } catch (err) {
      showToast(err.message);
    }
  }

  // ===== Composer & Attachments =====
  // In-memory drafts stay with their original conversation, including async uploads.
  function draftFor(id = state.currentThreadId) {
    if (!state.drafts.has(id)) {
      state.drafts.set(id, { text: "", attachments: [], sending: false, uploading: false, approval: "on-request" });
    }
    return state.drafts.get(id);
  }

  function releasePreviews(draft) {
    for (const file of draft.attachments) {
      if (file.previewUrl) URL.revokeObjectURL(file.previewUrl);
    }
  }

  function restoreComposer() {
    const input = $("promptInput");
    input.value = draftFor().text;
    $("approvalSelect").value = draftFor().approval;
    input.style.height = "auto";
    if (input.value) input.style.height = Math.min(132, input.scrollHeight) + "px";
    renderAttachments();
    updateComposerRunState();
  }

  function updateComposerRunState() {
    const draft = draftFor();
    $("sendBtn").disabled = draft.sending || draft.uploading;
    $("sendBtn").textContent = draft.uploading ? "上传中" : draft.sending ? "发送中" : "发送";
    $("promptInput").readOnly = draft.sending;
    $("approvalSelect").disabled = draft.sending;
    $("fileInput").disabled = draft.sending || draft.uploading;
    const running = Boolean(state.currentThreadId && state.activeTurns[state.currentThreadId]);
    $("stopBtn").classList.toggle("hidden", !running);
  }

  function renderAttachments() {
    const strip = $("attachmentStrip");
    const draft = draftFor();
    if (!draft.attachments.length) {
      strip.classList.add("hidden");
      strip.innerHTML = "";
      return;
    }
    strip.classList.remove("hidden");
    strip.innerHTML = "";
    draft.attachments.forEach((a, idx) => {
      const chip = document.createElement("div");
      chip.className = "attach-chip";
      const thumb =
        a.isImage && a.previewUrl
          ? `<img src="${a.previewUrl}" alt="" />`
          : `<span class="attach-file-icon">${fileIconFor(a.filename)}</span>`;
      chip.innerHTML = `${thumb}<div class="attach-meta"><span class="attach-name">${escapeHtml(
        a.filename,
      )}</span><span class="attach-size">${escapeHtml(formatBytes(a.size))}</span></div><button type="button" title="移除">✕</button>`;
      chip.querySelector("button").onclick = () => {
        if (draft.sending) return;
        draft.attachments.splice(idx, 1);
        if (a.previewUrl) URL.revokeObjectURL(a.previewUrl);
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

  function showLockBanner() {
    const lb = $("lockBanner");
    lb.classList.remove("hidden");
    lb.innerHTML = `
      <div class="approval-card">
        <div class="approval-head"><span>🔒 该会话正被电脑 Codex 桌面端打开占用</span></div>
        <div class="approval-reason">Codex 桌面端会锁定正在打开的会话写入权。点下方「分支继续」可保留完整上下文并立刻发送；或在电脑上退出 Codex 桌面端后原会话续写。</div>
        <div class="approval-actions">
          <button id="autoForkSendBtn" class="btn primary">⑂ 分支继续并立即发送</button>
          <button id="dismissLockBtn" class="btn">取消</button>
        </div>
      </div>
    `;
    $("dismissLockBtn").onclick = hideLockBanner;
    $("autoForkSendBtn").onclick = () => {
      hideLockBanner();
      sendMessage({ autoForkIfLocked: true });
    };
  }

  async function sendMessage(opts = {}) {
    const id = state.currentThreadId;
    const draft = draftFor(id);
    if (draft.sending || draft.uploading) return;
    const text = draft.text.trim();
    if (!text && !draft.attachments.length) return;
    if (!id) {
      openNewThreadModal();
      showToast("请先选择或新建一个会话");
      return;
    }
    const session = state.session;
    draft.sending = true;
    updateComposerRunState();
    hideLockBanner();
    try {
      const res = await api("/api/threads/" + encodeURIComponent(id) + "/turn", {
        method: "POST",
        body: {
          text,
          images: draft.attachments.filter(a => a.isImage).map(a => a.path),
          files: draft.attachments.filter(a => !a.isImage).map(({ path, filename, size }) => ({ path, filename, size })),
          model: $("modelSelect").value || undefined,
          effort: $("effortSelect").value || undefined,
          approvalPolicy: $("approvalSelect").value || undefined,
          autoForkIfLocked: Boolean(opts.autoForkIfLocked),
        },
      });
      releasePreviews(draft);
      draft.text = "";
      draft.attachments = [];
      if (res.forked && res.forkedThread?.id) {
        const fork = res.forkedThread;
        state.threadCache.set(fork.id, fork);
        if (state.currentThreadId === id) selectThread(fork.id);
        loadThreads();
        showToast("已从桌面会话分支并发送");
      }
    } catch (err) {
      if (session !== state.session) return;
      if (state.currentThreadId === id && err.code === "THREAD_LOCKED_BY_DESKTOP") showLockBanner();
      else showToast(threadTitle(id) + " · " + err.message);
    } finally {
      draft.sending = false;
      if (draft === state.drafts.get(state.currentThreadId)) restoreComposer();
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

  // ===== New Thread Modal & Windows Directory Browser =====
  function openNewThreadModal() {
    $("newThreadModal").classList.remove("hidden");
    $("dirBrowser").classList.add("hidden");
    const cwdInput = $("newCwdInput");
    if (!cwdInput.value && state.workspaces.length > 0) cwdInput.value = state.workspaces[0];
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

  // ===== Drawer + Touch Edge Swipe Gestures =====
  function openDrawer() {
    $("sidebar").classList.add("open");
    $("drawerBackdrop").classList.remove("hidden");
  }
  function closeDrawer() {
    $("sidebar").classList.remove("open");
    $("drawerBackdrop").classList.add("hidden");
  }

  let touchStartX = 0;
  let touchStartY = 0;
  let swipeTracking = false;
  document.addEventListener(
    "touchstart",
    (e) => {
      if (e.touches.length !== 1) return;
      const t = e.touches[0];
      touchStartX = t.clientX;
      touchStartY = t.clientY;
      const drawerOpen = $("sidebar").classList.contains("open");
      swipeTracking = drawerOpen || touchStartX <= 30;
    },
    { passive: true },
  );
  document.addEventListener(
    "touchend",
    (e) => {
      if (!swipeTracking || !e.changedTouches.length) return;
      swipeTracking = false;
      const t = e.changedTouches[0];
      const dx = t.clientX - touchStartX;
      const dy = Math.abs(t.clientY - touchStartY);
      if (dy > 60) return;
      const drawerOpen = $("sidebar").classList.contains("open");
      if (!drawerOpen && touchStartX <= 30 && dx > 52) openDrawer();
      else if (drawerOpen && dx < -56) closeDrawer();
    },
    { passive: true },
  );

  // ===== Wire Event Listeners =====
  $("themeToggleBtn").onclick = toggleLightDark;
  document.querySelectorAll(".theme-opt[data-theme-set]").forEach((btn) => {
    btn.addEventListener("click", () => applyTheme(btn.getAttribute("data-theme-set")));
  });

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
    const serverUrl =
      parsed?.serverUrl || normalizeServerUrl($("serverUrlInput").value || (!isNativeApp ? window.location.origin : ""));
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
    if (!b.classList.contains("hidden")) loadDirBrowser($("newCwdInput").value || "");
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
        if (!state.currentThreadId && state.drafts.has(null)) {
          state.drafts.set(res.thread.id, state.drafts.get(null));
          state.drafts.delete(null);
        }
        draftFor(res.thread.id).approval = $("newApprovalSelect").value;
        await selectThread(res.thread.id, true);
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

  $("approvalSelect").onchange = e => { draftFor().approval = e.target.value; };
  $("sendBtn").onclick = () => sendMessage();
  $("stopBtn").onclick = interruptCurrentTurn;

  $("promptInput").addEventListener("input", (e) => {
    draftFor().text = e.target.value;
    e.target.style.height = "auto";
    e.target.style.height = Math.min(132, e.target.scrollHeight) + "px";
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

    const draft = draftFor();
    const session = state.session;
    draft.uploading = true;
    updateComposerRunState();
    for (const file of picked) {
      try {
        showToast(`正在上传 ${file.name} (${formatBytes(file.size)})...`);
        const res = await fetch(`${base}/api/uploads/raw?filename=${encodeURIComponent(file.name)}`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${state.token}`,
            "Content-Type": file.type || "application/octet-stream",
            "X-Filename": encodeURIComponent(file.name),
          },
          body: file,
        });
        const data = await res.json().catch(() => ({}));
        if (session !== state.session) return;
        if (!res.ok) throw new Error(data.error || `上传失败 (${res.status})`);

        if (![...state.drafts.values()].includes(draft)) return;
        const previewUrl = data.isImage ? URL.createObjectURL(file) : null;
        draft.attachments.push({
          path: data.path,
          filename: data.filename || file.name,
          size: data.size ?? file.size,
          isImage: Boolean(data.isImage),
          previewUrl,
        });
        if (draft === draftFor()) renderAttachments();
        showToast("已上传 " + file.name);
      } catch (err) {
        if (session !== state.session) return;
        showToast("上传 " + file.name + " 失败 · " + err.message);
      }
    }
    draft.uploading = false;
    if (draft === draftFor()) updateComposerRunState();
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
    if (state.currentThreadId) selectThread(state.currentThreadId, true);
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
      if (res.thread?.id) await selectThread(res.thread.id, true);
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
      const id = state.currentThreadId;
      await api("/api/threads/" + encodeURIComponent(id) + "/archive", {
        method: "POST",
        body: {},
      });
      state.threadCache.delete(id);
      state.results.delete(id);
      if (state.drafts.has(id)) releasePreviews(state.drafts.get(id));
      state.drafts.delete(id);
      if (state.currentThreadId === id) resetSelection();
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

  // Android Hardware Back Button support
  if (window.Capacitor?.Plugins?.App?.addListener) {
    window.Capacitor.Plugins.App.addListener("backButton", () => {
      if (!$("qrScannerModal").classList.contains("hidden")) stopQrScanner();
      else if (!$("newThreadModal").classList.contains("hidden")) $("newThreadModal").classList.add("hidden");
      else if ($("sidebar").classList.contains("open")) closeDrawer();
      else window.Capacitor.Plugins.App.minimizeApp?.();
    });
  }

  // Boot
  applyTheme(state.theme);
  const saved = readSavedCredentials();
  state.serverUrl = saved.serverUrl || "";
  if (saved.token && state.serverUrl) {
    state.token = saved.token;
    initAuthedSession().catch(() => showAuthScreen(true));
  } else {
    showAuthScreen(true);
  }
})();
