// 統計資料的解析與計算。不碰 DOM，所有數字都由這裡精確算出，AI 只負責解讀。

// ---------- 文字解碼 ----------

/** 位元組轉文字：先看 BOM，再試 UTF-8，失敗就用 Big5（政府開放資料常見）。 */
export function decodeText(bytes) {
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: new TextDecoder('utf-8').decode(bytes.subarray(3)), encoding: 'UTF-8' };
  }
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(bytes.subarray(2)), encoding: 'UTF-16' };
  }
  if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
    return { text: new TextDecoder('utf-16be').decode(bytes.subarray(2)), encoding: 'UTF-16' };
  }
  try {
    return { text: new TextDecoder('utf-8', { fatal: true }).decode(bytes), encoding: 'UTF-8' };
  } catch (e) {
    return { text: new TextDecoder('big5').decode(bytes), encoding: 'Big5' };
  }
}

// ---------- CSV ----------

var DELIMS = ['\t', ',', ';', '|'];

function countOutsideQuotes(line, ch) {
  var n = 0;
  var q = false;
  for (var i = 0; i < line.length; i++) {
    var c = line[i];
    if (c === '"') q = !q;
    else if (c === ch && !q) n++;
  }
  return n;
}

/** 猜分隔符號：在前 30 行出現次數最一致的那個。 */
export function detectDelimiter(text) {
  var lines = text.split(/\r?\n/).filter(function (l) { return l.trim(); }).slice(0, 30);
  var best = ',';
  var bestScore = -1;
  DELIMS.forEach(function (d) {
    var counts = lines.map(function (l) { return countOutsideQuotes(l, d); });
    var freq = {};
    counts.forEach(function (c) { if (c > 0) freq[c] = (freq[c] || 0) + 1; });
    var top = 0;
    Object.keys(freq).forEach(function (k) { top = Math.max(top, freq[k]); });
    if (top > bestScore) { bestScore = top; best = d; }
  });
  return best;
}

/** RFC 4180：支援引號、引號內換行與 "" 跳脫。 */
export function parseCsv(text, delim) {
  var rows = [];
  var row = [];
  var cell = '';
  var q = false;
  for (var i = 0; i < text.length; i++) {
    var c = text[i];
    if (q) {
      if (c === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++; } else q = false;
      } else cell += c;
    } else if (c === '"' && cell === '') {
      q = true;
    } else if (c === delim) {
      row.push(cell);
      cell = '';
    } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

// ---------- 數字 ----------

/** 全形英數與符號轉半形。 */
export function toHalfWidth(s) {
  return String(s).replace(/[\uff01-\uff5e]/g, function (ch) {
    return String.fromCharCode(ch.charCodeAt(0) - 0xfee0);
  }).replace(/\u3000/g, ' ');
}

var MISSING = /^(-+|—+|–|―|…+|\.{2,3}|x|na|n\/a|n\.a\.|null|nan|\*+|－+|無|不詳|不適用)$/i;

/**
 * 解析統計表中的數字：千分位、全形數字、百分比、(123) 與 △123 表示負數、
 * 數字後的 r（修正）p（初步）e（估計）* 等註記；「-」「…」「x」視為缺值。
 */
export function parseNumber(raw) {
  if (raw === null || raw === undefined) return { value: null, missing: true };
  if (typeof raw === 'number') return { value: isFinite(raw) ? raw : null, missing: !isFinite(raw) };
  var s = toHalfWidth(raw).trim().replace(/\u2212/g, '-');
  if (s === '') return { value: null, missing: true };
  if (MISSING.test(s)) return { value: null, missing: true };
  var negative = false;
  var percent = false;
  var m = /^\((.*)\)$/.exec(s);
  if (m) { negative = true; s = m[1].trim(); }
  if (/^[△▲]/.test(s)) { negative = true; s = s.slice(1).trim(); }
  if (/%$/.test(s)) { percent = true; s = s.slice(0, -1).trim(); }
  s = s.replace(/(\d)\s*(\(\s*[rpe]\s*\)|[rpe*]+)$/i, '$1');
  s = s.replace(/[,\s\u00a0']/g, '');
  if (!/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(s)) return { value: null, missing: false };
  var v = Number(s);
  if (!isFinite(v)) return { value: null, missing: false };
  return { value: negative ? -Math.abs(v) : v, missing: false, percent: percent };
}

// ---------- 期間 ----------

var CN_NUM = { '一': 1, '二': 2, '三': 3, '四': 4 };
var EN_MONTH = { jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6, jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12 };
export var PER_YEAR = { Y: 1, H: 2, Q: 4, M: 12, D: 365 };
export var FREQ_NAMES = { Y: '年', H: '半年', Q: '季', M: '月', D: '日' };

function toYear(digits, roc) {
  var y = parseInt(digits, 10);
  if (digits.length <= 3) return roc ? y + 1911 : null;
  return y;
}

function okYear(y) { return y !== null && y >= 1800 && y <= 2200; }

/**
 * 解析期間：2024、2024年、民國113年、113年、2024-01、2024/1、113.01、2024年1月、2024M01、Jan 2024、
 * 2024Q1、2024年第1季、113年第一季、2024上半年、2024 H1、2024-01-15、113/01/15、20240115…
 * 回傳 { freq, idx, year } 或 null；idx 是連續的期數（相鄰兩期差 1）。
 */
export function parsePeriod(raw) {
  if (raw === null || raw === undefined) return null;
  var s = toHalfWidth(raw).trim().replace(/\s+/g, ' ');
  if (!s || s.length > 24) return null;
  var m;
  var roc = /^民國/.test(s) || /年/.test(s);
  s = s.replace(/^民國\s*/, '');

  // 日
  m = /^(\d{2,4})\s*(?:年\s*|[-/.]\s*)(\d{1,2})\s*(?:月\s*|[-/.]\s*)(\d{1,2})\s*日?$/.exec(s) ||
      /^(\d{4})(\d{2})(\d{2})$/.exec(s);
  if (m) {
    var yd = toYear(m[1], roc || m[1].length <= 3);
    var mo = +m[2];
    var da = +m[3];
    if (!okYear(yd) || mo < 1 || mo > 12 || da < 1 || da > 31) return null;
    return { freq: 'D', idx: Math.round(Date.UTC(yd, mo - 1, da) / 86400000), year: yd };
  }
  // 季
  m = /^(\d{2,4})\s*年?\s*[-/.]?\s*第?\s*([1-4一二三四])\s*季度?$/.exec(s) ||
      /^(\d{2,4})\s*年?\s*[-/.]?\s*Q\s*([1-4])$/i.exec(s);
  if (m) {
    var yq = toYear(m[1], roc || m[1].length <= 3);
    var q = CN_NUM[m[2]] || +m[2];
    if (!okYear(yq)) return null;
    return { freq: 'Q', idx: yq * 4 + q - 1, year: yq };
  }
  m = /^Q\s*([1-4])\s*[-/.\s]?\s*(\d{4})$/i.exec(s);
  if (m) return { freq: 'Q', idx: +m[2] * 4 + +m[1] - 1, year: +m[2] };
  // 半年
  m = /^(\d{2,4})\s*年?\s*[-/.]?\s*(上半年|下半年|H\s*[12])$/i.exec(s);
  if (m) {
    var yh = toYear(m[1], roc || m[1].length <= 3);
    if (!okYear(yh)) return null;
    var h = /上|1/.test(m[2]) ? 1 : 2;
    return { freq: 'H', idx: yh * 2 + h - 1, year: yh };
  }
  // 月
  m = /^(\d{2,4})\s*(年\s*|[-/.]\s*)(\d{1,2})\s*月?$/.exec(s);
  if (m) {
    // 「12.5」這類小數不是期間：沒有「年」時，以「.」分隔的月份必須是兩位數，民國年也要在合理範圍
    if (!roc && m[2].trim() === '.' && m[3].length !== 2) return null;
    if (!roc && m[1].length <= 3 && (+m[1] < 40 || +m[1] > 200)) return null;
    var ym = toYear(m[1], roc || m[1].length <= 3);
    var mm = +m[3];
    if (!okYear(ym) || mm < 1 || mm > 12) return null;
    return { freq: 'M', idx: ym * 12 + mm - 1, year: ym };
  }
  m = /^(\d{4})\s*M\s*(\d{1,2})$/i.exec(s) || /^(\d{4})(\d{2})$/.exec(s);
  if (m) {
    var ym2 = +m[1];
    var mm2 = +m[2];
    if (!okYear(ym2) || mm2 < 1 || mm2 > 12) return null;
    return { freq: 'M', idx: ym2 * 12 + mm2 - 1, year: ym2 };
  }
  m = /^([a-z]{3})[a-z]*\.?[\s\-/,]*(\d{2}|\d{4})$/i.exec(s);
  if (m && EN_MONTH[m[1].toLowerCase()]) {
    var ye = m[2].length === 2 ? 2000 + +m[2] : +m[2];
    return { freq: 'M', idx: ye * 12 + EN_MONTH[m[1].toLowerCase()] - 1, year: ye };
  }
  // 年（兩、三位數必須有「年」或「民國」才算，避免把一般數字當年份）
  m = /^(\d{2,4})\s*(年度?)?$/.exec(s);
  if (m && (m[1].length === 4 || roc)) {
    var yy = toYear(m[1], roc);
    if (!okYear(yy)) return null;
    return { freq: 'Y', idx: yy, year: yy };
  }
  return null;
}

/** 由期數還原年份與期別（季別、月份…），給季節性分析用。 */
export function periodParts(freq, idx) {
  if (freq === 'M') return { year: Math.floor(idx / 12), sub: idx % 12 + 1 };
  if (freq === 'Q') return { year: Math.floor(idx / 4), sub: idx % 4 + 1 };
  if (freq === 'H') return { year: Math.floor(idx / 2), sub: idx % 2 + 1 };
  if (freq === 'Y') return { year: idx, sub: 1 };
  var d = new Date(idx * 86400000);
  return { year: d.getUTCFullYear(), sub: d.getUTCMonth() + 1 };
}

// ---------- 表格結構 ----------

var NOTE_START = /^(資料來源|來源|說明|附註|附記|註|備註|source|note)/i;
var PERIOD_HINT = /年|月|季|期|日期|時間|year|date|period|time|month|quarter/i;
var RATE_HINT = /%|％|率|百分比|占比|佔比|比重|rate|ratio|percent/i;
var TOTAL_LABEL = /^(總計|合計|總數|總和|小計|全國|全體|全部|總平均|total|sum|all)$/i;

function cleanCell(v) {
  if (v === null || v === undefined) return '';
  return String(v).replace(/\u00a0/g, ' ').trim();
}

function nonEmpty(row) {
  return row.filter(function (c) { return c !== ''; }).length;
}

function isDataLike(cell) {
  return cell !== '' && parseNumber(cell).value !== null && !parsePeriod(cell);
}

function dataRatio(row) {
  var n = nonEmpty(row);
  if (!n) return 0;
  return row.filter(isDataLike).length / n;
}

/**
 * 把二維表格（字串陣列）整理成分析用的資料集：
 * 找出標題、單位、註解、表頭（含兩層表頭），判斷是時間序列（期間在列或在欄、長格式）或類別資料。
 * opts.transpose = true 時先行列互換。
 */
export function analyzeTable(input, opts) {
  opts = opts || {};
  var rows = input.map(function (r) { return (r || []).map(cleanCell); });
  if (opts.transpose) rows = transpose(rows);
  rows = rows.filter(function (r) { return nonEmpty(r) > 0; });
  var notes = [];
  var warnings = [];

  // 表格上方的標題列、下方的註解列
  var top = [];
  while (rows.length > 2 && (nonEmpty(rows[0]) <= 1 ||
         (nonEmpty(rows[0]) === 2 && nonEmpty(rows[1]) >= 4 && !rows[0].some(isDataLike)))) {
    top.push(rows.shift().filter(Boolean).join(' '));
  }
  var bottom = [];
  while (rows.length > 2) {
    var last = rows[rows.length - 1];
    var first = last.find(function (c) { return c !== ''; }) || '';
    if (NOTE_START.test(first) || (nonEmpty(last) <= 1 && !isDataLike(first) && !parsePeriod(first))) bottom.unshift(rows.pop().filter(Boolean).join(' '));
    else break;
  }
  // 表格中間也可能夾著「註：」之類的列
  rows = rows.filter(function (r) {
    var f = r.find(function (c) { return c !== ''; }) || '';
    if (NOTE_START.test(f) && nonEmpty(r) <= 2) { bottom.push(r.filter(Boolean).join(' ')); return false; }
    return true;
  });
  var title = top.length ? top[0] : '';
  notes = top.slice(1).concat(bottom);
  var unit = '';
  top.concat(bottom).forEach(function (t) {
    var u = /單位\s*[:：]\s*([^)）\n]+)/.exec(t) || /\bunits?\s*[:：]\s*([^)\n]+)/i.exec(t);
    if (u && !unit) unit = u[1].split(/\s{2,}|\s+(?=[^\s:：]+[:：])/)[0].trim().replace(/[。.]$/, '');
  });
  if (!unit && opts.unit) unit = opts.unit;

  var width = rows.reduce(function (w, r) { return Math.max(w, r.length); }, 0);
  rows = rows.map(function (r) { while (r.length < width) r.push(''); return r; });
  if (rows.length < 2 || width < 2) {
    return { kind: 'empty', title: title, unit: unit, notes: notes, warnings: ['資料太少，至少需要兩欄、兩列'] };
  }

  // 表頭：第一列大多不是數字才算表頭；兩層表頭（上層合併儲存格）要合併
  var header;
  var headerRows = 0;
  if (dataRatio(rows[0]) < 0.5) {
    header = rows[0].slice();
    headerRows = 1;
    var r1 = rows[1];
    if (rows.length > 3 && (rows[0].indexOf('') >= 0 || r1[0] === '') && r1.filter(isDataLike).length === 0 && nonEmpty(r1) >= 2 &&
        !parsePeriod(r1[0]) && dataRatio(rows[2]) >= 0.5) {
      var carry = '';
      header = rows[0].map(function (h, c) {
        if (h) carry = h;
        var low = r1[c];
        var up = h || (c > 0 ? carry : '');
        if (!low) return up;
        return up && up !== low ? up + ' ' + low : low;
      });
      headerRows = 2;
    }
  } else {
    header = rows[0].map(function (_, c) { return '欄' + (c + 1); });
  }
  header = header.map(function (h, c) { return h || (c === 0 ? '項目' : '欄' + (c + 1)); });
  var data = rows.slice(headerRows);
  mergeSplitPeriods(header, data, warnings);

  var cols = header.map(function (h, c) {
    var vals = data.map(function (r) { return r[c]; });
    var filled = vals.filter(function (v) { return v !== ''; });
    var num = 0;
    var miss = 0;
    var per = 0;
    var pct = 0;
    filled.forEach(function (v) {
      var p = parseNumber(v);
      if (p.value !== null) { num++; if (p.percent) pct++; } else if (p.missing) miss++;
      if (parsePeriod(v)) per++;
    });
    var n = filled.length || 1;
    return {
      index: c, name: h, filled: filled.length,
      isPeriod: per / n >= 0.8 && per >= 2,
      isNumeric: num >= 1 && (num + miss) / n >= 0.8,
      percent: pct > 0 && pct >= num / 2
    };
  });

  var base = { title: title, unit: unit, notes: notes, warnings: warnings, header: header };

  // 1. 期間在某一欄（優先第一欄）
  var periodCol = cols.find(function (c) { return c.isPeriod && (c.index === 0 || PERIOD_HINT.test(c.name)); });
  if (periodCol) return buildFromPeriodColumn(base, data, cols, periodCol);

  // 2. 期間在表頭（每一列是一個指標）
  var headPeriods = header.map(function (h) { return parsePeriod(h); });
  var periodCount = headPeriods.filter(Boolean).length;
  if (periodCount >= 3 && periodCount >= (header.length - 1) * 0.6) {
    var t = analyzeTable([header].concat(data), { transpose: true, unit: unit });
    t.title = t.title || title;
    t.unit = t.unit || unit;
    t.notes = notes.concat(t.notes || []);
    t.warnings = warnings.concat(['期間在表頭，已自動行列互換'], t.warnings || []);
    return t;
  }

  // 3. 類別資料
  return buildCategorical(base, data, cols);
}

/** 「年」「月」（或「季」）分成兩欄時合併成一個期間欄。 */
function mergeSplitPeriods(header, data, warnings) {
  for (var c = 0; c + 1 < header.length; c++) {
    if (!/^(年|年度|年別|year)$/i.test(header[c].replace(/\s/g, ''))) continue;
    var next = header[c + 1].replace(/\s/g, '');
    var isMonth = /^(月|月份|月別|month)$/i.test(next);
    var isQuarter = /^(季|季別|quarter)$/i.test(next);
    if (!isMonth && !isQuarter) continue;
    data.forEach(function (r) {
      var y = toHalfWidth(r[c]).trim();
      var sub = toHalfWidth(r[c + 1]).trim().replace(/^第|[月季]$/g, '').replace(/^Q/i, '');
      if (y && /^\d{1,2}$|^[一二三四]$/.test(sub)) {
        r[c] = /年/.test(y) || y.length > 3 ? y.replace(/年$/, '') + (isMonth ? '-' + sub.padStart(2, '0') : '年第' + sub + '季') : y + '年' + (isMonth ? sub + '月' : '第' + sub + '季');
      }
      r.splice(c + 1, 1);
    });
    header[c] = isMonth ? '年月' : '年季';
    header.splice(c + 1, 1);
    warnings.push('「年」與「' + next + '」兩欄已合併為期間');
    return;
  }
}

function transpose(rows) {
  var width = rows.reduce(function (w, r) { return Math.max(w, r.length); }, 0);
  var out = [];
  for (var c = 0; c < width; c++) out.push(rows.map(function (r) { return r[c] === undefined ? '' : r[c]; }));
  return out;
}

function isRateName(name, unit) {
  return RATE_HINT.test(name || '') || /^[%％]$|百分比/.test(unit || '');
}

var UNIT_WORD = /^(?:元|圓|美元|日圓|日元|人民幣|歐元|港幣|新?[臺台]幣元?|人|人次|戶|家|件|輛|[臺台]|艘|架|部|支|張|筆|頭|隻|株|棟|間|床|所|校|班|公噸|噸|公斤|公克|克|公升|升|度|千瓦時|瓩|平方公里|公頃|公畝|坪|公里|公尺|次|個|天|日|小時|分鐘|歲|點|倍|元\/\S{1,4}|%|％|‰)$/;
var UNIT_LATIN = /^(?:US\$|NT\$|\$|USD|TWD|NTD|kg|g|t|km2?|m2|m|mm|cm|°C|℃|kWh|MWh|GWh|L|ml)$/i;

function looksLikeUnit(u) {
  u = (u || '').replace(/\s/g, '');
  if (!u || u.length > 12) return false;
  if (UNIT_LATIN.test(u)) return true;
  var rest = u.replace(/^(?:新[臺台]幣|美金)?(?:百萬|千萬|十億|百億|千億|[十百千萬億兆])?/, '');
  return rest === '' || UNIT_WORD.test(rest);
}

/** 欄名結尾括號裡的單位，例如「人口（人）」→「人」；括號裡不像單位（例如「含稅」）就不算。 */
function headerUnit(name) {
  var m = /[（(]\s*([^()（）]{1,12}?)\s*[)）]\s*$/.exec(name || '');
  return m && looksLikeUnit(m[1]) ? m[1] : '';
}

/**
 * 每個數值欄的單位：欄名括號優先；「單位：」只有一個就全部套用；
 * 列了好幾個（萬元；人次；%）而且個數剛好等於欄數才依序對應。對不上就留白，不亂套。
 */
function columnUnits(cols, unit) {
  var list = unit ? unit.split(/\s*[；;，,、]\s*/).filter(Boolean) : [];
  var isPct = function (u) { return /^[%％]$|百分比|百分點/.test(u); };
  var others = list.filter(function (u) { return !isPct(u); });
  var hasPct = others.length < list.length;
  return cols.map(function (c, i) {
    var h = headerUnit(c.name);
    if (h) return h;
    if (list.length === 1) return list[0];
    if (list.length === cols.length) return list[i];
    // 「千人；%」這種依種類列單位的寫法：比率欄用 %，其他欄用唯一的另一個單位
    if (hasPct && others.length === 1) return RATE_HINT.test(c.name) || c.percent ? '%' : others[0];
    return '';
  });
}

function dominantFreq(parsed) {
  var count = {};
  parsed.forEach(function (p) { if (p) count[p.freq] = (count[p.freq] || 0) + 1; });
  var best = null;
  Object.keys(count).forEach(function (f) { if (!best || count[f] > count[best]) best = f; });
  return best;
}

function buildFromPeriodColumn(base, data, cols, periodCol) {
  var parsed = data.map(function (r) { return parsePeriod(r[periodCol.index]); });
  var freq = dominantFreq(parsed);
  var dropped = [];
  var rowsUsed = [];
  data.forEach(function (r, i) {
    var p = parsed[i];
    if (p && p.freq === freq) rowsUsed.push({ row: r, p: p });
    else if (r[periodCol.index]) dropped.push(r[periodCol.index]);
  });
  if (dropped.length) {
    base.warnings.push('有 ' + dropped.length + ' 列不是「' + FREQ_NAMES[freq] + '」資料（例如「' + dropped[0] + '」），已排除');
  }
  var valueCols = cols.filter(function (c) { return c.isNumeric && c.index !== periodCol.index; });
  var unitOf = {};
  columnUnits(valueCols, base.unit).forEach(function (u, i) { unitOf[valueCols[i].index] = u; });
  var textCols = cols.filter(function (c) { return !c.isNumeric && !c.isPeriod && c.index !== periodCol.index; });
  var distinct = {};
  rowsUsed.forEach(function (x) { distinct[x.p.idx] = true; });
  var nDistinct = Object.keys(distinct).length;

  var series = [];
  var labels = {};
  rowsUsed.forEach(function (x) { if (!labels[x.p.idx]) labels[x.p.idx] = x.row[periodCol.index]; });

  if (nDistinct < rowsUsed.length * 0.9 && textCols.length) {
    // 長格式：期間 + 類別 + 數值 → 每個類別一條序列
    var cat = textCols[0];
    var byName = {};
    var order = [];
    rowsUsed.forEach(function (x) {
      valueCols.forEach(function (vc) {
        var key = x.row[cat.index] + (valueCols.length > 1 ? ' · ' + vc.name : '');
        if (!byName[key]) {
          byName[key] = { name: key, map: {}, isRate: isRateName(vc.name, unitOf[vc.index]) || vc.percent, unit: unitOf[vc.index], col: vc.index };
          order.push(key);
        }
        var v = parseNumber(x.row[vc.index]).value;
        if (v !== null) byName[key].map[x.p.idx] = v;
      });
    });
    if (textCols.length > 1) base.warnings.push('長格式資料只依「' + cat.name + '」分組，其他文字欄位未使用');
    series = order.map(function (k) { return byName[k]; });
  } else {
    if (nDistinct < rowsUsed.length) base.warnings.push('有重複的期間，只採用第一筆');
    series = valueCols.map(function (vc) {
      var map = {};
      rowsUsed.forEach(function (x) {
        if (map[x.p.idx] !== undefined) return;
        var v = parseNumber(x.row[vc.index]).value;
        if (v !== null) map[x.p.idx] = v;
      });
      return { name: vc.name, map: map, isRate: isRateName(vc.name, unitOf[vc.index]) || vc.percent, unit: unitOf[vc.index], col: vc.index };
    });
  }

  var idxs = Object.keys(labels).map(Number).sort(function (a, b) { return a - b; });
  var periods = idxs.map(function (i) { return { idx: i, label: labels[i] }; });
  var out = Object.assign(base, {
    kind: 'timeseries',
    freq: freq,
    periodHeader: periodCol.name,
    periods: periods,
    series: series.filter(function (s) { return Object.keys(s.map).length > 0; }).map(function (s, i) {
      return { id: i, name: s.name, isRate: s.isRate, unit: s.unit || '', values: idxs.map(function (k) { return s.map[k] === undefined ? null : s.map[k]; }) };
    })
  });
  if (!out.series.length) {
    out.kind = 'empty';
    out.warnings.push('找到期間欄「' + periodCol.name + '」，但沒有可以計算的數值欄位');
  }
  return out;
}

function buildCategorical(base, data, cols) {
  var labelCol = cols.find(function (c) { return !c.isNumeric; }) || cols[0];
  var measures = cols.filter(function (c) { return c.isNumeric && c.index !== labelCol.index; });
  if (!measures.length) {
    return Object.assign(base, { kind: 'empty', warnings: base.warnings.concat(['找不到數值欄位，請確認第一列是否為欄位名稱']) });
  }
  var units = columnUnits(measures, base.unit);
  var labels = data.map(function (r, i) { return r[labelCol.index] || '第 ' + (i + 1) + ' 列'; });
  var totalRows = labels.map(function (l) { return TOTAL_LABEL.test(l.replace(/\s/g, '')); });
  return Object.assign(base, {
    kind: 'categorical',
    labelHeader: labelCol.name,
    categories: labels,
    totalRows: totalRows,
    measures: measures.map(function (m, i) {
      return {
        id: i, name: m.name, isRate: isRateName(m.name, units[i]) || m.percent, unit: units[i],
        values: data.map(function (r) { return parseNumber(r[m.index]).value; })
      };
    })
  });
}

// ---------- 基本統計 ----------

function sum(a) { return a.reduce(function (s, x) { return s + x; }, 0); }

function quantile(sorted, q) {
  if (!sorted.length) return null;
  var pos = (sorted.length - 1) * q;
  var lo = Math.floor(pos);
  var hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export function describe(values) {
  var v = values.filter(function (x) { return x !== null && isFinite(x); });
  var n = v.length;
  if (!n) return { n: 0 };
  var sorted = v.slice().sort(function (a, b) { return a - b; });
  var mean = sum(v) / n;
  var variance = n > 1 ? sum(v.map(function (x) { return (x - mean) * (x - mean); })) / (n - 1) : 0;
  var std = Math.sqrt(variance);
  return {
    n: n, mean: mean, median: quantile(sorted, 0.5), std: std, cv: mean !== 0 ? std / Math.abs(mean) : null,
    q1: quantile(sorted, 0.25), q3: quantile(sorted, 0.75), min: sorted[0], max: sorted[n - 1]
  };
}

/** 皮爾森相關係數（只用兩邊都有值的期數）。 */
export function pearson(a, b) {
  var x = [];
  var y = [];
  for (var i = 0; i < a.length; i++) {
    if (a[i] !== null && b[i] !== null && isFinite(a[i]) && isFinite(b[i])) { x.push(a[i]); y.push(b[i]); }
  }
  var n = x.length;
  if (n < 3) return { r: null, n: n };
  var mx = sum(x) / n;
  var my = sum(y) / n;
  var sxy = 0;
  var sxx = 0;
  var syy = 0;
  for (var k = 0; k < n; k++) {
    sxy += (x[k] - mx) * (y[k] - my);
    sxx += (x[k] - mx) * (x[k] - mx);
    syy += (y[k] - my) * (y[k] - my);
  }
  if (!sxx || !syy) return { r: null, n: n };
  return { r: sxy / Math.sqrt(sxx * syy), n: n };
}

/** 最小平方法直線：y = a + b·x。 */
export function linreg(xs, ys) {
  var n = xs.length;
  if (n < 3) return null;
  var mx = sum(xs) / n;
  var my = sum(ys) / n;
  var sxy = 0;
  var sxx = 0;
  var syy = 0;
  for (var i = 0; i < n; i++) {
    sxy += (xs[i] - mx) * (ys[i] - my);
    sxx += (xs[i] - mx) * (xs[i] - mx);
    syy += (ys[i] - my) * (ys[i] - my);
  }
  if (!sxx) return null;
  var b = sxy / sxx;
  return { slope: b, intercept: my - b * mx, r2: syy ? (sxy * sxy) / (sxx * syy) : 1 };
}

// ---------- 時間序列統計 ----------

/** 變動：比率類用百分點（差值），其他用百分比。 */
function change(from, to, isRate) {
  var abs = to - from;
  var pct = !isRate && from !== 0 ? (abs / Math.abs(from)) * 100 : null;
  return { abs: abs, pct: pct };
}

/**
 * 單一時間序列的完整統計。values 與 periods 對齊（null = 缺值）。
 */
export function seriesStats(series, periods, freq) {
  var L = PER_YEAR[freq] || 1;
  var pts = [];
  periods.forEach(function (p, i) {
    var v = series.values[i];
    if (v !== null && v !== undefined && isFinite(v)) pts.push({ idx: p.idx, label: p.label, v: v, i: i });
  });
  var st = { n: pts.length, missing: periods.length - pts.length, isRate: series.isRate, freq: freq };
  if (!pts.length) return st;
  var byIdx = {};
  pts.forEach(function (p) { byIdx[p.idx] = p; });
  var first = pts[0];
  var last = pts[pts.length - 1];
  st.first = { label: first.label, value: first.v };
  st.last = { label: last.label, value: last.v };
  Object.assign(st, describe(pts.map(function (p) { return p.v; })));
  var minP = pts.reduce(function (a, p) { return p.v < a.v ? p : a; });
  var maxP = pts.reduce(function (a, p) { return p.v > a.v ? p : a; });
  st.minAt = minP.label;
  st.maxAt = maxP.label;
  // 最新值高於多少比例的其他期數
  st.lastPct = pts.length > 1 ? pts.filter(function (p) { return p.v < last.v; }).length / (pts.length - 1) : null;

  if (pts.length >= 2) {
    var prev = pts[pts.length - 2];
    st.prev = { label: prev.label, value: prev.v, gap: last.idx - prev.idx > 1 };
    st.pop = change(prev.v, last.v, series.isRate);
  }
  if (freq !== 'D') {
    var ly = byIdx[last.idx - L];
    if (ly && L > 1) {
      st.yoy = Object.assign({ label: ly.label, value: ly.v }, change(ly.v, last.v, series.isRate));
    } else if (ly && L === 1) {
      st.yoy = null; // 年資料的「較上期」就是年增
    }
    // 年增率序列（給長條圖）
    st.yoySeries = pts.filter(function (p) { return byIdx[p.idx - L]; }).map(function (p) {
      var c = change(byIdx[p.idx - L].v, p.v, series.isRate);
      return { label: p.label, idx: p.idx, value: series.isRate ? c.abs : c.pct };
    }).filter(function (x) { return x.value !== null && isFinite(x.value); });
  }
  var spanYears = freq === 'D' ? (last.idx - first.idx) / 365.25 : (last.idx - first.idx) / L;
  st.spanYears = spanYears;
  if (!series.isRate && first.v > 0 && last.v > 0 && spanYears >= 1) {
    st.cagr = (Math.pow(last.v / first.v, 1 / spanYears) - 1) * 100;
  }
  if (pts.length >= 4) {
    var reg = linreg(pts.map(function (p) { return freq === 'D' ? p.idx / 365.25 : p.idx / L; }),
      pts.map(function (p) { return p.v; }));
    if (reg) st.trend = { perYear: reg.slope, r2: reg.r2 };
  }

  // 連續上升／下降（只看相鄰的期）
  var streak = 0;
  var dir = 0;
  for (var k = pts.length - 1; k > 0; k--) {
    if (pts[k].idx - pts[k - 1].idx !== 1) break;
    var d = Math.sign(pts[k].v - pts[k - 1].v);
    if (!d || (dir && d !== dir)) break;
    dir = d;
    streak++;
  }
  if (streak >= 2) st.streak = { dir: dir > 0 ? 'up' : 'down', length: streak };

  // 季節性（移動平均比率法）：每期 ÷ 趨勢，同月（季）取中位數，再調整成平均 100。
  // 趨勢用以該期為中心的 2×12（季資料 2×4）移動平均；頭尾一年沒有完整視窗，用最近一年的趨勢在對數尺度上外插，
  // 這樣三年資料每個月就有三個比率，中位數不會被單一異常值拉走。
  if ((freq === 'M' || freq === 'Q') && !series.isRate && pts.every(function (p) { return p.v > 0; })) {
    var half = L / 2;
    var cma = [];
    pts.forEach(function (p) {
      var total = 0;
      for (var w = -half; w <= half; w++) {
        var q = byIdx[p.idx + w];
        if (!q) return; // 視窗內有缺值就跳過這一期
        total += (w === -half || w === half) ? q.v / 2 : q.v;
      }
      cma.push({ idx: p.idx, lv: Math.log(total / L) });
    });
    if (cma.length >= L) {
      var trendAt = function (idx) {
        var r = cma.findIndex(function (c) { return c.idx >= idx; });
        if (r >= 0 && cma[r].idx === idx) return cma[r].lv;
        if (r > 0) return cma[r - 1].lv + (cma[r].lv - cma[r - 1].lv) * (idx - cma[r - 1].idx) / (cma[r].idx - cma[r - 1].idx);
        var seg = r === 0 ? cma.slice(0, L) : cma.slice(-L);
        var fit = linreg(seg.map(function (c) { return c.idx; }), seg.map(function (c) { return c.lv; }));
        return fit ? fit.intercept + fit.slope * idx : seg[r === 0 ? 0 : seg.length - 1].lv;
      };
      var ratios = {};
      pts.forEach(function (p) {
        var sub = periodParts(freq, p.idx).sub;
        (ratios[sub] = ratios[sub] || []).push(p.v / Math.exp(trendAt(p.idx)));
      });
      var raw = [];
      for (var k2 = 1; k2 <= L && raw.length === k2 - 1; k2++) {
        if (ratios[k2] && ratios[k2].length >= 2) raw.push(quantile(ratios[k2].slice().sort(function (x, y) { return x - y; }), 0.5));
      }
      if (raw.length === L) {
        var norm = sum(raw) / L;
        var idxs = raw.map(function (r, i) { return { sub: i + 1, index: (r / norm) * 100 }; });
        var hi = idxs.reduce(function (a, x) { return x.index > a.index ? x : a; });
        var lo = idxs.reduce(function (a, x) { return x.index < a.index ? x : a; });
        var years = Math.min.apply(null, Object.keys(ratios).map(function (k) { return ratios[k].length; }));
        st.seasonal = { years: years, indices: idxs, high: hi, low: lo, strength: hi.index - lo.index };
      }
    }
  }

  // 異常變動：變動的穩健 z 分數（中位數與 MAD），|z| > 3.5。
  // 季節性明顯時改看「與去年同期比」，免得把每年固定的旺季、淡季當成異常。
  var usePct = !series.isRate && pts.every(function (p) { return p.v > 0; });
  var basis = st.seasonal && st.seasonal.strength >= 10 ? 'yoy' : 'pop';
  var changes = [];
  pts.forEach(function (p) {
    var ref = basis === 'yoy' ? byIdx[p.idx - L] : byIdx[p.idx - 1];
    if (ref) changes.push({ idx: p.idx, label: p.label, value: usePct ? (p.v / ref.v - 1) * 100 : p.v - ref.v });
  });
  if (changes.length >= 8) {
    var cs = changes.map(function (c) { return c.value; }).sort(function (x, y) { return x - y; });
    var med = quantile(cs, 0.5);
    var mad = quantile(changes.map(function (c) { return Math.abs(c.value - med); }).sort(function (x, y) { return x - y; }), 0.5);
    if (mad > 0) {
      st.outliers = changes.map(function (c) {
        return { idx: c.idx, label: c.label, change: c.value, z: 0.6745 * (c.value - med) / mad, pct: usePct, basis: basis, typical: med };
      }).filter(function (c) { return Math.abs(c.z) > 3.5; })
        .sort(function (x, y) { return Math.abs(y.z) - Math.abs(x.z); }).slice(0, 5);
      // 與去年同期比時，前一年的異常會在隔年同期以反方向出現：標成基期效應
      st.outliers.forEach(function (o) {
        o.baseEffect = basis === 'yoy' && st.outliers.some(function (q) { return q.idx === o.idx - L && q.z * o.z < 0; });
      });
    }
  }
  return st;
}

/** 各序列兩兩相關（水準值與變動率），依 |r| 排序。 */
export function correlations(ds) {
  if (ds.kind !== 'timeseries' || ds.series.length < 2) return [];
  function changes(s) {
    return s.values.map(function (v, i) {
      if (i === 0) return null;
      var prev = s.values[i - 1];
      if (v === null || prev === null || ds.periods[i].idx - ds.periods[i - 1].idx !== 1) return null;
      return s.isRate || prev === 0 ? v - prev : (v / prev - 1) * 100;
    });
  }
  var out = [];
  var list = ds.series.slice(0, 12);
  for (var a = 0; a < list.length; a++) {
    for (var b = a + 1; b < list.length; b++) {
      var lv = pearson(list[a].values, list[b].values);
      if (lv.r === null || lv.n < 6) continue;
      var ch = pearson(changes(list[a]), changes(list[b]));
      out.push({ a: list[a].name, b: list[b].name, n: lv.n, r: lv.r, rChange: ch.n >= 6 ? ch.r : null });
    }
  }
  out.sort(function (x, y) { return Math.abs(y.r) - Math.abs(x.r); });
  return out.slice(0, 15);
}

/** 類別資料的統計：排名、占比、集中度。總計列不參與排名。 */
export function categoricalStats(ds, measure) {
  var items = [];
  var totalRow = null;
  ds.categories.forEach(function (label, i) {
    var v = measure.values[i];
    if (v === null || !isFinite(v)) return;
    if (ds.totalRows[i]) { if (!totalRow) totalRow = { label: label, value: v }; return; }
    items.push({ label: label, value: v });
  });
  var st = describe(items.map(function (x) { return x.value; }));
  st.isRate = measure.isRate;
  st.items = items.slice().sort(function (a, b) { return b.value - a.value; });
  st.totalRow = totalRow;
  if (!measure.isRate && items.length && items.every(function (x) { return x.value >= 0; })) {
    var total = sum(items.map(function (x) { return x.value; }));
    st.total = total;
    if (total > 0) {
      st.items.forEach(function (x) { x.share = (x.value / total) * 100; });
      st.top3Share = sum(st.items.slice(0, 3).map(function (x) { return x.share; }));
      st.hhi = sum(st.items.map(function (x) { return x.share * x.share; }));
    }
    if (totalRow && total > 0) st.totalDiff = totalRow.value - total;
  }
  return st;
}

// ---------- 數字格式 ----------

export function fmt(v, digits) {
  if (v === null || v === undefined || !isFinite(v)) return '—';
  var a = Math.abs(v);
  var d = digits !== undefined ? digits : a >= 1000 ? 0 : a >= 100 ? 1 : a >= 1 ? 2 : a === 0 ? 0 : 3;
  // 不用 toLocaleString：各 JS 引擎在進位邊界的結果不完全相同（閘道用 Jint 執行這個檔案）。
  // 這裡照瀏覽器 toLocaleString 的規則自己做：以最短的十進位寫法（String(數字)）四捨五入，7.305 → 7.31。
  var s = String(a);
  if (s.indexOf('e') >= 0) {
    if (a >= 1) return String(v);
    s = '0'; // 小於 0.000001，四捨五入後是 0
  }
  var parts = s.split('.');
  var int = parts[0];
  var frac = parts[1] || '';
  if (frac.length > d) {
    var up = frac.charAt(d) >= '5';
    var digitsStr = int + frac.slice(0, d);
    if (up) {
      var arr = digitsStr.split('');
      var k = arr.length - 1;
      while (k >= 0 && arr[k] === '9') { arr[k] = '0'; k--; }
      if (k >= 0) arr[k] = String(Number(arr[k]) + 1);
      else arr.unshift('1');
      digitsStr = arr.join('');
    }
    int = digitsStr.slice(0, digitsStr.length - d) || '0';
    frac = d ? digitsStr.slice(digitsStr.length - d) : '';
  }
  frac = frac.replace(/0+$/, '');
  return (v < 0 || Object.is(v, -0) ? '-' : '') + int.replace(/\B(?=(\d{3})+$)/g, ',') + (frac ? '.' + frac : '');
}

export function fmtSigned(v, digits) {
  if (v === null || v === undefined || !isFinite(v)) return '—';
  return (v > 0 ? '+' : v < 0 ? '−' : '') + fmt(Math.abs(v), digits);
}

export function fmtPct(v) {
  if (v === null || v === undefined || !isFinite(v)) return '—';
  return fmtSigned(v, Math.abs(v) < 10 ? 2 : 1) + '%';
}

/** 變動的文字：比率類用百分點，其他用百分比（附絕對值）。 */
export function fmtChange(c, isRate) {
  if (!c) return '—';
  if (isRate) return fmtSigned(c.abs, 2) + ' 個百分點';
  return c.pct === null ? fmtSigned(c.abs) : fmtPct(c.pct) + '（' + fmtSigned(c.abs) + '）';
}

// ---------- 自動摘要（不用 AI） ----------

function subLabel(freq, n) {
  if (freq === 'M') return n + ' 月';
  if (freq === 'Q') return '第 ' + n + ' 季';
  return String(n);
}

export function describeSeries(s, st, unit) {
  if (!st.n) return s.name + '：沒有資料。';
  var u = unit && !s.isRate ? ' ' + unit : (s.isRate && !/%/.test(s.name) ? '%' : '');
  var parts = [];
  parts.push('最新一期（' + st.last.label + '）為 ' + fmt(st.last.value) + u);
  if (st.pop) parts.push('較上期' + (st.prev.gap ? '（' + st.prev.label + '）' : '') + ' ' + fmtChange(st.pop, s.isRate));
  if (st.yoy) parts.push('較去年同期 ' + fmtChange(st.yoy, s.isRate));
  var text = s.name + '：' + parts.join('，') + '。';
  text += '期間最高為 ' + fmt(st.max) + u + '（' + st.maxAt + '），最低為 ' + fmt(st.min) + u + '（' + st.minAt + '）';
  text += st.lastPct !== null ? '，最新值高於 ' + Math.round(st.lastPct * 100) + '% 的其他期數。' : '。';
  if (st.cagr !== undefined && st.spanYears >= 2) text += '年複合成長率 ' + fmtPct(st.cagr) + '。';
  if (st.trend && st.trend.r2 >= 0.5) {
    text += '長期趨勢每年約 ' + fmtSigned(st.trend.perYear) + (s.isRate ? ' 個百分點' : u) + '（R² = ' + st.trend.r2.toFixed(2) + '）。';
  }
  if (st.streak && st.streak.length >= 3) text += '已連續 ' + st.streak.length + ' 期' + (st.streak.dir === 'up' ? '上升' : '下降') + '。';
  if (st.seasonal && st.seasonal.strength >= 10) {
    text += '季節性明顯：' + subLabel(st.freq, st.seasonal.high.sub) + '通常最高（指數 ' + st.seasonal.high.index.toFixed(0) + '），' +
      subLabel(st.freq, st.seasonal.low.sub) + '最低（' + st.seasonal.low.index.toFixed(0) + '）。';
  }
  if (st.outliers && st.outliers.length) {
    var o0 = st.outliers[0];
    var show = function (v) { return o0.pct ? fmtPct(v) : fmtSigned(v) + (s.isRate ? ' 個百分點' : ''); };
    text += '變動特別大的期別（' + (o0.basis === 'yoy' ? '與去年同期比' : '與上期比') + '，一般約 ' + show(o0.typical) + '）：' +
      st.outliers.slice(0, 3).sort(function (x, y) { return x.idx - y.idx; }).map(function (o) {
        return o.label + '（' + show(o.change) + (o.baseEffect ? '，基期效應' : '') + '）';
      }).join('、') + '。';
  }
  return text;
}

/** 顯示用的單位：比率類一律是 %（名稱已經帶 % 就不重複）。 */
export function displayUnit(s) {
  if (s.isRate) return /%/.test(s.name) ? '' : '%';
  return s.unit || '';
}

/** 類別資料一個數值欄位的摘要句。 */
export function describeCategory(m, cs) {
  if (!cs.n) return m.name + '：沒有資料。';
  var top = cs.items[0];
  var bottom = cs.items[cs.items.length - 1];
  var t = m.name + '：共 ' + cs.n + ' 項';
  if (cs.total !== undefined) t += '，合計 ' + fmt(cs.total);
  t += '；最高為 ' + top.label + '（' + fmt(top.value) + (top.share !== undefined ? '，占 ' + top.share.toFixed(1) + '%' : '') + '）';
  t += '，最低為 ' + bottom.label + '（' + fmt(bottom.value) + '）';
  t += '；平均 ' + fmt(cs.mean) + '、中位數 ' + fmt(cs.median) + '。';
  if (cs.top3Share !== undefined) t += '前三名合計占 ' + cs.top3Share.toFixed(1) + '%。';
  if (cs.totalRow && cs.totalDiff) t += '表中「' + cs.totalRow.label + '」與各項加總相差 ' + fmtSigned(cs.totalDiff) + '，請確認是否有未列出的項目。';
  return t;
}

// ---------- 給 AI 的資料摘要 ----------

export var REPORT_SYSTEM_PROMPT = [
  '你是資深統計分析師，擅長解讀官方統計與企業營運數據。',
  '使用者提供的統計量都已由程式精確計算：請直接引用，不要自行重算、四捨五入成不同數字或編造任何數字；資料沒有提供的數字就說明無法判斷。',
  '請用繁體中文、Markdown 撰寫分析報告，結構如下：',
  '## 重點摘要（3～5 點，每點一句話並附關鍵數字）',
  '## 各指標分析（趨勢、最新變化、在歷史中的位置）',
  '## 異常值與轉折（哪一期、變動多大）',
  '## 指標之間的關係（若有相關係數；強調相關不等於因果）',
  '## 可能原因（明確標示為推測，並說明需要哪些資料才能驗證）',
  '## 建議後續追蹤',
  '注意：比率類指標（成長率、失業率、占比等）的變化要用「百分點」；年增率要留意基期效應；月或季資料要留意季節性；資料點少時不要過度解讀。'
].join('\n');

function mdCell(s) { return String(s).replace(/\|/g, '／').replace(/\n/g, ' '); }

export function buildPrompt(ds, statsList, corr, catStats, question, opts) {
  // opts（多表模式用）：recent 附幾期原始資料（預設 24，0 = 不附）、noTask 不加最後的指示、maxChars 長度上限
  opts = opts || {};
  var recentCount = opts.recent === undefined ? 24 : opts.recent;
  var maxChars = opts.maxChars || 16000;
  var out = [];
  out.push('# 資料概況');
  if (ds.title) out.push('- 標題：' + ds.title);
  if (ds.unit) out.push('- 單位：' + ds.unit);
  ds.notes.slice(0, 6).forEach(function (n) { out.push('- 附註：' + n.slice(0, 200)); });
  ds.warnings.forEach(function (w) { out.push('- 資料處理說明：' + w); });

  if (ds.kind === 'timeseries') {
    var p0 = ds.periods[0];
    var p1 = ds.periods[ds.periods.length - 1];
    out.push('- 頻率：' + FREQ_NAMES[ds.freq] + '資料；期間 ' + p0.label + ' ～ ' + p1.label + '，共 ' + ds.periods.length + ' 期；' + ds.series.length + ' 個指標');
    out.push('');
    out.push('# 各指標統計（程式計算）');
    ds.series.slice(0, 12).forEach(function (s, i) {
      var st = statsList[i];
      if (!st || !st.n) return;
      out.push('## ' + s.name + (s.isRate ? '（比率類，變動以百分點表示）' : s.unit && s.name.indexOf(s.unit) < 0 ? '（單位：' + s.unit + '）' : ''));
      out.push('- 有效期數 ' + st.n + (st.missing ? '，缺值 ' + st.missing + ' 期' : ''));
      out.push('- 最新：' + st.last.label + ' = ' + fmt(st.last.value) + (st.pop ? '；較上期 ' + fmtChange(st.pop, s.isRate) : '') +
        (st.yoy ? '；較去年同期（' + st.yoy.label + ' = ' + fmt(st.yoy.value) + '）' + fmtChange(st.yoy, s.isRate) : ''));
      out.push('- 最高 ' + fmt(st.max) + '（' + st.maxAt + '）；最低 ' + fmt(st.min) + '（' + st.minAt + '）；平均 ' + fmt(st.mean) +
        '；中位數 ' + fmt(st.median) + '；標準差 ' + fmt(st.std) + (st.cv !== null ? '；變異係數 ' + (st.cv * 100).toFixed(1) + '%' : ''));
      if (st.lastPct !== null) out.push('- 最新值高於 ' + Math.round(st.lastPct * 100) + '% 的其他期數');
      if (st.cagr !== undefined) out.push('- 年複合成長率（' + st.first.label + ' 至 ' + st.last.label + '）：' + fmtPct(st.cagr));
      if (st.trend) out.push('- 線性趨勢：每年 ' + fmtSigned(st.trend.perYear) + (s.isRate ? ' 個百分點' : '') + '，R² = ' + st.trend.r2.toFixed(2));
      if (st.streak) out.push('- 最近連續 ' + st.streak.length + ' 期' + (st.streak.dir === 'up' ? '上升' : '下降'));
      if (st.outliers && st.outliers.length) {
        var ob = st.outliers[0];
        var shown = function (v) { return ob.pct ? fmtPct(v) : fmtSigned(v); };
        out.push('- 異常變動（' + (ob.basis === 'yoy' ? '與去年同期比，已避開季節因素' : '與上期比') + '；一般約 ' + shown(ob.typical) +
          '；穩健 z 分數 > 3.5）：' + st.outliers.map(function (o) {
            return o.label + ' ' + shown(o.change) + '（z = ' + o.z.toFixed(1) + (o.baseEffect ? '；去年同期異常造成的基期效應' : '') + '）';
          }).join('；'));
      }
      if (st.seasonal) {
        out.push('- 季節指數（移動平均比率法，' + st.seasonal.years + ' 年資料，100 = 平常水準）：' + st.seasonal.indices.map(function (x) {
          return subLabel(ds.freq, x.sub) + ' ' + x.index.toFixed(0);
        }).join('、'));
      }
    });
    if (corr && corr.length) {
      out.push('');
      out.push('# 相關係數（皮爾森；水準值／期變動）');
      corr.slice(0, 8).forEach(function (c) {
        out.push('- ' + c.a + ' 與 ' + c.b + '：r = ' + c.r.toFixed(2) + (c.rChange !== null ? '；變動 r = ' + c.rChange.toFixed(2) : '') + '（n = ' + c.n + '）');
      });
    }
    // 最近的原始資料
    var cols = ds.series.slice(0, 8);
    var recent = ds.periods.length > recentCount ? ds.periods.length - recentCount : 0;
    if (recentCount > 0) {
      out.push('');
      out.push('# 最近 ' + (ds.periods.length - recent) + ' 期原始資料');
      out.push('| 期間 | ' + cols.map(function (s) { return mdCell(s.name); }).join(' | ') + ' |');
      out.push('|' + ' --- |'.repeat(cols.length + 1));
      for (var i = recent; i < ds.periods.length; i++) {
        out.push('| ' + mdCell(ds.periods[i].label) + ' | ' + cols.map(function (s) { return fmt(s.values[i]); }).join(' | ') + ' |');
      }
    }
  } else if (ds.kind === 'categorical') {
    out.push('- 類別資料：' + ds.categories.length + ' 個「' + ds.labelHeader + '」；' + ds.measures.length + ' 個數值欄位');
    ds.measures.slice(0, 6).forEach(function (m, i) {
      var st = catStats[i];
      if (!st || !st.n) return;
      out.push('');
      out.push('## ' + m.name + (m.isRate ? '（比率類）' : m.unit && m.name.indexOf(m.unit) < 0 ? '（單位：' + m.unit + '）' : ''));
      out.push('- 項目數 ' + st.n + '；平均 ' + fmt(st.mean) + '；中位數 ' + fmt(st.median) + '；標準差 ' + fmt(st.std) +
        (st.total !== undefined ? '；合計 ' + fmt(st.total) : ''));
      if (st.totalRow) out.push('- 表中的「' + st.totalRow.label + '」列 = ' + fmt(st.totalRow.value) + (st.totalDiff ? '（與各項加總相差 ' + fmtSigned(st.totalDiff) + '）' : ''));
      if (st.top3Share !== undefined) out.push('- 前三名合計占 ' + st.top3Share.toFixed(1) + '%；HHI = ' + st.hhi.toFixed(0));
      out.push('| 排名 | ' + mdCell(ds.labelHeader) + ' | 數值 |' + (st.total ? ' 占比 |' : ''));
      out.push('| --- | --- | --- |' + (st.total ? ' --- |' : ''));
      st.items.slice(0, 15).forEach(function (x, k) {
        out.push('| ' + (k + 1) + ' | ' + mdCell(x.label) + ' | ' + fmt(x.value) + ' |' + (st.total ? ' ' + x.share.toFixed(1) + '% |' : ''));
      });
      if (st.items.length > 15) out.push('（其餘 ' + (st.items.length - 15) + ' 項省略；最後一名：' + st.items[st.items.length - 1].label + ' ' + fmt(st.items[st.items.length - 1].value) + '）');
    });
  }
  if (!opts.noTask) {
    out.push('');
    out.push(question ? '# 使用者的問題\n' + question : '請依系統指示撰寫完整的分析報告。');
  }
  var text = out.join('\n');
  return text.length > maxChars ? text.slice(0, maxChars) + '\n（資料過長，以下省略）' : text;
}

// ---------- 多表模式 ----------
// 每張表各自算統計；這裡另外算「表與表之間」的相關，並把全部整理成一份給 AI 的提示。
// tables: [{ name, ds, stats, corr, catStats }]

/** 表的顯示名稱：使用者取的名字，沒有就用表格標題。 */
export function tableName(t, i) {
  return String((t && (t.name || (t.ds && t.ds.title))) || '表 ' + (i + 1)).slice(0, 60);
}

/**
 * 跨表相關係數：頻率相同的兩張時間序列表，用共同的期間對齊後算皮爾森相關（水準值與期變動）。
 * 回傳 { pairs: [{ tableA, a, tableB, b, n, r, rChange }], notes: [無法比較的原因] }。
 */
export function crossCorrelations(tables) {
  var pairs = [];
  var notes = [];
  var ts = [];
  (tables || []).forEach(function (t, i) {
    if (t && t.ds && t.ds.kind === 'timeseries') ts.push({ name: tableName(t, i), ds: t.ds });
  });
  function changes(values, idx, isRate) {
    return values.map(function (v, i) {
      if (i === 0) return null;
      var prev = values[i - 1];
      if (v === null || prev === null || idx[i] - idx[i - 1] !== 1) return null;
      return isRate || prev === 0 ? v - prev : (v / prev - 1) * 100;
    });
  }
  for (var i = 0; i < ts.length; i++) {
    for (var j = i + 1; j < ts.length; j++) {
      var A = ts[i];
      var B = ts[j];
      if (A.ds.freq !== B.ds.freq) {
        notes.push('「' + A.name + '」是' + FREQ_NAMES[A.ds.freq] + '資料、「' + B.name + '」是' + FREQ_NAMES[B.ds.freq] + '資料，頻率不同，沒有計算跨表相關');
        continue;
      }
      var posB = {};
      B.ds.periods.forEach(function (p, k) { posB[p.idx] = k; });
      var ia = [];
      var ib = [];
      var idx = [];
      A.ds.periods.forEach(function (p, k) {
        if (posB[p.idx] !== undefined) { ia.push(k); ib.push(posB[p.idx]); idx.push(p.idx); }
      });
      if (idx.length < 6) {
        notes.push('「' + A.name + '」與「' + B.name + '」重疊的期間只有 ' + idx.length + ' 期（至少要 6 期），沒有計算跨表相關');
        continue;
      }
      A.ds.series.slice(0, 8).forEach(function (sa) {
        var va = ia.map(function (k) { return sa.values[k]; });
        B.ds.series.slice(0, 8).forEach(function (sb) {
          var vb = ib.map(function (k) { return sb.values[k]; });
          var lv = pearson(va, vb);
          if (lv.r === null || lv.n < 6) return;
          var ch = pearson(changes(va, idx, sa.isRate), changes(vb, idx, sb.isRate));
          pairs.push({ tableA: A.name, a: sa.name, tableB: B.name, b: sb.name, n: lv.n, r: lv.r, rChange: ch.n >= 6 ? ch.r : null });
        });
      });
    }
  }
  pairs.sort(function (x, y) { return Math.abs(y.r) - Math.abs(x.r); });
  return { pairs: pairs.slice(0, 20), notes: notes };
}

export var MULTI_REPORT_SYSTEM_PROMPT = [
  '你是資深統計分析師，擅長解讀官方統計與企業營運數據。這次有多張表格，請做綜合分析。',
  '使用者提供的統計量都已由程式精確計算：請直接引用，不要自行重算、四捨五入成不同數字或編造任何數字；資料沒有提供的數字就說明無法判斷。引用數字時說明出自哪一張表。',
  '請用繁體中文、Markdown 撰寫分析報告，結構如下：',
  '## 重點摘要（跨表的整體結論 3～5 點，每點一句話並附關鍵數字）',
  '## 各表重點（每張表 2～3 句：趨勢、最新變化、值得注意的地方）',
  '## 跨表綜合分析（表與表之間的關係、互相印證或互相矛盾的地方；有「跨表相關係數」就引用，並強調相關不等於因果）',
  '## 異常值與轉折（哪一張表、哪一期、變動多大；不同表在同一時期是否一起變動）',
  '## 可能原因（明確標示為推測，並說明需要哪些資料才能驗證）',
  '## 建議後續追蹤',
  '注意：各表的期間、頻率或單位不同時不能直接比較，要先說明；比率類指標的變化要用「百分點」；年增率要留意基期效應；資料點少時不要過度解讀。',
  '解讀相關係數：兩個都長期上升（或下降）的指標，水準值的 r 自然會很高，不代表真的互相影響；要看「變動 r」。變動 r 的絕對值低於 0.3 時，只能說「長期趨勢方向相同」，不要寫成高度相關、同步變動或因果。'
].join('\n');

/** 多張表合成一份提示。放不下時先減少每張表附的原始資料期數，再不行才截斷。 */
export function buildMultiPrompt(tables, cross, question, opts) {
  opts = opts || {};
  var budget = opts.maxChars || 18000;
  var tail = [];
  if (cross && cross.pairs && cross.pairs.length) {
    tail.push('# 跨表相關係數（皮爾森；共同期間對齊；水準值／期變動）');
    tail.push('（r 是水準值的相關，兩個指標都有長期趨勢時會偏高；「變動 r」用每期變動計算，才看得出是否真的一起變動）');
    cross.pairs.slice(0, 12).forEach(function (c) {
      tail.push('- 「' + c.tableA + '」的 ' + c.a + ' 與「' + c.tableB + '」的 ' + c.b + '：r = ' + c.r.toFixed(2) +
        (c.rChange !== null ? '；變動 r = ' + c.rChange.toFixed(2) : '') + '（n = ' + c.n + '）');
    });
    tail.push('');
  }
  if (cross && cross.notes && cross.notes.length) {
    tail.push('# 跨表比較的限制');
    cross.notes.forEach(function (n) { tail.push('- ' + n); });
    tail.push('');
  }
  tail.push(question ? '# 使用者的問題\n' + question : '請依系統指示，綜合以上 ' + tables.length + ' 張表撰寫分析報告。');
  var tailText = tail.join('\n');

  function build(recent) {
    return tables.map(function (t, i) {
      var body = buildPrompt(t.ds, t.stats, t.corr, t.catStats, '', { recent: recent, noTask: true, maxChars: 1e9 });
      return '# 表 ' + (i + 1) + '：' + tableName(t, i) + '\n' + body.replace(/^(#+) /gm, '#$1 ').replace(/^## 資料概況\n/, '');
    });
  }
  var steps = [24, 12, 6, 0];
  var parts = null;
  for (var k = 0; k < steps.length; k++) {
    parts = build(steps[k]);
    var size = parts.reduce(function (n, p) { return n + p.length + 2; }, 0) + tailText.length;
    if (size <= budget) break;
  }
  var each = Math.max(1500, Math.floor((budget - tailText.length) / tables.length));
  parts = parts.map(function (p) { return p.length > each ? p.slice(0, each) + '\n（這張表的資料過長，以下省略）' : p; });
  return '以下共有 ' + tables.length + ' 張表，統計量都已由程式計算。\n\n' + parts.join('\n\n') + '\n\n' + tailText;
}

// ---------- 聯網查名詞與背景 ----------
// 流程：請模型挑搜尋關鍵字（LOOKUP_SYSTEM_PROMPT）→ 閘道搜尋、讀網頁 → webContext 整理成附在提示後面的參考資料。
// 數字仍然只用程式算的；網路資料只拿來解釋名詞、補充背景。

export var LOOKUP_SYSTEM_PROMPT = [
  '你要替一份統計分析挑出值得上網查的東西。',
  '只輸出 JSON，格式是 {"queries":["關鍵字1","關鍵字2"]}，最多 3 個搜尋關鍵字，每個不超過 30 個字，不要輸出其他文字。',
  '挑選原則：專有名詞或指標的定義與算法、資料所屬產業或領域的背景、異常期間可能發生的事件（關鍵字要帶年份）。',
  '使用者有提問時，關鍵字要針對那個問題。很普通的詞（營收、平均、成長率）不用查。'
].join('\n');

/** 給模型看的資料概要：表名、單位、指標名稱、期間、異常的期別。 */
export function buildLookupPrompt(tables, question) {
  var out = ['# 要分析的資料'];
  tables.forEach(function (t, i) {
    var ds = t.ds;
    out.push('## 表 ' + (i + 1) + '：' + tableName(t, i));
    if (ds.title) out.push('- 標題：' + ds.title);
    if (ds.unit) out.push('- 單位：' + ds.unit);
    (ds.notes || []).slice(0, 3).forEach(function (n) { out.push('- 附註：' + String(n).slice(0, 120)); });
    if (ds.kind === 'timeseries') {
      out.push('- 期間：' + ds.periods[0].label + ' ～ ' + ds.periods[ds.periods.length - 1].label + '（' + FREQ_NAMES[ds.freq] + '資料）');
      out.push('- 指標：' + ds.series.slice(0, 12).map(function (s) { return s.name; }).join('、'));
      var odd = [];
      (t.stats || []).forEach(function (st, k) {
        if (st && st.outliers && st.outliers.length && odd.length < 4) odd.push(ds.series[k].name + '（' + st.outliers[0].label + '）');
      });
      if (odd.length) out.push('- 異常變動：' + odd.join('、'));
    } else if (ds.kind === 'categorical') {
      out.push('- 類別（' + ds.labelHeader + '）：' + ds.categories.slice(0, 10).join('、'));
      out.push('- 數值欄位：' + ds.measures.slice(0, 8).map(function (m) { return m.name; }).join('、'));
    }
  });
  if (question) out.push('', '# 使用者的問題', question);
  out.push('', '請輸出 JSON。');
  return out.join('\n').slice(0, 6000);
}

/** 模型沒有照格式回答時用的關鍵字：使用者的問題，或表名加指標名稱。 */
export function fallbackQueries(tables, question) {
  var out = [];
  if (question) out.push(String(question).replace(/\s+/g, ' ').slice(0, 40));
  tables.slice(0, 2).forEach(function (t, i) {
    var ds = t.ds;
    var first = ds.kind === 'timeseries' ? ds.series[0] : ds.measures && ds.measures[0];
    var q = (ds.title || tableName(t, i)) + (first ? ' ' + first.name : '');
    out.push(q.replace(/[（(].*?[)）]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40) + ' 意思');
  });
  return cleanQueries(out);
}

function cleanQueries(list) {
  var seen = {};
  var out = [];
  list.forEach(function (q) {
    if (typeof q !== 'string') return;
    q = q.replace(/[\r\n\t"“”「」]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (q.length < 2 || seen[q]) return;
    seen[q] = true;
    out.push(q);
  });
  return out.slice(0, 3);
}

/** 從模型的回答取出搜尋關鍵字：JSON 物件、JSON 陣列，或一行一個。取不到就用 fallback。 */
export function parseQueries(text, fallback) {
  var s = String(text || '').replace(/<think>[\s\S]*?<\/think>/gi, '');
  var found = [];
  var m = /\{[\s\S]*\}/.exec(s) || /\[[\s\S]*\]/.exec(s);
  if (m) {
    try {
      var v = JSON.parse(m[0]);
      found = Array.isArray(v) ? v : Array.isArray(v.queries) ? v.queries : [];
    } catch (e) { found = []; }
  }
  if (!found.length && !m) {
    found = s.split('\n').map(function (l) { return l.replace(/^\s*(?:[-*•]|\d+[.、)])\s*/, ''); }).filter(function (l) { return l && l.length <= 60 && !/[{}\[\]]/.test(l); });
  }
  var out = cleanQueries(found);
  return out.length ? out : cleanQueries(fallback || []);
}

/**
 * 把查到的資料整理成附在提示後面的文字。
 * items: [{ query, results: [{ title, url, snippet }], page: { title, url, text } | null }]
 * 回傳 { text, sources: [{ n, title, url }] }；沒有任何結果時 text 是空字串。
 */
export function webContext(items, opts) {
  opts = opts || {};
  var pageChars = opts.pageChars || 1200;
  var sources = [];
  var byUrl = {};
  function cite(title, url) {
    if (!/^https?:\/\//i.test(url || '')) return 0;
    if (!byUrl[url]) {
      sources.push({ n: sources.length + 1, title: String(title || url).replace(/\s+/g, ' ').slice(0, 120), url: url });
      byUrl[url] = sources.length;
    }
    return byUrl[url];
  }
  var out = [];
  (items || []).forEach(function (it) {
    var lines = [];
    if (it.page && it.page.text) {
      var n = cite(it.page.title, it.page.url);
      if (n) lines.push('[' + n + '] ' + sources[n - 1].title + '\n網頁內容摘錄：' + String(it.page.text).replace(/\s+/g, ' ').slice(0, pageChars));
    }
    (it.results || []).slice(0, 3).forEach(function (r) {
      if (byUrl[r.url] || !r.snippet) return;
      var k = cite(r.title, r.url);
      if (k) lines.push('[' + k + '] ' + sources[k - 1].title + '\n摘要：' + String(r.snippet).replace(/\s+/g, ' ').slice(0, 300));
    });
    if (lines.length) out.push('## 搜尋「' + it.query + '」', lines.join('\n'));
  });
  if (!sources.length) return { text: '', sources: [] };
  var text = ['# 網路參考資料（搜尋結果，可能不完整、過時或與這份資料無關）'].concat(out, [
    '',
    '使用方式：只用來解釋名詞、補充背景與推測可能原因；統計數字一律以上面程式計算的為準，不要改用網路上的數字。',
    '引用網路資料時在句尾標示來源編號（例如 [1]），並在最後加一節「## 參考來源」列出用到的編號與標題。和這份資料無關的內容不要硬套；沒有查到相關資訊就直接說明。'
  ]).join('\n');
  return { text: text, sources: sources };
}

/** 報告之後可以追問的問題（依統計結果產生，不經過 AI）。 */
export function suggestQuestions(tables, cross) {
  var out = [];
  function add(q) { if (out.indexOf(q) < 0 && out.length < 5) out.push(q); }
  if (cross && cross.pairs && cross.pairs.length) {
    // 挑「每期變動」也一起動的那一對；水準值的 r 只要兩邊都有趨勢就會很高
    var c = cross.pairs.slice().sort(function (x, y) { return Math.abs(y.rChange === null ? 0 : y.rChange) - Math.abs(x.rChange === null ? 0 : x.rChange); })[0];
    add('「' + c.tableA + '」的' + c.a + '和「' + c.tableB + '」的' + c.b + '為什麼會一起變動？');
  }
  tables.forEach(function (t) {
    var ds = t.ds;
    if (ds.kind === 'timeseries') {
      (t.stats || []).some(function (st, k) {
        if (st && st.outliers && st.outliers.length) { add(ds.series[k].name + '在' + st.outliers[0].label + '為什麼變動這麼大？'); return true; }
        return false;
      });
      if (t.corr && t.corr.length && tables.length === 1) add(t.corr[0].a + '和' + t.corr[0].b + '的關係代表什麼？');
    } else if (ds.kind === 'categorical' && t.catStats && t.catStats[0] && t.catStats[0].items && t.catStats[0].items.length) {
      add('為什麼' + t.catStats[0].items[0].label + '的' + ds.measures[0].name + '最高？');
    }
  });
  if (tables.length > 1) add('這幾張表放在一起看，最需要注意的風險是什麼？');
  add('哪個指標最值得注意？為什麼？');
  add('接下來應該追蹤哪些數字？');
  return out;
}
