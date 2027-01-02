// options.js — 設定頁邏輯
// v1.0.4: 改為 ES module，從 lib/ 匯入共用常數與工具函式，消除重複程式碼。

import { browser } from '../lib/compat.js';
import { DEFAULT_SETTINGS, DEFAULT_SYSTEM_PROMPT, DEFAULT_GLOSSARY_PROMPT, DEFAULT_SUBTITLE_SYSTEM_PROMPT, DEFAULT_FORBIDDEN_TERMS, isLegacyDefaultForbiddenTerms, TARGET_LANGUAGES, UI_LANGUAGES, getEffectiveSystemPrompt, getEffectiveSubtitleSystemPrompt, getEffectiveGlossaryPrompt, isPromptUnchangedFromDefault, isPromptUnchangedFromAnyTargetDefault, LOCAL_SETTINGS_KEYS, migrateLargeKeysToLocalIfNeeded, overlayLocalSettings, splitSettingsPatch, syncStore, stripChunkMarker } from '../lib/storage.js';
import { formatTokens, formatUSD, formatMoney, parseUserNum, buildUsageCsvFilename, formatYmdHms, resolveDisplayCurrency } from '../lib/format.js';
import { sanitizeImport as sanitizeImportImpl, importChangesCustomProviderOrigin, mergeImportOverCurrent, isDifferentOrigin, IMPORT_MERGE_KEYS, SETTINGS_SYNC_KEYS, buildSyncSettings, parseSyncSettings } from './import-sanitize.js';
import { isWorthNotifying, buildUpdateDownloadUrl } from '../lib/update-check.js'; // v1.6.5
import { IS_MAS_BUILD, IS_IOS_BUILD } from '../lib/distribution.js';
import { isTouchScreenDevice } from '../lib/platform.js';
import { getDataConsent, CONSENT_CATEGORY } from '../lib/usage-sync.js';
import { saveBlob } from '../lib/download.js';
import { instapaperXAuth, hasInstapaperConsumerKeys } from '../lib/instapaper.js'; // 送到 Instapaper

// 向下相容：舊程式碼大量使用 DEFAULTS，保留別名避免大範圍搜尋取代
const DEFAULTS = DEFAULT_SETTINGS;

// v1.4.12: 模型參考價統一由 lib/model-pricing.js 提供，與 background.js 共用同一份，
// 避免兩邊不同步（以前 background 用 settings.pricing 單一值，options 用 local 表，
// preset 切換 model 時 toast 會算錯）。此處做 input/output key 轉換保留原 options.js 介面。
// 內建價走 builtInPricingTable()（含有期限促銷價的日期切換），不直接讀靜態表。
import { builtInPricingTable, MODEL_PRICING_PROMOS, isPromoActive, isExpiredPromoPricing, LAST_CALIBRATED_DATE, DEFAULT_GEMINI_CACHED_DISCOUNT, temperatureSupport } from '../lib/model-pricing.js';
const MODEL_PRICING = Object.fromEntries(
  Object.entries(builtInPricingTable()).map(([model, p]) => [model, { input: p.inputPerMTok, output: p.outputPerMTok }])
);

// 設定頁上所有寫著內建單價的字樣（模型選單「（$0.75 / $3.75）」、模型計價區的「內建 $…」
// 與覆蓋欄位 placeholder、校準日期）一律以 MODEL_PRICING 現值改寫。HTML 與 i18n 字典裡的
// 數字只是 fallback 文字：促銷價到期後不必改八語字典，價格表是唯一來源。
// applyI18n 會把字樣重設回字典值，所以每次 applyI18n 之後都要再跑一次。
const _PRICE_LABEL_RE = /\$\d+(?:\.\d+)?\s*\/\s*\$\d+(?:\.\d+)?/;
function refreshModelPriceLabels() {
  for (const [model, p] of Object.entries(MODEL_PRICING)) {
    const label = `$${p.input.toFixed(2)} / $${p.output.toFixed(2)}`;
    for (const opt of document.querySelectorAll(`option[value="${model}"]`)) {
      if (_PRICE_LABEL_RE.test(opt.textContent)) opt.textContent = opt.textContent.replace(_PRICE_LABEL_RE, label);
    }
    const row = document.querySelector(`.model-pricing-row[data-model="${model}"]`);
    if (!row) continue;
    const hint = row.querySelector('.model-pricing-label small[data-i18n]');
    if (hint && _PRICE_LABEL_RE.test(hint.textContent)) {
      let text = hint.textContent.replace(_PRICE_LABEL_RE, label);
      // 促銷結束後拿掉句尾的「（2026 促銷價）」註記（各語言都是句尾一組括號）
      if (MODEL_PRICING_PROMOS[model] && !isPromoActive(model)) {
        text = text.replace(/\s*[（(][^（()）]*[）)]\s*$/, '');
      }
      hint.textContent = text;
    }
    const inputs = row.querySelectorAll('input[type="number"]');
    if (inputs[0]) inputs[0].placeholder = p.input.toFixed(2);
    if (inputs[1]) inputs[1].placeholder = p.output.toFixed(2);
  }
  const cal = document.getElementById('pricing-calibrated-date');
  if (cal) cal.textContent = LAST_CALIBRATED_DATE;
}


// v1.6.15: 全域 #model dropdown 已移除（v1.4.12 起 preset modelOverride 涵蓋
// 95%+ 場景，真實後備路徑剩 testGeminiKey 按鈕 + cache key 構建）。改讀
// 「主要預設」(slot 2）的 model；若 slot 2 引擎不是 gemini → fallback 到
// DEFAULTS.geminiConfig.model（避免 testGeminiKey 沒 model 可送）。
function getSelectedModel() {
  const engineSel = $('preset-engine-2');
  const modelSel = $('preset-model-2');
  if (engineSel?.value === 'gemini' && modelSel?.value) {
    return modelSel.value;
  }
  return DEFAULTS.geminiConfig.model;
}

// v1.6.15: SERVICE_TIER_MULTIPLIER + applyModelPricing 已移除。
// 原本是「全域 model dropdown 切換時自動帶入參考價到後備路徑單價」的便利功能，
// model dropdown 移除後不再有觸發點；且 v1.6.14 已加 per-model override 表
// 取代「自動帶價」的 UX 功能。後備路徑單價現在純由使用者填，不自動連動 service tier。

const $ = (id) => document.getElementById(id);

// per-model 計價覆蓋欄位的單一資料源——load(fillOverride)/ save(collect)/
// 「重設所有參數」三處共用同一份清單,新增模型列只改這裡。
// 先前三處各自手列 ID,reset 清單漏掉 lite35 三欄 → 按重設後 3.5 Flash Lite
// 自訂單價殘留、autosave 把殘留值繼續物化進 storage(2026-08-03 review D1)
const MODEL_OVERRIDE_FIELDS = [
  { model: 'gemini-3.1-flash-lite', input: 'override-lite-input',   output: 'override-lite-output',   discount: 'override-lite-discount' },
  { model: 'gemini-3.5-flash-lite', input: 'override-lite35-input', output: 'override-lite35-output', discount: 'override-lite35-discount' },
  { model: 'gemini-3-flash-preview', input: 'override-flash-input', output: 'override-flash-output',  discount: 'override-flash-discount' },
  { model: 'gemini-3.8-flash',      input: 'override-flash38-input', output: 'override-flash38-output', discount: 'override-flash38-discount' },
  { model: 'gemini-helium',         input: 'override-helium-input',  output: 'override-helium-output',  discount: 'override-helium-discount' },
];

// 翻譯目標語言已從 options 搬到 popup(v1.9.16),options 不再有 #targetLanguage
// picker,但 options 內多處仍需「當前 target」決定 prompt textarea / 語言偵測 label /
// 禁用詞表預設。改成 module-level cache:load() 從 storage 讀進來,storage.onChanged
// listener 監聽 popup 寫入後同步更新並 reapply refresher。
let _currentTargetLang = DEFAULT_SETTINGS.targetLanguage;
// load() 會被多次呼叫(init / 回復預設 / 匯入設定);UI 語系變動訂閱只能註冊一次,
// 否則每次 load() 疊一個 storage.onChanged listener → 切語言 callback 跑 N 次
// (連帶 refreshExchangeRateDisplay 的 sendMessage 放大)。此旗標確保只訂閱一次。
let _uiLangChangeSubscribed = false;

async function load() {
  // syncStore：分段存的長 Prompt 已接回（lib/storage.js「長 Prompt 分段存」）
  const saved = await syncStore.get(null);
  // 固定術語表 / 禁用詞存 local（批次 6）：sync 殘留先搬，再以 local 覆蓋
  await migrateLargeKeysToLocalIfNeeded(saved);
  await overlayLocalSettings(saved);
  // v0.62 起：apiKey 改存 browser.storage.local，不跟 Google 帳號同步
  // 只存 local 的項目這裡一次讀齊，load() 後面各段（Instapaper token、自訂模型金鑰 /
  // headers、更新提示、存檔 baseline）共用這一份，不各自再讀一次
  const localSaved = await browser.storage.local.get([
    'apiKey', 'customProviderApiKey', 'customProviderHeaders', 'instapaperToken', 'updateAvailable',
    ...LOCAL_SETTINGS_KEYS,
  ]);
  const { apiKey: localApiKey = '' } = localSaved;
  const s = {
    ...DEFAULTS,
    ...saved,
    geminiConfig: { ...DEFAULTS.geminiConfig, ...(saved.geminiConfig || {}) },
    pricing: { ...DEFAULTS.pricing, ...(saved.pricing || {}) },
    apiKey: localApiKey,
  };
  $('apiKey').value = s.apiKey;
  // v1.9.16:翻譯目標語言 picker 已搬到 popup,options 內不再有 #targetLanguage element。
  // 仍需要「當前 target」決定 prompt textarea / 語言偵測 label / 禁用詞表預設,
  // 改成讀進 module-level _currentTargetLang(saved 不在合法集合 → DEFAULT_SETTINGS.targetLanguage)。
  _currentTargetLang = (typeof s.targetLanguage === 'string' && TARGET_LANGUAGES.includes(s.targetLanguage))
    ? s.targetLanguage : DEFAULTS.targetLanguage;
  // v1.6.15: 全域 #model dropdown 已移除，不再從 storage 載入到 UI。
  // settings.geminiConfig.model 仍保留 storage 結構（避免 migration）但 UI 不顯示。
  $('serviceTier').value = s.geminiConfig.serviceTier;
  $('temperature').value = s.geminiConfig.temperature;
  // 字幕模型選「與主模型相同」時實際用的模型（UI 沒有全域 model 下拉，refreshTemperatureNotes 要用）
  _mainGeminiModel = s.geminiConfig.model || DEFAULTS.geminiConfig.model;
  $('maxOutputTokens').value = s.geminiConfig.maxOutputTokens;
  $('systemInstruction').value = s.geminiConfig.systemInstruction;
  // v1.6.16: 後備路徑單價 UI 已移除（對應 input element 不存在），不再從 settings 載入到 UI。
  // settings.pricing 仍保留 storage 結構作 belt-and-suspenders(background.js pricing fallback 路徑保留）。
  // v1.6.14: per-model 計價覆蓋
  // v1.9.2: 加 cachedDiscount(0-1)欄位,UI 顯示百分比(0-100);儲存仍為比例(0-1)
  const overrides = s.modelPricingOverrides || {};
  const fillOverride = (id, model, key) => {
    const el = $(id);
    if (!el) return;
    const v = overrides[model]?.[key];
    el.value = (Number.isFinite(Number(v)) ? Number(v) : '');
  };
  const fillOverrideDiscount = (id, model) => {
    const el = $(id);
    if (!el) return;
    const v = overrides[model]?.cachedDiscount;
    el.value = (Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) : '');
  };
  for (const f of MODEL_OVERRIDE_FIELDS) {
    fillOverride(f.input,  f.model, 'inputPerMTok');
    fillOverride(f.output, f.model, 'outputPerMTok');
    fillOverrideDiscount(f.discount, f.model);
  }
  $('whitelist').value = (s.domainRules.whitelist || []).join('\n');
  $('debugLog').checked = s.debugLog;

  // 效能
  // v1.6.19: 統一用 ?? 不用 || ——使用者輸入 0(batch size 等）是合法
  // 設定意圖，|| 會把 0 當 falsy 默默改回預設值，造成 UI 「我設了 0 卻看到 10%」。
  // v1.8.19: 安全邊際從 UI 移除，程式碼內部維持 storage default 0.1 即可
  $('maxConcurrentBatches').value = s.maxConcurrentBatches ?? 10;
  // 批次預設直接讀 DEFAULTS（lib/constants.js 單一來源），不再各寫一份數字（2026-10-07 review P2-6：
  // v2.5.0 改 40 / 7000 時這裡的 20 漏改）
  $('maxUnitsPerBatch').value = s.maxUnitsPerBatch ?? DEFAULTS.maxUnitsPerBatch;
  $('maxCharsPerBatch').value = s.maxCharsPerBatch ?? DEFAULTS.maxCharsPerBatch;
  $('maxTranslateUnits').value = s.maxTranslateUnits ?? 1000;
  // v1.8.3: partialMode toggle + size
  const pm = { ...DEFAULTS.partialMode, ...(s.partialMode || {}) };
  $('partialModeEnabled').checked = pm.enabled === true;
  $('partialModeMaxUnits').value = pm.maxUnits;
  $('maxRetries').value = s.maxRetries ?? 3;

  // v0.69: 術語表一致化設定
  const gl = { ...DEFAULTS.glossary, ...(s.glossary || {}) };
  $('glossaryEnabled').checked = gl.enabled !== false;
  // v1.7.2: 術語擷取獨立模型（預設 Flash Lite)，空字串表示「與主翻譯相同」
  $('glossaryModel').value = gl.model ?? DEFAULTS.glossary.model;
  // v1.7.3: 阻塞門檻可調（預設 10,> 此值才 blocking,≤ 此值走 fire-and-forget)
  $('glossaryBlockingThreshold').value = gl.blockingThreshold ?? DEFAULTS.glossary.blockingThreshold;
  $('glossaryTemperature').value = gl.temperature;
  // v1.8.61:UI 顯示秒,storage 內部仍 ms;讀時 ms / 1000 換算
  $('glossaryTimeout').value = Math.round((gl.timeoutMs ?? 60000) / 1000);
  $('glossaryPrompt').value = gl.prompt;

  // v1.0.17: Toast 透明度 / v1.0.31: Toast 位置
  const opacityPct = Math.round((s.toastOpacity ?? 0.7) * 100);
  $('toastOpacity').value = opacityPct;
  // v1.8.61:wrap label 走 i18n 動態字串(原本寫死繁中,en/zh-CN UI 漏翻)
  _renderToastOpacityLabel(opacityPct);
  $('toastPosition').value = s.toastPosition || 'bottom-right';
  // v1.1.3: Toast 自動關閉
  $('toastAutoHide').checked = s.toastAutoHide !== false;
  // v1.6.8: Toast master switch
  $('showProgressToast').checked = s.showProgressToast !== false;
  // v2.3.0: 簡繁轉換完成不顯示通知(預設 true = 不顯示)
  $('hideZhConvertToast').checked = s.hideZhConvertToast !== false;

  // 懸浮翻譯按鈕：enable（null = 一律預設開啟）+ 大小 + 透明度
  $('floatingIcon').checked = typeof s.floatingIcon === 'boolean' ? s.floatingIcon : true;
  const floatingSize = [16, 24, 32].includes(s.floatingIconSize) ? s.floatingIconSize : 24;
  for (const r of document.querySelectorAll('input[name="floatingIconSize"]')) {
    r.checked = (r.value === String(floatingSize));
  }
  const floatingOpacityPct = Math.round((s.floatingIconOpacity ?? 0.7) * 100);
  $('floatingIconOpacity').value = floatingOpacityPct;
  _renderFloatingOpacityLabel(floatingOpacityPct);
  _renderFloatingSizeDemo();

  // 多指觸控手勢 section 的顯示由 CSS 控制（.ios-only + body.runtime-ios-touch，
  // 只在真觸控裝置顯示；iOS build 跑在 Mac 無觸控 → 不顯示），這裡不設 hidden。
  // iOS 上架提示 pill:iOS build 本身不顯示(使用者已在 iOS 上,提示無意義)。
  // href 依 UI 語系決定 storefront(applyUiLanguageRefresh 於語系切換時同步更新)
  $('ios-promo').hidden = IS_IOS_BUILD;
  if (window.__SK?.i18n?.iosAppStoreUrl) {
    $('ios-promo').href = window.__SK.i18n.iosAppStoreUrl(s.uiLanguage || 'auto');
  }
  // 懸停翻譯修飾鍵（issue #67）
  $('hoverTranslateModifier').value = ['off', 'shift', 'alt', 'ctrl'].includes(s.hoverTranslateModifier) ? s.hoverTranslateModifier : 'off';
  $('hoverTranslateMode').value = s.hoverTranslateMode === 'single' ? 'single' : 'dual';
  // 單一 picker ← (fourFingerGesture enable, touchGestureFingers 3|4)。關閉時仍記住
  // 指數（存進 dataset），重新開啟時回到原本的指數而不是硬回 4
  {
    const fingers = (s.touchGestureFingers === 3 || s.touchGestureFingers === 4) ? s.touchGestureFingers : 4;
    const sel = $('touchGestureMode');
    sel.value = s.fourFingerGesture === true ? String(fingers) : 'off';
    sel.dataset.fingers = String(fingers);
  }

  // 送到 Instapaper：enable 開關 + 連結狀態（已連結時顯示帳號 + 解除連結）
  $('instapaperEnabled').checked = s.instapaperEnabled === true;
  // 摘要開關預設開（!== false）：既有使用者沒此 key 時也視為開
  $('instapaperSummaryEnabled').checked = s.instapaperSummaryEnabled !== false;
  // token 在 storage.local（2026-09-11 起，見 storage.js migrateInstapaperTokenIfNeeded）；
  // username 仍在 sync。合併後交給 render 判「已連結」
  try {
    const { instapaperToken } = localSaved;
    renderInstapaperLinkState({ instapaperToken, instapaperUsername: saved.instapaperUsername });
  } catch { renderInstapaperLinkState({}); }

  // v1.0.21: 頁面層級繁中偵測開關

  // v1.5.0: 雙語對照視覺標記
  const validMarks = ['tint', 'bar', 'dashed', 'none'];
  const savedMark = validMarks.includes(s.translationMarkStyle) ? s.translationMarkStyle : 'tint';
  for (const r of document.querySelectorAll('input[name="markStyle"]')) {
    r.checked = (r.value === savedMark);
  }
  updateDualDemoMark(savedMark);

  // v1.8.52: 雙語強調色 — sanitize 後同步 swatch / picker / hex input + demo
  currentDualAccent = sanitizeDualAccent(s.dualAccentColor);
  refreshDualAccentUI();

  // v1.8.41：金額顯示幣值
  const validCurrencies = ['USD', 'TWD'];
  const savedCurrency = validCurrencies.includes(s.displayCurrency) ? s.displayCurrency : 'TWD';
  for (const r of document.querySelectorAll('input[name="displayCurrency"]')) {
    r.checked = (r.value === savedCurrency);
  }
  refreshExchangeRateDisplay();

  // v1.0.29: 固定術語表
  fixedGlossary = {
    global: Array.isArray(s.fixedGlossary?.global) ? s.fixedGlossary.global : [],
    byDomain: (s.fixedGlossary?.byDomain && typeof s.fixedGlossary.byDomain === 'object') ? s.fixedGlossary.byDomain : {},
  };
  currentDomain = '';
  renderGlobalTable();
  updateDomainSelect();
  showDomainPanel('');

  // v1.5.6: 中國用語黑名單
  // P1/P2(v1.8.60):依 target 給對應預設(對齊 storage.js getSettings() 邏輯)。
  //   saved 已寫入 → 完全以 saved 為準(尊重客製化)
  //   saved 未寫入 + target=zh-TW → DEFAULT_FORBIDDEN_TERMS(26 條台灣慣用語)
  //   saved 未寫入 + target≠zh-TW → 空陣列(zh-CN/en 等不需要禁用中國用語)
  // 之前用 s.forbiddenTerms(已 spread DEFAULTS)會永遠拿到 25 條 → en/zh-CN 使用者
  // 看到滿表中→中對映無意義。
  // saved 逐條等於某一版舊預設（早期版本把預設表寫死進 storage 的殘留）→ 視為未寫入，
  // 與 getSettings() 同一條判斷：翻譯實際用的是新預設表，設定頁也要顯示新預設表
  forbiddenTerms = (Array.isArray(saved.forbiddenTerms) && !isLegacyDefaultForbiddenTerms(saved.forbiddenTerms))
    ? saved.forbiddenTerms
    : (s.targetLanguage === 'zh-TW' ? DEFAULT_FORBIDDEN_TERMS.map(t => ({ ...t })) : []);
  renderForbiddenTermsTable();

  // v1.5.7: 自訂 OpenAI-compatible Provider
  // apiKey 走 storage.local（不在 sync 也不在 saved 物件，獨立讀取）
  const cp = { ...DEFAULTS.customProvider, ...(s.customProvider || {}) };
  $('cp-baseUrl').value = cp.baseUrl || '';
  // v1.8.41:initial check Firefox HTTPS-Only Mode 警告
  refreshFirefoxHttpsWarn();
  // v1.8.44:initial check Firefox 快捷鍵衝突警告(Alt+S/A/D 被 Firefox 內建或第三方擴充攔截)
  refreshFirefoxShortcutWarn();
  $('cp-model').value = cp.model || '';
  $('cp-systemPrompt').value = cp.systemPrompt || '';
  // v2.0.79:null = 使用者刻意留空(不送 temperature 給 provider)→ UI 也顯示空白;
  // undefined(舊設定沒寫過)才回填預設 0.7
  $('cp-temperature').value = (typeof cp.temperature === 'number')
    ? cp.temperature
    : (cp.temperature === null ? '' : 0.7);
  $('cp-fetchTimeout').value = (typeof cp.fetchTimeoutSec === 'number') ? cp.fetchTimeoutSec : 90;
  $('cp-inputPerMTok').value = cp.inputPerMTok != null ? cp.inputPerMTok : '';
  $('cp-outputPerMTok').value = cp.outputPerMTok != null ? cp.outputPerMTok : '';
  // v1.9.2: cache 命中折扣 — UI 顯示百分比(0-100),儲存仍為比例(0-1);null/undefined → 空白
  // null 不可直接 Number()（Number(null) = 0 會顯示成 0，下次存檔就真的存成 0% 折扣）
  $('cp-cachedDiscount').value = (cp.cachedDiscount != null && cp.cachedDiscount !== '' && Number.isFinite(Number(cp.cachedDiscount))
    ? Math.round(Number(cp.cachedDiscount) * 100)
    : '');
  // v1.6.18: thinking 控制
  const validLevels = ['auto', 'off', 'low', 'medium', 'high'];
  const tl = validLevels.includes(cp.thinkingLevel) ? cp.thinkingLevel : 'auto';
  if ($('cp-thinking-level')) $('cp-thinking-level').value = tl;
  if ($('cp-extra-body-json')) $('cp-extra-body-json').value = (typeof cp.extraBodyJson === 'string') ? cp.extraBodyJson : '';
  // API 格式（issue #74）。舊設定沒有這個欄位 = Chat Completions
  if ($('cp-api-format')) $('cp-api-format').value = cp.apiFormat === 'responses' ? 'responses' : 'chat';
  // 強化段序號標記。舊使用者升級後 undefined,等同預設 true(對齊 storage.js DEFAULTS)
  if ($('cp-strong-seg-marker')) $('cp-strong-seg-marker').checked = cp.useStrongSegMarker !== false;
  // 從 storage.local 讀 customProviderApiKey
  const { customProviderApiKey = '' } = localSaved;
  $('cp-apiKey').value = customProviderApiKey;
  // 自訂 headers 同樣只存 local（值可能含機密，issue #78）
  const { customProviderHeaders = '' } = localSaved;
  if ($('cp-extra-headers-json')) $('cp-extra-headers-json').value = typeof customProviderHeaders === 'string' ? customProviderHeaders : '';

  // v1.2.11: YouTube 字幕設定
  const yt = { ...DEFAULTS.ytSubtitle, ...(s.ytSubtitle || {}) };
  // v1.4.0: 字幕翻譯引擎
  const ytEngineEl = $('ytEngine');
  if (ytEngineEl) ytEngineEl.value = yt.engine || 'gemini';
  $('ytAutoTranslate').checked       = yt.autoTranslate       === true;
  // v1.6.23: ASR 分句改單一 toggle——開啟=progressive（混合模式）、關閉=heuristic（預設分句）。
  // 舊 'llm' 值視為 progressive（行為相近，LLM 結果仍會顯示；只是改成漸進方式）。
  $('ytAsrProgressive').checked = yt.asrMode !== 'heuristic';
  // v1.5.8: 字幕是否套用固定術語表 / 黑名單
  $('ytApplyFixedGlossary').checked  = yt.applyFixedGlossary  === true;
  $('ytApplyForbiddenTerms').checked = yt.applyForbiddenTerms === true;
  $('ytDebugToast').checked          = yt.debugToast          === true;
  $('ytOnTheFly').checked            = yt.onTheFly            === true;  // v1.2.49
  // ytPreserveLineBreaks 已於 v1.2.38 移除（功能改為永遠開啟）
  $('ytWindowSizeS').value           = yt.windowSizeS ?? 30;
  $('ytLookaheadS').value            = yt.lookaheadS  ?? 10;
  $('ytTemperature').value           = yt.temperature  ?? 1;
  $('ytSystemPrompt').value          = yt.systemPrompt || DEFAULT_SUBTITLE_SYSTEM_PROMPT;
  // v1.2.39: 獨立模型 + 計價
  const ytModelSel = $('ytModel');
  const savedYtModel = yt.model || '';
  if ([...ytModelSel.options].some(o => o.value === savedYtModel)) {
    ytModelSel.value = savedYtModel;
  } else {
    ytModelSel.value = '';
  }
  // 存的是「已過期促銷價」→ 那是當初選模型時自動帶入的舊內建價，顯示改用現價
  //（背景計費同一判斷：background.js ytPricingOverride）
  const ytPricing = isExpiredPromoPricing(savedYtModel, yt.pricing) && MODEL_PRICING[savedYtModel]
    ? { inputPerMTok: MODEL_PRICING[savedYtModel].input, outputPerMTok: MODEL_PRICING[savedYtModel].output }
    : yt.pricing;
  $('ytInputPerMTok').value  = ytPricing?.inputPerMTok  != null ? ytPricing.inputPerMTok  : '';
  $('ytOutputPerMTok').value = ytPricing?.outputPerMTok != null ? ytPricing.outputPerMTok : '';

  // v1.4.13: 三組 preset 快速鍵
  // v1.5.7: engine 接受三種 'gemini' / 'google' / 'openai-compat'，不認識的回退 'gemini'
  const VALID_ENGINES = ['gemini', 'google', 'openai-compat'];
  const presets = Array.isArray(s.translatePresets) && s.translatePresets.length > 0
    ? s.translatePresets
    : DEFAULTS.translatePresets;
  for (const slot of [1, 2, 3]) {
    const p = presets.find(x => x.slot === slot) || DEFAULTS.translatePresets.find(x => x.slot === slot);
    $(`preset-label-${slot}`).value = p.label || '';
    $(`preset-engine-${slot}`).value = VALID_ENGINES.includes(p.engine) ? p.engine : 'gemini';
    const modelSel = $(`preset-model-${slot}`);
    if (p.model && [...modelSel.options].some(o => o.value === p.model)) {
      modelSel.value = p.model;
    } else {
      // 2026-09-11 code review §3.7-1：已存 model 不在下拉清單（模型下架 / 舊版名）時原本
      // 靜默換成寫死的 gemini-3.8-flash——autosave 一觸發就物化，費用約 3 倍且無提示。
      // 改回 DEFAULTS.geminiConfig.model（最便宜的預設），並在 save-bar 明說換了什麼。
      const fallbackModel = DEFAULTS.geminiConfig.model;
      modelSel.value = fallbackModel;
      if (p.model && p.engine === 'gemini') {
        showSaveBar('dirty', _t('options.preset.modelFallback', { slot, model: p.model, fallback: fallbackModel }));
      }
    }
    updatePresetModelVisibility(slot);
  }
  refreshTemperatureNotes();
  // 自訂快速鍵：storage 讀回值消毒後渲染 recorder 顯示
  shortcutTable = SC ? SC.sanitizeTable(s.customShortcuts) : shortcutTable;
  renderShortcutRecorders();

  // v1.6.6: 工具列「翻譯本頁」按鈕的 preset slot dropdown
  // v1.6.13: 自動翻譯網站使用的 preset slot
  // v1.6.14: slot 2 顯示「主要預設」、slot 1/3 顯示「預設 2/3」
  // 兩個下拉選單的 option text 由 refreshSlotDropdownLabels() 統一處理，
  // 此處只負責設 value
  refreshSlotDropdownLabels();
  const popupSlotSel = $('popup-button-slot');
  if (popupSlotSel) {
    const slotVal = Number(s.popupButtonSlot);
    popupSlotSel.value = ([1, 2, 3].includes(slotVal) ? slotVal : 2).toString();
  }
  const autoSlotSel = $('auto-translate-slot');
  if (autoSlotSel) {
    const autoSlotVal = Number(s.autoTranslateSlot);
    autoSlotSel.value = ([1, 2, 3].includes(autoSlotVal) ? autoSlotVal : 2).toString();
  }

  // v1.5.7: cache presets 與 customProvider 給用量紀錄「模型」欄的 modelToLabel() 用
  _presetsCache = presets;
  _customProviderCache = cp || { model: '' };

  // v1.5.8: 依 ytEngine 顯示 / 隱藏字幕分頁的 Gemini-only / Prompt sections
  updateYtSectionVisibility();
  // v1.5.8: 字幕 prompt 開銷估算
  updateYtPromptCostHint();

  // v1.6.1: 更新提示 banner — 有新版且使用者未關閉提示時顯示
  // v1.6.3: 加 click handler 攔截改用 chrome.tabs.create()，避免 href 被任何理由
  //         （updateAvailable.releaseUrl undefined / race condition）保留 "#" 時，
  //         <a target="_blank"> 會 navigate 到 options.html# 跳出另一個設定頁。
  try {
    // MAS build:不顯示 update banner(同 popup / content toast 守衛理由,
    // 見 lib/distribution.js)。defense in depth — storage 殘留也不錯顯。
    const disableUpdateNotice = s.disableUpdateNotice === true || IS_MAS_BUILD;
    if (!disableUpdateNotice) {
      const { updateAvailable } = localSaved;
      const manifest = browser.runtime.getManifest();
      // v1.6.5: belt-and-suspenders — 必須 storage.version 真的 > current 才顯示
      if (updateAvailable && updateAvailable.version && updateAvailable.releaseUrl
          && isWorthNotifying(updateAvailable.version, manifest.version)) {
        $('update-banner-row').hidden = false;
        $('update-banner-version').textContent = _t('options.updateBanner.version', {
          newVersion: updateAvailable.version,
          currentVersion: manifest.version,
        });
        // click handler 改用 document delegation 在外面掛（避免 init() async race）
      }
    }
  } catch { /* 略 */ }

  // P1 (v1.8.59): init 時跑一次同步,讓使用者打開 options 立刻看到正確的 hint state
  // (若 saved prompt 已客製,hint 應該 init 顯示;若是任一 effective default,
  // 自動切到當前 target 的版本字面值)
  updateAllPromptTargetHints();

  // P2 (v1.8.60): UI i18n — 套用 data-i18n attributes,訂閱 storage.uiLanguage 變動。
  // UI 語系改用獨立 #uiLanguage picker 控制(預設 'auto' 跟 navigator.language),
  // 跟 #targetLanguage(翻譯目標)解綁。
  const I18N = window.__SK?.i18n;
  // 同步 #uiLanguage picker 的 value(若 element 存在)
  if ($('uiLanguage')) {
    const ul = (typeof s.uiLanguage === 'string' && UI_LANGUAGES.includes(s.uiLanguage))
      ? s.uiLanguage : 'auto';
    $('uiLanguage').value = ul;
  }
  if (I18N) {
    const dictLang = I18N.getUiLanguage($('uiLanguage')?.value || s.uiLanguage || 'auto');
    // 動態 _t() 文字（下拉標籤、快速鍵按鈕、禁用詞欄位提示、匯率、透明度標籤…）在 load()
    // 前段各自 render 過一次，但當時 picker value 還沒從 storage 同步進來，_t() 走的是
    // 瀏覽器語言而不是使用者選的介面語言。picker value 同步後，與「切換介面語言」共用
    // 同一支 refreshUiLanguageDependents 整批重做——清單只維護一份，新增動態字串只改那裡
    _lastAppliedUiDictLang = dictLang;
    refreshUiLanguageDependents(dictLang);
    // 只訂閱一次(load() 多次呼叫,見 _uiLangChangeSubscribed 宣告處註解)
    if (!_uiLangChangeSubscribed) {
    _uiLangChangeSubscribed = true;
    // 批次 8 D7:refresh 統一走 applyUiLanguageRefresh(單一資料源;change handler
    // 已同步套用過時,dedupe 讓這趟 no-op)
    I18N.subscribeUiLanguageChange((newUi /* , newPref */) => {
      applyUiLanguageRefresh(newUi);
    });
    }
  }
  // 表單全部填好（含介面語言相關的動態字串）後，記下這一刻的表單當存檔 baseline：
  // 之後自動存檔只寫跟這份不同的項目（見 _captureSaveBaseline）
  _captureSaveBaseline(saved, localSaved);
}

// P2 helper: SK.t shortcut for dynamic strings
const _t = (key, params) => {
  const I18N = window.__SK?.i18n;
  if (!I18N) return key;
  const dictLang = I18N.getUiLanguage($('uiLanguage')?.value || 'auto');
  return I18N.t(key, params, dictLang);
};

// ── 自訂快速鍵 recorder ────────────────────────────────────
// 比對 / 驗證 / 格式化邏輯共用 lib/shortcut-utils.js（window.__SKShortcuts，由
// options.html 的 plain <script> 在本 module 前載入），與 content-shortcuts.js 的
// keydown 比對單一資料源。錄好的組合寫回 storage.sync.customShortcuts,
// content-shortcuts.js 的 onChanged listener 即時生效(不必 reload)。
const SC = window.__SKShortcuts;
let shortcutTable = SC ? SC.sanitizeTable(null) : { 2: null, 1: null, 3: null }; // 三 slot 全 null
let recordingSlot = null; // 錄製中的 slot（null = 沒在錄）

// 依瀏覽器引擎（非 OS / build）決定可用修飾鍵：Safari（Mac / iPad / iPhone，extension URL
// 前綴 safari-web-extension://）的 ⌥ Option 與 ⌘ Command 不傳給網頁 content script，
// 自訂鍵必含 ⌃ Control；Chrome / Firefox 無此限，⌥ / ⌘ 皆可。統一一份規則，不再依 iOS build 切。
let _isSafariRuntime = false;
try { _isSafariRuntime = browser.runtime.getURL('').startsWith('safari-web-extension://'); } catch (_) {}

// validate() / 衝突回傳的 reason key → 在地化訊息
function shortcutReasonText(v) {
  if (v.reason === 'shortcut.invalid.isDefault') return _t('shortcut.invalid.isDefault', { key: v.detail });
  return _t(v.reason);
}

// 明顯提示：⚠ 前綴 + amber（CSS）。空字串不撐空間。
function shortcutHint(text) {
  const el = $('shortcut-hint');
  if (el) el.textContent = text ? '⚠ ' + text : '';
}

// 錄製被拒時讓該 recorder 紅框閃一下（明顯提示，不只靠下方 hint 文字）
function flashRecorderInvalid(slot) {
  const btn = $(`sc-${slot}`);
  if (!btn) return;
  btn.classList.add('invalid');
  setTimeout(() => btn.classList.remove('invalid'), 1200);
}

function renderShortcutRecorders() {
  if (!SC) return;
  for (const slot of SC.SLOTS) {
    const btn = $(`sc-${slot}`);
    const clearBtn = $(`sc-clear-${slot}`);
    if (!btn) continue;
    const custom = shortcutTable[slot];
    const def = SC.MANIFEST_DEFAULTS[slot];
    if (recordingSlot === slot) {
      btn.textContent = _t('shortcut.recording');
    } else if (custom) {
      btn.textContent = SC.format(custom);
    } else {
      btn.textContent = def ? _t('shortcut.defaultSuffix', { key: SC.format(def) }) : _t('common.unset');
    }
    btn.classList.toggle('recording', recordingSlot === slot);
    btn.classList.toggle('is-default', !custom && recordingSlot !== slot);
    if (clearBtn) clearBtn.disabled = !custom;
  }
}

function saveShortcutTable() {
  browser.storage.sync.set({ customShortcuts: shortcutTable }).then(() => {
    showSaveBar('saved', _t('options.action.savedBar'));
  }).catch(() => {});
}

// recorder 點擊（進 / 出錄製）+ 清除（還原預設）。按鈕在靜態 HTML,module
// deferred 執行時 DOM 已就緒，直接綁。
if (SC) {
  for (const slot of SC.SLOTS) {
    $(`sc-${slot}`)?.addEventListener('click', () => {
      recordingSlot = recordingSlot === slot ? null : slot; // 再點同顆 = 取消
      shortcutHint('');
      renderShortcutRecorders();
    });
    $(`sc-clear-${slot}`)?.addEventListener('click', () => {
      shortcutTable[slot] = null;
      recordingSlot = null;
      shortcutHint('');
      saveShortcutTable();
      renderShortcutRecorders();
    });
  }
  // 錄製用 keydown:capture phase 搶在頁面其他 handler 前
  window.addEventListener('keydown', (e) => {
    if (recordingSlot == null) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.code === 'Escape') { // 取消錄製
      recordingSlot = null;
      renderShortcutRecorders();
      return;
    }
    const s = SC.eventToShortcut(e);
    if (!s) return; // 純 modifier 鍵——組合未完成，等下一鍵
    // Safari（Mac / iPad / iPhone）強制 ⌃ Control —— Safari 把 ⌥／⌘ 攔在系統指令層，
    // 不傳給網頁 content script（真機 probe 實證）。Chrome / Firefox 不限。
    const v = SC.validate(s, { requireCtrl: _isSafariRuntime });
    if (!v.ok) {
      const failedSlot = recordingSlot;
      shortcutHint(shortcutReasonText(v));
      recordingSlot = null;
      renderShortcutRecorders();
      flashRecorderInvalid(failedSlot);
      return;
    }
    // 與其他 slot 的「生效鍵」（自訂值 || 內建預設）衝突檢查
    for (const other of SC.SLOTS) {
      if (other === recordingSlot) continue;
      const effective = shortcutTable[other] || SC.MANIFEST_DEFAULTS[other];
      if (effective && SC.shortcutEquals(s, effective)) {
        const failedSlot = recordingSlot;
        shortcutHint(_t('shortcut.invalid.assigned', { key: SC.format(s) }));
        recordingSlot = null;
        renderShortcutRecorders();
        flashRecorderInvalid(failedSlot);
        return;
      }
    }
    shortcutTable[recordingSlot] = s;
    recordingSlot = null;
    shortcutHint('');
    saveShortcutTable();
    renderShortcutRecorders();
  }, true);
}

// v1.6.1: 「不再提示」按鈕——寫 disableUpdateNotice=true 立即生效
$('update-banner-dismiss')?.addEventListener('click', async (e) => {
  e.preventDefault();
  e.stopPropagation();
  await browser.storage.sync.set({ disableUpdateNotice: true });
  $('update-banner-row').hidden = true;
});

// v1.6.3: update banner 主體用 document-level delegation 處理，不依賴 init() timing。
// click handler 內臨時讀 storage 拿最新 releaseUrl，避免 init() race condition。
document.addEventListener('click', async (e) => {
  // closest 同時涵蓋點 banner 內的 strong / span 子元素
  const banner = e.target.closest('#update-banner');
  if (!banner) return;
  e.preventDefault();
  try {
    const { updateAvailable } = await browser.storage.local.get('updateAvailable');
    // URL 規則單一資料源：lib/update-check.js buildUpdateDownloadUrl(popup banner 同用)。
    // 2026-07-08 前這裡少了 Safari 直下 .pkg 分支，macOS Safari 使用者點 options banner
    // 只會到 release 索引頁要自己找 asset。
    const isSafari = browser.runtime.getURL('').startsWith('safari-web-extension://');
    const url = buildUpdateDownloadUrl(updateAvailable, isSafari);
    await browser.tabs.create({ url });
  } catch (err) {
    console.error('[shinkansen] update-banner click failed', err);
  }
});

// v1.5.0: 雙語視覺標記預覽更新
// v1.8.31: 並排 light / dark 兩個預覽 box，各自有獨立 wrapper id
function updateDualDemoMark(mark) {
  ['dual-demo-wrapper-light', 'dual-demo-wrapper-dark'].forEach(id => {
    const wrapper = document.getElementById(id);
    if (wrapper) wrapper.setAttribute('data-sk-mark', mark);
  });
}

function getSelectedMarkStyle() {
  const checked = document.querySelector('input[name="markStyle"]:checked');
  const v = checked?.value;
  return ['tint', 'bar', 'dashed', 'none'].includes(v) ? v : 'tint';
}

// v1.8.52: 雙語強調色 — 與 content-ns.js 的 SK.DUAL_ACCENT_* 常數同步
const DUAL_ACCENT_TOKENS = ['auto', 'blue', 'green', 'yellow', 'orange', 'red', 'purple', 'pink'];
const DUAL_ACCENT_HEX_MAP = {
  blue: '#3B82F6', green: '#10B981', yellow: '#F59E0B', orange: '#F97316',
  red: '#EF4444', purple: '#A855F7', pink: '#EC4899',
};
const DUAL_ACCENT_HEX_RE = /^#[0-9a-fA-F]{6}$/;

function sanitizeDualAccent(value) {
  if (typeof value !== 'string') return 'auto';
  const v = value.trim();
  if (DUAL_ACCENT_TOKENS.includes(v)) return v;
  if (DUAL_ACCENT_HEX_RE.test(v)) return v.toUpperCase();
  return 'auto';
}

function dualAccentToHex(value) {
  const norm = sanitizeDualAccent(value);
  if (norm === 'auto') return null;
  return DUAL_ACCENT_HEX_MAP[norm] || norm;
}

function dualAccentToRgbString(value) {
  const hex = dualAccentToHex(value);
  if (!hex) return null;
  const n = parseInt(hex.slice(1), 16);
  return `${(n >> 16) & 0xff} ${(n >> 8) & 0xff} ${n & 0xff}`;
}

// 目前 UI 上選中的強調色（'auto' / token / #RRGGBB）— 由 swatch / hex input 維護
let currentDualAccent = 'auto';

// 套到 light/dark 兩個 demo wrapper:auto 清屬性走預設,其餘寫 data-sk-accent + inline style
function applyDualAccentToDemo(value) {
  const norm = sanitizeDualAccent(value);
  const rgbStr = dualAccentToRgbString(norm);
  ['dual-demo-wrapper-light', 'dual-demo-wrapper-dark'].forEach(id => {
    const w = document.getElementById(id);
    if (!w) return;
    if (rgbStr) {
      w.setAttribute('data-sk-accent', 'custom');
      w.style.setProperty('--sk-accent-rgb', rgbStr);
    } else {
      w.removeAttribute('data-sk-accent');
      w.style.removeProperty('--sk-accent-rgb');
    }
  });
}

// 同步 swatch active 狀態 + hex input 顯示。
// hex input 顯示原則:auto → 空、token → 對照 hex、自訂 hex → 該 hex
function refreshDualAccentUI() {
  const norm = currentDualAccent;
  for (const btn of document.querySelectorAll('.dual-accent-swatch')) {
    btn.classList.toggle('is-active', btn.dataset.token === norm);
  }
  const hexInput = document.getElementById('dualAccentHexInput');
  const picker = document.getElementById('dualAccentColorPicker');
  const hex = dualAccentToHex(norm);
  if (hexInput) {
    if (norm === 'auto') {
      hexInput.value = '';
      hexInput.removeAttribute('aria-invalid');
    } else {
      hexInput.value = hex || '';
      hexInput.removeAttribute('aria-invalid');
    }
  }
  if (picker && hex) picker.value = hex;
  applyDualAccentToDemo(norm);
}

function setDualAccent(value) {
  currentDualAccent = sanitizeDualAccent(value);
  refreshDualAccentUI();
  if (typeof markDirty === 'function') markDirty();
}

// v1.8.41：Firefox HTTPS-Only Mode 偵測——baseUrl 是 http:// + UA 是 Firefox 才顯示警告。
// Firefox 開啟 HTTPS-Only Mode（about:preferences#privacy）會把 extension 發出的 http
// request 強制升級成 https，extension 端無法 override；連本機 server 直接失敗。
// 對使用者而言錯誤訊息只會顯示「網路錯誤」沒上下文，inline 警告直接點出根因。
function isFirefoxUserAgent() {
  return typeof navigator !== 'undefined' && /Firefox\//.test(navigator.userAgent || '');
}

function refreshFirefoxHttpsWarn() {
  const warn = document.getElementById('cp-baseurl-firefox-warn');
  if (!warn) return;
  const url = ($('cp-baseUrl')?.value || '').trim().toLowerCase();
  const shouldWarn = url.startsWith('http://') && isFirefoxUserAgent();
  warn.hidden = !shouldWarn;
}

// v1.8.44:Firefox 預設快捷鍵衝突警告——Alt+S/A/D 在 Firefox 會被瀏覽器或第三方擴充攔截
// (Alt+S = 歷史 menu mnemonic、Alt+D = 地址列焦點、Alt+A 容易被 Save Page WE 等擴充攔截),
// Chrome 沒此問題。manifest 的 commands 是跨瀏覽器共用,不能針對 Firefox 覆寫,
// 只能引導使用者自行去 about:addons 改快捷鍵。
function refreshFirefoxShortcutWarn() {
  const warn = document.getElementById('shortcut-firefox-warn');
  if (!warn) return;
  warn.hidden = !isFirefoxUserAgent();
}

// v1.8.41：讀取目前選中的幣值 radio
function getSelectedCurrency() {
  const checked = document.querySelector('input[name="displayCurrency"]:checked');
  const v = checked?.value;
  return ['USD', 'TWD'].includes(v) ? v : 'TWD';
}

// 實際顯示用的幣別：非繁中介面一律 USD（幣別選項只在繁中介面出現），繁中介面照 radio。
// 存檔仍存 radio 值（getSelectedCurrency），這裡只管顯示。判斷本體在 lib/format.js
function getDisplayCurrency() {
  const I18N = window.__SK?.i18n;
  const uiLang = I18N ? I18N.getUiLanguage($('uiLanguage')?.value || 'auto') : 'zh-TW';
  return resolveDisplayCurrency(getSelectedCurrency(), uiLang);
}

// v1.8.41：當前幣值 + 匯率快取狀態，給 fmt helpers 用，避免每次顯示都 await
let currentCurrencyState = { currency: 'TWD', rate: 31.6, fetchedAt: 0, source: 'fallback' };

function fmtMoneyOpts() {
  return { currency: currentCurrencyState.currency, rate: currentCurrencyState.rate };
}

// v1.8.61:Toast 透明度 label 走 i18n 動態字串(原本 source HTML 寫死繁中導致
// en / zh-CN UI 漏翻)。每次 slider 拖動 / init / UI 語系切換都重 render。
function _renderToastOpacityLabel(value) {
  const wrap = document.getElementById('toastOpacityLabelWrap');
  if (wrap) wrap.textContent = _t('options.toast.opacity', { value });
  // 即時範例：迷你通知框跟著 slider 套用同透明度
  const demo = document.getElementById('toastOpacityDemo');
  if (demo) demo.style.opacity = String(Math.max(0, Math.min(1, Number(value) / 100)));
}

// 懸浮按鈕透明度 label 走 i18n 動態字串（與 toast opacity 同模式）
function _renderFloatingOpacityLabel(value) {
  const wrap = document.getElementById('floatingOpacityLabelWrap');
  if (wrap) wrap.textContent = _t('options.floating.opacity', { value });
  // 即時範例：「新」icon 跟著 slider 套用同透明度
  const demo = document.getElementById('floatingOpacityDemo');
  if (demo) demo.style.opacity = String(Math.max(0, Math.min(1, Number(value) / 100)));
}

// 透明度範例 icon 的尺寸跟著「按鈕大小」radio（16 / 24 / 32）即時變動，與真實懸浮按鈕一致。
function _renderFloatingSizeDemo() {
  const v = document.querySelector('input[name="floatingIconSize"]:checked')?.value;
  const size = ['16', '24', '32'].includes(v) ? Number(v) : 24;
  const img = document.querySelector('#floatingOpacityDemo img');
  if (img) { img.width = size; img.height = size; }
}

// v1.8.61:「金額顯示幣值」section 只在繁中 UI 顯示。
// 邏輯:取當前 effective UI 語言(由 #uiLanguage picker 推導,auto 會走 navigator),
// 等於 'zh-TW' 才 show,其餘隱藏整個 section。對應使用情境:TWD/USD 換算對非繁中
// 使用者無意義,匯率以 USD/TWD 計,英文 / 簡中 / 其他 UI 使用者預設用 USD。
function _updateCurrencySectionVisibility() {
  const sec = document.getElementById('currency-section');
  if (!sec) return;
  const I18N = window.__SK?.i18n;
  const uiPref = $('uiLanguage')?.value || 'auto';
  const dictLang = I18N ? I18N.getUiLanguage(uiPref) : 'zh-TW';
  sec.hidden = (dictLang !== 'zh-TW');
  // 介面語言切換會改變實際顯示幣別（非繁中一律 USD）→ 同步狀態並重畫用量分頁
  const next = getDisplayCurrency();
  if (currentCurrencyState.currency !== next) {
    currentCurrencyState.currency = next;
    if (typeof rerenderUsageWithCurrency === 'function') rerenderUsageWithCurrency();
  }
}

// v1.8.41:更新「目前匯率」顯示文字 + radio 同步
// v1.8.61:#currency-rate-display 移除 data-i18n,完全由本函式控制 textContent。
//   - 開頭立刻 set loading(用當前 UI 語言),不再依賴 source HTML 預設值
//   - sendMessage 失敗 / resp.ok 是 falsy 時顯示「讀取失敗」(原本沉默失敗會永遠停在 loading)
async function refreshExchangeRateDisplay() {
  const el = document.getElementById('currency-rate-display');
  if (!el) return;
  el.textContent = _t('options.currency.rateLoading');
  try {
    const resp = await browser.runtime.sendMessage({ type: 'EXCHANGE_RATE_GET' });
    if (resp?.ok) {
      currentCurrencyState = {
        currency: getDisplayCurrency(),
        rate: resp.rate,
        fetchedAt: resp.fetchedAt,
        source: resp.source,
      };
      el.textContent = formatRateLine(resp);
    } else {
      el.textContent = _t('options.currency.rateFailed');
    }
  } catch {
    el.textContent = _t('options.currency.rateFailed');
  }
}

function formatRateLine(rate) {
  const rateStr = Number(rate.rate).toFixed(2);
  if (rate.source === 'fallback' || !rate.fetchedAt) {
    return _t('options.currency.rateFallback', { rate: rateStr });
  }
  const d = new Date(rate.fetchedAt);
  const ymd = `${d.getFullYear()}-${String(d.getMonth()+1).padStart(2,'0')}-${String(d.getDate()).padStart(2,'0')}`;
  const hm  = `${String(d.getHours()).padStart(2,'0')}:${String(d.getMinutes()).padStart(2,'0')}`;
  return _t('options.currency.rateOk', { rate: rateStr, ymd, hm });
}

// v1.4.13: engine='google' 時隱藏 model 欄
// v1.5.7: engine='openai-compat' 也隱藏（model 由「自訂 Provider」分頁設定）
function updatePresetModelVisibility(slot) {
  const engine = $(`preset-engine-${slot}`).value;
  const row = $(`preset-model-row-${slot}`);
  if (row) row.hidden = (engine === 'google' || engine === 'openai-compat');
}

// ─── Temperature 欄位可用狀態 ─────────────────────────────
// Gemini 3.6+ / 3.5 Flash-Lite 已淘汰 temperature（請求端不送，見 lib/gemini.js
// buildTemperatureField）。欄位實際套用的模型全部不支援 → 停用並註明；部分不支援 → 可調，
// 註明只對哪些模型生效。判準單一資料源：lib/model-pricing.js temperatureSupport。
// 各欄位套用的模型：
//   temperature（網頁翻譯）     = 三組預設中引擎為 Gemini 的模型
//   glossaryTemperature          = 術語擷取模型；選「與主翻譯模型相同」→ 同上
//   ytTemperature                = 字幕模型；選「與主模型相同」→ geminiConfig.model
let _mainGeminiModel = DEFAULTS.geminiConfig.model;
function _presetGeminiModels() {
  const out = [];
  for (const slot of [1, 2, 3]) {
    if ($(`preset-engine-${slot}`)?.value === 'gemini') out.push($(`preset-model-${slot}`)?.value);
  }
  return out;
}
function _applyTemperatureNote(inputId, models) {
  const input = $(inputId);
  const note = $(`${inputId}-note`);
  if (!input || !note) return;
  const { status, supported } = temperatureSupport(models);
  input.disabled = status === 'none';
  note.hidden = status === 'all';
  note.textContent = status === 'none'
    ? _t('options.tempNote.none')
    : (status === 'partial' ? _t('options.tempNote.partial', { models: supported.join(' / ') }) : '');
}
function refreshTemperatureNotes() {
  const presetModels = _presetGeminiModels();
  _applyTemperatureNote('temperature', presetModels);
  const glossaryModel = $('glossaryModel')?.value;
  _applyTemperatureNote('glossaryTemperature', glossaryModel ? [glossaryModel] : presetModels);
  const ytModel = $('ytModel')?.value;
  _applyTemperatureNote('ytTemperature', [ytModel || _mainGeminiModel]);
}

// 「工具列翻譯本頁按鈕」「自動翻譯網站」兩個下拉選單的 option text
// 跟著「翻譯快速鍵」preset 標籤即時聯動。直接從 DOM input 讀目前值，
// 不需重新讀 storage，使用者打字當下就能看到變化。
function _slotTitle(slot) {
  if (slot === 2) return _t('options.preset.primary');
  if (slot === 1) return _t('options.preset.slot2');
  return _t('options.preset.slot3');
}
function refreshSlotDropdownLabels() {
  const popupSlotSel = $('popup-button-slot');
  const autoSlotSel = $('auto-translate-slot');
  for (const slot of [1, 2, 3]) {
    const labelInput = $(`preset-label-${slot}`);
    const label = (labelInput?.value || '').trim() || _slotTitle(slot);
    const text = `${_slotTitle(slot)}：${label}`;
    const popupOpt = popupSlotSel?.querySelector(`option[value="${slot}"]`);
    if (popupOpt) popupOpt.textContent = text;
    const autoOpt = autoSlotSel?.querySelector(`option[value="${slot}"]`);
    if (autoOpt) autoOpt.textContent = text;
  }
}

// v1.5.8: YouTube 字幕分頁 — 依引擎切換 section 可見性。
//   gemini        → 顯示「翻譯模型」「翻譯參數」「字幕翻譯 Prompt」全部
//   google        → 全部隱藏（Google MT 不支援自訂任何參數）
//   openai-compat → 只顯示「字幕翻譯 Prompt」（model/計價/temperature 從「自訂模型」分頁那組共用，
//                   但 prompt 字幕專用）
function updateYtSectionVisibility() {
  const engine = $('ytEngine')?.value || 'gemini';
  const geminiOnly = document.getElementById('yt-gemini-only-sections');
  const promptSection = document.getElementById('yt-prompt-section');
  if (geminiOnly) geminiOnly.hidden = (engine !== 'gemini');
  if (promptSection) promptSection.hidden = (engine === 'google');
  // v2.0.79:Google Translate 引擎下 AI 分句一律停用 —— LLM 合句路徑固定打 Gemini,
  // 使用者選了免費引擎卻被扣 token(issue #58)。content-youtube.js 端強制走 heuristic,
  // 這裡把 toggle 停用 + 顯示原因,不讓使用者以為勾著就有作用(§UI 語意陷阱)
  const asrToggle = $('ytAsrProgressive');
  const asrGoogleNote = document.getElementById('yt-asr-google-note');
  if (asrToggle) asrToggle.disabled = (engine === 'google');
  if (asrGoogleNote) asrGoogleNote.hidden = (engine !== 'google');
}

// v1.5.8: 字幕分頁 prompt 開銷估算 — 用「目前字幕用的 model + input 單價」算
// 一支 30 分鐘影片打開「固定術語表」/「禁用詞清單」toggle 後 prompt 多花多少錢。
function updateYtPromptCostHint() {
  const hintEl = $('yt-prompt-cost-hint');
  if (!hintEl) return;

  // 找 input 單價：優先 yt.pricing > yt.model 查表 > 主 inputPerMTok
  let inputPrice = 0;
  let modelDisplay = '';
  const engine = $('ytEngine')?.value || 'gemini';
  const cpInput = parseFloat($('cp-inputPerMTok').value);
  const cpModel = ($('cp-model').value || '').trim();
  const ytModel = $('ytModel').value;
  const ytInput = parseFloat($('ytInputPerMTok').value);
  const mainModel = getSelectedModel();
  // v1.6.16: 後備路徑單價 UI 已移除；mainInput fallback 改用主要預設（slot 2）的內建表 pricing。
  // 這個 hint 是設定頁字幕 prompt 開銷估算用，翻譯實際計費走獨立路徑（yt.pricing / customProvider / preset modelOverride)，不受影響。
  const mainInput = MODEL_PRICING[mainModel]?.input ?? 0;

  if (engine === 'openai-compat') {
    // 自訂模型字幕路徑用 customProvider 那組
    inputPrice = isNaN(cpInput) ? 0 : cpInput;
    modelDisplay = cpModel || _t('options.cp.modelDisplayUnset');
  } else if (engine === 'gemini') {
    if (!isNaN(ytInput) && ytInput > 0) {
      inputPrice = ytInput;
      modelDisplay = ytModel || mainModel;
    } else if (ytModel && MODEL_PRICING[ytModel]) {
      inputPrice = MODEL_PRICING[ytModel].input;
      modelDisplay = ytModel;
    } else if (!isNaN(mainInput)) {
      inputPrice = mainInput;
      modelDisplay = mainModel;
    }
  }
  // engine === 'google' 不算費用（免費）

  // Token 估算（粗估；中文 ~1.5 char/token、英文 ~4 char/token、混合 ~2 char/token）：
  // 黑名單 prompt block：tag + 標頭 + 結尾說明 baseline ~450 token；每條對映「視頻 → 影片」~3 token
  // 固定術語表 block：標頭 baseline ~67 token；每條 source→target ~5 token
  const fbCount = Array.isArray(forbiddenTerms) ? forbiddenTerms.filter(t => t && t.forbidden).length : 0;
  const fgCount = (fixedGlossary?.global || []).filter(e => e.source && e.target).length;
  const fbTok = fbCount > 0 ? 450 + 3 * fbCount : 0;
  const fgTok = fgCount > 0 ? 67  + 5 * fgCount : 0;

  // 一支 30 分鐘影片：windowSize 30s → 60 windows × 平均每 window 1 batch ≈ 60 batches
  const BATCHES_PER_30MIN = 60;
  function fmtUSD(tok, cacheRatio = 1) {
    if (!inputPrice || !tok) return '$0';
    const usd = tok * BATCHES_PER_30MIN / 1_000_000 * inputPrice * cacheRatio;
    if (usd < 0.0001) return '<$0.0001';
    if (usd < 0.01)   return `$${usd.toFixed(4)}`;
    return `$${usd.toFixed(3)}`;
  }

  if (engine === 'google') {
    hintEl.innerHTML = _t('options.gemini.cost.googleHint.html');
    return;
  }
  if (!inputPrice) {
    // AMO source review: 純 dev hardcoded 字串(經 dict t() 查表)，無外部變數。
    hintEl.innerHTML = _t('options.gemini.cost.noPrice.html');
    return;
  }

  // AMO source review: 模型名稱經 escapeHtml,其他 ${...} 是純數字計算結果,無 user input;
  // dict 字串本身在 i18n.js 中,t() 內部 _interp 不做 escape,但 params 來源都是
  // 計算結果或預先 escape 過的字串,符合 AMO 要求。
  // 批次 5-5（v1.10.46）：cache 命中費率改引用 model-pricing 單一資料源——原本寫死
  // 0.25（Gemini 舊制 75% off），現制 DEFAULT_GEMINI_CACHED_DISCOUNT=0.90（命中付 10%），
  // 顯示高估 2.5 倍。footer 文案的百分比同步帶 {pct} placeholder。
  const cachedRate = 1 - DEFAULT_GEMINI_CACHED_DISCOUNT;
  const cachedPct = Math.round(cachedRate * 100);
  hintEl.innerHTML =
    _t('options.gemini.cost.estimateHeader.html', {
      model: escapeHtml(modelDisplay),
      inputPrice,
    }) + '<br>' +
    `<span style="display:inline-block; margin-left: 12px;">${_t('options.gemini.cost.estimateGlossary.html', {
      count: fgCount, tok: fgTok, usd: fmtUSD(fgTok), usdCache: fmtUSD(fgTok, cachedRate),
    })}</span><br>` +
    `<span style="display:inline-block; margin-left: 12px;">${_t('options.gemini.cost.estimateForbidden.html', {
      count: fbCount, tok: fbTok, usd: fmtUSD(fbTok), usdCache: fmtUSD(fbTok, cachedRate),
    })}</span><br>` +
    `<span style="font-size: 11px; color: var(--c-86868b);">${_t('options.gemini.cost.estimateFooter.html', { pct: cachedPct })}</span>`;
}

// 數值欄位存檔值：解析後依 input 的 min / max 夾住。瀏覽器的 min / max 只影響上下鍵與表單驗證，
// 手打超出範圍的數字照樣進得來——原本直接存，設定頁顯示值與實際生效值對不上（術語表逾時填 0
// 會永遠逾時）。空白 / 非數字仍回 fallback（同 parseUserNum）
function numFromInput(id, fallback) {
  const el = $(id);
  const n = parseUserNum(el?.value, fallback);
  return clampToInputRange(el, n);
}
function clampToInputRange(el, n) {
  if (!el || !Number.isFinite(n)) return n;
  const min = el.min === '' ? NaN : Number(el.min);
  const max = el.max === '' ? NaN : Number(el.max);
  if (Number.isFinite(min) && n < min) return min;
  if (Number.isFinite(max) && n > max) return max;
  return n;
}
// 離開欄位（change）時把畫面上的值也改成夾住後的值，讓「看到的 = 存進去的」。
// 不在 input 事件做：打「50」的過程會先經過「5」，邊打邊改會打斷輸入
document.addEventListener('change', (e) => {
  const el = e.target;
  if (!(el instanceof HTMLInputElement) || el.type !== 'number' || el.value.trim() === '') return;
  const n = Number(el.value);
  if (!Number.isFinite(n)) return;
  const c = clampToInputRange(el, n);
  if (c !== n) el.value = String(c);
});

// v1.8.14: 並發 save 防護
// 之前 save() 是 read-modify-write(sync.get → 組整桶 → sync.set)，沒任何 lock。
// 兩個 Tab 的儲存按鈕共用同一個 save()，快速連按 / 跨 Tab 同時改 / 打字+按鈕同時觸發
// → 後一筆 set 可能蓋掉前一筆 get 之間的 in-flight 變更。
let _saveInFlight = false;
let _savePending = false;

async function save() {
  // 自動存檔下，存檔期間若又有變更進來，記成 pending，存完再補存一次抓最後狀態，
  // 避免 in-flight 期間的變更被 _saveInFlight 早退吃掉而漏存。
  if (_saveInFlight) { _savePending = true; return; }
  _saveInFlight = true;
  try {
    await _saveImpl();
    while (_savePending) {
      _savePending = false;
      await _saveImpl();
    }
  } catch (err) {
    // 2026-09-11 code review P1-1：storage.sync 每個 key 上限 8KB（Chrome
    // QUOTA_BYTES_PER_ITEM），長 prompt / 大量固定術語表會讓 sync.set reject。原本沒接
    // rejection → 紅色「未儲存」bar 永遠停著、無任何訊息，且之後每次 autosave 都同樣失敗、
    // 關頁全丟。至少把錯誤顯示出來，讓使用者知道要刪東西。
    const msg = err?.message || String(err);
    console.warn('[Shinkansen options] save failed', err);
    showSaveBar('dirty', _t('options.action.saveFailed', { error: msg }));
  } finally {
    _saveInFlight = false;
  }
}

// 把表單現況組成要存的內容。**必須保持同步（不可 await）**：關頁（pagehide）當下只有
// 「同一個同步區段內發出去的 storage 呼叫」送得出去，中間只要等一次 storage 往返，後面的
// 寫入就全丟（2026-12-24 code review L-1）。
// @param {object} existing  storage.sync 內「表單沒有對應欄位」的現值來源（geminiConfig 的
//   model / topP / topK、pricing、ytSubtitle 由工具列圖示選單管的欄位）。由 _syncExisting
//   提供（load 時讀入、storage.onChanged 持續更新），不在存檔當下才讀
// @returns {{ settings: object, secrets: object }}  settings = sync + 大項（local）設定，
//   禁用詞表等於當前 target 預設時不含 forbiddenTerms；secrets = 只存 local 的三把憑證
function _buildSettingsFromForm(existing) {
  // v1.6.15: geminiConfig.model 不從 UI 取（全域 dropdown 已移除），沿用現存值。
  // 保留 storage 欄位避免 migration，且 testGeminiKey 已改走「主要預設」的 model。
  // v1.6.16: 同樣沿用現存的 settings.pricing（後備路徑單價 UI 也移除了）。
  const existingModel = existing.geminiConfig?.model || DEFAULTS.geminiConfig.model;
  // v1.9.16:targetLanguage 已搬到 popup,由 popup 的 change handler 直接寫 storage,
  // options「儲存設定」不寫此欄位避免回灌 stale 值(使用者在 options 開著時於 popup 改 target,
  // 然後在 options 按儲存設定 — 不該把 _currentTargetLang module 變數寫回)。
  const settings = {
    geminiConfig: {
      model: existingModel,
      serviceTier: $('serviceTier').value,
      // v1.8.20: 改用 parseUserNum——空字串/非法字元走 default，避免 NaN 寫進 storage 後送 API 拒絕。
      temperature: numFromInput('temperature', DEFAULTS.geminiConfig.temperature),
      // v1.10.19: topP/topK UI 已移除(Gemini 3 不使用 top-k sampling、官方建議勿設,
      // buildSamplingFields 對 Gemini 3 一律略過)。沿用 v1.6.15/v1.6.16 pattern:從 storage
      // 拉現存值寫回(保留欄位作非 Gemini-3 模型的 fallback,避免 migration)。
      topP: existing.geminiConfig?.topP ?? DEFAULTS.geminiConfig.topP,
      topK: existing.geminiConfig?.topK ?? DEFAULTS.geminiConfig.topK,
      maxOutputTokens: numFromInput('maxOutputTokens', DEFAULTS.geminiConfig.maxOutputTokens),
      systemInstruction: $('systemInstruction').value,
    },
    // v1.6.16: 後備路徑單價 UI 已移除，從 storage 拉現存值寫回（沿用 v1.6.15 對 geminiConfig.model 的同 pattern)
    pricing: existing.pricing || DEFAULTS.pricing,
    domainRules: {
      whitelist: $('whitelist').value.split('\n').map(s => s.trim()).filter(Boolean),
    },
    debugLog: $('debugLog').checked,
    // v1.6.19: 改用 parseUserNum——空字串/非法字元走 default，合法數字（含 0）保留。
    // 沿用 `|| default` 會把使用者明確打的 0 一律當 falsy 改回預設，造成 UI 不一致。
    // v1.8.19: safetyMargin 從 UI 移除，save() 不再寫，維持 storage 既有值（0.1)
    // 批次 5-6（v1.10.46）：fallback 全改引用 DEFAULTS 單一資料源——原本字面值手抄，
    // maxConcurrentBatches 已 drift（寫死 10 vs DEFAULTS 30，空欄存檔會悄悄掉到 10）。
    maxRetries: numFromInput('maxRetries', DEFAULTS.maxRetries),
    maxConcurrentBatches: numFromInput('maxConcurrentBatches', DEFAULTS.maxConcurrentBatches),
    maxUnitsPerBatch: numFromInput('maxUnitsPerBatch', DEFAULTS.maxUnitsPerBatch),
    maxCharsPerBatch: numFromInput('maxCharsPerBatch', DEFAULTS.maxCharsPerBatch),
    maxTranslateUnits: numFromInput('maxTranslateUnits', DEFAULTS.maxTranslateUnits),
    // v1.8.3: 只翻文章開頭（節省費用）
    partialMode: {
      enabled: $('partialModeEnabled').checked,
      maxUnits: numFromInput('partialModeMaxUnits', DEFAULTS.partialMode.maxUnits),
    },
    // v0.69: 術語表一致化
    glossary: {
      enabled: $('glossaryEnabled').checked,
      // v1.7.2: 術語擷取獨立模型；空字串 = 與主翻譯模型相同（舊行為）
      model: $('glossaryModel').value,
      prompt: $('glossaryPrompt').value,
      // v1.8.20: 改 parseUserNum，避免使用者打 0 （合法 temperature) 被 falsy 改回 0.1
      temperature: numFromInput('glossaryTemperature', DEFAULTS.glossary.temperature ?? 0.1),
      skipThreshold: DEFAULTS.glossary.skipThreshold,
      // v1.7.3: blockingThreshold 使用者可調（0 = 永遠 fire-and-forget，大值 = 幾乎都 blocking)
      blockingThreshold: numFromInput('glossaryBlockingThreshold', DEFAULTS.glossary.blockingThreshold),
      // v1.8.61:UI 是秒,儲存前 × 1000 換算成 ms(storage schema 仍 timeoutMs)
      timeoutMs: numFromInput('glossaryTimeout', (DEFAULTS.glossary.timeoutMs ?? 60000) / 1000) * 1000,
      maxTerms: DEFAULTS.glossary.maxTerms,
    },
    // v1.0.17: Toast 透明度 / v1.0.31: Toast 位置
    // v1.8.20: 空字串 → 0/100 = 0 → toast 完全透明，改 parseUserNum 走預設
    toastOpacity: numFromInput('toastOpacity', (DEFAULTS.toastOpacity ?? 0.95) * 100) / 100,
    toastPosition: $('toastPosition').value,
    // v1.1.3: Toast 自動關閉
    toastAutoHide: $('toastAutoHide').checked,
    // v1.6.8: Toast master switch（false 完全不顯示，連訊息都不發）
    showProgressToast: $('showProgressToast').checked,
    hideZhConvertToast: $('hideZhConvertToast').checked,
    // 懸浮翻譯按鈕：使用者明確切過 → 一律寫 boolean（之後不再走平台預設）
    floatingIcon: $('floatingIcon').checked,
    floatingIconSize: (() => { const v = document.querySelector('input[name="floatingIconSize"]:checked')?.value; return ['16', '24', '32'].includes(v) ? Number(v) : 24; })(),
    floatingIconOpacity: numFromInput('floatingIconOpacity', (DEFAULTS.floatingIconOpacity ?? 0.7) * 100) / 100,
    // 多指觸控手勢（iOS only；桌面 picker 隱藏但維持 loaded 值，不誤寫）：
    // picker 'off' → enable=false、指數維持 loaded 值；'3' / '4' → enable=true + 指數
    fourFingerGesture: $('touchGestureMode').value !== 'off',
    touchGestureFingers: $('touchGestureMode').value === 'off'
      ? (parseInt($('touchGestureMode').dataset.fingers, 10) || 4)
      : parseInt($('touchGestureMode').value, 10),
    // 懸停翻譯修飾鍵（issue #67）
    hoverTranslateModifier: $('hoverTranslateModifier').value,
    hoverTranslateMode: $('hoverTranslateMode').value,
    // v1.5.0: 雙語對照視覺標記
    translationMarkStyle: getSelectedMarkStyle(),
    // v1.8.52: 雙語強調色（已在 setDualAccent 時 sanitize 過,直接寫）
    dualAccentColor: currentDualAccent,
    // v1.8.41：金額顯示幣值
    displayCurrency: getSelectedCurrency(),
    // v1.0.21: 頁面層級繁中偵測開關
    // v1.2.11: YouTube 字幕設定
    // 先 spread 現有 ytSubtitle,保留「不在本表單」的 popup-managed 欄位
    //（captionScale / preferOriginalTrack）——否則整顆 set 會洗掉它們。
    // (bilingualMode 已於 v2.0.85 移除,字幕雙語跟隨 displayMode)
    ytSubtitle: {
      ...(existing.ytSubtitle || {}),
      engine: ($('ytEngine')?.value || 'gemini'),  // v1.4.0
      autoTranslate:      $('ytAutoTranslate').checked,
      // v1.6.23: ASR 分句單一 toggle——checked=progressive（混合）、unchecked=heuristic
      asrMode: $('ytAsrProgressive').checked ? 'progressive' : 'heuristic',
      // v1.5.8: 字幕是否套用固定術語表 / 黑名單
      applyFixedGlossary:  $('ytApplyFixedGlossary').checked,
      applyForbiddenTerms: $('ytApplyForbiddenTerms').checked,
      debugToast:         $('ytDebugToast').checked,
      onTheFly:           $('ytOnTheFly').checked,          // v1.2.49
      // preserveLineBreaks: 已移除 toggle，永遠 true（content-youtube.js 硬編碼）
      // v1.8.20: 改 parseUserNum——避免空字串走預設 + temperature 0 不被當 falsy + NaN ?? 1 = NaN 的陷阱
      windowSizeS:  numFromInput('ytWindowSizeS', DEFAULTS.ytSubtitle.windowSizeS ?? 30),
      lookaheadS:   numFromInput('ytLookaheadS', DEFAULTS.ytSubtitle.lookaheadS ?? 10),
      temperature:  numFromInput('ytTemperature', DEFAULTS.ytSubtitle.temperature ?? 1),
      systemPrompt: $('ytSystemPrompt').value || DEFAULT_SUBTITLE_SYSTEM_PROMPT,
      // v1.2.39: 獨立模型 + 計價
      model: $('ytModel').value || '',
      pricing: (() => {
        const inp = parseFloat($('ytInputPerMTok').value);
        const out = parseFloat($('ytOutputPerMTok').value);
        if (isNaN(inp) && isNaN(out)) return null; // 空白 → 與主模型相同，null 表示不覆蓋
        return {
          inputPerMTok:  isNaN(inp) ? null : inp,
          outputPerMTok: isNaN(out) ? null : out,
        };
      })(),
    },
    // v1.4.13: 三組 preset 快速鍵
    // v1.5.7: engine 接受三種 'gemini' / 'google' / 'openai-compat'，不認識的回退 'gemini'。
    // 之前只認 'google' / 'gemini' → 使用者改成 'openai-compat' 儲存後被強制 reset。
    translatePresets: [1, 2, 3].map(slot => {
      const raw = $(`preset-engine-${slot}`).value;
      const engine = (raw === 'google' || raw === 'openai-compat') ? raw : 'gemini';
      // model 欄只對 gemini 有意義（google 與 openai-compat 都用各自分頁的設定）
      const model = engine === 'gemini' ? ($(`preset-model-${slot}`).value || null) : null;
      const label = ($(`preset-label-${slot}`).value || '').trim()
        || _t('options.preset.fallbackLabel', { slot });
      return { slot, engine, model, label };
    }),
    // v1.6.6: 工具列「翻譯本頁」按鈕對應的 preset slot
    popupButtonSlot: (() => {
      const v = Number($('popup-button-slot')?.value);
      return [1, 2, 3].includes(v) ? v : 2;
    })(),
    // v1.6.13: 自動翻譯網站（白名單）觸發時走的 preset slot
    autoTranslateSlot: (() => {
      const v = Number($('auto-translate-slot')?.value);
      return [1, 2, 3].includes(v) ? v : 2;
    })(),
    // 送到 Instapaper enable/disable 開關（email/密碼/權杖不在此存，連結流程另寫 storage.sync）
    instapaperEnabled: $('instapaperEnabled')?.checked === true,
    // 送出時附文章摘要（用翻譯目標語言、Gemini Flash Lite）。預設開
    instapaperSummaryEnabled: $('instapaperSummaryEnabled')?.checked !== false,
    // v1.6.14: per-model 計價覆蓋（Google 改價時使用者自填）。
    // v1.9.2: cachedDiscount 獨立欄位,可單獨覆蓋(只填折扣不填價格也合法)。
    //   input/output 兩欄都是合法數字才寫入 input/output entry,任一欄空白 → 走內建表;
    //   cachedDiscount 獨立 — UI 0-100% 轉成 0-1 比例存,空白 → 走內建表(預設 90%)。
    //   只要任一欄有值,該 model 在 overrides 物件就有 entry(即便只填 discount)。
    modelPricingOverrides: (() => {
      const collect = (model, inputId, outputId, discountId) => {
        const i = $(inputId)?.value?.trim() ?? '';
        const o = $(outputId)?.value?.trim() ?? '';
        const d = $(discountId)?.value?.trim() ?? '';
        const entry = { model };
        if (i !== '' && o !== '') {
          const ni = Number(i), no = Number(o);
          if (Number.isFinite(ni) && Number.isFinite(no) && ni >= 0 && no >= 0) {
            entry.inputPerMTok = ni;
            entry.outputPerMTok = no;
          }
        }
        if (d !== '') {
          const nd = Number(d);
          if (Number.isFinite(nd) && nd >= 0 && nd <= 100) {
            entry.cachedDiscount = nd / 100; // UI 百分比 → 儲存比例
          }
        }
        // entry 只有 model 一個 key → 沒有任何合法覆蓋值
        return Object.keys(entry).length > 1 ? entry : null;
      };
      const rows = MODEL_OVERRIDE_FIELDS
        .map((f) => collect(f.model, f.input, f.output, f.discount))
        .filter(Boolean);
      const out = {};
      for (const r of rows) {
        const { model, ...rest } = r;
        out[model] = rest;
      }
      return out;
    })(),
    // v1.0.29: 固定術語表（save 前先同步 UI → 記憶體）
    fixedGlossary: (() => {
      // 同步全域表格的最新 UI 值
      fixedGlossary.global = readGlossaryTableEntries($('fixed-global-tbody'));
      // 同步當前網域表格的最新 UI 值
      if (currentDomain && fixedGlossary.byDomain[currentDomain]) {
        fixedGlossary.byDomain[currentDomain] = readGlossaryTableEntries($('fixed-domain-tbody'));
      }
      // 過濾掉空的 entries（source 和 target 都為空）
      const cleanGlobal = fixedGlossary.global.filter(e => e.source || e.target);
      const cleanByDomain = {};
      for (const [domain, entries] of Object.entries(fixedGlossary.byDomain)) {
        const clean = entries.filter(e => e.source || e.target);
        if (clean.length > 0) cleanByDomain[domain] = clean;
      }
      return { global: cleanGlobal, byDomain: cleanByDomain };
    })(),
    // v1.5.6: 中國用語黑名單（save 前先同步 UI → 記憶體；過濾兩欄都空的列）
    forbiddenTerms: (() => {
      forbiddenTerms = readForbiddenTableEntries();
      return forbiddenTerms.filter(t => t.forbidden || t.replacement);
    })(),
    // v1.5.7: 自訂 OpenAI-compatible Provider
    // v1.6.18: 加入 thinkingLevel + extraBodyJson（各家 thinking schema 統一抽象）
    customProvider: {
      baseUrl: ($('cp-baseUrl').value || '').trim(),
      model: ($('cp-model').value || '').trim(),
      systemPrompt: $('cp-systemPrompt').value || '',
      // v1.8.20: temperature 改 parseUserNum 避免 0 被當 falsy；單價 0 是合法值改 parseUserNum 0
      // v2.0.79:空欄改存 null(= 請求不送 temperature,給只吃自家預設值的 reasoning model
      // 用,issue #60),不再 fallback 預設 0.7——0.7 讓那些 model 直接 400
      temperature: (() => {
        const raw = String($('cp-temperature').value ?? '').trim();
        if (raw === '') return null;
        return clampToInputRange($('cp-temperature'), parseUserNum(raw, DEFAULTS.customProvider?.temperature ?? 0.7));
      })(),
      fetchTimeoutSec: numFromInput('cp-fetchTimeout', DEFAULTS.customProvider?.fetchTimeoutSec ?? 90),
      // 單價空欄 fallback 0 是刻意 sentinel（空 = 無計價，費用顯示 $0），不引 DEFAULTS 的
      // OpenRouter 校準單價——清空欄位不該悄悄用別人的價格估費
      inputPerMTok: numFromInput('cp-inputPerMTok', 0),
      outputPerMTok: numFromInput('cp-outputPerMTok', 0),
      // v1.9.2: UI 0-100% → 儲存比例 0-1;空白 → null(讓 background 走 baseUrl 自動推導)
      cachedDiscount: (() => {
        const raw = $('cp-cachedDiscount')?.value?.trim();
        if (!raw) return null;
        const n = Number(raw);
        if (!Number.isFinite(n) || n < 0 || n > 100) return null;
        return n / 100;
      })(),
      thinkingLevel: (() => {
        const v = $('cp-thinking-level')?.value;
        return ['auto', 'off', 'low', 'medium', 'high'].includes(v) ? v : 'auto';
      })(),
      extraBodyJson: ($('cp-extra-body-json')?.value || '').trim(),
      apiFormat: $('cp-api-format')?.value === 'responses' ? 'responses' : 'chat',
      // 強化段序號標記(預設 true)。讀取走 cp.useStrongSegMarker !== false 等同預設開啟,
      // 對齊舊使用者升級後 undefined 也得到新行為。
      useStrongSegMarker: $('cp-strong-seg-marker')?.checked !== false,
    },
  };
  // 2026-07-09「未客製不物化」：禁用詞表內容等於當前 target 的預設(zh-TW=DEFAULT 26 條 /
  // 其他 target=空表)就不寫 key，並回收既有物化殘留 —— 否則任一 autosave 都會把預設
  // 寫死進 storage.sync，擊穿 getSettings「未寫入才依 target 給預設」設計(使用者吃不到
  // 預設表更新、切 target 後 prompt 仍帶舊 target 的替換規則)。zh-TW 空表(刻意停用)照寫。
  //（不寫 key 的實際動作 = _collectSaveEntries 把它記成「移除」，有變動時才真的 remove）
  if (isForbiddenTermsDefaultFor(settings.forbiddenTerms, _currentTargetLang, DEFAULT_FORBIDDEN_TERMS)) {
    delete settings.forbiddenTerms;
  }
  // v0.62 起 apiKey、v1.5.7 起 customProvider.apiKey 走 storage.local，不進 sync；
  // 自訂 headers 比照 apiKey 走 local（不進 sync / 匯出檔）
  const secrets = {
    apiKey: $('apiKey').value.trim(),
    customProviderApiKey: ($('cp-apiKey').value || '').trim(),
    customProviderHeaders: ($('cp-extra-headers-json')?.value || '').trim(),
  };
  return { settings, secrets };
}

// ─── 存檔只寫差異（2026-12-24 code review L-T1 / L-1 / L-2）────────────────
// 原本每次自動存檔都是「讀 storage → 組整份表單 → 五個以上循序 await 寫回」：
//   L-1 關頁當下只有第一個呼叫送得出去（實測只寫進 apiKey，表單其餘變更全丟）
//   L-2 整份一次 sync.set，任一項超過單項上限（8KB）→ 整包被拒，所有欄位都存不進
// 現在：load() 結束時記下「表單當時的樣子」（_saveBaseline），存檔時只挑跟那份不同的
// 項目，同一個同步區段內發出 local / sync 各一次寫入；寫成功的項目才推進 baseline，
// 失敗的留著下次再試。
//
// 兩份內容的分工：
//   - 「有沒有變」看 form-only 內容（existing 給空物件組出來的），不受別處寫入 storage 影響
//   - 「寫什麼」用 _syncExisting（storage 現值）組出來的內容，保住表單沒有的欄位
const _REMOVE = '\u0000remove'; // 特殊標記：這一項要從 storage 移除（JSON.stringify 不會產生這個字串）
/** @type {Map<string, string>|null} id（`area:key`）→ form-only 內容的 JSON；null = load 還沒跑完 */
let _saveBaseline = null;
/** storage.sync 內表單沒有對應欄位的現值來源（見 _buildSettingsFromForm 的 existing） */
let _syncExisting = {};
const _SYNC_EXISTING_KEYS = ['geminiConfig', 'pricing', 'ytSubtitle'];
/** 單獨寫入仍被拒（超過單項上限）的項目：id → 被拒當下的內容 JSON。內容沒變就不再重送 */
const _tooLargeEntries = new Map();

browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync') return;
  for (const k of _SYNC_EXISTING_KEYS) {
    if (!changes[k]) continue;
    if (changes[k].newValue === undefined) delete _syncExisting[k];
    else _syncExisting[k] = stripChunkMarker(changes[k].newValue);
  }
});

/** 表單現況 → 一筆一項的清單（id → { area, key, value | remove, json }） */
function _collectSaveEntries(existing) {
  const { settings, secrets } = _buildSettingsFromForm(existing);
  // 固定術語表 / 禁用詞走 local（避開 sync 每 key 8KB 上限，批次 6）；其餘 sync
  const { syncPart, localPart } = splitSettingsPatch(settings);
  const entries = new Map();
  const put = (area, key, value) => entries.set(`${area}:${key}`, { area, key, value, json: JSON.stringify(value) });
  for (const [k, v] of Object.entries(syncPart)) put('sync', k, v);
  for (const [k, v] of Object.entries(localPart)) put('local', k, v);
  for (const [k, v] of Object.entries(secrets)) put('local', k, v);
  // 禁用詞表未客製 → 不物化：記成「移除」（local 現行位置 + sync 舊版殘留）
  if (!entries.has('local:forbiddenTerms')) {
    entries.set('local:forbiddenTerms', { area: 'local', key: 'forbiddenTerms', remove: true, json: _REMOVE });
  }
  return entries;
}

/**
 * load() 結束時呼叫：記下表單現況當 baseline。
 * 例外——storage 已有這一項、但內容跟「表單會寫回去的」不一樣（舊版留下的超出範圍數值、
 * 已下架的模型、等於預設卻被寫死的禁用詞表…）：不記進 baseline，下一次自動存檔照舊把
 * 整理過的值寫回去（跟改版前「任何一次存檔都會順手整理」一致）。storage 沒有的項目
 * 則不會只因為開了設定頁就被寫入預設值。
 * @param {object} syncSaved   storage.sync 全部內容（load 讀到的）
 * @param {object} localSaved  storage.local 內由本表單管的項目
 */
function _captureSaveBaseline(syncSaved, localSaved) {
  _syncExisting = {};
  for (const k of _SYNC_EXISTING_KEYS) {
    if (Object.prototype.hasOwnProperty.call(syncSaved, k)) _syncExisting[k] = syncSaved[k];
  }
  _tooLargeEntries.clear();
  const formOnly = _collectSaveEntries({});
  const wouldWrite = _collectSaveEntries(_syncExisting);
  const baseline = new Map();
  for (const [id, e] of formOnly) {
    const stored = e.area === 'sync' ? syncSaved : localSaved;
    const w = wouldWrite.get(id);
    if (Object.prototype.hasOwnProperty.call(stored, e.key)
        && (w.remove || JSON.stringify(stored[e.key]) !== w.json)) continue;
    baseline.set(id, e.json);
  }
  _saveBaseline = baseline;
}

/** 這一刻有哪些項目該寫（同步）。回傳 [{ id, area, key, value | remove, json, formJson }] */
function _computePendingWrites() {
  if (!_saveBaseline) return [];
  const formOnly = _collectSaveEntries({});
  const full = _collectSaveEntries(_syncExisting);
  const out = [];
  for (const [id, f] of formOnly) {
    if (_saveBaseline.get(id) === f.json) continue;
    const e = full.get(id);
    // 上次單獨寫入就被拒、內容也沒再改 → 重送只會再被拒一次，不送（訊息照樣顯示）
    if (_tooLargeEntries.get(id) === e.json) continue;
    out.push({ ...e, id, formJson: f.json });
  }
  return out;
}

/**
 * 把 pending 項目發出去。**所有 storage 呼叫都在第一個 await 之前發出**（local 一次 set、
 * sync 一次 set，加上有需要才有的 remove），關頁當下呼叫也送得出去。
 * 回傳的 promise 在全部落定後 resolve 成 { failed: [{ entry, error }] }，不 reject。
 */
function _issueWrites(pending) {
  const localSet = {}, syncSet = {}, localRemove = [];
  for (const e of pending) {
    if (e.remove) localRemove.push(e.key);
    else if (e.area === 'local') localSet[e.key] = e.value;
    else syncSet[e.key] = e.value;
  }
  const settle = (fn) => { try { return Promise.resolve(fn()).then(() => null, (err) => err || new Error('unknown')); } catch (err) { return Promise.resolve(err); } };
  const none = Promise.resolve(null);
  const pLocalSet = Object.keys(localSet).length ? settle(() => browser.storage.local.set(localSet)) : none;
  const pLocalRemove = localRemove.length
    ? settle(() => Promise.all([browser.storage.local.remove(localRemove), browser.storage.sync.remove(localRemove)]))
    : none;
  const syncKeys = Object.keys(syncSet);
  const pSyncSet = syncKeys.length ? settle(() => syncStore.set(syncSet)) : none;

  return (async () => {
    const [errLocalSet, errLocalRemove, errSyncSet] = await Promise.all([pLocalSet, pLocalRemove, pSyncSet]);
    const failed = [];
    const done = (e) => {
      _saveBaseline?.set(e.id, e.formJson);
      _tooLargeEntries.delete(e.id);
      if (e.area === 'sync' && _SYNC_EXISTING_KEYS.includes(e.key)) _syncExisting[e.key] = e.value;
    };
    const syncEntries = [];
    for (const e of pending) {
      if (e.remove) { if (errLocalRemove) failed.push({ entry: e, error: errLocalRemove }); else done(e); }
      else if (e.area === 'local') { if (errLocalSet) failed.push({ entry: e, error: errLocalSet }); else done(e); }
      else syncEntries.push(e);
    }
    if (!errSyncSet) {
      syncEntries.forEach(done);
    } else if (syncEntries.length === 1) {
      failed.push({ entry: syncEntries[0], error: errSyncSet });
    } else {
      // sync.set 是整包成敗：一項超過單項上限，同一包的其他項目也跟著存不進（L-2）。
      // 逐項重送，把存得進的先存好，只留下真正有問題的那一項回報——哪一項過不了由瀏覽器
      // 自己判定，不自己算位元組（各瀏覽器計算方式不同）
      for (const e of syncEntries) {
        const err = await settle(() => syncStore.set({ [e.key]: e.value }));
        if (err) failed.push({ entry: e, error: err }); else done(e);
      }
    }
    for (const f of failed) {
      if (f.entry.area === 'sync' && _isPerItemQuotaError(f.error, f.entry)) _tooLargeEntries.set(f.entry.id, f.entry.json);
    }
    return { failed };
  })();
}

// 「這一項單獨寫也被拒」是不是因為超過 storage.sync 單項上限。錯誤訊息點名單項上限就算；
// 訊息只講配額（各瀏覽器措辭不同，寫入頻率上限也叫配額）時，再看內容是否真的接近上限
function _isPerItemQuotaError(err, entry) {
  const msg = String(err?.message || err || '');
  if (/PER_ITEM/i.test(msg)) return true;
  if (!/quota/i.test(msg)) return false;
  const limit = Number(browser.storage.sync.QUOTA_BYTES_PER_ITEM) || 8192;
  const bytes = new TextEncoder().encode(entry.key + entry.json).length;
  return bytes > limit * 0.85;
}

// 超過單項上限的項目 → 給使用者看的位置（分頁名 › 欄位名；每一項裡長度不設限的就是這個欄位）
const _TOO_LARGE_FIELD_LABELS = {
  geminiConfig: ['options.tab.gemini', 'options.gemini.params.systemPromptLabel'],
  glossary: ['options.tab.glossary', 'options.glossary.auto.promptLabel'],
  ytSubtitle: ['options.tab.youtube', 'options.yt.prompt.advSummary'],
  customProvider: ['options.tab.customProvider', 'options.cp.systemPromptLabel'],
  domainRules: ['options.tab.settings', 'options.domain.heading'],
};
function _tooLargeMessage() {
  const names = [..._tooLargeEntries.keys()].map((id) => {
    const key = id.slice(id.indexOf(':') + 1);
    const label = _TOO_LARGE_FIELD_LABELS[key];
    return label ? `${_t(label[0])} › ${_t(label[1])}` : key;
  });
  return _t('options.action.saveTooLarge', { fields: names.join(' / ') });
}

async function _saveImpl() {
  // load() 還沒跑完（表單還沒填好）就有變更進來：晚一點再存，不拿半填的表單去寫
  if (!_saveBaseline) { scheduleAutoSave(); return; }
  const { failed } = await _issueWrites(_computePendingWrites());
  const other = failed.find((f) => !_tooLargeEntries.has(f.entry.id));
  if (other) throw other.error;
  if (_tooLargeEntries.size > 0) {
    // 其他項目都已存好，只有太長的這幾項沒存——紅條留著並指名欄位，縮短後會自動再存
    showSaveBar('dirty', _tooLargeMessage());
    return;
  }
  // 顯示綠色「已自動儲存」提示條（手動儲存按鈕已移除，改自動存檔）
  showSaveBar('saved', _t('options.action.savedBar'));
}

// 自動存檔：手動「儲存設定」按鈕已移除，任一控制項變更由 markDirty → scheduleAutoSave 觸發 save()。

// v1.5.7: 自訂 Provider API Key 顯示 / 隱藏切換
$('cp-toggle-apiKey').addEventListener('click', () => {
  const input = $('cp-apiKey');
  const btn = $('cp-toggle-apiKey');
  if (input.type === 'password') {
    input.type = 'text';
    btn.textContent = _t('options.action.hide');
  } else {
    input.type = 'password';
    btn.textContent = _t('options.action.show');
  }
});

// v1.5.7: 自訂模型 API 測試
$('cp-test-apiKey').addEventListener('click', async () => {
  await runApiTest({
    btn: $('cp-test-apiKey'),
    resultEl: $('cp-test-apiKey-result'),
    sendMessage: () => browser.runtime.sendMessage({
      type: 'TEST_CUSTOM_PROVIDER',
      payload: {
        baseUrl: ($('cp-baseUrl').value || '').trim(),
        model: ($('cp-model').value || '').trim(),
        apiKey: ($('cp-apiKey').value || '').trim(),
        apiFormat: $('cp-api-format')?.value === 'responses' ? 'responses' : 'chat',
        extraHeadersJson: ($('cp-extra-headers-json')?.value || '').trim(),
      },
    }),
  });
});
// P1 (v1.8.59): 切換目標語言時同步 prompt textarea
//
// 對單一 textarea 跑同步邏輯:
//   - 若 textarea 內容是「視為未客製」(空 / trim 等於三 target 任一 effective default)
//     → 自動更新為新 target 的 effective default,hint 隱藏
//   - 若 textarea 內容已客製(不等於任一 default)
//     → 保留 textarea,hint 顯示警示提醒使用者「prompt 沒跟著切」
function _syncPromptTextareaToTarget(textareaId, hintId, getEffectiveFn) {
  const textarea = $(textareaId);
  const hint = $(hintId);
  if (!textarea) return;
  const tl = _currentTargetLang;
  const cur = textarea.value || '';
  // 所有 target 各自的 effective default 對 cur 跑比對(走 storage.js normalize 邏輯,
  // 容忍歷史小幅修字,例如 v1.8.59 的「中國大陸」→「中國」)。
  // 任一命中 → 視為「未客製」,自動覆蓋為新 target 的 default;否則保留 + show hint。
  // v1.10.46:判定下沉到 lib/storage.js 共用(跟 _buildEffective 的未客製判定同源)。
  const treatedAsUnchanged = isPromptUnchangedFromAnyTargetDefault(cur, getEffectiveFn);
  if (treatedAsUnchanged) {
    textarea.value = getEffectiveFn(tl, '');
    if (hint) hint.hidden = true;
  } else {
    if (hint) hint.hidden = false;
  }
  _updatePromptStatusBadge(textareaId, getEffectiveFn);
}

// Prompt 欄位旁的「預設 / 已自訂」標示。判定與 runtime 同源（isPromptUnchangedFromAnyTargetDefault
// = lib/storage.js _buildEffective 用的那一條），標「預設」的就是會自動跟著新版預設走的。
// data-i18n 一併掛上，介面語言切換時 applyI18n 會重翻。
const PROMPT_STATUS_FIELDS = [
  ['systemInstruction', getEffectiveSystemPrompt],
  ['glossaryPrompt', getEffectiveGlossaryPrompt],
  ['ytSystemPrompt', getEffectiveSubtitleSystemPrompt],
  ['cp-systemPrompt', getEffectiveSystemPrompt],
];
function _updatePromptStatusBadge(textareaId, getEffectiveFn) {
  const textarea = $(textareaId);
  const badge = $(`${textareaId}-status`);
  if (!textarea || !badge) return;
  const isDefault = isPromptUnchangedFromAnyTargetDefault(textarea.value || '', getEffectiveFn);
  const key = isDefault ? 'options.prompt.status.default' : 'options.prompt.status.custom';
  badge.dataset.i18n = key;
  badge.textContent = _t(key);
  badge.classList.toggle('is-custom', !isDefault);
  badge.hidden = false;
}
// 打字當下即時更新標示（只動標示，不覆寫欄位內容）
for (const [id, fn] of PROMPT_STATUS_FIELDS) {
  $(id)?.addEventListener('input', () => _updatePromptStatusBadge(id, fn));
}

// 四個 textarea 一起跑(主翻譯 / 術語表抽取 / YouTube 字幕 / 自訂模型)
//   自訂模型 cp-systemPrompt 預設等於 Gemini DEFAULT_SYSTEM_PROMPT(line 364 of storage.js),
//   所以共用 getEffectiveSystemPrompt 同一個 factory。
function updateAllPromptTargetHints() {
  _syncPromptTextareaToTarget('systemInstruction', 'systemInstruction-target-hint', getEffectiveSystemPrompt);
  _syncPromptTextareaToTarget('glossaryPrompt', 'glossaryPrompt-target-hint', getEffectiveGlossaryPrompt);
  _syncPromptTextareaToTarget('ytSystemPrompt', 'ytSystemPrompt-target-hint', getEffectiveSubtitleSystemPrompt);
  _syncPromptTextareaToTarget('cp-systemPrompt', 'cp-systemPrompt-target-hint', getEffectiveSystemPrompt);
}

// v1.9.16:翻譯目標語言 picker 搬到 popup,options 改用 storage.onChanged 監聽。
// popup 寫 targetLanguage → 這裡同步更新 _currentTargetLang + 三條 refresher
// (prompt textarea hint / 語言偵測 label / 禁用詞表預設)。如此使用者在 options
// 開著的同時於 popup 切 target,options 內畫面立刻反映新 target,不需 reload。
browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync' || !changes.targetLanguage) return;
  const nv = changes.targetLanguage.newValue;
  if (typeof nv !== 'string' || !TARGET_LANGUAGES.includes(nv)) return;
  if (nv === _currentTargetLang) return;
  const prevTl = _currentTargetLang;
  _currentTargetLang = nv;
  updateAllPromptTargetHints();
  // 禁用詞清單依 target 重對：目前內容視為未客製(以舊 target 的預設判斷)
  // 切到非 zh-TW → 清空(en/zh-CN 不需要禁用中國用語);切到 zh-TW → 還原預設。
  // 已客製化(含 zh-TW 刻意清空的停用空表)不動，保留使用者手動編輯結果。
  _syncForbiddenTermsToTarget(nv, prevTl);
});

// 2026-07-08 review:popup 也會寫 glossary.enabled / ytSubtitle.autoTranslate(popup
// 快速 toggle)。options 開著時若不反向同步 checkbox，下一次 autosave 會用「開頁時
// 載入的 stale checkbox 值」把 popup 剛寫的值蓋回去(同一份事實兩條 path,§5)。
// 程式化改 .checked 不會 fire change event，不會觸發 autosave 迴圈。
browser.storage.onChanged.addListener((changes, area) => {
  if (area !== 'sync') return;
  const gEnabled = changes.glossary?.newValue?.enabled;
  if (typeof gEnabled === 'boolean' && $('glossaryEnabled')) {
    $('glossaryEnabled').checked = gEnabled;
  }
  const ytAuto = changes.ytSubtitle?.newValue?.autoTranslate;
  if (typeof ytAuto === 'boolean' && $('ytAutoTranslate')) {
    $('ytAutoTranslate').checked = ytAuto;
  }
});

// 批次 8 D7:UI 語系 refresh 收斂單一函式——原本 change handler 同步跑一套、
// storage.onChanged(發起頁自身也 fire,i18n.js subscribeUiLanguageChange)再跑一套:
// 每次切語言 applyI18n 全頁重 render 兩次、EXCHANGE_RATE_GET 發兩次,且新增動態字串
// renderer 要記得改兩處。change handler 保留「立即套用」體感(subscribe 有時延遲),
// onChanged 那趟靠 _lastAppliedUiDictLang dedupe 變 no-op(applyUiLanguageRefresh 冪等,
// 同語言重跑無意義)。
let _lastAppliedUiDictLang = null;
function applyUiLanguageRefresh(dictLang) {
  if (dictLang === _lastAppliedUiDictLang) return;
  _lastAppliedUiDictLang = dictLang;
  refreshUiLanguageDependents(dictLang);
}

// 介面語言相關的整批重繪：load()（picker value 同步後）與切換介面語言共用的單一資料源。
// 新增任何用 _t() 動態組出來的字串，renderer 加在這裡，兩條路徑一起生效
function refreshUiLanguageDependents(dictLang) {
  const I18N = window.__SK?.i18n;
  if (!I18N) return;
  I18N.applyI18n(document, dictLang);
  refreshModelPriceLabels();
  { const _vEl = $('options-version');
    if (_vEl) _vEl.textContent = 'v' + browser.runtime.getManifest().version; }
  // iOS 上架提示 pill 的 storefront 跟著 UI 語系走
  if (I18N.iosAppStoreUrl && $('ios-promo')) $('ios-promo').href = I18N.iosAppStoreUrl(dictLang);
  // 動態 dropdown(refreshSlotDropdownLabels)用 _t() 取 prefix,UI 語系切換要重組
  refreshSlotDropdownLabels();
  // 自訂快速鍵 recorder:「（預設）」後綴 / 「未設定」文案要跟上新語言
  renderShortcutRecorders();
  // #currency-rate-display 不掛 data-i18n,主動重 render 拿新語言匯率字串
  refreshExchangeRateDisplay();
  // 幣值 section 隨 UI 語言切換顯示 / 隱藏
  _updateCurrencySectionVisibility();
  // opacity label / 字幕 prompt hint 是純動態 _t() 計算,applyI18n 不碰
  _renderToastOpacityLabel($('toastOpacity')?.value || 70);
  if (_usageSyncStatus) { renderUsageSyncStatus(); loadUsageData(); } // 狀態列與裝置選單是動態組的字串
  setSettingsSyncResult('ok', ''); // 上一次操作的結果是舊語言，清掉
  _renderFloatingOpacityLabel($('floatingIconOpacity')?.value || 70);
  updateYtPromptCostHint();
  // 網域術語表清單 / 面板標題的「（路徑範圍）」後綴跟上新語言
  refreshDomainKeyLabels();
  // Temperature 註記是動態 _t() 文字，跟上新語言
  refreshTemperatureNotes();
  // 禁用詞表格三欄的 placeholder 是 render 時用 _t() 寫死進 input 的
  refreshForbiddenPlaceholders();
}

// P2 (v1.8.60):#uiLanguage picker change handler — 立刻寫 storage(UI 跟著切),
// 不需等「儲存設定」。subscribe callback 會 reapply applyI18n + refreshSlotDropdownLabels。
$('uiLanguage')?.addEventListener('change', async () => {
  const v = $('uiLanguage').value;
  const ul = UI_LANGUAGES.includes(v) ? v : 'auto';
  try {
    await browser.storage.sync.set({ uiLanguage: ul });
  } catch (err) {
    console.error('[shinkansen] uiLanguage set failed', err);
  }
  // 立刻 reapply:subscribe 機制有時延遲,使用者體感「按了但沒變」很糟,直接同步觸發。
  // (批次 8 D7:與 subscribe callback 共用 applyUiLanguageRefresh,dedupe 防雙重執行)
  if (window.__SK?.i18n) {
    applyUiLanguageRefresh(window.__SK.i18n.getUiLanguage(ul));
  }
});

// 判斷 terms 是否「視為未客製」(純函式，jest 抽測用；2026-07-09 target-aware 化):
//   任何 target：逐條等於 defaults(DEFAULT_FORBIDDEN_TERMS)→ 未客製
//     (含「autosave 物化殘留 26 條後才把 target 切走」的情形，可回收)
//   非 zh-TW target：空表 = 該 target 的預設 → 未客製
//   zh-TW target：空表 = 使用者刻意清空(停用黑名單，v1.5.6 語意)→ 已客製，必須寫入。
//     舊版把空表一律視為未客製，zh-TW 使用者清空停用會在下一次判斷被還原成預設。
function isForbiddenTermsDefaultFor(terms, tl, defaults) {
  if (!Array.isArray(terms)) return false;
  if (terms.length === 0) return tl !== 'zh-TW';
  // 等於舊版預設快照(物化殘留)也算未客製 → autosave 會回收 key，使用者立即吃到新預設條目
  if (tl === 'zh-TW' && isLegacyDefaultForbiddenTerms(terms)) return true;
  if (terms.length !== defaults.length) return false;
  for (let i = 0; i < terms.length; i++) {
    const a = terms[i];
    const b = defaults[i];
    if ((a?.forbidden || '') !== b.forbidden || (a?.replacement || '') !== b.replacement) {
      return false;
    }
  }
  return true;
}

async function _syncForbiddenTermsToTarget(newTl, oldTl) {
  // 切換當下表格內容還對應舊 target,「未客製」必須以舊 target 的預設判斷
  //(否則 en→zh-TW 時空表會被誤判成「zh-TW 刻意停用」而不給預設)
  if (!isForbiddenTermsDefaultFor(forbiddenTerms, oldTl, DEFAULT_FORBIDDEN_TERMS)) return; // 已客製化不動
  // 清單可能跟目標語言一起被寫入（匯入、套用伺服器的設定、復原、另一個設定頁），表格還是舊的：
  // 能不能刪要看 storage 現值，不能只看表格。寫入端一律先寫清單再寫目標語言，這裡讀到的就是新值
  const { forbiddenTerms: stored } = await browser.storage.local.get('forbiddenTerms');
  if (newTl !== _currentTargetLang) return; // 等待期間又換了語言，由後面那次處理
  const customized = Array.isArray(stored) && !isLegacyDefaultForbiddenTerms(stored)
    && !isForbiddenTermsDefaultFor(stored, newTl, DEFAULT_FORBIDDEN_TERMS);
  if (customized) forbiddenTerms = stored;
  else forbiddenTerms = newTl === 'zh-TW' ? DEFAULT_FORBIDDEN_TERMS.map(t => ({ ...t })) : [];
  renderForbiddenTermsTable();
  if (customized) return;
  // 未客製 → storage 不該殘留 key：回收既有物化殘留 + 修「listener 只改 UI 不寫
  // storage」的 desync，讓 getSettings「未寫入才依 target 給預設」立即恢復生效
  browser.storage.local.remove('forbiddenTerms');
  browser.storage.sync.remove('forbiddenTerms');
}

$('yt-reset-prompt').addEventListener('click', () => {
  // P1: 依當前 target 給對應 effective default(zh-TW 走原 DEFAULT_SUBTITLE,其他走 UNIVERSAL 注入後)
  const tl = _currentTargetLang;
  $('ytSystemPrompt').value = getEffectiveSubtitleSystemPrompt(tl, '');
  markDirty(); // 值已變更，標記為未儲存
  // v1.8.61:reset 後 textarea 已等於 effective default,但「你已客製化」hint 還殘留
  // hidden=false。重 calc target-mismatch hint 可見性,讓 hint 自動消失。
  updateAllPromptTargetHints();
});
// W7:文件翻譯設定已搬到 translate-doc/settings.html(獨立 page),不在 options 內
// v1.5.8: 自訂模型「重置為預設 Prompt」按鈕——把 textarea 重設為 Gemini 同款 DEFAULT_SYSTEM_PROMPT
// P1 (v1.8.59):依當前 target picker 給對應 effective default(zh-TW 走 DEFAULT,其他走 UNIVERSAL 注入後)
$('cp-reset-prompt')?.addEventListener('click', () => {
  const tl = _currentTargetLang;
  $('cp-systemPrompt').value = getEffectiveSystemPrompt(tl, '');
  markDirty();
  // v1.8.61:同 yt-reset-prompt,reset 後 hint 應自動消失
  updateAllPromptTargetHints();
});

// v1.5.8: Gemini 分頁「重設所有參數」按鈕 — 把本分頁所有欄位填回 DEFAULT_SETTINGS 對應值。
// 不直接寫 storage（要使用者按「儲存設定」才生效），避免誤觸毀掉自訂設定無法回復。
// 不影響其他分頁（術語表 / 禁用詞 / 自訂模型 / YouTube 字幕）；要全部清空仍走「一般設定 → 回復預設設定」。
$('gemini-reset-all')?.addEventListener('click', () => {
  if (!confirm(_t('options.gemini.resetAllConfirm'))) return;
  const D = DEFAULTS;
  // v1.6.15: 全域 #model dropdown 已移除，不再 reset 模型 UI；只 reset service tier。
  // settings.geminiConfig.model 由「儲存設定」按鈕從 storage 讀回沿用。
  $('serviceTier').value = D.geminiConfig.serviceTier;
  // LLM 參數
  $('temperature').value     = D.geminiConfig.temperature;
  $('maxOutputTokens').value = D.geminiConfig.maxOutputTokens;
  // P1: 依當前 target 給對應 effective default(zh-TW 走原 DEFAULT,其他走 UNIVERSAL 注入後)
  {
    const tl = _currentTargetLang;
    $('systemInstruction').value = getEffectiveSystemPrompt(tl, '');
  }
  // 計價
  // v1.6.16: 後備路徑單價 UI 已移除，reset 不再動 settings.pricing 欄位。
  // v1.6.14: per-model override 欄位 reset 為空（預設 modelPricingOverrides:{} 對應 UI 全空 = 走內建表）。
  // 清單由 MODEL_OVERRIDE_FIELDS 驅動(單一資料源),不再手列 ID
  for (const f of MODEL_OVERRIDE_FIELDS) {
    for (const id of [f.input, f.output, f.discount]) {
      const el = $(id);
      if (el) el.value = '';
    }
  }
  $('maxRetries').value = D.maxRetries;
  // 效能
  $('maxConcurrentBatches').value = D.maxConcurrentBatches;
  $('maxUnitsPerBatch').value     = D.maxUnitsPerBatch;
  $('maxCharsPerBatch').value     = D.maxCharsPerBatch;
  $('maxTranslateUnits').value    = D.maxTranslateUnits;
  // v1.8.3: 只翻文章開頭重設
  $('partialModeEnabled').checked = D.partialMode.enabled;
  $('partialModeMaxUnits').value  = D.partialMode.maxUnits;
  markDirty();
  // v1.8.61:reset systemInstruction textarea 後 hint 應自動消失(同 yt/cp reset)
  updateAllPromptTargetHints();
  $('save-gemini-status').textContent = _t('options.gemini.resetAllDone');
  setTimeout(() => { $('save-gemini-status').textContent = ''; }, 4000);
});

// v1.4.13: preset engine 下拉切換時隱藏/顯示 model row
for (const slot of [1, 2, 3]) {
  $(`preset-engine-${slot}`).addEventListener('change', () => updatePresetModelVisibility(slot));
  // 引擎 / 模型一變，Temperature 欄位的可用狀態跟著重算
  $(`preset-engine-${slot}`).addEventListener('change', refreshTemperatureNotes);
  $(`preset-model-${slot}`).addEventListener('change', refreshTemperatureNotes);
}
$('glossaryModel').addEventListener('change', refreshTemperatureNotes);
$('ytModel').addEventListener('change', refreshTemperatureNotes);

// preset 標籤輸入時即時刷新「工具列翻譯本頁按鈕」「自動翻譯網站」兩個下拉選單的顯示文字
for (const slot of [1, 2, 3]) {
  $(`preset-label-${slot}`)?.addEventListener('input', refreshSlotDropdownLabels);
}

// v1.5.8: 字幕引擎下拉切換時更新 section 可見性 + 重算 cost hint
$('ytEngine')?.addEventListener('change', () => {
  updateYtSectionVisibility();
  updateYtPromptCostHint();
});
// v1.5.8: 字幕模型 / 計價變動時重算 cost hint
// v1.6.15: 移除 'model'（全域 dropdown 已移除）。preset-model-2 切換不影響字幕成本估算
// 因為字幕用獨立的 ytSubtitle.model；字幕 prompt token 成本估算只看字幕端設定。
// v1.6.16: 移除 'inputPerMTok'（後備路徑單價 UI 已移除）
for (const id of ['ytModel', 'ytInputPerMTok', 'cp-model', 'cp-inputPerMTok']) {
  $(id)?.addEventListener('change', updateYtPromptCostHint);
  $(id)?.addEventListener('input', updateYtPromptCostHint);
}

// v1.8.41:Base URL 改成 http:// 時即時提示 Firefox HTTPS-Only Mode 警告
$('cp-baseUrl')?.addEventListener('input', refreshFirefoxHttpsWarn);

// v1.2.39: 切換 YouTube 模型時自動帶入參考計價（與主模型的邏輯相同）
$('ytModel').addEventListener('change', () => {
  const model = $('ytModel').value;
  if (!model) {
    // 空 = 與主模型相同，清空計價欄位讓 placeholder 顯示
    $('ytInputPerMTok').value  = '';
    $('ytOutputPerMTok').value = '';
    return;
  }
  const p = MODEL_PRICING[model];
  if (p) {
    $('ytInputPerMTok').value  = p.input;
    $('ytOutputPerMTok').value = p.output;
  }
});

// ─── v0.94: 儲存狀態提示條 ──────────────────────────────────
let saveBarHideTimer = null;
function showSaveBar(state, text) {
  const bar = $('save-bar');
  bar.textContent = text;
  bar.className = 'save-bar ' + state; // 'dirty' 或 'saved'
  bar.hidden = false;
  if (saveBarHideTimer) clearTimeout(saveBarHideTimer);
  if (state === 'saved') {
    saveBarHideTimer = setTimeout(() => { bar.hidden = true; }, 3000);
  }
}
// ─── 自動存檔 ──────────────────────────────────────────────
// 手動「儲存設定」按鈕已移除：任一控制項變更 → markDirty → debounce 後自動 save()，
// 使用者不需手動存檔。debounce 讓連續打字 / 拉 slider 只在停手後存一次。
let _autoSaveTimer = null;
function scheduleAutoSave() {
  if (_autoSaveTimer) clearTimeout(_autoSaveTimer);
  _autoSaveTimer = setTimeout(() => { _autoSaveTimer = null; save(); }, 600);
}
// 2026-09-11 code review §3.7-3：改完欄位立刻關頁 / 切走（600ms debounce 還沒到）
// 原本整筆變更丟掉。pagehide 時把還沒寫的變更立刻發出去。
// 2026-12-24 L-1：關頁當下只有「handler 這個同步區段內發出的 storage 呼叫」送得出去，
// 所以不走 save()（它在進行中的存檔後面排隊、又要等寫入結果），直接同步算出差異並發出；
// 寫入結果等不到也無妨。進行中的那次存檔還沒推進 baseline，這裡會把同一批連同更新的
// 變更再發一次，後發的蓋掉先發的，結果是最新表單
window.addEventListener('pagehide', () => {
  if (!_autoSaveTimer && !_saveInFlight) return;
  if (_autoSaveTimer) { clearTimeout(_autoSaveTimer); _autoSaveTimer = null; }
  _savePending = false;
  try { _issueWrites(_computePendingWrites()); } catch { /* 關頁中，無處回報 */ }
});
// 「回復預設」/「匯入」這類整批改寫 storage 的動作開始前呼叫：取消還沒發出的自動存檔、
// 等進行中的那一次寫完。不這樣做，改完欄位 600ms 內按回復預設 / 匯入，稍後才跑的自動存檔
// 會把畫面上的舊值整份寫回去，蓋掉剛回復 / 匯入的結果
async function quiesceAutoSave() {
  if (_autoSaveTimer) { clearTimeout(_autoSaveTimer); _autoSaveTimer = null; }
  _savePending = false;
  while (_saveInFlight) { _savePending = false; await new Promise((r) => setTimeout(r, 20)); }
}
// 「存到伺服器」這類要用到最新設定的動作：把剛改、還沒寫入的先存完（跟 quiesceAutoSave 相反，那支是丟掉）
async function flushAutoSave() {
  if (_autoSaveTimer) { clearTimeout(_autoSaveTimer); _autoSaveTimer = null; await save(); }
  while (_saveInFlight) await new Promise((r) => setTimeout(r, 20));
}
function markDirty() {
  scheduleAutoSave();
  const bar = $('save-bar');
  // 若目前是「已自動儲存」綠條還在，不立即覆蓋（等它自己消失）
  if (bar.classList.contains('saved') && !bar.hidden) return;
  showSaveBar('dirty', _t('options.action.dirtyBar'));
}
// 監聽設定分頁與 Gemini 分頁內所有 input / select / textarea 的變更
document.getElementById('tab-settings').addEventListener('input', markDirty);
document.getElementById('tab-settings').addEventListener('change', markDirty);
document.getElementById('tab-gemini').addEventListener('input', markDirty);
document.getElementById('tab-gemini').addEventListener('change', markDirty);
document.getElementById('tab-glossary').addEventListener('input', markDirty);
document.getElementById('tab-glossary').addEventListener('change', markDirty);
// v1.5.6: 禁用詞清單分頁
document.getElementById('tab-forbidden').addEventListener('input', markDirty);
document.getElementById('tab-forbidden').addEventListener('change', markDirty);
// v1.5.7: 自訂 Provider 分頁
document.getElementById('tab-custom-provider').addEventListener('input', markDirty);
document.getElementById('tab-custom-provider').addEventListener('change', markDirty);
// v1.2.13: YouTube 字幕分頁也需要 dirty 偵測
document.getElementById('tab-youtube').addEventListener('input', markDirty);
document.getElementById('tab-youtube').addEventListener('change', markDirty);
// tab-log 的 debugLog checkbox 是真實設定，需要單獨監聽
// （tab-log 不在 tab-level delegation 內，因為其他 log 控制項是純 UI 不需要 dirty）
// 只有實際需要存的 checkbox 才個別掛 markDirty
$('debugLog').addEventListener('change', markDirty);
$('ytDebugToast').addEventListener('change', markDirty);
$('ytOnTheFly').addEventListener('change', markDirty);

// v1.8.41：幣值 radio change → currentCurrencyState 同步，並重新渲染用量分頁
// （用量分頁可能已渲染好，radio 切換後表格 / 累計 / chart 都要立即反映）
function rerenderUsageWithCurrency() {
  // 表格 + 累計卡片
  if (allUsageRecords.length) applyUsageSearch();
  // chart（若已渲染過）
  if (lastChartData) renderChart(lastChartData);
}

for (const r of document.querySelectorAll('input[name="displayCurrency"]')) {
  r.addEventListener('change', () => {
    currentCurrencyState.currency = getDisplayCurrency();
    rerenderUsageWithCurrency();
  });
}

// v1.8.41：重新抓取匯率按鈕（force fetch，跳過 freshness 檢查）
$('refresh-rate-btn')?.addEventListener('click', async () => {
  const btn = $('refresh-rate-btn');
  const el = document.getElementById('currency-rate-display');
  btn.disabled = true;
  btn.dataset.state = 'loading';
  btn.textContent = _t('options.currency.refreshing');
  try {
    const resp = await browser.runtime.sendMessage({ type: 'EXCHANGE_RATE_REFRESH' });
    if (resp?.ok) {
      currentCurrencyState = {
        currency: getDisplayCurrency(),
        rate: resp.rate,
        fetchedAt: resp.fetchedAt,
        source: resp.source,
      };
      el.textContent = formatRateLine(resp);
      // 已渲染的用量分頁也要重算金額
      rerenderUsageWithCurrency();
    } else {
      el.textContent = _t('options.currency.refreshFailed', {
        error: resp?.error || _t('common.errorUnknown'),
        rate: Number(resp?.rate || 31.6).toFixed(2),
      });
    }
  } catch (err) {
    el.textContent = _t('options.currency.refreshFailedShort', { error: err?.message || err });
  } finally {
    btn.disabled = false;
    btn.dataset.state = '';
    btn.textContent = _t('options.currency.refresh');
  }
});

// 顯示/隱藏 API Key 切換（v0.63）— 讓使用者能確認貼上去的 key 沒有貼錯
$('toggle-api-key').addEventListener('click', () => {
  const input = $('apiKey');
  const btn = $('toggle-api-key');
  if (input.type === 'password') {
    input.type = 'text';
    btn.textContent = _t('options.action.hide');
    btn.setAttribute('aria-label', _t('options.apiKey.hideAria'));
  } else {
    input.type = 'password';
    btn.textContent = _t('options.action.show');
    btn.setAttribute('aria-label', _t('options.apiKey.showAria'));
  }
});

// v1.5.7: 通用「測試 API」UI helper — 兩個測試按鈕共用 loading / 結果顯示流程
async function runApiTest({ btn, resultEl, sendMessage }) {
  btn.disabled = true;
  btn.dataset.state = 'loading';
  btn.textContent = _t('options.action.testing');
  resultEl.hidden = false;
  resultEl.dataset.state = 'loading';
  resultEl.textContent = _t('options.action.testingConnect');
  try {
    const resp = await sendMessage();
    if (resp?.ok) {
      resultEl.dataset.state = 'ok';
      // 2026-10-07 code review P2-5：成功文案由這裡依 UI 語系組（背景只回 code + params），
      // 字面 key 走靜態對映讓 i18n-key-references 掃得到
      const OK_KEYS = { okModel: 'options.action.connectOkModel', okUsage: 'options.action.connectOkUsage' };
      const okKey = OK_KEYS[resp.code];
      resultEl.textContent = '✓ ' + (okKey ? _t(okKey, resp.params) : (resp.message || _t('options.action.connectOk')));
    } else {
      resultEl.dataset.state = 'fail';
      // 失敗：背景帶 errorCode 的走 error code 協定查 error.bg.*（八語）；provider 自己回的
      // 英文 error.message 沒 code，原樣顯示（ground truth 證據不翻）
      const I18N = window.__SK?.i18n;
      const coded = (resp?.errorCode && I18N?.bgErrorMessage) ? I18N.bgErrorMessage(resp, $('uiLanguage')?.value || 'auto') : '';
      resultEl.textContent = '✗ ' + (coded || resp?.message || resp?.error || _t('common.errorUnknown'));
    }
  } catch (err) {
    resultEl.dataset.state = 'fail';
    resultEl.textContent = '✗ ' + (err?.message || String(err));
  } finally {
    btn.disabled = false;
    btn.dataset.state = '';
    btn.textContent = _t('options.action.test');
  }
}

// 貼上看起來完整的 Gemini Key（AIza 開頭、30+ 字元）→ 自動測試一次，省掉「貼了不知道
// 對不對、還要再找測試按鈕」這一步。同一把 key 只自動測一次；手動按「測試」不受影響。
let _lastAutoTestedKey = '';
$('apiKey').addEventListener('input', () => {
  const v = $('apiKey').value.trim();
  if (/^AIza[0-9A-Za-z_-]{30,}$/.test(v) && v !== _lastAutoTestedKey) {
    _lastAutoTestedKey = v;
    setTimeout(() => $('test-api-key').click(), 400);
  }
});

// v1.5.7: Gemini API Key 測試
$('test-api-key').addEventListener('click', async () => {
  await runApiTest({
    btn: $('test-api-key'),
    resultEl: $('test-api-key-result'),
    sendMessage: () => browser.runtime.sendMessage({
      type: 'TEST_GEMINI_KEY',
      payload: {
        apiKey: $('apiKey').value,
        model: getSelectedModel(),
      },
    }),
  });
});

// ── 送到 Instapaper：連結 / 解除連結 ──────────────────────
// 連結走 instapaperXAuth（email + 密碼 → OAuth token），成功後只存 token /
// tokenSecret / username 到 storage.sync，密碼欄即時清空（用完即丟）。
// xAuth fetch 由 options 頁直接發（extension origin，host_permissions 已含
// instapaper.com）——對齊 popup 路徑，避開 iOS 背景 event page 掛起。
function renderInstapaperLinkState(saved) {
  const linked = !!(saved && saved.instapaperToken && saved.instapaperUsername);
  const form = $('instapaper-link-form');
  const linkedBox = $('instapaper-linked');
  if (form) form.hidden = linked;
  if (linkedBox) linkedBox.hidden = !linked;
  if (linked) $('instapaper-linked-user').textContent = saved.instapaperUsername;
}

function instapaperErrorText(error) {
  switch (error) {
    case 'AUTH': return _t('options.instapaper.errAuth');
    case 'CONFIG': return _t('options.instapaper.errConfig');
    case 'NETWORK': return _t('options.instapaper.errNetwork');
    default: return _t('options.instapaper.errHttp');
  }
}

$('instapaper-connect')?.addEventListener('click', async () => {
  const btn = $('instapaper-connect');
  const resultEl = $('instapaper-connect-result');
  const email = $('instapaper-email').value.trim();
  const password = $('instapaper-password').value;
  resultEl.hidden = false;
  if (!hasInstapaperConsumerKeys()) {
    resultEl.dataset.state = 'fail';
    resultEl.textContent = '✗ ' + _t('options.instapaper.errConfig');
    return;
  }
  if (!email || !password) {
    resultEl.dataset.state = 'fail';
    resultEl.textContent = '✗ ' + _t('options.instapaper.needCredentials');
    return;
  }
  btn.disabled = true;
  btn.dataset.state = 'loading';
  resultEl.dataset.state = 'loading';
  resultEl.textContent = _t('options.instapaper.connecting');
  try {
    const r = await instapaperXAuth({ email, password });
    if (r.ok) {
      // token / secret 進 local（不隨 sync 被匯出 / bridge 讀走），username 進 sync
      await browser.storage.local.set({
        instapaperToken: r.token,
        instapaperTokenSecret: r.tokenSecret,
      });
      await browser.storage.sync.set({ instapaperUsername: email });
      $('instapaper-password').value = ''; // 密碼用完即丟，不存
      resultEl.dataset.state = 'ok';
      resultEl.textContent = '✓ ' + _t('options.instapaper.connectOk');
      renderInstapaperLinkState({ instapaperToken: r.token, instapaperUsername: email });
    } else {
      resultEl.dataset.state = 'fail';
      resultEl.textContent = '✗ ' + instapaperErrorText(r.error);
    }
  } catch (err) {
    resultEl.dataset.state = 'fail';
    resultEl.textContent = '✗ ' + (err?.message || String(err));
  } finally {
    btn.disabled = false;
    btn.dataset.state = '';
  }
});

$('instapaper-unlink')?.addEventListener('click', async () => {
  await browser.storage.local.remove(['instapaperToken', 'instapaperTokenSecret']);
  // sync 端也清（含遷移前殘留的舊 token）
  await browser.storage.sync.remove(['instapaperToken', 'instapaperTokenSecret', 'instapaperUsername']);
  renderInstapaperLinkState({});
  const resultEl = $('instapaper-connect-result');
  if (resultEl) resultEl.hidden = true;
});

$('toastOpacity').addEventListener('input', () => {
  _renderToastOpacityLabel($('toastOpacity').value);
});
$('floatingIconOpacity').addEventListener('input', () => {
  _renderFloatingOpacityLabel($('floatingIconOpacity').value);
});
// 切「按鈕大小」radio → 透明度範例 icon 即時跟著放大 / 縮小
for (const r of document.querySelectorAll('input[name="floatingIconSize"]')) {
  r.addEventListener('change', _renderFloatingSizeDemo);
}
$('toastPosition').addEventListener('change', markDirty);

// v1.5.0: 雙語視覺標記 radio 切換 → 即時更新 demo wrapper
for (const r of document.querySelectorAll('input[name="markStyle"]')) {
  r.addEventListener('change', () => updateDualDemoMark(getSelectedMarkStyle()));
}

// v1.8.52: 強調色 swatch 點擊 / 自訂 hex 輸入 / color picker 切色
for (const btn of document.querySelectorAll('.dual-accent-swatch')) {
  btn.addEventListener('click', () => setDualAccent(btn.dataset.token));
}
{
  const picker = document.getElementById('dualAccentColorPicker');
  const hexInput = document.getElementById('dualAccentHexInput');
  if (picker) {
    // input 事件:拖曳 native picker 即時預覽（不等 change 關閉視窗）
    picker.addEventListener('input', () => setDualAccent(picker.value));
  }
  if (hexInput) {
    // 一邊輸入一邊驗,六碼通過才套色;不通過顯示紅框但保留輸入內容
    hexInput.addEventListener('input', () => {
      const v = hexInput.value.trim();
      if (DUAL_ACCENT_HEX_RE.test(v)) {
        setDualAccent(v);
      } else if (v === '') {
        setDualAccent('auto');
      } else {
        hexInput.setAttribute('aria-invalid', 'true');
      }
    });
    // blur 時若仍無效,還原為當前 currentDualAccent 對應 hex（不留下半成品）
    hexInput.addEventListener('blur', () => refreshDualAccentUI());
  }
}

// 「回復預設設定」要排除在外的 sync key：Instapaper 帳號連結是使用者一次性 OAuth
// 授權（email + 密碼換來的 token / secret / username，密碼用完即丟），重新連結需再次
// 輸入密碼，屬於「帳號連結」而非「設定偏好」，不該被「回復預設」清掉 → 先存後還原。
const RESET_PRESERVE_KEYS = ['instapaperToken', 'instapaperTokenSecret', 'instapaperUsername'];

// clear 掉整包 sync 設定,但保留 RESET_PRESERVE_KEYS 列出的帳號連結（先讀存 → clear →
// 只把「實際存在」的 key 寫回,避免寫入 undefined）。抽成吃 storage 物件的具名純函式,
// 讓 jest-unit 能用假 storage 驗保留/還原邏輯（對應 test/jest-unit/options-reset-preserve-instapaper.test.cjs）。
async function resetSyncPreservingLinks(storage) {
  const preserved = await storage.get(RESET_PRESERVE_KEYS);
  await storage.clear();
  const restore = {};
  for (const k of RESET_PRESERVE_KEYS) {
    if (preserved[k] !== undefined) restore[k] = preserved[k];
  }
  if (Object.keys(restore).length) await storage.set(restore);
}

$('reset-defaults').addEventListener('click', async () => {
  if (!confirm(_t('options.reset.confirm'))) return;
  await quiesceAutoSave();
  // v0.62 起：apiKey 在 browser.storage.local，不在 sync 裡，clear sync 不影響 apiKey。
  // 自訂模型金鑰例外（code review 2026-11-15 O-2）：回復預設會把端點改回預設主機，
  // 原端點若是別的主機，那把金鑰留著就會被送到預設主機 → 一併清掉並告知；
  // 端點本來就在預設主機（同 origin）則保留
  const defaultCpBaseUrl = DEFAULT_SETTINGS.customProvider.baseUrl;
  const { customProvider: cpBeforeReset } = await syncStore.get('customProvider');
  const cpBaseUrlBeforeReset = (cpBeforeReset && typeof cpBeforeReset.baseUrl === 'string')
    ? cpBeforeReset.baseUrl : defaultCpBaseUrl;
  let cpKeyCleared = false;
  if (isDifferentOrigin(cpBaseUrlBeforeReset, defaultCpBaseUrl)) {
    // 自訂 headers 同屬只該送往原端點的憑證，一併清
    const { customProviderApiKey, customProviderHeaders } = await browser.storage.local.get(['customProviderApiKey', 'customProviderHeaders']);
    if (customProviderApiKey || customProviderHeaders) {
      await browser.storage.local.remove(['customProviderApiKey', 'customProviderHeaders']);
      cpKeyCleared = true;
    }
  }
  await resetSyncPreservingLinks(browser.storage.sync);
  // 固定術語表 / 禁用詞存 local（批次 6）：回復預設也要清
  await browser.storage.local.remove(LOCAL_SETTINGS_KEYS);
  await load();
  showSaveBar('saved', _t('options.reset.done'));
  if (cpKeyCleared) alert(_t('options.io.importCpKeyCleared', { url: defaultCpBaseUrl }).trim());
});

// v0.88: 舊的 view-logs 按鈕已移除，Log 改為獨立分頁

$('export-settings').addEventListener('click', async () => {
  const all = await syncStore.get(null);
  // 固定術語表 / 禁用詞存 local（批次 6），備份檔仍要含
  await overlayLocalSettings(all);
  // apiKey 不納入匯出（apiKey 本來就存在 local 不在 sync，defensive 再 delete 一次）
  delete all.apiKey;
  // 2026-09-11 code review：Instapaper 帳號連結（token / secret 已搬 local，username 是
  // email）不進備份檔——備份檔常被貼到 issue / 分享，帳號憑證不該跟著走；匯入端本來就不還原它們
  for (const k of RESET_PRESERVE_KEYS) delete all[k];
  const blob = new Blob([JSON.stringify(all, null, 2)], { type: 'application/json' });
  // 檔名含時間到秒，避免同一天多次匯出檔名重複
  const ts = formatYmdHms(Date.now());
  await saveBlob(blob, `shinkansen-settings-${ts}.json`, { t: _t });
});

// ─── 匯入驗證 ────────────────────────────────────────
// 規則本體抽到 ./import-sanitize.js（node 端 forcing spec 可 import），此處只綁 _t
function sanitizeImport(raw) {
  return sanitizeImportImpl(raw, _t, SC);
}

// 匯入前留底 / 失敗退回。跟「套用伺服器的設定」的 snapshotSyncedSettings 同一個做法，
// 差別只在涵蓋的 key：匯入檔可以帶跨裝置名單以外的項目，所以以「這次實際要寫的 key」為準。
// 存在的 key 才會出現在留底裡，退回時才分得出「原本就沒有」（→ 移除）
async function snapshotBeforeImport(keys) {
  const localKeys = [...keys.filter((k) => LOCAL_SETTINGS_KEYS.includes(k)), ...CP_CREDENTIAL_KEYS];
  const syncKeys = keys.filter((k) => !LOCAL_SETTINGS_KEYS.includes(k));
  const [sync, local] = await Promise.all([
    syncStore.get(syncKeys),
    browser.storage.local.get(localKeys),
  ]);
  return { sync, local, syncKeys, localKeys };
}
async function restoreImportSnapshot({ sync, local, syncKeys, localKeys }) {
  const missing = (keys, obj) => keys.filter((k) => !(k in obj));
  await browser.storage.local.set(local);
  await browser.storage.local.remove(missing(localKeys, local));
  await syncStore.remove(missing(syncKeys, sync));
  await syncStore.set(sync);
}

$('import-file').addEventListener('click', () => $('import-input').click());
$('import-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  const text = await file.text();
  try {
    const data = JSON.parse(text);
    // v0.62 起：匯入時若備份檔含 apiKey（例如舊版本匯出的檔），一律忽略
    if (Object.prototype.hasOwnProperty.call(data, 'apiKey')) {
      delete data.apiKey;
    }
    const { clean, warnings } = sanitizeImport(data);
    if (Object.keys(clean).length === 0) {
      alert(_t('options.io.importNoFields'));
      return;
    }
    // 子物件以「現值 ← 匯入值」逐欄合併後才寫入（code review 2026-11-15 O-2）：
    // sync.set 是整顆取代，匯入檔沒列的欄位不可因此被重設回預設
    await quiesceAutoSave();
    const curSync = await syncStore.get(IMPORT_MERGE_KEYS);
    const merged = mergeImportOverCurrent(clean, curSync);
    // 2026-10-20 security review：baseUrl 換到不同 origin 時清掉既有自訂模型金鑰，
    // 避免匯入檔把使用者的 Bearer key 導到別的主機（規則見 importChangesCustomProviderOrigin）。
    // 2026-11-15 O-3：origin 會變時一律先跳確認並顯示新網址（不論有沒有金鑰）——端點一換，
    // 之後用自訂模型翻譯的頁面原文就送往新主機；取消 = 整份匯入不寫入
    let cpKeyClearedNote = '';
    // 動到 storage 之前先留底（要寫入的每一項 + 可能被清掉的自訂模型憑證），失敗時退回
    const beforeImport = await snapshotBeforeImport(Object.keys(merged));
    const curCp = curSync.customProvider;
    const curBaseUrl = (curCp && typeof curCp.baseUrl === 'string')
      ? curCp.baseUrl : DEFAULT_SETTINGS.customProvider.baseUrl;
    if (importChangesCustomProviderOrigin(curBaseUrl, merged)) {
      const nextUrl = merged.customProvider.baseUrl;
      if (!confirm(_t('options.io.importEndpointConfirm', { url: nextUrl, from: curBaseUrl }))) return;
      const { customProviderApiKey, customProviderHeaders } = await browser.storage.local.get(['customProviderApiKey', 'customProviderHeaders']);
      if (customProviderApiKey || customProviderHeaders) {
        await browser.storage.local.remove(['customProviderApiKey', 'customProviderHeaders']);
        cpKeyClearedNote = _t('options.io.importCpKeyCleared', { url: nextUrl });
      }
    }
    // 固定術語表 / 禁用詞走 local（批次 6）
    const { syncPart, localPart } = splitSettingsPatch(merged);
    try {
      if (Object.keys(localPart).length > 0) await browser.storage.local.set(localPart);
      if (Object.keys(syncPart).length > 0) await syncStore.set(syncPart);
    } catch (err) {
      // 寫到一半失敗（例如某一項超過同步空間的單項上限）：整份退回匯入前的樣子，
      // 不留下「金鑰已清、術語表已換、其餘設定沒進去」的半套設定（2026-12-24 L-4）
      await restoreImportSnapshot(beforeImport);
      await load();
      throw err;
    }
    await load();
    const msg = warnings.length > 0
      ? _t('options.io.importPartial', { warnings: warnings.join('\n') })
      : _t('options.io.importOk');
    alert(msg + cpKeyClearedNote + _t('options.io.importFooter'));
  } catch (err) {
    alert(_t('options.io.importFailed', { error: err.message }));
  } finally {
    // 批次 8 D4:清 input value——不清的話選同一個檔案第二次不會 fire change 事件
    // (修壞的備份檔改好後重選同檔名 = 無反應)
    e.target.value = '';
  }
});

// ─── 跨裝置設定（存到自架伺服器 / 套用）─────────────────
// 只在按按鈕時連線。內容的挑選與檢查在 import-sanitize.js，連線在 lib/usage-sync.js

const SETTINGS_SYNC_BACKUP_KEY = 'settingsSyncBackup'; // 套用前的設定，含自訂模型憑證，所以只放 local
const CP_CREDENTIAL_KEYS = ['customProviderApiKey', 'customProviderHeaders'];

function setSettingsSyncResult(state, text) {
  const el = $('settings-sync-result');
  el.hidden = !text;
  el.dataset.state = state;
  el.textContent = text;
}

/** 有沒有連結伺服器、有沒有可以復原的備份 → 顯示哪些按鈕。只讀本機，不連線 */
async function refreshSettingsSync() {
  const [res, stored] = await Promise.all([
    browser.runtime.sendMessage({ type: 'USAGE_SYNC_STATUS' }).catch(() => null),
    browser.storage.local.get(SETTINGS_SYNC_BACKUP_KEY),
  ]);
  const connected = !!res?.status?.connected, hasBackup = !!stored[SETTINGS_SYNC_BACKUP_KEY];
  $('settings-sync-unlinked').hidden = connected;
  $('settings-sync-save').hidden = $('settings-sync-apply').hidden = !connected;
  $('settings-sync-undo').hidden = !hasBackup;
  $('settings-sync-actions').hidden = !connected && !hasBackup;
}

async function settingsSyncRequest(type, payload) {
  const res = await browser.runtime.sendMessage({ type, payload });
  if (res?.syncError) throw new Error(usageSyncErrorText(res.syncError));
  if (!res?.ok) throw new Error(res?.error || _t('common.errorUnknown'));
  return res;
}

/** 三顆按鈕共用：執行期間鎖住按鈕，fn 回傳成功訊息，回傳空值＝使用者取消 */
async function runSettingsSync(fn) {
  const buttons = $('settings-sync-actions').querySelectorAll('button');
  for (const b of buttons) b.disabled = true;
  setSettingsSyncResult('loading', _t('options.usageSync.connecting'));
  try {
    setSettingsSyncResult('ok', (await fn()) || '');
  } catch (err) {
    setSettingsSyncResult('fail', _t('options.settingsSync.failed', { error: err?.message || String(err) }));
  } finally {
    for (const b of buttons) b.disabled = false;
    await refreshSettingsSync();
  }
}

/** 目前的值（存在的 key 才會出現在結果裡，復原時才分得出「原本就沒有」） */
async function snapshotSyncedSettings() {
  const [sync, local] = await Promise.all([
    syncStore.get(SETTINGS_SYNC_KEYS),
    browser.storage.local.get([...LOCAL_SETTINGS_KEYS, ...CP_CREDENTIAL_KEYS]),
  ]);
  return { sync, local };
}

async function restoreSyncedSettings({ sync, local }) {
  const missing = (keys, obj) => keys.filter((k) => !(k in obj));
  await browser.storage.local.set(local);
  await browser.storage.local.remove(missing([...LOCAL_SETTINGS_KEYS, ...CP_CREDENTIAL_KEYS], local));
  await syncStore.remove(missing(SETTINGS_SYNC_KEYS, sync));
  await syncStore.set(sync);
}

$('settings-sync-save').addEventListener('click', () => runSettingsSync(async () => {
  await flushAutoSave();
  const { remote } = await settingsSyncRequest('SETTINGS_SYNC_FETCH');
  // 上次就是這台存的不必問；別台存的要讓使用者知道會蓋掉誰的
  if (remote.settings && !remote.isOwn
    && !confirm(_t('options.settingsSync.replaceConfirm', { device: remote.deviceName, time: fmtTime(remote.updatedAt) }))) return '';
  const saved = await overlayLocalSettings(await syncStore.get(null));
  await settingsSyncRequest('SETTINGS_SYNC_SAVE', { settings: buildSyncSettings(saved), baseRevision: remote.revision });
  return _t('options.settingsSync.saved');
}));

$('settings-sync-apply').addEventListener('click', () => runSettingsSync(async () => {
  const { remote } = await settingsSyncRequest('SETTINGS_SYNC_FETCH');
  if (!remote.settings) throw new Error(_t('options.settingsSync.empty'));
  const { clean, reset, warnings } = parseSyncSettings(remote.settings, _t, SC);
  if (!Object.keys(clean).length) throw new Error(_t('options.settingsSync.invalid'));
  if (!confirm(_t('options.settingsSync.applyConfirm', { device: remote.deviceName, time: fmtTime(remote.updatedAt) }))) return '';

  await flushAutoSave(); // 剛改的也要進備份
  const before = await snapshotSyncedSettings();
  const merged = mergeImportOverCurrent(clean, before.sync);
  // 端點換到別的主機：跟匯入設定檔同一套規則，先問，再清掉只該送往原端點的憑證
  const fromUrl = before.sync.customProvider?.baseUrl ?? DEFAULT_SETTINGS.customProvider.baseUrl;
  const endpointChanged = importChangesCustomProviderOrigin(fromUrl, merged);
  if (endpointChanged && !confirm(_t('options.settingsSync.endpointConfirm', { url: merged.customProvider.baseUrl, from: fromUrl }))) return '';
  const cpKeyCleared = endpointChanged && CP_CREDENTIAL_KEYS.some((k) => before.local[k]);

  await browser.storage.local.set({ [SETTINGS_SYNC_BACKUP_KEY]: before });
  try {
    if (endpointChanged) await browser.storage.local.remove(CP_CREDENTIAL_KEYS);
    const { syncPart, localPart } = splitSettingsPatch(merged);
    await browser.storage.local.set(localPart);
    await syncStore.set(syncPart);
    await browser.storage.local.remove(reset.filter((k) => LOCAL_SETTINGS_KEYS.includes(k)));
    await syncStore.remove(reset);
  } catch (err) {
    // 寫到一半失敗（例如超過同步空間上限）：整份退回，不留下一半新一半舊的設定
    await restoreSyncedSettings(before);
    await browser.storage.local.remove(SETTINGS_SYNC_BACKUP_KEY);
    await load();
    throw err;
  }
  await load();
  return [
    _t('options.settingsSync.applied'),
    warnings.length ? _t('options.settingsSync.skipped', { warnings: warnings.join('\n') }) : '',
    cpKeyCleared ? _t('options.io.importCpKeyCleared', { url: merged.customProvider.baseUrl }).trim() : '',
  ].filter(Boolean).join('\n\n');
}));

$('settings-sync-undo').addEventListener('click', () => runSettingsSync(async () => {
  const { [SETTINGS_SYNC_BACKUP_KEY]: backup } = await browser.storage.local.get(SETTINGS_SYNC_BACKUP_KEY);
  if (!backup || !confirm(_t('options.settingsSync.undoConfirm'))) return '';
  await quiesceAutoSave();
  await restoreSyncedSettings(backup);
  await browser.storage.local.remove(SETTINGS_SYNC_BACKUP_KEY);
  await load();
  return _t('options.settingsSync.undone');
}));

// v1.3.16 / v1.5.4: 平台偵測決定快捷鍵設定連結。
// 用 runtime.getURL('') 的 prefix 精確區分 Chrome / Firefox / Safari，
// 比 globalThis.chrome 偵測更可靠（Firefox 全域 chrome 不存在但 browser 在）。
//   chrome-extension://    → Chrome / Edge → chrome://extensions/shortcuts
//   moz-extension://       → Firefox       → about:addons
//   safari-web-extension:// → Safari       → CSS 隱藏連結(Safari 不允許 extension UI 改快速鍵)
//
// v1.9.10(macOS Safari 真機驗證後修):改用「body class + event delegation」
// 取代「per-element addEventListener + inline style」。原 pattern 有兩個 bug:
//   1. `data-i18n-html` 的 applyI18n 用 innerHTML 重設 <p>,新建出來的 anchor 沒 listener 也沒 inline style
//   2. Safari 看到完整 chrome:// 廢 link;Chrome / Firefox 點 link 也沒反應(沒人發現)
// body class 不會被 innerHTML 影響;event delegation 綁 document,anchor 重建後仍有效。
const _extUrl = browser.runtime.getURL('');
let _shortcutsPlatform = 'safari'; // fallback:無法 deep-link 到內建設定 URL 的環境
if (_extUrl.startsWith('chrome-extension://')) _shortcutsPlatform = 'chrome';
else if (_extUrl.startsWith('moz-extension://')) _shortcutsPlatform = 'firefox';
document.body.classList.add(`runtime-${_shortcutsPlatform}`);
// iOS build（SPEC-PRIVATE §26）再疊一層（與 runtime-safari 並存）。build 屬性 vs
// 平台屬性分離見 lib/platform.js：
//   - runtime-ios（build 屬性，不論 host OS）：iOS 專屬版面（表單字級等）
//   - runtime-ios-touch（平台屬性，只在真觸控裝置）：快速鍵 section 的四指 tap
//     說明（.ios-only）。iOS build 跑在 macOS（無觸控）時不加 → 不顯示四指 tap
//     說明，尊重 macOS 特性（intro-safari 的 ⌃ Control 說明照常顯示）。
if (IS_IOS_BUILD) {
  document.body.classList.add('runtime-ios');
  if (isTouchScreenDevice()) document.body.classList.add('runtime-ios-touch');
  // 懸停翻譯需要指標裝置 + hover 能力：iPhone / 純觸控 iPad 沒有，設定列是雜訊；iPad 接
  // 觸控板 / 滑鼠時 iPadOS 會送真 mousemove 與修飾鍵，可用。用 media query 判「有沒有
  // hover 能力」而非裝置型號，接上 / 拔掉指標裝置時 change 事件即時更新（桌面 build 永遠顯示）
  const _hoverMql = window.matchMedia ? window.matchMedia('(hover: hover) and (pointer: fine)') : null;
  const _syncHoverSection = () => {
    const sec = document.getElementById('hover-translate-section');
    if (sec) sec.hidden = !(_hoverMql && _hoverMql.matches);
  };
  _syncHoverSection();
  _hoverMql?.addEventListener?.('change', _syncHoverSection);
}

// Event delegation:綁 document,anchor 被 data-i18n-html replace 重建後仍有效
document.addEventListener('click', (e) => {
  const link = e.target.closest('.open-shortcuts-link');
  if (!link) return;
  e.preventDefault();
  if (_shortcutsPlatform === 'chrome') {
    browser.tabs.create({ url: 'chrome://extensions/shortcuts' });
  } else if (_shortcutsPlatform === 'firefox') {
    browser.tabs.create({ url: 'about:addons' });
  }
  // safari 分支:CSS body.runtime-safari 已隱藏 link,理論上點不到
});

// ═══════════════════════════════════════════════════════════
// v1.0.29: 固定術語表 CRUD
// ═══════════════════════════════════════════════════════════

// 記憶體中的固定術語表資料（load 時從 storage 讀入，save 時寫回）
let fixedGlossary = { global: [], byDomain: {} };
let currentDomain = ''; // 目前選中的網域

function renderGlossaryTable(tbody, entries) {
  // AMO source review: 所有使用者可變欄位（e.source / e.target / e.note）都經 escapeAttr / escapeHtml,
  // 數字 i 是 array index(integer)，無 user input 流入未 escape 的 innerHTML 位置。
  const phSrc = escapeAttr(_t('options.glossary.fixed.placeholderSource'));
  const phTgt = escapeAttr(_t('options.glossary.fixed.placeholderTarget'));
  const delTitle = escapeAttr(_t('options.glossary.fixed.deleteRow'));
  tbody.innerHTML = entries.map((e, i) =>
    `<tr data-idx="${i}">` +
    `<td><input type="text" class="fg-source" value="${escapeAttr(e.source)}" placeholder="${phSrc}"></td>` +
    `<td><input type="text" class="fg-target" value="${escapeAttr(e.target)}" placeholder="${phTgt}"></td>` +
    `<td class="glossary-col-action"><button class="glossary-delete-row" data-idx="${i}" title="${delTitle}">×</button></td>` +
    `</tr>`
  ).join('');
}

function escapeAttr(str) {
  return (str || '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function readGlossaryTableEntries(tbody) {
  const rows = tbody.querySelectorAll('tr');
  const entries = [];
  for (const row of rows) {
    const source = (row.querySelector('.fg-source')?.value || '').trim();
    const target = (row.querySelector('.fg-target')?.value || '').trim();
    if (source || target) entries.push({ source, target });
  }
  return entries;
}

// 全域術語表
function renderGlobalTable() {
  renderGlossaryTable($('fixed-global-tbody'), fixedGlossary.global);
}

$('fixed-global-add').addEventListener('click', () => {
  fixedGlossary.global.push({ source: '', target: '' });
  renderGlobalTable();
  // 自動 focus 新增列的 source 欄
  const rows = $('fixed-global-tbody').querySelectorAll('tr');
  if (rows.length) rows[rows.length - 1].querySelector('.fg-source')?.focus();
  markDirty();
});

$('fixed-global-tbody').addEventListener('click', (e) => {
  const btn = e.target.closest('.glossary-delete-row');
  if (!btn) return;
  const idx = Number(btn.dataset.idx);
  // 先把目前 UI 的值同步回記憶體
  fixedGlossary.global = readGlossaryTableEntries($('fixed-global-tbody'));
  fixedGlossary.global.splice(idx, 1);
  renderGlobalTable();
  markDirty();
});

// 失焦時同步 UI → 記憶體
$('fixed-global-tbody').addEventListener('focusout', () => {
  fixedGlossary.global = readGlossaryTableEntries($('fixed-global-tbody'));
});

// 網域術語表
// key 含路徑（`host/path` 標準形）時在清單與面板標題後面加「（路徑範圍）」。v2.0.86 之前
// 使用者貼「無協定、含路徑」的網址會原樣存成 key，當年 runtime 去路徑比對、語意是整站；路徑
// 範圍生效後這些舊 key 靜默變成只對該路徑之下生效。程式判不出新舊 key（無時間戳）不做
// migration，改在 UI 標示讓使用者一眼看出範圍（含協定 / query 的舊 key runtime 仍視為整站，
// splitScopeKey 回空 path，不標）。2026-10-07 code review P2-4
function domainKeyLabel(key) {
  const scope = window.__SKDomain.splitScopeKey(key);
  return scope.path ? key + _t('options.glossary.fixed.domainPathScope') : key;
}

// UI 語系切換 / 載入時 picker value 同步後重組清單與面板標題（option value 不變，選取狀態保留）
function refreshDomainKeyLabels() {
  if (!$('fixed-domain-select')) return;
  updateDomainSelect();
  if (currentDomain && fixedGlossary.byDomain[currentDomain]) {
    $('fixed-domain-label').textContent = domainKeyLabel(currentDomain);
  }
}

function updateDomainSelect() {
  const sel = $('fixed-domain-select');
  const domains = Object.keys(fixedGlossary.byDomain).sort();
  // AMO source review: domain 字串（使用者輸入）經 escapeAttr / escapeHtml 雙重處理，
  // 第一段是 dev hardcoded 字串。
  // v1.8.61:placeholder option 加 data-i18n,讓 applyI18n 在 init / UI 語系切換時
  // 能持續更新文字(不加的話 init 時用 picker.value=auto 推導的語言,使用者切 UI
  // 語言後 placeholder 不會跟著切)。
  sel.innerHTML = `<option value="" data-i18n="options.glossary.fixed.domainSelectPlaceholder">${escapeHtml(_t('options.glossary.fixed.domainSelectPlaceholder'))}</option>` +
    domains.map(d => `<option value="${escapeAttr(d)}">${escapeHtml(domainKeyLabel(d))}</option>`).join('');
  if (currentDomain && fixedGlossary.byDomain[currentDomain]) {
    sel.value = currentDomain;
  }
}

function showDomainPanel(domain) {
  currentDomain = domain;
  if (!domain || !fixedGlossary.byDomain[domain]) {
    $('fixed-domain-panel').hidden = true;
    return;
  }
  $('fixed-domain-panel').hidden = false;
  $('fixed-domain-label').textContent = domainKeyLabel(domain);
  renderGlossaryTable($('fixed-domain-tbody'), fixedGlossary.byDomain[domain]);
}

$('fixed-domain-select').addEventListener('change', () => {
  // 切換前先同步當前網域的 UI 值
  if (currentDomain && fixedGlossary.byDomain[currentDomain]) {
    fixedGlossary.byDomain[currentDomain] = readGlossaryTableEntries($('fixed-domain-tbody'));
  }
  showDomainPanel($('fixed-domain-select').value);
});

$('fixed-domain-add-btn').addEventListener('click', () => {
  const input = $('fixed-domain-input');
  // 使用者常貼完整網址（https:// / 尾斜線 / query），存進 byDomain 前收斂成
  // `host` 或 `host/path` 標準形（主機名走自動翻譯白名單同一份正規化規則；路徑保留
  // = 只對該路徑之下的頁面生效）。runtime 比對端（background buildFixedGlossaryEntries）
  // 另有 matchingDomainKeys 容錯舊資料的未正規化 key
  const domain = window.__SKDomain.normalizeScopeEntry(input.value || '');
  if (!domain) return;
  if (!fixedGlossary.byDomain[domain]) {
    fixedGlossary.byDomain[domain] = [];
  }
  input.value = '';
  updateDomainSelect();
  $('fixed-domain-select').value = domain;
  showDomainPanel(domain);
  markDirty();
});

$('fixed-domain-delete').addEventListener('click', () => {
  if (!currentDomain) return;
  if (!confirm(_t('options.glossary.fixed.domainDeleteConfirm', { domain: currentDomain }))) return;
  delete fixedGlossary.byDomain[currentDomain];
  currentDomain = '';
  updateDomainSelect();
  showDomainPanel('');
  markDirty();
});

$('fixed-domain-add-row').addEventListener('click', () => {
  if (!currentDomain) return;
  // 先同步 UI → 記憶體
  fixedGlossary.byDomain[currentDomain] = readGlossaryTableEntries($('fixed-domain-tbody'));
  fixedGlossary.byDomain[currentDomain].push({ source: '', target: '' });
  renderGlossaryTable($('fixed-domain-tbody'), fixedGlossary.byDomain[currentDomain]);
  const rows = $('fixed-domain-tbody').querySelectorAll('tr');
  if (rows.length) rows[rows.length - 1].querySelector('.fg-source')?.focus();
  markDirty();
});

$('fixed-domain-tbody').addEventListener('click', (e) => {
  const btn = e.target.closest('.glossary-delete-row');
  if (!btn || !currentDomain) return;
  const idx = Number(btn.dataset.idx);
  fixedGlossary.byDomain[currentDomain] = readGlossaryTableEntries($('fixed-domain-tbody'));
  fixedGlossary.byDomain[currentDomain].splice(idx, 1);
  renderGlossaryTable($('fixed-domain-tbody'), fixedGlossary.byDomain[currentDomain]);
  markDirty();
});

$('fixed-domain-tbody').addEventListener('focusout', () => {
  if (currentDomain && fixedGlossary.byDomain[currentDomain]) {
    fixedGlossary.byDomain[currentDomain] = readGlossaryTableEntries($('fixed-domain-tbody'));
  }
});

// ═══════════════════════════════════════════════════════════
// v1.5.6: 中國用語黑名單 CRUD
// ═══════════════════════════════════════════════════════════

let forbiddenTerms = []; // 記憶體中的清單；load 時從 storage 讀入，save 時寫回

function renderForbiddenTermsTable() {
  const tbody = $('forbidden-terms-tbody');
  // v1.5.8: 備註 input 加 title attribute（hover 顯示原生 tooltip 看完整內容），
  // 編輯時靠 CSS focus 規則浮起放寬看完整文字。
  // AMO source review: 所有使用者欄位經 escapeAttr / escapeHtml，無未 escape user input。
  const phF = escapeAttr(_t('options.forbidden.placeholderForbidden'));
  const phR = escapeAttr(_t('options.forbidden.placeholderReplacement'));
  const phN = escapeAttr(_t('options.forbidden.placeholderNote'));
  const delTitle = escapeAttr(_t('options.glossary.fixed.deleteRow'));
  tbody.innerHTML = forbiddenTerms.map((t, i) => {
    const noteVal = escapeAttr(t.note || '');
    return `<tr data-idx="${i}">` +
      `<td><input type="text" class="ft-forbidden" value="${escapeAttr(t.forbidden)}" placeholder="${phF}"></td>` +
      `<td><input type="text" class="ft-replacement" value="${escapeAttr(t.replacement)}" placeholder="${phR}"></td>` +
      `<td class="ft-note-cell"><input type="text" class="ft-note" value="${noteVal}" title="${noteVal}" placeholder="${phN}"></td>` +
      `<td class="glossary-col-action"><button class="glossary-delete-row" data-idx="${i}" title="${delTitle}">×</button></td>` +
      `</tr>`;
  }).join('');
}

// 只換既有列的 placeholder，不重建表格（重建會丟掉還沒存檔的輸入）
function refreshForbiddenPlaceholders() {
  const tbody = $('forbidden-terms-tbody');
  if (!tbody) return;
  const ph = {
    '.ft-forbidden': _t('options.forbidden.placeholderForbidden'),
    '.ft-replacement': _t('options.forbidden.placeholderReplacement'),
    '.ft-note': _t('options.forbidden.placeholderNote'),
  };
  for (const [sel, text] of Object.entries(ph)) {
    tbody.querySelectorAll(sel).forEach((el) => { el.placeholder = text; });
  }
}

function readForbiddenTableEntries() {
  const rows = $('forbidden-terms-tbody').querySelectorAll('tr');
  const entries = [];
  for (const row of rows) {
    const forbidden = (row.querySelector('.ft-forbidden')?.value || '').trim();
    const replacement = (row.querySelector('.ft-replacement')?.value || '').trim();
    const note = (row.querySelector('.ft-note')?.value || '').trim();
    entries.push({ forbidden, replacement, note });
  }
  return entries;
}

$('forbidden-terms-add').addEventListener('click', () => {
  forbiddenTerms = readForbiddenTableEntries();
  forbiddenTerms.push({ forbidden: '', replacement: '', note: '' });
  renderForbiddenTermsTable();
  // focus 新增列的禁用詞欄
  const rows = $('forbidden-terms-tbody').querySelectorAll('tr');
  if (rows.length) rows[rows.length - 1].querySelector('.ft-forbidden')?.focus();
  markDirty();
});

$('forbidden-terms-reset').addEventListener('click', () => {
  if (!confirm(_t('options.forbidden.resetConfirm'))) return;
  // deep copy 預設清單避免 user 編輯後改到 module-level 常數
  forbiddenTerms = DEFAULT_FORBIDDEN_TERMS.map(t => ({ ...t }));
  renderForbiddenTermsTable();
  markDirty();
});

$('forbidden-terms-tbody').addEventListener('click', (e) => {
  const btn = e.target.closest('.glossary-delete-row');
  if (!btn) return;
  const idx = Number(btn.dataset.idx);
  forbiddenTerms = readForbiddenTableEntries();
  forbiddenTerms.splice(idx, 1);
  renderForbiddenTermsTable();
  markDirty();
});

$('forbidden-terms-tbody').addEventListener('focusout', () => {
  forbiddenTerms = readForbiddenTableEntries();
});

// v1.5.8: 備註 input 編輯時隨打隨同步 title attribute，hover tooltip 跟著文字更新
$('forbidden-terms-tbody').addEventListener('input', (e) => {
  const t = e.target;
  if (t && t.classList.contains('ft-note')) t.title = t.value;
});

// ═══════════════════════════════════════════════════════════
// v0.86: Tab 切換 + 用量紀錄頁面
// ═══════════════════════════════════════════════════════════

// ─── Tab 切換 ────────────────────────────────────────────
document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab-btn').forEach(b => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    btn.classList.add('active');
    const panel = $('tab-' + btn.dataset.tab);
    if (panel) panel.classList.add('active');
    // 切到用量頁時載入資料
    if (btn.dataset.tab === 'usage') {
      // v1.8.40: 自動把「到」時間 bump 到當下，確保涵蓋切 tab 之前剛翻譯完的紀錄。
      // 原本 to 由 initUsageDateRange / 上次手動設值固定，getUsageDateRange 讀回時
      // 精度只到分鐘（秒/毫秒被丟），若新紀錄 timestamp > 欄位寫入時的當下分鐘起始
      // 就不在 query 範圍 → 「打開 options 看不到剛翻完的紀錄，要 refresh / 點現在時間」。
      // 切 usage tab 通常就是想看最新狀態，自動 bump 符合直覺；若 user 在 tab 內手動
      // 改 to（看歷史）不受影響（只在切進來那刻覆寫）。
      setDateTimeFields('usage-to', new Date());
      openUsageTab();
    }
    // 切到 Log 頁時開始 polling
    if (btn.dataset.tab === 'log') startLogPolling();
    else stopLogPolling();
  });
});

// ─── 用量頁面狀態 ────────────────────────────────────────
let usageChart = null;
let currentGranularity = 'day';

// v1.8.39: 用量明細表分頁（避免幾千筆紀錄一次塞 DOM 拖慢主執行緒）
const USAGE_PAGE_SIZE = 100;
let usageCurrentPage = 1;        // 1-based
let usageFilteredCache = [];     // 最近一次 filter 結果（供翻頁時 slice)
let allUsageRecords = [];   // v1.2.60: client-side 搜尋用，保留完整記錄
let lastChartData = null;   // v1.8.41: 幣值切換時 re-render chart 用（避免重打 IndexedDB)

// v1.5.7: 用量紀錄「模型」欄改用「翻譯快速鍵」三組 preset 的 label 標記。
// 在 load() 結尾把當前 presets / customProvider 寫進這裡，供 modelToLabel() 渲染時查表。
let _presetsCache = [];
let _customProviderCache = { model: '' };

/**
 * 把 record.model 對映成 preset 的 label（顯示用）。
 * - 'google-translate' → engine='google' 的 preset 標籤
 * - engine='openai-compat'(或 model 不像 Gemini)→ engine='openai-compat' 的 preset 標籤;
 *   沒對映 preset 時退到 path 最後一段(`accounts/fireworks/models/qwen3p6` → `qwen3p6`)
 * - 等於某 preset.model（engine='gemini'）→ 該 preset 標籤
 * - 都不命中 → 回退原本的 short model（去掉 gemini-/-preview 前後綴）
 *
 * v1.9.2:engine 加為可選參數。row-level caller 帶 r.engine;aggregate 路徑(top model /
 *        filter dropdown)沒 engine 資訊時走 model ID 啟發式判斷(Gemini ID 都是 `gemini-`
 *        開頭,其他即視為 customProvider 路徑)。修舊行為:customProvider 已換 model 後,
 *        過去用該 model 的紀錄會 fallback 顯示原始 ID(可能是 path-style 長字串)。
 */
function modelToLabel(modelId, engine) {
  if (!modelId) return '—';
  if (modelId === 'google-translate') {
    const p = _presetsCache.find(x => x.engine === 'google');
    return p?.label || 'Google MT';
  }
  // openai-compat 路徑:明示 engine='openai-compat',或 model ID 不像 Gemini(後者用於 aggregate
  // 路徑沒帶 engine 的情境)。Gemini model ID 一律以 'gemini-' 開頭,啟發式可靠。
  // 顯示策略:取 path 最後一段(provider/family/model → model)。直接用 preset label「自訂模型」
  // 會讓所有 customProvider 紀錄(包含換 model 前後)看起來相同,filter dropdown 兩個選項看起來
  // 一樣;path 最後一段保留可區分性又不會撐爆欄位寬度。
  const looksLikeGemini = modelId.startsWith('gemini-');
  const isCustom = engine === 'openai-compat' || (!engine && !looksLikeGemini);
  if (isCustom) {
    const last = modelId.split('/').pop();
    return last || modelId;
  }
  const p = _presetsCache.find(x => x.engine === 'gemini' && x.model === modelId);
  if (p) return p.label;
  return modelId.replace('gemini-', '').replace('-preview', '');
}

// v1.2.60: 預設日期範圍：近 30 天
// v1.5.7: 改用「<input type="date"> + HH/MM <select>」拆兩段，24 小時制完全在我們控制下
//         （Chrome datetime-local 的 12/24 制跟 OS locale 走、HTML 無法 override）。

const _pad2 = n => String(n).padStart(2, '0');

// 一次性建好 HH (00–23) 與 MM (00–59) 的 <option>；只跑一次（initUsageDateRange 第一次呼叫）
let _timeSelectsBuilt = false;
function buildTimeSelectOptions() {
  if (_timeSelectsBuilt) return;
  _timeSelectsBuilt = true;
  // AMO source review: hourOptions / minOptions 是純 dev 生成的時間下拉（_pad2 把 0..59 整數補零成 2 位字串），完全無 user input。
  const hourOptions = Array.from({ length: 24 }, (_, h) => `<option value="${_pad2(h)}">${_pad2(h)}</option>`).join('');
  const minOptions  = Array.from({ length: 60 }, (_, m) => `<option value="${_pad2(m)}">${_pad2(m)}</option>`).join('');
  for (const id of ['usage-from-hour', 'usage-to-hour']) $(id).innerHTML = hourOptions;
  for (const id of ['usage-from-min',  'usage-to-min'])  $(id).innerHTML = minOptions;
}

function setDateTimeFields(prefix, d) {
  $(`${prefix}-date`).value = `${d.getFullYear()}-${_pad2(d.getMonth() + 1)}-${_pad2(d.getDate())}`;
  $(`${prefix}-hour`).value = _pad2(d.getHours());
  $(`${prefix}-min`).value  = _pad2(d.getMinutes());
}

function readDateTimeFields(prefix, fallbackHHMM = '00:00') {
  const date = $(`${prefix}-date`).value;
  if (!date) return null;
  const hh = $(`${prefix}-hour`).value || fallbackHHMM.slice(0, 2);
  const mm = $(`${prefix}-min`).value  || fallbackHHMM.slice(3, 5);
  return new Date(`${date}T${hh}:${mm}`).getTime();
}

function initUsageDateRange() {
  buildTimeSelectOptions();
  const to = new Date();
  const from = new Date();
  // v1.8.39: 預設範圍從 30 天縮到 7 天，降低初始載入筆數（分頁仍可手動拉長日期看更多）
  from.setDate(from.getDate() - 7);
  from.setHours(0, 0, 0, 0);
  setDateTimeFields('usage-from', from);
  setDateTimeFields('usage-to', to);
}

function getUsageDateRange() {
  const from = readDateTimeFields('usage-from', '00:00') ?? (Date.now() - 7 * 86400000);
  // 2026-09-11 code review §3.7-2：「到」欄位只到分鐘，回傳值是該分鐘的 :00.000，
  // usage-db 上界含 → 同一分鐘內較晚的紀錄（剛翻完那筆）看不到，CSV 同。補到該分鐘末。
  const toRaw = readDateTimeFields('usage-to', '23:59');
  const to   = toRaw != null ? toRaw + 59_999 : Date.now();
  return { from, to };
}

// ─── 格式化工具 ──────────────────────────────────────────
function fmtTime(ts) {
  const d = new Date(ts);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${mm}/${dd} ${hh}:${mi}`;
}

// v1.8.20: in-flight request token，只渲染最新一筆。日期/粒度切換頻繁時三條
// Promise.all 後發但先回的會覆蓋先發但後回的，圖表 stale-data race。
let _loadUsageDataReqId = 0;

// ─── 載入用量資料 ────────────────────────────────────────
async function loadUsageData() {
  const { from, to } = getUsageDateRange();
  const reqId = ++_loadUsageDataReqId;

  // 同時載入彙總、圖表、明細
  // 批次 8 D5:補 try/catch——SW 未醒 / context 失效時 sendMessage reject,原本
  // unhandled rejection,用量分頁停在舊資料無提示(同檔 fetchLogs 有包,這條漏)
  let statsRes, chartRes, recordsRes, devices, syncError;
  try {
    // 2026-09-14 批次 7 §6.3：三則訊息（stats / chart / records）改一則 QUERY_USAGE_PAGE，
    // 背景同一次 IndexedDB cursor 取齊；回傳結構拆回原三個變數，下方渲染邏輯不動
    const pageRes = await browser.runtime.sendMessage({ type: 'QUERY_USAGE_PAGE', payload: { from, to, groupBy: currentGranularity, device: getUsageDevice() } });
    const ok = !!(pageRes && pageRes.ok);
    statsRes = { ok, stats: pageRes?.stats };
    chartRes = { ok, data: pageRes?.data };
    recordsRes = { ok, records: pageRes?.records };
    if (!ok) throw new Error(pageRes?.error || 'QUERY_USAGE_PAGE failed');
    ({ devices, syncError } = pageRes);
  } catch (err) {
    if (reqId === _loadUsageDataReqId) {
      $('usage-total-cost').textContent = '—';
      $('usage-total-tokens').textContent = '—';
      $('usage-total-count').textContent = '—';
      $('usage-top-model').textContent = _t('options.usage.loadFailed', { error: err?.message || String(err) });
    }
    return;
  }

  // v1.8.20: 期間有更新的 request 已發出 → 放棄這次 stale 結果
  if (reqId !== _loadUsageDataReqId) return;

  renderUsageDevices(devices, syncError);

  // 彙總卡片
  if (statsRes?.ok) {
    const s = statsRes.stats;
    $('usage-total-cost').textContent = formatMoney(s.totalBilledCostUSD, fmtMoneyOpts());
    $('usage-total-cost-label').textContent = _t('options.usage.totalCostLabelCurrency', { currency: currentCurrencyState.currency });
    // v0.99: 思考 token 以 output 費率計費，加入總計
    $('usage-total-tokens').textContent = formatTokens(s.totalBilledInputTokens + s.totalOutputTokens);
    $('usage-total-count').textContent = String(s.count);
    // 找最常用模型
    let topModel = '—';
    let topCount = 0;
    for (const [m, info] of Object.entries(s.byModel || {})) {
      if (info.count > topCount) { topCount = info.count; topModel = m; }
    }
    // v1.5.7: 最常用模型卡片用 preset label 顯示
    $('usage-top-model').textContent = modelToLabel(topModel);
  }

  // 折線圖
  if (chartRes?.ok) {
    lastChartData = chartRes.data;
    renderChart(chartRes.data);
  }

  // 明細表格（v1.2.60: 存入 allUsageRecords 供搜尋過濾用；v1.3.2: 同步重建模型篩選選項）
  if (recordsRes?.ok) {
    allUsageRecords = recordsRes.records || [];
    populateModelFilter();
    applyUsageSearch();
  }
}

// ─── 折線圖 ──────────────────────────────────────────────
function renderChart(data) {
  const ctx = $('usage-chart').getContext('2d');

  if (usageChart) {
    usageChart.destroy();
    usageChart = null;
  }

  const labels = data.map(d => d.period);
  const tokenData = data.map(d => d.totalTokens);
  // v1.8.41：內部仍以 USD 為基準算合計 / 點值，顯示時（tooltip / Y 軸 / subtitle）再用
  // formatMoney 換算成當前幣值。chart Y 軸資料用換算後的數字，讓刻度直觀。
  const isTwd = currentCurrencyState.currency === 'TWD';
  const costData = isTwd
    ? data.map(d => (d.billedCostUSD || 0) * currentCurrencyState.rate)
    : data.map(d => d.billedCostUSD || 0);
  const costLabel = isTwd ? _t('options.usage.costTwd') : _t('options.usage.costUsd');
  const yAxisTitle = isTwd ? 'TWD' : 'USD';

  // 計算期間合計，顯示在圖表右上角
  const totalTokens = tokenData.reduce((s, v) => s + v, 0);
  const totalCostUSD = data.reduce((s, d) => s + (d.billedCostUSD || 0), 0);

  // 圖表畫在 canvas 上、吃不到 CSS 變數：建圖當下讀 lib/theme.css 的色票（淺 / 深跟著系統外觀）。
  // 系統外觀在頁面開著時切換，下一次重畫（切日期 / 篩選 / 重新載入）才會換色
  const themeColor = (name) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  const chartText = themeColor('--c-86868b') || '#86868b';
  const chartGrid = themeColor('--c-e5e5ea') || '#e5e5ea';
  const chartBlue = themeColor('--c-0071e3') || '#0071e3';
  const chartGreen = themeColor('--c-34c759') || '#34c759';
  Chart.defaults.color = chartText;
  Chart.defaults.borderColor = chartGrid;

  usageChart = new Chart(ctx, {
    type: 'line',
    data: {
      labels,
      datasets: [
        {
          label: 'Tokens',
          data: tokenData,
          borderColor: chartBlue,
          backgroundColor: 'rgba(0, 113, 227, 0.08)',
          fill: true,
          tension: 0.3,
          yAxisID: 'y',
          pointRadius: data.length > 60 ? 0 : 3,
          pointHoverRadius: 5,
        },
        {
          label: costLabel,
          data: costData,
          borderColor: chartGreen,
          backgroundColor: 'rgba(52, 199, 89, 0.08)',
          fill: true,
          tension: 0.3,
          yAxisID: 'y1',
          pointRadius: data.length > 60 ? 0 : 3,
          pointHoverRadius: 5,
        },
      ],
    },
    options: {
      responsive: true,
      maintainAspectRatio: false,
      interaction: { mode: 'index', intersect: false },
      plugins: {
        legend: {
          position: 'top',
          align: 'start',
          labels: { font: { size: 11 }, boxWidth: 12, padding: 12 },
        },
        tooltip: {
          callbacks: {
            label: function(ctx) {
              if (ctx.datasetIndex === 0) return `Tokens: ${formatTokens(ctx.parsed.y)}`;
              // v1.8.41:tooltip 顯示已換算的金額（TWD 模式時 ctx.parsed.y 已是 TWD 數值）
              if (isTwd) {
                const v = ctx.parsed.y;
                const value = v < 0.1 ? v.toFixed(3) : v.toFixed(1);
                return _t('options.usage.costTwdRow', { value });
              }
              return _t('options.usage.costUsdRow', { value: formatUSD(ctx.parsed.y) });
            },
          },
        },
        // Chart.js subtitle 用作期間累計顯示
        subtitle: {
          display: true,
          text: _t('options.usage.periodTotal', {
            tokens: formatTokens(totalTokens),
            cost: formatMoney(totalCostUSD, fmtMoneyOpts()),
          }),
          align: 'end',
          font: { size: 11, weight: 'normal' },
          color: chartText,
          padding: { bottom: 8 },
        },
      },
      scales: {
        x: {
          ticks: {
            font: { size: 10 },
            maxTicksLimit: 12,
            maxRotation: 0,
            // 日粒度時 X 軸只顯示「日」，避免 2026-04-30 這種長字串擠成一團；
            // 月 / 年粒度仍顯示原 period 字串。tooltip title 不受影響（走 default
            // formatter，顯示完整 period)
            callback: function(value) {
              const label = this.getLabelForValue(value);
              if (currentGranularity === 'day' && /^\d{4}-\d{2}-\d{2}$/.test(label)) {
                return label.slice(-2); // YYYY-MM-DD → DD
              }
              return label;
            },
          },
          grid: { display: false },
        },
        y: {
          type: 'linear',
          position: 'left',
          beginAtZero: true,
          ticks: {
            font: { size: 10 },
            // 刻度只取整數：沒有資料時軸範圍是 0〜1，否則會切出 0.1、0.2… 的小數刻度
            precision: 0,
            callback: (v) => formatTokens(v),
          },
          title: { display: true, text: 'Tokens', font: { size: 10 }, color: chartBlue },
        },
        y1: {
          type: 'linear',
          position: 'right',
          beginAtZero: true,
          grid: { drawOnChartArea: false },
          ticks: {
            font: { size: 10 },
            // 台幣刻度四捨五入到整數顯示，刻度間距也要是整數，否則同一個「NT$1」會重複好幾格
            ...(isTwd ? { precision: 0 } : {}),
            callback: (v) => isTwd ? 'NT$' + Math.round(v) : '$' + v.toFixed(2),
          },
          title: { display: true, text: yAxisTitle, font: { size: 10 }, color: chartGreen },
        },
      },
    },
  });
}

// ─── 明細表格 ────────────────────────────────────────────
function renderTable(records) {
  const tbody = $('usage-tbody');
  const emptyMsg = $('usage-empty');

  if (!records || records.length === 0) {
    tbody.innerHTML = '';
    emptyMsg.hidden = false;
    renderUsagePagination(0);
    return;
  }
  emptyMsg.hidden = true;

  // v1.8.39: 只 render 當前頁的 records，其餘交給分頁按鈕切換
  const totalPages = Math.max(1, Math.ceil(records.length / USAGE_PAGE_SIZE));
  if (usageCurrentPage > totalPages) usageCurrentPage = totalPages;
  if (usageCurrentPage < 1) usageCurrentPage = 1;
  const startIdx = (usageCurrentPage - 1) * USAGE_PAGE_SIZE;
  const pageRecords = records.slice(startIdx, startIdx + USAGE_PAGE_SIZE);

  // AMO source review: usage records 來自本 extension 自己寫進 IndexedDB(usage-db.js）的計費紀錄，
  // 或使用者自架伺服器回傳的紀錄（usage-sync.js fromWire 逐欄檢查型別、網址只收 http(s)）。
  // 所有 string 欄位渲染前都經 escapeHtml/escapeAttr，數字欄位是計算結果。
  tbody.innerHTML = pageRecords.map(r => {
    const isGoogle = r.engine === 'google';  // v1.4.0
    // v0.99: 思考 token 以 output 費率計費，加入明細計算
    const billedTokens = (r.billedInputTokens || 0) + (r.outputTokens || 0);
    // v1.5.7: 模型欄顯示 preset label；查不到才回退 model id 短名
    // v1.8.19: label 放寬到 30 字後 col-model 加 max-width + ellipsis,
    //          完整 label 由 title attr 補（hover tooltip)
    const shortModel = modelToLabel(r.model, r.engine);
    const shortModelEsc = escapeHtml(shortModel);
    // 術語表抽取的紀錄（source='glossary'）在標題前加標籤，讓使用者一眼分辨
    // 同 url 的主翻譯紀錄與術語表紀錄（兩者通常 model 不同，費用各自計算）
    const sourceTagHtml = r.source === 'glossary'
      ? `<span class="usage-source-tag">[${escapeHtml(_t('options.usage.sourceGlossary'))}] </span>`
      : '';
    // 跨裝置檢視才有 deviceName；看全部裝置時標出是哪一台
    const deviceTagHtml = r.deviceName && getUsageDevice() === 'all'
      ? `<span class="usage-source-tag">[${escapeHtml(r.deviceName)}] </span>`
      : '';
    // 其他裝置預設只上傳網域，沒有標題時用網域頂上
    const title = deviceTagHtml + sourceTagHtml + escapeHtml(r.title || r.domain || _t('common.untitled'));
    const urlDisplay = escapeHtml(shortenUrl(r.url || ''));
    const urlFull = escapeHtml(r.url || '');
    // v1.0.30: Gemini implicit cache hit rate（Google Translate 不適用）
    const inputTk = r.inputTokens || 0;
    const cachedTk = r.cachedTokens || 0;
    const hitRate = (!isGoogle && inputTk > 0) ? Math.round(cachedTk / inputTk * 100) : 0;
    const hitHtml = hitRate > 0
      ? `<span class="usage-cache-hit">(${hitRate}% hit)</span>`
      : '';
    // v1.2.60: URL 改為可點擊連結
    const urlHtml = urlFull
      ? `<a class="site-url" href="${urlFull}" target="_blank" rel="noopener">${urlDisplay}</a>`
      : `<span class="site-url">${urlDisplay}</span>`;
    // v1.4.0: Google Translate 顯示字元數；v1.5.7: 去千位分隔符 + 去「字元」單位 + 費用單寫 $0
    const tokenCell = isGoogle
      ? String(r.chars || 0)
      : `${formatTokens(billedTokens)}${hitHtml}`;
    const costCell = isGoogle ? formatMoney(0, fmtMoneyOpts()) : formatMoney(r.billedCostUSD || 0, fmtMoneyOpts());
    return `<tr>
      <td>${fmtTime(r.timestamp)}</td>
      <td>${title}${urlHtml}</td>
      <td class="col-model" title="${shortModelEsc}">${shortModelEsc}</td>
      <td class="num">${tokenCell}</td>
      <td class="num">${costCell}</td>
    </tr>`;
  }).join('');

  renderUsagePagination(records.length);
}

// v1.8.39: 更新分頁 UI（總筆數、頁碼、prev/next disabled 狀態）
function renderUsagePagination(totalCount) {
  const nav = $('usage-pagination');
  const info = $('usage-page-info');
  const prevBtn = $('usage-page-prev');
  const nextBtn = $('usage-page-next');
  if (!nav || !info || !prevBtn || !nextBtn) return;

  if (totalCount <= USAGE_PAGE_SIZE) {
    // 一頁就放得下，隱藏分頁列
    nav.hidden = true;
    return;
  }
  nav.hidden = false;
  const totalPages = Math.ceil(totalCount / USAGE_PAGE_SIZE);
  info.textContent = _t('options.usage.pageInfo', {
    page: usageCurrentPage,
    total: totalPages,
    count: totalCount,
  });
  prevBtn.disabled = usageCurrentPage <= 1;
  nextBtn.disabled = usageCurrentPage >= totalPages;
}

// v1.8.39: 切頁 — 不重 query，只 re-render 當前頁
function changeUsagePage(delta) {
  const totalPages = Math.max(1, Math.ceil(usageFilteredCache.length / USAGE_PAGE_SIZE));
  const next = usageCurrentPage + delta;
  if (next < 1 || next > totalPages) return;
  usageCurrentPage = next;
  renderTable(usageFilteredCache);
  // 切頁後捲回表格頂端，避免使用者迷失位置
  $('usage-tbody')?.parentElement?.scrollTo({ top: 0 });
}

// v1.2.62: 從記錄陣列重算彙總卡片（讓搜尋/filter 結果同步反映在計費數字上）
function updateSummaryFromRecords(records) {
  let totalCost = 0, totalTokens = 0;
  const modelCount = {};
  for (const r of records) {
    totalCost += r.billedCostUSD || 0;
    totalTokens += (r.billedInputTokens || 0) + (r.outputTokens || 0);
    const m = r.model || '';
    modelCount[m] = (modelCount[m] || 0) + 1;
  }
  let topModel = '—', topCount = 0;
  for (const [m, c] of Object.entries(modelCount)) {
    if (c > topCount) { topCount = c; topModel = m; }
  }
  $('usage-total-cost').textContent   = formatMoney(totalCost, fmtMoneyOpts());
  $('usage-total-cost-label').textContent = _t('options.usage.totalCostLabelCurrency', { currency: currentCurrencyState.currency });
  $('usage-total-tokens').textContent = formatTokens(totalTokens);
  $('usage-total-count').textContent  = String(records.length);
  // v1.5.7: 最常用模型卡片也用 preset label 顯示
  $('usage-top-model').textContent    = modelToLabel(topModel);
}

// v1.3.2: 從 allUsageRecords 動態建立模型篩選下拉選項
function populateModelFilter() {
  const sel = $('usage-model-filter');
  if (!sel) return;
  const currentVal = sel.value;
  const models = [...new Set(allUsageRecords.map(r => r.model || '').filter(Boolean))].sort();
  // 重建選項（保留「全部模型」作為第一個選項）
  // v1.5.7: option text 用 preset label 顯示；option value 仍是 model id 維持 filter 行為
  // AMO source review: model id 跟 label 都經 escapeHtml/escapeAttr，第一段是 dev hardcoded。
  // v1.8.61:placeholder option 加 data-i18n 讓 applyI18n 在 UI 語系切換時持續更新
  sel.innerHTML = `<option value="" data-i18n="options.usage.modelAll">${escapeHtml(_t('options.usage.modelAll'))}</option>` +
    models.map(m => {
      const label = escapeHtml(modelToLabel(m));
      return `<option value="${escapeAttr(m)}"${m === currentVal ? ' selected' : ''}>${label}</option>`;
    }).join('');
}

// v1.2.60: 搜尋過濾，同時比對標題與 URL；v1.3.2: 加入模型篩選
// v1.8.39: filter 結果存進 usageFilteredCache 供翻頁重用，並 reset 到第 1 頁
function applyUsageSearch() {
  const q = ($('usage-search')?.value || '').trim().toLowerCase();
  const modelFilter = ($('usage-model-filter')?.value || '');
  let filtered = allUsageRecords;
  if (q) {
    filtered = filtered.filter(r =>
      (r.title || '').toLowerCase().includes(q) ||
      (r.url || r.domain || '').toLowerCase().includes(q));
  }
  if (modelFilter) {
    filtered = filtered.filter(r => (r.model || '') === modelFilter);
  }
  usageFilteredCache = filtered;
  usageCurrentPage = 1;
  renderTable(filtered);
  updateSummaryFromRecords(filtered);
}

function shortenUrl(url) {
  try {
    const u = new URL(url);
    // v1.2.60: YouTube watch 頁保留 ?v= 參數，否則顯示沒意義的 /watch
    if ((u.hostname === 'www.youtube.com' || u.hostname === 'youtube.com') &&
        u.pathname === '/watch' && u.searchParams.get('v')) {
      return u.hostname + '/watch?v=' + u.searchParams.get('v');
    }
    const path = u.pathname.length > 40 ? u.pathname.slice(0, 40) + '…' : u.pathname;
    return u.hostname + path;
  } catch { return url; }
}

function escapeHtml(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// ─── 事件綁定 ────────────────────────────────────────────
// v1.5.7: 6 個欄位 (date + hour select + min select) × 2，任一變動都重 load
for (const id of ['usage-from-date', 'usage-from-hour', 'usage-from-min',
                  'usage-to-date',   'usage-to-hour',   'usage-to-min']) {
  $(id)?.addEventListener('change', loadUsageData);
}
// v1.5.7: 「現在時間」按鈕 — 一鍵把「到」設為當下時間方便看最新紀錄
$('usage-to-now')?.addEventListener('click', () => {
  setDateTimeFields('usage-to', new Date());
  loadUsageData();
});
// v1.2.60: 搜尋框即時過濾
// v1.8.14: 加 150ms debounce — 紀錄到 1-2K 筆時每打一字整表 re-render 會卡
let _usageSearchTimer = null;
$('usage-search')?.addEventListener('input', () => {
  clearTimeout(_usageSearchTimer);
  _usageSearchTimer = setTimeout(applyUsageSearch, 150);
});
$('usage-model-filter')?.addEventListener('change', applyUsageSearch);

// v1.8.39: 分頁按鈕
$('usage-page-prev')?.addEventListener('click', () => changeUsagePage(-1));
$('usage-page-next')?.addEventListener('click', () => changeUsagePage(+1));

// 粒度切換
document.querySelectorAll('.gran-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.gran-btn').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    currentGranularity = btn.dataset.gran;
    loadUsageData();
  });
});

// v1.6.11: 手動重新載入用量紀錄（不需關閉設定頁）
// 使用者回報：translatePage 寫入新紀錄後，設定頁停留在用量頁也不會自動更新，
// Cmd+R refresh 也會回到預設分頁。loadUsageData() 已能保留當前的篩選狀態
// （日期範圍 / 搜尋 / 模型 filter / 粒度）只重抓底層資料，直接呼叫即可。
$('usage-reload')?.addEventListener('click', () => {
  // v1.8.40: 重新載入時也 bump「到」時間到當下，確保涵蓋剛翻完的紀錄
  // （詳見 tab click handler 內 usage 分支的註解）
  setDateTimeFields('usage-to', new Date());
  loadUsageData();
});

// 匯出 CSV
$('usage-export-csv').addEventListener('click', async () => {
  const { from, to } = getUsageDateRange();
  const res = await browser.runtime.sendMessage({ type: 'EXPORT_USAGE_CSV', payload: { from, to, device: getUsageDevice() } });
  if (!res?.ok) { alert(_t('options.usage.exportFailed', { error: res?.error || _t('common.errorUnknown') })); return; }
  const blob = new Blob([res.csv], { type: 'text/csv;charset=utf-8' });
  await saveBlob(blob, buildUsageCsvFilename(from, to), { t: _t });
});

// 清除紀錄
$('usage-clear').addEventListener('click', async () => {
  // 清單含伺服器上的紀錄時，清除後已上傳的仍會列出，要先講明，否則看起來像沒清掉
  if (!confirm(_t(getUsageDevice() ? 'options.usage.clearConfirmSynced' : 'options.usage.clearConfirm'))) return;
  const res = await browser.runtime.sendMessage({ type: 'CLEAR_USAGE' });
  if (res?.ok) {
    loadUsageData();
  } else {
    alert(_t('options.usage.clearFailed', { error: res?.error || _t('common.errorUnknown') }));
  }
});

// ─── 跨裝置用量（lib/usage-sync.js）───────────────────────
let _usageSyncStatus = null;
// Firefox 的傳輸同意狀態。要先查好：permissions.request 必須在點擊當下呼叫，前面不能有 await
let _dataConsent = null;

// 目前要看哪台：'' ＝只看本機（沒連結、或伺服器不支援查詢）；'all' ＝全部；其他＝裝置 id
function getUsageDevice() {
  if (!_usageSyncStatus?.connected || !_usageSyncStatus.canQuery) return '';
  return $('usage-device-filter').value || 'all';
}

function usageSyncErrorText(error) {
  // key 寫成完整字面值：字串引用檢查（jest i18n-key-references）才掃得到
  const KEYS = {
    BAD_URL: 'options.usageSync.err.BAD_URL',
    NEED_HTTPS: 'options.usageSync.err.NEED_HTTPS',
    NEED_TOKEN: 'options.usageSync.err.NEED_TOKEN',
    NEED_NAME: 'options.usageSync.err.NEED_NAME',
    NETWORK: 'options.usageSync.err.NETWORK',
    AUTH: 'options.usageSync.err.AUTH',
    NOT_USAGE_SERVER: 'options.usageSync.err.NOT_USAGE_SERVER',
    TOO_MANY: 'options.usageSync.err.TOO_MANY',
    NOT_CONNECTED: 'options.settingsSync.unlinked',
    NO_SETTINGS: 'options.settingsSync.err.NO_SETTINGS',
    CONFLICT: 'options.settingsSync.err.CONFLICT',
  };
  // 三顆按鈕只有這顆會跳同意視窗，直接寫出它目前的名稱
  if (error.code === 'CONSENT') return _t('options.usageSync.err.CONSENT', { button: $('usage-sync-connect').textContent });
  if (Object.hasOwn(KEYS, error.code)) return _t(KEYS[error.code]);
  return _t('options.usageSync.err.SERVER', { error: error.message || error.code });
}

function renderUsageDevices(devices, syncError) {
  const sel = $('usage-device-filter');
  const warning = $('usage-sync-warning');
  sel.hidden = !getUsageDevice();
  warning.hidden = !syncError;
  if (syncError) warning.textContent = _t('options.usageSync.queryFailed', { error: usageSyncErrorText(syncError) });
  if (sel.hidden) return;
  // 連不上時 devices 只有這台；保留原本的清單，選到的裝置才不會被改掉
  if (devices && !(syncError && sel.options.length)) {
    const current = sel.value;
    sel.replaceChildren(new Option(_t('options.usageSync.allDevices'), 'all'));
    for (const d of devices) {
      sel.add(new Option(d.id === _usageSyncStatus.deviceId ? _t('options.usageSync.thisDevice', { name: d.name }) : d.name, d.id));
    }
    if ([...sel.options].some((o) => o.value === current)) sel.value = current;
  }
}

// 新裝置的預設名稱，例如「Mac Chrome」；使用者可以改
function defaultDeviceName() {
  const ua = navigator.userAgent;
  const os = /iPhone/.test(ua) ? 'iPhone'
    : /iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1) ? 'iPad'
    : /Macintosh/.test(ua) ? 'Mac' : /Windows/.test(ua) ? 'Windows' : /Android/.test(ua) ? 'Android' : /CrOS/.test(ua) ? 'Chromebook' : 'Linux';
  const app = /Edg/.test(ua) ? 'Edge' : /Firefox/.test(ua) ? 'Firefox' : /Chrome/.test(ua) ? 'Chrome' : 'Safari';
  return `${os} ${app}`;
}

function setUsageSyncResult(state, text) {
  const el = $('usage-sync-result');
  el.hidden = !text;
  el.dataset.state = state;
  el.textContent = text;
}

// 狀態列：錯誤優先，其次還沒送完的筆數，最後是上次成功時間
function renderUsageSyncStatus() {
  const st = _usageSyncStatus;
  const btn = $('usage-sync-connect');
  btn.dataset.i18n = st.connected ? 'options.usageSync.update' : 'options.usageSync.connect'; // 切介面語言時 applyI18n 才不會改回「連結」
  btn.textContent = _t(btn.dataset.i18n);
  $('usage-sync-now').hidden = $('usage-sync-disconnect').hidden = $('usage-sync-page').hidden = !st.connected;
  if (st.connected) $('usage-sync-page-link').href = st.url; // 已存的網址（正規化過、只會是 http(s)），不是輸入框裡還沒存的
  $('usage-sync-token').placeholder = st.connected ? _t('options.usageSync.tokenKept') : '';
  if (!st.connected) return setUsageSyncResult('ok', '');
  if (st.error) return setUsageSyncResult('fail', _t('options.usageSync.uploadFailed', { error: usageSyncErrorText(st.error), count: st.pending }));
  if (st.pending) return setUsageSyncResult('loading', _t('options.usageSync.pending', { count: st.pending }));
  const done = st.lastSuccessAt ? _t('options.usageSync.connectedAt', { time: fmtTime(st.lastSuccessAt) }) : _t('options.usageSync.connected');
  setUsageSyncResult('ok', done + (st.canQuery ? '' : _t('options.usageSync.noQuery')));
}

/** 重讀狀態。fillForm：同時把已存的值填回表單（開分頁時；輸入到一半不要蓋掉） */
async function refreshUsageSync(fillForm) {
  let res = null;
  try { res = await browser.runtime.sendMessage({ type: 'USAGE_SYNC_STATUS' }); } catch (_) { /* 讀不到就當沒連結 */ }
  if (!res?.ok || !res.status) return;
  _usageSyncStatus = res.status;
  refreshSettingsSync(); // 剛連結或解除連結，設定分頁的按鈕要跟著變
  if (fillForm) {
    $('usage-sync-url').value = res.status.url;
    $('usage-sync-token').value = '';
    $('usage-sync-name').value = res.status.deviceName || defaultDeviceName();
    $('usage-sync-share-url').checked = res.status.shareUrl;
  }
  renderUsageSyncStatus();
}

// 上傳在背景進行；送完之前每秒更新一次筆數，離開分頁或出錯就停
let _usageSyncPollTimer = null;
function pollUsageSync() {
  clearTimeout(_usageSyncPollTimer);
  if (!_usageSyncStatus?.connected || !_usageSyncStatus.pending || _usageSyncStatus.error) return;
  _usageSyncPollTimer = setTimeout(async () => {
    if (!$('tab-usage').classList.contains('active')) return;
    await refreshUsageSync(false);
    pollUsageSync();
  }, 1000);
}

/** 進用量分頁：先知道有沒有連結才能決定查本機還是全部裝置；有連結就順便把沒送完的送出 */
async function openUsageTab() {
  _dataConsent = await getDataConsent().catch(() => null);
  await refreshUsageSync(true);
  loadUsageData();
  if (_usageSyncStatus?.connected && _usageSyncStatus.pending) uploadUsageNow();
}

async function uploadUsageNow() {
  if (_usageSyncStatus?.pending) setUsageSyncResult('loading', _t('options.usageSync.pending', { count: _usageSyncStatus.pending }));
  await browser.runtime.sendMessage({ type: 'USAGE_SYNC_NOW' }).catch(() => null);
  await refreshUsageSync(false);
}

$('usage-device-filter').addEventListener('change', loadUsageData);

$('usage-sync-connect').addEventListener('click', async () => {
  const btn = $('usage-sync-connect');
  btn.disabled = true;
  if (_dataConsent !== null) {
    if (!_dataConsent) setUsageSyncResult('loading', _t('options.usageSync.consentPrompt'));
    // 已同意過的會直接回 true，不會再跳視窗
    _dataConsent = await browser.permissions.request({ data_collection: [CONSENT_CATEGORY] }).catch(() => false);
    if (!_dataConsent) {
      btn.disabled = false;
      return setUsageSyncResult('fail', usageSyncErrorText({ code: 'CONSENT' }));
    }
  }
  setUsageSyncResult('loading', _t('options.usageSync.connecting'));
  const res = await browser.runtime.sendMessage({ type: 'USAGE_SYNC_CONNECT', payload: {
    url: $('usage-sync-url').value,
    token: $('usage-sync-token').value,
    deviceName: $('usage-sync-name').value,
    shareUrl: $('usage-sync-share-url').checked,
  } }).catch((err) => ({ ok: false, error: err?.message }));
  btn.disabled = false;
  const error = res?.syncError || (res?.ok ? null : { code: 'INTERNAL', message: res?.error || _t('common.errorUnknown') });
  if (error) return setUsageSyncResult('fail', usageSyncErrorText(error));
  await refreshUsageSync(true);
  pollUsageSync();
  loadUsageData();
});

$('usage-sync-now').addEventListener('click', uploadUsageNow);

$('usage-sync-disconnect').addEventListener('click', async () => {
  if (!confirm(_t('options.usageSync.disconnectConfirm'))) return;
  await browser.runtime.sendMessage({ type: 'USAGE_SYNC_DISCONNECT' }).catch(() => null);
  $('usage-device-filter').replaceChildren();
  await refreshUsageSync(true);
  loadUsageData();
});

// ═══════════════════════════════════════════════════════════
// v0.88: Log 分頁
// ═══════════════════════════════════════════════════════════

let logPollingTimer = null;
let logLatestSeq = 0;
let allLogs = [];          // 累積收到的全部 log entries
// v1.8.56: dedup 不能只看 seq，因為 SW 重啟後 logSeq 會重置 → persisted 與新記憶體 buffer 的 seq
// 可能撞號；用 timestamp + seq + category + message 做穩定 key（同一筆 log 只會有一份）。
// seq 也要進 key：同一毫秒內同分類同訊息、只有 data 不同的兩筆（例如並行批次各記一筆
// 「batch done」）是兩筆不同的紀錄，少了 seq 會被當成重複只顯示一筆（code review 2026-12-24 L-7）。
// 同一筆紀錄在 persisted 與記憶體 buffer 兩邊的 t / seq 都相同，跨來源去重不受影響
const _seenLogKeys = new Set();
let _persistedLoaded = false;

function logKey(entry) { return `${entry.t}|${entry.seq}|${entry.category}|${entry.message}`; }

// 分類篩選下拉的選項跟著「實際出現過的分類」補齊：HTML 只列了常用的幾種，其餘分類
//（update-check、exchange-rate 等）的紀錄看得到卻篩不出來（code review 2026-12-24 L-T6）。
// 補上的選項：已知分類顯示 8 語名稱（data-i18n 一併掛上，介面語言切換時 applyI18n 會重翻）；
// 表上沒有的分類顯示代號（與表格「分類」欄顯示的字相同）。分類字串來自 log 內容，
// 只收代號形狀的值、設數量上限，並以 textContent 寫入
const _LOG_CAT_OPTION_MAX = 40;
const _LOG_CAT_I18N = {
  'update-check': 'options.log.catUpdateCheck',
  'exchange-rate': 'options.log.catExchangeRate',
  'host-settings': 'options.log.catHostSettings',
  scan: 'options.log.catScan',
  summary: 'options.log.catSummary',
  inject: 'options.log.catInject',
  x: 'options.log.catX',
};
function ensureLogCategoryOption(category) {
  if (typeof category !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/i.test(category)) return;
  const select = $('log-category-filter');
  if (!select || select.options.length >= _LOG_CAT_OPTION_MAX) return;
  for (const opt of select.options) if (opt.value === category) return;
  const opt = document.createElement('option');
  opt.value = category;
  const i18nKey = Object.prototype.hasOwnProperty.call(_LOG_CAT_I18N, category) ? _LOG_CAT_I18N[category] : null;
  if (i18nKey) { opt.dataset.i18n = i18nKey; opt.textContent = _t(i18nKey); }
  else opt.textContent = category;
  select.appendChild(opt);
}

function appendLogs(entries) {
  let added = 0;
  for (const e of entries) {
    const k = logKey(e);
    if (_seenLogKeys.has(k)) continue;
    _seenLogKeys.add(k);
    allLogs.push(e);
    ensureLogCategoryOption(e.category);
    added++;
  }
  if (allLogs.length > 2000) {
    // 砍前段時對應 _seenLogKeys 也要清理，避免無限長
    const dropped = allLogs.splice(0, allLogs.length - 2000);
    for (const e of dropped) _seenLogKeys.delete(logKey(e));
  }
  return added;
}

// ─── Polling ────────────────────────────────────────────
function startLogPolling() {
  if (logPollingTimer) return;
  // v1.8.56: 第一次進 Log 分頁時先載 persisted log（SW 重啟前的紀錄，跨 worker 仍在），
  // 然後才開始 polling 記憶體 buffer。下一輪以後 _persistedLoaded=true，直接 polling。
  fetchLogs();  // 立即拉一次（內部會處理 persisted 載入）
  logPollingTimer = setInterval(fetchLogs, 2000);
}

function stopLogPolling() {
  if (logPollingTimer) {
    clearInterval(logPollingTimer);
    logPollingTimer = null;
  }
}

// v1.8.20: in-flight guard——SW 喚醒慢時 setInterval 不等上一輪，兩個 in-flight call
// 共用同一 logLatestSeq 各自拿回相同 log → concat 兩次 → 表格出現重複行。
let _fetchLogsInFlight = false;
let _logSessionId = null;  // 背景這一輪 service worker 的識別碼（GET_LOGS 回應帶回），換了就代表重啟過
async function fetchLogs() {
  if (_fetchLogsInFlight) return;
  _fetchLogsInFlight = true;
  try {
    // v1.8.56: 第一次進入時先載 persisted log（跨 SW 重啟仍在，使用者翻完文章
    // 切走幾分鐘回來看 Log 分頁也能看到上一輪 SW 的紀錄）
    if (!_persistedLoaded) {
      _persistedLoaded = true;
      try {
        const persisted = await browser.runtime.sendMessage({ type: 'GET_PERSISTED_LOGS' });
        if (persisted?.ok && Array.isArray(persisted.logs) && persisted.logs.length > 0) {
          appendLogs(persisted.logs);
          renderLogTable();
        }
      } catch { /* 第一次失敗讓後續 polling 補，不阻斷 */ }
    }
    // sessionId：背景每次啟動都不同的識別碼（lib/logger.js）。帶上次拿到的值回去，背景發現
    // 對不上（service worker 重啟過、序號已從 0 重編）就不看 afterSeq，整個 buffer 從頭給——
    // 重啟後到這次輪詢之間新紀錄不論多少筆都不會漏（appendLogs 會去重，不會重複顯示）
    let res = await browser.runtime.sendMessage({
      type: 'GET_LOGS',
      payload: { afterSeq: logLatestSeq, sessionId: _logSessionId },
    });
    if (!res?.ok) return;
    if (typeof res.sessionId === 'string' && res.sessionId) _logSessionId = res.sessionId;
    // 背景 service worker 重啟後序號從 0 重新編（清除紀錄不會重編）。回來的最新序號比手上的
    // 小 = 重啟過：用舊序號當門檻會把重啟後的前幾筆全濾掉，而且門檻一降回新序號，那幾筆就
    // 再也拉不到。改成從頭重拉整個 buffer（appendLogs 會去重，不會重複顯示）。
    // 這條只看序號，「重啟後新紀錄已經比重啟前還多」時看不出來——那種情況由上面的 sessionId 處理；
    // 這條留著當背景沒回 sessionId 時的退路
    if (logLatestSeq > 0 && typeof res.latestSeq === 'number' && res.latestSeq < logLatestSeq) {
      logLatestSeq = 0;
      res = await browser.runtime.sendMessage({ type: 'GET_LOGS', payload: { afterSeq: 0 } });
      if (!res?.ok) return;
    }
    // v1.8.14: 沒新 log 直接 return，不重 render（原本即使空也整表 innerHTML 一遍）
    if (!res.logs || res.logs.length === 0) {
      if (res.latestSeq) logLatestSeq = res.latestSeq;
      return;
    }
    const added = appendLogs(res.logs);
    if (res.latestSeq) logLatestSeq = res.latestSeq;
    if (added > 0) renderLogTable();
  } catch {
    // extension context invalidated 等情況，靜默
  } finally {
    _fetchLogsInFlight = false;
  }
}

// ─── 篩選 ───────────────────────────────────────────────
// 批次 8 D6:「只在 data 命中」的 UI 暫態(render 自動展開用)。WeakSet 以 entry
// 物件為 key,entry 被 log ring 淘汰後自動釋放。
const _searchHitInDataSet = new WeakSet();

// 回傳同時帶「命中位置」資訊：_searchHitInData = true 代表 search 字串只在 data 內命中
// （不在 message / category），render 端會自動展開該行 data detail，免得使用者
// 搜尋了還要逐筆點 {…} 開來看 inputPreview / outputPreview。
function getFilteredLogs() {
  const catFilter = $('log-category-filter').value;
  const lvlFilter = $('log-level-filter').value;
  const search = ($('log-search').value || '').trim().toLowerCase();

  return allLogs.filter(entry => {
    if (catFilter && entry.category !== catFilter) return false;
    if (lvlFilter && entry.level !== lvlFilter) return false;
    if (search) {
      const msg = (entry.message || '').toLowerCase();
      const cat = (entry.category || '').toLowerCase();
      const dataStr = entry.data ? JSON.stringify(entry.data).toLowerCase() : '';
      const hitMsg = msg.includes(search) || cat.includes(search);
      const hitData = dataStr.includes(search);
      if (!hitMsg && !hitData) return false;
      // 標記「只在 data 命中」讓 render 自動展開該行 data。
      // 批次 8 D6:UI 暫態存 WeakSet,不 mutate entry 本體——否則「匯出 JSON」
      // stringify 會把內部欄位一併帶出去
      if (!hitMsg && hitData) _searchHitInDataSet.add(entry);
      else _searchHitInDataSet.delete(entry);
    } else {
      _searchHitInDataSet.delete(entry);
    }
    return true;
  });
}

// 把 jsonText 中所有 search 字串包成 <mark>，與 escapeHtml 兼容
// （先 escapeHtml，再對 escape 後字串做大小寫不敏感的 mark 包裝）。
// search 為空時直接回傳 escapeHtml 結果不動。
function highlightSearch(text, searchLower) {
  const raw = String(text ?? '');
  if (!searchLower) return escapeHtml(raw);
  // 在「原文」上找命中、每一段各自 escape 後再組回去。原本先 escape 整串再對結果做取代：
  // 搜尋字串若落在 HTML entity 裡（搜「amp」「lt」「quot」「&」）會把 &amp; 切成 &<mark>amp</mark>;，
  // 畫面出現殘破的 entity；含 < > & 的搜尋字串則永遠找不到（escape 後長得不一樣）
  const safe = searchLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(safe, 'gi');
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(raw)) !== null) {
    if (m[0].length === 0) { re.lastIndex++; continue; }
    out += escapeHtml(raw.slice(last, m.index)) + `<mark class="log-search-hit">${escapeHtml(m[0])}</mark>`;
    last = m.index + m[0].length;
  }
  return out + escapeHtml(raw.slice(last));
}

// ─── 渲染 ───────────────────────────────────────────────
const LOG_CAT_LABELS = {
  translate:   'translate',
  api:         'api',
  cache:       'cache',
  glossary:    'glossary',
  spa:         'spa',
  system:      'system',
};

function renderLogTable() {
  const tbody = $('log-tbody');
  const emptyMsg = $('log-empty');
  const filtered = getFilteredLogs();

  // 更新計數
  $('log-count').textContent = _t('options.log.count', { count: allLogs.length });
  const filteredCountEl = $('log-filtered-count');
  if (filtered.length !== allLogs.length) {
    filteredCountEl.textContent = _t('options.log.filteredCount', { count: filtered.length });
    filteredCountEl.hidden = false;
  } else {
    filteredCountEl.hidden = true;
  }

  if (filtered.length === 0) {
    tbody.innerHTML = '';
    emptyMsg.hidden = allLogs.length > 0 ? true : false;
    if (allLogs.length > 0 && filtered.length === 0) {
      emptyMsg.textContent = _t('options.log.emptyFiltered');
      emptyMsg.hidden = false;
    } else if (allLogs.length === 0) {
      emptyMsg.textContent = _t('options.log.empty');
      emptyMsg.hidden = false;
    }
    return;
  }
  emptyMsg.hidden = true;

  // 只渲染最近 500 筆（避免 DOM 太大）
  const visible = filtered.slice(-500);

  // 記住哪些 data detail 是展開的，渲染後還原
  const openSet = new Set();
  for (const el of tbody.querySelectorAll('.log-data-detail.open')) {
    openSet.add(el.id);
  }

  // v1.5.7: search 命中 data 時自動展開該行 data，並把命中字串包 <mark> 高亮
  const searchLower = ($('log-search').value || '').trim().toLowerCase();

  // AMO source review: log entries 來自本 extension 自己 sendLog 寫進 buffer 的紀錄，所有 string
  // 欄位渲染前都經 escapeHtml/escapeAttr，搜尋字串（user input）也經 escape 才插入 <mark>。
  tbody.innerHTML = visible.map(entry => {
    const time = formatLogTime(entry.t);
    // category / level 來自 log 紀錄本身（content script 也能寫 log）：class 名只留安全字元、
    // 顯示文字一律 escape，不把紀錄內容當 HTML
    const safeToken = (v, fallback) => String(v || fallback).replace(/[^A-Za-z0-9_-]/g, '').slice(0, 32) || fallback;
    const catClass = `log-cat log-cat-${safeToken(entry.category, 'system')}`;
    const catLabel = escapeHtml(LOG_CAT_LABELS[entry.category] || entry.category || 'system');
    const lvlClass = `log-lvl log-lvl-${safeToken(entry.level, 'info')}`;
    const lvlLabel = escapeHtml(String(entry.level || 'info').toUpperCase());
    const rowClass = entry.level === 'error' ? 'log-row-error' :
                     entry.level === 'warn'  ? 'log-row-warn'  : '';
    const msg = highlightSearch(entry.message || '', searchLower);

    // data 展開按鈕
    let dataHtml = '';
    if (entry.data && Object.keys(entry.data).length > 0) {
      const dataJson = JSON.stringify(entry.data, null, 2);
      // v1.8.56 dedup 已知 SW 重啟後 seq 會撞號，DOM id 同理不能用裸 seq(persisted 與
      // 新 buffer 同 seq → 重複 id,toggle / openSet 還原會操作到錯誤的列)。改用與
      // logKey 相同的穩定 key encode 成 id-safe 字串。
      const dataId = `log-data-${encodeURIComponent(logKey(entry)).replace(/%/g, '_')}`;
      // v1.5.7: 「使用者手動展開過」或「搜尋只在 data 命中」兩種情況都展開
      const isOpen = openSet.has(dataId) || _searchHitInDataSet.has(entry);
      const dataInner = highlightSearch(dataJson, searchLower);
      dataHtml = `<button class="log-data-toggle" data-target="${dataId}">${escapeHtml(isOpen ? _t('options.log.detailCollapse') : _t('options.log.detailExpand'))}</button>` +
        `<div class="log-data-detail${isOpen ? ' open' : ''}" id="${dataId}">${dataInner}</div>`;
    }

    return `<tr class="${rowClass}">` +
      `<td class="log-col-time">${time}</td>` +
      `<td class="log-col-cat"><span class="${catClass}">${catLabel}</span></td>` +
      `<td class="log-col-lvl"><span class="${lvlClass}">${lvlLabel}</span></td>` +
      `<td class="log-col-msg"><span class="log-msg-text">${msg}</span>${dataHtml}</td>` +
      `</tr>`;
  }).join('');

  // 自動捲動到底部
  if ($('log-autoscroll').checked) {
    const wrapper = $('log-table-wrapper');
    wrapper.scrollTop = wrapper.scrollHeight;
  }
}

function formatLogTime(isoStr) {
  try {
    const d = new Date(isoStr);
    const hh = String(d.getHours()).padStart(2, '0');
    const mm = String(d.getMinutes()).padStart(2, '0');
    const ss = String(d.getSeconds()).padStart(2, '0');
    return `${hh}:${mm}:${ss}`;
  } catch {
    return '??:??:??';
  }
}

// ─── 使用者手動捲動時自動關閉 autoscroll ────────────────
// 判斷邏輯：若使用者往上捲（不在底部），取消勾選；捲回底部則重新勾選
$('log-table-wrapper').addEventListener('scroll', () => {
  const w = $('log-table-wrapper');
  // 距離底部 30px 以內視為「在底部」
  const atBottom = w.scrollHeight - w.scrollTop - w.clientHeight < 30;
  $('log-autoscroll').checked = atBottom;
});

// ─── Log 事件綁定 ───────────────────────────────────────
$('log-category-filter').addEventListener('change', renderLogTable);
$('log-level-filter').addEventListener('change', renderLogTable);
// 150ms debounce——同 usage-search 的 v1.8.14 修法：allLogs 滿 2000 筆時每個 keystroke
// 都對全量 JSON.stringify + 重建 500 列 innerHTML，不 debounce 打字明顯卡頓
let _logSearchTimer = null;
$('log-search').addEventListener('input', () => {
  clearTimeout(_logSearchTimer);
  _logSearchTimer = setTimeout(renderLogTable, 150);
});

// 清除
// v1.8.56: 同時清記憶體 buffer 與 persisted yt_debug_log。原本只送 CLEAR_LOGS
// → persisted 那 100 筆還在 storage.local，下次 SW 重啟 Log 分頁載入時又冒出來，
// 使用者以為按了「清除」實際沒清乾淨。
$('log-clear').addEventListener('click', async () => {
  try {
    await Promise.all([
      browser.runtime.sendMessage({ type: 'CLEAR_LOGS' }),
      browser.runtime.sendMessage({ type: 'CLEAR_PERSISTED_LOGS' }),
    ]);
  } catch { /* 靜默 */ }
  allLogs = [];
  _seenLogKeys.clear();
  logLatestSeq = 0;
  renderLogTable();
});

// 匯出 JSON
$('log-export').addEventListener('click', () => {
  const filtered = getFilteredLogs();
  const data = filtered.length !== allLogs.length ? filtered : allLogs;
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const ts = formatYmdHms(Date.now());
  saveBlob(blob, `shinkansen-log-${ts}.json`, { t: _t });
});

// Data 展開/收合（event delegation）
$('log-tbody').addEventListener('click', (e) => {
  const toggle = e.target.closest('.log-data-toggle');
  if (!toggle) return;
  const targetId = toggle.dataset.target;
  const detail = document.getElementById(targetId);
  if (detail) {
    detail.classList.toggle('open');
    // 批次 8 D11:key rename——展開狀態顯示「收合」按鈕(detailCollapse),收合狀態顯示 {…} 入口(detailExpand);
    // 舊命名與語意顛倒(值放反,使用端也反著用剛好正確),rename 後語意對齊
    toggle.textContent = detail.classList.contains('open') ? _t('options.log.detailCollapse') : _t('options.log.detailExpand');
  }
});

// ─── 初始化 ──────────────────────────────────────────────
initUsageDateRange();
load();
refreshSettingsSync();
