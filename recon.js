// 資金勾稽（銀行餘額自動對帳）第一階段 — Tony 2026-12-10 同意
// 只讀、只提醒：用銀行餘額變動對照 交易（交割／股息）＋記帳收支＋規則（折讓、定存息、利息），
// 對不上的標「?」請 Tony 回答。回答存 db recon（不改餘額／交易／記帳／淨值）。
// 回答「本金投入」存在 db recon（label），之後本金計算可讀。
// 依賴 index.html 的全域：balances、allTrades、accounts、acctOf、isTradeAcct、today、fmt、$、page、renderAcctPage、goTrade、setType、bAcct
(function(){
"use strict";
// 證券戶 → 交割銀行帳戶（推定，Tony 確認後可改）
const SETTLE = {"fubon-sec":"fubon-cash","cathay-us":"cathay-usd","ctbc-pocket":"ctbc-cash","c-sec":"c-cash","vault-sec":"vault-cash"};
const REBATE = new Set(["fubon-cash","vault-cash","c-cash","ctbc-cash"]);   // 月初手續費折讓會入的帳戶
// 固定扣款／固定轉入規則（12/11 隱私：不寫在公開程式裡，放試算表 db_settings 的 reconRules，格式 {fixed:[{acct, day, min, max, label}]}；
// day＝每月幾號前後（前 2 天到後 5 天，跨月也算），min/max＝金額範圍（負數＝扣款）。讀不到 reconRules 就不顯示對帳。
let FIXED = [], rcRulesReady = false;
const WINDOW = 30, SHOW = 14, ASK_BIZ = 2;   // 算 30 天、明細顯示 14 天、等 2 個營業日才問
let rcEntries = [], rcAns = [], rcDb = null, rcReady = false;   // 記帳讀到前不顯示，避免薪資等先閃「?」

const addD = (s, n) => { const d = new Date(s+"T00:00:00Z"); d.setUTCDate(d.getUTCDate()+n); return d.toISOString().slice(0,10); };
const dow = s => new Date(s+"T00:00:00Z").getUTCDay();
function addBiz(s, n){ let d = s; while (n>0){ d = addD(d,1); if (dow(d)%6) n--; } return d; }
function bizBetween(a, b){ let n = 0, d = a; while (d < b){ d = addD(d,1); if (dow(d)%6) n++; } return n; }
const md = s => s.slice(5).replace("-","/");

// 同銀行、同幣別的現金＋定存算一個對帳單位（國泰現金/定存互轉不算進出）
function units(){
  const m = {};
  accounts.filter(a=>!isTradeAcct(a) && a.active!==false && ["cash","td","fx"].includes(a.type)).forEach(a=>{
    const k = a.owner+"|"+a.bank+"|"+(a.currency||"TWD");
    (m[k] = m[k] || {id:k, owner:a.owner, bank:a.bank, cur:a.currency||"TWD", accts:[]}).accts.push(a);
  });
  Object.values(m).forEach(u=>{ u.accts.sort((x,y)=>(x.order||0)-(y.order||0)); u.ids = u.accts.map(a=>a.id); u.dp = u.cur==="USD"?2:0; u.tol = u.cur==="USD"?0.02:1;
    u.name = u.bank + (u.accts.length===1 && u.accts[0].type==="fx" ? " 美金" : ""); });
  return Object.values(m);
}
// 單位的每日餘額：每個有記餘額的日期，各帳戶取當天以前最後一筆相加
function series(u, from){
  const bs = balances.filter(b=>u.ids.includes(b.account));
  const dates = [...new Set(bs.map(b=>b.date))].filter(d=>d>=from).sort();
  return dates.map(d=>{ let s = 0; u.ids.forEach(id=>{ let x=null; bs.forEach(b=>{ if (b.account===id && b.date<=d && (!x||b.date>x.date)) x=b; }); if (x) s+=x.amount; }); return {date:d, amt:Math.round(s*100)/100}; });
}
const SYMNAME = t => t.symbol + (t.type==="div" ? " 股息" : t.type==="sell" ? " 賣出" : " 買進");
function flows(from){
  const out = [];
  allTrades.forEach(t=>{
    const sa = SETTLE[acctOf(t)]; if (!sa || !t.date || t.date < addD(from,-7)) return;
    let amt; if (t.type==="buy") amt = -t.amount; else if (t.type==="sell"||t.type==="div") amt = +t.amount; else return;
    if (!amt || !isFinite(amt)) return;
    // 台股一般買賣 T+2 扣／入帳，定期定額扣款日前後；美股 T+1；股息發放日前後
    const lo = addD(t.date, t.type==="div" ? -2 : -1), hi = addBiz(t.date, 3);
    out.push({id:"t:"+t.id, acct:sa, amt, lo, hi, date:t.date, label:SYMNAME(t)+(t.type!=="div"&&t.shares?` ${fmt(t.shares,0)} 股`:""), t});
  });
  // 記帳：只看 Tony、1,000 元以上（小額多是信用卡／現金，銀行不會動）；不知道哪個帳戶，所以任何 Tony 台幣帳戶都可以對
  rcEntries.forEach(e=>{
    if (!e.date || e.date < addD(from,-3) || !(e.amount>=1000)) return;
    out.push({id:"e:"+e.id, acct:"*tony", amt:e.kind==="income"?e.amount:-e.amount, lo:addD(e.date,-3), hi:addD(e.date,3), date:e.date,
      label:(e.note||e.category||"記帳")+"（記帳）"});
  });
  return out;
}
// 規則：手續費折讓（月初、小額入帳）、國泰定存息、活存半年息
const dayNear = (d, t) => { const x = (d - t + 31) % 31; return x <= 5 || x >= 29; };   // 前 2 天到後 5 天（跨月也算）
function rule(u, rem, segTo, bal){
  if (Math.abs(rem) <= u.tol) return rem ? "四捨五入" : "";
  const day = +segTo.slice(8);
  for (const f of FIXED) if (u.ids.includes(f.acct) && rem >= f.min && rem <= f.max && dayNear(day, f.day)) return f.label;
  if (rem <= 0) return null;
  if (u.cur==="TWD" && u.ids.some(id=>REBATE.has(id)) && rem <= 1500 && day <= 10) return "手續費折讓";
  if (u.accts.some(a=>a.type==="td") && rem <= Math.max(2000, bal*0.02/12*1.5)) return "定存息";
  const m = segTo.slice(5,7); if ((m==="06"||m==="12") && day>=19 && day<=26 && rem <= Math.max(300, bal*0.01)) return "活存利息";
  return null;
}
function bestSubset(cand, res, u, segFrom, segTo, bal){
  // 1) 完全對上：交易任意組合＋最多一筆記帳（記帳不知道哪個帳戶，多筆湊數容易巧合）。
  //    先選不用記帳的，再選「早該發生」的多的，再選筆數少的
  const tr = cand.filter(f=>f.acct!=="*tony").slice(0, 12), en = cand.filter(f=>f.acct==="*tony"), n = tr.length;
  let best = null;
  for (let mask = 0; mask < (1<<n); mask++){
    let s = 0, k = 0, due = 0;
    for (let i=0;i<n;i++) if (mask>>i&1){ s += tr[i].amt; k++; if (tr[i].hi <= segTo) due++; }
    const rem = Math.round((res - s)*100)/100;
    const take = (e, r)=>{ const score = (e?100:0) - (due+(e&&e.hi<=segTo?1:0))*10 + k + (e?1:0);
      if (!best || score < best.score) best = {score, rem:r, r: r ? "四捨五入" : "", items: tr.filter((_,i)=>mask>>i&1).concat(e?[e]:[])}; };
    if (Math.abs(rem) <= u.tol) take(null, rem);
    else en.forEach(e=>{ const r2 = Math.round((rem - e.amt)*100)/100; if (Math.abs(r2) <= u.tol) take(e, r2); });
  }
  if (best) return best;
  // 2) 規則（折讓、定存息、利息、房貸）：只能套在「這段一定已經發生的交易」扣完之後的餘數，避免湊數
  const due = cand.filter(f=>f.acct!=="*tony" && f.hi <= segTo && f.lo >= segFrom);
  for (const items of (due.length ? [due, []] : [[]])){
    const rem = Math.round((res - items.reduce((t,f)=>t+f.amt,0))*100)/100, r = rule(u, rem, segTo, bal);
    if (r) return {rem, r, items};
  }
  return null;
}
function key(u, seen, amt){ return u.id+"|"+seen+"|"+Math.round(amt); }
function answerFor(u, seen, amt){ return rcAns.find(a=>a.unit===u.id && a.seen===seen && Math.abs(a.amt-amt) <= Math.max(1, Math.abs(amt)*0.001)); }

function compute(){
  const td = today(), from = addD(td, -WINDOW), fl = flows(from), used = new Set(), out = {};
  units().forEach(u=>{
    const S = series(u, from), r = {u, segs:[], asks:[], waits:[], missing:[], S};
    out[u.id] = r; if (S.length < 2) return;
    const pool = fl.filter(f=>(f.acct==="*tony" ? u.owner==="tony" && u.cur==="TWD" : u.ids.includes(f.acct)));
    let carry = 0, seen = null, carryFrom = null;
    const freeze = ()=>{ if (Math.abs(carry) > u.tol) r.asks.push({from:carryFrom, to:null, seen, amt:carry}); carry = 0; seen = null; carryFrom = null; };
    for (let i=0;i<S.length-1;i++){
      const a = S[i], b = S[i+1], d = Math.round((b.amt-a.amt)*100)/100;
      if (carry && bizBetween(seen, b.date) > ASK_BIZ+1) { r.asks.push({from:carryFrom, to:a.date, seen, amt:carry}); carry = 0; seen = null; carryFrom = null; }
      const lo = carryFrom || a.date;
      const cand = pool.filter(f=>!used.has(f.id) && f.lo <= b.date && f.hi >= lo)
        .sort((x,y)=>((x.acct==="*tony")-(y.acct==="*tony")) || Math.abs(Date.parse(x.date)-Date.parse(b.date))-Math.abs(Date.parse(y.date)-Date.parse(b.date)));   // 交易優先，記帳其次
      let m = carry ? bestSubset(cand, carry+d, u, carryFrom, b.date, b.amt) : null, withCarry = !!m;
      if (!m) m = bestSubset(cand, d, u, a.date, b.date, b.amt);
      if (m){
        m.items.forEach(f=>used.add(f.id));
        r.segs.push({from: withCarry ? carryFrom : a.date, to:b.date, d: withCarry ? carry+d : d, items:m.items, rule:m.r, rem:m.rem});
        if (withCarry){ carry = 0; seen = null; carryFrom = null; }
      } else {
        if (!carry){ carryFrom = a.date; seen = b.date; }
        carry = Math.round((carry + d)*100)/100;
        if (Math.abs(carry) <= u.tol){ carry = 0; seen = null; carryFrom = null; }
      }
    }
    if (carry){ const last = S[S.length-1].date;
      if (bizBetween(seen, td) >= ASK_BIZ) r.asks.push({from:carryFrom, to:last, seen, amt:carry});
      else r.waits.push({from:carryFrom, to:last, seen, amt:carry}); }
    // 帳上有、銀行沒動：交易的入帳／扣款期限已過，卻沒被任何一段對到
    const last = S[S.length-1].date;
    pool.forEach(f=>{ if (f.acct!=="*tony" && !used.has(f.id) && f.lo >= S[0].date && f.hi < last && bizBetween(f.hi, td) >= 1) r.missing.push(f); });
  });
  // 同一人兩個單位一進一出同金額 → 自己轉帳
  const all = Object.values(out);
  all.forEach(x=>x.asks.forEach(q=>{ if (q.pair) return;
    all.forEach(y=>{ if (y===x || q.pair) return; y.asks.forEach(p=>{ if (!p.pair && y.u.cur===x.u.cur && Math.abs(p.amt+q.amt) <= x.u.tol && Math.abs(Date.parse(p.seen)-Date.parse(q.seen)) <= 2*864e5){
      if (y.u.owner===x.u.owner){ q.pair = p.pair = "轉帳"; } else { q.hint = p.hint = "可能是"+(OWNER[x.u.owner]||"").replace("（代管）","")+"和"+(OWNER[y.u.owner]||"").replace("（代管）","")+"之間轉帳"; } } }); }); }));
  all.forEach(x=>{
    x.asks.forEach(q=>{ const a = answerFor(x.u, q.seen, q.amt); if (a){ q.answer = a; } });
    x.okAsks = x.asks.filter(q=>q.pair || (q.answer && q.answer.label!=="晚點再說"));
    x.open = x.asks.filter(q=>!x.okAsks.includes(q));
    x.status = x.S.length < 2 ? "" : (x.open.length || x.missing.length) ? "ask" : x.waits.length ? "wait" : "ok";
  });
  return out;
}
let cache = null, cacheSig = "";
function result(){
  const sig = [balances.length, allTrades.length, rcEntries.length, rcAns.length, accounts.length, today(), balances.reduce((s,b)=>s+(b.updatedAt||"").length+b.amount,0)].join("|");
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
  Object.values(R).forEach(x=>{ ask += x.open.filter(q=>!snoozed(q)).length + x.missing.length; wait += x.waits.length; });
  if (!ask) return null;
  const b = document.createElement("button"); b.type = "button"; b.className = "rcban";
  b.innerHTML = `<span>對帳 <b>${ask} 筆待確認</b>${wait?`・${wait} 筆等入帳`:""}</span><span>看 ›</span>`;
  b.addEventListener("click", ()=>{ const f = Object.values(R).find(x=>x.open.some(q=>!snoozed(q)) || x.missing.length); if (f) openDetail(f.u.id); });
  return b;
};

// ---------- 對帳明細 ----------
function sgn(v, dp){ return (v>0?"+":v<0?"−":"") + fmt(Math.abs(v), dp); }
function openDetail(uid){
  const x = result()[uid]; if (!x) return;
  const u = x.u, dp = u.dp, S = x.S, td = today(), showFrom = addD(td, -SHOW);
  const i0 = Math.max(0, S.findIndex(s=>s.date >= showFrom) - 1), s0 = S[i0], s1 = S[S.length-1];
  let ov = document.getElementById("rcSheet"); if (ov) ov.remove();
  ov = document.createElement("div"); ov.id = "rcSheet"; ov.className = "rcov";
  const box = document.createElement("div"); box.className = "rcbox"; ov.appendChild(box);
  ov.addEventListener("click", e=>{ if (e.target===ov) close(); });
  const close = ()=>{ ov.remove(); document.body.classList.remove("rcopen"); };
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
  const open = x.open.filter(q=>q.seen > addD(s0.date,-WINDOW));
  if (open.length || x.missing.length){
    h.push(`<div class="rclbl">待確認</div>`);
    open.forEach((q,i)=>{
      h.push(`<div class="rcask"><p><b>${md(q.seen)} 前後${q.amt>0?"多了":"少了"} ${sgn(q.amt,dp)}</b>，帳上找不到來源。${q.hint?`<br><small>${esc(q.hint)}</small>`:""}${snoozed(q)?"<br><small>已說晚點再說</small>":""}</p><div class="rcbtns">`
        + (q.amt>0 && u.owner!=="tony" ? `<button data-q="${i}" data-l="本金投入">Tony 轉入（算本金）</button>` : "")
        + (q.amt<0 && u.owner==="tony" ? `<button data-q="${i}" data-l="轉給小C／小金庫">轉給小C／小金庫</button>` : "")
        + (q.amt>0 ? `<button data-q="${i}" data-l="股息">股息（記一筆）</button><button data-q="${i}" data-l="利息">利息</button><button data-q="${i}" data-l="折讓">折讓</button><button data-q="${i}" data-l="轉帳進來">轉帳進來</button><button data-q="${i}" data-l="其他收入">其他收入</button>`
                   : `<button data-q="${i}" data-l="信用卡費">信用卡費</button><button data-q="${i}" data-l="房貸">房貸</button><button data-q="${i}" data-l="轉帳出去">轉帳出去</button><button data-q="${i}" data-l="其他支出">其他支出</button>`)
        + `<button data-q="${i}" data-l="餘額記錯">餘額記錯</button><button data-q="${i}" data-l="晚點再說" class="rcpri">晚點再說</button></div></div>`);
    });
    x.missing.forEach(f=>{
      h.push(`<div class="rcask"><p><b>${esc(f.label)} ${sgn(f.amt,dp)}</b><br><small>交易頁 ${md(f.date)} 有記，但到 ${md(f.hi)} 銀行都沒看到這筆。日期或金額是不是記錯？</small></p>`
        + (f.t ? `<div class="rcbtns"><button data-t="${esc(f.t.id)}">打開這筆交易</button></div>` : "") + `</div>`);
    });
  }
  if (x.waits.length){
    h.push(`<div class="rclbl">等入帳（${ASK_BIZ} 個營業日內，先不問）</div>`);
    x.waits.forEach(q=>h.push(`<div class="rcit"><span class="rcdot rc-wait">⏳</span><div>${md(q.seen)} ${q.amt>0?"多了":"少了"}<div class="rcd">可能是交割或入帳時間差，過兩天自己會對上</div></div><span class="num">${sgn(q.amt,dp)}</span></div>`));
  }
  const okL = [];
  segs.slice().reverse().forEach(g=>{
    g.items.forEach(f=>okL.push(`<div class="rcit"><span class="rcdot rc-ok">✓</span><div>${esc(f.label)}<div class="rcd">${md(f.date)}${f.t?(f.t.type==="div"?" 發放":" 成交"):" 記帳"}・${md(g.from)}→${md(g.to)} 這段扣入帳</div></div><span class="num ${f.amt>=0?"rcup":"rcdn"}">${sgn(f.amt,dp)}</span></div>`));
    if (g.rule && g.rule!=="四捨五入") okL.push(`<div class="rcit"><span class="rcdot rc-ok">✓</span><div>${esc(g.rule)}<div class="rcd">${md(g.from)}→${md(g.to)}・依規則自動判斷</div></div><span class="num ${g.rem>=0?"rcup":"rcdn"}">${sgn(g.rem,dp)}</span></div>`);
  });
  x.okAsks.filter(q=>q.seen > s0.date).forEach(q=>okL.push(`<div class="rcit"><span class="rcdot rc-ok">✓</span><div>${esc(q.pair || q.answer.label)}<div class="rcd">${md(q.seen)}・${q.pair?"自己帳戶互轉":"Tony 回答"}</div></div><span class="num">${sgn(q.amt,dp)}</span></div>`));
  if (okL.length) h.push(`<div class="rclbl">已對上</div>` + okL.join(""));
  else if (!open.length && !x.missing.length && !x.waits.length) h.push(`<div class="rcd" style="padding:10px 0">這段期間沒有進出。</div>`);
  h.push(`<div class="rcfoot">對帳只提醒，不會自己改任何帳。記一筆股息要你在交易頁按存才會寫入。</div>`);
  box.innerHTML = h.join("");
  box.querySelector(".rcx").addEventListener("click", close);
  box.querySelectorAll("button[data-q]").forEach(btn=>btn.addEventListener("click", async ()=>{
    const q = open[+btn.dataset.q], l = btn.dataset.l;
    if (l==="股息"){ close(); openDiv(u, q); return; }
    await saveAnswer(u, q, l); close(); if (typeof renderAcctPage==="function") renderAcctPage();
  }));
  box.querySelectorAll("button[data-t]").forEach(btn=>btn.addEventListener("click", ()=>{ const t = allTrades.find(z=>z.id===btn.dataset.t); if (!t) return; close(); bAcct = acctOf(t); goTrade(t.symbol); }));
  document.body.classList.add("rcopen"); document.body.appendChild(ov);
}
function openDiv(u, q){
  const sec = Object.keys(SETTLE).find(k=>u.ids.includes(SETTLE[k])); if (!sec) return;
  bAcct = sec; goTrade("");
  setTimeout(()=>{ setType("div"); $("f-date").value = q.seen; $("f-amt").value = String(q.amt); try{ $("f-sym").focus(); }catch(e){} }, 50);
}
async function saveAnswer(u, q, label){
  if (!rcDb) return;
  const id = key(u, q.seen, q.amt).replace(/[|]/g,"_"), rec = {unit:u.id, seen:q.seen, amt:q.amt, label, at:new Date().toISOString(), updatedAt:new Date().toISOString()};
  if (label==="晚點再說") rec.until = addD(today(), 3);
  try { await rcDb.collection("recon").doc(id).set(rec); } catch(e){}
}
const esc = s => String(s??"").replace(/[&<>"]/g, c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));

// ---------- 資料 ----------
const rer = ()=>{ if (typeof page!=="undefined" && page==="acct" && !document.activeElement?.closest?.("#acctList") && typeof renderAcctPage==="function") renderAcctPage(); };
window.claude?.use?.("db")?.then?.(d=>{ if (!d) return; rcDb = d;
  d.collection("entries").onSnapshot(s=>{ rcEntries = s.docs.map(x=>({id:x.id, ...x.data()})).filter(x=>x.date && typeof x.amount==="number"); rcReady = true; rer(); }, ()=>{});
  d.collection("settings").doc("reconRules").onSnapshot?.(x=>{ const o = x?.data?.() || null; FIXED = Array.isArray(o?.fixed) ? o.fixed : []; rcRulesReady = !!o; rer(); }, ()=>{});
  d.collection("recon").onSnapshot(s=>{ rcAns = s.docs.map(x=>({id:x.id, ...x.data()})).filter(x=>x.unit); rer(); }, ()=>{});
});
window.reconResult = result;   // 測試／除錯用
})();
