// content-spa.js — Shinkansen SPA 導航支援 + Content Guard
// 負責：SPA 導航偵測（URL 輪詢 + popstate / hashchange）、
// MutationObserver 動態段落偵測、Content Guard 週期性修復。

(function(SK) {
  if (!SK || SK.disabled) return;  // v1.5.2: iframe gate（見 content-ns.js）

  const STATE = SK.STATE;

  let spaLastUrl = location.href;
  let spaObserver = null;
  let spaObserverDebounceTimer = null;
  // maxWait timer:即使 mutation 連續來 idle timer 一直 reset,從第一次 arm 起算
  // 最多 SK.SPA_OBSERVER_MAX_WAIT_MS 強制 fire。避免使用者連續滑 virtualized
  // timeline(Twitter / Reddit / Threads)時譯文永遠出不來。
  let spaObserverMaxWaitTimer = null;
  let spaObserverRescanCount = 0;
  let contentGuardInterval = null;
  const GUARD_SWEEP_INTERVAL_MS = 1000;

  // v1.10.65: 外部暫停旗標——JRead 閱讀模式啟動時透過 'jread-reader-mode' CustomEvent
  // 叫 Shinkansen 暫停 content guard。為什麼需要:JRead 進閱讀模式會把被翻譯的
  // articleEl 重排成閱讀卡片,guard 每秒 sweep 會把它誤判成「譯文被 SPA 覆蓋」而重建
  // 子節點 → 使用者畫面每秒閃一下(只在 translate-first 後進閱讀模式才發生)。閱讀卡片
  // 就是 articleEl 本身、在 guard 管轄區內,JRead 端無法閃避,故由 guard 端在閱讀模式
  // 期間讓位。runContentGuard / onSpaObserverMutations 入口都 check 此旗標。
  // 退出閱讀模式時 JRead 送 active:false 恢復。SK.setContentGuardPaused 是唯一寫入點。
  // v2.0.57: 讓位範圍收斂——只停會重建子樹的 innerHTML / dual 軌與 mutation reconcile,
  // nv 軌(純 nodeValue 重套,不動結構不閃)在暫停期間保留 sweep(reapplyOnly);
  // 恢復時 setContentGuardPaused(false) 立即跑一次全量 nv reconcile 補課。
  // Why:閱讀模式期間 NYT React 對 figure 間歇 re-render 把圖說 text node 打回英文,
  // 整段早退讓 guard 全盲、退出後也接不回(2026-07-16 JRead 端 cage probe 診斷)。
  let contentGuardExternallyPaused = false;

  // v1.8.14: Guard sweep 改用 IntersectionObserver 維護「viewport 附近」的子集,
  // sweep 只走子集而非整份 STATE.translatedHTML。長文(Wikipedia 千段)從每秒
  // 1000 次字串相等比對 + 部分 rect 算降到通常 < 30 個 entry 的子集。
  // （只有 innerHTML 軌的 sweep 讀這個子集，見 initGuardIntersectionObserver 註解）
  let guardIntersectionObserver = null;
  let guardVisibleSet = null; // Set<Element>,IO callback 維護


  // ─── 重置翻譯狀態 ────────────────────────────────────

  function resetForSpaNavigation() {
    if (STATE.translating && STATE.abortController) {
      STATE.abortController.abort();
      STATE.translating = false;
      STATE.abortController = null;
    }
    // 頁面交回原文走 content.js resetPageState（與還原、取消翻譯共用的單一實作）：結束編輯模式
    //（必須在 marker 剝除之前——靠 marker 找回要清 contenteditable 的元素）、停 rescan 計時與
    // 進行中批次（舊頁 rescan 的晚到回應不得注入新頁）、停 SPA observer、三軌注入痕跡還原、
    // 清簿記 Map、還原 <html lang>、掃無主 marker、清紅點。
    // 為什麼換頁要先還原：站點常保留部分舊節點（header / nav / 共用區塊），這些節點仍掛 marker
    // 並顯示譯文；簿記清掉後它們成了還原不了的孤兒譯文，接著 sticky 續翻時偵測層看到的是譯文
    // 而全數跳過 → 空翻 → 狀態永遠回不來。先還原成原文，續翻才看得到原文（已翻過的走快取）。
    // 脫離 DOM 的節點也照樣還原：framework 可能 detach 後 reattach 同一個節點。
    // 換頁保留延續翻譯與翻譯設定（keepSticky / keepContext）：續翻要沿用同一組
    const _spaStripped = STATE.originalHTML.size;
    SK.resetPageState({ keepSticky: true, keepContext: true });
    STATE._glossaryPromise = null;
    SK.hideToast();
    SK.sendLog('info', 'spa', 'SPA navigation detected, state reset', { url: location.href, stickyTranslate: STATE.stickyTranslate, strippedConnected: _spaStripped });
  }

  // ─── 自動翻譯網站名單比對 ────────────────────────────

  SK.isDomainWhitelisted = async function isDomainWhitelisted() {
    try {
      const { domainRules } = await browser.storage.sync.get('domainRules');
      if (!domainRules?.whitelist?.length) return false;
      // 比對規則(含使用者貼整段網址時的正規化)統一走 lib/domain-utils.js 單一來源,
      // 讓 `https://stratechery.com/`、`stratechery.com/`、`stratechery.com` 三者等價。
      return window.__SKDomain.matchDomain(SK.getFrameHostname(), domainRules.whitelist);
    } catch (err) {
      SK.sendLog('warn', 'system', 'isDomainWhitelisted: failed to read storage', { error: err.message });
      return false;
    }
  };

  // ─── SPA 導航處理 ────────────────────────────────────

  // v2.0.66：純 hash 變動的「內容換掉了」判別門檻——settle 後原已翻譯元素
  // detach 比例 ≥ 此值視為視圖真的換掉（hash-router 導航），< 此值視為
  // in-page 錨點（內容沒換）。取 0.2：hash-router 換視圖 detach 的是主內容區
  // 的大宗翻譯單位，遠超 2 成；錨點場景則是 0。
  const SPA_HASH_NAV_DETACH_RATIO = 0.2;

  async function handleSpaNavigation() {
    const newUrl = location.href;
    if (newUrl === spaLastUrl) return;
    const prevUrl = spaLastUrl;
    spaLastUrl = newUrl;
    // v2.0.66：純 hash 變動（pathname + search 都沒變）需要二段判別——不能一律
    // 當導航，也不能一律跳過：
    //   - in-page anchor / TOC 跳轉 / 站方 selection-share 錨點（archive 類雙擊
    //     選字把選取範圍寫進 '#selection-…'；站方從 main world 呼叫 history API，
    //     isolated world 的 history patch 攔不到，由 hashchange / URL 輪詢撿到）：
    //     內容沒換，reset 會整頁還原譯文——編輯模式下段落是 contenteditable 被
    //     偵測層排除 → sticky 重翻抓到 0 段 → 整頁卡原文、無法編輯（2026-07-27
    //     archive 鏡像實測：雙擊選字 → 連續 6 次 state reset → translated=0）
    //   - hash-routing SPA（Gmail `#inbox` → `#inbox/<id>`）：視圖整個換掉，必須
    //     照舊 reset ＋ sticky 續翻（v1.0.23 既有行為，spa-sticky-translate /
    //     spa-url-polling jest 鎖定）
    // 判別器用「行為」不用 URL 形狀（§8）：等 SPA_NAV_SETTLE_MS 後看原本已翻譯的
    // 元素還剩多少 connected——幾乎全數健在（detach 比例 < 門檻）= 內容沒換 =
    // 錨點，跳過 reset；相當比例 detach = 視圖真的換掉 = 導航，落回 reset 流程。
    // 頁面沒有任何翻譯痕跡時不等待、直接當導航（自動翻譯白名單的 hash-router
    // 首翻不受影響）。search 有變仍一律視為導航（YouTube /watch?v=… 換片走 query）。
    try {
      const a = new URL(prevUrl);
      const b = new URL(newUrl);
      if (a.pathname === b.pathname && a.search === b.search) {
        const tracked = Array.from(document.querySelectorAll(
          '[data-shinkansen-translated], [data-shinkansen-dual-source]'));
        if (tracked.length > 0) {
          await new Promise(r => setTimeout(r, SK.SPA_NAV_SETTLE_MS));
          if (spaLastUrl !== newUrl) return; // 期間又有新導航，交給較新的那輪處理
          const detached = tracked.filter(el => !el.isConnected).length;
          if (detached / tracked.length < SPA_HASH_NAV_DETACH_RATIO) {
            SK.sendLog('info', 'spa', 'hash-only URL change with content intact, skipping SPA reset',
              { newUrl, oldUrl: prevUrl, tracked: tracked.length, detached });
            return;
          }
          SK.sendLog('info', 'spa', 'hash-only URL change with content swapped, treating as navigation',
            { newUrl, oldUrl: prevUrl, tracked: tracked.length, detached });
        }
      }
    } catch (_) { /* URL 解析失敗（理論上不會）→ 照舊當導航處理 */ }
    const wasSticky = STATE.stickyTranslate;
    const prevSlot = STATE.stickySlot;  // v1.4.12: 記錄續翻用的 preset slot
    resetForSpaNavigation();

    await new Promise(r => setTimeout(r, SK.SPA_NAV_SETTLE_MS));
    // 2026-09-11 code review §3.3-1：settle 期間又有新導航（站點 canonical URL 改寫、
    // 連點兩篇文章）→ 本輪已 stale，交給較新的那輪續翻；否則本輪的 handleTranslatePreset
    // 會先啟動翻譯，較新那輪進來看到 STATE.translating 把它 abort，兩輪互相取消
    // → 最終沒翻。hash 路徑上方已有同款 guard，一般路徑補齊。
    if (spaLastUrl !== newUrl) {
      SK.sendLog('info', 'spa', 'SPA nav: superseded by newer navigation during settle, skipping', { staleUrl: newUrl, currentUrl: spaLastUrl });
      return;
    }

    if (wasSticky) {
      // v1.4.12: 上次若由 preset 快速鍵觸發就按同 slot 續翻，保留 engine+model；
      // 舊路徑（例如 autoTranslate 白名單）stickySlot 為 null，fallback 舊行為
      if (prevSlot != null && typeof SK.handleTranslatePreset === 'function') {
        SK.sendLog('info', 'spa', 'SPA nav: sticky translate active, re-triggering preset', { url: location.href, slot: prevSlot });
        SK.handleTranslatePreset(prevSlot);
      } else {
        // stickySlot=null 路徑(Opt+G 走 Google MT、autoTranslate 舊路徑)依 translationContext replay
        // 對應 provider,不再硬走 Gemini。translationContext 在 resetForSpaNavigation 故意不清。
        SK.sendLog('info', 'spa', 'SPA nav: sticky translate active, replay by provider (no preset slot)', { url: location.href, provider: STATE.translationContext?.provider || null });
        if (typeof SK.replayTranslateByProvider === 'function') {
          SK.replayTranslateByProvider();
        } else {
          SK.translatePage();
        }
      }
      return;
    }

    try {
      const { autoTranslate = false, autoTranslateSlot, autoConvertZh = true } = await browser.storage.sync.get(['autoTranslate', 'autoTranslateSlot', 'autoConvertZh']);
      if (autoTranslate && await SK.isDomainWhitelisted()) {
        // v1.6.13: 走指定 preset slot,讓 SPA 導航的白名單觸發跟使用者期待的快速鍵一致。
        const n = Number(autoTranslateSlot);
        const slot = [1, 2, 3].includes(n) ? n : 2;
        SK.sendLog('info', 'spa', 'SPA nav: domain in auto-translate list, translating', { url: location.href, slot });
        if (typeof SK.handleTranslatePreset === 'function') {
          SK.handleTranslatePreset(slot);
        } else {
          SK.translatePage();
        }
        return;
      }
      // 簡繁自動互轉:SPA 導航後對新頁重跑本地轉換檢查(與初載路徑同語意;
      // 不適用頁在 convertOnly 內靜默結束)
      if (autoConvertZh) {
        SK.sendLog('info', 'spa', 'SPA nav: autoConvertZh on, trying local zh-convert', { url: location.href });
        // 同首載路徑走 retry helper:SPA nav 後新頁內容也可能晚 render(helper
        // 為單例,nav 重入會自動拆上一頁殘留 watcher)
        SK.autoConvertZhWithRetry();
        return;
      }
    } catch (err) {
      SK.sendLog('warn', 'spa', 'SPA nav: auto-translate list check failed', { error: err.message });
    }
  }

  // ─── History API：不 monkey-patch ─────────────────────
  // 2026-09-12 批次 6（code review §5.3）移除原 history.pushState / replaceState 攔截：
  // content script 跑在 isolated world，改寫的是 isolated world 自己的 history 方法，
  // 頁面主世界（React Router / Next.js …）呼叫的 pushState 完全走不到這層——
  // 真正偵測到 SPA 導航的一直是下方 URL 輪詢（500ms）+ popstate / hashchange；
  // 且原 replaceState 分支先把 spaLastUrl 設成新 URL 再呼叫 handleSpaNavigation，
  // 該函式開頭 `newUrl === spaLastUrl` 必早退，等於從未生效。
  window.addEventListener('popstate', () => handleSpaNavigation());
  window.addEventListener('hashchange', () => handleSpaNavigation());

  // ─── URL 輪詢（SPA 導航 safety net） ─────────────────

  const SPA_URL_POLL_MS = 500;
  let spaUrlPollTimer = setInterval(() => {
    // v1.10.39(code review 2026-06-09 M1):本 interval 是模組唯一沒被 stopSpaObserver
    // 收斂的週期工作。orphan content script(extension reload / 更新後舊腳本還活著)時
    // context 失效,輪詢仍每 500ms 跑(handleSpaNavigation 內 storage / sendMessage 雖被
    // try/catch 接住,但 timer 本身空轉耗電)。偵測到 context 失效就自我清除。
    // 偵測法鏡像 content-ns.js safeSendMessage 的 orphan 判斷(chrome.runtime.id 失效變 undefined)。
    if (!globalThis.chrome?.runtime?.id) {
      clearInterval(spaUrlPollTimer);
      spaUrlPollTimer = null;
      return;
    }
    // v1.6.10: 分頁隱藏時跳過 URL 輪詢——背景分頁不會由使用者觸發導航,
    // popstate / hashchange 兩條 listener 仍活躍。輪詢是 SPA pushState 導航的
    // 主要偵測手段(主世界 pushState 不經 content script),在隱藏分頁完全無作用,
    // 純消耗 CPU。從 visible 切回時的 catch-up 由下方 visibilitychange listener 補一次。
    if (document.hidden) return;
    if (location.href !== spaLastUrl) {
      if (STATE.translated && !STATE.stickyTranslate && document.querySelector('[data-shinkansen-translated]')) {
        SK.sendLog('info', 'spa', 'URL changed while translated content present — scroll-based update, skipping reset', { newUrl: location.href, oldUrl: spaLastUrl });
        spaLastUrl = location.href;
        return;
      }
      handleSpaNavigation();
    }
  }, SPA_URL_POLL_MS);

  // v1.6.10: 分頁從隱藏切回可見時補一次 URL 同步——萬一 hidden 期間頁面
  // 透過 pushState 換了 URL(hidden 期間輪詢是跳過的),
  // 切回前景時這次 catch-up 會抓到 URL 變化並走 handleSpaNavigation。
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden && location.href !== spaLastUrl) {
      handleSpaNavigation();
    }
  });

  // ─── MutationObserver（動態段落偵測） ─────────────────

  // v1.2.1: 記錄在此 SPA session 內已翻譯過的文字,避免 widget 週期性重設 DOM 造成無限循環。
  // 改成 Map<text, lastSeenMs> + TTL,從「永久鎖」變「冷卻鎖」:
  //   - TTL 內(1.5 秒)的同段原文視為已 seen → SPA rescan skip(防 widget 高頻 burst,
  //     例如某些 SPA 每秒重設 DOM)
  //   - 超過 TTL 再次出現 → 允許重 inject(典型場景:YouTube hover description 觸發
  //     yt-attributed-string re-render 把譯文抹回原文,使用者下次 hover 應該重看到中文)
  // SPA rescan 走 cache lookup 路徑,同段原文翻過一次後 cache 永遠 hit,後續 inject 0 API
  // 成本,即使 TTL 過期重 inject 也不會爆 cost。
  // v1.9.8: 1500 → 30000(30 秒)。原 1.5s 是給 YouTube hover description 短時間
  // 重 render 場景設,但 X / Reddit / Threads / Mastodon 等虛擬化 timeline scroll
  // 上下間隔常常 > 1.5s,過期後同段 fragment 推文(by-text reuse 不收 fragment)被
  // 當「新 unit」反覆進 translateUnitsByProvider → 偶有 cache miss(virtualization
  // mount/unmount 後序列化結果微差)→ 真打 API + success toast 干擾。
  // YouTube hover 場景 30s 內 byText cache 已存,inject 路徑直接 reuse 不依賴 seen-text,
  // 行為不變。中期方案是讓 fragment unit 也走 by-text reuse(SPEC-PRIVATE 記)。
  const SPA_OBSERVER_SEEN_TEXTS_TTL_MS = 30_000;
  const spaObserverSeenTexts = new Map();
  function isSeenTextRecent(text) {
    const ts = spaObserverSeenTexts.get(text);
    if (ts == null) return false;
    if (Date.now() - ts > SPA_OBSERVER_SEEN_TEXTS_TTL_MS) {
      spaObserverSeenTexts.delete(text); // 過期 entry 順手 GC,Map 不會無止盡長
      return false;
    }
    return true;
  }
  // review B8:過期 entry 原本只在「同 text 再被 isSeenTextRecent 查到」時才 GC,
  // X / Reddit 無限捲動長 session 累積數千條全文 key(多數不會再被查到)永不釋放。
  // rescan 時順掃一輪整批清過期 entry(Map 迭代中 delete 是安全操作)。
  function sweepExpiredSeenTexts(now) {
    for (const [text, ts] of spaObserverSeenTexts) {
      if (now - ts > SPA_OBSERVER_SEEN_TEXTS_TTL_MS) spaObserverSeenTexts.delete(text);
    }
  }
  // 給 spec 用
  SK._spaObserverSeenTexts = spaObserverSeenTexts;
  SK._isSeenTextRecent = isSeenTextRecent;
  SK._SPA_OBSERVER_SEEN_TEXTS_TTL_MS = SPA_OBSERVER_SEEN_TEXTS_TTL_MS;
  SK._sweepExpiredSeenTexts = sweepExpiredSeenTexts;

  // Debug Bridge 用:暴露 SPA observer 內部狀態以判斷 rescan 是否 fire / 為何 silent
  SK._spaDebug = function _spaDebug() {
    return {
      observerActive: !!spaObserver,
      debounceArmed: !!spaObserverDebounceTimer,
      maxWaitArmed: !!spaObserverMaxWaitTimer,
      rescanCount: spaObserverRescanCount,
      seenTextsSize: spaObserverSeenTexts.size,
      contentGuardActive: !!contentGuardInterval,
      contentGuardExternallyPaused: contentGuardExternallyPaused, // v1.10.65: JRead 閱讀模式期間 true
      guardVisibleSetSize: guardVisibleSet ? guardVisibleSet.size : null,
      stateTranslated: STATE.translated,
      stateTranslating: STATE.translating,
      stickyTranslate: STATE.stickyTranslate,
      partialModeActive: STATE.partialModeActive,
      mutationBatchesSeen: _dbgMutationBatchesSeen,
      hasNewContentTrueCount: _dbgHasNewContentTrueCount,
      debounceArmedCount: _dbgDebounceArmedCount,
      earlyReturnNotTranslated: _dbgEarlyReturnNotTranslated,
    };
  };

  // v1.10.65: 外部（JRead 閱讀模式）暫停 / 恢復 content guard 的唯一寫入點。
  // paused=true:runContentGuard / onSpaObserverMutations 入口讓位（早退），停止把
  // JRead 重排的 articleEl 誤判成「譯文被覆蓋」而每秒重建 → 消除畫面每秒閃動。
  // 不停 interval / 不 stopSpaObserver（恢復後無需重建、立即接續）。idempotent。
  SK.setContentGuardPaused = function setContentGuardPaused(paused) {
    const wasPaused = contentGuardExternallyPaused;
    contentGuardExternallyPaused = !!paused;
    SK.sendLog('info', 'spa', 'content guard ' + (contentGuardExternallyPaused ? 'paused' : 'resumed') + ' (JRead reader mode)');
    // v2.0.57(洞 2): unpause 補課——盲窗/暫停期間發生的 nv-mutate 回退,恢復當下
    // 立即跑一次全量 reconcile(ignoreViewport=true,不等 viewport / 下一次 1s sweep)。
    // 洞 1 的暫停期 nv sweep(reapplyOnly)已涵蓋大多數,這條是雙保險,同時接住
    // reapplyOnly 刻意跳過的「內容已變」entry(此處走完整版,可 unmark+rescan)。
    // 編輯模式 contenteditable 豁免在 runContentGuardNvMutate 迴圈內,不會被打破。
    // 不看 translatedMode：雙語頁也可能有原地注入的段落（簡繁轉換段一律原地取代，issue #76）；
    // 沒有 nv-mutate 紀錄時 runContentGuardNvMutate 自己會直接結束
    if (wasPaused && !contentGuardExternallyPaused && STATE.translated) {
      try { runContentGuardNvMutate(true); } catch (_) {}
    }
  };

  // mousedown capture: framework 的 click handler 跑之前先把 nodeValue mutate
  // 的 text node 還原為英文原文。React reconciliation 用 fiber 跟 DOM diff 決定要
  // 更新什麼；nodeValue mutate 把 DOM text 改成中文,fiber 仍記「截斷英文」→
  // reconcile 算出錯誤的 diff → 展開後中間段落消失。在 mousedown(早於 click)
  // 還原,React 看到正確 DOM,reconcile 結果正確。還原後 SPA rescan 會重新翻譯。
  //
  // 只在「這次點擊會啟動頁面的點擊行為」時還原：目標在連結 / 按鈕 / 互動 role 內，
  // 或 computed cursor 為 pointer（頁面把它做成可點擊的結構訊號，X 推文整塊卡片即是）。
  // 文字游標區（一般內文段落）的點擊與拖曳是閱讀 / 選取文字，不會觸發 framework
  // re-render；在這裡還原會讓譯文一點就變回原文、拖曳選取的起點就把字換掉，
  // 根本選不到譯文（Medium 等 React 站內文全段走 nodeValue mutate 注入的實例）。
  const _CLICKABLE_SELECTOR = 'a[href], button, summary, label, [role="button"], [role="link"], '
    + '[role="tab"], [role="menuitem"], [role="option"], [onclick]';
  function isClickActivationTarget(target) {
    if (target.closest(_CLICKABLE_SELECTOR)) return true;
    const cs = SK.getCS(target);
    return !!(cs && cs.cursor === 'pointer');
  }
  SK._isClickActivationTarget = isClickActivationTarget;  // 測試 seam

  let _preClickListenerAdded = false;
  function addPreClickRestore() {
    if (_preClickListenerAdded) return;
    if (typeof window === 'undefined') return;
    _preClickListenerAdded = true;
    window.addEventListener('mousedown', (e) => {
      // 只有主鍵（左鍵 / 觸控點按）會啟動頁面的點擊行為。右鍵開選單、中鍵開新分頁都不會讓
      // framework 重新 render 這段內容，還原只會讓譯文閃回原文再重翻一次
      if (e.button !== 0) return;
      if (!STATE.nodeValueMutateBackup || STATE.nodeValueMutateBackup.size === 0) return;
      const target = e.target;
      if (!target || target.nodeType !== Node.ELEMENT_NODE) return;
      const nvEl = target.closest?.('[data-shinkansen-nodevalue-mutated]');
      if (!nvEl) return;
      // 編輯模式豁免(對齊三條 sweep 軌):編輯中的點擊是「放游標準備編輯」,
      // 不是觸發 framework click handler(contenteditable 內連結/按鈕不作用,
      // React diff 錯亂的前提不存在)。沒這條的話點一下譯文段就被還原成原文
      // + unmark,編輯模式下 rescan 又排除 contenteditable → 永遠卡原文
      if (nvEl.getAttribute('contenteditable') === 'true') return;
      // 非可點擊目標（文字游標區）= 閱讀 / 選取手勢，不還原（見上方註解）
      if (!isClickActivationTarget(target)) return;
      const backup = STATE.nodeValueMutateBackup.get(nvEl);
      if (!backup) return;
      for (const entry of backup) {
        if (entry?.node?.isConnected && typeof entry.originalValue === 'string') {
          entry.node.nodeValue = entry.originalValue;
        }
      }
      nvEl.removeAttribute('data-shinkansen-nodevalue-mutated');
      nvEl.removeAttribute('data-shinkansen-translated');
      STATE.nodeValueMutateBackup.delete(nvEl);
      STATE.originalText.delete(nvEl);
      STATE.originalHTML?.delete?.(nvEl);
      // 清 seenTexts entry（還原後 innerText 是英文原文）讓後續 rescan 能重翻
      const _restoredText = (nvEl.innerText || '').trim();
      if (_restoredText) spaObserverSeenTexts.delete(_restoredText);
      SK.sendLog?.('info', 'spa', 'pre-click restore: nodeValue mutate backup restored for click target');
      // 主動排程 rescan：pre-click restore 清掉所有 STATE 後 nodeValue mutate
      // 元素完全失去 Content Guard 保護（不在 STATE.translatedHTML），且 React
      // 的 click re-render 不一定產出 childList mutations 觸發 hasNewContent。
      // 500ms 讓 React commit phase 完成後再 rescan + re-translate。
      setTimeout(() => {
        if (!STATE.translated) return;
        triggerSpaObserverRescan();
      }, 500);
    }, { capture: true, passive: true });
  }

  SK.startSpaObserver = function startSpaObserver() {
    if (spaObserver) return;
    spaObserverRescanCount = 0;
    spaObserverSeenTexts.clear();
    addPreClickRestore();
    spaObserver = new MutationObserver(onSpaObserverMutations);
    // v1.9.27: 加 characterData 監聽,讓 framework 用 textNode.replaceData() partial
    // update text node 的場景(X 推文點「顯示更多」→ React 改 tweetText 子 text node
    // nodeValue,**不** fire childList)能被 dual-aware detect 捕捉,觸發重翻新展開
    // 內容。原 config 只 childList,完全錯過此場景。
    spaObserver.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true,
    });
    if (!contentGuardInterval) {
      contentGuardInterval = setInterval(runContentGuard, GUARD_SWEEP_INTERVAL_MS);
    }
    initGuardIntersectionObserver();
    // v1.9.28 Layer 14:host 命中 PRESCAN_HOSTS 就啟動 IntersectionObserver pre-scan,
    // 跟 SPA observer 共存(SPA observer 處理 selector 抓不到的 link card / OG preview
    // 等 fallback,prescan 處理 viewport 即將進入的命中 selector 元素)。
    startPrescanObserver();
    SK.sendLog('info', 'spa', 'SPA observer started');
  };

  // v1.8.14: 把 STATE.translatedHTML 的元素全部 observe,IO callback 維護 guardVisibleSet。
  // 讀 guardVisibleSet 的只有 innerHTML 軌的 sweep（runContentGuardHtml）；雙語軌
  // （runContentGuardDual）直接走整張 STATE.translationCache、不看這個子集，所以雙語注入的
  // 元素（STATE.translationCache 的 key）不訂閱——訂閱了也沒有人讀，只是白佔 IO 的觀察名額
  function initGuardIntersectionObserver() {
    if (guardIntersectionObserver) return;
    if (typeof IntersectionObserver === 'undefined') return; // Safari 舊版 fallback
    guardVisibleSet = new Set();
    guardIntersectionObserver = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) guardVisibleSet.add(entry.target);
        else guardVisibleSet.delete(entry.target);
      }
    }, { rootMargin: '500px' }); // 與舊 rect.bottom < -500 / top > innerHeight + 500 對齊

    if (STATE.translatedHTML) {
      for (const el of STATE.translatedHTML.keys()) {
        if (el.isConnected) guardIntersectionObserver.observe(el);
      }
    }
  }
  SK.initGuardIntersectionObserver = initGuardIntersectionObserver;

  function teardownGuardIntersectionObserver() {
    if (guardIntersectionObserver) {
      guardIntersectionObserver.disconnect();
      guardIntersectionObserver = null;
    }
    guardVisibleSet = null;
  }

  // ─── v1.9.28 Layer 14:IntersectionObserver pre-scan ────
  //
  // 對 PRESCAN_HOSTS 命中的 host(X / Twitter)觀察 selector(`[data-testid="tweetText"]
  // :not([data-shinkansen-translated])`)元素 → 元素「即將進 viewport(rootMargin 1000px)」
  // 時觸發 `triggerSpaObserverRescan`,跳過 SPA observer 1s debounce + 2s maxWait 時序鏈。
  //
  // Why:SPEC-PRIVATE §25.20 Finding 3 stall 100% × 5/5(sy=10465「I love your works ❤」
  // 推文 user dwell window 內永遠沒翻完)。v1.9.27 兩次嘗試(Phase 5 debounce 250 / maxWait
  // 500)都沒解。POC 數據(SPEC-PRIVATE §25.20.10)實測 IO `rootMargin:1000px` fire 比
  // user dwell on 該 tweet 早約 3.3s,API 1.5-2s 內 inject 完成。
  //
  // 走同條 `spaObserverRescan` 主體:by-text reuse / seen-texts TTL / tiny silent /
  // 800ms loading delay 全 inherit,不另開 pipeline。
  //
  // 不會回到 §25.20.5 over-fire:IO 只看 selector 命中元素 + unobserve 一次性 fire,
  // POC 實測 19+ tweet 收進約 10 個 callback(瀏覽器原生合成 + 100ms 微 batch)。
  let prescanIO = null;
  let prescanMO = null;
  let prescanScheduledTimer = null;
  let _dbgPrescanFires = 0;
  let _dbgPrescanScheduled = 0;
  let _dbgPrescanObserved = 0;

  function schedulePrescanRescan() {
    if (prescanScheduledTimer) return; // 100ms 微 batch window 內合成
    _dbgPrescanScheduled++;
    prescanScheduledTimer = setTimeout(() => {
      prescanScheduledTimer = null;
      if (!STATE.translated) return;
      SK.sendLog?.('info', 'spa', 'prescan IO triggered rescan');
      // 重用既有 triggerSpaObserverRescan:disarm SPA observer 兩條 timer + reset idle gate
      // + 跑 spaObserverRescan(by-text reuse / seen-texts TTL / tiny silent / 800ms 全套)
      triggerSpaObserverRescan();
    }, SK.PRESCAN_BATCH_WINDOW_MS || 100);
  }

  function startPrescanObserver() {
    if (prescanIO) return; // already running
    if (typeof IntersectionObserver === 'undefined') return; // Safari 舊版 fallback
    const config = typeof SK.getPrescanConfig === 'function' ? SK.getPrescanConfig() : null;
    if (!config) return; // host 沒命中,不啟動
    _dbgPrescanFires = 0;
    _dbgPrescanScheduled = 0;
    _dbgPrescanObserved = 0;

    prescanIO = new IntersectionObserver((entries) => {
      let fired = false;
      for (const e of entries) {
        if (!e.isIntersecting) continue;
        // 一次性:fire 後 unobserve,避免 unmount/remount 重 fire。
        // 同 element 若被 X virtualization unmount + remount(全新 element)會走
        // prescanMO 路徑重 observe + 重 fire 一次,by-text reuse 攔 cache hit 不重打 API。
        try { prescanIO.unobserve(e.target); } catch (_) {}
        // v1.9.28 候選 第二輪 B:從 seenTexts 30s TTL 名單豁免該 tweet,讓後續
        // schedulePrescanRescan → spaObserverRescan → collectParagraphs 收到該
        // tweet 後不被 isSeenTextRecent filter 擋。
        // Why:SPA observer 第一輪 rescan 對該 tweet 已 markSeen(防 widget 高頻
        // 重 inject),30s 內後續 rescan 看到該 tweet 直接 filter 掉。對 X 串尾
        // 「I love your works」場景:第一輪 SPA rescan 走 mutation debounce 慢
        // 一拍,user dwell window 過了沒翻完。後續 prescan IO trigger 的 rescan
        // 看到該 tweet 在 seenTexts 內,被 filter 掉 → 永遠補不上。explicit
        // delete 讓 prescan 路徑「重啟翻譯資格」。
        try {
          const text = (e.target?.innerText || '').trim();
          if (text) spaObserverSeenTexts.delete(text);
        } catch (_) {}
        _dbgPrescanFires++;
        fired = true;
      }
      if (fired) schedulePrescanRescan();
    }, { rootMargin: config.rootMargin || '1000px' });

    // 初始 register:頁面載入時已 mount 的命中元素
    try {
      const initial = document.querySelectorAll(config.selector);
      for (const el of initial) {
        prescanIO.observe(el);
        _dbgPrescanObserved++;
      }
    } catch (_) { /* selector 解析失敗 → 不啟動 MO,prescan 形同 no-op */ }

    // MO 攔 X virtualization 後續 mount:tweet 進 DOM 時加 io.observe()。
    // 走 selector match 過濾,避免每 mutation 都檢查;:not([data-shinkansen-translated])
    // 排除已翻段(常見 v1.9.27 _detectAndUnmarkExpandedNodeValueMutate 重 mark 路徑)。
    prescanMO = new MutationObserver((muts) => {
      if (!prescanIO) return;
      for (const m of muts) {
        if (m.type !== 'childList') continue;
        for (const n of m.addedNodes) {
          if (!n || n.nodeType !== 1) continue;
          let matches;
          try {
            matches = n.matches?.(config.selector)
              ? [n]
              : (n.querySelectorAll ? n.querySelectorAll(config.selector) : []);
          } catch (_) { continue; }
          for (const t of matches) {
            try { prescanIO.observe(t); _dbgPrescanObserved++; } catch (_) {}
          }
        }
      }
    });
    prescanMO.observe(document.body, { childList: true, subtree: true });

    SK.sendLog?.('info', 'spa', 'prescan IO started', { host: config.host, initial: _dbgPrescanObserved });
  }

  function stopPrescanObserver() {
    if (prescanIO) { try { prescanIO.disconnect(); } catch (_) {} prescanIO = null; }
    if (prescanMO) { try { prescanMO.disconnect(); } catch (_) {} prescanMO = null; }
    if (prescanScheduledTimer) { clearTimeout(prescanScheduledTimer); prescanScheduledTimer = null; }
  }

  // 給 spec / Debug Bridge 用
  SK._prescanDebug = function _prescanDebug() {
    return {
      active: !!prescanIO,
      observed: _dbgPrescanObserved,
      fires: _dbgPrescanFires,
      scheduled: _dbgPrescanScheduled,
      scheduledTimerArmed: !!prescanScheduledTimer,
    };
  };
  SK._startPrescanObserver = startPrescanObserver;
  SK._stopPrescanObserver = stopPrescanObserver;

  // SPA virtualization 對抗:inject 完成同步把 originalText → savedHTML 寫進 STATE.translatedHTMLByText,
  // 之後 SPA observer rescan 看到 textContent 命中此 cache 的「全新 element」,直接 inject 既有譯文,
  // 不送 API、不重翻、譯文一致(典型場景:Twitter / Reddit / Threads / Mastodon virtualized timeline
  // 滑出 viewport 後使用者滑回頂,React unmount 原 element + 重 mount 全新 element)。
  // review B8:byText cache 加條數上限(LRU)。每段存 originalText → innerHTML
  // 永不修剪,無限捲動數小時累積數千條全文 + HTML 字串(可達數十 MB)。Map 迭代
  // 序 = 插入序,重複 set 前先 delete、命中時 touch 重插 = 插入序即近期使用序,
  // 超限淘汰最舊。
  const TRANSLATED_BY_TEXT_MAX = 1000;
  SK._TRANSLATED_BY_TEXT_MAX = TRANSLATED_BY_TEXT_MAX;  // 測試 seam
  SK._recordTranslatedByText = function _recordTranslatedByText(el, savedHTML) {
    if (!STATE.translatedHTMLByText) return;
    if (!el || !savedHTML) return;
    const orig = STATE.originalText && STATE.originalText.get(el);
    if (!orig) return;
    const m = STATE.translatedHTMLByText;
    if (m.has(orig)) m.delete(orig);
    m.set(orig, savedHTML);
    while (m.size > TRANSLATED_BY_TEXT_MAX) {
      m.delete(m.keys().next().value);
    }
  };

  // 「把先前存下的譯後 HTML 寫進一個全新的元素」的單一實作。兩條零 API 重用路徑共用：
  //   - spaByTextReuse：rescan 收到的新元素，文字命中 byText cache
  //   - reapplyOnDetachReattach：mutation 裡「移除已譯元素 + 加入同文字新元素」的配對
  // 兩條各寫一份時防護會 drift（後者曾漏掉前三項），所以防護只寫在這裡：
  //   1. 框架管理中的元素不直接寫 innerHTML（會把框架掛著的子節點換成孤兒，之後的更新對不上）
  //      → 回 'framework'，由呼叫端丟回正常翻譯路徑（那條路徑對這類元素走 nodeValue 改寫 / dual；
  //      譯文有背景快取，不會重新計費）
  //   2. 覆寫前先快照原文（含 lang / font-family）——此刻 el 顯示的正是新掛上的原文。少這步的話
  //      restorePage / resetForSpaNavigation 以 STATE.originalHTML 為迭代源，重用注入的元素
  //      不在其中 → 按還原後殘留殭屍譯文段
  //   3. 祖先若也在 translatedHTML（外層段落同時被收成單元），它的 baseline 還是寫入前的內容，
  //      不刷新的話下一輪 Guard 會拿舊 baseline 把這裡沖回原文
  //   4. 新元素進 Guard 的 IO 訂閱
  // 回傳 'ok' | 'framework' | 'error'（innerHTML 寫入失敗，罕見，例如 contenteditable 父限制）
  function applySavedTranslationTo(el, savedHTML, originalText) {
    if (SK.isFrameworkManaged?.(el)) return 'framework';
    try {
      SK.snapshotOnce?.(el);
      // AMO source review: savedHTML 來自 STATE.translatedHTML / STATE.translatedHTMLByText(本 extension
      // 自存的 inject 後 innerHTML),無 user input 流入。see BUILD-FIREFOX.md §innerHTML
      el.innerHTML = savedHTML;
      el.setAttribute('data-shinkansen-translated', '1');
      STATE.translatedHTML.set(el, savedHTML);
      STATE.originalText?.set?.(el, originalText);
      SK.refreshAncestorSavedHTML?.(el);
      SK._guardObserveEl?.(el);
      return 'ok';
    } catch (_) {
      return 'error';
    }
  }

  // SPA observer rescan 收進的 newUnits 預檢:對 element unit 用 textContent 查 byText cache,
  // 命中 → reuse 既有譯文 inject + 加 attribute + 補 STATE.translatedHTML,從 newUnits 移除。
  // fragment unit 暫不適用(by-text key 對應 fragment 文字而非 el.textContent,
  // fragment inject 路徑替換 startNode→endNode 區間不是整個 innerHTML,reuse 邏輯複雜)。
  // 暴露給 spec 跟 spaObserverRescan 共用。
  SK.spaByTextReuse = function spaByTextReuse(units) {
    const reused = [];
    const remaining = [];
    if (!STATE.translatedHTMLByText || STATE.translatedHTMLByText.size === 0) {
      return { reused, remaining: units.slice() };
    }
    for (const unit of units) {
      if (unit.kind !== 'element' || !unit.el || !unit.el.isConnected) {
        remaining.push(unit);
        continue;
      }
      if (unit.el.hasAttribute('data-shinkansen-translated')) {
        // 已被別的 path inject 過(防同 batch 內重複)— 不收進 reused 也不送 newUnits
        continue;
      }
      const text = (unit.el.textContent || '').trim();
      const savedHTML = STATE.translatedHTMLByText.get(text);
      if (!savedHTML) { remaining.push(unit); continue; }
      // 寫入與防護（框架管理中的元素不寫、先快照原文、刷新祖先 baseline）見 applySavedTranslationTo
      const outcome = applySavedTranslationTo(unit.el, savedHTML, text);
      // 框架管理中的元素 → 丟回正常翻譯路徑
      if (outcome === 'framework') { remaining.push(unit); continue; }
      // LRU touch:命中即重插,讓熱 entry(virtualization 反覆 remount 的段)
      // 不被容量淘汰(review B8)
      STATE.translatedHTMLByText.delete(text);
      STATE.translatedHTMLByText.set(text, savedHTML);
      // innerHTML write 失敗 → 丟回 remaining 走正常翻譯
      if (outcome === 'ok') reused.push(unit);
      else remaining.push(unit);
    }
    return { reused, remaining };
  };

  // v1.8.20: injection 路徑寫入 STATE 後呼叫此 hook,把新元素加進 IO 訂閱。
  // 修 v1.8.14 IO subset 設計缺口:`initGuardIntersectionObserver` 只 observe 啟動快照,
  // 後續 SPA rescan 翻新一批的譯段從未進 `guardVisibleSet` → guard sweep(走 IO subset)
  // 對它們完全失效。
  SK._guardObserveEl = function _guardObserveEl(el) {
    if (!el) return;
    if (!guardIntersectionObserver) return; // observer 未啟動(尚未進 SPA 觀察狀態)
    if (!el.isConnected) return;
    try { guardIntersectionObserver.observe(el); } catch (_) { /* el 可能不是 Element */ }
  };


  function stopSpaObserver() {
    if (spaObserverDebounceTimer) {
      clearTimeout(spaObserverDebounceTimer);
      spaObserverDebounceTimer = null;
    }
    if (spaObserverMaxWaitTimer) {
      clearTimeout(spaObserverMaxWaitTimer);
      spaObserverMaxWaitTimer = null;
    }
    if (contentGuardInterval) {
      clearInterval(contentGuardInterval);
      contentGuardInterval = null;
    }
    if (spaObserver) {
      spaObserver.disconnect();
      spaObserver = null;
    }
    teardownGuardIntersectionObserver();
    stopPrescanObserver();
    spaObserverRescanCount = 0;
    spaObserverSeenTexts.clear();
    // 待補收的 scoped rescan 節點一併丟掉：observer 停了不會再消費，留著只是抓住已離開頁面的節點
    _scopedRescanRoots.clear();
  }
  SK.stopSpaObserver = stopSpaObserver;

  // ─── Content Guard ────────────────────────────────────

  // innerHTML 偏離 baseline 時，先分辨「譯文被蓋掉」與「頁面在更新自己的圖片」（issue #75）。
  // 圖片載入後頁面常會補寬高、換 src、插拔 loading 佔位，innerHTML 因此不同但譯文完好；
  // 這時整段寫回會重建所有圖片，圖片重新載入又觸發同樣的改動，變成每秒重建一次的無限循環
  // （畫面閃動、內容高度跳動）。
  // 判準只看結構：兩邊都拿掉「媒體節點」與「沒有文字的元素」（BR 保留），剩下的文字與帶文字的
  // 元素完全相同 = 譯文沒被動過 → 把現況收成新 baseline，不寫 DOM。
  // 解析放在 <template> 內：內容屬於不執行的文件，不會載入圖片、不會觸發 onload。
  function guardTextProjection(html) {
    const tpl = document.createElement('template');
    // AMO source review: html 來自頁面現有 DOM 或 STATE.translatedHTML 的 innerHTML 字串，
    // 只在 <template> 的 inert 文件內解析供比對，不會插入頁面。
    tpl.innerHTML = html;
    // 倒序 = 子先於父：子節點拿掉後變空的外框，輪到它時一併拿掉
    for (const n of Array.from(tpl.content.querySelectorAll('*')).reverse()) {
      if (n.tagName === 'BR') continue;
      if (SK.isMediaLikeElement(n) || !(n.textContent || '').trim()) n.remove();
    }
    tpl.content.normalize();
    return tpl.innerHTML;
  }
  // true = 譯文真的被改掉，呼叫端要寫回 savedHTML；false = 沒偏離，或只是媒體變動（baseline 已更新）
  function guardNeedsRestore(el, savedHTML) {
    const current = el.innerHTML;
    if (current === savedHTML) return false;
    if (guardTextProjection(current) !== guardTextProjection(savedHTML)) return true;
    STATE.translatedHTML.set(el, current);
    return false;
  }

  function runContentGuard() {
    if (!STATE.translated) return;
    // v1.6.10: 分頁隱藏時跳過——使用者看不到的內容無需即時修復,且 sweep
    // 每秒一次,每個 entry 都呼叫 getBoundingClientRect 強制 layout,長頁
    // (上百 entry) 在背景分頁是純浪費 CPU + 電力。切回前景時下一次 sweep
    // 在 1 秒內就會修復,使用者無感知差異。
    if (document.hidden) return;
    // v2.0.57(洞 1): JRead 閱讀模式讓位從「整段早退」改成「只停 innerHTML / dual 軌,
    // 保留 nv 軌」。v1.10.65 要防的每秒閃動來源是 innerHTML / dual 軌把 JRead 重排
    // 誤判成「譯文被覆蓋」而重建子樹;nv 軌(runContentGuardNvMutate)是純 text node
    // nodeValue 重套、不動元素結構,不會閃。整段早退會讓「閱讀模式期間 framework 把
    // 譯文打回原文」(NYT React figcaption 實測)進入盲窗、英文一直掛在畫面上。
    // reapplyOnly=true:暫停期間只做零 API 的原地重套,不走 unmark+rescan(rescan 是
    // 完整 inject pipeline、會動結構);內容已變的 entry 留給 resume 補課
    // (setContentGuardPaused(false) 的全量 reconcile)。
    if (contentGuardExternallyPaused) {
      runContentGuardNvMutate(false, true);
      return;
    }
    // 兩種注入可以同頁並存，不以 translatedMode 二選一：
    //   - single 全局 + framework-managed element 走 dual（v1.9.27）
    //   - dual 全局 + 簡繁轉換段 / fragment 單元原地取代（issue #76）
    // 先跑 dual sweep 守 wrapper，再跑 single sweep 守 innerHTML。互不打架（分別走
    // STATE.translationCache / STATE.translatedHTML，沒有對應注入的那張表是空的）。
    if (STATE.translatedMode === 'dual' || (STATE.translationCache && STATE.translationCache.size > 0)) {
      runContentGuardDual(false);
    }
    runContentGuardNvMutate(false);
    const restored = runContentGuardHtml(false);
    if (restored > 0) {
      SK.sendLog('info', 'guard', `Content guard restored ${restored} overwritten nodes`);
    }
  }

  // Guard「把已存譯文寫回被蓋掉的元素」的單一實作。每秒 sweep（runContentGuardHtml）與
  // mutation 驅動的即時寫回（restoreOnInnerMutation）都走這裡，跳過條件不會各自 drift：
  //   - 已不在 STATE.translatedHTML（restorePage 清掉了）/ 已 detach → 不處理
  //   - 編輯模式（contenteditable）：使用者正在改譯文，innerHTML 偏離 savedHTML 是預期的，
  //     寫回會把使用者剛打的字蓋掉
  //   - guardNeedsRestore 判定只是媒體變動 → 收成新 baseline，不寫 DOM
  //   - capped：頁面持續對抗時，同一元素 60 秒內最多寫回 8 次（與 nv 軌同一組上限）。
  //     每秒 sweep 用；mutation 驅動那條由呼叫端自己的 200ms cooldown 限頻
  // 回傳是否真的寫回
  function guardRestoreOne(el, { capped }) {
    const savedHTML = STATE.translatedHTML.get(el);
    if (savedHTML == null) return false;
    if (!el.isConnected) return false;
    if (el.getAttribute('contenteditable') === 'true') return false;
    if (!guardNeedsRestore(el, savedHTML)) return false;
    if (capped && !guardTryIntervene(htmlGuardInterveneCount, el)) return false;
    // AMO source review: savedHTML 來自 STATE.translatedHTML(本 extension 自己用
    // el.innerHTML 讀出來再存的譯後 DOM 字串),沒有 user input 流入。see BUILD-FIREFOX.md §innerHTML
    el.innerHTML = savedHTML;
    return true;
  }

  // innerHTML 軌的 sweep 本體。ignoreViewport=true 只給測試入口（SK.testRunContentGuard）用：
  // 掃整張表、不看元素是否在 viewport 附近；其餘（跳過條件、停損）與正式 sweep 完全同一段
  function runContentGuardHtml(ignoreViewport) {
    let restored = 0;
    // v1.8.14: 優先走 IO subset(viewport 附近的 entry),沒 IO 時 fallback 全表
    const useVisibleSet = !ignoreViewport && !!guardVisibleSet;
    const candidates = useVisibleSet ? guardVisibleSet : STATE.translatedHTML.keys();
    for (const el of candidates) {
      // IO subset 已過濾 viewport,fallback 路徑才需 rect 防護
      if (!ignoreViewport && !useVisibleSet) {
        if (!STATE.translatedHTML.has(el) || !el.isConnected) continue;
        const rect = el.getBoundingClientRect();
        if (rect.bottom < -500 || rect.top > window.innerHeight + 500) continue;
      }
      if (guardRestoreOne(el, { capped: true })) restored++;
    }
    return restored;
  }

  // v1.10.49: nv-mutate 元素巡檢 — detectAndUnmarkExpandedNodeValueMutate Path E
  // 的週期性補位。A4 是 observer batch 反應式:framework 還原譯文的 mutation 若落
  // 在注入期間 / debounce 視窗外被漏看(2026-06-12 Medium 劃線 highlight hydration
  // 實測:5 段 nv-mutate 元素被 React 整批換新 text node 還原成英文,attribute 留
  // 在元素上,A4 沒收到 batch → 永遠卡「標 translated 但顯示原文」),需要跟
  // innerHTML guard / dual wrapper guard 同等級的 1s sweep 兜底。
  // 只處理「backup node 全部 detach」(framework 整批換新)——connected 但值變了
  // 的場景留給 A4 Path B(batch 內有 characterData 事件,且 sweep 搶先重寫會跟
  // X show-more 展開重翻打架,把完整原文蓋回截斷版譯文)。
  // 兩條修復路徑(以「重 render 後的內容」分流):
  //   1. 同內容重 render(current textContent === STATE.originalText)→ 直接把
  //      STATE.nvMutateTranslation 記錄的譯文重套(nvReapplySaved:先試 raw+slots
  //      A3 同構配對保留 inline 結構,配對不成 fallback 純文字 slots=[]),零 API、
  //      冪等,sweep 每秒一次直到贏過 framework 的 hydration 波
  //      (§15「reapply on detach+reattach」戰術)。unmark→rescan→重打 API 在
  //      hydration 波內會反覆被還原直到重試上限耗盡,實測救不回來。
  //   2. 內容已變(X show-more 展開等)→ unmark + rescan 重翻(不可重套舊譯文,
  //      會把新內容蓋掉)。
  // 每元素干預上限 8 次:防 framework 持續重 render 的無限 ping-pong(重套免
  // API 成本低,上限放寬到足以撐過 Medium hydration 多波重 render)。
  // v2.0.57(洞 3):上限從 lifetime 計數改「滾動停損」——距上次介入超過
  // NV_GUARD_INTERVENE_DECAY_MS 就歸零重計。lifetime 上限在長閱讀 session 會被
  // 偶發重繪慢慢耗盡(NYT 滾動 lazy-load 每次重繪吃 1 次),之後 sweep 永久跳過
  // 該元素 =「標 translated、畫面永遠原文」終態;真正要防的「站方持續對抗」
  // ping-pong 是高頻連續介入,60s 視窗內照樣 8 次就停。上限打滿後 lastT 不再更新,
  // 60s 後自動重新放行 → 最壞情況從「無限迴圈」變「每分鐘最多 8 次」受控頻率,
  // 終態也因此可自癒。
  const NV_GUARD_INTERVENE_MAX = 8;
  const NV_GUARD_INTERVENE_DECAY_MS = 60_000;
  const nvGuardInterveneCount = new WeakMap(); // el → { n, lastT }
  const htmlGuardInterveneCount = new WeakMap(); // 同上，innerHTML 軌每秒 sweep 用（issue #75）
  function nvGuardTryIntervene(el) {
    return guardTryIntervene(nvGuardInterveneCount, el);
  }
  function guardTryIntervene(counts, el) {
    const now = Date.now();
    const rec = counts.get(el);
    const n = (rec && now - rec.lastT <= NV_GUARD_INTERVENE_DECAY_MS) ? rec.n : 0;
    if (n >= NV_GUARD_INTERVENE_MAX) return false;
    counts.set(el, { n: n + 1, lastT: now });
    return true;
  }

  // v2.0.57(洞 3):不依賴 backup node refs / 值的「回到原文」判準。
  // backup 的 originalValue 在多輪 guard 重建後可能是 stale 混合值(重建當下畫面
  // 是「部分英文 + 部分譯文」,originalValue 就存成那個混合態),之後 framework 再
  // 用 reuse-node 方式把全段打回原文時:node 沒 detach(allDetached 不成立)、
  // curText 也比對不到任何 stale originalValue(nvMutateRevertedToOriginal 不成立)
  // → 舊閘門永久跳過,卡「標 translated、畫面英文」終態(NYT figcaption + JRead
  // 閱讀模式實測)。本判準直接拿 el.textContent 對 STATE.originalText 全等(空白
  // 正規化後),不經任何 node ref,framework 換新 node / reuse node / 部分重繪一律涵蓋。
  function nvRevertedToOrigText(origText, curText) {
    if (!origText || !curText) return false;
    if (curText === origText) return true;
    const norm = (s) => s.replace(/\s+/g, ' ').trim();
    return norm(curText) === norm(origText);
  }

  // 2026-07-02: 判斷 nv-mutate 元素「譯文被 framework 打回原文(全部或部分)」。
  // 以「症狀」為準,涵蓋 framework 重繪的各種節點處理方式:
  //   - 換新 node(backup 全 detach)、reuse node 只 reset nodeValue(backup 仍 connected)、
  //     只重繪「部分」text node(多 text node 元素常見:圖說「說明 span + 來源 span」,
  //     framework 只把說明 span 打回英文,來源 span 仍是譯文 → 混合)。
  // 判準:元素現在的可見文字含有「某個 backup 節點的原文值」(說明該段回到原文),
  //   且整體長度沒明顯變長(排除 X show-more 這類「原文還在 + 新增大量內容」→ 那要重翻,
  //   不是重套舊譯文)。健康譯文(顯示中文、無原文值)與換新內容(不含 backup 原文值)
  //   都不會命中,故不會誤把好譯文或新內容重套。
  // Why 不是只比 curText === origText:真實案例(NYT React figcaption)是「部分還原」,
  //   curText 是「英文說明 + 中文來源」的混合,不等於全英文 origText,舊判準漏接 → 卡英文。
  function nvMutateRevertedToOriginal(backup, origText, curText) {
    if (!origText || !curText) return false;
    if (curText.length > origText.length * 1.3) return false; // 明顯變長 = 展開/新增,非還原
    return backup.some(e => {
      const ov = (e && typeof e.originalValue === 'string') ? e.originalValue.trim() : '';
      return ov.length >= 4 && curText.includes(ov);
    });
  }

  // v2.0.59: 「現況即譯文」判準——現在的可見文字去除全部空白後與純文字譯文全等。
  // Why:nvMutateRevertedToOriginal 以「curText 含 backup originalValue 片段」判 reverted,
  // 譯文保留原文專有名詞(人名 / 品牌名逐字出現在譯文)時會對健康譯文誤報 → sweep
  // 對「已是譯文」的 DOM 重套。首翻 A3 對齊過的段落在譯文態 DOM 上重跑 A3 配對
  // 必失敗(真實 Verge probe:okOnOrig=true / okOnTranslated=false,frag 文字 run 與
  // 譯文態 text node 分佈不同)→ fallback 純文字 flatten,好譯文的 <a> 被打成空殼。
  // 健康譯文直接跳過不動才是 no-op 正解;空白分佈允許不同(A3 各 node 首尾空白保留
  // 自原文、flatten 版無此空白),故去空白比對。
  function nvTextEqualsPlain(curText, plain) {
    if (!curText || !plain) return false;
    return curText.replace(/\s+/g, '') === plain.replace(/\s+/g, '');
  }

  // v2.0.59: 健康譯文第一訊號——backup 完好:所有 backup text node 仍 connected 且
  // nodeValue 就是當初寫入的譯文值。成立 = 譯文原封沒被 framework 動過,guard 不該
  // 介入(reverted 的 includes 判準在此仍可能誤報,見 nvTextEqualsPlain 註解)。
  // 重套成功後 backup 都會以新 refs 重建,故「剛重套完的下一輪 sweep」此判準即成立,
  // 不受譯文變體(slot 去重 / 自由 text 捨棄)造成的字面差異影響。
  function nvBackupIntact(backup) {
    return !!(backup && backup.length > 0 && backup.every(e =>
      e && e.node && e.node.isConnected &&
      typeof e.translatedValue === 'string' && e.node.nodeValue === e.translatedValue));
  }

  // v2.0.59: nv 重套統一入口。rec 來自 STATE.nvMutateTranslation({ plain, raw, slots })。
  // A3 同構注入成功的段落,framework 打回原文後結構與首翻相同——先以帶佔位符的
  // 原始譯文 + slots 重走 A3 配對,text node 各自套譯文、<a> 等 inline 結構保留;
  // 配對不成(部分還原的混合態等)才 fallback 純文字重套(slots=[] Case 3b flatten,
  // 原行為)。修 The Verge「guard 補課後段落內連結消失」(2026-07-16 回報)。
  function nvReapplySaved(el, rec) {
    if (!rec) return false;
    if (rec.raw && rec.slots
        && SK.tryInjectNodeValueMutate?.(el, rec.raw, rec.slots)) return true;
    return !!(rec.plain && SK.tryInjectNodeValueMutate?.(el, rec.plain, []));
  }

  // ─── nv 重套判準與動作（單一實作）──────────────────────
  // 每秒 sweep（runContentGuardNvMutate）與 mutation 驅動的 A4
  //（detectAndUnmarkExpandedNodeValueMutate）都要回答同一個問題：「這個 nv 注入的元素現在顯示的是
  // 原文嗎？是的話把存下的譯文原地重套」。判準與動作只寫在這兩個函式，兩條路徑不各自組條件。
  // 兩條路徑「刻意不同」的部分留在各自的呼叫端：
  //   - 健康譯文守門（nvBackupIntact / nvTextEqualsPlain）只有 sweep 有——A4 必須先有 trigger
  //    （框架真的動過 DOM）才會走到重套，且 Path C / D 的觸發態 backup 可能仍完好，加了會搶走
  //     那兩條的設計語意
  //   - 「backup 全 detach」只有 sweep 當成介入條件之一（A4 以 Path E 的 trigger 表達同一件事）
  //   - 重套失敗後怎麼收（sweep 的暫停模式放回舊 backup；其餘走 unmark 重翻）
  // 判準：元素現在的可見文字回到原文——整段等於原文（nvRevertedToOrigText，不依賴 backup），
  // 或含有某個 backup 節點的原文值且沒有明顯變長（nvMutateRevertedToOriginal，涵蓋部分還原）
  function nvShowsOriginal(backup, origText, curText) {
    return nvRevertedToOrigText(origText, curText) || nvMutateRevertedToOriginal(backup, origText, curText);
  }
  // 動作：先清掉 stale backup（讓 tryInjectNodeValueMutate 以「現在的原文 node」重建新 refs），
  // 重套成功就補回兩個標記。失敗時 backup 已清，呼叫端自行決定放回或走 unmark
  function nvReapplyInPlace(el, saved) {
    STATE.nodeValueMutateBackup.delete(el);
    if (!nvReapplySaved(el, saved)) return false;
    el.setAttribute('data-shinkansen-nodevalue-mutated', '1');
    el.setAttribute('data-shinkansen-translated', '1');
    return true;
  }

  function runContentGuardNvMutate(ignoreViewport, reapplyOnly) {
    if (!STATE.nodeValueMutateBackup || STATE.nodeValueMutateBackup.size === 0) return 0;
    let reapplied = 0;
    let unmarked = 0;
    for (const [el, backup] of STATE.nodeValueMutateBackup) {
      if (!el || !el.isConnected) continue;
      if (!backup || backup.length === 0) continue;
      // v2.0.57: 編輯模式豁免(對齊 innerHTML / mutation-driven 軌)——使用者正在
      // 編輯的元素不重套、不 unmark,否則 sweep 會把使用者剛改的字蓋回譯文。
      if (el.getAttribute?.('contenteditable') === 'true') continue;
      const origText = STATE.originalText?.get?.(el);
      const savedTranslation = STATE.nvMutateTranslation?.get?.(el);
      const curText = (el.textContent || '').trim();
      // v2.0.59: 健康譯文守門(見 nvBackupIntact / nvTextEqualsPlain)——畫面已是
      // 譯文就不介入,防 reverted 誤報(譯文保留原文專有名詞)把好譯文重套成 flatten
      if (nvBackupIntact(backup)
          || (savedTranslation && nvTextEqualsPlain(curText, savedTranslation.plain))) continue;
      const allDetached = backup.every(entry => !entry?.node?.isConnected);
      // showsOriginal:譯文被 framework 打回原文(全部或部分,不論換新 node / reset nodeValue /
      // 只重繪部分節點)。取代原本只認「backup 全 detach」的判準——後者漏掉多 text node
      // 元素被「部分重繪 / reuse-node reset」打回原文的形(2026-07-02 NYT figcaption 實測)。
      // v2.0.57(洞 3):其中「整段等於原文」那一半完全不依賴 backup refs / 值——backup 在多輪
      // 重建後 originalValue 可能 stale(見 nvRevertedToOrigText 註解),只靠 backup 的判準會
      // 永久跳過「畫面已回到原文」的元素。判準本體見 nvShowsOriginal（與 A4 共用）
      const showsOriginal = nvShowsOriginal(backup, origText, curText);
      // 介入條件:framework 換過整批 node(allDetached)或元素顯示出原文(showsOriginal)。
      // 健康譯文(沒被框架動過、顯示中文)皆不成立 → 跳過維持 no-op。
      // 「全 detach + 內容換新(非還原)」落到下方 path 2 unmark 重翻;
      // 「部分 detach + 展開新內容(X show-more)」兩者皆 false → 跳過,交給 A4。
      if (!allDetached && !showsOriginal) continue;
      if (!ignoreViewport) {
        const rect = el.getBoundingClientRect();
        if (rect.bottom < -500 || rect.top > window.innerHeight + 500) continue;
      }
      if (!nvGuardTryIntervene(el)) continue;

      if (savedTranslation && showsOriginal) {
        // 路徑 1:譯文被打回原文 → 重套譯文（nvReapplyInPlace 會先清 stale backup）
        const prevBackup = STATE.nodeValueMutateBackup.get(el);
        if (nvReapplyInPlace(el, savedTranslation)) {
          reapplied++;
          continue;
        }
        // 重套失敗(結構特殊):reapplyOnly(JRead 暫停期間)把舊 backup 放回——
        // 不放回的話 map entry 消失,resume 補課就看不到這個元素(新終態)。
        if (reapplyOnly) {
          STATE.nodeValueMutateBackup.set(el, prevBackup);
          continue;
        }
        // 完整模式 → fall through 走 unmark 路徑
      } else if (reapplyOnly) {
        // 暫停期間不走 unmark+rescan(會動結構),留給 resume 補課
        continue;
      }
      // 路徑 2:內容已變 / 無譯文紀錄 → unmark + rescan 重翻
      el.removeAttribute('data-shinkansen-nodevalue-mutated');
      el.removeAttribute('data-shinkansen-translated');
      STATE.nodeValueMutateBackup.delete(el);
      STATE.originalText?.delete?.(el);
      STATE.originalHTML?.delete?.(el);
      // 清 seenTexts entry(元素現在顯示原文)讓 rescan 能重翻
      const txt = (el.innerText || '').trim();
      if (txt) spaObserverSeenTexts.delete(txt);
      unmarked++;
    }
    if (reapplied > 0 || unmarked > 0) {
      SK.sendLog('info', 'guard',
        `Content guard nv-mutate: ${reapplied} reapplied, ${unmarked} unmarked for retranslation`);
    }
    if (unmarked > 0) {
      setTimeout(() => {
        if (!STATE.translated) return;
        triggerSpaObserverRescan();
      }, 100);
    }
    return reapplied + unmarked;
  }
  SK._testRunContentGuardNvMutate = function(reapplyOnly) { return runContentGuardNvMutate(true, !!reapplyOnly); };

  /**
   * v1.5.0: 雙語模式 Content Guard——遍歷 STATE.translationCache，
   * 若 wrapper 已被 SPA framework 從 DOM 上拔掉（!isConnected），就依
   * insertMode 把同一個 wrapper element 重新插回去。
   *
   * @param {boolean} ignoreViewport  測試用：略過 viewport 檢查強制全掃
   * @returns {number} 修復數量
   */
  function runContentGuardDual(ignoreViewport) {
    if (!STATE.translationCache || STATE.translationCache.size === 0) return 0;
    let restored = 0;
    for (const [el, info] of STATE.translationCache) {
      if (!el || !el.isConnected) continue;
      const { wrapper, insertMode } = info;
      if (!wrapper) continue;
      if (wrapper.isConnected) continue;  // wrapper 還在 DOM，不需修

      if (!ignoreViewport) {
        const rect = el.getBoundingClientRect();
        if (rect.bottom < -500 || rect.top > window.innerHeight + 500) continue;
      }

      // 依當初的 insertMode 重插（與 SK.injectDual 保持一致）
      if (insertMode === 'append') {
        el.appendChild(wrapper);
      } else if (insertMode === 'afterend-block-ancestor') {
        const blockAncestor = SK.findBlockAncestor?.(el);
        if (blockAncestor && blockAncestor !== el.ownerDocument.body) {
          const wrapperTagUpper = SK.TRANSLATION_WRAPPER_TAG.toUpperCase();
          let insertPoint = blockAncestor;
          let sib = blockAncestor.nextElementSibling;
          while (sib && sib.tagName === wrapperTagUpper) {
            insertPoint = sib;
            sib = sib.nextElementSibling;
          }
          insertPoint.insertAdjacentElement('afterend', wrapper);
        } else {
          el.insertAdjacentElement('afterend', wrapper);
        }
      } else {
        // 'afterend' 或舊資料無記錄
        el.insertAdjacentElement('afterend', wrapper);
      }
      SK._syncDualToAncestorGuard?.(el, wrapper);  // 祖先 single 快照吸收重插（同 injectDual）
      restored++;
    }
    if (restored > 0) {
      SK.sendLog('info', 'guard', `Content guard re-appended ${restored} dual wrappers`);
    }
    return restored;
  }

  // 暴露給 Debug API
  SK.testRunContentGuard = function testRunContentGuard() {
    if (!STATE.translated) return 0;
    let restored = 0;
    // 對應 production runContentGuard：dual sweep 與 single sweep 都跑（兩種注入可同頁並存）
    if (STATE.translatedMode === 'dual' || (STATE.translationCache && STATE.translationCache.size > 0)) {
      restored += runContentGuardDual(true);
    }
    // 與正式 sweep 同一段（跳過條件、停損都一樣），只差不看 viewport
    restored += runContentGuardHtml(true);
    return restored;
  };

  // v1.6.10: 給 regression spec 直接呼叫真正的 production runContentGuard
  // （含所有 gate:STATE.translated / document.hidden / viewport rect）。
  // 與 testRunContentGuard 的差別:test 版繞過 viewport 檢查,本 hook 不繞過任何
  // 條件,用來驗證 hidden gate 行為。runContentGuard 沒回傳值,spec 需透過
  // 「修復後元素 textContent」斷言。
  SK._testRunContentGuardProd = function() { runContentGuard(); };

  // Debug counters(對應 SK._spaDebug 暴露)— 不寫 log 以免 flood
  let _dbgMutationBatchesSeen = 0;
  let _dbgHasNewContentTrueCount = 0;
  let _dbgDebounceArmedCount = 0;
  let _dbgEarlyReturnNotTranslated = 0;
  // 批次 8 A7:「已翻譯容器」內晚載內容的 scoped rescan 佇列。
  // 問題(2026-08-05 重現):容器經注入後帶 data-shinkansen-translated,SPA 之後
  // append 進同容器的新段落被兩層吃掉——hasNewContent 過濾把 translated 容器內
  // mutation 整批排除(rescan 不 arm),collectParagraphs walker 又在容器層 REJECT
  // 整棵;容器若在 STATE.translatedHTML 內,guard 還會把 append 沖回 savedHTML。
  // 修法(結構性通則,§8——描述「純 append 進已譯容器」的 mutation 形狀,不綁站點):
  // 對「無 removedNodes 的純 append、added element 位於標記容器內、自身未帶標記、
  // 有實質文字」的節點:
  //   a. 立即 refreshAncestorSavedHTML(n) 讓 guard baseline 吸收 append(注入自身
  //      的 mutation 帶 removedNodes 不會進來;framework 覆寫譯文也帶 removal /
  //      characterData,guard 保護不受影響)
  //   b. 節點進本佇列,rescan 以它為 root + includeRoot 跑 collectParagraphs 補收
  //      (容器內既有已譯內容不在 root 子樹 → 零重翻 / 零 echo 風險)
  const _scopedRescanRoots = new Set();
  const SCOPED_RESCAN_MAX_ROOTS = 300; // 防暴長;超限的晚載內容等下輪 mutation 再收

  // mutation 驅動的譯文守護延到下一幀執行（理由見 onSpaObserverMutations 內註解）。
  // 整個 content script 同時只排一個 rAF，各批 mutation 累積進同一個佇列、該幀一次處理。
  // 原本每批 mutation 各排一個 rAF、各自閉包住那一批 records：分頁在背景時 rAF 不會執行，
  // 頁面持續有 DOM 變動（聊天室、即時看板、輪播）就一路累積閉包與已移除的節點，回前景的
  // 第一幀再全部跑一遍。佇列有上限：超過就丟最舊的——丟掉的那些只是少了「即時」寫回，
  // 每秒一次的 sweep 回前景後照樣會修（sweep 在背景分頁本來就不跑，見 runContentGuard）
  const DEFERRED_RESTORE_MAX_RECORDS = 2000;
  let _deferredRestoreQueue = [];
  let _deferredRestoreScheduled = false;
  function flushDeferredRestore() {
    _deferredRestoreScheduled = false;
    const mutations = _deferredRestoreQueue;
    _deferredRestoreQueue = [];
    if (mutations.length === 0) return;
    if (contentGuardExternallyPaused || !STATE.translated) return; // 排隊期間頁面已交回原文 / 讓位
    const sinceInteraction = Date.now() - (SK._lastInteractionT || 0);
    if (sinceInteraction < SK.USER_INTERACTION_BLACKOUT_MS) {
      // Blackout 內:不 sync restore。Framework re-render 自己處理 DOM,
      // 之後 armSpaObserverRescan 走 idle gate 安全 inject 新譯文。
      return;
    }
    restoreOnInnerMutation(mutations);
    // detect-replacement:框架把整個被翻譯的 element detach 換上一個渲染原文的新 element。
    // Content Guard 對這 case 失效——舊 el !isConnected 直接 continue,新 el 不在
    // STATE.translatedHTML 也認不出。跨 mutation 累積 removed + added 對比文字(真實
    // framework 常用 mutation A: remove only / mutation B: add only 的拆分模式),
    // 找到配對就把譯文 reapply 到新 element 並把 STATE 的 key 從舊 el 轉到新 el。
    reapplyOnDetachReattach(mutations);
  }
  function queueDeferredRestore(mutations) {
    for (const m of mutations) _deferredRestoreQueue.push(m);
    const overflow = _deferredRestoreQueue.length - DEFERRED_RESTORE_MAX_RECORDS;
    if (overflow > 0) _deferredRestoreQueue.splice(0, overflow);
    if (_deferredRestoreScheduled) return;
    if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
      _deferredRestoreScheduled = true;
      window.requestAnimationFrame(flushDeferredRestore);
    } else {
      flushDeferredRestore();
    }
  }
  // 測試 seam：佇列長度與是否已排程（唯讀）
  SK._deferredRestoreDebug = () => ({ queued: _deferredRestoreQueue.length, scheduled: _deferredRestoreScheduled });
  // 自己注入的雙語 wrapper（或 wrapper 內的節點）不是頁面的新內容。不排除的話，每輪雙語注入
  // 都會被當成「有新內容」多排一次整頁 rescan（collectParagraphs 走完整頁才發現沒有東西可收）
  const _WRAPPER_TAG_UPPER = SK.TRANSLATION_WRAPPER_TAG.toUpperCase();
  function isOwnDualWrapperNode(n) {
    return n.nodeType === Node.ELEMENT_NODE &&
      (n.tagName === _WRAPPER_TAG_UPPER || !!n.closest?.(SK.TRANSLATION_WRAPPER_TAG));
  }
  function onSpaObserverMutations(mutations) {
    _dbgMutationBatchesSeen++;
    // v1.10.65: JRead 閱讀模式期間讓位（同 runContentGuard）——不 stopSpaObserver、
    // 只跳過本批 reconcile，退出閱讀模式恢復後續 mutation 照常處理。也擋掉 JRead
    // 進閱讀模式重排 articleEl 觸發的這批 mutation 被當成「譯文被覆蓋」回寫。
    if (contentGuardExternallyPaused) return;
    if (!STATE.translated) { _dbgEarlyReturnNotTranslated++; stopSpaObserver(); return; }

    // mutation-driven 譯文守護(高頻路徑):
    // 框架(典型 YouTube yt-attributed-string)在 hover 觸發 re-render 時會在
    // 譯後 element 自身的 childList 跑 burst(實測一次 hover ~80 個 mutation events
    // 在 1 秒內,每秒一次 Content Guard sweep 跟不上)。在 mutation callback 入口
    // 直接查 m.target 是否為 STATE.translatedHTML 的 key 且 innerHTML 已偏離,
    // 當下回寫譯文。比每秒 sweep 高頻且 inline。
    //
    // v1.9.17 F2: 改為 RAF defer 並加 user interaction blackout。Sync inline 改 DOM
    // 會在 React commit phase 期間 fire(MutationObserver callback 在 microtask queue,
    // 緊接著 React 同步 commit task),React 後續 reconcile 找不到原 child → throw
    // NotFoundError → React Router fallback render 500 page(Medium 留言點「更多」
    // 展開的真實 case)。RAF 在下次 paint 之前 fire,React commit 必已完。Blackout
    // window 內(click 後 2s)完全跳過 sync restore,讓 framework 自己處理新內容,
    // Shinkansen 等 armSpaObserverRescan debounce 1s + idle gate 完整 inject path。
    queueDeferredRestore(mutations);

    // v1.9.27: detect 「使用者點按鈕後 framework in-place 改 dual-source element 內容
    // 做展開」(典型:X 推文點顯示更多)。沿 mutation target 往上找 translationCache key
    // element,滿足「textContent 顯著變長 + startsWith origText」就 remove wrapper +
    // clear STATE,讓下游 collectParagraphs 把它當新段落重收 + 重翻 + dual inject。
    // 必須 layer 1(framework-managed → dual fallback inject)配合使用,否則此 detect
    // 對 single inject 的 element 不適用。
    const hadDualExpandedUnmark = detectAndUnmarkExpandedDual(mutations);
    const hadNvMutateExpandedUnmark = detectAndUnmarkExpandedNodeValueMutate(mutations);

    // 批次 8 A7:純 append 進「已翻譯容器」→ scoped 佇列(詳見佇列宣告處註解)
    let _scopedQueued = false;
    for (const m of mutations) {
      if (m.type !== 'childList' || m.addedNodes.length === 0) continue;
      if (m.removedNodes.length > 0) continue; // 非純 append(注入 / re-render 都帶 removal)
      const t = m.target;
      if (!t || t.nodeType !== Node.ELEMENT_NODE) continue;
      if (t.closest?.('.ytp-caption-window-container, .ytp-caption-segment')) continue;
      if (!t.closest?.('[data-shinkansen-translated]')) continue; // 只補「標記容器內」缺口
      for (const n of m.addedNodes) {
        if (n.nodeType !== Node.ELEMENT_NODE) continue;
        if ((n.textContent || '').trim().length <= 10) continue;
        if (n.hasAttribute('data-shinkansen-translated')) continue; // 框架重掛已譯節點交給 guard
        if (isOwnDualWrapperNode(n)) continue; // 自己注入的雙語 wrapper 不是晚載內容
        if (_scopedRescanRoots.size >= SCOPED_RESCAN_MAX_ROOTS) break;
        SK.refreshAncestorSavedHTML?.(n); // guard baseline 吸收 append,rAF restore 不沖掉
        _scopedRescanRoots.add(n);
        _scopedQueued = true;
      }
    }
    if (_scopedQueued) {
      _dbgDebounceArmedCount++;
      armSpaObserverRescan();
    }

    const hasNewContent = hadDualExpandedUnmark || hadNvMutateExpandedUnmark || mutations.some(m =>
      m.type === 'childList' && m.addedNodes.length > 0 &&
      // 排除已翻譯節點內部的變動
      !(m.target.nodeType === 1 && m.target.closest?.('[data-shinkansen-translated]')) &&
      // v1.2.13: 排除 YouTube 字幕容器的 DOM 變動（字幕翻譯替換文字時不觸發 SPA rescan）
      !(m.target.nodeType === 1 && m.target.closest?.('.ytp-caption-window-container, .ytp-caption-segment')) &&
      Array.from(m.addedNodes).some(n =>
        n.nodeType === Node.ELEMENT_NODE && n.textContent.trim().length > 10 &&
        !isOwnDualWrapperNode(n) &&
        !n.classList?.contains('ytp-caption-segment') &&
        !n.closest?.('.ytp-caption-window-container')
      )
    );
    if (!hasNewContent) return;
    _dbgHasNewContentTrueCount++;
    _dbgDebounceArmedCount++;
    armSpaObserverRescan();
  }

  // v1.9.27: dual mode expanded element detect + unmark。對應 layer B 修法
  // (per-element framework-managed → dual fallback inject):當使用者點按鈕後
  // X 推文等 React-managed element 內 text node 透過 replaceData 變長,需要
  // 重翻並更新 sibling wrapper 內譯文。
  //
  // 守門:
  //   - currentText.length > origText.length * 1.5:顯著變長才視為「展開」,
  //     避免 framework 改 1-2 個 token 誤判
  //   - startsWith(origText):確認展開後文字以原本短版為 prefix,排除「替換成
  //     另一段不同內容」這種 framework 錯誤 path
  //
  // 操作:remove wrapper + remove data-shinkansen-dual-source attribute + 清
  //   STATE.translationCache / originalText / originalHTML entry。下游
  //   collectParagraphs 重收 + injectDual(line 718 attribute dedup pass)重 inject。
  function detectAndUnmarkExpandedDual(mutations) {
    if (!STATE.translationCache || STATE.translationCache.size === 0) return false;
    if (!STATE.originalText) return false;

    const candidates = new Set();
    for (const m of mutations) {
      let t = m.target;
      if (!t) continue;
      if (t.nodeType !== Node.ELEMENT_NODE) t = t.parentElement;
      while (t && t.nodeType === Node.ELEMENT_NODE) {
        if (STATE.translationCache.has(t)) { candidates.add(t); break; }
        t = t.parentElement;
      }
    }
    if (candidates.size === 0) return false;

    let unmarked = 0;
    for (const el of candidates) {
      if (!el.isConnected) continue;
      // 編輯模式豁免(對齊 nv 軌 A4 與三條 sweep 軌):編輯中的元素不 unmark,
      // 使用者編輯造成的內容變動不是 framework 展開
      if (el.getAttribute?.('contenteditable') === 'true') continue;
      const origText = STATE.originalText.get(el);
      if (!origText) continue;
      const currentText = (el.textContent || '').trim();
      if (currentText.length <= origText.length * 1.5) continue;
      if (!currentText.startsWith(origText)) continue;

      // remove wrapper sibling + clear STATE,讓 collectParagraphs / injectDual 重跑
      const info = STATE.translationCache.get(el);
      if (info?.wrapper) {
        try { info.wrapper.remove(); } catch (_) {}
      }
      el.removeAttribute('data-shinkansen-dual-source');
      STATE.translationCache.delete(el);
      STATE.originalText.delete(el);
      STATE.originalHTML?.delete?.(el);
      unmarked++;
    }
    if (unmarked > 0) {
      SK.sendLog('info', 'spa', `detect-expanded-dual: ${unmarked} element(s) unmarked for retranslation`);
    }
    return unmarked > 0;
  }
  SK._detectAndUnmarkExpandedDual = detectAndUnmarkExpandedDual;

  // 給 spec 用的測試 hook
  SK._testNvMutateStubSetup = function _testNvMutateStubSetup(el, origText, backupEntries) {
    if (!STATE.nodeValueMutateBackup) STATE.nodeValueMutateBackup = new Map();
    STATE.nodeValueMutateBackup.set(el, backupEntries);
    STATE.originalText.set(el, origText);
  };

  // v1.9.27 Layer A4: detect-expand 對 nodeValue mutate 路徑(Layer A3 inject 的 element)。
  // 對應 dual map 的 detectAndUnmarkExpandedDual 同套邏輯,只是換 map:
  // STATE.nodeValueMutateBackup 取代 STATE.translationCache。
  //
  // 兩條 unmark 觸發 path:
  //   (A) Full reset path:textContent 顯著變長 + startsWith origText(framework
  //       把 tt 整段 reset 回完整原文,典型:X / Threads / Reddit 顯示更多 整段 re-mount)
  //   (B) Partial reset path(v1.9.30+):任一 backup text node 的 nodeValue 不再
  //       === 當初 mutate set 的 translatedValue(framework 只 reset 部分 text node,
  //       中文 prefix 保留 + 後段被改成新英文,典型 X timeline view truncated 推文
  //       點顯示更多 — X 只 reset 截斷處 text node 為展開後完整英文,前面已翻 SPAN
  //       不動)。
  function detectAndUnmarkExpandedNodeValueMutate(mutations) {
    if (!STATE.nodeValueMutateBackup || STATE.nodeValueMutateBackup.size === 0) return false;
    if (!STATE.originalText) return false;

    const candidates = new Set();
    // 方法 1:從 mutation target 往上找 backup 元素(framework 在 element 自身或子樹改動)
    for (const m of mutations) {
      let t = m.target;
      if (!t) continue;
      if (t.nodeType !== Node.ELEMENT_NODE) t = t.parentElement;
      while (t && t.nodeType === Node.ELEMENT_NODE) {
        if (STATE.nodeValueMutateBackup.has(t)) { candidates.add(t); break; }
        t = t.parentElement;
      }
    }
    // 方法 2:mutation target 找不到時(framework 替換上層 wrapper,mutation target
    // 在 backup 元素的祖先而非自身/後代),全量掃描 backup 元素的 textContent
    // 是否顯著變長。典型案例:X 點「顯示更多」替換 article 級 wrapper,mutation
    // target 是 article 的 parent,走不到 backup 裡的 tweetText。
    if (candidates.size === 0) {
      for (const [el] of STATE.nodeValueMutateBackup) {
        if (!el.isConnected) continue;
        const origText = STATE.originalText.get(el);
        if (!origText) continue;
        const curLen = (el.textContent || '').trim().length;
        if (curLen > origText.length * 1.5) {
          candidates.add(el);
        }
      }
    }
    if (candidates.size === 0) return false;

    let unmarked = 0;
    for (const el of candidates) {
      if (!el.isConnected) continue;
      // 編輯模式豁免(對齊三條 sweep 軌):使用者在 contenteditable 內打字會讓
      // backup node 的 nodeValue ≠ translatedValue,被 Path B 誤判 partial-reset
      // → 「還原為原文」迴圈把整段打回原文 + unmark(2026-08-05 編輯模式實測)。
      // 編輯中的元素一律不 unmark / 不還原,離開編輯模式後恢復偵測
      if (el.getAttribute?.('contenteditable') === 'true') continue;
      const origText = STATE.originalText.get(el);
      if (!origText) continue;

      let trigger = null;

      // Path (A): full reset — framework 把整段 reset 回完整原文
      const currentText = (el.textContent || '').trim();
      if (currentText.length > origText.length * 1.5 && currentText.startsWith(origText)) {
        trigger = 'full-reset';
      }

      // Path (B): partial reset — 任一 backup text node nodeValue 已被 framework
      // 改寫(不再 === 當初 set 的 translatedValue)。對應 X show more 部分 reset。
      if (!trigger) {
        const backup = STATE.nodeValueMutateBackup.get(el);
        if (backup && backup.length > 0) {
          for (const entry of backup) {
            if (!entry || !entry.node || !entry.node.isConnected) continue;
            if (typeof entry.translatedValue !== 'string') continue;
            if (entry.node.nodeValue !== entry.translatedValue) {
              trigger = 'partial-reset';
              break;
            }
          }
        }
      }

      // Path (C): textContent 顯著變長 + 至少一個 backup text node 仍保持
      // translatedValue — framework 展開內容時只 append 新子元素,不 reset 已翻譯
      // 的舊 text node。Path A 失敗(currentText 以翻譯語言開頭),Path B 失敗(舊
      // text node 仍持 translatedValue)。「仍持 translatedValue」同時是 Path C 的
      // 必要守門:區分「展開新內容」(舊翻譯保留 + 新原文加入)vs「完全替換成不同
      // 文字」(舊翻譯不在了)。
      if (!trigger && currentText.length > origText.length * 1.5) {
        const backup = STATE.nodeValueMutateBackup.get(el);
        if (backup && backup.length > 0) {
          const hasRetainedTranslation = backup.some(entry =>
            entry?.node?.isConnected &&
            typeof entry.translatedValue === 'string' &&
            entry.node.nodeValue === entry.translatedValue
          );
          if (hasRetainedTranslation) {
            trigger = 'expanded-content';
          }
        }
      }

      // Path (D): attribute stripped — framework re-render 時把
      // data-shinkansen-nodevalue-mutated attribute 拔掉(React reconciliation
      // 不認識 custom attribute 會清除),但 DOM element ref 不變、
      // STATE.nodeValueMutateBackup 仍有記錄。典型場景:X 推文點「顯示更多」
      // React re-render 保留同一 element + 加 children + strip attributes。
      // Path A/B/C 都可能不觸發(CJK 翻譯比英文短,length ratio 不到 1.5x;
      // backup text node 仍持 translatedValue),attribute 消失是明確訊號。
      if (!trigger && !el.hasAttribute('data-shinkansen-nodevalue-mutated')) {
        trigger = 'attr-stripped';
      }

      // Path (E) v1.10.49: 整批 text node 被 framework 換新 — React 重 render
      // 子樹時用「新的」text node 物件呈現原文(典型:Medium 劃線 highlight
      // hydration 把段落子節點換成 <mark> 包裹的新 text node),當初 mutate 的
      // node 全部 detach。Path B 對 !isConnected entry 直接 skip 看不到差異,
      // element ref 沒變所以 attribute 也沒被 strip(Path D 不觸發),元素永遠卡
      // 在「標 translated 但顯示英文原文」(2026-06-12 Medium Outkast 段實測,
      // 含 3 個 <mark> 劃線)。判準取保守的「全部 detach」:部分 detach 的混合
      // 場景交由 Path B/C 的值比對處理,避免誤殺 X show-more 部分重建。
      if (!trigger) {
        const backupE = STATE.nodeValueMutateBackup.get(el);
        if (backupE && backupE.length > 0 &&
            backupE.every(entry => !entry?.node?.isConnected)) {
          trigger = 'nodes-replaced';
        }
      }

      if (!trigger) continue;

      // v1.10.49: unmark 前先試「重套譯文」——framework 把譯文重 render 回原文
      // (現在的 textContent 仍等於原文)時,直接把記錄的純文字譯文套回(零 API)。
      // Medium 劃線 highlight hydration 實測:hydration 多波重 render,
      // unmark→rescan→重打 API 的循環在波內反覆被還原直到重試上限耗盡,留下
      // 「標 translated 但顯示英文」;重套是冪等操作,跟 guard 的 1s sweep
      // (runContentGuardNvMutate)同款,sweep 到 framework 收手為止。
      // 內容已變(X show-more 等)不重套——curText !== origText 自然走 unmark。
      // 2026-07-02:重套判準改用 nvMutateRevertedToOriginal——不再硬要求 backup node
      // 全 detach、也不再只認「全等於 origText」。framework 重用 node 只 reset nodeValue、
      // 或只重繪「部分」text node(多 text node 圖說常見:說明 span 回英文、來源 span 仍中文)
      // 時,舊條件(_allDetached / _cur === origText)都不成立 → 卡「標 translated 顯示原文」。
      // v2.0.59: 健康譯文守門只加在 1s sweep(runContentGuardNvMutate),A4 這裡不加——
      // Path C(展開內容 unmark 重翻)/ Path D(attr-stripped selective restore)的觸發
      // 態 backup 可能仍完好,閘門會搶走這兩條設計語意(spa-detect-expanded-nv-mutate
      // spec 鎖定);A4 必須先有 trigger(framework 真的動過 DOM)才會走到這,誤報面
      // 遠小於每秒空轉的 sweep。
      {
        const _saved = STATE.nvMutateTranslation?.get?.(el);
        const _cur = (el.textContent || '').trim();
        const _backupNow = STATE.nodeValueMutateBackup.get(el);
        // 判準、動作與停損都跟 runContentGuardNvMutate 共用同一份
        //（nvShowsOriginal / nvReapplyInPlace / nvGuardTryIntervene 滾動停損）
        if (_saved && _backupNow
            && nvShowsOriginal(_backupNow, origText, _cur)
            && nvGuardTryIntervene(el)) {
          if (nvReapplyInPlace(el, _saved)) {
            SK.sendLog?.('info', 'spa', `detect-expanded-nv-mutate: reapplied translation (was ${trigger})`);
            continue;
          }
          // 重套失敗 → fall through 走原 unmark 路徑(backup 已刪,下方還原迴圈自然跳過)
        }
      }

      // 還原 backup text node 為原文,確保 collectParagraphs 收到乾淨的 source text。
      // Selective restore:只還原仍持 translatedValue 的 node。如果 framework
      // 已把 text node 改成展開後完整原文(nodeValue !== translatedValue),不覆蓋
      // ——否則截斷版覆蓋完整版,中間段落消失(X 推文「顯示更多」真實案例)。
      const _backup = STATE.nodeValueMutateBackup.get(el);
      if (_backup) {
        for (const entry of _backup) {
          if (!entry?.node?.isConnected || typeof entry.originalValue !== 'string') continue;
          if (typeof entry.translatedValue === 'string' &&
              entry.node.nodeValue !== entry.translatedValue) {
            continue;
          }
          entry.node.nodeValue = entry.originalValue;
        }
      }

      // unmark + clear STATE,讓 collectParagraphs / Layer A3 inject 重跑
      el.removeAttribute('data-shinkansen-nodevalue-mutated');
      el.removeAttribute('data-shinkansen-translated');
      STATE.nodeValueMutateBackup.delete(el);
      STATE.originalText.delete(el);
      STATE.originalHTML?.delete?.(el);
      unmarked++;
      SK.sendLog?.('info', 'spa', `detect-expanded-nv-mutate: unmark via ${trigger}`);
    }
    if (unmarked > 0) {
      SK.sendLog('info', 'spa', `detect-expanded-nv-mutate: ${unmarked} element(s) unmarked for retranslation`);
    }
    return unmarked > 0;
  }
  SK._detectAndUnmarkExpandedNodeValueMutate = detectAndUnmarkExpandedNodeValueMutate;

  // Idle debounce + maxWait combined:
  //   - idle timer 每次 mutation reset(SPA_OBSERVER_DEBOUNCE_MS)
  //   - maxWait timer 第一次 arm 時設,連續 mutation 不 reset(SPA_OBSERVER_MAX_WAIT_MS)
  //   - 哪個先 fire 就 trigger rescan,另一個 cancel
  // Why:Twitter / Reddit / Threads 等 virtualized scroll 站,使用者連續滑動期間
  // mutation 不停,純 debounce 永遠被 reset → rescan 不 fire → 譯文遲遲不出現。
  // maxWait 保證即使連續滑也至少 SPA_OBSERVER_MAX_WAIT_MS 一次 fire,使用者體感
  // 「滑動期間譯文也會週期性追上」。
  function armSpaObserverRescan() {
    // 時間參數由 SK.getObserverTiming() 決定。它留有「特定站點用較短時間」的分支，但站點清單
    // （SK.SPA_OBSERVER_FAST_HOSTS）目前是空的——實測縮短後體感更差已撤回（SPEC-PRIVATE §25.20.5），
    // 所以現在所有站點都走預設的 SPA_OBSERVER_DEBOUNCE_MS / SPA_OBSERVER_MAX_WAIT_MS。
    const timing = (typeof SK.getObserverTiming === 'function')
      ? SK.getObserverTiming()
      : { debounce: SK.SPA_OBSERVER_DEBOUNCE_MS, maxWait: SK.SPA_OBSERVER_MAX_WAIT_MS };
    if (spaObserverDebounceTimer) clearTimeout(spaObserverDebounceTimer);
    spaObserverDebounceTimer = setTimeout(triggerSpaObserverRescan, timing.debounce);
    if (!spaObserverMaxWaitTimer) {
      spaObserverMaxWaitTimer = setTimeout(triggerSpaObserverRescan, timing.maxWait);
    }
  }

  function triggerSpaObserverRescan() {
    if (spaObserverDebounceTimer) { clearTimeout(spaObserverDebounceTimer); spaObserverDebounceTimer = null; }
    if (spaObserverMaxWaitTimer) { clearTimeout(spaObserverMaxWaitTimer); spaObserverMaxWaitTimer = null; }
    // v1.9.17: reset idle gate,讓本次 rescan 引發的 inject 重新等 framework idle。
    // SPA rescan 是 framework re-render 觸發(典型:使用者點 React button 展開內容),
    // 此時 React 還在 commit / reconciliation phase,sync inject 會撞 removeChild
    // NotFoundError(Medium 留言「more」點下後變 500 page 的真實 case)。等 RIC idle
    // = React commit 已完。本檔 line 540 SPA_OBSERVER_DEBOUNCE_MS 1 秒 debounce 不夠,
    // 因 React streaming 多階段 commit 可能跨多個 microtask + fetch 延遲。
    SK._idleGateReached = false;
    SK._idleGatePromise = null;
    spaObserverRescan();
  }
  // 給 spec / debug 用
  SK._armSpaObserverRescan = armSpaObserverRescan;
  SK._SPA_OBSERVER_MAX_WAIT_MS = SK.SPA_OBSERVER_MAX_WAIT_MS;

  /**
   * 偵測「譯後 element 被框架整個替換」並把譯文 reapply 到新 element。
   *
   * Why:Content Guard 走 STATE.translatedHTML.keys() 比對 innerHTML,
   * 預設 element 還在 DOM 上;遇到 framework detach + add 新 element 時舊 key
   * isConnected=false 直接 continue,新 element 又不在 Map 裡,譯文永久消失。
   *
   * Reapply 條件(跨 mutation 累積):
   *   1. 整批 mutations 內所有 removedNodes 是 STATE.translatedHTML 的 key 的 → 累積成
   *      removedTrans 候選清單(帶 savedHTML + originalText)
   *   2. 整批 mutations 內所有 addedNodes(任何 element type)→ 累積成 addedAll 清單
   *   3. 用 originalText 對 added.textContent.trim() 比對找配對
   * 跨 mutation 累積是必要的:真實 framework(YouTube hover 觸發 yt-attributed-string
   * re-render)觀察到 mutation A: remove only / mutation B: add only 的拆分模式,
   * 同 mutation 內找不到配對。不額外打 API,純從 STATE 拿譯文。
   */
  function reapplyOnDetachReattach(mutations) {
    if (!STATE.translatedHTML || STATE.translatedHTML.size === 0) return;
    if (!STATE.originalText) return;
    const removedTrans = [];
    const addedAll = [];
    for (const m of mutations) {
      if (m.type !== 'childList') continue;
      for (const r of m.removedNodes) {
        if (r.nodeType !== Node.ELEMENT_NODE) continue;
        const savedHTML = STATE.translatedHTML.get(r);
        if (savedHTML == null) continue;
        const originalText = STATE.originalText.get(r);
        if (!originalText) continue;
        removedTrans.push({ el: r, savedHTML, originalText });
      }
      for (const a of m.addedNodes) {
        if (a.nodeType !== Node.ELEMENT_NODE) continue;
        addedAll.push(a);
      }
    }
    if (removedTrans.length === 0 || addedAll.length === 0) return;
    let restored = 0;
    let frameworkSkipped = 0;
    for (const r of removedTrans) {
      for (const added of addedAll) {
        const addedText = (added.textContent || '').trim();
        if (addedText !== r.originalText) continue;
        // 已被別條路徑處理過（同批 mutation 內另一個 removed 配到同一個 added）不重寫
        if (added.hasAttribute('data-shinkansen-translated')) continue;
        // 原文 HTML 沿用舊元素當初的快照（先放好，applySavedTranslationTo 內的 snapshotOnce 不會覆蓋）；
        // lang / font-family 由 snapshotOnce 讀新元素自己的現況——新元素沒被套過譯文語系樣式
        const hadOriginalHTML = STATE.originalHTML.has(added);
        if (!hadOriginalHTML && STATE.originalHTML.has(r.el)) {
          STATE.originalHTML.set(added, STATE.originalHTML.get(r.el));
        }
        // 寫入與防護與 by-text 重用共用同一份（見 applySavedTranslationTo）
        const outcome = applySavedTranslationTo(added, r.savedHTML, r.originalText);
        if (outcome !== 'ok') {
          if (!hadOriginalHTML) STATE.originalHTML.delete(added);
          if (outcome === 'framework') {
            // 框架管理中的新元素不直接寫：交給接下來的 rescan 走正常翻譯路徑。這段文字剛翻過、
            // 還在「近期已翻」名單內，不拿掉的話 rescan 會把它濾掉，新元素停在原文
            spaObserverSeenTexts.delete(r.originalText);
            const visible = (added.innerText || '').trim();
            if (visible) spaObserverSeenTexts.delete(visible);
            frameworkSkipped++;
          }
          continue;
        }
        // 舊元素已離開 DOM，四張以元素為 key 的表一起交接，不留孤兒 entry
        STATE.translatedHTML.delete(r.el);
        STATE.originalText.delete(r.el);
        STATE.originalHTML.delete(r.el);
        STATE.originalLang?.delete?.(r.el);
        STATE.originalFontFamily?.delete?.(r.el);
        restored++;
        break;
      }
    }
    if (restored > 0) {
      SK.sendLog('info', 'guard', `reapply on detach+reattach: ${restored} segments`);
    }
    if (frameworkSkipped > 0) {
      SK.sendLog('info', 'guard', `reapply on detach+reattach: ${frameworkSkipped} framework-managed segments left to rescan`);
    }
  }
  SK._reapplyOnDetachReattach = reapplyOnDetachReattach;

  /**
   * mutation-driven 譯文守護:任何 STATE.translatedHTML 的 key 在 mutation 中
   * 自身的 childList 被改 + innerHTML 偏離 savedHTML → 當下立刻回寫。
   *
   * Why:Content Guard 既有 setInterval 1000ms sweep 對「framework 高頻 burst
   * re-render」(典型 YouTube yt-attributed-string hover 觸發約 1 秒內 80 個
   * mutation events)反應太慢,期間譯文已恢復成原文使用者看見。在 mutation
   * callback 內 inline 處理即時回寫。
   *
   * v1.8.26:加 per-element 200ms cooldown(`_justRestoredAt`)防自我餵食迴圈。
   * 原版只靠 `target.innerHTML === savedHTML` 比字串擋迴圈,但 Firefox 對 innerHTML
   * setter/getter round-trip 在某些 edge case 不嚴格相等(例如 `&nbsp;` 與 ` `、
   * attribute 順序、self-closing tag、whitespace normalize 差異),guard 失效後
   * 「寫回 → mutation → 讀回 ≠ savedHTML → 又寫回」每秒上萬次,記憶體每秒 +1GB
   * (Wikipedia + Firefox 實機驗證,seq 跑到 250 萬+,GET_LOGS 全是 `mutation-driven
   * restore: 1 segments`)。Chrome 序列化穩定不踩雷,加 cooldown 對 Chrome 行為零影響
   * (正常 framework re-render 同 element 200ms 內不應該需要重複寫)。
   *
   * 結構性通則(§8):cooldown 描述「同一 element 在極短時間窗內不重複寫回」這個
   * 結構特徵,不綁瀏覽器 / 站點 / class。Firefox 上把暴量 cap 在 5次/秒/element,
   * 把無限迴圈轉成「最差也是 1 秒幾次」可控頻率。
   */
  const RESTORE_COOLDOWN_MS = 200;
  const _justRestoredAt = new WeakMap();
  function restoreOnInnerMutation(mutations) {
    if (!STATE.translatedHTML || STATE.translatedHTML.size === 0) return;
    const targets = new Set();
    for (const m of mutations) {
      if (m.type !== 'childList') continue;
      const t = m.target;
      if (!t || t.nodeType !== Node.ELEMENT_NODE) continue;
      if (!STATE.translatedHTML.has(t)) continue;
      targets.add(t);
    }
    if (targets.size === 0) return;
    const now = Date.now();
    let restored = 0;
    for (const target of targets) {
      const lastTs = _justRestoredAt.get(target);
      if (lastTs != null && now - lastTs < RESTORE_COOLDOWN_MS) continue;
      // 跳過條件（含編輯模式不回寫——interaction blackout 只蓋得住「使用者打字引發」的
      // mutation，第三方 framework 背景 mutation 進到這裡會把使用者編輯內容整段蓋掉）
      // 與每秒 sweep 共用 guardRestoreOne；這條的限頻是上面的 200ms cooldown
      if (!guardRestoreOne(target, { capped: false })) continue;
      _justRestoredAt.set(target, now);
      restored++;
    }
    if (restored > 0) {
      SK.sendLog('info', 'guard', `mutation-driven restore: ${restored} segments`);
    }
  }
  SK._restoreOnInnerMutation = restoreOnInnerMutation;

  /**
   * 子層 element 寫進 STATE.translatedHTML 後,把所有「contains(el)」的 ancestor 的
   * savedHTML 同步更新成當下最新 innerHTML。
   *
   * Why:Content Guard sweep 會比對每個 STATE.translatedHTML key 的 innerHTML 跟
   * savedHTML,不同就強制 `el.innerHTML = savedHTML` 還原。但 fragment inject 完成
   * 時凍結的 savedHTML 含「子段落還沒被 inject 的英文原文」,後續子段落 inject 把
   * 子層改成中文後 ancestor 的 savedHTML 沒同步 → sweep 強制覆寫整個 ancestor,
   * 子層中文被打回 stale 英文,原子層 element 連同 sk attribute 一起被 detach 變孤兒。
   *
   * 真實案例:forum.miata.net showpost 的 postbitcontrol2 (DIV) 同時含主貼文 inline
   * 文字 + BR + 子層 DIV.bbcodestyle > TABLE > TR > TD > DIV (引用區塊)。主貼文走
   * fragment unit、引用區塊走 element unit,fragment 先 inject 凍結 savedHTML 含舊
   * 引文英文,引文 inject 後 sweep 把譯文打回去。
   *
   * 結構性通則(§8):描述「父子層 inject 時序差」的結構特徵,不綁站點 / class。
   * 任何 block-like ancestor 同時被 collectParagraphs 抓成段落 + 子樹中含其他
   * 獨立段落的場景都會踩到(XenForo bbWrapper / Wikipedia 含子標題 / Substack
   * 含內嵌引文 etc)。
   */
  SK.refreshAncestorSavedHTML = function refreshAncestorSavedHTML(el) {
    if (!STATE.translatedHTML || STATE.translatedHTML.size === 0) return;
    if (!el || !el.parentNode) return;
    // 2026-09-14 批次 7：原本每次呼叫掃整張 translatedHTML（O(N) 對每個 key 跑 contains），
    // A7 注入每個 node 都呼叫一次 → O(N²)。「map 內包含 el 的 key」= el 的祖先中有進 map 的
    // 那些，改沿 parentNode 鏈查 map（O(depth)）。contains 不跨 shadow boundary，parentNode
    // 走到 ShadowRoot 後為 null，集合相同。
    const ancestors = [];
    let a = el.parentNode;
    while (a) {
      if (STATE.translatedHTML.has(a)) ancestors.push(a);
      a = a.parentNode;
    }
    for (const ancestor of ancestors) {
      STATE.translatedHTML.set(ancestor, ancestor.innerHTML);
    }
  };

  /**
   * 決定 SPA rescan 完成後該顯示哪種 toast(或不顯示)。
   *
   * Why:framework re-render 同一段譯後內容(典型 YouTube hover description)觸發
   * SPA rescan 走 cache 路徑 reapply 譯文,這個 inject 是 0 API 成本——但若仍跳
   * 「已翻 N 段新內容」success toast,使用者會誤以為又花了 token。純 cache hit 場景
   * 應 silent(把 loading toast 藏掉、不顯示 success toast),使用者看到內容回到中文
   * 就是足夠回饋。
   *
   * @param {{ done: number, failedCount: number, pageUsage: { cacheHits?: number } | null, totalRequested: number, isTinyRescan?: boolean }} args
   * @returns {{ type: 'silent' } | { type: 'error', msg: string } | { type: 'success', msg: string }}
   */
  // isConvert：本頁是簡繁本地轉換（STATE.translationContext.provider === 'opencc-local'），rescan 新內容
  // 也是字典轉換而非 LLM——文案用 zhConvert* 系列，避免「翻譯新內容」讓使用者以為打了 API（2026-09-14）
  function pickRescanToast({ done, failedCount, pageUsage, totalRequested, isTinyRescan, isConvert = false }) {
    if (failedCount > 0) {
      return { type: 'error', msg: SK.t('toast.rescanPartialFailed', { failed: failedCount, total: totalRequested }) };
    }
    // v1.9.27:tiny rescan(1-2 unit 且 < 200 char)走靜默路徑。X / Threads / Reddit
    // 邊滑邊 lazy mount link card / OG preview / 推文 metadata 一直觸發迷你 rescan,
    // 真彈 toast「已翻 1 段新內容」對體感雜訊極差(SPEC-PRIVATE §25.20.6)。
    if (isTinyRescan) return { type: 'silent' };
    // v1.9.8: silent 條件從「全部 cache hit」放寬到「有任何 cache hit」。
    // SPA rescan 是 scroll / lazy-load 被動觸發,使用者沒按按鈕、沒期待 toast 回饋;
    // 在 X / Reddit / Threads 等虛擬化 timeline 場景 mount/unmount 同段推文常產出
    // 「2 hit + 1 miss」這類混合,逐段 toast 噪音化。pageUsage.cacheHits > 0 暗示
    // 「使用者之前翻過部分內容、現在的 rescan 主要在 reuse 舊資料」,silent 合適。
    // pageUsage.cacheHits === 0 才是真正「全新翻 N 段」場景,保留 success toast 通知。
    const hasAnyCacheHit = pageUsage && pageUsage.cacheHits > 0 && done > 0;
    if (hasAnyCacheHit) return { type: 'silent' };
    return { type: 'success', msg: isConvert ? SK.t('toast.zhConvertRescanDone', { done }) : SK.t('toast.rescanDone', { done }) };
  }
  SK._pickRescanToast = pickRescanToast;

  /** 從 unit 提取原始文字（用於 seen-text 去重）——實作在 content-ns.js SK.unitText（單一資料源，
   *  與 hasSubstantialUntranslated 共用；2026-10-07 批次 6 §4.3 搬出） */
  const unitText = (unit) => SK.unitText(unit);

  // v1.10.15:把「cap 到 MAX_UNITS + 標記 seen」抽成純函式,鎖住一條 invariant——
  // 「被 cap 丟掉的 overflow unit 絕不可被標進 seenTexts」。
  // 原 bug:rescan 先把「全部找到的 unit」標 seen,再 slice 到 MAX_UNITS。當一次
  // collectParagraphs 抓到 > 50 個(典型:YouTube 留言批次 lazy-load,一次進來 64 則),
  // 被 slice 丟掉的 14 則已經在 seenTexts 內 → 後續 rescan 被 isSeenTextRecent 擋住
  // 30s TTL → 使用者停止捲動後那批永遠不翻,造成留言區交錯漏翻。
  // 改成只把「本輪實際要翻的 ≤MAX_UNITS 個」標 seen;overflow 不標,下一輪 rescan
  // 仍能重新收進來。
  function capUnitsAndMarkSeen(units, now) {
    const capped = units.length > SK.SPA_OBSERVER_MAX_UNITS;
    const kept = capped ? units.slice(0, SK.SPA_OBSERVER_MAX_UNITS) : units;
    kept.forEach(unit => spaObserverSeenTexts.set(unitText(unit), now));
    return { kept, capped };
  }
  SK._capUnitsAndMarkSeen = capUnitsAndMarkSeen;

  async function spaObserverRescan() {
    spaObserverDebounceTimer = null;
    if (!STATE.translated) {
      SK.sendLog('info', 'spa', 'SPA rescan fired but STATE.translated=false, skipping');
      return;
    }
    // v1.8.5: 「只翻文章開頭」啟用時,SPA observer 偵測到新內容也不翻 — 使用者明確只想要文章開頭。
    if (STATE.partialModeActive) {
      SK.sendLog('info', 'spa', 'partialMode: skip SPA observer rescan');
      return;
    }
    spaObserverRescanCount++;
    // review B8:每輪 rescan 順掃 seenTexts 過期 entry,長 session Map 不無上限成長
    sweepExpiredSeenTexts(Date.now());

    let newUnits = SK.collectParagraphs();
    // 批次 8 A7:scoped 補收——以佇列節點為 root + includeRoot 跑 collectParagraphs,
    // 繞過「已翻譯容器」層 REJECT(佇列見 onSpaObserverMutations)
    if (_scopedRescanRoots.size > 0) {
      const roots = [..._scopedRescanRoots];
      _scopedRescanRoots.clear();
      const seenEls = new Set(newUnits.map((u) => u.el));
      let scopedAdded = 0;
      for (const root of roots) {
        if (!root.isConnected) continue;
        if (root.hasAttribute('data-shinkansen-translated')) continue; // 已被前輪處理
        // 標記已被清(restore / SPA reset / reconcile)→ 一般 collect 抓得到,避免重複
        if (!root.parentElement?.closest?.('[data-shinkansen-translated]')) continue;
        if (roots.some((r) => r !== root && r.contains && r.contains(root))) continue; // 巢狀 root 只走外層
        let scoped = [];
        try { scoped = SK.collectParagraphs(root, null, { includeRoot: true }) || []; } catch (_) { /* scoped root 異常不擋主 rescan */ }
        for (const u of scoped) {
          if (u.el && seenEls.has(u.el)) continue;
          if (u.el) seenEls.add(u.el);
          newUnits.push(u);
          scopedAdded++;
        }
      }
      if (scopedAdded > 0) {
        SK.sendLog('info', 'spa', 'A7 scoped rescan: 已翻譯容器內晚載內容補收', { roots: roots.length, units: scopedAdded });
      }
    }
    if (STATE.translatedMode === 'dual' && SK.consolidateDualInlineUnits) {
      newUnits = SK.consolidateDualInlineUnits(newUnits);
    }
    if (newUnits.length === 0) {
      SK.sendLog('info', 'spa', `SPA rescan #${spaObserverRescanCount}: collectParagraphs returned 0 units (all already attribute-marked or filtered)`);
      return;
    }

    // by-text reuse:對 element unit 用原 textContent 查 STATE.translatedHTMLByText,命中
    // 直接 reuse 既有譯文 inject 進新 element + 加 attribute + 補 STATE.translatedHTML,
    // 從 newUnits 移除。修「Twitter / Reddit / Threads virtualization unmount + remount 全新
    // element 重翻」bug。0 API 成本,且譯文跟初翻一致(避免 cache miss 重打 API 譯文略差)。
    {
      const { reused, remaining } = SK.spaByTextReuse(newUnits);
      if (reused.length > 0) {
        SK.sendLog('info', 'spa', `SPA rescan #${spaObserverRescanCount}: by-text reuse ${reused.length} units (no API call)`);
      }
      newUnits = remaining;
      if (newUnits.length === 0) {
        SK.sendLog('info', 'spa', `SPA rescan #${spaObserverRescanCount}: all units served from by-text cache, no API`);
        return;
      }
    }

    // v1.2.1: 過濾掉 TTL 內已翻譯過的文字,防止頁面 widget 週期性重設 DOM 造成無限迴圈。
    // TTL 過期允許重 inject(典型場景:YouTube hover 把譯文抹回原文後使用者重 hover)。
    newUnits = newUnits.filter(unit => !isSeenTextRecent(unitText(unit)));
    if (newUnits.length === 0) {
      SK.sendLog('info', 'spa', 'SPA observer rescan: all units already seen in this session, skipping');
      return;
    }
    // 在翻譯前先記錄,防止注入自身觸發的 mutation 再次進入迴圈;TTL 內第二次出現會被擋住。
    // v1.10.15:cap 與標記 seen 順序修正——只把「本輪實際要翻的 ≤MAX_UNITS 個」標進
    // seenTexts(見 capUnitsAndMarkSeen),overflow 不標,留給下一輪 rescan。
    const now = Date.now();
    const totalFound = newUnits.length;
    const { kept, capped } = capUnitsAndMarkSeen(newUnits, now);
    newUnits = kept;
    if (capped) {
      SK.sendLog('warn', 'spa', 'SPA observer rescan capped', { found: totalFound, cap: SK.SPA_OBSERVER_MAX_UNITS });
      // overflow 沒標 seen,但下一輪 rescan 仍要靠 mutation 觸發;使用者已停止捲動時
      // 無新 mutation → overflow 卡住不翻。主動再 arm 一次 rescan 把剩下的接住
      // (本輪 50 則注入完成 + 下一輪 collectParagraphs 會重新抓到那些未標記的 element)。
      armSpaObserverRescan();
    }

    SK.sendLog('info', 'spa', `SPA observer rescan #${spaObserverRescanCount}`, { newUnits: newUnits.length });
    // 延後顯示 loading toast,避開「cache hit 場景 streaming fast path < 50ms 完成 silent」
    // 造成的 flash:timer 在 translateUnits 結束時 clearTimeout 取消;真送 API 通常 >
    // delay 才會 fire 顯示。
    //
    // v1.9.27:「tiny rescan 不彈 loading toast」— X 滑到串尾,X 對推文內嵌的 link
    // card / OG preview / 推文 metadata 等小元素 lazy mount 進 DOM,SPA observer 抓到
    // 1 個 < 100 char 的新 unit 送 API,toast「翻譯新內容 1/1 18 秒」對使用者體感雜訊
    // 極差(SPEC-PRIVATE §25.20.6)。tiny rescan(1-2 unit 且總字數 < 200)走靜默翻譯
    // 不彈 loading toast;翻完成功才彈 success(2s 自動消)。
    //
    // v1.9.27:delay 從 200ms → 800ms(SPEC-PRIVATE §25.20.7)。原 200ms 對「純 cache
    // hit」夠快但對「混合 cache + 1 API」仍會 flash 顯示 loading toast。Jimmy 要求
    // 「cache 的內容不顯示 toast」。延長到 800ms 把「混合 cache + 1 API 短譯文」這類
    // 場景也涵蓋(SW cache lookup + 1 短 API call 通常 < 800ms)。純 API 翻 3+ 段才會
    // 撐到 800ms 後彈 loading toast 給 user 看進度。Trade-off:純 API 但很快(< 800ms)
    // 完成的 rescan 也不彈 loading,user 看到內容變中文足夠回饋。
    const totalChars = newUnits.reduce((sum, u) => sum + (unitText(u).length || 0), 0);
    const isTinyRescan = newUnits.length <= 2 && totalChars < 200;
    // v1.9.28:loading toast 改成「lazy fire on first onProgress」。
    // Why:原 800ms 後無條件 showToast('loading', '0/N', startTimer) 在 SW sleep /
    // stream hang case → 0/N 永遠不變、timer 一路跑到 timeout(8s 仍嫌長)。
    // 改成只有 onProgress 真的有進度進來時才彈,沒進度進來(SW 沒回應)→
    // 完全不彈 toast → silent timeout 8s 後悄悄收場,user 體感無干擾。
    let loadingShown = false;
    // 簡繁本地轉換頁的 rescan 用獨立文案（不使用 AI），見 pickRescanToast 註解
    const isConvertRescan = STATE.translationContext?.provider === 'opencc-local';
    const rescanProgressText = (d, t) => (isConvertRescan
      ? SK.t('toast.zhConvertNew', { done: d, total: t })
      : SK.t('toast.translateNew', { done: d, total: t }));
    const tryShowLoadingToast = (d, t) => {
      if (loadingShown || isTinyRescan) return;
      loadingShown = true;
      SK.showToast('loading', rescanProgressText(d, t), { progress: d / t, startTimer: true });
    };
    // v1.9.28:onProgress race guard。await return / catch 後 set true,後續
    // SW 殘留 STREAMING_PROGRESS message 觸發的 onProgress 不再蓋 success/error toast。
    let _progressClosed = false;
    // v1.9.28:總體 8s timeout 兜底。Root cause:MV3 SW 30s idle 後 sleep,sleep 期間
    // in-flight stream.donePromise 等不到 STREAMING_DONE message 永遠 pending,
    // 用戶看到「翻譯新內容 0/4 8 分 40 秒」這種 toast 卡死。
    // 8s 涵蓋 Gemini stream typical firstChunk 1.2s + response ~5s(SPEC-PRIVATE
    // §25.20.4),正常 rescan 不誤殺;SW sleep / stream hang 異常 case 最多 8s
    // toast 就 silent hide,user 體感「過去了沒翻到」遠優於「卡 30 秒進度 0」。
    // timeout → silent hide toast,不彈 error(避免假錯誤打擾);user 滑回該 viewport
    // 時下一次 SPA mutation 會重新 trigger rescan,by-text reuse 命中即可補上譯文。
    const _RESCAN_TIMEOUT_MS = 8000;
    // 逾時 timer 留 handle，翻譯先結束（成功或失敗）時清掉——不清的話每輪 rescan 都留一個
    // 8 秒後才觸發、結果沒人看的 timer
    let _rescanTimeoutTimer = null;
    try {
      const { done, failures, pageUsage } = await Promise.race([
        SK.translateUnitsByProvider(newUnits, {
          onProgress: (d, t) => {
            if (_progressClosed) return;
            // v1.9.28:lazy fire loading toast,只有真的有進度進來才彈
            tryShowLoadingToast(d, t);
            // toast 已 show 後持續 update progress
            if (loadingShown) {
              SK.showToast('loading', rescanProgressText(d, t), { progress: d / t });
            }
          },
        }),
        new Promise((_, rej) => {
          _rescanTimeoutTimer = setTimeout(() => rej(new Error('SK_RESCAN_TIMEOUT')), _RESCAN_TIMEOUT_MS);
        }),
      ]);
      _progressClosed = true;
      clearTimeout(_rescanTimeoutTimer);
      if (!STATE.translated) return;
      if (done > 0) {
        SK.sendLog('info', 'spa', `SPA observer rescan #${spaObserverRescanCount} done`, { done, failures: failures.length });
        const failedCount = failures.length;
        const decision = pickRescanToast({ done, failedCount, pageUsage, totalRequested: newUnits.length, isTinyRescan, isConvert: isConvertRescan });
        if (decision.type === 'silent') {
          // loading toast 從未顯示就直接 silent;只有當它已 fire 才需 hideToast
          if (loadingShown) SK.hideToast();
        } else if (decision.type === 'error') {
          SK.showToast('error', decision.msg, { stopTimer: true });
        } else {
          SK.showToast('success', decision.msg, { progress: 1, stopTimer: true, autoHideMs: 2000 });
        }
      }
    } catch (err) {
      _progressClosed = true;
      clearTimeout(_rescanTimeoutTimer);
      if (err.message === 'SK_RESCAN_TIMEOUT') {
        // SW sleep / stream hang 兜底:silent hide,不彈 error toast(假錯誤體感差)。
        // 下一次 SPA mutation 觸發 rescan + by-text reuse 命中可補上。
        // 注意(批次 8 B9):這裡只收 toast、不 abort 底層 translateUnitsByProvider——
        // race 輸掉的那條 run 仍在跑,之後 settle 時 _progressClosed 已 true 不會再動
        // toast;結果若成功仍會注入(晚到的譯文照上,無害)。診斷 log 時別把「timeout」
        // 誤讀成「該輪翻譯已被取消」。
        SK.sendLog('warn', 'spa', `SPA rescan ${_RESCAN_TIMEOUT_MS / 1000}s timeout, silent hide`, { units: newUnits.length });
        if (loadingShown) SK.hideToast();
      } else {
        SK.sendLog('warn', 'spa', 'SPA observer rescan failed', { error: err.message });
        SK.showToast('error', SK.t('toast.translateNewFailed', { error: err.message }), { stopTimer: true });
      }
    }
  }

  // ─── 頁面離開時取消進行中的翻譯 ──────────────────────
  // 掛 pagehide 而不是 beforeunload：beforeunload 只代表「頁面可能要離開」，點下載連結、
  // 「要離開這個網站嗎？」選留下時都會觸發但頁面沒走——在那裡取消會把已注入的譯文整頁還原、
  // 跳「已取消」，已送出的批次照樣計費。pagehide 是頁面真的被換掉（或進上一頁快取）才觸發
  window.addEventListener('pagehide', () => {
    if (STATE.translating && STATE.abortController) {
      STATE.abortController.abort();
    }
  });

})(window.__SK);
