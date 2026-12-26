// 財務總部 網頁版資料層：把頁面原本用的 claude.use("db"/"mcp"/...) 換成 Google 試算表（Apps Script）。
// 存取碼只存在這支手機（localStorage），不放在程式碼裡。
(function(){
  // 12/08 安全性：資料網址跟存取碼一樣只存在手機裡（貼一次「設定碼」hq:網址代號:存取碼），程式碼裡不放網址
  // 12/16 小金庫專用 APP（/vault/ 入口設 window.HQ_VAULT）：唯讀；存取碼、快取另外存，同一支手機兩個 APP 不會互相蓋掉。
  //   看得到什麼由資料服務依存取碼決定（伺服器白名單）；這裡只負責不送出任何寫入。
  const VAULT = !!window.HQ_VAULT, LP = VAULT ? "vault-" : "";
  const LS_KEY = LP + "hq-key", LS_CACHE = LP + "hq-cache", LS_QUEUE = LP + "hq-queue", LS_API = LP + "hq-api";
  let readOnly = VAULT;   // 伺服器回 scope:"vault"（例如小金庫的設定碼貼到 Tony 的網址）也會變唯讀
  const POLL_MS = 120000;
  const ls = {
    get(k){ try { return localStorage.getItem(k); } catch(e){ return null; } },
    set(k,v){ try { localStorage.setItem(k,v); } catch(e){} },
    del(k){ try { localStorage.removeItem(k); } catch(e){} }
  };

  let KEY = ls.get(LS_KEY) || "", API = ls.get(LS_API) || "", fails = 0;   // fails：連續讀不到的次數（舊網址封存後 CORS 擋掉看不出 404，所以讀不到時標籤可以點來貼設定碼）
  let data = {};            // col -> {id: obj}
  let quotes = [], pulledAt = 0, pulling = null, pullAgain = false;
  // 12/08 增量讀取：平常只要「上次之後有改過」的列（C 欄更新時間）＋每張表的 id 清單（抓刪除）；開 APP 第一次、每 30 分鐘、或伺服器還是舊版時讀全部
  let lastAt = "", lastFull = 0;
  const FULL_MS = 30 * 60000;
  let clockOff = Number(ls.get(LP + "hq-clock")) || 0;   // 伺服器時間 − 手機時間（毫秒）
  let queue = [];           // ops not yet confirmed by the server
  // 12/21：剛送到伺服器的寫入，在那之前就出發的讀取回來時不一定有它（伺服器先讀才寫）→ 讀取回來後補套用，不然畫面會短暫退回舊值（例：對帳回答完又跳回去問）
  let sent = [];
  try { queue = JSON.parse(ls.get(LS_QUEUE) || "[]") || []; } catch(e){ queue = []; }
  queue.forEach(o => { if (!o.t) o.t = o._t || Date.parse(o.data && o.data.updatedAt) || 1; });   // 改版前就排隊的：用當時的時間；查不到時間的當成最舊
  if (VAULT) queue = [];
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
  function docSnap(col, id){
    const o = data[col] && data[col][id];
    return { id, exists: !!o, data: () => o ? clone(o) : undefined, metadata:{fromCache:false} };
  }
  function colSnap(col, fromCache){
    const c = data[col] || {};
    const docs = Object.keys(c).map(id => ({ id, exists:true, data: () => clone(c[id]) }));
    return { docs, size: docs.length, empty: !docs.length, metadata:{fromCache: !!fromCache} };
  }
  function emit(col, fromCache){
    (colL[col] || []).forEach(fn => { try { fn(colSnap(col, fromCache)); } catch(e){ console.error(e); } });
    Object.keys(docL).forEach(k => {
      const i = k.indexOf("/"); if (k.slice(0,i) !== col) return;
      docL[k].forEach(fn => { try { fn(docSnap(col, k.slice(i+1))); } catch(e){ console.error(e); } });
    });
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

  // ---- 啟動：先用上次存的資料，畫面馬上出來 ----
  try {
    const c = JSON.parse(ls.get(LS_CACHE) || "null");
    if (c && c.collections){ data = c.collections; quotes = c.quotes || []; pulledAt = 0; }
  } catch(e){}
  queue.forEach(applyOp);

  // ---- 讀 ----
  async function pull(){
    if (!KEY) return;
    if (pulling){ pullAgain = true; return pulling; }   // 12/17：讀到一半又要讀（例如剛記完餘額回到 APP），這次讀完再補讀一次，不會拿到舊資料就停
    const t0 = Date.now();   // 這次讀取出發的時間：之後才確認寫入的，伺服器回的資料可能還沒有
    pulling = (async () => {
      try {
        const full = !lastAt || Date.now() - lastFull > FULL_MS;
        // 往前多抓 10 分鐘，避免伺服器與手機時間差、或同一分鐘內寫入漏掉
        const since = full ? "" : new Date(Date.parse(lastAt) - 10 * 60000).toISOString();
        const tq = Date.now();
        const r = await fetch(API + "?key=" + encodeURIComponent(KEY) + (since ? "&since=" + encodeURIComponent(since) : "") + "&t=" + Date.now(), {cache:"no-store"});
        let j = null; try { j = await r.json(); } catch(e){ j = null; }
        // 舊網址封存後會回 404 或不是 JSON 的頁面：請貼新的設定碼
        if (!j){ if (r.status === 404){ askKey("資料網址換了，請貼上新的設定碼"); badge("請貼上新的設定碼"); } else { fails++; badge("連不上資料・點這裡可貼設定碼", true); } return; }
        if (j.ok) readOnly = VAULT || j.scope === "vault";   // 不清掉已排隊的寫入（若是 Tony 誤貼小金庫的碼，換回自己的設定碼後照常送出）
        window.HQ_READONLY = readOnly;
        if (!j.ok){ if (j.error === "bad_key"){ KEY = ""; ls.del(LS_KEY); askKey("存取碼不對，請貼上設定碼"); } return; }
        const toDoc = o => { const d = Object.assign({}, o); delete d.id; return d; };
        if (j.inc){
          // 增量：改過的列覆蓋；id 清單裡沒有的就是被刪掉了
          Object.keys(j.ids || {}).forEach(c => { const m = colOf(c), keep = new Set((j.ids[c] || []).map(String)); Object.keys(m).forEach(id => { if (!keep.has(id)) delete m[id]; }); });
          Object.keys(j.collections || {}).forEach(c => { const m = colOf(c); (j.collections[c] || []).forEach(o => { m[String(o.id)] = toDoc(o); }); });
          // 12/18 資料瘦身：id 清單裡有、手機卻沒有的列（從封存還原回來、或 03:00 搬到一半讀到少了的清單）→ 下一次改成全讀補回來
          if (Object.keys(j.ids || {}).some(c => { const m = colOf(c); return (j.ids[c] || []).some(id => !(String(id) in m)); })) lastFull = 0;
        } else {
          data = {};
          Object.keys(j.collections || {}).forEach(c => { const m = data[c] = {}; (j.collections[c] || []).forEach(o => { m[String(o.id)] = toDoc(o); }); });
          lastFull = Date.now();
        }
        lastAt = j.at || new Date().toISOString();
        if (j.at){ const sv = Date.parse(j.at), nw = Date.now(); clockOff = sv < tq - 2000 ? sv - tq : sv > nw + 2000 ? sv - nw : 0; ls.set(LP + "hq-clock", String(clockOff)); }   // 伺服器時間應落在送出到收到之間；差 2 秒內當成準
        quotes = j.quotes || [];
        pulledAt = Date.now();
        sent = sent.filter(o => Date.now() - o._done < 10 * 60000); sent.filter(o => o._done >= t0).forEach(applyOp);   // 補套用後才存快取，這時重新整理也不會短暫少這筆
        ls.set(LS_CACHE, JSON.stringify({collections:data, quotes, at:j.at}));
        queue.forEach(applyOp);
        emitAll(false);
        fails = 0; badge();
        // 12/10 Tony：同一個次數只提示一次（點一下或 10 秒後收起，記住看過了），次數有增加才再提示；以前每次讀資料都重新浮出來
        if (j.sec && j.sec.badToday >= 5){ const sk = new Date(Date.now() + 8*3600e3).toISOString().slice(0,10) + "|" + j.sec.badToday;
          if (ls.get("hq-bad-seen") !== sk) badge("今天有 " + j.sec.badToday + " 次存取碼錯誤的嘗試・點一下關閉", "bad:" + sk); }
      } catch(e){ fails++; badge("連不上資料・點這裡可貼設定碼", true); }
      finally { pulling = null; if (pullAgain){ pullAgain = false; setTimeout(pull, 0); } }
    })();
    return pulling;
  }

  // ---- 寫：先改畫面，再批次送到試算表 ----
  // 12/26 補傳比對：每筆記下修改時間 t（換算成伺服器時間，手機時鐘不準也不影響）和改之前看到的內容 base
  let flushT = null, flushing = false, retryMs = 3000, wFails = 0, lastWErr = "";
  function enqueue(op){
    if (readOnly) return Promise.resolve();   // 12/16 小金庫唯讀：不改畫面、不排隊、不送出（伺服器也會拒絕）
    op._t = Date.now(); op.t = op._t + clockOff; hqBase(op); applyOp(op); queue.push(op); ls.set(LS_QUEUE, JSON.stringify(queue));   // _t 只留在手機，送出前拿掉
    emit(op.col, false); setTimeout(renderBadge, 8500);
    clearTimeout(flushT); flushT = setTimeout(flush, 60);
    return Promise.resolve();
  }
  async function flush(){
    if (flushing || !queue.length || !KEY || readOnly) return;
    flushing = true;
    const batch = queue.slice(0, 200);
    try {
      const ac = typeof AbortController!=="undefined" ? new AbortController() : null, to = ac ? setTimeout(() => ac.abort(), 60000) : 0;   // 12/10：伺服器沒回應最多等 60 秒，不讓上傳卡死
      const r = await fetch(API, { signal: ac ? ac.signal : undefined, method:"POST", headers:{"Content-Type":"text/plain;charset=utf-8"}, body: JSON.stringify({key:KEY, ops:batch.map(o=>{ const c = Object.assign({}, o); if (!c.t && c._t) c.t = c._t + clockOff; delete c._t; return c; })}) });
      clearTimeout(to);
      const j = await r.json();
      if (!j.ok) throw new Error(j.error || "write_failed");
      queue = queue.slice(batch.length); ls.set(LS_QUEUE, JSON.stringify(queue));
      const done = Date.now(), lost = new Set((j.conf || []).map(k => k.col + "\n" + k.id));   // 有衝突的列不補套用（不然畫面會先顯示輸掉的那份）
      batch.forEach(o => { delete o.base; if (!lost.has(o.col + "\n" + o.id)){ o._done = done; sent.push(o); } });
      if (lost.size){ sent = sent.filter(o => !lost.has(o.col + "\n" + o.id)); hqConfAdd(j.conf); lastFull = 0; if (!queue.length) pull(); }
      retryMs = 3000; wFails = 0; lastWErr = ""; badge(); renderBadge();
    } catch(e){
      lastWErr = String(e && e.message || e);
      // 12/09：偶爾連線失敗會自己重試成功，前幾次只說「稍後自動重試」；連續失敗 5 次（約 1.5 分鐘）才提示貼設定碼
      wFails++;
      renderBadge();   // 12/10：還沒上傳的紀錄一直提示（點開看是哪幾筆、可立刻重傳），不再因為讀取成功或失敗 5 次就消失
      setTimeout(flush, retryMs); retryMs = Math.min(retryMs * 2, 60000);
    } finally {
      flushing = false;
      if (queue.length && retryMs === 3000) setTimeout(flush, 60);
    }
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

  window.hqQuoteRows = () => quotes;   // 12/16：報價列（含 G 欄名稱）給頁面一開就讀名稱（台股個股命名規則）
  // 報價：頁面原本呼叫 Google 試算表連接器，這裡改成讀同一張試算表（doGet 一起帶回）
  const mcp = {
    async callTool(server, tool, args, opts){
      const force = opts && opts.cache && opts.cache.refresh;
      if (force || Date.now() - pulledAt > 5 * 60000) await pull();
      return { payload: { values: quotes }, cache: { storedAt: pulledAt || Date.now() } };
    }
  };

  // 個股歷史收盤（「價格歷史」工作表，交易頁點「走勢」才讀這一檔）；連不上或存取碼錯會丟錯
  window.hqHist = async sym => {
    if (!KEY) return {};
    try { const r = await fetch(API + "?key=" + encodeURIComponent(KEY) + "&hist=" + encodeURIComponent(sym) + "&t=" + Date.now(), {cache:"no-store"}); const j = await r.json(); if (!j || !j.ok) throw new Error((j && j.error) || "hist_failed"); return j.hist || {}; }
    catch(e){ throw e; }   // 12/08：讀不到要丟錯，不要回空的（不然年化會當成「缺期初股價」存進去）
  };

  // 即時報價（12/09）：盤中由 index.html 每 30 秒呼叫；伺服器還沒貼 Live.gs 時回 null，畫面照舊用 Google 報價
  window.hqLive = async syms => {
    if (!KEY || !API || !syms.length) return null;
    const ac = new AbortController(), tm = setTimeout(()=>ac.abort(), 15000);   // 12/24：15 秒沒回就當失敗（以前會卡住，後面都不再抓）
    try {
      const r = await fetch(API + "?key=" + encodeURIComponent(KEY) + "&live=" + encodeURIComponent(syms.join(",")) + "&t=" + Date.now(), {cache:"no-store", signal:ac.signal});
      const j = await r.json();
      if (j && j.ok && !j.q) return {noLive:true};   // 伺服器還沒裝 Live.gs（回的是整包資料）：先別再問
      return j && j.ok && j.q ? j : null;
    } catch(e){ return null; }
    finally { clearTimeout(tm); }
  };

  // 12/24 策略頁「＋」新增股票（AddSym.gs）：look=true 只查代號；否則補報價列、歷史收盤。回 {sym,name,px,…} 或 {list:[…]}，失敗丟中文錯誤
  if (!VAULT) window.hqAddSym = async (sym, mkt, look) => {
    if (!KEY || !API || readOnly) throw new Error("還沒連上試算表，請稍後再試。");
    const ac = new AbortController(), t = setTimeout(()=>ac.abort(), 60000);
    let j;
    try { j = await (await fetch(API, {method:"POST", body:JSON.stringify({key:KEY, addSym:{sym, mkt, look:!!look}}), signal:ac.signal})).json(); }
    catch(e){ throw new Error("連不上，請檢查網路後再試一次。"); }
    finally { clearTimeout(t); }
    if (j && j.ok && j.addSym) return j.addSym;
    throw new Error(j && !j.ok && j.addSym && j.error ? j.error : "資料服務沒有回應這個功能，請稍後再試。");
  };

  // 12/24 新增台股策略時馬上查除息資料；最多等 20 秒，查不到回 null（不擋存檔，每天 07:30 會再查）
  if (!VAULT) window.hqAddDiv = async sym => {
    if (!KEY || !API || readOnly) return null;
    const ac = new AbortController(), t = setTimeout(()=>ac.abort(), 20000);
    try { const j = await (await fetch(API, {method:"POST", body:JSON.stringify({key:KEY, addSym:{sym, mkt:"TW", div:true}}), signal:ac.signal})).json(); return j && j.ok && j.addSym && j.addSym.div ? j.addSym.cal : null; }
    catch(e){ return null; } finally { clearTimeout(t); }
  };

  // 12/10 除息日曆（DivCal.gs）：整張「除息日曆」一檔一列；伺服器還沒裝時回整包資料 → noCal，畫面照舊
  window.hqDivCal = async () => {
    if (!KEY || !API) return null;
    try {
      const r = await fetch(API + "?key=" + encodeURIComponent(KEY) + "&divcal=1&t=" + Date.now(), {cache:"no-store"});
      const j = await r.json();
      if (j && j.ok && !j.cal) return {noCal:true};
      return j && j.ok && j.cal ? j : null;
    } catch(e){ return null; }
  };

  // 12/10 大盤走勢：?idx=tw|us&syms=帳戶持股（Index.gs）。伺服器還沒裝時回整包資料 → noIdx
  window.hqIdx = async (mkt, syms) => {
    if (!KEY || !API) return null;
    try {
      const r = await fetch(API + "?key=" + encodeURIComponent(KEY) + "&idx=" + encodeURIComponent(mkt) + "&syms=" + encodeURIComponent((syms||[]).join(",")) + "&t=" + Date.now(), {cache:"no-store"});
      const j = await r.json();
      if (j && j.ok && !j.idx) return {noIdx:true};
      return j && j.ok && j.idx ? j : null;
    } catch(e){ return null; }
  };

  window.claude = {
    async use(name){
      if (name === "db") return db;
      if (name === "mcp") return mcp;
      return null; // sample、dictation：網頁版沒有
    }
  };

  // ---- 狀態小標籤 ----
  let badgeEl = null, baseText = "", baseTap = false;
  let badT = null;
  function badge(text, tap){ baseText = text || ""; baseTap = tap || false; renderBadge();
    clearTimeout(badT); if (typeof tap === "string" && tap.startsWith("bad:")) badT = setTimeout(() => { if (baseTap === tap){ ls.set("hq-bad-seen", tap.slice(4)); badge(); } }, 10000); }
  // 有還沒上傳的紀錄才提示；點一下看是哪幾筆
  // 12/10 根治假警報：收盤後 APP 一次寫 20 多檔收盤價，伺服器要 20 秒以上，以前 8 秒就跳「還沒存到雲端」。
  //   改成：真的連續失敗 3 次（約 20 秒），或最舊那筆放了 60 秒還沒送出，才提示。
  function pendingShown(){ return queue.length > 0 && (wFails >= 3 || !KEY || Date.now() - (queue[0]._t || 0) > 60000); }
  function renderBadge(){
    if (!badgeEl){
      badgeEl = document.createElement("div");
      // 12/10 Tony：提示不要蓋住上面的分頁列 → 改放畫面下方中間（在中間圓形按鈕上面，不擋它）
      badgeEl.style.cssText = "position:fixed;left:50%;transform:translateX(-50%);bottom:calc(74px + env(safe-area-inset-bottom,0px));max-width:calc(100vw - 32px);white-space:nowrap;text-align:center;box-shadow:0 4px 14px rgba(0,0,0,.35);z-index:50;font:600 13px -apple-system,sans-serif;background:var(--warn,#b7791f);color:var(--panel,#fff);padding:7px 14px;border-radius:999px;pointer-events:none";
      if (document.body) document.body.appendChild(badgeEl); else return;
    }
    if (pendingShown()){ badgeEl.textContent = "有 " + queue.length + " 筆還沒存到雲端・點我看"; badgeEl.hidden = false; badgeEl.style.pointerEvents = "auto"; badgeEl.onclick = openPending; return; }
    const cf = hqConfList().length;
    if (cf && !baseText){ badgeEl.textContent = "有 " + cf + " 筆修改兩邊不一樣・點我看"; badgeEl.hidden = false; badgeEl.style.pointerEvents = "auto"; badgeEl.onclick = hqConfOpen; return; }
    badgeEl.textContent = baseText; badgeEl.hidden = !baseText;
    const bad = typeof baseTap === "string" && baseTap.startsWith("bad:");
    badgeEl.style.pointerEvents = baseTap ? "auto" : "none";
    badgeEl.onclick = bad ? () => { ls.set("hq-bad-seen", baseTap.slice(4)); badge(); } : baseTap ? () => askKey("貼上新的設定碼") : null;
  }
  const opLabel = o => { const d = o.data || {}, bits = [d.date, d.symbol, ({buy:"買進",sell:"賣出",div:"股息",sdiv:"股利",split:"分割",merge:"合併"})[d.type] || d.type, d.amount!=null ? "$" + d.amount : "", d.account].filter(Boolean);
    return ({set:"新增／修改", update:"修改", delete:"刪除"})[o.op] + "・" + o.col + "・" + (bits.length ? bits.join(" ") : o.id); };
  function openPending(){
    let box = document.getElementById("hq-pending"); if (box) box.remove();
    box = document.createElement("div"); box.id = "hq-pending";
    box.style.cssText = "position:fixed;inset:0;z-index:100;background:rgba(0,0,0,.55);display:grid;place-items:center;padding:24px";
    const card = document.createElement("div");
    card.style.cssText = "background:var(--panel,#fff);color:var(--fg,#17201c);border-radius:18px;padding:18px;width:100%;max-width:380px;max-height:80vh;overflow:auto;display:grid;gap:10px;font:15px -apple-system,'PingFang TC',sans-serif";
    const paint = () => {
      card.innerHTML = "";
      const h = document.createElement("b"); h.style.fontSize = "1.05rem"; h.textContent = queue.length ? "還沒存到雲端的紀錄（" + queue.length + " 筆）" : "都已經存到雲端了"; card.append(h);
      if (queue.length){
        const n = document.createElement("span"); n.style.cssText = "font-size:.82rem;color:var(--muted,#66736d)";
        n.textContent = "這些只存在這支手機，電腦或別的裝置看不到。重傳是安全的：每筆都有固定編號，傳兩次也只會是同一筆，不會變重複。" + (lastWErr ? "最近一次失敗原因：" + lastWErr : "");
        card.append(n);
        queue.slice(0, 40).forEach(o => { const d = document.createElement("div"); d.style.cssText = "font-size:.85rem;padding:6px 0;border-top:1px solid var(--line,#dde3e0)"; const ago = o._t ? Math.max(0, Math.round((Date.now() - o._t) / 60000)) : null; d.textContent = opLabel(o) + (ago!=null ? "（" + (ago < 1 ? "剛剛" : ago < 90 ? ago + " 分鐘前" : Math.round(ago / 60) + " 小時前") + "）" : ""); card.append(d); });
        if (queue.length > 40){ const m = document.createElement("span"); m.textContent = "…還有 " + (queue.length - 40) + " 筆"; card.append(m); }
      }
      const row = document.createElement("div"); row.style.cssText = "display:flex;gap:8px";
      const mk = (t, f, primary) => { const b = document.createElement("button"); b.type = "button"; b.textContent = t; b.style.cssText = "flex:1;font:inherit;font-weight:700;padding:10px;border-radius:12px;border:" + (primary ? "0;background:var(--accent,#0f6b5c);color:var(--accent-ink,#fff)" : "1px solid var(--line,#dde3e0);background:none;color:inherit"); b.onclick = f; return b; };
      if (queue.length) row.append(mk("立刻重傳", async () => { retryMs = 3000; wFails = 0; if (!KEY){ box.remove(); askKey("貼上設定碼後會自動重傳"); return; } clearTimeout(flushT); for (let i = 0; i < 40 && flushing; i++) await new Promise(r => setTimeout(r, 500)); await flush(); renderBadge(); paint(); }, true));
      row.append(mk("關閉", () => box.remove())); card.append(row);
    };
    paint(); box.append(card); box.onclick = e => { if (e.target === box) box.remove(); }; document.body.appendChild(box);
  }

  // ---- 12/26 補傳衝突：同一筆兩邊都改過時，兩份都看得到、可以換 ----
  function hqBase(op){ const cur = data[op.col] && data[op.col][op.id];
    if (HQ_AUTO[op.col] || HQ_AUTO[op.col + "/" + op.id]) return;   // 程式算的只比時間
    if (!cur){ op.base = null; return; }
    const src = op.col === "playbooks" && op.op === "update" ? Object.keys(op.data || {}).reduce((o, k) => { if (cur[k] !== undefined) o[k] = cur[k]; return o; }, {}) : cur;   // 策略很大：只留這次改到的欄位
    op.base = clone(src); }
  const LS_CONF = LP + "hq-conf";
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

  // ---- 第一次使用：輸入存取碼 ----
  function askKey(msg){
    if (document.getElementById("hq-askkey")) return;   // 已經開著就不要再疊一個
    const box = document.createElement("div");
    box.id = "hq-askkey"; box.style.cssText = "position:fixed;inset:0;z-index:100;background:rgba(0,0,0,.55);display:grid;place-items:center;padding:24px";
    box.innerHTML = '<form style="background:var(--panel,#fff);color:var(--fg,#17201c);border-radius:18px;padding:20px;width:100%;max-width:360px;display:grid;gap:10px;font:16px -apple-system,\'PingFang TC\',sans-serif">' +
      '<b style="font-size:1.1rem">貼上設定碼</b><span style="font-size:.85rem;color:var(--muted,#66736d)"></span>' +
      '<input type="password" autocomplete="off" style="font:inherit;padding:10px 12px;border:1px solid var(--line,#dde3e0);border-radius:10px;background:var(--bg,#fff);color:inherit">' +
      '<button style="font:inherit;font-weight:700;padding:11px;border:0;border-radius:12px;background:var(--accent,#0f6b5c);color:var(--accent-ink,#fff)">確定</button>' +
      (KEY ? '<button type="button" data-x style="font:inherit;padding:8px;border:0;background:none;color:var(--muted,#66736d)">取消</button>' : '') + '</form>';
    box.querySelector("span").textContent = msg || "只要貼一次，之後這支手機會記住。";
    const f = box.querySelector("form"), inp = box.querySelector("input");
    const x = box.querySelector("[data-x]"); if (x) x.onclick = () => box.remove();
    f.onsubmit = e => { e.preventDefault(); const v = inp.value.trim(); if (!v) return;
      // 設定碼 hq:網址代號:存取碼（12/08）；只打存取碼也照舊可以
      const m = v.match(/hq:([A-Za-z0-9_-]{20,}):([A-Za-z0-9_-]+)/);   // 整份檔案一起貼也認得出來
      if (m){ API = "https://script.google.com/macros/s/" + m[1] + "/exec"; ls.set(LS_API, API); KEY = m[2]; } else KEY = v;
      ls.set(LS_KEY, KEY); lastAt = ""; box.remove(); pull().then(flush); };
    document.body.appendChild(box); setTimeout(() => inp.focus(), 50);
  }

  function start(){
    renderBadge(); setInterval(renderBadge, 15000);
    if (!KEY || !API) askKey(); else { pull().then(flush); }
    setInterval(() => { if (!document.hidden) pull(); }, POLL_MS);
    // 12/17 Tony：記餘額捷徑存好了，回到 APP 卻要等很久才看到。原本回前景要「距上次讀 20 秒以上」才讀，在銀行 APP 拍完馬上切回來常常不到 20 秒，只能等每 2 分鐘的定時讀。
    // 規則：每次回到 APP 立刻讀一次，15 秒後再讀一次（接住回來時伺服器還在寫的那筆）；2 秒內重複的事件只算一次。都是增量讀取，只拿有改過的列。
    let frontAt = 0, frontT = null;
    const onFront = () => {
      if (document.hidden || Date.now() - frontAt < 2000) return;
      frontAt = Date.now(); pull();
      clearTimeout(frontT); frontT = setTimeout(() => { if (!document.hidden) pull(); }, 15000);
    };
    document.addEventListener("visibilitychange", onFront);
    window.addEventListener("pageshow", e => { if (e.persisted) onFront(); });
    window.addEventListener("focus", onFront);
  }
  if (document.body) start(); else document.addEventListener("DOMContentLoaded", start);
})();
