#!/usr/bin/env node
// generate-zh-convert-fix.mjs — 產生簡→繁（cn2twp）詞語交界修正詞組
//
// 問題：OpenCC 轉換是「從左往右、每次吃最長詞組」。左邊詞組的尾字剛好是右邊詞組的
// 頭字時，左邊先吃掉交界字，右邊詞組就配不上：
//   更复杂 → 「更复 更復」先配 → 更復雜（應為 更複雜）
//   百年历史 → 「年历 年曆」先配 → 百年曆史（應為 百年歷史）
//   这只是 → 「这只 這隻」先配 → 這隻是（應為 這只是）
// 上游字典最新版同樣如此（上游的建議解法是補詞組）。
//
// 做法：列舉 STPhrases 所有「左詞組 A 尾段 = 右詞組 B 頭段、交界字轉換結果不同」
// 的組合，產生測試字串 L+B（L = A 去掉交界的部分），再用中文詞頻表判斷哪種斷詞
// 合理：
//   B 讀法機率 = P(L 最佳斷詞) × P(B)
//   A 讀法風險 = P(A) × [P(R 最佳斷詞) + Σ P(W)]，R = B 去掉交界的部分，
//               W = 以 R 開頭的較長常用詞（涵蓋「头发现在」這類後文讓 A 讀法變對的情境）
// B 讀法 ≥ 50 倍 A 讀法風險、且 B 讀法機率夠高（常見組合）才收，輸出「L+B → 轉換結果」
// 修正詞組。修正詞組在 lib/zh-convert.js 排在 STPhrases 前面（同組最高優先）。
//
// 詞頻表只在本腳本執行時下載使用（jieba dict.txt，MIT，釘 commit），不打包進擴充功能。
// 人工審核後判定不該收的組合寫進 tools/build/zh-convert-fix-exclude.txt（一行一個
// 測試字串，# 開頭為註解）。
//
// 產物：shinkansen/lib/zh-convert-fix.txt（"來源 替換|來源 替換" 格式，與 OpenCC 字典同）
// 用法：node tools/build/generate-zh-convert-fix.mjs [--list]（--list 只印清單不寫檔）

import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { resolve, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DICT_DIR = join(ROOT, 'shinkansen', 'lib', 'vendor', 'opencc', 'dict');
const OUT = join(ROOT, 'shinkansen', 'lib', 'zh-convert-fix.txt');
const EXCLUDE = join(ROOT, 'tools', 'build', 'zh-convert-fix-exclude.txt');
const JIEBA_SHA = '67fa2e36e72f69d9134b8a1037b83fbb070b9775';
const JIEBA_URL = `https://raw.githubusercontent.com/fxsjy/jieba/${JIEBA_SHA}/jieba/dict.txt`;

// 門檻（調整後須重新人工審核產物）
const MIN_FREQ_B = 200;        // 右詞組 B 本身要是常用詞
const SAFETY_RATIO = 50;       // B 讀法機率 / A 讀法風險
const MIN_SCORE = 30e-9;       // B 讀法機率下限（只收常見組合）
const RISK_WORD_MIN_FREQ = 300;

const { ConverterFactory } = await import(
  pathToFileURL(join(ROOT, 'shinkansen', 'lib', 'vendor', 'opencc', 'opencc-core.js')).href
);
const raw = (n) => readFileSync(join(DICT_DIR, `${n}.txt`), 'utf8');
const ST1 = [raw('STPhrases'), raw('STCharacters')];
const REST = [[raw('TWPhrases')], [raw('TWVariantsPhrases'), raw('TWVariants')]];
const { applyTwCharPrefs } = await import(pathToFileURL(join(ROOT, 'shinkansen', 'lib', 'zh-convert.js')).href);
// 比對一律套台灣字形偏好後處理（臺→台、瞭解→了解），後處理已能修好的交界不收
const convRaw = ConverterFactory(ST1, ...REST);
const conv = (t) => applyTwCharPrefs(convRaw(t));
const conv1 = ConverterFactory(ST1); // 第一道（簡→繁）pass，修正詞組的輸出值以此為準

// ─── 詞頻表 ───
const cache = join(tmpdir(), `shinkansen-jieba-${JIEBA_SHA.slice(0, 8)}.txt`);
if (!existsSync(cache)) {
  const res = await fetch(JIEBA_URL);
  if (!res.ok) throw new Error(`詞頻表下載失敗 HTTP ${res.status}`);
  writeFileSync(cache, await res.text(), 'utf8');
}
const F = new Map();
let total = 0;
for (const line of readFileSync(cache, 'utf8').split('\n')) {
  const [w, f] = line.split(' ');
  if (w && f) { const n = Number(f); F.set(w, n); total += n; }
}
const LOG_T = Math.log(total);
let MAXL = 0;
for (const w of F.keys()) MAXL = Math.max(MAXL, [...w].length);
const P = (w) => (F.get(w) ?? 1) / total;

// 一元詞頻最大機率斷詞，回傳 log 機率
function segLogP(s) {
  const c = [...s];
  const n = c.length;
  const best = new Array(n + 1).fill(-Infinity);
  best[n] = 0;
  for (let i = n - 1; i >= 0; i--) {
    let w = '';
    for (let j = i + 1; j <= Math.min(n, i + MAXL); j++) {
      w += c[j - 1];
      if (!F.has(w) && j !== i + 1) continue;
      const v = Math.log(F.get(w) ?? 1) - LOG_T + best[j];
      if (v > best[i]) best[i] = v;
    }
  }
  return best[0];
}

// 以 R 開頭的較長常用詞（A 讀法風險用）
const riskByFirst = new Map();
for (const [w, f] of F) {
  if (f < RISK_WORD_MIN_FREQ || [...w].length < 2) continue;
  const c = [...w][0];
  if (!riskByFirst.has(c)) riskByFirst.set(c, []);
  riskByFirst.get(c).push([w, f]);
}

// ─── 列舉交界衝突 ───
const entries = raw('STPhrases').split('|').map((l) => l.split(' '))
  .map(([s, t]) => [[...s], [...t]])
  .filter(([s, t]) => s.length === t.length);
const byFirst = new Map();
for (const e of entries) {
  const c = e[0][0];
  if (!byFirst.has(c)) byFirst.set(c, []);
  byFirst.get(c).push(e);
}

const exclude = new Set(existsSync(EXCLUDE)
  ? readFileSync(EXCLUDE, 'utf8').split('\n').map((l) => l.replace(/#.*/, '').trim()).filter(Boolean)
  : []);

const out = new Map(); // input → { value, score }
for (const [as, at] of entries) {
  const A = as.join('');
  for (let k = 1; k < as.length; k++) {
    const suf = as.slice(as.length - k).join('');
    for (const [bs, bt] of byFirst.get(as[as.length - k]) || []) {
      if (bs.length <= k || bs.slice(0, k).join('') !== suf) continue;
      if (at.slice(as.length - k).join('') === bt.slice(0, k).join('')) continue;
      const B = bs.join('');
      if ((F.get(B) ?? 0) < MIN_FREQ_B) continue;
      const L = as.slice(0, as.length - k).join('');
      const R = bs.slice(k).join('');
      const input = L + B;
      if (out.has(input) || exclude.has(input)) continue;
      const want = conv(L) + conv(B);
      if (conv(input) === want) continue;
      const pB = Math.exp(segLogP(L)) * P(B);
      if (pB < MIN_SCORE) continue;
      let risk = Math.exp(segLogP(R));
      for (const [w, f] of riskByFirst.get(bs[k]) || []) {
        if (w.length > R.length && w.startsWith(R)) risk += f / total;
      }
      risk *= P(A);
      if (pB < SAFETY_RATIO * risk) continue;
      // 修正詞組進第一道 pass：值用第一道的轉換結果，後續 TW pass 照常套用
      const value = conv1(L) + conv1(B);
      if ([...value].length !== [...input].length) continue;
      // 驗證：加入修正詞組後整條鏈的結果等於預期
      out.set(input, { value, want, got: conv(input), score: pB });
    }
  }
}

const fixConvRaw = ConverterFactory([[...out].map(([k, v]) => [k, v.value]), ...ST1], ...REST);
const fixConv = (t) => applyTwCharPrefs(fixConvRaw(t));
const rows = [];
for (const [k, v] of out) {
  if (fixConv(k) !== v.want) continue; // 修正後仍不等於預期（後續 pass 交界）→ 不收
  rows.push([k, v]);
}
rows.sort((a, b) => b[1].score - a[1].score);

if (process.argv.includes('--list')) {
  for (const [k, v] of rows) console.log(`${k}\t${v.got}\t→ ${v.want}\t${(v.score * 1e9).toFixed(1)}`);
  console.error(`共 ${rows.length} 條`);
} else {
  rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const text = rows.map(([k, v]) => `${k} ${v.value}`).join('|');
  writeFileSync(OUT, text, 'utf8');
  console.log(`${rows.length} 條 → ${OUT}（${(Buffer.byteLength(text) / 1024).toFixed(1)}KB）`);
}
