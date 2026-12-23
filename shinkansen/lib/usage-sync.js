// usage-sync.js — 跨裝置用量：把本機用量上傳到使用者自己填的伺服器，並讀回所有裝置的合併結果。
// 對外的 API 規格公開在 Shinkansen-Usage repo 的 docs/API.md；這裡是用戶端。
//
// 原則：
//   - 沒連結伺服器就沒有任何連線（預設狀態）
//   - 本機 IndexedDB 永遠先寫、永遠是這台裝置的準確來源；上傳失敗只是留著 dirty 下次再送
//   - token 與伺服器網址只存 storage.local：不隨瀏覽器同步，也不在設定匯出範圍
//   - 預設只送網域；完整網址與標題要使用者打開才送。原文、譯文、API Key 不在紀錄裡，不會送出

import { browser } from './compat.js';
import * as usageDB from './usage-db.js';

const CONFIG_KEY = 'usageSyncConfig';  // { url, token, shareUrl, features } — 有這個 key ＝已連結
const DEVICE_KEY = 'usageSyncDevice';  // { id, name } — 解除連結後保留，重新連結仍是同一台
const STATUS_KEY = 'usageSyncStatus';  // { lastSuccessAt, error: { code, message }, failures }

export const USAGE_SYNC_ALARM = 'usage-sync';
const BATCH_SIZE = 200;
const TIMEOUT_MS = 20_000;
const QUERY_PAGE_LIMIT = 1000;
const QUERY_MAX_PAGES = 100;

export class UsageSyncError extends Error {
  constructor(code, message = '', status = 0) { super(message || code); this.name = 'UsageSyncError'; this.code = code; this.status = status; }
}

// ─── 設定 ────────────────────────────────────────────────

async function readLocal(key) {
  return (await browser.storage.local.get(key))[key] || null;
}
const getConfig = () => readLocal(CONFIG_KEY);

function isLocalHost(host) {
  if (host === 'localhost' || host === '[::1]' || host.endsWith('.localhost') || host.endsWith('.local')) return true;
  const m = /^(\d+)\.(\d+)\.\d+\.\d+$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]), b = Number(m[2]);
  return a === 127 || a === 10 || (a === 192 && b === 168) || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127);
}

/** 使用者輸入的位址 → 不含結尾斜線的基底網址。不合格丟 BAD_URL / NEED_HTTPS */
export function normalizeServerUrl(input) {
  const raw = String(input || '').trim();
  let u;
  try { u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`); } catch { throw new UsageSyncError('BAD_URL'); }
  if (!raw || !/^https?:$/.test(u.protocol) || u.username || u.password) throw new UsageSyncError('BAD_URL');
  // token 走 HTTP 會在網路上明文傳送，只有本機與區域網路放行
  if (u.protocol === 'http:' && !isLocalHost(u.hostname)) throw new UsageSyncError('NEED_HTTPS');
  return u.origin + u.pathname.replace(/\/+$/, '');
}

// ─── 傳輸同意（Firefox 140+）─────────────────────────────

/** Firefox 內建的資料傳輸同意類別；要跟 tools/release/firefox-build.sh 宣告的 optional 一致 */
export const CONSENT_CATEGORY = 'browsingActivity';

/** 這個瀏覽器有沒有內建的傳輸同意：null ＝沒有（不必問），true / false ＝使用者同意了沒 */
export async function getDataConsent() {
  const granted = (await browser.permissions?.getAll?.())?.data_collection;
  return Array.isArray(granted) ? granted.includes(CONSENT_CATEGORY) : null;
}

// 使用者隨時能在 about:addons 收回同意，所以每批上傳前都要查，不能只在連結時問一次
async function requireConsent() {
  if ((await getDataConsent()) === false) throw new UsageSyncError('CONSENT');
}

// ─── 連線 ────────────────────────────────────────────────

async function request(config, path, body) {
  let res, data;
  try {
    res = await fetch(config.url + path, {
      method: body ? 'POST' : 'GET',
      headers: { Authorization: `Bearer ${config.token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      redirect: 'error',       // 不跟著轉址走，token 不會被帶到別的主機
      credentials: 'omit',
      cache: 'no-store',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    data = await res.json().catch(() => null);
  } catch (err) {
    throw new UsageSyncError('NETWORK', err?.message);
  }
  if (res.status === 401 || res.status === 403) throw new UsageSyncError('AUTH');
  if (res.status === 409) throw new UsageSyncError('CONFLICT', '', 409);
  if (!res.ok) throw new UsageSyncError('SERVER', String(data?.message || `HTTP ${res.status}`).slice(0, 200), res.status);
  if (!data || typeof data !== 'object') throw new UsageSyncError('NOT_USAGE_SERVER');
  return data;
}

async function fetchInfo(config) {
  let info;
  try {
    info = await request(config, '/v1/info');
  } catch (err) {
    // 位址對到別的網站時多半是 404，直接說「不是用量伺服器」比 HTTP 404 好懂
    if (err.status === 404) throw new UsageSyncError('NOT_USAGE_SERVER');
    throw err;
  }
  if (info.protocol !== 'shinkansen-usage' || info.version !== 1) throw new UsageSyncError('NOT_USAGE_SERVER');
  return info;
}

// ─── 紀錄格式轉換 ────────────────────────────────────────

const NUMBER_FIELDS = ['inputTokens', 'outputTokens', 'cachedTokens', 'billedInputTokens', 'billedCostUSD', 'segments', 'cacheHits', 'durationMs'];

function webUrl(value) {
  try {
    const u = new URL(value);
    return /^https?:$/.test(u.protocol) ? u : null;
  } catch { return null; }
}

/** 本機紀錄 → 上傳格式（docs/API.md「紀錄欄位」）。只挑列出的欄位，本機日後加欄位不會跟著外流 */
export function toWire(r, shareUrl) {
  const out = { id: r.uid, revision: r.rev, timestamp: Math.round(r.timestamp || 0) };
  for (const k of ['engine', 'model', 'source']) if (r[k]) out[k] = String(r[k]);
  for (const k of NUMBER_FIELDS) if (Number.isFinite(r[k]) && r[k] >= 0) out[k] = r[k];
  if (Number.isFinite(r.chars) && r.chars >= 0) out.characters = r.chars;
  const u = webUrl(r.url);
  if (u) out.domain = u.hostname;
  if (shareUrl) {
    if (u) { u.username = ''; u.password = ''; u.hash = ''; out.url = u.href.slice(0, 4096); }
    if (r.title) out.title = String(r.title).slice(0, 1024);
  }
  return out;
}

/** 伺服器回的紀錄 → 本機格式。伺服器內容不可信：型別逐欄檢查，網址只收 http(s)（會變成可點的連結） */
export function fromWire(w) {
  if (!w || typeof w.id !== 'string' || typeof w.deviceId !== 'string' || !Number.isFinite(w.timestamp)) return null;
  const out = { uid: w.id, deviceId: w.deviceId, timestamp: w.timestamp };
  for (const k of ['engine', 'model', 'source', 'domain', 'title']) if (typeof w[k] === 'string') out[k] = w[k];
  for (const k of NUMBER_FIELDS) if (Number.isFinite(w[k]) && w[k] >= 0) out[k] = w[k];
  if (Number.isFinite(w.characters)) out.chars = w.characters;
  if (typeof w.url === 'string' && webUrl(w.url)) out.url = w.url;
  return out;
}

// ─── 上傳 ────────────────────────────────────────────────

let _running = null;

/** 把待上傳的紀錄送完。同時只跑一輪；失敗會記進狀態並丟出 UsageSyncError */
export function syncNow() {
  _running ??= upload().finally(() => { _running = null; });
  return _running;
}

async function upload() {
  try {
    for (;;) {
      const config = await getConfig(); // 每批重讀：途中解除連結就停
      if (!config) return;
      const records = await usageDB.getDirty(BATCH_SIZE);
      if (!records.length) break;
      await requireConsent();
      const device = await readLocal(DEVICE_KEY);
      await request(config, '/v1/usage', { device, records: records.map((r) => toWire(r, config.shareUrl)) });
      await usageDB.markUploaded(records.map((r) => ({ id: r.id, rev: r.rev })));
      await browser.storage.local.set({ [STATUS_KEY]: { lastSuccessAt: Date.now(), error: null, failures: 0 } });
    }
  } catch (err) {
    const e = err instanceof UsageSyncError ? err : new UsageSyncError('INTERNAL', err?.message);
    if (await getConfig()) {
      const prev = await readLocal(STATUS_KEY);
      await browser.storage.local.set({ [STATUS_KEY]: {
        lastSuccessAt: prev?.lastSuccessAt || null,
        error: { code: e.code, message: e.message },
        failures: (prev?.failures || 0) + 1,
      } });
    }
    throw e;
  }
}

/**
 * 排定一次上傳。已經排了就不重排：翻譯進行中每批都會觸發寫入，重排會讓時間一直往後延。
 * 用 alarm 不用 setTimeout：背景程式閒置被收回後仍會被叫醒。
 */
export async function scheduleSync(delayInMinutes = 1) {
  if (!browser.alarms || !(await getConfig())) return;
  if (await browser.alarms.get(USAGE_SYNC_ALARM)) return;
  await browser.alarms.create(USAGE_SYNC_ALARM, { delayInMinutes });
}

/** 背景程式啟動時：上次沒送完的補排（alarm 可能隨瀏覽器重啟消失） */
export async function resumeSync() {
  if ((await getConfig()) && (await usageDB.countDirty()) > 0) await scheduleSync();
}

/** alarm 觸發：上傳；失敗依次數拉長間隔（5 分鐘起，最長 6 小時）再試 */
export async function onSyncAlarm() {
  try {
    await syncNow();
  } catch {
    const failures = (await readLocal(STATUS_KEY))?.failures || 1;
    await scheduleSync(Math.min(5 * 2 ** (failures - 1), 360));
  }
}

// ─── 連結 / 解除 / 狀態 ──────────────────────────────────

/** 測試伺服器、存設定，並把這台裝置既有的紀錄全部排入上傳。token 留空＝沿用已存的（只改名稱或選項時） */
export async function connect({ url, token, deviceName, shareUrl }) {
  const prev = await getConfig();
  const config = { url: normalizeServerUrl(url), token: String(token || '').trim(), shareUrl: shareUrl === true };
  // 沿用只限同一個伺服器：換網址時不能把舊 token 送給新的主機
  if (!config.token && prev?.url === config.url) config.token = prev.token;
  if (!config.token || /\s/.test(config.token)) throw new UsageSyncError('NEED_TOKEN');
  const name = String(deviceName || '').trim().slice(0, 64);
  if (!name) throw new UsageSyncError('NEED_NAME');
  await requireConsent();
  const info = await fetchInfo(config);
  config.features = Array.isArray(info.features) ? info.features.filter((f) => typeof f === 'string') : [];

  // 等進行中的上傳結束再換設定，否則它完成時會把剛標好的紀錄當成已上傳
  await _running?.catch(() => {});
  const device = await readLocal(DEVICE_KEY);
  await browser.storage.local.set({
    [DEVICE_KEY]: { id: device?.id || crypto.randomUUID(), name },
    [CONFIG_KEY]: config,
    [STATUS_KEY]: null,
  });
  await usageDB.markAllDirty();
}

export async function disconnect() {
  await browser.storage.local.remove([CONFIG_KEY, STATUS_KEY]);
  try { await browser.alarms?.clear(USAGE_SYNC_ALARM); } catch (_) { /* 沒有 alarms 的環境 */ }
}

/** 給設定頁顯示用；不含 token */
export async function getSyncStatus() {
  const [config, device, status] = await Promise.all([getConfig(), readLocal(DEVICE_KEY), readLocal(STATUS_KEY)]);
  return {
    connected: !!config,
    url: config?.url || '',
    shareUrl: config?.shareUrl === true,
    canQuery: !!config?.features?.includes('query'),
    deviceId: device?.id || '',
    deviceName: device?.name || '',
    pending: config ? await usageDB.countDirty() : 0,
    lastSuccessAt: status?.lastSuccessAt || null,
    error: status?.error || null,
  };
}

// ─── 跨裝置設定 ──────────────────────────────────────────
// 只負責跟伺服器存取那一份設定；要存哪些、怎麼套用在 options/（import-sanitize.js 與 options.js）

// 每次都重問伺服器支援什麼：連結之後才更新伺服器的人，不必重新連結就能用
async function settingsConfig() {
  const config = await getConfig();
  if (!config) throw new UsageSyncError('NOT_CONNECTED');
  const info = await fetchInfo(config);
  if (!Array.isArray(info.features) || !info.features.includes('settings')) throw new UsageSyncError('NO_SETTINGS');
  return config;
}

/** 伺服器上存的設定。settings 為 null ＝還沒存過；內容不可信，套用前要過 sanitizeImport */
export async function fetchSettings() {
  const data = await request(await settingsConfig(), '/v1/settings');
  if (!Number.isSafeInteger(data.revision)) throw new UsageSyncError('NOT_USAGE_SERVER');
  const own = await readLocal(DEVICE_KEY);
  const stored = data.settings && typeof data.settings === 'object' && !Array.isArray(data.settings);
  return {
    revision: data.revision,
    settings: stored ? data.settings : null,
    updatedAt: Number.isFinite(data.updatedAt) ? data.updatedAt : 0,
    deviceName: String(data.device?.name || '').slice(0, 64),
    isOwn: !!own && data.device?.id === own.id,
  };
}

/** 整份存上去。baseRevision 是剛才讀到的版本，中間有別台存過就丟 CONFLICT */
export async function saveSettings({ settings, baseRevision }) {
  await requireConsent(); // 自動翻譯網站與網域術語表含網域
  const config = await settingsConfig();
  await request(config, '/v1/settings', { device: await readLocal(DEVICE_KEY), baseRevision, settings });
}

// ─── 跨裝置查詢 ──────────────────────────────────────────

/**
 * 所有裝置的合併紀錄（新到舊）。這台裝置以本機為準（含還沒上傳的），本機已清除、伺服器還有的照樣列出。
 * @param {string} device 'all' 或某台裝置的 id
 * @returns {{ records, devices: Array<{id,name}>, error: null|{code,message} }} 連不上時 records 只有本機的
 */
export async function queryDevices({ from, to, device = 'all' }) {
  const own = await readLocal(DEVICE_KEY);
  const config = await getConfig();
  const local = (await usageDB.query({ from, to })).map((r) => ({ ...r, deviceId: own?.id || '' }));
  const names = new Map(own ? [[own.id, own.name]] : []);
  let remote = [], error = null;
  try {
    if (!config) throw new UsageSyncError('NOT_CONNECTED');
    remote = await fetchRemote(config, { from, to }, (id, name) => { if (!names.has(id)) names.set(id, name); });
  } catch (err) {
    error = { code: err.code || 'INTERNAL', message: err.message };
    remote = [];
  }
  const localIds = new Set(local.map((r) => r.uid));
  const records = [...local, ...remote.filter((r) => !(r.deviceId === own?.id && localIds.has(r.uid)))]
    .filter((r) => device === 'all' || r.deviceId === device)
    .map((r) => ({ ...r, deviceName: names.get(r.deviceId) || r.deviceId }))
    .sort((a, b) => b.timestamp - a.timestamp);
  return { records, devices: [...names].map(([id, name]) => ({ id, name })), error };
}

async function fetchRemote(config, { from, to }, onDevice) {
  const out = [];
  let cursor = null;
  for (let page = 0; page < QUERY_MAX_PAGES; page++) {
    const q = new URLSearchParams({ from: String(from ?? 0), to: String(to ?? Date.now()), limit: String(QUERY_PAGE_LIMIT) });
    if (cursor) q.set('cursor', cursor);
    const data = await request(config, `/v1/usage?${q}`);
    if (!Array.isArray(data.records)) throw new UsageSyncError('NOT_USAGE_SERVER');
    for (const d of Array.isArray(data.devices) ? data.devices : []) {
      if (typeof d?.id === 'string' && typeof d.name === 'string') onDevice(d.id, d.name.slice(0, 64));
    }
    for (const w of data.records) { const r = fromWire(w); if (r) out.push(r); }
    if (typeof data.nextCursor !== 'string' || !data.nextCursor) return out;
    cursor = data.nextCursor;
  }
  // 寧可明說範圍太大，也不要默默少算
  throw new UsageSyncError('TOO_MANY');
}
