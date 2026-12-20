// 財務總部「可留言版」（claude.ai artifact）資料層。
// artifact 頁面不能直接連 Apps Script，改用檢視者自己的 Google 試算表連接器讀寫同一份試算表。
// 介面和網頁版 data.js 一樣（db 集合、報價），index.html 不用分兩套。不需要存取碼。
(function(){
  const SID = "__HQ_SID__", SERVER = "Google Sheets";
  const COLS = ["trades","accounts","prices","strategy","settings","playbooks","orders","balances","networth","entries","messages","holdings","recon","strategylog"];   // 12/14：和網頁版一樣讀全部 db_ 分頁（原本少了銀行對帳 recon、策略改動紀錄 strategylog）
  const QUOTES = "工作表1!A2:G200";   // 12/16 G 欄＝名稱
  const LS_CACHE = "hq-cache", LS_QUEUE = "hq-queue-art";
  const POLL_MS = 300000;
  const ls = {
    get(k){ try { return localStorage.getItem(k); } catch(e){ return null; } },
    set(k,v){ try { localStorage.setItem(k,v); } catch(e){} }
  };
  const real = window.claude;
  let mcpP = null;
  const getMcp = () => mcpP || (mcpP = (real && real.use ? real.use("mcp") : Promise.resolve(null)).catch(()=>null));

  let data = {}, quotes = [], pulledAt = 0, pulling = null, denied = false;
  let queue = [];
  // 12/21：剛寫進試算表的，在那之前就開始的讀取不一定讀得到 → 讀完補套用（同網頁版），不然畫面會短暫退回舊值
  let sent = [];
  try { queue = JSON.parse(ls.get(LS_QUEUE) || "[]") || []; } catch(e){ queue = []; }
  const colL = {}, docL = {};
  const clone = o => JSON.parse(JSON.stringify(o));
  const colOf = c => (data[c] = data[c] || {});
  // 12/17 Tony：每次記餘額都要分開對帳。同一天再記一次會蓋掉同一列，被蓋掉的舊值留在 hist（最多 10 筆），對帳才能一次一次分開看
  function keepHist(cur, d){
    if (!cur || cur.amount == null || d.amount == null || (cur.date || "") !== (d.date || "")) return d;
    const h = (Array.isArray(cur.hist) ? cur.hist : []).filter(x => x && x.at).slice(), at = cur.updatedAt || "";
    if (Number(cur.amount) !== Number(d.amount) && at && !h.some(x => x.at === at)) h.push({amount:cur.amount, at, src:cur.src || ""});
    if (h.length) d.hist = h.slice(-10); else delete d.hist;
    return d;
  }
  function applyOp(op){
    const c = colOf(op.col);
    if (op.op === "delete") delete c[op.id];
    else if (op.op === "update" && c[op.id]) c[op.id] = op.col === "balances" ? keepHist(c[op.id], Object.assign({}, c[op.id], op.data)) : Object.assign({}, c[op.id], op.data);
    else c[op.id] = op.col === "balances" ? keepHist(c[op.id], Object.assign({}, op.data)) : Object.assign({}, op.data);
  }
  function docSnap(col, id){ const o = data[col] && data[col][id]; return { id, exists: !!o, data: () => o ? clone(o) : undefined, metadata:{fromCache:false} }; }
  function colSnap(col, fromCache){ const c = data[col] || {}; const docs = Object.keys(c).map(id => ({ id, exists:true, data: () => clone(c[id]) })); return { docs, size: docs.length, empty: !docs.length, metadata:{fromCache: !!fromCache} }; }
  function emit(col, fromCache){
    (colL[col] || []).forEach(fn => { try { fn(colSnap(col, fromCache)); } catch(e){ console.error(e); } });
    Object.keys(docL).forEach(k => { const i = k.indexOf("/"); if (k.slice(0,i) !== col) return; docL[k].forEach(fn => { try { fn(docSnap(col, k.slice(i+1))); } catch(e){ console.error(e); } }); });
  }
  const emitAll = fromCache => { const s = new Set([...Object.keys(data), ...Object.keys(colL), ...Object.keys(docL).map(k=>k.split("/")[0])]); s.forEach(c => emit(c, fromCache)); };

  try { const c = JSON.parse(ls.get(LS_CACHE) || "null"); if (c && c.collections){ data = c.collections; quotes = c.quotes || []; } } catch(e){}
  window.hqQuoteRows = () => quotes;   // 12/16：報價列（含 G 欄名稱）給頁面一開就讀名稱（台股個股命名規則）
  queue.forEach(applyOp);

  // ---- 連接器呼叫 ----
  const payloadOf = r => { let p = r && r.payload; if (typeof p === "string"){ try { p = JSON.parse(p); } catch(e){} }
    if (p && p.content && !p.values) p = p.content;   // 有些版本多包一層
    return p || {}; };
  async function call(tool, input){
    const mcp = await getMcp(); if (!mcp) throw {code:"no_mcp"};
    return payloadOf(await mcp.callTool(SERVER, tool, input, {cache:false}));
  }
  const valuesOf = async range => { const p = await call("get_values", {spreadsheetId:SID, range}); return Array.isArray(p.values) ? p.values : []; };
  function explain(e){
    const c = e && e.code;
    if (c === "no_mcp") return "這個畫面不能用連接器，請在 Claude 裡開啟這個頁面";
    if (c === "not_in_manifest" || c === "approval_required"){ denied = true; return "需要你允許這個頁面使用 Google 試算表，點這裡重試"; }
    if (c === "server_not_connected" || c === "needs_reauth") return "Google 試算表連接器沒有連上，請到 Claude 設定重新連接";
    return "連不上資料，稍後自動重試";
  }

  // ---- 讀：每張 db_ 工作表各讀一次 ----
  async function pull(){
    if (pulling) return pulling;
    const t0 = Date.now();
    pulling = (async () => {
      try {
        const next = {};
        const res = await Promise.all(COLS.map(c => valuesOf("db_" + c + "!A2:B").then(v => [c, v], e => { if (e && e.code === "tool_error") return [c, null]; throw e; })));
        res.forEach(([c, rows]) => { if (!rows) { if (data[c]) next[c] = data[c]; return; }
          const m = next[c] = {}; rows.forEach(r => { const id = r && r[0] != null ? String(r[0]) : ""; if (!id) return; let d = {}; try { d = JSON.parse(r[1] || "{}"); } catch(e){} delete d.id; m[id] = d; }); });
        let q = quotes; try { q = (await valuesOf(QUOTES)).filter(r => r && r[0]); } catch(e){}
        data = next; quotes = q; pulledAt = Date.now(); denied = false;
        sent = sent.filter(o => Date.now() - o._done < 10 * 60000); sent.filter(o => o._done >= t0).forEach(applyOp);   // 補套用後才存快取
        ls.set(LS_CACHE, JSON.stringify({collections:data, quotes, at:new Date().toISOString()}));
        queue.forEach(applyOp);
        emitAll(false); badge();
      } catch(e){ badge(explain(e)); }
      finally { pulling = null; }
    })();
    return pulling;
  }

  // ---- 寫：先改畫面，再一筆一筆寫回試算表。每筆寫入前重新讀該表 A 欄找列號，避免和網頁版互相蓋錯列 ----
  let flushT = null, flushing = false, retryMs = 3000;
  const LOCAL_ONLY = {prices:1};   // 報價快取只留在這個畫面，不寫回試算表（一次幾十筆，太慢；顧問讀的是 工作表1）
  function enqueue(op){
    if (LOCAL_ONLY[op.col]){ applyOp(op); emit(op.col, false); return Promise.resolve(); }
    applyOp(op); queue.push(op); ls.set(LS_QUEUE, JSON.stringify(queue));
    emit(op.col, false);
    clearTimeout(flushT); flushT = setTimeout(flush, 60);
    return Promise.resolve();
  }
  async function writeOne(op){
    const sh = "db_" + op.col, id = String(op.id);
    const ids = (await valuesOf(sh + "!A2:A")).map(r => r && r[0] != null ? String(r[0]) : "");
    let i = ids.indexOf(id);
    if (op.op === "delete"){ if (i >= 0) await call("batch_clear_values", {spreadsheetId:SID, ranges:[sh + "!A" + (i+2) + ":C" + (i+2)]}); return; }
    let d = Object.assign({}, op.data || {});
    if ((op.op === "update" || op.col === "balances") && i >= 0){ let cur = {}, at = ""; try { const v = (await valuesOf(sh + "!B" + (i+2) + ":C" + (i+2)))[0] || []; cur = JSON.parse(v[0] || "{}"); at = v[1] || ""; } catch(e){}
      if (op.col === "balances"){ const prev = Object.assign({}, cur, {updatedAt: cur.updatedAt || at}); d = keepHist(prev, op.op === "update" ? Object.assign({}, cur, d) : d); }   // 以試算表上的值為準（不是手機上的）
      else d = Object.assign(cur, d); }
    delete d.id;
    if (i < 0){ i = ids.indexOf(""); if (i < 0) i = ids.length; }   // 新資料：先補空列，沒有空列就接在最後
    const row = i + 2;
    await call("update_values", {spreadsheetId:SID, range: sh + "!A" + row + ":C" + row, values:[[id, JSON.stringify(d), new Date().toISOString()]]});
  }
  async function flush(){
    if (flushing || !queue.length) return;
    flushing = true;
    try {
      // 一筆失敗不擋後面的：失敗的留在佇列，稍後重試
      let failed = [], lastErr = null;
      const todo = queue.slice();
      for (const op of todo){
        try { await writeOne(op); op._done = Date.now(); sent.push(op); } catch(e){ lastErr = e; failed.push(op); if (!(e && e.code === "tool_error")){ failed = failed.concat(todo.slice(todo.indexOf(op)+1)); break; } }
        queue = queue.filter(o => o !== op).concat(); ls.set(LS_QUEUE, JSON.stringify(failed.concat(queue.filter(o => todo.indexOf(o) < 0))));
      }
      queue = failed.concat(queue.filter(o => todo.indexOf(o) < 0)); ls.set(LS_QUEUE, JSON.stringify(queue));
      if (queue.length){ badge("有 " + queue.length + " 筆還沒存到雲端：" + explain(lastErr)); if (!denied){ setTimeout(flush, retryMs); retryMs = Math.min(retryMs * 2, 60000); } }
      else { retryMs = 3000; badge(); }
    } finally { flushing = false; }
  }
  const newId = () => { const a = "abcdefghijklmnopqrstuvwxyz0123456789"; let s = ""; const b = crypto.getRandomValues(new Uint8Array(20)); b.forEach(x => s += a[x % 36]); return s; };

  const db = {
    collection(col){
      return {
        onSnapshot(fn, err){ (colL[col] = colL[col] || []).push(fn); setTimeout(() => { if (data[col] || pulledAt) fn(colSnap(col, !pulledAt)); }, 0); return () => { colL[col] = colL[col].filter(f => f !== fn); }; },
        async add(d){ const id = newId(); await enqueue({op:"set", col, id, data: clone(d)}); return {id}; },
        doc(id){
          id = String(id);
          return {
            id,
            set: d => enqueue({op:"set", col, id, data: clone(d)}),
            update: d => enqueue({op:"update", col, id, data: clone(d)}),
            delete: () => enqueue({op:"delete", col, id}),
            async get(){ return docSnap(col, id); },
            onSnapshot(fn){ const k = col + "/" + id; (docL[k] = docL[k] || []).push(fn); setTimeout(() => fn(docSnap(col, id)), 0); return () => { docL[k] = docL[k].filter(f => f !== fn); }; }
          };
        }
      };
    }
  };
  const mcpShim = {
    async callTool(server, tool, args, opts){
      const force = opts && opts.cache && opts.cache.refresh;
      if (force || Date.now() - pulledAt > 5 * 60000) await pull();
      return { payload: { values: quotes }, cache: { storedAt: pulledAt || Date.now() } };
    }
  };
  // 個股歷史收盤（「價格歷史」工作表 A 代號｜B JSON），交易頁點「走勢」才讀
  let histP = null, histAt = 0;
  window.hqHist = async sym => {
    if (!histP || Date.now()-histAt > 5*60e3){ histAt = Date.now(); histP = valuesOf("'價格歷史'!A2:B1000"); histP.catch(()=>{ histP = null; }); }   // 年化一次要問二十幾檔：整張表 5 分鐘內只讀一次
    const v = await histP; const r = v.find(x=>String(x[0]).trim()===sym); return r ? JSON.parse(r[1]||"{}") : {};   // 12/14：讀不到要丟錯（同網頁版 12/08），不然年化會把「缺期初股價」寫進 settings/xirr
  };
  // 12/14 除息日曆（「除息日曆」工作表 A 代號｜B JSON）：網頁版走 Apps Script ?divcal=1，這一版沒有 → 用連接器直接讀同一張表（原本 artifact 版完全沒有日曆，00981A 已調整金額看不到）
  window.hqDivCal = async () => {
    try { const v = await valuesOf("'除息日曆'!A2:B300"), cal = {};
      v.forEach(r=>{ const s = String(r[0]||"").trim(); if (!s || !r[1]) return; try { cal[s] = JSON.parse(r[1]); } catch(e){} });
      return Object.keys(cal).length ? {ok:true, cal} : null; }
    catch(e){ return null; }
  };
  // 頁面的 claude.use(...) 在這一版會被改寫成 __hq.use(...)
  window.__hq = { async use(name){ if (name === "db") return db; if (name === "mcp") return mcpShim; if (name === "dictation" && real && real.use) return real.use("dictation").catch(()=>null); return null; } };

  let badgeEl = null;
  function badge(text){
    if (!badgeEl){
      badgeEl = document.createElement("div");
      badgeEl.style.cssText = "position:fixed;left:50%;transform:translateX(-50%);top:calc(6px + env(safe-area-inset-top,0px));z-index:50;max-width:92vw;font:600 12px -apple-system,sans-serif;background:var(--warn,#b7791f);color:var(--panel,#fff);padding:4px 10px;border-radius:999px;cursor:pointer";
      badgeEl.addEventListener("click", () => { denied = false; pull().then(flush); });
      document.body.appendChild(badgeEl);
    }
    badgeEl.textContent = text || ""; badgeEl.hidden = !text;
  }
  function start(){
    pull().then(flush);
    setInterval(() => { if (!document.hidden && !denied) pull().then(flush); }, POLL_MS);
    document.addEventListener("visibilitychange", () => { if (!document.hidden && !denied && Date.now() - pulledAt > 60000) pull(); });
  }
  if (document.body) start(); else document.addEventListener("DOMContentLoaded", start);
})();
