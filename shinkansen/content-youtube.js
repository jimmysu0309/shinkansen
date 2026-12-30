// content-youtube.js — Shinkansen YouTube 字幕翻譯模組（isolated world）
// v1.3.12：MAIN world XHR monkey-patch 攔截架構（從 v1.3.8 恢復）
//
// 依賴：window.__SK（content-ns.js）、SK.sendLog、SK.showToast、SK.hideToast
// 載入順序：必須在 content.js 之前、content-ns.js 之後
// 外部介面：SK.YT（狀態物件）、SK.translateYouTubeSubtitles、SK.stopYouTubeTranslation、SK.isYouTubePage
//
// 核心設計（v1.3.12）：
//   1. content-youtube-main.js（MAIN world）XHR monkey-patch 攔截 YouTube 播放器自己的
//      /api/timedtext 請求，取得含 POT 的完整 response，以 shinkansen-yt-captions CustomEvent
//      傳入 isolated world → rawSegments[{text,normText,startMs}]
//   2. 按時間視窗翻譯（預設 30 秒一批），video.timeupdate 驅動觸發下一批
//   3. 在剩餘時間 < lookaheadS（預設 10 秒）時提前翻譯下一批
//   4. observer 提前啟動，支援 on-the-fly 備援（XHR 尚未到來時逐條即時翻譯）
//   5. 字幕翻譯設定（prompt/temperature/windowSizeS/lookaheadS）從 ytSubtitle settings 讀取

(function(SK) {
  if (!SK || SK.disabled) return;  // v1.5.2: iframe gate（見 content-ns.js）

  // ─── 預設設定（storage 讀不到時用這組） ────────────────────
  const DEFAULT_YT_CONFIG = {
    windowSizeS: 30,
    lookaheadS:  10,
    debugToast:  false,
    onTheFly:    false,          // v1.2.49: cache miss 時是否送 on-the-fly API 翻譯
    // preserveLineBreaks 已移除 toggle（v1.2.38），永遠 true（見 translateWindowFrom）
  };

  // ─── Debug 狀態面板 ─────────────────────────────────────
  // 開啟 ytSubtitle.debugToast 後，頁面左上角顯示即時狀態面板。

  let _debugEl        = null;
  let _debugInterval  = null;
  let _lastEvent      = '—';
  // debugToast 開啟時，記錄已 log 過的 miss key，避免同一條字幕重複刷 log
  let _debugMissedKeys = new Set();

  function _debugRender() {
    if (!_debugEl) return;
    const YT = SK.YT;
    const maxMs = YT.rawSegments.length > 0
      ? YT.rawSegments[YT.rawSegments.length - 1].startMs : 0;
    const video   = YT.videoEl || _getVideoEl();
    // 播放位置一律走 _contentTimeMs（廣告中 / 沒有 video → null）
    const nowMs   = _contentTimeMs(video);
    const curS    = nowMs != null ? (nowMs / 1000).toFixed(1) : '—';
    const speed   = video ? `${video.playbackRate}x` : '—';
    const config  = YT.config || DEFAULT_YT_CONFIG;
    // v1.2.40: buffer = translatedUpToMs - video.currentTime（正數=超前備妥，負數=字幕追不上）
    // v1.2.59: 若當前視窗 API 還在飛（translatingWindows）且尚未完成（translatedWindows 不含），
    //          buffer 顯示「翻譯中…」，不顯示因 translatedUpToMs 提前佔位造成的虛假正值。
    const bufMs   = nowMs != null ? YT.translatedUpToMs - nowMs : 0;
    const _curWinStart = nowMs != null
      ? Math.floor(nowMs / ((config.windowSizeS || 30) * 1000)) * ((config.windowSizeS || 30) * 1000)
      : 0;
    const _curWinTranslating = YT.translatingWindows?.has(_curWinStart);
    const _curWinDone        = YT.translatedWindows?.has(_curWinStart);
    const bufStr  = (_curWinTranslating && !_curWinDone)
      ? '翻譯中…'
      : bufMs >= 0
        ? `+${(bufMs / 1000).toFixed(1)}s ✓`
        : `${(bufMs / 1000).toFixed(1)}s ⚠️ 落後`;
    // v1.2.43: 各批次耗時，格式如「5230 / 7110 / 16770ms」，進行中的批次顯示「…」
    const batchArr = YT.batchApiMs || [];
    const batchStr = batchArr.length === 0
      ? (YT.lastApiMs > 0 ? `${YT.lastApiMs}ms` : '—')
      : batchArr.map(t => t > 0 ? `${t}` : '…').join(' / ') + 'ms';
    _debugEl.textContent = [
      '🔍 Shinkansen 字幕 Debug',
      `active      : ${YT.active}`,
      `translating : ${YT.translatingWindows.size > 0}（${YT.translatingWindows.size} 視窗）`,
      `speed       : ${speed}`,
      `rawSegments : ${YT.rawSegments.length} 條（涵蓋 ${Math.round(maxMs/1000)}s）`,
      `captionMap  : ${YT.captionMap.size} 條`,
      `translated↑ : ${Math.round(YT.translatedUpToMs/1000)}s`,
      `coverage    : ${YT.captionMapCoverageUpToMs > 0 ? Math.round(YT.captionMapCoverageUpToMs/1000) + 's' : '—'}`,
      `video now   : ${curS}s`,
      `buffer      : ${bufStr}`,
      `batch API   : ${batchStr}`,
      `batch0 size : ${(() => { const lead = YT.lastLeadMs; const s = YT.firstBatchSize || 8; const tag = lead <= 0 ? `⚠️ lead ${(lead/1000).toFixed(1)}s` : `lead +${(lead/1000).toFixed(1)}s`; return `${s} 條（${tag}）`; })()}`,
      `on-the-fly  : ${YT.onTheFlyTotal} 條`,
      `stale skip  : ${YT.staleSkipCount > 0 ? `⚠️ ${YT.staleSkipCount} 次` : '0'}`,
      `window/look : ${config.windowSizeS}s / ${config.lookaheadS}s`,
      `adapt look  : ${YT.adaptiveLookaheadMs > 0 ? Math.round(YT.adaptiveLookaheadMs / 1000) + 's' : '—'}`,
      `事件        : ${_lastEvent}`,
    ].join('\n');
  }

  function _debugUpdate(eventLabel) {
    const YT = SK.YT;
    if (!YT.config?.debugToast) return;
    _lastEvent = eventLabel;

    if (!_debugEl) {
      _debugEl = document.createElement('div');
      _debugEl.id = '__sk-yt-debug';
      Object.assign(_debugEl.style, {
        position:   'fixed',
        top:        '8px',
        left:       '8px',
        background: 'rgba(0,0,0,0.88)',
        color:      '#39ff14',
        fontFamily: 'monospace',
        fontSize:   '11px',
        lineHeight: '1.65',
        padding:    '8px 12px',
        borderRadius: '6px',
        zIndex:     '2147483647',
        maxWidth:   '340px',
        pointerEvents: 'none',
        whiteSpace: 'pre',
      });
      document.body.appendChild(_debugEl);
      // 啟動 500ms 重繪 timer，讓 video now / captionMap 等欄位即時更新
      _debugInterval = setInterval(_debugRender, 500);
    }

    _debugRender();
  }

  function _debugRemove() {
    if (_debugInterval) { clearInterval(_debugInterval); _debugInterval = null; }
    if (_debugEl) { _debugEl.remove(); _debugEl = null; }
    _lastEvent = '—';
    _debugMissedKeys.clear();
  }

  // ─── 字幕區狀態提示（取代 toast）─────────────────────────
  // 在 .ytp-caption-window-container 內注入一個仿原生字幕樣式的提示元素，
  // 用 setInterval 追蹤 .caption-window 位置，貼在英文字幕正上方。
  // 第一條中文字幕出現（_firstCacheHitLogged）時自動移除。

  let _captionStatusEl    = null;
  let _captionStatusTimer = null;

  function _updateCaptionStatusPosition() {
    if (!_captionStatusEl) return;
    const container = _captionStatusEl.parentElement;
    if (!container) return;

    const captionWindow = document.querySelector('.caption-window');
    if (captionWindow) {
      const contRect  = container.getBoundingClientRect();
      const capRect   = captionWindow.getBoundingClientRect();
      // 若字幕容器在畫面外（播放器未展示）則略過
      if (capRect.height === 0) return;
      const ourH      = _captionStatusEl.offsetHeight || 28;
      const relTop    = capRect.top  - contRect.top - ourH - 4;
      const relLeft   = capRect.left - contRect.left + capRect.width / 2;
      _captionStatusEl.style.top    = Math.max(2, relTop) + 'px';
      _captionStatusEl.style.bottom = '';
      _captionStatusEl.style.left   = relLeft + 'px';
    } else {
      // 尚無英文字幕：貼在字幕區預設底部位置
      _captionStatusEl.style.top    = '';
      _captionStatusEl.style.bottom = '8%';
      _captionStatusEl.style.left   = '50%';
    }
  }

  // v1.8.16: 螢幕上若已有中文字幕(ASR overlay 命中當前 cue / 非 ASR DOM segment
  // 已替換成中文),不顯示「翻譯中…」避免覆蓋實質內容打擾使用者。
  // 批次 8 C5:改依 target 判斷——原 CJK regex 是 P1 多語擴充前的 zh 假設殘留:
  // target=en 時永遠 false(status 蓋掉已顯示的英文譯文)、ja 源語含漢字時誤判 true
  // (該顯示 status 卻被擋)。target 來源沿用 _shouldSkipBecauseAlreadyInTarget 的
  // pattern(STATE.targetLanguage,頁面載入時由 SK.hydrateTargetLanguage 寫入)。
  function _hasVisibleTargetCaption() {
    const YT = SK.YT;
    const target = SK.STATE?.targetLanguage || 'zh-TW';
    const inTarget = (text) => !!text && (
      typeof SK.isAlreadyInTarget === 'function'
        ? SK.isAlreadyInTarget(text, target)
        : /[一-鿿]/.test(text)
    );
    if (YT.isAsr) {
      // 廣告中 / 讀不到播放位置 → 畫面上不會有我們的譯文
      const currentMs = _contentTimeMs();
      if (currentMs == null) return false;
      const cue = _findActiveCue(Math.floor(currentMs));
      // displayCues 的譯文欄位是 targetText（舊寫 cue.text 永遠 undefined → ASR 路徑永遠判
      // 「畫面沒中文」，拖進度條後「翻譯中…」先閃出來再被 overlay 蓋掉，2026-09-11 修）
      return !!(cue && inTarget(cue.targetText));
    }
    const segs = document.querySelectorAll('.ytp-caption-segment');
    for (const s of segs) {
      if (inTarget(s.textContent || '')) return true;
    }
    return false;
  }

  function showCaptionStatus(text) {
    // commit 5c.3:雙語模式不顯示「翻譯中…」status — 原生英文 CC 已經給 user
    // feedback,中文 overlay 也會在 LLM 回後顯示,status indicator 多餘且會夾在
    // overlay 跟原生 CC 中間造成三層觀感(image 21 bug)。
    if (SK.YT.config?.bilingualMode === true) return;
    // 注入目標：.ytp-caption-window-container > 我們的 div
    // 退而求其次用 #movie_player，仍在播放器範圍內
    const container =
      document.querySelector('.ytp-caption-window-container') ||
      document.querySelector('#movie_player');
    if (!container) return;

    if (!_captionStatusEl) {
      _captionStatusEl = document.createElement('div');
      _captionStatusEl.id = '__sk-yt-caption-status';
      // 讀取現有字幕的字型大小，若尚無字幕則用 14px
      const seg      = document.querySelector('.ytp-caption-segment');
      const fontSize = seg ? getComputedStyle(seg).fontSize : '14px';
      Object.assign(_captionStatusEl.style, {
        position:      'absolute',
        zIndex:        '99',
        background:    'rgba(8, 8, 8, 0.75)',
        color:         '#fff',
        fontFamily:    '"YouTube Noto", Roboto, Arial, Helvetica, sans-serif',
        fontSize,
        lineHeight:    '1.5',
        padding:       '0.1em 0.45em',
        borderRadius:  '2px',
        pointerEvents: 'none',
        whiteSpace:    'nowrap',
        transform:     'translateX(-50%)',
        // 初始預設位置
        bottom:        '8%',
        left:          '50%',
      });
      container.appendChild(_captionStatusEl);

      // v1.3.5: 250ms 追蹤——每秒 4 次足夠追蹤字幕位置，節省 60% 定時器開銷（原 100ms）
      if (_captionStatusTimer) clearInterval(_captionStatusTimer);
      _captionStatusTimer = setInterval(_updateCaptionStatusPosition, 250);
      _updateCaptionStatusPosition(); // 立刻更新一次
    }

    _captionStatusEl.textContent = text;
  }

  function hideCaptionStatus() {
    if (_captionStatusTimer) {
      clearInterval(_captionStatusTimer);
      _captionStatusTimer = null;
    }
    if (_captionStatusEl) {
      _captionStatusEl.remove();
      _captionStatusEl = null;
    }
  }

  // ─── 狀態 ──────────────────────────────────────────────────
  SK.YT = {
    captionMap:       new Map(),   // normText(原文) → 譯文
    rawSegments:      [],          // [{text, normText, startMs}] sorted by startMs
    pendingQueue:     new Map(),   // on-the-fly 備案：normText → [DOM element]
    observer:         null,
    batchTimer:       null,
    flushing:         false,
    active:           false,
    videoId:          null,
    isAsr:            false,        // 本影片字幕是否為 YouTube 自動產生（kind=asr）。
                                    //   true → translateWindowFrom 走 ASR 合句路徑（D' 模式,timestamp mode）。
                                    //   shinkansen-yt-captions listener 依 URL search param kind=asr 偵測。
    captionLang:      null,         // v1.8.40: caption URL 的 lang 參數,例如 'en' / 'zh-Hant' / 'zh-CN' / 'ja'
                                    //   用於 translateWindowFrom 判斷是否該 skip(已是繁中字幕就不送 Gemini 翻譯)。
                                    //   shinkansen-yt-captions listener 從 URL searchParams.get('lang') 抓。
    captionSourceId:  null,         // v1.10.46: 字幕來源身份 `videoId|lang|kind`。XHR listener 比對：
                                    //   身份變更（使用者手動切 CC 軌 / chooser 切軌）= 舊軌視窗簿記與譯文全部失效，
                                    //   重置 translatedWindows / captionMap / displayCues 等；同軌 re-fetch(seek /
                                    //   CC toggle 重抓）身份相同 → 不重置，保留已翻進度。
    captionSourceGen: 0,            // v1.10.46: 來源世代計數。translateWindowFrom 開頭快照，結尾比對——
                                    //   in-flight 舊軌批次完成時世代已變 → 不得標 translatedWindows
                                    //   （否則新軌在該視窗被「已翻」誤跳過，完全不翻）。
    translatingWindows: new Set(), // v1.2.54: 正在翻譯中的視窗 startMs 集合（允許不同視窗並行）
    translatedUpToMs: 0,           // 已翻譯涵蓋到的時間點（ms）
    config:           null,        // ytSubtitle settings 快取
    videoEl:          null,        // video element（timeupdate 監聽對象）
    sessionStartTime: 0,
    // v1.2.40: debug 面板診斷資料
    lastApiMs:           0,    // 第一批完成的耗時（ms），用於 buffer 監控
    batchApiMs:          [],   // v1.2.43: 各批次完成耗時陣列，debug 面板逐批顯示
    adaptiveLookaheadMs: 0,    // v1.2.44: 自適應 lookahead（根據上次 API 耗時動態調整）
    staleSkipCount:          0,    // v1.2.45: API 完成時 video 已超過 window end 的次數（追趕跳位）
    captionMapCoverageUpToMs: 0,   // v1.2.46: 實際翻過最遠的位置（僅供 debug 顯示）
    translatedWindows:    new Set(), // v1.2.48: 精確記錄已翻視窗的 windowStartMs 集合
    onTheFlyTotal:            0,   // 本 session 累計落入 on-the-fly 的字幕條數
    firstBatchSize:           8,   // v1.2.50: 最近一次視窗實際使用的首批大小（debug 用）
    lastLeadMs:               0,   // v1.2.50: 最近一次視窗起點距影片位置的 ms（負數=緊急）
    _firstCacheHitLogged:     false, // v1.2.51: 本 session 是否已記錄第一次 cache hit
    _autoCcToggled:           false, // v1.6.20 A 路徑:本 session 是否已自動開過 CC(避免重複)
    _errorNotified:           false, // 本 session 是否已顯示過翻譯錯誤(避免每個視窗重複彈)
    // v1.6.20 G 路徑:ASR 字幕 overlay 用顯示單位 [{ startMs, endMs, sourceText, targetText }]。
    //   onVideoTimeUpdate 根據 video.currentTime 找出當前該顯示的 cue 寫入 overlay。
    //   整句進整句出,不依賴 YouTube 原生 caption-segment(避免 ASR 一字一字跳)。
    displayCues:              [],
    // v2.0.54:ASR 視窗收集已取走的片段 startMs 集合(視窗尾端延伸到句尾標點後,
    // 下一視窗開頭跳過已取走片段——每片段只送翻一次)。詳見 _collectAsrWindowSegs。
    asrSegConsumed:           new Set(),
    // CC 按鈕關閉時暫停送 API(captionMap / rawSegments / active 不變,只擋 onVideoTimeUpdate
    // 等驅動點)。CC 重開時自動續翻並把 translatedUpToMs 對齊當前 currentTime 視窗,避免
    // 暫停期間使用者拖進度條造成虛假超前。
    ccPaused:                 false,
    _ccButtonObserver:        null,
    // mweb(m.youtube.com)auto-CC 有界重試(擋「CC 操作落在廣告播放期間」時序,
    // 詳見 _scheduleMwebCcRetry 註解)
    _mwebCcRetryTimer:        null,
    _mwebCcRetries:           0,
    // 視窗翻譯嘗試紀錄：windowStartMs → { startedAt, failed }。「原生字幕該不該藏」據此判斷
    // 目前視窗是否翻譯失敗 / 遲遲沒回（見 _shouldHideNativeCaptions）。成功的視窗不留紀錄
    // （translatedWindows 已記）
    windowAttempts:           new Map(),
    // 「從目前播放位置重啟翻譯」被要求時正在播廣告（播放位置不可信）→ 記下來，廣告結束後
    // 第一次 timeupdate 補做（見 _restartFromCurrentPosition）
    _restartAfterAd:          false,
  };

  // ─── 工具 ──────────────────────────────────────────────────

  // ─── 狀態歸零的單一資料源 ─────────────────────────────────
  // SK.YT 每個欄位在哪些情境歸零，全部登記在這張表；歸零一律走 resetYtState(scope)。
  // 新增欄位時在這裡加一列決定它的歸零範圍——不要在各情境的函式裡另外手寫「YT.<欄位> = 初值」
  // （歷史上五處各自手列，漏改其中一處造成換片 / 停止後殘留舊狀態的 bug 反覆發生）。
  // test/regression/youtube-state-reset-scopes.spec.js 鎖：本檔任何被賦值的 YT 欄位都必須
  // 登記在表內，且各情境歸零結果與 golden 相同。
  //
  // 情境（scope）：
  //   sourceSwitch 字幕來源換了（使用者切 CC 軌 / chooser 切回原始軌）
  //   cacheClear   使用者清翻譯快取（session 延續，in-flight 視窗照跑）
  //   stop         停止字幕翻譯
  //   spaNav       換影片 / 離開 watch 頁（先前若 active 會先走一次 stop）
  //   activate     啟動字幕翻譯
  //
  // on：會歸零的情境（空白分隔）；init：歸零後的值（每次呼叫產生新物件）。
  // manual：不走表的欄位，寫明由誰管——需要先做副作用才能清的 handle（observer 要
  //   disconnect、timer 要 clearTimeout）、只增不減的計數、依當下環境重算的值
  const YT_RESET_TABLE = {
    // 譯文與視窗簿記（跟著字幕來源走）
    captionMap:               { on: 'sourceSwitch cacheClear stop spaNav',          init: () => new Map() },
    translatedWindows:        { on: 'sourceSwitch cacheClear stop spaNav activate', init: () => new Set() },
    displayCues:              { on: 'sourceSwitch cacheClear stop spaNav activate', init: () => [] },
    translatedUpToMs:         { on: 'sourceSwitch cacheClear stop spaNav',          init: () => 0 },
    captionMapCoverageUpToMs: { on: 'sourceSwitch cacheClear activate',             init: () => 0 },
    // captionMap 清掉時取用紀錄必須一起清，否則重翻視窗把所有片段當「已取走」→ 收 0 條
    asrSegConsumed:           { on: 'sourceSwitch cacheClear stop',                 init: () => new Set() },
    // 進行中的工作。cacheClear 刻意不清：讓當前 session 延續，in-flight 完成後由世代比對擋寫回
    translatingWindows:       { on: 'sourceSwitch stop spaNav activate',            init: () => new Set() },
    // 嘗試紀錄跟著視窗簿記走：譯文被清掉的情境全部重來
    windowAttempts:           { on: 'sourceSwitch cacheClear stop spaNav activate', init: () => new Map() },
    _restartAfterAd:          { on: 'stop spaNav activate',                         init: () => false },
    pendingQueue:             { on: 'sourceSwitch stop spaNav',                     init: () => new Map() },
    flushing:                 { on: 'stop',                                         init: () => false },
    // 字幕來源身份（XHR listener 收到新字幕時寫入）
    rawSegments:              { on: 'stop spaNav',                                  init: () => [] },
    isAsr:                    { on: 'stop spaNav',                                  init: () => false },
    captionLang:              { on: 'stop spaNav',                                  init: () => null },
    captionSourceId:          { on: 'stop spaNav',                                  init: () => null },
    // 設定快取：歸 null 讓下次 getYtConfig 重讀
    config:                   { on: 'spaNav activate',                              init: () => null },
    // CC 暫停狀態：activate 後 attachVideoListener → _observeCcButton 依實際狀態重設
    ccPaused:                 { on: 'stop activate',                                init: () => false },
    // 每次啟動重新計的診斷欄位
    sessionStartTime:         { on: 'activate', init: () => Date.now() },
    lastApiMs:                { on: 'activate', init: () => 0 },
    batchApiMs:               { on: 'activate', init: () => [] },
    adaptiveLookaheadMs:      { on: 'activate', init: () => 0 },
    staleSkipCount:           { on: 'activate', init: () => 0 },
    onTheFlyTotal:            { on: 'activate', init: () => 0 },
    firstBatchSize:           { on: 'activate', init: () => 8 },
    lastLeadMs:               { on: 'activate', init: () => 0 },
    _autoCcToggled:           { on: 'activate', init: () => false },
    _errorNotified:           { on: 'activate', init: () => false },
    _firstCacheHitLogged:     { on: 'cacheClear activate', init: () => false },

    // ── 不走表的欄位 ──
    active:            { manual: 'translateYouTubeSubtitles 設 true、stopYouTubeTranslation 設 false' },
    videoId:           { manual: '啟動與換影片時設為當前網址的 videoId（不是固定初值）' },
    captionSourceGen:  { manual: '世代計數只增不歸零；哪些情境 +1 見 YT_RESET_BUMPS_GEN' },
    observer:          { manual: 'handle：stopYouTubeTranslation disconnect 後清' },
    batchTimer:        { manual: 'handle：stopYouTubeTranslation clearTimeout 後清' },
    videoEl:           { manual: 'handle：stopYouTubeTranslation 解除事件監聽後清' },
    _ccButtonObserver: { manual: 'handle：stopYouTubeTranslation disconnect 後清' },
    _mwebCcRetryTimer: { manual: 'handle：_clearMwebCcRetry（stop / activate 呼叫）' },
    _mwebCcRetries:    { manual: '隨 _clearMwebCcRetry 歸零' },
    _popupDeferTimer:  { manual: 'handle：_clearPopupDefer（stop / activate 呼叫）' },
    _popupDeferSince:  { manual: '隨 _clearPopupDefer 歸零' },
    _skipLoggedForLang:{ manual: 'XHR listener 每次收到字幕時重設' },
    _activateSeq:      { manual: '啟動序號只增不歸零（啟動流程的過期判斷）' },
    _windowStartSeq:   { manual: '視窗啟動序號只增不歸零' },
    _overlayProf:      { manual: 'overlay 效能量測（Debug Bridge PROFILE_* 開關控制）' },
  };
  // 這些情境會讓「之前送出、還沒回來」的翻譯批次失效：世代 +1，所有 async 寫回點比對世代、
  // 失配即丟棄。spaNav 不在內——先前 active 時已由 stop +1；非 active 時沒有 in-flight 批次
  const YT_RESET_BUMPS_GEN = new Set(['sourceSwitch', 'cacheClear', 'stop']);
  const YT_RESET_SCOPES = new Set(['sourceSwitch', 'cacheClear', 'stop', 'spaNav', 'activate']);
  for (const def of Object.values(YT_RESET_TABLE)) {
    if (def.on) def.on = new Set(def.on.split(/\s+/).filter(Boolean));
  }

  function resetYtState(scope) {
    if (!YT_RESET_SCOPES.has(scope)) throw new Error(`resetYtState: unknown scope ${scope}`);
    const YT = SK.YT;
    if (YT_RESET_BUMPS_GEN.has(scope)) YT.captionSourceGen = (YT.captionSourceGen || 0) + 1;
    for (const [field, def] of Object.entries(YT_RESET_TABLE)) {
      if (def.on && def.on.has(scope)) YT[field] = def.init();
    }
  }
  SK._ytResetTable = YT_RESET_TABLE;  // 測試 seam

  SK.isYouTubePage = function isYouTubePage() {
    // m.youtube.com(行動版)v1.10.25 起支援:mweb 用同一套 html5 player 核心,
    // /api/timedtext XHR 格式同桌面(fmt=json3),#movie_player API 齊全(已 probe 實證)。
    // 差異點(CC 按鈕不存在 / SPA 事件名不同)在各依賴點以結構特徵 fallback 處理。
    // /live/<id>(直播 / 直播存檔分享連結)v2.0.87 起支援:server 端 200 不轉址、
    // SPA 也不改寫成 /watch(2026-08-06 probe 實證),頁面本體就是 watch 頁,
    // videoId 改在 path(見 getVideoIdFromUrl)
    return (location.hostname === 'www.youtube.com' || location.hostname === 'm.youtube.com')
      && (location.pathname.startsWith('/watch') || YT_LIVE_PATH_RE.test(location.pathname));
  };

  function normText(t) {
    return t.replace(/\s+/g, ' ').trim().toLowerCase();
  }

  // /live/<videoId> 路徑形態(videoId 字元集 = YouTube id 的 [A-Za-z0-9_-])。
  // 與 content-youtube-main.js 的 urlVid 抽取是同一份事實的雙實作
  //(MAIN world 隔離拿不到 __SK),改這裡必同步那邊
  const YT_LIVE_PATH_RE = /^\/live\/([A-Za-z0-9_-]{6,})/;

  function getVideoIdFromUrl() {
    const u = new URL(location.href);
    const v = u.searchParams.get('v');
    if (v) return v;
    const m = u.pathname.match(YT_LIVE_PATH_RE);
    return m ? m[1] : null;
  }

  async function getYtConfig() {
    if (SK.YT.config) return SK.YT.config;
    const saved = await browser.storage.sync.get(['ytSubtitle', 'displayMode']);
    // v2.0.85:字幕雙語對照與整頁「顯示模式」合併——bilingualMode 唯一來源是
    // displayMode === 'dual'(單一資料源,CLAUDE.md 工作流原則 §5)。舊版 popup toggle
    // 寫的 ytSubtitle.bilingualMode 殘留 key 一律忽略(spread 後強制覆寫)。
    SK.YT.config = {
      ...DEFAULT_YT_CONFIG,
      ...(saved.ytSubtitle || {}),
      bilingualMode: saved.displayMode === 'dual',
    };
    return SK.YT.config;
  }
  // 暴露給 spec 用(youtube-bilingual-displaymode 路徑 A regression 驗 displayMode 導出)
  SK._getYtConfig = getYtConfig;

  // ─── 時間字串轉 ms（TTML 格式 "HH:MM:SS.mmm"） ────────────

  function parseTimeToMs(timeStr) {
    if (!timeStr) return 0;
    const parts = timeStr.split(':');
    const secs = parts.reduce((acc, p) => acc * 60 + parseFloat(p || 0), 0);
    return Math.round(secs * 1000);
  }

  // ─── 字幕解析：JSON3（含時間戳）────────────────────────────

  // input 可為 JSON 字串(YouTube 路徑,XHR responseText)或已 parse 的 object
  // (Drive 路徑,background fetch 後已 res.json() 過)。
  //
  // opts.perLineTiming（ASR 軌用，v2.4.14）：同一 event 內多行各自推算獨立且嚴格遞增的 startMs。
  //   Why：YouTube ASR 軌的 json3 常以「兩行合一 event」滾動輸出（segs 只有一條、無
  //   tOffsetMs，例「controls on the right hand side. Yeah.\nFor example,」共用 tStartMs），
  //   舊做法兩行同 startMs → ASR 協定以 startMs 當片段身份（LLM 輸入 s / displayCues
  //   upsert key / 子批切分 / _findActiveCue 鄰接 clamp）全部撞名：子批邊界落在兩行之間時，
  //   前後兩批 LLM 各回一條 s 相同的 entry，後寫的 upsert 把前一句整句蓋掉（real-data
  //   uJKt432tWM4 5:42「putting all the controls on the right hand side」整句消失）；
  //   同批內兩行也只能合成一句（LLM 無法用相同 s 表達兩句），且第一行送 LLM 的 e 等於 s
  //   （零長度片段）。
  //   How：有 word-level tOffsetMs 時用各行第一個 seg 的 offset（真實 onset）；沒有時把
  //   [event start, min(下一 event start, start + dDurationMs)) 依行數等分——兩行事件的
  //   第二行實測誤差 < 0.6s（real-data 343759/345600 → 推算 345240），遠勝原本的 0 偏移。
  //   最後全軌做嚴格遞增保證（相同 startMs 的不同 event 也 +1ms 錯開），讓「startMs 唯一」
  //   成為 ASR 協定可依賴的不變量。非 ASR（人工字幕）不套用：兩行本就同時顯示，同 startMs
  //   語意正確，且 groupId 整組送翻依賴兩行落在同一視窗。
  //
  // opts.stripSoundTags（ASR 軌用，2026-11-30）：拿掉聲音敘述標記（見 _stripAsrSoundTags），
  //   拿掉後變空的行整行丟掉。放在解析層是因為 YouTube ASR 所有下游（LLM 智慧分句 / 滑動視窗 /
  //   本地分句 / 本地分句 + AI 替換 / overlay 原文顯示）與 Drive ASR 都只吃 parseJson3 的輸出，
  //   在這裡濾一次即全部路徑生效，不在各路徑各自過濾。人工字幕不套用（[笑] 這類標記可能是
  //   字幕作者刻意放的）。
  function parseJson3(input, opts) {
    const json = typeof input === 'string' ? JSON.parse(input) : input;
    const perLineTiming = !!(opts && opts.perLineTiming);
    const stripSoundTags = !!(opts && opts.stripSoundTags);
    const events = (json.events || []).filter(ev => ev && ev.segs);
    const segments = [];
    let groupCounter = 0;
    for (let i = 0; i < events.length; i++) {
      const ev = events[i];
      const full = ev.segs.map(s => s.utf8 || '').join('');
      // YouTube 以 \n 分隔同一 event 內的多行歌詞；DOM 每行獨立渲染為一個 .ytp-caption-segment
      // 拆行後分別建立條目，確保 normText 與 DOM 字幕對齊，避免落入 on-the-fly
      // preserveLineBreaks 開啟時，同一 event 的多行共用 groupId，供整組送翻
      // v1.10.46: 不做全軌文字 dedup——副歌歌詞 / [Music] 等重複行第二次以後若被丟，
      // 該行第二次出現的時段不在任何 rawSegments → non-ASR seek 到該視窗不送翻、
      // ASR displayCues 出現空窗。重複文字落到 captionMap 是同 key 覆寫，本來就安全。
      const lines = full.split('\n').map(l => l.trim()).filter(Boolean);
      // lineStarts 以「原始行」推算（_json3LineStarts 依 raw 行號對 tOffsetMs），聲音標記過濾
      // 在其後做，保留下來的行沿用自己原本的 onset
      const lineStarts = perLineTiming
        ? _json3LineStarts(ev, lines.length, events[i + 1])
        : lines.map(() => ev.tStartMs || 0);
      const kept = [];
      lines.forEach((line, k) => {
        const text = stripSoundTags ? _stripAsrSoundTags(line) : line;
        if (text) kept.push({ text, startMs: lineStarts[k] });
      });
      const groupId = kept.length > 1 ? groupCounter++ : null;
      for (const { text, startMs } of kept) {
        segments.push({ text, normText: normText(text), startMs, groupId });
      }
    }
    segments.sort((a, b) => a.startMs - b.startMs);   // stable sort：同 startMs 保留原順序
    if (perLineTiming) {
      for (let i = 1; i < segments.length; i++) {
        if (segments[i].startMs <= segments[i - 1].startMs) segments[i].startMs = segments[i - 1].startMs + 1;
      }
    }
    return segments;
  }

  // ASR 聲音敘述標記：半形 [Music] / [音樂] / [Applause]、全形 ［笑聲］、連續 ♪，連同前後空白
  // 一起拿掉（中間留一個空白避免前後單字黏在一起，最後 trim）。
  // 例外：髒話消音 [ __ ]（括號內只有空白 / 底線）保留——它佔的是句中一個詞的位置，拿掉會讓
  // 句子缺字（"this is so [ __ ] good" → "this is so good" 語意變了），交給 LLM 依上下文處理。
  const ASR_SOUND_TAG_RE = /\s*(?:\[(?![\s_]*\])[^\]]*\]|［[^］]*］|♪+)\s*/g;
  function _stripAsrSoundTags(line) {
    return String(line || '').replace(ASR_SOUND_TAG_RE, ' ').replace(/\s+/g, ' ').trim();
  }
  SK._stripAsrSoundTags = _stripAsrSoundTags;   // regression spec 直接驅動用

  // 同一 json3 event 內各行的 startMs（perLineTiming 用，詳見 parseJson3 註解）。
  //   1. word-level 格式：segs 各帶 tOffsetMs,'\n' 之後第一個 seg 的 offset = 該行 onset
  //   2. 行合一格式（segs 無 offset）：event 時段依行數等分
  function _json3LineStarts(ev, lineCount, nextEv) {
    const base = ev.tStartMs || 0;
    if (lineCount <= 1) return [base];
    // 1. word-level offset
    //   lines（呼叫端）是 split('\n') 後 trim + 過濾空行的結果，所以「第 k 個 \n」不等於
    //   「第 k 行」——event 開頭 / 中間有空行（"\nHello\nWorld"）時 raw 行號會跟 lines 索引
    //   錯位，把上一行的 onset 套到下一行。先把 raw 行號對映到過濾後索引（空行 → -1）。
    const rawLines = ev.segs.map(s => String(s.utf8 || '')).join('').split('\n');
    const lineIdxOfRaw = [];
    { let k = 0; for (const l of rawLines) lineIdxOfRaw.push(l.trim() ? k++ : -1); }
    const offsets = new Array(lineCount).fill(null);
    let rawIdx = 0;
    let nonEmptySeen = false;   // 行首空白 seg 不算 onset
    for (const seg of ev.segs) {
      const utf8 = String(seg.utf8 || '');
      const parts = utf8.split('\n');
      for (let p = 0; p < parts.length; p++) {
        if (p > 0) { rawIdx++; nonEmptySeen = false; }
        const lineIdx = lineIdxOfRaw[rawIdx];
        if (lineIdx == null || lineIdx >= lineCount) break;
        if (lineIdx < 0) continue;   // 空行：不是任何一行的 onset
        if (!nonEmptySeen && parts[p].trim()) {
          nonEmptySeen = true;
          if (offsets[lineIdx] == null && Number.isFinite(seg.tOffsetMs)) offsets[lineIdx] = seg.tOffsetMs;
        }
      }
    }
    if (offsets.slice(1).every(o => o != null)) {
      const starts = [base];
      for (let k = 1; k < lineCount; k++) starts.push(base + offsets[k]);
      return starts;
    }
    // 2. 等分 event 時段
    let spanEnd = Infinity;
    if (nextEv && Number.isFinite(nextEv.tStartMs) && nextEv.tStartMs > base) spanEnd = nextEv.tStartMs;
    if (Number.isFinite(ev.dDurationMs) && ev.dDurationMs > 0) spanEnd = Math.min(spanEnd, base + ev.dDurationMs);
    if (!Number.isFinite(spanEnd) || spanEnd - base < lineCount) spanEnd = base + lineCount;
    const starts = [];
    for (let k = 0; k < lineCount; k++) starts.push(base + Math.floor((spanEnd - base) * k / lineCount));
    return starts;
  }
  SK._json3LineStarts = _json3LineStarts;   // regression spec 直接驅動用

  // ─── 字幕解析：XML/TTML（含時間戳）────────────────────────

  function parseTtml(text) {
    const doc = new DOMParser().parseFromString(text, 'text/xml');
    const els = doc.querySelectorAll('text, p');
    const segments = [];
    for (const el of els) {
      const t = el.textContent.replace(/\n/g, ' ').replace(/\s+/g, ' ').trim();
      if (!t) continue;
      const begin = el.getAttribute('begin') || '0';
      const startMs = begin.includes(':') ? parseTimeToMs(begin) : parseInt(begin, 10) || 0;
      segments.push({ text: t, normText: normText(t), startMs });
    }
    return segments.sort((a, b) => a.startMs - b.startMs);
  }

  // ─── 自動偵測格式並解析 ────────────────────────────────────

  function parseCaptionResponse(responseText, opts) {
    if (!responseText) return [];
    try { return parseJson3(responseText, opts); } catch (_) {}
    try { return parseTtml(responseText); } catch (_) {}
    return [];
  }

  // ─── v1.3.12: MAIN world XHR 攔截結果接收 ────────────────────
  // content-youtube-main.js 的 monkey-patch 攔截 YouTube 播放器自己的 /api/timedtext 請求，
  // 把 responseText 以 CustomEvent 傳進 isolated world。
  //
  // 為什麼不主動 fetch：YouTube 的 /api/timedtext URL 含 exp=xpv 實驗旗標，
  // 所有主動 fetch（包含 MAIN world same-origin、service worker、isolated world）
  // 都會得到 HTTP 200 但 body 為空——必須由播放器自己帶 POT 發出請求，我們攔截它的 response。

  // v1.10.46: 字幕來源失效 → 清空全部視窗簿記與譯文，bump generation 讓 in-flight
  // 舊軌批次完成後不得標 translatedWindows（translateWindowFrom 內世代比對）。
  // 呼叫點：XHR listener 偵測到來源身份變更 / chooser 'switch' 主動切軌。
  function _resetCaptionSourceBookkeeping(reason, extra) {
    const YT = SK.YT;
    resetYtState('sourceSwitch');  // 歸零欄位與世代 +1 見 YT_RESET_TABLE
    SK.sendLog('info', 'youtube', `caption source bookkeeping reset (${reason})`, {
      gen: YT.captionSourceGen, ...(extra || {}),
    });
  }

  window.addEventListener('shinkansen-yt-captions', async (e) => {
    const { url, responseText } = e.detail || {};
    if (!responseText) return;

    // 2026-09-14（code review §8 runtime 驗證）：SPA 切影片後，前一支影片的 timedtext
    // XHR 仍可能完成（cage 實測：舊片 XHR 在 yt-navigate-start 後 31ms 才 loadend，
    // 此時 location 已是新片）。下方 sourceId 用「當前 URL 的 videoId」組身份 →
    // 舊片字幕被當成新片來源收下、立即對舊片內容發翻譯批次（實測多打一筆 Gemini
    // 請求記在新片名下）；若落在 yt-navigate-finish 的 SPA reset 之後，舊片的
    // translatedWindows 還會讓新片同時段視窗被誤跳過。timedtext URL 自帶 v=<videoId>，
    // 與 URL videoId 不符即為 stale 回應，一律忽略（兩者任一取不到時不擋，維持舊行為）。
    {
      let _xhrVideoId = null;
      try { _xhrVideoId = new URL(url, location.href).searchParams.get('v'); } catch (_) {}
      const _urlVideoId = getVideoIdFromUrl();
      if (_xhrVideoId && _urlVideoId && _xhrVideoId !== _urlVideoId) {
        SK.sendLog('info', 'youtube', 'XHR captions ignored (stale videoId)', {
          xhrVideoId: _xhrVideoId, urlVideoId: _urlVideoId,
        });
        return;
      }
    }

    // ASR 軌先從 URL 判定，parse 時套 perLineTiming（多行 event 各行獨立 startMs）與
    // stripSoundTags（拿掉 [Music] 等聲音敘述），見 parseJson3
    let _isAsrUrl = false;
    try { _isAsrUrl = new URL(url, location.href).searchParams.get('kind') === 'asr'; } catch (_) {}
    const segments = parseCaptionResponse(responseText, { perLineTiming: _isAsrUrl, stripSoundTags: _isAsrUrl });
    if (segments.length === 0) return;

    const YT = SK.YT;
    // D' 模式偵測：URL 含 kind=asr 即為 YouTube 自動產生字幕，
    // 走「LLM 自由合句 + 時間戳對齊」路徑(timestamp mode)
    // 而非逐條翻譯——後者對 1-3 字短條無法產生有意義譯文。
    // v1.8.40: 順便抓 lang 參數,讓 translateWindowFrom 能判斷字幕原語言。
    //          字幕本身是繁中(zh-Hant / zh-TW / zh-HK / zh-MO)就 skip 翻譯。
    try {
      const u = new URL(url, location.href);
      YT.isAsr = u.searchParams.get('kind') === 'asr';
      // v2.0.81(review C4): YouTube 自動翻譯軌 URL 是 lang=<原軌>&tlang=<翻譯目標>
      // (真實 probe:lang=en&tlang=zh-Hant),body 已是 tlang 語言——語言身份以
      // tlang 為準。只看 lang 的舊行為兩處都錯:(a) sourceId 與原軌相同,mid-session
      // 切自動翻譯軌不觸發 _resetCaptionSourceBookkeeping,舊軌 translatedWindows /
      // captionMap 殘留;(b) already-in-target skip 判斷看到 'en',把已是 target
      // 語言的字幕再送 Gemini 翻一次(燒 token 翻自己)。
      YT.captionLang = u.searchParams.get('tlang') || u.searchParams.get('lang') || null;
    } catch (_) {
      YT.isAsr = false;
      YT.captionLang = null;
    }
    // v1.10.46: 來源身份比對——使用者手動切 CC 軌（雙語流程官方指引就是教這樣切）時，
    // 舊軌的 translatedWindows 純時間 key 會讓新軌在已翻視窗被誤跳過（完全不翻）、
    // 舊軌譯文 / displayCues 殘顯。身份變更即重置；同軌 re-fetch 身份相同不受影響。
    const _sourceId = `${getVideoIdFromUrl() || ''}|${YT.captionLang || ''}|${YT.isAsr ? 'asr' : 'manual'}`;
    if (YT.captionSourceId && YT.captionSourceId !== _sourceId) {
      _resetCaptionSourceBookkeeping('source switched', { from: YT.captionSourceId, to: _sourceId });
    }
    YT.captionSourceId = _sourceId;
    YT.rawSegments = segments;
    // v1.8.40: 換影片/換字幕來源時 reset skip-log 旗標,避免跨影片不再 log skip 原因
    YT._skipLoggedForLang = false;
    // G 路徑:翻譯啟動時才 enable hiding mode + 預建 overlay 容器,
    //         避免使用者啟動翻譯瞬間還看到原生英文字幕跳動。
    //         翻譯未啟動(YT.active=false)時不碰原生字幕。
    if (YT.active) {
      const cfg = YT.config || await getYtConfig();
      if (YT.isAsr) _ensureOverlay();
      _applyBilingualMode(cfg.bilingualMode === true);
    }
    const lastMs = segments[segments.length - 1]?.startMs ?? 0;
    SK.sendLog('info', 'youtube', 'XHR captions captured', {
      segmentCount: segments.length,
      lastMs,
      isAsr: YT.isAsr,
      captionLang: YT.captionLang,
      urlSnippet: url ? url.substring(url.indexOf('/api/timedtext'), Math.min(url.length, url.indexOf('/api/timedtext') + 60)) : '',
    });

    if (YT.active && !YT.ccPaused) {
      // translateYouTubeSubtitles 已啟動但在等待（rawSegments 剛被填入）
      // 直接觸發當前視窗的翻譯
      if (!YT.config) await getYtConfig();
      _debugUpdate(`XHR 攔截 ${segments.length} 條字幕（至 ${Math.round(lastMs / 1000)}s），開始翻譯`);
      _restartFromCurrentPosition('captions-arrived');
    }
  });

  // ─── 播放位置：單一讀取點 ─────────────────────────────────
  // 正片時間軸上的目前播放位置（ms）。讀不到可信的值時回 null：
  //   - 沒有 <video>
  //   - 廣告播放中（廣告與正片共用同一個 <video>，currentTime 是廣告自己的時間，照它決定
  //     翻哪個視窗 / 顯示哪條 cue 都會錯）
  // 所有「依播放位置做決定」的地方一律走這裡，不直接讀 video.currentTime——歷史上只有 overlay
  // 與 timeupdate 兩處守了廣告，其餘（字幕資料到達、拖進度條、CC 重開、清快取、批次大小）
  // 都拿廣告的時間去算，片頭廣告期間字幕資料一到就翻錯視窗，廣告結束後正片開頭反而沒譯文。
  // video 參數：不傳 = 目前掛監聽的 video，沒有就找頁面上的；明確傳 null = 視為沒有 video
  function _contentTimeMs(video = SK.YT.videoEl || _getVideoEl()) {
    if (!video) return null;
    if (_isAdPlaying()) return null;
    const t = Number(video.currentTime);
    return Number.isFinite(t) ? t * 1000 : null;
  }
  SK._ytContentTimeMs = _contentTimeMs;   // regression spec 用

  // ─── 從目前播放位置（重新）啟動翻譯：單一入口 ───────────────
  // 字幕資料剛到 / 啟動時已有字幕 / 拖進度條 / CC 重開 / 清快取後，做的是同一件事：把翻譯
  // 起點對齊「目前播放位置所在的視窗」並立刻翻那個視窗。原本五處各抄一份，細節各自 drift
  // （有的不重設 translatedUpToMs、有的不看視窗是否已翻就顯示「翻譯中…」、都不看廣告）。
  // 呼叫端只負責自己的前置條件（active / ccPaused / 有沒有字幕資料）。
  // 廣告播放中播放位置不可信 → 不啟動，記 _restartAfterAd，廣告結束後第一次 timeupdate 補做
  // （onVideoTimeUpdate）。回傳 translateWindowFrom 的 promise；延後時回 null
  function _restartFromCurrentPosition(reason) {
    const YT = SK.YT;
    if (_isAdPlaying()) {
      if (!YT._restartAfterAd) SK.sendLog('info', 'youtube', 'restart deferred until ad ends', { reason });
      YT._restartAfterAd = true;
      return null;
    }
    YT._restartAfterAd = false;
    const currentMs = _contentTimeMs() ?? 0;   // 沒有 <video>（播放器還沒掛）→ 從頭
    const config = YT.config || DEFAULT_YT_CONFIG;
    const windowSizeMs = (config.windowSizeS || 30) * 1000;
    const windowStartMs = Math.floor(currentMs / windowSizeMs) * windowSizeMs;
    // 不論向前或向後一律重設翻譯起點（translateWindowFrom 會再推到視窗終點；已翻視窗直接跳過）
    YT.translatedUpToMs = windowStartMs;
    _debugUpdate(`${reason} → 翻譯起點 ${Math.round(windowStartMs / 1000)}s`);
    // 尚未翻譯的視窗才顯示「翻譯中…」；畫面已有譯文 / 字幕本來就是目標語言也不顯示
    if (!YT.translatedWindows.has(windowStartMs) && _shouldShowTranslatingStatus()) {
      showCaptionStatus(SK.t('yt.status.translating'));
    }
    return translateWindowFrom(windowStartMs);
  }
  SK._ytRestartFromCurrentPosition = _restartFromCurrentPosition;   // regression spec 用

  // ─── 強制重載字幕（CC toggle）────────────────────────────────
  // rawSegments=0 時，CC 字幕資料可能已存在 YouTube 播放器記憶體中，
  // 不會重新發出 /api/timedtext XHR。
  // 解法：把 CC 按鈕關掉再打開，強迫播放器重新抓一次字幕，讓 monkey-patch 有機會攔截。
  //
  // v1.6.20 A 路徑:CC 關著時自動點開(使用者勾「自動翻譯字幕」即代表想看翻譯,
  //                直接幫他開 CC)。每 session 只自動開一次,使用者後續手動關 CC 我們不再補開。

  // ─── isolated↔main bridge request helper ─────────────────────
  // dispatch eventName → 等 resultEventName 回事件；timeoutMs 內沒回 resolve null。
  // 送出的 detail 一律 JSON.stringify 成字串：Firefox 的 isolated→main object detail
  // 被 Xray 安全模型擋下（main 端讀屬性直接 throw Permission denied），primitive
  // 字串跨 compartment 可讀；Chrome 行為不變（main 端雙格式相容讀，見
  // content-youtube-main.js parseBridgeDetail）。回程（main→isolated）的 object
  // detail 兩瀏覽器都可讀（content script 有 Xray vision），不需轉字串。
  function bridgeRequest(eventName, resultEventName, detail, timeoutMs) {
    return new Promise((resolve) => {
      const handler = (e) => {
        window.removeEventListener(resultEventName, handler);
        clearTimeout(timer);
        resolve(e?.detail || null);
      };
      const timer = setTimeout(() => {
        window.removeEventListener(resultEventName, handler);
        resolve(null);
      }, timeoutMs);
      window.addEventListener(resultEventName, handler);
      window.dispatchEvent(new CustomEvent(eventName, detail == null ? undefined : { detail: JSON.stringify(detail) }));
    });
  }

  // mweb(m.youtube.com)CC control bridge 呼叫:沒有 .ytp-subtitles-button 可點,
  // 改走 MAIN world 的 #movie_player captions module API(content-youtube-main.js)。
  // 回傳 { op, ok, ccOn, error };bridge 沒回(理論上不會)以 timeout 保底。
  // extra：隨請求多帶的欄位（目前只有 enable 用的 track，見 _pickTrackForCcEnable）
  async function _ccControlViaBridge(op, timeoutMs = 2000, extra) {
    const res = await bridgeRequest('shinkansen-yt-cc-control', 'shinkansen-yt-cc-control-result', { op, ...(extra || {}) }, timeoutMs);
    return res || { op, ok: false, error: 'bridge-timeout' };
  }

  // ─── player response 查詢：單一入口 ───────────────────────────
  // 向 MAIN world（content-youtube-main.js）要目前影片的字幕軌 / 音軌資訊，並把「這份回應是不是
  // 目前網址這支影片的」一併判好。原本選軌與「有沒有字幕」的早期判定各寫一套查詢，判斷回應
  // 新不新鮮的條件也各寫各的。這裡只查一次、只回事實，要不要重查由呼叫端決定（本函式不重查）：
  //   responded    — bridge 有沒有回（timeoutMs 內沒回 = false；非 YouTube 的測試頁沒有 bridge）
  //   available    — 播放器的 player response 讀不讀得到
  //   videoIdState — 'match'（與網址的影片相同）/ 'mismatch'（SPA 換片或廣告期間拿到別支影片的
  //                  資料）/ 'unknown'（任一邊取不到影片 id）
  // 兩個呼叫端對 'unknown' 的取捨不同，刻意保留：選軌只擋 'mismatch'（取不到 id 時照用）；
  // 「沒有字幕」的判定影響較大（會彈提示並停止催字幕），必須 'match' 才採信。
  async function _queryPlayerResponse(timeoutMs) {
    const detail = await bridgeRequest('shinkansen-yt-query-player-response', 'shinkansen-yt-player-response', null, timeoutMs);
    const currentVideoId = getVideoIdFromUrl();
    const videoIdState = !(detail && detail.videoId && currentVideoId) ? 'unknown'
      : (detail.videoId === currentVideoId ? 'match' : 'mismatch');
    return {
      detail,
      responded: !!detail,
      available: !!(detail && detail.playerResponseAvailable),
      videoIdState,
      currentVideoId,
    };
  }
  SK._ytQueryPlayerResponse = _queryPlayerResponse;   // regression spec 用

  // 自動開 CC 時該開哪一條軌：用與啟動時相同的選軌規則（_chooseBestCaptionTrack）算一次，
  // 交給 MAIN world 的 enable。回 null = 不指定（沿用「第一條可用軌」）：使用者關掉了
  // 「優先使用原始字幕軌」、拿不到可信的 player response、或選軌規則沒有結論。
  async function _pickTrackForCcEnable() {
    if (SK.YT.config?.preferOriginalTrack === false) return null;
    try {
      const q = await _queryPlayerResponse(1500);
      if (!q.available || q.videoIdState === 'mismatch') return null;
      const { targetLanguage } = await browser.storage.sync.get('targetLanguage');
      const decision = _chooseBestCaptionTrack(
        q.detail.captionTracks, null, SK.resolveTargetLanguage(targetLanguage), _chooserHintsFrom(q.detail));
      const t = decision && decision.track;
      if (!t || !t.languageCode) return null;
      return { languageCode: t.languageCode, kind: t.kind || '' };
    } catch (_) {
      return null;
    }
  }

  // auto-CC 有界重試：CC 操作可能落在廣告播放期間（SPA 切片 / 初載都可能先跑
  // 廣告)——此時 enable 會吃 stale-player-response / no-caption-track、reload 作用在
  // 廣告 player 上,廣告結束後沒人補開 CC → 管線靜默卡死(sim 實測:SPA 切片到帶
  // 廣告影片,字幕永遠不出現)。解法:只要 active 且 rawSegments 還是 0,每 3s 清
  // _autoCcToggled 再跑一次 forceSubtitleReload,上限 20 次(60s,蓋過常見廣告長度)。
  // rawSegments 一進來(timedtext 攔到)重試自然停止;stop / SPA reset 清 timer。
  // v1.10.46: 機制平台共用——桌面（.ytp-subtitles-button）路徑各分支結尾同樣排重試，
  // bridge 確認有字幕但 5s 沒 XHR（tick5）也排；函式名保留 Mweb 前綴是歷史緣由。
  // 廣告播放中不動 CC、也不扣次數：重試額度是留給「廣告結束後播放器還沒發字幕請求」用的。
  // 廣告期間照打的話，超過一分鐘的片頭廣告會把 20 次用完（每 3 秒對著廣告把 CC 關了再開），
  // 正片開始時已經沒有人再催字幕；額度用完的收尾還會誤報「沒有字幕」。
  // 遇廣告時 timer 照排（每 3 秒回頭看一次），只是不做事——廣告一結束下一次就真的重試
  const MWEB_CC_RETRY_MS = 3000;
  const MWEB_CC_MAX_RETRIES = 20;

  function _scheduleMwebCcRetry() {
    const YT = SK.YT;
    if (YT._mwebCcRetryTimer) return; // 已有排程,不重複
    if ((YT._mwebCcRetries || 0) >= MWEB_CC_MAX_RETRIES) return;
    YT._mwebCcRetryTimer = setTimeout(() => {
      YT._mwebCcRetryTimer = null;
      if (!YT.active || YT.rawSegments.length > 0) return; // 已停止 / 字幕已到 → 不再試
      if (_isAdPlaying()) { _scheduleMwebCcRetry(); return; } // 廣告中：原地延後，不扣次數
      YT._mwebCcRetries = (YT._mwebCcRetries || 0) + 1;
      YT._autoCcToggled = false; // 允許 enable 分支再跑(廣告期間那次不算數)
      SK.sendLog('info', 'youtube', 'mweb CC retry', { attempt: YT._mwebCcRetries });
      forceSubtitleReload();
    }, MWEB_CC_RETRY_MS);
  }

  function _clearMwebCcRetry() {
    const YT = SK.YT;
    if (YT._mwebCcRetryTimer) {
      clearTimeout(YT._mwebCcRetryTimer);
      YT._mwebCcRetryTimer = null;
    }
    YT._mwebCcRetries = 0;
  }

  // issue #68（2026-09-30）：播放器 popup（齒輪設定選單 / 右鍵選單等 .ytp-popup）開著時，
  // 程式化點 CC 按鈕（或 API 重載 captions module）會讓 YouTube 把 popup 收掉——使用者正要
  // 選畫質 / 播放速度就被關掉；autoTranslate 預設開，且字幕沒到前每 3s 重試一次，等於選單
  // 一分鐘內反覆被關（probe-yt-gear-menu.js 實測：觸發後 +1.0s 選單關閉，之後每 3s 一次）。
  // 結構性通則（§8）：播放器內任一 .ytp-popup 正在顯示（display ≠ none 且非 aria-hidden）=
  // 使用者正在跟播放器 UI 互動 → 延後重載，每 POPUP_POLL_MS 回頭看，popup 收起才真的跑。
  // 等待 POPUP_WAIT_MAX_MS 後放行一次並歸零計時（避免使用者一直開著選單讓字幕永遠不啟動）；
  // 放行後若選單仍開著，下一次重載再從零等起——所以這是「週期」不是一次性上限：選單一直開著
  // 時字幕約每 POPUP_WAIT_MAX_MS + 一次重試重載一次。刻意如此：改成「超時後不再讓位」會讓
  // 每次 POPUP_POLL_MS 重試都重載，比每分鐘一次更糟（2026-10-07 code review §4.6 評估後維持）。
  // stop / 新影片 reset 清 timer。
  // 播放器外的浮層（2026-12-24 商店評論回報）：影片下方「儲存」「⋯」等選單是頁面層的
  // tp-yt-iron-dropdown，不在 #movie_player 內；點 CC 對它們而言是「點了選單外」，一樣會被收掉
  // （真實頁面實測 +64ms）。關閉時元件自帶 display:none + aria-hidden，判準與 .ytp-popup 相同。
  // 「分享」這類 tp-yt-paper-dialog 對話框實測不會被 CC 點擊關掉，刻意不列入——列了只會讓字幕白等。
  const POPUP_POLL_MS = 500;
  const POPUP_WAIT_MAX_MS = 60000;

  function _isPopupOpen() {
    const player = _getPlayerRoot();
    const popups = [
      ...(player ? player.querySelectorAll('.ytp-popup') : []),
      ...document.querySelectorAll('tp-yt-iron-dropdown'),
    ];
    for (const el of popups) {
      if (el.getAttribute('aria-hidden') === 'true') continue; // 收合動畫中 = 已關
      if (!el.getClientRects().length) continue; // 自己或祖先 display:none（SPA 藏起來的舊頁面）= 沒顯示
      return true;
    }
    return false;
  }

  // 回傳 true = 本次 forceSubtitleReload 已延後（呼叫端直接 return）
  function _deferReloadWhilePopupOpen() {
    const YT = SK.YT;
    if (YT._popupDeferTimer) return true; // 已在等 popup 收起，不重複排
    if (!_isPopupOpen()) { YT._popupDeferSince = 0; return false; }
    if (!YT._popupDeferSince) {
      YT._popupDeferSince = Date.now();
      SK.sendLog('info', 'youtube', 'forceSubtitleReload deferred: popup open');
    } else if (Date.now() - YT._popupDeferSince > POPUP_WAIT_MAX_MS) {
      SK.sendLog('info', 'youtube', 'forceSubtitleReload: popup open too long, proceeding anyway');
      YT._popupDeferSince = 0;
      return false;
    }
    YT._popupDeferTimer = setTimeout(() => {
      YT._popupDeferTimer = null;
      // 等選單收起的期間字幕已經到了（使用者自己開了 CC / 播放器自己發了字幕請求）→ 不必再重載。
      // 原本只看 active：回頭時照樣把 CC 關了再開，已在顯示的字幕閃一下、又多打一次字幕請求
      if (!YT.active || YT.rawSegments.length > 0) { YT._popupDeferSince = 0; return; }
      forceSubtitleReload();
    }, POPUP_POLL_MS);
    return true;
  }

  function _clearPopupDefer() {
    const YT = SK.YT;
    if (YT._popupDeferTimer) {
      clearTimeout(YT._popupDeferTimer);
      YT._popupDeferTimer = null;
    }
    YT._popupDeferSince = 0;
  }

  // 關掉 CC（若開著）。桌面點 .ytp-subtitles-button；mweb 沒按鈕走 bridge 'disable'
  async function _turnOffCcIfOn() {
    // 與 forceSubtitleReload 同一個守門：選單開著先等。等待期間換片或字幕翻譯又啟動 → 放棄，
    // 不可拿上一支影片的判定去關新影片的 CC
    const videoId = getVideoIdFromUrl();
    const since = Date.now();
    while (_isPopupOpen() && Date.now() - since <= POPUP_WAIT_MAX_MS) {
      await new Promise(r => setTimeout(r, POPUP_POLL_MS));
      if (SK.YT.active || getVideoIdFromUrl() !== videoId) return;
    }
    const btn = document.querySelector('.ytp-subtitles-button');
    if (btn) {
      if (btn.getAttribute('aria-pressed') === 'true') {
        btn.click();
        SK.sendLog('info', 'youtube', 'CC turned off (no target-language caption for target-language video)');
      }
      return;
    }
    const res = await _ccControlViaBridge('disable');
    SK.sendLog(res.ok ? 'info' : 'warn', 'youtube', 'CC disable via bridge', { ok: res.ok, error: res.error || null });
  }

  async function forceSubtitleReload() {
    if (_deferReloadWhilePopupOpen()) return; // issue #68：播放器 / 頁面選單開著就先不動 CC
    // 廣告播放中不動 CC（開的會是廣告自己的字幕、重載也只作用在廣告上）：改排重試，
    // 廣告結束後由重試接手（重試在廣告期間不扣次數，見 _scheduleMwebCcRetry）
    if (_isAdPlaying()) {
      SK.sendLog('info', 'youtube', 'forceSubtitleReload deferred: ad playing');
      _scheduleMwebCcRetry();
      return;
    }
    const btn = document.querySelector('.ytp-subtitles-button');
    if (!btn) {
      // 結構特徵 fallback:CC 按鈕不存在(mweb 播放器 UI 沒有此按鈕)→ player API 路徑。
      // 邏輯對齊下方按鈕路徑:CC 關 → 自動開啟;CC 開 → 強迫重發 XHR。
      // 每個分支結束都排一次有界重試(見 _scheduleMwebCcRetry 註解,擋廣告時序)。
      const status = await _ccControlViaBridge('status');
      if (!status.ok) {
        SK.sendLog('warn', 'youtube', 'forceSubtitleReload: no CC button + bridge status failed', {
          error: status.error,
        });
        _scheduleMwebCcRetry();
        return;
      }
      if (!status.ccOn) {
        if (SK.YT._autoCcToggled) {
          SK.sendLog('info', 'youtube', 'forceSubtitleReload(api): CC off + already auto-toggled, skip');
          return;
        }
        SK.YT._autoCcToggled = true;
        const _enableTrack = await _pickTrackForCcEnable();
        const res = await _ccControlViaBridge('enable', 2000, _enableTrack ? { track: _enableTrack } : null);
        SK.sendLog(res.ok ? 'info' : 'warn', 'youtube', 'forceSubtitleReload(api): auto-enable CC', {
          ok: res.ok, error: res.error || null,
          wantLang: _enableTrack?.languageCode || null, wantKind: _enableTrack ? _enableTrack.kind : null,
        });
        _scheduleMwebCcRetry();
        return;
      }
      const res = await _ccControlViaBridge('reload');
      SK.sendLog(res.ok ? 'info' : 'warn', 'youtube', 'forceSubtitleReload(api): reload captions module', {
        ok: res.ok, error: res.error || null,
      });
      _scheduleMwebCcRetry();
      return;
    }
    const isOn = btn.getAttribute('aria-pressed') === 'true';
    if (!isOn) {
      // A 路徑:CC 沒開 → 主動點一次開啟。每 session 只開一次,尊重使用者後續手動關。
      if (SK.YT._autoCcToggled) {
        SK.sendLog('info', 'youtube', 'forceSubtitleReload: CC off + already auto-toggled, skip');
        return;
      }
      SK.sendLog('info', 'youtube', 'forceSubtitleReload: CC off, auto-clicking to open');
      SK.YT._autoCcToggled = true;
      btn.click();
      _scheduleMwebCcRetry(); // v1.10.46: 有界重試平台共用——廣告期點開沒效時 3s 後再催（見 _scheduleMwebCcRetry 註解）
      return;
    }
    SK.sendLog('info', 'youtube', 'forceSubtitleReload: toggling CC to force new XHR');
    btn.click(); // 關閉 CC → 播放器清空字幕狀態
    await new Promise(r => setTimeout(r, 200));
    if (SK.YT.active) btn.click(); // 重新開啟 CC → 播放器重新抓字幕，觸發 /api/timedtext XHR
    _scheduleMwebCcRetry(); // v1.10.46: 同上，toggle 落在廣告期沒觸發 XHR 時繼續有界催
  }

  // ─── 翻譯單位建構（preserveLineBreaks 模式用）────────────
  // preserve=false：每條 segment 各自一個單位（現有行為）
  // preserve=true ：同一 groupId 的 segment 合成一個單位，以空格串接後整組送翻
  //   （不用 \n 串接，避免 LLM 誤輸出 literal \n 字串進譯文）
  //   翻完後第一個 key 存完整合併譯文，其餘 key 存空字串讓 DOM segment 視覺消失

  function buildTranslationUnits(segs, preserve) {
    if (!preserve) {
      return segs.map(s => ({ text: s.text, keys: [s.normText] }));
    }
    const units = [];
    let i = 0;
    while (i < segs.length) {
      const seg = segs[i];
      if (seg.groupId != null) {
        // 收集所有相鄰且 groupId 相同的 segment
        const group = [seg];
        let j = i + 1;
        while (j < segs.length && segs[j].groupId === seg.groupId) {
          group.push(segs[j]);
          j++;
        }
        units.push({ text: group.map(s => s.text).join(' '), keys: group.map(s => s.normText) });
        i = j;
      } else {
        units.push({ text: seg.text, keys: [seg.normText] });
        i++;
      }
    }
    return units;
  }

  // ─── ASR 模式視窗翻譯(D',timestamp mode) ─────
  //
  // 輸入 windowSegs 的每條 segment 只有 startMs(YouTube ASR 不給 dur)。
  // 我們以「下一條 startMs」當作本條的 endMs;子批最後一條查 YT.rawSegments 的真實
  // 後繼片段起點(cap +ASR_LAST_CUE_MAX_EXTEND_MS 防長靜默 linger),整軌最後一條
  // 才用 startMs + SK.ASR_LAST_CUE_FALLBACK_MS 保守值。
  // LLM 收到緊湊 JSON 陣列,自由合句後回傳同格式陣列。
  //
  // 解析容錯:LLM 可能用 ```json fence 包,先剝;陣列驗證規則——
  //   1. 每個 entry 的 s 必須等於某條原始 segment 的 startMs(否則該 entry 丟棄)
  //   2. e 完全不採信,顯示區間由「有效 entries 依 s 排序後的時間軸分割」決定:
  //      entry i 涵蓋 [s_i, s_{i+1}),最後一個 entry 涵蓋到子批末片段的真實後繼起點。
  //      real-data 校準(2026-07-12,gemini-3.1-flash-lite × 真實 ASR 軌 69 entries):
  //      e 值 100% 是合法輸入值,但 ~4% 挑到「句中片段」而非句尾片段的 e →
  //      句尾 2-4s 字幕提早消失 + 尾片段 uncovered;偶發 s 幻覺(~1.4%)整句被丟。
  //      以片段時間軸為單一資料源分割,LLM 的 e 不再影響顯示。
  // captionMap 寫入慣例:該 entry 分割區間內所有 windowSegs → 第一條 normText 存譯文,
  // 其餘存空字串(視覺等同合併成單行,跟 buildTranslationUnits preserve=true 慣例一致)。

  function _stripJsonFence(s) {
    if (!s) return s;
    const m = s.match(/```(?:json)?\s*\n?([\s\S]*?)\n?```/);
    if (m) return m[1].trim();
    return s.trim();
  }

  // v2.0.54: 批次末片段的顯示終點(YT 子批 / Drive 批次 / heuristic 視窗尾組共用)。
  // 原本一律 lastStartMs + FALLBACK(1500ms),但真實 ASR 相鄰片段間隔中位數 ~1.7s
  // (p90 2.6s),固定 1500 讓每個子批的最後一句系統性提早消失(real-data:32% 短收 >1s)。
  // 改查 rawSegments 真實後繼片段起點;cap +MAX_EXTEND 防止把長靜默(音樂/停頓)
  // 也算進顯示時間;整軌最後一片段(無後繼)才退回 FALLBACK。
  function _asrBatchEndMs(lastStartMs, rawSegments) {
    const next = (rawSegments || []).find(s => s && s.startMs > lastStartMs);
    if (next) return Math.min(next.startMs, lastStartMs + SK.ASR_LAST_CUE_MAX_EXTEND_MS);
    return lastStartMs + SK.ASR_LAST_CUE_FALLBACK_MS;
  }

  // v2.0.54: ASR JSON 協定 entry → 顯示時間軸解析(YT _runAsrSubBatch 與 Drive
  // _runOneBatchLlm 共用,避免同協定雙實作 drift)。取代舊 _normalizeAsrEntry 的
  // 逐條驗證:改以「片段時間軸」為單一資料源做分割。
  //   - s 必須等於某條原始 segment 的 startMs(LLM 幻覺時間戳防禦,同舊規則)
  //   - e 完全不採信:有效 entries 依 s 排序去重(同 s 後者覆蓋前者,對齊
  //     _upsertDisplayCue 同 startMs upsert 語意)後,entry i 的顯示區間 =
  //     [s_i, s_{i+1});最後一個 entry 到 batchEndMs
  //   - s 是幻覺值但落在批次時間範圍內 → 不顯示該 entry,但把該 s 當保守邊界
  //     (cap 前一 entry 的 endMs):LLM 認為那裡有新句子開始,寧可留空窗給
  //     heuristic cue / 空白,也不讓前一句的譯文 linger 蓋到下一句語音上
  //   - 例外（漏段防護）：entry 自己宣告的結束點（e）與下一個 entry 的起點之間，還有
  //     ASR_LLM_GAP_MIN_SEGS 個以上片段、且相隔 ASR_LLM_GAP_MIN_MS 以上沒有任何 entry
  //     認領 = 模型漏掉了中間一段。這時不把前一句拉長蓋過去，顯示區間收在它自己宣告的 e：
  //     那段留給本地分句的 cue（progressive 模式本來就墊著）或留白。原本一律拉到下一個
  //     entry 的起點 → 一句譯文掛到最長約 30 秒、中間講的內容沒有對應譯文，而且
  //     replaceRange 會把那段原本好的本地分句 cue 一併清掉。
  //     門檻刻意高於「e 挑到句中片段」的正常誤差（實測只差句尾 2–4 秒、幾個片段），
  //     那種情況維持不採信 e。
  // 回 { cues: [{startMs, endMs, text}...] 依 startMs 排序, droppedCount, gapCount }。
  SK.ASR_LLM_GAP_MIN_SEGS = 8;
  SK.ASR_LLM_GAP_MIN_MS = 10000;
  function _resolveAsrEntryTimeline(entries, subSegs, batchEndMs) {
    const startMsSet = new Set(subSegs.map(seg => seg && seg.startMs));
    const spanStart = subSegs[0] ? subSegs[0].startMs : 0;
    const valid = [];
    const caps = [];
    let droppedCount = 0;
    for (const entry of entries) {
      const s = Number(entry.s);
      const text = String(entry.t || '').trim();
      if (!Number.isFinite(s) || !text) { droppedCount++; continue; }
      if (!startMsSet.has(s)) {
        droppedCount++;
        if (s > spanStart && s < batchEndMs) caps.push(s);
        continue;
      }
      valid.push({ s, text, e: Number(entry.e) });
    }
    valid.sort((a, b) => a.s - b.s);
    const dedup = [];
    for (const v of valid) {
      if (dedup.length && dedup[dedup.length - 1].s === v.s) dedup[dedup.length - 1] = v;
      else dedup.push(v);
    }
    caps.sort((a, b) => a - b);
    const cues = [];
    let gapCount = 0;
    for (let i = 0; i < dedup.length; i++) {
      const cur = dedup[i];
      const nextS = i + 1 < dedup.length ? dedup[i + 1].s : batchEndMs;
      const cap = caps.find(c => c > cur.s && c < nextS);
      let endMs = cap != null ? cap : nextS;
      // 漏段防護：自己宣告的 e 到 endMs 之間還有一大段沒人認領的片段 → 收在 e
      if (Number.isFinite(cur.e) && cur.e > cur.s && cur.e < endMs
          && endMs - cur.e >= SK.ASR_LLM_GAP_MIN_MS) {
        let unclaimed = 0;
        for (const seg of subSegs) {
          if (seg && seg.startMs >= cur.e && seg.startMs < endMs) unclaimed++;
        }
        if (unclaimed >= SK.ASR_LLM_GAP_MIN_SEGS) { endMs = cur.e; gapCount++; }
      }
      if (endMs <= cur.s) continue; // 防禦:batchEndMs 異常小時不產生零長度 cue
      cues.push({ startMs: cur.s, endMs, text: cur.text });
    }
    return { cues, droppedCount, gapCount };
  }

  function _parseAsrResponse(text) {
    const stripped = _stripJsonFence(text);
    // 從第一個 [ 開始 parse(防止 LLM 在前面加說明文字)
    const start = stripped.indexOf('[');
    if (start < 0) throw new Error('ASR response: no array found');
    const parsed = JSON.parse(stripped.slice(start));
    if (!Array.isArray(parsed)) throw new Error('ASR response: not an array');
    return parsed;
  }

  // 2026-09-15：ASR LLM 傳輸格式改「編號|片段」逐行，取代逐片段 JSON {s,e,t}。
  // 量測（countTokens）：舊格式每個 1–3 字的片段包成 {"s":12000,"e":12400,"t":"the"} 約 21 token，
  // 純文字只佔 input 4%；一個 8 秒子批 1,044 token 裡真正內容 40 token。真 API 實測新格式
  // input −32%～−43%、output −48%，模型服從度 100%（涵蓋所有編號、順序正確、逐行可解析）。
  // 時間軸不再送 LLM：顯示區間由片段時刻表決定（_resolveAsrEntryTimeline 本來就不採信 LLM 的 e），
  // 輸出以「起始編號-結束編號|譯文」回，content 端把編號對回 startMs 再走同一條 timeline 解析。
  // 片段間 start-to-start 間隔達門檻時插入空行當停頓提示（原本 LLM 從 s/e 隱含看到的資訊）。
  // YT _runAsrSubBatch 與 Drive _runOneBatchLlm 共用（SK.ASR.buildLlmInput / parseLlmOutput）。
  SK.ASR_LLM_PAUSE_GAP_MS = 1500;
  function _buildAsrLlmInput(segs) {
    const lines = [];
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      if (!seg) continue;
      if (i > 0 && segs[i - 1] && seg.startMs - segs[i - 1].startMs >= SK.ASR_LLM_PAUSE_GAP_MS) lines.push('');
      const text = String(seg.text || '').replace(/[\r\n]+/g, ' ').replace(/\|/g, '/').trim();
      lines.push(`${i + 1}|${text}`);
    }
    return lines.join('\n');
  }
  const _ASR_LLM_LINE_RE = /^\s*(\d+)\s*(?:[-–~]\s*(\d+))?\s*[|｜]\s*(.+?)\s*$/;
  // 回傳與舊協定同形的 entries [{s, e, t}]，下游 _resolveAsrEntryTimeline 不變。
  // 模型無視格式回舊 JSON 時走 _parseAsrResponse fallback；編號超出範圍的行以 s=NaN 進 entries，
  // 由 resolveEntryTimeline 計入 droppedCount（與舊協定的幻覺 s 同一路徑）。
  function _parseAsrLlmOutput(text, segs, batchEndMs) {
    const stripped = _stripJsonFence(text || '');
    if (/^\s*\[/.test(stripped)) return _parseAsrResponse(stripped);
    const entries = [];
    let matched = 0;
    for (const line of stripped.split('\n')) {
      if (!line.trim()) continue;
      const m = line.match(_ASR_LLM_LINE_RE);
      if (!m) continue;
      matched++;
      let a = Number(m[1]);
      let b = m[2] != null ? Number(m[2]) : a;
      if (b < a) [a, b] = [b, a];
      // 2026-10-07 code review P2-3：結束編號超出子批片段數是 LLM 最常見的幻覺形態（批尾多算
      // 一號「18-21|…」而子批只有 20 片）。起始編號合法時 s 仍可信，只有 e 錯——clamp 到最後
      // 一片（e 落 batchEndMs），不整行丟棄（舊 JSON 協定下 s 對 e 錯也只是忽略 e）。
      // 起始編號本身超界才是真幻覺，維持 s=NaN 交 timeline 計 dropped
      b = Math.min(b, segs.length);
      const segA = segs[a - 1];
      if (!segA) { entries.push({ s: NaN, e: NaN, t: m[3] }); continue; }
      const next = segs[b];
      entries.push({ s: segA.startMs, e: next ? next.startMs : batchEndMs, t: m[3] });
    }
    if (matched === 0) throw new Error('ASR response: no parsable lines');
    return entries;
  }

  // v2.0.54(症狀:句尾詞跨視窗重複,例「…181 匹馬力」/「馬力,但…」):
  // ASR 視窗是純時間對齊切分(floor 到 windowSizeMs),邊界常落在句中;前後視窗
  // 各自獨立送 LLM、互看不到——前窗看到殘句會腦補句尾(「It makes 181」→
  // 「它輸出 181 匹馬力」),後窗把殘餘片段(「horsepower, but…」)忠實翻出
  // 「馬力,但…」,拼起來語意重複(real-data:cXot3z7ZPOo 的 150s 視窗邊界
  // 正好切在「181 ⟷ horsepower」之間)。
  // 修法:視窗末片段文字未收在句尾標點時,尾端繼續收片段直到「句尾標點」或
  // +ASR_WINDOW_MAX_TAIL_EXTEND_MS 上限;consumed(YT.asrSegConsumed)記錄已被
  // 取走的片段 startMs,下一視窗開頭跳過——每片段只送翻一次,不重複計費。
  // ASR 軌沒標點的影片延伸只會打到上限(邊界後移但不比現況差),殘句另由 prompt
  // 「殘句照字面翻、不可補完」規則第二層兜底。
  // 句尾判定:. ! ? 。 ! ? …(允許尾隨引號 / 括號);半形逗號結尾視為句未完。
  const _ASR_SENTENCE_END_RE = /[.!?。！？…]["')\]」』]*$/;

  function _collectAsrWindowSegs(rawSegments, windowStartMs, windowEndMs, consumed) {
    const maxMs = windowEndMs + SK.ASR_WINDOW_MAX_TAIL_EXTEND_MS;
    const segs = [];
    for (const seg of (rawSegments || [])) {
      if (!seg || seg.startMs < windowStartMs) continue;
      // 已被前一視窗延伸取走:視窗本體內 → 跳過續掃;延伸區 → 停(下一視窗領地)
      if (consumed && consumed.has(seg.startMs)) {
        if (seg.startMs >= windowEndMs) break;
        continue;
      }
      if (seg.startMs < windowEndMs) { segs.push(seg); continue; }
      // ── 延伸區(startMs ≥ windowEndMs)──
      if (segs.length === 0) break;                                   // 視窗本體沒片段,不延伸
      if (_ASR_SENTENCE_END_RE.test(segs[segs.length - 1].text.trim())) break;  // 句已收尾
      if (seg.startMs > maxMs) break;                                 // 延伸上限
      segs.push(seg);
    }
    return segs;
  }
  SK._collectAsrWindowSegs = _collectAsrWindowSegs;   // regression spec 直接驅動用

  // v2.0.54(症狀:LLM 無視 prompt 的 35 字上限,50+ 字合一句 → overlay 折成 3+ 行):
  // code 端保底——超長譯文 cue 依標點均衡拆成多個顯示 cue。
  // 時間分配:字元占比只當初估,切點會**吸附到 segStarts 內最近的原始片段起點**
  // (真實語音 onset,±SNAP 容差)——純占比切點是猜的,句內換片會落在語音中間,
  // 使用者感知「時間對齊不準」;吸附後句內切換發生在新片段開口的瞬間。
  // 句內沒有可用 onset(整句只涵蓋一個長片段)才留占比近似;跨語言語序重排造成的
  // 誤差是天生極限,吸附只保證「切在真實開口點」。
  // 只拆顯示 cue:captionMap 仍寫整句(非 ASR 注入路徑與語意查詢不受影響),
  // iOS 全螢幕字幕軌從 displayCues 鏡像、自動跟進拆分結果。
  // cue 時長不足以讓每片 ≥ ASR_CUE_MIN_PIECE_MS 時自動減片數(避免字幕閃跳)。
  const _ASR_SPLIT_SNAP_MS = 2000;   // 切點吸附到片段起點的容差

  function _splitLongAsrCue(startMs, endMs, text, segStarts) {
    const t = String(text || '').trim();
    const total = t.length;
    const whole = [{ startMs, endMs, text: t }];
    if (total <= SK.ASR_CUE_MAX_CHARS) return whole;
    const durMs = endMs - startMs;
    let n = Math.ceil(total / SK.ASR_CUE_MAX_CHARS);
    n = Math.min(n, Math.max(1, Math.floor(durMs / SK.ASR_CUE_MIN_PIECE_MS)));
    if (n <= 1) return whole;
    const SEARCH = 12;   // 理想切點左右找標點的範圍(字元)
    const pieces = [];
    let pos = 0;
    for (let k = 1; k < n; k++) {
      const ideal = Math.round((total * k) / n);
      let cut = -1;
      let bestDist = Infinity;
      const lo = Math.max(pos + 1, ideal - SEARCH);
      const hi = Math.min(total - 2, ideal + SEARCH);
      for (let i = lo; i <= hi; i++) {
        if (_isSentencePunctAt(t, i)) {
          const d = Math.abs(i + 1 - ideal);
          if (d < bestDist) { bestDist = d; cut = i + 1; }
        }
      }
      if (cut < 0) cut = ideal;          // 附近沒標點 → 均分硬切(寧可切也不要第三行)
      // v2.0.63:切點落在拉丁單字／數字 run 內時吸附到 run 邊緣(Union 不切成 Un|ion)
      cut = _snapCutOutOfWord(t, cut, pos, total);
      if (cut <= pos || cut >= total) continue;
      pieces.push(t.slice(pos, cut));
      pos = cut;
    }
    if (pos < total) pieces.push(t.slice(pos));
    if (pieces.length <= 1) return whole;
    // 時間分配:字元占比初估 → 吸附到 cue 區間內最近的片段起點(真實語音 onset)
    const onsets = (segStarts || [])
      .filter(ms => Number.isFinite(ms) && ms > startMs && ms < endMs)
      .sort((a, b) => a - b);
    const out = [];
    let acc = 0;
    let cursor = startMs;
    for (let i = 0; i < pieces.length; i++) {
      const prevIdeal = startMs + Math.round(durMs * acc / total);
      acc += pieces[i].length;
      let end;
      if (i === pieces.length - 1) {
        end = endMs;   // 末片收在原 endMs
      } else {
        end = startMs + Math.round(durMs * acc / total);
        // 吸附只接受落在「上一個比例切點」與「下一個比例切點」之間的片段起點。
        // 原本只要求在 cursor 之後：句內片段起點少又偏後時會吸到很後面的起點，
        // 下一片的比例切點反而落在 cursor 前面 → 那片整個被丟掉（譯文中間缺一截）、
        // cursor 還倒退造成時間重疊
        const nextIdeal = startMs + Math.round(durMs * (acc + pieces[i + 1].length) / total);
        const floor = Math.max(cursor, prevIdeal);
        let best = null;
        let bestDist = _ASR_SPLIT_SNAP_MS + 1;
        for (const onset of onsets) {
          if (onset <= floor || onset >= nextIdeal) continue;
          const d = Math.abs(onset - end);
          if (d < bestDist) { bestDist = d; best = onset; }
        }
        if (best != null && bestDist <= _ASR_SPLIT_SNAP_MS) end = best;
      }
      const pt = pieces[i].trim();
      if (!pt) continue;
      if (end > cursor) {
        out.push({ startMs: cursor, endMs: end, text: pt });
        cursor = end;   // cursor 只前進
      } else if (out.length) {
        out[out.length - 1].text += pt;   // 沒有時間可分：併進上一條，不掉字
      }
    }
    return out.length ? out : whole;
  }

  // ─── 啟發式 ASR 合句(F/E 模式) ─────
  //
  // pipeline:split(初切)→ merge(合併)→ compact(短句吞併)→ 包成 units
  //
  // 為什麼免 LLM:
  //   - 純啟發式 ~ms 級執行,秒出合句結果
  //   - 翻譯成本只在「翻譯」這一步,合句不耗 token
  //
  // 限制:
  //   - 詞彙列表是英文專用。其他語言需另寫詞彙列表(目前 ASR XHR URL 一律 lang=en)。
  //   - 啟發式不像 LLM 能看上下文,某些模糊邊界會切錯——這就是 progressive mode 用 LLM 覆蓋的價值。

  const _ASR_BREAK_WORDS = new Set([
    // v1.10.46: '-'(speaker-change dash)——比對端先 .trim() 再查表，原 '- '（含尾空格）永不命中
    'mhm', 'um', '>>', '-',
    'in fact', 'such as', 'or even', 'get me', "well i'm",
    "i didn't", 'i know', 'i need', 'i will', "i'll", 'i mean',
    'you are', 'what does', 'no problem', 'as we', 'if you',
    'hello', 'okay', 'oh', 'yep', 'yes', 'hey', 'hi', 'yeah',
    'essentially', 'because', 'and', 'but', 'which', 'so',
    'where', 'what', 'now', 'or', 'how', 'after',
  ]);
  const _ASR_SKIP_WORDS = new Set(['uh']);
  const _ASR_END_WORDS = ['in', 'is', 'and', 'are', 'not', 'an', 'a', 'some', 'the',
    'but', 'our', 'for', 'of', 'if', 'his', 'her', 'my', 'noticed', 'come',
    'mean', 'why', 'this', 'has', 'make', 'gpt', 'p.m', 'a.m'];
  const _ASR_START_WORDS = ['or', 'to', 'in', 'has', 'of', 'are', 'is', 'lines',
    'with', 'days', 'years', 'tokens'];
  const _ASR_BREAK_MINI_TIME = 300;
  const _ASR_MIN_INTERVAL = 1000;       // gap < 此值視為同句
  const _ASR_MIN_WORD_LENGTH = 3;       // 短句吞併:條數 ≤ 此值才考慮合到前句
  const _ASR_SENTENCE_MIN_WORD = 20;    // 合句總條數上限(吞併用)
  const _ASR_MAX_WORDS = 30;            // Ile 合併後 word 上限

  // lang：字幕軌語言（決定行間接合字元，見 joinSegTexts）；省略 = 目前 YT 字幕軌語言
  function _heuristicMergeAsr(rawSegments, lang) {
    if (lang === undefined) lang = SK.YT?.captionLang || null;
    if (!rawSegments?.length) return [];

    // 統一格式:每條包 utf8 / tStartMs / isBreak / 原始 ref(供組裝結果用)
    const events = rawSegments.map(s => ({
      utf8: s.text,
      tStartMs: s.startMs,
      groupId: s.groupId,
      isBreak: false,
      _src: s,
    }));

    // ─── kle: 初切 ──────────────────────────
    function kle(evs) {
      if (!evs.length) return [];
      let baseMs = evs[0].tStartMs;
      const out = [];
      let cur = [];
      const pushBreak = (lead, group) => { baseMs = lead.tStartMs; out.push(cur); cur = group; group[0].isBreak = true; };
      for (let i = 0; i < evs.length; i++) {
        const c = evs[i];
        const next = evs[i + 1];
        // 同一 json3 event 的多行（同 groupId）視為零間隔：perLineTiming 給各行推算 onset 後，
        // 行與行之間的時間差是推算值，不能拿來當「自然停頓」證據切句（維持舊行為：同 event 必同句）
        const prev = evs[i - 1];
        const sameEvent = c.groupId != null && prev && prev.groupId === c.groupId;
        const m = sameEvent ? 0 : c.tStartMs - baseMs;
        const cTrim = c.utf8.trim().toLowerCase();
        if (_ASR_BREAK_WORDS.has(cTrim) && m > _ASR_BREAK_MINI_TIME) {
          pushBreak(c, [c]); continue;
        }
        if (next && _ASR_BREAK_WORDS.has((c.utf8 + next.utf8).trim().toLowerCase()) && m > _ASR_BREAK_MINI_TIME) {
          pushBreak(c, [c, next]); i++; continue;
        }
        if (_ASR_SKIP_WORDS.has(cTrim) && next) {
          baseMs = next.tStartMs; cur.push(next); i++; continue;
        }
        if (m <= _ASR_MIN_INTERVAL) {
          baseMs = c.tStartMs; cur.push(c); continue;
        }
        out.push(cur); cur = [c]; baseMs = c.tStartMs;
      }
      if (cur.length) out.push(cur);
      return out.filter(g => g.length > 0);
    }

    // ─── Ile: 合併(上群結尾命中 endWords 或下群開頭命中 startWords + 時間近)──
    function Ile(groups) {
      if (groups.length <= 1) return groups;
      // 批次 8 C11:escape regex 特殊字元——'p.m'/'a.m' 的 '.' 未 escape 時 match
      // 「p 任意字 m」,"ppm"/"pam" 都誤命中 end-word 觸發合併
      const _reEsc = (w) => w.replace(/[.*+?^$\{\}()|[\]\\]/g, '\\$&');
      const startRe = new RegExp(`^\\s*(${_ASR_START_WORDS.map(_reEsc).join('|')})$`, 'i');
      const endRe = new RegExp(`\\b(${_ASR_END_WORDS.map(_reEsc).join('|')})\\s*$`, 'i');
      const result = [groups[0]];
      for (let u = 0; u < groups.length - 1; u++) {
        const cur = result[result.length - 1];
        const last = groups[u][groups[u].length - 1];
        const nextFirst = groups[u + 1][0];
        const gap = nextFirst.tStartMs - last.tStartMs;
        const matched = nextFirst.utf8.match(startRe) || last.utf8.match(endRe);
        if (matched && !nextFirst.isBreak && gap <= _ASR_MIN_INTERVAL) {
          const wordCount = joinSegTexts([...cur, ...groups[u + 1]].map(e => e.utf8), lang).split(/\s+/).filter(Boolean).length;
          if (wordCount <= _ASR_MAX_WORDS) {
            cur.push(...groups[u + 1]);
            continue;
          }
        }
        result.push(groups[u + 1]);
      }
      return result;
    }

    // ─── Lle: 短句吞併(從尾到頭,小群組合到前一群) ────
    function Lle(groups) {
      const out = [...groups];
      for (let a = out.length - 1; a > 0; a--) {
        const o = out[a];
        const s = out[a - 1];
        if (o.length <= 0 || o.length > _ASR_MIN_WORD_LENGTH) continue;
        if (o.length + s.length >= _ASR_SENTENCE_MIN_WORD) continue;
        if (o[0].tStartMs - s[s.length - 1].tStartMs > _ASR_MIN_INTERVAL) continue;
        if (o[0].isBreak) continue;
        s.push(...o);
        out.splice(a, 1);
      }
      return out;
    }

    const split    = kle(events);
    const merged   = Ile(split);
    const compact  = Lle(merged);

    return compact.map((group, idx) => {
      // 片段是 parseJson3 trim 過的整行，行與行之間必須補空白再合句（原 join('') 讓跨行單字
      // 黏在一起送 LLM,real-data:「a little bit moretime?」)
      const text = joinSegTexts(group.map(e => e.utf8), lang).replace(/\n/g, ' ').replace(/\s+/g, ' ').trim();
      const startMs = group[0].tStartMs;
      const next = compact[idx + 1];
      const endMs = next ? next[0].tStartMs : group[group.length - 1].tStartMs + SK.ASR_LAST_CUE_FALLBACK_MS;
      return {
        startMs,
        endMs,
        text,
        sourceSegs: group.map(e => e._src),
      };
    }).filter(s => s.text.length > 0);
  }

  // 暴露給 spec 端用(只對自家 spec 開放,不影響 production behaviour)
  SK._heuristicMergeAsr = _heuristicMergeAsr;

  // ─── Caption track 自動選擇（目標語原生 → en manual → en ASR) ─────────
  //
  // 目的：YouTube 帳號 auto-translate caption 偏好被套用到所有影片時，Shinkansen 拿到的
  //       不是原始 ASR，而是 YT 已自翻譯後的字幕文字。靠 `/api/timedtext` URL `lang` 參數
  //       也認不出來（URL `lang=en` + `tlang=zh-Hans`,Shinkansen 認 en 但 body 是 zh-Hans）。
  //
  // 三優先序（taken from caption track metadata, not text content):
  //   1) target lang 原生 track（任 kind,zh-TW target → zh-TW / zh-Hant / zh-HK)
  //      → activeTrack 已是該 native 軌(同 kind 且沒 translation)→ action='skip'
  //         (YT 已在顯示原生中文,Shinkansen 不必動)
  //      → activeTrack 不是該 native 軌(常見:影片同時有 native EN + native zh-Hant,
  //         YT 帳號預設顯示 EN)→ action='switch-to-native' 主動切到 native 軌
  //         單語:caller 切完 stopYouTubeTranslation(讓 YT 顯示原生中文)
  //         雙語:caller 切完不 stop(留 Shinkansen 監聽,使用者後續手動切到非 target
  //              軌時自動翻譯;_applyBilingualMode 在 captionLang=target 時不藏 native CC)
  //   1.5) 模糊 base-lang 原生候選(zh-TW / zh-CN target 的 `zh` 軌,手動優先於 ASR)
  //      → activeTrack 已是該軌(同 kind 無 translation)→ action='noop'(下游內容偵測接手)
  //      → 否則 action='switch'(非 switch-to-native:繁簡未定,不可盲目 stop,
  //         切軌後由 _shouldSkipBecauseAlreadyInTarget 內容偵測決定 skip 或翻譯)
  //   2) 影片原始語 manual track（kind=''，creator-uploaded）→ action='switch'
  //   3) 影片原始語 ASR track（kind='asr'）→ action='switch'
  //   都沒命中 / activeTrack 已對得上目標 → action='noop'，留 YT 既有行為
  //
  // 影片原始語從 captionTracks 的「原音 ASR 軌」languageCode 動態決定（_pickSourceAsrTrack）：
  //   - 只有一條 kind='asr' → 就是它（一般影片，語言對應原始口說語）
  //   - 多條 kind='asr'（自動配音影片：每條配音音軌各一條 ASR，順序每次載入不同）→ 依
  //     bridge 帶來的 YouTube 訊號挑：hints.originalAudioLang（原音軌語言，與觀看者無關）
  //     → hints.defaultCaptionTrackIndex（原音軌推薦字幕 index，會受帳號字幕偏好影響）
  //     → 都沒有才退回第一條（舊行為，並記 log）
  //   沒 ASR 軌（創作者上傳手動字幕後 YouTube 常不再列自動字幕，並不罕見）→ _resolveSourceLanguage
  //   依序退：原音音軌語言 → 唯一手動軌 → 標題文字系統；全無訊號才 noop
  //   （active 是 YT 自動翻譯軌時仍切回未翻譯版，避免二手翻譯）。
  //   非原音的 ASR 軌（配音 ASR = 機器配音再辨識的二手字幕）不當 P1 原生候選。
  //
  // Pure function：單純看 tracks + activeTrack + targetLanguage + hints，不 mutate STATE、不 dispatch。
  // 副作用由 _runCaptionTrackChooser 包裹 + activate flow 決定。
  // 回傳的 sourceLanguage 給 caller 傳遞給 background ASR prompt {sourceLanguage} placeholder 用。
  // 「哪些字幕語言碼算目標語言」的單一資料源。兩個判斷共用，都由這裡導出：
  //   1) chooser P1：有沒有「目標語言的原生字幕軌」可以直接切過去（_isTargetNativeLang）
  //   2) 字幕已是目標語言就不翻（_isTargetReadableLang；YouTube / Drive / X 共用）
  // 原本是兩張各自列舉地區碼的表，列的內容不一樣（一張有 es-419 / en-AU / fr-CH、另一張沒有）：
  // 那些地區的字幕軌在 (1) 不被當成目標語言 → 往下走到「原音就是目標語、沒有目標語字幕軌」
  // → 把使用者正在看的字幕關掉，但 (2) 明明認得它。
  // 規則：
  //   - 中文：繁簡同屬 base lang `zh`，只能逐碼列舉。native = 目標語言本身的書寫系統；
  //     readable = 不是原生但不必翻（v2.0.72 產品決策：繁中使用者可直接讀簡中字幕。
  //     僅字幕路徑；整頁翻譯的簡中段落仍照翻）。只標 `zh` 的軌分不出繁簡，另走
  //     _AMBIGUOUS_LANGS_BY_TARGET 看內容補判
  //   - 其他目標語言：地區變體（en-AU / es-419 / fr-CH / de-AT…）都是同一個語言，以 base lang
  //     比對，不列舉地區碼——新增非中文目標語言不必改這裡
  const _ZH_CAPTION_LANGS_BY_TARGET = {
    'zh-TW': { native: ['zh-TW', 'zh-Hant', 'zh-HK', 'zh-MO'], readable: ['zh-Hans', 'zh-CN', 'zh-SG'] },
    'zh-CN': { native: ['zh-CN', 'zh-Hans', 'zh-SG'],          readable: [] },
  };
  const _langBase = (code) => String(code || '').toLowerCase().split(/[-_]/)[0];
  // 語言碼相等或是其子標籤（zh-Hant-HK 算 zh-Hant），不分大小寫
  const _langCodeIn = (code, list) => {
    const lc = String(code || '').toLowerCase();
    return list.some(x => { const xl = x.toLowerCase(); return lc === xl || lc.startsWith(xl + '-'); });
  };
  function _isTargetNativeLang(code, target) {
    if (!code || !target) return false;
    const zh = _ZH_CAPTION_LANGS_BY_TARGET[target];
    if (zh) return _langCodeIn(code, zh.native);
    return _langBase(code) === _langBase(target);
  }
  function _isTargetReadableLang(code, target) {
    if (_isTargetNativeLang(code, target)) return true;
    const zh = _ZH_CAPTION_LANGS_BY_TARGET[target];
    return !!(zh && code && _langCodeIn(code, zh.readable));
  }
  SK._ytIsTargetNativeLang = _isTargetNativeLang;       // regression spec 用
  SK._ytIsTargetReadableLang = _isTargetReadableLang;

  // 模糊 base-lang:URL / track metadata 不足以分辨繁簡(YouTube 對部分人工字幕只標
  // base lang `zh`,不附 -Hant / -Hans variant),target=zh-TW / zh-CN 時必須看字幕
  // 內容才能決定要不要 skip。其他 target(en / ja / ko / es / fr / de)沒有此類歧義。
  // 共用於兩處(單一資料源,避免 drift):
  //   1) chooser P1.5:`zh` 軌視為「可能原生」候選 → action='switch' 切過去,
  //      讓下游內容偵測決定 skip 或翻譯
  //   2) _shouldSkipBecauseAlreadyInTarget:captionLang=`zh` 時抽字幕內容補判
  const _AMBIGUOUS_LANGS_BY_TARGET = {
    'zh-TW': new Set(['zh']),
    'zh-CN': new Set(['zh']),
  };

  // 從 tracks 挑出「影片原音」的 ASR 軌（源語推導的單一資料源）。
  // 回傳 { track: <ASR track> | null, asrCount, via: 'single' | 'default-index' | 'audio-lang' | 'first-fallback' | 'none' }
  // hints（來自 content-youtube-main.js player response bridge，皆可缺）：
  //   defaultCaptionTrackIndex — audioTracks[defaultAudioTrackIndex].defaultCaptionTrackIndex
  //   originalAudioLang        — adaptiveFormats 內 audioIsDefault 音軌的語言（如 'en-US'）
  function _pickSourceAsrTrack(tracks, hints) {
    const asrTracks = tracks.filter(t => t.kind === 'asr');
    if (asrTracks.length === 0) return { track: null, asrCount: 0, via: 'none' };
    if (asrTracks.length === 1) return { track: asrTracks[0], asrCount: 1, via: 'single' };
    // 多條 ASR = 自動配音影片。順序不可信（每次載入不同），必須靠 YouTube 訊號。
    const h = hints || {};
    // 原音音軌語言不可信時（多音軌影片找不到原音標記、bridge 只能退「預設音軌」——預設音軌與
    // defaultCaptionTrackIndex 都會依觀看者語言指向配音）：標題文字系統能定案的先認標題
    if (h.originalAudioLangExplicit === false) {
      const byTitle = _findTrackByLang(asrTracks, _guessLangFromTitle(h.title));
      if (byTitle) return { track: byTitle, asrCount: asrTracks.length, via: 'title-lang' };
    }
    // 先認原音音軌語言（bridge 由 YouTube 明示的 original 標記取得，與觀看者無關），
    // 再退 defaultCaptionTrackIndex：後者會受觀看者帳號的字幕語言偏好影響
    // （實測 KRqTLZ1YCLg 登入帳號下，日文原音音軌的 defaultCaptionTrackIndex 指向英文軌）
    if (typeof h.originalAudioLang === 'string' && h.originalAudioLang) {
      const full = h.originalAudioLang.toLowerCase();
      const base = full.split('-')[0];
      // 先全碼（en-US = en-US），再 base-lang（en-US ↔ en）；ASR 軌 languageCode 與音軌 id 的
      // 區域標記不一定一致（實測音軌 en-US.4 對 ASR 軌 `en`）
      const byLang = asrTracks.find(t => (t.languageCode || '').toLowerCase() === full)
                  || asrTracks.find(t => (t.languageCode || '').toLowerCase().split('-')[0] === base);
      if (byLang) return { track: byLang, asrCount: asrTracks.length, via: 'audio-lang' };
    }
    const byIdx = Number.isInteger(h.defaultCaptionTrackIndex) ? tracks[h.defaultCaptionTrackIndex] : null;
    if (byIdx && byIdx.kind === 'asr') return { track: byIdx, asrCount: asrTracks.length, via: 'default-index' };
    return { track: asrTracks[0], asrCount: asrTracks.length, via: 'first-fallback' };
  }

  SK._pickSourceAsrTrack = _pickSourceAsrTrack;

  // 依語言碼找軌：先全碼相等，再 base-lang 相等（音軌 `en-US` ↔ 字幕軌 `en`）。pred 可限 kind。
  function _findTrackByLang(tracks, lang, pred) {
    if (!lang) return null;
    const full = String(lang).toLowerCase();
    const base = full.split('-')[0];
    const ok = pred || (() => true);
    return tracks.find(t => ok(t) && (t.languageCode || '').toLowerCase() === full)
        || tracks.find(t => ok(t) && (t.languageCode || '').toLowerCase().split('-')[0] === base)
        || null;
  }

  // 由標題文字系統猜語言（只認文字系統本身能定案的：假名 → ja、諺文 → ko、純漢字 → zh）。
  // 拉丁字母分不出英 / 西 / 法 / 德 → null。刻意不用 SK.detectTextLang（它會被頁面 html lang 短路）。
  function _guessLangFromTitle(title) {
    if (typeof title !== 'string' || !title) return null;
    let kana = 0, hangul = 0, han = 0, latin = 0;
    for (const ch of title) {
      const c = ch.codePointAt(0);
      // 假名區段扣掉 ゠（30A0）・（30FB）ー（30FC）：中黑點與長音符中文標題也用（外國人名的間隔號），
      // 算進去會把「凱蒂・佩芮・演唱會」這類中文標題判成日文
      if ((c >= 0x3040 && c <= 0x30FF) && c !== 0x30A0 && c !== 0x30FB && c !== 0x30FC) kana++;
      else if (c >= 0xAC00 && c <= 0xD7AF) hangul++;
      else if ((c >= 0x4E00 && c <= 0x9FFF) || (c >= 0x3400 && c <= 0x4DBF)) han++;
      else if ((c >= 0x41 && c <= 0x5A) || (c >= 0x61 && c <= 0x7A)) latin++;
    }
    if (kana >= 2) return 'ja';
    if (hangul >= 2) return 'ko';
    if (han >= 4 && han > latin) return 'zh';
    return null;
  }

  // 影片原始語推導的單一入口。回傳 { lang, asrTrack, via }：
  //   1) 有 ASR 軌 → 原音 ASR 的語言（_pickSourceAsrTrack；via = single / default-index / audio-lang / first-fallback）
  //   以下是「沒有任何 ASR 軌」的影片（創作者上傳手動字幕後 YouTube 不再列自動字幕，
  //   實測 KRqTLZ1YCLg：日文原音 + 英文自動配音，字幕軌只有手動 ja / en）：
  //   2) 原音音軌語言（hints.originalAudioLang）且有該語言的軌 → via 'audio-lang-manual'
  //   3) 只有一條手動軌 → 就是它（via 'single-manual'）
  //   4) 標題文字系統對得上某條手動軌 → via 'title-lang'
  //   都沒有 → lang=null（caller 決定 noop / 拿掉自動翻譯）
  function _resolveSourceLanguage(tracks, hints, sourceAsr) {
    const picked = sourceAsr || _pickSourceAsrTrack(tracks, hints);
    if (picked.track) return { lang: picked.track.languageCode, asrTrack: picked.track, via: picked.via };
    const h = hints || {};
    // 標題判定。純漢字標題只能說「中文或日文」：字幕軌同時有中文與日文時不下結論
    //（純漢字的日文標題很常見，判成中文會選錯軌）
    const titleTrack = () => {
      const guess = _guessLangFromTitle(h.title);
      if (!guess) return null;
      if (guess === 'zh' && _findTrackByLang(tracks, 'ja')) return null;
      return _findTrackByLang(tracks, guess);
    };
    const audioTrusted = h.originalAudioLangExplicit !== false;
    if (!audioTrusted) {
      const byTitle = titleTrack();
      if (byTitle) return { lang: byTitle.languageCode, asrTrack: null, via: 'title-lang' };
    }
    if (typeof h.originalAudioLang === 'string' && h.originalAudioLang) {
      const byAudio = _findTrackByLang(tracks, h.originalAudioLang);
      if (byAudio) return { lang: byAudio.languageCode, asrTrack: null, via: 'audio-lang-manual' };
    }
    if (tracks.length === 1) return { lang: tracks[0].languageCode, asrTrack: null, via: 'single-manual' };
    const byTitle = titleTrack();
    if (byTitle) return { lang: byTitle.languageCode, asrTrack: null, via: 'title-lang' };
    return { lang: null, asrTrack: null, via: 'none' };
  }

  SK._resolveSourceLanguage = _resolveSourceLanguage;
  SK._guessLangFromTitle = _guessLangFromTitle;

  // tracks: [{ languageCode, kind: '' | 'asr', isTranslatable?, vssId?, name? }]
  // activeTrack: { languageCode, kind, translationLanguageCode } | null
  // targetLanguage: 'zh-TW' / 'zh-CN' / 'en' / ...
  // hints: { defaultCaptionTrackIndex?, originalAudioLang? }（見 _pickSourceAsrTrack，可省略）
  // 回傳： { action: 'skip' | 'switch' | 'switch-to-native' | 'skip-source-is-target' | 'noop', track?: <選中的 track>, reason, sourceVia? }
  function _chooseBestCaptionTrack(tracks, activeTrack, targetLanguage, hints) {
    if (!Array.isArray(tracks) || tracks.length === 0) {
      return { action: 'noop', reason: 'no-tracks' };
    }
    const sourceAsr = _pickSourceAsrTrack(tracks, hints);
    // 非原音的 ASR（配音 ASR）不算任何語言的原生候選：P1 / P1.5 只看手動軌 + 原音 ASR
    const isNativeCandidate = t => t.kind !== 'asr' || t === sourceAsr.track;

    // P1: target lang 原生 track（手動任意 / ASR 限原音）。不分單語/雙語都優先切到 native target；
    // bilingualMode 下使用者後續手動切到非 target 軌時 Shinkansen 才接管翻譯+overlay。
    const p1 = tracks.find(t => _isTargetNativeLang(t.languageCode, targetLanguage) && isNativeCandidate(t));
    if (p1) {
      const activeIsP1 = activeTrack
        && activeTrack.languageCode === p1.languageCode
        && (activeTrack.kind || '') === (p1.kind || '')
        && !activeTrack.translationLanguageCode;
      if (activeIsP1) {
        return { action: 'skip', track: p1, reason: 'p1-active-already-native' };
      }
      return { action: 'switch-to-native', track: p1, reason: 'p1-switch-to-native' };
    }

    // P1.7: 原音就是目標語（口說語 base 相同，zh-Hant 原音對 zh-TW / zh-CN target 皆算），
    // 卻沒有「明確標示目標語」的字幕軌（P1 沒命中）→ 不翻譯、不開字幕。
    // 必須排在 P1.5 之前：聽得懂原音就不需要字幕，只標 `zh`（分不出繁簡）的軌也不該為此打開 CC
    // （實測 iYyxlQdX_ys：zh-Hant 原音 + `zh` 手動軌 + en 配音 ASR，舊順序先命中 P1.5 把字幕打開）。
    // 典型：中文影片開了 YouTube 自動配音，字幕軌只剩英文配音的 ASR（實測 yQvJM7PsMnc：
    // 音軌 zh-Hant 原音 + en-US 自動配音，字幕軌只有 en ASR）。舊行為把唯一 ASR 當原音
    // 切過去再翻回中文 = 白燒 token 得到二手譯文。
    // 只認 YouTube 明示（acont=original / 單一音軌）的原音語言：多音軌影片退「預設音軌」時
    // 會依觀看者語言指向配音，不可據以判斷。
    const h = hints || {};
    if (h.originalAudioLangExplicit === true && typeof h.originalAudioLang === 'string' && h.originalAudioLang) {
      const audioBase = h.originalAudioLang.toLowerCase().split('-')[0];
      const targetBase = String(targetLanguage || '').toLowerCase().split('-')[0];
      if (audioBase && audioBase === targetBase) {
        return { action: 'skip-source-is-target', sourceLanguage: h.originalAudioLang, reason: 'p1c-original-audio-is-target', sourceVia: 'audio-lang' };
      }
    }

    // P1.5: 模糊 base-lang 原生候選(zh-TW / zh-CN target 的 `zh` 軌,手動優先於 ASR)。
    // metadata 分不出繁簡,不能走 'switch-to-native'(單語 caller 會盲目 stop,若軌
    // 實際是簡中就留一版沒翻的簡中);改回 'switch' 切過去,由下游
    // _shouldSkipBecauseAlreadyInTarget 抽字幕內容補判:已是 target → skip 顯示原生,
    // 不是(如簡中對 zh-TW)→ 照常翻譯。
    // 位置在 ASR 推導之前:有 `zh` 軌時優先用它(創作者人工中文字幕品質高於
    // 「切到源語 ASR 再 LLM 翻譯」,且省 token);也涵蓋「只有一條 `zh` 手動軌、
    // 沒 ASR 軌」的影片(否則 no-source-asr-track noop,YT 帳號 auto-translate
    // 偏好會讓字幕停在英文自翻軌,Shinkansen 再把英文翻回中文)。
    const ambigSet = _AMBIGUOUS_LANGS_BY_TARGET[targetLanguage];
    if (ambigSet) {
      const p1b = tracks.find(t => ambigSet.has(t.languageCode) && (!t.kind || t.kind === ''))
               || tracks.find(t => ambigSet.has(t.languageCode) && isNativeCandidate(t));
      if (p1b) {
        const activeIsP1b = activeTrack
          && activeTrack.languageCode === p1b.languageCode
          && (activeTrack.kind || '') === (p1b.kind || '')
          && !activeTrack.translationLanguageCode;
        if (activeIsP1b) {
          return { action: 'noop', track: p1b, sourceLanguage: p1b.languageCode, reason: 'p1b-ambiguous-native-active' };
        }
        return { action: 'switch', track: p1b, sourceLanguage: p1b.languageCode, reason: 'p1b-ambiguous-native' };
      }
    }

    // 影片原始語推導（_resolveSourceLanguage：原音 ASR → 原音音軌語言 → 唯一手動軌 → 標題文字系統）
    const source = _resolveSourceLanguage(tracks, hints, sourceAsr);
    if (!source.lang) {
      // 原始語完全無從判斷。至少把 YT 自動翻譯拿掉（避免「原文 → YT 機翻 → Shinkansen 再翻」二手翻譯）：
      // active 是某軌的自動翻譯版 → 切回同一條軌的未翻譯版
      if (activeTrack && activeTrack.translationLanguageCode) {
        const base = tracks.find(t => t.languageCode === activeTrack.languageCode
          && (t.kind || '') === (activeTrack.kind || ''));
        if (base) {
          return { action: 'switch', track: base, sourceLanguage: base.languageCode, reason: 'p4-drop-auto-translation', sourceVia: 'none' };
        }
      }
      return { action: 'noop', reason: 'no-source-signal', sourceVia: 'none' };
    }
    const sourceLang = source.lang;

    // P2: 原始語 manual track（creator-uploaded，品質高過 ASR）；P3: 原音 ASR
    const p2 = _findTrackByLang(tracks, sourceLang, t => !t.kind || t.kind === '');
    const desired = p2 || source.asrTrack;
    if (!desired) {
      return { action: 'noop', reason: 'no-source-lang-track', sourceLanguage: sourceLang, sourceVia: source.via };
    }

    // 當前 active track 已是目標 track 且沒被自翻譯 → 不必再切
    const alreadyOnTarget = activeTrack
      && activeTrack.languageCode === desired.languageCode
      && (activeTrack.kind || '') === (desired.kind || '')
      && !activeTrack.translationLanguageCode;
    if (alreadyOnTarget) {
      return { action: 'noop', track: desired, sourceLanguage: sourceLang, reason: 'already-on-target', sourceVia: source.via };
    }

    return {
      action: 'switch',
      track: desired,
      sourceLanguage: sourceLang,
      reason: p2 ? 'p2-source-manual' : 'p3-source-asr',
      sourceVia: source.via,
    };
  }

  SK._chooseBestCaptionTrack = _chooseBestCaptionTrack;

  // player response bridge 的回應 → _chooseBestCaptionTrack 的 hints（自動配音影片多條 ASR 時
  // 挑原音 ASR 用）。啟動時的選軌與自動開 CC 的選軌共用
  function _chooserHintsFrom(detail) {
    return {
      defaultCaptionTrackIndex: detail.defaultCaptionTrackIndex,
      originalAudioLang:        detail.originalAudioLang,
      originalAudioLangExplicit: detail.originalAudioLangExplicit,
      title:                    detail.title,
    };
  }

  // 包裹 pure function 的 side-effectful wrapper:dispatch 兩條 bridge event，在 'switch' /
  // 'switch-to-native' 命中時實際呼叫 setOption。
  // 查詢只做一次，不重查：bridge 沒回（1.5 秒）、player response 讀不到、或拿到的是別支影片的
  // 資料，一律回 'noop'（這次啟動不選軌，沿用播放器目前的軌）。
  // 回傳：'skip' / 'switch' / 'switch-to-native' / 'skip-source-is-target' / 'noop'（由 caller 決定接續行為）。
  async function _runCaptionTrackChooser(targetLanguage) {
    // Step 1:query player response bridge 拿 tracks + activeTrack
    const q = await _queryPlayerResponse(1500);
    const detail = q.detail;
    if (!q.available) {
      SK.sendLog('debug', 'youtube', 'chooser: bridge query failed / no player response', {});
      return 'noop';
    }
    if (q.videoIdState === 'mismatch') {
      SK.sendLog('debug', 'youtube', 'chooser: videoId mismatch (stale)', { bridge: detail.videoId, url: q.currentVideoId });
      return 'noop';
    }

    // Step 2：跑 pure function
    const hints = _chooserHintsFrom(detail);
    const decision = _chooseBestCaptionTrack(detail.captionTracks, detail.activeTrack, targetLanguage, hints);
    const asrCount = Array.isArray(detail.captionTracks) ? detail.captionTracks.filter(t => t.kind === 'asr').length : 0;
    SK.sendLog('info', 'youtube', 'caption track chooser', {
      action:         decision.action,
      reason:         decision.reason,
      pickedLang:     decision.track?.languageCode,
      pickedKind:     decision.track?.kind,
      activeLang:     detail.activeTrack?.languageCode,
      activeKind:     detail.activeTrack?.kind,
      activeTransLang:detail.activeTrack?.translationLanguageCode,
      targetLanguage,
      trackCount:     detail.captionTracks?.length || 0,
      asrCount,
      sourceVia:      decision.sourceVia,
      hintDefaultIdx: hints.defaultCaptionTrackIndex,
      hintAudioLang:  hints.originalAudioLang,
    });
    if (asrCount > 1 && decision.sourceVia === 'first-fallback') {
      SK.sendLog('warn', 'youtube', 'chooser: multi-ASR video without usable source hints, fell back to first ASR track', { asrCount });
    }

    // Step 3:'switch' 或 'switch-to-native' 命中 → dispatch setOption bridge + 等回應
    if (decision.action === 'switch' || decision.action === 'switch-to-native') {
      await bridgeRequest('shinkansen-yt-set-caption-track', 'shinkansen-yt-set-caption-track-result', {
        languageCode: decision.track.languageCode,
        kind: decision.track.kind || '',
      }, 1000);
    }

    return decision.action;
  }

  SK._runCaptionTrackChooser = _runCaptionTrackChooser;

  // ─── ASR overlay 字幕容器(G 路徑) ─────────────────────────
  //
  // 為什麼:ASR 字幕在 YouTube 原生 DOM 是「rolling captions」,每秒 append 1-3 個
  //         `.ytp-caption-segment`,我們若在 segment 上 textContent 替換中文,就會
  //         隨原生 DOM 變動而閃爍跳動。
  // 解法:完全旁路原生 caption-segment,在 #movie_player 上 overlay 自家容器,
  //       用 video.timeupdate 驅動,根據 currentTime 找出當前 active cue 整句寫入。
  //       整句進整句出,中段不變動。
  //
  // DOM:custom element <shinkansen-yt-overlay> + Shadow DOM 隔離 CSS。
  //
  // displayCues 寫入時機:
  //   - heuristic 路徑:_runAsrHeuristicWindow 翻完一批就 push
  //   - LLM 路徑:_runAsrSubBatch 翻完一批就 push
  //   - progressive 模式:後寫覆蓋前寫(同 startMs 用 dedup map)

  const _OVERLAY_TAG = 'shinkansen-yt-overlay';

  function _getPlayerRoot() {
    return document.querySelector('#movie_player')
        || document.querySelector('.html5-video-player')
        || null;
  }

  // 頁面上播放器的 <video>：單一取得點，與 _getPlayerRoot 同源——先在播放器根元素底下找，
  // 找不到（播放器還沒掛上 / 根元素不含 video 的頁面結構）才退整頁第一個 <video>。
  // 不可各處自己寫 document.querySelector('video')：頁面上可能不只一個 <video>（預覽播放器
  // 等），整頁第一個不一定是 _getPlayerRoot 那個播放器的，會出現「廣告看這個播放器、
  // 播放位置讀另一個 video」的不一致。
  // 已掛監聽的 video 另有 SK.YT.videoEl；「有就用它、沒有才找」的地方寫
  // SK.YT.videoEl || _getVideoEl()
  function _getVideoEl() {
    const root = _getPlayerRoot();
    return (root && root.querySelector('video')) || document.querySelector('video');
  }
  SK._ytGetVideoEl = _getVideoEl;   // regression spec 用

  // 播放器正在播廣告：YouTube 在播放器根元素掛 ad-showing（廣告結束即移除）
  function _isAdPlaying() {
    const root = _getPlayerRoot();
    return !!(root && root.classList && root.classList.contains('ad-showing'));
  }

  function _ensureOverlay() {
    const root = _getPlayerRoot();
    if (!root) return null;
    let host = root.querySelector(_OVERLAY_TAG);
    if (host && host.shadowRoot) return host;
    if (!host) {
      host = document.createElement(_OVERLAY_TAG);
      // host 撐滿 player container,作為「畫布」;真正的字幕視窗用內部 .window 控位置
      Object.assign(host.style, {
        position: 'absolute',
        inset: '0',                 // top/right/bottom/left 都 0
        zIndex: '60',               // 高於原生 ytp-caption-window
        pointerEvents: 'none',
        display: 'none',
      });
      root.appendChild(host);
    }
    if (!host.shadowRoot) {
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = `
        <style>
          :host {
            font-family: var(--sk-cue-font-family,
              "PingFang TC", "Microsoft JhengHei", "微軟正黑體",
              "Heiti TC", "Noto Sans CJK TC", sans-serif);
          }
          /* .window:絕對定位的字幕視窗,水平居中於 player,垂直 bottom 由 CSS variable 控制
             (chrome 顯示時上移避開控制列,見全域 CSS 規則 .html5-video-player:not(.ytp-autohide) ...) */
          .window {
            position: absolute;
            bottom: var(--sk-cue-bottom, 30px);
            transition: bottom 0.25s ease;
            left: 0;
            right: 0;
            display: flex;
            flex-direction: column;
            align-items: center;        /* horizontal center 內部 cue rows */
            gap: 4px;
            padding: 0 24px;
            box-sizing: border-box;
          }
          /* v1.8.42:cue-block 是 .src + .tgt 的共用容器,黑底 background 改放這層,
             讓 non-ASR 雙語下英文 + 中文兩行**共用同一塊黑底**(原本 .src/.tgt 各自
             inline-block + 各自 background → 兩塊分開的視覺汙染)。
             ASR 雙語下 .src 仍 hidden,cue-block 內只有 .tgt → 黑底範圍剛好包 .tgt,
             視覺跟舊版一致 */
          .cue-block {
            display: inline-block;
            max-width: 100%;
            padding: 0.05em 0.3em;
            /* v2.0.85:顏色跟隨 YouTube 字幕樣式設定(_applyNativeCaptionColors 寫入
               CSS var);讀不到原生字幕前 fallback 對齊 YouTube 預設 */
            background: var(--sk-cue-bg, rgba(0, 0, 0, 0.75));
            color: var(--sk-cue-color, #fff);
            border-radius: 3px;
            text-align: center;
            box-sizing: border-box;
          }
          .src, .tgt {
            display: block;
            font-size: var(--sk-cue-size, 18px);
            font-style: var(--sk-cue-font-style, normal);
            font-weight: var(--sk-cue-font-weight, normal);
            white-space: pre-wrap;
          }
          /* v1.8.42:.src 內 <br> 換行(2 行原文)用 1.05 緊縮行距,避免英文兩行間隙過寬;
             .tgt 中文 1.45 易讀;.src 跟 .tgt 之間的間距由 block 元素自然 baseline 決定 */
          .src { line-height: 0.95; }
          .tgt { line-height: 1.45; }
          .src[hidden], .tgt:empty { display: none; }
        </style>
        <div class="window">
          <div class="cue-block">
            <span class="src" hidden></span>
            <span class="tgt"></span>
          </div>
        </div>
      `;
    }
    return host;
  }

  // 譯文過長時依標點拆行(LLM 自由分句可能合很長,例如 50+ 字一句)
  // 邏輯:
  //   - 切點門檻動態計算:目標一行視覺寬約 video 寬 50%(clamp [12, 25] 字)
  //     公式:videoWidth × 0.5 / (fontSize × 0.8)  ← 中英混合平均字寬 ≈ fontSize × 0.8
  //   - 字數 ≤ 切點門檻 → 不拆
  //   - 先從 idx=門檻 往前找最近標點(讓首行 ≤ 門檻)
  //   - 找不到 → 從 idx=門檻+1 往後找最近標點(允許首行稍長,優先依標點切)
  //   - 完全沒標點 → 不拆(讓 CSS max-width 自動 word-wrap)
  //   - 標點集合:中文 ,。;:!?、 / 半形 ,;:!?
  //   - 多行遞迴處理(超長譯文最多 3-4 行)
  // 用 unicode escape 確保字符集純淨,避免肉眼看不見的 hidden char(空格 / ZWSP 等)混入
  // 對應:半形 , . : ; ! ?(0x21-0x3F)+ 全形 , . : ; ! ?(0xFF01-0xFF1F)+ 、 。(0x3001-0x3002)
  const _ASR_PUNCT_RE = /[\u002C\u002E\u003A\u003B\u0021\u003F\uFF0C\uFF0E\uFF1A\uFF1B\uFF01\uFF1F\u3001\u3002]/;

  // v2.0.63(症狀:「Union Chapel」被硬切成「…倫敦 Un」+「ion Chapel…」兩條 cue):
  // 拉丁字母／數字的連續 run 是不可分割 token,切點不可落在 run 內部,CJK 逐字可切
  // 不受影響。字元集:A-Za-z0-9 + U+00C0-024F(Latin-1 Supplement / Extended-A/B
  // 補充字母,café、naïve)+ 直撇號 U+0027 + 彎撇號 U+2019(don't 兩種寫法)
  const _ASR_WORD_CHAR_RE = /[A-Za-z0-9À-ɏ'’]/;

  // t[i] 是否屬於 word token:字母數字本身,或夾在字母數字之間的 . / -
  // (GPT-4、3.5、U.S. 整串視為同一 token)
  function _isWordCharAt(t, i) {
    const c = t[i];
    if (c == null) return false;
    if (_ASR_WORD_CHAR_RE.test(c)) return true;
    return /[.\-]/.test(c) &&
      /[A-Za-z0-9]/.test(t[i - 1] || '') && /[A-Za-z0-9]/.test(t[i + 1] || '');
  }

  // 切點 cut 落在拉丁 word run 內時吸附到 run 較近一側邊緣。
  // lo/hi:cut 的合法開區間(lo < cut < hi);run 佔滿整個合法區間時維持原切點
  // (寧可切也不要不拆——與硬切 fallback 同哲學,避免超長不折沖出畫面)。
  function _snapCutOutOfWord(t, cut, lo, hi) {
    if (cut <= lo || cut >= hi) return cut;
    if (!_isWordCharAt(t, cut - 1) || !_isWordCharAt(t, cut)) return cut;
    let s = cut;
    while (s > 0 && _isWordCharAt(t, s - 1)) s--;
    let e = cut;
    while (e < t.length && _isWordCharAt(t, e)) e++;
    const sOk = s > lo;
    const eOk = e < hi;
    if (sOk && eOk) return (cut - s <= e - cut) ? s : e;
    if (sOk) return s;
    if (eOk) return e;
    return cut;
  }
  SK._snapCutOutOfWord = _snapCutOutOfWord;   // regression spec 直接驅動用

  // 「句間標點」判定:半形 , . : 夾在字母數字之間時是小數點／縮寫／千分位
  // (3.5、9,999、p.m.),屬 token 內部,不可當切點候選
  function _isSentencePunctAt(t, i) {
    if (!_ASR_PUNCT_RE.test(t[i])) return false;
    if (/[,.:]/.test(t[i]) &&
        /[A-Za-z0-9]/.test(t[i - 1] || '') && /[A-Za-z0-9]/.test(t[i + 1] || '')) return false;
    return true;
  }

  function _calcMaxLineChars() {
    const video = _getVideoEl();
    const fontSize = _readNativeCaptionFontSize() || 18;
    const videoWidth = (video && video.offsetWidth) || 800;
    // 中文字寬 ≈ fontSize(全形),英文字寬 ≈ fontSize × 0.55,中英混合平均 ≈ ×0.8
    const avgCharWidth = fontSize * 0.8;
    // 目標單行視覺寬度約 video 寬 70%(留 30% 給左右邊距)
    const targetWidth = videoWidth * 0.7;
    return Math.max(15, Math.min(35, Math.round(targetWidth / avgCharWidth)));
  }

  function _wrapTargetText(text) {
    const maxLine = _calcMaxLineChars();
    if (!text || text.length <= maxLine) return text;
    const lines = [];
    let rest = String(text);
    while (rest.length > maxLine) {
      let cutIdx = -1;
      // 1. 從門檻往前找最近標點(讓首行 ≤ 門檻)
      for (let i = Math.min(rest.length - 2, maxLine); i >= 1; i--) {
        if (_isSentencePunctAt(rest, i)) { cutIdx = i + 1; break; }
      }
      // 2. 找不到 → 從門檻+1 往後找最近標點(允許首行稍長)
      if (cutIdx < 0) {
        for (let i = maxLine + 1; i < rest.length - 1; i++) {
          if (_isSentencePunctAt(rest, i)) { cutIdx = i + 1; break; }
        }
      }
      // 3. 全句沒標點 → 按 maxLine 硬切(不依賴 CSS wrap,確保視覺絕對折行)
      if (cutIdx < 0) cutIdx = maxLine;
      // v2.0.63:折行點落在拉丁單字／數字 run 內時吸附到 run 邊緣(Union 不折成 Un|ion)
      cutIdx = _snapCutOutOfWord(rest, cutIdx, 0, rest.length);
      lines.push(rest.slice(0, cutIdx).trim());
      rest = rest.slice(cutIdx).trim();
    }
    if (rest) lines.push(rest);
    return lines.join('\n');
  }

  function _escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  // 寫譯文進原生 .ytp-caption-segment(非 ASR 路徑共用)。
  // 譯文中文化後常比英文原文長 1.3-1.8 倍,YouTube 原生 caption-window 視覺寬度
  // 不夠時 expandCaptionLine 會把外層 max-content 撐開但同時 segment 設 nowrap,
  // 導致中文長句沖出畫面。比照 ASR overlay 改用 _wrapTargetText 計算切點 + <br> 注入。
  // el → 我們最後注入的可見文字(el.textContent 快照)。replaceSegmentEl 用來判斷
  // 「這次 characterData 回呼是不是自己注入觸發的」——取代舊的 RE_CJK 字元集猜測
  // (那會誤殺 ja/ko 源語的原文：單語模式譯文永遠注入不進去但 API 照燒；target=en
  // 時注入的英文根本不含 CJK，防自我迴圈也完全失效)
  const _injectedSegmentText = new WeakMap();

  function _setSegmentText(el, text) {
    const str = text == null ? '' : String(text);
    if (!str) {
      if (el.textContent !== '') el.textContent = '';
      _injectedSegmentText.set(el, '');
      return;
    }
    const wrapped = _wrapTargetText(str);
    if (wrapped.indexOf('\n') >= 0) {
      // 有切點:用 innerHTML + <br>(textContent 走不出 <br>,設 \n 也會被
      // YouTube 既有 white-space: nowrap 吞掉)。先 escape 防 XSS。
      const html = _escapeHtml(wrapped).replace(/\n/g, '<br>');
      // AMO source review: html = _escapeHtml(text) + 自家加入的 <br>。原文已 escape,
      // <br> 是 dev 自己控的 literal,無 user input 流入。
      if (el.innerHTML !== html) el.innerHTML = html;
    } else {
      if (el.textContent !== wrapped) el.textContent = wrapped;
    }
    // 套用使用者「字幕大小」scale 到原生 segment（內建字幕單語 path 也吃旋鈕,scale=100 不碰）
    _applyScaleToSegment(el);
    _injectedSegmentText.set(el, el.textContent);
  }

  // 暴露給 spec 用
  SK._setSegmentText = _setSegmentText;

  function _setOverlayContent(targetText, sourceText) {
    const host = _ensureOverlay();
    if (!host || !host.shadowRoot) return;
    // v1.9.22:子元素被外部清掉時(過去 _resetTranslationStateForCacheClear bug 會把
    // .window.textContent='' 砍掉所有子元素),tgtEl 會是 null。重建 .cue-block 結構讓
    // 後續邏輯能繼續走,不直接 throw TypeError。
    let tgtEl = host.shadowRoot.querySelector('.tgt');
    let srcEl = host.shadowRoot.querySelector('.src');
    if (!tgtEl) {
      const win = host.shadowRoot.querySelector('.window');
      if (!win) return; // 整個 .window 都沒了 → 放棄此次寫入
      win.innerHTML = '<div class="cue-block"><span class="src" hidden></span><span class="tgt"></span></div>';
      tgtEl = host.shadowRoot.querySelector('.tgt');
      srcEl = host.shadowRoot.querySelector('.src');
      if (!tgtEl) return; // 還是失敗就放棄(不該發生)
    }
    if (!targetText) {
      if (tgtEl.innerHTML !== '') tgtEl.innerHTML = '';
      if (srcEl) {
        if (srcEl.innerHTML !== '') srcEl.innerHTML = '';
        srcEl.hidden = true;
      }
      host.style.display = 'none';
      return;
    }
    const wrapped = _wrapTargetText(targetText);
    // 用 innerHTML + <br> 寫入(比 textContent + \n + white-space:pre-wrap 更穩定,
    // 不受 inline-block 的 wrap 行為差異影響)。先 escape HTML 字元防注入。
    const html = _escapeHtml(wrapped).replace(/\n/g, '<br>');
    // AMO source review: html = _escapeHtml(text) + 自家 <br>,user input 已 escape。
    if (tgtEl.innerHTML !== html) tgtEl.innerHTML = html;
    // v1.8.42:有傳 sourceText 就顯示原文(non-ASR 雙語把 native CC 藏起來,中英
    //         都搬到 overlay 同一塊;ASR 雙語不傳 sourceText,native CC 仍可見不重複)
    if (srcEl) {
      if (sourceText) {
        const srcHtml = _escapeHtml(String(sourceText)).replace(/\n/g, '<br>');
        if (srcEl.innerHTML !== srcHtml) srcEl.innerHTML = srcHtml;
        srcEl.hidden = false;
      } else {
        if (srcEl.innerHTML !== '') srcEl.innerHTML = '';
        srcEl.hidden = true;
      }
    }
    host.style.display = 'block';
  }

  // 暴露給 spec 用
  SK._wrapTargetTextForOverlay = _wrapTargetText;
  SK._setOverlayContent = _setOverlayContent;
  // v2.0.85:ASR overlay render 入口 seam(youtube-caption-color-sync 路徑 A regression
  // 驗 _updateOverlay 內的顏色同步呼叫點)
  SK._updateAsrOverlay = (...args) => _updateOverlay(...args);
  SK._splitAsrSubBatches = (windowSegs, videoNowMs, windowStartMs, playbackRate) =>
    _splitAsrSubBatches(windowSegs, videoNowMs, windowStartMs, playbackRate);

  // v1.8.42:non-ASR 雙語模式 overlay 同步 helper。收集當前 visible
  // .ytp-caption-segment 對應的譯文,join 後寫到獨立 overlay,並動態量測
  // native .caption-window 的 top,把 overlay --sk-cue-bottom 設為
  // (playerBottom - cwTop + gap)。讓中文永遠貼在英文 CC 整 block 上方,
  // 不論英文 1 行 / 2 行 / 多行都不會撞。caption mutation 與 bilingual
  // toggle 進入時呼叫;ASR / 純中文模式 short-circuit。
  function _updateNonAsrBilingualOverlay() {
    const YT = SK.YT;
    if (!YT.active || YT.isAsr) return;
    if (YT.config?.bilingualMode !== true) return;

    // 收集 visible segment 譯文 + 對應原文。multi-segment 字幕(2 行原文)在
    // captionMap 走 dedup:第一個 segment 存合併譯文,後續 segment 存空字串
    // (見 translateWindowFrom 的 covered[0]=trans, covered[k>=1]='')。
    // 所以 srcBits 一律收英文(不論 cached 是否空字串),保留 visible 行;
    // transBits 只收非空 cached(自動 dedup,避免一個合併譯文重複 N 次)。
    const segs = document.querySelectorAll('.ytp-caption-segment');
    const transBits = [];
    const srcBits = [];
    for (const seg of segs) {
      const txt = (seg.textContent || '').trim();
      if (!txt) continue;
      // 不能用 RE_CJK 過濾源文 — 那會誤殺 ja / ko / zh-Hans / 俄等非 zh-TW 但含 CJK chars 的源語。
      // 「我們自己注入的 zh-TW 譯文」這個 case(toggle bilingual off→on 殘留)由
      // captionMap lookup 自然處理:注入的 zh 文本 normText 不會 match 任何 captionMap key
      // (key 是原文 normText)→ cached===undefined → continue,自動排除。
      const cached = YT.captionMap.get(normText(txt));
      // 只在 captionMap 已知此 key(命中 - 不論 cached 為空或譯文)才把源文搬上 overlay,
      // 避免把「尚未翻譯」的 segment 推上 overlay 造成只有源文沒譯文的閃爍
      if (cached === undefined) continue;
      srcBits.push(txt);
      if (cached) transBits.push(cached);
    }
    const joinedTrans = transBits.join('\n');
    const joinedSrc = srcBits.join('\n');
    // v1.8.42:把英文原文也送進 overlay .src(native CC 藏起來,中英並存於 overlay
    //         同一個 wrapper,視覺上只剩一塊黑底,不再有「原生英文 1+2 行 + 中文」三塊)
    _setOverlayContent(joinedTrans, joinedSrc);

    const host = document.querySelector(_OVERLAY_TAG);
    if (!host) return;

    // v1.8.42:字型大小 / family / style 同步到 native CC,讓中文跟英文視覺對齊
    //         (ASR 路徑 _updateOverlay 已做這件事;non-ASR 雙語也要做,否則
    //         中文用預設 18px,英文用 native 36px,大小差好幾倍)
    const nativeFz = _readNativeCaptionFontSize();
    if (nativeFz) host.style.setProperty('--sk-cue-size', _scaledCueSizePx(nativeFz) + 'px');
    const nativeFf = _readNativeCaptionFontFamily();
    if (nativeFf) host.style.setProperty('--sk-cue-font-family', nativeFf);
    // native CC 的 font-style(italic / normal)— 旁白等敘述字幕常用 italic,
    // 中文跟著 italic 視覺較一致;讀第一個 caption-segment 的 computed style
    const seg = document.querySelector('.ytp-caption-segment');
    if (seg) {
      const cs = getComputedStyle(seg);
      if (cs.fontStyle) host.style.setProperty('--sk-cue-font-style', cs.fontStyle);
      if (cs.fontWeight) host.style.setProperty('--sk-cue-font-weight', cs.fontWeight);
    }
    // v2.0.85:文字/背景顏色跟隨 YouTube 字幕樣式設定(non-ASR 雙語同步點)
    _applyNativeCaptionColors(host);

    _updateOverlayAnchor();
  }
  SK._updateNonAsrBilingualOverlay = _updateNonAsrBilingualOverlay;

  // v1.8.42:overlay 動態 anchor — 對齊原生 caption-window 的 bottom。native CC 已藏
  //         (visibility:hidden 不影響 layout),所以 cwBottom 仍能讀到正確位置;
  //         controls 顯示時 YouTube 自己會把 cw 上推,anchor 自動跟著走。
  //         ASR / non-ASR 雙語模式共用此 helper。
  function _updateOverlayAnchor() {
    const host = document.querySelector(_OVERLAY_TAG);
    if (!host) return;
    const player = _getPlayerRoot();
    const cw = document.querySelector('.caption-window');
    if (player && cw) {
      const playerRect = player.getBoundingClientRect();
      const cwRect = cw.getBoundingClientRect();
      if (playerRect.height > 0 && cwRect.height > 0) {
        const bottom = Math.max(0, Math.round(playerRect.bottom - cwRect.bottom));
        host.style.setProperty('--sk-cue-bottom', bottom + 'px');
        return;
      }
    }
    // 沒 caption-window → 清掉動態 anchor 讓 stylesheet fallback 接管(ASR 雙語走
    // host[bilingual] CSS rule 90px,純中文走 host CSS rule 30px)
    host.style.removeProperty('--sk-cue-bottom');
  }

  function _removeOverlay() {
    const root = _getPlayerRoot();
    if (!root) return;
    root.querySelectorAll(_OVERLAY_TAG).forEach(el => el.remove());
  }

  // 控制原生 YouTube 字幕的隱藏(ASR 模式專用)。
  // 由 player root 的 class 控制,讓 stop / SPA 移除 class 即可恢復原生顯示。
  // 用 class + 全域 style 而非 inline style:避免每個 caption-window 個別處理 mutation 競爭。
  const _ASR_PLAYER_CLASS = 'shinkansen-asr-active';
  const _ASR_HIDE_CSS_ID  = 'shinkansen-asr-hide-css';
  // CC 關閉(ccPaused)期間隱藏所有字幕殘留:
  //   - non-ASR 走原生 .caption-window,YouTube 隱藏 CC 後 element 仍可能殘留中文 textContent
  //   - ASR overlay 由 _updateOverlay 內的 ccPaused 分支自行清空,不靠這條 class
  // 用 visibility/opacity 而非 display:none:保留 layout 讓 _readNativeCaptionFontSize
  // 等讀取邏輯不會在 CC 重開時瞬間錯亂。
  const _CC_PAUSED_PLAYER_CLASS = 'shinkansen-cc-paused';
  // v1.8.16:stylesheet 注入從 _setAsrHidingMode 抽出獨立 helper,
  // bilingual=true 也走「不隱藏原生 CC + overlay 上抬 90px」的 CSS rule(host[bilingual]),
  // 這條 rule 必須跟 .ytp-autohide 規則同份 stylesheet 一起注入,reload 後直接進雙語
  // (從沒走過 active=true 分支)否則拿不到 90px 上抬,中英 CC 重疊在原生 30px 高度。
  function _ensureAsrStylesheet() {
    if (document.getElementById(_ASR_HIDE_CSS_ID)) return;
    const style = document.createElement('style');
    style.id = _ASR_HIDE_CSS_ID;
    // 用 visibility/opacity 隱藏(而非 display:none),保留 layout —— 我們需要讀
    // .ytp-caption-segment 的 computed font-size 當作 overlay 字體基準。
    // pointer-events:none 避免使用者誤點(雖然 absolute positioned 沒互動性)。
    style.textContent = `
      /* v1.8.53: 不對 .ytp-caption-window-container 自身設 visibility:hidden + opacity:0—
         我們自家的 #__sk-yt-caption-status append 在它內部,父層 opacity:0 會
         compound 到整個子樹的 visual rendering(opacity 不繼承,但 rendering 上
         child_visual_opacity = child × parent),導致 status 設 visibility:visible +
         opacity:1 仍看不到(getComputedStyle 看 child 自己的值,反映不出父層 fade)。
         改成只對真正要藏的子元素(.caption-window / .ytp-caption-window-rollup)個別設,
         container 本身只保留 pointer-events: none 防誤點。 */
      .${_ASR_PLAYER_CLASS} .ytp-caption-window-container,
      .${_CC_PAUSED_PLAYER_CLASS} .ytp-caption-window-container {
        pointer-events: none !important;
      }
      .${_ASR_PLAYER_CLASS} .caption-window,
      .${_ASR_PLAYER_CLASS} .ytp-caption-window-rollup,
      .${_ASR_PLAYER_CLASS} .ytp-caption-window-container .caption-window,
      .${_CC_PAUSED_PLAYER_CLASS} .caption-window,
      .${_CC_PAUSED_PLAYER_CLASS} .ytp-caption-window-rollup,
      .${_CC_PAUSED_PLAYER_CLASS} .ytp-caption-window-container .caption-window {
        visibility: hidden !important;
        opacity: 0 !important;
        pointer-events: none !important;
      }
      /* 控制列(chrome)顯示時讓 overlay 上移避開進度條:
         YouTube 在 chrome 隱藏時加 .ytp-autohide 到 .html5-video-player,顯示時移除。
         :not(.ytp-autohide) 命中代表 chrome 顯示中,把 CSS variable 推給 host element,
         shadow DOM 內 .window 透過 var() 自動繼承 → bottom 從預設 30px 改為 60px。 */
      .html5-video-player:not(.ytp-autohide) ${_OVERLAY_TAG} {
        --sk-cue-bottom: calc(60px + var(--sk-cue-size, 22px));
      }
      /* commit 5c.6:雙語模式(host[bilingual] attr)overlay 從預設 30px 推到 90px
         避開原生英文 CC(原生 30-40px from bottom)。chrome 顯示時再多推一段
         避開控制列 + 已上抬的原生 CC(YouTube 自己把原生 CC 推到約 82px)。 */
      ${_OVERLAY_TAG}[bilingual] {
        --sk-cue-bottom: 90px;
      }
      .html5-video-player:not(.ytp-autohide) ${_OVERLAY_TAG}[bilingual] {
        --sk-cue-bottom: calc(140px + var(--sk-cue-size, 22px));
      }
    `;
    document.head.appendChild(style);
  }

  function _setAsrHidingMode(active) {
    const root = _getPlayerRoot();
    if (!root) return;
    _ensureAsrStylesheet();
    if (active) {
      root.classList.add(_ASR_PLAYER_CLASS);
    } else {
      root.classList.remove(_ASR_PLAYER_CLASS);
    }
  }

  // ccPaused 切換時加/移 class 到 player root,讓 stylesheet 隱藏原生 .caption-window
  // (含已被替換成中文的 textContent)。non-ASR / ASR / bilingual 三種模式共用此規則。
  function _setCcPausedHidingMode(active) {
    const root = _getPlayerRoot();
    if (!root) return;
    _ensureAsrStylesheet();
    if (active) {
      root.classList.add(_CC_PAUSED_PLAYER_CLASS);
    } else {
      root.classList.remove(_CC_PAUSED_PLAYER_CLASS);
    }
  }

  // commit 5c:統一切 bilingualMode 的副作用 — 字幕隱藏/顯示 + overlay 位置調整。
  // ASR 路徑:雙語不藏 native(中英並存)、純中文藏 native(由我們的 overlay 取代)。
  // non-ASR 路徑:不動 native CC(_setAsrHidingMode 對 non-ASR 純中文模式會把
  //              已被替換成中文的 segment 一起藏起來,所以 isAsr 才呼叫)。
  // v1.8.42:non-ASR 雙語也走獨立 overlay(過去把譯文 innerHTML <br> 接在 segment
  //         內,2 行英文時擠掉第二行)。bilingual=true 時建 overlay + 設 attr +
  //         呼叫 _updateNonAsrBilingualOverlay 立即同步;bilingual=false 退出時
  //         清 overlay 並對 visible segment 重跑 replaceSegmentEl 寫入中文。
  function _applyBilingualMode(bilingual) {
    // v1.8.42:四種組合的 native CC 藏/不藏 truth table
    //   ASR + 雙語     :藏(英文 + 中文都搬到 overlay 同一塊;ASR cue 已知 sourceText)
    //   ASR + 純中文   :藏(中文 overlay 取代)
    //   non-ASR + 雙語  :藏(英文 + 中文都搬到 overlay 同一塊)
    //   non-ASR + 純中文:不藏(native segment 內已被替換成中文)
    // 動態例外:caption 已是 target lang(skip-translate 路徑)→ overlay 不會有內容,
    //         強制不藏 native CC,避免整片空白(OHAjc-ayhus 類:全 manual + active=target + bilingual)
    // 再加一層：目前播放位置所在的視窗翻譯失敗 / 遲遲沒回 → 暫時不藏，讓使用者至少看得到
    // 原文字幕（判斷本體見 _shouldHideNativeCaptions；timeupdate / seeked / 視窗收尾都會重算）
    _syncNativeCaptionHiding(bilingual);
    // 確保 host 存在(ASR 在 captionsXHR 已 _ensureOverlay 過,non-ASR 雙語進入這條路徑首次需要)
    if (bilingual) _ensureOverlay();
    // commit 5c.6:用 host attribute + CSS rule(_setAsrHidingMode 內注入的 stylesheet)
    // 控制 ASR 雙語 overlay 位置;non-ASR 雙語則靠 _updateNonAsrBilingualOverlay
    // 動態 inline style 覆蓋此固定值。
    const host = document.querySelector(_OVERLAY_TAG);
    if (host) {
      if (bilingual) {
        host.setAttribute('bilingual', 'true');
      } else {
        host.removeAttribute('bilingual');
      }
      // 清除 inline style override(避免擋住 attr CSS rule;non-ASR 動態 anchor 後續會重設)
      host.style.removeProperty('--sk-cue-bottom');
      // 退出雙語清掉 overlay 內容(避免最後一句中文卡在畫面上)
      if (!bilingual) _setOverlayContent('');
    }
    // commit 5c.3:即時切到雙語時把已顯示的「翻譯中…」清掉(雙語下這 status 不該存在)
    if (bilingual) hideCaptionStatus();

    // v1.8.42:non-ASR 雙語進入時 / live toggle 進入時,立即 sync overlay 一次
    // (current visible segment 的譯文寫到 overlay,不等下一次 caption mutation)
    if (bilingual && !SK.YT.isAsr && SK.YT.active) {
      _updateNonAsrBilingualOverlay();
    }
    // non-ASR 退出雙語回純中文:對 visible segment 重跑 replaceSegmentEl
    // (此時雙語=false,replaceSegmentEl 會走 _setSegmentText 把英文換成中文)。
    // _injectedSegmentText 比對確保已是我們注入譯文的不會被誤改。
    if (!bilingual && !SK.YT.isAsr && SK.YT.active) {
      document.querySelectorAll('.ytp-caption-segment').forEach((el) => {
        try { replaceSegmentEl(el); } catch (_) {}
      });
    }
  }
  // 暴露給 spec 用(youtube-bilingual-overlay 路徑 A regression)
  SK._applyBilingualMode = _applyBilingualMode;

  // ─── 原生字幕該不該藏：單一決策 ────────────────────────────
  // 藏原生字幕的前提是「我們有東西可以取代它」。ASR 與雙語模式把原生字幕藏起來、改由 overlay
  // 顯示；翻譯失敗（API Key 失效 / 配額用完 / 離線）或遲遲沒回時 overlay 是空的，原生字幕又
  // 被藏著——畫面完全沒有字幕，使用者只看到一次幾秒的錯誤提示。
  // 規則：模式本身要藏（_applyBilingualMode 的 truth table）且目前視窗「不是翻不出來」才藏。
  // 翻不出來 = 目前播放位置所在的視窗沒有任何譯文，而且
  //   - 上一次嘗試整個失敗（translateWindowFrom 收尾記在 windowAttempts.failed），或
  //   - 已送出超過 NATIVE_FALLBACK_STALL_MS 還沒有任何一批回來
  // 正常流程（視窗已翻完 / 剛送出還在等 / 還沒輪到）維持藏著，啟動瞬間不會先閃一下原文字幕。
  // 之後該視窗有譯文進來（重試成功、慢的那批終於回來）或播到下一個翻好的視窗，下一次重算就藏回去。
  // 重算時機：_applyBilingualMode、timeupdate、seeked、每個視窗收尾。不另開 timer——
  // 暫停中不重算無妨（原生字幕也不會前進）。
  // 回傳 true / false；null = 無從判斷（廣告播放中），維持現狀
  const NATIVE_FALLBACK_STALL_MS = 8000;
  function _windowHasTranslation(windowStartMs, windowEndMs) {
    const YT = SK.YT;
    if (YT.isAsr) {
      return YT.displayCues.some(c => c && c.targetText && c.startMs >= windowStartMs && c.startMs < windowEndMs);
    }
    return YT.rawSegments.some(s => s.startMs >= windowStartMs && s.startMs < windowEndMs && !!YT.captionMap.get(s.normText));
  }
  function _shouldHideNativeCaptions(bilingual) {
    const YT = SK.YT;
    if (!(bilingual || YT.isAsr)) return false;
    if (_shouldSkipBecauseAlreadyInTarget()) return false;
    if (_isAdPlaying()) return null;
    const nowMs = _contentTimeMs();
    if (nowMs == null) return true;   // 沒有 video（播放器還沒掛）→ 照模式
    const windowSizeMs = ((YT.config || DEFAULT_YT_CONFIG).windowSizeS || 30) * 1000;
    const windowStartMs = Math.floor(nowMs / windowSizeMs) * windowSizeMs;
    if (YT.translatedWindows.has(windowStartMs)) return true;
    const attempt = YT.windowAttempts.get(windowStartMs);
    if (!attempt) return true;        // 還沒輪到這個視窗
    const inFlight = YT.translatingWindows.has(windowStartMs);
    const stuck = attempt.failed || (inFlight && Date.now() - attempt.startedAt > NATIVE_FALLBACK_STALL_MS);
    if (!stuck) return true;
    // overlay 上還有前一個視窗延續過來的句子時不放原文出來，避免兩組字幕疊在一起
    if (YT.isAsr && _findActiveCue(nowMs)?.targetText) return true;
    return _windowHasTranslation(windowStartMs, windowStartMs + windowSizeMs);
  }
  function _syncNativeCaptionHiding(bilingual = SK.YT.config?.bilingualMode === true) {
    const root = _getPlayerRoot();
    if (!root) return;
    const hide = _shouldHideNativeCaptions(bilingual);
    if (hide === null) return;
    // 狀態沒變就不碰 DOM（timeupdate 每秒數次都會來）
    if (root.classList.contains(_ASR_PLAYER_CLASS) === hide && document.getElementById(_ASR_HIDE_CSS_ID)) return;
    _setAsrHidingMode(hide);
  }
  SK._ytShouldHideNativeCaptions = _shouldHideNativeCaptions;   // regression spec 用
  SK._ytSyncNativeCaptionHiding = _syncNativeCaptionHiding;

  // 讀 YouTube 原生字幕字體大小(已套用使用者字幕設定 + player size 自適應比例)。
  // 多重 fallback:首選 caption-segment、退而 caption-window、再退「上次讀到的有效值」、
  // 最後才用 video 高度 4.5%。
  //
  // v1.10.26：人聲停止但影片繼續時 YouTube 把原生 .ytp-caption-segment / .caption-window
  //   從 DOM 移除（無字幕空窗），但我們的 ASR overlay 因「中文閱讀時間補償」延長 endMs
  //   還在顯示譯文。這段空窗期過去會掉到 video.offsetHeight × 0.045 啟發式——這個值約等於
  //   YouTube 預設 100% 字幕大小，完全忽略使用者的字幕大小設定（例：設 50% 的人會看到字
  //   突然跳成 ~100%＋）。結構性修法：原生字幕字體大小是「單一事實」，來源元素短暫消失時
  //   保留上次讀到的有效值，不用無視使用者設定的影片高度啟發式重算（CLAUDE.md §8）。
  let _lastGoodCaptionFontSize = 0;
  function _readNativeCaptionFontSize() {
    const seg = document.querySelector('.ytp-caption-segment');
    if (seg) {
      // 若該 segment 已被非 ASR 單語 path 套過字級 scale,inline 字級是「base × scale」,
      // 要讀回我們存的 YouTube 原始基準(dataset.skBaseFs)避免回授;沒套過才讀 computed。
      const baseAttr = seg.dataset ? parseFloat(seg.dataset.skBaseFs) : NaN;
      const fz = (Number.isFinite(baseAttr) && baseAttr > 0)
        ? baseAttr
        : parseFloat(getComputedStyle(seg).fontSize);
      if (Number.isFinite(fz) && fz > 0) { _lastGoodCaptionFontSize = fz; return fz; }
    }
    const win = document.querySelector('.caption-window');
    if (win) {
      const fz = parseFloat(getComputedStyle(win).fontSize);
      if (Number.isFinite(fz) && fz > 0) { _lastGoodCaptionFontSize = fz; return fz; }
    }
    // 空窗期:原生字幕元素暫時不在 DOM,沿用上次讀到的有效值(保住使用者字幕大小設定)
    if (_lastGoodCaptionFontSize > 0) return _lastGoodCaptionFontSize;
    // 從沒讀到過任何原生字幕(首次 fallback):才用 video 高度啟發式估一個
    const video = _getVideoEl();
    if (video && video.offsetHeight) return Math.round(video.offsetHeight * 0.045);
    return 18;
  }
  // 暴露給 spec 用(youtube-caption-fontsize-gap 路徑 A regression)
  SK._readNativeCaptionFontSize = _readNativeCaptionFontSize;
  SK._resetCaptionFontSizeCache = () => { _lastGoodCaptionFontSize = 0; };

  // 讀 YouTube 原生字幕的 font-family(YouTube 用 inline style 設定,預設 sans-serif,
  // 走系統字型 → macOS=PingFang TC、Windows=Microsoft JhengHei、Linux=Noto Sans CJK TC)。
  // 使用者自訂(設定面板選 Monospace / Serif 等)也會被讀到。
  function _readNativeCaptionFontFamily() {
    const seg = document.querySelector('.ytp-caption-segment');
    if (seg) {
      const ff = getComputedStyle(seg).fontFamily;
      if (ff) return ff;
    }
    const win = document.querySelector('.caption-window');
    if (win) {
      const ff = getComputedStyle(win).fontFamily;
      if (ff) return ff;
    }
    return '"PingFang TC", "Microsoft JhengHei", "微軟正黑體", "Heiti TC", "Noto Sans CJK TC", sans-serif';
  }

  // v2.0.85:overlay 文字/背景顏色同步——YouTube 字幕樣式設定(字型顏色、背景顏色、
  // 各自的透明度)是「單一事實」,原生 .ytp-caption-segment 的 computed color /
  // background-color 已是使用者設定的合成結果(顏色 × 透明度)。overlay 硬編
  // #fff / rgba(0,0,0,0.75) 會讓這組設定看起來無效(使用者回報)。
  // 比照 _readNativeCaptionFontSize:來源元素短暫消失(無字幕空窗)時沿用上次讀到的
  // 有效值;從沒讀到過回 null,交給 shadow CSS var 的 fallback 預設值。
  // 注:ASR 模式藏原生字幕走 visibility/opacity(見 _ensureAsrStylesheet 註解),
  // computed color 不受影響,藏起來照樣讀得到。
  let _lastGoodCaptionColors = null;
  function _readNativeCaptionColors() {
    const seg = document.querySelector('.ytp-caption-segment');
    if (seg) {
      const cs = getComputedStyle(seg);
      if (cs.color || cs.backgroundColor) {
        _lastGoodCaptionColors = { color: cs.color, background: cs.backgroundColor };
      }
    }
    return _lastGoodCaptionColors;
  }
  // 把讀到的顏色寫進 overlay host 的 CSS variables(.cue-block / .src / .tgt 消費)
  function _applyNativeCaptionColors(host) {
    const colors = _readNativeCaptionColors();
    if (!colors || !host) return;
    if (colors.color) host.style.setProperty('--sk-cue-color', colors.color);
    if (colors.background) host.style.setProperty('--sk-cue-bg', colors.background);
  }
  // 暴露給 spec 用(youtube-caption-color-sync 路徑 A regression)
  SK._readNativeCaptionColors = _readNativeCaptionColors;
  SK._applyNativeCaptionColors = _applyNativeCaptionColors;
  SK._resetCaptionColorsCache = () => { _lastGoodCaptionColors = null; };

  // displayCues 找當前命中的 cue。資料量典型 < 200,linear scan 足夠。
  // 若使用者拖進度條跳到很遠位置,timeupdate 觸發後會自動命中新 cue。
  //
  // v1.6.21:effectiveEnd clamp 到「下一個 cue 的 startMs」,避免閱讀補償延長(_upsertDisplayCue
  // 內) 造成的 endMs 跟下一句重疊;若無下一句,沿用 cue.endMs。
  // 2026-09-11：加 SK.ASR_CUE_LEAD_MS 統一提前量（見 content-ns.js 該常數註解）——整條顯示
  // 時間軸提前，cue 起點與終點一起前移，鄰接 clamp 語意不變。
  // YT overlay / Drive 浮層共用的「目前該顯示哪條 cue」查表（2026-09-11 code review：原本
  // Drive 端 _findActiveEntryIdx 是本函式的手抄鏡像，ASR_CUE_LEAD_MS 一加進來就 drift——
  // YT 提前 1s、Drive 貼齊語音；邊界 `<=` vs `<` 也不同。收成單一實作，兩邊只傳自己的陣列）。
  // cues 元素需有 startMs / endMs；sparse / null 元素跳過。回傳索引，-1 = 無。
  function _findActiveCueIdx(cues, currentMs) {
    if (!cues || !cues.length) return -1;
    currentMs = currentMs + (SK.ASR_CUE_LEAD_MS || 0);
    // v1.8.14: _upsertDisplayCue 已用 findIndex upsert + sort,同 startMs 只留一筆,
    // 所以 cues[i+1].startMs 必嚴格大於 cues[i].startMs(若 i+1 存在)。
    // 從原本 O(N²) 內 loop 簡化為 O(N) 線性掃描。
    // v1.9.22:加 c / next null guard,跟 _upsertDisplayCue 同一個 sparse array 防禦。
    for (let i = 0; i < cues.length; i++) {
      const c = cues[i];
      if (!c) continue;
      const next = cues[i + 1];
      const nextStart = (next) ? next.startMs : Infinity;
      const effectiveEnd = Math.min(c.endMs, nextStart);
      if (currentMs >= c.startMs && currentMs <= effectiveEnd) return i;
    }
    return -1;
  }
  function _findActiveCue(currentMs) {
    const cues = SK.YT.displayCues;
    const idx = _findActiveCueIdx(cues, currentMs);
    return idx >= 0 ? cues[idx] : null;
  }

  // ASR 片段合句時的行間接合（2026-09-11 code review）：英文等以空白分詞的語言行與行之間
  // 必須補空白（join('') 會讓跨行單字黏成「moretime」），但 ja / zh / th 等不分詞語言補了
  // 反而在句中塞進空格（送 LLM 的原文與雙語 .src 顯示都帶空格）。依字幕軌語言決定接合字元。
  // chooser 會切到影片原語 ASR 軌，ASR 已非 en-only。
  const _ASR_NO_SPACE_LANG_RE = /^(ja|zh|th|lo|km|my|bo)(-|_|$)/i;
  function joinSegTexts(texts, lang) {
    const sep = (lang && _ASR_NO_SPACE_LANG_RE.test(String(lang))) ? '' : ' ';
    return texts.join(sep);
  }

  // 批次 7 量測用（2026-09-14）：dev tail 下累積 _updateOverlay 呼叫數 / 總耗時 / 最大單次，
  // GET_STATE 的 yt.overlayProf 回報。flag 載入時算一次，商店版零成本。
  const _OVERLAY_PROF = (() => { try { return !!SK.isDevTailBuild?.(); } catch (_) { return false; } })();
  function _updateOverlay() {
    if (!_OVERLAY_PROF) return _updateOverlayImpl();
    const t0 = performance.now();
    try { return _updateOverlayImpl(); } finally {
      const dt = performance.now() - t0;
      const P = SK.YT._overlayProf || (SK.YT._overlayProf = { calls: 0, totalMs: 0, maxMs: 0 });
      P.calls++; P.totalMs += dt; if (dt > P.maxMs) P.maxMs = dt;
    }
  }
  function _updateOverlayImpl() {
    const YT = SK.YT;
    if (!YT.active || !YT.isAsr) return;
    // CC 關閉時清空 overlay(避免最後一條中文 cue 卡在畫面上)。
    // 不在 _observeCcButton 一次性清掉就好的原因:timeupdate 仍會觸發,
    // 若這裡不擋住會被 _findActiveCue → _setOverlayContent 重新寫回。
    if (YT.ccPaused) {
      _setOverlayContent('');
      return;
    }
    if (!YT.videoEl) return;
    // 廣告播放中：廣告與正片共用同一個 <video>，currentTime 是廣告的時間——照它查 cue 會把正片
    // 開頭的譯文疊在廣告畫面上。廣告期間清空，廣告結束後下一次 timeupdate 自然恢復
    const currentMs = _contentTimeMs(YT.videoEl);
    if (currentMs == null) {
      _setOverlayContent('');
      return;
    }
    // v2.3.0:播畢狀態為準——'ended' 事件清空後,若仍有晚到的 timeupdate(YouTube
    // endscreen 等會再 fire),不擋住會被 _findActiveCue 重新寫回(最後一句 endMs
    // 經閱讀補償常超過影片長度,currentTime=duration 仍命中)。與 onVideoEnded
    // 互補:事件負責「立即清」,這裡負責「ended 期間不重寫」。
    if (YT.videoEl.ended) {
      _setOverlayContent('');
      return;
    }
    // 動態同步 native caption font-size / font-family 到 overlay
    // (fullscreen / theatre / 字幕大小設定 / 使用者字型選擇變更時自動跟上)
    const host = _ensureOverlay();
    if (host) {
      const nativeFz = _readNativeCaptionFontSize();
      host.style.setProperty('--sk-cue-size', _scaledCueSizePx(nativeFz) + 'px');
      const nativeFf = _readNativeCaptionFontFamily();
      if (nativeFf) host.style.setProperty('--sk-cue-font-family', nativeFf);
      // v2.0.85:文字/背景顏色跟隨 YouTube 字幕樣式設定
      _applyNativeCaptionColors(host);
    }
    const cue = _findActiveCue(currentMs);
    // v1.8.20: ASR + 純中文模式下,replaceSegmentEl L1909 會 early return 跳過
    // L1934 的 hideCaptionStatus → 「翻譯中…」永遠殘留。改在 overlay 寫入時若有
    // 中文 cue 命中,就主動 hide(冪等,沒 status indicator 時直接 return)。
    if (cue && cue.targetText) hideCaptionStatus();
    // v1.8.42:ASR 雙語把 sourceText(英文)也寫進 overlay .src,跟 non-ASR 雙語視覺一致
    //         (中英都在同一塊黑底)。純中文模式 sourceText=undefined,.src 自動 hidden。
    const isBilingual = YT.config?.bilingualMode === true;
    const targetText = cue ? cue.targetText : '';
    const sourceText = (isBilingual && cue) ? cue.sourceText : undefined;
    _setOverlayContent(targetText, sourceText);
    // ASR 雙語 native CC 已藏,overlay 對齊 native cw bottom 取代視覺位置
    if (isBilingual && cue) _updateOverlayAnchor();
  }

  // 中文閱讀時間補償:LLM 自由分句把多段 ASR 合成一句中文,中文密度高,
  // 原 endMs(=該句最後一個 ASR 片段的 startMs)往往讓使用者讀不完。
  //   每字 200ms + 最低 800ms 下限(實測校準:250/1000 偏長 ~0.5s)。
  //   超過下一句 startMs 時由 _findActiveCue 自動 clamp,不會視覺重疊。
  const _ASR_READ_MS_PER_CHAR = 200;
  const _ASR_MIN_READ_MS       = 800;

  // 加入 cue 到 displayCues。
  //   - 同 startMs upsert(progressive 模式 LLM 覆蓋 heuristic 用)
  //   - opts.replaceRange=true(LLM 路徑用):清除 startMs 落在 (新 cue.startMs, 傳入 endMs)
  //     範圍內的舊 cue,避免 progressive 模式下「LLM 沒同 startMs」的 heuristic cue 殘留 →
  //     視覺上預設分句 / AI 分句疊來疊去。v2.0.54 起傳入 endMs = 時間軸分割區間終點
  //     (_resolveAsrEntryTimeline,= 下一個 LLM cue 的 startMs),清除範圍恰等於本句
  //     實際涵蓋範圍。**不可用延長後 adjustedEnd**:閱讀延長只是「給使用者讀完已有譯文
  //     的時間」,不該擴張清除範圍——會把本句沒 cover 的中段 heuristic cue 清掉。
  //   - 寫完按 startMs 排序,確保 _findActiveCue 找 nextStart 順序正確
  // endMs 自動延長至少夠中文閱讀時間(用於顯示 cue 的 endMs)。
  function _upsertDisplayCue(startMs, endMs, sourceText, targetText, opts) {
    const cues = SK.YT.displayCues;
    const trans = String(targetText || '');
    const llmEndMs = Number(endMs) || 0;          // LLM 原始 endMs(供 replaceRange 用)
    const idealReadMs = Math.max(_ASR_MIN_READ_MS, trans.length * _ASR_READ_MS_PER_CHAR);
    const adjustedEnd = Math.max(llmEndMs, Number(startMs) + idealReadMs);
    const next = { startMs, endMs: adjustedEnd, sourceText: sourceText || '', targetText: trans };

    // LLM 路徑清除被覆蓋的舊 cues(heuristic 殘留)。
    // 範圍上限用 llmEndMs 不用 adjustedEnd——避免清掉 LLM 沒 cover 的中段 heuristic。
    // v1.9.22:加 `c &&` 防禦 — 實機 log 看到 'asr llm overlay failed: Cannot read
    // properties of undefined (reading startMs)' × 6 次,代表這個 cues 陣列偶爾出現
    // undefined slot(疑似 race condition 或 sparse array)。null check 比追根因
    // 安全 — 反正 undefined cue 本來就該被忽略。
    if (opts && opts.replaceRange) {
      for (let i = cues.length - 1; i >= 0; i--) {
        const c = cues[i];
        if (c && c.startMs > startMs && c.startMs < llmEndMs) cues.splice(i, 1);
      }
    }

    const idx = cues.findIndex(c => c && c.startMs === startMs);
    if (idx >= 0) cues[idx] = next;
    else cues.push(next);

    // 排序前過濾掉 undefined / null slot(防 sparse array;sort comparator 對 undefined
    // 行為未定義,且可能整個 throw)
    if (cues.some(c => !c)) {
      const filtered = cues.filter(c => !!c);
      cues.length = 0;
      cues.push(...filtered);
    }
    cues.sort((a, b) => a.startMs - b.startMs);
    _scheduleIosFsTrackRefresh();   // iOS 原生全螢幕字幕軌跟著 displayCues 變更刷新
  }

  // ─── iOS 原生全螢幕字幕軌(native TextTrack fallback) ─────────
  //
  // 問題:iPhone / iPad Safari 按全螢幕走 video.webkitEnterFullscreen() 進「原生
  //       播放器」(系統 AVPlayer 層),只把 <video> 元素本身搬進去——所有疊在
  //       影片上的 DOM(我們的 shinkansen-yt-overlay、甚至 YouTube 自己的 caption
  //       div)全部留在後面被蓋住 → 全螢幕字幕整個消失。Element.requestFullscreen()
  //       在 iPhone 不支援,桌面那套「讓整個 #movie_player 進 top layer」用不了。
  //
  // 解法:原生播放器唯一吃得進去的文字是 <video> 的 native TextTrack。把 displayCues
  //       鏡像成一條 VTTCue TextTrack 掛在 video 上,平常 mode='hidden'(交給 DOM
  //       overlay 顯示),偵測到 webkitbeginfullscreen 才切 'showing' 讓原生播放器
  //       渲染,webkitendfullscreen 再切回 'hidden'。
  //
  // 子母畫面(iOS / iPadOS / macOS Safari)同理:PiP 視窗只有 <video>,overlay 留在
  //       網頁上 → presentation mode 為 picture-in-picture 時同樣切 'showing'。
  //
  // 取捨:全螢幕字幕外觀由 iOS 系統字幕設定(設定→輔助使用→字幕)控制,無法照搬
  //       overlay 那塊「中英共用黑底」。但「看得到」遠勝「消失」,屬 iPhone 平台硬限制。
  //
  // 訊號層次(本模組驗到哪、沒驗到哪 — 見 CLAUDE.md 工作流原則 §3):
  //   - 自動測得到:_buildIosFsTrackCues 的 cue 組裝(雙語 src\ntgt / 純譯文 / ms→s
  //     換算 / endMs clamp 到下一句)→ 有 regression spec。
  //   - 自動測不到:_usesNativeCueTrack gate、webkitbegin/endfullscreen 與子母畫面的
  //     真實切換、原生播放器 / PiP 視窗渲染 → 只能 Safari 實機驗(harness 是桌面
  //     Chromium,gate 回 false)。進 PENDING_REGRESSION。

  const _IOS_FS_TRACK_MARKER = 'shinkansen-yt-fs';
  let _iosFsBeginHandler = null;
  let _iosFsEndHandler   = null;
  let _iosFsModeHandler  = null;   // webkitpresentationmodechanged(iPadOS)
  let _iosFsDocFsHandler = null;   // document fullscreenchange(iPad element fullscreen)
  let _iosFsRefreshPending = false;

  // iOS Safari 偵測:iPhone/iPad UA,或 iPadOS 13+ 偽裝成 Mac(用 maxTouchPoints 判)。
  function _isIOSSafari() {
    const ua = navigator.userAgent || '';
    if (/iP(hone|ad|od)/.test(ua)) return true;
    // iPadOS 桌面版 UA 偽裝成 MacIntel,但有觸控點
    return navigator.platform === 'MacIntel' && (navigator.maxTouchPoints || 0) > 1;
  }

  // 需要「原生字幕軌」通道的平台:iOS / iPadOS Safari(原生全螢幕 + 子母畫面)與
  // macOS Safari(子母畫面)。子母畫面視窗只搬 <video> 本身,DOM overlay 進不去,
  // 跟 iOS 原生全螢幕是同一個問題。用能力偵測(webkitSetPresentationMode 是 Safari
  // 才有的 API)而非 UA,原生 macOS 版與 iOS app on Mac 兩條路徑都涵蓋。
  // Chromium / Firefox 沒有這個 API → false,整個模組維持 early return。
  function _usesNativeCueTrack() {
    if (_isIOSSafari()) return true;
    return typeof HTMLVideoElement !== 'undefined' &&
      typeof HTMLVideoElement.prototype.webkitSetPresentationMode === 'function';
  }

  // 從 displayCues 組裝原生字幕軌的 cue 陣列:[{ startSec, endSec, text }]。
  //   - 雙語:text = sourceText + '\n' + targetText(原文上、譯文下,跟 overlay 同序)
  //   - 純譯文:text = targetText
  //   - endSec clamp 到下一句 startMs(比照 _findActiveCue,避免閱讀補償延長造成原生
  //     播放器同時顯示兩句)
  function _buildIosFsTrackCues() {
    const YT = SK.YT;
    const isBilingual = YT.config?.bilingualMode === true;
    // ASR 路徑把顯示單位寫進 displayCues(_upsertDisplayCue),非 ASR(原生 / 人工字幕)
    // 路徑不寫 displayCues——譯文存在 captionMap(key=normText),平常注入回 .ytp-caption-segment
    // DOM。所以 displayCues 為空時改用 rawSegments(時間軸)+ captionMap(譯文)組裝,
    // 否則 iOS 原生全螢幕只剩 ASR 有字幕、原生字幕翻譯整個消失。
    // 用「displayCues 是否有資料」分流而非 isAsr 旗標:資料導向,且讓既有 ASR cue 組裝測試不動。
    const cues = (YT.displayCues && YT.displayCues.length)
      ? _buildIosFsCuesFromDisplayCues(isBilingual)
      : _buildIosFsCuesFromRawSegments(isBilingual);
    // v2.3.0(症狀:iPadOS 全螢幕影片播完,最後一句字幕留在黑畫面):閱讀補償 /
    // 最後一句 +4s 會把 endSec 推超過影片長度;播畢時 currentTime 停在 duration,
    // 仍落在 cue 區間 → 原生渲染器持續顯示。把所有 cue 的 endSec clamp 到
    // duration,cue 區間 [start, end) 在 t=duration 時自然失效。
    return _clampCuesToDuration(cues, YT.videoEl ? YT.videoEl.duration : NaN);
  }
  SK._buildIosFsTrackCues = _buildIosFsTrackCues;   // regression spec 用
  SK._findActiveCue = _findActiveCue;               // regression spec 用（youtube-asr-cue-lead）

  // 純函式:cue endSec clamp 到影片長度。duration 非有限值(NaN / Infinity,
  // metadata 未載入或直播)不動;clamp 後區間退化(end <= start)的 cue 移除。
  function _clampCuesToDuration(cues, durationSec) {
    if (!Number.isFinite(durationSec) || durationSec <= 0) return cues;
    const out = [];
    for (const c of cues) {
      const endSec = Math.min(c.endSec, durationSec);
      if (endSec > c.startSec) out.push({ ...c, endSec });
    }
    return out;
  }
  SK._clampCuesToDuration = _clampCuesToDuration;   // regression spec 用

  // ASR(及任何已寫 displayCues 的路徑)：直接從顯示單位組 cue。
  function _buildIosFsCuesFromDisplayCues(isBilingual) {
    const src = SK.YT.displayCues;
    const out = [];
    for (let i = 0; i < src.length; i++) {
      const c = src[i];
      if (!c || !c.targetText) continue;
      const next = src[i + 1];
      const nextStart = next ? next.startMs : Infinity;
      const endMs = Math.min(c.endMs, nextStart);
      if (!(endMs > c.startMs)) continue;     // 退化區間跳過(VTTCue 要 end > start)
      let text = String(c.targetText);
      if (isBilingual && c.sourceText) text = String(c.sourceText) + '\n' + text;
      // 統一提前量（同 _findActiveCue）：整條時間軸前移，起點不得為負
      const lead = SK.ASR_CUE_LEAD_MS || 0;
      const startSec = Math.max(0, c.startMs - lead) / 1000;
      const endSec = (endMs - lead) / 1000;
      if (!(endSec > startSec)) continue;
      out.push({ startSec, endSec, text });
    }
    return out;
  }

  // 非 ASR(原生 / 人工字幕)：rawSegments 帶時間軸,captionMap 帶譯文。先依 groupId 把多行
  // 字幕合成顯示單位(跟 buildTranslationUnits preserve=true / captionMap 寫入慣例一致:
  // 第一行 key 存合併譯文,其餘存空字串),再 join captionMap。
  //   - endMs:rawSegments 不帶 dur,用下一個顯示單位的 startMs 當結尾;最後一句沿用
  //     保守 4s(避免原生播放器同時疊兩句又不會瞬間消失)。
  //   - 未翻到(captionMap 無 key)/ dedup 後續行(空字串)→ 跳過。
  const _IOS_FS_LAST_CUE_MS = 4000;
  function _buildIosFsCuesFromRawSegments(isBilingual) {
    const YT = SK.YT;
    const segs = YT.rawSegments;
    const cap = YT.captionMap;
    if (!segs || !segs.length || !cap || !cap.size) return [];
    // 1) 合成顯示單位 [{ startMs, srcText, key }]
    const units = [];
    let i = 0;
    while (i < segs.length) {
      const seg = segs[i];
      if (!seg) { i++; continue; }
      if (seg.groupId != null) {
        const group = [seg];
        let j = i + 1;
        while (j < segs.length && segs[j] && segs[j].groupId === seg.groupId) { group.push(segs[j]); j++; }
        units.push({ startMs: group[0].startMs, srcText: joinSegTexts(group.map(s => s.text), YT.captionLang), key: group[0].normText });
        i = j;
      } else {
        units.push({ startMs: seg.startMs, srcText: seg.text, key: seg.normText });
        i++;
      }
    }
    // 2) join 譯文 + 算 endMs
    const out = [];
    for (let k = 0; k < units.length; k++) {
      const u = units[k];
      const trans = cap.get(u.key);
      if (!trans) continue;     // undefined(未翻)或 ''(dedup 後續行)→ 跳過
      const next = units[k + 1];
      const endMs = next ? next.startMs : (u.startMs + _IOS_FS_LAST_CUE_MS);
      if (!(endMs > u.startMs)) continue;
      let text = String(trans);
      if (isBilingual && u.srcText) text = String(u.srcText) + '\n' + text;
      out.push({ startSec: u.startMs / 1000, endSec: endMs / 1000, text });
    }
    return out;
  }
  SK._buildIosFsCuesFromRawSegments = _buildIosFsCuesFromRawSegments;   // regression spec 用

  // 把 cue 陣列灌進「我們的」native TextTrack(find-or-create + 清舊 cue + 重灌)。
  function _ensureIosFsTrack(video, cues, showNow) {
    let track = null;
    const list = video.textTracks;
    for (let i = 0; i < list.length; i++) {
      if (list[i] && list[i].__skCreateBy === _IOS_FS_TRACK_MARKER) { track = list[i]; break; }
    }
    if (!track) {
      const lang = SK.STATE?.targetLanguage || 'zh-TW';
      track = video.addTextTrack('subtitles', 'Shinkansen', lang);
      track.__skCreateBy = _IOS_FS_TRACK_MARKER;
    } else {
      while (track.cues && track.cues.length) track.removeCue(track.cues[0]);
    }
    track.mode = showNow ? 'showing' : 'hidden';
    for (const c of cues) {
      try { track.addCue(new VTTCue(c.startSec, c.endSec, SK.escapeCueText(c.text))); } catch (e) { /* 單 cue 失敗不影響其他 */ }
    }
    return track;
  }
  SK._ensureIosFsTrack = _ensureIosFsTrack;   // regression spec 用(Chromium 也支援 addTextTrack/VTTCue)

  // 把非我們的字幕軌全壓 hidden,避免原生全螢幕 / 子母畫面跟 YouTube native track 疊字。
  // YouTube 自己在 <video> 掛一條「YouTube Captions」軌,presentation mode 離開 inline
  // (原生全螢幕 / 子母畫面)時切 showing、回 inline 時切 hidden。
  // 被我們從 showing 壓掉的軌記在 _foreignTracksHiddenByUs,停止翻譯時還原(見
  // _restoreForeignTextTracks)。
  const _foreignTracksHiddenByUs = new Set();
  function _hideForeignTextTracks(video) {
    const list = video.textTracks;
    for (let i = 0; i < list.length; i++) {
      const t = list[i];
      if (t && t.__skCreateBy !== _IOS_FS_TRACK_MARKER && t.mode !== 'disabled') {
        if (t.mode === 'showing') _foreignTracksHiddenByUs.add(t);
        try { t.mode = 'hidden'; } catch (e) {}
      }
    }
  }

  // 停止翻譯時把先前壓掉的軌還原成 showing——只在 video 仍在原生全螢幕 / 子母畫面時做。
  // 已回 inline 的話 YouTube 自己早就把軌切回 hidden,此時還原成 showing 反而會在
  // 視窗內多畫一組原生 cue,所以只清紀錄不動 mode。
  function _restoreForeignTextTracks(video) {
    const pm = video.webkitPresentationMode;
    const outsideInline = pm === 'fullscreen' || pm === 'picture-in-picture';
    for (const t of _foreignTracksHiddenByUs) {
      if (outsideInline && t.mode === 'hidden') {
        try { t.mode = 'showing'; } catch (e) {}
      }
    }
    _foreignTracksHiddenByUs.clear();
  }

  // ─── YouTube 字幕字級 scale（全平台統一旋鈕,2026-06-08）──────────────────────
  // ytSubtitle.captionScale（%,預設 100 = 跟隨各平台原生字幕大小,桌面零改變）。
  // 設定在 popup（只在 YouTube 影片頁顯示),一個值套兩條渲染路徑:
  //   - 桌面 / macOS / iOS 視窗內：乘到 overlay 的 --sk-cue-size（原生字級 px × scale/100）
  //   - iPhone / iPad 原生全螢幕：overlay 被系統播放器取代,改注入 video::cue { font-size: scale% }
  //     （真機驗證 iOS 原生全螢幕吃網頁 ::cue;Safari 18.2 起系統預設字幕樣式可被網頁覆寫,
  //      研究背景見 SPEC-PRIVATE §26.8）。只設 font-size,顏色 / 底色交回系統字幕設定。
  let _ytCaptionScale = 100;
  // 純函式:原生字級 px × scale → overlay 用 px。抽出供 regression 鎖對映。
  function _scaledCueSizePx(nativeFz) {
    return Math.round(nativeFz * _ytCaptionScale / 100);
  }
  SK._scaledCueSizePx = _scaledCueSizePx;   // regression spec 用
  // 非 ASR 單語 path:中文寫進 YouTube 原生 .ytp-caption-segment（大小由 YouTube inline 控）。
  // 把 scale 套到 segment inline 字級,讓「字幕大小」旋鈕對內建字幕也生效(否則只有 overlay
  // 路徑 = ASR / 雙語吃旋鈕,內建字幕單語不吃 → 使用者看到不一致)。
  //   - dataset.skBaseFs 捕捉 YouTube 原始基準一次(之後 inline 被我們覆寫成 base×scale,
  //     不能再從 inline 讀回);新字幕行 = 新 segment 帶 YouTube 新基準,全螢幕 / resize 自然跟上
  //     (僅切換當下那一句延遲到下一句才套新大小,次秒級)。
  //   - scale === 100 且從沒套過 → 完全不碰(預設零改變);套過再回 100 → 還原 base。
  function _applyScaleToSegment(el) {
    if (!el || !el.style) return;
    if (_ytCaptionScale === 100 && el.dataset.skBaseFs == null) return;
    if (el.dataset.skBaseFs == null) el.dataset.skBaseFs = el.style.fontSize || '';
    const base = parseFloat(el.dataset.skBaseFs);
    if (!Number.isFinite(base) || base <= 0) return;   // YouTube 沒給 inline 字級 → 不動
    const px = (_ytCaptionScale === 100 ? base : Math.round(base * _ytCaptionScale / 100)) + 'px';
    if (el.style.fontSize !== px) el.style.fontSize = px;
  }
  SK._applyScaleToSegment = _applyScaleToSegment;   // regression spec 用
  // scale≠100 時持續把畫面上「任何」字幕 segment 套成設定大小 —— 不論是 Shinkansen 譯文,
  // 還是 YouTube 自家字幕 / 帳號層級自動翻譯（這種情況 Shinkansen 沒接手寫字幕,光靠
  // _setSegmentText hook 接不到新字幕行）。使用者在 popup 設「字幕大小」就期望畫面字幕即此
  // 大小,不該因字幕來源不同而失效。rAF 合併避免高頻 mutation 狂呼;_applyScaleToSegment
  // idempotent + 值相同不重設,observer 不會自觸發迴圈。scale=100 停掉 observer 並還原 base。
  let _captionScaleObserver = null;
  let _captionScaleRaf = 0;
  let _captionScaleRetryTimer = 0;
  function _applyScaleToAllSegments() {
    document.querySelectorAll('.ytp-caption-segment').forEach(_applyScaleToSegment);
  }
  function _startCaptionScaleObserver(retries) {
    if (_captionScaleObserver) { _applyScaleToAllSegments(); return; }
    // 重試鏈只留一條：再次呼叫（SPA 進 watch 頁 / 改設定）從頭重新倒數，不疊加
    if (_captionScaleRetryTimer) { clearTimeout(_captionScaleRetryTimer); _captionScaleRetryTimer = 0; }
    const root = document.querySelector('#movie_player');
    if (!root) {
      // 播放器還沒就緒（page load 初期）→ 短重試,避免去觀察整個 body（太重）
      if ((retries == null ? 10 : retries) > 0) {
        _captionScaleRetryTimer = setTimeout(() => {
          _captionScaleRetryTimer = 0;
          _startCaptionScaleObserver((retries == null ? 10 : retries) - 1);
        }, 1000);
      }
      return;
    }
    _captionScaleObserver = new MutationObserver(() => {
      if (_captionScaleRaf) return;             // 合併同一幀內的多個 mutation
      _captionScaleRaf = requestAnimationFrame(() => { _captionScaleRaf = 0; _applyScaleToAllSegments(); });
    });
    _captionScaleObserver.observe(root, { childList: true, subtree: true });
    _applyScaleToAllSegments();
  }
  function _stopCaptionScaleObserver() {
    if (_captionScaleRetryTimer) { clearTimeout(_captionScaleRetryTimer); _captionScaleRetryTimer = 0; }
    if (_captionScaleObserver) { _captionScaleObserver.disconnect(); _captionScaleObserver = null; }
    if (_captionScaleRaf) { cancelAnimationFrame(_captionScaleRaf); _captionScaleRaf = 0; }
  }
  // 純函式:scale → iOS 原生全螢幕 ::cue font-size CSS。抽出供 regression 鎖對映（iOS 原生
  // 全螢幕實際渲染那層 harness 碰不到,只能測 CSS 生成,屬訊號層次 path B,見 spec 註解）。
  function _buildIosFsCueCss(scale) {
    return `video::cue,\nvideo::-webkit-media-text-track-display {\n  font-size: ${scale}% !important;\n}`;
  }
  SK._buildIosFsCueCss = _buildIosFsCueCss;   // regression spec 用
  function _ensureIosFsCueStyle() {
    const existing = document.getElementById('sk-ios-fs-cue-style');
    // scale = 100（預設）→ 完全不覆寫原生字幕渲染:移除任何既有 style,把全螢幕字級交回
    // iOS 系統字幕設定(依影片大小算出的原生字級)。無條件注入 `font-size: 100% !important`
    // 會壓掉系統的字級基準,iPhone 原生全螢幕字幕會縮到看不見 → 使用者看到的就是「字幕消失」。
    // 等同 v1.10.27(實機驗收正常那版)「不注入任何 cue style」的已驗證良好狀態。
    if (_ytCaptionScale === 100) {
      if (existing) existing.remove();
      return;
    }
    let st = existing;
    if (!st) {
      st = document.createElement('style');
      st.id = 'sk-ios-fs-cue-style';
      (document.head || document.documentElement).appendChild(st);
    }
    st.textContent = _buildIosFsCueCss(_ytCaptionScale);
  }
  // 設定變更即時套用:更新 scale → 重套 overlay --sk-cue-size（視窗內,全平台）+ iOS ::cue style。
  // overlay 在播放中每幀 timeupdate 也會以 _scaledCueSizePx 重套;此處額外做一次即時 reflow,
  // 讓暫停 / 非播放時改設定也立刻生效。
  function _applyYtCaptionScale(scale) {
    const n = Number(scale);
    if (Number.isFinite(n) && n >= 50 && n <= 400) _ytCaptionScale = Math.round(n);
    if (document.getElementById('sk-ios-fs-cue-style')) _ensureIosFsCueStyle();
    const host = document.querySelector(_OVERLAY_TAG);
    if (host) {
      const nativeFz = _readNativeCaptionFontSize();
      if (nativeFz) host.style.setProperty('--sk-cue-size', _scaledCueSizePx(nativeFz) + 'px');
    }
    // 原生 segment:scale≠100 啟動持續 observer（含立即套用一次）;=100 停掉 observer + 還原 base。
    if (_ytCaptionScale !== 100) {
      _startCaptionScaleObserver();
    } else {
      _stopCaptionScaleObserver();
      document.querySelectorAll('.ytp-caption-segment').forEach(_applyScaleToSegment);  // 還原 base
    }
  }
  SK._applyYtCaptionScale = _applyYtCaptionScale;   // regression spec 用

  // ─── 字幕顯示通道的單一決策(v2.3.0,修 iPad 全螢幕雙字幕)────────
  //
  // 症狀:iPadOS 按網頁播放器全螢幕鈕(element fullscreen,DOM overlay 仍可見)時,
  //       webkitbeginfullscreen 也會 fire,舊 handler 無條件把 native track 切
  //       'showing' → overlay + native cue 兩組字幕並排;要等下一批翻譯觸發
  //       _refreshIosFsTrack 以 presentationMode 重算才收回(「跑一段時間才恢復」)。
  //
  // 修法:track 該不該 showing 不再由 begin/end 事件各自無條件切,統一由
  //       「當下狀態」推導(單一資料源):
  //         - element fullscreen(document.fullscreenElement 有值,iPad 網頁播放器
  //           全螢幕)→ DOM overlay 可見 → track 必 hidden
  //         - video 進原生播放器(webkitPresentationMode === 'fullscreen' 且非
  //           element fullscreen,iPhone / iPad 原生全螢幕)→ overlay 被系統層蓋住
  //           → track showing
  //       事件(begin / end / presentationmodechanged / fullscreenchange)只負責
  //       「觸發重算」,不各自帶結論——時序亂序也不會留下錯態。
  //       同步時一併重壓 foreign track(YouTube 進出全螢幕會把自家 native track
  //       拉回 showing,也是「第二組字幕」的另一可能來源)。

  // 純決策函式(regression 鎖真值表用):
  //   presentationMode: video.webkitPresentationMode(桌面 Chromium 為 undefined)
  //   hasElementFullscreen: document.fullscreenElement 是否有值
  //   子母畫面:PiP 視窗只有 <video> 本身,overlay 留在網頁上 → track showing。
  //   不看 hasElementFullscreen——PiP 視窗跟網頁是兩個畫面,網頁有沒有全螢幕都一樣。
  function _iosFsTrackShouldShow(presentationMode, hasElementFullscreen) {
    if (presentationMode === 'picture-in-picture') return true;
    return presentationMode === 'fullscreen' && !hasElementFullscreen;
  }
  SK._iosFsTrackShouldShow = _iosFsTrackShouldShow;   // regression spec 用

  // 以當下真實狀態同步 track mode(冪等;teardown 後 track=disabled 不動)。
  function _syncIosFsTrackMode() {
    const video = SK.YT.videoEl || _getVideoEl();
    if (!video) return;
    const list = video.textTracks;
    let track = null;
    for (let i = 0; i < list.length; i++) {
      if (list[i] && list[i].__skCreateBy === _IOS_FS_TRACK_MARKER) { track = list[i]; break; }
    }
    if (!track || track.mode === 'disabled') return;
    const elementFs = !!(document.fullscreenElement || document.webkitFullscreenElement);
    const show = _iosFsTrackShouldShow(video.webkitPresentationMode, elementFs);
    try { track.mode = show ? 'showing' : 'hidden'; } catch (e) {}
    _hideForeignTextTracks(video);
  }
  SK._syncIosFsTrackMode = _syncIosFsTrackMode;   // regression spec 用

  // 主入口:重建原生字幕軌 + 綁定全螢幕 / 子母畫面進出事件。只在 Safari 系平台跑
  // (見 _usesNativeCueTrack),其他平台直接 return。

  function _refreshIosFsTrack() {
    if (!_usesNativeCueTrack()) return;
    const video = SK.YT.videoEl || _getVideoEl();
    if (!video || typeof video.addTextTrack !== 'function') return;
    try {
      _ensureIosFsCueStyle();
      _hideForeignTextTracks(video);
      const elementFs = !!(document.fullscreenElement || document.webkitFullscreenElement);
      const inFs = _iosFsTrackShouldShow(video.webkitPresentationMode, elementFs);
      _ensureIosFsTrack(video, _buildIosFsTrackCues(), inFs);
      // 重綁前先移除舊 handler(video 元素可能跨 session 沿用)
      if (_iosFsBeginHandler) video.removeEventListener('webkitbeginfullscreen', _iosFsBeginHandler);
      if (_iosFsEndHandler)   video.removeEventListener('webkitendfullscreen',   _iosFsEndHandler);
      if (_iosFsModeHandler)  video.removeEventListener('webkitpresentationmodechanged', _iosFsModeHandler);
      // 四種訊號都只觸發同一個「以當下狀態重算」,不各自帶結論
      _iosFsBeginHandler = () => _syncIosFsTrackMode();
      _iosFsEndHandler   = () => _syncIosFsTrackMode();
      _iosFsModeHandler  = () => _syncIosFsTrackMode();
      video.addEventListener('webkitbeginfullscreen', _iosFsBeginHandler);
      video.addEventListener('webkitendfullscreen',   _iosFsEndHandler);
      video.addEventListener('webkitpresentationmodechanged', _iosFsModeHandler);
      if (!_iosFsDocFsHandler) {
        _iosFsDocFsHandler = () => _syncIosFsTrackMode();
        document.addEventListener('fullscreenchange', _iosFsDocFsHandler);
        document.addEventListener('webkitfullscreenchange', _iosFsDocFsHandler);
      }
    } catch (e) {
      SK.sendLog?.('warn', 'youtube', 'ios fs track refresh failed: ' + e.message);
    }
  }

  // debounce:一批 _upsertDisplayCue 會連 push 數十條,300ms 合併成一次重建。
  function _scheduleIosFsTrackRefresh() {
    if (!_usesNativeCueTrack()) return;
    if (_iosFsRefreshPending) return;
    _iosFsRefreshPending = true;
    // 批次 8 C8:callback 加 session 守門——stop 跑完 _teardownIosFsTrack 後 300ms
    // debounce timer 才 fire 的話,_refreshIosFsTrack 會重新 addEventListener +
    // 把 track mode 從 disabled 拉回 hidden(teardown 語義破壞、handler 殘留到下個
    // session)。stop 後 YT.active=false,timer 直接放棄。
    setTimeout(() => {
      _iosFsRefreshPending = false;
      if (!SK.YT.active) return;
      _refreshIosFsTrack();
    }, 300);
  }

  // 停止時清掉我們的字幕軌 cue + 解綁全螢幕事件(TextTrack 本身無法移除,清空 cue
  // + mode='disabled' 即等同關閉)。
  function _teardownIosFsTrack() {
    const video = SK.YT.videoEl || _getVideoEl();
    if (!video) return;
    try {
      if (_iosFsBeginHandler) video.removeEventListener('webkitbeginfullscreen', _iosFsBeginHandler);
      if (_iosFsEndHandler)   video.removeEventListener('webkitendfullscreen',   _iosFsEndHandler);
      if (_iosFsModeHandler)  video.removeEventListener('webkitpresentationmodechanged', _iosFsModeHandler);
      if (_iosFsDocFsHandler) {
        document.removeEventListener('fullscreenchange', _iosFsDocFsHandler);
        document.removeEventListener('webkitfullscreenchange', _iosFsDocFsHandler);
      }
      _iosFsBeginHandler = null;
      _iosFsEndHandler   = null;
      _iosFsModeHandler  = null;
      _iosFsDocFsHandler = null;
      const list = video.textTracks;
      for (let i = 0; i < list.length; i++) {
        const t = list[i];
        if (t && t.__skCreateBy === _IOS_FS_TRACK_MARKER) {
          while (t.cues && t.cues.length) t.removeCue(t.cues[0]);
          try { t.mode = 'disabled'; } catch (e) {}
        }
      }
      _restoreForeignTextTracks(video);
    } catch (e) {}
  }
  SK._teardownIosFsTrack = _teardownIosFsTrack;   // regression spec 用

  // ─── ASR 子批切分(gap-aware + lead-time aware streaming) ────
  //
  // 為什麼切子批:整視窗 30s 一次送(50-90 條)首條中文要 8-15s 才出來,影片已超過。
  // 為什麼不純時間切:5s/15s 切點落在句子中間機率 ~50%,LLM 在子批內無法完整合句。
  // 解法:在 [minSpanMs, maxSpanMs] 區間內找最接近的 gap > GAP_MS 的位置切——
  //       gap 是 ASR 的自然停頓(換氣 / 句末),切在這裡幾乎不破壞合句。
  //       找不到 gap → 用 maxSpanMs 強制切(罕見:長獨白)。
  //
  // 批次 8 C6:lead-time → batch 0 大小的單一資料源。
  // 原本 heuristic(_runHeuristicWindow)與非 ASR(translateWindowFrom)兩處逐字鏡像同一
  // 條 ladder,且 videoNowMs fallback 已 drift(heuristic fallback windowStartMs=緊急、
  // 非 ASR fallback 0=從容)。統一 fallback windowStartMs:videoEl 不在時無從得知播放
  // 位置,保守當緊急處理(批最小、最快出第一條字幕),不賭大 lead。
  // _splitAsrSubBatches 的 sub0Max 門檻是「子批涵蓋秒數」(span 語意,非批條數),
  // 刻意不併入本 ladder;其 leadMs/wallLead 計算為純函式參數注入,亦不讀 YT state。
  function _calcAdaptiveBatch0(windowStartMs) {
    const YT = SK.YT;
    // 讀不到可信的播放位置（沒掛 video / 廣告中）→ 同樣當緊急
    const videoNowMs = _contentTimeMs(YT.videoEl) ?? windowStartMs;
    const leadMs = windowStartMs - videoNowMs;
    const playbackRate = YT.videoEl?.playbackRate || 1;
    const wallLeadMs = leadMs / playbackRate;
    const firstBatchSize = leadMs <= 0        ? 1
                         : wallLeadMs < 5000   ? 2
                         : wallLeadMs < 10000  ? 4
                         : wallLeadMs < 15000  ? 12
                         : 16;
    return { videoNowMs, leadMs, playbackRate, wallLeadMs, firstBatchSize };
  }
  SK._calcAdaptiveBatch0 = _calcAdaptiveBatch0; // 測試 seam(youtube-adaptive-batch0.spec)

  // **lead-time aware**(D'-adaptive):leadMs = windowStartMs - videoNowMs
  //   - leadMs ≤ 0(緊急,使用者按 Alt+S 時當前位置已在視窗中段)→
  //       子批 0 從 videoNowMs 開始(skip 已過去的 segments,使用者已聽過),
  //       跨 2-4s 找 gap,典型 2-4 條,API ~1.5-2.5s 回。
  //   - 0 < leadMs < 5000 → 子批 0 從 windowStart 開始,跨 3-6s 找 gap。
  //   - leadMs ≥ 5000 → 子批 0 從 windowStart 開始,跨 3-8s(原行為)。
  //   對照原非 ASR 路徑的 adaptive batch 0 by lead time(content-youtube.js translateWindowFrom),
  //   思路一致:首批 payload 隨 lead 縮放,確保緊急時最快回填。
  //
  // windowSegs < 5 條 → 不切,整批一發(over-engineering 沒意義,API 也不會慢多少)
  function _splitAsrSubBatches(windowSegs, videoNowMs, windowStartMs, playbackRate) {
    // v1.9.22:空 input 直接回空 subBatches(原本 `return [windowSegs]` 變 `[[]]`,
    // 下游 _runAsrWindow line 1736 `subBatches.map(b => b[0].startMs)` 對空 b throw)
    if (windowSegs.length === 0) return [];
    if (windowSegs.length <= 5) return [windowSegs];

    const GAP_MS = 500;          // 自然停頓判斷門檻

    // Lead-time-aware:緊急情況下 skip 已過去的 segments,從 videoNowMs 之後第一條開始
    const leadMs = (typeof windowStartMs === 'number' && typeof videoNowMs === 'number')
      ? windowStartMs - videoNowMs : Infinity;
    // v1.9.19: wallLeadMs = 影片 lead / 播放速度,真實 wall-clock buffer。
    //          2x 速時 lead=10s 影片 = 5s wall buffer,API 還是吃 wall time,所以
    //          batch size 邊界判斷必須走 wall,否則高速 + 中等 lead 會選太大的批挨延遲。
    const rate = (typeof playbackRate === 'number' && playbackRate > 0) ? playbackRate : 1;
    const wallLeadMs = leadMs / rate;
    const sub0Start = leadMs <= 0 ? videoNowMs : windowSegs[0].startMs;
    const segs = leadMs <= 0
      ? windowSegs.filter(s => s.startMs >= sub0Start)
      : windowSegs;
    // v1.9.22:filter 後可能變空(seek 到視窗最尾,所有 segs 都 < videoNowMs)。
    //          這條才是「30% rapid-seek 觸發 asr llm overlay failed」的真正 root cause。
    if (segs.length === 0) return [];
    if (segs.length <= 5) return [segs];
    const n = segs.length;

    // 依 wallLeadMs 決定子批 0 跨度上限(影片時間單位):緊急 4s、即將 6s、從容 8s
    // sub0Max 是「子批 0 涵蓋幾秒影片」(影片時間),boundary 判斷走 wall time
    const sub0Max = leadMs <= 0       ? 4000
                  : wallLeadMs < 5000 ? 6000
                                      : 8000;
    const sub0Min = Math.min(2000, sub0Max - 1000);

    function findCutIdx(fromIdx, minSpanMs, maxSpanMs) {
      const baseMs = segs[fromIdx].startMs;
      let bestIdx = -1;
      let bestGap = 0;
      for (let i = fromIdx + 1; i < n; i++) {
        const span = segs[i].startMs - baseMs;
        if (span < minSpanMs) continue;
        if (span > maxSpanMs) break;
        // 同一 json3 event 的多行（同 groupId）行間差是 perLineTiming 推算值，不是自然停頓，
        // 不可當切點（同 kle 的 sameEvent 零間隔原則；2026-09-11 code review）
        if (segs[i].groupId != null && segs[i].groupId === segs[i - 1].groupId) continue;
        const gap = segs[i].startMs - segs[i - 1].startMs;
        if (gap >= GAP_MS && gap > bestGap) {
          bestGap = gap;
          bestIdx = i;
        }
      }
      if (bestIdx < 0) {
        for (let i = fromIdx + 1; i < n; i++) {
          const span = segs[i].startMs - baseMs;
          if (span >= maxSpanMs) { bestIdx = i; break; }
        }
      }
      return bestIdx;
    }

    // v2.0.54:句尾標點感知切分。start-to-start 間隔 = 片段語音長度 + 停頓,長片段
    // (5s+)會被 gap 邏輯誤判成「自然停頓」而切在句中(real-data cXot3z7ZPOo:
    // 146.8s「…It makes 181」→152.5s「horsepower…」間隔 5.68s 全是語音,gap 切分
    // 正好把句子切進兩個獨立 LLM 呼叫——前批腦補句尾、後批殘句起頭,邊界詞重複;
    // prompt 殘句規則實測 flash-lite 不服從,必須結構性避免)。
    // 有句尾標點的軌:只在「前一片段收在句尾標點」處切,範圍內取最晚(批大一點、
    // 接縫少一點),超出 maxSpan 可放寬 SLACK 找第一個;完全找不到就回 -1 = 不切
    // (整批送——句子完整優先於並行度,絕不回退到假 gap)。無標點軌:維持 gap 邏輯。
    const PUNCT_CUT_SLACK_MS = 5000;
    const hasPunct = segs.some(s => _ASR_SENTENCE_END_RE.test((s.text || '').trim()));

    function findPunctCutIdx(fromIdx, minSpanMs, maxSpanMs) {
      const baseMs = segs[fromIdx].startMs;
      let best = -1;
      for (let i = fromIdx + 1; i < n; i++) {
        const span = segs[i].startMs - baseMs;
        if (span > maxSpanMs + PUNCT_CUT_SLACK_MS) break;
        if (!_ASR_SENTENCE_END_RE.test((segs[i - 1].text || '').trim())) continue;
        if (span < minSpanMs) continue;
        if (span <= maxSpanMs) { best = i; continue; }  // 範圍內取最晚
        if (best < 0) best = i;                          // 放寬區取第一個
        break;
      }
      return best;
    }

    const _findCut = hasPunct ? findPunctCutIdx : findCutIdx;
    const cuts = [];
    const cut1 = _findCut(0, sub0Min, sub0Max);
    if (cut1 > 0) cuts.push(cut1);
    if (cut1 > 0) {
      const cut2 = _findCut(cut1, 8000, 15000);
      if (cut2 > cut1) cuts.push(cut2);
    }

    if (cuts.length === 0) return [segs];
    const batches = [];
    let prev = 0;
    for (const c of cuts) {
      batches.push(segs.slice(prev, c));
      prev = c;
    }
    batches.push(segs.slice(prev));
    return batches.filter(b => b.length > 0);
  }

  // 將「整批 windowSegs + 第幾批 + 計時起點」交給 Gemini 翻譯,並寫回 captionMap。
  // 抽出來成獨立 async function,讓 _runAsrWindow 可以對「子批 0 await + 子批 1+ allSettled」
  // 套用跟原 _runBatch 同樣的串流注入 pattern。
  async function _runAsrSubBatch(subSegs, batchIdx, _t0Window, batchApiMsRef) {
    const YT = SK.YT;
    // 世代快照：await 回來後 SPA 換片 / stop-restart 會換掉 captionMap / displayCues
    // (物件同一個 YT，屬性換新)，不比對就把舊影片的譯文與 cue 寫進新影片 session
    const _myGen = YT.captionSourceGen || 0;
    const _origin = _usageOrigin();
    const lastSeg = subSegs[subSegs.length - 1];
    // v2.0.54:子批末條 e 改用 rawSegments 真實後繼片段起點(下一子批首條 = 本值,
    // 子批間仍不重疊),不再固定 +1500ms——固定值讓 LLM 對末句時距的認知系統性偏短
    const batchEndMs = _asrBatchEndMs(lastSeg.startMs, YT.rawSegments);
    // 2026-09-15：傳輸格式改「編號|片段」逐行（見 _buildAsrLlmInput 註解）
    const inputJson = _buildAsrLlmInput(subSegs);

    // 依 ytSubtitle.engine 路由：openai-compat → CUSTOM，其餘(含 google，因 Google MT
    // 不支援 JSON timestamp 模式) → Gemini ASR handler
    const _asrMsgType = SK.getSubtitleBatchType(SK.YT.config?.engine, true);
    const res = await SK.sendSubtitleBatch({
      type: _asrMsgType,
      payload: {
        texts: [inputJson],
        glossary: null,
        // background ASR prompt 注入 {sourceLanguage} 用;captionLang 從 /api/timedtext URL
        // `lang` 參數抓(v1.8.40 起)。chooser 切到原始 ASR 後此值 = 影片口說語(en/ja/ko/...)。
        sourceLanguage: SK.YT.captionLang || 'en',
      },
    });
    const elapsed = Date.now() - _t0Window;
    if (batchApiMsRef) batchApiMsRef[batchIdx] = elapsed;

    if (!res?.ok) throw _batchFailure(res, SK.i18n.bgErrorMessage(res) || 'ASR translation failed');
    // 對齊 STREAMING_SEGMENT / flushOnTheFly 的防禦：session 已停或世代已換 → 丟棄結果
    if (!YT.active || _myGen !== (YT.captionSourceGen || 0)) {
      SK.sendLog('info', 'youtube', 'asr sub-batch result discarded (session changed)', {
        batchIdx, gen: _myGen, currentGen: YT.captionSourceGen, active: YT.active,
      });
      // 譯文丟棄，但這批已經計費：記到送出時那支影片名下
      _logWindowUsage(subSegs.length, res.usage, _origin);
      return;
    }
    _logWindowUsage(subSegs.length, res.usage, _origin);

    const rawText = res.result?.[0] || '';
    const entries = _parseAsrLlmOutput(rawText, subSegs, batchEndMs);

    // v2.0.54:顯示時間軸改由 _resolveAsrEntryTimeline 以片段時間軸分割(不採信 LLM 的 e),
    // 修「AI 分句字幕太早消失 / 下一句太晚出現」:LLM 挑錯句中片段的 e 時,舊邏輯讓
    // 句尾片段 uncovered + cue 提早收
    const { cues, droppedCount, gapCount } = _resolveAsrEntryTimeline(entries, subSegs, batchEndMs);
    let writtenCount = 0;
    for (const cue of cues) {
      // v1.9.22: 加 `seg &&` null guard 跟 displayCues 同樣 sparse 防禦原則
      const covered = subSegs.filter(seg => seg && seg.startMs >= cue.startMs && seg.startMs < cue.endMs);
      if (covered.length === 0) continue;
      YT.captionMap.set(covered[0].normText, cue.text);
      for (let k = 1; k < covered.length; k++) {
        // v1.10.46: rawSegments 不再全軌 dedup,covered 內可能有同 normText 的重複行
        // （例如「yeah yeah」連續兩條）——同 key 不可用空字串把剛寫入的譯文抹掉
        if (covered[k].normText !== covered[0].normText) YT.captionMap.set(covered[k].normText, '');
      }
      // G 路徑:寫 displayCues 給 overlay 用(progressive 模式覆蓋 heuristic 寫的同 startMs)。
      // v2.0.54:超長合句先過 _splitLongAsrCue 保底拆分(只拆顯示 cue,上面 captionMap
      // 已寫整句;拆出的每片各自 replaceRange 清掉自己區間內的 heuristic 殘留)
      const sourceText = joinSegTexts(covered.map(seg => seg.text), YT.captionLang);
      const _segStarts = covered.map(seg => seg.startMs);
      for (const piece of _splitLongAsrCue(cue.startMs, cue.endMs, cue.text, _segStarts)) {
        _upsertDisplayCue(piece.startMs, piece.endMs, sourceText, piece.text, { replaceRange: true });
      }
      writtenCount++;
    }

    // overlay 立刻 render 當前 active cue
    _updateOverlay();

    SK.sendLog('info', 'youtube', 'asr sub-batch done', {
      batchIdx,
      batchSize: subSegs.length,
      elapsedMs: elapsed,
      sessionOffsetMs: Date.now() - YT.sessionStartTime,
      entriesReturned: entries.length,
      entriesWritten: writtenCount,
      entriesDropped: droppedCount,
      entriesGapCapped: gapCount,   // 模型漏段、前一句沒被拉長蓋過去的次數
      captionMapSize: YT.captionMap.size,
    });
  }
  SK._runAsrSubBatch = _runAsrSubBatch;

  async function _runAsrWindow(windowSegs, windowStartMs, windowEndMs) {
    const YT = SK.YT;
    if (!YT.active) return;

    // 1. gap-aware + lead-time aware split:把 windowSegs 切成 1-3 個子批。
    //    緊急時(video 已過 windowStart)子批 0 從當前播放位置開始 + skip 已過去 segments
    const videoNowMs = Math.floor(_contentTimeMs(YT.videoEl) ?? windowStartMs);
    // v1.9.19: 把 playbackRate 傳進去讓 sub0Max boundary 判斷走 wall time
    const playbackRate = YT.videoEl?.playbackRate || 1;
    const subBatches = _splitAsrSubBatches(windowSegs, videoNowMs, windowStartMs, playbackRate);
    YT.lastLeadMs = (windowStartMs - videoNowMs) / playbackRate;  // debug 面板用,記 wall-time
    YT.firstBatchSize = subBatches[0]?.length ?? 0;       // debug 面板用
    SK.sendLog('info', 'youtube', 'asr window start', {
      windowStartMs, windowEndMs, videoNowMs,
      leadMs: windowStartMs - videoNowMs,
      segCount: windowSegs.length,
      subBatches: subBatches.map(b => b.length),
      subBatchSpans: subBatches.map(b => `${Math.round(b[0].startMs/1000)}–${Math.round(b[b.length-1].startMs/1000)}s`),
    });

    // 2. 子批 0 先 await(暖 Gemini implicit cache + 最快回填當前播放位置),
    //    子批 1+ Promise.allSettled 並行(失敗一批不拖累其他)。
    //    跟原路徑(_runBatch)的 streaming 慣例一致。
    const _t0 = Date.now();
    const _batchApiMs = new Array(subBatches.length).fill(0);

    if (subBatches.length === 0) return 0;

    // 2026-09-11 code review §3.4-2：回傳「res.ok 的子批數」給 translateWindowFrom 判
    // 視窗成功——視窗內 unit 全是 captionMap 已有的 key（副歌 / 重複字幕）時 captionMap
    // size 不會長，靠 size 判斷會誤判失敗 → 永遠不進 translatedWindows → 每次 seek 重送。
    let _okBatches = 0;
    let _stopAfterBatch0 = false;
    try {
      await _runAsrSubBatch(subBatches[0], 0, _t0, _batchApiMs);
      _okBatches++;
      YT.lastApiMs = _batchApiMs[0]; // 第一批 = 最快字幕回填
    } catch (err) {
      SK.sendLog('error', 'youtube', 'asr sub-batch 0 failed', { error: err.message });
      _notifyTranslationError(err.message);
      _stopAfterBatch0 = _isPersistentBatchError(err);
    }
    // 第 0 批是持續性錯誤 → 其餘子批不送（見 _isPersistentBatchError）
    if (_stopAfterBatch0 && subBatches.length > 1) {
      SK.sendLog('warn', 'youtube', 'asr window: persistent error on sub-batch 0, skipping remaining sub-batches', {
        skipped: subBatches.length - 1,
      });
    }
    if (!YT.active || _stopAfterBatch0) {
      YT.batchApiMs = _batchApiMs;
      return _okBatches;
    }
    if (subBatches.length > 1) {
      const settled = await Promise.allSettled(
        subBatches.slice(1).map((sb, i) => _runAsrSubBatch(sb, i + 1, _t0, _batchApiMs))
      );
      settled.forEach((r, i) => {
        if (r.status === 'rejected') {
          SK.sendLog('error', 'youtube', `asr sub-batch ${i + 1} failed`, {
            error: r.reason?.message || String(r.reason),
          });
        } else {
          _okBatches++;
        }
      });
    }

    YT.batchApiMs = _batchApiMs;

    SK.sendLog('info', 'youtube', 'asr window done', {
      windowStartMs, windowEndMs,
      totalElapsedMs: Date.now() - _t0,
      sessionOffsetMs: Date.now() - YT.sessionStartTime,
      subBatchTimings: _batchApiMs,
      captionMapSize: YT.captionMap.size,
      okBatches: _okBatches,
    });
    return _okBatches;
  }

  // ─── F 模式:啟發式合句後逐句翻譯(reuse 既有 batch streaming pattern) ─────
  //
  // 流程:
  //   1. _heuristicMergeAsr(windowSegs) → 英文整句 [{startMs, endMs, text, sourceSegs[]}]
  //   2. 包成 units({ text: 整句, keys: 整句內所有原始 normText[] })
  //      跟 buildTranslationUnits preserve=true 慣例一致——keys[0] 存譯文,keys[1..] 空字串
  //   3. adaptive batch 0(lead-time)+ batch 1+ allSettled streaming
  //   4. 各批 .then 立刻寫 captionMap + replaceSegmentEl
  //
  // 跟非 ASR 路徑共用「一般字幕」訊息(因為翻譯單位已經是「英文整句」，跟人工字幕
  // 一樣形態，不用 ASR 專用的 JSON timestamp prompt)。實際訊息類型依 engine 由
  // SK.getSubtitleBatchType 路由：google → _GOOGLE / openai-compat → _CUSTOM / 其餘 → Gemini。
  async function _runAsrHeuristicWindow(windowSegs, windowStartMs, options) {
    const YT = SK.YT;
    if (!YT.active) return;

    const sentences = _heuristicMergeAsr(windowSegs);
    if (sentences.length === 0) return;

    // v2.0.54:視窗尾組 endMs 同 LLM 路徑改用 rawSegments 真實後繼片段起點
    // (_heuristicMergeAsr 只看得到 windowSegs,尾組原本固定 +1500ms 系統性提早收)
    const _lastSentence = sentences[sentences.length - 1];
    _lastSentence.endMs = _asrBatchEndMs(windowSegs[windowSegs.length - 1].startMs, YT.rawSegments);

    SK.sendLog('info', 'youtube', 'asr heuristic merged', {
      windowStartMs, windowSegCount: windowSegs.length,
      sentenceCount: sentences.length,
      avgSegsPerSentence: (windowSegs.length / sentences.length).toFixed(1),
    });

    // _cue 帶 cue 時間範圍,翻譯回來後 push 到 displayCues 給 overlay 用
    // (segStarts = 該句涵蓋片段的真實起點,給超長譯文拆分的切點吸附用)
    const units = sentences.map(s => ({
      text: s.text,
      keys: s.sourceSegs.map(seg => seg.normText),
      _cue: {
        startMs: s.startMs, endMs: s.endMs, sourceText: s.text,
        segStarts: s.sourceSegs.map(seg => seg.startMs),
      },
    }));

    // v1.9.19: BATCH 8 → 12(token 攤提 ~26%,elapsed median 幾乎不變),
    //          batch 0 ramp 上限拉到 16(lead 充裕時更省 token),boundary 改走 wall time
    //          (除以 playbackRate),否則 2x 速 + 中等 lead 會誤選大批挨延遲。
    // v1.9.22: isUrgent(translateWindowFrom 傳入,代表 wallLead < 10s — seek 或緊跟著影片
    //          的情境)時 batch 1+ 縮到 4。原因:seek 後 batch 0 已 adaptive 縮到 1-4 條
    //          快速顯示前幾條,但接下來 batch 1 size=12 要 ~3-5s 才完,使用者中間視覺
    //          上像 freeze。縮到 4 讓「第 5-N 條」中文也快點冒,代價是 token 攤提變差
    //          (143 t/seg → 194 t/seg,+35%),但 isUrgent 場景 token 不是優先考量。
    const BATCH = options?.isUrgent ? 4 : 12;
    // 批次 8 C6:ladder 抽單一資料源 _calcAdaptiveBatch0
    const { wallLeadMs, firstBatchSize } = _calcAdaptiveBatch0(windowStartMs);
    YT.firstBatchSize = firstBatchSize;
    YT.lastLeadMs = wallLeadMs;

    const batches = [];
    if (units.length > 0) {
      batches.push(units.slice(0, Math.min(firstBatchSize, units.length)));
      for (let i = firstBatchSize; i < units.length; i += BATCH) {
        batches.push(units.slice(i, i + BATCH));
      }
    }

    if (!YT.active) return;
    const _t0 = Date.now();
    const _batchApiMs = new Array(batches.length).fill(0);
    // 世代快照——await 回來後 SPA 換片 / stop-restart 時丟棄結果(同 _runAsrSubBatch)
    const _myGen = YT.captionSourceGen || 0;
    const _origin = _usageOrigin();

    // 依 ytSubtitle.engine 路由(同非 ASR 字幕，單元已是英文整句不走 ASR JSON 模式)
    const _heuristicMsgType = SK.getSubtitleBatchType(SK.YT.config?.engine, false);

    const _runBatch = (batchUnits, b) =>
      SK.sendSubtitleBatch({
        type: _heuristicMsgType,
        payload: { texts: batchUnits.map(u => u.text), glossary: null },
      }).then(res => {
        const elapsed = Date.now() - _t0;
        _batchApiMs[b] = elapsed;
        if (!res?.ok) throw _batchFailure(res, SK.i18n.bgErrorMessage(res) || SK.t('common.errorUnknown'));
        if (!YT.active || _myGen !== (YT.captionSourceGen || 0)) {
          SK.sendLog('info', 'youtube', 'asr heuristic batch result discarded (session changed)', {
            batchIdx: b, gen: _myGen, currentGen: YT.captionSourceGen, active: YT.active,
          });
          _logWindowUsage(batchUnits.length, res.usage, _origin);
          return;
        }
        _logWindowUsage(batchUnits.length, res.usage, _origin);
        // v1.10.39(code review 2026-06-09 M8):防 res.ok=true 但 res.result 缺失時
        // res.result[j] 直接 throw(對齊非 ASR 主路徑 _injectBatchResult 的 res.result || [])
        const results = res.result || [];
        for (let j = 0; j < batchUnits.length; j++) {
          const unit = batchUnits[j];
          // v1.8.10 A:strip LLM 偷懶殘留的 SEP / «N» 標記
          const trans = SK.sanitizeMarkers(String(results[j] || unit.text).trim());
          let normTrans = trans;
          if (unit.keys.length === 1) {
            YT.captionMap.set(unit.keys[0], trans);
          } else {
            normTrans = trans.replace(/\\n/g, ' ').replace(/\n/g, ' ').trim();
            YT.captionMap.set(unit.keys[0], normTrans);
            for (let k = 1; k < unit.keys.length; k++) {
              // v1.10.46: 同 normText 重複行不可用空字串抹掉剛寫入的譯文（dedup 移除後可能出現）
              if (unit.keys[k] !== unit.keys[0]) YT.captionMap.set(unit.keys[k], '');
            }
          }
          // G 路徑:寫 displayCues 給 overlay 用
          // v2.0.54:heuristic 合句(上限 30 words)譯文也可能超長,同過保底拆分
          if (unit._cue) {
            for (const piece of _splitLongAsrCue(unit._cue.startMs, unit._cue.endMs, normTrans, unit._cue.segStarts)) {
              _upsertDisplayCue(piece.startMs, piece.endMs, unit._cue.sourceText, piece.text);
            }
          }
        }
        // overlay 立刻 render 當前 active cue(若有)
        _updateOverlay();
        SK.sendLog('info', 'youtube', 'asr heuristic batch done', {
          batchIdx: b, batchSize: batchUnits.length, elapsedMs: elapsed,
          sessionOffsetMs: Date.now() - YT.sessionStartTime,
          captionMapSize: YT.captionMap.size,
        });
      });

    // 2026-09-11 code review §3.4-2：回傳 res.ok 的批數（同 _runAsrWindow），供
    // translateWindowFrom 的視窗成功判斷用
    let _okBatches = 0;
    if (batches.length > 0) {
      try {
        await _runBatch(batches[0], 0);
        _okBatches++;
        YT.lastApiMs = _batchApiMs[0];
      } catch (err) {
        SK.sendLog('error', 'youtube', 'asr heuristic batch 0 failed', { error: err.message });
        _notifyTranslationError(err.message);
        // 第 0 批是持續性錯誤 → 其餘批次不送（見 _isPersistentBatchError）
        if (_isPersistentBatchError(err)) {
          if (batches.length > 1) {
            SK.sendLog('warn', 'youtube', 'asr heuristic window: persistent error on batch 0, skipping remaining batches', {
              skipped: batches.length - 1,
            });
          }
          YT.batchApiMs = _batchApiMs;
          return _okBatches;
        }
      }
      if (!YT.active) { YT.batchApiMs = _batchApiMs; return _okBatches; }
      if (batches.length > 1) {
        const settled = await Promise.allSettled(
          batches.slice(1).map((bu, i) => _runBatch(bu, i + 1))
        );
        settled.forEach((r, i) => {
          if (r.status === 'rejected') {
            SK.sendLog('error', 'youtube', `asr heuristic batch ${i + 1} failed`, {
              error: r.reason?.message || String(r.reason),
            });
          } else {
            _okBatches++;
          }
        });
      }
    }
    YT.batchApiMs = _batchApiMs;

    SK.sendLog('info', 'youtube', 'asr heuristic window done', {
      sentences: sentences.length,
      totalElapsedMs: Date.now() - _t0,
      sessionOffsetMs: Date.now() - YT.sessionStartTime,
      captionMapSize: YT.captionMap.size,
      okBatches: _okBatches,
    });
    return _okBatches;
  }
  // 暴露給 spec 端直接驅動 heuristic 批次路徑(M8 res.result 缺失防禦回歸測試用),
  // 不影響 production behaviour。
  SK._runAsrHeuristicWindow = _runAsrHeuristicWindow;

  // ─── 時間視窗翻譯 ──────────────────────────────────────────

  // v1.8.40: 字幕已是目標語言時不送 LLM 翻譯
  // YouTube /api/timedtext URL 帶 lang= 參數(例如 'en' / 'zh-Hant' / 'ja')
  // 明確匹配 target → 直接 skip,避免浪費 token 翻自己。
  // P1 (v1.8.59): 依 STATE.targetLanguage 決定 skip 集合(取代原寫死 zh-TW 集合)。
  // v2.0.72: target=zh-TW 時簡中系(zh-Hans / zh-CN / zh-SG)也 skip——繁中使用者
  // 可直接閱讀簡中字幕,簡轉繁的 API 花費與轉換誤差不值得(產品決策,2026-07-30)。
  // 注意:僅字幕路徑;整頁翻譯的簡中段落仍照翻(content-detect.js isAlreadyInTarget 不動)。
  // 語言碼判斷的資料源在 chooser 區塊的 _ZH_CAPTION_LANGS_BY_TARGET / _isTargetReadableLang
  // （與 chooser P1 同一份）。SKIP_LANGS_BY_TARGET 只是給外部（content-x.js 以
  // `SK.ASR.skipLangsByTarget[target].has(lang)` 取用）的同形介面：每個 target 回一個只有
  // has() 的物件，判斷本體仍是 _isTargetReadableLang，不另存一份清單
  const SKIP_LANGS_BY_TARGET = new Proxy({}, {
    get: (_obj, target) => (typeof target === 'string'
      ? { has: (lang) => _isTargetReadableLang(lang, target) }
      : undefined),
  });
  // 模糊 lang(`zh`)的定義上移到 chooser 區塊的 _AMBIGUOUS_LANGS_BY_TARGET
  // (chooser P1.5 與本 skip 判斷共用同一份,單一資料源)
  function _sampleCaptionText() {
    const segs = SK.YT.rawSegments;
    if (!segs || segs.length === 0) return '';
    // 取前 30 條串接,夠 SK.detectTextLang 的簡體特徵字比例統計
    return segs.slice(0, 30).map(s => s.text || '').join('').slice(0, 500);
  }
  function _shouldSkipBecauseAlreadyInTarget() {
    return _isCaptionAlreadyInTarget(SK.YT.captionLang, _sampleCaptionText(), SK.STATE?.targetLanguage || 'zh-TW');
  }
  // 「字幕已是目標語言」的判斷本體（YouTube 與 Drive 共用，SK.ASR.isCaptionAlreadyInTarget）：
  // captionLang 命中 skip 集合；或是模糊的 `zh`，再由字幕內容補判
  function _isCaptionAlreadyInTarget(captionLang, sample, target) {
    if (!captionLang) return false;
    if (_isTargetReadableLang(captionLang, target)) return true;
    // 模糊 lang fallback:用內容偵測補判
    const ambig = _AMBIGUOUS_LANGS_BY_TARGET[target];
    if (ambig && ambig.has(captionLang)) {
      if (sample) {
        // v2.0.72: target=zh-TW 對模糊 `zh` 軌,內容偵測到繁中「或簡中」都 skip
        // (跟上面 skip set 的簡中系決策一致;不動 isAlreadyInTarget——那是整頁翻譯共用,
        //  整頁的簡中段落仍要翻)。
        if (target === 'zh-TW' && typeof SK.detectTextLang === 'function') {
          const detected = SK.detectTextLang(sample);
          if (detected === 'zh-Hant' || detected === 'zh-Hans') return true;
        } else if (typeof SK.isAlreadyInTarget === 'function' && SK.isAlreadyInTarget(sample, target)) {
          return true;
        }
      }
    }
    return false;
  }
  // 字幕語言解析：timedtext 網址的 tlang / lang 參數優先；沒有就由字幕文字的文字系統猜
  //（只認文字系統本身能定案的：假名 → ja、諺文 → ko、漢字為主 → zh；拉丁字母分不出語言 → ''）
  function _resolveCaptionLang(url, sample) {
    try {
      if (url) {
        const u = new URL(url, 'https://www.youtube.com');
        const fromUrl = u.searchParams.get('tlang') || u.searchParams.get('lang');
        if (fromUrl) return fromUrl;
      }
    } catch (_) { /* 非網址：往下由文字猜 */ }
    return _guessLangFromTitle(sample) || '';
  }
  // P1 deprecation alias:既有 spec(youtube-skip-already-zh-hant.spec.js)reference 此舊名
  function _shouldSkipBecauseAlreadyTraditionalChinese() {
    return _shouldSkipBecauseAlreadyInTarget();
  }

  // v1.8.53: 字幕已是繁中(skip 路徑)時根本不會送 API,captionMap 永遠空,
  // replaceSegmentEl 的 cached 永遠 undefined → hideCaptionStatus 永不觸發,
  // 「翻譯中…」status 永遠殘留。在 show 觸發點預先擋掉。
  function _shouldShowTranslatingStatus() {
    if (_shouldSkipBecauseAlreadyTraditionalChinese()) return false;
    if (_hasVisibleTargetCaption()) return false;
    return true;
  }
  SK._shouldShowTranslatingStatus = _shouldShowTranslatingStatus;   // regression spec 用
  // 2026-09-11：暴露給 regression spec（youtube-error-notify-hides-status.spec.js）直接驅動
  // status show → error notify 的順序，不必繞整條視窗翻譯路徑
  SK._showCaptionStatus = showCaptionStatus;
  SK._notifyTranslationError = _notifyTranslationError;

  function _notifyTranslationError(errorMessage) {
    const YT = SK.YT;
    // 2026-09-11 code review §3.4-1：hide 必須在 _errorNotified guard 之前——guard 只是
    // 「同 session 不重複彈 toast」，但每次視窗失敗都可能又 show 過「翻譯中…」status，
    // 第二次以後的失敗若被 guard 早退，status 會卡住直到 stop。
    hideCaptionStatus();
    if (YT._errorNotified) return;
    YT._errorNotified = true;
    SK.showToast('error', SK.t('toast.translateFailed', { error: errorMessage }), { autoHideMs: 8000 });
  }

  // ─── 批次失敗的錯誤分類 ─────────────────────────────────
  // 背景回報失敗（或字幕批次逾時）→ Error，錯誤碼帶在 err.skCode 供下面的分類用。
  // message 由呼叫端組好（SK.i18n.bgErrorMessage(res) || 各路徑自己的後備文字）
  function _batchFailure(res, message) {
    const err = new Error(message);
    err.skCode = (res && res.errorCode) || null;
    err.skPersistent = !!(res && res.errorPersistent);
    return err;
  }
  // 持續性錯誤：同一個視窗內再送幾次都是同樣結果（沒填金鑰、今日配額用完、自訂模型沒填網址）。
  // 一個視窗的批次是「第 0 批先送、回來後其餘批次並行送出」：第 0 批已經拿到這類錯誤時，
  // 其餘批次不必再送（每批都是一次必定失敗的請求，配額類還會多扣幾次請求數）。
  // 暫時性錯誤（逾時、網路、一般 429、回應格式不對）不在此列：其餘批次照送，成功的批次
  // 照樣保留。
  // 判斷只認背景帶回來的結構化欄位（lib/bg-error.js 的協定），不比對錯誤訊息文字：錯誤碼，
  // 以及金鑰填錯 / 沒權限這類 API 以原文回報的認證失敗所帶的 errorPersistent 旗標。
  const _PERSISTENT_BATCH_ERROR_CODES = new Set(['apiKeyMissing', 'dailyQuota', 'baseUrlMissing']);
  function _isPersistentBatchError(err) {
    if (!err) return false;
    if (err.skPersistent) return true;
    return !!(err.skCode && _PERSISTENT_BATCH_ERROR_CODES.has(err.skCode));
  }
  SK._ytIsPersistentBatchError = _isPersistentBatchError;   // regression spec 用

  // v1.9.19: 暴露給 regression spec(youtube-batch-size-12.spec.js)直接驅動指定視窗,
  //          不必繞 translateYouTubeSubtitles 才能測 leadMs > 0 的批次大小分流。
  SK.translateWindowFrom = (windowStartMs) => translateWindowFrom(windowStartMs);

  async function translateWindowFrom(windowStartMs) {
    const YT = SK.YT;
    if (YT.translatingWindows.has(windowStartMs)) return;  // v1.2.54: per-window 防重入
    if (!YT.active) return;
    // v1.8.40: 字幕原文已是目標可讀語言(含 zh-TW target 的簡中,v2.0.72)→ 跳過整個
    // 翻譯流程,記一次 log 讓使用者在 debug 面板看得到原因
    if (_shouldSkipBecauseAlreadyTraditionalChinese()) {
      if (!YT._skipLoggedForLang) {
        SK.sendLog('info', 'youtube', 'skip translate: caption already readable for target', {
          captionLang: YT.captionLang,
          videoId: YT.videoId,
        });
        YT._skipLoggedForLang = true;
      }
      // v1.8.53: 防 race—captionsXHR / activate 比 captionLang 設定早走過 show 路徑時,
      // 走到這裡已知 skip,主動清掉殘留 status
      hideCaptionStatus();
      return;
    }

    // v1.10.46: 快照來源世代——本視窗翻譯期間若字幕來源切換（generation bump）,
    // 結尾不得把 windowStartMs 標進（新軌的）translatedWindows，否則新軌該視窗被誤跳過。
    const _myCaptionGen = YT.captionSourceGen || 0;

    // 防重入標記要在第一個 await 之前加：原本「檢查在 await 前、加入在 await 後」，同一個視窗的兩次
    // 呼叫（timeupdate 與 seeked 幾乎同時觸發）都通過檢查，各送一次翻譯（重複計費）。
    // v1.10.46: 快照 Set 本身——來源切換（_resetCaptionSourceBookkeeping）會換新 Set,
    // 舊 run 的 finally 必須刪「自己加進的那個」，不可誤刪新 run 在新 Set 的同 key 標記
    const _myTranslatingWindows = YT.translatingWindows;
    _myTranslatingWindows.add(windowStartMs);  // v1.2.54: 加入 Set，允許其他視窗並行
    // 本視窗執行期間有沒有其他視窗並行（結尾判斷「本視窗有沒有產出」用）
    const _myWindowSeq = (YT._windowStartSeq = (YT._windowStartSeq || 0) + 1);
    const _startedSolo = _myTranslatingWindows.size === 1;

    // 取得設定
    let config;
    try {
      config = await getYtConfig();
    } catch (err) {
      _myTranslatingWindows.delete(windowStartMs);
      throw err;
    }
    const windowSizeMs = (config.windowSizeS || 30) * 1000;
    const windowEndMs  = windowStartMs + windowSizeMs;

    // 標記「已排程翻譯到此位置」，防止 timeupdate 重複觸發
    YT.translatedUpToMs = windowEndMs;

    // v1.3.5: try-finally 確保 translatingWindows.delete 無論如何都會執行
    // （涵蓋：正常完成、!YT.active 提前 return、catch 繼續後到達 finally）
    try {

    // v1.2.48: 若此視窗已確實翻過（Set 精確記錄），直接推進不送 API。
    // 舊版用 captionMapCoverageUpToMs（高水位線）判斷，但高水位線不保證連續覆蓋：
    // 若使用者從中間開始看，前段從未翻過，向後拖時高水位線誤判「已翻」導致字幕空白。
    if (YT.translatedWindows.has(windowStartMs)) return;  // try-finally 會清理

    // 本視窗的嘗試紀錄（「原生字幕該不該藏」用，見 _shouldHideNativeCaptions）。快照 Map 本身：
    // 來源切換 / 清快取會換新 Map，舊 run 收尾不得寫進新 Map
    const _myAttempts = YT.windowAttempts;
    _myAttempts.set(windowStartMs, { startedAt: Date.now(), failed: false });

    // v1.9.22: 翻譯成功判斷 — 記錄起始 captionMap.size + displayCues.length,
    // 翻完比對若都沒長 = 整批 batches 全失敗(SW context invalidated / Gemini reject /
    // rate limit / 15s timeout × maxRetries 全部用光)。失敗時不加 translatedWindows,
    // 讓下次 seek 可重試;若加了 translatedWindows 又沒譯文,使用者拖到此視窗會看到
    // 空白(status 不顯示因 !translatedWindows.has=false,翻譯不重試因同 guard)。
    const _cmSizeBefore = YT.captionMap.size;
    const _cuesCountBefore = YT.displayCues.length;
    // 2026-09-11 code review §3.4-2：size 比對對「視窗內 unit 全是 captionMap 既有 key」
    // （副歌 / 重複字幕 / seek 回已翻區）的視窗會誤判失敗——captionMap.set 同 key 不長
    // size、displayCues 非 ASR 路徑也不長 → 永遠不進 translatedWindows → 每次 seek
    // 回來重送 API + 閃「翻譯中…」。改以「至少一批 res.ok」計數器為主判斷，size 比對
    // 保留為輔（partial 成功仍算成功，與原語意一致）。
    let _okBatchCount = 0;

    // 找出本視窗內的字幕（[windowStartMs, windowEndMs)）。
    // v2.0.54:ASR 走 _collectAsrWindowSegs——尾端延伸到句尾標點(邊界不切在句中)
    // + asrSegConsumed 去重(已被前一視窗延伸取走的片段本視窗跳過,每片段只送翻一次)。
    // 非 ASR(人工字幕)本就整句一條,維持純時間切分。
    const _myConsumedSet = YT.isAsr ? YT.asrSegConsumed : null;
    const windowSegs = YT.isAsr
      ? _collectAsrWindowSegs(YT.rawSegments, windowStartMs, windowEndMs, _myConsumedSet)
      : YT.rawSegments.filter(
          s => s.startMs >= windowStartMs && s.startMs < windowEndMs
        );
    // 收集後立即標記取用(同步,搶在其他並行視窗收集之前),失敗時於收尾釋放
    if (_myConsumedSet) windowSegs.forEach(s => _myConsumedSet.add(s.startMs));

    SK.sendLog('info', 'youtube', 'translateWindow start', {
      windowStartMs, windowEndMs, segCount: windowSegs.length,
      sessionOffsetMs: Date.now() - YT.sessionStartTime,  // v1.2.51: 距 session 啟動的 ms
    });
    if (config.debugToast && windowSegs.length > 0) {
      SK.sendLog('info', 'youtube-debug', 'translateWindow texts', {
        window: `${Math.round(windowStartMs/1000)}–${Math.round(windowEndMs/1000)}s`,
        texts: windowSegs.map(s => ({ ms: s.startMs, norm: s.normText })),
      });
    }
    _debugUpdate(`翻譯視窗 ${Math.round(windowStartMs/1000)}–${Math.round(windowEndMs/1000)}s（${windowSegs.length} 條）`);

    if (windowSegs.length > 0 && YT.isAsr) {
      // ASR 字幕(YouTube 自動語音辨識)有三種合句模式,由 ytSubtitle.asrMode 決定:
      //   - 'heuristic'   = F:啟發式合句 + 既有 TRANSLATE_SUBTITLE_BATCH(逐句翻)。延遲低、精度中。
      //   - 'llm'         = D':LLM 自由合句 + timestamp mode(_runAsrWindow)。延遲高、精度最高。
      //   - 'progressive' = E:先 heuristic 顯示(秒出),同時 fire-and-forget LLM 跑覆蓋。
      // v2.0.79:字幕引擎選 Google Translate(免費)時強制 heuristic —— LLM 合句路徑
      //(_runAsrWindow → TRANSLATE_ASR_SUBTITLE_BATCH)固定打 Gemini(Google MT 不支援
      // JSON timestamp 合句模式),使用者選了免費引擎卻仍被扣 Gemini token,且 AI 分句
      // 預設開啟 → 「引擎改成 Google 還是在燒我的 API」(GitHub issue #58)。
      // options 端同步把「AI 分句」toggle 停用並說明,兩邊是同一份事實。
      const asrMode = (config.engine === 'google')
        ? 'heuristic'
        : (config.asrMode || 'progressive');  // 預設 progressive(混合模式)

      // v1.9.22:seek / 緊急場景的 ASR 加速 — 算 wallLead(視窗起點距影片當前位置的
      // wall-clock ms,負數=video 已過視窗起點;這是 seek 進入此視窗的特徵)。
      //   wallLead < 10s 視為「使用者馬上要看到」→ 傳 isUrgent 給 _runAsrHeuristicWindow:
      //   batch 1+ 改 BATCH=4(原 12),讓使用者快點看到第 2-N 條中文。
      //   LLM(_runAsrWindow)仍照常 fire-and-forget 跑 — LLM 提供更聰明的句子切分,
      //   即使使用者已滑過,停下時也能看到精緻版。(原 v1.9.22 草案曾跳 LLM,但發現
      //   使用者抱怨「分句變糙」,改回保留 LLM)。
      const _videoNowMs = _contentTimeMs(YT.videoEl) ?? 0;
      const _wallLead = (windowStartMs - _videoNowMs) / (YT.videoEl?.playbackRate || 1);
      const _isUrgent = _wallLead < 10000;

      if (asrMode === 'heuristic' || asrMode === 'progressive') {
        try {
          _okBatchCount += (await _runAsrHeuristicWindow(windowSegs, windowStartMs, { isUrgent: _isUrgent })) || 0;
        } catch (err) {
          SK.sendLog('error', 'youtube', 'asr heuristic translation failed', { error: err.message });
        }
      }

      if (asrMode === 'llm' || asrMode === 'progressive') {
        if (asrMode === 'progressive') {
          // fire-and-forget:LLM 結果回來後寫入 captionMap 會覆蓋 heuristic 版本
          // (兩條路徑都用同一組 windowSegs.normText 當 key,LLM 路徑的 entry.s/e 區間 ⊆ heuristic 合句區間)
          _runAsrWindow(windowSegs, windowStartMs, windowEndMs).catch(err => {
            SK.sendLog('error', 'youtube', 'asr llm overlay failed', {
              error: err.message,
              // v1.9.22:保留前 5 行 stack,便於下次再爆時定位
              stack: (err.stack || '').split('\n').slice(0, 5).join(' | '),
            });
          });
        } else {
          try {
            _okBatchCount += (await _runAsrWindow(windowSegs, windowStartMs, windowEndMs)) || 0;
          } catch (err) {
            SK.sendLog('error', 'youtube', 'asr window translation failed', { error: err.message });
          }
        }
      }
    } else if (windowSegs.length > 0) {
      // v1.2.42: 串流注入（streaming injection）——各批次一完成就立刻寫入 captionMap，
      // 不等其他批次。原本 Promise.all 後統一注入：所有批次都需等最慢那批（T_max）。
      // 改用 .then() 串流：第一批 T₁ 秒可用，第二批 T₂ 秒可用（T₁ ≤ T₂ ≤ T₃），
      // 早出現的字幕（batch 0）最快備妥，後續 timeupdate 觸發替換時命中率更高。
      // lastApiMs 改記最快完成批次的耗時（buffer 最關鍵的是第一批何時好）。
      // v1.2.47: 字幕批次大小從 20 降為 8。
      // 頁面翻譯的 CHUNK_SIZE=20 是針對「段落」設計，每段落數百字，密度高。
      // 字幕段落極短（平均 3-5 字），密度低（~0.6 條/秒）：
      //   20 條/批 × 0.6 條/秒 ≈ 33 秒的字幕 → 30 秒視窗只有 1 批，並行無效。
      //   8 條/批 × 0.6 條/秒 ≈ 13 秒的字幕 → 30 秒視窗有 2–3 批，串流注入生效。
      // 另一效果：每批 input tokens 減半，API 處理時間從 ~17s 降至 ~7s，
      // adapt look 自然收斂到更小值，buffer overrun 次數減少。
      // v1.9.19: BATCH 8 → 12。直接 Gemini benchmark 量到 size=8/12/16 的 median elapsed
      //   分別 2.7s / 2.5s / 4.0s,input token / 段在 size=8 是 194 t,size=12 降到 143 t
      //   (~26% 攤提),size=16 降到 117 t(再 18%)。12 是 elapsed 持平處的甜蜜點:
      //   token 攤提 ~26% 但 elapsed 不變,純贏;再往上 16 elapsed 跳 60%,留給 batch 0
      //   adaptive ramp(lead 充裕時)。
      const BATCH = 12;
      const preserve = true; // v1.2.38 起固定開啟，已移除設定頁 toggle
      const units = buildTranslationUnits(windowSegs, preserve);
      try {
        // 1. 切好每批的 units（批次索引 = 時間順序，batch 0 最早出現）
        // v1.2.50: 自適應首批大小（adaptive first batch size）
        // v1.9.19: ramp 上限拉到 16(lead 充裕時),boundary 改走 wall time
        //          (除以 playbackRate)——2x 速時 lead=10s 影片 = 5s wall,batch 邊界判斷
        //          走 wall 才不會選太大的批。緊急條件(leadMs ≤ 0)仍走 video time(相對位置)。
        // 以「視窗起點距影片當前位置的 wall lead time」決定 batch 0 的條數：
        //   lead ≤ 0（影片已超過視窗起點，緊急）→ 1 條：最小 payload，最快回傳
        //   wallLead < 5s → 2 條；< 10s → 4 條；< 15s → 12 條；≥ 15s → 16 條
        // 首批條數愈少，input/output tokens 愈少，API 回傳愈快，
        // 第一條字幕出現的延遲從 ~10s（batch=8）有望降至 ~5s（batch=1）。
        // 其餘批次用 BATCH=12 並行送出。
        // 批次 8 C6:ladder 抽單一資料源 _calcAdaptiveBatch0(原 fallback 0 的 drift 一併修正)
        const { leadMs, playbackRate, wallLeadMs, firstBatchSize } = _calcAdaptiveBatch0(windowStartMs);
        YT.firstBatchSize = firstBatchSize;
        YT.lastLeadMs     = wallLeadMs;
        SK.sendLog('info', 'youtube', 'adaptive batch0', {
          leadMs: Math.round(leadMs),
          wallLeadMs: Math.round(wallLeadMs),
          playbackRate,
          firstBatchSize,
          totalUnits: units.length,
        });
        const batches = [];
        if (units.length > 0) {
          batches.push(units.slice(0, Math.min(firstBatchSize, units.length)));
          for (let i = firstBatchSize; i < units.length; i += BATCH) {
            batches.push(units.slice(i, i + BATCH));
          }
        }

        // 2. 使用者還原時中止
        if (!YT.active) return;  // v1.3.5: try-finally 會清理

        // 3. 串流注入：各批次一完成立刻注入 captionMap。
        // v1.2.56: batch 0 先 await，再並行送其餘批次。
        // 根本原因：並行送出時所有批次同時命中 Gemini implicit cache 冷路徑，
        // 小批次（1-3 units）剛好 1.5s 跑完，大批次（8 units）冷路徑需 13s；
        // 讓 batch 0（adaptive size，1-4 units）先完成暖熱 cache，
        // 再並行送 batch 1+，使大批次走暖路徑（~2s）。
        // 效果：第一視窗首條字幕從 ~13s 降至 ~3.5s；後續視窗 cache 已熱，
        // batch 0（2s）+ batch 1+（2s 並行）= 4s，比純並行（2s）多 2s 但仍在
        // adaptive lookahead 預警範圍內，使用者感知不受影響。
        const _t0 = Date.now();
        // 用量歸屬在送翻前快照（同 ASR 兩條路徑）：回應回來時若已換片，location / videoId 已是
        // 新影片，照當下的值記帳會把這批的費用記到新影片名下
        const _origin = _usageOrigin();
        // v1.2.43: 每個視窗重置 batchApiMs，預先填好 placeholder 確保順序對齊
        // v1.3.5: 使用局部 _batchApiMs 收集計時，視窗完成後才同步至 YT.batchApiMs，
        // 避免多視窗並行翻譯時互相覆蓋共用陣列。進行中各批次顯示 '…'，完成後顯示實際 ms。
        const _batchApiMs = new Array(batches.length).fill(0);

        // 批次處理器(每批完成後立刻注入 captionMap 並替換 DOM 字幕)
        // 依 config.engine 路由到對應的翻譯 handler:
        //   google → _GOOGLE / openai-compat → _CUSTOM / 其餘 → Gemini
        // (v1.4.0 引入 google,v1.5.8 引入 openai-compat,routing 統一收斂到 SK.getSubtitleBatchType)
        const _subtitleMsgType = SK.getSubtitleBatchType(config.engine, false);

        const _injectBatchResult = (batchUnits, results, b, elapsed) => {
          // await 後才被呼叫——session 已停或世代已換(SPA 換片 / 軌道切換)就丟棄，
          // 不把舊影片譯文寫進新 session 的 captionMap(對齊 ASR 兩條路徑的守門)
          if (!YT.active || _myCaptionGen !== (YT.captionSourceGen || 0)) {
            SK.sendLog('info', 'youtube', 'non-asr batch result discarded (session changed)', {
              batchIdx: b, gen: _myCaptionGen, currentGen: YT.captionSourceGen, active: YT.active,
            });
            return;
          }
          for (let j = 0; j < batchUnits.length; j++) {
            const unit     = batchUnits[j];
            // v1.8.10 A:寫 captionMap 之前先 strip LLM 偷懶殘留的 SEP / «N» 標記
            const rawTrans = SK.sanitizeMarkers(results[j] || unit.text);
            if (unit.keys.length === 1) {
              YT.captionMap.set(unit.keys[0], rawTrans);
            } else {
              // 多行群組：合併為單行顯示
              const merged = rawTrans.replace(/\\n/g, ' ').replace(/\n/g, ' ').trim();
              YT.captionMap.set(unit.keys[0], merged);
              // v1.10.46: 同 normText 重複行不可用空字串抹掉剛寫入的譯文（dedup 移除後可能出現）
              for (let k = 1; k < unit.keys.length; k++) {
                if (unit.keys[k] !== unit.keys[0]) YT.captionMap.set(unit.keys[k], '');
              }
            }
          }
          const domSegs = document.querySelectorAll('.ytp-caption-segment');
          domSegs.forEach(replaceSegmentEl);
          // iOS 原生全螢幕字幕軌:非 ASR 不寫 displayCues,改在 captionMap 更新後刷新
          // (從 rawSegments + captionMap 重組 cue)。非 iOS 平台 _scheduleIosFsTrackRefresh
          // 內部 early return,零成本。
          _scheduleIosFsTrackRefresh();
          SK.sendLog('info', 'youtube', `batch done`, {
            batchIdx: b,
            batchSize: batchUnits.length,
            elapsedMs: elapsed,
            sessionOffsetMs: Date.now() - YT.sessionStartTime,
            domSegmentCount: domSegs.length,
            captionMapSize: YT.captionMap.size,
          });
        };

        const _runBatch = (batchUnits, b) =>
          SK.sendSubtitleBatch({
            type: _subtitleMsgType,
            payload: { texts: batchUnits.map(u => u.text), glossary: null },
          }).then(res => {
            const elapsed = Date.now() - _t0;
            _batchApiMs[b] = elapsed;
            if (!res?.ok) throw _batchFailure(res, SK.i18n.bgErrorMessage(res) || SK.t('common.errorUnknown'));
            _okBatchCount++;
            _logWindowUsage(batchUnits.length, res.usage, _origin);
            _injectBatchResult(batchUnits, res.result || [], b, elapsed);
          });

        // v1.8.9: Streaming batch 0(只人工字幕、只 Gemini engine)
        // 收 STREAMING_SEGMENT 立刻寫 captionMap + replaceSegmentEl,首字延遲從整批 resolve 砍成 SSE 首段
        // Google MT / OpenAI-compat 維持原非 streaming。
        const _streamSubtitleEnabled = !config.engine || config.engine === 'gemini';
        // 看門狗逾時依階段不同（waiting / started / streaming），與網頁翻譯共用
        // content-ns.js SK.streamWatchdogMs：首段譯文到達前用較短的上限

        const _runBatch0Streaming = (batchUnits) => {
          const streamId = `yt_stream_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`;
          let firstChunkResolve, doneResolve, doneReject;
          const firstChunkPromise = new Promise(r => { firstChunkResolve = r; });
          const donePromise = new Promise((res, rej) => { doneResolve = res; doneReject = rej; });
          // 確保「first_chunk failed → 主流程不 await donePromise」時 donePromise 的 reject 不會冒成 unhandled
          donePromise.catch(() => {});

          // v1.10.46: idle watchdog——first_chunk 之後 SW 中途死亡（iOS 有實證）時
          // STREAMING_DONE / ERROR 永不到，await donePromise 永久 pending → 該 windowStartMs
          // 永久留在 translatingWindows,seek 回此視窗到 reload 前都空白。
          // 每收到本 stream 任何訊息重置計時；逾時 reject 讓呼叫端走既有 non-streaming fallback。
          let _idleTimer = null;
          let _wdStage = 'waiting';
          let _wdSlowStart = false;
          const _resetIdleWatchdog = () => {
            clearTimeout(_idleTimer);
            _idleTimer = setTimeout(() => {
              try { browser.runtime.onMessage.removeListener(onMessage); } catch (_) {}
              SK.sendLog('warn', 'youtube', 'streaming idle watchdog fired (SW dead mid-stream?)', { streamId, stage: _wdStage });
              // 背景若還活著（API 卡住而非背景被回收），請它中斷這條串流，不再白等
              SK.safeSendMessage({ type: 'STREAMING_ABORT', payload: { streamId } }).catch(() => {});
              firstChunkResolve(false);
              doneReject(new Error('streaming idle timeout'));
            }, SK.streamWatchdogMs(_wdStage, _wdSlowStart));
          };
          const _clearIdleWatchdog = () => { clearTimeout(_idleTimer); _idleTimer = null; };

          const onMessage = (message) => {
            if (!message || message.payload?.streamId !== streamId) return;
            // 階段推進要在重置計時之前（新階段的上限從這則訊息起算）
            if (message.type === 'STREAMING_FIRST_CHUNK' && _wdStage === 'waiting') {
              _wdStage = 'started';
              _wdSlowStart = !!message.payload.slowStart;
            } else if (message.type === 'STREAMING_SEGMENT' && !message.payload.fromCache) {
              _wdStage = 'streaming';
            }
            _resetIdleWatchdog(); // 本 stream 有任何動靜 = SW 還活著
            if (message.type === 'STREAMING_FIRST_CHUNK') {
              firstChunkResolve(true);
            } else if (message.type === 'STREAMING_SEGMENT') {
              if (!YT.active) return;
              const idx = message.payload.segmentIdx;
              const tr = message.payload.translation;
              if (typeof idx === 'number' && idx >= 0 && idx < batchUnits.length && tr) {
                _injectBatchResult([batchUnits[idx]], [tr], 0, Date.now() - _t0);
              }
            } else if (message.type === 'STREAMING_DONE') {
              const elapsed = Date.now() - _t0;
              _batchApiMs[0] = elapsed;
              // v1.8.10 B:hadMismatch=true(LLM 偷懶把 N 段合併成 1 段)時 reject,
              // 觸發既有 mid-failure catch 重翻 batch 0 走 non-streaming(整批 resolve 後一次 split)。
              // segment 0 可能已被 streaming 注入合併譯文(A 已 sanitize),retry 會用乾淨版本覆蓋。
              if (message.payload.hadMismatch) {
                SK.sendLog('warn', 'youtube', 'streaming DONE with hadMismatch, triggering retry', { elapsed, totalSegments: message.payload.totalSegments });
                _clearIdleWatchdog();
                browser.runtime.onMessage.removeListener(onMessage);
                firstChunkResolve(true);
                doneReject(new Error('streaming hadMismatch'));
                return;
              }
              _logWindowUsage(batchUnits.length, message.payload.usage || {}, _origin);
              _clearIdleWatchdog();
              browser.runtime.onMessage.removeListener(onMessage);
              firstChunkResolve(true);
              doneResolve({ ok: true });
            } else if (message.type === 'STREAMING_ERROR') {
              _clearIdleWatchdog();
              browser.runtime.onMessage.removeListener(onMessage);
              firstChunkResolve(false);
              doneReject(new Error(SK.i18n.bgErrorMessage(message.payload) || 'streaming failed'));
            } else if (message.type === 'STREAMING_ABORTED') {
              _clearIdleWatchdog();
              browser.runtime.onMessage.removeListener(onMessage);
              firstChunkResolve(false);
              doneResolve({ ok: false, aborted: true });
            }
          };
          browser.runtime.onMessage.addListener(onMessage);
          _resetIdleWatchdog(); // listener 掛上即開始計時（涵蓋 first_chunk 已到但 SEGMENT 永不到的情境）

          SK.safeSendMessage({
            type: 'TRANSLATE_SUBTITLE_BATCH_STREAM',
            payload: { texts: batchUnits.map(u => u.text), glossary: null, streamId },
          }).then((resp) => {
            if (!resp?.started) {
              _clearIdleWatchdog();
              browser.runtime.onMessage.removeListener(onMessage);
              firstChunkResolve(false);
              doneReject(new Error(resp?.error || 'streaming failed to start'));
            }
          }).catch((err) => {
            _clearIdleWatchdog();
            browser.runtime.onMessage.removeListener(onMessage);
            firstChunkResolve(false);
            doneReject(err);
          });

          // 等不到 FIRST_CHUNK 由看門狗的 waiting 階段處理（逾時 → 'failed'），不另設計時器
          const firstChunkOrTimeout = firstChunkPromise.then(v => ({ kind: v ? 'first_chunk' : 'failed' }));

          return {
            firstChunkOrTimeout,
            donePromise,
            streamId,
            cleanup: () => {
              _clearIdleWatchdog();
              try { browser.runtime.onMessage.removeListener(onMessage); } catch (_) {}
            },
          };
        };

        // v1.2.56: batch 0 先 await（暖熱 cache），再並行送 batch 1+
        // v1.6.19: 後續批次改用 allSettled——任一批 reject 不再讓整批字幕沒寫回，
        // 成功的批次保留(captionMap.set 在 _runBatch 的 .then 內已自己寫過),失敗只 log。
        // v1.8.9: Streaming batch 0(gemini)— first_chunk 抵達後同步 dispatch batch 1+,
        // mid-failure / first_chunk timeout 走 _runBatch non-streaming fallback。
        if (batches.length > 0) {
          let batch0NeedsFallback = false;
          if (_streamSubtitleEnabled) {
            const stream = _runBatch0Streaming(batches[0]);
            const r = await stream.firstChunkOrTimeout;
            if (r.kind === 'first_chunk') {
              const willParallel = batches.length > 1 && YT.active;
              const parallelP = willParallel
                ? Promise.allSettled(batches.slice(1).map((bu, i) => _runBatch(bu, i + 1)))
                : Promise.resolve([]);
              try {
                const _doneRes = await stream.donePromise;
                if (_doneRes?.ok) _okBatchCount++;
                YT.lastApiMs = _batchApiMs[0];
              } catch (streamErr) {
                SK.sendLog('warn', 'youtube', 'streaming mid-failure, retrying batch 0 non-streaming', { error: streamErr.message });
                try {
                  await _runBatch(batches[0], 0);
                  YT.lastApiMs = _batchApiMs[0];
                } catch (err) {
                  SK.sendLog('error', 'youtube', 'batch 0 fallback failed', { error: err.message });
                  _notifyTranslationError(err.message);
                }
              }
              const settled = await parallelP;
              settled.forEach((rr, i) => {
                if (rr.status === 'rejected') {
                  SK.sendLog('error', 'youtube', `batch ${i + 1} failed`, {
                    error: rr.reason?.message || String(rr.reason),
                  });
                }
              });
              // v1.10.46: 移除原本的提前 return——它跳過底部共同收尾，streaming 成功的
              // 視窗永遠不進 translatedWindows（seek-back 整批重送）、過期追趕 /
              // adaptive lookahead 也不跑。batch0NeedsFallback=false 會自然跳過
              // 下方 fallback 區塊，直接走共同收尾。
            } else {
              stream.cleanup();
              batch0NeedsFallback = true;
            }
          } else {
            batch0NeedsFallback = true;
          }

          if (batch0NeedsFallback) {
            let _stopAfterBatch0 = false;
            try {
              await _runBatch(batches[0], 0);
              YT.lastApiMs = _batchApiMs[0]; // batch 0 是第一個完成的，記錄其耗時
            } catch (err) {
              SK.sendLog('error', 'youtube', 'batch 0 failed', { error: err.message });
              _notifyTranslationError(err.message);
              _stopAfterBatch0 = _isPersistentBatchError(err);
            }
            if (!YT.active) {
              YT.batchApiMs = _batchApiMs;  // v1.6.19: abort 也要同步,debug 面板才能反映 batch 0 耗時
              return;  // v1.3.5: try-finally 會清理
            }
            // 第 0 批是持續性錯誤 → 其餘批次不送（見 _isPersistentBatchError）。不可在這裡
            // return：下面的共同收尾（視窗記為失敗、留待重試）仍要跑
            if (_stopAfterBatch0 && batches.length > 1) {
              SK.sendLog('warn', 'youtube', 'window: persistent error on batch 0, skipping remaining batches', {
                skipped: batches.length - 1,
              });
            }
            if (batches.length > 1 && !_stopAfterBatch0) {
              const settled = await Promise.allSettled(
                batches.slice(1).map((bu, i) => _runBatch(bu, i + 1))
              );
              settled.forEach((r, i) => {
                if (r.status === 'rejected') {
                  SK.sendLog('error', 'youtube', `batch ${i + 1} failed`, {
                    error: r.reason?.message || String(r.reason),
                  });
                }
              });
            }
          }
        }

        // v1.3.5: 所有批次完成，將局部計時陣列同步至共用狀態供 debug 面板讀取
        YT.batchApiMs = _batchApiMs;
      } catch (err) {
        SK.sendLog('error', 'youtube', 'window translation failed', { error: err.message });
        _notifyTranslationError(err.message);
      }
    }

    // v1.10.46: 世代比對——in-flight 期間來源已切換（或 v2.5.1 起清過快取）的批次
    // 不得標 translatedWindows，也不得抬高 coverage 高水位（v2.5.1：原本 coverage 寫在
    // 世代比對之前，清快取 reset 歸零後又被 in-flight 視窗寫回）。
    const _genStale = _myCaptionGen !== (YT.captionSourceGen || 0);
    // v1.2.46/v1.2.48: 記錄此視窗已翻完
    if (!_genStale) YT.captionMapCoverageUpToMs = Math.max(YT.captionMapCoverageUpToMs, windowEndMs);
    // v1.9.22: 只有「真的有譯文進帳」或「視窗本來就沒字幕」才加 translatedWindows。
    // 全 batches 失敗時不加,下次 seek 此視窗會重跑翻譯(避免「靜默空白」bug)。
    // captionMap / displayCues 是整支影片共用的：有其他視窗並行時，別的視窗寫進去的譯文會讓這個
    // 比較誤判成「本視窗有產出」（全批失敗的視窗被標成已翻 → 該段永久空白）。只有本視窗從頭到尾
    // 沒有其他視窗並行時才採信；並行時以 _okBatchCount（本視窗自己的成功批次數）為準
    const _ranSolo = _startedSolo && YT._windowStartSeq === _myWindowSeq;
    const _windowProducedTranslation = _ranSolo && (
      YT.captionMap.size > _cmSizeBefore ||
      YT.displayCues.length > _cuesCountBefore);
    if (_genStale) {
      SK.sendLog('info', 'youtube', 'window finished after caption source switch / cache clear — not marking translated', {
        windowStartMs, gen: _myCaptionGen, currentGen: YT.captionSourceGen,
      });
    } else if (windowSegs.length === 0 || _okBatchCount > 0 || _windowProducedTranslation) {
      YT.translatedWindows.add(windowStartMs); // Set 精確記錄,供 seek-back 跳過判斷用
      _myAttempts.delete(windowStartMs);
    } else {
      // 整個視窗沒有任何譯文進帳：記為失敗，原生字幕暫時放出來（_shouldHideNativeCaptions）
      const _att = _myAttempts.get(windowStartMs);
      if (_att) _att.failed = true;
      // v2.0.54:視窗沒產出 → 釋放本視窗取走的片段,retry 時重新收集(含尾端延伸)。
      // 不釋放的話片段永遠掛在 asrSegConsumed,重試視窗收不到片段 → 永久空白。
      if (_myConsumedSet) windowSegs.forEach(s => _myConsumedSet.delete(s.startMs));
      SK.sendLog('warn', 'youtube', 'window translation produced nothing — leaving open for retry', {
        windowStartMs, segCount: windowSegs.length, okBatchCount: _okBatchCount,
        captionMapSize: YT.captionMap.size,
        displayCuesLen: YT.displayCues.length,
      });
    }

    // 視窗內沒有任何字幕片段（間奏 / 只有 [Music] 這類被濾掉的聲音敘述）：不會有譯文出現來
    // 收掉「翻譯中…」（它只靠「畫面上出現第一句譯文」收），會一直掛到下一句字幕為止，期間
    // 每 250ms 的定位 timer 也空轉。空視窗收尾時主動清。播放位置還在這個視窗內才清：
    // 使用者已經跳到別的視窗時，畫面上那個是別的視窗的狀態
    if (!_genStale && windowSegs.length === 0) {
      const _nowMs = _contentTimeMs();
      if (_nowMs == null || (_nowMs >= windowStartMs && _nowMs < windowEndMs)) hideCaptionStatus();
    }

    // v1.2.45: 過期視窗追趕機制——API 完成時若 video 已超過 translatedUpToMs（window end），
    // 代表這個視窗的字幕早就過了，直接把翻譯起點跳到 video 現在所在的視窗邊界，
    // 讓 translating = false 後 timeupdate 立刻觸發翻譯「現在」的內容，而不是繼續翻過期的視窗。
    // 不過期時此區塊完全不執行，對正常流程零影響。
    const catchUpVideoMs = Math.floor(_contentTimeMs(YT.videoEl) ?? 0);   // 廣告中不追趕（廣告時間不是正片位置）
    if (catchUpVideoMs > YT.translatedUpToMs) {
      const catchUpNewStart = Math.floor(catchUpVideoMs / windowSizeMs) * windowSizeMs;
      YT.staleSkipCount++;
      SK.sendLog('warn', 'youtube', '⚠️ 視窗過期，跳位追趕', {
        videoNowMs: catchUpVideoMs,
        windowEnd:  YT.translatedUpToMs,
        jumpTo:     catchUpNewStart,
        staleSkipCount: YT.staleSkipCount,
      });
      YT.translatedUpToMs = catchUpNewStart;
      _debugUpdate(`⚠️ 過期跳位 → ${Math.round(catchUpNewStart / 1000)}s（第 ${YT.staleSkipCount} 次）`);
    }

    // v1.2.44: 自適應 lookahead——根據剛完成視窗的 API 耗時動態調整下次觸發點。
    // 若 lastApiMs > 設定值，下次提前觸發，確保 buffer 不會被 API 耗時吃光。
    // 取 lastApiMs × 1.3（安全餘量 30%）與設定值的較大者，上限 60 秒。
    if (YT.lastApiMs > 0) {
      const configLookaheadMs = (YT.config?.lookaheadS ?? DEFAULT_YT_CONFIG.lookaheadS) * 1000;
      const playbackRate = YT.videoEl?.playbackRate || 1;
      const needed = Math.ceil(YT.lastApiMs * 1.3 * playbackRate);
      YT.adaptiveLookaheadMs = Math.min(Math.max(needed, configLookaheadMs), 60000);
    }

    _debugUpdate(`視窗 ${Math.round(windowStartMs/1000)}–${Math.round(windowEndMs/1000)}s 完成（captionMap: ${YT.captionMap.size}）`);

    // 檢查是否還有未翻譯的字幕
    const maxMs = YT.rawSegments.length > 0
      ? YT.rawSegments[YT.rawSegments.length - 1].startMs
      : 0;
    if (YT.translatedUpToMs <= maxMs && YT.active) {
      SK.sendLog('info', 'youtube', 'more captions remain', {
        translatedUpToMs: YT.translatedUpToMs, maxMs,
      });
    }

    } finally {
      // v1.3.5: 統一清理——無論正常完成、!YT.active 提前 return 或例外，
      // 都確保此視窗從「翻譯中」Set 移除，防止 per-window 防重入鎖死。
      _myTranslatingWindows.delete(windowStartMs);
      // 視窗有結果了（成功 / 失敗）→ 重算原生字幕藏不藏
      if (YT.active) _syncNativeCaptionHiding();
    }
  }

  // ─── video.timeupdate 驅動（觸發下一視窗）────────────────

  function onVideoTimeUpdate() {
    const YT = SK.YT;
    // G 路徑:每次 timeupdate 都更新 overlay,根據 currentTime 切換 active cue。
    // 寫在最前面,即使 rawSegments 還沒到也能跑(沒 cue 就 hide overlay)。
    _updateOverlay();
    // 目前視窗翻不出來時把原生字幕放出來、翻出來了再藏回去（見 _shouldHideNativeCaptions）
    if (YT.active) _syncNativeCaptionHiding();
    // CC 按鈕被播放器換掉時重綁（必須在下面的 ccPaused 早退之前：暫停中也要認得新按鈕）
    if (YT.active) _rebindCcButtonIfReplaced();
    // v1.2.54: 移除 translating guard — translateWindowFrom 內部用 translatingWindows Set 防重入，
    // 讓 timeupdate 可在當前視窗翻譯進行中提前啟動下一個視窗（消除英文字幕間隙）
    if (!YT.active || YT.rawSegments.length === 0) return;
    // CC 關閉時暫停送 API(_observeCcButton 在 CC 重開時會重置 translatedUpToMs + 立刻續翻)
    if (YT.ccPaused) return;

    const video = YT.videoEl;
    if (!video) return;
    // 廣告的 currentTime 與正片時間軸無關，不拿來決定要翻哪個視窗
    const currentMs = _contentTimeMs(video);
    if (currentMs == null) return;
    // 廣告期間被延後的「從目前位置重啟」（字幕資料在廣告中到達 / 廣告中拖進度條等）現在補做
    if (YT._restartAfterAd) {
      _restartFromCurrentPosition('ad-ended');
      return;
    }

    const config = YT.config || DEFAULT_YT_CONFIG;
    // v1.2.44: effectiveLookaheadMs 取設定值與自適應值的較大者。
    // 自適應值在每個視窗完成後根據上次 API 耗時 × 1.3 更新，確保下次觸發足夠早。
    // 速度愈快，play-time lookahead 也需要等比例放大，讓 real-time 餘量維持不變。
    const configLookaheadMs = (config.lookaheadS || 10) * 1000 * (video.playbackRate || 1);
    const lookaheadMs = Math.max(configLookaheadMs, YT.adaptiveLookaheadMs || 0);

    // 所有字幕都翻完了
    const maxMs = YT.rawSegments[YT.rawSegments.length - 1].startMs;
    if (YT.translatedUpToMs > maxMs) return;

    // 若距離已翻譯邊界不足 lookaheadMs，或已超過，立刻翻下一批
    if (currentMs >= YT.translatedUpToMs - lookaheadMs) {
      _debugUpdate(`timeupdate 觸發下一批（now: ${Math.round(currentMs/1000)}s，up to: ${Math.round(YT.translatedUpToMs/1000)}s）`);
      translateWindowFrom(YT.translatedUpToMs);
    }
  }

  // ─── video.ratechange 驅動（切換播放速度時重新檢查是否需要立刻翻譯）──
  // 切速後 lookaheadMs 改變（乘以新 playbackRate），當前位置可能已進入新的
  // 預警範圍但 timeupdate 還沒觸發；直接在 ratechange 時做一次檢查。

  function onVideoRateChange() {
    const YT = SK.YT;
    if (!YT.active || YT.rawSegments.length === 0) return;  // v1.2.54: 移除 translating guard
    if (YT.ccPaused) return;
    const video = YT.videoEl;
    if (!video) return;

    const config = YT.config || DEFAULT_YT_CONFIG;
    const configLookaheadMs = (config.lookaheadS || 10) * 1000 * (video.playbackRate || 1);
    const lookaheadMs = Math.max(configLookaheadMs, YT.adaptiveLookaheadMs || 0);
    const currentMs   = _contentTimeMs(video);
    if (currentMs == null) return;  // 廣告中：播放位置不可信
    const maxMs       = YT.rawSegments[YT.rawSegments.length - 1].startMs;
    if (YT.translatedUpToMs > maxMs) return;

    if (currentMs >= YT.translatedUpToMs - lookaheadMs) {
      _debugUpdate(`ratechange(${video.playbackRate}x) 觸發下一批`);
      translateWindowFrom(YT.translatedUpToMs);
    }
  }

  // ─── video.seeked 驅動（跳轉後重設翻譯起點）──────────────
  // 向前跳：新位置超出 translatedUpToMs → captionMap 缺對應條目，需立刻翻譯。
  // 向後跳：新位置在已翻範圍內 → captionMap 仍有效，但 translatedUpToMs 須重置，
  //         否則 buffer 顯示暴衝（+1345s 等不合理數字）。
  // v1.2.46：統一重置 translatedUpToMs；translateWindowFrom 內有 captionMapCoverageUpToMs
  //          跳過判斷，向後拖後重播已翻範圍不會重複送 API。

  function onVideoSeeked() {
    const YT = SK.YT;
    _updateOverlay(); // G 路徑:跳轉後立刻刷新 overlay,不等 timeupdate
    if (!YT.active || YT.rawSegments.length === 0) return;
    // CC 暫停時不更新 translatedUpToMs,避免暫停期間拖進度條導致重開時跳到無關位置;
    // _observeCcButton 在 CC 重開時會用當下 currentTime 重設起點。
    if (YT.ccPaused) return;
    const video = YT.videoEl;
    if (!video) return;

    // 不論向前或向後，一律重設翻譯起點（向後拖時讓 buffer 顯示回到合理值）；跳到尚未翻譯的
    // 視窗時顯示「翻譯中…」（v1.2.57 / v1.8.16 / v1.8.53 的條件都收在 _restartFromCurrentPosition）
    _restartFromCurrentPosition('seeked');
    _syncNativeCaptionHiding();
  }

  // v2.3.0(症狀:影片播完畫面全黑,最後一句字幕持續顯示):
  // _upsertDisplayCue 的中文閱讀時間補償會把最後一句 endMs 延長到超過影片結尾,
  // 而 timeupdate 在 ended 後不再 fire → overlay 沒有任何清除時機,cue 卡在黑畫面。
  // 修法:ended 當下直接清空 overlay(冪等;重播 / replay 後 timeupdate 恢復驅動,
  // 自然重新寫入)。非 ASR 路徑譯文住在 YouTube 自家 caption segment,YouTube 播畢
  // 自己清,不受影響;此處清的是我們的 overlay(ASR 與 non-ASR 雙語共用)。
  function onVideoEnded() {
    _setOverlayContent('');
  }
  SK._onVideoEnded = onVideoEnded;   // regression spec 用

  function attachVideoListener() {
    const YT = SK.YT;
    const video = _getVideoEl();
    if (!video || YT.videoEl === video) return;
    if (YT.videoEl) {
      YT.videoEl.removeEventListener('timeupdate', onVideoTimeUpdate);
      YT.videoEl.removeEventListener('seeked',     onVideoSeeked);
      YT.videoEl.removeEventListener('ratechange', onVideoRateChange);
      YT.videoEl.removeEventListener('ended',      onVideoEnded);
    }
    YT.videoEl = video;
    video.addEventListener('timeupdate', onVideoTimeUpdate);
    video.addEventListener('seeked',     onVideoSeeked);
    video.addEventListener('ratechange', onVideoRateChange);
    video.addEventListener('ended',      onVideoEnded);
    _observeCcButton();
  }

  // ─── CC 按鈕監聽:暫停 / 續翻送 API ─────────────────────────
  // 使用者按關 CC 不應該繼續燒 token。MutationObserver 監聽 CC 按鈕（_findCcButton）
  // 的 aria-pressed 屬性:
  //   true  → false  : YT.ccPaused = true,onVideoTimeUpdate / RateChange / Seeked 直接 return
  //   false → true   : YT.ccPaused = false,把 translatedUpToMs 對齊當前 currentTime 的視窗起點
  //                    後立刻 translateWindowFrom 補齊(暫停期間 currentTime 已推進,不重設會
  //                    跳過中間)
  // 註:forceSubtitleReload 自動點開 CC 也會走這裡,流程一致(關 → 開 = 從暫停恢復)。

  // 桌面播放器的 CC 按鈕有兩代：舊版 .ytp-subtitles-button；新版 class 改為
  // ytmClosedCaptioningButton*（沒有 .ytp-subtitles-button），兩代都以 aria-pressed 表示開關。
  // 只給「讀 CC 開關狀態」用。forceSubtitleReload / _turnOffCcIfOn 在新版刻意維持走
  // player API bridge（實測可用），不改成點按鈕。
  function _findCcButton() {
    return document.querySelector('.ytp-subtitles-button') ||
      document.querySelector('#movie_player button[class*="ClosedCaption"][aria-pressed]');
  }

  // 按鈕可能比翻譯啟動晚出現（新版控制列由前端框架後掛），找不到時有界重試
  let _ccButtonRetryTimer = 0;
  function _clearCcButtonRetry() {
    clearTimeout(_ccButtonRetryTimer);
    _ccButtonRetryTimer = 0;
  }

  // 目前 observer 綁著的那顆按鈕（沒綁 = null）。播放器重繪控制列時會把按鈕整顆換掉：
  // 舊按鈕離開文件後 observer 還掛在它身上，新按鈕的開關完全收不到——使用者關了 CC 仍繼續
  // 送翻譯、開回來也不續翻。_rebindCcButtonIfReplaced 發現舊按鈕已不在文件內就重綁
  let _ccObservedBtn = null;

  // CC 開關狀態變化的單一處理點（按鈕屬性變化與「按鈕被換掉後重綁」共用）
  function _onCcButtonState(isOn) {
    const YT = SK.YT;
    const wasPaused = YT.ccPaused;
    const nextPaused = !isOn;
    if (wasPaused === nextPaused) return;
    YT.ccPaused = nextPaused;
    _setCcPausedHidingMode(nextPaused);
    if (nextPaused) {
      // 主動清掉 ASR overlay 殘留（_updateOverlay 在 ccPaused 時也會清，這裡是即時保險）
      if (YT.isAsr) _setOverlayContent('');
      // 「翻譯中…」status 在 CC 關閉後不該繼續顯示（CC 關 = 使用者明確要求隱藏字幕，
      // 此時 status indicator 殘留會違反「關 CC = 看不到任何字幕相關 UI」的預期）。
      hideCaptionStatus();
      SK.sendLog('info', 'youtube', 'cc paused (api hold)');
      return;
    }
    // CC 重開：對齊當前 currentTime 視窗 + 立刻續翻
    const video = YT.videoEl;
    if (!YT.active || !video) return;
    // ASR overlay 立刻依 currentTime 寫回（不等下一次 timeupdate）
    if (YT.isAsr) _updateOverlay();
    const _atMs = _contentTimeMs(video);
    SK.sendLog('info', 'youtube', 'cc resumed (api on)', {
      atMs: _atMs == null ? null : Math.round(_atMs),
    });
    if (YT.rawSegments.length > 0) {
      _restartFromCurrentPosition('cc-resumed');
    }
  }

  // rebind = true：按鈕被換掉後的重綁。新按鈕的狀態若與目前記的不同，要走完整的暫停 / 續翻
  // 處理（_onCcButtonState），不能像首次綁定那樣只把狀態記下來
  function _observeCcButton(retries = 20, rebind = false) {
    const YT = SK.YT;
    _clearCcButtonRetry();
    if (YT._ccButtonObserver) {
      YT._ccButtonObserver.disconnect();
      YT._ccButtonObserver = null;
    }
    const btn = _findCcButton();
    _ccObservedBtn = btn || null;
    if (!btn) {
      if (retries > 0) {
        _ccButtonRetryTimer = setTimeout(() => {
          _ccButtonRetryTimer = 0;
          if (SK.YT.active) _observeCcButton(retries - 1, rebind);
        }, 1000);
      }
      return;
    }
    if (rebind) {
      _onCcButtonState(btn.getAttribute('aria-pressed') === 'true');
    } else {
      YT.ccPaused = btn.getAttribute('aria-pressed') !== 'true';
      // 啟動時若 CC 是關的，立即套用隱藏 class（避免之前殘留的 caption-window 中文字幕在
      // 翻譯啟動瞬間又被看到）
      _setCcPausedHidingMode(YT.ccPaused);
    }
    YT._ccButtonObserver = new MutationObserver(() => {
      _onCcButtonState(btn.getAttribute('aria-pressed') === 'true');
    });
    YT._ccButtonObserver.observe(btn, {
      attributes: true,
      attributeFilter: ['aria-pressed'],
    });
  }

  // 綁著的按鈕已經不在文件內（被播放器換掉）→ 重新找按鈕、重綁。每次 timeupdate 檢查一次：
  // 只讀一個 isConnected，按鈕還在時沒有其他成本；從沒綁到按鈕（行動版沒有這顆按鈕）時不做事
  function _rebindCcButtonIfReplaced() {
    if (!_ccObservedBtn || _ccObservedBtn.isConnected) return;
    SK.sendLog('info', 'youtube', 'cc button replaced — rebinding observer');
    _observeCcButton(20, true);
  }
  SK._ytRebindCcButtonIfReplaced = _rebindCcButtonIfReplaced;   // regression spec 用

  // ─── MutationObserver：即時替換字幕 ──────────────────────

  // ─── 字幕行展開（防止長譯文折行 + 維持置中）──────────────────────
  // 注入中文譯文後無條件展開字幕框：
  //   方法 A：segment 設 nowrap，確保文字不在 segment 內折行
  //   方法 B：向上走遍所有 block 容器，全部設 width: max-content
  //   方法 C：到達 caption-window 時修正置中定位——
  //     YouTube 原本用「left: 50% + margin-left: -固定寬/2」置中，
  //     寬度改為 max-content 後 margin-left 算法失效導致偏右；
  //     改為清除 margin-left，改用 transform: translateX(-50%) 置中，
  //     讓容器永遠以自身寬度的一半為中心點對齊 left: 50%。

  function expandCaptionLine(el) {
    // 方法 A：segment 自身設 nowrap，覆蓋 YouTube 預設的 pre-wrap
    el.style.whiteSpace = 'nowrap';
    // 方法 B + C：向上走所有 block 容器
    let node = el.parentElement;
    while (node && !node.classList.contains('ytp-caption-window-container')) {
      const display = getComputedStyle(node).display;
      if (display !== 'inline' && display !== 'inline-block') {
        node.style.maxWidth = 'none';
        node.style.width = 'max-content';
        if (node.classList.contains('caption-window')) {
          // YouTube 的 margin-left 是 -固定寬/2，寬度改後不再準確；
          // 改用 transform 置中，自動適應任意寬度
          node.style.marginLeft = '0';
          node.style.transform = 'translateX(-50%)';
          break; // caption-window 是最外需修改的層，到此為止
        }
      }
      node = node.parentElement;
    }
  }

  function replaceSegmentEl(el) {
    if (!SK.YT.active) return;
    // commit 5c.2:ASR 路徑雙語模式下保留英文 segment(中文由 overlay 顯示),否則
    // overlay 中文 + segment 中文 = 三層觀感(image 20)
    // commit 5c.4:非 ASR 路徑(人工字幕)沒有 G overlay,雙語應走「英文 + 譯文兩行」
    // 寫進 segment 的設計;單純 return 會只剩英文(image 22 bug)。所以只 gate ASR。
    if (SK.YT.config?.bilingualMode === true && SK.YT.isAsr === true) return;
    const original = el.textContent.trim();
    if (!original) return;
    const key = normText(original);

    // 快取命中(= 已知原文)→ 瞬間替換。先查 captionMap 再做自我迴圈判斷——
    // 舊寫法用 RE_CJK 一刀擋「含 CJK 的 original」防自己注入的譯文觸發回呼，但
    // ja/ko 源語的人工字幕原文本身就含 CJK，單語模式譯文永遠注入不進去(token 照燒
    // 字幕卻停在原文);target=en 時注入的英文不含 CJK，該防禦其實也擋不到。改比對
    // _injectedSegmentText(el 上最後注入的可見文字快照)，語言無關。
    const cached = SK.YT.captionMap.get(key);
    if (cached === undefined && _injectedSegmentText.get(el) === el.textContent) {
      return; // 自己注入譯文觸發的 characterData 回呼
    }
    if (cached !== undefined) {
      const YT = SK.YT;
      const isBilingual = YT.config?.bilingualMode === true;
      // v1.2.51: 第一次 cache hit = 使用者第一次「看到」翻譯字幕的時刻
      // (雙語 non-ASR 下 segment textContent 永遠保留英文,不能用 textContent 判,改靠 _firstCacheHitLogged 旗標 idempotent)
      if (cached && !YT._firstCacheHitLogged) {
        YT._firstCacheHitLogged = true;
        SK.sendLog('info', 'youtube', '🎯 first translated subtitle visible', {
          sessionOffsetMs: Date.now() - YT.sessionStartTime,
          videoNowMs: Math.round(_contentTimeMs(YT.videoEl) ?? 0),
          captionMapSize: YT.captionMap.size,
          key: key.slice(0, 40),
        });
      }
      // v1.2.58: 每次中文字幕出現都呼叫 hideCaptionStatus(冪等)
      if (cached) hideCaptionStatus();

      // v1.8.42:雙語 non-ASR 改走獨立 overlay,不論 cached 是 trans 或 ''(multi-segment
      //         dedup),segment 都不動,讓 native 原文保留;由 _updateNonAsrBilingualOverlay
      //         收集 visible segments 寫到 overlay。純中文 non-ASR 把 cached 寫入 segment,
      //         空字串就清空(避免 multi-segment dedup 後續 segment 保留英文殘留)。
      if (isBilingual) {
        if (cached) _updateNonAsrBilingualOverlay();
      } else if (el.textContent !== cached) {
        _setSegmentText(el, cached);
        if (cached) expandCaptionLine(el);
      }
      return;
    }

    // 快取未命中(尚未翻譯到的視窗 / 子批 streaming 中)
    // ASR 模式(G 路徑):原生字幕已由 _setAsrHidingMode(true) 注入的 CSS 完全隱藏,
    // 我們的 overlay(<shinkansen-yt-overlay>)在 #movie_player 上自家渲染,
    // 不需要再動原生 caption-segment 的 textContent。直接 return 避免跟 YouTube
    // rolling captions append/update 競爭。
    if (SK.YT.isAsr) return;

    // 非 ASR(人工字幕)路徑:走 onTheFly 備案(若使用者開啟設定),否則保留原文等預翻命中快取
    // v1.2.49: onTheFly 關閉時不送 API,等預翻完成自然命中快取即可
    if (!SK.YT.config?.onTheFly) return;

    // v1.2.40: 計入 debug 面板的 on-the-fly 累計（每個 key 只算一次，避免同一字幕重複計）
    if (!_debugMissedKeys.has(key)) SK.YT.onTheFlyTotal++;
    if (SK.YT.config?.debugToast && !_debugMissedKeys.has(key)) {
      _debugMissedKeys.add(key);
      SK.sendLog('warn', 'youtube-debug', 'captionMap miss → on-the-fly', {
        domText: original,
        normKey: key,
        captionMapSize: SK.YT.captionMap.size,
        rawSegCount: SK.YT.rawSegments.length,
      });
    }
    if (!SK.YT.pendingQueue.has(key)) {
      // 佇列以正規化後的 key（轉小寫、壓空白）去重，但送去翻的必須是畫面上的原文：
      // 送小寫版會讓模型失去專有名詞 / 句首 / 縮寫的大小寫線索（「US」變「us」、人名變普通字）
      const els = [];
      els.sourceText = String(original == null ? '' : original).replace(/\s+/g, ' ').trim() || key;
      SK.YT.pendingQueue.set(key, els);
    }
    SK.YT.pendingQueue.get(key).push(el);
    clearTimeout(SK.YT.batchTimer);
    SK.YT.batchTimer = setTimeout(flushOnTheFly, 300);
  }

  // 暴露給 spec 用(直接驗 cache-hit 路徑,不必走 translateYouTubeSubtitles 全流程)
  SK._replaceSegmentEl = replaceSegmentEl;

  // v1.8.53: CLEAR_CACHE 連帶清 in-memory 翻譯狀態。
  // Why:CLEAR_CACHE 原本只清 chrome.storage.local,但 captionMap / translatedWindows /
  //   displayCues 是 in-memory state。使用者「清快取後拖進度條」期待全部重來,實際:
  //     - translatedWindows.has(window) 仍 true → onSeeked guard 擋住「翻譯中…」status
  //     - 同 Set 也擋 translateWindowFrom 重發 API
  //     - captionMap 仍有 stale 譯文(但 storage 已清,下次 reload 會 cache miss)
  //   結果使用者拖到任意位置:看不到翻譯中、也不會重翻。
  // 不清 rawSegments / active / translatingWindows—讓當前 session 延續,
  // in-flight 的 API call 完成後寫進新 Map / Set 也合法(reference 替換不影響 await 後的 .set/.add)。
  SK.YT._resetTranslationStateForCacheClear = function _resetTranslationStateForCacheClear() {
    const YT = SK.YT;
    if (!YT) return;
    // v2.5.1：清快取也 bump 世代——清當下 in-flight 的視窗批次是「清之前」的翻譯（可能部分
    // 來自已清掉的快取命中），完成後不得回頭標 translatedWindows / 抬高 coverage 高水位，
    // 否則清快取後那個視窗被當「已翻完」跳過，永遠不重翻（spec 內實測 race：reset 後
    // coverage 又被 in-flight 視窗寫回 30000)。與 _resetCaptionSourceBookkeeping 同機制。
    // v2.0.54:asrSegConsumed 不清會讓清快取後的重翻視窗把所有片段當「已取走」→ 收 0 條、
    // 字幕永久空白(cage 實測踩到:CLEAR_CACHE 後 translatedWindows=[120000,150000] 但
    // displayCues=0)——它必須跟 captionMap / translatedWindows 同生命週期（表內同列情境）
    resetYtState('cacheClear');
    hideCaptionStatus();
    // ASR overlay 內可能殘留中文 cue 文字(displayCues 已清,但渲染還在)。
    // v1.9.22:走 _setOverlayContent('') 而非直接砍 .window.textContent。後者會把
    // .cue-block / .src / .tgt 子元素一起銷毀,下次 _setOverlayContent 呼叫時
    // querySelector('.tgt') 回 null → `tgtEl.innerHTML` throw TypeError(實測使用者
    // CLEAR_CACHE 後拖進度條觸發,console 滿屏紅字)。_setOverlayContent('') 只清
    // 兩個 span 的 innerHTML,結構保留可重複使用。
    if (YT.isAsr) {
      _setOverlayContent('');
    }
    // sync ccPaused 從 CC button 當下 aria-pressed,避免 stale 旗標擋住後續
    // onVideoTimeUpdate / onVideoSeeked(_observeCcButton 的 MutationObserver 偶爾 race)
    const ccBtn = _findCcButton();
    if (ccBtn) YT.ccPaused = ccBtn.getAttribute('aria-pressed') !== 'true';
    SK.sendLog('info', 'youtube', 'CLEAR_CACHE: in-memory translation state reset', {
      videoId: YT.videoId,
      ccPaused: YT.ccPaused,
    });
    // 立刻從當前位置重啟翻譯—使用者「清快取重看」期待立刻看到「翻譯中…」+ 譯文,
    // 不該等 onVideoTimeUpdate 250ms tick(且 lookahead 邏輯在 translatedUpToMs=0 時
    // 行為微妙,直接以 currentTime 為起點最直觀)。
    if (YT.active && YT.rawSegments.length > 0 && !YT.ccPaused) {
      // 不 await—讓 reset call site 立刻回返;翻譯流程在背景跑
      _restartFromCurrentPosition('cache-cleared');
    }
  };

  async function flushOnTheFly() {
    const YT = SK.YT;
    if (YT.pendingQueue.size === 0 || YT.flushing) return;
    if (!YT.active) return; // v1.8.20: 進場 guard,session 已 stop 直接放棄
    // v2.0.78（批次 3 C1）：世代快照——其他三個 async 寫回點（_runAsrSubBatch /
    // heuristic _runBatch / _injectBatchResult）都做 active + captionSourceGen 雙守門，
    // on-the-fly 原本只查 active：SPA 換片 stop（gen bump）→ 500ms auto-restart 把
    // active 翻回 true → 舊批次 resolve 通過檢查，把舊影片譯文寫進新 session 的 captionMap
    const _myGen = YT.captionSourceGen || 0;
    YT.flushing = true;

    const queue = new Map(YT.pendingQueue);
    YT.pendingQueue.clear();
    const texts = Array.from(queue.keys());
    // 送翻用原文（大小寫保留）；captionMap 仍以正規化 key 存取
    const sendTexts = texts.map((k) => queue.get(k)?.sourceText || k);

    if (YT.config?.debugToast) {
      SK.sendLog('info', 'youtube-debug', 'flushOnTheFly batch', {
        count: texts.length,
        texts,
      });
    }

    // 用量歸屬在送翻前快照（見 _usageOrigin）
    const _origin = _usageOrigin();
    try {
      // 依 ytSubtitle.engine 路由(on-the-fly 用人工字幕資料，跟非 ASR 字幕同性質)
      const _onTheFlyMsgType = SK.getSubtitleBatchType(YT.config?.engine, false);
      const res = await SK.sendSubtitleBatch({
        type: _onTheFlyMsgType,
        payload: { texts: sendTexts, glossary: null },
      });
      if (!res?.ok) throw new Error(SK.i18n.bgErrorMessage(res) || SK.t('common.errorUnknown'));
      // 記帳放在丟棄判斷之前：API 已回應即已計費，譯文丟棄（換片 / 停止）用量仍要記，
      // 且記到送出時那支影片名下
      _logWindowUsage(texts.length, res.usage, _origin);
      // v1.8.20: await 後再次檢查 active——stop 在 await 期間發生時放棄寫入，
      // 否則寫進已被 stopYouTubeTranslation 重置的新 captionMap 污染下個 session。
      // v2.0.78：補 gen 比對（stop 後 auto-restart 會把 active 翻回 true，只查 active 擋不住）
      if (!SK.YT.active || _myGen !== (SK.YT.captionSourceGen || 0)) {
        YT.flushing = false;
        return;
      }
      // v1.10.39(code review 2026-06-09 M8):防 res.ok=true 但 res.result 缺失 throw
      const results = res.result || [];
      for (let i = 0; i < texts.length; i++) {
        const key = texts[i];
        // v1.8.10 A:strip LLM 偷懶殘留的 SEP / «N» 標記
        const trans = SK.sanitizeMarkers(results[i] || sendTexts[i]);
        YT.captionMap.set(key, trans);
        const isBilingual = YT.config?.bilingualMode === true;
        for (const el of (queue.get(key) || [])) {
          if (document.contains(el) && normText(el.textContent) === key) {
            // v1.8.42:雙語 non-ASR 不動 segment innerHTML(讓 native 原文保留),
            //         由 _updateNonAsrBilingualOverlay 收集寫到 overlay;純中文 trans
            //         是 '' 也要寫入 segment(清空,避免 multi-segment dedup 後續
            //         segment 保留英文殘留)。
            if (isBilingual) {
              if (trans) _updateNonAsrBilingualOverlay();
            } else {
              _setSegmentText(el, trans);
            }
          }
        }
      }
      // iOS 原生全螢幕字幕軌:on-the-fly 也更新了 captionMap → 刷新(非 iOS early return)
      _scheduleIosFsTrackRefresh();
    } catch (err) {
      SK.sendLog('warn', 'youtube', 'on-the-fly flush error', { error: err.message });
      _notifyTranslationError(err.message);
    }

    YT.flushing = false;
    if (YT.pendingQueue.size > 0) setTimeout(flushOnTheFly, 100);
  }
  // 暴露給 spec 端直接驅動 on-the-fly 批次路徑(M8 res.result 缺失防禦回歸測試用),
  // 不影響 production behaviour。
  SK._flushOnTheFly = flushOnTheFly;
  SK._startCaptionObserver = startCaptionObserver;  // 測試 seam(review C9 regression)

  // review C9:activation 早於 player mount 時 observer fallback 掛 #movie_player
  // 甚至整個 body(childList + characterData + subtree),watch 頁 DOM 變動極頻繁,
  // 每個 mutation batch 都掃 .ytp-caption-segment;原版 container 出現後也不重掛。
  // fallback 期間排短重試(比照 _startCaptionScaleObserver 的 retry 模式),窄 root
  // (.ytp-caption-window-container)出現即整顆重掛收斂觀察範圍。
  let _captionObserverRootRetryTimer = 0;
  function startCaptionObserver(retries) {
    const YT = SK.YT;
    if (YT.observer) { YT.observer.disconnect(); YT.observer = null; }
    if (_captionObserverRootRetryTimer) {
      clearTimeout(_captionObserverRootRetryTimer);
      _captionObserverRootRetryTimer = 0;
    }

    // 先替換現有字幕
    document.querySelectorAll('.ytp-caption-segment').forEach(replaceSegmentEl);

    YT.observer = new MutationObserver((mutations) => {
      for (const m of mutations) {
        for (const node of m.addedNodes) {
          if (node.nodeType === Node.TEXT_NODE) {
            // YouTube 會跨 cue 沿用同一個 segment 元素。該元素若已被我們清空（多行 cue 的後續行，
            // captionMap 值為 ''），下一句是「在既有 segment 內新增文字節點」：沒有新元素、
            // 也沒有 characterData，漏接的話原文會整句留在畫面上（每隔一句壞一次）。
            // 內容等於我們最後注入的快照 = 自己寫入觸發的回呼，跳過（譯文剛好等於別行原文時
            // 才不會被當成原文再查一次表）。
            const seg = m.target;
            if (seg.classList?.contains('ytp-caption-segment') &&
                _injectedSegmentText.get(seg) !== seg.textContent) {
              replaceSegmentEl(seg);
            }
            continue;
          }
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          if (node.classList.contains('ytp-caption-segment')) {
            replaceSegmentEl(node);
          } else {
            node.querySelectorAll?.('.ytp-caption-segment').forEach(replaceSegmentEl);
          }
        }
        if (m.type === 'characterData') {
          const parent = m.target.parentElement;
          if (parent?.classList?.contains('ytp-caption-segment')) {
            replaceSegmentEl(parent);
          }
        }
      }
      // v1.8.42:雙語 non-ASR 模式下,native caption-window 內容 / 行數變動會觸發
      //         上面的 mutation;順手重算 overlay anchor 與內容,確保中文永遠
      //         貼在當前英文 CC 上方(2 行 → 行數變化撐高 cw → anchor 跟著上抬)。
      if (YT.config?.bilingualMode === true && !YT.isAsr) {
        _updateNonAsrBilingualOverlay();
      }
    });

    const container = document.querySelector('.ytp-caption-window-container');
    const root =
      container ||
      document.querySelector('#movie_player') ||
      document.body;

    YT.observer.observe(root, { childList: true, subtree: true, characterData: true });
    SK.sendLog('info', 'youtube', 'caption observer started', {
      root: root.className || root.tagName,
      translatedUpToMs: YT.translatedUpToMs,
    });
    _debugUpdate(`Observer 已啟動（root: ${root.className?.slice(0,30) || root.tagName}）`);

    // fallback root(#movie_player / body)→ 排重試等窄 container 出現後重掛。
    // 重試 callback 先驗 observer 仍是本輪這顆(stop / 重啟會 disconnect 換新),
    // 已停用或已被換掉就放手,不誤重啟。
    if (!container) {
      const left = retries == null ? 20 : retries;
      if (left > 0) {
        const myObserver = YT.observer;
        _captionObserverRootRetryTimer = setTimeout(() => {
          _captionObserverRootRetryTimer = 0;
          if (SK.YT.observer !== myObserver) return;
          if (document.querySelector('.ytp-caption-window-container')) {
            startCaptionObserver();          // 窄 root 已就緒 → 整顆重掛
          } else {
            startCaptionObserver(left - 1);  // 還沒出現 → 繼續倒數
          }
        }, 1000);
      }
    }
  }

  // ─── 用量紀錄 ─────────────────────────────────────────────
  // 每批字幕翻譯回應後立刻送出 LOG_USAGE（逐批紀錄；背景依 videoId 合併成一筆）。

  // 送翻當下的歸屬資訊快照。回應回來時若 session 已換（SPA 換片 / 停止再啟動），API 已經計費，
  // 用量仍要記到「送出時那支影片」名下——不可用回應當下的 location / videoId（那是新影片）
  function _usageOrigin() {
    const YT = SK.YT;
    return {
      url: location.href,
      title: document.title,
      videoId: YT.videoId || getVideoIdFromUrl(),
      // 自訂模型走不同的 model 來源與計價；不帶 engine 時背景一律當 Gemini 記
      engine: YT.config?.engine === 'openai-compat' ? 'openai-compat' : 'gemini',
      model: (YT.config?.model) || undefined,
    };
  }

  // origin：送翻當下的 _usageOrigin()。所有送翻路徑都要在送出前快照並帶進來；省略時退回
  // 「現在」的值（只給沒有換片問題的呼叫端 / spec 用）
  function _logWindowUsage(batchTexts, usage, origin) {
    if (!usage || (usage.inputTokens === 0 && usage.cacheHits === 0)) return;
    const u = usage;
    const o = origin || _usageOrigin();

    SK.safeSendMessage({
      type: 'LOG_USAGE',
      payload: {
        url:   o.url,
        title: o.title,
        source: 'youtube-subtitle',
        videoId: o.videoId,  // v1.4.18: 合併用 key
        engine: o.engine,
        model: o.model,
        inputTokens:      u.inputTokens     || 0,
        outputTokens:     u.outputTokens    || 0,
        cachedTokens:     u.cachedTokens    || 0,
        billedInputTokens: u.billedInputTokens || 0,
        billedCostUSD:    u.billedCostUSD   || 0,
        segments:         batchTexts,
        cacheHits:        u.cacheHits       || 0,
        durationMs:       0,  // 字幕翻譯是串流式，不計整頁耗時
        timestamp:        Date.now(),
      },
    }).catch(() => {});
  }
  SK._ytLogWindowUsage = _logWindowUsage;   // regression spec 用
  SK._ytUsageOrigin = _usageOrigin;

  // ─── 停止 ─────────────────────────────────────────────────

  function stopYouTubeTranslation() {
    const YT = SK.YT;
    clearTimeout(YT.batchTimer);
    YT.batchTimer = null;
    if (YT.observer) { YT.observer.disconnect(); YT.observer = null; }
    // review C9:fallback root 收斂重試 timer 隨 session 停止一併清掉
    if (_captionObserverRootRetryTimer) {
      clearTimeout(_captionObserverRootRetryTimer);
      _captionObserverRootRetryTimer = 0;
    }
    _teardownIosFsTrack();   // iOS 全螢幕字幕軌:清 cue + 解綁 fullscreen 事件(須在 videoEl 清空前)
    if (YT.videoEl) {
      YT.videoEl.removeEventListener('timeupdate',  onVideoTimeUpdate);
      YT.videoEl.removeEventListener('seeked',      onVideoSeeked);    // v1.3.1: 補漏
      YT.videoEl.removeEventListener('ratechange',  onVideoRateChange); // v1.3.1: 補漏
      YT.videoEl.removeEventListener('ended',       onVideoEnded);
      YT.videoEl = null;
    }
    YT.active             = false;
    // 世代 bump:stop / SPA 換片後 500ms auto-restart 會把 active 翻回 true,
    // 只靠 active 檢查擋不住舊影片 in-flight 批次寫進新 session——所有 async
    // 寫回點(_runAsrSubBatch / heuristic _runBatch / _injectBatchResult /
    // translateWindowFrom 收尾)都比對此世代，失配即丟棄
    // 歸零欄位見 YT_RESET_TABLE 的 stop 欄。幾個不可漏的理由：flushing 殘留會讓下個
    // session 的 flushOnTheFly 卡住；captionLang 殘留會讓下支影片啟動早期用舊語言判斷
    // 「已是目標語言」；asrSegConsumed 殘留會讓重啟後片段永遠不再送翻
    resetYtState('stop');
    if (YT._ccButtonObserver) {
      YT._ccButtonObserver.disconnect();
      YT._ccButtonObserver = null;
    }
    _ccObservedBtn = null;
    _clearCcButtonRetry();
    _clearMwebCcRetry(); // mweb auto-CC 重試排程一併停掉
    _clearPopupDefer();  // issue #68：等 popup 收起的延後重載一併停掉
    _setCcPausedHidingMode(false);
    _setAsrHidingMode(false);
    _removeOverlay();
    hideCaptionStatus(); // v1.2.55
    _debugRemove();
    SK.sendLog('info', 'youtube', 'stopped');
  }

  SK.stopYouTubeTranslation = stopYouTubeTranslation;

  // 沒字幕 toast 顯示前先看影片標題語言:若標題已是目標語言 → silent skip
  // (影片大概就是 target 語言發音,使用者本來就不需要翻譯字幕,toast 變干擾)。
  // og:title YouTube 每個 watch page 都有,內容是純標題不含 " - YouTube" 後綴。
  function _maybeShowNoSubtitleToast() {
    const target = SK.STATE?.targetLanguage || 'zh-TW';
    const ogEl = document.querySelector('meta[property="og:title"]');
    const ogTitle = (ogEl && ogEl.getAttribute('content')) || '';
    const titleIsTarget = ogTitle
      && typeof SK.isAlreadyInTarget === 'function'
      && SK.isAlreadyInTarget(ogTitle, target);
    if (titleIsTarget) {
      SK.sendLog('info', 'youtube', 'no-subtitle toast silenced (title already in target)', {
        target, ogTitleSample: ogTitle.slice(0, 40),
      });
      return;
    }
    SK.showToast('error', SK.t('toast.subtitleNotAvailable'), { autoHideMs: 5000 });
  }
  SK._maybeShowNoSubtitleToast = _maybeShowNoSubtitleToast;  // 暴露給 spec

  // ─── 主入口:popup toggle / SPA auto-restart ─────────────
  // 字幕翻譯由 popup「翻譯字幕」勾選驅動,或由 content-script init / SPA nav 在
  // 自動續啟動偏好開啟時觸發。Alt+S 是「頁面文字翻譯」(handleTranslatePreset),
  // 跟字幕翻譯互不相關。

  // v1.8.16: source 區分使用者明示 toggle vs 自動啟動。
  //   'manual'(預設,popup toggle / SET_SUBTITLE):active 時 toggle 還原(再按一次語義)
  //   'auto'(content-script init / SPA nav restart):active 時 no-op,
  //     避免兩條自動鬧鐘在 reload 後 race 互相關掉對方。
  SK.translateYouTubeSubtitles = async function translateYouTubeSubtitles({ source = 'manual' } = {}) {
    const YT = SK.YT;

    if (YT.active) {
      if (source === 'auto') {
        SK.sendLog('info', 'youtube', 'auto-activate skipped (already active)', { rawSegments: YT.rawSegments.length });
        return;
      }
      // manual:再按一次還原
      stopYouTubeTranslation();
      SK.showToast('success', SK.t('toast.subtitleRestored'));
      setTimeout(() => SK.hideToast(), 2000);
      return;
    }

    // 同頁單一 instance 選舉（content-ns.js SK.isInstanceLeader）：另一份 Shinkansen 排名
    // 較高時靜默讓位，避免兩份各自翻譯又共寫同一個 overlay 造成閃動
    if (SK.isInstanceLeader && !SK.isInstanceLeader()) {
      SK.sendLog('info', 'youtube', 'activation skipped (another instance leads)', { source });
      return;
    }

    YT.active  = true;
    YT.videoId = getVideoIdFromUrl();
    // 啟動流程的守門：下面三個 await 的空檔內使用者可能已關掉字幕翻譯（或關掉又重開一輪）。
    // 不擋的話這一輪會接著啟動字幕 observer、改播放器的雙語顯示狀態，把已經停掉的功能半開回來
    const _myActivateSeq = (YT._activateSeq = (YT._activateSeq || 0) + 1);
    const _activationStale = () => !YT.active || YT._activateSeq !== _myActivateSeq;
    // 設定快取、session 用量與診斷欄位、視窗簿記、overlay cue 歸零（見 YT_RESET_TABLE 的 activate 欄）
    resetYtState('activate');
    _clearMwebCcRetry();                      // mweb auto-CC 重試計數 / 排程歸零(新影片重新計)
    _clearPopupDefer();                       // issue #68：popup 延後重載歸零

    // 提前掛 video 監聽器，不等字幕資料回來（使用者可能在等待期間拖進度條）
    attachVideoListener();

    const config = await getYtConfig();
    if (_activationStale()) return;
    _debugUpdate('字幕翻譯已啟動，等待 CC 字幕資料…');

    // v1.8.42:確保 player root class / stylesheet / overlay 狀態對齊雙語設定。
    //         captionsXHR 可能在 user 按 translate 之前已被 browser cache、本 session
    //         不再觸發,line 558 的 _applyBilingualMode 沒機會跑;這裡補一次,
    //         讓 _setAsrHidingMode(true) 把 native CC 藏掉(雙語下中英都搬 overlay)
    _applyBilingualMode(config.bilingualMode === true);

    // observer 提前啟動：captionMap 尚空時 cache miss → 字幕保持原文
    // 待 shinkansen-yt-captions 填入 rawSegments 後，translateWindowFrom 寫入 captionMap，字幕瞬間替換
    startCaptionObserver();

    // ─── Caption track 自動選擇（P1 native skip / P2-3 switch to original) ───
    // 解 YT 帳號 auto-translate 偏好套用到全部影片時 Shinkansen 拿到的不是原始 ASR
    // 而是 YT 已翻譯後 zh-Hans 字幕的問題（_chooseBestCaptionTrack 註解詳述）。
    if (config.preferOriginalTrack !== false) {
      const { targetLanguage } = await browser.storage.sync.get('targetLanguage');
      if (_activationStale()) return;
      const action = await _runCaptionTrackChooser(SK.resolveTargetLanguage(targetLanguage));
      if (_activationStale()) return;
      // skip / switch-to-native:YT 顯示 native target,Shinkansen 沒翻譯工作
      // - 單語:stopYouTubeTranslation 清監聽(target 顯示就是終點)
      // - 雙語:留 Shinkansen 監聽,等使用者手動切到非 target 軌 → XHR interceptor 抓到後
      //        translateWindowFrom(line 586 自動觸發)→ captionMap 寫入 → _applyBilingualMode
      //        在 caption 非 target 時自動藏 native + 顯示 overlay
      //        順帶 fire 一次提示 toast 告訴使用者「要看雙語請從 CC 選單切」
      // skip-source-is-target：原音就是目標語、又沒有明確標示目標語的字幕軌（只剩 `zh` 模糊軌 / 配音 ASR 等）→
      // 單雙語都停止，並把開著的字幕關掉（顯示配音 ASR 對看原音的使用者沒用）
      if (action === 'skip-source-is-target') {
        SK.sendLog('info', 'youtube', 'activation skipped (original audio already in target, no target caption track)');
        stopYouTubeTranslation();
        await _turnOffCcIfOn();
        return;
      }
      if (action === 'skip' || action === 'switch-to-native') {
        const isBilingual = config.bilingualMode === true;
        SK.sendLog('info', 'youtube', `activation ${isBilingual ? 'kept-listening-for-bilingual' : 'skipped'} (${action})`, { action, isBilingual });
        if (!isBilingual) {
          stopYouTubeTranslation();
        } else if (action === 'switch-to-native' && typeof SK.showToast === 'function') {
          // 一次性 hint:讓使用者知道為什麼 bilingual 沒立刻啟動
          SK.showToast('info', SK.t('toast.ytSwitchedNativeTarget'), {
            autoHideMs: 7000,
          });
        }
        return;
      }
      if (action === 'switch') {
        // 清掉 YT 自翻譯軌可能已塞進來的舊 rawSegments，並重置全部視窗簿記
        // (v1.10.46: 原本只清 rawSegments / captionMap，漏 translatedWindows / displayCues 等
        //  → in-flight 舊軌完成仍標 translatedWindows，新軌已翻視窗被誤跳過）。
        // setOption 後新 track 的 /api/timedtext 會回新 caption,XHR listener wholesale 覆蓋。
        YT.rawSegments = [];
        YT.captionSourceId = null; // 新軌 XHR 進來時建立新身份（避免再次觸發 reset）
        _resetCaptionSourceBookkeeping('chooser switch');
      }
    }

    if (YT.rawSegments.length > 0) {
      // 已有快取（interceptor 在 activate 之前就攔截到了）→ 直接開始翻譯
      _debugUpdate(`已有 ${YT.rawSegments.length} 條字幕，開始翻譯`);
      await _restartFromCurrentPosition('activated');
      // hideCaptionStatus 由第一條中文字幕出現時觸發（replaceSegmentEl 內呼叫）
    } else {
      // 尚未攔截到字幕：CC 可能還沒開，或播放器尚未發出 XHR
      // → shinkansen-yt-captions 事件的 handler 會在字幕到來時接手翻譯

      // v1.9.9 早期判定 + 等待狀態延後:
      //   A) ytInitialPlayerResponse bridge poll(videoId 對 URL 比對防 stale):
      //      確認沒字幕 → 立即 silent / toast + 不顯示「等待字幕資料」+ cancel 1s/5s tick。
      //   B) bridge 確認「有字幕」/「給上(unknown)」→ 顯示等待狀態,跑原 1s + 5s tick。
      //
      // SPA 導航後 ytInitialPlayerResponse 可能 lag 於 URL — 不重 retry 會把舊影片資料
      // 當新影片的權威訊號用(例:中文無字幕影片 → 英文有字幕影片,bridge 還回舊的
      // captionTracks=null,新影片被誤判為「沒字幕 + 中文標題 silent」,完全不翻)。
      let noCaptionsConfirmed = false;
      let captionsConfirmedByBridge = false; // v1.10.46: bridge 確認「有字幕軌」——tick5 不得誤報「沒有字幕」
      let bridgeFinalDecision = false; // 任何 trust 的 bridge response(no-captions / has-captions)都算「不必再 retry」
      let tick1Handle = null;
      let tick5Handle = null;
      let bridgeAttempts = 0;
      const MAX_BRIDGE_ATTEMPTS = 4;
      const BRIDGE_RETRY_MS = 200;
      const activateVideoId = getVideoIdFromUrl();
      // 世代快照：tick1/tick5/65s timer 是 closure 區域變數，stop 拿不到——SPA 換片
      // stop → 500ms auto-restart 後 active 又是 true，舊 session 的 timer 光看 active
      // 擋不住，會拿舊 session 的 captionsConfirmedByBridge 對新影片誤判「沒有字幕」。
      // 靠 stop 的 captionSourceGen bump 讓舊 timer fire 時自我作廢
      const _sessionGen = SK.YT.captionSourceGen || 0;
      const _sessionAlive = () => SK.YT.active && (SK.YT.captionSourceGen || 0) === _sessionGen;

      const showWaitingStatus = () => {
        // 只有「已確認沒字幕」才該禁止 show;「有字幕」決定要 show 等待是預期行為
        if (noCaptionsConfirmed || !SK.YT.active) return;
        if (SK.YT.rawSegments.length > 0) return; // captions 已到達(skip/translate)
        showCaptionStatus(SK.t('yt.status.waitingCaption'));
      };

      // 查詢走 _queryPlayerResponse（與選軌同一個入口）。一次查詢的結果三選一：
      //   - bridge 在 BRIDGE_RETRY_MS 內沒回（沒有 bridge 的測試頁）→ 次數未滿就再等一個間隔重查
      //   - 有回但不可信（別支影片的資料 / player response 還讀不到）→ 一個間隔後重查
      //   - 可信 → 定案（有字幕：顯示等待狀態；沒字幕：收尾），不再重查
      // 重查上限 MAX_BRIDGE_ATTEMPTS 次，用完就當「未決」顯示等待狀態，交給 1s / 5s tick
      const queryAndDecide = async () => {
        if (bridgeFinalDecision || !_sessionAlive()) return;
        if (bridgeAttempts >= MAX_BRIDGE_ATTEMPTS) {
          showWaitingStatus(); // 給上 → 顯示等待狀態，讓 1s/5s tick 接手
          return;
        }
        bridgeAttempts++;
        // 一次查詢最多排一次重查（批次 8 C10）：重查鏈只能有一條，兩條並行會共用
        // bridgeAttempts、有效重查次數砍半。現在一次查詢只有一個結果、分支互斥，本來就只會
        // 排一次；旗標留著當保險，之後有人在這裡多加一條排程路徑時不會變回雙鏈
        let retryScheduled = false;
        const scheduleRetry = () => {
          if (retryScheduled) return;
          retryScheduled = true;
          setTimeout(queryAndDecide, BRIDGE_RETRY_MS);
        };
        const q = await _queryPlayerResponse(BRIDGE_RETRY_MS);
        if (!q.responded) {
          if (bridgeFinalDecision || !_sessionAlive()) return;
          if (bridgeAttempts >= MAX_BRIDGE_ATTEMPTS) {
            showWaitingStatus();
            return;
          }
          scheduleRetry();
          return;
        }
        if (bridgeFinalDecision || !SK.YT.active) return;
        const detail = q.detail;
        const currentVideoId = q.currentVideoId;
        // 影片對不上（或取不到影片 id）/ player response 讀不到 → 不可信，重查。
        // 啟動後網址又變過（currentVideoId !== activateVideoId）也放棄這次的結果
        const trusted = q.videoIdState === 'match'
          && currentVideoId === activateVideoId
          && q.available;
        if (!trusted) {
          scheduleRetry();
          return;
        }
        const tracks = detail.captionTracks;
        const hasCaptions = Array.isArray(tracks) && tracks.length > 0;
        bridgeFinalDecision = true; // 採信之後就不再重查
        if (hasCaptions) {
          captionsConfirmedByBridge = true; // v1.10.46: tick5 據此延長等待而非彈「沒有字幕」
          showWaitingStatus(); // 有字幕要等 → 顯示等待狀態
          return;
        }
        // 確認沒字幕（playerCaptionsTracklistRenderer 缺失或 captionTracks=[]）
        noCaptionsConfirmed = true;
        if (tick1Handle) clearTimeout(tick1Handle);
        if (tick5Handle) clearTimeout(tick5Handle);
        hideCaptionStatus(); // 防呆：萬一前一輪 attempt 已 fall back showStatus 過
        _maybeShowNoSubtitleToast();
        SK.sendLog('info', 'youtube', 'no-captions confirmed via ytInitialPlayerResponse', {
          videoId: currentVideoId, attempts: bridgeAttempts,
        });
      };
      // 1 秒後若仍無 XHR → 主動 toggle CC 讓播放器重新抓字幕
      // (noCaptionsConfirmed 在 no-captions branch 已 cancel 此 tick;走到 = 有字幕 / 未決,
      //  讓 forceSubtitleReload 觸發 XHR)
      tick1Handle = setTimeout(() => {
        if (_sessionAlive() && SK.YT.rawSegments.length === 0) {
          forceSubtitleReload();
        }
      }, 1000);

      // 5 秒後若仍無資料 → fallback 判定「沒字幕」並考慮 toast
      tick5Handle = setTimeout(() => {
        if (_sessionAlive() && SK.YT.rawSegments.length === 0) {
          // v1.10.46: bridge 已確認本影片有字幕軌（常見：preroll 廣告期播放器還沒發
          // timedtext XHR)→ 不彈「沒有字幕」誤報，維持等待狀態，交給有界 CC retry
          // 繼續催（rawSegments 一進來自動停；上限 60s，擋無限重試）。
          if (captionsConfirmedByBridge) {
            _scheduleMwebCcRetry();
            // retry 預算（60s）跑完的最後檢查：仍沒字幕才收尾，不讓「等待字幕資料…」掛死。
            // 廣告期間重試不扣次數，所以「過了 65 秒」不等於「額度用完」：廣告還在播、或
            // 額度還沒用完就繼續等（每 5 秒回頭看）；額度沒用完但也沒在廣告的等待累計
            // 超過 FINAL_CHECK_GRACE_MS 一樣收尾（重試鏈意外中斷時不讓狀態掛死）
            const FINAL_CHECK_POLL_MS = 5000;
            const FINAL_CHECK_GRACE_MS = 90000;
            let _nonAdWaitMs = 0;
            const finalCheck = () => {
              if (!_sessionAlive() || SK.YT.rawSegments.length > 0) return;
              const ad = _isAdPlaying();
              const budgetLeft = (SK.YT._mwebCcRetries || 0) < MWEB_CC_MAX_RETRIES;
              if (!ad) _nonAdWaitMs += FINAL_CHECK_POLL_MS;
              if (ad || (budgetLeft && _nonAdWaitMs <= FINAL_CHECK_GRACE_MS)) {
                tick5Handle = setTimeout(finalCheck, FINAL_CHECK_POLL_MS);
                return;
              }
              hideCaptionStatus();
              _maybeShowNoSubtitleToast();
            };
            tick5Handle = setTimeout(finalCheck, 65000);
            return;
          }
          if (SK.YT.captionMap.size > 0) {
            hideCaptionStatus();
          } else {
            hideCaptionStatus();
            _maybeShowNoSubtitleToast();
          }
        }
      }, 5000);

      // 必須在 tick1 / tick5 建立之後才查：bridge 的 CustomEvent 來回是同步的（回應在查詢送出
      // 的同一輪就到，結果緊接著處理），先查的話「確認沒字幕」分支執行時兩個 handle 可能還是
      // null，clearTimeout 等於沒做——沒字幕的影片會照樣點 CC 並每 3s 重試到 60s，片頭廣告期
      // 還會把廣告自己的字幕打開（實測 PtuWH7e-LHw）。
      queryAndDecide();
    }

    SK.sendLog('info', 'youtube', 'activated', {
      videoId: YT.videoId,
      rawSegments: YT.rawSegments.length,
      windowSizeS: config.windowSizeS,
      lookaheadS:  config.lookaheadS,
    });
  };

  // ─── SPA 導航重置 ──────────────────────────────────────────

  // 桌面 www fire 'yt-navigate-finish';mweb(m.youtube.com)不 fire 它,改 fire
  // 'state-navigateend'(probe 實證)。同一 handler 掛兩個事件名:各平台只會 fire
  // 自己那個,且 handler 開頭的同 videoId guard 讓萬一重複 fire 也是 no-op。
  async function _onYtSpaNavigate() {
    const YT = SK.YT;
    // v1.8.68: YouTube SPA 在 quality 切換 / ad break 結束 / player re-mount /
    // theatre-fullscreen 切換等情境會 fire 假性 yt-navigate-finish(同一影片頁、
    // videoId 沒變)。原本一律走 reset path → captionMap / displayCues / overlay
    // 全清 + force reload XHR(~10 秒)→ 使用者看到「中文字幕閃一下變回英文一陣子
    // 才回到中文」。同 videoId + 翻譯仍 active 時跳過 reset 即可,真正的影片切換
    // (newVideoId !== YT.videoId)、離開 watch 頁(newVideoId === null)仍走原路徑。
    // 守門只看「是不是同一支影片」，不看字幕翻譯是否還在跑：已停止的狀態下假性導航一樣不是
    // 換片。原本多掛一個 active 條件，停止後的假性導航會落到下面的重置 + 自動重啟——
    //   - 使用者手動關掉這支影片的字幕翻譯，被自動開回來
    //   - 原音就是目標語而被判定不翻、CC 被關掉的影片（skip-source-is-target），使用者自己
    //     按回 CC 後又整輪重跑、再被關一次
    //   - 沒在翻譯時攔到的字幕資料被清掉（播放器不會重發請求）
    // YT.videoId 在啟動與每次真的換頁時更新，停止時保留——所以停止後仍認得出同一支影片
    const _newVideoId = getVideoIdFromUrl();
    if (_newVideoId && _newVideoId === YT.videoId) {
      // v1.10.46: 假導航的觸發情境（player re-mount / quality 切換）正是 video element
      // 可能被重建的情境——舊 element 上的 timeupdate / seeked 監聽全斷，字幕推進停擺。
      // attachVideoListener 冪等（同 element early return），補一次成本近零。
      // 只在翻譯進行中補掛：停止狀態不該有監聽
      if (YT.active) attachVideoListener();
      SK.sendLog('info', 'youtube', 'SPA nav skipped (same videoId)', { videoId: _newVideoId, active: YT.active });
      return;
    }
    const wasActive = YT.active;  // v1.3.1: 記錄是否需要在新影片自動重啟
    if (YT.active) stopYouTubeTranslation(); // stopYouTubeTranslation 內已呼叫 hideCaptionStatus + _debugRemove
    hideCaptionStatus(); // v1.2.55: 確保 SPA 導航後殘留的提示也清掉
    _debugRemove(); // 確保即使非 active 狀態也清掉面板（內含 _debugMissedKeys.clear()）
    // 字幕來源、譯文與視窗簿記、設定快取歸零（見 YT_RESET_TABLE 的 spaNav 欄）——非 active
    // 時 XHR listener 也會寫入字幕來源欄位，所以不能只靠上面的 stop
    resetYtState('spaNav');
    _setAsrHidingMode(false);
    _removeOverlay();
    YT.videoId            = getVideoIdFromUrl();
    SK.sendLog('info', 'youtube', 'SPA navigation reset', { wasActive, newVideoId: YT.videoId });

    // v1.3.1: SPA 導航後自動重啟字幕翻譯
    // 條件：之前字幕翻譯已啟動（wasActive），或 ytSubtitle.autoTranslate 設定開啟
    // 若導航到非 watch 頁（例如首頁），略過。
    // 延遲 500ms 等 YouTube 播放器初始化並發出新字幕 XHR
    if (!SK.isYouTubePage?.()) return;
    // 字幕大小 observer 只在模組載入（與改設定）時啟動，找不到播放器重試 10 秒就放棄。
    // 先開首頁 / 搜尋頁再點進影片時，播放器是這時候才出現的——進 watch 頁再啟動一次
    // （已在跑就只是重套一次；設定是 100% 時不啟動）
    if (_ytCaptionScale !== 100) _startCaptionScaleObserver();
    try {
      const saved = await browser.storage.sync.get('ytSubtitle');
      const shouldRestart = wasActive || saved.ytSubtitle?.autoTranslate;
      if (shouldRestart) {
        SK.sendLog('info', 'youtube', 'SPA nav: will restart subtitle translation', {
          wasActive, autoTranslate: saved.ytSubtitle?.autoTranslate,
        });
        setTimeout(() => {
          // v1.8.16: 改傳 source: 'auto',若 active 走 no-op 而非 toggle stop。
          //   原本就有 !SK.YT.active 前置 guard,但兩條保險(前置 guard + source='auto')
          //   覆蓋 setTimeout 排隊期間 active 才被另一條 caller 拉起的 race。
          if (SK.isYouTubePage?.()) {
            SK.translateYouTubeSubtitles?.({ source: 'auto' }).catch(err => {
              SK.sendLog('warn', 'youtube', 'SPA nav auto-subtitle restart failed', { error: err.message });
            });
          }
        }, 500);
      }
    } catch (err) {
      SK.sendLog('warn', 'youtube', 'SPA nav autoTranslate check failed', { error: err.message });
    }
  }
  window.addEventListener('yt-navigate-finish', _onYtSpaNavigate);   // 桌面 www
  window.addEventListener('state-navigateend', _onYtSpaNavigate);    // 行動版 mweb

  // v2.0.85:字幕雙語對照與整頁「顯示模式」合併——bilingual 即時切換改監聽
  // displayMode(popup 顯示模式按鈕寫 sync.displayMode),不再有獨立 toggle。
  // v1.8.42:non-ASR 也支援 live 切換,_applyBilingualMode 內會分流處理
  //         (ASR 動 player class、non-ASR 重跑 segment;內部都有 active guard)。
  browser.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    if (changes.ytSubtitle) {
      const newVal = changes.ytSubtitle.newValue || {};
      // 批次 8 C12:全量更新 config 快取(與 getYtConfig 同一構造式)——播放中改
      // engine / asrMode / onTheFly / windowSizeS 即時生效(欄位多為讀時取值,
      // 全量合併風險低;in-flight 批次沿用舊值屬可接受)。bilingualMode 是
      // displayMode 導出值,不吃 ytSubtitle(殘留 key 忽略),沿用當前值。
      if (SK.YT.config) {
        SK.YT.config = { ...DEFAULT_YT_CONFIG, ...newVal, bilingualMode: SK.YT.config.bilingualMode === true };
      }
      // 字幕字級 scale:設定變更即時套用(overlay --sk-cue-size + iOS ::cue)
      if ('captionScale' in newVal) _applyYtCaptionScale(newVal.captionScale);
    }
    if (changes.displayMode) {
      const newBilingual = changes.displayMode.newValue === 'dual';
      if (SK.YT.config) SK.YT.config = { ...SK.YT.config, bilingualMode: newBilingual };
      if (SK.YT.active) {
        _applyBilingualMode(newBilingual);
        SK.sendLog('info', 'youtube', 'bilingualMode toggled live (displayMode)', { bilingual: newBilingual, isAsr: SK.YT.isAsr });
      }
    }
  });

  // 字幕字級 scale 初值:模組載入時讀一次
  browser.storage.sync.get('ytSubtitle').then((s) => {
    const sc = s?.ytSubtitle?.captionScale;
    if (sc != null) _applyYtCaptionScale(sc);
  }).catch(() => { /* 預設 100 */ });

  // ─── 整支字幕的批次派工（X / Drive 共用，2026-11-15 code review Y-3）─────
  // 兩邊原本各寫一份「切批 → N 個 worker 依序取批」迴圈，而且都沒有逐批狀態：批次失敗
  // 只寫 log，整輪結束後只要有任何一批成功就當成「已完成」，缺的批次到重新整理前補不
  // 回來。這裡把逐批狀態收成單一實作：
  //   state[i] = { status: 'pending' | 'inflight' | 'done' | 'failed', attempts, lastFailAt }
  // runTranscript 只負責派工與記狀態，不知道 engine / 訊息型別 / 譯文放哪——那些在
  // 呼叫端的 runBatch(idx) 內，回傳 true 表示該批譯文已落地、false 表示失敗可重試。
  // 失敗批次不在同一輪自動重打（背景端對暫時性錯誤已有重試；沒設 key 這類錯誤重打只
  // 是多打一次）：留在 'failed'，由呼叫端決定何時用 reviveFailedBatches 放回 'pending'。
  // pickNext 讓呼叫端決定下一批（X 依播放位置挑；預設取第一個 pending），回 -1 表示
  // 目前沒有要派的批次，該 worker 結束。
  function _createBatchState(n) {
    return Array.from({ length: n }, () => ({ status: 'pending', attempts: 0, lastFailAt: 0 }));
  }
  // 把符合條件的 failed 批次放回 pending。opts.maxAttempts：已嘗試達此次數的不再放回；
  // opts.backoffMs(attempts) → 距上次失敗至少要過多久；opts.resetAttempts：歸零重算
  // （使用者改了設定 / 明確重新觸發時用）。回傳放回的批數
  function _reviveFailedBatches(state, opts) {
    const o = opts || {};
    const now = Date.now();
    let revived = 0;
    for (const b of state || []) {
      if (b.status !== 'failed') continue;
      if (o.resetAttempts) b.attempts = 0;
      if (o.maxAttempts != null && b.attempts >= o.maxAttempts) continue;
      if (typeof o.backoffMs === 'function' && now - b.lastFailAt < o.backoffMs(b.attempts)) continue;
      b.status = 'pending';
      revived++;
    }
    return revived;
  }
  function _summarizeBatchState(state) {
    const out = { done: 0, failed: 0, pending: 0, inflight: 0 };
    for (const b of state || []) out[b.status] = (out[b.status] || 0) + 1;
    return out;
  }
  async function _runTranscript(opts) {
    const { state, runBatch } = opts;
    const maxConcurrent = Math.max(1, opts.maxConcurrent || 1);
    const shouldStop = typeof opts.shouldStop === 'function' ? opts.shouldStop : () => false;
    const pickNext = typeof opts.pickNext === 'function'
      ? opts.pickNext
      : () => state.findIndex(b => b.status === 'pending');
    const worker = async () => {
      while (true) {
        if (shouldStop()) return;
        const idx = pickNext();
        if (!(idx >= 0) || !state[idx] || state[idx].status !== 'pending') return;
        const b = state[idx];
        b.status = 'inflight';
        b.attempts++;
        let ok = false;
        try { ok = (await runBatch(idx)) === true; } catch (_) { ok = false; }
        if (ok) {
          b.status = 'done';
        } else {
          b.status = 'failed';
          b.lastFailAt = Date.now();
        }
      }
    };
    await Promise.all(Array.from({ length: maxConcurrent }, worker));
    return _summarizeBatchState(state);
  }

  // ─── 對外 export:給 content-drive.js(Drive ASR commit 3+)共用 ─────
  // parseJson3:json3 → raw segments [{text, normText, startMs, groupId}]
  // mergeAsr:啟發式合句(kle/Ile/Lle 三段)→ [{startMs, endMs, text, sourceSegs}]
  // Drive ASR 路徑跟 YouTube ASR 路徑共用同一份字幕格式與合句啟發式,
  // 只差注入路徑(player same-frame DOM vs cross-origin iframe 浮層)。
  SK.ASR = {
    parseJson3,
    mergeAsr: _heuristicMergeAsr,
    parseAsrResponse: _parseAsrResponse,
    // 2026-09-15：「編號|片段」傳輸格式（YT / Drive 共用；parseLlmOutput 對舊 JSON 回應仍 fallback）
    buildLlmInput: _buildAsrLlmInput,
    parseLlmOutput: _parseAsrLlmOutput,
    // v2.0.54: entry 驗證 + 顯示時間軸分割（YT / Drive 共用,取代 normalizeAsrEntry
    // 逐條驗證——LLM 的 e 不再採信,詳見 _resolveAsrEntryTimeline 註解)
    resolveEntryTimeline: _resolveAsrEntryTimeline,
    batchEndMs: _asrBatchEndMs,
    // v2.0.54: 超長合句 code 端保底拆分(YT overlay / Drive 浮層共用,詳見
    // _splitLongAsrCue 註解)
    splitLongCue: _splitLongAsrCue,
    // 2026-09-11 code review：YT overlay / Drive 浮層共用的 active cue 查表（含 ASR_CUE_LEAD_MS）
    // 與 ASR 片段行間接合（依語言決定是否補空白）
    findActiveCueIdx: _findActiveCueIdx,
    joinSegTexts,
    // 2026-10-19：X 影片字幕（content-x.js）共用「字幕已是目標語言就不翻」集合
    skipLangsByTarget: SKIP_LANGS_BY_TARGET,
    // 2026-11-15：Drive 字幕共用的語言解析與「已是目標語言」判斷
    resolveCaptionLang: _resolveCaptionLang,
    isCaptionAlreadyInTarget: _isCaptionAlreadyInTarget,
    // 2026-11-15：X / Drive 共用的整支字幕批次派工與逐批狀態（見 _runTranscript 註解）
    createBatchState: _createBatchState,
    reviveFailedBatches: _reviveFailedBatches,
    summarizeBatchState: _summarizeBatchState,
    runTranscript: _runTranscript,
  };

})(window.__SK);
