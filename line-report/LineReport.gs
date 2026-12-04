// ===== LINE 群組紀錄 + 定期 AI 報告（2026-12-04 建）=====
// 把一個 LINE 群組裡的文字、照片、檔案（PDF、Excel…）每天記到試算表「訊息」分頁，照片和檔案存到雲端硬碟；
// 每天 LG_DAILY_HOUR 點左右把「上次報告到現在」的內容交給 Claude 整理成報告，寫進「報告」分頁並寄 Email 給你；
// 每週日 LG_WEEKLY_HOUR 點再把這一週的日報整理成週報。
//
// 這個程式要放在「自己的」Apps Script 專案（綁一份新的試算表），不要貼進財務總部那份：
// 它有自己的 doPost()，和財務總部的網頁程式放在一起會互相蓋掉。
// 設定步驟見同資料夾 README.md。
//
// 限制（LINE 的規定，不是程式的）：
//  - 機器人只看得到「加入群組之後」的訊息，拿不到以前的聊天紀錄。
//  - 群組成員會看到機器人在群組裡，請先告知大家會被記錄、整理。
//  - 有人「收回」訊息時，這裡也會把那則文字清掉、檔案丟進垃圾桶。

const LG_TZ = "Asia/Taipei";
const LG_DAILY_HOUR = 22;         // 每天幾點出日報（台北時間）
const LG_WEEKLY_HOUR = 21;        // 每週日幾點出週報
const LG_MODEL = "claude-opus-5-5";
const LG_EFFORT = "medium";       // low / medium / high：越高越仔細、越慢越貴
const LG_MAX_IMAGES = 15;         // 一份報告最多附幾張照片給 Claude 看（太多會超過大小上限）
const LG_MAX_PDFS = 3;            // 一份報告最多附幾個 PDF
const LG_MAX_ATTACH_MB = 20;      // 附件總大小上限
const LG_EMAIL = true;            // 報告寄到你的 Gmail
const LG_PUSH_TO_GROUP = false;   // 報告也貼回群組（會用掉 LINE 每月推播額度，群組按人數算）
const LG_FOLDER = "LINE 群組紀錄檔案";

const LG_MSG_HEAD = ["時間", "毫秒", "群組ID", "使用者ID", "名字", "類型", "文字", "檔名", "檔案連結", "檔案ID", "訊息ID"];
const LG_RPT_HEAD = ["種類", "從", "到", "訊息數", "報告", "建立時間"];

// ---------- 第一次設定：選 lgSetup → 執行 → 允許授權 ----------
function lgSetup(){
  const p = lgProps_();
  ["LINE_TOKEN", "ANTHROPIC_API_KEY"].forEach(k=>{ if (!p.getProperty(k)) throw new Error("請先到「專案設定 → 指令碼屬性」新增 " + k); });
  if (!p.getProperty("HOOK_KEY")) p.setProperty("HOOK_KEY", Utilities.getUuid().replace(/-/g, ""));
  lgSheet_("訊息", LG_MSG_HEAD); lgSheet_("報告", LG_RPT_HEAD);
  ScriptApp.getProjectTriggers().forEach(t=>{
    if (["lgDaily", "lgWeekly"].indexOf(t.getHandlerFunction()) >= 0) ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger("lgDaily").timeBased().everyDays(1).atHour(LG_DAILY_HOUR).inTimezone(LG_TZ).create();
  ScriptApp.newTrigger("lgWeekly").timeBased().onWeekDay(ScriptApp.WeekDay.SUNDAY).atHour(LG_WEEKLY_HOUR).inTimezone(LG_TZ).create();
  lgFolder_();
  Logger.log("完成。部署成網頁應用程式後，LINE 的 Webhook URL 填：<網頁應用程式網址>?k=" + p.getProperty("HOOK_KEY"));
}

// ---------- LINE Webhook ----------
// Apps Script 讀不到 HTTP 標頭，沒辦法驗 LINE 簽章，所以用網址上的 ?k= 密碼擋掉別人亂送。
function doPost(e){
  const p = lgProps_();
  if (!e || !e.parameter || !p.getProperty("HOOK_KEY") || e.parameter.k !== p.getProperty("HOOK_KEY"))
    return ContentService.createTextOutput("forbidden");
  const body = JSON.parse(e.postData.contents || "{}");
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    (body.events || []).forEach(ev=>{ try { lgHandle_(ev); } catch (err) { Logger.log("事件處理失敗：" + err + " " + JSON.stringify(ev)); } });
  } finally { lock.releaseLock(); }
  return ContentService.createTextOutput("ok");
}

function lgHandle_(ev){
  const src = ev.source || {};
  const gid = src.groupId || src.roomId;
  if (!gid) return;                               // 一對一聊天不記
  const target = lgProps_().getProperty("GROUP_ID");
  if (ev.type === "join"){ Logger.log("機器人加入群組：" + gid); if (!target) lgProps_().setProperty("GROUP_ID", gid); return; }
  if (target && gid !== target) return;           // 只記指定的那一個群組
  if (ev.type === "unsend") return lgUnsend_(ev.unsend.messageId);
  if (ev.type !== "message") return;

  const m = ev.message, t = new Date(ev.timestamp);
  const name = lgName_(gid, src.userId);
  let text = "", fname = "", url = "", fid = "";
  switch (m.type){
    case "text": text = m.text; break;
    case "sticker": text = "（貼圖）" + ((m.keywords || []).slice(0, 3).join("、")); break;
    case "location": text = "（位置）" + [m.title, m.address].filter(Boolean).join(" "); break;
    case "image": case "file": case "video": case "audio": {
      fname = m.fileName || (Utilities.formatDate(t, LG_TZ, "yyyyMMdd-HHmmss") + "-" + m.id + lgExt_(m.type));
      if (m.contentProvider && m.contentProvider.type === "external"){ url = m.contentProvider.originalContentUrl; break; }
      try {
        const blob = lgLine_("https://api-data.line.me/v2/bot/message/" + m.id + "/content").getBlob().setName(fname);
        const f = lgFolder_().createFile(blob); url = f.getUrl(); fid = f.getId();
      } catch (err) { text = "（檔案下載失敗：" + err + "）"; }
      break;
    }
    default: text = "（" + m.type + "）";
  }
  lgSheet_("訊息", LG_MSG_HEAD).appendRow([
    Utilities.formatDate(t, LG_TZ, "yyyy-MM-dd HH:mm:ss"), ev.timestamp, gid, src.userId || "", name,
    m.type, text, fname, url, fid, m.id
  ]);
}

function lgUnsend_(mid){
  const sh = lgSheet_("訊息", LG_MSG_HEAD), n = sh.getLastRow();
  if (n < 2) return;
  const ids = sh.getRange(2, 11, n - 1, 1).getValues();
  for (let i = ids.length - 1; i >= 0; i--){
    if (String(ids[i][0]) !== String(mid)) continue;
    const r = i + 2, fid = sh.getRange(r, 10).getValue();
    if (fid){ try { DriveApp.getFileById(fid).setTrashed(true); } catch (e) {} }
    sh.getRange(r, 7, 1, 4).setValues([["（已收回）", "", "", ""]]);
    return;
  }
}

// ---------- 日報 ----------
function lgDaily(){
  const p = lgProps_(), now = Date.now();
  const from = +(p.getProperty("LAST_DAILY_MS") || (now - 864e5));
  const made = lgReport_(from, now);
  p.setProperty("LAST_DAILY_MS", String(now));
  return made;
}

// 手動測試：整理最近 N 小時（不影響每天排程的起點）
function lgTestLast24h(){ return lgReport_(Date.now() - 864e5, Date.now()); }

function lgReport_(from, to){
  const rows = lgRows_(from, to);
  if (!rows.length){ Logger.log("這段時間沒有新訊息"); return null; }

  const content = [], counts = {img:0, pdf:0, bytes:0};
  let buf = "";
  const flush = ()=>{ if (buf){ content.push({type:"text", text:buf}); buf = ""; } };
  rows.forEach(r=>{
    const head = "[" + r.time.slice(5, 16) + "] " + r.name + "：";
    if (r.type === "image" && r.fid){
      const att = lgAttach_(r, counts);
      if (att){ buf += head + "（照片 " + r.fname + "，如下）\n"; flush(); content.push(att); return; }
      buf += head + "（照片 " + r.fname + "，未附上）\n"; return;
    }
    if (r.type === "file" && r.fid){
      const att = lgAttach_(r, counts);
      if (att){ buf += head + "（檔案 " + r.fname + "，如下）\n"; flush(); content.push(att); return; }
      const t = lgSheetText_(r);
      buf += head + "（檔案 " + r.fname + "）" + (t ? "\n" + t : "") + "\n"; return;
    }
    buf += head + (r.text || "（" + r.type + " " + r.fname + "）") + "\n";
  });
  flush();

  const period = Utilities.formatDate(new Date(from), LG_TZ, "MM/dd HH:mm") + " ～ " + Utilities.formatDate(new Date(to), LG_TZ, "MM/dd HH:mm");
  content.push({type:"text", text:"以上是 LINE 群組在 " + period + " 的對話（共 " + rows.length + " 則）。請依照指示整理成報告。"});

  const report = lgClaude_(LG_DAILY_PROMPT, content);
  lgSave_("日報", from, to, rows.length, report);
  return report;
}

const LG_DAILY_PROMPT = [
  "你負責把一個 LINE 群組一段時間內的對話整理成給群組管理者看的報告，用繁體中文。",
  "對話裡有文字、照片、PDF 和試算表內容。照片和表格裡的資訊（數字、品項、日期、金額、狀態）要讀出來整理進報告，不要只寫「有人傳了照片」。",
  "報告格式（純文字，適合 Email 閱讀，不要用 Markdown 表格）：",
  "一、今日重點：3～6 點，最重要的放最前面。",
  "二、決定事項：已經講定的事，標出是誰決定的。",
  "三、待辦與負責人：誰、要做什麼、期限（對話沒提就寫「未定」）。",
  "四、數字與表格整理：把照片／檔案／對話中的數據整理成清單，能加總或比較就做，並寫出算法。",
  "五、還沒解決的問題或需要追蹤的事。",
  "沒有內容的段落寫「無」。只根據對話內容，不要猜測或補充對話裡沒有的事實；看不清楚的照片就說看不清楚。"
].join("\n");

// ---------- 週報（用這週的日報整理，比較省） ----------
function lgWeekly(){
  const sh = lgSheet_("報告", LG_RPT_HEAD), n = sh.getLastRow();
  if (n < 2) return null;
  const since = Date.now() - 7 * 864e5;
  const daily = sh.getRange(2, 1, n - 1, 6).getValues()
    .filter(r=>r[0] === "日報" && new Date(r[5]).getTime() >= since);
  if (!daily.length){ Logger.log("這週沒有日報"); return null; }
  const d = v=>v instanceof Date ? Utilities.formatDate(v, LG_TZ, "MM/dd HH:mm") : v;
  const text = daily.map(r=>"===== " + d(r[1]) + " ～ " + d(r[2]) + "（" + r[3] + " 則）=====\n" + r[4]).join("\n\n");
  const report = lgClaude_(LG_WEEKLY_PROMPT, [{type:"text", text}]);
  lgSave_("週報", since, Date.now(), daily.reduce((s, r)=>s + (+r[3] || 0), 0), report);
  return report;
}

const LG_WEEKLY_PROMPT = [
  "下面是一個 LINE 群組這一週每天的日報。請整理成一份週報，用繁體中文、純文字。",
  "格式：一、本週總結（5 點內）；二、本週決定事項；三、待辦追蹤（已完成／未完成／逾期，依日報判斷）；",
  "四、數字趨勢（把各天的數字放在一起比較）；五、下週需要注意的事。",
  "只根據日報內容，不要補充沒有的事實。"
].join("\n");

// ---------- 讀訊息 ----------
function lgRows_(from, to){
  const sh = lgSheet_("訊息", LG_MSG_HEAD), n = sh.getLastRow();
  if (n < 2) return [];
  return sh.getRange(2, 1, n - 1, LG_MSG_HEAD.length).getValues()
    .filter(r=>+r[1] > from && +r[1] <= to)
    .map(r=>({time:Utilities.formatDate(new Date(+r[1]), LG_TZ, "yyyy-MM-dd HH:mm"), name:r[4] || "（未知）", type:r[5], text:String(r[6] || ""), fname:r[7], fid:r[9]}));
}

// 照片、PDF 轉成給 Claude 的附件；超過張數或大小就回 null（報告裡會寫「未附上」）
function lgAttach_(r, counts){
  let blob;
  try { blob = DriveApp.getFileById(r.fid).getBlob(); } catch (e) { return null; }
  const mime = blob.getContentType(), size = blob.getBytes().length;
  if (counts.bytes + size > LG_MAX_ATTACH_MB * 1024 * 1024) return null;
  const data = Utilities.base64Encode(blob.getBytes());
  if (/^image\/(jpeg|png|gif|webp)$/.test(mime)){
    if (counts.img >= LG_MAX_IMAGES || size > 3.5 * 1024 * 1024) return null;
    counts.img++; counts.bytes += size;
    return {type:"image", source:{type:"base64", media_type:mime, data}};
  }
  if (mime === "application/pdf"){
    if (counts.pdf >= LG_MAX_PDFS) return null;
    counts.pdf++; counts.bytes += size;
    return {type:"document", source:{type:"base64", media_type:"application/pdf", data}, title:r.fname};
  }
  return null;
}

// Excel / CSV：轉成文字表格（每個分頁最多 200 列）
function lgSheetText_(r){
  const f = String(r.fname).toLowerCase();
  try {
    if (/\.csv$/.test(f)) return DriveApp.getFileById(r.fid).getBlob().getDataAsString().split("\n").slice(0, 200).join("\n");
    if (!/\.xlsx?$/.test(f)) return "";
    // 需要在編輯器左側「服務」加入 Drive API（v3）
    const tmp = Drive.Files.copy({name:"tmp-" + r.fname, mimeType:MimeType.GOOGLE_SHEETS}, r.fid);
    try {
      return SpreadsheetApp.openById(tmp.id).getSheets().map(s=>{
        const v = s.getDataRange().getDisplayValues().slice(0, 200);
        return "【" + s.getName() + "】\n" + v.map(row=>row.join("\t")).join("\n");
      }).join("\n");
    } finally { DriveApp.getFileById(tmp.id).setTrashed(true); }
  } catch (e) { return "（無法讀取：" + e.message + "）"; }
}

// ---------- 存報告、寄出 ----------
function lgSave_(kind, from, to, count, report){
  const fmt = ms=>Utilities.formatDate(new Date(ms), LG_TZ, "yyyy-MM-dd HH:mm");
  lgSheet_("報告", LG_RPT_HEAD).appendRow([kind, fmt(from), fmt(to), count, report, fmt(Date.now())]);
  const subject = "LINE 群組" + kind + " " + Utilities.formatDate(new Date(to), LG_TZ, "MM/dd");
  if (LG_EMAIL){
    const me = Session.getEffectiveUser().getEmail();
    if (me) MailApp.sendEmail(me, subject, report + "\n\n— 試算表：" + SpreadsheetApp.getActive().getUrl());
  }
  const gid = lgProps_().getProperty("GROUP_ID");
  if (LG_PUSH_TO_GROUP && gid){
    lgLine_("https://api.line.me/v2/bot/message/push", {to:gid, messages:[{type:"text", text:(subject + "\n\n" + report).slice(0, 4900)}]});
  }
}

// ---------- Claude API ----------
// Apps Script 沒有官方 SDK，用 UrlFetchApp 直接呼叫。
// 開了「拒答時自動改用其他模型」（server-side fallback），避免偶爾被安全檢查擋下就整份報告出不來。
function lgClaude_(system, content){
  const key = lgProps_().getProperty("ANTHROPIC_API_KEY");
  const res = UrlFetchApp.fetch("https://api.anthropic.com/v1/messages", {
    method: "post", contentType: "application/json", muteHttpExceptions: true,
    headers: {"x-api-key": key, "anthropic-version": "2026-10-21", "anthropic-beta": "server-side-fallback-2026-07-01"},
    payload: JSON.stringify({
      model: LG_MODEL, max_tokens: 8000,
      output_config: {effort: LG_EFFORT},
      fallbacks: "default",
      system, messages: [{role: "user", content}]
    })
  });
  const code = res.getResponseCode(), raw = res.getContentText();
  if (code !== 200) throw new Error("Claude API 錯誤 " + code + "：" + raw.slice(0, 800));
  const j = JSON.parse(raw);
  if (j.stop_reason === "refusal") throw new Error("Claude 拒絕整理這段內容：" + JSON.stringify(j.stop_details || {}));
  const text = (j.content || []).filter(b=>b.type === "text").map(b=>b.text).join("\n").trim();
  if (j.stop_reason === "max_tokens") return text + "\n\n（報告太長被截斷，可把 max_tokens 調大）";
  return text;
}

// ---------- 小工具 ----------
function lgProps_(){ return PropertiesService.getScriptProperties(); }

function lgLine_(url, body){
  const opt = {muteHttpExceptions: true, headers: {Authorization: "Bearer " + lgProps_().getProperty("LINE_TOKEN")}};
  if (body){ opt.method = "post"; opt.contentType = "application/json"; opt.payload = JSON.stringify(body); }
  const res = UrlFetchApp.fetch(url, opt);
  if (res.getResponseCode() >= 300) throw new Error("LINE API " + res.getResponseCode() + "：" + res.getContentText().slice(0, 300));
  return res;
}

function lgName_(gid, uid){
  if (!uid) return "";
  const cache = CacheService.getScriptCache(), k = "nm_" + uid, hit = cache.get(k);
  if (hit) return hit;
  try {
    const name = JSON.parse(lgLine_("https://api.line.me/v2/bot/group/" + gid + "/member/" + uid).getContentText()).displayName || "";
    cache.put(k, name, 21600);
    return name;
  } catch (e) { return ""; }
}

function lgSheet_(name, head){
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(name);
  if (!sh){ sh = ss.insertSheet(name); sh.appendRow(head); sh.setFrozenRows(1); }
  return sh;
}

function lgFolder_(){
  const p = lgProps_(), id = p.getProperty("FOLDER_ID");
  if (id){ try { const f = DriveApp.getFolderById(id); if (!f.isTrashed()) return f; } catch (e) {} }
  const f = DriveApp.createFolder(LG_FOLDER);
  p.setProperty("FOLDER_ID", f.getId());
  return f;
}

function lgExt_(type){ return {image:".jpg", video:".mp4", audio:".m4a"}[type] || ""; }
