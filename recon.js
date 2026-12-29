// 資金勾稽（銀行餘額自動對帳）第一階段 — Tony 2026-12-10 同意
// 只讀、只提醒：用銀行餘額變動對照 交易（交割／股息）＋記帳收支＋規則（折讓、定存息、利息），
// 對不上的標「?」請 Tony 回答。回答存 db recon（不改餘額／交易／記帳／淨值）。
// 回答「本金投入」存在 db recon（label），之後本金計算可讀。
// 依賴 index.html 的全域：balances、allTrades、accounts、acctOf、isTradeAcct、today、fmt、$、page、renderAcctPage、goTrade、setType、bAcct
(function(){
"use strict";
// Tony 回答過的差額當成已知的進出（12/17）：同一天餘額後來又變（例如早上記一次、下午換匯後再記一次），回答過的那部分照樣扣掉，只問多出來的
const ANS_SKIP = new Set(["晚點再說","餘額記錯","股息"]);
function ansFlows(u){ return rcAns.filter(a=>a.unit===u.id && !a.entry && a.seen && typeof a.amt==="number" && !ANS_SKIP.has(a.label))
  .map(a=>({id:"a:"+a.id, acct:u.ids[0], amt:a.amt, lo:addD(a.seen,-3), hi:a.seen, date:a.seen, pin:true, pinT:a.seenT||null, label:a.label+(a.auto?"（已固定）":"（你確認過）"), principal:/本金投入/.test(a.label) ? a.amt : 0})); }
// 證券戶 → 交割銀行帳戶（推定，Tony 確認後可改）
const SETTLE = {"fubon-sec":"fubon-cash","cathay-us":"cathay-usd","ctbc-pocket":"ctbc-cash","c-sec":"c-cash","vault-sec":"vault-cash"};
const REBATE = new Set(["fubon-cash","vault-cash","c-cash","ctbc-cash"]);   // 月初手續費折讓會入的帳戶
// 固定扣款／固定轉入規則（12/11 隱私：不寫在公開程式裡，放試算表 db_settings 的 reconRules，格式 {fixed:[{acct, day, min, max, label}]}；
// day＝每月幾號前後（前 2 天到後 5 天，跨月也算），min/max＝金額範圍（負數＝扣款）。讀不到 reconRules 就不顯示對帳。 每年一次的規則放 reconRules.yearly（欄位同 fixed 再加 month，舊版程式不認得會整條忽略）。
let FIXED = [], RULES = {fixed:[], off:[]}, rcRulesReady = false;
// 內建規則（不含個人金額）：可以在校準清單停用，停用的 id 記在 reconRules.off
const BUILTIN = [
  {id:"rebate", label:"手續費折讓", desc:"交割戶每月 10 號前、1,500 元以下的入帳"},
  {id:"tdint",  label:"定存息",     desc:"有定存的銀行，小額入帳（約定存×年息÷12）"},
  {id:"semi",   label:"活存利息",   desc:"6 月、12 月 19～26 號的小額入帳"}];
const bOn = id => !(RULES.off||[]).includes(id);
const WINDOW = 30, MARGIN = 14, SHOW = 14, ASK_BIZ = 2;   // MARGIN：多算 14 天再只顯示 30 天，視窗起點不會切在還沒結清的幾筆中間（12/28 查到 1/5 會誤問 12/8）
   // 算 30 天、明細顯示 14 天、等 2 個營業日才問
let rcHoldLog = {}, rcLabelOff = [], rcTx = [], usedAll = new Set(), rcEntries = [], rcAns = [], rcOv = [], rcLog = [], rcDb = null, rcReady = false, ruleStats = {};   // 記帳讀到前不顯示，避免薪資等先閃「?」

const addD = (s, n) => { const d = new Date(s+"T00:00:00Z"); d.setUTCDate(d.getUTCDate()+n); return d.toISOString().slice(0,10); };
const dow = s => new Date(s+"T00:00:00Z").getUTCDay();
// 營業日＝週一到五且不是台股休市日；休市日讀計算核心寫的 db_settings engineState.holidays.TW（和總覽、定期定額同一份，12/11 自查第 15 項），讀不到只跳週末
const hol = () => { const H = window.engineSt?.holidays?.TW; return Array.isArray(H) ? H : []; };
const isBiz = d => dow(d)%6 && !hol().includes(d);
function addBiz(s, n){ let d = s; while (n>0){ d = addD(d,1); if (isBiz(d)) n--; } return d; }
function bizBetween(a, b){ let n = 0, d = a; while (d < b){ d = addD(d,1); if (isBiz(d)) n++; } return n; }
const md = s => s.slice(5).replace("-","/");
// 12/17 Tony：每次記餘額（每張截圖）分開看，同一天照時間排。hm：台北時間 HH:mm；只有記錄時間和那筆餘額同一天才顯示（隔天補記的舊資料不顯示時間，免得誤會）
const tpe = t => { const x = Date.parse(t||""); if (isNaN(x)) return null; const d = new Date(x + 8*36e5); return {ymd:d.toISOString().slice(0,10), hm:d.toISOString().slice(11,16)}; };
const hm = (date, t) => { const z = tpe(t); return z && z.ymd===date ? z.hm : ""; };
const when = (date, t) => { const h = hm(date, t); return md(date) + (h ? " "+h : ""); };
const span = (fd, ft, td2, tt) => fd===td2 && hm(fd,ft) && hm(td2,tt) ? `${md(fd)} ${hm(fd,ft)}→${hm(td2,tt)}` : `${when(fd,ft)}→${when(td2,tt)}`;

// 同銀行、同幣別的現金＋定存算一個對帳單位（國泰現金/定存互轉不算進出）
function units(){
  const m = {};
  accounts.filter(a=>!isTradeAcct(a) && a.active!==false && ["cash","td","fx"].includes(a.type)).forEach(a=>{
    const k = a.owner+"|"+a.bank+"|"+(a.currency||"TWD");
    (m[k] = m[k] || {id:k, owner:a.owner, bank:a.bank, cur:a.currency||"TWD", accts:[]}).accts.push(a);
  });
  Object.values(m).forEach(u=>{ u.accts.sort((x,y)=>(x.order||0)-(y.order||0)); u.ids = u.accts.map(a=>a.id); u.dp = u.cur==="USD"?2:0; u.tol = u.cur==="USD"?0.02:1;
    u.name = (u.owner!=="tony" ? (OWNER[u.owner]||"").replace("（代管）","")+" " : "") + u.bank + (u.accts.length===1 && u.accts[0].type==="fx" ? " 美金" : ""); });
  return Object.values(m);
}
// 單位的每日餘額：每個有記餘額的日期，各帳戶取當天以前最後一筆相加
function series(u, from){
  // 12/17：同一天記好幾次，資料服務會把被蓋掉的舊值留在 hist [{amount, at}]；這些也當成當天的時間點，早上和下午的變動才不會混在一起。
  // 沒有 hist 的舊資料：每天一個點（當天最後的值），和以前完全一樣。
  const bs = balances.filter(b=>u.ids.includes(b.account));
  const pts = new Map();
  bs.forEach(b=>{ if (b.date < from) return; pts.set(b.date+"|~", {date:b.date, at:"~"});
    (Array.isArray(b.hist) ? b.hist : []).forEach(h=>{ if (h && h.at && h.at < (b.updatedAt||"~")) pts.set(b.date+"|"+h.at, {date:b.date, at:h.at}); }); });
  const valAt = (id, p) => { let x = null; bs.forEach(b=>{ if (b.account===id && b.date<p.date && (!x||b.date>x.date)) x=b; });
    const row = bs.find(b=>b.account===id && b.date===p.date);
    if (!row || p.at==="~" || (row.updatedAt||"~") <= p.at) return row ? row.amount : x ? x.amount : null;
    const h = (Array.isArray(row.hist) ? row.hist : []).filter(h=>h && h.at && h.at <= p.at).sort((a,b)=>a.at<b.at?-1:1).pop();
    return h ? h.amount : x ? x.amount : null; };
  const out = [];
  [...pts.values()].sort((a,b)=>a.date!==b.date ? (a.date<b.date?-1:1) : (a.at<b.at?-1:1)).forEach(p=>{
    let s = 0; u.ids.forEach(id=>{ const v = valAt(id, p); if (v!=null) s += v; }); const amt = Math.round(s*100)/100;
    const prev = out[out.length-1];
    if (p.at!=="~" && prev && prev.amt===amt) return;   // 時間點沒變化就不另外切一段
    // t：這次記餘額的實際時間（顯示「12/17 10:48」、同一天照時間排）；當天最後一次＝這天各帳戶最晚的 updatedAt
    const t = p.at!=="~" ? p.at : bs.filter(b=>b.date===p.date).reduce((m,b)=>(b.updatedAt||"") > m ? b.updatedAt : m, "") || null;
    out.push({date:p.date, at:p.at, t, amt}); });
  return out;
}
const SYMNAME = t => t.symbol + (t.type==="div" ? " 股息" : t.type==="sell" ? " 賣出" : " 買進");
function flows(from){
  const out = [];
  allTrades.forEach(t=>{
    const sa = SETTLE[acctOf(t)]; if (!sa || !t.date || t.date < addD(from,-7)) return;
    let amt; if (t.type==="buy") amt = -t.amount; else if (t.type==="sell"||t.type==="div") amt = +t.amount; else return;
    if (!amt || !isFinite(amt)) return;
    // 台股一般買賣 T+2 扣／入帳，定期定額扣款日前後；美股 T+1；股息發放日前後
    const lo = addD(t.date, t.type==="div" ? -2 : -1), hi = addBiz(t.date, 3), exp = t.type==="div" ? t.date : addBiz(t.date, sa==="cathay-usd" ? 1 : 2);   // exp＝照規定該交割的日子（美股 T+1、台股 T+2）
    out.push({id:"t:"+t.id, acct:sa, amt, lo, hi, exp, date:t.date, label:SYMNAME(t)+(t.type!=="div"&&t.shares?` ${fmt(t.shares,0)} 股`:""), t});
  });
  // 記帳：只看 Tony、1,000 元以上（小額多是信用卡／現金，銀行不會動）；不知道哪個帳戶，所以任何 Tony 台幣帳戶都可以對
  rcEntries.forEach(e=>{
    if (!e.date || e.date < addD(from,-3) || !(e.amount>=1000)) return;
    out.push({id:"e:"+e.id, acct:"*tony", amt:e.kind==="income"?e.amount:-e.amount, lo:addD(e.date,-3), hi:addD(e.date,3), date:e.date,
      label:(e.note||e.category||"記帳")+"（記帳）"});
  });
  return out;
}
// 定期定額預扣：只有部分現金戶扣款日會先圈扣整數金額（reconRules.dcaHold 列出是哪些戶）。
// 預扣金額＝策略裡各檔定期定額「設定金額」的合計（跟著策略走，程式與公開 repo 不寫金額）；真正的買進成本一律是交易頁的實際成交，
// 預扣比實際成交多出來的差額另列「暫扣」，銀行更新（通常當晚，最晚幾天內）退回後再列「退回預扣」。
// 暫扣必須連同當天所有定期定額成交一起對上；退回只在暫扣已經用上之後才會配。
const dcaBooks = () => (typeof window!=="undefined" && window.reconBooks) || (typeof books!=="undefined" && Array.isArray(books) ? books : []);
function schedDay(y, m, dd){ const x = new Date(Date.UTC(y, m, dd)); if (x.getUTCMonth()!==m) return null; let d = x.toISOString().slice(0,10); while (!isBiz(d)) d = addD(d,1); return d; }
// 策略的定期定額設定 → 區間內每個扣款日「預扣多少、哪幾檔」。設定只代表「現在」，所以只用在最近 7 天；更早的日子靠 reconHolds（賈維斯當天寫下、之後不再改）
function cfgSched(bk, lo, td){
  const syms = Object.entries(bk.symbols||{}).filter(([,v])=>v && v.dca && v.dca.amount>0 && Array.isArray(v.dca.days) && v.dca.days.length), m = new Map();
  for (let x = lo; x <= td; x = addD(x,1)){ const y = +x.slice(0,4), mo = +x.slice(5,7)-1;
    syms.forEach(([sym,v])=>v.dca.days.forEach(dd=>{ if (schedDay(y, mo, dd)===x){ const e = m.get(x) || {H:0, syms:[]}; e.H += v.dca.amount; e.syms.push(sym); m.set(x, e); } })); }
  return m;
}
const holdBook = cash => { const sec = Object.keys(SETTLE).find(k=>SETTLE[k]===cash); return {sec, bk: sec && dcaBooks().find(b=>(b.accounts||[]).includes(sec))}; };
window.reconHoldsNow = () => { const td = today(), out = [];   // 給賈維斯每天寫進 reconHolds 的（只算最近 7 天、設定讀得到的）
  (RULES.dcaHold||[]).forEach(cash=>{ const {bk} = holdBook(cash); if (bk) cfgSched(bk, addD(td,-7), td).forEach((e,D)=>out.push({key:cash+"|"+D, H:e.H, syms:e.syms})); }); return out; };
function dcaHolds(from){
  const cashs = (RULES.dcaHold||[]).filter(Boolean), td = today(), out = [];
  cashs.forEach(cash=>{
    const {sec, bk} = holdBook(cash); if (!sec) return;
    const sched = new Map();   // 扣款日 → {H, syms}
    Object.keys(rcHoldLog||{}).forEach(k=>{ const [c, D] = k.split("|"); const v = rcHoldLog[k]; if (c===cash && D>=from && D<=td && v && v.H>0) sched.set(D, {H:+v.H, syms:v.syms||[]}); });   // 寫下來的：金額不再跟著策略變
    if (bk) cfgSched(bk, from > addD(td,-7) ? from : addD(td,-7), td).forEach((e,D)=>{ if (!sched.has(D)) sched.set(D, e); });
    const Ds = [...sched.keys()].sort();
    Ds.forEach((D,i)=>{
      const e = sched.get(D), set = new Set(e.syms), end = addBiz(D,2), nextD = Ds[i+1];
      const tr = allTrades.filter(t=>t.type==="buy" && acctOf(t)===sec && set.has(t.symbol) && t.date >= D && t.date <= end && (!nextD || t.date < nextD) && !t.check);
      const H = e.H, A = Math.round(tr.reduce((t,x)=>t+(+x.amount||0),0)*100)/100, gap = Math.round((H-A)*100)/100;
      if (!(gap >= 1)) return;
      const hid = "h:"+cash+"|"+D;
      out.push({id:hid, acct:cash, amt:-gap, lo:D, hi:D, exp:D, date:D, hold:true, needs:tr.map(t=>"t:"+t.id), grpD:D,
        label:`暫扣 ${fmt(gap,0)}（定期定額預扣 ${fmt(H,0)}，實際成交 ${fmt(A,0)}${tr.length?"":"，成交紀錄還沒記"}）等銀行更新`});
      out.push({id:"r:"+cash+"|"+D, acct:cash, amt:gap, lo:D, hi:addD(D,45), due:addBiz(D,3), exp:D, date:D, refundOf:hid, label:`退回預扣 ${fmt(gap,0)}`});
    });
  });
  return out;
}
// 規則：手續費折讓（月初、小額入帳）、國泰定存息、活存半年息
// 每年一次的規則（reconRules.yearly：和 fixed 同欄位再加 month；放在另一個欄位，舊版程式不認得就整條忽略，不會被當成每月規則）：日期落在當年（含前後一年，跨年也算）month/day 的前 10 天到後 10 天（一年才一次、又有金額範圍，扣款日每年可能差幾天，所以比每月規則寬）
const yearNear = (date, m, t) => { const y = +date.slice(0,4), x = Date.parse(date); return [y-1, y, y+1].some(yy=>{ const k = (x - Date.UTC(yy, m-1, t))/864e5; return k >= -10 && k <= 10; }); };
const fixedOn = r => (r.yearly||[]).map(f=>({...f, yearly:true})).concat(r.fixed||[]).filter(f=>f.on!==false);   // 每年規則範圍窄（月份＋金額區間），排在每月規則前面，免得被範圍很寬的規則（例如卡費）先吃掉
const dayNear = (d, t) => { const x = (d - t + 31) % 31; return x <= 5 || x >= 29; };   // 前 2 天到後 5 天（跨月也算）
let lastRid = null;
const ovSeg = (u, segTo, rid) => rcOv.some(o=>o.unit===u.id && o.seg===segTo && o.rid===rid);   // Tony 推翻過：這段不准再套這條規則
function rule(u, rem, segTo, bal){
  lastRid = null;
  if (Math.abs(rem) <= u.tol) return rem ? "四捨五入" : "";
  const day = +segTo.slice(8);
  for (const f of FIXED) if (u.ids.includes(f.acct) && rem >= f.min && rem <= f.max && (f.yearly ? yearNear(segTo, f.month, f.day) : dayNear(day, f.day)) && !ovSeg(u, segTo, f.id)){ lastRid = f.id; return f.label; }
  if (rem <= 0) return null;
  const ok = id => bOn(id) && !ovSeg(u, segTo, id) && (lastRid = id);
  if (u.cur==="TWD" && u.ids.some(id=>REBATE.has(id)) && rem <= 1500 && day <= 10 && ok("rebate")) return "手續費折讓";
  if (u.accts.some(a=>a.type==="td") && rem <= Math.max(2000, bal*0.02/12*1.5) && ok("tdint")) return "定存息";
  const m = segTo.slice(5,7); if ((m==="06"||m==="12") && day>=19 && day<=26 && rem <= Math.max(300, bal*0.01) && ok("semi")) return "活存利息";
  lastRid = null; return null;
}
function bestSubset(cand, res, u, segFrom, segTo, bal, rDate){
  rDate = rDate || segTo;   // 規則看「第一次看到差額」那天的日期，避免拖到後面剛好落在卡費日被吸收
  // 1) 完全對上：交易任意組合＋最多一筆記帳（記帳不知道哪個帳戶，多筆湊數容易巧合）。
  //    先選不用記帳的，再選「早該發生」的多的，再選筆數少的
  const tr = cand.filter(f=>f.acct!=="*tony").slice(0, 12), en = cand.filter(f=>f.acct==="*tony" && f.lo <= (rDate||segTo)), n = tr.length;   // 記帳要在差額第一次出現那天的前後 3 天內
  let best = null;
  for (let mask = 0; mask < (1<<n); mask++){
    let s = 0, k = 0, due = 0, flex = 0;
    let okNeed = true;
    for (let i=0;i<n;i++) if (mask>>i&1){ s += tr[i].amt; k++; if (tr[i].hi <= segTo) due++; flex += tr[i].flex||0;
      if (tr[i].needs && !tr[i].needs.every(id=>usedAll.has(id) || tr.some((z,j)=>z.id===id && mask>>j&1))) okNeed = false; }   // 暫扣要連同當天所有定期定額成交一起對上
    if (!okNeed) continue;
    const rem = Math.round((res - s)*100)/100;
    // 換匯（flex）：台幣實際扣多少要看銀行匯率，容許估計值 ±2%；對上時把差額算進換匯那筆，顯示實際金額與匯率
    const fix = (its, r)=>{ if (!flex || Math.abs(r) <= u.tol) return [its, r]; let done = false;
      return [its.map(f=>{ if (done || !f.flex) return f; done = true; const amt = Math.round((f.amt + r)*100)/100; return {...f, amt, flex:0, label:f.exactLabel(amt)}; }), 0]; };
    const take = (e, r)=>{ const score = (e?100:0) - (due+(e&&e.hi<=segTo?1:0))*10 + k + (e?1:0);
      if (!best || score < best.score){ const [items, r3] = fix(tr.filter((_,i)=>mask>>i&1).concat(e?[e]:[]), r); best = {score, rem:r3, r: r3 ? "四捨五入" : "", items}; } };
    if (Math.abs(rem) <= u.tol + flex) take(null, rem);
    else en.forEach(e=>{ const r2 = Math.round((rem - e.amt)*100)/100; if (Math.abs(r2) <= u.tol + flex) take(e, r2); });
  }
  if (best) return best;
  // 2) 規則（折讓、定存息、利息、房貸）：只能套在「這段一定已經發生的交易」扣完之後的餘數，避免湊數
  // 你確認過的金額（pin）一定要先扣掉，不能被規則連同別的錢一起吃掉（12/17 卡費＋換匯＋轉入同一天）
  const due = cand.filter(f=>f.acct!=="*tony" && f.hi <= segTo && (f.lo >= segFrom || f.pin)), pins = due.filter(f=>f.pin);
  // 12/28：有暫扣時，也試「沒有暫扣（已退回）」的算法；兩種都對得上規則就選剩下比較小的
  const sets = due.length ? [due, pins] : [[]]; if (due.some(f=>f.hold)) sets.splice(1, 0, due.filter(f=>!f.hold));
  // 退回預扣的期限放寬到 45 天，不在「一定已發生」裡；有已用上的暫扣時，同一次入帳可能是退回＋折讓／利息，所以每組都另試「先扣掉退回」
  const rfs = cand.filter(f=>f.refundOf && f.acct!=="*tony");
  if (rfs.length) sets.slice().forEach(x=>sets.push(x.concat(rfs.filter(f=>!x.includes(f)))));
  let pick = null;
  for (const items of sets){
    const rem = Math.round((res - items.reduce((t,f)=>t+f.amt,0))*100)/100, r = rule(u, rem, rDate, bal);
    if (r && (!pick || Math.abs(rem) < Math.abs(pick.rem))) pick = {rem, r, items, rid:lastRid, rdate:rDate};
  }
  return pick;
}
function key(u, seen, amt){ return u.id+"|"+seen+"|"+Math.round(amt); }
function answerFor(u, seen, amt){ return rcAns.find(a=>a.unit===u.id && !rcOv.some(o=>o.unit===u.id && o.flow==="a:"+a.id) && a.seen===seen && Math.abs(a.amt-amt) <= Math.max(1, Math.abs(amt)*0.001)); }

function compute(){
  const td = today(), from0 = addD(td, -WINDOW), from = addD(from0, -MARGIN), fl0 = flows(from), fl = fl0.concat(dcaHolds(from)), used = new Set(rcAns.filter(a=>a.entry).map(a=>"e:"+a.entry)), out = {}; ruleStats = {}; usedAll = used;   // Tony 選過「是這筆」的記帳不再拿去配別的
  // 換匯（12/17）：先算外幣單位，對不上的外幣差額（扣掉該交割的交易後）當成可能換匯，給同一人同銀行的台幣單位一筆 ±2% 的估計進出；台幣那邊真的用上了才算換匯
  const fxq = [], rate = typeof usdRate==="function" ? usdRate() : null;
  fl.forEach(h=>{ if (h.hold) h.needs.forEach(id=>{ const t = fl.find(f=>f.id===id); if (t) if (h.hi < t.hi) t.hi = h.hi; }); });   // 定期定額的成交，扣款日當天就已經扣了（不是 T+2）
  units().sort((a,b)=>(a.cur==="TWD")-(b.cur==="TWD")).forEach(u=>{
    const S = series(u, from), r = {u, segs:[], asks:[], waits:[], holdWaits:[], missing:[], S};
    out[u.id] = r; if (S.length < 2) return;
    const fxIn = u.cur==="TWD" ? fxq.filter(q=>q.owner===u.owner && q.bank===u.bank).map(q=>q.flow) : [];
    const pool = fl.concat(ansFlows(u), fxIn).filter(f=>(f.acct==="*tony" ? u.owner==="tony" && u.cur==="TWD" : f.acct==="fx" || u.ids.includes(f.acct)) && !rcOv.some(o=>o.unit===u.id && o.flow===f.id));   // Tony 說「判斷錯了」的不再拿來配
    let carry = 0, seen = null, carryFrom = null, seenT = null, fromT = null;   // seenT／fromT：差額第一次出現那次記餘額的時間（同一天照時間排）
    for (let i=0;i<S.length-1;i++){
      const a = S[i], b = S[i+1], d = Math.round((b.amt-a.amt)*100)/100;
      if (carry && bizBetween(seen, b.date) > ASK_BIZ+1) { r.asks.push({from:carryFrom, to:a.date, seen, seenT, fromT, toT:a.t, amt:carry}); carry = 0; seen = null; carryFrom = null; }
      const lo = carryFrom || a.date;
      // 換匯（估計值）如果後面同期間另一段剛好就是這個金額（例：早上記卡費、下午換匯後再記），留給那一段
      const later = f => S.some((z,k)=>k>i+1 && z.date <= f.hi && Math.abs((z.amt - S[k-1].amt) - f.amt) <= f.flex);
      // 12/21：回答記了是哪一次記餘額（seenT）→ 只套在那次以後的段；同一天有好幾次記餘額時，後面才記的差額不會被扣到前面那一段
      const cand = pool.filter(f=>!used.has(f.id) && f.lo <= b.date && f.hi >= lo && !(f.flex && later(f)) && !(f.pinT && b.t && String(b.t) < f.pinT) && !(f.refundOf && !used.has(f.refundOf)))
        .sort((x,y)=>((x.acct==="*tony")-(y.acct==="*tony")) || (x.refundOf && y.refundOf ? (x.date<y.date?-1:x.date>y.date?1:0) : 0) || Math.abs(Date.parse(x.date)-Date.parse(b.date))-Math.abs(Date.parse(y.date)-Date.parse(b.date)));   // 交易優先，記帳其次
      let m = carry ? bestSubset(cand, carry+d, u, carryFrom, b.date, b.amt, seen) : null, withCarry = !!m;
      if (!m) m = bestSubset(cand, d, u, a.date, b.date, b.amt);
      if (m){
        m.items.forEach(f=>used.add(f.id));
        r.segs.push({from: withCarry ? carryFrom : a.date, to:b.date, fromT: withCarry ? fromT : a.t, toT:b.t, d: withCarry ? carry+d : d, items:m.items, rule:m.r, rem:m.rem, rid:m.rid, rdate:m.rdate});
        if (m.rid){ const st = ruleStats[m.rid] = ruleStats[m.rid] || {n:0, last:""}; st.n++; if (b.date > st.last) st.last = b.date; }
        if (withCarry){ carry = 0; seen = null; carryFrom = null; }
      } else {
        // 對不上整段時，你確認過的那幾筆照樣算對上，只把剩下的錢當差額
        const pins = cand.filter(f=>f.pin && f.hi <= b.date); let dd = d;
        if (pins.length){ pins.forEach(f=>used.add(f.id)); const ps = Math.round(pins.reduce((t,f)=>t+f.amt,0)*100)/100;
          r.segs.push({from:a.date, to:b.date, fromT:a.t, toT:b.t, d:ps, items:pins, rule:"", rem:0}); dd = Math.round((d - ps)*100)/100; }
        if (Math.abs(dd) <= u.tol) continue;
        // 12/19：前面那筆對不上的差額如果沒有待交割的交易可以等，就先單獨成一筆，不和這次的新差額混在一起（Tony：每次記餘額要一筆一筆分開看）；剛好抵銷（例：前一次記錯、這次更正）就照舊合併
        if (carry && Math.abs(carry + dd) > u.tol && !pool.some(f=>f.t && !used.has(f.id) && f.hi >= carryFrom && Math.sign(f.amt)===Math.sign(carry))){
          r.asks.push({from:carryFrom, to:a.date, seen, seenT, fromT, toT:a.t, amt:carry}); carry = 0; seen = null; carryFrom = null; }
        if (!carry){ carryFrom = a.date; seen = b.date; fromT = a.t; seenT = b.t; }
        carry = Math.round((carry + dd)*100)/100;
        if (Math.abs(carry) <= u.tol){ carry = 0; seen = null; carryFrom = null; }
      }
    }
    if (carry){ const last = S[S.length-1].date, lastT = S[S.length-1].t;
      // 12/17 Tony：只有「交易頁有一筆還沒交割的」才等；沒有可以等的就馬上問這筆錢去哪了，不預先猜另一個帳戶會多錢
      const pending = pool.some(f=>f.t && !used.has(f.id) && f.hi >= carryFrom && Math.sign(f.amt)===Math.sign(carry));
      if (!pending || bizBetween(seen, td) >= ASK_BIZ || isAtm(u, carry)) r.asks.push({from:carryFrom, to:last, seen, seenT, fromT, toT:lastT, amt:carry});
      else r.waits.push({from:carryFrom, to:last, seen, seenT, fromT, toT:lastT, amt:carry, pend:pool.filter(f=>f.t && !used.has(f.id) && f.hi >= carryFrom && Math.sign(f.amt)===Math.sign(carry)).map(f=>({label:f.label, exp:f.exp, amt:f.amt}))}); }
    // 帳上有、銀行沒動：交易的入帳／扣款期限已過，卻沒被任何一段對到
    const last = S[S.length-1].date;
    pool.forEach(f=>{ if (f.acct!=="*tony" && !f.flex && !f.hold && !f.refundOf && !String(f.id).startsWith("a:") && !used.has(f.id) && f.lo >= (S[0].date > from0 ? S[0].date : from0) && f.hi < last && bizBetween(f.hi, td) >= 1) r.missing.push(f); });
    // 暫扣已經用上、退回還沒配到：3 個營業日內列「等銀行更新」，超過就列「沒退回」（一直列到退回或你回答）
    pool.forEach(f=>{ if (!f.hold || !used.has(f.id)) return; const rf = pool.find(z=>z.refundOf===f.id); if (rf && used.has(rf.id)){ f.label = f.label.replace(/等銀行更新$/,"，已退回"); return; } if (!rf) return;
      f.holdPending = true;
      if (bizBetween(rf.due, td) >= 1) r.missing.push({...rf, hi:rf.due, nohit:true, label:`預扣多的 ${fmt(rf.amt,0)}`}); else r.holdWaits.push(f);
      // 退回的金額和預扣多的不一樣：把差額那筆問題標清楚
      r.asks.concat(r.waits).forEach(q=>{ if (!q.hint && q.amt > 0 && q.seen >= rf.lo && Math.abs(q.amt - rf.amt) > u.tol) q.hint = `定期定額預扣多的 ${fmt(rf.amt,0)} 還沒退完整：這次只多了 ${fmt(q.amt,0)}`; }); });
    // 只留視窗內的（前面多算的 14 天只是讓起點不切在中間）
    r.segs = r.segs.filter(g=>g.from >= from0); r.asks = r.asks.filter(q=>q.from >= from0); r.waits = r.waits.filter(q=>q.from >= from0); r.missing = r.missing.filter(f=>(f.date||f.hi) >= from0);
    if (u.cur!=="TWD" && rate) r.asks.concat(r.waits).forEach(q=>{
      const tr = pool.filter(f=>!used.has(f.id) && f.t && f.lo <= q.to && f.exp <= q.to), x = Math.round((q.amt - tr.reduce((t,f)=>t+f.amt,0))*100)/100;
      const id = "fx:"+u.id+"|"+q.seen; if (Math.abs(x) < 50 || rcOv.some(o=>o.unit===u.id && o.flow===id)) return;
      const est = -Math.round(x*rate), buy = x > 0, U = "US$"+fmt(Math.abs(x),2);
      fxq.push({owner:u.owner, bank:u.bank, x, q, tr, src:r, id, flow:{id, acct:"fx", amt:est, flex:Math.abs(est)*0.02, lo:q.from, hi:q.seen, date:q.seen,
        label:`換匯：${buy?"買":"賣"}美金 ${U}（約，匯率 ${rate}）`, exactLabel:amt=>`換匯：${buy?"買":"賣"}美金 ${U}（匯率 ${(Math.abs(amt)/Math.abs(x)).toFixed(2)}）`}});
    });
  });
  // 台幣那邊用上了換匯 → 外幣那邊的差額改成「換匯＋該交割的交易」對上
  fxq.forEach(f=>{ if (!used.has(f.id)) return; const r = f.src, q = f.q;
    r.asks = r.asks.filter(z=>z!==q); r.waits = r.waits.filter(z=>z!==q); f.tr.forEach(t=>used.add(t.id)); r.missing = r.missing.filter(m=>!used.has(m.id));
    r.segs.push({from:q.from, to:q.seen, fromT:q.fromT, toT:q.seenT, d:q.amt, items:f.tr.concat([{id:f.id, amt:f.x, date:q.seen, label:f.x>0?(Object.keys(SETTLE).some(k=>SETTLE[k]===r.u.ids.find(i=>i===SETTLE[k]))?"換匯：台幣換成美金（美股本金投入）":"換匯：台幣換成美金"):"換匯：美金換成台幣（美股本金取回）", principal:f.x}]), rule:"", rem:0}); });
  // 12/17 銀行明細（捷徑截「帳戶明細」畫面時資料服務存 db_recon tx_<帳戶>，每筆 {d 日期, s 摘要, a 金額}）
  // 1) 已對上的每一筆，找同日期範圍同金額的明細，標上銀行摘要  2) 對不上的差額，如果這段明細剛好加起來等於差額，就拆成一筆一筆，各自再去配轉帳／記帳
  const all = Object.values(out);
  all.forEach(x=>{
    const rows = []; rcTx.forEach(t=>{ if (x.u.ids.includes(t.acct)) t.rows.forEach((r,i)=>{ const d = r && r.seen && r.seen < r.d ? r.seen : r && r.d;   // 銀行預先列出的未來日期（利息、預約交易）：算在第一次看到的那天
      if (r && d && isFinite(r.a) && d >= from0) rows.push({id:"x:"+t.acct+"|"+r.d+"|"+i, d, s:String(r.s||"") + (d !== r.d ? `（${md(r.d)} 入帳）` : ""), a:+r.a}); }); });
    if (!rows.length) return; x.hasTx = true; const usedR = new Set();
    const inR = (r, lo, hi) => !usedR.has(r.id) && r.d >= lo && r.d <= hi;
    x.segs.forEach(g=>g.items.forEach(f=>{ const r = rows.find(r=>inR(r, g.from, g.to) && Math.abs(r.a - f.amt) <= x.u.tol); if (r){ usedR.add(r.id); f.bank = r.s; } }));
    const split = list => { const outL = []; list.forEach(q=>{
      const c = rows.filter(r=>inR(r, q.from, q.to || q.seen)).slice(0, 14), n = c.length; let hit = 0;
      for (let m = 1; m < (1<<n) && !hit; m++){ let sum = 0; for (let i=0;i<n;i++) if (m>>i&1) sum += c[i].a; if (Math.abs(sum - q.amt) <= x.u.tol) hit = m; }
      if (!hit || !(hit & (hit-1))){ if (hit){ const r = c[Math.log2(hit)]; usedR.add(r.id); q.bank = r.s; }
        else if (c.length) q.txNote = "銀行明細這段合計 " + sgn(Math.round(c.reduce((t,r)=>t+r.a,0)*100)/100, x.u.dp) + "，和餘額差額不一樣，明細可能少截了";
        outL.push(q); return; }
      for (let i=0;i<n;i++) if (hit>>i&1){ const r = c[i]; usedR.add(r.id); outL.push({from:q.from, to:q.to, seen:r.d, seenT:r.d===q.seen ? q.seenT : null, fromT:q.fromT, toT:q.toT, amt:r.a, bank:r.s, txOf:q.amt}); } });
      return outL; };
    // 銀行說已經發生了，就不用再「等入帳」
    x.asks = split(x.asks.concat(x.waits.filter(q=>(q.to||q.seen) && rows.some(r=>inR(r, q.from, q.to||q.seen))))); x.waits = x.waits.filter(q=>!x.asks.includes(q) && !rows.some(r=>r.d >= q.from && r.d <= (q.to||q.seen)));
    // 12/19：銀行明細摘要寫「利息」的入帳＝銀行自己的紀錄，不用問，記成利息（和國泰定存息自動標同一個原則）
    x.asks = x.asks.filter(q=>{ if (!(q.amt > 0 && /^利息/.test(q.bank||""))) return true;
      x.segs.push({from:q.from, to:q.seen, fromT:q.fromT, toT:q.seenT, d:q.amt, items:[{id:"b:"+x.u.id+"|"+q.seen+"|"+q.amt, amt:q.amt, date:q.seen, label:"利息（銀行明細）", bank:q.bank}], rule:"", rem:0}); return false; });
  });
  // 12/17：一筆轉出分到好幾個帳戶（例：中信轉一筆到國泰、一筆到永豐）→ 轉出金額＝幾筆轉入合計，前後 3 天內，也算自己轉帳
  all.forEach(x=>x.asks.concat(x.waits).forEach(q=>{ if (q.pair || q.amt >= 0) return;
    const ins = []; all.forEach(y=>{ if (y!==x && y.u.owner===x.u.owner && y.u.cur===x.u.cur) y.asks.concat(y.waits).forEach(p=>{ if (!p.pair && p.amt > 0 && Math.abs(Date.parse(p.seen)-Date.parse(q.seen)) <= 3*864e5){ p._un = y.u.name; ins.push(p); } }); });
    const n = Math.min(ins.length, 10); if (!n) return;
    // 12/17：先看記帳（同一段時間 Tony 自己記的支出／收入，±3 天、1,000 元以上），扣掉記帳後剩下的錢＝另一邊實際轉入的合計，才算轉帳。只有一邊減少不會推論成轉出
    const es = x.u.owner==="tony" && x.u.cur==="TWD" ? rcEntries.filter(e=>e.amount>=1000 && e.date && !usedAll.has("e:"+e.id) && !rcOv.some(o=>o.unit===x.u.id && o.flow==="e:"+e.id) && Math.abs(Date.parse(e.date)-Date.parse(q.seen)) <= 3*864e5)
      .map(e=>({id:"e:"+e.id, amt:e.kind==="income"?e.amount:-e.amount, label:(e.note||e.category||"記帳")+"（記帳 "+md(e.date)+"）"})) : [];
    for (const e of [null].concat(es)){ const tgt = q.amt - (e ? e.amt : 0); let hit = 0;
      for (let mask = 1; mask < (1<<n); mask++){ if (!e && !(mask & (mask-1))) continue; let s = 0; for (let i=0;i<n;i++) if (mask>>i&1) s += ins[i].amt;
        if (Math.abs(s + tgt) <= x.u.tol){ hit = mask; break; } }
      if (hit){ q.pair = "轉帳（轉到自己其他帳戶）"; if (e){ q.parts = [e]; usedAll.add(e.id); } const tos = []; for (let i=0;i<n;i++) if (hit>>i&1){ ins[i].pair = "轉帳（從自己其他帳戶轉入）"; ins[i].pairWith = "從 "+x.u.name+" 轉入"; tos.push(ins[i]._un+" "+sgn(ins[i].amt, x.u.dp)); } q.pairWith = "轉到 "+tos.join("、"); break; } }
  }));
  all.forEach(x=>x.asks.concat(x.waits).forEach(q=>{ if (q.pair) return;
    all.forEach(y=>{ if (y===x || q.pair) return; y.asks.concat(y.waits).forEach(p=>{ if (!p.pair && y.u.cur===x.u.cur && Math.abs(p.amt+q.amt) <= x.u.tol && Math.abs(Date.parse(p.seen)-Date.parse(q.seen)) <= 2*864e5){
      if (y.u.owner===x.u.owner){ q.pair = p.pair = "轉帳"; q.pairWith = (q.amt<0?"轉到 ":"從 ")+y.u.name+(q.amt<0?"":" 轉入"); p.pairWith = (p.amt<0?"轉到 ":"從 ")+x.u.name+(p.amt<0?"":" 轉入"); } else { q.hint = p.hint = "可能是"+(OWNER[x.u.owner]||"").replace("（代管）","")+"和"+(OWNER[y.u.owner]||"").replace("（代管）","")+"之間轉帳"; } } }); }); }));
  all.forEach(x=>{ const pw = x.waits.filter(q=>q.pair); if (pw.length){ x.waits = x.waits.filter(q=>!q.pair); x.asks = x.asks.concat(pw); } });
  all.forEach(x=>{
    x.asks.forEach(q=>{ const a = answerFor(x.u, q.seen, q.amt); if (a){ q.answer = a; } });
    // 銀行明細拆出來、沒配到轉帳的：找記帳同金額（±3 天、還沒被用）
    x.asks.forEach(q=>{ if (!q.bank || q.pair || q.answer || x.u.owner!=="tony" || x.u.cur!=="TWD") return;
      const e = rcEntries.find(e=>!usedAll.has("e:"+e.id) && !rcOv.some(o=>o.unit===x.u.id && o.flow==="e:"+e.id) && e.date && Math.abs(Date.parse(e.date)-Date.parse(q.seen)) <= 3*864e5 && Math.abs((e.kind==="income"?e.amount:-e.amount) - q.amt) <= x.u.tol);
      if (e){ usedAll.add("e:"+e.id); q.ent = {id:"e:"+e.id, label:(e.note||e.category||"記帳")+"（記帳 "+md(e.date)+"）"}; } });
    x.okAsks = x.asks.filter(q=>q.pair || q.ent || (q.answer && q.answer.label!=="晚點再說"));
    x.open = x.asks.filter(q=>!x.okAsks.includes(q));
    x.status = x.S.length < 2 ? "" : (x.open.length || x.missing.length) ? "ask" : (x.waits.length || x.holdWaits.length) ? "wait" : "ok";
  });
  return out;
}
let cache = null, cacheSig = "";
function result(){
  const sig = [rcTx.map(t=>(t.updatedAt||"")+t.rows.length).join(","), balances.length, allTrades.length, rcEntries.length, rcEntries.reduce((t,e)=>t+(+e.amount||0)+(e.date||"").length,0), rcEntries.map(e=>e.date+e.amount).join("").length, rcAns.length, rcAns.filter(a=>a.entry).length, rcOv.length, JSON.stringify(RULES), JSON.stringify(rcHoldLog), accounts.length, today(), hol().length, typeof usdRate==="function" ? usdRate() : "", balances.reduce((s,b)=>s+(b.updatedAt||"").length+b.amount,0)].join("|");
  if (sig !== cacheSig){ try { cache = compute(); } catch(e){ console.error("recon", e); cache = {}; } cacheSig = sig; }
  return cache;
}
function unitOfAcct(id){ const R = result(); return Object.values(R).find(x=>x.u.ids.includes(id)); }
const snoozed = q => q.answer && q.answer.label==="晚點再說" && (q.answer.until||"") > today();

// ---------- 銀行頁：圓點 ----------
window.reconDot = function(a){
  if (!rcReady || !rcRulesReady) return null;
  const x = unitOfAcct(a.id); if (!x || !x.status || x.u.ids[0]!==a.id) return null;   // 一個單位只在第一個帳戶列放一顆
  const el = document.createElement("span"); el.className = "rcdot rc-"+x.status; el.setAttribute("role","button");
  el.textContent = x.status==="ok" ? "✓" : x.status==="wait" ? "⏳" : "?";
  el.setAttribute("aria-label", x.status==="ok" ? "對帳：已對上" : x.status==="wait" ? "對帳：等入帳" : "對帳：待確認");
  // 圓點在 label 裡：擋掉 label 預設行為（不要聚焦輸入框）、不要觸發長按編輯或開銀行 APP
  ["pointerdown","touchstart"].forEach(ev=>el.addEventListener(ev, e=>e.stopPropagation(), {passive:true}));
  el.addEventListener("click", e=>{ e.preventDefault(); e.stopPropagation(); openDetail(x.u.id); });
  return el;
};
window.reconBanner = function(){
  if (!rcReady || !rcRulesReady) return null;
  const R = result(); let ask = 0, wait = 0;
  Object.values(R).forEach(x=>{ ask += x.open.filter(q=>!snoozed(q)).length + x.missing.length; wait += x.waits.length + x.holdWaits.length; });
  if (!ask) return null;
  const b = document.createElement("button"); b.type = "button"; b.className = "rcban";
  b.innerHTML = `<span>對帳 <b>${ask} 筆待確認</b>${wait?`・${wait} 筆等入帳`:""}</span><span>看 ›</span>`;
  b.addEventListener("click", ()=>{ const f = Object.values(R).find(x=>x.open.some(q=>!snoozed(q)) || x.missing.length); if (f) openDetail(f.u.id); });
  return b;
};

// ---------- 對帳明細 ----------
function sgn(v, dp){ return (v>0?"+":v<0?"−":"") + fmt(Math.abs(v), dp); }
const nowIso = () => new Date().toISOString();
const rid = () => "r" + Date.now().toString(36) + Math.random().toString(36).slice(2,5);
// 猜原因（Tony 12/11：每個「?」先寫我猜是什麼，一鍵確認或更正）
function guess(u, q){
  const day = +q.seen.slice(8), a = q.amt;
  // 每月固定搬錢（reconRules.transfers：[{from, to:[...], day}]）：例如卡費日前後從薪資戶轉到其他自己的帳戶
  // 12/17 Tony：只有一邊動不推論成轉帳（另一邊銀行要有對應的錢進來才算，那種會自動配成轉帳，不會來問）
  if (q.hint) return a>0 ? (u.owner!=="tony" ? "本金投入" : "轉帳進來") : (u.owner==="tony" ? "轉給小C／小金庫" : "轉帳出去");
  if (a>0){
    if (u.owner!=="tony" && a>=5000 && dayNear(day, 1)) return "本金投入";
    if (u.ids.some(id=>REBATE.has(id)) && a<=1500 && day<=10) return "折讓";
    if (Object.keys(SETTLE).some(k=>u.ids.includes(SETTLE[k]))) return "股息";
    return null;
  }
  if (q.bank && /提/.test(q.bank)) return "ATM 提款";   // 銀行明細寫「現金提」
  if (isAtm(u, a)) return "ATM 提款";
  return null;   // 12/17 Tony：少了錢不猜，直接問這筆錢去哪了
}
// 第 6 條（Tony 12/11）：金額相同、日期差 4～7 天的記帳不自動配，直接在 ? 裡問；同金額多筆全部列出讓 Tony 選
function nearEntries(u, q){
  if (u.owner!=="tony" || u.cur!=="TWD") return [];
  return rcEntries.filter(e=>{ if (!(e.amount>=1000) || !e.date || usedAll.has("e:"+e.id) || rcOv.some(o=>o.unit===u.id && o.flow==="e:"+e.id)) return false;
    const amt = e.kind==="income" ? e.amount : -e.amount; if (Math.abs(amt - q.amt) > 1) return false;
    const dd = Math.abs(Date.parse(e.date) - Date.parse(q.seen))/864e5; return dd <= 7; })
    .sort((a,b)=>Math.abs(Date.parse(a.date)-Date.parse(q.seen))-Math.abs(Date.parse(b.date)-Date.parse(q.seen)));
}
const POS = ["股息","利息","折讓","轉帳進來","其他收入"], NEG = ["信用卡費","房貸","保險費","轉帳出去","其他支出"];   // 沒列出的名稱可以自己輸入（見 customNames）
// ATM 提款（Tony 12/13）：只會在 Tony 的中信、國泰世華提，金額是萬元整數（容許 15 元跨行手續費）。只當「我猜是」讓 Tony 確認，不自動判定、也不變成規則；
// 這種減少不等 2 個營業日，看到就問。和別的帳戶（含還在等的）一進一出同金額時，照舊判成轉帳
const ATM_ACCTS = ["ctbc-cash","cathay-cash"];
function isAtm(u, a){ const x = -a; return u.owner==="tony" && x >= 10000 && u.ids.some(id=>ATM_ACCTS.includes(id)) && Math.abs(x - Math.round(x/10000)*10000) <= 15; }
const NO_RULE = new Set(["股息","餘額記錯","晚點再說","ATM 提款","轉到自己其他帳戶","轉帳進來"]);   // 這些只回答這次，不變成規則
function choices(u, q){
  const c = q.amt>0 ? (u.owner!=="tony" ? ["本金投入"] : []).concat(POS) : (u.owner==="tony" ? ["轉到自己其他帳戶","轉給小C／小金庫"] : []).concat(u.owner==="tony" && u.ids.some(id=>ATM_ACCTS.includes(id)) ? ["ATM 提款"] : [], NEG);
  return c.concat(["餘額記錯"]);
}
// 自己輸入的名稱：回答時記了 custom:true（自己輸入或從這份清單選的）、不在內建選項裡的名稱，依最近用過排序，同方向（錢變多／變少）的才列，最多 6 個；被刪掉的（labeloff）不列。只存在 db_recon 的回答裡，沒有新資料表
const BUILTIN_LABELS = new Set(POS.concat(NEG, ["本金投入","轉到自己其他帳戶","轉給小C／小金庫","ATM 提款","餘額記錯","晚點再說","折讓"]));
const cleanName = t => String(t||"").replace(/[\u3000\s]+/g," ").replace(/[「」"<>]/g,"").trim().slice(0,12);
function customNames(q){
  const seen = new Map();
  rcAns.filter(a=>a.custom && a.label && !a.entry && !BUILTIN_LABELS.has(a.label) && Math.sign(a.amt)===Math.sign(q.amt) && !rcLabelOff.includes(a.label)).sort((a,b)=>(b.at||"").localeCompare(a.at||"")).forEach(a=>{ if (!seen.has(a.label)) seen.set(a.label, 1); });
  return [...seen.keys()].slice(0, 6);
}
function allCustomNames(){ const m = new Map(); rcAns.forEach(a=>{ if (a.custom && a.label && !a.entry && !BUILTIN_LABELS.has(a.label) && !rcLabelOff.includes(a.label)) m.set(a.label, (m.get(a.label)||0)+1); }); return [...m.entries()]; }
const rng = (a, b) => { const x = Math.abs(a), y = Math.abs(b); return fmt(Math.min(x,y),0) + "～" + fmt(Math.max(x,y),0); };
function rangeOf(a){ const x = Math.abs(a), lo = Math.floor(x*0.85/10)*10, hi = Math.ceil(x*1.15/10)*10; return a<0 ? [-hi, -lo] : [lo, hi]; }
function rulesOfUnit(u){
  const fx = FIXED.concat((RULES.fixed||[]).concat((RULES.yearly||[]).map(f=>({...f, yearly:true}))).filter(f=>f.on===false)).filter(f=>u.ids.includes(f.acct));
  const bi = BUILTIN.filter(b=>(b.id==="rebate" && u.cur==="TWD" && u.ids.some(id=>REBATE.has(id))) || (b.id==="tdint" && u.accts.some(a=>a.type==="td")) || (b.id==="semi" && u.cur==="TWD"));
  return {fx, bi};
}
function ruleRow(f, isB){
  const st = ruleStats[f.id] || {n:0, last:""}, on = isB ? bOn(f.id) : f.on!==false;
  const d = isB ? f.desc : `${f.yearly ? "每年 "+f.month+" 月 " : "每月 "}${f.day} 號前後${f.yearly ? " 10 天內" : ""}・${rng(f.min,f.max)}${f.min<0?" 扣款":" 入帳"}`;
  return `<div class="rcit${on?"":" rcoff"}"><span class="rcdot ${on?"rc-ok":"rc-wait"}">${on?"✓":"–"}</span><div>${esc(f.label)}${isB?"<small>（內建）</small>":""}<div class="rcd">${esc(d)}・30 天內用過 ${st.n} 次${st.last?"・最後 "+md(st.last):""}</div></div>`
    + `<span class="rcbtns rcmini"><button data-ru="${esc(f.id)}" data-b="${isB?1:0}" data-a="${on?"off":"on"}">${on?"停用":"啟用"}</button>${isB?"":`<button data-ru="${esc(f.id)}" data-b="0" data-a="del">刪除</button>`}</span></div>`;
}
function logRows(list){
  return list.slice().sort((a,b)=>(b.at||"")<(a.at||"")?-1:(b.at||"")>(a.at||"")?1:0).slice(0, 10).map(l=>`<div class="rcit"><span class="rcdot ${l.undone?"rc-wait":"rc-ok"}">${l.undone?"↺":"•"}</span><div>${esc(l.desc)}<div class="rcd">${esc((l.at||"").slice(5,16).replace("T"," "))}${l.undone?"・已復原":""}</div></div>`
    + (l.undone ? "<span></span>" : `<span class="rcbtns rcmini"><button data-undo="${esc(l.id)}">復原</button></span>`) + `</div>`).join("");
}
function weekSummary(){
  const td = today(), w = addD(td, -7), R = result(); let auto = 0;
  Object.values(R).forEach(x=>x.segs.forEach(g=>{ if (g.to > w) auto += g.items.length + (g.rule && g.rule!=="四捨五入" ? 1 : 0); }));
  const inW = l => (l.at||"").slice(0,10) > w && !l.undone;
  const ans = rcLog.filter(l=>inW(l) && l.action==="answer").length, nr = rcLog.filter(l=>inW(l) && l.action==="rule-add").length,
        ch = rcLog.filter(l=>inW(l) && /^rule-(off|on|del)$/.test(l.action)).length, ov = rcLog.filter(l=>inW(l) && l.action==="override").length;
  return {auto, ans, nr, ch, ov, text:`近 7 天：自動對上 ${auto} 筆・你回答 ${ans} 筆・新規則 ${nr} 條${ch?`・改規則 ${ch} 次`:""}・推翻 ${ov} 次`};
}
function sheet(){
  let ov = document.getElementById("rcSheet"); if (ov) ov.remove();
  ov = document.createElement("div"); ov.id = "rcSheet"; ov.className = "rcov";
  const box = document.createElement("div"); box.className = "rcbox"; ov.appendChild(box);
  const close = ()=>{ ov.remove(); document.body.classList.remove("rcopen"); };
  ov.addEventListener("click", e=>{ if (e.target===ov) close(); });
  document.body.classList.add("rcopen"); document.body.appendChild(ov);
  return {box, close};
}
function wireCommon(box, close, reopen){
  box.querySelector(".rcx")?.addEventListener("click", close);
  box.querySelectorAll("button[data-ru]").forEach(btn=>btn.addEventListener("click", ()=>ruleAction(btn.dataset.ru, btn.dataset.b==="1", btn.dataset.a).then(reopen)));
  box.querySelectorAll("button[data-undo]").forEach(btn=>btn.addEventListener("click", ()=>undo(btn.dataset.undo).then(reopen)));
  box.querySelectorAll("button[data-cal]").forEach(btn=>btn.addEventListener("click", ()=>openCalib()));
}
// 等入帳的說明：列出還沒交割的交易、預計交割日，和這次差額差多少（Tony 12/28：不要只說「有一筆」）
function waitTxt(q, dp){ const sum = Math.round(q.pend.reduce((t,f)=>t+f.amt,0)*100)/100, df = Math.round((q.amt-sum)*100)/100;
  return "等這些交割：" + q.pend.map(f=>`${esc(f.label)} ${sgn(f.amt,dp)}（${md(f.exp)}）`).join("、") + (Math.abs(df) <= 0.5 ? "" : `；合計 ${sgn(sum,dp)}，和這次差額還差 ${sgn(df,dp)}`); }
function openDetail(uid){
  const x = result()[uid]; if (!x) return;
  const u = x.u, dp = u.dp, S = x.S, td = today(), showFrom = addD(td, -SHOW);
  if (S.length < 2) return;
  const i0 = Math.max(0, S.findIndex(s=>s.date >= showFrom) - 1), s0 = S[i0], s1 = S[S.length-1];
  const {box, close} = sheet(), reopen = ()=>{ if (typeof renderAcctPage==="function") renderAcctPage(); openDetail(uid); };
  const real = Math.round((s1.amt - s0.amt)*100)/100;
  const segs = x.segs.filter(g=>g.to > s0.date);
  const known = segs.reduce((s,g)=>s + g.items.reduce((t,f)=>t+f.amt,0) + (g.rule && g.rule!=="四捨五入" ? g.rem : 0), 0);
  const okA = x.okAsks.filter(q=>q.seen > s0.date).reduce((s,q)=>s+q.amt,0);
  const h = [];
  h.push(`<div class="rchd"><b>${esc(u.name)} 對帳</b><button type="button" class="rcx" aria-label="關閉">✕</button></div>`);
  h.push(`<div class="rcsub">${md(s0.date)} ${fmt(s0.amt,dp)} → ${md(s1.date)} ${fmt(s1.amt,dp)}</div>`);
  h.push(`<div class="rceq"><span>實際餘額變動</span><span class="num ${real>=0?"rcup":"rcdn"}">${sgn(real,dp)}</span>`
    + `<span>系統查得到的進出</span><span class="num">${sgn(Math.round((known+okA)*100)/100,dp)}</span>`
    + `<span class="rctot">對不上</span><span class="num rctot">${sgn(Math.round((real-known-okA)*100)/100,dp)}</span></div>`);
  // 排序規則（Tony 12/17）：明細每一區都照日期新到舊（銀行實際動的那天，同一天照算出來的先後倒過來）
  const byNew = (ka, kb) => ka < kb ? 1 : ka > kb ? -1 : 0;
  const kOf = (d, t) => d + "|" + (hm(d, t) || "99:99");   // 同一天：有時間的照時間，沒時間的（當天最後一次）放最新
  const open = x.open.slice().sort((a,b)=>byNew(kOf(a.seen,a.seenT),kOf(b.seen,b.seenT)));
  if (open.length || x.missing.length){
    h.push(`<div class="rclbl">待確認</div>`);
    open.forEach((q,i)=>{
      const g = guess(u, q);
      h.push(`<div class="rcask" data-qi="${i}"><p><b>${when(q.seen,q.seenT)} 記的餘額${q.amt>0?"多了":"少了"} ${sgn(q.amt,dp)}</b>，帳上找不到來源。${q.bank?`<br><small>銀行明細：${esc(q.bank)} ${md(q.seen)}</small>`:""}${q.txNote?`<br><small>${esc(q.txNote)}</small>`:""}${q.hint?`<br><small>${esc(q.hint)}</small>`:""}${snoozed(q)?"<br><small>已說晚點再說</small>":""}</p>`
        + (()=>{ const ne = nearEntries(u, q); return ne.length ? `<p class="rcguess">記帳裡有${ne.length>1?` ${ne.length} 筆`:""}同金額的：</p><div class="rcbtns">${ne.map(e=>`<button class="rcpri" data-q="${i}" data-e="${esc(e.id)}" data-l="${esc((e.note||e.category||"記帳")+"（記帳 "+md(e.date)+"）")}">是這筆：${md(e.date)}「${esc(e.note||e.category||"記帳")}」</button>`).join("")}</div>` : ""; })()
        + (g ? `<p class="rcguess">我猜是：<b>${esc(g)}</b></p><div class="rcbtns"><button class="rcpri" data-q="${i}" data-l="${esc(g)}">對</button><button data-more="${i}">不對，是…</button><button data-q="${i}" data-l="晚點再說">晚點再說</button></div>`
             : `<p class="rcguess"><b>這筆錢${q.amt>0?"從哪裡來":"去哪了"}？</b>${q.amt<0?"記帳裡沒有找到，是不是漏記了？":""}</p><div class="rcbtns"><button data-q="${i}" data-l="晚點再說">晚點再說</button></div>`)
        + `<div class="rcbtns rcmore"${g?" hidden":""}>${choices(u,q).filter(c=>c!==g).map(c=>`<button data-q="${i}" data-l="${esc(c)}">${c==="股息"?"股息（記一筆）":esc(c)}</button>`).join("")}${customNames(q).filter(c=>c!==g).map(c=>`<button data-q="${i}" data-l="${esc(c)}" data-cn="1">${esc(c)}</button>`).join("")}<button data-cust="${i}">其他…（自己輸入）</button></div></div>`);
    });
    x.missing.slice().sort((a,b)=>byNew(a.hi,b.hi)).forEach(f=>{
      h.push(`<div class="rcask"><p><b>${esc(f.label)} ${sgn(f.amt,dp)}</b><br><small>${f.nohit ? `${md(f.date)} 定期定額多扣的錢，到 ${md(f.hi)} 銀行還沒退回（可能退的金額不一樣，或銀行還沒更新）。確定不會退的話，按「不用再追」，這一筆就不再提醒。` : `交易頁 ${md(f.date)} 有記，但到 ${md(f.hi)} 銀行都沒看到這筆。日期或金額是不是記錯？`}</small></p>`
        + `<div class="rcbtns">${f.t ? `<button data-t="${esc(f.t.id)}">打開這筆交易</button>` : ""}<button data-ovf="${esc(f.id)}"${f.nohit?` data-desc="${esc(f.label)}"`:""}>${f.nohit?"不用再追":"不是這個帳戶，別再配"}</button></div></div>`);
    });
  }
  if (x.waits.length || x.holdWaits.length){
    h.push(`<div class="rclbl">等入帳${x.waits.length ? (x.holdWaits.length ? "" : `（${ASK_BIZ} 個營業日內，先不問）`) : "（定期定額多扣的錢，等銀行更新）"}</div>`);
    x.holdWaits.forEach(f=>h.push(`<div class="rcit"><span class="rcdot rc-wait">⏳</span><div>${esc(f.label.replace(/^暫扣 \d[\d,]*/,"暫扣"))}<div class="rcd">${md(f.date)}・定期定額多預扣的錢，銀行更新後會退回，不用處理</div></div><span class="num">${sgn(f.amt,dp)}</span></div>`));
    x.waits.slice().sort((a,b)=>byNew(kOf(a.seen,a.seenT),kOf(b.seen,b.seenT))).forEach(q=>h.push(`<div class="rcit"><span class="rcdot rc-wait">⏳</span><div>${when(q.seen,q.seenT)} ${q.amt>0?"多了":"少了"}<div class="rcd">${q.pend && q.pend.length ? waitTxt(q, dp) : "交易頁有交易還沒交割，等交割日自己會對上"}</div></div><span class="num">${sgn(q.amt,dp)}</span></div>`));
  }
  // 已對上：每一筆都能按「判斷錯了」推翻（Tony 12/11）
  const okL = [], wrong = attrs => `<button class="rcwrong" ${attrs}>判斷錯了</button>`;
  const add = (k, html) => okL.push({k, i:okL.length, html});
  // 每次記餘額一個小標題：「12/17 11:18 記餘額 179,630（比上一次 −20,000）」，底下是這次對上的每一筆
  const shot = k => { const [d, h2] = k.split("|"), i = S.findIndex(p=>p.date===d && (hm(p.date,p.t)||"99:99")===h2), p = S[i], prev = S[i-1];
    return p ? `<div class="rcd" style="margin:10px 0 2px;font-weight:600">${when(p.date,p.t)} 記餘額 ${fmt(p.amt,dp)}${prev?`（比上一次 ${sgn(Math.round((p.amt-prev.amt)*100)/100,dp)}）`:""}</div>` : `<div class="rcd" style="margin:10px 0 2px;font-weight:600">${md(d)}${h2!=="99:99"?" "+h2:""}</div>`; };
  segs.forEach(g=>{
    const gk = kOf(g.to, g.toT);
    g.items.forEach(f=>{ if (f.holdPending) return; add(gk, `<div class="rcit"><span class="rcdot rc-ok">✓</span><div>${esc(f.label)}<div class="rcd">${md(f.date)}${f.t?(f.t.type==="div"?" 發放":" 成交"):f.hold?" 定期定額預扣":f.refundOf?" 銀行退回":String(f.id).startsWith("fx:")?" 換匯":String(f.id).startsWith("a:")?" 你回答":" 記帳"}・${span(g.from,g.fromT,g.to,g.toT)} 這段扣入帳${f.bank?`・銀行明細：${esc(f.bank)}`:""}</div>${wrong(`data-ovf="${esc(f.id)}" data-desc="${esc(f.label)}"`)}</div><span class="num ${f.amt>=0?"rcup":"rcdn"}">${sgn(f.amt,dp)}</span></div>`)});
    if (g.rule && g.rule!=="四捨五入") add(gk, `<div class="rcit"><span class="rcdot rc-ok">✓</span><div>${esc(g.rule)}<div class="rcd">${span(g.from,g.fromT,g.to,g.toT)}・依規則自動判斷</div>${g.rid?wrong(`data-ovs="${g.rdate||g.to}" data-rid="${esc(g.rid)}" data-desc="${esc(g.rule)}"`):""}</div><span class="num ${g.rem>=0?"rcup":"rcdn"}">${sgn(g.rem,dp)}</span></div>`);
  });
  x.okAsks.filter(q=>q.seen > s0.date).forEach(q=>{ const ps = q.parts || [], rest = Math.round((q.amt - ps.reduce((t,f)=>t+f.amt,0))*100)/100;
    const qk = kOf(q.seen, q.seenT);
    ps.forEach(f=>add(qk, `<div class="rcit"><span class="rcdot rc-ok">✓</span><div>${esc(f.label)}<div class="rcd">${when(q.seen,q.seenT)}・記帳</div>${wrong(`data-ovf="${esc(f.id)}" data-desc="${esc(f.label)}"`)}</div><span class="num ${f.amt>=0?"rcup":"rcdn"}">${sgn(f.amt,dp)}</span></div>`));
    add(qk, `<div class="rcit"><span class="rcdot rc-ok">✓</span><div>${esc(q.pair || (q.ent && q.ent.label) || q.answer.label)}<div class="rcd">${when(q.seen,q.seenT)}・${q.pair?(q.pairWith?"自己帳戶互轉："+esc(q.pairWith):"自己帳戶互轉"):q.ent?"記帳":"Tony 回答"}${q.bank?"・銀行明細："+esc(q.bank):""}</div>${q.ent?wrong(`data-ovf="${esc(q.ent.id)}" data-desc="${esc(q.ent.label)}"`):""}</div><span class="num">${sgn(rest,dp)}</span></div>`); });
  okL.sort((a,b)=>byNew(a.k,b.k) || b.i-a.i);
  if (okL.length){ let lastK = null; h.push(`<div class="rclbl">已對上</div>` + okL.map(o=>{ const hd = o.k!==lastK ? shot(o.k) : ""; lastK = o.k; return hd + o.html; }).join("")); }
  else if (!open.length && !x.missing.length && !x.waits.length) h.push(`<div class="rcd" style="padding:10px 0">這段期間沒有進出。</div>`);
  // 這個帳戶的規則＋校準紀錄
  const {fx, bi} = rulesOfUnit(u);
  if (fx.length || bi.length) h.push(`<div class="rclbl">這個帳戶的規則</div>` + fx.map(f=>ruleRow(f,false)).join("") + bi.map(b=>ruleRow(b,true)).join(""));
  const lg = rcLog.filter(l=>l.unit===u.id);
  if (lg.length) h.push(`<div class="rclbl">校準紀錄</div>` + logRows(lg));
  h.push(`<div class="rcbtns" style="margin-top:12px"><button data-cal="1">全部規則與校準摘要 ›</button></div>`);
  h.push(`<div class="rcfoot">對帳只提醒，不會自己改任何帳。每次回答、改規則、推翻都有紀錄，可以按「復原」退回。</div>`);
  box.innerHTML = h.join("");
  wireCommon(box, close, reopen);
  box.querySelectorAll("button[data-more]").forEach(btn=>btn.addEventListener("click", ()=>{ const m = btn.closest(".rcask").querySelector(".rcmore"); m.hidden = !m.hidden; }));
  const answerIt = async (card, q, l, custom)=>{
    await saveAnswer(u, q, l, undefined, custom);
    if (NO_RULE.has(l)){ reopen(); return; }
    // 回答後多問一句：要不要記成規則
    const [lo, hi] = rangeOf(q.amt), day = +q.seen.slice(8);
    const mon = +q.seen.slice(5,7);
    card.innerHTML = `<p>記下了：「${esc(l)}」。<br><b>以後同樣情況都這樣判斷嗎？</b><br><small>${esc(u.name)}・${day} 號前後・${rng(lo,hi)}${q.amt<0?" 扣款":" 入帳"}</small></p>`
      + `<div class="rcbtns"><button class="rcpri" data-yes="y">每年 ${mon} 月，記成規則</button><button data-yes="m">每月都這樣，記成規則</button><button data-no="1">只這次</button></div>`;
    card.querySelectorAll("[data-yes]").forEach(b=>b.addEventListener("click", async ()=>{
      const yr = b.dataset.yes==="y", r = {id:rid(), acct:u.ids[0], day, min:lo, max:hi, label:l, on:true, src:"Tony 回答", createdAt:nowIso(), ...(yr ? {month:mon} : {})};
      if (yr) await setRules({...RULES, yearly:(RULES.yearly||[]).concat([r])}, "rule-add", `新規則：${u.name} 每年 ${mon} 月 ${day} 號前後 ${rng(lo,hi)} → ${l}`, u.id);
      else await setRules({...RULES, fixed:(RULES.fixed||[]).concat([r])}, "rule-add", `新規則：${u.name} 每月 ${day} 號前後 ${rng(lo,hi)} → ${l}`, u.id);
      reopen();
    }));
    card.querySelector("[data-no]").addEventListener("click", reopen);
  };
  box.querySelectorAll("button[data-q]").forEach(btn=>btn.addEventListener("click", async ()=>{
    const card = btn.closest(".rcask"), q = open[+btn.dataset.q], l = btn.dataset.l;
    if (l==="股息"){ close(); openDiv(u, q); return; }
    if (btn.dataset.e){ await saveAnswer(u, q, l, btn.dataset.e); reopen(); return; }   // 配到記帳那筆：只這次，不變規則
    await answerIt(card, q, l, !!btn.dataset.cn);
  }));
  // 自己輸入名稱。不寫進記帳，只是這筆錢的名稱；輸入過的下次直接出現在選項裡
  box.querySelectorAll("button[data-cust]").forEach(btn=>btn.addEventListener("click", ()=>{
    const card = btn.closest(".rcask"), q = open[+btn.dataset.cust], row = document.createElement("div");
    btn.hidden = true; row.style.cssText = "display:flex;gap:6px;width:100%;margin-top:4px;align-items:center;flex-wrap:wrap";
    row.innerHTML = `<input type="text" maxlength="12" enterkeyhint="done" placeholder="這筆錢的名稱（12 字內）" style="flex:1;min-width:0;font-size:16px;padding:7px 10px;border-radius:10px;border:1px solid var(--line);background:var(--bg);color:var(--fg)"><button class="rcpri" data-ok="1">確定</button><button data-cancel="1">取消</button><small class="rcd" style="width:100%" data-msg="1"></small>`;
    btn.parentNode.appendChild(row);
    const inp = row.querySelector("input"), msg = row.querySelector("[data-msg]");
    const go = async ()=>{ const name = cleanName(inp.value); if (!name){ msg.textContent = "請先輸入名稱"; return; }
      if (name==="股息"){ close(); openDiv(u, q); return; }
      row.querySelectorAll("button").forEach(b=>b.disabled = true);
      await clearLabelOff(name); await answerIt(card, q, name, !BUILTIN_LABELS.has(name)); };
    row.querySelector("[data-ok]").addEventListener("click", go);
    row.querySelector("[data-cancel]").addEventListener("click", ()=>{ row.remove(); btn.hidden = false; });
    inp.addEventListener("keydown", e=>{ if (e.key==="Enter"){ e.preventDefault(); go(); } });
    inp.addEventListener("focus", ()=>setTimeout(()=>{ try{ row.scrollIntoView({block:"center", behavior:"smooth"}); }catch(e){} }, 300));
    inp.focus();
  }));
  box.querySelectorAll("button[data-ovf]").forEach(btn=>btn.addEventListener("click", async ()=>{ await override(u, {flow:btn.dataset.ovf}, `推翻：${u.name} 的「${btn.dataset.desc||"這筆"}」不是這個帳戶的進出`); reopen(); }));
  box.querySelectorAll("button[data-ovs]").forEach(btn=>btn.addEventListener("click", async ()=>{ await override(u, {seg:btn.dataset.ovs, rid:btn.dataset.rid}, `推翻：${u.name} ${md(btn.dataset.ovs)} 那段不是「${btn.dataset.desc}」`); reopen(); }));
  box.querySelectorAll("button[data-t]").forEach(btn=>btn.addEventListener("click", ()=>{ const t = allTrades.find(z=>z.id===btn.dataset.t); if (!t) return; close(); bAcct = acctOf(t); goTrade(t.symbol); }));
}
// 全部規則＋校準摘要＋全部紀錄
function openCalib(){
  const {box, close} = sheet(), reopen = ()=>{ if (typeof renderAcctPage==="function") renderAcctPage(); openCalib(); };
  const ws = weekSummary(), us = units(), h = [];
  h.push(`<div class="rchd"><b>對帳校準</b><button type="button" class="rcx" aria-label="關閉">✕</button></div>`);
  h.push(`<div class="rcsub">${esc(ws.text)}</div>`);
  const all = (RULES.fixed||[]).concat((RULES.yearly||[]).map(f=>({...f, yearly:true})));
  h.push(`<div class="rclbl">你的規則（${all.length}）</div>` + (all.length ? all.map(f=>{ const uu = us.find(u=>u.ids.includes(f.acct)); return ruleRow({...f, label:(uu?uu.name+"・":"")+f.label}, false); }).join("") : `<div class="rcd">還沒有。</div>`));
  h.push(`<div class="rclbl">內建規則</div>` + BUILTIN.map(b=>ruleRow(b,true)).join(""));
  const cn = allCustomNames(); h.push(`<div class="rclbl">自訂名稱（${cn.length}）</div>` + (cn.length ? cn.map(([n,c])=>`<div class="rcit"><span class="rcdot rc-ok">•</span><div>${esc(n)}<div class="rcd">回答過 ${c} 次・刪除只是不再出現在選項，過去的回答不變</div></div><span class="rcbtns rcmini"><button data-ln="${esc(n)}">刪除</button></span></div>`).join("") : `<div class="rcd">還沒有。在「待確認」按「其他…（自己輸入）」輸入的名稱會記在這裡。</div>`));
  h.push(`<div class="rclbl">校準紀錄</div>` + (rcLog.length ? logRows(rcLog) : `<div class="rcd">還沒有。</div>`));
  h.push(`<div class="rcfoot">規則存在試算表，不放公開程式。新規則一定要你按「要」才會生效。</div>`);
  box.innerHTML = h.join("");
  wireCommon(box, close, reopen);
  box.querySelectorAll("button[data-ln]").forEach(btn=>btn.addEventListener("click", async ()=>{ await dropLabel(btn.dataset.ln); reopen(); }));
}
function openDiv(u, q){
  const sec = Object.keys(SETTLE).find(k=>u.ids.includes(SETTLE[k])); if (!sec) return;
  bAcct = sec; goTrade("");
  setTimeout(()=>{ setType("div"); $("f-date").value = q.seen; $("f-amt").value = String(q.amt); try{ $("f-sym").focus(); }catch(e){} }, 50);
}
// ---------- 寫入（只寫 db recon 與 db_settings reconRules）＋紀錄＋復原 ----------
async function log(rec){ if (!rcDb) return; const id = "log-" + Date.now().toString(36) + Math.random().toString(36).slice(2,5);
  const d = {kind:"log", at:nowIso(), updatedAt:nowIso(), ...rec}; rcLog.unshift({id, ...d}); try { await rcDb.collection("recon").doc(id).set(d); } catch(e){} }
// 自訂名稱的刪除（只是不再出現在選項裡，過去的回答不變）；用 db_recon 的 labeloff 文件，復原＝刪掉那份文件。再輸入同名稱會自動恢復
const loId = name => "lo-" + [...name].map(c=>c.codePointAt(0).toString(36)).join("-");   // 名稱最多 12 字，編碼後不會撞號
async function dropLabel(name){
  if (!rcDb) return;
  const id = loId(name), rec = {kind:"labeloff", name, off:true, at:nowIso(), updatedAt:nowIso()};
  rcLabelOff = rcLabelOff.concat([name]);
  try { await rcDb.collection("recon").doc(id).set(rec); } catch(e){}
  await log({action:"label-del", doc:id, name, desc:`刪除自訂名稱：「${name}」（不再出現在選項，過去回答不變）`});
}
async function clearLabelOff(name){
  if (!rcLabelOff.includes(name) || !rcDb) return; rcLabelOff = rcLabelOff.filter(n=>n!==name);
  const id = loId(name);
  try { await rcDb.collection("recon").doc(id).set({kind:"labeloff", name, off:false, at:nowIso(), updatedAt:nowIso()}); } catch(e){}
}
async function saveAnswer(u, q, label, entry, custom){
  if (!rcDb) return;
  const id = key(u, q.seen, q.amt).replace(/[|]/g,"_"), rec = {unit:u.id, seen:q.seen, amt:q.amt, label, at:nowIso(), updatedAt:nowIso()};
  const sT = q.seenT || q.toT; if (sT) rec.seenT = sT;   // 這筆差額是哪一次記餘額看到的（同一天記好幾次時，答案只套到那一次；明細拆開的小筆沒有 seenT 就用那段結束的時間）
  if (entry) rec.entry = entry;
  if (custom) rec.custom = true;   // 自己輸入的名稱，之後會出現在選項裡
  if (label==="晚點再說") rec.until = addD(today(), 3);
  rcAns = rcAns.filter(a=>a.id!==id).concat([{id, ...rec}]);
  try { await rcDb.collection("recon").doc(id).set(rec); } catch(e){}
  if (label!=="晚點再說") await log({action:"answer", unit:u.id, doc:id, desc:`回答：${u.name} ${md(q.seen)} ${sgn(q.amt,u.dp)} 是「${label}」`});
}
async function override(u, what, desc){
  if (!rcDb) return;
  const id = "ov-" + Date.now().toString(36), rec = {kind:"override", unit:u.id, ...what, at:nowIso(), updatedAt:nowIso()};
  rcOv.push({id, ...rec});
  try { await rcDb.collection("recon").doc(id).set(rec); } catch(e){}
  await log({action:"override", unit:u.id, doc:id, desc});
}
async function setRules(next, action, desc, unit){
  if (!rcDb) return;
  const snap = r => JSON.stringify({fixed:r.fixed||[], off:r.off||[], ...((r.yearly||[]).length ? {yearly:r.yearly} : {})});   // 沒有每年規則時格式和以前一樣，舊的復原紀錄照樣對得上
  const prev = snap(RULES);
  next = {...RULES, ...next, fixed:(next.fixed||[]).map((f,i)=>({...f, id:f.id||("f"+i)})), yearly:(next.yearly||RULES.yearly||[]).map((f,i)=>({...f, id:f.id||("y"+i)})), updatedAt:nowIso()};
  RULES = next; FIXED = fixedOn(RULES);
  try { await rcDb.collection("settings").doc("reconRules").set(next); } catch(e){}
  await log({action, unit:unit||"", desc, prev, next:snap(next)});
}
async function ruleAction(id, isB, a){
  if (isB){ const b = BUILTIN.find(x=>x.id===id); const off = new Set(RULES.off||[]); a==="off" ? off.add(id) : off.delete(id);
    return setRules({...RULES, off:[...off]}, "rule-"+a, `${a==="off"?"停用":"啟用"}內建規則：${b?b.label:id}`); }
  const yf = (RULES.yearly||[]).find(x=>x.id===id), f = yf || (RULES.fixed||[]).find(x=>x.id===id); if (!f) return;
  const uu = units().find(u=>u.ids.includes(f.acct)), nm = (uu?uu.name+" ":"") + f.label;
  if (yf){   // 每年規則（放在 reconRules.yearly）
    if (a==="del"){ if (!confirmSoft()) return; return setRules({...RULES, yearly:RULES.yearly.filter(x=>x.id!==id)}, "rule-del", `刪除規則：${nm}（每年 ${f.month} 月）`, uu&&uu.id); }
    return setRules({...RULES, yearly:RULES.yearly.map(x=>x.id===id?{...x, on:a==="on"}:x)}, "rule-"+a, `${a==="off"?"停用":"啟用"}規則：${nm}（每年 ${f.month} 月）`, uu&&uu.id); }
  if (a==="del"){ if (!confirmSoft(`刪除「${nm}」？（之後可在紀錄按復原）`)) return; return setRules({...RULES, fixed:RULES.fixed.filter(x=>x.id!==id)}, "rule-del", `刪除規則：${nm}`, uu&&uu.id); }
  return setRules({...RULES, fixed:RULES.fixed.map(x=>x.id===id?{...x, on:a==="on"}:x)}, "rule-"+a, `${a==="off"?"停用":"啟用"}規則：${nm}`, uu&&uu.id);
}
function confirmSoft(){ return true; }   // 不用系統對話框（會卡住 iPhone PWA）；刪錯可在紀錄按「復原」
async function undo(logId){
  const l = rcLog.find(x=>x.id===logId); if (!l || l.undone || !rcDb) return;
  if (l.prev!=null){
    const cur = JSON.stringify({fixed:RULES.fixed||[], off:RULES.off||[], ...((RULES.yearly||[]).length ? {yearly:RULES.yearly} : {})});
    if (cur !== l.next){ alertSoft("這條之後又改過規則，請先復原比較新的那一筆。"); return; }
    const p = JSON.parse(l.prev); RULES = {...RULES, yearly:[], ...p, updatedAt:nowIso()}; FIXED = fixedOn(RULES);
    try { await rcDb.collection("settings").doc("reconRules").set(RULES); } catch(e){}
  } else if (l.doc){
    rcAns = rcAns.filter(a=>a.id!==l.doc); rcOv = rcOv.filter(o=>o.id!==l.doc); if (l.action==="label-del" && l.name) rcLabelOff = rcLabelOff.filter(n=>n!==l.name);
    try { await rcDb.collection("recon").doc(l.doc).delete(); } catch(e){}
  }
  l.undone = true; try { await rcDb.collection("recon").doc(l.id).update({undone:true, updatedAt:nowIso()}); } catch(e){}
  await log({action:"undo", unit:l.unit||"", desc:`復原：${l.desc}`});
  const u = rcLog.find(x=>x.action==="undo" && x.desc===`復原：${l.desc}`); if (u) u.undone = true;   // 「復原」本身不再提供復原
}
function alertSoft(t){ const b = document.querySelector("#rcSheet .rcbox"); if (!b) return; const m = document.createElement("div"); m.className = "rcask"; m.textContent = t; b.prepend(m); }
const esc = s => String(s??"").replace(/[&<>"]/g, c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
// 週一在銀行頁頂端顯示一行上週校準摘要（平常不佔高度）
window.reconWeekly = function(){
  if (!rcReady || !rcRulesReady || dow(today())!==1) return null;
  const b = document.createElement("button"); b.type = "button"; b.className = "rcweek"; b.textContent = weekSummary().text + "  ›";
  b.addEventListener("click", openCalib); return b;
};

// ---------- 資料 ----------
const rer = ()=>{ if (typeof page!=="undefined" && page==="acct" && !document.activeElement?.closest?.("#acctList") && !document.getElementById("rcSheet") && typeof renderAcctPage==="function") renderAcctPage(); };
window.claude?.use?.("db")?.then?.(d=>{ if (!d) return; rcDb = d;
  d.collection("entries").onSnapshot(s=>{ rcEntries = s.docs.map(x=>({id:x.id, ...x.data()})).filter(x=>x.date && typeof x.amount==="number"); rcReady = true; rer(); }, ()=>{});
  d.collection("settings").doc("reconHolds").onSnapshot?.(x=>{ const o = x?.data?.() || null; rcHoldLog = (o && o.items) || {}; rer(); }, ()=>{});   // 各扣款日當天寫下的預扣設定（賈維斯寫、只讀）
  d.collection("settings").doc("reconRules").onSnapshot?.(x=>{ const o = x?.data?.() || null; RULES = o ? {...o, fixed:(o.fixed||[]).map((f,i)=>({...f, id:f.id||("f"+i)})), yearly:(o.yearly||[]).filter(f=>f&&f.month>=1&&f.month<=12).map((f,i)=>({...f, id:f.id||("y"+i)})), off:o.off||[]} : {fixed:[], yearly:[], off:[]};
    FIXED = fixedOn(RULES); rcRulesReady = !!o; rer(); }, ()=>{});
  d.collection("recon").onSnapshot(s=>{ const all = s.docs.map(x=>({id:x.id, ...x.data()}));
    rcAns = all.filter(x=>x.unit && !x.kind); rcOv = all.filter(x=>x.kind==="override"); rcLog = all.filter(x=>x.kind==="log").sort((a,b)=>(b.at||"").localeCompare(a.at||"")); rcTx = all.filter(x=>x.kind==="tx" && x.acct && Array.isArray(x.rows)); rcLabelOff = all.filter(x=>x.kind==="labeloff" && x.off===true && x.name).map(x=>x.name); rer(); }, ()=>{});
});
window.reconResult = result;   // 測試／除錯用
window.reconGuess = guess; window.reconChoices = choices;   // 第二階段（LINE 通知）用同一套猜法與選項
// 本金投入清單（12/17）：之後算本金／資產報酬率的地方讀這裡。含換匯成美金（美股本金，美元）與 Tony 回答「本金投入」（小C／小金庫，台幣）
window.reconPrincipal = () => { const R = result() || {}, out = [];
  Object.values(R).forEach(x=>{ (x.segs||[]).forEach(g=>{ g.items.forEach(f=>{ if (f.principal) out.push({owner:x.u.owner, cur:x.u.cur, date:f.date, amt:f.principal, src:String(f.id).startsWith("fx:")?"換匯":"回答"}); });
      if (g.rule && /本金/.test(g.rule)) out.push({owner:x.u.owner, cur:x.u.cur, date:g.to, amt:g.rem, src:"規則"}); });
    (x.okAsks||[]).forEach(q=>{ if (q.answer && q.answer.label==="本金投入") out.push({owner:x.u.owner, cur:x.u.cur, date:q.seen, amt:q.amt, src:"回答"}); }); });
  return out.sort((a,b)=>a.date<b.date?-1:1); };
})();
