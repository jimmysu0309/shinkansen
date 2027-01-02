// content-toast.js — Shinkansen Toast 提示系統
// Shadow DOM 隔離的 Toast UI，提供翻譯進度、成功/失敗/還原提示。

(function(SK) {
  if (!SK || SK.disabled) return;  // v1.5.2: iframe gate（見 content-ns.js）
  // ─── Toast 提示 （Shadow DOM 隔離） ─────────────────────
  const toastHost = document.createElement('div');
  toastHost.id = 'shinkansen-toast-host';
  toastHost.style.cssText = 'all: initial; position: fixed; z-index: 2147483647;';
  const shadow = toastHost.attachShadow({ mode: 'closed' });
  // toast 樣式用 Constructable Stylesheet(adoptedStyleSheets)注入,不用 <style>。
  // Why:CSP 嚴格的站點(如 miniflux:style-src 'nonce-...' 無 unsafe-inline)在
  // Safari 會把 content script 注入的 <style> 擋掉 —— Safari 的 content script 不像
  // Chrome isolated world 免疫頁面 CSP。被擋後 toast 整段樣式失效、display:none 沒
  // 生效 → toast 裸露顯示範本字「翻譯中…」跑到左上角(實機 + iOS 模擬器已重現)。
  // 用 JS API 建的 CSSStyleSheet 不受 style-src 管,Chrome / Safari 都套得上;極舊
  // 引擎無 adoptedStyleSheets 時才 fallback 回 <style>(那些引擎本就沒這個 CSP 問題)。
  const TOAST_CSS = `
      :host, * { box-sizing: border-box; }
      .toast {
        position: fixed;
        /* 依內容自動調整寬度（短訊息不再佔 280px），夾在 [180px, 320px] 之間：
           長訊息 / detail / 更新提示在 max-content 撐到上限後改換行，短訊息（「已還原原文」
           等）縮到內容寬。只設 right/left 其一（pos-* class），故 shrink-to-fit 生效。 */
        width: max-content;
        min-width: 180px;
        max-width: min(320px, calc(100vw - 40px));
        padding: 14px 16px 12px 16px;
        background: #ffffff;
        color: #1d1d1f;
        border-radius: 12px;
        box-shadow: 0 8px 28px rgba(0,0,0,.18);
        font: 13px -apple-system, 'PingFang TC', 'Microsoft JhengHei', sans-serif;
        display: none;
        flex-direction: column;
        gap: 8px;
      }
      .toast.show { display: flex; }
      /* 四邊都加安全區位移：iPhone 橫向時左右有瀏海 / 動態島、下方有 home indicator，
         不加時通知會被圓角或指示條壓到。桌面瀏覽器 env() 回 0，位置不變 */
      .toast.pos-bottom-right { bottom: calc(24px + env(safe-area-inset-bottom, 0px)); right: calc(24px + env(safe-area-inset-right, 0px)); }
      .toast.pos-bottom-left  { bottom: calc(24px + env(safe-area-inset-bottom, 0px)); left: calc(24px + env(safe-area-inset-left, 0px)); }
      .toast.pos-top-right    { top: calc(24px + env(safe-area-inset-top, 0px)); right: calc(24px + env(safe-area-inset-right, 0px)); }
      .toast.pos-top-left     { top: calc(24px + env(safe-area-inset-top, 0px)); left: calc(24px + env(safe-area-inset-left, 0px)); }
      .row {
        display: flex;
        align-items: center;
        gap: 8px;
      }
      .msg {
        flex: 1;
        font-weight: 500;
        color: #1d1d1f;
      }
      .detail {
        font-size: 12px;
        color: #6e6e73;
        font-variant-numeric: tabular-nums;
        margin-top: -2px;
        white-space: pre-line;
        line-height: 1.4;
      }
      .detail[hidden] { display: none; }
      /* v1.6.1: 更新提示區塊（成功 toast 偶爾顯示一次，每日節流） */
      .update-notice {
        display: flex;
        gap: 8px;
        align-items: center;
        margin-top: 6px;
        padding: 6px 10px;
        background: #fff8e1;
        border: 1px solid #f5b800;
        border-radius: 6px;
        font-size: 12px;
        color: #2c2a1f;
      }
      .update-notice[hidden] { display: none; }
      /* v1.6.5: welcome notice — CWS 自動更新後翻譯成功 toast 順帶提示一次 */
      .welcome-notice {
        display: flex;
        gap: 8px;
        align-items: center;
        margin-top: 6px;
        padding: 6px 10px;
        background: #ecfdf3;
        border: 1px solid #b6efc9;
        border-radius: 6px;
        font-size: 12px;
        color: #1d3a26;
      }
      .welcome-notice[hidden] { display: none; }
      .welcome-notice strong { color: #117a3e; }
      .welcome-notice .wn-msg { flex: 1; }
      .welcome-notice .wn-dismiss {
        background: none;
        border: 0;
        color: #6e6e73;
        font-size: 11px;
        cursor: pointer;
        padding: 0 4px;
      }
      .welcome-notice .wn-dismiss:hover { color: #1d1d1f; }
      .update-notice .un-link {
        color: #0071e3;
        text-decoration: none;
        font-weight: 500;
      }
      .update-notice .un-link:hover { text-decoration: underline; }
      .update-notice .un-dismiss {
        margin-left: auto;
        background: none;
        border: 0;
        color: #6e6e73;
        font-size: 11px;
        cursor: pointer;
        padding: 0 4px;
      }
      .update-notice .un-dismiss:hover { color: #1d1d1f; }
      .timer {
        font-variant-numeric: tabular-nums;
        color: #86868b;
        font-size: 12px;
      }
      .close {
        position: relative;
        cursor: pointer;
        background: none; border: 0;
        font-size: 18px; line-height: 1;
        color: #86868b;
        padding: 0 2px;
      }
      .close:hover { color: #1d1d1f; }
      /* 可點範圍外擴（不改視覺大小）：「×」字形本身只有約 14×18px，滑鼠難瞄準、
         觸控更點不到。滑鼠外擴到約 26px，觸控外擴到 44px（最小觸控目標） */
      .close::after,
      .un-dismiss::after,
      .wn-dismiss::after { content: ''; position: absolute; inset: -4px -6px; }
      .un-dismiss, .wn-dismiss { position: relative; }
      @media (pointer: coarse) {
        .close::after,
        .un-dismiss::after,
        .wn-dismiss::after { inset: -13px -15px; }
      }
      .close:focus-visible,
      .un-dismiss:focus-visible,
      .wn-dismiss:focus-visible,
      .toast-action:focus-visible {
        outline: 2px solid rgba(0, 113, 227, .6);
        outline-offset: 2px;
        border-radius: 4px;
      }
      .bar {
        position: relative;
        height: 4px;
        width: 100%;
        background: #e8e8ed;
        border-radius: 2px;
        overflow: hidden;
      }
      .bar-fill {
        position: absolute;
        left: 0; top: 0; bottom: 0;
        width: 0%;
        background: #0071e3;
        border-radius: 2px;
        transition: width .3s ease;
      }
      .toast.indeterminate .bar-fill {
        width: 30%;
        animation: slide 1.4s ease-in-out infinite;
      }
      @keyframes slide {
        0%   { left: -30%; }
        100% { left: 100%; }
      }
      .toast.success .bar-fill { background: #34c759; width: 100%; }
      .toast.error   .bar-fill { background: #ff3b30; width: 100%; }
      .toast.mismatch .bar-fill {
        background: #ff9500;
        animation: blink-yellow .6s ease-in-out infinite;
      }
      @keyframes blink-yellow {
        0%, 100% { opacity: 1; }
        50%      { opacity: .4; }
      }
      /* v1.8.7 / v1.8.8: action button（節省模式翻完後「翻譯剩餘段落」按鈕用）
         配色對齊 toast 白底深字風格 + 既有進度條品牌藍 #0071e3 */
      .toast-action {
        display: inline-block;
        margin-top: 8px;
        background: #0071e3;
        color: #fff;
        border: none;
        border-radius: 6px;
        padding: 6px 12px;
        font-size: 13px;
        font-weight: 500;
        cursor: pointer;
        font-family: inherit;
        transition: background 0.15s ease;
      }
      .toast-action:hover { background: #0058b8; }
      .toast-action:active { background: #004a99; }
      .toast-action[hidden] { display: none; }
      /* 深色外觀：通知是浮在網頁上的系統層提示，跟著系統外觀（不是網頁的亮暗）。
         只換底色 / 文字 / 軌道色；進度條的藍 / 綠 / 紅 / 橘在深底上本來就夠亮，不動 */
      @media (prefers-color-scheme: dark) {
        .toast { background: #2c2c2e; color: #f5f5f7; box-shadow: 0 8px 28px rgba(0,0,0,.5), 0 0 0 1px rgba(255,255,255,.08); }
        .msg { color: #f5f5f7; }
        .detail { color: #aeaeb2; }
        .timer, .close { color: #98989d; }
        .close:hover { color: #f5f5f7; }
        .bar { background: #48484a; }
        .bar-fill { background: #0a84ff; }
        .toast.success .bar-fill { background: #30d158; }
        .toast.error .bar-fill { background: #ff453a; }
        .toast.mismatch .bar-fill { background: #ff9f0a; }
        .update-notice { background: #3a2f10; border-color: #7a5c00; color: #ffe9a8; }
        .update-notice .un-link { color: #6cb6ff; }
        .welcome-notice { background: #16301f; border-color: #2c6b45; color: #d6f5e1; }
        .welcome-notice strong { color: #4cd471; }
        .update-notice .un-dismiss, .welcome-notice .wn-dismiss { color: #aeaeb2; }
        .update-notice .un-dismiss:hover, .welcome-notice .wn-dismiss:hover { color: #f5f5f7; }
        .toast-action { background: #0a84ff; }
        .toast-action:hover { background: #339dff; }
        .toast-action:active { background: #0a70d8; }
      }
      /* 系統開啟「減少動態效果」時：不播來回滑動與閃爍，改成靜態的半滿 / 全滿色條 */
      @media (prefers-reduced-motion: reduce) {
        .bar-fill { transition: none; }
        .toast.indeterminate .bar-fill { animation: none; left: 0; width: 100%; opacity: .45; }
        .toast.mismatch .bar-fill { animation: none; }
      }
  `;
  shadow.innerHTML = `
    <div class="toast" id="toast" role="status" aria-live="polite">
      <div class="row">
        <span class="msg" id="msg">翻譯中…</span>
        <span class="timer" id="timer"></span>
        <button class="close" id="close" title="關閉">×</button>
      </div>
      <div class="detail" id="detail" hidden></div>
      <div class="update-notice" id="update-notice" hidden>
        <span>📦</span>
        <a class="un-link" id="un-link" href="#" target="_blank" rel="noopener"></a>
        <button class="un-dismiss" id="un-dismiss" type="button" title="今天不再提示">×</button>
      </div>
      <div class="welcome-notice" id="welcome-notice" hidden>
        <span>🎉</span>
        <span class="wn-msg" id="wn-msg"></span>
        <button class="wn-dismiss" id="wn-dismiss" type="button" title="今天不再提示">×</button>
      </div>
      <button class="toast-action" id="toast-action" type="button" hidden></button>
      <div class="bar"><div class="bar-fill" id="fill"></div></div>
    </div>
  `;
  // CSP-safe 樣式注入(見上方 TOAST_CSS 註解)
  try {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(TOAST_CSS);
    shadow.adoptedStyleSheets = [sheet];
  } catch (_e) {
    // 極舊引擎 fallback：塞回 <style>（這些引擎沒有 Safari 的 content-script CSP 問題）
    const styleEl = document.createElement('style');
    styleEl.textContent = TOAST_CSS;
    shadow.prepend(styleEl);
  }
  SK.mountPersistentHost(toastHost);   // 掛在 <html>，被頁面移除會自動掛回（content-ns.js）

  // Toast 透明度
  function applyToastOpacity(opacity) {
    toastHost.style.opacity = Math.max(0.1, Math.min(1, opacity ?? 0.7));
  }

  // Toast 位置
  const VALID_POSITIONS = ['bottom-right', 'bottom-left', 'top-right', 'top-left'];
  let currentToastPosition = 'bottom-right';
  function applyToastPosition(pos) {
    const toastInner = shadow.getElementById('toast');
    if (!toastInner) return;
    const p = VALID_POSITIONS.includes(pos) ? pos : 'bottom-right';
    currentToastPosition = p;
    toastInner.className = toastInner.className.replace(/\bpos-\S+/g, '').trim() + ' pos-' + p;
  }

  // Toast 自動關閉開關
  let toastAutoHide = true;
  // v1.6.8: Toast master switch — false 時 SK.showToast 入口直接 return
  let showProgressToast = true;
  // v2.3.0:「簡繁轉換完成不顯示通知」開關(options「翻譯進度通知」區)。
  // 只壓免費簡繁轉換的完成 toast,LLM 翻譯的通知不受影響;由 content.js
  // convertOnly 成功路徑查詢(SK.shouldHideZhConvertToast)。預設 true(不顯示)。
  let hideZhConvertToast = true;

  // 提示訊息語言跟著 STATE.targetLanguage；放在 content-youtube / content-x 之前載入，字幕路徑也讀得到
  SK.hydrateTargetLanguage();

  browser.storage.sync.get(['toastOpacity', 'toastPosition', 'toastAutoHide', 'showProgressToast', 'hideZhConvertToast']).then((s) => {
    applyToastOpacity(s.toastOpacity);
    applyToastPosition(s.toastPosition);
    if (typeof s.toastAutoHide === 'boolean') toastAutoHide = s.toastAutoHide;
    if (typeof s.showProgressToast === 'boolean') showProgressToast = s.showProgressToast;
    if (typeof s.hideZhConvertToast === 'boolean') hideZhConvertToast = s.hideZhConvertToast;
  }).catch(() => { /* 讀不到設定（擴充功能重新載入後的殘留頁面等）就維持預設值 */ });
  browser.storage.onChanged.addListener((changes, area) => {
    if (area === 'sync' && changes.toastOpacity) {
      applyToastOpacity(changes.toastOpacity.newValue);
    }
    if (area === 'sync' && changes.toastPosition) {
      applyToastPosition(changes.toastPosition.newValue);
    }
    if (area === 'sync' && changes.toastAutoHide) {
      toastAutoHide = changes.toastAutoHide.newValue ?? true;
    }
    if (area === 'sync' && changes.showProgressToast) {
      showProgressToast = changes.showProgressToast.newValue ?? true;
      // 切到 false 即時隱藏目前 toast（不等下一次 showToast 觸發）
      if (!showProgressToast && SK.hideToast) SK.hideToast();
    }
    if (area === 'sync' && changes.hideZhConvertToast) {
      hideZhConvertToast = changes.hideZhConvertToast.newValue ?? true;
    }
  });

  const toastEl = shadow.getElementById('toast');
  const toastMsgEl = shadow.getElementById('msg');
  const toastDetailEl = shadow.getElementById('detail');
  // v1.8.7: action button(opts.action = { label, onClick })
  const toastActionEl = shadow.getElementById('toast-action');
  let toastActionHandler = null;
  toastActionEl.addEventListener('click', (e) => {
    e.preventDefault();
    if (typeof toastActionHandler === 'function') {
      try { toastActionHandler(); } catch (err) { /* swallow */ }
    }
  });
  // v1.6.1: 更新提示元素 — showToast 用 opts.updateNotice 觸發；點擊「下載」連結
  // 與「×」都會送 UPDATE_NOTICE_DISMISSED 訊息標記今天已顯示，達成每日節流。
  const updateNoticeEl = shadow.getElementById('update-notice');
  const updateNoticeLink = shadow.getElementById('un-link');
  const updateNoticeDismiss = shadow.getElementById('un-dismiss');
  function dismissUpdateNotice() {
    updateNoticeEl.hidden = true;
    try { SK.safeSendMessage({ type: 'UPDATE_NOTICE_DISMISSED' }).catch(() => {}); }
    catch { /* runtime context invalidated when extension reload */ }
  }
  updateNoticeLink.addEventListener('click', dismissUpdateNotice);
  updateNoticeDismiss.addEventListener('click', (e) => { e.preventDefault(); dismissUpdateNotice(); });

  // v1.6.5: welcome notice element + 「×」標記今日已顯示（每日節流）
  const welcomeNoticeEl = shadow.getElementById('welcome-notice');
  const welcomeNoticeMsg = shadow.getElementById('wn-msg');
  const welcomeNoticeDismiss = shadow.getElementById('wn-dismiss');
  function dismissWelcomeNotice() {
    welcomeNoticeEl.hidden = true;
    try { SK.safeSendMessage({ type: 'WELCOME_NOTICE_TOAST_SHOWN' }).catch(() => {}); }
    catch { /* runtime context invalidated when extension reload */ }
  }
  welcomeNoticeDismiss.addEventListener('click', (e) => { e.preventDefault(); dismissWelcomeNotice(); });
  const toastTimerEl = shadow.getElementById('timer');
  const toastFillEl = shadow.getElementById('fill');
  const toastCloseBtn = shadow.getElementById('close');
  toastCloseBtn.addEventListener('click', () => SK.hideToast());
  let toastTickHandle = null;
  let toastStartTime = 0;
  let toastHideHandle = null;
  let toastOutsideHandler = null;

  function removeOutsideClickHandler() {
    if (toastOutsideHandler) {
      document.removeEventListener('mousedown', toastOutsideHandler, true);
      toastOutsideHandler = null;
    }
  }

  SK.formatElapsed = function formatElapsed(ms) {
    const s = Math.floor(ms / 1000);
    if (s < 60) return SK.t('toast.elapsedSec', { s });
    const m = Math.floor(s / 60);
    return SK.t('toast.elapsedMinSec', { m, s: s % 60 });
  };

  SK.formatTokens = function formatTokens(n) {
    return n.toLocaleString('en-US');
  };

  // 金額格式化走 lib/format-currency.js UMD 單一來源（manifest 在 content-toast.js 前載入），
  // 不在這裡重複定義 formatUSD / formatTWD，也不再硬編 31.6。
  const _F = window.__SKFormat;
  SK.formatUSD = _F.formatUSD;
  SK.formatTWD = _F.formatTWD;

  // v1.8.41：依 SK.currencyState 自動選擇 USD / TWD 顯示。
  // currencyState 由 content.js 從 storage 讀進來注入（預設 fallback 在這保險）。
  SK.formatMoney = function formatMoney(usd) {
    return _F.formatMoney(usd, SK.currencyState || { currency: 'TWD', rate: _F.FALLBACK_USD_TWD_RATE });
  };

  // 預設值——content.js init 時會用真實值覆蓋
  SK.currencyState = SK.currencyState || { currency: 'TWD', rate: _F.FALLBACK_USD_TWD_RATE };

  /**
   * kind: 'loading' | 'success' | 'error'
   * opts: { progress?, startTimer?, stopTimer?, autoHideMs?, detail?, mismatch? }
   */
  // v1.6.8: master switch 查詢函式，與 SK.shouldDisableInFrame 同 pattern
  // 暴露給呼叫端（例如未來 content.js fast-path 跳過 buildToastOptions）與 regression spec 用
  SK.shouldShowToast = function shouldShowToast() {
    return showProgressToast;
  };

  // v2.3.0:「簡繁轉換完成不顯示通知」查詢(content.js convertOnly 成功路徑用)
  SK.shouldHideZhConvertToast = function shouldHideZhConvertToast() {
    return hideZhConvertToast;
  };

  SK.showToast = function showToast(kind, msg, opts = {}) {
    // v1.6.8: master switch 關閉時完全不顯示（不渲染 DOM、不發訊息）
    if (!SK.shouldShowToast()) return;
    // tooltip 走 dict——模板在模組載入時建立（當時 uiLanguage 尚未就緒），改成每次顯示時刷新
    toastCloseBtn.title = SK.t('toast.close');
    updateNoticeDismiss.title = SK.t('toast.dismissToday');
    welcomeNoticeDismiss.title = SK.t('toast.dismissToday');
    // 「×」對螢幕閱讀器沒有意義，另給可讀名稱
    toastCloseBtn.setAttribute('aria-label', toastCloseBtn.title);
    updateNoticeDismiss.setAttribute('aria-label', updateNoticeDismiss.title);
    welcomeNoticeDismiss.setAttribute('aria-label', welcomeNoticeDismiss.title);
    if (toastHideHandle) {
      clearTimeout(toastHideHandle);
      toastHideHandle = null;
    }
    removeOutsideClickHandler();

    const classes = ['toast', 'show', kind, 'pos-' + currentToastPosition];
    if (kind === 'loading' && opts.progress == null) classes.push('indeterminate');
    if (opts.mismatch) classes.push('mismatch');
    toastEl.className = classes.join(' ');
    toastMsgEl.textContent = msg;

    if (opts.detail) {
      toastDetailEl.textContent = opts.detail;
      toastDetailEl.hidden = false;
    } else {
      toastDetailEl.textContent = '';
      toastDetailEl.hidden = true;
    }

    // v1.8.7: action button — opts.action = { label, onClick }
    if (opts.action && opts.action.label) {
      toastActionEl.textContent = opts.action.label;
      toastActionEl.hidden = false;
      toastActionHandler = opts.action.onClick;
    } else {
      toastActionEl.hidden = true;
      toastActionEl.textContent = '';
      toastActionHandler = null;
    }

    // v1.6.1: 更新提示——僅在 success toast 且呼叫端有判斷今日尚未顯示時傳入
    if (opts.updateNotice && opts.updateNotice.version && opts.updateNotice.releaseUrl) {
      updateNoticeLink.textContent = SK.t('toast.updateNoticeLink', { version: opts.updateNotice.version });
      updateNoticeLink.href = opts.updateNotice.releaseUrl;
      updateNoticeEl.hidden = false;
    } else {
      updateNoticeEl.hidden = true;
    }

    // v1.6.5: welcome notice（CWS 剛升級提示，每日節流由呼叫端判斷）
    if (opts.welcomeNotice && opts.welcomeNotice.version) {
      // AMO source review: 靜態 template，內嵌的 version 來自 manifest 自己的 version 欄位
      // （本 extension 寫進 storage 後再讀回），格式為 semver 字串（已被 manifest 驗證），無 user input。
      welcomeNoticeMsg.innerHTML = SK.t('toast.welcomeNotice.html', { version: opts.welcomeNotice.version });
      welcomeNoticeEl.hidden = false;
    } else {
      welcomeNoticeEl.hidden = true;
    }

    if (opts.progress != null) {
      toastFillEl.style.width = Math.round(opts.progress * 100) + '%';
    } else if (kind === 'success' || kind === 'error') {
      toastFillEl.style.width = '100%';
    } else {
      toastFillEl.style.width = '0%';
    }

    if (opts.startTimer) {
      toastStartTime = Date.now();
      clearInterval(toastTickHandle);
      toastTimerEl.textContent = SK.t('toast.elapsedSec', { s: 0 });
      toastTickHandle = setInterval(() => {
        toastTimerEl.textContent = SK.formatElapsed(Date.now() - toastStartTime);
      }, 500);
    }
    if (opts.stopTimer) {
      clearInterval(toastTickHandle);
      toastTickHandle = null;
      if (toastStartTime) {
        toastTimerEl.textContent = SK.formatElapsed(Date.now() - toastStartTime);
      }
    }

    if (opts.autoHideMs) {
      toastHideHandle = setTimeout(() => {
        toastHideHandle = null;
        SK.hideToast();
      }, opts.autoHideMs);
    }

    avoidFloatingIcon();

    // v1.8.7: 有 action button 時不 auto-hide，讓使用者有時間決定點按或關閉
    if (kind === 'success' && !opts.autoHideMs && !opts.action) {
      if (toastAutoHide) {
        toastHideHandle = setTimeout(() => {
          toastHideHandle = null;
          SK.hideToast();
        }, 5000);
      }
      setTimeout(() => {
        if (!toastEl.className.includes('show')) return;
        // 防 same-macrotask 連續 showToast(success) leak listener:兩次同步 showToast 各自 schedule
        // 一個 setTimeout(0),先跑的會把 handler1 寫進 toastOutsideHandler 並 addEventListener;
        // 後跑的若直接覆寫,handler1 會留在 document 上直到下次 hideToast 才 remove handler2,
        // handler1 永久 leak。在 add 前先 remove 舊 handler 確保 1:1 對應。
        removeOutsideClickHandler();
        toastOutsideHandler = (ev) => {
          const path = ev.composedPath ? ev.composedPath() : [];
          if (path.includes(toastHost)) return;
          SK.hideToast();
        };
        document.addEventListener('mousedown', toastOutsideHandler, true);
      }, 0);
    }
  };

  // 避開懸浮按鈕：兩者預設都在右下角，通知的角會被按鈕壓住（按鈕 z 軸在上）。
  // 通知與按鈕重疊時，把通知往畫面內側平移到按鈕旁邊（留 8px），垂直位置不動。
  // 只處理「顯示當下」的重疊：顯示期間使用者把按鈕拖過來不追（下一次顯示會重算）。
  // 按鈕停用 / 尚未載入（content-floating-icon.js 較晚載入，但 showToast 都在使用者動作後才被呼叫）
  // 時 getRect 回 null，不位移。
  function avoidFloatingIcon() {
    toastEl.style.marginLeft = '';
    toastEl.style.marginRight = '';
    const fab = SK._floating && SK._floating.getRect ? SK._floating.getRect() : null;
    if (!fab) return;
    const r = toastEl.getBoundingClientRect();
    if (r.width === 0) return;
    const overlap = !(fab.right <= r.left || fab.left >= r.right || fab.bottom <= r.top || fab.top >= r.bottom);
    if (!overlap) return;
    const GAP = 8;
    if (currentToastPosition.endsWith('right')) {
      const shift = r.right - fab.left + GAP;
      // 視窗太窄、平移後會超出左緣就不移（寧可被壓一角也不要整個被推出畫面）
      if (r.left - shift >= GAP) toastEl.style.marginRight = shift + 'px';
    } else {
      const shift = fab.right - r.left + GAP;
      if (r.right + shift <= window.innerWidth - GAP) toastEl.style.marginLeft = shift + 'px';
    }
  }

  // regression 用（isolated world）：toast 為 closed shadow，外部量不到寬度；
  // 暴露 toast 元素的 bounding rect 供「依內容自動調整寬度」斷言（與 SK.shouldShowToast 同性質測試 seam）。
  SK._getToastRect = function _getToastRect() {
    const r = toastEl.getBoundingClientRect();
    return { width: r.width, height: r.height, left: r.left, right: r.right, top: r.top, bottom: r.bottom };
  };

  SK.hideToast = function hideToast() {
    toastEl.className = 'toast pos-' + currentToastPosition;
    toastEl.style.marginLeft = '';
    toastEl.style.marginRight = '';
    toastDetailEl.hidden = true;
    // v1.8.7: 清 action button
    toastActionEl.hidden = true;
    toastActionEl.textContent = '';
    toastActionHandler = null;
    clearInterval(toastTickHandle);
    toastTickHandle = null;
    if (toastHideHandle) {
      clearTimeout(toastHideHandle);
      toastHideHandle = null;
    }
    removeOutsideClickHandler();
  };

})(window.__SK);
