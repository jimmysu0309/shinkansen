// lib/bg-error.js — 背景端使用者面對錯誤的 error code 協定（SPEC-PRIVATE §27 錯誤字串族群）
//
// 為什麼背景不直接翻譯：service worker 載不了 lib/i18n.js（IIFE 掛 window），
// 也不知道使用者 uiLanguage（要 async 讀 settings），在 SW 端翻是錯的方向。
// 改成錯誤帶結構化 code（+ params）過協定（response.errorCode / errorParams、
// STREAMING_ERROR payload 同欄位），由 UI 端（content scripts / translate-doc）
// 用 lib/i18n.js 的 bgErrorMessage() 查 dict 組訊息。
//
// 相容性設計：
// - err.message 保留原字串當 fallback——沒對應 code 的錯誤（或 dict 缺 key 的
//   版本 drift）在 UI 端原樣顯示，不讓未知錯誤變空白
// - API 回的原始錯誤訊息（Gemini 英文 error.message 等）是 ground truth 證據，
//   不掛 code 原樣傳遞，或以 params（{msg} / {reason} / {preview}）帶進模板，
//   不被翻譯吞掉；完整原文另有 debugLog 紀錄
export function codedError(code, params, message) {
  const err = new Error(message);
  err.skCode = code;
  err.skParams = params || null;
  return err;
}

/**
 * 判斷 API 回報的失敗是不是「認證類」：金鑰填錯、被停用、沒有權限。這類錯誤重送幾次都一樣，
 * UI 端（例如字幕翻譯一個視窗的其餘批次）拿到後不必再送。
 * 只看結構化欄位（HTTP 狀態、API 的 error.status、error.details[].reason），不比對訊息文字。
 * 訊息本身照舊原樣傳遞（API 原文是 ground truth），這裡只多帶一個旗標。
 * @param {number|undefined} status HTTP 狀態
 * @param {object|null} bodyJson 解析後的回應（含 error 欄位）
 */
export function isAuthFailure(status, bodyJson) {
  if (status === 401 || status === 403) return true;
  const apiErr = bodyJson?.error;
  if (!apiErr || typeof apiErr !== 'object') return false;
  if (apiErr.status === 'UNAUTHENTICATED' || apiErr.status === 'PERMISSION_DENIED') return true;
  const details = Array.isArray(apiErr.details) ? apiErr.details : [];
  return details.some((d) => d && (d.reason === 'API_KEY_INVALID' || d.reason === 'API_KEY_SERVICE_BLOCKED'));
}

/** 認證類失敗就在 err 上掛 skPersistent（background errorFields 轉成 errorPersistent 帶給 UI 端）。 */
export function markIfAuthFailure(err, status, bodyJson) {
  if (err && isAuthFailure(status, bodyJson)) err.skPersistent = true;
  return err;
}
