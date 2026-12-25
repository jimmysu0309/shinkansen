// reader.js — 雙頁並排閱讀器(WYSIWYG mode,2026-05-05 起)
//
// 左欄:用 PDF.js render 原 pdfDoc 到 canvas
// 右欄:呼叫 buildBilingualPdf 拿譯文 PDF bytes,用 PDF.js 開出 translatedPdfDoc
//      再 render 到 canvas
//
// 為什麼走 PDF.js render 譯文 PDF 而非 HTML overlay:
//   1. WYSIWYG — reader 顯示的譯文 = 下載按鈕產出的譯文 PDF。三條 fix
//      (bold preservation / link annotation / fit-to-box 縮字 + bbox 擴展 +
//      CJK line_skip + CJK 標點)都在 pdf-renderer 統一處理,reader 自動
//      繼承,沒有「reader 跟下載結果不一致」這條 debug 路徑要 maintain
//   2. 連結可點 — pdf-renderer 已用 page.node.addAnnot 把原 PDF 的 Link
//      annotation 加進譯文 PDF,PDF.js render 後 annotation 自動 clickable
//   3. 字型 vector — Noto Sans TC subset 內嵌進譯文 PDF,zoom 不破
//
// 歷史:W4-W5 走 HTML overlay (renderOverlayBlock + 每 block 一個 absolute
// div + 白底蓋原文位置),v1.8.46 後 pdf-renderer 修了 bold/link/overflow,
// 但 reader 仍走 HTML overlay 沒套用,變成兩條視覺不一致的路徑。本次重寫
// 直接讓 reader 走 pdf-renderer 同一條 path

import { renderPageToCanvas } from './pdf-engine.js';
import { translateDocument } from './translate.js';
import { buildBilingualPdf } from './pdf-renderer.js';
import { TRANSLATABLE_TYPES } from './block-types.js';
import * as pdfjsLib from '../lib/vendor/pdfjs/pdf.min.mjs';

const READER_RENDER_SCALE = 1.5;
// 縮放範圍。下限 0.25：直立 iPad 自動縮到塞滿欄寬約 0.37–0.42（iPad mini 744 / iPad Pro 11 吋 834），
// 原本的下限 0.5 會擋住，且使用者再按「−」會被夾回 0.5 反而變大
const READER_ZOOM_MIN = 0.25;
const READER_ZOOM_MAX = 2.0;

// ---- canvas 解析度隨縮放調整 ----
// 每張 canvas 原本固定以 READER_RENDER_SCALE（× 裝置像素比）rasterize，不管畫面上實際顯示多大。
// iPad 直立時自動縮到約 43%，等於每張 canvas 的像素是顯示所需的 5 倍多；A4 40 頁捲到中段
// 常駐 24 張共約 413 MB，接近 iOS 對單一分頁的記憶體上限。
// 改成依目前縮放決定解析度，並保留 READER_RENDER_HEADROOM 倍的餘裕：使用者用雙指把畫面
// 放大到 1.5 倍以內仍然清楚（頁面沒有禁用雙指縮放）。縮放 ≥ 約 67% 時與原本完全相同。
// 43% 縮放時每張 canvas 的像素約為原本的 42%（上述情境約 172 MB）。
const READER_RENDER_HEADROOM = 1.5;
// 已畫好的頁面在縮放變動後要不要重畫：需要的解析度比現有的高（放大後會糊）一定重畫；
// 低於現有的 READER_RERENDER_SHRINK_RATIO 倍才重畫來釋放記憶體，小幅縮小不值得重畫一輪
const READER_RERENDER_SHRINK_RATIO = 0.8;

/**
 * 目前縮放下 canvas 該用的解析度係數（1 = READER_RENDER_SCALE 全解析度）。
 * @param {number} zoom 閱讀器縮放（1 = 100%）
 */
export function renderFactorForZoom(zoom) {
  const z = Number(zoom);
  if (!Number.isFinite(z) || z <= 0) return 1;
  return Math.min(1, z * READER_RENDER_HEADROOM);
}

/** 已用 renderedFactor 畫好的頁面，在需要 neededFactor 時要不要重畫。 */
export function needsRerenderForFactor(renderedFactor, neededFactor) {
  if (!(renderedFactor > 0)) return false;
  if (neededFactor > renderedFactor + 1e-6) return true;
  return neededFactor < renderedFactor * READER_RERENDER_SHRINK_RATIO;
}

/**
 * 開檔自動縮放：直立視窗（高 > 寬）且 100% 時頁面放不下欄寬，回傳剛好塞滿欄寬的縮放比例；
 * 其餘情況回 null（維持呼叫端給的縮放）。橫放與一般電腦視窗刻意不縮——100% 超出欄寬時照舊左右捲。
 * fitLandscape（手機）：橫向也縮——手機橫向每欄只剩 ~400px，100% 只看得到頁面左半
 *
 * @param {{viewportWidth:number, viewportHeight:number, columnContentWidth:number, pageBaseWidth:number, fitLandscape?:boolean}} p
 *   columnContentWidth = 欄寬扣掉左右 padding（兩欄取較窄的）；pageBaseWidth = 100% 時頁面 CSS 寬
 * @returns {number|null}
 */
export function computeAutoFitZoom({ viewportWidth, viewportHeight, columnContentWidth, pageBaseWidth, fitLandscape = false }) {
  if (!(viewportWidth > 0) || !(viewportHeight > 0) || !(columnContentWidth > 0) || !(pageBaseWidth > 0)) return null;
  if (!fitLandscape && viewportHeight <= viewportWidth) return null;   // 橫放 / 一般電腦視窗
  if (pageBaseWidth <= columnContentWidth) return null;      // 100% 放得下
  // 無條件捨去到 0.01，確保縮完不會因四捨五入多出 1px 又出現水平捲動
  const z = Math.floor((columnContentWidth / pageBaseWidth) * 100) / 100;
  return Math.max(READER_ZOOM_MIN, Math.min(1, z));
}

// 欄內可放頁面的寬度（clientWidth 扣左右 padding）
function columnContentWidth(col) {
  const cs = getComputedStyle(col);
  return col.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
}
const SCROLL_SYNC_RESET_MS = 250;
// review G5:lazy render 預載邊界(相對欄高)。可視區外 ±2 個欄高內先 render
// (捲到時多半已就緒);離開此區釋放 canvas bitmap。Retina(DPR 2)下 A4 每
// bitmap ~18MB,兩欄 × 50 頁一次性全 render 峰值 ~1.8GB——lazy + 釋放把常駐
// bitmap 壓到「可視區 ±2 欄高」的頁數
const READER_LAZY_MARGIN = '200%';

// v2.0.78（批次 5 G3）：renderReader 世代計數。初始逐頁 render loop 執行期間 handle
// 尚未 return，caller 拿不到 destroy 可呼叫（destroyed flag 只保護 handle 建立後的
// async 路徑）——大 PDF render 可跑 10 秒+，期間 toolbar 已可點：第二次 openReader
// 的 `innerHTML = ''` 清欄後，舊輪 resume 繼續 append 它的 leftPage/rightPage 進
// 同一欄 → 新舊譯文頁交錯混排；換檔情境舊輪還對已 close 的 pdfDoc 逐頁空燒。
// 每次 renderReader 進場 bump，舊輪 loop 每頁開頭比對失配即自我終止。
let _renderReaderGen = 0;
// 換檔時由 index.js 的 releaseCurrentDoc 呼叫：骨架迴圈還在跑的那一輪作廢。
// 只 bump 世代不夠——迴圈停在 `await getPage` 上，而原文 PDF 已被關閉，那個 promise 不會回來
// （實測按下時已建 6 頁，20 秒後仍停在 7 頁），迴圈永遠走不到下一次世代比對；這一輪開的譯文
// PDF 與已畫的 canvas bitmap 就沒有人釋放。所以另外給每一輪一個「作廢」promise，迴圈裡的
// await 與它競速
let _cancelCurrentRender = null;
export function cancelPendingReaderRender() {
  _renderReaderGen++;
  if (_cancelCurrentRender) { _cancelCurrentRender(); _cancelCurrentRender = null; }
}

/**
 * 渲染雙頁並排閱讀器。
 *
 * @param {LayoutDoc}   doc                   — analyzeLayout 輸出 + translateDocument 寫回 .translation
 * @param {object}      originalPdfDoc        — PDF.js PDFDocumentProxy (原 PDF,左欄 render 用)
 * @param {ArrayBuffer} originalArrayBuffer   — 原 PDF ArrayBuffer (傳給 buildBilingualPdf)
 * @param {HTMLElement} originalCol           — 左欄容器
 * @param {HTMLElement} translatedCol         — 右欄容器
 * @param {object}      [opts]
 * @param {string}      [opts.modelOverride]  — retry 用的 preset model id
 * @param {string|null} [opts.extraPrompt]    — 本文件額外翻譯指令（retry 也要帶，跟主翻譯同 cache key）
 * @param {(failedCount: number) => void} [opts.onFailedCountChange]
 * @param {() => void} [opts.onFontFallback] — 遠端字型抓不到退回內建 TC 時呼叫（提示用）
 * @returns {Promise<ReaderHandle>}
 */
export async function renderReader(doc, originalPdfDoc, originalArrayBuffer, originalCol, translatedCol, opts = {}) {
  const _myRenderGen = ++_renderReaderGen;   // G3：見 _renderReaderGen 註解
  const CANCELLED = Symbol('cancelled');
  const cancelled = new Promise((resolve) => { _cancelCurrentRender = () => resolve(CANCELLED); });
  const orCancel = (p) => Promise.race([p, cancelled]);
  const { modelOverride, engine, glossary, extraPrompt = null, batchSize = null, onFailedCountChange = () => {}, onFontFallback = null } = opts;
  let currentZoom = opts.initialZoom || 1.0;
  // autoFit：使用者還沒手動調過縮放（index.js 判斷）→ 第一頁尺寸就位時套 computeAutoFitZoom
  const { autoFit = false, fitLandscape = false, onZoomChange = null } = opts;
  let syncEnabled = opts.initialSyncEnabled !== false;

  originalCol.innerHTML = '';
  translatedCol.innerHTML = '';

  if (!doc || !originalPdfDoc || !originalArrayBuffer) {
    const _t = (k) => window.__SK?.i18n?.t?.(k) ?? k;
    originalCol.innerHTML = `<div class="reader-empty">${_t('doc.reader.empty.notUploaded')}</div>`;
    translatedCol.innerHTML = `<div class="reader-empty">${_t('doc.reader.empty.notTranslated')}</div>`;
    return null;
  }

  // ---- 1. 生成譯文 PDF + 用 PDF.js 開起來 ----
  let translatedBytes = null;
  let translatedFilename = null;
  let translatedPdfDoc = null;
  let retryAbort = null; // 進行中的「重試失敗段落」；destroy 時中止
  // destroy 後的 async 收尾守門：retryAllFailed 逐 block 打付費 API 可跑數十秒，
  // 使用者中途「重新上傳」換檔 → destroy() 只 null 掉變數擋不住 loop 續跑
  // (照燒 API + regenerate 在已死 handle 上重建 PDF.js doc 永久洩漏)
  let destroyed = false;

  async function regenerateTranslatedPdf() {
    if (destroyed) return;
    // 舊的譯文 PDF 留到新的開好才換掉。原本先銷毀再重建：重建要幾秒，這段空窗內捲進畫面的右欄頁
    // 拿不到 PDF、畫不出來，重建完又只重繪「有重翻成功的頁」，那些頁就一直留白到捲出再捲回
    // 共用解析階段的 PDF.js doc：renderer 不再重新解析整份 PDF（§6.4）
    const built = await buildBilingualPdf(originalArrayBuffer, doc, { pdfDoc: originalPdfDoc });
    // zh-CN / ja / ko 需要遠端字型但抓不到 → 已退回內建 TC，讓 index.js 提示使用者
    if (built.fontFallback && typeof onFontFallback === 'function') onFontFallback(built.fontSource);
    translatedBytes = built.bytes;
    translatedFilename = built.filename;
    // slice(0) 給 PDF.js 一份新 buffer 避免它 detach 我們的 cache。
    // disableFontFace: true:cantoo embed 的 NotoSansTC subset PDF.js render
    // 容易出 glyph 散開問題(textContent 仍正確,但 canvas render 把 ASCII
    // 字符空白化)。改用 Type3 fallback render 避開
    const task = pdfjsLib.getDocument({
      data: translatedBytes.slice(0),
      disableFontFace: true,
      password: '',
    });
    const next = await task.promise;
    if (destroyed) { next.destroy().catch(() => {}); return; }
    const prev = translatedPdfDoc;
    translatedPdfDoc = next;
    if (prev) {
      // 還在畫舊 PDF 的那一頁先畫完再銷毀（之後排進來的都用新的）
      try { await renderChain; } catch (_) { /* ignore */ }
      try { await prev.destroy(); } catch (_) { /* ignore */ }
    }
  }

  await regenerateTranslatedPdf();

  // ---- 2. 為每頁建左/右 page 骨架;canvas 進可視區才 render(review G5)----
  // 原本全書一次性 render。改 lazy:page div 尺寸由 getViewport 先就位(只解析
  // 頁面字典不 rasterize;scroll sync / zoom 只依賴 div 尺寸),各欄掛
  // IntersectionObserver(root = 該欄,margin ±READER_LAZY_MARGIN),進區 render、
  // 出區釋放 bitmap(canvas.width=0;div 尺寸固定,版面不動)。
  const pageMeta = new Map(); // pageEl -> { idx, side, rendered, inZone }
  let renderChain = Promise.resolve(); // 串行化 render,快速捲動不並行風暴

  function releaseCanvas(pageEl) {
    const canvas = pageEl.querySelector('canvas');
    if (canvas && canvas.width > 0) { canvas.width = 0; canvas.height = 0; }
  }

  async function renderPage(pageEl) {
    const meta = pageMeta.get(pageEl);
    if (!meta || destroyed || _myRenderGen !== _renderReaderGen) return;
    const pdf = meta.side === 'left' ? originalPdfDoc : translatedPdfDoc;
    const canvas = pageEl.querySelector('canvas');
    if (!pdf || !canvas) return;
    const factor = renderFactorForZoom(currentZoom);
    const scale = READER_RENDER_SCALE * factor;
    try {
      if (canvas.width > 0) {
        // 這張 canvas 上已有內容（縮放後換解析度、或譯文 PDF 換新後重畫）：先畫到暫存 canvas，
        // 畫完再一次換上。直接在原 canvas 上重畫的話，重設尺寸到畫完之間整頁是空白的
        const tmp = document.createElement('canvas');
        await renderPageToCanvas(pdf, meta.idx, tmp, scale);
        canvas.width = tmp.width;
        canvas.height = tmp.height;
        canvas.getContext('2d').drawImage(tmp, 0, 0);
        tmp.width = 0; tmp.height = 0;
      } else {
        await renderPageToCanvas(pdf, meta.idx, canvas, scale);
      }
      meta.rendered = true;
      meta.factor = factor;
    } catch (err) {
      console.error('[Shinkansen] reader render page failed', meta.idx, err);
    }
  }

  function queueRender(pageEl) {
    renderChain = renderChain.then(() => {
      const m = pageMeta.get(pageEl);
      if (!m || m.rendered || !m.inZone) return undefined; // 已出區 / 已 render
      return renderPage(pageEl);
    });
  }

  // 不看 inZone 的 render（全量 render hook、重翻後重繪右欄）也排進同一條 renderChain。
  // 原本這兩個入口直接呼叫 renderPage：佇列裡正在畫同一頁時，後到的這次先把 canvas 尺寸
  // 重設（清空畫到一半的內容、座標轉換歸零），接著 PDF.js 丟「Cannot use the same canvas
  // during multiple render() operations」；先到的那次在被重設的 canvas 上畫完，整頁上下顛倒。
  // force = 已 render 過也重畫（譯文 PDF 換新之後）；回傳的 promise 在這一頁處理完時 resolve
  function enqueueRender(pageEl, force) {
    const p = renderChain.then(() => {
      const m = pageMeta.get(pageEl);
      if (!m || (m.rendered && !force)) return undefined;
      return renderPage(pageEl);
    });
    renderChain = p;
    return p;
  }

  const onZoneChange = (entries) => {
    for (const e of entries) {
      const meta = pageMeta.get(e.target);
      if (!meta) continue;
      meta.inZone = e.isIntersecting;
      if (e.isIntersecting) {
        if (!meta.rendered) queueRender(e.target);
      } else if (meta.rendered) {
        meta.rendered = false;
        releaseCanvas(e.target);
      }
    }
  };
  const leftIO = new IntersectionObserver(onZoneChange, {
    root: originalCol, rootMargin: `${READER_LAZY_MARGIN} 0px`,
  });
  const rightIO = new IntersectionObserver(onZoneChange, {
    root: translatedCol, rootMargin: `${READER_LAZY_MARGIN} 0px`,
  });

  // 這一輪作廢（世代失配 / 換檔）：handle 不會 return，沒有人能幫忙 destroy，自己把開過的資源收掉
  async function abandonRound() {
    destroyed = true;
    leftIO.disconnect();
    rightIO.disconnect();
    for (const [pageEl, meta] of pageMeta) {
      meta.rendered = false;
      releaseCanvas(pageEl);
    }
    pageMeta.clear();
    if (translatedPdfDoc) {
      const d = translatedPdfDoc;
      translatedPdfDoc = null;
      try { await d.destroy(); } catch (_) { /* ignore */ }
    }
    translatedBytes = null;
    return null;
  }

  const pageCount = Math.min(doc.pages.length, originalPdfDoc.numPages, translatedPdfDoc.numPages);
  for (let i = 0; i < pageCount; i++) {
    // G3：世代失配 = 第二輪 renderReader 已清欄開跑——本輪自我終止，不再 append
    // 舊頁進新欄（交錯混排）也不對可能已 close 的 pdfDoc 空燒。自己開的
    // translatedPdfDoc 順手收掉（handle 不會 return，沒人幫收）
    if (_myRenderGen !== _renderReaderGen) return abandonRound();
    const leftPage = document.createElement('div');
    leftPage.className = 'reader-page reader-page-original';
    leftPage.dataset.pageIndex = String(i);
    const leftCanvas = document.createElement('canvas');
    leftCanvas.width = 0;   // 未 render 前不佔 bitmap(canvas 預設 300×150)
    leftCanvas.height = 0;
    leftPage.appendChild(leftCanvas);
    originalCol.appendChild(leftPage);

    const rightPage = document.createElement('div');
    rightPage.className = 'reader-page reader-page-translated';
    rightPage.dataset.pageIndex = String(i);
    const rightCanvas = document.createElement('canvas');
    rightCanvas.width = 0;
    rightCanvas.height = 0;
    rightPage.appendChild(rightCanvas);
    translatedCol.appendChild(rightPage);

    try {
      // 尺寸先就位(getViewport 不 rasterize,便宜)
      const lp = await orCancel(originalPdfDoc.getPage(i + 1));
      if (lp === CANCELLED) return abandonRound();
      const rp = await orCancel(translatedPdfDoc.getPage(i + 1));
      if (rp === CANCELLED) return abandonRound();
      const leftViewport = lp.getViewport({ scale: READER_RENDER_SCALE });
      const rightViewport = rp.getViewport({ scale: READER_RENDER_SCALE });
      leftPage.dataset.baseWidth = String(leftViewport.width);
      leftPage.dataset.baseHeight = String(leftViewport.height);
      rightPage.dataset.baseWidth = String(rightViewport.width);
      rightPage.dataset.baseHeight = String(rightViewport.height);
      if (i === 0 && autoFit) {
        const fit = computeAutoFitZoom({
          viewportWidth: window.innerWidth,
          viewportHeight: window.innerHeight,
          columnContentWidth: Math.min(columnContentWidth(originalCol), columnContentWidth(translatedCol)),
          pageBaseWidth: Math.max(leftViewport.width, rightViewport.width),
          fitLandscape,
        });
        if (fit !== null) {
          currentZoom = fit;
          if (typeof onZoomChange === 'function') onZoomChange(fit);
        }
      }
      applyZoomToPage(leftPage, currentZoom);
      applyZoomToPage(rightPage, currentZoom);
      pageMeta.set(leftPage, { idx: i, side: 'left', rendered: false, inZone: false });
      pageMeta.set(rightPage, { idx: i, side: 'right', rendered: false, inZone: false });
      leftIO.observe(leftPage);
      rightIO.observe(rightPage);
    } catch (err) {
      console.error('[Shinkansen] reader page setup failed', i, err);
      const _t = (k, p) => window.__SK?.i18n?.t?.(k, p) ?? k;
      leftPage.innerHTML = `<div class="reader-empty">${_t('doc.reader.empty.renderFail', { n: i + 1 })}</div>`;
    }
  }

  // dev / 批次驗收工具 hook(比照 window.__skLayoutDoc):harness 要對全書 canvas
  // toDataURL 截圖,lazy render 下離區頁沒 bitmap → 工具先 await 此 hook 全量
  // render。production 無人呼叫,不影響 lazy 行為
  async function renderAllPages() {
    for (const [pageEl, meta] of pageMeta) {
      if (destroyed || _myRenderGen !== _renderReaderGen) return;
      if (!meta.rendered) await enqueueRender(pageEl, false);
    }
  }
  window.__skReaderRenderAll = renderAllPages;

  // ---- 3. scroll sync ----
  let sync = setupScrollSync(originalCol, translatedCol);
  sync.setEnabled(syncEnabled);
  emitFailedCount();

  function emitFailedCount() {
    let n = 0;
    for (const p of doc.pages) {
      for (const b of p.blocks) {
        if (TRANSLATABLE_TYPES.has(b.type) && b.translationStatus === 'failed') n++;
      }
    }
    onFailedCountChange(n);
  }

  // 重 render 右欄(retry 後譯文 PDF 重新生成)。review G5:pageIndexes(Set)
  // 指定只重繪含變動 block 的頁——原本 retry 成功後不管改幾段、全書重繪。
  // 在區內的頁立即重繪;離區頁只標記未 render + 釋放,回可視區時 IO lazy 重繪
  async function rerenderRightColumn(pageIndexes = null) {
    if (destroyed || !translatedPdfDoc) return;
    const rightPages = translatedCol.querySelectorAll('.reader-page-translated');
    const n = Math.min(rightPages.length, translatedPdfDoc.numPages);
    for (let i = 0; i < n; i++) {
      if (pageIndexes && !pageIndexes.has(i)) continue;
      const pageEl = rightPages[i];
      const meta = pageMeta.get(pageEl);
      if (!meta) continue;
      if (meta.inZone) {
        await enqueueRender(pageEl, true);
      } else if (meta.rendered) {
        meta.rendered = false;
        releaseCanvas(pageEl);
      }
    }
  }

  return {
    setSyncEnabled(enabled) {
      syncEnabled = !!enabled;
      sync.setEnabled(syncEnabled);
    },
    setZoom(zoom) {
      const z = Math.max(READER_ZOOM_MIN, Math.min(READER_ZOOM_MAX, zoom));
      currentZoom = z;
      for (const el of originalCol.querySelectorAll('.reader-page-original')) {
        applyZoomToPage(el, z);
      }
      for (const el of translatedCol.querySelectorAll('.reader-page-translated')) {
        applyZoomToPage(el, z);
      }
      // page 尺寸變 → sync 內部 offsetTop 失效,重建
      sync.destroy();
      sync = setupScrollSync(originalCol, translatedCol);
      sync.setEnabled(syncEnabled);
      // 已畫好的頁面解析度不合新縮放的 → 重畫（放大後補足清晰度 / 大幅縮小後釋放記憶體）。
      // 還沒畫的頁面進可視區時自然會用新縮放畫
      const needed = renderFactorForZoom(z);
      for (const [pageEl, m] of pageMeta) {
        if (m.rendered && needsRerenderForFactor(m.factor, needed)) enqueueRender(pageEl, true);
      }
      return z;
    },
    getZoom() { return currentZoom; },
    getTranslatedPdfBytes() { return translatedBytes; },
    getTranslatedPdfFilename() { return translatedFilename; },
    async retryAllFailed() {
      // 失敗段落重試與主翻譯走同一條 translateDocument（blockFilter 只挑失敗段）：分批、輸出語言
      // 驗證、佔位符修復、用量紀錄都是同一份實作。原本這裡另有一套「一段一個請求」的送翻：
      // 一整批 50 段失敗時按一次重試就送 50 個請求，兩套邏輯也各修各的
      const failed = new Map(); // block → 所在頁索引
      for (let pi = 0; pi < doc.pages.length; pi++) {
        for (const b of doc.pages[pi].blocks) {
          if (TRANSLATABLE_TYPES.has(b.type) && b.translationStatus === 'failed') failed.set(b, pi);
        }
      }
      if (failed.size === 0) return { total: 0, success: 0 };
      // 已換檔（destroy）時中止，不再繼續燒 API
      retryAbort = new AbortController();
      let retrySummary = null; // 這輪重試的用量（併回翻譯紀錄用，translate.js mergeRetryIntoSummary）
      try {
        retrySummary = await translateDocument(doc, {
          modelOverride, engine, glossary, extraPrompt, batchSize,
          signal: retryAbort.signal,
          blockFilter: (b) => failed.has(b),
        });
      } catch (err) {
        // 整輪失敗（例：引擎不支援文件翻譯）：被重設成待翻的段落標回失敗，重試入口才不會消失
        const msg = (err && err.message) || String(err);
        for (const b of failed.keys()) {
          if (b.translationStatus !== 'done') { b.translationStatus = 'failed'; b.translationError = msg; }
        }
      } finally {
        retryAbort = null;
      }
      let success = 0;
      const successPages = new Set();  // review G5:只重繪含重翻成功 block 的頁
      for (const [block, pageIdx] of failed) {
        if (block.translationStatus === 'done') { success++; successPages.add(pageIdx); }
      }
      if (destroyed) return { total: failed.size, success, summary: retrySummary };
      // 至少有 1 個重翻成功 → 重建譯文 PDF + 只重繪變動頁
      if (success > 0 && !destroyed) {
        await regenerateTranslatedPdf();
        if (!destroyed) await rerenderRightColumn(successPages);
      }
      if (!destroyed) emitFailedCount();
      return { total: failed.size, success, summary: retrySummary };
    },
    renderAllPages,  // 批次驗收 / debug 工具用,production 不呼叫(review G5)
    destroy() {
      destroyed = true;
      if (retryAbort) retryAbort.abort();
      sync.destroy();
      leftIO.disconnect();
      rightIO.disconnect();
      // 已 render 的 canvas bitmap 一併釋放（每頁約 18MB）：換檔 / 重開 reader 時
      // 舊欄的 page div 雖然會被 innerHTML = '' 清掉，bitmap 仍等 GC；主動歸零
      //（code review 2026-09-11 §3.8-6）
      for (const [pageEl, meta] of pageMeta) {
        meta.rendered = false;
        releaseCanvas(pageEl);
      }
      pageMeta.clear();
      if (window.__skReaderRenderAll === renderAllPages) delete window.__skReaderRenderAll;
      if (translatedPdfDoc) {
        translatedPdfDoc.destroy().catch(() => {});
        translatedPdfDoc = null;
      }
      translatedBytes = null;
    },
  };
}

// 對 reader-page 套用 zoom
function applyZoomToPage(pageEl, zoom) {
  const baseW = parseFloat(pageEl.dataset.baseWidth) || 0;
  const baseH = parseFloat(pageEl.dataset.baseHeight) || 0;
  if (baseW === 0 || baseH === 0) return;
  pageEl.style.width = `${baseW * zoom}px`;
  pageEl.style.height = `${baseH * zoom}px`;
}

// ---------- 雙向 scroll sync(page-level + 頁內相對 y 比例)----------
//
// 兩欄 page 高度套同 zoom + baseW/H,「左 page X 內相對 y 比例 = 右 page X
// 內相對 y 比例」。viewport 中心 y → (pageIdx, ratioInPage) → 對另一欄套用
function setupScrollSync(leftCol, rightCol) {
  let enabled = true;
  let source = null;
  let resetTimer = null;
  let leftRaf = null;
  let rightRaf = null;

  function findColumnPageAndRatio(col, pageSelector) {
    const center = col.scrollTop + col.clientHeight / 2;
    const pages = col.querySelectorAll(pageSelector);
    if (pages.length === 0) return null;
    for (let i = 0; i < pages.length; i++) {
      const p = pages[i];
      const top = p.offsetTop;
      const bottom = top + p.clientHeight;
      if (center >= top && center <= bottom) {
        const ratio = p.clientHeight > 0 ? (center - top) / p.clientHeight : 0;
        return { pageIdx: i, ratio };
      }
    }
    const firstTop = pages[0].offsetTop;
    const lastBottom = pages[pages.length - 1].offsetTop + pages[pages.length - 1].clientHeight;
    if (center < firstTop) return { pageIdx: 0, ratio: 0 };
    if (center > lastBottom) return { pageIdx: pages.length - 1, ratio: 1 };
    return null;
  }

  function applyToColumn(col, pageSelector, info) {
    const pages = col.querySelectorAll(pageSelector);
    const target = pages[info.pageIdx];
    if (!target) return;
    const targetCenter = target.offsetTop + target.clientHeight * info.ratio;
    const targetScrollTop = targetCenter - col.clientHeight / 2;
    col.scrollTo({ top: targetScrollTop, behavior: 'auto' });
  }

  function resetSourceAfter() {
    clearTimeout(resetTimer);
    resetTimer = setTimeout(() => { source = null; }, SCROLL_SYNC_RESET_MS);
  }

  function onLeftScroll() {
    if (!enabled) return;
    if (source && source !== 'left') return;
    if (leftRaf) return;
    leftRaf = requestAnimationFrame(() => {
      leftRaf = null;
      const info = findColumnPageAndRatio(leftCol, '.reader-page-original');
      if (!info) return;
      source = 'left';
      applyToColumn(rightCol, '.reader-page-translated', info);
      resetSourceAfter();
    });
  }

  function onRightScroll() {
    if (!enabled) return;
    if (source && source !== 'right') return;
    if (rightRaf) return;
    rightRaf = requestAnimationFrame(() => {
      rightRaf = null;
      const info = findColumnPageAndRatio(rightCol, '.reader-page-translated');
      if (!info) return;
      source = 'right';
      applyToColumn(leftCol, '.reader-page-original', info);
      resetSourceAfter();
    });
  }

  leftCol.addEventListener('scroll', onLeftScroll, { passive: true });
  rightCol.addEventListener('scroll', onRightScroll, { passive: true });

  return {
    setEnabled(v) { enabled = !!v; },
    destroy() {
      leftCol.removeEventListener('scroll', onLeftScroll);
      rightCol.removeEventListener('scroll', onRightScroll);
      clearTimeout(resetTimer);
      if (leftRaf) cancelAnimationFrame(leftRaf);
      if (rightRaf) cancelAnimationFrame(rightRaf);
    },
  };
}

/**
 * 把所有翻譯後的 block plainText / translation 整理成純文字輸出(複製譯文用)。
 */
export function buildPlainTextDump(doc) {
  if (!doc) return '';
  const lines = [];
  for (let i = 0; i < doc.pages.length; i++) {
    const page = doc.pages[i];
    const _t = (k, p) => window.__SK?.i18n?.t?.(k, p) ?? k;
    lines.push(_t('doc.reader.dump.pageHeader', { n: i + 1 }));
    for (const block of page.blocks) {
      const t = block.translation || block.plainText;
      if (!t) continue;
      lines.push(t);
      lines.push('');
    }
  }
  return lines.join('\n');
}
