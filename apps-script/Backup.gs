// ===== 每週自動備份試算表（2026-12-04 建）=====
// 每週日台北清晨 04:00 左右自動跑 bkWeekly()，把整份「財務總部報價」複製一份到雲端硬碟資料夾「財務總部備份」，
// 檔名像「財務總部備份 2026-12-06 0402」。只留最近 BK_KEEP 份，更舊的移到雲端硬碟的「垃圾桶」（30 天內還能救回）。
// 複本不會自己跑任何排程：Google 複製檔案時不會複製觸發條件；另外下面也檢查「只有正本才備份」。
// 第一次使用：在 Apps Script 編輯器上方選 bkSetup → 按「執行」→ 允許授權（會多要雲端硬碟權限）。之後就不用管。
//
// 要還原：到雲端硬碟「財務總部備份」資料夾，打開想要的那一份，把需要的分頁內容複製貼回正本。
// （不要直接改用複本當正本：網頁和自動存淨值都綁在正本上。）

const BK_SOURCE_ID = SpreadsheetApp.getActive().getId();   // 公開 repo 不放試算表 ID（12/11）；線上版以部署資料夾為準  // 正本（財務總部報價）
const BK_FOLDER = "財務總部備份";   // 雲端硬碟裡的資料夾名稱（我的雲端硬碟最上層）
const BK_KEEP = 8;                 // 保留幾份（每週一份 → 約兩個月）
const BK_DAY = ScriptApp.WeekDay.SUNDAY;   // 星期幾跑
const BK_HOUR = 4;                 // 幾點跑（台北時間），Google 會在這個小時內執行
const BK_TZ = "Asia/Taipei";

// 設定每週自動備份（重按也只會留一個），並馬上備份第一份
function bkSetup(){
  ScriptApp.getProjectTriggers().forEach(t=>{ if (t.getHandlerFunction()==="bkWeekly") ScriptApp.deleteTrigger(t); });
  ScriptApp.newTrigger("bkWeekly").timeBased().onWeekDay(BK_DAY).atHour(BK_HOUR).inTimezone(BK_TZ).create();
  return bkWeekly();
}

function bkWeekly(){
  const ss = SpreadsheetApp.getActive();
  if (ss.getId() !== BK_SOURCE_ID){ Logger.log("這是複本，不備份"); return {skipped:"not source"}; }
  const now = new Date();
  const folder = bkFolder_();
  const name = BK_FOLDER + " " + Utilities.formatDate(now, BK_TZ, "yyyy-MM-dd HHmm");
  SpreadsheetApp.flush();
  const copy = DriveApp.getFileById(BK_SOURCE_ID).makeCopy(name, folder);

  // 只留最近 BK_KEEP 份（只看這個資料夾裡、檔名以「財務總部備份 」開頭的試算表）
  const files = [], it = folder.getFilesByType(MimeType.GOOGLE_SHEETS);
  while (it.hasNext()){ const f = it.next(); if (f.getName().indexOf(BK_FOLDER + " ")===0) files.push(f); }
  files.sort((a,b)=>b.getDateCreated() - a.getDateCreated());
  const trashed = [];
  files.slice(BK_KEEP).forEach(f=>{ trashed.push(f.getName()); f.setTrashed(true); });

  const o = {lastRun:now.toISOString(), name, fileId:copy.getId(), url:copy.getUrl(), folderUrl:folder.getUrl(),
             kept:Math.min(files.length, BK_KEEP), trashed};
  bkStatus_(ss, o);
  Logger.log("已備份：" + name + "｜" + copy.getUrl() + (trashed.length ? "｜移到垃圾桶：" + trashed.join("、") : ""));
  return o;
}

// 找備份資料夾（記住 id，改名或搬位置也找得到；找不到就在我的雲端硬碟最上層建一個）
function bkFolder_(){
  const props = PropertiesService.getScriptProperties(), id = props.getProperty("bkFolderId");
  if (id){ try { const f = DriveApp.getFolderById(id); if (!f.isTrashed()) return f; } catch(e){} }
  const it = DriveApp.getRootFolder().getFoldersByName(BK_FOLDER);
  const f = it.hasNext() ? it.next() : DriveApp.getRootFolder().createFolder(BK_FOLDER);
  props.setProperty("bkFolderId", f.getId());
  return f;
}

// 執行紀錄放 db_settings 的 autoBackup（Claude 可以用試算表確認有沒有跑）
function bkStatus_(ss, o){
  const sh = ss.getSheetByName("db_settings"); if (!sh) return;
  const n = sh.getLastRow(), ids = n>1 ? sh.getRange(2,1,n-1,1).getValues().map(r=>String(r[0])) : [];
  const i = ids.indexOf("autoBackup"), at = i>=0 ? i+2 : n+1;
  sh.getRange(at,1).setNumberFormat("@");
  sh.getRange(at,1,1,3).setValues([["autoBackup", JSON.stringify(o), o.lastRun]]);
}
