// 統計分析 API 計算部分（stats-api.js）的單元測試，不需要任何套件：node tests/stats-api.test.mjs
// 閘道用 Jint 執行同一個檔案；這裡用 Node 確認請求的解讀與回應的形狀。
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';

const www = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'LocalAiGateway', 'wwwroot');
const api = await import(pathToFileURL(path.join(www, 'stats-api.js')).href);
const core = await import(pathToFileURL(path.join(www, 'stats-core.js')).href);

let failures = 0;
function check(name, fn) {
  try { fn(); console.log('  ok  ', name); }
  catch (e) { failures++; console.log('  FAIL', name, '\n       ', e.message.split('\n').join('\n        ')); }
}

const monthly = ['年月,營收（萬元）,退貨率(%)'];
for (let i = 0; i < 30; i++) monthly.push(`${110 + Math.floor(i / 12)}年${i % 12 + 1}月,"${(1000 + i * 25 + (i % 12) * 8).toLocaleString('en-US')}",${(2 + (i % 5) * 0.1).toFixed(1)}`);
const csv = monthly.join('\r\n');

console.log('== analyze：時間序列');
const ts = api.analyze({ csv: '\uFEFF' + csv });
check('ok and kind', () => { assert.equal(ts.ok, true); assert.equal(ts.result.kind, 'timeseries'); });
check('frequency and periods', () => {
  assert.equal(ts.result.frequency, 'M');
  assert.equal(ts.result.frequencyName, '月');
  assert.equal(ts.result.periods.length, 30);
  assert.equal(ts.result.periods[0], '110年1月');
});
check('series values parsed (thousands separators)', () => {
  assert.equal(ts.result.series.length, 2);
  assert.equal(ts.result.series[0].values[0], 1000);
  assert.equal(ts.result.series[0].values[29], 1000 + 29 * 25 + 5 * 8);
});
check('rate series is marked and uses %', () => {
  assert.equal(ts.result.series[1].isRate, true);
  assert.equal(ts.result.series[1].unit, '');   // 名稱已經帶 %
});
check('stats match the engine', () => {
  const ds = core.analyzeTable(core.parseCsv(csv, ','), {});
  const st = core.seriesStats(ds.series[0], ds.periods, ds.freq);
  assert.deepEqual(JSON.parse(JSON.stringify(ts.result.series[0].stats)), JSON.parse(JSON.stringify(st)));
});
check('summary: one sentence per series, same as the page', () => {
  assert.equal(ts.result.summary.length, 2);
  assert.equal(ts.result.summary[0], ts.result.series[0].summary);
  assert.match(ts.result.summary[0], /^營收（萬元）：最新一期（112年6月）為 /);
});
check('correlations present for two series', () => assert.equal(ts.result.correlations.length, 1));
check('prompt for the model is separate from the result', () => {
  assert.equal(ts.prompt.system, core.REPORT_SYSTEM_PROMPT);
  assert.match(ts.prompt.user, /# 各指標統計（程式計算）/);
  assert.equal(ts.result.prompt, undefined);
});
check('question is passed to the prompt', () => {
  const q = api.analyze({ csv, question: '退貨率為什麼上升？' });
  assert.match(q.prompt.user, /# 使用者的問題\n退貨率為什麼上升？/);
});
check('result survives JSON round trip (no NaN / undefined holes)', () => {
  const text = JSON.stringify(ts.result);
  assert.ok(!/NaN|Infinity/.test(text));
  assert.deepEqual(JSON.parse(text).periods, ts.result.periods);
});

console.log('== analyze：類別資料（rows 可以直接放數字）');
const cat = api.analyze({ rows: [['縣市', '人口（萬人）', '失業率(%)'], ['甲市', 404.1, 3.4], ['乙市', 285, 3.5], ['丙市', 273.2, 3.6], ['總計', 962.3, null]] });
check('kind and labels', () => {
  assert.equal(cat.result.kind, 'categorical');
  assert.equal(cat.result.labelHeader, '縣市');
  assert.deepEqual(cat.result.categories, ['甲市', '乙市', '丙市', '總計']);
});
check('total row is excluded from ranking', () => {
  const m = cat.result.measures[0];
  assert.equal(m.stats.n, 3);
  assert.equal(m.stats.items[0].label, '甲市');
  assert.equal(m.stats.totalRow.label, '總計');
});
check('summary sentence', () => assert.match(cat.result.summary[0], /^人口（萬人）：共 3 項，合計 962.3；最高為 甲市/));

console.log('== 請求的各種寫法');
check('tab delimiter given as "\\\\t"', () => {
  const r = api.analyze({ csv: csv.replace(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/g, '\t'), delimiter: '\\t' });
  assert.equal(r.result.series.length, 2);
});
check('transpose', () => {
  const wide = api.analyze({ rows: [['項目', '2021', '2022', '2023', '2024'], ['營收', 10, 12, 15, 19], ['成本', 7, 8, 9, 11]] });
  const tall = api.analyze({ rows: [['項目', '營收', '成本'], ['2021', 10, 7], ['2022', 12, 8], ['2023', 15, 9], ['2024', 19, 11]] });
  assert.equal(wide.result.kind, 'timeseries');
  assert.deepEqual(wide.result.series[0].values, tall.result.series[0].values);
});
check('unit option', () => {
  const r = api.analyze({ rows: [['年', '產量'], ['2021', 10], ['2022', 12], ['2023', 15]], unit: '公噸' });
  assert.equal(r.result.unit, '公噸');
});
check('null / undefined cells become empty', () => assert.deepEqual(api.readRows({ rows: [[null, undefined, 1.5, 'x']] }), [['', '', '1.5', 'x']]));

console.log('== 錯誤');
check('no data', () => { const r = api.analyze({}); assert.equal(r.ok, false); assert.match(r.error, /csv.*rows/); });
check('unanalyzable table', () => { const r = api.analyze({ csv: 'hello' }); assert.equal(r.ok, false); assert.match(r.error, /^無法分析這份資料/); });
check('too many cells', () => {
  const big = Array.from({ length: 2001 }, () => new Array(200).fill('1'));
  const r = api.analyze({ rows: big });
  assert.equal(r.ok, false);
  assert.match(r.error, /^資料太大/);
});
check('analyzeJson: bad JSON', () => assert.equal(JSON.parse(api.analyzeJson('{oops')).ok, false));
check('analyzeJson: round trip', () => assert.equal(JSON.parse(api.analyzeJson(JSON.stringify({ csv }))).result.kind, 'timeseries'));

console.log('== fmt：進位與瀏覽器的 toLocaleString 相同（伺服器不能依賴各引擎自己的 toLocaleString）');
check('rounding on the shortest decimal form', () => {
  assert.equal(core.fmt(7.305), '7.31');
  assert.equal(core.fmt(1.005), '1.01');
  assert.equal(core.fmt(2.675, 2), '2.68');
  assert.equal(core.fmt(999.995), '1,000');
  assert.equal(core.fmt(0.0005), '0.001');
  assert.equal(core.fmt(5e-7), '0');
  assert.equal(core.fmt(-1234567.5), '-1,234,568');
  assert.equal(core.fmt(1234.5, 1), '1,234.5');
  assert.equal(core.fmt(100), '100');
  assert.equal(core.fmt(0), '0');
});
check('matches toLocaleString on many values', () => {
  let seed = 4242;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  for (let i = 0; i < 20000; i++) {
    const v = (rnd() - 0.3) * Math.pow(10, Math.floor(rnd() * 10) - 4);
    const a = Math.abs(v);
    const d = a >= 1000 ? 0 : a >= 100 ? 1 : a >= 1 ? 2 : a === 0 ? 0 : 3;
    assert.equal(core.fmt(v), v.toLocaleString('zh-TW', { minimumFractionDigits: 0, maximumFractionDigits: d }), String(v));
  }
});

console.log('== analyze：多表、追問、聯網');
{
  const ads = ['年月,廣告費'];
  for (let i = 6; i < 30; i++) ads.push(`${110 + Math.floor(i / 12)}年${i % 12 + 1}月,${200 + i * 4 + (i % 5)}`);
  const multi = api.analyze({ tables: [{ name: '營運', csv }, { csv: ads.join('\n') }, { name: '縣市', rows: [['縣市', '人口'], ['甲', 10], ['乙', 30], ['丙', 20]] }] });
  check('multi: one result per table, names, cross correlations', () => {
    assert.equal(multi.ok, true);
    assert.equal(multi.result.kind, 'multi');
    assert.deepEqual(multi.result.tables.map(t => t.name), ['營運', '表 2', '縣市']);
    assert.deepEqual(multi.result.tables.map(t => t.kind), ['timeseries', 'timeseries', 'categorical']);
    assert.deepEqual(JSON.parse(JSON.stringify(multi.result.tables[0].series)), JSON.parse(JSON.stringify(ts.result.series)));
    const c = multi.result.crossCorrelations.find(x => x.a === '營收（萬元）' && x.b === '廣告費');
    assert.equal(c.tableA, '營運'); assert.equal(c.tableB, '表 2'); assert.equal(c.n, 24);
    assert.ok(c.r > 0.9);
  });
  check('multi: summary is prefixed with the table name', () => {
    assert.equal(multi.result.summary.length, 4);
    assert.match(multi.result.summary[0], /^【營運】營收（萬元）：/);
    assert.match(multi.result.summary[3], /^【縣市】/);
  });
  check('multi: prompt uses the multi-table system prompt', () => {
    assert.equal(multi.prompt.system, core.MULTI_REPORT_SYSTEM_PROMPT);
    assert.match(multi.prompt.user, /# 表 1：營運/); assert.match(multi.prompt.user, /# 跨表相關係數/);
  });
  check('multi: errors name the table; limits', () => {
    const bad = api.analyze({ tables: [{ csv }, { name: '壞的', csv: 'a,b\nx,y' }] });
    assert.equal(bad.ok, false); assert.match(bad.error, /^第 2 張表（壞的）：/);
    assert.equal(api.analyze({ tables: [] }).ok, false);
    assert.match(api.analyze({ tables: new Array(9).fill({ csv }) }).error, /最多 8 張/);
  });
  check('a single entry in tables behaves like one table', () => {
    const one = api.analyze({ tables: [{ name: 'x', csv }] });
    assert.equal(one.result.kind, 'timeseries'); assert.equal(one.result.name, 'x');
    assert.equal(one.prompt.system, core.REPORT_SYSTEM_PROMPT);
  });
  check('follow-up: history keeps the data prompt, question goes last', () => {
    const f = api.analyze({ csv, question: '退貨率為什麼上升？', history: [{ role: 'assistant', content: '報告…' }, { role: 'system', content: 'x' }, { role: 'user', content: '' }] });
    assert.equal(f.ok, true);
    assert.match(f.prompt.user, /請依系統指示撰寫完整的分析報告。$/);
    assert.deepEqual(f.prompt.history, [{ role: 'assistant', content: '報告…' }]);
    assert.equal(f.prompt.followup, '退貨率為什麼上升？');
    assert.equal(api.analyze({ csv, history: [{ role: 'assistant', content: 'a' }] }).ok, false);
    assert.equal(ts.prompt.followup, ''); assert.deepEqual(ts.prompt.history, []);
  });
  check('lookup prompt and helpers for the gateway', () => {
    assert.equal(ts.lookup.system, core.LOOKUP_SYSTEM_PROMPT);
    assert.match(ts.lookup.user, /- 指標：營收（萬元）、退貨率\(%\)/);
    assert.ok(ts.lookup.fallback.length >= 1);
    assert.deepEqual(JSON.parse(api.queriesJson(JSON.stringify({ text: '{"queries":["退貨率 定義"]}', fallback: ['x'] }))), ['退貨率 定義']);
    const w = JSON.parse(api.webContextJson(JSON.stringify({ items: [{ query: 'q', results: [{ title: 't', url: 'https://example.com/', snippet: 's' }], page: null }] })));
    assert.equal(w.sources.length, 1); assert.match(w.text, /\[1\] t/);
  });
  check('multi result survives JSON round trip', () => {
    const text = JSON.stringify(multi.result);
    assert.ok(!/NaN|undefined/.test(text));
    assert.equal(JSON.parse(api.analyzeJson(JSON.stringify({ tables: [{ csv }, { csv: ads.join('\n') }] }))).result.kind, 'multi');
  });
}

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
