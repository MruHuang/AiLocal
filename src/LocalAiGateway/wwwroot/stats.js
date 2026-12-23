import {
  loadSettings, loadJson, saveJson, loadCatalog, loadModelInfo, isChatModel, hasCap, pickModel, modelLabel,
  streamChat, renderMarkdown, splitThink, copyText, downloadText, tokensPerSecond, markNav
} from './common.js';
import * as core from './stats-core.js';

var XLSX_URL = 'https://cdn.sheetjs.com/xlsx-0.20.3/package/dist/xlsx.full.min.js';
var XLSX_SRI = 'sha384-EnyY0/GSHQGSxSgMwaIPzSESbqoOLSexfnSMN2AP+39Ckmn92stwABZynq1JyzdT';
var STORE_MODEL = 'ailocal.statsModel';
var MAX_SERIES = 8;
var SVGNS = 'http://www.w3.org/2000/svg';

var state = {
  settings: loadSettings(),
  catalog: { models: [] },
  models: [],
  source: null,
  transpose: false,
  ds: null,
  stats: [],
  corr: [],
  catStats: [],
  selected: [],
  slots: {},
  indexMode: false,
  showLineTable: false,
  showYoyTable: false,
  showCatTable: false,
  yoyId: 0,
  measureId: 0,
  messages: [],
  transcript: '',
  controller: null
};
var els = {};

function byId(id) { return document.getElementById(id); }

function el(tag, className, text) {
  var e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined && text !== null) e.textContent = text;
  return e;
}

function svg(tag, attrs, text) {
  var e = document.createElementNS(SVGNS, tag);
  Object.keys(attrs || {}).forEach(function (k) { e.setAttribute(k, attrs[k]); });
  if (text !== undefined) e.textContent = text;
  return e;
}

function cssVar(name) {
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
}

function palette() {
  var colors = [];
  for (var i = 1; i <= 8; i++) colors.push(cssVar('--chart-' + i));
  return {
    series: colors, pos: cssVar('--chart-pos'), neg: cssVar('--chart-neg'), grid: cssVar('--chart-grid'),
    axis: cssVar('--chart-axis'), ink: cssVar('--text'), ink2: cssVar('--muted'), surface: cssVar('--panel')
  };
}

// ---------- 讀取資料 ----------

function loadXlsxLib() {
  if (window.XLSX) return Promise.resolve(window.XLSX);
  return new Promise(function (resolve, reject) {
    var s = document.createElement('script');
    s.src = XLSX_URL;
    s.integrity = XLSX_SRI;
    s.crossOrigin = 'anonymous';
    s.onload = function () { resolve(window.XLSX); };
    s.onerror = function () { reject(new Error('無法載入 Excel 讀取元件（需要網路連線到 cdn.sheetjs.com）；也可以在 Excel 另存成 CSV 再上傳')); };
    document.head.appendChild(s);
  });
}

/** Excel 預設日期格式顯示成 m/d/yy，轉成 yyyy-mm-dd 才判斷得出期間。 */
function fixUsDates(rows) {
  return rows.map(function (r) {
    return r.map(function (c) {
      var m = /^(\d{1,2})\/(\d{1,2})\/(\d{2})$/.exec(String(c).trim());
      if (!m) return c;
      return '20' + m[3] + '-' + m[1].padStart(2, '0') + '-' + m[2].padStart(2, '0');
    });
  });
}

function sheetRows(XLSX, wb, name) {
  var rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: false, defval: '', blankrows: false, dateNF: 'yyyy-mm-dd' });
  return fixUsDates(rows);
}

function readFile(file) {
  if (file.size > 50 * 1024 * 1024) { alert('檔案超過 50MB，請先篩選需要分析的部分'); return; }
  var isExcel = /\.(xlsx|xls|xlsm|ods)$/i.test(file.name);
  file.arrayBuffer().then(function (buf) {
    if (!isExcel) {
      var dec = core.decodeText(new Uint8Array(buf));
      var delim = /\.tsv$/i.test(file.name) ? '\t' : core.detectDelimiter(dec.text);
      setSource({ name: file.name, rows: core.parseCsv(dec.text, delim), info: dec.encoding + '，' + delimName(delim) });
      return;
    }
    els.dataInfo.textContent = '載入 Excel 讀取元件…';
    els.dataInfoBar.hidden = false;
    return loadXlsxLib().then(function (XLSX) {
      var wb = XLSX.read(buf, { type: 'array' });
      var rowsOf = {};
      var names = wb.SheetNames.filter(function (n) { rowsOf[n] = sheetRows(XLSX, wb, n); return rowsOf[n].length > 1; });
      if (!names.length) throw new Error('活頁簿中沒有資料');
      // 先開第一張分析得出結果的工作表（略過封面、說明頁）
      var first = names.find(function (n) { return core.analyzeTable(rowsOf[n], {}).kind !== 'empty'; }) || names[0];
      setSource({ name: file.name, rows: rowsOf[first], info: 'Excel', workbook: wb, sheets: names, sheet: first, XLSX: XLSX });
    });
  }).catch(function (err) { alert(err.message); });
}

function delimName(d) {
  return d === '\t' ? 'Tab 分隔' : d === ',' ? '逗號分隔' : d === ';' ? '分號分隔' : '直線分隔';
}

function setSource(src) {
  state.source = src;
  state.transpose = false;
  els.btnTranspose.setAttribute('aria-pressed', 'false');
  els.selSheet.hidden = els.lblSheet.hidden = !src.sheets || src.sheets.length < 2;
  if (src.sheets) {
    els.selSheet.innerHTML = '';
    src.sheets.forEach(function (n) { els.selSheet.appendChild(new Option(n, n)); });
    els.selSheet.value = src.sheet;
  }
  analyze();
}

function sampleData() {
  // 虛構的零售資料：趨勢＋季節性＋雜訊，用來體驗功能
  var seed = 7;
  function rnd() { seed = (seed * 16807) % 2147483647; return seed / 2147483647 - 0.5; }
  var season = [0.92, 0.85, 0.95, 0.97, 1.0, 0.98, 1.02, 1.04, 0.96, 1.01, 1.08, 1.22];
  var rows = [['範例資料（虛構）：某零售業月營運資料'],
    ['年月', '門市營收（萬元）', '線上營收（萬元）', '來客數（人次）', '客單價（元）', '退貨率(%)']];
  for (var i = 0; i < 42; i++) {
    var y = 2021 + Math.floor(i / 12);
    var m = i % 12 + 1;
    var store = (820 + i * 4) * season[m - 1] * (1 + rnd() * 0.04) * (i === 27 ? 0.78 : 1);
    var online = (210 + i * 9) * season[m - 1] * (1 + rnd() * 0.06);
    var visits = store * 10000 / (1150 + i * 3);
    rows.push([(y - 1911) + '年' + m + '月', store.toFixed(1), online.toFixed(1), Math.round(visits).toLocaleString('en-US'),
      Math.round(store * 10000 / visits).toString(), (2.4 + rnd() * 0.6 + (i > 30 ? 0.5 : 0)).toFixed(2)]);
  }
  rows.push(['資料來源：範例資料，僅供測試']);
  rows.push(['說明：112年4月門市營收受店面整修影響。']);
  setSource({ name: '範例資料', rows: rows, info: '內建範例' });
}

// ---------- 分析 ----------

function analyze() {
  var ds = core.analyzeTable(state.source.rows, { transpose: state.transpose });
  state.ds = ds;
  state.messages = [];
  state.transcript = '';
  els.report.innerHTML = '';
  els.reportActions.hidden = true;
  els.followForm.hidden = true;
  els.aiNote.textContent = '';
  renderWarnings(ds);
  els.dataInfoBar.hidden = false;

  if (ds.kind === 'empty') {
    els.dataInfo.textContent = state.source.name + (state.source.sheet ? '（' + state.source.sheet + '）' : '') + '：無法分析';
    els.results.hidden = true;
    return;
  }
  if (ds.kind === 'timeseries') {
    state.stats = ds.series.map(function (s) { return core.seriesStats(s, ds.periods, ds.freq); });
    state.corr = core.correlations(ds);
    state.catStats = [];
    state.selected = defaultSelection(ds);
    state.slots = {};
    state.selected.forEach(assignSlot);
    state.yoyId = ds.series[0].id;
    var p0 = ds.periods[0];
    var p1 = ds.periods[ds.periods.length - 1];
    els.dataInfo.textContent = (ds.title || state.source.name) + '：' + core.FREQ_NAMES[ds.freq] + '資料 ' + p0.label + ' ～ ' +
      p1.label + '（' + ds.periods.length + ' 期）、' + ds.series.length + ' 個指標' + (ds.unit ? '，單位：' + ds.unit : '') +
      '｜' + state.source.info;
  } else {
    state.stats = [];
    state.corr = [];
    state.catStats = ds.measures.map(function (m) { return core.categoricalStats(ds, m); });
    state.measureId = 0;
    els.dataInfo.textContent = (ds.title || state.source.name) + '：類別資料，' + ds.categories.length + ' 個「' + ds.labelHeader +
      '」、' + ds.measures.length + ' 個數值欄位' + (ds.unit ? '，單位：' + ds.unit : '') + '｜' + state.source.info;
  }
  els.results.hidden = false;
  renderAll();
}

/** 單位鍵：比率類一律算 %。 */
function unitKey(s) { return s.isRate ? '%' : s.unit || ''; }

function magnitude(s) {
  return s.values.reduce(function (m, v) { return v === null ? m : Math.max(m, Math.abs(v)); }, 0);
}

/** 預設勾選第一個指標，以及和它同單位、規模差不到 10 倍的指標（最多 4 個）：一張圖不混不同單位。 */
function defaultSelection(ds) {
  var first = ds.series[0];
  var m0 = magnitude(first);
  var close = function (s) { var m = magnitude(s); return m0 && m ? Math.max(m, m0) / Math.min(m, m0) <= 10 : m === m0; };
  return ds.series.filter(function (s, i) { return i === 0 || (unitKey(s) === unitKey(first) && close(s)); })
    .slice(0, 4).map(function (s) { return s.id; });
}

/** 已勾選的指標單位不同或規模差很多：原始值畫在同一軸上，小的會被壓扁。 */
function mixedScale(list) {
  if (list.length < 2) return false;
  var units = {};
  list.forEach(function (s) { units[unitKey(s)] = true; });
  var mags = list.map(magnitude).filter(function (m) { return m > 0; });
  return Object.keys(units).length > 1 || (mags.length > 1 && Math.max.apply(null, mags) / Math.min.apply(null, mags) > 10);
}

function setIndexMode(on) {
  state.indexMode = on;
  setPressed(els.btnRaw, !on);
  setPressed(els.btnIndex, on);
  drawCharts();
}

function assignSlot(id) {
  if (state.slots[id] !== undefined) return;
  var used = Object.keys(state.slots).map(function (k) { return state.slots[k]; });
  // 顏色跟著指標走：前 8 個指標固定用自己的顏色，之後的指標用空著的顏色
  if (id < MAX_SERIES && used.indexOf(id) < 0) { state.slots[id] = id; return; }
  for (var s = 0; s < MAX_SERIES; s++) if (used.indexOf(s) < 0) { state.slots[id] = s; return; }
}

function renderWarnings(ds) {
  els.warnings.innerHTML = '';
  (ds.warnings || []).forEach(function (w) { els.warnings.appendChild(el('li', 'warn', w)); });
  (ds.notes || []).slice(0, 6).forEach(function (n) { els.warnings.appendChild(el('li', '', '附註：' + n)); });
}

function renderAll() {
  var ts = state.ds.kind === 'timeseries';
  els.tsControls.hidden = !ts;
  els.lineWrap.hidden = !ts;
  els.lineLegend.hidden = !ts;
  els.lineTable.hidden = !ts || !state.showLineTable;
  els.catBlock.hidden = ts;
  els.corrBlock.hidden = !ts || !state.corr.length;
  if (ts) {
    renderPicker();
    var hasYoy = state.stats.some(function (st) { return st.yoySeries && st.yoySeries.length; });
    els.yoyBlock.hidden = !hasYoy;
    els.selYoy.innerHTML = '';
    state.ds.series.forEach(function (s, i) {
      if (state.stats[i].yoySeries && state.stats[i].yoySeries.length) els.selYoy.appendChild(new Option(s.name, String(s.id)));
    });
    if (hasYoy) {
      if (!els.selYoy.querySelector('option[value="' + state.yoyId + '"]')) state.yoyId = Number(els.selYoy.options[0].value);
      els.selYoy.value = String(state.yoyId);
    }
  } else {
    els.yoyBlock.hidden = true;
    els.selMeasure.innerHTML = '';
    state.ds.measures.forEach(function (m) { els.selMeasure.appendChild(new Option(m.name, String(m.id))); });
    els.selMeasure.value = String(state.measureId);
  }
  renderKpis();
  renderSummary();
  renderStatsTable();
  renderCorr();
  drawCharts();
}

function seriesById(id) {
  return state.ds.series.find(function (s) { return s.id === id; });
}

function unitFor(s) {
  if (s.isRate) return /%/.test(s.name) ? '' : '%';
  return s.unit || '';
}

function renderPicker() {
  els.seriesPicker.innerHTML = '';
  state.ds.series.slice(0, 60).forEach(function (s) {
    var lab = el('label', 'check');
    var cb = el('input');
    cb.type = 'checkbox';
    cb.checked = state.selected.indexOf(s.id) >= 0;
    cb.addEventListener('change', function () {
      if (cb.checked) {
        if (state.selected.length >= MAX_SERIES) {
          cb.checked = false;
          alert('一次最多顯示 ' + MAX_SERIES + ' 個指標，請先取消其他指標');
          return;
        }
        state.selected.push(s.id);
        state.selected.sort(function (a, b) { return a - b; });
        assignSlot(s.id);
      } else {
        state.selected = state.selected.filter(function (x) { return x !== s.id; });
        delete state.slots[s.id];
      }
      renderPicker();
      renderKpis();
      drawCharts();
    });
    lab.appendChild(cb);
    if (cb.checked) {
      var key = el('span', 'swatch');
      key.style.background = palette().series[state.slots[s.id]];
      lab.appendChild(key);
    }
    lab.appendChild(document.createTextNode(s.name));
    els.seriesPicker.appendChild(lab);
  });
  if (state.ds.series.length > 60) els.seriesPicker.appendChild(el('p', 'muted small', '指標太多，只列出前 60 個'));
}

// ---------- 重點數字與摘要 ----------

function kpi(title, value, sub, lines) {
  var d = el('div', 'kpi');
  d.appendChild(el('div', 'kpi-title', title));
  d.appendChild(el('div', 'kpi-value', value));
  if (sub) d.appendChild(el('div', 'muted small', sub));
  (lines || []).forEach(function (l) { if (l) d.appendChild(el('div', 'kpi-delta', l)); });
  return d;
}

function arrow(c, isRate) {
  if (!c) return '';
  var v = isRate || c.pct === null ? c.abs : c.pct;
  return (v > 0 ? '▲ ' : v < 0 ? '▼ ' : '');
}

function renderKpis() {
  els.kpis.innerHTML = '';
  var ds = state.ds;
  if (ds.kind === 'timeseries') {
    var ids = state.selected.slice(0, 4);
    ds.series.forEach(function (x) { if (ids.length < 4 && ids.indexOf(x.id) < 0) ids.push(x.id); });
    ids.sort(function (a, b) { return a - b; }).forEach(function (id) {
      var s = seriesById(id);
      var st = state.stats[ds.series.indexOf(s)];
      if (!st.n) return;
      var u = unitFor(s);
      els.kpis.appendChild(kpi(s.name, core.fmt(st.last.value) + (u ? ' ' + u : ''), st.last.label, [
        st.pop ? '較上期 ' + arrow(st.pop, s.isRate) + core.fmtChange(st.pop, s.isRate) : '',
        st.yoy ? '較去年同期 ' + arrow(st.yoy, s.isRate) + core.fmtChange(st.yoy, s.isRate) : '',
        st.cagr !== undefined && st.spanYears >= 2 ? '年複合成長率 ' + core.fmtPct(st.cagr) : ''
      ]));
    });
  } else {
    var m = ds.measures[state.measureId];
    var cs = state.catStats[state.measureId];
    if (!cs.n) return;
    els.kpis.appendChild(kpi(m.name + '：項目數', String(cs.n), ds.labelHeader));
    if (cs.total !== undefined) els.kpis.appendChild(kpi('合計', core.fmt(cs.total), '平均 ' + core.fmt(cs.mean)));
    else els.kpis.appendChild(kpi('平均', core.fmt(cs.mean), '中位數 ' + core.fmt(cs.median)));
    els.kpis.appendChild(kpi('最高', core.fmt(cs.items[0].value), cs.items[0].label));
    els.kpis.appendChild(kpi('最低', core.fmt(cs.items[cs.items.length - 1].value), cs.items[cs.items.length - 1].label));
    if (cs.top3Share !== undefined) els.kpis.appendChild(kpi('前三名占比', cs.top3Share.toFixed(1) + '%', 'HHI ' + cs.hhi.toFixed(0)));
  }
}

function categoricalSentence(m, cs) {
  if (!cs.n) return m.name + '：沒有資料。';
  var top = cs.items[0];
  var bottom = cs.items[cs.items.length - 1];
  var t = m.name + '：共 ' + cs.n + ' 項';
  if (cs.total !== undefined) t += '，合計 ' + core.fmt(cs.total);
  t += '；最高為 ' + top.label + '（' + core.fmt(top.value) + (top.share !== undefined ? '，占 ' + top.share.toFixed(1) + '%' : '') + '）';
  t += '，最低為 ' + bottom.label + '（' + core.fmt(bottom.value) + '）';
  t += '；平均 ' + core.fmt(cs.mean) + '、中位數 ' + core.fmt(cs.median) + '。';
  if (cs.top3Share !== undefined) t += '前三名合計占 ' + cs.top3Share.toFixed(1) + '%。';
  if (cs.totalRow && cs.totalDiff) t += '表中「' + cs.totalRow.label + '」與各項加總相差 ' + core.fmtSigned(cs.totalDiff) + '，請確認是否有未列出的項目。';
  return t;
}

function renderSummary() {
  els.summaryList.innerHTML = '';
  var ds = state.ds;
  if (ds.kind === 'timeseries') {
    ds.series.slice(0, 12).forEach(function (s, i) {
      els.summaryList.appendChild(el('li', '', core.describeSeries(s, state.stats[i], unitFor(s))));
    });
  } else {
    ds.measures.forEach(function (m, i) { els.summaryList.appendChild(el('li', '', categoricalSentence(m, state.catStats[i]))); });
  }
}

function table(headers, rows, caption, textCols) {
  textCols = textCols || 1;
  var t = el('table', 'data-table');
  if (caption) t.appendChild(el('caption', 'sr-only', caption));
  var thead = el('thead');
  var tr = el('tr');
  headers.forEach(function (h, i) {
    var th = el('th', i >= textCols ? 'num' : '', h);
    th.scope = 'col';
    tr.appendChild(th);
  });
  thead.appendChild(tr);
  t.appendChild(thead);
  var tbody = el('tbody');
  rows.forEach(function (r) {
    var row = el('tr');
    r.forEach(function (c, i) {
      var cell = i === 0 ? el('th', '', c) : el('td', i >= textCols ? 'num' : '', c);
      if (i === 0) cell.scope = 'row';
      row.appendChild(cell);
    });
    tbody.appendChild(row);
  });
  t.appendChild(tbody);
  return t;
}

function renderStatsTable() {
  var ds = state.ds;
  els.statsTable.innerHTML = '';
  if (ds.kind === 'timeseries') {
    var rows = ds.series.map(function (s, i) {
      var st = state.stats[i];
      if (!st.n) return [s.name, '0', '—', '—', '—', '—', '—', '—', '—', '—', '—', '—'];
      return [
        s.name + (s.isRate ? '（比率）' : ''), String(st.n), core.fmt(st.last.value) + '（' + st.last.label + '）',
        st.pop ? core.fmtChange(st.pop, s.isRate) : '—', st.yoy ? core.fmtChange(st.yoy, s.isRate) : '—',
        st.cagr !== undefined ? core.fmtPct(st.cagr) : '—', core.fmt(st.mean), core.fmt(st.median), core.fmt(st.std),
        core.fmt(st.min) + '（' + st.minAt + '）', core.fmt(st.max) + '（' + st.maxAt + '）',
        st.trend ? core.fmtSigned(st.trend.perYear) + '（R² ' + st.trend.r2.toFixed(2) + '）' : '—'
      ];
    });
    els.statsTable.appendChild(table(['指標', '期數', '最新', '較上期', '較去年同期', '年複合成長率', '平均', '中位數',
      '標準差', '最低', '最高', '趨勢／年'], rows, '各指標統計摘要'));
  } else {
    var crow = ds.measures.map(function (m, i) {
      var cs = state.catStats[i];
      if (!cs.n) return [m.name, '0', '—', '—', '—', '—', '—', '—', '—'];
      return [m.name, String(cs.n), cs.total !== undefined ? core.fmt(cs.total) : '—', core.fmt(cs.mean), core.fmt(cs.median),
        core.fmt(cs.std), cs.items[0].label + ' ' + core.fmt(cs.items[0].value),
        cs.items[cs.items.length - 1].label + ' ' + core.fmt(cs.items[cs.items.length - 1].value),
        cs.top3Share !== undefined ? cs.top3Share.toFixed(1) + '%' : '—'];
    });
    els.statsTable.appendChild(table(['欄位', '項目數', '合計', '平均', '中位數', '標準差', '最高', '最低', '前三名占比'], crow, '各欄位統計摘要'));
  }
}

function renderCorr() {
  els.corrTable.innerHTML = '';
  if (!state.corr.length) return;
  els.corrTable.appendChild(table(['指標 A', '指標 B', '期數', 'r（水準值）', 'r（每期變動）'], state.corr.map(function (c) {
    return [c.a, c.b, String(c.n), c.r.toFixed(2), c.rChange === null ? '—' : c.rChange.toFixed(2)];
  }), '指標兩兩之間的相關係數', 2));
}

// ---------- 圖表 ----------

function niceTicks(min, max, count) {
  if (min === max) { min -= 1; max += 1; }
  var span = max - min;
  var step = Math.pow(10, Math.floor(Math.log10(span / count)));
  var err = span / count / step;
  if (err >= 7.5) step *= 10; else if (err >= 3.5) step *= 5; else if (err >= 1.5) step *= 2;
  var lo = Math.floor(min / step) * step;
  var hi = Math.ceil(max / step) * step;
  var ticks = [];
  for (var v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v / step) * step);
  return { lo: lo, hi: hi, ticks: ticks, step: step };
}

function shorten(text, n) {
  return text.length > n ? text.slice(0, n - 1) + '…' : text;
}

function showTooltip(x, y, build) {
  var tip = els.tooltip;
  tip.innerHTML = '';
  build(tip);
  tip.hidden = false;
  var w = tip.offsetWidth;
  var h = tip.offsetHeight;
  var left = x + 14;
  if (left + w > window.innerWidth - 8) left = x - w - 14;
  var top = Math.min(Math.max(8, y - h / 2), window.innerHeight - h - 8);
  tip.style.left = Math.max(8, left) + 'px';
  tip.style.top = top + 'px';
}

function hideTooltip() { els.tooltip.hidden = true; }

function tipRow(tip, color, value, name, dash) {
  var row = el('div', 'tip-row');
  var key = svg('svg', { width: 16, height: 8, 'aria-hidden': 'true' });
  key.appendChild(svg('line', { x1: 0, y1: 4, x2: 16, y2: 4, stroke: color, 'stroke-width': dash ? 6 : 2 }));
  row.appendChild(key);
  row.appendChild(el('strong', '', value));
  row.appendChild(el('span', 'muted', name));
  tip.appendChild(row);
}

/** 讓圖表可以用滑鼠與鍵盤（左右鍵）逐期檢視。 */
function bindIndexHover(root, overlay, count, xOf, onShow, onHide) {
  var current = -1;
  // SVG 可能被 CSS 縮放：螢幕座標換算成 viewBox 座標
  function scale() {
    var rect = root.getBoundingClientRect();
    return { rect: rect, k: rect.width ? root.viewBox.baseVal.width / rect.width : 1 };
  }
  function screenX(i) {
    var sc = scale();
    return sc.rect.left + xOf(i) / sc.k;
  }
  function nearest(clientX) {
    var sc = scale();
    var px = (clientX - sc.rect.left) * sc.k;
    var best = 0;
    for (var i = 1; i < count; i++) if (Math.abs(xOf(i) - px) < Math.abs(xOf(best) - px)) best = i;
    return best;
  }
  function show(i, cx, cy) {
    current = i;
    onShow(i, cx, cy);
  }
  overlay.addEventListener('pointermove', function (e) { show(nearest(e.clientX), e.clientX, e.clientY); });
  overlay.addEventListener('pointerleave', function () { current = -1; onHide(); });
  root.addEventListener('focus', function () {
    var i = current < 0 ? count - 1 : current;
    show(i, screenX(i), root.getBoundingClientRect().top + 40);
  });
  root.addEventListener('blur', function () { onHide(); });
  root.addEventListener('keydown', function (e) {
    var i = current < 0 ? count - 1 : current;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') i = Math.min(count - 1, i + 1);
    else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') i = Math.max(0, i - 1);
    else if (e.key === 'Home') i = 0;
    else if (e.key === 'End') i = count - 1;
    else if (e.key === 'Escape') { onHide(); return; } else return;
    e.preventDefault();
    show(i, screenX(i), root.getBoundingClientRect().top + 40);
  });
}

function announce(text) {
  els.liveChart.textContent = text;
}

function drawLine() {
  var wrap = els.lineWrap;
  wrap.innerHTML = '';
  els.lineLegend.innerHTML = '';
  var ds = state.ds;
  var pal = palette();
  var visible = state.selected.map(seriesById).filter(Boolean);
  if (!visible.length) { wrap.appendChild(el('p', 'muted', '請勾選要顯示的指標')); return; }

  var skipped = [];
  var lines = visible.map(function (s) {
    var vals = s.values;
    if (state.indexMode) {
      var base = vals.find(function (v) { return v !== null; });
      if (!base || base <= 0) { skipped.push(s.name); return null; }
      vals = vals.map(function (v) { return v === null ? null : v / base * 100; });
    }
    return { s: s, vals: vals, color: pal.series[state.slots[s.id]] };
  }).filter(Boolean);
  if (skipped.length) wrap.appendChild(el('p', 'muted small', '第一期不是正數，無法指數化：' + skipped.join('、')));
  if (!lines.length) return;
  if (!state.indexMode && mixedScale(visible)) {
    var hint = el('p', 'muted small chart-hint', '勾選的指標單位或規模差很多，數值小的線會被壓扁。');
    var btnHint = el('button', 'btn small-btn', '改用指數化比較走勢');
    btnHint.type = 'button';
    btnHint.addEventListener('click', function () { setIndexMode(true); });
    hint.appendChild(btnHint);
    wrap.appendChild(hint);
  }

  var n = ds.periods.length;
  var W = Math.max(320, wrap.clientWidth || 800);
  var H = W < 600 ? 260 : 320;
  var direct = lines.length >= 2 && lines.length <= 4 && W >= 600;
  var M = { l: 64, r: direct ? 120 : 20, t: 12, b: 34 };
  var pw = W - M.l - M.r;
  var ph = H - M.t - M.b;
  var all = [];
  lines.forEach(function (l) { l.vals.forEach(function (v) { if (v !== null) all.push(v); }); });
  var mn = Math.min.apply(null, all);
  var mx = Math.max.apply(null, all);
  var pad = (mx - mn) * 0.05 || Math.abs(mx) * 0.05 || 1;
  var sc = niceTicks(mn >= 0 ? Math.max(0, mn - pad) : mn - pad, mx <= 0 ? Math.min(0, mx + pad) : mx + pad, 5);
  function X(i) { return M.l + (n === 1 ? pw / 2 : i * pw / (n - 1)); }
  function Y(v) { return M.t + ph - (v - sc.lo) / (sc.hi - sc.lo) * ph; }

  var names = lines.map(function (l) { return l.s.name; }).join('、');
  var root = svg('svg', { width: W, height: H, viewBox: '0 0 ' + W + ' ' + H, tabindex: '0', role: 'img',
    'aria-label': '折線圖：' + names + (state.indexMode ? '（指數化，第一期 = 100）' : '') + '，共 ' + n + ' 期。可用左右方向鍵逐期檢視數值。' });
  sc.ticks.forEach(function (t) {
    root.appendChild(svg('line', { x1: M.l, x2: W - M.r, y1: Y(t), y2: Y(t), stroke: pal.grid, 'stroke-width': 1 }));
    root.appendChild(svg('text', { x: M.l - 8, y: Y(t) + 4, 'text-anchor': 'end', 'font-size': 12, fill: pal.ink2 }, core.fmt(t)));
  });
  root.appendChild(svg('line', { x1: M.l, x2: W - M.r, y1: M.t + ph, y2: M.t + ph, stroke: pal.axis, 'stroke-width': 1 }));
  var every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(pw / 78))));
  for (var i = 0; i < n; i += every) {
    var anchor = i === 0 && n > 1 ? 'start' : 'middle';
    root.appendChild(svg('text', { x: X(i), y: H - 12, 'text-anchor': anchor, 'font-size': 12, fill: pal.ink2 }, shorten(ds.periods[i].label, 12)));
  }

  lines.forEach(function (l) {
    var d = '';
    var pen = false;
    l.vals.forEach(function (v, k) {
      if (v === null) { pen = false; return; }
      d += (pen ? 'L' : 'M') + X(k).toFixed(1) + ' ' + Y(v).toFixed(1);
      var prevNull = k === 0 || l.vals[k - 1] === null;
      var nextNull = k === n - 1 || l.vals[k + 1] === null;
      if (prevNull && nextNull) root.appendChild(svg('circle', { cx: X(k), cy: Y(v), r: 3, fill: l.color }));
      pen = true;
    });
    root.appendChild(svg('path', { d: d, fill: 'none', stroke: l.color, 'stroke-width': 2, 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }));
  });

  // 少於 5 條線時，在線尾直接標示名稱（避免重疊）
  if (direct) {
    var ends = lines.map(function (l) {
      var k = l.vals.length - 1;
      while (k >= 0 && l.vals[k] === null) k--;
      return { l: l, k: k, y: k >= 0 ? Y(l.vals[k]) : null };
    }).filter(function (e) { return e.y !== null; }).sort(function (a, b) { return a.y - b.y; });
    for (var e = 1; e < ends.length; e++) if (ends[e].y - ends[e - 1].y < 15) ends[e].y = ends[e - 1].y + 15;
    ends.forEach(function (end) {
      root.appendChild(svg('text', { x: X(end.k) + 8, y: end.y + 4, 'font-size': 12, fill: pal.ink }, shorten(end.l.s.name, 9)));
    });
  }

  var cross = svg('line', { y1: M.t, y2: M.t + ph, stroke: pal.ink2, 'stroke-width': 1, visibility: 'hidden' });
  root.appendChild(cross);
  var dots = lines.map(function (l) {
    var c = svg('circle', { r: 4.5, fill: l.color, stroke: pal.surface, 'stroke-width': 2, visibility: 'hidden' });
    root.appendChild(c);
    return c;
  });
  var overlay = svg('rect', { x: M.l - 6, y: M.t, width: pw + 12, height: ph, fill: 'transparent' });
  root.appendChild(overlay);
  wrap.appendChild(root);

  bindIndexHover(root, overlay, n, X, function (k, cx, cy) {
    cross.setAttribute('x1', X(k));
    cross.setAttribute('x2', X(k));
    cross.setAttribute('visibility', 'visible');
    var spoken = [ds.periods[k].label];
    showTooltip(cx, cy, function (tip) {
      tip.appendChild(el('div', 'tip-head', ds.periods[k].label));
      lines.forEach(function (l, j) {
        var v = l.vals[k];
        var orig = l.s.values[k];
        if (v === null) { dots[j].setAttribute('visibility', 'hidden'); tipRow(tip, l.color, '—', l.s.name); return; }
        dots[j].setAttribute('cx', X(k));
        dots[j].setAttribute('cy', Y(v));
        dots[j].setAttribute('visibility', 'visible');
        var text = state.indexMode ? core.fmt(v, 1) + '（' + core.fmt(orig) + '）' : core.fmt(v);
        tipRow(tip, l.color, text, l.s.name);
        spoken.push(l.s.name + ' ' + text);
      });
    });
    announce(spoken.join('，'));
  }, function () {
    cross.setAttribute('visibility', 'hidden');
    dots.forEach(function (d) { d.setAttribute('visibility', 'hidden'); });
    hideTooltip();
  });

  // 圖例（兩條線以上）
  if (lines.length >= 2) {
    lines.forEach(function (l) {
      var item = el('span', 'legend-item');
      var key = svg('svg', { width: 18, height: 10, 'aria-hidden': 'true' });
      key.appendChild(svg('line', { x1: 0, y1: 5, x2: 18, y2: 5, stroke: l.color, 'stroke-width': 2 }));
      item.appendChild(key);
      item.appendChild(document.createTextNode(l.s.name));
      els.lineLegend.appendChild(item);
    });
  }

  // 表格檢視
  els.lineTable.innerHTML = '';
  if (state.showLineTable) {
    els.lineTable.appendChild(table([ds.periodHeader || '期間'].concat(lines.map(function (l) { return l.s.name; })),
      ds.periods.map(function (p, k) {
        return [p.label].concat(lines.map(function (l) { return l.vals[k] === null ? '—' : core.fmt(l.vals[k], state.indexMode ? 1 : undefined); }));
      }), '折線圖資料'));
  }
}

function barPath(x, w, y0, y1, r) {
  r = Math.min(r, w / 2, Math.abs(y1 - y0));
  if (y1 <= y0) {
    return 'M' + x + ' ' + y0 + 'V' + (y1 + r) + 'Q' + x + ' ' + y1 + ' ' + (x + r) + ' ' + y1 + 'H' + (x + w - r) +
      'Q' + (x + w) + ' ' + y1 + ' ' + (x + w) + ' ' + (y1 + r) + 'V' + y0 + 'Z';
  }
  return 'M' + x + ' ' + y0 + 'V' + (y1 - r) + 'Q' + x + ' ' + y1 + ' ' + (x + r) + ' ' + y1 + 'H' + (x + w - r) +
    'Q' + (x + w) + ' ' + y1 + ' ' + (x + w) + ' ' + (y1 - r) + 'V' + y0 + 'Z';
}

function drawYoy() {
  var wrap = els.yoyWrap;
  wrap.innerHTML = '';
  els.yoyTable.innerHTML = '';
  if (els.yoyBlock.hidden) return;
  var ds = state.ds;
  var s = seriesById(state.yoyId);
  var st = state.stats[ds.series.indexOf(s)];
  var data = st.yoySeries.slice(-48);
  var unit = s.isRate ? ' 個百分點' : '%';
  els.hYoy.textContent = (ds.freq === 'Y' ? '年增率' : '與去年同期比較') + (s.isRate ? '（差距，百分點）' : '（%）') +
    (st.yoySeries.length > 48 ? '：最近 48 期' : '');
  if (!data.length) return;
  var pal = palette();
  var n = data.length;
  var W = Math.max(320, wrap.clientWidth || 800);
  var H = 240;
  var M = { l: 64, r: 16, t: 12, b: 34 };
  var pw = W - M.l - M.r;
  var ph = H - M.t - M.b;
  var vals = data.map(function (d) { return d.value; });
  var sc = niceTicks(Math.min(0, Math.min.apply(null, vals)), Math.max(0, Math.max.apply(null, vals)), 5);
  var step = pw / n;
  var bw = Math.max(2, Math.min(24, step - 2));
  function X(i) { return M.l + step * i + step / 2; }
  function Y(v) { return M.t + ph - (v - sc.lo) / (sc.hi - sc.lo) * ph; }

  var root = svg('svg', { width: W, height: H, viewBox: '0 0 ' + W + ' ' + H, tabindex: '0', role: 'img',
    'aria-label': s.name + ' 與去年同期比較的長條圖，共 ' + n + ' 期，正值向上、負值向下。可用左右方向鍵逐期檢視。' });
  sc.ticks.forEach(function (t) {
    root.appendChild(svg('line', { x1: M.l, x2: W - M.r, y1: Y(t), y2: Y(t), stroke: pal.grid, 'stroke-width': 1 }));
    root.appendChild(svg('text', { x: M.l - 8, y: Y(t) + 4, 'text-anchor': 'end', 'font-size': 12, fill: pal.ink2 },
      core.fmt(t, 1) + (s.isRate ? '' : '%')));
  });
  var bars = data.map(function (d, i) {
    var b = svg('path', { d: barPath(X(i) - bw / 2, bw, Y(0), Y(d.value), 4), fill: d.value >= 0 ? pal.pos : pal.neg });
    root.appendChild(b);
    return b;
  });
  root.appendChild(svg('line', { x1: M.l, x2: W - M.r, y1: Y(0), y2: Y(0), stroke: pal.axis, 'stroke-width': 1 }));
  var every = Math.max(1, Math.ceil(n / Math.max(2, Math.floor(pw / 78))));
  for (var i = 0; i < n; i += every) {
    root.appendChild(svg('text', { x: X(i), y: H - 12, 'text-anchor': 'middle', 'font-size': 12, fill: pal.ink2 }, shorten(data[i].label, 12)));
  }
  var overlay = svg('rect', { x: M.l, y: M.t, width: pw, height: ph, fill: 'transparent' });
  root.appendChild(overlay);
  wrap.appendChild(root);

  bindIndexHover(root, overlay, n, X, function (k, cx, cy) {
    bars.forEach(function (b, j) {
      b.setAttribute('stroke', j === k ? pal.ink : 'none');
      b.setAttribute('stroke-width', j === k ? 1.5 : 0);
    });
    var text = core.fmtSigned(data[k].value, 2) + unit;
    showTooltip(cx, cy, function (tip) {
      tip.appendChild(el('div', 'tip-head', data[k].label));
      tipRow(tip, data[k].value >= 0 ? pal.pos : pal.neg, text, s.name, true);
    });
    announce(data[k].label + '，' + s.name + ' ' + text);
  }, function () {
    bars.forEach(function (b) { b.setAttribute('stroke', 'none'); });
    hideTooltip();
  });

  if (state.showYoyTable) {
    els.yoyTable.appendChild(table(['期間', s.name + (s.isRate ? '（百分點）' : '（%）')], data.map(function (d) {
      return [d.label, core.fmtSigned(d.value, 2)];
    }), '與去年同期比較'));
  }
}

function drawCategorical() {
  var wrap = els.catWrap;
  wrap.innerHTML = '';
  els.catTable.innerHTML = '';
  var ds = state.ds;
  var m = ds.measures[state.measureId];
  var cs = state.catStats[state.measureId];
  if (!cs.n) { wrap.appendChild(el('p', 'muted', '這個欄位沒有數值')); return; }
  var pal = palette();
  var items = cs.items.slice(0, 20);
  var W = Math.max(320, wrap.clientWidth || 800);
  var labelW = Math.min(180, Math.round(W * 0.28));
  var rowH = 26;
  var M = { l: labelW + 12, r: 110, t: 8, b: 8 };
  var H = M.t + M.b + items.length * rowH;
  var pw = W - M.l - M.r;
  var lo = Math.min(0, items[items.length - 1].value);
  var hi = Math.max(0, items[0].value);
  if (hi === lo) hi = lo + 1;
  function X(v) { return M.l + (v - lo) / (hi - lo) * pw; }
  var root = svg('svg', { width: W, height: H, viewBox: '0 0 ' + W + ' ' + H, tabindex: '0', role: 'img',
    'aria-label': m.name + ' 排名長條圖，共 ' + items.length + ' 項，由高到低排列。可用上下方向鍵逐項檢視。' });
  var bars = items.map(function (it, i) {
    var y = M.t + i * rowH + 4;
    var bh = rowH - 8;
    root.appendChild(svg('text', { x: labelW, y: y + bh / 2 + 4, 'text-anchor': 'end', 'font-size': 12, fill: pal.ink }, shorten(it.label, 14)));
    var x0 = X(0);
    var x1 = X(it.value);
    var r = Math.min(4, bh / 2, Math.abs(x1 - x0));
    var d = x1 >= x0
      ? 'M' + x0 + ' ' + y + 'H' + (x1 - r) + 'Q' + x1 + ' ' + y + ' ' + x1 + ' ' + (y + r) + 'V' + (y + bh - r) + 'Q' + x1 + ' ' + (y + bh) + ' ' + (x1 - r) + ' ' + (y + bh) + 'H' + x0 + 'Z'
      : 'M' + x0 + ' ' + y + 'H' + (x1 + r) + 'Q' + x1 + ' ' + y + ' ' + x1 + ' ' + (y + r) + 'V' + (y + bh - r) + 'Q' + x1 + ' ' + (y + bh) + ' ' + (x1 + r) + ' ' + (y + bh) + 'H' + x0 + 'Z';
    var bar = svg('path', { d: d, fill: pal.series[0] });
    root.appendChild(bar);
    var label = core.fmt(it.value) + (it.share !== undefined ? '（' + it.share.toFixed(1) + '%）' : '');
    root.appendChild(svg('text', { x: Math.max(x0, x1) + 6, y: y + bh / 2 + 4, 'font-size': 12, fill: pal.ink }, label));
    return bar;
  });
  root.appendChild(svg('line', { x1: X(0), x2: X(0), y1: M.t, y2: H - M.b, stroke: pal.axis, 'stroke-width': 1 }));
  var overlay = svg('rect', { x: 0, y: M.t, width: W, height: H - M.t - M.b, fill: 'transparent' });
  root.appendChild(overlay);
  wrap.appendChild(root);
  if (cs.items.length > 20) wrap.appendChild(el('p', 'muted small', '只顯示前 20 名，共 ' + cs.items.length + ' 項；完整資料請用表格檢視'));

  // 橫條圖改用 y 方向找最近的一列
  var current = -1;
  function show(k, cx, cy) {
    current = k;
    bars.forEach(function (b, j) { b.setAttribute('stroke', j === k ? pal.ink : 'none'); b.setAttribute('stroke-width', j === k ? 1.5 : 0); });
    var it = items[k];
    showTooltip(cx, cy, function (tip) {
      tip.appendChild(el('div', 'tip-head', (k + 1) + '. ' + it.label));
      tipRow(tip, pal.series[0], core.fmt(it.value) + (it.share !== undefined ? '（占 ' + it.share.toFixed(1) + '%）' : ''), m.name, true);
    });
    announce('第 ' + (k + 1) + ' 名 ' + it.label + '，' + core.fmt(it.value));
  }
  function hide() { current = -1; bars.forEach(function (b) { b.setAttribute('stroke', 'none'); }); hideTooltip(); }
  overlay.addEventListener('pointermove', function (e) {
    var rect = root.getBoundingClientRect();
    var ky = rect.height ? H / rect.height : 1;
    var k = Math.max(0, Math.min(items.length - 1, Math.floor(((e.clientY - rect.top) * ky - M.t) / rowH)));
    show(k, e.clientX, e.clientY);
  });
  overlay.addEventListener('pointerleave', hide);
  root.addEventListener('blur', hide);
  root.addEventListener('focus', function () { var r = root.getBoundingClientRect(); show(0, r.left + M.l, r.top + M.t + 12); });
  root.addEventListener('keydown', function (e) {
    var k = current < 0 ? 0 : current;
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') k = Math.min(items.length - 1, k + 1);
    else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') k = Math.max(0, k - 1);
    else if (e.key === 'Home') k = 0;
    else if (e.key === 'End') k = items.length - 1;
    else if (e.key === 'Escape') { hide(); return; } else return;
    e.preventDefault();
    var r = root.getBoundingClientRect();
    show(k, r.left + M.l + 40, r.top + M.t + k * rowH + 12);
  });

  if (state.showCatTable) {
    els.catTable.appendChild(table(['排名', ds.labelHeader, m.name].concat(cs.total ? ['占比'] : []), cs.items.map(function (it, i) {
      return [String(i + 1), it.label, core.fmt(it.value)].concat(cs.total ? [it.share.toFixed(1) + '%'] : []);
    }), m.name + ' 排名', 2));
    if (cs.totalRow) els.catTable.appendChild(el('p', 'muted small', '表中的「' + cs.totalRow.label + '」= ' + core.fmt(cs.totalRow.value) + '（不列入排名）'));
  }
}

function drawCharts() {
  if (!state.ds || els.results.hidden) return;
  hideTooltip();
  if (state.ds.kind === 'timeseries') {
    drawLine();
    drawYoy();
  } else {
    drawCategorical();
  }
}

// ---------- AI 報告 ----------

function loadModels() {
  return Promise.all([loadModelInfo(state.settings), loadCatalog(state.settings)]).then(function (r) {
    state.models = r[0].filter(isChatModel).sort(function (a, b) { return a.name.localeCompare(b.name); });
    state.catalog = r[1];
    els.selModel.innerHTML = '';
    state.models.forEach(function (m) { els.selModel.appendChild(new Option(modelLabel(state.catalog, m.name), m.name)); });
    if (!state.models.length) {
      els.aiNote.textContent = '伺服器上沒有可用的模型';
      return;
    }
    els.selModel.value = pickModel(state.models, state.catalog, loadJson(STORE_MODEL, ''), ['main', 'reasoning', 'general']);
    updateThink();
  }).catch(function (err) {
    els.aiNote.textContent = err.message + (err.status === 401 ? '（請到「對話」頁的 ⚙ 設定輸入 API Key）' : '');
  });
}

function updateThink() {
  var m = state.models.find(function (x) { return x.name === els.selModel.value; });
  var can = !m || !m.capabilities || hasCap(m, 'thinking');
  els.chkThink.disabled = !can;
  if (!can) els.chkThink.checked = false;
}

function runChat(question) {
  var ds = state.ds;
  if (!ds || ds.kind === 'empty') return;
  var model = els.selModel.value;
  if (!model) { alert('請先選擇模型'); return; }
  saveJson(STORE_MODEL, model);
  if (!state.messages.length) {
    state.messages = [
      { role: 'system', content: core.REPORT_SYSTEM_PROMPT },
      { role: 'user', content: core.buildPrompt(ds, state.stats, state.corr, state.catStats, '') }
    ];
    els.report.innerHTML = '';
    state.transcript = '';
  } else {
    state.messages.push({ role: 'user', content: question });
  }
  var section = el('section', 'report-part');
  if (question) section.appendChild(el('h3', 'followup-q', '追問：' + question));
  var body = el('div', 'md');
  section.appendChild(body);
  els.report.appendChild(section);

  var controller = new AbortController();
  state.controller = controller;
  setRunning(true);
  var started = Date.now();
  var last = null;
  var pending = false;
  function paint(done) {
    var parts = splitThink(last ? last.content : '', last ? last.thinking : '');
    var html = '';
    if (parts.think) html += '<details class="think"' + (done ? '' : ' open') + '><summary>思考過程</summary>' + renderMarkdown(parts.think) + '</details>';
    html += renderMarkdown(parts.answer || (done ? '' : '…'));
    body.innerHTML = html;
  }
  els.aiNote.textContent = '分析中…（第一次載入模型需要一點時間）';
  streamChat(state.settings, {
    model: model,
    messages: state.messages,
    think: els.chkThink.disabled ? undefined : els.chkThink.checked,
    temperature: 0.3,
    signal: controller.signal
  }, function (r) {
    last = r;
    if (pending) return;
    pending = true;
    requestAnimationFrame(function () { pending = false; paint(false); });
  }).then(function (r) {
    last = r;
    paint(true);
    var answer = splitThink(r.content, r.thinking).answer.trim();
    state.messages.push({ role: 'assistant', content: answer });
    state.transcript += (question ? '\n\n---\n\n### 追問：' + question + '\n\n' : '') + answer;
    var speed = tokensPerSecond(r);
    els.aiNote.textContent = model + ' · ' + ((Date.now() - started) / 1000).toFixed(1) + ' 秒' + (speed ? ' · ' + speed : '') +
      '。AI 的解讀可能有誤，重要結論請對照上方的統計表。';
  }).catch(function (err) {
    if (err.name === 'AbortError') {
      paint(true);
      els.aiNote.textContent = '已停止';
      if (!question) state.messages = [];
      else state.messages.pop();
      return;
    }
    body.appendChild(el('p', 'error', '⚠ ' + err.message));
    els.aiNote.textContent = '';
    if (!question) state.messages = [];
    else state.messages.pop();
  }).then(function () {
    state.controller = null;
    setRunning(false);
    els.reportActions.hidden = !state.transcript;
    els.followForm.hidden = !state.transcript;
  });
}

function setRunning(on) {
  els.btnReport.disabled = on;
  els.btnFollow.disabled = on;
  els.btnStop.hidden = !on;
}

function reportMarkdown() {
  var ds = state.ds;
  var lines = ['# ' + (ds.title || state.source.name) + ' 分析報告', '',
    '- 產生時間：' + new Date().toLocaleString('zh-TW', { hour12: false }),
    '- 模型：' + els.selModel.value + '（AI 解讀可能有誤，數字以附錄統計表為準）', '', state.transcript, '', '---', '', '## 附錄：自動摘要（程式計算）', ''];
  Array.prototype.forEach.call(els.summaryList.children, function (li) { lines.push('- ' + li.textContent); });
  lines.push('', '## 附錄：統計摘要表', '');
  var t = els.statsTable.querySelector('table');
  if (t) {
    var rows = Array.prototype.map.call(t.querySelectorAll('tr'), function (tr) {
      return '| ' + Array.prototype.map.call(tr.children, function (c) { return c.textContent.replace(/\|/g, '／'); }).join(' | ') + ' |';
    });
    rows.splice(1, 0, '|' + ' --- |'.repeat(t.querySelectorAll('tr')[0].children.length));
    lines = lines.concat(rows);
  }
  return lines.join('\n');
}

// ---------- 事件 ----------

function setPressed(btn, on) { btn.setAttribute('aria-pressed', on ? 'true' : 'false'); }

function bind() {
  els.fileData.addEventListener('change', function () {
    if (els.fileData.files[0]) readFile(els.fileData.files[0]);
    els.fileData.value = '';
  });
  ['dragenter', 'dragover'].forEach(function (t) {
    els.dropzone.addEventListener(t, function (e) { e.preventDefault(); els.dropzone.classList.add('over'); });
  });
  ['dragleave', 'drop'].forEach(function (t) {
    els.dropzone.addEventListener(t, function () { els.dropzone.classList.remove('over'); });
  });
  els.dropzone.addEventListener('drop', function (e) {
    e.preventDefault();
    if (e.dataTransfer.files[0]) readFile(e.dataTransfer.files[0]);
  });
  els.btnSample.addEventListener('click', sampleData);
  els.btnParsePaste.addEventListener('click', function () {
    var text = els.txtPaste.value;
    if (!text.trim()) return;
    var delim = text.indexOf('\t') >= 0 ? '\t' : core.detectDelimiter(text);
    setSource({ name: '貼上的資料', rows: core.parseCsv(text, delim), info: '貼上，' + delimName(delim) });
  });
  els.selSheet.addEventListener('change', function () {
    var src = state.source;
    src.sheet = els.selSheet.value;
    src.rows = sheetRows(src.XLSX, src.workbook, src.sheet);
    state.transpose = false;
    setPressed(els.btnTranspose, false);
    analyze();
  });
  els.btnTranspose.addEventListener('click', function () {
    if (!state.source) return;
    state.transpose = !state.transpose;
    setPressed(els.btnTranspose, state.transpose);
    analyze();
  });
  els.btnRaw.addEventListener('click', function () { setIndexMode(false); });
  els.btnIndex.addEventListener('click', function () { setIndexMode(true); });
  els.btnLineTable.addEventListener('click', function () {
    state.showLineTable = !state.showLineTable;
    setPressed(els.btnLineTable, state.showLineTable);
    els.lineTable.hidden = !state.showLineTable;
    drawCharts();
  });
  els.btnYoyTable.addEventListener('click', function () {
    state.showYoyTable = !state.showYoyTable;
    setPressed(els.btnYoyTable, state.showYoyTable);
    els.yoyTable.hidden = !state.showYoyTable;
    drawCharts();
  });
  els.btnCatTable.addEventListener('click', function () {
    state.showCatTable = !state.showCatTable;
    setPressed(els.btnCatTable, state.showCatTable);
    els.catTable.hidden = !state.showCatTable;
    drawCharts();
  });
  els.selYoy.addEventListener('change', function () { state.yoyId = Number(els.selYoy.value); drawCharts(); });
  els.selMeasure.addEventListener('change', function () {
    state.measureId = Number(els.selMeasure.value);
    renderKpis();
    drawCharts();
  });
  els.selModel.addEventListener('change', updateThink);
  els.btnReport.addEventListener('click', function () {
    if (state.transcript && !confirm('重新產生會取代目前的報告，確定？')) return;
    state.messages = [];
    runChat('');
  });
  els.btnStop.addEventListener('click', function () { if (state.controller) state.controller.abort(); });
  els.followForm.addEventListener('submit', function (e) {
    e.preventDefault();
    var q = els.txtFollow.value.trim();
    if (!q || state.controller) return;
    els.txtFollow.value = '';
    runChat(q);
  });
  els.btnCopyReport.addEventListener('click', function () {
    copyText(state.transcript).then(function (ok) {
      els.btnCopyReport.textContent = ok ? '已複製' : '複製失敗';
      setTimeout(function () { els.btnCopyReport.textContent = '複製報告'; }, 1500);
    });
  });
  els.btnDownloadReport.addEventListener('click', function () {
    var name = (state.ds.title || state.source.name || '統計分析').replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
    downloadText(name + '-分析報告.md', reportMarkdown(), 'text/markdown');
  });

  var raf = 0;
  if (window.ResizeObserver) {
    var lastW = 0;
    new ResizeObserver(function (entries) {
      var w = Math.round(entries[0].contentRect.width);
      if (w === lastW) return;
      lastW = w;
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(drawCharts);
    }).observe(els.main);
  }
  if (window.matchMedia) {
    var mq = window.matchMedia('(prefers-color-scheme: dark)');
    if (mq.addEventListener) mq.addEventListener('change', function () { renderPicker(); drawCharts(); });
  }
}

function init() {
  markNav();
  ['main', 'dropzone', 'fileData', 'btnSample', 'txtPaste', 'btnParsePaste', 'dataInfoBar', 'dataInfo', 'lblSheet', 'selSheet',
    'btnTranspose', 'warnings', 'results', 'kpis', 'summaryList', 'tsControls', 'seriesPicker', 'btnRaw', 'btnIndex',
    'btnLineTable', 'lineWrap', 'lineLegend', 'lineTable', 'yoyBlock', 'hYoy', 'selYoy', 'btnYoyTable', 'yoyWrap', 'yoyTable',
    'catBlock', 'selMeasure', 'btnCatTable', 'catWrap', 'catTable', 'statsTable', 'corrBlock', 'corrTable', 'selModel',
    'chkThink', 'btnReport', 'btnStop', 'aiNote', 'report', 'reportActions', 'btnCopyReport', 'btnDownloadReport',
    'followForm', 'txtFollow', 'btnFollow', 'tooltip'
  ].forEach(function (id) { els[id] = byId(id); });
  els.liveChart = el('div', 'sr-only');
  els.liveChart.setAttribute('aria-live', 'polite');
  document.body.appendChild(els.liveChart);
  if (window.marked) window.marked.setOptions({ gfm: true, breaks: false });
  bind();
  loadModels();
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
