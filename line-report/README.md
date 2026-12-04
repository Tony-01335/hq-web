# LINE 群組紀錄 + 每日／每週 AI 報告

LINE 群組裡的文字、照片、檔案 → 自動記到 Google 試算表、存到雲端硬碟 → 每天晚上用 Claude 整理成報告，寄到你的 Gmail（也可以貼回群組）。

```
LINE 群組 ──(Webhook)──> Apps Script ──> 試算表「訊息」＋ 雲端硬碟資料夾
                                   └─ 每天 22:00 ──> Claude ──> 試算表「報告」＋ Email
                                   └─ 每週日 21:00 ─> 週報
```

## 先知道的限制
- 機器人只看得到**加入群組之後**的訊息，拿不到舊紀錄。
- 群組成員看得到機器人，請先跟大家說會被記錄和整理。
- 有人收回訊息，紀錄裡的那則也會清掉。
- 每天的報告會呼叫一次 Claude API（照片越多費用越高；照片最多附 15 張，可在程式最上面調整）。

## 設定步驟（約 20 分鐘）

### 1. 建立 LINE 官方帳號（機器人）
1. 到 LINE Official Account Manager 建立一個官方帳號（免費方案即可）。
2. 「設定 → Messaging API」→ 啟用 Messaging API。
3. 「設定 → 帳號設定」→ **允許加入群組或多人聊天室**。
4. 「回應設定」→ 關掉自動回應訊息，打開 Webhook。
5. 到 LINE Developers Console 找到這個 channel → 「Messaging API」分頁 → 發行 **Channel access token（long-lived）**，複製起來。

### 2. 建立試算表與 Apps Script
1. 新建一份 Google 試算表，例如「LINE 群組紀錄」。
2. 「擴充功能 → Apps Script」，把 `LineReport.gs` 全部貼進去。
3. 左邊齒輪「專案設定 → 指令碼屬性」新增：
   - `LINE_TOKEN`：第 1 步的 Channel access token
   - `ANTHROPIC_API_KEY`：Claude API 金鑰（在 Claude Console 建立）
   - `GROUP_ID`（可不填：機器人第一次被邀進群組時會自動記下那個群組）
4. （要讀 Excel 才需要）左邊「服務 ＋」→ 加入 **Drive API**。
5. 上方選 `lgSetup` → 執行 → 允許授權。執行紀錄會印出 `?k=...` 那串。

### 3. 部署成 Webhook
1. 右上「部署 → 新增部署 → 類型：網頁應用程式」，執行身分「我」，存取權「任何人」。
2. 複製網址，後面加上第 2 步印出的 `?k=...`，例如
   `https://script.google.com/macros/s/xxxx/exec?k=abcd1234`
3. 回 LINE Developers Console → Messaging API → Webhook URL 貼上 → Use webhook 打開。
   （按 Verify 有時會顯示錯誤，這是 Apps Script 轉址造成的，訊息照樣收得到。）

### 4. 邀請機器人進群組
把官方帳號加入那個 LINE 群組。在群組隨便傳一句話，看試算表「訊息」分頁有沒有出現。

### 5. 試跑報告
Apps Script 選 `lgTestLast24h` → 執行，就會馬上整理最近 24 小時並寄信。

## 可以調整的地方（程式最上面）
| 設定 | 預設 | 說明 |
|---|---|---|
| `LG_DAILY_HOUR` | 22 | 每天幾點出日報 |
| `LG_WEEKLY_HOUR` | 21 | 週日幾點出週報 |
| `LG_EFFORT` | medium | Claude 想多仔細：low／medium／high |
| `LG_MAX_IMAGES` | 15 | 每份報告最多看幾張照片 |
| `LG_PUSH_TO_GROUP` | false | 報告也貼回群組（會用掉 LINE 推播額度） |
| `LG_DAILY_PROMPT` | — | 報告要整理哪些段落，可以照你的需求改 |

改了觸發時間要再執行一次 `lgSetup`。改了程式要「部署 → 管理部署 → 編輯 → 新版本」才會生效。
