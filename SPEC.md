# Shinkansen — 規格文件（SPEC）

> 一款專注於隱私的網頁、文件與字幕翻譯瀏覽器擴充功能。

- 文件版本：v2.0
- 建立日期：2026-04-08
- 最後更新：2026-11-17（v2.7.0）
- 目標平台：Chrome / Firefox / Safari（macOS）/ Safari（iOS・iPadOS），四平台共用同一份 source（Manifest V3）
- 目前 Extension 版本：2.9.4

---

## 0. 文件維護政策

**每次修改 Extension 的行為、UI、設定結構、或檔案組織，都必須同步更新本文件。**

- 本文件定位為「使用者與整合者面向的功能規格」：功能行為、預設值、使用者可調設定、限制與上限。演算法細節、偵測規則、序列化協定、cache key 組裝、內部訊息協定、防護機制等**實作藍圖**維護於本機的 `SPEC-PRIVATE.md`（不入 repo），本文件對應章節僅留行為描述。
- Extension 版本號規則：三段式格式（`1.0.0` → `1.0.1`）。v1.0.0 以前的歷史版本使用兩段式。
- Extension 版本號統一由 `manifest.json` 的 `version` 欄位控管；Popup 顯示版本透過 `chrome.runtime.getManifest().version` 動態讀取，不得寫死。
- 本 SPEC 文件的版本號與 Extension 版本號獨立管理；SPEC 有結構性變動時 +0.1。

---

## 1. 專案目標

Shinkansen 是一款瀏覽器擴充功能（Chrome / Firefox / Safari），將外語網頁、文件與影片字幕翻譯成使用者選定的目標語言（八種，預設依瀏覽器語言推導，見 §3.9），協助使用者流暢閱讀外語內容。名稱「新幹線」象徵快速、平穩、流暢的閱讀體驗。

授權：Elastic License 2.0 (ELv2)。允許查看、學習、修改與個人使用；禁止將本軟體（含改寫版本）作為託管或受管理的服務提供給第三方。完整條款見專案根目錄 `LICENSE`。

---

## 2. 功能範圍

### 2.1 已實作（v2.9.4 為止）

詳細版本歷史見 [`CHANGELOG.md`](CHANGELOG.md)。

| 功能區塊 | 狀態 | 簡述 |
|---------|------|------|
| 網頁翻譯 | ✅ | Option+S / Option+A（Gemini）/ Option+D（Google Translate）三組快速鍵；單語覆蓋 / 雙語對照雙模式；漸進分批注入；還原原文；含頁面內嵌的框架（iframe，§4.1） |
| 雙語對照模式 | ✅ | 譯文以 wrapper 形式附在原段落後；4 種視覺標記；顯示模式同時決定字幕雙語與否 |
| YouTube 字幕翻譯 | ✅ | 自動偵測字幕即時翻譯；自動以影片原始語言的字幕為翻譯來源（依自動字幕、原音音軌、影片標題判斷，避開 YouTube 自動翻譯與配音語言的字幕）；影片原音已是目標語言（例如中文影片、目標繁中）卻沒有明確標示為目標語言的字幕時（只有簡中、只標「中文」分不出繁簡，或只剩配音語言的字幕）不翻譯，並關掉字幕；影片沒有任何字幕時不會去打開字幕按鈕；ASR（自動字幕）AI 分句（AI 漏掉一段沒分句時，前一句譯文不會拉長蓋過那一段；過長的句子拆成多段顯示時不漏字、時間不重疊），送翻前拿掉 `[Music]` / `［笑聲］` / `♪` 等聲音敘述（髒話消音 `[ __ ]` 保留；人工字幕不動），譯文字幕統一比語音提前 1 秒出現；時間視窗批次；雙語 overlay；字幕大小與顏色跟隨原生設定；行動版 `m.youtube.com` 支援；`/watch` 與 `/live/<id>`（直播 / 直播存檔分享連結）路徑皆支援 |
| X（Twitter）影片字幕翻譯 | ✅ | X 自動產生字幕（auto-generated）的影片，開聲音播放時自動翻譯（時間軸上自動靜音播放不翻）；只翻播放位置往後約三分鐘的字幕，隨播放逐段補上，暫停 / 靜音 / 滑走即停；失敗的段落稍後自動重試（最多三次）；AI 分句後以譯文字幕軌顯示，外觀同 X 原生字幕；X 的 CC 鈕兼當譯文字幕開關；雙語跟隨顯示模式；引擎 / 模型沿用 YouTube 字幕設定；沒有字幕軌的影片不支援 |
| Google Drive 影片字幕翻譯 | ✅ | Google Drive 影片播放頁的字幕翻譯；雙語跟隨顯示模式；工具列圖示選單有開關 |
| SPA 支援 | ✅ | 站內導航自動偵測；動態載入內容補翻；譯文防覆蓋保護；續翻模式 |
| 段落偵測 | ✅ | 結構化 DOM walker；技術性排除（code / 表單 / 站底 footer）；尊重頁面宣告的 `translate="no"` / `notranslate` 與 icon 字型；數學公式整顆保留不翻；內容品味判斷交給 system prompt |
| 佔位符序列化 | ✅ | 行內元素（連結 / 粗斜體等）與媒體在譯文中完整保留 |
| 並行翻譯 | ✅ | 併發批次池（`maxConcurrentBatches`）；429 退避重試 |
| 自動術語擷取 | ✅ | 預翻前擷取全文專有名詞對照表；長度三級策略；術語快取 |
| 固定術語表 | ✅ | 全域 + 網域兩層（網域可加路徑前綴限定範圍，路徑規則覆蓋整站；設定頁清單對含路徑的網域標「（路徑範圍）」）；設定頁編輯；優先覆蓋 LLM 自動術語 |
| 翻譯快取 | ✅ | `chrome.storage.local`；SHA-1 key；v1.8.45 起一般版本變更不清快取，少數版本帶一次性清理（§9.3） |
| 設定頁 | ✅ | 8 Tab：一般設定 / YouTube 字幕 / Gemini / 自訂模型 / 術語表 / 禁用詞清單 / 用量紀錄 / Debug；匯入匯出；跨裝置設定（§16.2） |
| Popup 面板 | ✅ | 翻譯 / 還原；顯示模式與目標語言切換；編輯譯文；簡繁自動互轉、術語表一致化、自動翻譯與字幕翻譯開關；快取 / 費用統計；翻譯文件入口；詳見 §13 |
| 編輯譯文 | ✅ | 翻譯完成後可直接在頁面上修改譯文；搜尋取代（個別 / 全部，取代時修正中英空格）；逐步復原；入口在工具列圖示選單（§13.1） |
| Toast 提示 | ✅ | 進度條 + 計時器；可調透明度與位置；`toastAutoHide` 自動關閉選項 |
| 懸浮按鈕 | ✅ | 頁面邊緣可拖移「新」icon；短按翻譯、長按選引擎或功能選單；可調透明度與大小；全平台預設開 |
| 懸停翻譯 | ✅ | 按住修飾鍵、游標停在段落上只翻該段；修飾鍵與雙語 / 單語可選，預設關閉；詳見 §10.2.5 |
| 用量紀錄 | ✅ | IndexedDB + 折線圖 + CSV 匯出；可選擇合併多台裝置（§16.1）；日期/模型/網域/文字搜尋篩選 |
| Debug 工具 | ✅ | Log buffer 1000 筆 + 持久化 100 筆（跨 SW 重啟）；設定頁 Debug 分頁瀏覽 |
| Google Docs 支援 | ✅ | 偵測編輯頁自動導向 `/mobilebasic` 閱讀版再翻譯 |
| 自動語言偵測 | ✅ | 跳過已是目標語言的頁面；target-aware（各 target 跳對應源語言） |
| 翻譯目標語言 | ✅ | 8 語：zh-TW / zh-CN / en / ja / ko / es / fr / de；詳見 §3.9 |
| 自訂模型 | ✅ | OpenAI 相容端點（Chat Completions / Responses 兩種 API 格式、自訂 request headers）；可綁到任一組翻譯預設；詳見 §3.8 |
| 自動翻譯網站 | ✅ | 網域白名單（支援萬用字元）；`autoTranslate` 總開關 |
| 簡繁本地互轉 | ✅ | 簡繁段落走本地 OpenCC 字典轉換，免費零 API；`autoConvertZh` 自動模式 |
| 送到 Instapaper | ✅ | 把已翻譯整頁存進 Instapaper（含 AI 摘要）；popup 按鈕 + Alt+I 快速鍵 |
| 文件翻譯（PDF / EPUB / Word / TXT / Markdown / HTML / 字幕檔） | ✅ | 上傳整份翻譯；PDF 保留版面輸出譯文 PDF；EPUB 全書術語表 / 章節選翻 / 預覽編輯 / 雙語譯本；Word（.docx）譯文寫回原檔格式與版面全保留、可輸出雙語對照；TXT / Markdown / HTML 沿用章節管線，譯文輸出格式 = 輸入格式；字幕檔（SRT / WebVTT / ASS）每則字幕為翻譯單位、時間軸原樣保留、可輸出雙語字幕；詳見 §17 |
| iOS／iPadOS Safari | ✅ | 已上架 App Store（app ID 6776958298「Shinkansen Web Translator」）；多指輕點觸發（預設四指，可改三指）；popup／options 觸控調整；文件翻譯（§17）在 iPhone、iPad 與 iOS 版裝在 Mac 上都提供；iPhone 需橫向使用（直向時頁面顯示「請將手機轉為橫向」提示，閱讀器開檔自動縮到欄寬，編輯頁改整頁捲動讓 Safari 收起網址列） |

### 2.3 明確不做

不按修飾鍵的純滑鼠懸停即彈出譯文（按住修飾鍵的懸停翻譯已支援，見 §10.2.5）、原文樣式客製、輸入框翻譯、劃詞翻譯、DeepL / Yandex 等第三方付費翻譯服務、影片字幕（YouTube / Google Drive / X 除外，已支援）、延遲載入、手動切換淺色 / 深色主題（介面固定跟著系統外觀，不提供切換開關）。

> 備註：v1.4.0 起已加入 Google Translate 非官方免費端點（Opt+D，不需 API Key），同時保留 Gemini（Opt+S）。Google 官方 Cloud Translation v2 API（付費）不在支援範圍內。

---

## 3. 翻譯服務：Google Gemini

### 3.1 API 端點

```
POST https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent
```

API key 一律走 `x-goog-api-key` request header，不放 URL query string（避免金鑰漏進 proxy／網路設備／錯誤訊息等會記 URL 的地方）。streaming 走 `:streamGenerateContent?alt=sse`、金鑰測試走 `GET models/{model}`，同樣以 header 帶 key。

### 3.2 開放使用者微調的參數

- `model`：模型名稱（預設 `gemini-3.1-flash-lite`，與主要預設 slot 2 一致；可改為其他 Gemini 模型或自行輸入模型 ID）
- `serviceTier`：推論層級（DEFAULT / FLEX / STANDARD / PRIORITY），設定頁存大寫短形式，API 送出時轉小寫，DEFAULT 時不送此欄位。顯示的費用依層級換算：FLEX 為內建單價的 50%、PRIORITY 為 1.8 倍（PRIORITY 請求被伺服器降級為 Standard 處理時照 Standard 計），DEFAULT / STANDARD 不變
- `temperature`：創造性，範圍 0–2，預設 1.0（Gemini 3 官方建議值）
- `topP` / `topK`：保留欄位（預設 0.95 / 40），僅對仍接受取樣參數的舊模型送出；設定頁已無輸入欄，使用者不可編輯
- **取樣參數模型 gating**：官方已淘汰取樣參數的新模型（Gemini 3.6 Flash／3.5 Flash-Lite 起）一律不送 `temperature`／`topP`／`topK`；Gemini 3 世代維持只送 `temperature`。設定欄位保留，對淘汰取樣參數的模型不生效：設定頁各 Temperature 欄位（網頁翻譯／術語表／字幕／文件翻譯）依實際套用的模型判斷，全部不支援時停用並註明，部分不支援時註明只對哪些模型生效；這些模型的翻譯快取也不因 temperature 設定值而分開
- `maxOutputTokens`：最大輸出長度，預設 8192
- `systemInstruction`：系統提示詞（見 3.3）
- `safetySettings`：安全過濾等級（預設 BLOCK_NONE 四大類別全開）

> **Thinking 功能**：不開放使用者設定，由模型版本自動決定最低合法的 `thinkingLevel`（Pro 系列與 3.7 以上世代送 `low`，其餘送 `minimal`；`minimal` 不保證零思考 token）。思考 token 計入 output 計費，也會吃掉 `maxOutputTokens` 額度。

### 3.3 預設 System Prompt

> **適用 target**：本節描述 zh-TW target 的預設 prompt（`DEFAULT_SYSTEM_PROMPT`）。其他 target 走 `UNIVERSAL_SYSTEM_PROMPT` + `{targetLanguage}` 注入，詳見 §3.9。

完整預設 prompt 定義在 `lib/storage.js` 的 `DEFAULT_SYSTEM_PROMPT`。採 XML tag 結構，分四大區塊：

- **`<role_definition>`**：定位為「精通英美流行文化與台灣在地文學的首席翻譯專家」，追求出版級台灣當代語感
- **`<critical_rules>`**：禁止輸出思考過程、忠實保留不雅詞彙（不做道德審查）、專有名詞預設保留英文原文（西方人名、公司與品牌、作品原名、縮寫），三種例外須翻譯：地理位置用台灣標準譯名；以羅馬拼音書寫的華人 / 日本人 / 韓國人姓名與中日韓機構、地名還原為漢字（無法確定時保留原文）；在台灣家喻戶曉的獎項、國際組織、歷史事件、節慶、歷史人物與政治人物用通行譯名（演藝、體育、商業界當代人物仍保留原文）
- **`<linguistic_guidelines>`**：台灣道地語感（拒絕翻譯腔）、禁用非台灣慣用譯法（指向 §3.7 禁用詞清單）、台灣通行譯名、特殊詞彙首次出現加註原文
- **`<formatting_and_typography>`**：全形標點、破折號改寫、中英夾雜半形空格、數字格式（敘述性的小整數用中文數字；100 以上，以及百分比、金額、小數、帶度量單位的數值、日期與時刻、比分一律用阿拉伯數字）、年份格式

使用者可在設定頁編輯 prompt；術語表與禁用詞清單由系統動態注入 prompt 末端。每個 prompt 欄位（網頁翻譯、術語擷取、字幕、自訂模型、文件翻譯）旁有「預設」或「已自訂」標示：標「預設」的會自動跟著新版預設更新（設定裡存著舊版預設原文的也算預設，欄位直接顯示目前的預設內容）；標「已自訂」的維持使用者的版本，不會被更新覆蓋。批次構建與段序號標記協定等內部機制見 SPEC-PRIVATE §32。

### 3.4 分段請求協定

多段文字以內部分隔符串接後一次送出，回應拆分對齊。分批走「字元預算 + 段數上限」雙門檻 greedy 打包：`maxCharsPerBatch`（預設 7000）與 `maxUnitsPerBatch`（預設 40）皆可在設定頁調整，任一觸發即封口；超大段落獨佔一批，不切段落本身。回傳段數不符時有兩層自動救回（段序號標記二次對齊 → 逐段單獨重呼叫）。段數相符但模型把段落順序排錯時，依段序號標記排回原順序；段數相符但其中幾段是空的，只補翻那幾段（補翻失敗時該段顯示原文，其餘段落照常）。協定與對齊演算法細節見 SPEC-PRIVATE §32。

### 3.5 429 與重試處理

client 端不做預防性節流，配額由 API 端 429 回應把關：

- **429 處理**：照伺服器指定的時間等待後重試（`Retry-After` header，或 Gemini 回應內的建議等待時間；上限 30 秒）；伺服器沒指定時依序等 3 / 8 / 15 秒。同一個模型的其他請求一起暫停到同一個時間點，解除時各自錯開送出。單一請求花在等待限流解除的時間合計超過 60 秒即放棄並回報錯誤
- Gemini 每日配額用完不重試，直接回報
- 重試上限 `maxRetries`（預設 3，options「效能調校」可調）
- 併發由 `maxConcurrentBatches` 自然限制 burst

### 3.6 術語表一致化

翻譯長文前先擷取全文專有名詞對照表，注入所有翻譯批次，確保譯名跨段落一致。預設停用（`glossary.enabled`），可在設定頁或 Popup 開啟。

**策略依文章長度分三級**：

- ≤ `skipThreshold`（預設 1）批 → 完全跳過，不建術語表
- 批數 ≤ `blockingThreshold`（預設 10）→ fire-and-forget（首批不等術語表）
- 超過 → 阻塞等待術語表回來再開始翻譯

**其他使用者可見行為**：

- 術語對照「譯名（原文）」全頁只在第一次出現時保留完整對照，後續只留譯名
- 上限 `glossary.maxTerms`（預設 200）條；逾時 `glossary.timeoutMs`（預設 60 秒），失敗或逾時自動 fallback 成不帶術語表的一般翻譯
- 術語表獨立模型（預設 `gemini-3.1-flash-lite`，抽取任務用輕量模型省時省錢）與獨立 temperature（預設 1.0）
- 術語表快取於 `chrome.storage.local`，popup「清除快取」一併清除

### 3.7 禁用詞清單

針對 AI 模型容易漏網的非台灣慣用譯法、或使用者不希望出現在譯文中的詞彙，建立可編輯的禁用清單，以 prompt 注入方式要求模型遵守（content 端不做事後 regex replace）。

- **替換詞可留空**：填了替換詞 → 要求模型改用指定詞；留空 → 只要求不可使用該詞，由模型自行改寫
- **預設清單**：26 條（`DEFAULT_FORBIDDEN_TERMS`），涵蓋視頻/軟件/數據/網絡/質量/用戶等常見對映；僅 target = zh-TW 時套用，其他 target 預設空清單
- **設定 UI**：獨立「禁用詞清單」分頁，三欄表格（禁用詞 / 替換詞 / 備註）＋新增/還原預設/刪除；匯入匯出支援
- 模型漏網案例會記入 Debug log（純記錄、不修改譯文）；清單變更後快取自動分區失效

### 3.8 自訂 OpenAI-compatible Provider

除 Gemini 與 Google Translate 外，使用者可設定**一組** OpenAI-compatible 端點，接 OpenRouter / Ollama 本機 / Together / Groq / Fireworks / OpenAI 等。`translatePresets` 任一 slot 的 `engine` 設成 `'openai-compat'` 即可由對應快速鍵啟動。

- **設定欄位**：`baseUrl`（預設 OpenRouter）、`model`（預設 `openai/gpt-5.4-mini`；留空 = 不送 model 欄位，配合 Ollama / llama.cpp 單模型 server）、獨立 `systemPrompt`、`temperature`（留空 = 不送，配合只接受自家預設的 reasoning model）、計價（`inputPerMTok` / `outputPerMTok`，USD / 1M tokens，填 0 = 不顯示費用）
- **Cache 命中折扣** `cachedDiscount`（0–1，預設 0.90）：空白時依 baseUrl 自動推導各家折扣（OpenAI / Anthropic 命中部分付 10%、DeepSeek 2%、xAI 20%、其他端點 50%）；填 0 才是「沒有折扣」
- **API 格式** `apiFormat`（`chat` 預設 / `responses`）：決定請求的路徑與格式。`chat` = Chat Completions，送往 `<baseUrl>/chat/completions`，幾乎所有相容端點都支援；`responses` = Responses API，送往 `<baseUrl>/responses`，給只開放這種格式的端點或模型使用。翻譯、術語表抽取與設定頁「測試」按鈕都依這個設定；Base URL 若貼了完整端點（結尾已是 `/chat/completions` 或 `/responses`），路徑仍以這個設定為準。選 `responses` 時：請求一律帶 `store: false`（不讓供應商保存請求內容）、思考強度改以 `reasoning.effort` 送出、輸出上限的欄位名是 `max_output_tokens`（要調整時填在 `extraBodyJson`）；不走串流、不使用伺服器端對話狀態。端點或模型回 400 表示不接受自動帶上的 `reasoning` 或 `temperature` 時，會拿掉該參數自動重試一次
- **Thinking 控制** `thinkingLevel`（auto / off / low / medium / high，預設 off）：自動翻譯成各家 provider 的對應參數；`extraBodyJson` 供進階使用者透傳自訂欄位。Base URL 為 Anthropic（`api.anthropic.com`）時只有 `off` 有作用（送出關閉思考），low / medium / high 不送任何思考參數＝模型預設思考；模型不允許關閉思考而回 400 時，拿掉思考參數自動重試一次
- **直連 Anthropic**：Base URL 為 `api.anthropic.com` 時，翻譯、術語表抽取與設定頁「測試」按鈕的請求自動帶 `anthropic-dangerous-direct-browser-access: true`（Anthropic 要求瀏覽器端直連的請求帶這個 header，否則回 CORS 錯誤）；自訂 request headers 填了同名 header 時以使用者的為準
- **自訂 request headers**（選填，JSON 物件）：給「除了 API Key 還要求額外 header」的端點使用（session id、`api-key`、gateway 路由標記等），翻譯、術語表抽取與設定頁「測試」按鈕的每個請求都會帶上。自行填了 `Authorization` 時取代 API Key 產生的那一個；`Content-Type` / `Content-Length` 不可覆寫。格式有誤時：「測試」按鈕直接回報且不送出請求，正式翻譯則略過有問題的項目並在 Debug 分頁記一條 warn。值可能含憑證，保存方式比照 API Key（見 §8.2 機密）
- **強化段序號標記** `useStrongSegMarker`（預設開）：防本機量化模型把段落標記誤譯進譯文；商用 LLM 使用者可關閉省 token
- **API 逾時** `fetchTimeoutSec`（預設 90 秒，範圍 5–600）：本機 LLM 冷啟動可調高
- **API Key**：存 `chrome.storage.local`，不跨裝置同步、不在匯出範圍
- 固定術語表與禁用詞清單自動共用（改一處兩引擎同步生效）；術語表抽取也支援此引擎（不需 Gemini Key）
- 與 Gemini 引擎共用同一套引擎層（`lib/llm-common.js`）：API 逾時與 429 / 5xx 退避重試、輸出截斷不採信、段數對齊與序號標記二次對齊、逐段 fallback、輸出語言驗證、術語表 JSON 剝殼皆為單一實作，兩引擎對同一種回應行為一致（僅錯誤 code 的文案依引擎區分）

### 3.9 翻譯目標語言（Target Language）

支援八個目標語言：zh-TW（台灣繁中）/ zh-CN（中國簡中）/ en / ja / ko / es / fr / de。

**設定**：`settings.targetLanguage`，工具列圖示選單（popup）的「翻譯成」選單切換，改了立刻生效。

**預設值推導**（沒在選單選過語言時，依 `navigator.language`；翻譯、譯文的 `lang` 標記、簡繁自動互轉、字幕與提示訊息都用同一個結果）：

| navigator.language | 推導 target |
|---|---|
| `zh-TW` / `zh-Hant` / `zh-HK` / `zh-MO` 系 | `zh-TW` |
| 其他 `zh-*` | `zh-CN` |
| `ja*` / `ko*` / `es*` / `fr*` / `de*` | 對應語言 |
| 其他 | `en` |

**Prompt 機制**：zh-TW 走完整台灣用語預設 prompt（`DEFAULT_*_PROMPT` 系列）；其他 target 走 `UNIVERSAL_*_PROMPT` + `{targetLanguage}` 注入（翻譯 / 文件 / 術語表 / 字幕 / ASR 五套 prompt 各有對應 universal 版）。使用者客製過的 prompt 不受 target 切換影響；未客製者切換 target 立即生效。

**來源語言偵測 target-aware**：已是目標語言的段落自動跳過（zh-TW 跳繁中、zh-CN 跳簡中、en 跳英文）；es / fr / de 等拉丁字母 target 文字級無法區分，一律送 LLM 判斷。簡繁特徵字集由 OpenCC 字典完備生成。偵測演算法細節見 SPEC-PRIVATE §32。

**影片字幕「已是目標語言」跳過**：YouTube、Google Drive 與 X 的字幕語言命中 target 對應集合時不啟動翻譯（target=zh-TW 時簡中字幕也跳——繁中使用者可直讀，不花 API；僅字幕路徑，整頁翻譯的簡中段落照翻或走本地轉換）。Google Drive 的字幕語言取自字幕網址，網址沒有標明時由字幕文字判斷。

**禁用詞清單依 target 預設**：未客製時 zh-TW 吃 26 條預設清單、其他 target 空清單；使用者編輯過則完全尊重 saved 值。

**Cache key 區隔**：不同 target 的譯文快取自動分區（§9.1）。

### 3.10 UI Localization（i18n）

擴充功能 UI 字串支援 8 語（與翻譯目標語種對齊）。UI 語言由獨立的 `settings.uiLanguage` 偏好控制，**跟翻譯目標解耦**——可以「英文介面 + 翻譯目標繁中」等任意組合。

- `uiLanguage = 'auto'`（預設）：依 `navigator.language` 推導；或強制鎖任一語言
- 自製 dict（`lib/i18n.js`，約 1,000 條 entry × 8 語，zh-TW 為 source of truth）而非 `chrome.i18n`（後者綁瀏覽器 locale 無法獨立切換）；缺 key 三層 fallback 保證不顯示空字串
- `_locales/` 8 語 `messages.json`（`extName` / `extDescription`）：manifest 的 `name` / `description` 以 `__MSG_*__` 引用，瀏覽器擴充功能管理頁、Safari 設定頁與商店 listing 短描述隨系統 / 瀏覽器語言顯示；`default_locale: zh_TW` 為 fallback。`extDescription` 每語 ≤ 112 字元（各平台取最嚴：Apple 驗 112、Chrome 為 132）
- popup / options / content toast / 文件翻譯頁全面走 dict；regression 由 `test/regression/i18n-*.spec.js` 8 檔覆蓋

### 3.11 送到 Instapaper（下游 reader 整合）

把目前（已就地翻譯）的整頁送進使用者自己的 Instapaper 帳號。選用功能，**預設關**。

- **引擎**：Instapaper Full API（OAuth 1.0a + xAuth）——走 Full API 是為了把抽好的乾淨譯文正文直接送出，存進去的是譯文版文章（Simple API 只吃網址會讓 Instapaper 重抓未翻譯的原文）
- **連結**：options 頁填 Instapaper email + 密碼一次換取 OAuth token；token 存 `storage.local`（不跨裝置同步、不在匯出範圍）；已連結的帳號 email 存 `storage.sync`（`instapaperUsername`，供設定頁顯示連結狀態）；密碼用完即丟
- **正文擷取**：vendored Readability 抽正文，標題取譯文標題；細節見 SPEC-PRIVATE §32
- **文章摘要**（`instapaperSummaryEnabled`，預設開）：送出時一併生成翻譯目標語言的文章摘要上傳（固定走 Gemini Flash Lite，與主翻譯引擎無關）；沒 Gemini key / 摘要失敗則靜默略過、書籤照常送
- **兩條觸發路徑**：popup「送到 Instapaper」按鈕（啟用且已連結才顯示）；快速鍵 Alt+I
- **host_permissions**：`https://www.instapaper.com/*`；consumer 金鑰不入 repo

### 3.12 簡繁本地互轉（OpenCC 字典，免費）

target 為中文變體時，偵測為**相反變體**的段落不送 LLM，改走本地 OpenCC 字典轉換——免費、即時、不需 API Key、離線可用。

**方向對映**：

| target | 轉換內容 |
|---|---|
| `zh-TW` | 簡體 → 台灣繁體含慣用詞（軟件→軟體、視頻→影片），「台」不轉成「臺」、「了解」不轉成「瞭解」、「克制」不轉成「剋制」，中文語境的半形括號轉全形、彎引號轉「」 |
| `zh-CN` | 台灣繁體 → 簡體（先還原慣用詞再簡化） |
| 其他 | 不分流，全走 LLM |

- **「台」不轉成「臺」、「了解」不轉成「瞭解」、「克制」不轉成「剋制」（僅簡 → 繁）**：字典轉換後統一用台灣慣用的「台」（台灣、台北、平台、舞台）、「了解」與「克制」；「颱風」「櫃檯」是不同字照常轉換，「瞭望」「明瞭」「一目瞭然」與「剋星」「相剋」「剋扣」維持不動
- **括號與引號轉台灣慣用標點（僅簡 → 繁）**：中文語境的成對半形 `( )` 轉成全形（）、彎引號 `“ ”` 轉成「」，並去掉新符號內外緊貼的半形空白（`蘋果 (Apple) 公司` → `蘋果（Apple）公司`、`被稱為 “AI 教父” 的` → `被稱為「AI 教父」的`）。中文語境 = 內容含中文字，或開符號前最近的非空白字元是中文字；引號另外接受閉符號後緊接中文字（`“Hello”是問候語`）。英文 / 程式語境（`f(x)`、`GPT-4 (OpenAI)`、英文句裡的 `“hello”`）與不成對的符號維持原樣。繁 → 簡方向不處理標點
- 混合頁兩路並存：可轉段落走本地轉換、其餘照走 LLM；轉換結果不寫翻譯快取、不記用量（零 API）
- **一律原地取代，不跟雙語對照設定**：本地轉換的段落不論整頁 `displayMode` 或懸停翻譯的 `hoverTranslateMode` 設成什麼，都直接取代原文、不產生譯文 wrapper（字形與用詞調整後原文沒有對照價值）。顯示模式設雙語對照的混合頁上，轉換段原地取代、其餘語言的段落照雙語對照顯示。走 Google Translate 引擎時不經本地轉換，照顯示模式設定
- **日文 / 韓文不做簡繁轉換**：頁面宣告為日文或韓文、或整頁以假名 / 諺文為主時，自動模式不改動任何文字；含假名 / 諺文的段落一律不走本地轉換（手動翻譯時照常送 LLM）。日文漢字與簡體字、繁體字大量同形，只看字形會把日文當成中文變體改字
- **自動模式**（`settings.autoConvertZh`，預設開）：頁面載入 / SPA 導航自動轉換（只跑本地轉換、絕不打 API）；popup toggle「簡繁自動互轉（免費）」只在 target 為中文變體時顯示，切換即時生效（取消時僅還原本地轉換結果，LLM 翻譯成果不受影響）
- toast 文案與 LLM 翻譯完全分開：進行中「簡繁本地轉換中⋯（不使用 AI 翻譯）」、完成「簡繁本地轉換完成」+「只做字典簡繁轉換，未觸發 AI 翻譯 · 免費」、SPA 新內容「簡繁本地轉換新內容⋯」/「已本地轉換 N 段新內容（未使用 AI）」；混合頁完整翻譯時標示其中 N 段是字典轉換未經 AI。完成通知預設不顯示（`hideZhConvertToast: true`，設定頁可關閉此隱藏），進行中 toast 仍顯示
- 轉換後按翻譯：自動轉換是背景行為，不算「已翻譯」狀態——工具列 icon 不亮紅點；頁面只被本地轉換過（`translatedBy = 'opencc-local'`）且還有任何未翻段落時，按翻譯（快速鍵 / 工具列圖示選單按鈕 / 懸浮按鈕）第一下就直接翻譯剩餘內容、已轉換段不還原，工具列圖示選單的按鈕也顯示「翻譯本頁」；再按一次才整頁還原（含轉換段）。整頁完全沒有其他可翻內容（純簡體頁）才維持 toggle 還原
- **詞語交界修正（僅簡 → 繁）**：字典逐字取最長詞組時，左詞組尾字吃掉右詞組頭字會轉錯（`更复杂` → 更復雜、`百年历史` → 百年曆史、`这只是` → 這隻是）。內建約 1K 條常見交界修正詞組，優先於 OpenCC 字典命中（`更复杂` → 更複雜、`百年历史` → 百年歷史、`这只是` → 這只是）
- **實作**：`lib/zh-convert.js` + `lib/vendor/opencc/`（字典 10 檔，連同轉換核心約 1.1MB，lazy load）+ `lib/zh-convert-fix.txt`（交界修正詞組，約 21KB）；分流判定與 SPA 邊角處理見 SPEC-PRIVATE §32

---

## 4. 翻譯顯示規格

### 4.1 顯示模式

兩種模式並存，由 `displayMode` 設定切換（popup 即時切換）：

- **`single`（預設，單語覆蓋）**：原文段落的文字節點替換成譯文，元素本身保留不動（字體 / 大小 / 顏色 / 排版全部沿用原文）
- **`dual`（雙語對照）**：原文保留，譯文以 `<shinkansen-translation>` wrapper 附在原段落之後（列表 / 表格等特殊元素內嵌避免破版）。原段落內容完全不動

例外：簡繁本地轉換的段落一律原地取代，不受 `displayMode` 影響（§3.12）。

已知限制（`dual`）：段落只是某個區塊的一部分直接文字、區塊內另有其他段落時（例如多段留言的第一段），該段仍以譯文原地取代。整個區塊就是一段混合文字（文字夾 emoji 圖、粗體、換行）時照常雙語對照。

**內嵌框架（iframe）**：整頁翻譯與還原會一併作用在頁面內的 iframe（嵌入圖表、內嵌閱讀器等），包含由網頁程式產生內容的 iframe（`srcdoc`、`blob:`、`about:blank`）。寬不足 200px 或高不足 100px、或隱藏中的 iframe 不啟用，之後變大或顯示出來會自動啟用；頁面已翻譯時接著翻譯。嵌入式影片播放器與整份可編輯的文字編輯器 iframe 不翻。以圖片或 canvas 繪製內容的閱讀器不支援。所有觸發入口（瀏覽器層快速鍵、自訂快速鍵、工具列圖示選單、懸浮按鈕、多指手勢）都同時作用在頂層與 iframe；工具列圖示的紅點在任一 frame 顯示譯文時亮著，全部還原後才熄；沒有文字的 iframe 靜默略過，不另跳提示；延續翻譯（sticky）是整個分頁的狀態，iframe 自己重新載入不會清掉；工具列圖示選單顯示的狀態以頂層為準。細節見 SPEC-PRIVATE §32.bf。

**視覺標記**（`translationMarkStyle`，dual 模式譯文標記）：

- `tint`（預設）—— 淡黃底色
- `bar` —— 左邊細條
- `dashed` —— 波浪底線
- `none` —— 無標記

另支援暗色主題自動配色與自訂強調色（`dualAccentColor`：預設色 token 或自訂 hex，三種標記共用同色）。

**字幕跟隨顯示模式**：YouTube、Google Drive 與 X 影片字幕的雙語與否由 `displayMode === 'dual'` 決定（單一資料源，無獨立設定），播放中切換即時生效。字幕雙語走獨立 overlay 呈現，與整頁 dual 的 wrapper 機制無關。

**Google Drive 關閉字幕翻譯**：字幕翻譯啟動時會關掉播放器原生字幕、改顯示譯文；從工具列圖示選單或設定關閉字幕翻譯時，譯文收起並請播放器把原生字幕重新載入（字幕翻譯還沒啟動過則不動播放器）。

**YouTube 原生全螢幕與子母畫面**（Safari）：iPhone／iPad 的原生全螢幕與 Safari（iOS／iPadOS／macOS）的子母畫面只顯示影片本身，疊在網頁上的譯文帶不進去；這兩種情況下譯文改由影片的字幕軌顯示（雙語時原文在上、譯文在下），外觀跟隨系統字幕設定。此時 YouTube 自己的字幕軌會被收起避免兩組字幕重疊，回到網頁內播放或關閉字幕翻譯後交還 YouTube。Chrome／Firefox 的子母畫面不顯示譯文。

**YouTube 字幕大小**（`ytSubtitle.captionScale`，%，預設 100 = 跟隨原生）：全平台統一旋鈕，涵蓋 overlay、視窗內原生字幕、原生字幕軌（iPhone／iPad 原生全螢幕與 Safari 子母畫面）三條渲染路徑。設定位於 popup，僅 YouTube 影片頁顯示，即時生效。

**YouTube 字幕顏色**：overlay 文字與背景顏色跟隨使用者在 YouTube 播放器「字幕樣式」設定的字型／背景顏色（含透明度），不硬編。

**YouTube 廣告期間不顯示譯文字幕**：廣告播放時字幕 overlay 清空，廣告結束後自動恢復。

**YouTube 翻譯失敗時退回原文字幕**：自動產生字幕與雙語模式下，原文字幕平常由譯文字幕取代。目前播放段落的翻譯整段失敗（例如 API Key 失效、配額用完、離線），或送出超過 8 秒仍沒有任何譯文時，改顯示 YouTube 原本的字幕；之後譯文到了再換回譯文字幕。

**字幕翻譯的失敗處理**（YouTube、X、Google Drive 共用）：一批字幕送出後 120 秒仍沒有結果，視為該批失敗，稍後重試。YouTube 一個時間段的第一批若遇到重送也不會成功的錯誤（尚未填 API Key、API Key 無效或沒有權限、今日配額用完、自訂模型沒填網址），同一時間段的其餘批次不再送出

**Gemini 第一批遲遲沒有回應**（網頁翻譯與 YouTube 字幕）：第一批以逐段顯示的方式送出，其餘批次同時送出。第一批送出後 8 秒仍沒有任何一段譯文（會先思考再輸出的模型為 20 秒），或開始顯示後 20 秒沒有新進度，中斷該請求並改以一般方式重送這一批

**播放器選單開著時不動 CC**：字幕翻譯啟動或重載字幕時需要程式化切換播放器的 CC 按鈕，若此時播放器的齒輪設定選單／右鍵選單，或影片下方的「儲存」「⋯」等選單正開著，會先等使用者關掉選單再切換（每 0.5 秒檢查一次，最多等 60 秒後照常進行），避免使用者正在選畫質、播放速度或播放清單時選單被關掉。細節見 SPEC-PRIVATE §32.ag。

**模式切換時機**：已翻譯狀態下切換顯示模式會顯示提示 toast，要求按快速鍵重新翻譯以套用；當前頁面不動（避免半翻半改）。

**SPA 防護**：譯文被站點 framework 覆蓋 / 拔除時自動偵測並修復（Content Guard），不重複呼叫 LLM。頁面只是更新自己的圖片（載入後補寬高、換延遲載入的圖、插入載入中佔位）不算覆蓋，不會重建圖片。注入規則、防護判準、與姊妹擴充 JRead 的互讓機制等細節見 SPEC-PRIVATE §32。

### 4.2 替換策略

single 模式譯文**一律注入回原 element**（不做 sibling overlay——下游 reader / scraper 擷取才乾淨）。行內元素（連結 / 粗斜體 / 行內 code 等）與媒體（圖片 / 影片 / SVG）以佔位符序列化協定在譯文中完整保留；含媒體的段落走「保留媒體 + 替換文字」路徑；圖片夾在文字中間時（文字 → 圖 → 文字）留在原本的位置，不會被集中到段落前後；不含文字、只包著媒體或字型圖示的行內外框連同外框原樣保留，圖示尺寸與位置不變。行內 SVG 內的無障礙文字（`<title>` / `<desc>`）不送翻、不改寫。段落內的表單控制項（勾選框等）、`<style>`、只有符號的連結（腳註回跳「↩」、滑鼠移上去才顯示的標題錨點「¶」）與只給螢幕報讀器讀的隱藏文字整顆原樣保留、不送翻，勾選框仍可勾、隱藏的字不會變成看得見的字；有實質文字的報讀器文字照常翻譯。首字母被元素切開的首字放大段落（`<span>T</span>hey…`，首字外層再包粗體等外框也一樣）整個單字送翻，譯文第一個字沿用首字樣式，不殘留原文字母。序列化 / 反序列化協定與注入演算法見 SPEC-PRIVATE §32。

### 4.3 還原機制

再次按快速鍵（或 popup「顯示原文」）呼叫 `restorePage()` 完整還原原文——單語覆蓋、雙語 wrapper、framework-managed 三種注入痕跡一次清乾淨，含被站點 framework 暫時拆下 / 複製的節點（殭屍 marker 防護，v2.0.85）。內部三軌還原與保底機制見 SPEC-PRIVATE §32。

**頁面層級 `<html lang>` 對齊**：single mode 翻譯成功後 `<html lang>` 設為 target 語言（給下游 scraper 與 a11y 工具看），還原時寫回原值。dual mode 不動。

### 4.4 視覺樣式

原文元素的 font-family、font-size、color、layout 完全不動。不加邊框、背景、左邊線等任何裝飾。

---

## 5. 段落偵測規則

翻譯範圍由「技術性排除 + system prompt 內容判斷」決定，content script 不做內容性 selector 排除（該不該翻的品味判斷交給 LLM）。

- **納入**：常見文字 block 元素（段落 / 標題 / 列表 / 引用 / 表格格 / 圖說等）與偵測為段落的 inline 結構
- **技術性排除**：script / style / 程式碼區塊（含語法高亮 `<pre>`）/ 表單控制項 / 站底 footer（無文章祖先時）/ ARIA search 等；`<nav>` 不硬排除（交給 prompt）
- **頁面作者宣告的不翻譯訊號**：HTML 標準 `translate="no"` 屬性與 `notranslate` class（Google Translate 慣例）整顆跳過，`translate="yes"` 可在其中重新開放；段落內 inline 的同類元素（人名、代號）原樣保留不送翻譯。掛在 `<html>` / `<body>` 或涵蓋頁面大半文字的 app root 上的文件級宣告不採信（那是 SPA 避開 Google Translate 改 DOM 的 workaround，不代表內容不可翻）
- **數學公式**：MathML `<math>`、MathJax（`<mjx-container>` 與 MathJax 2 輸出）、KaTeX（`.katex`）的公式節點視為不可翻的整塊——段落內的行內公式原封不動保留在譯文中（語序可隨譯文調整），只有公式、沒有其他文字的區塊（論文的公式表格格子、獨佔一行的區塊公式）不送翻譯。經這兩個排版器輸出的化學式同樣適用
- **icon 字型 ligature**：以文字當 icon 名的元素（computed font-family 為 icon / symbol 類字型、內容為單一識別字 token，如 Material Icons 的 `star`）不翻譯也不送翻譯，避免 icon 變成中文字
- **可見性**：隱藏元素與 a11y visually-hidden 元素不收；純圖示按鈕（唯一文字是 visually-hidden 標籤）整顆不收，圖示與按鈕尺寸維持原樣
- 特定站點結構補抓 selector、mixed-content fragment 切分、BUTTON 長文放行等細節見 SPEC-PRIVATE §32

---

## 6. 專案檔案結構

```
shinkansen/
├── manifest.json
├── content-ns.js             # 命名空間、共用狀態 STATE、常數、工具函式
├── content-toast.js          # Toast 提示系統（Shadow DOM 隔離）
├── content-detect.js         # 段落偵測（語言偵測、容器排除、collectParagraphs）
├── content-serialize.js      # 佔位符序列化/反序列化
├── content-inject.js         # DOM 注入
├── content-spa.js            # SPA 導航偵測 + Content Guard + MutationObserver
├── content-youtube-main.js   # YouTube XHR 攔截（MAIN world，document_start）
├── content-youtube.js        # YouTube 字幕翻譯（isolated world）
├── content-fw-detect-main.js # main world framework 偵測 bridge（MAIN world）
├── content-drive.js          # Google Drive 影片 ASR 字幕翻譯（top frame 浮層 overlay）
├── content-drive-iframe.js   # Drive ASR 字幕 URL 偵測（iframe）
├── content-x.js              # X（Twitter）影片 ASR 字幕翻譯（原生 text track 顯示）
├── content-touch.js          # iOS 多指 tap 手勢（三指 / 四指；IS_IOS_BUILD gate，桌面 build 為 no-op）
├── content.js                # 主協調層（translatePage、Debug API、初始化）
├── content-shortcuts.js      # 自訂快速鍵 keydown capture 比對 → 全 frame 廣播（§10.1）
├── content-hover.js          # 懸停翻譯：修飾鍵 + 游標停留只翻該段（§10.2.5）
├── content-floating-icon.js  # 懸浮按鈕
├── content.css
├── background.js             # Service Worker（ES module）
├── LICENSE                   # ELv2
├── THIRD-PARTY-NOTICES.md    # 第三方授權聲明
├── lib/
│   ├── gemini.js             # Gemini API 呼叫、分批、重試
│   ├── openai-compat.js      # 自訂 OpenAI-compatible adapter（§3.8）
│   ├── openai-compat-thinking.js # 自訂模型 thinking 控制 mapping
│   ├── llm-common.js         # 兩條 LLM adapter 共用的引擎層（fetch 重試 / 對齊與逐段 fallback / JSON 剝殼）
│   ├── translate-pipeline.js # background 三條翻譯 handler 共用 pipeline（術語表 → cache key → 快取 → API → 寫快取 → 計費 → 落地）
│   ├── billing.js            # 用量計費公式單一資料源（raw / 實付 / cache 折扣比例）
│   ├── google-translate.js   # Google Translate 非官方 API 封裝（免 API Key）
│   ├── system-instruction.js # 跨 provider 共用的翻譯 batch 構建 helper
│   ├── bg-error.js           # 背景端錯誤 error code 協定
│   ├── cache.js              # 翻譯快取（LRU + debounced flush）
│   ├── storage.js            # 設定讀寫、預設值
│   ├── constants.js          # 批次翻譯數值常數（content-ns.js 內為鏡像值）
│   ├── domain-utils.js       # 自動翻譯網站名單的網域正規化 + 比對（content script 共載）
│   ├── shortcut-utils.js     # 自訂快速鍵 helper（content script 共載）
│   ├── command-tab.js        # manifest 快速鍵挑目標分頁（多視窗時用有鍵盤焦點的那個，§10）
│   ├── stream-reuse.js       # streaming 批次 partial-reuse 規劃
│   ├── logger.js             # 結構化 Log 系統
│   ├── usage-db.js           # 用量追蹤（IndexedDB）
│   ├── usage-sync.js         # 跨裝置用量（上傳到使用者自架的伺服器並讀回合併結果；也負責存取伺服器上的設定）
│   ├── model-pricing.js      # Gemini 模型計價表
│   ├── font-loader.js        # 譯文 PDF 的 SC / JP / KR 字型「用到才下載」+ SHA-256 驗證（§17.8）
│   ├── exchange-rate.js      # USD ↔ TWD 匯率抓取 + 快取
│   ├── format.js             # 共用格式化函式
│   ├── format-currency.js    # 金額格式化 + fallback 匯率常數
│   ├── forbidden-terms.js    # 禁用詞 Debug 偵測層
│   ├── readability.js        # vendored @mozilla/readability（Apache-2.0；授權正本 readability.LICENSE）
│   ├── instapaper.js         # Instapaper Full API 封裝（§3.11）
│   ├── instapaper-keys.js    # Instapaper consumer 憑證（gitignore 不入 repo）
│   ├── i18n.js               # Extension UI 字串 i18n 字典（8 語，§3.10；popup / options / translate-doc 載入）
│   ├── i18n-content.js       # content script 專用子集（GENERATED，tools/build/generate-i18n-content.mjs 從 i18n.js 產出，只含 content 用到的 key）
│   ├── compat.js             # Safari／Firefox 相容性 shim
│   ├── platform.js           # runtime 平台偵測（觸控裝置 / 手機尺寸）
│   ├── download.js           # 擴充功能頁存檔單一入口（iOS 觸控裝置走分享面板）
│   ├── distribution.js       # 編譯期注入的 MAS build flag（ES module 版）
│   ├── distribution-cs.js    # 同上的 content script 版（與 distribution.js 同步）
│   ├── edit-link-repair.js   # contenteditable 連結邊界補位（編輯模式共用）
│   ├── edit-find-replace.js  # 編輯譯文的搜尋取代（網頁編輯模式 / 文件翻譯編輯頁 / EPUB 預覽共用）
│   ├── theme.css             # 工具列圖示選單 / 設定頁 / 文件翻譯頁共用的色票（淺色 + 深色），跟著系統外觀切換
│   ├── native-controls.css   # iOS 版工具列圖示選單 / 設定頁 / 文件翻譯頁的核取方塊、單選鈕、滑桿淺色樣式
│   ├── update-check.js       # 版本更新檢查
│   ├── release-highlights.js # 近期重大更新 key 清單（單一資料源）
│   ├── welcome-notice.js     # 自動更新後「歡迎升級」提示寫入邏輯
│   ├── zh-convert.js         # 簡繁本地互轉（§3.12）
│   ├── zh-convert-fix.txt    # 簡 → 繁詞語交界修正詞組（tools/build/generate-zh-convert-fix.mjs 產生）
│   └── vendor/               # 第三方程式庫（pdfjs／pdf-lib + fontkit／chart.min.js／fflate／Noto Sans TC 字型／opencc 簡繁字典）
├── translate-doc/            # 文件翻譯：PDF + EPUB + Word + TXT / MD / HTML + 字幕檔（§17，web_accessible_resources）
│   ├── index.html / index.js / index.css
│   ├── settings.html / settings.js
│   ├── block-types.js        # block type 共用常數
│   ├── layout-analyzer.js    # PDF 版面分析
│   ├── pdf-engine.js         # PDF.js wrapper（解析 pipeline）
│   ├── pdf-oplist.js         # PDF.js operator list 輕量判斷
│   ├── pdf-renderer.js       # 譯文 PDF 下載（pdf-lib，§17.8）
│   ├── epub-engine.js        # EPUB 解析（§17.10）
│   ├── epub-scan.js          # 譯後一致性掃描（§17.10）
│   ├── epub-writer.js        # 譯本 EPUB 重建（§17.10）
│   ├── epub-session-db.js    # 書籍式文件翻譯工作階段存檔（IndexedDB）
│   ├── doc-kinds.js          # 文件種類單一表（副檔名 / MIME / 偵測 / 標籤由此導出）
│   ├── doc-file-engine.js    # TXT / Markdown / HTML 解析與譯文檔重建 + 術語表 CSV 解析（§17.11）
│   ├── block-output.js       # block 譯文輸出優先鏈（editedHtml → 佔位符反序列化 → 純文字）單一資料源
│   ├── docx-engine.js        # Word（.docx）解析與譯本 docx 重建（§17.13）
│   ├── subtitle-engine.js    # 字幕檔（SRT / WebVTT / ASS）解析、行內標記佔位符對映與譯文檔重建（§17.12）
│   ├── dev-verify.js         # dev 驗證 harness hook（production 不載入）
│   ├── reader.js             # 線上閱讀器（雙頁並排，§17.6）
│   └── translate.js          # 文件翻譯 pipeline 協調
├── popup/
│   ├── popup.html / popup.js / popup.css
├── options/
│   ├── options.html / options.js / options.css
│   ├── import-sanitize.js    # 設定匯入驗證（§8.3 `sanitizeImport()`）
├── _locales/                 # 8 語 extName / extDescription（manifest __MSG__ 引用 + 商店 listing）
└── icons/
```

（部分次要檔案從略；以 repo 現況為準。content script 除上列 `content-*.js` 外，manifest 另共載 `lib/` 的 `distribution-cs.js` / `i18n-content.js` / `shortcut-utils.js` / `format-currency.js` / `domain-utils.js` / `edit-link-repair.js` / `edit-find-replace.js` / `readability.js`，完整載入順序以 `manifest.json` 為準。）

---

## 7. 資料流程

1. 使用者按 Option+S 或 Popup「翻譯本頁」
2. 段落偵測收集翻譯單位（`content-detect.js`）
3. 段落 dedup；target 為中文變體時相反變體段分流走本地 OpenCC 轉換（§3.12）
4. 依字元預算 + 段數上限打包成批次
5. 術語表前置流程（依文章長度決定策略）
6. 併發送出批次到 background（依 engine 走 Gemini / Google Translate / 自訂 Provider）
7. background 查快取 → 未命中呼叫對應 provider API
8. 每批回來立即注入 DOM，Toast 更新進度
9. 全部完成後顯示成功 Toast（含 token 數、費用、快取命中率）

**同頁多份 Shinkansen**：同一個分頁若同時載入多份 Shinkansen（例如商店版與開發版並存），只有版本最高的一份會翻譯（整頁與 YouTube 字幕），其餘靜默讓位，避免重複計費與字幕互相覆寫。舊版沒有此機制，不會讓位，須先停用或更新。

---

## 8. 設定資料結構

### 8.1 `chrome.storage.sync`（跨裝置同步，100KB 上限）

以下為 `lib/storage.js` 的 `DEFAULT_SETTINGS` 完整結構（含預設值）：

```json
{
  "apiKey": "",
  "targetLanguage": "（依 navigator.language 推導，§3.9）",
  "uiLanguage": "auto",
  "geminiConfig": {
    "model": "gemini-3.1-flash-lite",
    "serviceTier": "DEFAULT",
    "temperature": 1.0,
    "topP": 0.95,
    "topK": 40,
    "maxOutputTokens": 8192,
    "systemInstruction": "（見 §3.3 DEFAULT_SYSTEM_PROMPT）"
  },
  "pricing": { "inputPerMTok": 0.25, "outputPerMTok": 1.50, "cachedDiscount": 0.90 },
  "glossary": {
    "enabled": false,
    "prompt": "（見 DEFAULT_GLOSSARY_PROMPT）",
    "temperature": 1.0,
    "skipThreshold": 1,
    "blockingThreshold": 10,
    "timeoutMs": 60000,
    "maxTerms": 200,
    "model": "gemini-3.1-flash-lite"
  },
  "domainRules": { "whitelist": [] },
  "autoTranslate": false,
  "autoConvertZh": true,
  "debugLog": false,
  "translateDoc": {
    "systemPrompt": "（見 DEFAULT_DOC_SYSTEM_PROMPT）",
    "batchSize": 50,
    "applyGlossary": false,
    "temperature": 1.0,
    "applyFixedGlossary": true,
    "subtitleStripPeriod": true
  },
  "ytSubtitle": {
    "autoTranslate": true,
    "temperature": 1,
    "systemPrompt": "（見 DEFAULT_SUBTITLE_SYSTEM_PROMPT）",
    "windowSizeS": 30,
    "lookaheadS": 10,
    "debugToast": false,
    "onTheFly": false,
    "engine": "gemini",
    "model": "",
    "pricing": null,
    "applyFixedGlossary": false,
    "applyForbiddenTerms": false,
    "asrMode": "progressive",
    "preferOriginalTrack": true,
    "captionScale": 100
  },
  "maxRetries": 3,
  "maxConcurrentBatches": 30,
  "maxUnitsPerBatch": 40,
  "maxCharsPerBatch": 7000,
  "maxTranslateUnits": 1000,
  "partialMode": { "enabled": false, "maxUnits": 25 },
  "toastOpacity": 0.7,
  "toastAutoHide": true,
  "showProgressToast": true,
  "hideZhConvertToast": true,
  "displayMode": "single",
  "displayCurrency": "TWD",
  "translationMarkStyle": "tint",
  "dualAccentColor": "auto",
  "translatePresets": [
    { "slot": 1, "engine": "gemini", "model": "gemini-helium", "label": "Helium" },
    { "slot": 2, "engine": "gemini", "model": "gemini-3.1-flash-lite", "label": "Flash Lite" },
    { "slot": 3, "engine": "google", "model": null, "label": "Google MT" }
  ],
  "customShortcuts": { "2": null, "1": null, "3": null },
  "instapaperEnabled": false,
  "instapaperSummaryEnabled": true,
  "forbiddenTerms": "（見 §3.7 / DEFAULT_FORBIDDEN_TERMS，26 條預設；實際存 chrome.storage.local，見 §8.2）",
  "disableUpdateNotice": false,
  "popupButtonSlot": 2,
  "floatingIcon": null,
  "floatingIconOpacity": 0.7,
  "floatingIconSize": 24,
  "floatingIconPos": { "edge": "right", "offsetY": 1 },
  "fourFingerGesture": true,
  "touchGestureFingers": 4,
  "hoverTranslateModifier": "off",
  "hoverTranslateMode": "dual",
  "iosPromoDismissed": false,
  "autoTranslateSlot": 2,
  "modelPricingOverrides": {},
  "customProvider": {
    "baseUrl": "https://openrouter.ai/api/v1",
    "model": "openai/gpt-5.4-mini",
    "systemPrompt": "（見 lib/storage.js DEFAULT_SYSTEM_PROMPT）",
    "temperature": 0.7,
    "inputPerMTok": 0.75,
    "outputPerMTok": 4.5,
    "cachedDiscount": 0.90,
    "thinkingLevel": "off",
    "extraBodyJson": "",
    "useStrongSegMarker": true,
    "fetchTimeoutSec": 90,
    "apiFormat": "chat"
  }
}
```

註：`customProvider.apiKey` **不存** sync，存 `chrome.storage.local`（key `customProviderApiKey`），與主 Gemini `apiKey` 設計一致；自訂 request headers 同樣只存 local（key `customProviderHeaders`，JSON 字串）。`customProvider.temperature` 可為 `null`（options 欄位留空）＝ 請求不送 `temperature`，見 §3.8。`ytSubtitle.bilingualMode` 已於 v2.0.85 移除——字幕雙語跟隨 `displayMode === 'dual'`（§4.1），舊版寫入的殘留 key 讀取時忽略、匯入時 sanitize 丟棄。

- **API Key** 存 `chrome.storage.local`（key `apiKey`），不跨裝置同步。舊版（≤v0.61）存在 sync 的 Key 會自動遷移至 local
- manifest `commands` 預設快速鍵由 Chrome 原生管理不存設定；三組 preset 的**自訂**鍵位存 `customShortcuts`（in-page recorder，§10.1）
- `maxTranslateUnits`：單頁翻譯段落數上限，超過截斷（0 = 不限制）
- **Legacy key sweep**：已移除的設定欄位一次性從 sync 刪除，避免長期佔 quota
- **不在 `DEFAULT_SETTINGS` 內、未寫入時走隱含預設的 key**：`toastPosition`（預設 `bottom-right`，§11.1）、`translateDoc.epubAutoFixSpacing`（預設開）/ `translateDoc.consistencyScan`（預設開）/ `translateDoc.epubParagraphSpacing`（預設關），後三者見 §17.10；`instapaperUsername`（連結 Instapaper 時才寫入，§3.11）

### 8.2 `chrome.storage.local`（本地，10MB 上限）

- **翻譯快取**：key `tc_<sha1>` → 譯文字串（另有 EPUB 一致性掃描快取 `scanr_`、全書術語表 `bookgloss_`）
- **術語表快取**：key `gloss_<sha1>` → 術語對照 JSON
- **版本標記**：key `__cacheVersion` → manifest version（v1.8.45 起版本變更**不**清快取，只更新標記）
- **一次性快取清理旗標**：key `__shinkansen_<版本代號>_…`（例 `__shinkansen_v270_page_subtitle_cache_cleared`）→ `true`，記錄該次 migration 已跑過（§9.3）
- **累計費用顯示基準點**：key `usageResetAt` → ms epoch。popup「累計費用」的「清除」寫入；popup 只加總此時間點之後的 usage-db 紀錄。usage-db 與此 key 同為裝置本機，不跨裝置同步
- **跨裝置用量**：`usageSyncConfig`（伺服器網址、token、是否上傳網址標題）、`usageSyncDevice`（裝置 id 與名稱）、`usageSyncStatus`（上次上傳時間與錯誤）——不跨裝置同步、不在匯出範圍（§16.1）。`settingsSyncBackup`：上次套用伺服器設定前的備份（§16.2）
- **機密**：`apiKey`（Gemini）、`customProviderApiKey`（自訂 Provider）、`customProviderHeaders`（自訂 Provider 的額外 request headers）、`instapaperToken` / `instapaperTokenSecret`（Instapaper OAuth）——不跨裝置同步、不在匯出範圍
- **大項設定**：`fixedGlossary`（固定術語表）、`forbiddenTerms`（禁用詞清單）——sync 每個 key 上限 8,192 bytes，術語表百餘條即超限；改存 local 後不跨裝置同步，匯出 / 匯入 JSON 仍包含。舊版寫在 sync 的值於下次讀取設定時自動搬到 local 並從 sync 移除（`lib/storage.js` `LOCAL_SETTINGS_KEYS`）
- **通知狀態**：`welcomeNotice`（升級歡迎橫幅）、`updateAvailable`（`lib/update-check.js` 寫入的新版資訊）、`updateCheckLastAt`（上次檢查更新的時間）
- **其他**：`exchangeRate`（匯率 cache）、`translateDocPresetSlot`（文件翻譯頁上次選的 preset）、`hostSettingsConsumedSeq`（Safari host app 設定交接序號）、`yt_debug_log` / `anomaly_log`（持久 log ring，§12）

### 8.3 同步策略

- `chrome.storage.sync` 由瀏覽器在同一帳號的同一種瀏覽器之間同步設定（不含 API Key，也不含固定術語表 / 禁用詞清單——兩者存 local，§8.2）。Safari 有這個 API 但不會跨裝置同步，等同存在本機
- 翻譯快取與術語表快取只存 local，不同步
- 設定頁提供匯出/匯入 JSON（API Key 與自訂模型的自訂 request headers 不含在匯出範圍，匯入檔若帶了也不採用），匯入時 `sanitizeImport()` 驗證所有欄位；設定子物件（`geminiConfig` / `pricing` / `domainRules` / `glossary` / `ytSubtitle` / `partialMode` / `customProvider` / `translateDoc`）以「現值 ← 匯入值」逐欄合併，匯入檔沒列到的欄位維持原值（陣列與表格型設定如 `translatePresets`、術語表、禁用詞、自訂快速鍵仍整份取代）；匯入檔把自訂模型 `customProvider.baseUrl` 換到不同 origin（scheme + host + port）時，先跳確認框顯示新舊端點網址，取消則整份匯入不寫入，繼續則既有的自訂模型 API Key 與自訂 request headers 會被清除並提示使用者重新輸入（只改 path 視為同一服務、不跳確認、金鑰保留），避免匯入檔把金鑰或網頁內容導到別的主機
- 設定頁自動儲存只寫入有變動的項目（沒改過的項目不會被寫回，也不會只因為開過設定頁就被寫入預設值）；改完立刻關閉分頁，變更照樣寫入。某一項超過同步空間的單項上限（8,192 bytes，例如網域規則清單列得很長）時，其他項目照常儲存，提示條指名是哪個分頁的哪個欄位沒存進去，縮短後自動再存
- **長 Prompt 分段儲存**：翻譯 Prompt、術語表 Prompt、字幕 Prompt、自訂模型 Prompt、文件翻譯 Prompt 不受單項上限限制——跟同一項的其他設定加起來超過上限時，Prompt 自動分成數段存進同步空間，照樣跨裝置同步，設定頁、匯出檔與實際翻譯拿到的都是完整內容；縮短後恢復成一般儲存。仍受同步空間總容量（約 100KB，所有設定合計）限制。另一台裝置若還是舊版，讀到分段儲存的 Prompt 會改用預設 Prompt，更新後即恢復
- 匯入設定檔寫入中途失敗（例如匯入檔裡某一項超過單項上限）會整份退回匯入前的樣子，包含原本的自訂模型 API Key 與術語表
- 「回復預設設定」保留 Gemini API Key；自訂模型端點會回到預設主機，原端點若在別的主機，自訂模型 API Key 與自訂 request headers 一併清除並提示（原本就在預設主機則保留）

---

## 9. 翻譯快取

### 9.1 Key 設計

`tc_` + SHA-1（原文十六進位）。同一段原文跨頁面共用同一 key。key 依呼叫情境自動分區——引擎（Gemini / Google / 自訂 Provider）、用途（網頁 / 字幕 / ASR / Drive / 文件翻譯）、術語表內容、禁用詞清單、模型、目標語言、非預設 temperature、自訂 system prompt、文件翻譯額外指令都會讓 key 分開（未改過設定的使用者 key 不變），互不污染。suffix 組裝規則見 SPEC-PRIVATE §32。

**Gemini implicit cache 的實際命中條件**：Gemini 3 系列以約 4,096 token 為一個快取區塊、只對完整區塊計 `cachedContentTokenCount`（2026-09-14 直打 API 實測：前綴 1.8K / 4.5K token 連打皆 0，9K token 第二次起命中 4,080）。網頁翻譯每批固定前綴（system prompt + 禁用詞 + 格式規則）約 2,400 token 不足一塊，所以完成通知上的 cache 命中率在網頁翻譯通常為 0%；只有大型固定術語表、文件翻譯全書術語表等把前綴推過 4K 才會出現命中。

### 9.2 批次讀寫與容量

- 批次讀寫（一次 storage 往返）+ LRU 時間戳 debounce flush
- **容量上限**：約 9.5MB（storage.local 10MB 保留空間給非快取資料），超量 LRU 淘汰最舊條目

### 9.3 清空邏輯

- popup / options「清除快取」：清全部翻譯與術語表快取
- 版本變更**不**清快取（v1.8.45 起，避免每次更新讓使用者掉快取）
- options「清除所有文件翻譯記憶」：只清文件翻譯分區
- 特定版本會帶一次性 migration 清理受影響的快取分區（CHANGELOG 標注），每個 migration 只跑一次、之後的更新不再清。最近三次：v2.6.9 清文件翻譯分區；v2.7.0 清網頁翻譯與影片字幕分區（文件翻譯分區與術語表快取不動）；v2.8.11 清 Google 翻譯的快取（先前部分失敗時原文可能被當成譯文存入；AI 翻譯、文件翻譯與術語表快取不動，重翻不產生費用）

### 9.4 統計

`cache.stats()` 回傳 `{ count, bytes, glossaryCount, glossaryBytes }`。bytes 在支援的瀏覽器取 storage 實際佔用量，其餘瀏覽器為 key + value 字元長度粗估。

---

## 10. 快速鍵

三組 preset 快速鍵（v1.4.12 起），每組對應 options「翻譯快速鍵」一張 preset card（slot 1／2／3，可自訂 label／engine／model）：

| 快速鍵 | command id | slot | 預設 engine / model |
|---|---|---|---|
| Alt+S（Opt+S） | `translate-preset-0` | 2 | Gemini Flash Lite（主要預設） |
| Alt+A（Opt+A） | `translate-preset-1` | 1 | Gemini Helium（次要預設，多指長按亦走此組） |
| Alt+D（Opt+D） | `translate-preset-3` | 3 | Google MT |
| Alt+I（Opt+I） | `send-to-instapaper` | — | 送到 Instapaper（§3.11） |

行為：閒置按 → 啟動對應 preset 翻譯；翻譯中按 → 立即取消還原；已翻譯按任一 → 還原原文。

目標分頁：上表四個 manifest 快速鍵作用在有鍵盤焦點的分頁。開著多個視窗時（含 Safari 全螢幕左右分割），以各視窗前景分頁的頁面焦點判定，恰好一個有焦點才改用它；焦點在網址列、判不出、或頁面沒有 Shinkansen 內容腳本（新分頁、瀏覽器內建頁）時，退回瀏覽器回報的目前視窗。實作見 SPEC-PRIVATE §10。

### 10.1 自訂快速鍵（in-page recorder）

三組 preset 的鍵位可在 options「翻譯快速鍵」card 用 in-page recorder 自訂（存 `customShortcuts`，`content-shortcuts.js` 在頁面層攔截比對）。全平台通用——特別是 Safari／iPad 外接鍵盤沒有瀏覽器層改鍵入口。manifest 預設鍵仍並存有效。

### 10.2 iOS／iPadOS 多指手勢

多指輕點 = 主要預設快速鍵完整 toggle、多指長按（600ms）= 次要預設 slot 1（`content-touch.js`）。指數由 `touchGestureFingers` 決定（3 或 4，預設 4；比設定指數多一指落下即取消，三指 / 四指語意互斥）；`fourFingerGesture` 為總開關，預設開。options「觸控手勢翻譯」以單一 picker（關閉 / 三指輕點 / 四指輕點）同時對應這兩個 key，只在真觸控裝置（iPhone / iPad）顯示——桌面瀏覽器與 iOS 版跑在 Mac（無觸控螢幕）時整個 section 隱藏；懸浮按鈕與硬體鍵盤快速鍵不受影響。popup 的快速鍵提示跟著指數顯示「三指／四指輕點切換翻譯」，手勢關閉時退回顯示鍵盤快速鍵。

### 10.2.5 懸停翻譯（桌面 / 有滑鼠的裝置）

按住修飾鍵、游標停在段落上約 0.15 秒即只翻譯該段（`content-hover.js`）。設定 `hoverTranslateModifier`：`off`（預設）/ `shift` / `alt` / `ctrl`；`hoverTranslateMode`：`dual`（預設，雙語對照）/ `single`（單語覆蓋），獨立於整頁 `displayMode`，兩顆 picker 並排在 options「翻譯快速鍵」card 底部。譯文原地注入；引擎沿用主要預設（slot 2），整頁已翻譯時延用該次引擎。懸停雙語 + 整頁單語可混在同一頁，還原一併清掉。已翻譯段落不重翻、快取命中不計費；等待回應時該段畫虛線外框（游標所在的只是容器內一段文字時，外框只框那一段，不框整個容器），不彈進度 toast。懸停翻過幾段後按任一快速鍵 = 補翻整頁其餘段落（不是還原），再按一次才整頁還原（含懸停段落）。觸控裝置無 hover（iPad 接觸控板 / 滑鼠可用）；iOS build 的設定頁只在 `matchMedia('(hover: hover) and (pointer: fine)')` 成立時顯示這組設定，接上 / 拔掉指標裝置即時更新。

### 10.3 iOS background keep-alive

iOS Safari 背景 event page 掛起的續命處理（長批次翻譯期間保持背景存活）。

### 10.4 首次設定（onboarding）

目標：新使用者從安裝到第一次翻譯成功的摩擦最小化，每一步都讓使用者知道「做對了沒」。

**Chrome／Firefox／macOS Safari**

- 首次安裝（`onInstalled` reason=install）自動開啟設定頁；更新不開
- 設定頁「Gemini API Key」欄位下方直達 [aistudio.google.com/api-keys](https://aistudio.google.com/api-keys)（登入後即金鑰頁，附「Create API key → Create key → 複製貼上」三步提示），另附詳細教學連結
- 貼上看起來完整的金鑰（`AIza` 開頭、後面接 30 個以上字元）自動測試一次，不必另按「測試」；設定自動儲存
- Popup 未設 API Key 時狀態列可點，直接開設定頁

**iOS／iPadOS（host app）**

- 首次啟動 4 步導覽：① 在 Safari 啟用 → ② 取得 Gemini API Key → ③ 選預設翻譯方式 → ④ 怎麼翻譯（懸浮按鈕／四指輕點／YouTube 字幕）。啟用排第一步：延伸功能沒啟用其他設定都白做，且是最容易卡關的一步
- 「在 Safari 啟用」步與主畫面都有**即時狀態列**三態：尚未偵測到啟用／已啟用但還沒允許「每個網站」／已啟用可以翻譯了。狀態來自延伸功能經 App Group 回報（延伸功能只要在 Safari 跑過就會被偵測到；「所有網站」存取權由延伸功能查 `permissions` 得知），使用者切回 App 即更新。主畫面已啟用時收起啟用步驟
- 啟用步驟文案對齊 iOS 26 Safari 實際字串（「頁面選單」→「管理延伸功能」→ 開關；再點「Shinkansen」→「永遠允許⋯」→「一律在每個網站允許」），附真實畫面裁圖
- API Key 步主按鈕直達金鑰頁（在系統 Safari 開啟），貼上金鑰自動檢查；沒金鑰可略過，預設翻譯方式自動落在免費 Google 翻譯，填了金鑰則自動落在 Gemini Flash Lite（與擴充功能出廠預設同一組，最省），親手改選過就以使用者的選擇為準
- 主畫面狀態卡同時顯示 API Key 是否已設定（真值來自延伸功能回填）

---

## 11. 翻譯狀態提示（Toast）

### 11.1 容器

`position: fixed` 最上層，Shadow DOM 隔離，寬度依內容自動調整（180–320px）、白底圓角陰影。位置四選項（預設 `bottom-right`），設定頁可調。預設透明度 70%。距離視窗邊緣 24px，另加上裝置安全區（瀏海、動態島、home indicator）的位移。系統開啟「減少動態效果」時進度條不播來回滑動與閃爍。通知與懸浮按鈕重疊時（兩者預設都在右下角），通知往畫面內側平移到按鈕旁邊。通知與懸浮按鈕選單跟著系統的淺色 / 深色外觀。

### 11.2 狀態

| 狀態 | 主訊息 | 進度條 | 自動消失 |
|------|--------|--------|----------|
| loading | `翻譯中⋯ N / Total` + 計時器 | 藍色 | 否 |
| success | `翻譯完成（N 段）` + token/費用/命中率 | 綠色 100% | 是（`toastAutoHide` 開啟時 5 秒；帶動作按鈕時不自動關） |
| error | `翻譯失敗：<msg>` | 紅色 100% | 主要失敗訊息不自動關；次要錯誤 3-8 秒自動關 |
| restore | `已還原原文` | 綠色 100% | 2 秒 |

另有 `showProgressToast` 總開關（options，預設開）——關閉時所有 toast 完全不顯示。

成功 Toast 的 detail 兩行：token 數 + cache hit%、實付費用 + 節省%（費用套用 cache 命中折扣後的實付值）。

### 11.3 設計原則

- 不用轉圈 spinner，用橫向進度條 + 計時器
- 不用左邊色條 border-left
- 延遲 rescan 補抓在 UI 層完全隱形

---

## 12. LLM 除錯 Log

`lib/logger.js` 提供結構化 Log，記錄 API 呼叫的時間、模型、參數、耗時、token、錯誤等。

- **記憶體 buffer**：最近 1000 筆環形，SW 重啟即丟失。設定頁「Debug」分頁可瀏覽（分類 / 等級篩選、搜尋、匯出 JSON）；分頁開著時背景重啟，重啟後的紀錄會接著顯示
- **持久化 buffer**：最近 100 筆環形存 `chrome.storage.local`，跨 SW 重啟仍在（`youtube` / `api` / `translate` 三類）；另有低頻異常事件 ring 30 筆
- **「清除」按鈕**：兩層 buffer 都清
- **DevTools Console**：設定頁可選啟用同步輸出
- **Debug Bridge**：content script 以 CustomEvent 橋接供自動化測試 / 除錯工具讀取狀態與觸發動作；含快取內容檢視與編輯模式切換等**僅 dev 版本（四段版本號）啟用**的 action，商店版回 error。action 清單與協定見 SPEC-PRIVATE §32。僅限 Chromium（Firefox Xray 限制回讀不可用）

---

## 13. Popup 面板規格

### 13.1 版面

- Header：icon 圖檔 + 名稱「Shinkansen」+ 版本號（動態讀取，連結至更新紀錄頁）+ 更新提示 dot
- 升級歡迎 banner 與更新提示 banner（minor/major 進版觸發）
- iOS／iPadOS 版上架提示 banner（點擊前往 App Store，按 × 後不再顯示；iOS 版不顯示）
- 主按鈕：「翻譯本頁」/「顯示原文」；主按鈕對應的那組預設使用 Gemini 且尚未設定 API Key 時改為「設定 API Key」，點了直接開設定頁（頁面已有譯文時仍是「顯示原文」）
- 次要按鈕列：「編輯譯文」與「送到 Instapaper」（啟用時，§3.11）同排；只有一顆時撐滿整排
- 顯示模式 segmented control（單語覆蓋 / 雙語對照，§4.1）
- 「翻譯成」目標語言 picker（§3.9）
- 編輯譯文按鈕（頁面有譯文時顯示，含只被簡繁自動轉換 / 懸停翻譯處理過的頁面）：進入編輯模式後頁面浮動工具列提供「搜尋取代」/「復原」/「完成」；編輯中貼上降為純文字；連結邊界打字自動補回連結內（`lib/edit-link-repair.js`，與 EPUB 預覽編輯共用）
- 搜尋取代（編輯譯文模式浮動工具列的「搜尋取代」展開；文件翻譯的譯文編輯頁與 EPUB / 文件預覽共用同一套規則，`lib/edit-find-replace.js`）：
  - 搜尋不分大小寫；範圍只含譯文。網頁編輯模式與預覽的命中以底色標示（當前那一筆另以深色 + 底線區分），`Enter` / `Shift+Enter` 或 ↑ ↓ 走上下一筆
  - 「取代」只換當前那一筆並跳到下一筆；「全部取代」一次換掉所有命中
  - 取代時一併修正中英空格：英文換成中文後，移除原本夾在單字前後、另一側也是中文或全形標點的空格（「使用 Gemini 模型」→「使用雙子星模型」）；中文換成英文且直接貼著中文時補一個空格；取代為空白（刪除）時收掉多出來的空格
  - 只改文字、不動 inline 標記：命中在連結或粗斜體內時，新字留在同一個標記內
  - 「復原」逐步還原：每次個別取代算一步，「全部取代」整批算一步。網頁編輯模式的「復原」同時涵蓋直接打字 / 貼上的修改（同一段落連續編輯算一步），依操作的相反順序還原；文件翻譯編輯頁與預覽的「復原」只還原搜尋取代造成的改動
  - 命中標示需要瀏覽器支援 CSS Custom Highlight API；不支援時沒有底色標示，搜尋、導覽與取代照常運作
- 以下各列 toggle 皆為開關（switch）樣式，切換立即生效
- 白名單自動翻譯 toggle
- 簡繁自動互轉 toggle（target 為中文變體時顯示，§3.12）
- 術語表一致化 toggle
- YouTube 字幕翻譯 toggle + 字幕大小 select（YouTube 影片頁顯示）
- Drive 影片字幕翻譯 toggle（Drive 影片頁顯示）
- X 影片字幕翻譯 toggle（X 推文頁顯示）
- 三個字幕 toggle 都只影響當前分頁、不改設定，選單開啟時顯示的也是當前分頁的實際狀態（分頁尚未啟動且未手動切換過時顯示設定值）；預設是否自動翻譯字幕由設定頁的 `ytSubtitle.autoTranslate` 決定（三站共用）
- 快取統計 + 清除快取按鈕
- 累計費用 / token 顯示 +「清除」按鈕（只重設顯示基準點，不刪用量紀錄）
- 狀態列：沒有訊息時不顯示，有進度、結果或錯誤訊息才出現（未設 Gemini API Key 且有 preset 用 Gemini 時顯示提示，該列可點，點了直接開設定頁）
- Footer：設定按鈕 +「翻譯文件」按鈕（§17）同列，快速鍵提示（動態讀取）獨佔下一列不折行；iOS 觸控版三者同列

### 13.2 版本顯示

**必須**透過 `chrome.runtime.getManifest().version` 動態讀取，不得寫死。

---

## 14. 訊息協定（content ↔ background ↔ popup）

內部訊息協定（翻譯批次 / 字幕 / 文件翻譯 / streaming push / sticky 翻譯 / badge / 用量查詢等訊息 type 與 payload schema）維護於 SPEC-PRIVATE §32。

對外可觀察的行為要點：

- 使用者主動觸發的翻譯完成後工具列 icon 點亮紅點 badge，分頁導航自動清除；背景簡繁自動轉換（§3.12）不點亮
- **跨 tab sticky 翻譯**：從已翻譯頁面以連結開新分頁（Cmd+Click / `target="_blank"` 等）時，新分頁自動以同一組 preset 續翻；手動開新分頁 / bookmark 不繼承
- 設定讀寫由 popup / options 直接走 `chrome.storage`，不經訊息層

---

## 15. Debug API

供自動化測試（Playwright）在 isolated world 查詢 content script 內部狀態與驅動測試路徑（`window.__shinkansen`）。成員清單與協定見 SPEC-PRIVATE §32。

---

## 16. 用量追蹤

`lib/usage-db.js` 使用 IndexedDB 儲存每次翻譯的詳細紀錄（時間、URL、模型、token 數、費用、段落數等）。

- 設定頁「用量紀錄」分頁：彙總卡片（總費用/token/筆數/最常用模型）、折線圖（日/週/月粒度）、明細表格
- **金額幣別**：`displayCurrency`（USD / TWD，預設 TWD）的選項只在繁中介面出現；非繁中介面的翻譯完成通知、工具列圖示選單累計、用量紀錄分頁、文件翻譯頁一律以美金顯示，繁中介面照使用者選擇
- **內建單價的有期限促銷價**：`gemini-3.8-flash` 在 2026-12-31 前以 $0.75 / $3.75 計，2027-01-01 起自動改用 $1.50 / $7.50，設定頁的價格字樣同步切換；使用者在「模型計價」自訂過的單價不受影響
- **紀錄範圍預設為單一裝置**：用量存在各裝置本機；要合併多台裝置見 §16.1。同一把 API Key 用在多台裝置時，單一裝置顯示的金額會低於實際帳單，分頁頂端的說明文字有註明並連到 Gemini API Spend
- 支援日期範圍篩選、CSV 匯出、清除——清除有兩種語意：options 的清除真刪紀錄；popup 的「清除」只重設顯示基準點，不刪任何紀錄
- 費用計算套用 cache 命中折扣後的實付值
- 字幕翻譯逐批合併成單筆（YouTube / Drive 各自合併不互混）；Google MT 整頁翻譯亦合併
- 網頁翻譯（Gemini / 自訂模型）每批翻完即寫入，同一頁三分鐘內的批次合併成單筆——關閉分頁或中途離開，已翻完的批次照樣入帳；網頁翻譯紀錄不再有「耗時」值
- 全部命中本地快取（零 API 呼叫）的翻譯不寫入用量紀錄

### 16.1 跨裝置用量（選用，預設關閉）

使用者在用量分頁填入自己架設的伺服器網址、token 與裝置名稱後，這台裝置的用量會上傳到該伺服器，並可在同一頁查看所有裝置的合併結果。伺服器與公開 API 規格在 [Shinkansen-Usage](https://github.com/jimmysu0309/Shinkansen-Usage)，任何照規格實作的伺服器都能連。

- **沒連結就沒有任何連線**，用量分頁與沒有此功能時相同
- **上傳內容**：時間、引擎、模型、用途、網域、token 數、估算費用、段落數、字元數、快取命中數、耗時。「同時上傳完整網址與標題」預設關閉。API Key、原文、譯文不上傳
- **時機**：有新紀錄後約 1 分鐘在背景上傳；失敗保留在本機，間隔 5 分鐘起逐次加長（最長 6 小時）重試；打開用量分頁或按「立即上傳」會馬上送。第一次連結時既有紀錄全部上傳
- **裝置篩選**：全部裝置（預設）/ 個別裝置，彙總、折線圖、明細與 CSV 匯出（多一欄裝置）都跟著變。伺服器不支援查詢時不顯示篩選，只上傳
- **連不上伺服器**：畫面只顯示這台裝置並明確提示；CSV 匯出直接報錯，不輸出缺漏的檔案
- **清除紀錄**只清這台裝置的全部本機紀錄（不看日期與裝置篩選）；已上傳的留在伺服器、仍會列在清單裡，還沒上傳的永久消失，確認視窗會說明這點。要刪伺服器上的，到伺服器網頁（連結成功後，按鈕下方會顯示「打開伺服器網頁」）
- **Firefox 的傳輸同意**：Firefox 140 以上按「連結」時會跳出 Firefox 的同意視窗（上網行為），允許後才連線；之後在擴充套件管理頁收回同意就停止上傳，未上傳的留在本機
- **網址限制**：必須 https，只有本機與區域網路位址可用 http；不跟隨轉址
- 工具列圖示選單的累計費用仍只計這台裝置

### 16.2 跨裝置設定（選用，手動）

設定頁「跨裝置設定」。連結 §16.1 的伺服器後可用，伺服器要在 `/v1/info` 宣告支援 `settings`；不支援時提示更新伺服器。說明文字附 Shinkansen-Usage 專案連結。

- **存到伺服器**：把這台的設定整份存上去，伺服器只保留一份。現有的是別台存的就先確認（顯示裝置名稱與時間）；存的當下剛好有別台也在存，會提示重試，不會蓋掉
- **套用伺服器的設定**：確認後取代這台的設定，術語表與禁用詞清單也是整份取代、不合併；來源用預設值的項目，這台也回到預設值。內容經過與匯入設定檔相同的欄位驗證；自訂模型端點換到不同 origin 時，同樣先顯示新舊網址確認，並清除自訂模型的 API Key 與自訂 request headers
- **復原上次套用**：回到套用前的設定，包括被清除的自訂模型憑證。只保留最近一次，存在這台的 `chrome.storage.local`（`settingsSyncBackup`）
- **只在按按鈕時連線**，沒有自動同步。寫入中途失敗會整份退回
- **不包含**：API Key、自訂 request headers、自訂快速鍵、觸控手勢、懸浮按鈕、提示位置、除錯開關、更新提示開關、Instapaper 的開關與帳號連結
- Firefox 的傳輸同意與 §16.1 共用，收回後不能存

---

## 17. 文件翻譯（PDF / EPUB / Word / TXT / Markdown / HTML / 字幕檔）

### 17.1 功能總覽

使用者透過 popup 點選「翻譯文件」開啟獨立分頁，本機上傳 PDF、EPUB、Word（`.docx`）、TXT、Markdown（`.md` / `.markdown`）、HTML（`.htm` / `.html`）或字幕檔（`.srt` / `.vtt` / `.ass` / `.ssa`），選擇翻譯 preset（沿用既有三組 preset），系統解析、批次送翻、提供：

1. **線上閱讀器**（PDF）：雙頁並排顯示（左原 / 右譯），雙向 scroll sync（同頁同比例定位）、zoom 控制、同步捲動開關
2. **下載譯文檔**：PDF 輸出 `<原檔名>-shinkansen.pdf`（譯文直接寫在原頁面版面上，頁數與原檔相同）；EPUB 輸出譯本 EPUB（單語 / 雙語對照可選）；Word 輸出 `<原檔名>-shinkansen.docx`（雙語版 `-shinkansen-dual.docx`，§17.13）；TXT / Markdown / HTML 輸出 `<原檔名>-shinkansen.<原副檔名>`（譯文輸出格式 = 輸入格式）；字幕檔輸出同格式字幕檔 `<原檔名>.<語言>.<原副檔名>`（單語 / 雙語字幕可選，§17.12）

### 17.2 限制與上限（PDF）

| 項目 | 硬上限 |
|------|--------|
| 頁數 | 300 頁 |
| 檔案大小 | 50 MB |

- 達硬上限：顯示「檔案超過支援上限，請先拆分後再上傳」+ 阻擋上傳
- 硬上限只擋解析階段吃不消的極端檔；長文件的翻譯成本由 §17.2.1「翻譯頁數範圍」控制
- **已知不支援場景**（上傳時偵測 + 標示）：純掃描 PDF（需 OCR，終止；判定依全份可抽出的文字量：一般文字少於 50 字、以中日韓文字為主的內容少於 15 字才視為掃描檔——中日韓文字一個字的資訊量較高，單頁短文件不誤判）、加密 PDF（終止）、字型映射不完整（警告 + 允許繼續）、局部旋轉 / 直排文字（該部分維持原文不翻譯）、內容整頁旋轉且未設頁面 Rotate 屬性（報「文字整頁旋轉，目前不支援」終止，不誤判為掃描檔）、RTL 文字（按 LTR 處理）

### 17.2.1 翻譯頁數範圍（PDF）

解析完成的「解析完成」畫面提供「翻譯頁數」起訖輸入（預設整份文件，附「全部」還原按鈕），可只翻文件其中一段頁面——長篇報告 / 操作手冊不必整份送翻。

- 輸入自動修正到合法區間：小於 1 補成 1、超過總頁數補成總頁數、起始頁大於結束頁時結束頁一起推齊
- **只影響「哪些頁送去翻譯」**：閱讀器與下載的譯文 PDF 仍是完整文件，範圍外的頁維持原文
- 「先建立文章術語表」的取樣範圍跟著頁數範圍走
- 換檔（重新上傳 / 切換檔案）後範圍重設為整份文件
- EPUB / Word / TXT / Markdown / HTML / 字幕檔走章節勾選（§17.10），不使用頁數範圍

### 17.3 入口 UI

- popup footer「翻譯文件」→ 開啟 `translate-doc/index.html` 獨立分頁（iOS 版在 iPhone、iPad 與裝在 Mac 上都顯示；iPhone 需橫向使用）
- 單頁 SPA：上傳（拖放 / 選檔）→ 解析 → 選 preset 開始翻譯 → 進度視圖（進度條 + 段落數 + 預估剩餘時間 + 累計費用 + 取消）→ 閱讀器。另有譯文編輯頁（支援 `**粗體**` / `[連結](url)` markdown 與搜尋取代；搜尋取代列預設收起，由工具列「搜尋取代」按鈕或 `⌘F` / `Ctrl+F` 開啟；可個別或全部取代，取代後可按「復原」逐步還原，規則見 §13.1 搜尋取代）、文章術語表、版面 debug 檢視等支線頁
- **不載入檔案內的外部資源**：上傳的 HTML / EPUB 檔內指向外部主機的圖片、影音、樣式表與內嵌框架一律不載入（頁面層 Content Security Policy）
- 檔案結構見 §6 `translate-doc/`；PDF 版面分析與 IR 結構見 SPEC-PRIVATE §32

### 17.4 翻譯範圍（PDF）

段落 / 標題 / 列表 / 註腳送翻；頁碼保留原樣；表格逐行拆解為可翻譯單位原位翻譯。版面演算法（欄偵測 / block 切分 / reading order / 分類啟發式）見 SPEC-PRIVATE §32。

### 17.5 翻譯流程

- 文件翻譯走獨立 batch pipeline，使用獨立的文件翻譯 prompt（`translateDoc.systemPrompt`，設定頁可編輯）與獨立 temperature
- 每批段數 `translateDoc.batchSize`（1-100，預設 50，翻譯設定 dialog 可調）
- 引擎：preset 三選（Google MT 不支援文件翻譯，該選項 disabled）
- 失敗自動處理：可對切的錯誤遞迴切半重送救回其餘段；譯文接收後自動修復常見協定殘片與標點問題（快取命中也走同一條，舊壞快取自動治癒）
- 快取沿用 `tc_` 機制、獨立分區（§9.1）；進度事件驅動 UI 刷新
- 協定與內部細節見 SPEC-PRIVATE §32

### 17.6 線上閱讀器

- 左欄：原檔 render 成 canvas；右欄：**譯文 PDF bytes 同樣 render 成 canvas**——所見即所得，畫面即下載檔內容
- 雙向 scroll sync 以「頁 + 頁內比例」同步；zoom 25%-200%；「同步捲動」可關
- 開檔縮放：預設 100%；視窗直立（高大於寬，例如 iPad 直立）且 100% 時兩欄放不下，開檔自動縮到頁面剛好塞滿欄寬。橫放與一般電腦視窗不自動縮。使用者手動按過「−／＋」後，同一個分頁之後開的文件都沿用使用者的縮放
- 頁面圖像的解析度隨縮放調整：縮放低於約 67% 時降低解析度以節省記憶體（保留 1.5 倍餘裕，雙指放大到 1.5 倍內仍清楚），縮放變動後視需要重新繪製
- Lazy render：離開視窗的頁釋放記憶體（大檔案兩欄全 render 記憶體峰值過高，必須惰性）
- 「翻譯紀錄」modal：翻譯摘要、失敗段落清單與「重試失敗段落」按鈕、版面 debug 檢視入口

### 17.7 翻譯失敗處理

- 單段失敗：該位置露出原文；「翻譯紀錄」modal 內可一鍵重試所有失敗段
- 整體失敗：閱讀器顯示錯誤 banner，下一輪翻譯成功時自動清除；譯文 PDF 產生失敗（字型嵌入 / 開檔錯誤）同樣顯示原因，翻譯結果仍在（可從「翻譯紀錄」複製譯文）
- 編輯頁儲存只標記「內容有變動」的段落為手動編輯；未動過的失敗段保留重試入口
- **不做整份自動 retry**（浪費已成功段落的 token）；下載時 failed 段落以原文輸出

### 17.8 譯文 PDF 下載

原頁嵌為底層（向量 / 點陣 / 文字原樣保留），可翻譯段落以白底遮罩蓋住原文位置後寫入譯文；不可翻譯與失敗段落露出底層原文；原 PDF 的連結 annotation 重建——外部網址連結跟著譯文裡對應的文字走，文件內部連結（目錄跳頁、註腳、交互參照）保留在原位置並指向譯文 PDF 的同一頁。翻譯失敗的段落可在翻譯紀錄裡一次重試，所有失敗段落併成同一批送出、與首次翻譯走同一套流程。中文字型內嵌 Noto Sans TC（TTF，subset 後每檔約 100-300KB，授權標示於 `lib/vendor/fonts/`）。目標語言為簡體中文 / 日文 / 韓文時，譯文 PDF 改用對應的 Noto Sans SC / JP / KR：安裝包不內建，**只在第一次翻譯該語言的 PDF 時**從專案的 GitHub Pages 下載（Regular + Bold 約 10–21 MB（簡中最大），SHA-256 驗證後存瀏覽器快取，之後離線可用）；下載失敗退回內建 TC 並提示，翻譯不中斷。其他目標語言與網頁 / EPUB / 字幕翻譯不會觸發下載。譯文自動換行與 fit-to-box 縮排；塞不下的段落末行補「…」且不畫到段落框外；頁面旋轉（/Rotate）或裁切（CropBox）的頁譯文座標一律正確，即使連結 / 底色資訊抽取失敗也只少連結與底色不錯位；閱讀器內重試 / 下載沿用解析階段已開的 PDF，不重新解析整份文件。排版細節見 SPEC-PRIVATE §32。

**存檔方式**：文件翻譯頁與設定頁的所有下載（譯文 PDF / EPUB / Word / 文字檔 / 字幕、術語表與進度匯出、設定匯出、用量 CSV、log 匯出）共用同一個存檔入口（`lib/download.js`）。一般瀏覽器直接下載；iPad（iOS 版）改開系統分享面板，選「儲存到檔案」存檔——iOS Safari 從擴充功能頁直接下載會失敗。檔案產生較久時，頁面底部會出現「儲存檔案」按鈕，點一下再開分享面板。

### 17.10 EPUB 電子書翻譯

與 PDF 共用同一頁，依副檔名自動分流。

**限制**：檔案硬上限 100MB；解壓後總大小上限 1GB（超過視為壞檔、不開啟）；全書字數超過 50 萬字時顯示成本警告。

**使用者可見功能**：

- **章節選翻**：解析後列章節清單（含每章字數與預估費用），可勾選部分章節翻譯；附屬頁（封面 / 版權頁等）預設建議跳過（檔名判斷以完整關鍵字為準，`stock_market` / `navy` / `discovery` 之類正文章不受 toc / nav / cover 子字串誤判）。預估費用依原文 CJK 字元佔比套用不同係數，日文 / 韓文 / 中文原文比拉丁文原文估得高
- **續翻與重翻**：翻到一半取消或部分段落失敗的章節再按「翻譯」= 續翻，只補未完成段落，已完成段落不重送、不彈重翻確認、不重新計費；只有整章已完成又重新勾選才視為重翻（確認後清該章翻譯快取重新計費）。重翻失敗或中途取消時，已有譯文的段落（含手動編輯）保留上一版
- **翻譯單位**（EPUB / HTML）：段落、標題、清單項、表格儲存格等區塊為單位；容器自己的直接文字（例 `<li>Chapter one<ol>…</ol></li>` 的「Chapter one」、轉檔書 `<div>正文<h2>標題</h2>正文</div>` 的正文、`<body>` 直接文字）同樣是翻譯單位，譯文寫回原位置。日文 `<ruby>` 的讀音假名（`<rt>` / `<rp>`）不進送翻原文與術語表抽取，雙語輸出的原文段仍保留完整 ruby
- **預覽編輯**：已翻段落可直接點擊編輯（`contenteditable`，貼上降為純文字、連結邊界打字自動補回連結內）；「顯示原文對照」toggle；全書預覽；搜尋取代（命中標示與上下一筆導覽、個別或全部取代、「復原」逐步還原；只動譯文文字、保留 inline 標記；規則見 §13.1 搜尋取代）
- **譯文空格自動校正**（`translateDoc.epubAutoFixSpacing`，預設開）：中文譯文的 CJK↔拉丁間距自動補齊、全形標點旁多餘空格自動移除
- **工作階段存檔**：翻譯進度（含手動編輯）、全書術語表、本書禁用詞、額外翻譯指令、累計費用整包存本機 IndexedDB，翻譯途中逐批落地（中途關頁 / reload 不掉本輪已完成段落與費用）；重開同檔自動還原；不受「清除翻譯記憶」影響。支援匯出 / 匯入 `-session.json`（跨書匯入拒絕）。**自動過期**：超過 90 天沒有開啟（上傳同一檔案載回進度）也沒有新進度寫入的工作階段，下次開啟文件翻譯頁時自動刪除，不另外提示；翻譯記憶不受影響。這項規則上線前就存在的工作階段從上線後第一次開啟文件翻譯頁起算 90 天，不會在升級當下被刪
- **目錄翻譯**：譯本的目錄（EPUB 3 的 nav 文件與 EPUB 2 / 相容用的 NCX）一併翻譯。目錄項目與內文段落原文相同時直接沿用內文的譯文（含手動編輯過的版本），保證目錄與內文標題一致；內文對不到的項目才另外送翻，並把內文標題的譯法帶給模型參考。指向未翻譯章節的項目維持原文；頁碼清單與書名不動
- **放棄本書翻譯**：紅字按鈕，confirm 後清掉這本書全部工作進度與快取，回到選檔畫面
- **全書術語表**：分輪掃描全書抽取譯名對照（上限 500 條），跨章節譯名一致；可手動編輯、逐條「對照一次」選項；匯入支援 JSON（含選項 flag）與 CSV（兩欄「原文,譯名」，容許 BOM / CRLF / 引號跳脫 / 表頭列；非 CSV 副檔名但 JSON parse 失敗時自動退回 CSV 解析），匯入走合併 / 覆蓋 dialog 與上限保護
- **本書禁用詞 / 額外翻譯指令**：per-document 補充規則，隨工作階段保存
- **術語表譯名不被加註原文**：翻譯完成後，術語表 target 為純譯名的條目，譯文中出現「譯名（該條 source）」一律還原成純譯名（確定性後處理；target 本身含括號對照的條目照表輸出，要對照請把譯名寫成「譯名（原文）」並搭配「對照一次」選項；手動編輯過的段落不動；原文本身就帶括號對照的段落——例 “FBI (Federal Bureau of Investigation)”——該條不清理；快取命中的舊譯文重跑零費用即治癒）。通用 prompt 的「特殊詞彙首次出現加註原文」規則會讓模型對純譯名條目自行加註（實測同一份內容段落版 91 段 33 處），術語表是單一事實來源
- **輸出格式**：EPUB 2 來源可選升級輸出 EPUB 3；譯本內容可選單語譯文或雙語對照（切換重新下載零重翻費用）
- **段落間距至少 0.5em**（`translateDoc.epubParagraphSpacing`，預設關）：改善 `margin:0` 傳統排版的段落擁擠
- **譯後一致性掃描**（`translateDoc.consistencyScan`，預設開）：翻譯完成後掃描「同一原文多譯名 / 指定譯名缺席」並列出可一鍵取代的違規清單。注意訊號層：掃的是譯名一致性，不驗「單一譯名但翻得差」（品質歸 prompt / 模型）。「同一原文多譯名」這一層需要 Gemini API Key；未設定時結果頁會提示這次只檢查了指定譯名

解析 / 序列化 / 譯本重建（writer）/ 掃描演算法等實作細節見 SPEC-PRIVATE §32。

### 17.11 TXT / Markdown / HTML 檔案翻譯

與 EPUB 共用同一條「書籍式文件」管線（章節清單 / 術語表 / 譯後一致性掃描 / 預覽編輯 / 工作階段存檔 / 費用預估 / 術語表譯名不被加註原文的後處理全部沿用），只有解析與譯文檔重建按格式分流：

- **TXT**：按空行分段為翻譯單位；空白行、純標點 / 數字段（分隔線、頁碼）原樣保留。無章節結構——整份單一「章節」，不出章節勾選 UI，主按鈕為「開始翻譯」
- **Markdown**：按 ATX 標題（`#` / `##`）切章，比照 EPUB 出章節勾選清單；標題 / 清單 / 引用的標記前綴由重建端保留，檔案開頭的 front matter、fenced code block（含清單內縮排的）、縮排程式碼區塊、連結參照定義（`[id]: url`）不翻譯原樣帶過，清單內續段的縮排保留；無標題檔視同單章
- **HTML**：整份單一章節，段落偵測與行內標記序列化沿用 EPUB 章節引擎（粗斜體 / 連結等 inline 標記保留），`<script>` / 樣式 / 其餘結構原樣帶過；輸出時更新 `<html lang>` 為目標語言，並把檔內的編碼宣告（`<meta charset>` / `http-equiv="Content-Type"` 的 charset）一律改成 utf-8，來源未宣告時補 `<meta charset="utf-8">`；非 UTF-8 的 HTML 讀入時以檔內宣告的編碼為準
- **限制**：檔案硬上限與 EPUB 相同（100 MB）；已選字數超過 50 萬字時顯示成本警告
- **檔案編碼**：讀入時自動判斷編碼——UTF-8（含 BOM）/ UTF-16（BOM）/ Big5 / GBK / Shift_JIS / EUC-KR / Windows-1252（以目標語言決定舊編碼的優先順序，並以常用字比例防止 Big5 ⇄ GBK 互判錯）；譯文檔一律以 **UTF-8** 輸出（來源有 BOM 才帶 UTF-8 BOM）
- **格式列**：章節清單資訊列的「格式」欄顯示 EPUB 版本或 TXT / Markdown / HTML
- **UI 文案分流**：只有 EPUB 用「書」語彙（全書術語表 / 全書預覽 / 放棄本書翻譯 / 本書累計費用 / 本書禁用詞）；TXT / Markdown / HTML / 字幕檔用通用檔案語彙（全文術語表 / 全文預覽 / 放棄本檔翻譯 / 本檔累計費用 / 本檔禁用詞）。單章文件另隱藏「章節數」列、摘要列不出現「N 章」、預覽返回鍵為「← 返回」；無作者的檔案隱藏「作者」列
- 雙語對照譯本輸出為 EPUB 與字幕檔提供，TXT / Markdown / HTML 不提供
- **整份未翻輸出 === 輸入**（重建不變量）：未翻 / 失敗段落在譯文檔中以原文原樣輸出

### 17.12 字幕檔翻譯（SRT / WebVTT / ASS）

與 TXT / Markdown / HTML 共用同一條「書籍式文件」管線（術語表 / 譯後一致性掃描 / 預覽編輯 / 工作階段存檔 / 費用預估全部沿用），整份單一「章節」不出章節勾選 UI：

- **支援格式**：SubRip（`.srt`）、WebVTT（`.vtt`）、Advanced SubStation Alpha（`.ass` / `.ssa`）
- **翻譯單位**：每則字幕（cue）一個翻譯單位；同一批內相鄰字幕一起送翻，LLM 以前後字幕為語境但逐則輸出（內建字幕專用提示：不合併 / 不拆分相鄰字幕、不把內容提前或延後到相鄰則、譯文精簡口語、不加註解；使用者的「本文件額外翻譯指令」接在其後）
- **句末不加句號**（翻譯設定 modal「字幕句末不加句號」，`translateDoc.subtitleStripPeriod`，預設開）：與 YouTube 字幕翻譯同款要求——開啟時字幕提示加「每則譯文結尾不加「。」（問號、驚嘆號保留）」，另有確定性安全網在輸出端把每則譯文每行行尾的「。」去掉（「。」後只剩閉合引號 / 括號 / 標記也算行尾；句中「。」不動）；預覽與下載都套用、不改寫存在工作階段的譯文，關閉即回到模型原始輸出。只在翻譯目標為中文時生效（半形 `.` 在其他語言有縮寫語意，不動）。切換會改變字幕提示 → 翻譯記憶 key 跟著變，舊譯文不命中但不需手動清
- **譯名不加括號原文對照**：字幕提示明訂「譯名後不加括號原文」並優先於通用 prompt 的「特殊詞彙首次出現加註原文」規則（字幕每則獨立，通用規則會讓每則都變「首次出現」→ 滿篇「伊拉克（Iraq）」）；另有書籍式文件共用的確定性安全網（§17.10「術語表譯名不被加註原文」）
- **原樣保留**：序號、時間軸（含 VTT cue 設定）、WEBVTT 標頭、NOTE / STYLE / REGION 區塊、ASS 的 `[Script Info]` / `[V4+ Styles]` 區段與 `Comment:` 行、純音符 / 純標點字幕（♪ ♪）全部原樣帶過
- **行內標記保留**：`<i>` / `<b>` / `<c.class>` 等配對標記、`<v 說話者>` / VTT 時間標記 `<00:01.000>` / ASS 覆寫 `{\an8}` / ASS 換行 `\N` 以佔位符協定保護，譯文回來還原原標記；LLM 吃掉的 ASS 覆寫標記補回該行行首
- **輸出**：下載 `<原檔名>.<語言>.<原副檔名>`（例 `Show S01E01.srt` → `Show S01E01.zh.srt`；語言碼取目標語言主要子標籤小寫：zh-TW / zh-CN → `zh`、en → `en`），語言碼緊貼副檔名是播放器（VLC / Plex / Jellyfin）自動對字幕軌與標示語言的慣例；譯文檔與原檔同格式、同則數、同時間軸；「字幕內容」select 可選**單語字幕**（每則只有譯文）或**雙語字幕**（每則譯文在上、原文在下，ASS 以 `\N` 分行；檔名為 `<原檔名>.dual.<語言>.<原副檔名>`）；切換模式重新下載零重翻費用
- **預覽**：一則多行的字幕譯文在預覽頁以換行顯示（與下載檔一致），預覽內編輯的換行存回譯文時保留
- **限制**：檔案硬上限與 EPUB 相同（100 MB）；格式列顯示 SRT / WebVTT / ASS；整份未翻輸出 === 輸入
- **檔案編碼**：讀入時自動判斷編碼——UTF-8（含 BOM）/ UTF-16（BOM）/ Big5 / GBK / Shift_JIS / EUC-KR / Windows-1252（以目標語言決定舊編碼的優先順序，並以常用字比例防止 Big5 ⇄ GBK 互判錯）；字幕檔常見的舊編碼來源不再亂碼，譯文字幕檔一律以 **UTF-8** 輸出（來源有 BOM 才帶 UTF-8 BOM）
- 解析 / 佔位符對映 / 重建細節見 SPEC-PRIVATE §32

### 17.13 Word（.docx）檔案翻譯

與 EPUB 共用同一條「書籍式文件」管線（章節清單 / 全書術語表 / 譯後一致性掃描 / 預覽編輯 / 工作階段存檔 / 費用預估 / 術語表譯名不被加註原文的後處理全部沿用），譯文寫回原 .docx 檔案結構——版面、樣式、字型、圖片、表格全部由 Word 自身維持，不做版面重排：

- **章節切分**：內文依標題樣式（Heading 1 / Heading 2）切章，比照 Markdown 出章節勾選清單；無標題檔視同單章。頁首與頁尾、註腳與章節附註、文件註解各自成附加章節，可獨立勾選
- **格式保留**：段落樣式、對齊、清單編號、粗斜體 / 底線 / 刪除線 / 上下標 / 色字 / 螢光標記 / 字型等行內格式，以及超連結（外部與文件內錨點）全數往返；行內圖片、定位鍵、分頁符、數學公式、內容控制項原樣保留不送翻
- **文字方塊**：文字方塊內的段落各自翻譯；文字方塊所錨定的段落若自己也有文字（例如文件標題），該段文字同樣翻譯，雙語對照時譯文段不重複文字方塊
- **欄位（field）**：PAGE / TOC 等 Word 欄位整塊原樣保留不翻譯——目錄在 Word 內更新欄位後即以譯後標題重算
- **書籤與註解錨點**：書籤、註解範圍錨點與參照全數保留；註解（comments）內容一併翻譯，在 Word 註解面板顯示譯文；超連結的全部屬性（提示文字等）原樣保留
- **雙語對照**（下載時「譯本內容」select 可選）：原文段落原樣保留，譯文段落接在每段後面（清單項的譯文段不重複編號、段落層分節與文字框定位屬性不複製；頁首頁尾 / 註腳 / 註解維持單語）；切換模式重新下載零重翻費用
- **不支援場景**（上傳時偵測 + 明確提示）：加密（密碼保護）docx 擋下；含未接受追蹤修訂的檔案擋下並提示先在 Word 接受修訂；`.doc` 舊格式與 `.docm` 巨集檔不支援
- **限制**：檔案硬上限與解壓後總大小上限與 EPUB 相同（100 MB / 1 GB）；已選字數超過 50 萬字時顯示成本警告；格式列顯示「Word (DOCX)」
- **重建不變量**：未翻 / 失敗段落與所有未動檔案區塊逐位元組保留；重複下載輸出一致
- 解析 / OOXML 寫回 / island 協定等實作細節見 SPEC-PRIVATE §32
