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
  queue.forEach(o => { if (!o.t) o.t = o._t || Date.parse(o.data && o.data.updatedAt) || 1; });   // 改版前就排隊的：用當時的時間；查不到時間的當成最舊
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

  // ==== 補傳比對（12/26）開始：data.js、artifact/data.js、Safe.js 三處同一份，改一處要三處一起改 ====
  // 起因：12/24 有一台裝置把 12/10 沒傳出去的舊淨值補傳上來，蓋掉較新的正確值（以前是後到的直接蓋）。
  // 規則：
  //   1. 程式算出來的整份結果（HQ_AUTO）：只比時間。算的時間比雲端那份的寫入時間早 → 不寫。
  //   2. 手工資料：先比內容。雲端還是「改之前手機看到的那份」→ 照寫；雲端已被別人改過 → 較晚改的留下，另一份進「補傳衝突」。
  //   3. 一列放很多檔的（HQ_UNITS）分開比，不同檔的修改兩邊都留。
  //   4. 沒帶修改時間的寫入（舊版 APP、伺服器自己寫的）照舊直接寫。
  var HQ_AUTO = {networth:1, holdings:1, prices:1, "settings/shownEstimate":1, "settings/xirr":1, "settings/bootlog":1, "settings/diag":1};
  var HQ_UNITS = {playbooks:{symbols:1}, "settings/orderPlaced":{items:1}, "settings/closeReportGoals":{}};
  var HQ_NOCMP = {id:1, hist:1, updatedAt:1, lastEdit:1};   // 不算內容：時間戳記、伺服器自己加的欄位
  function hqCanon_(x, top){
    if (x === undefined) return "u";
    if (x === null || typeof x !== "object") return JSON.stringify(x);
    if (Array.isArray(x)) return "[" + x.map(function(v){ return hqCanon_(v === undefined ? null : v); }).join(",") + "]";
    return "{" + Object.keys(x).filter(function(k){ return x[k] !== undefined && !(top && HQ_NOCMP[k]); }).sort().map(function(k){ return JSON.stringify(k) + ":" + hqCanon_(x[k]); }).join(",") + "}";
  }
  function hqFold_(doc, op){ return op.op === "delete" ? null : op.op === "update" && doc ? Object.assign({}, doc, op.data) : Object.assign({}, op.data); }
  // ops：同一列、照順序的寫入 {op, data, base, t}（base＝改之前手機看到的整份，null＝當時沒有這列，沒帶＝不知道）；cur＝雲端現在那份（沒有＝null）；curAt＝雲端寫入時間
  // 回 {act:"write"|"delete"|"same"|"skip", data, conf:[{unit, kept:"cloud"|"mine", cloud, mine}]}
  function hqPlan_(col, id, ops, cur, curAt, now){
    var last = ops[ops.length - 1], raw = Number(last.t) || 0, t = Math.min(raw, now), at = curAt instanceof Date ? curAt.getTime() : Date.parse(String(curAt || "")) || 0;
    cur = cur || null;
    var fold = function(d){ ops.forEach(function(o){ d = hqFold_(d, o); }); return d; };
    var full = function(d){ return d ? {act:"write", data:d, conf:[]} : {act:cur ? "delete" : "same", data:null, conf:[]}; };
    if (!raw) return full(fold(cur));
    if (HQ_AUTO[col] || HQ_AUTO[col + "/" + id]) return cur && at > t ? {act:"skip", data:cur, conf:[], old:true} : full(fold(cur));
    var clash = function(unit, cloud, mine){ return {unit:unit, kept:cur && t >= at ? "mine" : "cloud", cloud:cloud === undefined ? null : cloud, mine:mine === undefined ? null : mine}; };
    if (ops[0].base === undefined){   // 改版前就排隊的：沒有「改之前」可比，只能比時間
      if (!cur || t >= at) return full(fold(cur));
      var m0 = fold(cur); return hqCanon_(m0, true) === hqCanon_(cur, true) ? {act:"same", data:cur, conf:[]} : {act:"skip", data:cur, conf:[clash("", cur, m0)]};
    }
    var stages = [ops[0].base], d = ops[0].base; ops.forEach(function(o){ d = hqFold_(d, o); stages.push(d); });
    var mine = d, eq = function(a, b){ return hqCanon_(a, true) === hqCanon_(b, true); };
    if (!cur){
      if (!mine) return {act:"same", data:null, conf:[]};
      if (stages.some(function(s){ return !s; })) return {act:"write", data:mine, conf:[]};   // 新增的（或自己刪過又加回）
      return {act:"skip", data:null, conf:[clash("", null, mine)]};   // 雲端已經刪掉
    }
    if (eq(cur, mine)) return {act:"same", data:cur, conf:[]};
    if (!mine){
      if (stages.some(function(s){ return s && eq(s, cur); })) return {act:"delete", data:null, conf:[]};
      var cd = clash("", cur, null); return {act:cd.kept === "mine" ? "delete" : "skip", data:cd.kept === "mine" ? null : cur, conf:[cd]};
    }
    var U = HQ_UNITS[col] || HQ_UNITS[col + "/" + id] || null, whole = ops.some(function(o){ return o.op !== "update"; }), keys = {};
    (whole ? [cur, mine].concat(stages) : ops.map(function(o){ return o.data; })).forEach(function(x){ Object.keys(x || {}).forEach(function(k){ keys[k] = 1; }); });
    keys = Object.keys(keys);
    if (!U){
      if (whole){
        if (stages.some(function(s){ return s && eq(s, cur); })) return {act:"write", data:mine, conf:[]};
        var c1 = clash("", cur, mine); return c1.kept === "mine" ? {act:"write", data:mine, conf:[c1]} : {act:"skip", data:cur, conf:[c1]};
      }
      var pick = function(x){ var o = {}; keys.forEach(function(k){ if (x && x[k] !== undefined) o[k] = x[k]; }); return o; }, next = Object.assign({}, cur, pick(mine));
      if (eq(next, cur)) return {act:"same", data:cur, conf:[]};
      if (stages.some(function(s){ return s && eq(pick(s), pick(cur)); })) return {act:"write", data:next, conf:[]};   // 別人改的是別的欄位 → 兩邊都留
      var c2 = clash("", cur, next); return c2.kept === "mine" ? {act:"write", data:next, conf:[c2]} : {act:"skip", data:cur, conf:[c2]};
    }
    var out = JSON.parse(JSON.stringify(cur)), conf = [], ch = false;
    var one = function(unit, vals, c, m, put){   // vals＝我這邊經過的每一版
      if (hqCanon_(c) === hqCanon_(m)) return;
      if (!vals.slice(1).some(function(v){ return hqCanon_(v) === hqCanon_(c); }) && hqCanon_(vals[0]) !== hqCanon_(c)){
        if (hqCanon_(vals[0]) === hqCanon_(m)) return;   // 我沒改這一項，是別人改的 → 留雲端
        var k = clash(unit, c, m); conf.push(k); if (k.kept === "cloud") return;
      }
      put(m); ch = true;
    };
    keys.forEach(function(k){
      if (HQ_NOCMP[k]) return;
      if (!U[k]) return one(k, stages.map(function(s){ return s ? s[k] : undefined; }), cur[k], mine[k], function(v){ if (v === undefined) delete out[k]; else out[k] = v; });
      var S = stages.map(function(s){ return s && s[k] || {}; }), C = cur[k] || {}, M = mine[k] || {}, sub = {};
      S.concat([C, M]).forEach(function(x){ Object.keys(x).forEach(function(q){ sub[q] = 1; }); });
      Object.keys(sub).forEach(function(q){ one(k + "/" + q, S.map(function(s){ return s[q]; }), C[q], M[q], function(v){ out[k] = out[k] || {}; if (v === undefined) delete out[k][q]; else out[k][q] = v; }); });
    });
    if (!ch) return {act:conf.length ? "skip" : "same", data:cur, conf:conf};
    ["updatedAt", "lastEdit"].forEach(function(k){ if (mine[k] !== undefined && keys.indexOf(k) >= 0) out[k] = mine[k]; });
    return {act:"write", data:out, conf:conf};
  }
  // 同一批裡同一列的寫入合成一組，照第一次出現的順序
  function hqGroup_(ops){ var m = {}, l = []; (ops || []).forEach(function(o){ var k = o.col + "\n" + o.id; if (!m[k]) l.push(m[k] = {col:o.col, id:String(o.id), ops:[]}); m[k].ops.push(o); }); return l; }
  // ==== 補傳比對 結束 ====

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
    op._t = op.t = Date.now(); hqBase(op); applyOp(op); queue.push(op);   // 12/26 補傳比對：記下修改時間和改之前看到的內容 ls.set(LS_QUEUE, JSON.stringify(queue));
    emit(op.col, false);
    clearTimeout(flushT); flushT = setTimeout(flush, 60);
    return Promise.resolve();
  }
  const CONF = "補傳衝突";
  // 同一列還沒寫的合成一組；寫之前讀雲端現在那列，規則同網頁版（hqPlan_）
  async function writeOne(g){
    const sh = "db_" + g.col, id = g.id, now = new Date().toISOString();
    const ids = (await valuesOf(sh + "!A2:A")).map(r => r && r[0] != null ? String(r[0]) : "");
    let i = ids.indexOf(id), cur = null, at = "";
    if (i >= 0){ const v = (await valuesOf(sh + "!B" + (i+2) + ":C" + (i+2)))[0] || []; at = v[1] || ""; try { cur = JSON.parse(v[0] || "{}"); } catch(e){ cur = {}; } }
    const p = hqPlan_(g.col, id, g.ops, cur, at, Date.now()), last = g.ops[g.ops.length-1], t = last.t ? new Date(last.t).toISOString() : "";
    const log = p.conf.map(k => [now, g.col, id, k.unit, k.kept === "mine" ? "手機（較晚改）" : "雲端（較晚改）", JSON.stringify(k.cloud), JSON.stringify(k.mine), t, String(at)]);
    if (p.old && id !== "bootlog" && id !== "diag") log.push([now, g.col, id, "", "雲端（自動計算，舊結果不寫）", "", JSON.stringify(last.data||null), t, String(at)]);
    if (log.length){ const n = (await valuesOf("'" + CONF + "'!A1:A")).length; await call("update_values", {spreadsheetId:SID, range:"'" + CONF + "'!A" + (n+1) + ":I" + (n+log.length), values:log.map(r => r.map(x => String(x).slice(0, 45000)))}); }   // 先留下被比下去的內容，存不進去就不寫、下次再試
    const conf = p.conf.map(k => Object.assign({col:g.col, id, t, at:String(at)}, k));
    if (p.act === "delete"){ if (i >= 0) await call("batch_clear_values", {spreadsheetId:SID, ranges:[sh + "!A" + (i+2) + ":C" + (i+2)]}); return {p, conf}; }
    if (p.act !== "write") return {p, conf};
    let d = Object.assign({}, p.data);
    if (g.col === "balances" && cur) d = keepHist(Object.assign({}, cur, {updatedAt: cur.updatedAt || at}), d);   // 以試算表上的值為準（不是手機上的）
    delete d.id;
    if (i < 0){ i = ids.indexOf(""); if (i < 0) i = ids.length; }   // 新資料：先補空列，沒有空列就接在最後
    const row = i + 2;
    await call("update_values", {spreadsheetId:SID, range: sh + "!A" + row + ":C" + row, values:[[id, JSON.stringify(d), now]]});
    return {p, conf};
  }
  async function flush(){
    if (flushing || !queue.length) return;
    flushing = true;
    try {
      // 一筆失敗不擋後面的：失敗的留在佇列，稍後重試
      let failed = [], lastErr = null, again = false;
      const todo = hqGroup_(queue.slice()), all = todo.reduce((a, g) => a.concat(g.ops), []);
      const rest = () => queue.filter(o => all.indexOf(o) < 0);
      for (let n = 0; n < todo.length; n++){ const g = todo[n];
        try { const r = await writeOne(g), clean = r.p.act === "write" || r.p.act === "delete" || r.p.act === "same";
          g.ops.forEach(o => { delete o.base; if (clean && !r.conf.length){ o._done = Date.now(); sent.push(o); } });
          if (r.conf.length || !clean){ sent = sent.filter(o => o.col !== g.col || String(o.id) !== g.id); hqConfAdd(r.conf); again = true; } }
        catch(e){ lastErr = e; failed = failed.concat(g.ops); if (!(e && e.code === "tool_error")){ todo.slice(n+1).forEach(x => { failed = failed.concat(x.ops); }); break; } }
        ls.set(LS_QUEUE, JSON.stringify(failed.concat(todo.slice(n+1).reduce((a, x) => a.concat(x.ops), []), rest())));
      }
      queue = failed.concat(rest()); ls.set(LS_QUEUE, JSON.stringify(queue));
      if (queue.length){ badge("有 " + queue.length + " 筆還沒存到雲端：" + explain(lastErr)); if (!denied){ setTimeout(flush, retryMs); retryMs = Math.min(retryMs * 2, 60000); } }
      else { retryMs = 3000; badge(); if (again) pull(); }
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

  let badgeEl = null, confShown = false;
  // ---- 12/26 補傳衝突：同一筆兩邊都改過時，兩份都看得到、可以換 ----
  function hqBase(op){ const cur = data[op.col] && data[op.col][op.id];
    if (HQ_AUTO[op.col] || HQ_AUTO[op.col + "/" + op.id]) return;   // 程式算的只比時間
    if (!cur){ op.base = null; return; }
    const src = op.col === "playbooks" && op.op === "update" ? Object.keys(op.data || {}).reduce((o, k) => { if (cur[k] !== undefined) o[k] = cur[k]; return o; }, {}) : cur;   // 策略很大：只留這次改到的欄位
    op.base = clone(src); }
  const LS_CONF = "hq-conf-art";
  const hqConfList = () => { try { return JSON.parse(ls.get(LS_CONF) || "[]") || []; } catch(e){ return []; } };
  const HQ_CONF_COL = {trades:"交易", entries:"記帳", accounts:"帳戶設定", balances:"餘額", playbooks:"策略", strategy:"停利階段", recon:"對帳回答", settings:"設定", strategylog:"策略紀錄"};
  // 自己的修改沒寫進去 → 一定提示；自己的較新、蓋掉別台的 → 餘額（舊值在當天紀錄裡）、對帳、已下單標記不吵，其他也提示
  function hqConfAdd(list){
    const add = (list || []).filter(k => !k.auto && (k.kept === "cloud" || !(k.col === "balances" || k.col === "recon" || k.id === "orderPlaced")));
    if (add.length) ls.set(LS_CONF, JSON.stringify(hqConfList().concat(add).slice(-50)));   // 完整內容另存在試算表「補傳衝突」
  }
  const hqConfVal = v => { if (v == null) return "（刪除）"; if (typeof v !== "object") return String(v);
    const NM = {date:"日期", symbol:"代號", type:"類型", shares:"股數", price:"價格", amount:"金額", category:"分類", note:"備註", who:"對象", account:"帳戶", name:"名稱"}, TY = {buy:"買進", sell:"賣出", div:"股息", sdiv:"股利", split:"分割", merge:"合併", income:"收入", expense:"支出"};
    const ks = Object.keys(NM).filter(k => v[k] != null && v[k] !== ""); if (ks.length) return ks.map(k => NM[k] + " " + (TY[v[k]] || v[k])).join("、");
    return JSON.stringify(v).slice(0, 300); };
  const hqConfWhen = s => { const d = Date.parse(s || ""); return d ? new Date(d + 8 * 36e5).toISOString().slice(5, 16).replace("-", "/").replace("T", " ") : ""; };
  // 改用另一份：當成現在的新修改寫一次（照一般流程，所以也會再比對）
  function hqConfUse(k, v){
    const ref = db.collection(k.col).doc(k.id);
    if (!k.unit) return v == null ? ref.delete() : ref.set(v);
    const p = k.unit.indexOf("/"), top = p < 0 ? k.unit : k.unit.slice(0, p), cur = data[k.col] && data[k.col][k.id] || {};
    if (p < 0) return ref.update({[top]: v});
    const m = Object.assign({}, cur[top]), sub = k.unit.slice(p + 1); if (v == null) delete m[sub]; else m[sub] = v;
    return ref.update({[top]: m, updatedAt: new Date().toISOString()});
  }
  function hqConfOpen(){
    let box = document.getElementById("hq-conf"); if (box) box.remove();
    box = document.createElement("div"); box.id = "hq-conf";
    box.style.cssText = "position:fixed;inset:0;z-index:100;background:rgba(0,0,0,.55);display:grid;place-items:center;padding:24px";
    const card = document.createElement("div");
    card.style.cssText = "background:var(--panel,#fff);color:var(--fg,#17201c);border-radius:18px;padding:18px;width:100%;max-width:380px;box-sizing:border-box;max-height:80vh;overflow:auto;display:grid;gap:10px;font:15px -apple-system,'PingFang TC',sans-serif";
    const el = (t, s, css) => { const e = document.createElement(t); e.textContent = s; e.style.cssText = css || ""; return e; };
    const btn = (t, f, main) => { const b = el("button", t, "flex:1;font:inherit;font-weight:700;padding:10px 6px;min-height:44px;border-radius:12px;border:" + (main ? "0;background:var(--accent,#0f6b5c);color:var(--accent-ink,#fff)" : "1px solid var(--line,#dde3e0);background:none;color:inherit")); b.type = "button"; b.onclick = f; return b; };
    const drop = k => { const s = JSON.stringify(k); ls.set(LS_CONF, JSON.stringify(hqConfList().filter(x => JSON.stringify(x) !== s))); badge(); paint(); };
    const paint = () => {
      card.innerHTML = ""; const L = hqConfList(); if (!L.length){ box.remove(); return; }
      card.append(el("b", "兩邊改得不一樣（" + L.length + " 筆）", "font-size:1.05rem"),
        el("span", "同一筆在這裡和別的地方都改過，先用較晚改的那份。兩份都有留著，要換就按「改用另一份」。", "font-size:.82rem;color:var(--muted,#66736d)"));
      L.forEach(k => { const mine = k.kept === "mine", d = el("div", "", "display:grid;gap:6px;padding:10px 0;border-top:1px solid var(--line,#dde3e0);font-size:.88rem;overflow-wrap:anywhere");
        d.append(el("b", (HQ_CONF_COL[k.col] || k.col) + (k.unit ? "・" + k.unit.split("/").pop() : "")),
          el("div", "現在用的（" + (mine ? "這台" : "別處") + " " + hqConfWhen(mine ? k.t : k.at) + "）：" + hqConfVal(mine ? k.mine : k.cloud)),
          el("div", "另一份（" + (mine ? "別處" : "這台") + " " + hqConfWhen(mine ? k.at : k.t) + "）：" + hqConfVal(mine ? k.cloud : k.mine), "color:var(--muted,#66736d)"));
        const row = el("div", "", "display:flex;gap:8px"); row.append(btn("改用另一份", () => { hqConfUse(k, mine ? k.cloud : k.mine); drop(k); }), btn("維持現在這份", () => drop(k), true)); d.append(row); card.append(d); });
      const c = el("div", "", "display:flex"); c.append(btn("先關閉", () => box.remove())); card.append(c);
    };
    box.append(card); paint(); box.onclick = e => { if (e.target === box) box.remove(); }; if (hqConfList().length) document.body.appendChild(box);
  }
  function badge(text){
    if (!badgeEl){
      badgeEl = document.createElement("div");
      badgeEl.style.cssText = "position:fixed;left:50%;transform:translateX(-50%);top:calc(6px + env(safe-area-inset-top,0px));z-index:50;max-width:92vw;font:600 12px -apple-system,sans-serif;background:var(--warn,#b7791f);color:var(--panel,#fff);padding:4px 10px;border-radius:999px;cursor:pointer";
      badgeEl.addEventListener("click", () => { if (confShown){ hqConfOpen(); return; } denied = false; pull().then(flush); });
      document.body.appendChild(badgeEl);
    }
    const cf = text ? 0 : hqConfList().length; confShown = !!cf;
    if (cf) text = "有 " + cf + " 筆修改兩邊不一樣・點我看";
    badgeEl.textContent = text || ""; badgeEl.hidden = !text;
  }
  function start(){
    pull().then(flush);
    setInterval(() => { if (!document.hidden && !denied) pull().then(flush); }, POLL_MS);
    document.addEventListener("visibilitychange", () => { if (!document.hidden && !denied && Date.now() - pulledAt > 60000) pull(); });
  }
  if (document.body) start(); else document.addEventListener("DOMContentLoaded", start);
})();
