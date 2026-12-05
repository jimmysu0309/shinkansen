// edit-find-replace.js — 編輯譯文模式的搜尋取代引擎（純邏輯 + DOM 文字節點操作）
//
// 用於 content.js 網頁「編輯譯文」模式的浮動工具列搜尋取代。本檔只負責：
//   1. 純函式：在字串內找命中（findAll）、規劃一次取代的實際範圍與寫入文字
//     （planReplace，含中英空格格式修正）
//   2. DOM 層：把一個可編輯段落（root）內的文字節點串成全文索引，命中 / 取代都以
//      「全文座標」運算再映射回節點——inline 標記（<a> / <em> 等）把詞或前後空格
//      切到不同文字節點時，搜尋與空格修正照樣成立
// UI、復原 stack、命中導覽狀態在 content.js。
//
// 取代只改文字節點的 nodeValue，不新增 / 移除任何 element——譯文仍留在原 element
// 內（single mode 不可疊 wrapper），inline 標記原樣保留；命中整段落在 <a> 內時，
// 新字寫進同一個 <a>。
//
// 空格格式修正（planReplace）與 translate-doc/epub-scan.js spliceCjkAware 是同一份
// 規則的雙實作（content script 不能 import ES module）：
//   - 新詞邊緣是拉丁、直接貼著中文 → 補一個空格
//   - 新詞邊緣是中文、隔「單一空格」貼著中文 → 移除該空格（英文換成中文後，原本
//     夾在單字前後的空格不再需要）
// 本檔另外延伸兩點：新詞邊緣 / 空格另一側是全形標點時同樣移除空格；取代為空字串
//（刪除）時收掉多出來的空格。兩邊共同的部分由 test/unit/edit-find-replace.spec.js
// 逐例比對鎖住，改任一邊規則必同步另一邊。
//
// 跨環境匯出：content script 走 window 全域、Node require 走 module.exports。
(function (global) {
  'use strict';

  // 字元集合與 epub-scan.js CJK_EDGE_RE / LATIN_EDGE_RE / FW_PUNCT_RE 同源
  var CJK_EDGE_RE = /[㐀-鿿豈-﫿]/;
  var LATIN_EDGE_RE = /[A-Za-z0-9]/;
  var FW_PUNCT_RE = /[、-〿！-／：-＠［-｀｛-｠]/;
  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEXTAREA: 1 };

  function isSpace(ch) { return ch === ' ' || ch === ' '; }
  // 「不需要空格相鄰」的一側：中文字或全形標點
  function isCjkSide(ch) { return !!ch && (CJK_EDGE_RE.test(ch) || FW_PUNCT_RE.test(ch)); }

  function escapeRe(s) {
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  // 在 text 內找 query 的所有出現位置（不分大小寫、不重疊），回 [{ start, end }]。
  // 用 RegExp 而非 toLowerCase + indexOf：少數字元轉小寫後長度會變，座標會錯位
  function findAll(text, query) {
    var out = [];
    if (!text || !query) return out;
    var re = new RegExp(escapeRe(query), 'gi');
    var m;
    while ((m = re.exec(text)) !== null) {
      if (m[0].length === 0) { re.lastIndex++; continue; }
      out.push({ start: m.index, end: m.index + m[0].length });
    }
    return out;
  }

  // 規劃把 text[start, end) 換成 replacement：回實際要刪的範圍與要寫入的文字
  //（範圍可能往外多吃一個空格、文字可能補上空格）。不改 text 本身
  function planReplace(text, start, end, replacement) {
    var s = start;
    var e = end;
    var mid = replacement;
    if (replacement === '') {
      // 刪除：兩側都是空格 → 收掉一個；剩下的單一空格若夾在兩個中文側之間也收掉
      if (isSpace(text[s - 1]) && isSpace(text[e])) {
        e += 1;
        if (isCjkSide(text[s - 2]) && isCjkSide(text[e])) s -= 1;
      }
      return { start: s, end: e, text: mid };
    }
    var repFirst = replacement[0];
    var repLast = replacement[replacement.length - 1];
    var prev = text[s - 1] || '';
    if (prev) {
      if (CJK_EDGE_RE.test(prev) && LATIN_EDGE_RE.test(repFirst)) {
        mid = ' ' + mid;
      } else if (isSpace(prev) && isCjkSide(repFirst) && isCjkSide(text[s - 2])) {
        s -= 1;
      }
    }
    var next = text[e] || '';
    if (next) {
      if (LATIN_EDGE_RE.test(repLast) && CJK_EDGE_RE.test(next)) {
        mid = mid + ' ';
      } else if (isSpace(next) && isCjkSide(repLast) && isCjkSide(text[e + 1])) {
        e += 1;
      }
    }
    return { start: s, end: e, text: mid };
  }

  // 純字串版全部取代（單元測試與規則比對用；DOM 版 replaceAllInRoot 走同一個
  // planReplace，逐處套用後往後找）。回 { text, count }
  function replaceAllInText(text, query, replacement) {
    var out = text || '';
    var count = 0;
    var from = 0;
    if (!query) return { text: out, count: 0 };
    for (var guard = 0; guard < 100000; guard++) {
      var hit = nextMatch(out, query, from);
      if (!hit) break;
      var plan = planReplace(out, hit.start, hit.end, replacement);
      out = out.slice(0, plan.start) + plan.text + out.slice(plan.end);
      count++;
      from = plan.start + plan.text.length;
    }
    return { text: out, count: count };
  }

  function nextMatch(text, query, from) {
    var re = new RegExp(escapeRe(query), 'gi');
    re.lastIndex = Math.max(0, from);
    var m = re.exec(text);
    if (!m || m[0].length === 0) return null;
    return { start: m.index, end: m.index + m[0].length };
  }

  // ─── DOM 層 ─────────────────────────────────────────

  // root 內的文字節點串成全文索引：{ nodes, starts, text }（starts[i] = nodes[i]
  // 在全文的起點）。<br> 在全文裡佔一個 '\n'（不屬於任何文字節點）：換行兩側的字
  // 不算相鄰，空格規則不會跨行誤判；搜尋詞來自單行輸入框、不含換行，命中與取代
  // 範圍都不會落進這個位置
  function buildIndex(root) {
    var doc = root.ownerDocument;
    var walker = doc.createTreeWalker(root, 5 /* NodeFilter.SHOW_ELEMENT | SHOW_TEXT */);
    var nodes = [];
    var starts = [];
    var text = '';
    var n;
    while ((n = walker.nextNode())) {
      if (n.nodeType === 1) {
        if (n.nodeName === 'BR') text += '\n';
        continue;
      }
      var p = n.parentNode;
      if (p && SKIP_TAGS[p.nodeName]) continue;
      if (!n.nodeValue) continue;
      nodes.push(n);
      starts.push(text.length);
      text += n.nodeValue;
    }
    return { nodes: nodes, starts: starts, text: text };
  }

  // 全文座標 → { i, offset }。atEnd=true 時位置落在節點交界歸前一個節點的尾端
  //（範圍終點用），否則歸後一個節點的開頭（範圍起點用）
  function locate(index, pos, atEnd) {
    var nodes = index.nodes;
    for (var i = 0; i < nodes.length; i++) {
      var a = index.starts[i];
      var b = a + nodes[i].nodeValue.length;
      if (atEnd ? (pos > a && pos <= b) : (pos >= a && pos < b)) return { i: i, offset: pos - a };
    }
    return null;
  }

  // 全文範圍 → DOM Range（標示命中 / 捲動定位用）
  function rangeFor(index, start, end) {
    var s = locate(index, start, false);
    var e = locate(index, end, true);
    if (!s || !e) return null;
    var r = index.nodes[0].ownerDocument.createRange();
    r.setStart(index.nodes[s.i], s.offset);
    r.setEnd(index.nodes[e.i], e.offset);
    return r;
  }

  // 把全文 [start, end) 換成 text：首節點寫入「頭 + text」、中間節點清空、
  // 尾節點留「尾」。新字落在命中起點所在的節點（繼承該處 inline 標記）
  function applyEdit(index, start, end, text) {
    if (start >= end) return false;
    var s = locate(index, start, false);
    var e = locate(index, end, true);
    if (!s || !e) return false;
    var sNode = index.nodes[s.i];
    var eNode = index.nodes[e.i];
    if (s.i === e.i) {
      var v = sNode.nodeValue;
      sNode.nodeValue = v.slice(0, s.offset) + text + v.slice(e.offset);
      return true;
    }
    var tail = eNode.nodeValue.slice(e.offset);
    sNode.nodeValue = sNode.nodeValue.slice(0, s.offset) + text;
    for (var i = s.i + 1; i < e.i; i++) index.nodes[i].nodeValue = '';
    eNode.nodeValue = tail;
    return true;
  }

  // root 內所有命中（全文座標）
  function findInRoot(root, query) {
    var index = buildIndex(root);
    return { index: index, matches: findAll(index.text, query) };
  }

  // 取代 root 內從全文位置 from 起的第一個命中。回 null（沒命中）或
  // { resumeAt }（取代後應從哪個全文位置繼續往後找——跳過剛寫入的新字，
  // 新字本身含搜尋詞時不會被再次命中）
  function replaceNextInRoot(root, query, replacement, from) {
    var index = buildIndex(root);
    var hit = nextMatch(index.text, query, from || 0);
    if (!hit) return null;
    var plan = planReplace(index.text, hit.start, hit.end, replacement);
    // 三段分開動手，由後往前（前面的座標不受後面改動影響）：
    //   1. 命中之後要收掉的空格  2. 命中本身換成新字  3. 命中之前要收掉的空格
    // 不合成一次「大範圍取代」：空格常在命中所屬 inline 標記的外面（例：
    // 「參考 <a>Gemini</a> 文件」），合併處理會把新字寫到 <a> 外、連結變空殼
    if (plan.end > hit.end) applyEdit(index, hit.end, plan.end, '');
    if (!applyEdit(index, hit.start, hit.end, plan.text)) return null;
    if (plan.start < hit.start) applyEdit(index, plan.start, hit.start, '');
    return { resumeAt: plan.start + plan.text.length };
  }

  // 取代 root 內全部命中，回取代處數
  function replaceAllInRoot(root, query, replacement) {
    var count = 0;
    var from = 0;
    for (var guard = 0; guard < 100000; guard++) {
      var r = replaceNextInRoot(root, query, replacement, from);
      if (!r) break;
      count++;
      from = r.resumeAt;
    }
    return count;
  }

  // ─── 命中導覽（多個 root 的搜尋 session）──────────────
  // 管「命中清單 + 當前第幾筆 + 命中標示 + 個別 / 全部取代」，網頁編輯模式與
  // 文件翻譯的 EPUB 預覽共用。不管 UI、不管復原 stack——取代函式把改動前的
  // innerHTML 交還呼叫端，由呼叫端決定怎麼記復原。
  //
  // 命中標示走 CSS Custom Highlight API（呼叫端的 CSS 提供 ::highlight(<name>) 規則）：
  // 只登記 Range、完全不改 DOM，不在譯文裡插標記元素。不支援該 API 的舊瀏覽器沒有
  // 底色標示，仍會捲到命中位置，搜尋取代本身不受影響
  //
  // opts.getRoots()：回目前可搜尋的 root 元素（文件順序）
  // opts.highlightNames：{ all, current }
  // opts.maxMatches：命中上限（預設 5000，防單字元搜尋在超長頁面卡住）
  function createDomFinder(opts) {
    var getRoots = opts.getRoots;
    var names = opts.highlightNames;
    var maxMatches = opts.maxMatches || 5000;
    var matches = [];   // [{ root, start, end, range }]（start / end = root 全文座標）
    var current = -1;

    function highlightSupported() {
      return typeof Highlight === 'function' && typeof CSS !== 'undefined' && !!CSS.highlights;
    }

    function paint() {
      if (!highlightSupported()) return;
      var all = new Highlight();
      var cur = new Highlight();
      cur.priority = 1;
      for (var i = 0; i < matches.length; i++) {
        if (matches[i].range) (i === current ? cur : all).add(matches[i].range);
      }
      CSS.highlights.set(names.all, all);
      CSS.highlights.set(names.current, cur);
    }

    function clearPaint() {
      if (!highlightSupported()) return;
      CSS.highlights.delete(names.all);
      CSS.highlights.delete(names.current);
    }

    function clear() {
      matches = [];
      current = -1;
      clearPaint();
    }

    // 重算命中。o.anchor = { root, pos }：當前命中落在該位置起的第一筆（取代後自動
    // 跳下一筆，後面沒有就繞回第一筆）；o.fromViewport：落在畫面目前位置起的第一筆
    //（輸入搜尋詞時）；都沒給 = 盡量停在原本的序號
    function recompute(query, o) {
      o = o || {};
      var prevIndex = current;
      matches = [];
      current = -1;
      if (query) {
        var roots = getRoots();
        outer: for (var r = 0; r < roots.length; r++) {
          var found = findInRoot(roots[r], query);
          for (var k = 0; k < found.matches.length; k++) {
            var m = found.matches[k];
            matches.push({
              root: roots[r], start: m.start, end: m.end,
              range: rangeFor(found.index, m.start, m.end)
            });
            if (matches.length >= maxMatches) break outer;
          }
        }
        if (matches.length > 0) {
          var idx = -1;
          if (o.anchor) {
            var anchorOrder = roots.indexOf(o.anchor.root);
            for (var i = 0; i < matches.length && idx === -1; i++) {
              var order = roots.indexOf(matches[i].root);
              if (order > anchorOrder || (order === anchorOrder && matches[i].start >= o.anchor.pos)) idx = i;
            }
            if (idx === -1) idx = 0;
          } else if (o.fromViewport) {
            for (var j = 0; j < matches.length && idx === -1; j++) {
              if (matches[j].root.getBoundingClientRect().bottom > 0) idx = j;
            }
            if (idx === -1) idx = 0;
          } else {
            idx = Math.min(Math.max(prevIndex, 0), matches.length - 1);
          }
          current = idx;
        }
      }
      paint();
    }

    function step(direction) {
      if (matches.length === 0) return;
      current = (current + direction + matches.length) % matches.length;
      paint();
    }

    // 把當前命中捲進可視範圍。limits.top / limits.bottom = 可視範圍的上下界（視窗
    // 座標，扣掉固定在畫面上的工具列）；已在範圍內就不動
    function reveal(limits) {
      var m = matches[current];
      if (!m || !m.range) return;
      var win = m.root.ownerDocument.defaultView;
      var top = (limits && limits.top) || 0;
      var bottom = (limits && limits.bottom) || win.innerHeight;
      function inView() {
        var r = m.range.getBoundingClientRect();
        return (r.width > 0 || r.height > 0) && r.top >= top + 8 && r.bottom <= bottom - 8;
      }
      if (inView()) return;
      var host = m.range.startContainer.parentElement;
      if (host) host.scrollIntoView({ block: 'center', inline: 'nearest' });
      if (inView()) return;
      // 段落比視窗高時 scrollIntoView 只對齊段落中心，命中可能還在畫面外——補捲差額
      var rect = m.range.getBoundingClientRect();
      if (rect.width > 0 || rect.height > 0) win.scrollBy(0, rect.top - (top + bottom) / 2);
    }

    // 個別取代：只換當前命中。回 null（沒有當前命中）或
    // { root, html, changed, anchor }——html = 改動前的 innerHTML（復原用），
    // anchor 交給 recompute 就會自動跳到下一筆。本函式不重算命中
    function replaceCurrent(query, replacement) {
      var m = matches[current];
      if (!m) return null;
      var html = m.root.innerHTML;
      var r = replaceNextInRoot(m.root, query, replacement, m.start);
      return {
        root: m.root,
        html: html,
        changed: !!r && m.root.innerHTML !== html,
        anchor: { root: m.root, pos: r ? r.resumeAt : m.end }
      };
    }

    // 全部取代。回 { count, items: [{ el, html }] }（items = 實際有改動的 root 與其
    // 改動前 innerHTML）。本函式不重算命中
    function replaceAll(query, replacement) {
      var roots = [];
      for (var i = 0; i < matches.length; i++) {
        if (roots.indexOf(matches[i].root) === -1) roots.push(matches[i].root);
      }
      var items = [];
      var count = 0;
      for (var k = 0; k < roots.length; k++) {
        var html = roots[k].innerHTML;
        var n = replaceAllInRoot(roots[k], query, replacement);
        if (n > 0 && roots[k].innerHTML !== html) {
          items.push({ el: roots[k], html: html });
          count += n;
        }
      }
      return { count: count, items: items };
    }

    function highlightSize(name) {
      return highlightSupported() && CSS.highlights.has(name) ? CSS.highlights.get(name).size : 0;
    }

    return {
      recompute: recompute,
      step: step,
      reveal: reveal,
      replaceCurrent: replaceCurrent,
      replaceAll: replaceAll,
      clear: clear,
      total: function () { return matches.length; },
      currentIndex: function () { return current; },
      highlightSupported: highlightSupported,
      // test hook：兩組標示各登記了幾個 Range
      _highlightSizes: function () {
        return { others: highlightSize(names.all), current: highlightSize(names.current) };
      }
    };
  }

  var api = {
    createDomFinder: createDomFinder,
    findAll: findAll,
    planReplace: planReplace,
    replaceAllInText: replaceAllInText,
    buildIndex: buildIndex,
    rangeFor: rangeFor,
    findInRoot: findInRoot,
    replaceNextInRoot: replaceNextInRoot,
    replaceAllInRoot: replaceAllInRoot
  };
  if (typeof window !== 'undefined') window.__SKEditFindReplace = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
