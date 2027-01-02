// popup.js — 工具列面板邏輯

import { browser } from '../lib/compat.js';
import { formatBytes, formatTokens, formatUSD, formatMoney, resolveDisplayCurrency } from '../lib/format.js';
import { getCachedRate, FALLBACK_USD_TWD_RATE } from '../lib/exchange-rate.js';
import { RELEASE_HIGHLIGHT_KEYS } from '../lib/release-highlights.js';
import { shouldShowWelcomeNotice } from '../lib/welcome-notice.js';
import { isWorthNotifying, buildUpdateDownloadUrl } from '../lib/update-check.js';
import { IS_MAS_BUILD, IS_IOS_BUILD } from '../lib/distribution.js';
import { isTouchScreenDevice } from '../lib/platform.js';
import { pickPopupSlot, presetsRequireGemini, TARGET_LANGUAGES, DEFAULT_SETTINGS } from '../lib/storage.js';
import { saveToInstapaper, buildInstapaperPayload } from '../lib/instapaper.js'; // 送到 Instapaper

// 懸浮按鈕的「功能選單」會把本 popup 以 iframe 嵌進網頁當頁內浮層（src 帶 ?panel=1）。
// 嵌入頁無法自關（window.close 無效）→ 改 postMessage 通知外層 content script 收掉浮層；
// 真正的工具列 popup（非 panel）維持原本 window.close()。
const IS_PANEL = (() => {
  try { return new URLSearchParams(location.search).get('panel') === '1'; }
  catch (_e) { return false; }
})();
function closePopup() {
  if (IS_PANEL) {
    try { window.parent.postMessage({ type: 'shinkansen-close-panel' }, '*'); } catch (_e) {}
    return;
  }
  window.close();
}
// panel 浮層模式：回報內容高度給外層 content script，讓 iframe 收緊到內容高度（不留白）。
// 內容變動（banner 展開 / usage 載入）時用 ResizeObserver 重報。非 panel（原生 popup）no-op。
if (IS_PANEL) {
  // 用 body 量內容高度（documentElement.scrollHeight 會被 iframe viewport 高度撐住、量不到
   // 真實內容；body 高度才是內容本身）。
  const postPanelSize = () => {
    try {
      const rect = document.body.getBoundingClientRect();
      const h = Math.ceil(rect.height);
      // 一併回報內容寬度，讓外層 iframe 收緊到 popup 實際寬（桌面 280px），不留左右白邊。
      const w = Math.ceil(rect.width);
      window.parent.postMessage({ type: 'shinkansen-panel-size', height: h, width: w }, '*');
    } catch (_e) {}
  };
  window.addEventListener('load', postPanelSize);
  if (window.ResizeObserver) {
    try { new ResizeObserver(postPanelSize).observe(document.body); } catch (_e) {}
  }
  setTimeout(postPanelSize, 0);
}

// iOS build（SPEC-PRIVATE §26）。build 屬性 vs 平台屬性分離見 lib/platform.js：
//   - body.runtime-ios（build 屬性，不論 host OS）：iOS 專屬版面
//   - body.runtime-ios-touch（平台屬性，只在真觸控裝置）：popup 撐滿放大。
//     iOS build 可透過「iPhone 與 iPad App 在 Mac 上執行」裝在 macOS，此時要
//     尊重 macOS popover 尺寸 → 不放大。
if (IS_IOS_BUILD) {
  document.body.classList.add('runtime-ios');
  if (isTouchScreenDevice()) {
    document.body.classList.add('runtime-ios-touch');
    // 箱子尺寸（zoom）與寬度撐滿改由 popup.css 全權處理（固定放大檔 zoom 1.35 + 觸控且
    // viewport 已寬時 width:auto,對齊 JRead 實機驗證做法,見 popup.css runtime-ios-touch
    // 區段註解）。這裡只剩字體大小微調：
    //   字體大小（--sk-fz）：大 iPad（12.9"）跟 iPad mini 共用同一個 popover 尺寸（都
    //   ~420pt），但大螢幕檢視距離較遠 → 字看起來偏小。zoom 是整體縮放、改不了「字相對
    //   箱子」的比例,故另用 --sk-fz 只放大可讀文字（popup.css 用 calc 套），箱子尺寸不動。
    //   依螢幕短邊校準：iPad mini（短邊 744）→ 1.0 維持原樣；12.9"（短邊 1024）→ ~1.35。
    //   iPhone（短邊 ≤ 440）算出 < 1 被 clamp 回 1.0 → 不變。用 screen.*（固定值、不隨
    //   orientation 變）。
    const applyIosFontScale = () => {
      const screenMin = Math.min(screen.width || 744, screen.height || 744);
      const fz = Math.min(1.4, Math.max(1.0, 1 + (screenMin - 744) / 800));
      document.body.style.setProperty('--sk-fz', String(fz));
    };
    applyIosFontScale();
    window.addEventListener('resize', applyIosFontScale);
  }
}

// P2 (v1.8.60):i18n. lib/i18n.js 在 popup.html 內以普通 <script> 早於本 module 載入,
// 因此 window.__SK.i18n API 必然存在
const I18N = (typeof window !== 'undefined' && window.__SK && window.__SK.i18n) || null;
const t = (key, params) => (I18N ? I18N.t(key, params, _currentTarget) : key);
let _currentTarget = 'zh-TW'; // init 時讀 storage 覆蓋

// v1.6.5: 把 markdown 風的 **粗體** 標記轉成 <strong>，其他字符做 escapeHtml
function highlightToHtml(s) {
  const esc = String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  return esc
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    // markdown 連結 [text](https://…):先 escape 才轉,href 限 https(防呆——
    // 字串來源是 dev 維護的 i18n dict,非 user input)。iOS 上架泡泡帶商店連結用
    .replace(/\[([^\]]+)\]\((https:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
}

const $ = (id) => document.getElementById(id);
const statusEl = $('status');

async function refreshUsageInfo() {
  try {
    // 讀 displayCurrency + cached rate 決定金額顯示幣值。
    // grand total 走 IndexedDB getStats（與用量明細分頁同源，避免 drift）。
    // v2.0.71：popup 累計費用支援「清除」——實際是顯示基準點重設（usageResetAt，
    // storage.local，與 usage-db 同為裝置本機），只加總基準點之後的紀錄；
    // usage-db 紀錄本身不動,options 用量明細分頁完全不受影響。
    const { usageResetAt } = await browser.storage.local.get('usageResetAt');
    const statsPayload = (typeof usageResetAt === 'number' && usageResetAt > 0)
      ? { from: usageResetAt } : {};
    const [resp, currencyState] = await Promise.all([
      browser.runtime.sendMessage({ type: 'QUERY_USAGE_STATS', payload: statsPayload }),
      readCurrencyState(),
    ]);
    const stats = resp?.ok ? resp.stats : null;
    if (stats) {
      const totalTok = (stats.totalInputTokens || 0) + (stats.totalOutputTokens || 0);
      $('usage-info').textContent = t('popup.usage.value', {
        cost: formatMoney(stats.totalBilledCostUSD || 0, currencyState),
        tokens: formatTokens(totalTok),
      });
    } else {
      $('usage-info').textContent = t('popup.usage.failed');
    }
  } catch {
    $('usage-info').textContent = t('popup.usage.unreadable');
  }
}

// v1.8.41：讀 displayCurrency + cached rate 組成 formatMoney opts
async function readCurrencyState() {
  try {
    const [{ displayCurrency, uiLanguage }, rateInfo] = await Promise.all([
      browser.storage.sync.get(['displayCurrency', 'uiLanguage']),
      getCachedRate(),
    ]);
    // 非繁中介面一律 USD（幣別選項只在繁中介面出現，lib/format.js resolveDisplayCurrency）
    const uiLang = I18N ? I18N.getUiLanguage(uiLanguage || 'auto') : 'zh-TW';
    return { currency: resolveDisplayCurrency(displayCurrency, uiLang), rate: rateInfo?.rate || FALLBACK_USD_TWD_RATE };
  } catch {
    return { currency: 'TWD', rate: FALLBACK_USD_TWD_RATE };
  }
}

async function refreshCacheInfo() {
  try {
    const resp = await browser.runtime.sendMessage({ type: 'CACHE_STATS' });
    if (resp?.ok) {
      $('cache-info').textContent = t('popup.cache.value', {
        count: resp.count,
        bytes: formatBytes(resp.bytes),
      });
    } else {
      $('cache-info').textContent = t('popup.cache.failed');
    }
  } catch {
    $('cache-info').textContent = t('popup.cache.unreadable');
  }
}

// 頂層 frame 目前是否在編輯譯文模式（GET_STATE / TOGGLE_EDIT_MODE 的回應更新）
let _editing = false;

// 主要按鈕對應的那組預設要用 Gemini、但還沒設 API Key：按了也翻不了，主要按鈕直接
// 變成「設定 API Key」入口（頁面已有譯文時仍維持「顯示原文」，還原不需要 Key）
let _needsApiKeyForButton = false;
function setIdleTranslateButton(btn) {
  if (_needsApiKeyForButton) {
    btn.textContent = t('popup.action.setupApiKey');
    btn.dataset.mode = 'setup';
  } else {
    btn.textContent = t('popup.action.translate');
    btn.dataset.mode = 'translate';
  }
}

async function refreshTranslateButton() {
  // 詢問 content script 目前是否已翻譯，動態切換按鈕標籤
  const btn = $('translate-btn');
  const editBtn = $('edit-btn');
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) return;
    // frameId 0：只問頂層 frame。不指定會廣播到所有 frame，iframe 先回應就拿到它的狀態
    const resp = await browser.tabs.sendMessage(tab.id, { type: 'GET_STATE' }, { frameId: 0 });
    // translated = 下一次按是還原；injected = 頁面有譯文可編輯。兩者在「只被簡繁自動轉換 /
    // 懸停翻譯處理過、還有未翻內容」的頁面上不同：按鈕是「翻譯本頁」，但已注入的段落仍可編輯
    if (resp?.translated) {
      btn.textContent = t('popup.action.restore');
      btn.dataset.mode = 'restore';
    } else {
      setIdleTranslateButton(btn);
    }
    // v1.0.3: 有譯文時顯示編輯按鈕
    if (resp?.translated || resp?.injected) {
      editBtn.hidden = false;
      _editing = !!resp?.editing;
      editBtn.textContent = resp?.editing ? t('popup.action.editDone') : t('popup.action.editStart');
    } else {
      editBtn.hidden = true;
    }
  } catch {
    // 頁面尚未注入 content script (例如 chrome:// 頁、剛 reload extension)
    // 維持預設「翻譯本頁」即可
    setIdleTranslateButton(btn);
    editBtn.hidden = true;
  }
}

async function refreshShortcutHint() {
  // v1.4.13: popup 按鈕觸發 TOGGLE_TRANSLATE 訊息，content.js 將其映射為 preset slot 2（Flash Lite，主要預設）。
  // 所以這裡讀「主要預設」的當前鍵位顯示。
  // v1.8.19: 主要預設 command id 改為 translate-preset-0（字典序保證 chrome://extensions/shortcuts 顯示在最上）
  const el = $('shortcut-hint');
  if (!el) return;
  // iOS build 真觸控裝置：主要觸發是多指輕點（= 主要預設完整 toggle，
  // content-touch.js），提示改顯示手勢而非鍵盤快速鍵（接實體鍵盤時
  // Alt+S 照常可用，options 快速鍵 section 有完整說明）。指數跟 options 的
  // touchGestureFingers（3 | 4）走；手勢關閉時退回顯示鍵盤快速鍵。
  // iOS build 跑在 Mac（無觸控）時不走這條 → fall through 顯示鍵盤快速鍵，
  // 尊重 macOS 特性（見 lib/platform.js）。
  if (IS_IOS_BUILD && isTouchScreenDevice()) {
    let gestureOn = true;
    let fingers = 4;
    try {
      const s = await browser.storage.sync.get(['fourFingerGesture', 'touchGestureFingers']);
      gestureOn = s.fourFingerGesture !== false;
      if (s.touchGestureFingers === 3) fingers = 3;
    } catch { /* storage 失效時保守用預設 */ }
    if (gestureOn) {
      el.textContent = t(fingers === 3 ? 'popup.shortcut.iosTouch3' : 'popup.shortcut.iosTouch4');
      return;
    }
  }
  try {
    const cmds = await browser.commands.getAll();
    const cmd = cmds.find((c) => c.name === 'translate-preset-0');
    const shortcut = cmd?.shortcut?.trim();
    if (shortcut) {
      // Mac 上把 "Alt+S" 顯示成 "⌥S"（Option 不是 Alt），與設定頁 recorder 一致；
      // 非 Mac（Windows / Linux）保持 "Alt+S"。Safari 回 "Alt+S"，Chrome Mac 多已回
      // "⌥S"（不變）。lib/shortcut-utils.js 的 macifyCommandShortcut 為單一來源。
      const isMac = /Mac/i.test((typeof navigator !== 'undefined' && navigator.platform) || '');
      const SC = (typeof window !== 'undefined' && window.__SKShortcuts) || null;
      const display = SC ? SC.macifyCommandShortcut(shortcut, isMac) : shortcut;
      el.textContent = t('popup.shortcut.value', { shortcut: display });
    } else {
      // 使用者可能在 chrome://extensions/shortcuts 清掉了快捷鍵
      el.textContent = t('popup.shortcut.unset');
    }
  } catch {
    // browser.commands 不可用時靜默留白，不要顯示錯誤
    el.textContent = '';
  }
}

// v1.6.5: welcome banner「知道了」按鈕——標記 welcomeNotice.dismissed=true 永久關閉
document.addEventListener('click', async (e) => {
  if (!e.target.closest('#welcome-banner-dismiss')) return;
  e.preventDefault();
  try {
    await browser.runtime.sendMessage({ type: 'WELCOME_NOTICE_DISMISSED' });
    $('welcome-banner').hidden = true;
    $('update-dot').hidden = true; // 紅點也清掉（除非還有 update-banner，但 welcome 顯示時 update 沒顯示）
  } catch (err) {
    console.error('[shinkansen] welcome-banner dismiss failed', err);
  }
});

// iOS 上架提示 × ——寫 sync 旗標永久關閉(跨裝置同步,不再顯示)
document.addEventListener('click', async (e) => {
  if (!e.target.closest('#ios-promo-dismiss')) return;
  try {
    $('ios-promo-banner').hidden = true;
    await browser.storage.sync.set({ iosPromoDismissed: true });
  } catch (err) {
    console.error('[shinkansen] ios-promo dismiss failed', err);
  }
});

// v1.6.3: 用 document-level event delegation 處理 update banner 點擊，
// 不依賴 init() async timing 也不靠 a-tag navigate 行為——任何時候 button 出現在
// DOM 都能 click 觸發。click handler 內臨時讀 storage 拿 release URL，最穩固。
//
// Safari macOS 分支(路徑 A 半鍵更新):直接 navigate 到 .pkg 下載 URL,
// 觸發瀏覽器下載(Developer ID 簽 + 公證的 pkg),省掉「開 release page → 找
// asset 連結」兩步,使用者下載完雙擊 pkg 即可重裝。其他 platform 維持開
// release page,讓使用者選要下載哪個 asset。
// 偵測:safari-web-extension:// = Safari(macOS)。註:未來 iOS Safari 上架後
// 同一 scheme 也會 match,但 iOS 不裝 .pkg,屆時需加 `os==='mac'` 守衛。
document.addEventListener('click', async (e) => {
  if (!e.target.closest('#update-banner')) return;
  e.preventDefault();
  try {
    const { updateAvailable } = await browser.storage.local.get('updateAvailable');
    const isSafari = browser.runtime.getURL('').startsWith('safari-web-extension://');
    // URL 規則單一資料源：lib/update-check.js buildUpdateDownloadUrl(options banner 同用)
    const url = buildUpdateDownloadUrl(updateAvailable, isSafari);
    await browser.tabs.create({ url });
    closePopup();
  } catch (err) {
    console.error('[shinkansen] update-banner click failed', err);
  }
});

// init 要用到的 storage key：開啟時各一次讀齊（sync / local 並行），不逐項往返。
// 新增 init 階段要讀的設定時加進這兩張表，不要在 init 內另外 await 一次 storage
const INIT_SYNC_KEYS = [
  'uiLanguage', 'targetLanguage', 'autoTranslate', 'autoConvertZh', 'displayMode', 'translatePresets',
  'disableUpdateNotice', 'iosPromoDismissed', 'glossary', 'instapaperEnabled', 'ytSubtitle',
];
// instapaperToken 在 storage.local（2026-09-11 起，見 storage.js migrateInstapaperTokenIfNeeded）
const INIT_LOCAL_KEYS = ['welcomeNotice', 'updateAvailable', 'apiKey', 'instapaperToken'];

async function init() {
  // 從 manifest 動態讀版本號，避免日後忘記同步
  const manifest = browser.runtime.getManifest();
  $('version').textContent = 'v' + manifest.version;

  // 開啟時要用的設定一次讀齊。原本是 9 次循序往返（介面語言排在第 4 次之後才套用，非繁中
  // 使用者會先看到一瞬間的繁中畫面；翻譯按鈕要等全部讀完才更新）。讀取失敗視為空物件，
  // 各欄位走預設值——popup 仍可操作
  const [syncData, localData] = await Promise.all([
    browser.storage.sync.get(INIT_SYNC_KEYS).catch(() => ({})),
    browser.storage.local.get(INIT_LOCAL_KEYS).catch(() => ({})),
  ]);
  // v0.62 起：autoTranslate 仍走 sync（跨裝置同步），apiKey 改走 local（不同步）
  const {
    autoTranslate = false, displayMode = 'single', translatePresets = [], uiLanguage, targetLanguage,
    autoConvertZh = true, disableUpdateNotice, iosPromoDismissed = false, glossary: gc,
    instapaperEnabled = false, ytSubtitle: ytSubtitleSaved,
  } = syncData || {};
  const { welcomeNotice, updateAvailable, apiKey = '', instapaperToken } = localData || {};

  // 介面語言最先套用——後面所有 t() 與 data-i18n 文字都依它。
  // P2 (v1.8.60): UI 語系獨立於 targetLanguage,讀 uiLanguage('auto' / 三語)後
  // 透過 I18N.getUiLanguage('auto') 解析為 navigator.language 推導值。
  // _currentTarget 現在叫「ui dict 語系」更貼切,變數名沿用
  _currentTarget = I18N ? I18N.getUiLanguage(uiLanguage || 'auto') : 'zh-TW';
  if (I18N) I18N.applyI18n(document, _currentTarget);
  // 語言就位，顯示內文（套用前由 popup.css 的 html.i18n-pending 隱藏，避免先閃繁中）
  document.documentElement.classList.remove('i18n-pending');

  // v1.6.5: welcome banner（CWS 剛升級）優先於 update banner（GitHub 有新版）顯示。
  // 兩者互斥——CWS 自動升級後使用者不需要看「有新版可下載」（已在最新），看「歡迎升級」即可；
  // unpacked 使用者沒 onInstalled update 事件，看到的是黃色 update banner。
  let welcomeShown = false;
  let welcomeVersion = null;
  // AMO source review: RELEASE_HIGHLIGHT_KEYS 對應 lib/i18n.js 內 dev hardcoded 的
  // 譯文字串（見 lib/release-highlights.js），highlightToHtml 是本檔內的安全
  // markdown-to-html 轉換（**bold** → <strong>、[text](https://…) → <a>），無 user input。
  // 語系切換 callback 也用這支重渲染
  const renderWelcomeBullets = () => {
    if (!welcomeShown) return;
    $('welcome-banner-title').textContent = t('popup.banner.welcome', { version: welcomeVersion });
    $('welcome-bullets').innerHTML = RELEASE_HIGHLIGHT_KEYS
      .map(k => `<li>${highlightToHtml(t(k))}</li>`)
      .join('');
  };
  try {
    const decision = shouldShowWelcomeNotice(welcomeNotice, manifest.version);
    if (decision.removeStale) {
      // 過期殘留（不同 minor 系列）→ 清除避免日後誤顯示（不等它完成）
      browser.storage.local.remove('welcomeNotice').catch(() => {});
    } else if (decision.show) {
      welcomeShown = true;
      welcomeVersion = welcomeNotice.version;
      $('update-dot').hidden = false;
      $('welcome-banner').hidden = false;
      renderWelcomeBullets();
    }
  } catch { /* 略 */ }

  // v1.6.1: 更新提示 — 有新版時顯示版本紅點 + banner（welcome 顯示時跳過）
  // MAS build:整段跳過 — defense in depth,即使 storage 殘留舊 updateAvailable
  // 也不錯顯 banner(checkForUpdate 已在 update-check.js 內 MAS gate,正常不會
  // 寫入 storage,但若使用者從 Developer ID 切換到 MAS 安裝,storage 可能殘留)。
  if (!welcomeShown && !IS_MAS_BUILD && disableUpdateNotice !== true) {
    try {
      // v1.6.5: belt-and-suspenders — banner 顯示前再次驗 storage.version 真的 >
      // 當前 manifest.version。即使 storage 殘留 stale 資料（例如之前測試殘留、
      // update-check 還沒跑、或 fetch 失敗未清），UI 層也不會錯誤顯示「有新版」
      // 然後跳到自身版本的 release 頁。
      if (updateAvailable && updateAvailable.version && updateAvailable.releaseUrl
          && isWorthNotifying(updateAvailable.version, manifest.version)) {
        $('update-dot').hidden = false;
        const banner = $('update-banner');
        banner.hidden = false;
        $('update-banner-version').textContent = t('popup.banner.updateNoticeVersion', {
          newVersion: updateAvailable.version,
          currentVersion: manifest.version,
        });
      }
    } catch { /* 資料異常就略過 */ }
  }

  $('auto').checked = autoTranslate;

  // 翻譯目標語言 picker(saved 不在合法集合 → 走 DEFAULT_SETTINGS.targetLanguage,
  // 跟 options 載入相同 fallback)。targetLanguage 是總 switch,影響所有翻譯路徑,
  // 切了立刻寫 storage(下方 change handler),不需要按「儲存」按鈕。
  if ($('targetLanguage')) {
    const tl = (typeof targetLanguage === 'string' && TARGET_LANGUAGES.includes(targetLanguage))
      ? targetLanguage : DEFAULT_SETTINGS.targetLanguage;
    $('targetLanguage').value = tl;
    _updateAutoConvertZhRow(tl);
  }
  $('auto-convert-zh-toggle').checked = autoConvertZh === true;

  // iOS 上架提示 banner:iOS build 不顯示;使用者按 × 後(sync.iosPromoDismissed)永久關閉。
  // href 依 UI 語系決定 storefront(語系切換 callback 內同步更新)
  $('ios-promo-banner').hidden = IS_IOS_BUILD || iosPromoDismissed === true;
  if (I18N?.iosAppStoreUrl) $('ios-promo-link').href = I18N.iosAppStoreUrl(_currentTarget);

  // 訂閱 storage.uiLanguage 變動
  if (I18N) {
    I18N.subscribeUiLanguageChange((newUi /* , newPref */) => {
      _currentTarget = newUi || 'zh-TW';
      I18N.applyI18n(document, _currentTarget);
      if (I18N.iosAppStoreUrl) $('ios-promo-link').href = I18N.iosAppStoreUrl(_currentTarget);
      renderWelcomeBullets();
      // 動態欄位重新整理(cache / usage / button label / shortcut)
      refreshCacheInfo();
      refreshUsageInfo();
      refreshTranslateButton();
      refreshShortcutHint();
    });
  }
  // v1.8.60: _currentTarget ready 後才呼叫 refreshShortcutHint(#shortcut-hint 沒掛 data-i18n、
  // 由 JS 動態設 textContent,語系沒就緒就呼叫會黏上繁中字串,applyI18n 救不回)。
  refreshShortcutHint();

  // v1.5.0: 顯示模式 toggle 初始狀態
  setDisplayModeButtons(displayMode === 'dual' ? 'dual' : 'single');

  // v0.73: 術語表一致化開關（sync 的 glossary.enabled）
  $('glossary-toggle').checked = gc?.enabled ?? false;

  // 送到 Instapaper：只有「已啟用且已連結」才顯示按鈕
  $('send-to-instapaper-btn').hidden = !(instapaperEnabled === true && !!instapaperToken);

  // v1.8.12: 只有當 translatePresets 中有任一 slot 用 Gemini engine 時，才提醒未設 API Key。
  // 使用者若三組 preset 都改成 Google MT / 自訂模型，popup 不再嘮叨他沒填 Gemini Key。
  // 沒 key 時狀態列本身就是入口：點一下直接開設定頁（新使用者第一眼就知道下一步做什麼）
  statusEl.classList.remove('status-cta');
  statusEl.onclick = null;
  if (!apiKey && presetsRequireGemini(translatePresets)) {
    statusEl.textContent = t('popup.status.noApiKey');
    statusEl.style.color = 'var(--c-ff3b30)';
    statusEl.classList.add('status-cta');
    statusEl.onclick = () => $('options-btn').click();
  }
  {
    // 只看主要按鈕實際對應的那組預設：它若是 Google 翻譯 / 自訂模型，沒 Gemini Key 也能翻
    const { popupButtonSlot } = await browser.storage.sync.get('popupButtonSlot');
    const btnSlot = pickPopupSlot(popupButtonSlot);
    const presets = (Array.isArray(translatePresets) && translatePresets.length > 0)
      ? translatePresets : DEFAULT_SETTINGS.translatePresets;
    const btnPreset = presets.find((p) => p && p.slot === btnSlot);
    _needsApiKeyForButton = !apiKey && (!btnPreset || btnPreset.engine === 'gemini');
  }

  // 靜態設定都就位了：動態欄位（快取 / 用量 / 翻譯按鈕狀態）立刻開始查，不等下面的
  // 影片頁字幕開關（那段要問分頁、等 content script 回應）
  refreshCacheInfo();
  refreshUsageInfo();
  refreshTranslateButton();

  // v1.2.12: YouTube 字幕 toggle — 只在 YouTube 影片頁才顯示
  // v1.4.13: toggle 語意從「當前 active 狀態」改為「ytSubtitle.autoTranslate 設定值」，
  // 讓使用者一打開 popup 就看到預設 ON（DEFAULT_SETTINGS.ytSubtitle.autoTranslate=true），
  // 不再因為 content script 尚未啟動 active 就顯示 off 造成「預設沒開」的錯覺。
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    const url = tab?.url || '';
    // /live/<id> 直播分享連結也是 watch 頁本體（v2.0.87，與 content-youtube.js
    // isYouTubePage 同步）
    const isYtWatch = /youtube\.com\/(watch|live\/)/.test(url);
    const isDriveFile = /^https:\/\/drive\.google\.com\/file\//.test(url);
    // 2026-10-19:X 推文頁（content-x.js 字幕翻譯同樣共用 ytSubtitle.autoTranslate）
    const isXStatus = /^https:\/\/(?:[\w-]+\.)?(?:x|twitter)\.com\/[^/]+\/status\/\d+/.test(url);
    if (isYtWatch || isDriveFile || isXStatus) {
      // 三個 toggle 共用同一筆 ytSubtitle（已隨 init 開頭那一次讀齊）
      const ytSubtitle = ytSubtitleSaved || {};
      if (isYtWatch) {
        $('yt-subtitle-row').hidden = false;
        // 沒設定過視為 true（與 DEFAULT_SETTINGS.ytSubtitle.autoTranslate 對齊）
        $('yt-subtitle-toggle').checked = ytSubtitle.autoTranslate !== false;
        // 開關只影響當前分頁 → 顯示本分頁實際狀態；分頁回 null（尚未啟動也沒被手動切過）
        // 或沒回應才維持設定值
        const ytState = await browser.tabs.sendMessage(tab.id, { type: 'GET_SUBTITLE' }, { frameId: 0 })
          .catch(() => null);
        if (typeof ytState?.enabled === 'boolean') $('yt-subtitle-toggle').checked = ytState.enabled;
        // 字幕大小 scale（全平台統一,只在 YouTube 影片頁顯示）。預設 100。
        $('yt-caption-size-row').hidden = false;
        $('yt-caption-size').value = String(ytSubtitle.captionScale ?? 100);
      }
      // commit 5a':Drive 影片 viewer toggle 共用 ytSubtitle.autoTranslate
      // （user 不需要為 Drive 多做設定，跟 YouTube 字幕用同一個開關）
      // Drive / X：開關只影響當前分頁（與 YouTube 同語意），所以顯示「本分頁實際狀態」；
      // 分頁沒回應（content script 尚未就緒）才退回全域設定值
      if (isDriveFile || isXStatus) {
        const toggle = $(isDriveFile ? 'drive-subtitle-toggle' : 'x-subtitle-toggle');
        $(isDriveFile ? 'drive-subtitle-row' : 'x-subtitle-row').hidden = false;
        toggle.checked = ytSubtitle.autoTranslate !== false;
        const tabState = await browser.tabs.sendMessage(tab.id, { type: 'GET_TAB_SUBTITLE' }, { frameId: 0 })
          .catch(() => null);
        if (typeof tabState?.enabled === 'boolean') toggle.checked = tabState.enabled;
      }
      // v2.0.85:字幕雙語對照 toggle 已移除——雙語與否跟隨「顯示模式」(displayMode),
      // content-youtube.js / content-drive.js 由 displayMode === 'dual' 導出
    }
  } catch { /* 非影片頁面，保持 hidden */ }
}

$('translate-btn').addEventListener('click', async () => {
  // v1.8.20: 雙擊防護——點擊期間 disable 按鈕，避免快速連按兩次導致第二次被
  // content.js 解讀為 abort/restore（toggle 行為）
  const btn = $('translate-btn');
  if (btn.disabled) return;
  if (btn.dataset.mode === 'setup') { $('options-btn').click(); return; }
  btn.disabled = true;
  // 批次 8 D9:tabs.query 移進 try——query reject(權限 / 內部頁異常)時原本落在
  // try 區塊外,btn.disabled 永遠不會復原,按鈕永久鎖死
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) { btn.disabled = false; return; }
    const mode = btn.dataset.mode;
    statusEl.textContent = mode === 'restore' ? t('popup.status.restoring') : t('popup.status.translating');
    // v1.6.6: 讀 settings.popupButtonSlot 決定按鈕對應的 preset slot（預設 2 = Flash Lite，主要預設）
    // content.js handleTranslatePreset 自帶 toggle 行為（已翻譯 → 還原 / 翻譯中 → abort / 閒置 → 翻譯）
    const { popupButtonSlot } = await browser.storage.sync.get('popupButtonSlot');
    const slot = pickPopupSlot(popupButtonSlot);
    await browser.tabs.sendMessage(tab.id, { type: 'TRANSLATE_PRESET', payload: { slot } });
    closePopup();
  } catch (err) {
    statusEl.textContent = t('popup.status.cannotRun');
    statusEl.style.color = 'var(--c-ff3b30)';
    btn.disabled = false;
  }
});

$('auto').addEventListener('change', async (e) => {
  await browser.storage.sync.set({ autoTranslate: e.target.checked });
});

// 簡繁自動互轉 toggle:row 只在 target 為中文變體時顯示(其他 target 無互轉方向,
// 顯示只會困惑);開啟後任何偵測為相反變體的頁面於載入 / SPA 導航時自動本地轉換
function _updateAutoConvertZhRow(tl) {
  const row = $('auto-convert-zh-row');
  if (row) row.hidden = !(tl === 'zh-TW' || tl === 'zh-CN');
}

$('auto-convert-zh-toggle').addEventListener('change', async (e) => {
  const enabled = e.target.checked;
  try {
    await browser.storage.sync.set({ autoConvertZh: enabled });
  } catch (err) {
    console.error('[shinkansen] autoConvertZh set failed', err);
  }
  // 立即對當前分頁生效:勾選 → 本頁跑本地轉換;取消 → 還原(僅當本頁是本地轉換結果)
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab?.id) {
      await browser.tabs.sendMessage(tab.id, { type: 'SET_AUTO_CONVERT_ZH', payload: { enabled } }).catch(() => {});
    }
  } catch { /* 非可注入頁面，安靜忽略 */ }
});

// 翻譯目標語言切換 — 立刻寫 storage(content script 下一次翻譯讀新值生效;
// 舊翻譯快取仍保留,使用者可手動清快取重新翻譯)。non-集合值 fallback DEFAULT
// 避免損壞值寫進 storage。
$('targetLanguage').addEventListener('change', async (e) => {
  const v = e.target.value;
  const tl = TARGET_LANGUAGES.includes(v) ? v : DEFAULT_SETTINGS.targetLanguage;
  _updateAutoConvertZhRow(tl);  // 簡繁自動互轉 row 與 target 連動顯示
  try {
    await browser.storage.sync.set({ targetLanguage: tl });
  } catch (err) {
    console.error('[shinkansen] targetLanguage set failed', err);
  }
});

// v1.5.0: 顯示模式切換 toggle
function setDisplayModeButtons(mode) {
  $('mode-single').setAttribute('aria-checked', mode === 'single' ? 'true' : 'false');
  $('mode-dual').setAttribute('aria-checked', mode === 'dual' ? 'true' : 'false');
}

async function changeDisplayMode(mode) {
  setDisplayModeButtons(mode);
  await browser.storage.sync.set({ displayMode: mode });
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab?.id) {
      await browser.tabs.sendMessage(tab.id, { type: 'MODE_CHANGED', mode }).catch(() => {});
    }
  } catch { /* 非可注入頁面，安靜忽略 */ }
}

$('mode-single').addEventListener('click', () => changeDisplayMode('single'));
$('mode-dual').addEventListener('click',   () => changeDisplayMode('dual'));

// v0.73: 術語表一致化開關 — 寫入 browser.storage.sync 的 glossary.enabled
$('glossary-toggle').addEventListener('change', async (e) => {
  try {
    const { glossary: gc = {} } = await browser.storage.sync.get('glossary');
    gc.enabled = e.target.checked;
    await browser.storage.sync.set({ glossary: gc });
  } catch (err) {
    console.error('[Shinkansen] popup: failed to save glossary toggle', err);
  }
});

// v1.2.12: YouTube 字幕翻譯開關
// v1.4.13: toggle 變更時同時更新設定（autoTranslate）+ 通知 content script 立即啟/停
// v1.4.21: popup 顯示（讀 ytSubtitle.autoTranslate 設定值）與點擊動作對齊到同一語意——
// 舊版點擊送 TOGGLE_SUBTITLE，content.js 走「翻面」YT.active；當設定值與 YT.active
// desync（例如使用者手動按 Alt+S 啟動過、或處於 init 800ms 延遲窗口）時，點擊會反向作用。
// 改為送 SET_SUBTITLE { enabled }，content.js 依 enabled 直接決定啟/停/no-op。
// v1.6.23：改為「Option → Popup」單向 sync。popup toggle 變動只通知當前 tab 即時啟 / 停，
// **不寫** storage 避免反向覆蓋 Option 的全域設定。Option 設定影響「下次進 YouTube 頁的預設行為」,
// popup 的勾選只控制「當前 tab」即時狀態。
$('yt-subtitle-toggle').addEventListener('change', async (e) => {
  const enabled = e.target.checked;
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab?.id) {
      await browser.tabs.sendMessage(tab.id, {
        type: 'SET_SUBTITLE',
        payload: { enabled },
      }).catch(() => {});
    }
  } catch (err) {
    statusEl.textContent = t('popup.status.subtitleToggleFailed');
    statusEl.style.color = 'var(--c-ff3b30)';
  }
});

// Drive / X 的字幕開關：與上面 YouTube 同語意——只通知當前分頁即時啟 / 停，**不寫** storage。
// 2026-11-15 前這兩個開關直接寫全域 ytSubtitle.autoTranslate，在 X 關掉會連 YouTube / Drive
// 的自動字幕翻譯一起關。全域預設值只由設定頁管；content-x.js / content-drive.js 收
// SET_TAB_SUBTITLE 改本分頁狀態（設定頁改全域值時仍經 storage.onChanged 即時生效）。
async function _setTabSubtitleFromToggle(e) {
  const enabled = e.target.checked;
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (tab?.id) {
      await browser.tabs.sendMessage(tab.id, {
        type: 'SET_TAB_SUBTITLE',
        payload: { enabled },
      }, { frameId: 0 }).catch(() => {});
    }
  } catch (err) {
    statusEl.textContent = t('popup.status.subtitleToggleFailed');
    statusEl.style.color = 'var(--c-ff3b30)';
  }
}
$('drive-subtitle-toggle').addEventListener('change', _setTabSubtitleFromToggle);
$('x-subtitle-toggle').addEventListener('change', _setTabSubtitleFromToggle);

// 字幕大小 scale change handler（寫 ytSubtitle.captionScale；content-youtube onChanged
// 即時套用 overlay + iOS ::cue,不需 reload 影片頁）
$('yt-caption-size').addEventListener('change', async (e) => {
  const scale = parseInt(e.target.value, 10);
  if (!Number.isFinite(scale)) return;
  try {
    const { ytSubtitle = {} } = await browser.storage.sync.get('ytSubtitle');
    await browser.storage.sync.set({
      ytSubtitle: { ...ytSubtitle, captionScale: scale },
    });
  } catch (err) {
    statusEl.textContent = t('popup.status.captionSizeFailed');
    statusEl.style.color = 'var(--c-ff3b30)';
  }
});

$('options-btn').addEventListener('click', async() => {
  try{
    await browser.runtime.openOptionsPage();
  } catch (e) {
    // 如果 openOptionsPage 不支援（例如 Arc），退而求其次直接開啟 options.html 頁面
    const url = browser.runtime.getURL('options/options.html');
    await browser.tabs.create({ url });
  }
});

$('translate-doc-btn').addEventListener('click', async () => {
  const url = browser.runtime.getURL('translate-doc/index.html');
  await browser.tabs.create({ url });
  closePopup();
});

// ── 送到 Instapaper ──────────────────────────────────────
// 在 popup 直接做 OAuth 簽章 + fetch（避開 iOS 背景 event page 掛起）：
// 向 content 取目前頁面 HTML（含已就地替換的譯文）→ saveToInstapaper。
function instapaperErrText(error) {
  switch (error) {
    case 'AUTH': return t('instapaper.failedAuth');
    case 'NETWORK': return t('instapaper.failedNetwork');
    default: return t('instapaper.failed');
  }
}

$('send-to-instapaper-btn').addEventListener('click', async () => {
  const btn = $('send-to-instapaper-btn');
  btn.disabled = true;
  statusEl.style.color = 'var(--c-86868b)';
  statusEl.textContent = t('instapaper.sending');
  try {
    const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
    if (!tab?.id) throw new Error('no active tab');
    const page = await browser.tabs.sendMessage(tab.id, { type: 'EXTRACT_PAGE_HTML' });
    if (!page?.ok || !page.url) throw new Error(page?.error || 'extract failed');
    // 送出前向 background 要文章摘要。Gemini 呼叫 + usage 記帳集中在 background（與 Alt+I
    // 路徑共用同一個 generateInstapaperSummary，單一資料源不 drift）。best-effort:background
    // 依 instapaperSummaryEnabled + 是否有 Gemini key gate,回 '' 代表不附摘要,書籤照常送。
    let description = '';
    try {
      // 摘要那步會多打一次 Gemini（數秒），顯示獨立狀態避免看起來像卡在「送出中」。
      // 只讀 toggle 當「要不要顯示摘要中」的 UX 訊號,真正 gate（含 Gemini key）仍只在
      // background;toggle 開但沒 key 時 background 會秒回 ''，狀態瞬間翻到送出中。
      const { instapaperSummaryEnabled = true } = await browser.storage.sync.get(['instapaperSummaryEnabled']);
      if (instapaperSummaryEnabled !== false) statusEl.textContent = t('instapaper.summarizing');
      const sres = await browser.runtime.sendMessage({ type: 'SUMMARIZE_FOR_INSTAPAPER', payload: { text: page.text } });
      if (sres?.ok && typeof sres.summary === 'string') description = sres.summary;
    } catch (_) { /* 摘要失敗不擋送出 */ }
    statusEl.textContent = t('instapaper.sending');
    const { instapaperToken, instapaperTokenSecret } =
      await browser.storage.local.get(['instapaperToken', 'instapaperTokenSecret']);
    const payload = buildInstapaperPayload({ url: page.url, html: page.html, title: page.title, description });
    const r = await saveToInstapaper({ token: instapaperToken, tokenSecret: instapaperTokenSecret, payload });
    if (r.ok) {
      statusEl.textContent = t('instapaper.sent');
      statusEl.style.color = 'var(--c-34c759)';
    } else {
      statusEl.textContent = instapaperErrText(r.error);
      statusEl.style.color = 'var(--c-ff3b30)';
    }
  } catch (_) {
    statusEl.textContent = t('instapaper.failed');
    statusEl.style.color = 'var(--c-ff3b30)';
  } finally {
    btn.disabled = false;
  }
});

// v1.6.23:popup 開著時 reactive sync ytSubtitle.autoTranslate（設定頁同步寫 storage 後立即反映）
// popup 通常 click 外面就關閉，但 detached popup window 或極短時間視窗下這條 listener 確保一致
browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync' || !changes.ytSubtitle) return;
  const newVal = changes.ytSubtitle.newValue || {};
  // 同一個 ytSubtitle.autoTranslate 設定同步三個 popup toggle（YouTube / Drive / X 共用）。
  // 只在全域開關本身新舊值不同時才動：三個 toggle 顯示的是「本分頁狀態」，而 ytSubtitle 是
  // 整包寫入——在選單內調字幕大小也會觸發這裡，無條件套用會把剛切的本分頁開關畫回全域值
  const enabled = newVal.autoTranslate !== false;
  const wasEnabled = (changes.ytSubtitle.oldValue || {}).autoTranslate !== false;
  if (enabled !== wasEnabled) {
    $('yt-subtitle-toggle').checked = enabled;
    $('drive-subtitle-toggle').checked = enabled;
    $('x-subtitle-toggle').checked = enabled;
  }
  // 字幕大小 scale 同步
  if (newVal.captionScale != null) $('yt-caption-size').value = String(newVal.captionScale);
});

// v1.0.3: 編輯譯文按鈕
$('edit-btn').addEventListener('click', async () => {
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  if (!tab?.id) return;
  try {
    // 對所有 frame 廣播（iframe 內的譯文一樣可編輯），帶上目標狀態讓各 frame 往同一個方向切；
    // 回應只來自頂層 frame
    const resp = await browser.tabs.sendMessage(tab.id, { type: 'TOGGLE_EDIT_MODE', payload: { force: !_editing } });
    if (resp?.ok) {
      _editing = !!resp.editing;
      $('edit-btn').textContent = resp.editing ? t('popup.action.editDone') : t('popup.action.editStart');
      statusEl.textContent = resp.editing
        ? t('popup.status.editMode', { count: resp.elements })
        : t('popup.status.editEnded');
      statusEl.style.color = resp.editing ? 'var(--c-0071e3)' : 'var(--c-86868b)';
    }
  } catch {
    statusEl.textContent = t('popup.status.editFailed');
    statusEl.style.color = 'var(--c-ff3b30)';
  }
});

// v1.8.41:Firefox popup 內 native confirm() 會被視窗寬度卡住、按鈕被切掉看不見，
// 改用 inline 確認 UI——點「清除快取」→ 隱藏按鈕，顯示「確定清除？是 / 否」確認列。
$('clear-cache-btn').addEventListener('click', () => {
  $('clear-cache-btn').hidden = true;
  $('clear-cache-confirm').hidden = false;
});

$('clear-cache-no').addEventListener('click', () => {
  $('clear-cache-confirm').hidden = true;
  $('clear-cache-btn').hidden = false;
});

$('clear-cache-yes').addEventListener('click', async () => {
  $('clear-cache-confirm').hidden = true;
  $('clear-cache-btn').hidden = false;
  const resp = await browser.runtime.sendMessage({ type: 'CLEAR_CACHE' });
  if (resp?.ok) {
    statusEl.textContent = t('popup.status.cacheCleared', { count: resp.removed });
    statusEl.style.color = 'var(--c-34c759)';
    refreshCacheInfo();
  } else {
    statusEl.textContent = t('popup.status.cacheClearFailed', { error: resp?.error || t('common.errorUnknown') });
    statusEl.style.color = 'var(--c-ff3b30)';
  }
});

// v2.0.71：累計費用「清除」——同 clear-cache 的 inline 確認 UI 模式（Firefox popup
// 不能用 native confirm）。「清除」只寫 usageResetAt 顯示基準點（storage.local），
// usage-db 紀錄一筆都不刪，options 用量明細分頁不受影響。
$('clear-usage-btn').addEventListener('click', () => {
  $('clear-usage-btn').hidden = true;
  $('clear-usage-confirm').hidden = false;
});

$('clear-usage-no').addEventListener('click', () => {
  $('clear-usage-confirm').hidden = true;
  $('clear-usage-btn').hidden = false;
});

$('clear-usage-yes').addEventListener('click', async () => {
  $('clear-usage-confirm').hidden = true;
  $('clear-usage-btn').hidden = false;
  try {
    await browser.storage.local.set({ usageResetAt: Date.now() });
    refreshUsageInfo();
  } catch {
    $('usage-info').textContent = t('popup.usage.unreadable');
  }
});

init();
