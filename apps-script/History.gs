// ===== 價格歷史（2026-12-07 建）=====
// 每檔股票的每日收盤存在「價格歷史」工作表：A 代號｜B JSON {"2026-12-07":91.65,...}｜C 更新時間。一檔一列。
// 不放在 db_ 開頭的工作表，因為網頁 APP 每 2 分鐘會下載全部 db_ 表；這張表只有在交易頁點「走勢」時才讀單一檔。
// histBackfill()：補從第一次交易到昨天的收盤（向 Yahoo 財經抓；台股上市 .TW、上櫃 .TWO、美金匯率 TWD=X）。按一次「執行」即可，重跑不會重複。
// histDaily_()：由每天 06:30 的 nwDaily 呼叫，存前一天收盤。
// histGet_()：給 doGet ?hist=代號 用。

const HIST_SHEET = "價格歷史";
const HIST_OTC = {"5381":1, "3491":1, "6182":1};   // 上櫃股（Google 代號寫 TPE: 但實際在櫃買）

function histSheet_(ss){
  let sh = ss.getSheetByName(HIST_SHEET);
  if (!sh){ sh = ss.insertSheet(HIST_SHEET); sh.getRange(1,1,1,3).setValues([["代號","收盤 JSON","更新時間"]]); sh.setFrozenRows(1); sh.getRange("A:A").setNumberFormat("@"); }
  return sh;
}
function histAll_(sh){
  const n = sh.getLastRow(), rows = n>1 ? sh.getRange(2,1,n-1,2).getValues() : [], m = {};
  rows.forEach((r,i)=>{ const s = String(r[0]).trim(); if (!s) return; let d = {}; try { d = JSON.parse(r[1]||"{}"); } catch(e){} m[s] = {row:i+2, d}; });
  return m;
}
// add = {代號: {日期: 收盤}}；keepOld=true 時已存在的日期不覆蓋（補歷史用），false 時覆蓋（每天收盤用）
function histMerge_(ss, add, keepOld, nowIso){
  const sh = histSheet_(ss), all = histAll_(sh);
  let cnt = 0;
  Object.keys(add).forEach(s=>{
    const cur = all[s] ? all[s].d : {};
    Object.keys(add[s]).forEach(d=>{ if (keepOld && cur[d]!=null) return; cur[d] = add[s][d]; cnt++; });
    const sorted = {}; Object.keys(cur).sort().forEach(d=>sorted[d] = cur[d]);
    const row = [[s, JSON.stringify(sorted), nowIso]];
    const at = all[s] ? all[s].row : sh.getLastRow()+1;
    sh.getRange(at,1).setNumberFormat("@");
    sh.getRange(at,1,1,3).setValues(row);
    all[s] = {row:at, d:sorted};
  });
  return cnt;
}
function histGet_(sym){
  const sh = SpreadsheetApp.getActive().getSheetByName(HIST_SHEET);
  if (!sh) return {ok:true, symbol:sym, hist:{}};
  const all = histAll_(sh);
  return {ok:true, symbol:sym, hist: all[sym] ? all[sym].d : {}};
}

// 每天：工作表1 的現價 → 前一天收盤（日期取「交易時間」欄；上櫃股與匯率用 0050 的日期）
function histDaily_(ss, quotes, asOf, nowIso){
  const num = v => { const x = parseFloat(String(v==null?"":v).replace(/[,%\s]/g,"")); return isFinite(x) ? x : null; };
  const dOf = t => { const m = String(t||"").match(/(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/); return m ? m[1]+"-"+("0"+m[2]).slice(-2)+"-"+("0"+m[3]).slice(-2) : null; };
  let tw = null; quotes.forEach(r=>{ if (String(r[0]).trim()==="0050") tw = dOf(r[5]); });
  if (!tw || tw > asOf) tw = asOf;
  const add = {};
  quotes.forEach(r=>{
    const s = String(r[0]||"").trim(), c = num(r[2]); if (!s || c==null) return;
    let d = s==="USDTWD" ? tw : dOf(r[5]);
    if (!d || d > asOf) d = tw;
    (add[s] = add[s] || {})[d] = c;
  });
  return histMerge_(ss, add, false, nowIso);
}

// 補歷史：在 Apps Script 上方選 histBackfill → 按「執行」。結果寫在 db_settings 的 histBackfill，也看得到「執行記錄」。
function histBackfill(){
  const ss = SpreadsheetApp.getActive(), nowIso = new Date().toISOString();
  const quotes = ss.getRange("工作表1!A2:F200").getDisplayValues().filter(r=>String(r[0]).trim());
  // 每檔從第一次交易那天開始抓
  const first = {}; let first0 = null;
  const ts = ss.getSheetByName("db_trades"), n = ts.getLastRow();
  (n>1 ? ts.getRange(2,2,n-1,1).getValues() : []).forEach(r=>{ let t = {}; try { t = JSON.parse(r[0]||"{}"); } catch(e){} if (!t.symbol || !t.date) return; if (!first[t.symbol] || t.date < first[t.symbol]) first[t.symbol] = t.date; if (!first0 || t.date < first0) first0 = t.date; });
  const add = {}, ok = [], fail = [];
  quotes.forEach(r=>{
    const s = String(r[0]).trim(), g = String(r[1]||"").trim();
    const from = first[s] || first0; if (!from) return;
    const codes = s==="USDTWD" ? ["TWD=X"] : /^(TPEX|TPE):/.test(g) ? (HIST_OTC[s] || /^TPEX:/.test(g) ? [s+".TWO", s+".TW"] : [s+".TW", s+".TWO"]) : [s];
    let got = null, err = "";
    for (const code of codes){
      try { got = histYahoo_(code, from); if (got && Object.keys(got).length) break; got = null; } catch(e){ err = String(e).slice(0,120); }
      Utilities.sleep(400);
    }
    if (got){ add[s] = got; ok.push(s + " " + Object.keys(got).length + " 天"); } else fail.push(s + (err ? "（" + err + "）" : ""));
    Utilities.sleep(400);
  });
  const cnt = histMerge_(ss, add, true, nowIso);
  const res = {ranAt:nowIso, added:cnt, ok, fail};
  const st = ss.getSheetByName("db_settings");
  if (st){ const m = st.getLastRow(), ids = m>1 ? st.getRange(2,1,m-1,1).getValues().map(x=>String(x[0])) : []; const i = ids.indexOf("histBackfill"), at = i>=0 ? i+2 : m+1; st.getRange(at,1).setNumberFormat("@"); st.getRange(at,1,1,3).setValues([["histBackfill", JSON.stringify(res), nowIso]]); }
  Logger.log("新增 " + cnt + " 筆收盤｜成功 " + ok.length + " 檔｜失敗：" + (fail.join("、") || "無"));
  return res;
}

// Yahoo 財經每日收盤：回傳 {日期: 收盤}。日期用交易所當地時區。
// 收盤是拆股調整後的價格；拆股若發生在第一次交易之後（帳本會記一筆「分割」），拆股前的價格換回當時原價，才對得上當時的股數。
function histYahoo_(code, from){
  const p1 = Math.floor(new Date(from + "T00:00:00Z").getTime()/1000) - 86400*3, p2 = Math.floor(Date.now()/1000);
  const url = "https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(code) + "?period1=" + p1 + "&period2=" + p2 + "&interval=1d&events=split";
  const r = UrlFetchApp.fetch(url, {muteHttpExceptions:true, headers:{"User-Agent":"Mozilla/5.0"}});
  if (r.getResponseCode() !== 200) throw new Error("HTTP " + r.getResponseCode());
  const j = JSON.parse(r.getContentText()), res = j.chart && j.chart.result && j.chart.result[0];
  if (!res || !res.timestamp) return null;
  const tz = (res.meta && res.meta.exchangeTimezoneName) || "Asia/Taipei";
  const cl = (res.indicators.quote[0] || {}).close || [];
  const splits = res.events && res.events.splits ? Object.keys(res.events.splits).map(k=>res.events.splits[k]).filter(x=>x.date*1000 > new Date(from+"T00:00:00Z").getTime()) : [];
  const today = Utilities.formatDate(new Date(), tz, "yyyy-MM-dd"), out = {};
  res.timestamp.forEach((t,i)=>{
    let c = cl[i]; if (c==null || !(c>0)) return;
    const d = Utilities.formatDate(new Date(t*1000), tz, "yyyy-MM-dd");
    if (d < from || d >= today) return;                      // 今天還沒收盤的不存
    splits.forEach(s=>{ if (t < s.date && s.denominator>0) c = c * s.numerator / s.denominator; });
    out[d] = Math.round(c*10000)/10000;
  });
  return out;
}
