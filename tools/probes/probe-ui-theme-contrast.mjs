// probe-ui-theme-contrast.mjs — 擴充功能頁面在淺色 / 深色外觀下的文字對比機械檢查 + 截圖
//
// 用法：node tools/probes/probe-ui-theme-contrast.mjs [輸出目錄] [--lang=zh-TW]
//   預設輸出 .playwright-mcp/ui-theme/（截圖 + report.json）
//
// 驗的訊號層：每個可見文字節點的文字色 vs 往上找到的第一個不透明底色，對比 < 3:1 列為命中
//   （3:1 是大字 / 介面元件的下限；內文理想是 4.5:1，報表另外列出 3〜4.5 的數量供參考）
// 不驗：漸層 / 圖片底、半透明疊色（只取第一個 alpha ≥ 0.5 的底色）、placeholder、
//   停用狀態（opacity < 1 的祖先直接略過）、要有資料或互動後才出現的元素（對話框、錯誤訊息、
//   文件翻譯頁載入文件後的各階段）、canvas 圖表、原生控制項（select 箭頭、日期選擇器、捲軸）
//   在各瀏覽器的實際繪製、Safari / Firefox。截圖仍需人眼看過
import { chromium } from '@playwright/test';
import path from 'node:path'; import os from 'node:os'; import fs from 'node:fs';

const root = path.resolve(import.meta.dirname, '..', '..');
const ext = path.join(root, 'shinkansen');
const args = process.argv.slice(2);
const lang = (args.find((a) => a.startsWith('--lang=')) || '--lang=zh-TW').slice(7);
const out = path.resolve(args.find((a) => !a.startsWith('--')) || path.join(root, '.playwright-mcp', 'ui-theme'));
fs.mkdirSync(out, { recursive: true });

const audit = () => {
  const parse = (c) => { const m = c.match(/rgba?\(([^)]+)\)/); if (!m) return null; const p = m[1].split(/[,\s/]+/).filter(Boolean).map(Number); return { r: p[0], g: p[1], b: p[2], a: p.length > 3 ? p[3] : 1 }; };
  const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  const L = (c) => 0.2126 * lin(c.r) + 0.7152 * lin(c.g) + 0.0722 * lin(c.b);
  const ratio = (a, b) => { const x = L(a), y = L(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const bgOf = (el) => {
    for (let e = el; e; e = e.parentElement) {
      const cs = getComputedStyle(e);
      if (cs.backgroundImage && cs.backgroundImage !== 'none') return null;
      const c = parse(cs.backgroundColor);
      if (c && c.a >= 0.5) return c;
    }
    return parse(getComputedStyle(document.documentElement).backgroundColor) || { r: 255, g: 255, b: 255, a: 1 };
  };
  const hits = []; let mid = 0; let total = 0;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const seen = new Set();
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (!n.nodeValue.trim()) continue;
    const el = n.parentElement;
    if (!el || seen.has(el) || el.closest('script, style, option, canvas, .dual-demo')) continue;
    seen.add(el);
    if (!el.checkVisibility?.({ checkOpacity: true, checkVisibilityCSS: true })) continue;
    const r = el.getBoundingClientRect(); if (r.width === 0 || r.height === 0) continue;
    let faded = false; for (let e = el; e; e = e.parentElement) { if (Number(getComputedStyle(e).opacity) < 1) { faded = true; break; } }
    if (faded) continue;
    const fg = parse(getComputedStyle(el).color); const bg = bgOf(el);
    if (!fg || !bg) continue;
    total++;
    const cr = ratio(fg, bg);
    if (cr < 3) hits.push({ el: `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}${el.classList.length ? '.' + [...el.classList].join('.') : ''}`, text: n.nodeValue.trim().slice(0, 24), cr: +cr.toFixed(2), fg: getComputedStyle(el).color, bg: `rgb(${bg.r}, ${bg.g}, ${bg.b})` });
    else if (cr < 4.5) mid++;
  }
  // 表單控制項：值的文字色 vs 自己的底色
  for (const el of document.querySelectorAll('input:not([type=checkbox]):not([type=radio]):not([type=range]):not([type=color]), select, textarea, button:not(.dual-accent-swatch)')) {
    if (!el.checkVisibility?.()) continue;
    const fg = parse(getComputedStyle(el).color); const bg = bgOf(el); if (!fg || !bg) continue;
    total++;
    const cr = ratio(fg, bg);
    if (cr < 3) hits.push({ el: `${el.tagName.toLowerCase()}${el.id ? '#' + el.id : ''}`, text: '(控制項)', cr: +cr.toFixed(2), fg: getComputedStyle(el).color, bg: `rgb(${bg.r}, ${bg.g}, ${bg.b})` });
  }
  return { total, mid, hits };
};

const report = [];
for (const scheme of ['light', 'dark']) {
  const ctx = await chromium.launchPersistentContext(fs.mkdtempSync(path.join(os.tmpdir(), 'sk-theme-')), {
    headless: false, colorScheme: scheme,
    args: ['--headless=new', `--disable-extensions-except=${ext}`, `--load-extension=${ext}`, '--mute-audio'],
    viewport: { width: 1100, height: 800 },
  });
  let [sw] = ctx.serviceWorkers(); if (!sw) sw = await ctx.waitForEvent('serviceworker');
  const id = sw.url().split('/')[2];
  await sw.evaluate((l) => chrome.storage.sync.set({ uiLanguage: l }), lang);
  const run = async (page, name) => {
    const a = await page.evaluate(audit);
    const file = `${name}-${scheme}.png`;
    await page.screenshot({ path: path.join(out, file), fullPage: true });
    report.push({ name, scheme, file, ...a });
  };
  const p = await ctx.newPage();
  await p.goto(`chrome-extension://${id}/options/options.html`); await p.waitForTimeout(600);
  const tabs = await p.$$eval('.tab-btn', (bs) => bs.filter((b) => b.offsetParent).map((b) => b.dataset.tab));
  for (const tab of tabs) {
    await p.click(`.tab-btn[data-tab="${tab}"]`);
    await p.evaluate((t) => document.querySelectorAll(`#tab-${t} details`).forEach((d) => { d.open = true; }), tab);
    await p.waitForTimeout(350);
    await run(p, `options-${tab}`);
  }
  await p.close();
  for (const [name, url, w, h] of [['popup', 'popup/popup.html', 280, 560], ['doc-index', 'translate-doc/index.html', 1000, 760], ['doc-settings', 'translate-doc/settings.html', 1000, 800]]) {
    const q = await ctx.newPage(); await q.setViewportSize({ width: w, height: h });
    await q.goto(`chrome-extension://${id}/${url}`); await q.waitForTimeout(800);
    await run(q, name); await q.close();
  }
  await ctx.close();
}
fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(report, null, 2));
let n = 0;
for (const r of report) {
  n += r.hits.length;
  console.log(`[${r.scheme}] ${r.name}: ${r.total} 個文字元素，<3:1 ${r.hits.length} 條，3〜4.5 ${r.mid} 條`);
  for (const h of r.hits.slice(0, 15)) console.log('   ', JSON.stringify(h));
}
console.log(`\n合計 <3:1 命中 ${n} 條；輸出 ${out}`);
