// epub-session-db.js — EPUB 翻譯工作階段存檔（v2.0.11）
//
// 需求（2026-07-10 Jimmy）：翻譯到一半離開頁面，下次載入同一檔案可以繼續翻，
// 且**不受「清除翻譯快取」影響**——工作進度（譯文 / 手動編輯 / 術語表 / 本書
// 禁用詞）是使用者的工作成果，跟機器翻譯快取（tc_ / gloss_，可隨時重建）是
// 不同性質的資料。
//
// 存放位置：translate-doc 頁自己的 IndexedDB（chrome-extension:// origin）。
// 不放 chrome.storage.local——整本書譯文可達數 MB（storage.local 有 10MB 總額
// 上限且被翻譯快取共用），且 clearDocTranslationCache 掃的是 storage.local。
//
// key = 書指紋（全書 plainText 的 sha1，同 bookgloss_ 的指紋）。
// value shape：
//   { title, updatedAt,              // updatedAt = 最後存檔時間
//     lastOpenedAt,                  // 最後開啟時間（2026-12-24；載入與存檔都會更新）——
//                                    // 超過 SESSION_MAX_IDLE_MS 沒開啟的工作階段自動刪除
//     glossary: [...] | null,        // 全書術語表（含選項 flag）
//     forbidden: [...] | null,       // 本書獨立禁用詞
//     extraPrompt: string,           // 本文件額外翻譯指令（2026-07-27）
//     blocks: { [blockId]: { raw, plain, edited, status } } }  // 只存 done block

// LLM 協定殘片修復 / 句尾句號對齊 / strip（v2.0.53 hydrate 自癒用；
// translate.js 不 import 本檔，無循環）
import { repairDocLlmArtifacts, alignTrailingPeriodWithSource, stripPlaceholderTokens } from './translate.js';
import { editedHtmlToPlain } from './block-output.js';

const DB_NAME = 'shinkansen-epub-sessions';
const STORE = 'sessions';
// v2(review G11):blocks 從 sessions 整包記錄拆出,獨立 store 以 [bookHash, blockId]
// 為 key 逐塊寫入——大書每次 debounced 存檔不再整本重寫(單次數 MB)。sessions
// store 只放 meta(title / glossary / forbidden / extraPrompt / costUSD / scanIgnored)。
// v1 舊記錄(meta 內嵌 blocks)load 時仍讀得到;第一次 v2 存檔會全量寫進 blocks
// store 並以不帶 blocks 的 meta 覆寫,即完成搬遷
const BLOCKS_STORE = 'session-blocks';
const VERSION = 2;

let _dbPromise = null;

function openDb() {
  if (_dbPromise) return _dbPromise;
  _dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE);
      if (!db.objectStoreNames.contains(BLOCKS_STORE)) db.createObjectStore(BLOCKS_STORE);
    };
    req.onsuccess = () => {
      const db = req.result;
      // 連線失效自我重建（同 lib/usage-db.js 的教訓：瀏覽器可能主動關閉閒置連線）
      db.onclose = () => { _dbPromise = null; };
      db.onversionchange = () => { db.close(); _dbPromise = null; };
      resolve(db);
    };
    req.onerror = () => { _dbPromise = null; reject(req.error); };
  });
  return _dbPromise;
}

function reqAsPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error);
  });
}

function blocksRange(bookHash) {
  // IDB key 排序:[bookHash] < [bookHash, 任何字串] < [bookHash, []](array > string),
  // 此界界定「該書全部 per-block 記錄」,不依賴 blockId 字元範圍
  return IDBKeyRange.bound([bookHash], [bookHash, []]);
}

/** @returns {Promise<object|null>} 沒有存檔回 null；任何錯誤靜默回 null（存檔是加值功能，不可擋主流程） */
export async function loadEpubSession(bookHash) {
  if (!bookHash) return null;
  try {
    const db = await openDb();
    const tx = db.transaction([STORE, BLOCKS_STORE], 'readonly');
    const bstore = tx.objectStore(BLOCKS_STORE);
    const range = blocksRange(bookHash);
    const [meta, keys, vals] = await Promise.all([
      reqAsPromise(tx.objectStore(STORE).get(bookHash)),
      reqAsPromise(bstore.getAllKeys(range)),
      reqAsPromise(bstore.getAll(range)),
    ]);
    if (!meta && keys.length === 0) return null;
    // v1 整包記錄的內嵌 blocks 為底,v2 per-block 記錄疊上(較新)
    const blocks = { ...((meta && meta.blocks) || {}) };
    for (let i = 0; i < keys.length; i++) blocks[keys[i][1]] = vals[i];
    // 開啟即更新「最後開啟時間」（只讀不改的開書也算使用中，不該被自動過期清掉）
    if (meta) await markEpubSessionOpened(bookHash);
    return { ...(meta || {}), blocks };
  } catch (err) {
    console.warn('[Shinkansen] epub session load failed', err && err.message);
    return null;
  }
}

/**
 * v2(review G11)增量存檔:meta(小)每次全寫;blocks(大)只寫呼叫端標記有變的。
 * @param meta 不含 blocks 的 session meta(帶了也會被剝掉——meta 記錄永遠不再內嵌整包)
 * @param changedBlocks { [blockId]: { raw, plain, edited } } 本次要落地的 block
 * @param removedBlockIds 已離開 done 集合、要從存檔移除的 blockId
 */
export async function saveEpubSession(bookHash, meta, { changedBlocks = {}, removedBlockIds = [] } = {}) {
  if (!bookHash || !meta) return false;
  try {
    const db = await openDb();
    const tx = db.transaction([STORE, BLOCKS_STORE], 'readwrite');
    const { blocks: _legacyEmbedded, ...metaOnly } = meta;
    // 存檔必然發生在書開著的時候：最後開啟時間一併更新（meta 是整筆覆寫，不寫會被洗掉）
    const now = Date.now();
    tx.objectStore(STORE).put({ ...metaOnly, updatedAt: now, lastOpenedAt: now }, bookHash);
    const bstore = tx.objectStore(BLOCKS_STORE);
    for (const [blockId, rec] of Object.entries(changedBlocks || {})) {
      bstore.put(rec, [bookHash, blockId]);
    }
    for (const blockId of removedBlockIds || []) {
      bstore.delete([bookHash, blockId]);
    }
    await txDone(tx);
    return true;
  } catch (err) {
    console.warn('[Shinkansen] epub session save failed', err && err.message);
    return false;
  }
}

export async function deleteEpubSession(bookHash) {
  if (!bookHash) return false;
  try {
    const db = await openDb();
    const tx = db.transaction([STORE, BLOCKS_STORE], 'readwrite');
    tx.objectStore(STORE).delete(bookHash);
    tx.objectStore(BLOCKS_STORE).delete(blocksRange(bookHash));
    await txDone(tx);
    return true;
  } catch (err) {
    console.warn('[Shinkansen] epub session delete failed', err && err.message);
    return false;
  }
}

// ─── 自動過期（2026-12-24 Jimmy 定：超過 90 天沒開啟的工作階段自動刪除，不加新畫面）────
// 工作階段沒有管理入口，翻過的每一本書都永久留在 IndexedDB（整本譯文可達數 MB）。
// 基準只認「最後開啟時間」lastOpenedAt。這個欄位上線前存下的舊紀錄沒有它：一律當作現在
// 並補寫，從升級後第一次開文件翻譯頁起算 90 天——不拿最後存檔時間 updatedAt 代替。
// 舊紀錄分不出「90 天內開過但沒有新存檔」的書，用 updatedAt 會在升級當下、使用者毫無機會
// 先開啟的情況下就把書刪掉；刪除無法復原，寧可晚 90 天清。時間在未來（改過系統時鐘）視為使用中
export const SESSION_MAX_IDLE_MS = 90 * 24 * 60 * 60 * 1000;

/** 工作階段的「最後開啟時間」（毫秒）；沒有（舊紀錄）回 null，由清理流程補寫為現在 */
export function sessionLastActiveAt(meta) {
  const v = meta?.lastOpenedAt;
  return (typeof v === 'number' && Number.isFinite(v) && v > 0) ? v : null;
}

/** 把一本書的最後開啟時間更新為現在（meta 其他欄位不動）。失敗靜默 */
export async function markEpubSessionOpened(bookHash, now = Date.now()) {
  if (!bookHash) return false;
  try {
    const db = await openDb();
    const tx = db.transaction([STORE], 'readwrite');
    const store = tx.objectStore(STORE);
    const req = store.get(bookHash);
    req.onsuccess = () => {
      if (req.result) store.put({ ...req.result, lastOpenedAt: now }, bookHash);
    };
    await txDone(tx);
    return true;
  } catch (err) {
    console.warn('[Shinkansen] epub session touch failed', err && err.message);
    return false;
  }
}

/**
 * 刪除超過 maxIdleMs 沒開啟的工作階段（meta + 該書全部段落紀錄）。文件翻譯頁開啟時呼叫一次。
 * 整個掃描 + 刪除在同一個 transaction 內：與同時進行的開書（markEpubSessionOpened）不會交錯出
 * 「剛開啟的書被刪」。
 * @returns {Promise<{ removed: string[], stamped: number }>} removed = 被刪的書指紋；
 *   stamped = 沒有時間戳、這次補寫為現在的筆數。任何錯誤靜默回空結果（清理是加值功能）
 */
export async function pruneExpiredEpubSessions({ now = Date.now(), maxIdleMs = SESSION_MAX_IDLE_MS } = {}) {
  const out = { removed: [], stamped: 0 };
  try {
    const db = await openDb();
    const tx = db.transaction([STORE, BLOCKS_STORE], 'readwrite');
    const store = tx.objectStore(STORE);
    const bstore = tx.objectStore(BLOCKS_STORE);
    const cursorReq = store.openCursor();
    cursorReq.onsuccess = () => {
      const cursor = cursorReq.result;
      if (!cursor) return;
      const bookHash = cursor.key;
      const meta = cursor.value;
      const last = sessionLastActiveAt(meta);
      if (last == null) {
        // 沒有任何時間戳：當作現在，補寫後從此刻起算
        cursor.update({ ...meta, lastOpenedAt: now });
        out.stamped++;
      } else if (now - last > maxIdleMs) {
        cursor.delete();
        if (typeof bookHash === 'string') bstore.delete(blocksRange(bookHash));
        out.removed.push(bookHash);
      }
      cursor.continue();
    };
    await txDone(tx);
    return out;
  } catch (err) {
    console.warn('[Shinkansen] epub session prune failed', err && err.message);
    return { removed: [], stamped: 0 };
  }
}

/** 從 epubDoc 收集 session 的 blocks payload（只存 done block，控制體積） */
export function collectSessionBlocks(epubDoc) {
  const blocks = {};
  for (const ch of epubDoc.chapters) {
    for (const b of ch.blocks) {
      if (b.translationStatus !== 'done') continue;
      blocks[b.blockId] = {
        raw: b.translationRaw ?? null,
        plain: b.translation ?? null,
        edited: b.editedHtml ?? null,
      };
    }
  }
  return blocks;
}

// v2.0.52:匯出檔的失敗診斷欄。session 匯出原本只存 done blocks——失敗 block
// 連狀態 / 錯誤訊息都不進檔,拿到 session 檔只能反推「哪個範圍缺席」,無法診斷。
// 這裡收集 failed block 的錯誤訊息 + 原文,以獨立 `failures` 欄進匯出檔
//(不混進 blocks map——hydrateSessionBlocks 把 blocks 的存在視為 done,混放會把
// 失敗段當成譯文灌回)。診斷用途 only:匯入端不 hydrate 此欄(失敗是暫態,
// 重翻即重置),舊版匯入忽略未知欄位,向下相容。
export function collectSessionFailures(epubDoc) {
  const failures = [];
  for (const ch of epubDoc.chapters) {
    for (const b of ch.blocks) {
      if (b.translationStatus !== 'failed') continue;
      failures.push({
        blockId: b.blockId,
        chapterIndex: ch.index,
        chapterTitle: ch.title || '',
        error: b.translationError || '',
        source: b.plainText || '',
      });
    }
  }
  return failures;
}

// editedHtml → 純文字（掃描 / 比對用的 b.translation）：走 block-output.js editedHtmlToPlain
//（<br> → \n，與預覽存回 commitEditedBlock / 下載 blockOutputText 同一份；2026-09-12 批次 6 前
// 這裡另有一份對 <br> 不換行的實作，字幕多行譯文續翻後換行會丟）
function editedHtmlToText(html, fallbackPlain) {
  if (typeof html === 'string') return editedHtmlToPlain(html);
  return fallbackPlain ?? null;
}

// 批次 8 G8:hydrate 端消毒——匯入 session JSON 的 editedHtml 是外部可控字串,
// 原本原樣寫回,預覽 / 掃描端 `el.innerHTML = b.editedHtml` 直插。MV3 CSP 擋
// script 與 inline handler,實害限縮為外部資源載入(追蹤 beacon)與版面注入,但與
// 輸出端(epub-writer editedHtmlToFrag)宣稱的「寫回消毒」不一致——同一套 strip
// (剝 script / style / template 元素與 on* 屬性)搬到 hydrate 端,入庫前就乾淨。
// node 測試環境無 document 時走 regex fallback(真實頁面永遠走 DOM 分支)。
function sanitizeEditedHtml(html) {
  if (typeof html !== 'string' || !html) return html;
  try {
    if (typeof document !== 'undefined' && document.createElement) {
      const div = document.createElement('div');
      div.innerHTML = html;
      for (const bad of div.querySelectorAll('script, style, template')) bad.remove();
      for (const el of div.querySelectorAll('*')) {
        for (const attr of [...el.attributes]) {
          if (/^on/i.test(attr.name)) el.removeAttribute(attr.name);
        }
      }
      return div.innerHTML;
    }
  } catch (_) { /* fall through */ }
  return html
    .replace(/<(script|style|template)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/\son[a-z]+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '');
}

/** 把 session 的 blocks 灌回 epubDoc（blockId 由內容指紋派生，同書必對齊） */
export function hydrateSessionBlocks(epubDoc, blocks) {
  if (!blocks) return 0;
  let restored = 0;
  for (const ch of epubDoc.chapters) {
    for (const b of ch.blocks) {
      const saved = blocks[b.blockId];
      if (!saved) continue;
      if (saved.raw == null && saved.plain == null && saved.edited == null) continue;
      // LLM 協定殘片自癒(v2.0.53):修好之前存的 session 可能帶壞標記——raw 修
      // ⟦/2» → ⟦/2⟧ + 段尾分隔符殘片,再對齊句尾句號(b.plainText = 該 block
      // 原文,parseEpub 已灌好);plain 是壞標記被舊版 strip 削過的殘骸
      //(「/2»」,⟦ 已丟失無法錨定修復),從修好的 raw 重新 strip 一次才乾淨。
      // 正常 session 走這條是 no-op(沒有壞 pattern 時 repair / strip 結果不變)
      const raw = typeof saved.raw === 'string'
        ? alignTrailingPeriodWithSource(b.plainText, repairDocLlmArtifacts(saved.raw))
        : (saved.raw ?? null);
      b.translationRaw = raw;
      b.editedHtml = typeof saved.edited === 'string' ? sanitizeEditedHtml(saved.edited) : (saved.edited ?? null);
      // 手動編輯優先(渲染 / 譯本 / 掃描都以 editedHtml 為準):translation 必須
      // 從 edited 導出,不可從 raw 重算——否則已修正過的段落被 raw 舊值蓋回,
      // 掃描看到舊譯文再列違規、搜尋替換卻搜 edited DOM 找不到舊詞(2026-07-11
      // Jimmy 回報「京浜急行搜尋不到」,v2.0.53 自癒第一版引入的回歸)。
      // 從 edited 重新導出也順便修復已被前版蓋壞的 session plain(自癒)
      if (typeof b.editedHtml === 'string' && b.editedHtml.length > 0) {
        b.translation = editedHtmlToText(b.editedHtml, saved.plain);
      } else {
        b.translation = (typeof raw === 'string' && raw.length > 0)
          ? stripPlaceholderTokens(raw)
          : (saved.plain ?? null);
      }
      b.translationStatus = 'done';
      restored++;
    }
  }
  return restored;
}
