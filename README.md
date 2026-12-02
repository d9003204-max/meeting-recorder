# 會議記錄（會議錄音轉寫 PWA）

獨立的會議錄音轉寫 App（PWA），純靜態網頁，可直接用 GitHub Pages 發布。

- 網址：`https://d9003204-max.github.io/meeting-recorder/`。用 iPhone Safari 開啟後，按「分享 → 加入主畫面」。
- 版本：v1.1.0（發行日期 2026-12-02）。版本號寫在 `app.js` 的 `APP_VERSION` / `APP_RELEASED`，Service Worker 快取名稱寫在 `sw.js` 的 `CACHE`。

## 功能
- 錄音：單聲道、低位元率（16／24／32 kbps，約 7–14 MB／小時），可暫停、加標記、螢幕保持開啟；App 被關掉時，每 15 秒自動存的草稿可以救回。
- 轉文字：可以邊錄邊出字（系統語音辨識），也可以錄完用裝置上的 Whisper 辨識（音訊不上傳）。會先略過靜音段，並過濾 Whisper 常見的幻覺字串。
- 免費模式（不需 API 金鑰，預設）：
  - 翻譯在手機上進行：英文用 opus-mt-en-zh，其他語言用 NLLB-200；瀏覽器有內建翻譯（Chrome）時優先使用。譯文再用 OpenCC 轉成台灣用語。
  - 重點摘要採「擷取式」：從逐字稿直接摘錄原句（TextRank＋關鍵詞，並參考錄音時的標記），決議、待辦、待確認問題用規則辨識。不改寫，所以不會編造內容。
- Claude 模式（選填，要填金鑰）：逐段一對一翻成台灣繁體中文，並歸納整理重點。沒翻到的段落會標成「未翻譯」，不會自動補字。
- 重點摘要：重點結論、決議、待辦（負責人／期限）、待確認問題、關鍵詞。每一項都附原文時間點，點一下就跳到錄音對照；找不到出處的項目會顯示警示。
- 依日期或地點排序、分組，可全文搜尋。
- 匯出：TXT、Word、Markdown、SRT、列印／PDF、錄音檔、複製全文；可備份與還原。

## 檔案
- `index.html`：頁面與樣式
- `app.js`：主程式（錄音、IndexedDB、Claude 呼叫、匯出）
- `whisper-worker.js`：裝置上語音辨識（Web Worker）
- `translate-worker.js`：免金鑰的手機上翻譯（Web Worker）
- `local-summary.js`：免金鑰的擷取式重點摘要
- `sw.js`、`manifest.webmanifest`、`icons/`：PWA 設定
