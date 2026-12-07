// ===== 每天自動存淨值（2026-12-04 建）=====
// 每天台北 06:30 左右自動跑 nwDaily()，把「前一天」Tony、小C、小金庫的淨值各存一列到 db_networth。
// 算法和網頁總覽頁完全一樣（股票 FIFO 持股 × 收盤價，美股 × 美元匯率；銀行取最新餘額；口袋證券計入）。
// 06:30 時台股、美股都已收盤，所以存的是兩邊當天的收盤價；日期記前一天（台股、美股同一天的收盤）。
// 同一天只會有一列（id 一樣就原地覆蓋）；12/4 補的歷史月底淨值（src=excel-backfill-20261204）絕不覆蓋。
// 第一次使用：在 Apps Script 編輯器上方選 nwSetup → 按「執行」→ 允許授權。之後就不用管。
// 2026-12-05 加：同時把每個證券帳戶各檔持股（股數、FIFO 成本、均價、收盤價、市值、未實現、報酬率）寫進 db_holdings，
//   一個帳戶一列（id = 帳戶代號，例如 cathay-us），每天覆蓋成最新，給各顧問對話讀。
// 2026-12-07 加：每天把 工作表1 每個代號的收盤價存一列到 db_prices（id = 代號_日期，src = auto），累積每日收盤給個股走勢圖用。
//   日期取「交易時間」欄的日期（台股、美股各自的交易日，假日不會多存）；上櫃股（時間是現在時間）和 USDTWD 用 0050 的日期。
//   同一個 id 已經有就覆蓋；手填的（src 含「手填」）不動。

const NW_HOUR = 6;            // 幾點跑（台北時間）。Google 會在這個時間前後 15 分鐘內執行
const NW_MINUTE = 30;
const NW_CUTOFF_HOUR = 12;    // 中午 12 點前執行 → 記成前一天；之後執行（例如手動按）→ 記成當天
const NW_TZ = "Asia/Taipei";
const NW_BACKFILL = "excel-backfill-20261204";
const NW_OWNERS = ["tony", "c", "vault"];
const NW_LEGACY = {"Tony美股":"cathay-us", "小C台股":"c-sec", "小金庫台股":"vault-sec", "Tony台股":"ctbc-pocket"};
const NW_ORDER = {split:0, merge:0, sdiv:1, buy:2, sell:3, div:4};

// 設定每天自動執行（重按也只會留一個）
function nwSetup(){
  ScriptApp.getProjectTriggers().forEach(t=>{ if (t.getHandlerFunction()==="nwDaily") ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger("nwDaily").timeBased().everyDays(1).atHour(NW_HOUR).nearMinute(NW_MINUTE).inTimezone(NW_TZ).create();
  return nwDaily();
}

function nwDaily(){
  const ss = SpreadsheetApp.getActive();
  const now = new Date();
  const hr = +Utilities.formatDate(now, NW_TZ, "H");
  const asOf = Utilities.formatDate(new Date(now.getTime() - (hr < NW_CUTOFF_HOUR ? 864e5 : 0)), NW_TZ, "yyyy-MM-dd");
  const read = name => { const sh = ss.getSheetByName("db_" + name); return sh ? readCol_(sh) : []; };
  SpreadsheetApp.flush();
  const quotes = ss.getRange("工作表1!A2:F200").getDisplayValues();
  let hist = [];
  try { hist = ss.getSheetByName("美股歷史").getDataRange().getDisplayValues(); } catch(e){}
  const res = nwCompute_({trades:read("trades"), accounts:read("accounts"), balances:read("balances"), prices:read("prices"), quotes, hist}, asOf, now.toISOString());
  const lock = LockService.getScriptLock(); lock.waitLock(20000);
  try {
    const sh = ss.getSheetByName("db_networth");
    const n = sh.getLastRow(), rows = n>1 ? sh.getRange(2,1,n-1,2).getValues() : [];
    const saved = [];
    res.recs.forEach(r=>{
      const i = rows.findIndex(x=>String(x[0])===r.id);
      if (i>=0 && String(rows[i][1]).indexOf(NW_BACKFILL)>=0) return;   // 不動補的歷史月底
      const row = [r.id, JSON.stringify(r.data), now.toISOString()];
      const at = i>=0 ? i+2 : sh.getLastRow()+1;
      sh.getRange(at,1).setNumberFormat("@");                            // id 要純文字，否則會被轉成日期而重複
      sh.getRange(at,1,1,3).setValues([row]);
      if (i<0) rows.push([r.id, row[1]]);
      saved.push(r.id + " " + r.data.total);
    });
    nwHoldingsWrite_(ss, res.hold, now.toISOString());
    let px = 0; try { px = nwPricesWrite_(ss, quotes, asOf, now.toISOString()); } catch(e){ res.warn.push("存收盤失敗：" + e); }
    const qt = {}; quotes.forEach(r=>{ if (r[0]==="VT" || r[0]==="0050") qt[r[0]] = r[5]; });   // 報價時間，事後確認拿到的是收盤
    nwStatus_(ss, {lastRun:now.toISOString(), asOf, saved, prices:px, warn:res.warn, quoteTime:qt});
    Logger.log("asOf " + asOf + "｜存了：" + saved.join("、") + (res.warn.length ? "｜缺：" + res.warn.join("；") : ""));
    return {asOf, saved, warn:res.warn};
  } finally { lock.releaseLock(); }
}

// 執行紀錄放 db_settings 的 autoNetworth（Claude 可以用試算表確認有沒有跑）
function nwStatus_(ss, o){
  const sh = ss.getSheetByName("db_settings"); if (!sh) return;
  const n = sh.getLastRow(), ids = n>1 ? sh.getRange(2,1,n-1,1).getValues().map(r=>String(r[0])) : [];
  const i = ids.indexOf("autoNetworth"), at = i>=0 ? i+2 : n+1;
  sh.getRange(at,1).setNumberFormat("@");
  sh.getRange(at,1,1,3).setValues([["autoNetworth", JSON.stringify(o), o.lastRun]]);
}

// ---- 純計算（和 index.html 的 ownerAssets / holdings 同口徑）----
function nwCompute_(d, asOf, nowIso){
  const num = v => { const x = parseFloat(String(v==null?"":v).replace(/[,%\s]/g,"")); return isFinite(x) ? x : null; };
  const acctOf = t => { const a = t.account || "Tony美股"; return NW_LEGACY[a] || a; };
  const isTrade = a => a.type==="sec" || a.type==="trust";
  // 價格：工作表1 現價（06:30 時就是收盤）；美股若「美股歷史」有 asOf 當天的收盤，以官方收盤為準（日後美股近 24 小時交易也不受盤後價影響）
  const px = {}; let rate = null;
  d.quotes.forEach(r=>{ const s = String(r[0]||"").trim(), p = num(r[2]); if (!s || p==null) return; if (s==="USDTWD") rate = p; else px[s] = p; });
  const h = d.hist || [];
  if (h.length > 2) for (let c = 0; c < (h[0]||[]).length; c += 2){
    const s = String(h[0][c]||"").trim(); if (!s) continue;
    for (let r = h.length-1; r >= 2; r--){
      const m = String(h[r][c]||"").match(/(\d{4})\/(\d{1,2})\/(\d{1,2})/); if (!m) continue;
      const ds = m[1]+"-"+("0"+m[2]).slice(-2)+"-"+("0"+m[3]).slice(-2), v = num(h[r][c+1]);
      if (ds===asOf && v!=null) px[s] = v;
      break;
    }
  }
  const lastPrice = s => { if (px[s]!=null) return px[s]; let b = null; d.prices.forEach(p=>{ if (p.symbol===s && p.date<=asOf && (!b || p.date>b.date)) b = p; }); return b ? b.close : null; };
  if (rate==null){ let b = null; d.prices.forEach(p=>{ if (p.symbol==="USDTWD" && (!b || p.date>b.date)) b = p; }); rate = b ? b.close : null; }
  const holdings = list => {
    const H = {};
    list.slice().sort((a,b)=>a.date.localeCompare(b.date) || (NW_ORDER[a.type]-NW_ORDER[b.type])).forEach(t=>{
      const x = H[t.symbol] = H[t.symbol] || {lots:[], shares:0, cost:0};
      if (t.type==="buy") x.lots.push({sh:t.shares, cost:t.amount});
      else if (t.type==="sell"){ let q = t.shares; while (q>1e-9 && x.lots.length){ const l = x.lots[0], take = Math.min(q, l.sh), u = l.cost/l.sh; l.sh -= take; l.cost -= u*take; q -= take; if (l.sh<1e-9) x.lots.shift(); } }
      else if (t.type==="sdiv") x.lots.push({sh:t.shares, cost:0});
      else if ((t.type==="split"||t.type==="merge") && t.ratioFrom>0) x.lots.forEach(l=>l.sh = l.sh*t.ratioTo/t.ratioFrom);
      x.shares = x.lots.reduce((a,l)=>a+l.sh, 0); x.cost = x.lots.reduce((a,l)=>a+l.cost, 0);
    });
    return H;
  };
  const trades = d.trades.filter(t=>t.date && t.symbol && t.date<=asOf);
  const lastBal = id => { let b = null; d.balances.forEach(x=>{ if (x.account===id && x.date<=asOf && (!b || x.date>b.date || (x.date===b.date && (x.updatedAt||"")>(b.updatedAt||"")))) b = x; }); return b; };
  const group = a => isTrade(a) ? "stock" : a.type==="pension" ? "pension" : "cash";
  const recs = [], warn = [];
  NW_OWNERS.forEach(o=>{
    const g = {}, byAcct = {}, miss = [];
    const add = (k, v, id) => { g[k] = (g[k]||0) + v; byAcct[id] = (byAcct[id]||0) + v; };
    d.accounts.filter(a=>a.owner===o && isTrade(a) && a.active!==false).forEach(a=>{
      const H = holdings(trades.filter(t=>acctOf(t)===a.id)); let mv = 0, cost = 0, m = [];
      Object.keys(H).forEach(k=>{ const x = H[k]; if (!(x.shares>1e-9)) return; cost += x.cost; const p = lastPrice(k); if (p!=null) mv += x.shares*p; else m.push(k); });
      if (!cost && !mv && !m.length) return;
      if (m.length) miss.push(a.id + " 缺報價 " + m.join(","));
      if (a.currency==="USD"){ if (!rate){ miss.push(a.id + " 缺匯率"); return; } mv *= rate; }
      add(group(a), mv, a.id);
    });
    d.accounts.filter(a=>a.owner===o && !isTrade(a) && a.active!==false).forEach(a=>{
      const b = lastBal(a.id); if (!b){ miss.push(a.id + " 缺餘額"); return; }
      let v = b.amount; if (a.currency==="USD"){ if (!rate){ miss.push(a.id + " 缺匯率"); return; } v *= rate; }
      add(group(a), v, a.id);
    });
    const total = Object.keys(g).reduce((s,k)=>s+g[k], 0);
    if (miss.length || !(total>0)){ warn.push(o + "：" + (miss.join("；") || "沒有資產") + "（這天不存）"); return; }
    const parts = {}; Object.keys(g).forEach(k=>parts[k] = Math.round(g[k]));
    if (byAcct["ctbc-pocket"]!=null) parts.stockPocket = Math.round(byAcct["ctbc-pocket"]);
    const ba = {}; Object.keys(byAcct).forEach(k=>ba[k] = Math.round(byAcct[k]));
    const data = {date:asOf, total:Math.round(total), parts, byAcct:ba, rate:rate||null, updatedAt:nowIso, src:"auto"};
    if (o!=="tony") data.owner = o;
    recs.push({id: o==="tony" ? asOf : o + "_" + asOf, data});
  });
  // 各帳戶持股明細（給 db_holdings）：成本 = FIFO 剩餘成本（含手續費、不扣股息），幣別 = 帳戶幣別
  const r2 = v => Math.round(v*100)/100;
  const hold = [];
  d.accounts.filter(a=>isTrade(a) && a.active!==false).forEach(a=>{
    const H = holdings(trades.filter(t=>acctOf(t)===a.id)), rows = [];
    let tc = 0, tm = 0, full = true;
    Object.keys(H).sort().forEach(k=>{
      const x = H[k]; if (!(x.shares>1e-9)) return;
      const p = lastPrice(k), sh = Math.round(x.shares*1e5)/1e5;
      const o = {symbol:k, shares:sh, cost:r2(x.cost), avgCost:r2(x.cost/x.shares), close:p};
      if (p!=null){ const mv = x.shares*p; o.marketValue = r2(mv); o.unrealized = r2(mv-x.cost); o.unrealizedPct = x.cost>0 ? r2((mv-x.cost)/x.cost*100) : null; tm += mv; }
      else full = false;
      tc += x.cost; rows.push(o);
    });
    if (!rows.length) return;
    const tot = {cost:r2(tc)};
    if (full){ tot.marketValue = r2(tm); tot.unrealized = r2(tm-tc); tot.unrealizedPct = tc>0 ? r2((tm-tc)/tc*100) : null; }
    hold.push({id:a.id, data:{account:a.id, owner:a.owner, currency:a.currency||"TWD", asOf, method:"FIFO（成本含手續費、不扣股息）", holdings:rows, total:tot, updatedAt:nowIso, src:"auto"}});
  });
  return {recs, warn, hold};
}

// 寫 db_holdings：一個帳戶一列，id 相同就原地覆蓋
function nwHoldingsWrite_(ss, hold, nowIso){
  if (!hold || !hold.length) return;
  let sh = ss.getSheetByName("db_holdings");
  if (!sh){ sh = ss.insertSheet("db_holdings"); sh.getRange(1,1,1,3).setValues([["id","json","updatedAt"]]); sh.setFrozenRows(1); }
  const n = sh.getLastRow(), ids = n>1 ? sh.getRange(2,1,n-1,1).getValues().map(r=>String(r[0])) : [];
  hold.forEach(h=>{
    const i = ids.indexOf(h.id), at = i>=0 ? i+2 : sh.getLastRow()+1;
    sh.getRange(at,1).setNumberFormat("@");
    sh.getRange(at,1,1,3).setValues([[h.id, JSON.stringify(h.data), nowIso]]);
    if (i<0) ids.push(h.id);
  });
}

// 寫 db_prices：每個代號一天一列（id = 代號_日期），回傳寫了幾列
function nwPricesWrite_(ss, quotes, asOf, nowIso){
  const num = v => { const x = parseFloat(String(v==null?"":v).replace(/[,%\s]/g,"")); return isFinite(x) ? x : null; };
  const dOf = t => { const m = String(t||"").match(/(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/); return m ? m[1]+"-"+("0"+m[2]).slice(-2)+"-"+("0"+m[3]).slice(-2) : null; };
  let twDate = null; quotes.forEach(r=>{ if (String(r[0]).trim()==="0050") twDate = dOf(r[5]); });
  if (!twDate || twDate > asOf) twDate = asOf;
  const recs = [];
  quotes.forEach(r=>{
    const s = String(r[0]||"").trim(), close = num(r[2]); if (!s || close==null) return;
    let date = s==="USDTWD" ? twDate : dOf(r[5]);
    if (!date || date > asOf) date = twDate;                     // 上櫃股的時間是「現在」，改用台股交易日
    const o = {symbol:s, date, close, updatedAt:nowIso, src:"auto"};
    const chg = num(r[3]), prev = num(r[4]);
    if (chg!=null) o.chg = chg; if (prev!=null) o.prevClose = prev; if (r[5]) o.time = String(r[5]);
    recs.push({id: s + "_" + date, data:o});
  });
  if (!recs.length) return 0;
  const sh = ss.getSheetByName("db_prices"); if (!sh) return 0;
  const n = sh.getLastRow(), old = n>1 ? sh.getRange(2,1,n-1,2).getValues() : [];
  const idx = {}; old.forEach((x,i)=>idx[String(x[0])] = i);
  const add = []; let cnt = 0;
  recs.forEach(r=>{
    const row = [r.id, JSON.stringify(r.data), nowIso], i = idx[r.id];
    if (i==null){ add.push(row); cnt++; return; }
    if (String(old[i][1]).indexOf("手填")>=0) return;
    sh.getRange(i+2,1,1,3).setValues([row]); cnt++;
  });
  if (add.length){
    const at = sh.getLastRow()+1;
    sh.getRange(at,1,add.length,1).setNumberFormat("@");
    sh.getRange(at,1,add.length,3).setValues(add);
  }
  return cnt;
}
