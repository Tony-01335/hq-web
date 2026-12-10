// ===== 除息日曆（2026-12-10，Tony 同意）=====
// 每天自動查「帳戶持有（或最近交易過）的股票」的除息資料，存在「除息日曆」工作表（不是 db_ 開頭，不會拖慢 APP 每 2 分鐘的下載）。
// 一檔一列：A 代號｜B JSON {mkt, status, events:[{ex,pay,amt,cur,src,kind}], srcs, fetchedAt, lastOk, err}｜C 更新時間。
//   events 裡 kind: "cash" 現金股利、"stock" 配股（無償配股，不是現金）、"split" 分割／合併（不是股利）。
// 來源：美股 Alpha Vantage（要免費金鑰，放「指令碼屬性」AV_KEY；有除息日、發放日、金額）＋Yahoo 財經（沒金鑰時的備援，沒有發放日）；
//       台股 證交所 openapi TWT48U（上市預告）、櫃買 tpex_exright_prepost（上櫃預告）＋Yahoo 財經 .TW/.TWO（已除息的歷史）。台股沒有發放日。
// 只當「比對用」：APP 以顧問留言為準，日曆只補漏、標不一致，不覆蓋顧問資料。
// 失敗時保留上一次成功的資料（status:"stale"），不會把舊資料清掉；沒查到（ETF 沒收錄等）標 nodata，APP 不會把 nodata 當成「沒有除息」。
// 免費額度：Alpha Vantage 一天 25 次，一次只查美股持股（約 8 檔）；每檔 20 小時內不重查。Yahoo／證交所沒有硬上限，總共一天幾十次。
// 函式：dcSetup（建每天 07:30 觸發器並跑一次）、dcDaily、dcGet_（給 doGet ?divcal=1）。結果摘要寫 db_settings 的 divCal。

const DC_SHEET = "除息日曆";
const DC_OTC = {"5381":1, "3491":1, "6182":1};   // 上櫃股（Yahoo 用 .TWO、櫃買預告）；其他 4 碼以內的台股試 .TW 再 .TWO
const DC_KEEP_DAYS = 200;                         // 日曆只留近 200 天以後的事件

function dcSetup(){
  ScriptApp.getProjectTriggers().forEach(t=>{ if (t.getHandlerFunction()==="dcDaily") ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger("dcDaily").timeBased().atHour(7).nearMinute(30).everyDays(1).inTimezone("Asia/Taipei").create();
  return dcDaily();
}

function dcSheet_(ss){
  let sh = ss.getSheetByName(DC_SHEET);
  if (!sh){ sh = ss.insertSheet(DC_SHEET); sh.getRange(1,1,1,3).setValues([["代號","JSON","更新時間"]]); sh.setFrozenRows(1); sh.getRange("A:A").setNumberFormat("@"); }
  return sh;
}
function dcAll_(sh){
  const n = sh.getLastRow(), rows = n>1 ? sh.getRange(2,1,n-1,3).getValues() : [], m = {};
  rows.forEach((r,i)=>{ const s = String(r[0]).trim(); if (!s) return; let d = {}; try { d = JSON.parse(r[1]||"{}"); } catch(e){} m[s] = {row:i+2, d:d}; });
  return m;
}
function dcTodayTw_(){ return Utilities.formatDate(new Date(), "Asia/Taipei", "yyyy-MM-dd"); }
function dcAddDays_(ymd, k){ const t = new Date(ymd+"T00:00:00Z"); t.setUTCDate(t.getUTCDate()+k); return t.toISOString().slice(0,10); }

// 要查哪些代號：持股淨股數 > 0，或最近 120 天有交易（賣掉前已除息的也還有股利）
function dcSymbols_(ss){
  const sh = ss.getSheetByName("db_trades"); if (!sh) return [];
  const n = sh.getLastRow(); if (n<2) return [];
  const rows = sh.getRange(2,2,n-1,1).getValues(), net = {}, last = {};
  const since = dcAddDays_(dcTodayTw_(), -120);
  rows.forEach(r=>{ let t; try { t = JSON.parse(r[0]); } catch(e){ return; }
    const s = String(t.symbol||"").trim().toUpperCase(); if (!s || s==="USDTWD" || !/^[A-Z0-9.\-]{1,12}$/.test(s)) return;
    const sh0 = Number(t.shares)||0;
    if (t.type==="buy") net[s] = (net[s]||0)+sh0; else if (t.type==="sell") net[s] = (net[s]||0)-sh0; else net[s] = net[s]||0;
    if (t.date && (!last[s] || t.date>last[s])) last[s] = t.date; });
  return Object.keys(last).filter(s=>net[s]>1e-6 || last[s]>=since).sort();
}

function dcFetch_(url){
  const r = UrlFetchApp.fetch(url, {muteHttpExceptions:true, headers:{"User-Agent":"Mozilla/5.0"}});
  if (r.getResponseCode()!==200) throw new Error("HTTP "+r.getResponseCode()+" "+url.slice(0,60));
  return r.getContentText();
}

// ---- Yahoo：近一年除息（日期＋金額）與分割。美股、台股都能用；沒有發放日，也看不到「還沒公告」的未來除息 ----
function dcYahoo_(yahooSym){
  const j = JSON.parse(dcFetch_("https://query1.finance.yahoo.com/v8/finance/chart/"+encodeURIComponent(yahooSym)+"?range=1y&interval=1d&events=div%2Csplit"));
  const res = j.chart && j.chart.result && j.chart.result[0]; if (!res) throw new Error("Yahoo 無資料 "+yahooSym);
  const ev = res.events || {}, out = [], cur = (res.meta && res.meta.currency) || null;
  Object.keys(ev.dividends||{}).forEach(k=>{ const d = ev.dividends[k]; if (!(d.amount>0)) return;
    out.push({ex:Utilities.formatDate(new Date(d.date*1000), "UTC", "yyyy-MM-dd"), pay:null, amt:Math.round(d.amount*1e6)/1e6, cur:cur, src:"Yahoo", kind:"cash"}); });
  Object.keys(ev.splits||{}).forEach(k=>{ const s = ev.splits[k];
    out.push({ex:Utilities.formatDate(new Date(s.date*1000), "UTC", "yyyy-MM-dd"), pay:null, amt:null, ratio:(s.numerator||0)+":"+(s.denominator||0), src:"Yahoo", kind:"split"}); });
  return out;
}

// ---- Alpha Vantage：美股，有除息日、發放日、金額（含已宣告的未來除息）----
function dcAV_(sym){
  const key = PropertiesService.getScriptProperties().getProperty("AV_KEY"); if (!key) return null;
  const txt = dcFetch_("https://www.alphavantage.co/query?function=DIVIDENDS&symbol="+encodeURIComponent(sym)+"&datatype=csv&apikey="+encodeURIComponent(key));
  if (txt.indexOf("ex_dividend_date")!==0) throw new Error("AV 回應異常："+txt.slice(0,80).replace(/\s+/g," "));
  const since = dcAddDays_(dcTodayTw_(), -DC_KEEP_DAYS), out = [];
  txt.split(/\r?\n/).slice(1).forEach(line=>{ const c = line.split(","); if (c.length<5 || !/^\d{4}-\d\d-\d\d$/.test(c[0]) || c[0]<since) return;
    const amt = parseFloat(c[4]); if (!(amt>0)) return;
    out.push({ex:c[0], pay:/^\d{4}-\d\d-\d\d$/.test(c[3]) ? c[3] : null, amt:amt, cur:"USD", src:"AlphaVantage", kind:"cash"}); });
  return out;
}

// ---- 證交所／櫃買預告：欄位名稱沒實測過，所以用「找得到什麼就用什麼」的寬鬆解析；解析不出來就回空，不亂猜 ----
function dcRocToIso_(v){
  const s = String(v||"").trim(); let m;
  if ((m = s.match(/^(\d{4})[\/\-.](\d{1,2})[\/\-.](\d{1,2})$/))) return m[1]+"-"+("0"+m[2]).slice(-2)+"-"+("0"+m[3]).slice(-2);
  if ((m = s.match(/^(\d{2,3})[\/\-.](\d{1,2})[\/\-.](\d{1,2})$/))) return (Number(m[1])+1911)+"-"+("0"+m[2]).slice(-2)+"-"+("0"+m[3]).slice(-2);
  if ((m = s.match(/^(\d{8})$/))) return s.slice(0,4)+"-"+s.slice(4,6)+"-"+s.slice(6,8);
  if ((m = s.match(/^(\d{3})(\d\d)(\d\d)$/))) return (Number(m[1])+1911)+"-"+m[2]+"-"+m[3];
  return null;
}
function dcAnnounce_(url){
  const arr = JSON.parse(dcFetch_(url)); if (!Array.isArray(arr)) throw new Error("預告格式不是陣列");
  const out = {}, sample = arr[0] ? Object.keys(arr[0]) : [];
  arr.forEach(o=>{
    const code = String(o.Code || o.SecuritiesCompanyCode || o["股票代號"] || o["公司代號"] || "").trim(); if (!code) return;
    let ex = null, cash = null, stock = null;
    Object.keys(o).forEach(k=>{ const v = o[k];
      if (!ex && /除權|除息|ExR|ExD|Ex/i.test(k) && /日|Date/i.test(k)) ex = dcRocToIso_(v);
      if (/現金|Cash/i.test(k) && /股利|Dividend|息/i.test(k) && v!=="" && !isNaN(parseFloat(v))) cash = parseFloat(v);
      if (/股票|無償|Stock/i.test(k) && /股利|配股|Dividend|Share/i.test(k) && v!=="" && !isNaN(parseFloat(v))) stock = parseFloat(v); });
    if (!ex) return;
    (out[code] = out[code]||[]).push({ex:ex, pay:null, amt:cash, cur:"TWD", src:/tpex/.test(url)?"TPEx":"TWSE", kind:(stock>0 && !(cash>0)) ? "stock" : "cash", stockPer:stock});
  });
  return {by:out, sample:sample, n:arr.length};
}

function dcMerge_(list){   // 同一個除息日只留一筆：有發放日、有金額、來源較準的優先
  const rank = {AlphaVantage:3, TWSE:2, TPEx:2, Yahoo:1}, by = {};
  list.forEach(e=>{ const k = e.kind+"|"+e.ex, o = by[k];
    if (!o){ by[k] = Object.assign({}, e); return; }
    const b = (rank[e.src]||0) > (rank[o.src]||0) ? Object.assign({}, e) : o, a = b===o ? e : o;
    if (!b.pay && a.pay) b.pay = a.pay; if (!(b.amt>0) && a.amt>0) b.amt = a.amt;
    by[k] = b; });
  return Object.keys(by).sort().map(k=>by[k]);
}

function dcDaily(){
  const ss = SpreadsheetApp.getActive(), sh = dcSheet_(ss), all = dcAll_(sh), now = new Date(), nowIso = now.toISOString();
  const stat = {lastRun:nowIso, asOf:dcTodayTw_(), total:0, ok:[], nodata:[], fail:{}, notes:[], hasAvKey:!!PropertiesService.getScriptProperties().getProperty("AV_KEY")};
  let syms = []; try { syms = dcSymbols_(ss); } catch(e){ stat.fail["_symbols"] = String(e).slice(0,150); }
  stat.total = syms.length;
  // 台股預告（一次抓全部）
  const ann = {}; let annSample = {};
  [["TWSE","https://openapi.twse.com.tw/v1/exchangeReport/TWT48U"], ["TPEx","https://www.tpex.org.tw/openapi/v1/tpex_exright_prepost"]].forEach(p=>{
    try { const r = dcAnnounce_(p[1]); annSample[p[0]] = {fields:r.sample, rows:r.n}; Object.keys(r.by).forEach(c=>{ (ann[c] = ann[c]||[]).push.apply(ann[c], r.by[c]); }); }
    catch(e){ stat.notes.push(p[0]+" 預告失敗："+String(e).slice(0,100)); } });
  stat.announce = annSample;
  const cutoff = dcAddDays_(stat.asOf, -DC_KEEP_DAYS), avCache = {};
  syms.forEach(s=>{
    const isTw = /^\d/.test(s), prev = all[s] ? all[s].d : null; let evs = [], srcs = [], err = null;
    try {
      if (isTw){
        const ys = DC_OTC[s] ? [s+".TWO"] : [s+".TW", s+".TWO"];
        for (let i=0;i<ys.length;i++){ try { evs = evs.concat(dcYahoo_(ys[i])); srcs.push("Yahoo"); break; } catch(e){ if (i===ys.length-1) err = String(e).slice(0,120); } }
        if (ann[s]){ evs = evs.concat(ann[s]); srcs.push(ann[s][0].src); }
      } else {
        let av = null; try { av = dcAV_(s); } catch(e){ err = String(e).slice(0,120); }
        if (av){ evs = evs.concat(av); srcs.push("AlphaVantage"); }
        try { evs = evs.concat(dcYahoo_(s)); srcs.push("Yahoo"); } catch(e){ if (!av) err = err || String(e).slice(0,120); }
      }
    } catch(e){ err = String(e).slice(0,120); }
    evs = dcMerge_(evs.filter(e=>e.ex>=cutoff));
    let status;
    if (srcs.length){ status = evs.length ? "ok" : "nodata"; }   // 有來源回應但沒有任何除息＝可能真的沒有，或來源沒收錄（ETF）；APP 一律不當成「確定沒有」
    else { status = "fail"; }
    let rec;
    if (status==="fail" && prev && prev.events){ rec = Object.assign({}, prev, {status:"stale", err:err, fetchedAt:nowIso}); stat.fail[s] = "沿用舊資料："+err; }
    else { rec = {mkt:isTw?"TW":"US", status:status, events:evs, srcs:srcs, fetchedAt:nowIso, lastOk:status==="fail" ? (prev&&prev.lastOk)||null : nowIso, err:err}; if (status==="fail") stat.fail[s] = err; else if (status==="nodata") stat.nodata.push(s); else stat.ok.push(s); }
    const at = all[s] ? all[s].row : sh.getLastRow()+1;
    sh.getRange(at,1).setNumberFormat("@");
    sh.getRange(at,1,1,3).setValues([[s, JSON.stringify(rec), nowIso]]);
    all[s] = {row:at, d:rec};
    Utilities.sleep(isTw ? 150 : 300);
  });
  dcStatus_(ss, stat);
  return stat;
}

function dcStatus_(ss, o){
  const sh = ss.getSheetByName("db_settings"); if (!sh) return;
  const n = sh.getLastRow(), ids = n>1 ? sh.getRange(2,1,n-1,1).getValues().map(r=>String(r[0])) : [];
  const i = ids.indexOf("divCal"), at = i>=0 ? i+2 : n+1;
  sh.getRange(at,1).setNumberFormat("@");
  sh.getRange(at,1,1,3).setValues([["divCal", JSON.stringify(o), o.lastRun]]);
}

// 給 doGet ?divcal=1：整張表（一檔一列，很小）
function dcGet_(){
  const sh = SpreadsheetApp.getActive().getSheetByName(DC_SHEET);
  if (!sh) return {ok:true, cal:{}, at:null};
  const all = dcAll_(sh), cal = {};
  Object.keys(all).forEach(s=>{ cal[s] = all[s].d; });
  return {ok:true, cal:cal};
}

// ---- 探測（只跑一次看結果，不影響日曆）：各網站對幾檔持股抓得到什麼，結果寫 db_settings 的 divCalProbe ----
// 網站不是官方 API，所以先看實際回應再決定要不要接；每個網址只留狀態碼、長度、含「除息／發放」關鍵字附近的一小段文字。
function dcProbe(){
  const urls = {
    "cmoney_00878":"https://www.cmoney.tw/finance/f00025.aspx?s=00878",
    "yahootw_00878":"https://tw.stock.yahoo.com/quote/00878.TW/dividend",
    "yahootw_2330":"https://tw.stock.yahoo.com/quote/2330.TW/dividend",
    "futu_NVDA":"https://www.futunn.com/stock/NVDA-US",
    "futu_NVDA_div":"https://www.futunn.com/quote-api/quote-v2/get-dividend-info?stockId=NVDA-US",
    "twse_TWT48U":"https://openapi.twse.com.tw/v1/exchangeReport/TWT48U",
    "tpex_prepost":"https://www.tpex.org.tw/openapi/v1/tpex_exright_prepost",
    "yahoo_chart_NVDA":"https://query1.finance.yahoo.com/v8/finance/chart/NVDA?range=1y&interval=1d&events=div"
  }, out = {};
  Object.keys(urls).forEach(k=>{
    try {
      const r = UrlFetchApp.fetch(urls[k], {muteHttpExceptions:true, headers:{"User-Agent":"Mozilla/5.0"}}), t = r.getContentText();
      const hits = []; const re = /(除息|除權|發放|發放日|ex[-_ ]?div|payment|Ex-Dividend)/ig; let m, n = 0;
      while ((m = re.exec(t)) && n<3){ hits.push(t.slice(Math.max(0,m.index-40), m.index+120).replace(/\s+/g," ")); n++; re.lastIndex = m.index+160; }
      out[k] = {code:r.getResponseCode(), len:t.length, head:t.slice(0,160).replace(/\s+/g," "), hits:hits};
    } catch(e){ out[k] = {err:String(e).slice(0,150)}; }
    Utilities.sleep(300);
  });
  const ss = SpreadsheetApp.getActive(), sh = ss.getSheetByName("db_settings"); if (!sh) return out;
  const n = sh.getLastRow(), ids = n>1 ? sh.getRange(2,1,n-1,1).getValues().map(r=>String(r[0])) : [];
  const i = ids.indexOf("divCalProbe"), at = i>=0 ? i+2 : n+1, now = new Date().toISOString();
  sh.getRange(at,1).setNumberFormat("@");
  sh.getRange(at,1,1,3).setValues([["divCalProbe", JSON.stringify(out).slice(0,45000), now]]);
  return out;
}

// ---- 探測 2（12/10 第一輪結果後）：Yahoo 股市（台灣）股利頁裡有沒有發放日；Yahoo 美股 calendarEvents（要 crumb）有沒有未來除息／發放日 ----
// 結果寫 db_settings 的 divCalProbe2。
function dcProbe2(){
  const out = {};
  ["00878","2330","00924"].forEach(s=>{
    try {
      const r = UrlFetchApp.fetch("https://tw.stock.yahoo.com/quote/"+s+".TW/dividend", {muteHttpExceptions:true, headers:{"User-Agent":"Mozilla/5.0"}}), t = r.getContentText();
      const keys = {}, re = /"([A-Za-z]*(?:[Pp]ayDate|[Pp]ayDay|exDividend|ExDividend|exDate|dividendDate|cashDividend|[Dd]istributionDate|[Pp]aymentDate)[A-Za-z]*)"\s*:/g; let m;
      while ((m = re.exec(t))){ if (!keys[m[1]]) keys[m[1]] = t.slice(Math.max(0,m.index-80), m.index+260).replace(/\s+/g," "); if (Object.keys(keys).length>=6) break; }
      const ix = t.indexOf("發放日"); out["yahootw_"+s] = {code:r.getResponseCode(), len:t.length, keys:keys, pay:ix>=0 ? t.slice(Math.max(0,ix-200), ix+400).replace(/\s+/g," ") : null};
    } catch(e){ out["yahootw_"+s] = {err:String(e).slice(0,150)}; }
    Utilities.sleep(400);
  });
  try {
    const r0 = UrlFetchApp.fetch("https://fc.yahoo.com", {muteHttpExceptions:true, followRedirects:false, headers:{"User-Agent":"Mozilla/5.0"}});
    const sc = r0.getAllHeaders()["Set-Cookie"], cookie = (Array.isArray(sc) ? sc : [sc||""]).map(c=>String(c).split(";")[0]).join("; ");
    const cr = UrlFetchApp.fetch("https://query1.finance.yahoo.com/v1/test/getcrumb", {muteHttpExceptions:true, headers:{"User-Agent":"Mozilla/5.0", "Cookie":cookie}}), crumb = cr.getContentText();
    const q = UrlFetchApp.fetch("https://query1.finance.yahoo.com/v10/finance/quoteSummary/NVDA?modules=calendarEvents,summaryDetail&crumb="+encodeURIComponent(crumb), {muteHttpExceptions:true, headers:{"User-Agent":"Mozilla/5.0", "Cookie":cookie}});
    out.yahoo_calendar_NVDA = {crumbCode:cr.getResponseCode(), crumbLen:crumb.length, code:q.getResponseCode(), body:q.getContentText().slice(0,900)};
  } catch(e){ out.yahoo_calendar_NVDA = {err:String(e).slice(0,200)}; }
  const ss = SpreadsheetApp.getActive(), sh = ss.getSheetByName("db_settings"); if (!sh) return out;
  const n = sh.getLastRow(), ids = n>1 ? sh.getRange(2,1,n-1,1).getValues().map(r=>String(r[0])) : [];
  const i = ids.indexOf("divCalProbe2"), at = i>=0 ? i+2 : n+1, now = new Date().toISOString();
  sh.getRange(at,1).setNumberFormat("@");
  sh.getRange(at,1,1,3).setValues([["divCalProbe2", JSON.stringify(out).slice(0,45000), now]]);
  return out;
}
