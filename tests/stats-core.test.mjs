// 統計分析核心（stats-core.js）的單元測試，不需要任何套件：node tests/stats-core.test.mjs
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import assert from 'node:assert/strict';

const target = process.argv[2] ||
  path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'LocalAiGateway', 'wwwroot', 'stats-core.js');
const core = await import(pathToFileURL(target).href);
const { parseNumber, parsePeriod, parseCsv, detectDelimiter, analyzeTable, seriesStats, correlations,
  categoricalStats, describeSeries, buildPrompt, decodeText, fmt, fmtChange } = core;

let failures = 0;
function check(name, fn) {
  try { fn(); console.log('  ok  ', name); }
  catch (e) { failures++; console.log('  FAIL', name, '\n       ', e.message.split('\n').join('\n        ')); }
}
const near = (a, b, eps = 1e-6) => assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);

console.log('== parseNumber');
check('commas and spaces', () => assert.equal(parseNumber('1,234,567').value, 1234567));
check('full-width digits', () => assert.equal(parseNumber('１，２３４．５').value, 1234.5));
check('parentheses negative', () => assert.equal(parseNumber('(12.5)').value, -12.5));
check('triangle negative', () => assert.equal(parseNumber('△3.2').value, -3.2));
check('percent', () => { const p = parseNumber('12.5%'); assert.equal(p.value, 12.5); assert.ok(p.percent); });
check('revised marker r', () => assert.equal(parseNumber('123.4r').value, 123.4));
check('preliminary (p)', () => assert.equal(parseNumber('88 (p)').value, 88));
check('missing dash', () => assert.ok(parseNumber('-').missing));
check('missing full-width dash', () => assert.ok(parseNumber('－').missing));
check('missing ellipsis', () => assert.ok(parseNumber('…').missing));
check('missing x', () => assert.ok(parseNumber('x').missing));
check('text is not number', () => { const p = parseNumber('台北市'); assert.equal(p.value, null); assert.equal(p.missing, false); });
check('unicode minus', () => assert.equal(parseNumber('−5').value, -5));
check('scientific', () => assert.equal(parseNumber('1.5e3').value, 1500));

console.log('== parsePeriod');
const P = (s) => parsePeriod(s);
const ym = (p) => p && p.freq === 'M' ? [Math.floor(p.idx / 12), p.idx % 12 + 1] : p;
check('2024', () => assert.deepEqual([P('2024').freq, P('2024').idx], ['Y', 2024]));
check('民國113年', () => assert.equal(P('民國113年').idx, 2024));
check('113年', () => assert.equal(P('113年').idx, 2024));
check('99年', () => assert.equal(P('99年').idx, 2010));
check('plain 113 is not a year', () => assert.equal(P('113'), null));
check('2024-01', () => assert.deepEqual(ym(P('2024-01')), [2024, 1]));
check('2024/1', () => assert.deepEqual(ym(P('2024/1')), [2024, 1]));
check('113.01 (ROC)', () => assert.deepEqual(ym(P('113.01')), [2024, 1]));
check('113年1月', () => assert.deepEqual(ym(P('113年1月')), [2024, 1]));
check('2024年12月', () => assert.deepEqual(ym(P('2024年12月')), [2024, 12]));
check('2024M03', () => assert.deepEqual(ym(P('2024M03')), [2024, 3]));
check('202403', () => assert.deepEqual(ym(P('202403')), [2024, 3]));
check('Jan 2024', () => assert.deepEqual(ym(P('Jan 2024')), [2024, 1]));
check('Sep-24', () => assert.deepEqual(ym(P('Sep-24')), [2024, 9]));
check('12.5 is not a period', () => assert.equal(P('12.5'), null));
check('3.14 is not a period', () => assert.equal(P('3.14'), null));
check('2024Q1', () => assert.deepEqual([P('2024Q1').freq, P('2024Q1').idx], ['Q', 2024 * 4]));
check('2024 Q4', () => assert.equal(P('2024 Q4').idx, 2024 * 4 + 3));
check('2024年第2季', () => assert.equal(P('2024年第2季').idx, 2024 * 4 + 1));
check('113年第三季', () => assert.equal(P('113年第三季').idx, 2024 * 4 + 2));
check('Q3 2024', () => assert.equal(P('Q3 2024').idx, 2024 * 4 + 2));
check('2024上半年', () => assert.deepEqual([P('2024上半年').freq, P('2024上半年').idx], ['H', 2024 * 2]));
check('2024 H2', () => assert.equal(P('2024 H2').idx, 2024 * 2 + 1));
check('2024-01-15', () => assert.equal(P('2024-01-15').freq, 'D'));
check('113/01/15', () => assert.equal(new Date(P('113/01/15').idx * 864e5).toISOString().slice(0, 10), '2024-01-15'));
check('consecutive days differ by 1', () => assert.equal(P('2024/03/01').idx - P('2024/02/29').idx, 1));
check('Mar 1 vs Feb 28 in 2023', () => assert.equal(P('2023-03-01').idx - P('2023-02-28').idx, 1));
check('13月 invalid', () => assert.equal(P('2024-13'), null));
check('合計 not a period', () => assert.equal(P('合計'), null));

console.log('== CSV');
check('quotes, commas and newlines', () => {
  const rows = parseCsv('a,"b,1","c ""q"""\r\n1,"x\ny",3\n', ',');
  assert.deepEqual(rows, [['a', 'b,1', 'c "q"'], ['1', 'x\ny', '3']]);
});
check('tab delimiter detected', () => assert.equal(detectDelimiter('a\tb\tc\n1\t2\t3\n4\t5\t6'), '\t'));
check('comma detected despite commas in quotes', () => assert.equal(detectDelimiter('名稱,"1,234",3\n甲,"2,000",4'), ','));
check('Big5 decode', () => {
  const big5 = new Uint8Array([0xa5, 0x78, 0xa5, 0x5f, 0x2c, 0x31]); // 台北,1
  const r = decodeText(big5);
  assert.equal(r.encoding, 'Big5');
  assert.equal(r.text, '台北,1');
});
check('UTF-8 BOM decode', () => {
  const r = decodeText(new Uint8Array([0xef, 0xbb, 0xbf, 0xe5, 0xb9, 0xb4]));
  assert.equal(r.text, '年');
});

console.log('== analyzeTable: Taiwan monthly table');
const tw = [
  ['表 1 失業率與就業人數', '', '', ''],
  ['單位：千人；%', '', '', ''],
  ['年月', '就業人數', '失業人數', '失業率(%)'],
  ['112年1月', '11,450', '410', '3.46'],
  ['112年2月', '11,460', '408', '3.44'],
  ['112年合計', '137,000', '4,900', '3.48'],
  ['112年3月', '11,470', '-', '3.41'],
  ['112年4月', '11,480', '400', '3.37'],
  ['資料來源：主計總處', '', '', ''],
  ['說明：112年3月失業人數暫缺。', '', '', '']
];
const dsTw = analyzeTable(tw);
check('timeseries monthly', () => { assert.equal(dsTw.kind, 'timeseries'); assert.equal(dsTw.freq, 'M'); });
check('title and unit', () => { assert.equal(dsTw.title, '表 1 失業率與就業人數'); assert.equal(dsTw.unit, '千人；%'); });
check('units by kind: 千人 for counts, % for the rate', () => assert.deepEqual(dsTw.series.map((x) => x.unit), ['千人', '千人', '%']));
check('notes captured (unit line + source + remark)', () => assert.equal(dsTw.notes.length, 3));
check('annual total row excluded with warning', () => {
  assert.equal(dsTw.periods.length, 4);
  assert.ok(dsTw.warnings.some((w) => w.includes('112年合計')));
});
check('three series, rate detected', () => {
  assert.deepEqual(dsTw.series.map((s) => s.name), ['就業人數', '失業人數', '失業率(%)']);
  assert.deepEqual(dsTw.series.map((s) => s.isRate), [false, false, true]);
});
check('missing value is null', () => assert.equal(dsTw.series[1].values[2], null));
check('values parsed', () => assert.deepEqual(dsTw.series[0].values, [11450, 11460, 11470, 11480]));
check('rate change in percentage points', () => {
  const st = seriesStats(dsTw.series[2], dsTw.periods, 'M');
  near(st.pop.abs, -0.04, 1e-9);
  assert.equal(st.pop.pct, null);
  assert.match(fmtChange(st.pop, true), /個百分點/);
});
check('gap noted for previous period', () => {
  const st = seriesStats(dsTw.series[1], dsTw.periods, 'M');
  assert.equal(st.prev.label, '112年2月');
  assert.equal(st.prev.gap, true);
});

console.log('== analyzeTable: years in header (transposed)');
const tr = [
  ['指標', '2019', '2020', '2021', '2022', '2023'],
  ['GDP（億元）', '189,000', '199,000', '217,000', '227,000', '235,000'],
  ['人均所得（元）', '800,000', '830,000', '900,000', '950,000', '980,000']
];
const dsTr = analyzeTable(tr);
check('transposed to annual series', () => {
  assert.equal(dsTr.kind, 'timeseries');
  assert.equal(dsTr.freq, 'Y');
  assert.deepEqual(dsTr.series.map((s) => s.name), ['GDP（億元）', '人均所得（元）']);
  assert.deepEqual(dsTr.periods.map((p) => p.label), ['2019', '2020', '2021', '2022', '2023']);
  assert.ok(dsTr.warnings.some((w) => w.includes('行列互換')));
});
check('CAGR', () => {
  const st = seriesStats(dsTr.series[0], dsTr.periods, 'Y');
  near(st.cagr, (Math.pow(235000 / 189000, 1 / 4) - 1) * 100, 1e-9);
  near(st.spanYears, 4);
});

console.log('== analyzeTable: long format');
const longRows = [['日期', '地區', '銷售額']];
['2024-01', '2024-02', '2024-03'].forEach((d, i) => {
  longRows.push([d, '北區', String(100 + i)]);
  longRows.push([d, '南區', String(200 + i * 2)]);
});
const dsLong = analyzeTable(longRows);
check('pivoted by region', () => {
  assert.equal(dsLong.kind, 'timeseries');
  assert.deepEqual(dsLong.series.map((s) => s.name), ['北區', '南區']);
  assert.deepEqual(dsLong.series[1].values, [200, 202, 204]);
});

console.log('== analyzeTable: year and month in separate columns');
const split = [['年', '月', '來客數'], ['2024', '1', '500'], ['2024', '2', '520'], ['2024', '3', '510'], ['2024', '4', '530']];
const dsSplit = analyzeTable(split);
check('merged to monthly', () => {
  assert.equal(dsSplit.kind, 'timeseries');
  assert.equal(dsSplit.freq, 'M');
  assert.equal(dsSplit.series.length, 1);
  assert.equal(dsSplit.series[0].name, '來客數');
});
const splitRoc = [['年', '季', '件數'], ['112', '1', '10'], ['112', '2', '12'], ['112', '3', '9'], ['112', '4', '15']];
check('ROC year + quarter merged', () => {
  const d = analyzeTable(splitRoc);
  assert.equal(d.freq, 'Q');
  assert.equal(Math.floor(d.periods[0].idx / 4), 2023);
});

console.log('== analyzeTable: two-row header with merged cells');
const two = [
  ['年別', '人口數', '', '戶數'],
  ['', '男', '女', ''],
  ['2021', '11,000', '11,500', '9,000'],
  ['2022', '10,900', '11,400', '9,100'],
  ['2023', '10,800', '11,300', '9,200']
];
const dsTwo = analyzeTable(two);
check('header combined', () => {
  assert.equal(dsTwo.kind, 'timeseries');
  assert.deepEqual(dsTwo.series.map((s) => s.name), ['人口數 男', '人口數 女', '戶數']);
});

console.log('== analyzeTable: categorical with total row');
const cat = [
  ['縣市', '人口（人）', '面積（平方公里）'],
  ['新北市', '4,000,000', '2,052'],
  ['臺中市', '2,800,000', '2,215'],
  ['高雄市', '2,700,000', '2,952'],
  ['臺北市', '2,500,000', '272'],
  ['總計', '12,000,000', '7,491']
];
const dsCat = analyzeTable(cat);
check('categorical', () => {
  assert.equal(dsCat.kind, 'categorical');
  assert.equal(dsCat.labelHeader, '縣市');
  assert.equal(dsCat.measures.length, 2);
});
check('total row excluded from ranking', () => {
  const st = categoricalStats(dsCat, dsCat.measures[0]);
  assert.equal(st.items.length, 4);
  assert.equal(st.items[0].label, '新北市');
  assert.equal(st.total, 12000000);
  near(st.items[0].share, 4000000 / 12000000 * 100);
  assert.equal(st.totalRow.label, '總計');
  assert.equal(st.totalDiff, 0);
  near(st.top3Share, (4 + 2.8 + 2.7) / 12 * 100);
});

console.log('== seriesStats on synthetic monthly data');
// 36 months: trend 100 → +1/month, seasonal ×1.2 in December, one spike
const periods = [];
const values = [];
for (let i = 0; i < 36; i++) {
  const y = 2021 + Math.floor(i / 12);
  const m = i % 12 + 1;
  periods.push({ idx: y * 12 + m - 1, label: `${y}-${String(m).padStart(2, '0')}` });
  let v = 100 + i;
  if (m === 12) v *= 1.2;
  values.push(v);
}
values[20] *= 1.6; // 2022-09 spike
const series = { name: '銷售量', values, isRate: false };
const st = seriesStats(series, periods, 'M');
check('n, first, last', () => { assert.equal(st.n, 36); assert.equal(st.last.label, '2023-12'); });
check('YoY uses same month last year', () => {
  assert.equal(st.yoy.label, '2022-12');
  near(st.yoy.pct, ((135 * 1.2) / (123 * 1.2) - 1) * 100, 1e-9);
});
check('PoP', () => near(st.pop.pct, ((135 * 1.2) / 134 - 1) * 100, 1e-9));
check('trend about +12/year', () => { assert.ok(st.trend.perYear > 10 && st.trend.perYear < 16, String(st.trend.perYear)); });
check('seasonality finds December high', () => {
  assert.ok(st.seasonal, 'no seasonal');
  assert.equal(st.seasonal.high.sub, 12);
  assert.ok(st.seasonal.strength > 15);
});
check('spike flagged as outlier', () => {
  assert.ok(st.outliers && st.outliers.some((o) => o.label === '2022-09'), JSON.stringify(st.outliers));
});
check('yoySeries length', () => assert.equal(st.yoySeries.length, 24));
check('describeSeries mentions YoY and season', () => {
  const t = describeSeries(series, st, '件');
  assert.match(t, /較去年同期/);
  assert.match(t, /12 月通常最高/);
});

console.log('== correlations and prompt');
const ds2 = { kind: 'timeseries', freq: 'M', periods, title: '測試', unit: '', notes: [], warnings: [],
  series: [series, { name: '廣告費', values: values.map((v, i) => v * 0.1 + (i % 3)), isRate: false },
    { name: '退貨率(%)', values: values.map((_, i) => 3 + Math.sin(i)), isRate: true }] };
const corr = correlations(ds2);
check('strong correlation found', () => {
  assert.equal(corr[0].a, '銷售量');
  assert.equal(corr[0].b, '廣告費');
  assert.ok(corr[0].r > 0.85, String(corr[0].r));
});
check('prompt contains computed numbers and table', () => {
  const stats = ds2.series.map((s) => seriesStats(s, periods, 'M'));
  const text = buildPrompt(ds2, stats, corr, null, '');
  assert.match(text, /較去年同期/);
  assert.match(text, /個百分點/);
  assert.match(text, /\| 期間 \|/);
  assert.match(text, /相關係數/);
  assert.ok(text.length < 16100);
});
check('fmt', () => { assert.equal(fmt(1234567.89), '1,234,568'); assert.equal(fmt(12.3456), '12.35'); assert.equal(fmt(null), '—'); });

console.log('== edge cases');
check('empty table', () => assert.equal(analyzeTable([['a']]).kind, 'empty'));
check('header only', () => assert.equal(analyzeTable([['a', 'b'], ['', '']]).kind, 'empty'));
check('no numeric columns', () => assert.equal(analyzeTable([['名稱', '說明'], ['甲', '好'], ['乙', '壞']]).kind, 'empty'));
check('descending order is sorted ascending', () => {
  const d = analyzeTable([['年', '值'], ['2023', '3'], ['2022', '2'], ['2021', '1']]);
  assert.deepEqual(d.series[0].values, [1, 2, 3]);
});
check('single point series', () => {
  const s1 = seriesStats({ name: 'x', values: [5], isRate: false }, [{ idx: 2024, label: '2024' }], 'Y');
  assert.equal(s1.n, 1);
  assert.equal(s1.pop, undefined);
  describeSeries({ name: 'x', isRate: false }, s1, '');
});
check('all-missing series', () => {
  const s0 = seriesStats({ name: 'x', values: [null, null], isRate: false }, [{ idx: 1, label: 'a' }, { idx: 2, label: 'b' }], 'Y');
  assert.equal(s0.n, 0);
  assert.match(describeSeries({ name: 'x' }, s0, ''), /沒有資料/);
});


console.log('== units');
check('unit from header parentheses', () => {
  const ds = analyzeTable([['年', '人口（人）', '面積（平方公里）', '營收（含稅）'], ['2021', '10', '5', '1'], ['2022', '11', '5', '2'], ['2023', '12', '5', '3']]);
  assert.deepEqual(ds.series.map((x) => x.unit), ['人', '平方公里', '']);
});
check('single unit line applies to all columns', () => {
  const ds = analyzeTable([['報表'], ['單位：新臺幣千元'], ['年', '收入', '支出'], ['2021', '1', '2'], ['2022', '2', '3'], ['2023', '3', '4']]);
  assert.equal(ds.unit, '新臺幣千元');
  assert.deepEqual(ds.series.map((x) => x.unit), ['新臺幣千元', '新臺幣千元']);
});
check('unit list mapped only when counts match', () => {
  const rows = (u) => [['報表'], [u], ['年', '營收', '來客數', '客單價'], ['2021', '1', '2', '3'], ['2022', '2', '3', '4'], ['2023', '3', '4', '5']];
  assert.deepEqual(analyzeTable(rows('單位：萬元；人次；元')).series.map((x) => x.unit), ['萬元', '人次', '元']);
  assert.deepEqual(analyzeTable(rows('單位：萬元；人次')).series.map((x) => x.unit), ['', '', '']);
});
check('unit line stops before the next label', () => {
  const ds = analyzeTable([['報表'], ['單位：億元  資料來源：主計總處'], ['年', 'GDP'], ['2021', '1'], ['2022', '2'], ['2023', '3']]);
  assert.equal(ds.unit, '億元');
});
check('unit kept when years are in the header', () => {
  const ds = analyzeTable([['單位：億元'], ['指標', '2019', '2020', '2021', '2022'], ['出口', '1', '2', '3', '4'], ['進口', '1', '2', '2', '3']]);
  assert.equal(ds.kind, 'timeseries');
  assert.deepEqual(ds.series.map((x) => x.unit), ['億元', '億元']);
});
check('percent unit makes a rate', () => {
  const ds = analyzeTable([['單位：%'], ['年', '失業率'], ['2021', '3.9'], ['2022', '3.7'], ['2023', '3.5']]);
  assert.ok(ds.series[0].isRate);
});
check('categorical measures carry units', () => {
  const ds = analyzeTable([['縣市', '人口（人）'], ['甲', '10'], ['乙', '20'], ['丙', '30']]);
  assert.equal(ds.measures[0].unit, '人');
});

console.log('== seasonality on a fast-growing series');
// 48 months, +4% a month growth, December ×1.25, February ×0.85, one dip in 2023-04
const gp = [];
const gv = [];
for (let i = 0; i < 48; i++) {
  const y = 2021 + Math.floor(i / 12);
  const m = i % 12 + 1;
  gp.push({ idx: y * 12 + m - 1, label: `${y}-${String(m).padStart(2, '0')}` });
  let v = 200 * Math.pow(1.04, i) * (m === 12 ? 1.25 : m === 2 ? 0.85 : 1) * (1 + 0.01 * Math.sin(i * 7));
  if (y === 2023 && m === 4) v *= 0.75;
  gv.push(v);
}
const gst = seriesStats({ name: '線上營收', values: gv, isRate: false }, gp, 'M');
check('trend does not inflate the seasonal index', () => {
  assert.equal(gst.seasonal.high.sub, 12);
  assert.equal(gst.seasonal.low.sub, 2);
  const dec = gst.seasonal.indices[11].index;
  const jan = gst.seasonal.indices[0].index;
  assert.ok(dec > 118 && dec < 130, 'Dec ' + dec);
  assert.ok(jan > 95 && jan < 105, 'Jan ' + jan);
});
check('outliers use YoY: the dip and its base effect, no January artefacts', () => {
  const labels = gst.outliers.map((o) => o.label);
  assert.ok(labels.includes('2023-04'), JSON.stringify(gst.outliers));
  assert.ok(labels.includes('2024-04'), JSON.stringify(gst.outliers));
  assert.ok(!labels.some((l) => l.endsWith('-01')), JSON.stringify(gst.outliers));
  assert.equal(gst.outliers[0].basis, 'yoy');
});
check('summary names the basis and the typical change', () => {
  const t = describeSeries({ name: '線上營收', isRate: false }, gst, '萬元');
  assert.match(t, /變動特別大的期別（與去年同期比，一般約 \+\d/);
});
check('two years are enough for a seasonal index', () => {
  const s2 = seriesStats({ name: 'x', values: gv.slice(0, 24), isRate: false }, gp.slice(0, 24), 'M');
  assert.equal(s2.seasonal.high.sub, 12);
  assert.equal(s2.seasonal.low.sub, 2);
});
check('18 months: no seasonal claim', () => {
  const s2 = seriesStats({ name: 'x', values: gv.slice(0, 18), isRate: false }, gp.slice(0, 18), 'M');
  assert.equal(s2.seasonal, undefined);
});
check('base effect labelled', () => {
  const later = gst.outliers.find((o) => o.label === '2024-04');
  assert.ok(later.baseEffect && !gst.outliers.find((o) => o.label === '2023-04').baseEffect);
  assert.match(describeSeries({ name: '線上營收', isRate: false }, gst, '萬元'), /2023-04（[+−][\d.]+%）、2024-04（\+[\d.]+%，基期效應）/);
});
check('quarterly seasonality', () => {
  const qp = [];
  const qv = [];
  for (let i = 0; i < 16; i++) {
    const y = 2020 + Math.floor(i / 4);
    const q = i % 4 + 1;
    qp.push({ idx: y * 4 + q - 1, label: `${y}Q${q}` });
    qv.push((100 + 3 * i) * [0.9, 1.0, 1.0, 1.1][q - 1]);
  }
  const sq = seriesStats({ name: 'q', values: qv, isRate: false }, qp, 'Q');
  assert.equal(sq.seasonal.high.sub, 4);
  assert.equal(sq.seasonal.low.sub, 1);
});
check('prompt explains the outlier basis', () => {
  const ds = { kind: 'timeseries', freq: 'M', title: '', unit: '', notes: [], warnings: [], periods: gp,
    series: [{ id: 0, name: '線上營收', isRate: false, unit: '萬元', values: gv }] };
  const prompt = buildPrompt(ds, [gst], [], [], '');
  assert.match(prompt, /## 線上營收（單位：萬元）/);
  assert.match(prompt, /與去年同期比，已避開季節因素/);
  assert.match(prompt, /季節指數（移動平均比率法/);
});

console.log('== 多表模式');
{
  const mk = (name, header, n, start, f) => {
    const rows = [['年月', header]];
    for (let i = 0; i < n; i++) { const k = start + i; rows.push([`${110 + Math.floor(k / 12)}年${k % 12 + 1}月`, String(f(k))]); }
    const ds = analyzeTable(rows);
    return { name, ds, stats: ds.series.map(s => seriesStats(s, ds.periods, ds.freq)), corr: correlations(ds), catStats: [] };
  };
  const wave = k => [3, -2, 5, 1, -4, 2, 6, -1, 0, 4, -3, 2][k % 12];
  const A = mk('營收表', '營收', 24, 0, k => 100 + k * 5 + wave(k) * 4);
  const B = mk('廣告表', '廣告費', 18, 6, k => 20 + k * 1 + wave(k));          // 從第 7 個月開始，重疊 18 期
  const C = mk('反向表', '庫存', 24, 0, k => 500 - k * 5 - wave(k) * 4);
  const cross = core.crossCorrelations([A, B, C]);
  check('pairs across tables, aligned on common periods', () => {
    const ab = cross.pairs.find(p => p.tableA === '營收表' && p.tableB === '廣告表');
    assert.equal(ab.n, 18);
    assert.ok(ab.r > 0.95, 'r=' + ab.r);
    assert.ok(ab.rChange > 0.9, 'rChange=' + ab.rChange);
    const ac = cross.pairs.find(p => p.tableA === '營收表' && p.tableB === '反向表');
    near(ac.r, -1, 1e-9);
    assert.equal(cross.pairs.length, 3);
  });
  check('aligned r equals pearson on the overlapping slice', () => {
    const ab = cross.pairs.find(p => p.tableA === '營收表' && p.tableB === '廣告表');
    near(ab.r, core.pearson(A.ds.series[0].values.slice(6), B.ds.series[0].values).r, 1e-12);
  });
  const yearly = (() => { const ds = analyzeTable([['年度', '人口'], ['110年', '1'], ['111年', '2'], ['112年', '3'], ['113年', '4']]);
    return { name: '年表', ds, stats: ds.series.map(s => seriesStats(s, ds.periods, ds.freq)), corr: [], catStats: [] }; })();
  const short = mk('短表', '試辦', 4, 0, k => k);
  check('notes: different frequency and too little overlap', () => {
    const c2 = core.crossCorrelations([A, yearly, short]);
    assert.equal(c2.pairs.length, 0);
    assert.ok(c2.notes.some(n => /頻率不同/.test(n)));
    assert.ok(c2.notes.some(n => /重疊的期間只有 4 期/.test(n)));
  });
  const cat = (() => { const ds = analyzeTable([['縣市', '人口'], ['甲', '10'], ['乙', '30'], ['丙', '20']]);
    return { name: '', ds, stats: [], corr: [], catStats: ds.measures.map(m => core.categoricalStats(ds, m)) }; })();
  check('multi prompt: every table, cross section, task line', () => {
    const p = core.buildMultiPrompt([A, B, cat], cross, '');
    assert.match(p, /^以下共有 3 張表/);
    assert.match(p, /# 表 1：營收表/); assert.match(p, /# 表 2：廣告表/); assert.match(p, /# 表 3：表 3/);
    assert.match(p, /## 各指標統計（程式計算）/);
    assert.match(p, /# 跨表相關係數/);
    assert.match(p, /「營收表」的 營收 與「廣告表」的 廣告費：r = [01]\.\d\d/);
    assert.match(p, /綜合以上 3 張表撰寫分析報告。$/);
    assert.equal((p.match(/請依系統指示撰寫完整的分析報告/g) || []).length, 0);
  });
  check('multi prompt: question replaces the task', () => {
    assert.match(core.buildMultiPrompt([A, B], cross, '廣告有效嗎？'), /# 使用者的問題\n廣告有效嗎？$/);
  });
  check('multi prompt: shrinks raw data to fit the budget', () => {
    const full = core.buildMultiPrompt([A, C], null, '');
    assert.match(full, /最近 24 期原始資料/);
    const tight = core.buildMultiPrompt([A, C], null, '', { maxChars: full.length - 400 });
    assert.match(tight, /最近 12 期原始資料/);
    const none = core.buildMultiPrompt([A, C], null, '', { maxChars: 1000 });
    assert.ok(!/期原始資料/.test(none));
    assert.match(none, /# 表 2：反向表/);
  });
  check('single-table prompt unchanged by the new options', () => {
    const p = core.buildPrompt(A.ds, A.stats, A.corr, [], '');
    assert.match(p, /# 最近 24 期原始資料/);
    assert.match(p, /請依系統指示撰寫完整的分析報告。$/);
  });

  console.log('== 聯網查名詞');
  check('lookup prompt lists tables, indicators and the question', () => {
    const p = core.buildLookupPrompt([A, cat], 'CPI 是什麼？');
    assert.match(p, /## 表 1：營收表/); assert.match(p, /- 指標：營收/); assert.match(p, /數值欄位：人口/);
    assert.match(p, /# 使用者的問題\nCPI 是什麼？/);
  });
  check('parseQueries: JSON object, fenced, array, lines, fallback', () => {
    assert.deepEqual(core.parseQueries('{"queries":["消費者物價指數 定義","2023 通膨 原因"]}'), ['消費者物價指數 定義', '2023 通膨 原因']);
    assert.deepEqual(core.parseQueries('```json\n{"queries":["a b","a b","c d","e f","g h"]}\n```'), ['a b', 'c d', 'e f']);
    assert.deepEqual(core.parseQueries('<think>想一下 {"queries":["x"]}</think>["核心通膨 意思"]'), ['核心通膨 意思']);
    assert.deepEqual(core.parseQueries('1. 失業率 定義\n- 勞動參與率'), ['失業率 定義', '勞動參與率']);
    assert.deepEqual(core.parseQueries('{"queries": []}', ['備用']), ['備用']);
    assert.deepEqual(core.parseQueries('{壞掉', ['備用']), ['備用']);
    assert.deepEqual(core.parseQueries('', []), []);
  });
  check('fallbackQueries: question first, then table titles', () => {
    const f = core.fallbackQueries([A], '為什麼 112 年下降？');
    assert.equal(f[0], '為什麼 112 年下降？');
    assert.match(f[1], /營收/);
  });
  check('webContext: numbered sources, page excerpt, dedupe, safe urls', () => {
    const w = core.webContext([
      { query: 'CPI 定義', page: { title: '主計總處', url: 'https://example.org/cpi', text: '消費者物價指數  是…' + 'x'.repeat(3000) },
        results: [{ title: '主計總處', url: 'https://example.org/cpi', snippet: '重複' }, { title: '百科', url: 'https://example.com/w', snippet: '衡量物價' },
          { title: '壞', url: 'javascript:alert(1)', snippet: 's' }] },
      { query: '沒結果', results: [], page: null }
    ]);
    assert.deepEqual(w.sources, [{ n: 1, title: '主計總處', url: 'https://example.org/cpi' }, { n: 2, title: '百科', url: 'https://example.com/w' }]);
    assert.match(w.text, /^# 網路參考資料/);
    assert.match(w.text, /## 搜尋「CPI 定義」\n\[1\] 主計總處\n網頁內容摘錄：消費者物價指數 是…x+\n\[2\] 百科\n摘要：衡量物價/);
    assert.ok(!/沒結果|javascript/.test(w.text));
    assert.ok(w.text.length < 2200);
    assert.deepEqual(core.webContext([{ query: 'q', results: [], page: null }]), { text: '', sources: [] });
  });
  check('suggestQuestions', () => {
    const q = core.suggestQuestions([A, B], cross);
    assert.match(q[0], /為什麼會一起變動/);
    assert.ok(q.includes('這幾張表放在一起看，最需要注意的風險是什麼？'));
    assert.ok(q.length <= 5);
    assert.ok(core.suggestQuestions([cat], null).some(x => /為什麼乙的人口最高/.test(x)));
  });
}

console.log(failures ? `\n${failures} FAILED` : '\nALL PASSED');
process.exit(failures ? 1 : 0);
