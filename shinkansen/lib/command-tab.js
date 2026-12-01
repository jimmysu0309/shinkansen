// command-tab.js — manifest 快速鍵（commands.onCommand）挑目標分頁（單一資料源）
//
// 背景：manifest commands 的快速鍵由瀏覽器交給 background，原本用
// tabs.query({ active: true, currentWindow: true }) 找分頁。Safari 全螢幕左右分割兩個視窗時，
// 回報的「目前視窗」不一定是有鍵盤焦點的那邊 → 焦點在左、快速鍵卻作用在右。
//
// 修法：前景分頁不只一個（多視窗）時，問每個前景分頁的頂層頁面「document.hasFocus()」：
//   - 恰好一個回 focused: true → 用它
//   - 零個（焦點在網址列等瀏覽器 UI）/ 兩個以上 / 沒注入內容腳本 / 逾時 → 退回「目前視窗」
//     的前景分頁（＝修之前的行為）
// 只有一個前景分頁時直接用目前視窗、不送任何訊息。
//
// 只問頂層 frame：內容腳本以 all_frames 注入，不指定 frame 的 tabs.sendMessage 會廣播到每個
// frame、誰先回就用誰；iframe 的 document.hasFocus() 通常是 false，可能搶在頂層之前回答。
// 呼叫端 sendMessage 要帶 { frameId: 0 }，content.js 也只讓頂層回應（雙保險）。頂層的
// document.hasFocus() 在焦點落在它自己的 iframe 裡時也是 true，所以只問頂層就夠。
//
// 網頁內 keydown 的自訂快速鍵（content-shortcuts.js）訊息自帶 sender.tab，不走這裡。

export const QUERY_FOCUS_TIMEOUT_MS = 300;

/**
 * @param {{
 *   query: (q: object) => Promise<Array<{id?: number}>>,
 *   sendMessage: (tabId: number, msg: object) => Promise<any>,
 *   timeoutMs?: number,
 * }} deps
 * @returns {Promise<object|null>} 目標分頁；找不到回 null
 */
export async function pickCommandTab(deps) {
  let current = null;
  try {
    const res = await deps.query({ active: true, currentWindow: true });
    current = (res && res[0]) || null;
  } catch (_) { /* 退到下面以多視窗結果決定；仍無則 null */ }

  let all;
  try { all = await deps.query({ active: true }); } catch (_) { return current; }
  const candidates = (all || []).filter((t) => t && typeof t.id === 'number');
  if (candidates.length <= 1) return current;

  const ms = typeof deps.timeoutMs === 'number' ? deps.timeoutMs : QUERY_FOCUS_TIMEOUT_MS;
  const ask = (tab) => {
    let timer = null;
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); });
    return Promise.race([
      Promise.resolve().then(() => deps.sendMessage(tab.id, { type: 'QUERY_FOCUS' })).catch(() => null),
      timeout,
    ]).then((res) => { clearTimeout(timer); return !!(res && res.focused === true); });
  };
  const answers = await Promise.all(candidates.map(ask));
  const focused = candidates.filter((_, i) => answers[i]);
  if (focused.length === 1) return focused[0];
  return current;
}
