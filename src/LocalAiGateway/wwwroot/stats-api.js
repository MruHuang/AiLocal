// 統計分析 API（POST /gateway/stats/analyze）的計算部分：把請求轉成 stats-core.js 的呼叫，再整理成回應。
// 閘道用 Jint 在伺服器上執行這個模組（StatsEndpoints.cs），和統計分析頁面用的是同一套引擎，數字不會不一致。
// 純函式、無 DOM；也可以用 Node 直接測試（tests/stats-api.test.mjs）。
import * as core from './stats-core.js';

export var MAX_CELLS = 400000;

function cellText(c) {
  if (c === null || c === undefined) return '';
  if (typeof c === 'number') return isFinite(c) ? String(c) : '';
  return String(c);
}

/** 請求裡的表格：csv（文字）或 rows（二維陣列，可以直接放數字）。回傳字串的二維陣列。 */
export function readRows(req) {
  if (typeof req.csv === 'string' && req.csv.trim()) {
    var text = req.csv.replace(/^\uFEFF/, '');
    var delim = typeof req.delimiter === 'string' && req.delimiter ? (req.delimiter === '\\t' ? '\t' : req.delimiter) : core.detectDelimiter(text);
    return core.parseCsv(text, delim);
  }
  if (Array.isArray(req.rows)) {
    return req.rows.map(function (r) { return Array.isArray(r) ? r.map(cellText) : [cellText(r)]; });
  }
  throw new Error('請提供 csv（文字）或 rows（二維陣列）');
}

function fail(message, warnings) {
  return { ok: false, error: message, warnings: warnings || [] };
}

/**
 * 分析一份表格。
 * req: { csv | rows, delimiter?, transpose?, unit?, question? }
 * 回傳 { ok: true, result, prompt: { system, user } } 或 { ok: false, error, warnings }。
 * result 是給呼叫端的回應；prompt 只給閘道拿去請模型寫報告，不會回傳給呼叫端。
 */
export function analyze(req) {
  req = req || {};
  var rows;
  try { rows = readRows(req); } catch (e) { return fail(e.message); }
  var cells = rows.reduce(function (n, r) { return n + r.length; }, 0);
  if (cells > MAX_CELLS) return fail('資料太大（' + cells + ' 格），上限是 ' + MAX_CELLS + ' 格，請先篩選需要分析的部分');

  var ds = core.analyzeTable(rows, { transpose: !!req.transpose, unit: typeof req.unit === 'string' ? req.unit : '' });
  if (ds.kind === 'empty') return fail('無法分析這份資料：' + (ds.warnings.join('；') || '找不到可以計算的數值'), ds.warnings);

  var result = { kind: ds.kind, title: ds.title || '', unit: ds.unit || '', notes: ds.notes || [], warnings: ds.warnings || [] };
  var stats = [];
  var corr = [];
  var catStats = [];
  if (ds.kind === 'timeseries') {
    stats = ds.series.map(function (s) { return core.seriesStats(s, ds.periods, ds.freq); });
    corr = core.correlations(ds);
    result.frequency = ds.freq;
    result.frequencyName = core.FREQ_NAMES[ds.freq];
    result.periodHeader = ds.periodHeader;
    result.periods = ds.periods.map(function (p) { return p.label; });
    result.series = ds.series.map(function (s, i) {
      return {
        name: s.name, unit: core.displayUnit(s), isRate: s.isRate, values: s.values, stats: stats[i],
        summary: core.describeSeries(s, stats[i], core.displayUnit(s))
      };
    });
    result.correlations = corr;
  } else {
    catStats = ds.measures.map(function (m) { return core.categoricalStats(ds, m); });
    result.labelHeader = ds.labelHeader;
    result.categories = ds.categories;
    result.measures = ds.measures.map(function (m, i) {
      return {
        name: m.name, unit: core.displayUnit(m), isRate: m.isRate, values: m.values, stats: catStats[i],
        summary: core.describeCategory(m, catStats[i])
      };
    });
  }
  result.summary = (result.series || result.measures).map(function (x) { return x.summary; });

  var question = typeof req.question === 'string' ? req.question.trim().slice(0, 2000) : '';
  return {
    ok: true,
    result: result,
    prompt: { system: core.REPORT_SYSTEM_PROMPT, user: core.buildPrompt(ds, stats, corr, catStats, question) }
  };
}

/** 給閘道呼叫：進出都是 JSON 字串，不必在 .NET 與 JS 之間轉換物件。 */
export function analyzeJson(requestJson) {
  var req;
  try { req = JSON.parse(requestJson); } catch (e) { return JSON.stringify(fail('請求不是正確的 JSON')); }
  return JSON.stringify(analyze(req));
}
