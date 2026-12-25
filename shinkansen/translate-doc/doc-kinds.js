// doc-kinds.js — 文件翻譯頁收的檔案種類：單一事實表
//
// 「這頁收哪些檔、副檔名與 MIME 是什麼、屬於哪個 kind、是不是書籍式管線、譯文檔用什麼
// MIME 下載、畫面上怎麼稱呼」原本散在 index.js / translate.js / 各引擎的清單與 regex 裡，
// 新增一種檔案要改六七處，漏一處就出小 bug（Word 檔用量記成 pdf://x.docx、字幕工作階段
// 匯出成 movie.srt-session.json 都是這樣來的）。現在全部由下面這張表導出，新增檔案類型
// 只改這一張表（加上該類型自己的解析 / 寫回引擎）。
//
// 兩個層級：
//   format —— 檔案格式（一列一種，id 即格式代號）
//   kind   —— doc.kind，決定走哪條管線；多個 format 可共用一個 kind（字幕的 srt / vtt / ass）
//
// 欄位：
//   exts     副檔名（不含點、小寫）。第一個是「檔名沒有副檔名時補上的預設副檔名」
//   mimes    瀏覽器可能給的 MIME（File.type）；副檔名比不到才看
//   book     true = 書籍式管線（章節清單 / 全書術語表 / 工作階段 / 一致性掃描）；PDF 為 false
//   label    章節頁「格式」列顯示的名稱（品牌 / 技術代號，不進 i18n）
//   dual     true = 譯文檔下載可選「雙語對照」版
//   outMime  譯文檔下載用的 MIME（只列走純文字下載路徑的格式；PDF / EPUB / DOCX 由各自的
//            寫回引擎決定）
export const DOC_FORMATS = Object.freeze([
  { id: 'pdf', kind: 'pdf', exts: ['pdf'], mimes: ['application/pdf'], book: false, label: 'PDF' },
  { id: 'epub', kind: 'epub', exts: ['epub'], mimes: ['application/epub+zip'], book: true, dual: true, label: 'EPUB' },
  {
    id: 'docx', kind: 'docx', exts: ['docx'],
    mimes: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
    book: true, dual: true, label: 'Word (DOCX)',
  },
  { id: 'srt', kind: 'subtitle', exts: ['srt'], mimes: ['application/x-subrip'], book: true, dual: true, label: 'SRT', outMime: 'text/plain' },
  { id: 'vtt', kind: 'subtitle', exts: ['vtt'], mimes: ['text/vtt'], book: true, dual: true, label: 'WebVTT', outMime: 'text/vtt' },
  { id: 'ass', kind: 'subtitle', exts: ['ass', 'ssa'], mimes: [], book: true, dual: true, label: 'ASS', outMime: 'text/plain' },
  { id: 'txt', kind: 'txt', exts: ['txt'], mimes: ['text/plain'], book: true, label: 'TXT', outMime: 'text/plain' },
  { id: 'md', kind: 'md', exts: ['md', 'markdown'], mimes: ['text/markdown'], book: true, label: 'Markdown', outMime: 'text/markdown' },
  { id: 'html', kind: 'html', exts: ['html', 'htm'], mimes: ['text/html'], book: true, label: 'HTML', outMime: 'text/html' },
].map((f) => Object.freeze(f)));

const FORMAT_BY_ID = new Map(DOC_FORMATS.map((f) => [f.id, f]));

/** 取單一格式的表列；找不到回 null */
export function docFormat(id) {
  return FORMAT_BY_ID.get(id) || null;
}

function pickFormats(ids) {
  if (!ids) return DOC_FORMATS;
  return ids.map((id) => FORMAT_BY_ID.get(id)).filter(Boolean);
}

/**
 * 比對檔名結尾副檔名的 regex（不分大小寫，group 1 = 副檔名本體）。
 * @param {string[]} [ids] 只取這幾種格式；省略 = 本頁收的所有格式
 */
export function docExtRegex(ids) {
  const exts = pickFormats(ids).flatMap((f) => f.exts);
  return new RegExp(`\\.(${exts.join('|')})$`, 'i');
}

/**
 * 從 File 判斷格式：先比副檔名（依 ids 順序），都比不到才比 MIME（依 ids 順序）。
 * 「副檔名優先於 MIME」是必要的——瀏覽器常給 .srt / .md 掛 text/plain。
 * @param {{ name?: string, type?: string }} file
 * @param {string[]} [ids] 候選格式；省略 = 全部
 * @returns {string|null} 格式 id
 */
export function detectDocFormat(file, ids) {
  const formats = pickFormats(ids);
  const name = (file && file.name) || '';
  for (const f of formats) {
    if (docExtRegex([f.id]).test(name)) return f.id;
  }
  const type = (file && file.type) || '';
  if (!type) return null;
  for (const f of formats) {
    if (f.mimes.includes(type)) return f.id;
  }
  return null;
}

/** 書籍式管線的 kind 集合（PDF 不在內） */
export const BOOK_DOC_KINDS = new Set(DOC_FORMATS.filter((f) => f.book).map((f) => f.kind));

/** 譯文檔可選雙語對照版的 kind 集合 */
export const DUAL_OUTPUT_KINDS = new Set(DOC_FORMATS.filter((f) => f.dual).map((f) => f.kind));

/** 本頁收的所有副檔名（匯出檔命名時去掉來源副檔名用） */
export const DOC_FILE_EXT_RE = docExtRegex();

/** 檔案選擇器的 accept 字串：每種格式的 MIME + 副檔名 */
export const DOC_FILE_ACCEPT = DOC_FORMATS
  .flatMap((f) => [...f.mimes, ...f.exts.map((e) => `.${e}`)])
  .join(',');

/** 用量紀錄的網址 scheme：書籍式文件以 kind 當 scheme，PDF（kind 缺省）與未知種類維持 pdf */
export function usageUrlScheme(kind) {
  return BOOK_DOC_KINDS.has(kind) ? kind : 'pdf';
}

/** 章節頁「格式」列的顯示名稱；不認得回 null */
export function docFormatLabel(id) {
  return FORMAT_BY_ID.get(id)?.label || null;
}

/** 譯文檔（純文字下載路徑）的 MIME；不認得的格式一律純文字 */
export function docOutputMime(id) {
  return FORMAT_BY_ID.get(id)?.outMime || 'text/plain';
}

/** 檔名沒有副檔名時補上的預設副檔名（含點）；不認得回 fallback */
export function docDefaultExt(id, fallback = '') {
  const f = FORMAT_BY_ID.get(id);
  return f ? `.${f.exts[0]}` : fallback;
}
