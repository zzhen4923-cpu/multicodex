import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { chromium, webkit } from "playwright-core";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

let browser;
before(async () => {
  const channel = process.env.BROWSER_CHANNEL || (process.platform === "win32" ? "msedge" : "chromium");
  browser = process.env.TEST_ENGINE === "webkit"
    ? await webkit.launch({ headless: true, executablePath: process.env.WEBKIT_PATH || undefined })
    : await chromium.launch({ channel, headless: true });
});
after(() => browser?.close());

function thread(id, text) {
  return { id, name: "项目 " + id, cwd: "/dev/" + id, updatedAt: 1700000000,
    turns: [{ id: "turn-" + id, status: "completed", items: [{ type: "agentMessage", id: "item", text }] }] };
}

async function fixture(t, options = {}) {
  const page = await browser.newPage({ viewport: {width:390, height:844}, serviceWorkers: "block" });
  page.setDefaultTimeout(5000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  t.after(async () => { await page.close(); assert.deepEqual(errors, []); });
  const db = { A: thread("A","初始内容"), B: thread("B","第二个项目"), C: thread("C","末页") };
  const env = { page, db, sent: [], sockets: [], activeTurns: {}, pendingApprovals: [], reads: 0 };
  await page.routeWebSocket("**/ws", ws => {
    ws.onMessage(() => {
      env.sockets.push(ws);
      ws.send(JSON.stringify({ type:"hello", payload:{activeTurns:env.activeTurns,pendingApprovals:env.pendingApprovals} }));
    });
  });
  await page.route("**/*", async route => {
    const req = route.request();
    const {pathname, searchParams} = new URL(req.url());
    const json = data => route.fulfill({json:data});
    if (pathname === "/api/status") return json({
      activeTurns:env.activeTurns,pendingApprovals:env.pendingApprovals,
      rateLimits:{primary:{usedPercent:35,resetsAt:1780000000},secondary:{usedPercent:48}},
    });
    if (pathname === "/api/threads") {
      const page2 = searchParams.get("cursor") === "two";
      const term = searchParams.get("searchTerm");
      const ids = page2 ? ["B","C"] : ["A","B"];
      return json({data:ids.filter(id=>!term || term===id).map(id=>db[id]),nextCursor:page2?null:"two"});
    }
    if (pathname === "/api/uploads/raw") {
      if (env.upload) await env.upload;
      return json({filename:"demo.txt",path:"/uploads/demo.txt",size:12});
    }
    if (pathname.startsWith("/api/threads/")) {
      const id = pathname.split("/")[3];
      if (req.method() === "POST") {
        env.sent.push({id,...req.postDataJSON()});
        if (env.send) await env.send;
        if (env.fail) return route.fulfill({status:409,json:{error:"忙碌",code:env.fail}});
        return json({turn:{id:"new"}});
      }
      env.reads++;
      const snapshot = structuredClone(db[id]);
      if (env.read) await env.read;
      return json({thread:snapshot,activeTurn:env.activeTurns[id] || null});
    }
    if (pathname === "/app.js" && options.measure) {
      const js = readFileSync("public/app.js","utf8").replace("function buildThreadItemHtml(turnId, item) {",
        "function buildThreadItemHtml(turnId, item) { window.formatted = (window.formatted || 0) + 1;");
      return route.fulfill({contentType:"application/javascript",body:js});
    }
    if (["/","/app.js","/styles.css","/vendor/jsQR.js","/icon.svg","/apple-touch-icon.png","/manifest.json"].includes(pathname)) {
      return route.fulfill({path:resolve("public",pathname === "/" ? "index.html" : pathname.slice(1))});
    }
    return route.abort();
  });
  await page.goto("http://localhost:8787/" + (options.login ? "" : "#token=test"));
  if (options.login) {
    await page.waitForSelector("#authScreen");
    await page.click(".token-details summary");
    await page.fill("#tokenInput", "test");
    await page.click("#tokenForm button");
  }
  await page.waitForSelector("#wsStatusDot.ok");
  await page.waitForSelector('[data-tid="A"]',{state:"attached"});
  env.pick = async id => {
    await page.click("#openDrawerBtn");
    await page.click("#historyTab");
    await page.click('[data-tid="' + id + '"]');
    await page.waitForSelector("#messagesWrap .msg-agent");
  };
  env.event = (method,threadId,turn) => env.sockets.at(-1).send(JSON.stringify({
    type:"codex/notification",method,params:{threadId,turn}
  }));
  return env;
}

test("切换项目时上传中的文件和草稿仍归原会话", async t => {
  const f = await fixture(t);
  const p = f.page;
  await f.pick("A");
  await p.fill("#promptInput","A 的草稿");
  await p.selectOption("#approvalSelect","never");
  let done;
  f.upload = new Promise(resolve => { done = resolve; });
  await p.setInputFiles("#fileInput",{name:"demo.txt",mimeType:"text/plain",buffer:Buffer.from("hello")});
  assert.ok(await p.isDisabled("#sendBtn"));
  await f.pick("B");
  assert.equal(await p.inputValue("#promptInput"),"");
  assert.equal(await p.inputValue("#approvalSelect"),"on-request");
  done();
  await p.waitForSelector("#toast:text('已上传')");
  assert.ok(await p.isHidden("#attachmentStrip"));
  await p.fill("#promptInput","仅发 B");
  await p.click("#sendBtn");
  await p.waitForFunction(()=>!document.querySelector("#promptInput").value);
  assert.deepEqual(f.sent[0].files,[]);
  assert.equal(f.sent[0].id,"B");
  await f.pick("A");
  assert.equal(await p.inputValue("#promptInput"),"A 的草稿");
  assert.equal(await p.inputValue("#approvalSelect"),"never");
  assert.match(await p.innerText("#attachmentStrip"),/demo.txt/);
  await p.click("#sendBtn");
  await p.waitForSelector("#attachmentStrip",{state:"hidden"});
  assert.equal(f.sent[1].files[0].filename,"demo.txt");
});

test("迟到的发送失败不覆盖另一个会话，分支发送采用修改后的内容", async t => {
  const f = await fixture(t);
  const p = f.page;
  await f.pick("A");
  let done;
  f.send = new Promise(resolve => {done=resolve;});
  f.fail = "THREAD_LOCKED_BY_DESKTOP";
  await p.fill("#promptInput","A");
  await p.click("#sendBtn");
  await f.pick("B");
  await p.fill("#promptInput","B");
  done();
  await p.waitForSelector("#toast:text('忙碌')");
  assert.equal(await p.inputValue("#promptInput"),"B");
  assert.ok(await p.isHidden("#lockBanner"));
  await f.pick("A");
  assert.equal(await p.inputValue("#promptInput"),"A");
  await p.click("#sendBtn");
  await p.waitForSelector("#autoForkSendBtn");
  f.fail = null;
  await p.fill("#promptInput","修改后");
  await p.click("#autoForkSendBtn");
  await p.waitForFunction(()=>!document.querySelector("#promptInput").value);
  assert.equal(f.sent.at(-1).text,"修改后");
  assert.equal(f.sent.at(-1).autoForkIfLocked,true);
});

test("重连补齐同条消息的新内容，更新运行状态和审批", async t => {
  const f = await fixture(t);
  const p = f.page;
  await f.pick("A");
  await p.fill("#promptInput","不丢草稿");
  f.db.A = thread("A","断线后的最终回答");
  f.activeTurns = {B:{turnId:"turn-B"}};
  f.pendingApprovals = [{requestId:9,method:"item/commandExecution/requestApproval",params:{threadId:"B",command:"npm test"}}];
  await f.sockets[0].close({code:1000});
  await p.waitForSelector("#wsStatusDot.err",{state:"attached"});
  await p.waitForSelector(".msg-agent:has-text('断线后的最终回答')");
  assert.equal(await p.inputValue("#promptInput"),"不丢草稿");
  assert.match(await p.innerText(".approval-source"),/项目 B/);
  await p.click("#openDrawerBtn");
  await p.click("#taskTab");
  assert.equal(await p.locator(".task-row").count(),1);
  await p.click(".task-row");
  await p.waitForSelector("#stopBtn");
  assert.equal(await p.innerText("#activeTitle"),"项目 B");
});

test("区分其他会话失败、当前中断及正常完成", async t => {
  const f = await fixture(t);
  const p = f.page;
  await f.pick("A");
  f.event("turn/completed","B",{id:"turn-B",status:"failed"});
  await p.waitForSelector("#toast:text('任务失败')");
  f.event("turn/completed","A",{id:"turn-A",status:"interrupted"});
  await p.waitForSelector("#toast:text('已中断')");
  f.event("turn/completed","C",{id:"turn-C",status:"completed"});
  await p.waitForSelector("#toast:text('已完成')");
  await p.click("#openDrawerBtn");
  await p.click("#taskTab");
  for (const type of ["failed","interrupted","completed"]) assert.equal(await p.locator(".task-label."+type).count(),1);
});

test("2000 条历史只格式化可视窗口及一条探测记录", async t => {
  const f = await fixture(t,{measure:true});
  const p = f.page;
  f.db.A.turns = Array.from({length:2000},(_,i)=>({...thread("A","记录"+i).turns[0],id:"t"+i}));
  await f.pick("A");
  assert.equal(await p.locator(".msg-agent").count(),32);
  assert.equal(await p.evaluate(()=>window.formatted),33);
  assert.equal(await p.locator(".msg-agent").last().innerText(),"记录1999");
  await p.click("[data-load-more]");
  assert.equal(await p.locator(".msg-agent").count(),72);
});

test("分页去重、按项目搜索、额度和切换电脑清理", async t => {
  const f = await fixture(t);
  const p = f.page;
  await f.pick("A");
  await p.fill("#promptInput","原电脑草稿");
  await p.click("#openDrawerBtn");
  await p.click("#moreThreads");
  await p.waitForSelector('[data-tid="C"]');
  assert.equal(await p.locator("#threadList .thread-item").count(),3);
  assert.match(await p.innerText("#quota5h"),/重置.*35%/);
  await p.fill("#threadSearch","B");
  await p.waitForFunction(()=>document.querySelectorAll("#threadList .thread-item").length===1);
  await p.click("#switchServerBtn");
  await p.waitForSelector("#authScreen");
  assert.equal(await p.inputValue("#promptInput"),"");
  assert.equal(await p.innerText("#messagesWrap"),"");
});

test("后台提醒仅在启用时发送状态，不带项目内容", async t => {
  const f = await fixture(t);
  const p = f.page;
  await p.evaluate(() => {
    window.events = [];
    window.MultiCodexNative = {
      notificationsAllowed: () => true,
      requestTaskNotifications: () => {},
      notifyTask: (...args) => window.events.push(args),
    };
    Object.defineProperty(document,"hidden",{value:true, configurable:true});
  });
  await p.click("#openDrawerBtn");
  await p.click("#taskTab");
  f.event("turn/completed","A",{status:"failed"});
  await p.waitForSelector(".task-label.failed");
  assert.deepEqual(await p.evaluate(()=>window.events),[]);
  await p.click("#notifyToggle");
  f.event("turn/completed","B",{status:"interrupted"});
  await p.waitForSelector(".task-label.interrupted");
  assert.deepEqual(await p.evaluate(()=>window.events),[["interrupted"]]);
});

test("首次进入和切换任务，窄屏无横向溢出", async t => {
  const f = await fixture(t);
  const p = f.page;
  await p.setViewportSize({width:360,height:740});
  await p.click("#openDrawerBtn");
  await p.click("#taskTab");
  f.event("turn/started","A",{id:"ta"});
  f.event("turn/started","B",{id:"tb"});
  f.sockets[0].send(JSON.stringify({type:"codex/approvalRequest",payload:{
    requestId:"9",method:"item/commandExecution/requestApproval",params:{threadId:"B",command:"npm test"}
  }}));
  await p.waitForSelector(".task-label.waiting");
  assert.equal(await p.locator(".task-row").count(),2);
  assert.equal(await p.locator("#sidebar").evaluate(el=>el.scrollWidth<=el.clientWidth),true);
  if (process.env.PREVIEW_DIR) {
    await p.waitForSelector("#toast",{state:"hidden"});
    await p.screenshot({path:resolve(process.env.PREVIEW_DIR,"tasks.png")});
  }
});

test("首次配对后重新同步，迟到的旧快照不能覆盖已完成的回答", async t => {
  const f = await fixture(t,{login:true});
  const p = f.page;
  await f.pick("A");
  let done;
  f.read = new Promise(resolve => { done = resolve; });
  const refresh = p.waitForRequest("**/api/threads/A");
  await p.click("#threadMoreBtn");
  await p.click("#reloadThreadBtn");
  await refresh;
  f.db.A = thread("A","完整结果");
  f.event("turn/completed","A",{id:"turn-A",status:"completed"});
  await p.waitForSelector("#toast:text('任务已完成')");
  done();
  await p.waitForSelector(".msg-agent:has-text('完整结果')");
  assert.ok(f.reads >= 3);
});
