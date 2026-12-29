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

export var MAX_TABLES = 8;

/** 算一張表。回傳 { ok, cells, ds, stats, corr, catStats, result } 或 { ok: false, error, warnings }。 */
function analyzeOne(req) {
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
  return { ok: true, cells: cells, ds: ds, stats: stats, corr: corr, catStats: catStats, result: result };
}

/** 追問用的對話紀錄：只留 user／assistant 的文字，最多 20 則。 */
function readHistory(req) {
  if (!Array.isArray(req.history)) return [];
  return req.history.filter(function (m) {
    return m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim();
  }).slice(-20).map(function (m) { return { role: m.role, content: m.content.slice(0, 20000) }; });
}

/**
 * 分析一張或多張表格。
 * 一張：{ csv | rows, delimiter?, transpose?, unit? }
 * 多張：{ tables: [{ name?, csv | rows, delimiter?, transpose?, unit? }, …] }（2～8 張，另外算跨表相關）
 * 共用：question?（只回答這個問題）、history?（追問：之前的問答 [{ role, content }]，這時 question 是新的問題）
 * 回傳 { ok: true, result, prompt, lookup } 或 { ok: false, error, warnings }。
 * result 是給呼叫端的回應；prompt（寫報告）與 lookup（挑聯網搜尋的關鍵字）只給閘道用，不會回傳給呼叫端。
 */
export function analyze(req) {
  req = req || {};
  var question = typeof req.question === 'string' ? req.question.trim().slice(0, 2000) : '';
  var history = readHistory(req);
  if (history.length && !question) return fail('有 history（追問）時要在 question 放新的問題');
  // 追問時資料那一則訊息維持「請寫報告」的原樣，新的問題放在對話最後
  var asked = history.length ? '' : question;
  var tables;
  var result;
  var user;
  var system = core.REPORT_SYSTEM_PROMPT;

  if (req.tables !== undefined) {
    if (!Array.isArray(req.tables) || !req.tables.length) return fail('tables 要是陣列，每個元素是一張表（csv 或 rows）');
    if (req.tables.length > MAX_TABLES) return fail('一次最多 ' + MAX_TABLES + ' 張表');
    tables = [];
    var total = 0;
    for (var i = 0; i < req.tables.length; i++) {
      var one = analyzeOne(req.tables[i] || {});
      var given = req.tables[i] && typeof req.tables[i].name === 'string' ? req.tables[i].name.trim().slice(0, 60) : '';
      if (!one.ok) return fail('第 ' + (i + 1) + ' 張表' + (given ? '（' + given + '）' : '') + '：' + one.error, one.warnings);
      total += one.cells;
      if (total > MAX_CELLS) return fail('資料太大（合計超過 ' + MAX_CELLS + ' 格），請先篩選需要分析的部分');
      one.name = given;
      one.name = core.tableName(one, i);
      one.result.name = one.name;
      tables.push(one);
    }
  } else {
    var single = analyzeOne(req);
    if (!single.ok) return single;
    tables = [single];
  }

  if (req.tables !== undefined && tables.length > 1) {
    var cross = core.crossCorrelations(tables);
    result = {
      kind: 'multi',
      tables: tables.map(function (t) { return t.result; }),
      crossCorrelations: cross.pairs,
      crossNotes: cross.notes,
      summary: tables.reduce(function (all, t) { return all.concat(t.result.summary.map(function (s) { return '【' + t.name + '】' + s; })); }, [])
    };
    system = core.MULTI_REPORT_SYSTEM_PROMPT;
    user = core.buildMultiPrompt(tables, cross, asked);
  } else {
    var t0 = tables[0];
    result = t0.result;
    user = core.buildPrompt(t0.ds, t0.stats, t0.corr, t0.catStats, asked);
  }
  return {
    ok: true,
    result: result,
    prompt: { system: system, user: user, history: history, followup: history.length ? question : '' },
    lookup: {
      system: core.LOOKUP_SYSTEM_PROMPT,
      user: core.buildLookupPrompt(tables, question),
      fallback: core.fallbackQueries(tables, question)
    }
  };
}

/** 給閘道呼叫：從模型的回答取出搜尋關鍵字。input: { text, fallback }，回傳 JSON 陣列。 */
export function queriesJson(inputJson) {
  var x = JSON.parse(inputJson);
  return JSON.stringify(core.parseQueries(x.text, x.fallback));
}

/** 給閘道呼叫：把查到的資料整理成附在提示後面的文字。input: { items }，回傳 { text, sources }。 */
export function webContextJson(inputJson) {
  return JSON.stringify(core.webContext(JSON.parse(inputJson).items));
}

/** 給閘道呼叫：進出都是 JSON 字串，不必在 .NET 與 JS 之間轉換物件。 */
export function analyzeJson(requestJson) {
  var req;
  try { req = JSON.parse(requestJson); } catch (e) { return JSON.stringify(fail('請求不是正確的 JSON')); }
  return JSON.stringify(analyze(req));
}
