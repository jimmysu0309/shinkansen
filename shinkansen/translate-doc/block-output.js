// block-output.js — block 譯文輸出的優先鏈單一資料源（2026-09-12 code review 批次 6 §5.1）
//
// 一個已翻譯 block 有三種可能的譯文形態，輸出時固定優先序：
//   1. editedHtml      使用者在預覽頁手動編輯過（含掃描替換 / 空格自動校正的存回），最終版
//   2. translationRaw  機器譯文含 ⟦N⟧ 佔位符，經 SK.deserializeWithPlaceholders 還原 inline 結構
//   3. translation     純文字 fallback（已去除標記）
// override 來自 computeAnnotationDedupe（「對照只出現一次」後處理版本）：缺的欄位 fallback 回
// block 本體；三層都要吃 override——反序列化失敗走 fallback 時不可漏掉後處理。
//
// 原本四個消費端各抄一份鏈：epub-writer resolveBlockContent（xhtmlDoc 寫回）、docx-engine
// fragmentForBlock（OOXML run）、doc-file-engine blockOutputText（txt / md / 字幕純文字）、
// index.js renderBlockContent（預覽 / 掃描編輯 DOM），且 editedHtml → 純文字有兩個實作
//（epub-session-db editedHtmlToText 對 <br> 不換行 vs doc-file-engine editedHtmlToPlain <br> → \n）
// 已 drift。本檔收斂成：
//   pickBlockOutput        鏈的選擇（回 { source, value }），純函式、無 DOM
//   editedHtmlToPlain      editedHtml → 純文字（<br> → \n），唯一實作
//   sanitizeEditedHtml     editedHtml → 頁面 DocumentFragment（元素白名單 + 剝 on* 屬性）；
//   sanitizeEditedHtmlString 同一份規則的字串版（工作階段還原 / 匯入入庫前）
//   resolveBlockFragment   鏈 + DOM 化（edited → raw 反序列化 → 純文字），消費端只決定怎麼掛
// 不 import 任何模組；瀏覽器環境用 document，node 測試環境 editedHtmlToPlain 走 regex fallback。

/**
 * 依優先鏈挑出要輸出的譯文形態。
 * @param {object} b block
 * @param {object|null} override computeAnnotationDedupe 的 override（可 null）
 * @param {object} [opts]
 * @param {boolean} [opts.rawNeedsSlots=false] raw 分支要求 Array.isArray(b.slots)（DOM 反序列化路徑）
 * @returns {{ source: 'edited'|'raw'|'plain', value: string } | null}
 */
export function pickBlockOutput(b, override, { rawNeedsSlots = false } = {}) {
  if (!b) return null;
  const edited = override?.editedHtml ?? b.editedHtml;
  if (typeof edited === 'string' && edited.length > 0) return { source: 'edited', value: edited };
  const raw = override?.translationRaw ?? b.translationRaw;
  if (typeof raw === 'string' && raw.length > 0 && (!rawNeedsSlots || Array.isArray(b.slots))) {
    return { source: 'raw', value: raw };
  }
  const plain = override?.translation ?? b.translation;
  if (typeof plain === 'string' && plain.length > 0) return { source: 'plain', value: plain };
  return null;
}

/**
 * editedHtml → 純文字。<br> 與 block 元素邊界視為換行（字幕 block 多行譯文以 <br> 渲染，
 * textContent 會把行併掉）。真實頁面走 DOM（entity 正確解碼），node 測試環境 fallback regex。
 */
export function editedHtmlToPlain(html) {
  try {
    if (typeof document !== 'undefined' && document.createElement) {
      const div = document.createElement('div');
      div.innerHTML = String(html).replace(/<br\s*\/?>/gi, '\n');
      return div.textContent;
    }
  } catch (_) { /* fall through */ }
  return String(html)
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'");
}

// ─── editedHtml 消毒（單一實作，2026-12-24 code review F-5）──────────────────
// 兩個入口共用同一份規則：sanitizeEditedHtml（輸出 / 預覽渲染前 → DocumentFragment）與
// sanitizeEditedHtmlString（工作階段還原 / 匯入入庫前 → 字串）。原本兩處各抄一份「剝 script /
// style / template 與 on* 屬性」的黑名單，<meta http-equiv="refresh">、<base>、<link>、<iframe>
// 這類不在名單上的元素會留下來（前提是匯入別人給的工作階段 JSON）。
// 現在元素走白名單：
//   - HTML 元素：只留 EDITED_HTML_ALLOWED_TAGS（行內語意 / 排版殼、圖片與媒體、ruby、表格 / 清單 /
//     區塊殼、表單控制項）——涵蓋譯文佔位符能帶回來的所有原文行內結構
//   - SVG 元素：只留 EDITED_SVG_ALLOWED_TAGS（繪圖用元素；不含 script / 動畫）
//   - MathML 元素：整個命名空間放行（沒有可執行的元素）
//   - 不在名單上的元素「拆殼留內容」（文字不會不見）；EDITED_HTML_DROP_TAGS 連內容一起移除
//    （內容不是給人看的文字：script / style / template / iframe / object / embed / noscript / title 等）
// 屬性：移除 on* 事件屬性，以及網址屬性裡的 javascript: / vbscript:。其餘屬性（class / style /
// id / data-* / epub:type…）原樣保留——原書合法標記也會帶，分不出來源
const HTML_NS = 'http://www.w3.org/1999/xhtml';
const SVG_NS = 'http://www.w3.org/2000/svg';
const MATHML_NS = 'http://www.w3.org/1998/Math/MathML';

export const EDITED_HTML_ALLOWED_TAGS = new Set([
  // 行內語意 / 排版
  'a', 'abbr', 'acronym', 'b', 'bdi', 'bdo', 'big', 'br', 'cite', 'code', 'data', 'del', 'dfn', 'em',
  'font', 'i', 'ins', 'kbd', 'mark', 'nobr', 'q', 's', 'samp', 'small', 'span', 'strike', 'strong',
  'sub', 'sup', 'time', 'tt', 'u', 'var', 'wbr',
  // ruby
  'ruby', 'rb', 'rt', 'rp', 'rtc',
  // 圖片 / 媒體
  'img', 'picture', 'source', 'audio', 'video', 'track', 'map', 'area',
  // 區塊殼（段落型 block 內偶爾會有）
  'p', 'div', 'blockquote', 'pre', 'hr', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'center',
  'ul', 'ol', 'li', 'dl', 'dt', 'dd', 'figure', 'figcaption', 'address',
  'section', 'article', 'aside', 'header', 'footer', 'nav', 'main', 'details', 'summary',
  'table', 'thead', 'tbody', 'tfoot', 'tr', 'td', 'th', 'caption', 'colgroup', 'col',
  // 表單控制項（段落內的勾選框等，原樣保留的載體）
  'input', 'select', 'option', 'optgroup', 'textarea', 'button', 'label',
]);
// 連內容一起移除：內容不是可見文字，拆殼會把程式碼 / 樣式表文字倒進譯文
export const EDITED_HTML_DROP_TAGS = new Set([
  'script', 'style', 'template', 'iframe', 'object', 'embed', 'noscript', 'noembed', 'noframes', 'title',
]);
// SVG 命名空間（tag 名稱分大小寫）；fe* 濾鏡基元另以 /^fe[A-Z]/ 放行
export const EDITED_SVG_ALLOWED_TAGS = new Set([
  'svg', 'g', 'defs', 'symbol', 'use', 'image', 'switch', 'a',
  'path', 'rect', 'circle', 'ellipse', 'line', 'polyline', 'polygon',
  'text', 'tspan', 'textPath', 'title', 'desc', 'metadata',
  'clipPath', 'mask', 'pattern', 'marker', 'linearGradient', 'radialGradient', 'stop', 'filter',
  'foreignObject',
]);
const EDITED_SVG_DROP_TAGS = new Set(['script', 'style']);
const URL_ATTRS = new Set(['href', 'src', 'xlink:href', 'action', 'formaction', 'poster', 'data']);
// 網址開頭的控制字元 / 空白會被瀏覽器忽略，比對前先去掉
const SCRIPT_URL_RE = /^(?:javascript|vbscript):/i;
const isScriptUrl = (v) => SCRIPT_URL_RE.test(String(v).replace(/[\u0000-\u0020]+/g, ''));

// 回 'keep'（保留）/ 'drop'（連內容移除）/ 'unwrap'（拆殼留內容）
function editedElementVerdict(el) {
  const ns = el.namespaceURI;
  if (ns === MATHML_NS) return 'keep';
  if (ns === SVG_NS) {
    const name = el.localName;
    if (EDITED_SVG_DROP_TAGS.has(name)) return 'drop';
    return (EDITED_SVG_ALLOWED_TAGS.has(name) || /^fe[A-Z]/.test(name)) ? 'keep' : 'unwrap';
  }
  if (ns !== HTML_NS) return 'unwrap';
  const name = el.localName.toLowerCase();
  if (EDITED_HTML_DROP_TAGS.has(name)) return 'drop';
  return EDITED_HTML_ALLOWED_TAGS.has(name) ? 'keep' : 'unwrap';
}

// 就地消毒 container 的子樹（container 本身不檢查）
function sanitizeEditedSubtree(container) {
  // 先收再改：邊走邊拆殼會讓走訪順序亂掉
  const all = [...container.querySelectorAll('*')];
  for (const el of all) {
    if (!container.contains(el)) continue; // 祖先已被整顆移除
    const verdict = editedElementVerdict(el);
    if (verdict === 'drop') { el.remove(); continue; }
    if (verdict === 'unwrap') {
      // 子節點已在 all 裡，之後照樣會被檢查
      el.replaceWith(...el.childNodes);
      continue;
    }
    for (const attr of [...el.attributes]) {
      if (/^on/i.test(attr.name)) el.removeAttribute(attr.name);
      else if (URL_ATTRS.has(attr.name.toLowerCase()) && isScriptUrl(attr.value)) el.removeAttribute(attr.name);
    }
  }
}

/**
 * 使用者在預覽頁 contenteditable 編輯過的 HTML → 消毒後 parse 成頁面 DocumentFragment。
 */
export function sanitizeEditedHtml(html) {
  const container = document.createElement('div');
  container.innerHTML = html;
  sanitizeEditedSubtree(container);
  const frag = document.createDocumentFragment();
  while (container.firstChild) frag.appendChild(container.firstChild);
  return frag;
}

/**
 * editedHtml 字串 → 消毒後的字串（工作階段還原 / 匯入入庫前用）。非字串或空字串原樣回傳。
 * 真實頁面走 DOM（與 sanitizeEditedHtml 同一份規則）；node 測試環境沒有 document 時走 regex
 * 近似（同一組名單，只處理 HTML 元素）。
 */
export function sanitizeEditedHtmlString(html) {
  if (typeof html !== 'string' || !html) return html;
  try {
    if (typeof document !== 'undefined' && document.createElement) {
      const div = document.createElement('div');
      div.innerHTML = html;
      sanitizeEditedSubtree(div);
      return div.innerHTML;
    }
  } catch (_) { /* fall through */ }
  const dropAlt = [...EDITED_HTML_DROP_TAGS].join('|');
  return html
    .replace(new RegExp(`<(${dropAlt})\\b[\\s\\S]*?<\\/\\1\\s*>`, 'gi'), '')
    .replace(/<\/?([a-zA-Z][^\s/>]*)[^>]*>/g, (m, name) => (EDITED_HTML_ALLOWED_TAGS.has(name.toLowerCase()) ? m : ''))
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
}

/**
 * 鏈 + DOM 化：edited → 消毒 fragment；raw → SK.deserializeWithPlaceholders（cloneReuse：frag 不注回
 * 序列化來源，slot 一律 clone 殼重建；接受條件 ok 或「無 slot 但有節點」）；plain → renderPlain
 *（預設純 text node）。raw 反序列化 throw 或不被接受時退到 plain，並把載體型 slot 補在尾端。
 * 回傳的節點屬於頁面 document；寫回 xhtmlDoc 的消費端自行 importNode。
 *
 * @param {object} SK content-serialize 命名空間（deserializeWithPlaceholders）
 * @param {object} b block
 * @param {object|null} override
 * @param {object} [opts]
 * @param {(plain:string) => DocumentFragment} [opts.renderPlain] 純文字分支的自訂渲染（字幕 \n → <br> 等）
 * @returns {{ frag: DocumentFragment, source: 'edited'|'raw'|'plain' } | null}
 */
export function resolveBlockFragment(SK, b, override, { renderPlain } = {}) {
  const edited = override?.editedHtml ?? b?.editedHtml;
  if (typeof edited === 'string' && edited.length > 0) {
    return { frag: sanitizeEditedHtml(edited), source: 'edited' };
  }
  const raw = override?.translationRaw ?? b?.translationRaw;
  if (typeof raw === 'string' && raw.length > 0 && Array.isArray(b?.slots)
      && typeof SK?.deserializeWithPlaceholders === 'function') {
    try {
      const { frag, ok } = SK.deserializeWithPlaceholders(raw, b.slots, { cloneReuse: true });
      if (ok || (b.slots.length === 0 && frag.childNodes.length > 0)) return { frag, source: 'raw' };
    } catch (_) { /* fall through to plain */ }
  }
  const plain = override?.translation ?? b?.translation;
  if (typeof plain === 'string' && plain.length > 0) {
    let frag;
    if (typeof renderPlain === 'function') frag = renderPlain(plain);
    else {
      frag = document.createDocumentFragment();
      frag.appendChild(document.createTextNode(plain));
    }
    // 走到純文字 = 佔位符沒有一個對得上（或根本沒有 raw）：段內的載體型 slot（DOCX 註腳參照 / 圖 /
    // 分頁符、EPUB 行內圖 / id 錨點）不補回就會從輸出檔消失。位置已隨佔位符遺失，補在譯文尾端；
    // 純格式殼不補（文字仍在譯文裡）。與網頁端注入同一支（content-serialize.js）
    if (Array.isArray(b?.slots) && b.slots.length > 0 && typeof SK?.appendUnusedCarrierSlots === 'function') {
      SK.appendUnusedCarrierSlots(frag, b.slots, null, true);
    }
    return { frag, source: 'plain' };
  }
  return null;
}

// ─── 「譯名＋括號原文」對照的比對（單一實作，2026-12-24 code review E-D1）───────
// 兩個消費端：doc-file-engine stripGlossaryAnnotations（模型自加對照的清理，寬鬆：全半形
// 括號、括號前可有一個空白、括號內容前後可有空白）與 epub-writer computeAnnotationDedupe
//（「對照只出現一次」，嚴格：術語表欄位字面）。原本各寫各的——前者容忍譯名與括號之間的
// 佔位符、後者用純字串 indexOf，譯名被行內標記包住（「⟦0⟧伊拉克⟦/0⟧（Iraq）」）時後者只改到
// 去標記的純文字、改不到含佔位符的 raw，下載成品留下重複對照。
// 佔位符容忍點（兩端共用）：譯名與括號之間、括號內容的前後。只認配對型 ⟦N⟧ / ⟦/N⟧——
// 原子型 ⟦*N⟧ 是圖片 / 換行等實體內容，夾在中間就不是同一組對照
export const INLINE_TOKEN_SRC = '(?:\\u27E6\\/?\\d+\\u27E7)';
export const escapeRegExp = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * @param {string} lead  括號前的字串（譯名）
 * @param {string} inner 括號內的字串（原文）
 * @param {{ flags?: string, loose?: boolean }} [opts]
 * @returns {RegExp} capture：1 = lead、2 = lead 與括號之間的佔位符、3 / 4 = 括號內容前 / 後的佔位符
 */
export function buildAnnotationRegex(lead, inner, { flags = 'g', loose = false } = {}) {
  const T = `(${INLINE_TOKEN_SRC}*)`;
  const open = loose ? '[ \\u3000]?[（(]' : '（';
  const close = loose ? '[）)]' : '）';
  const pad = loose ? '\\s*' : '';
  return new RegExp(`(${escapeRegExp(lead)})${T}${open}${T}${pad}${escapeRegExp(inner)}${pad}${T}${close}`, flags);
}
