// 對話頁的純函式（無 DOM，可用 Node 測試）：
// 從回答取出程式碼區塊並打包成 zip、估算 token 數、把太長的對話修剪到模型的上下文放得下。

var EXT = {
  csharp: 'cs', cs: 'cs', 'c#': 'cs', javascript: 'js', js: 'js', mjs: 'mjs', typescript: 'ts', ts: 'ts', jsx: 'jsx', tsx: 'tsx',
  python: 'py', py: 'py', html: 'html', xml: 'xml', xaml: 'xaml', css: 'css', scss: 'scss', json: 'json', yaml: 'yml', yml: 'yml',
  sql: 'sql', java: 'java', kotlin: 'kt', go: 'go', rust: 'rs', cpp: 'cpp', 'c++': 'cpp', c: 'c', php: 'php', ruby: 'rb',
  swift: 'swift', vb: 'vb', fsharp: 'fs', razor: 'razor', cshtml: 'cshtml', markdown: 'md', md: 'md', toml: 'toml', ini: 'ini',
  dockerfile: 'Dockerfile', powershell: 'ps1', ps1: 'ps1', pwsh: 'ps1', bash: 'sh', sh: 'sh', shell: 'sh', zsh: 'sh',
  bat: 'bat', cmd: 'cmd', csproj: 'csproj', sln: 'sln', vue: 'vue', svelte: 'svelte', lua: 'lua', r: 'r', dart: 'dart'
};

// 沒有檔名時多半是「要執行的指令」或「執行結果」，不是檔案
var NOT_FILES = ['bash', 'sh', 'shell', 'zsh', 'console', 'terminal', 'cmd', 'bat', 'powershell', 'pwsh', 'ps1',
  'text', 'txt', 'plaintext', 'plain', 'output', 'log', 'diff', ''];

var NAME = /(?:[A-Za-z0-9_\-.@]+[\\/])*[A-Za-z0-9_\-.@]*\.[A-Za-z][A-Za-z0-9]{0,9}|Dockerfile|Makefile/;
var NAME_ONLY = new RegExp('^(?:' + NAME.source + ')$');

/** 把模型寫的路徑整理成 zip 裡安全的相對路徑；不像檔名時回傳空字串。 */
export function safePath(name) {
  name = String(name || '').trim().replace(/^["'`*]+|["'`*:：]+$/g, '').replace(/\\/g, '/');
  name = name.replace(/^[A-Za-z]:\//, '').replace(/^(\.?\/)+/, '');
  var parts = name.split('/').filter(function (p) { return p && p !== '.' && p !== '..'; });
  name = parts.join('/').replace(/[<>:"|?*\u0000-\u001f]/g, '_');
  if (!name || name.length > 180 || !NAME_ONLY.test(name)) return '';
  if (/^\d+(\.\d+)+$/.test(name)) return '';   // 版本號（例如 8.0.1）不是檔名
  return name;
}

function nameFromInfo(info) {
  // ```csharp Program.cs、```js title="app.js"、```Program.cs
  var m = info.match(/(?:title|file|filename|name)\s*[=:]\s*["']?([^"'\s]+)/i);
  if (m && safePath(m[1])) return safePath(m[1]);
  var words = info.split(/\s+/).filter(Boolean);
  for (var i = words.length - 1; i >= 0; i--) {
    if ((i > 0 || /[./\\]/.test(words[i])) && words[i].indexOf('.') >= 0 && safePath(words[i])) return safePath(words[i]);
  }
  return '';
}

function nameFromLineBefore(line) {
  // 「### `src/Program.cs`」「**檔案：index.html**」「檔名: app.js」「2. Program.cs：」
  line = line.trim();
  if (!line || line.length > 160) return '';
  var marked = line.match(/[`*]+([^`*\s][^`*]*?)[`*]+/g) || [];
  for (var i = marked.length - 1; i >= 0; i--) {
    var inner = marked[i].replace(/[`*]/g, '').replace(/^(檔案|檔名|文件|file(name)?)\s*[:：]\s*/i, '').replace(/[（(].*$/, '');
    if (safePath(inner)) return safePath(inner);
  }
  var m = line.match(/(?:檔案|檔名|文件名?|file(?:name)?)\s*[:：]\s*([^\s，,。）)]+)/i);
  if (m && safePath(m[1])) return safePath(m[1]);
  // 整行就是一個檔名（可帶標題符號、編號與結尾冒號）
  var bare = line.replace(/^(#{1,6}\s*|\d+[.)、]\s*|[-*]\s*)+/, '').replace(/[:：]\s*$/, '');
  return bare.indexOf(' ') < 0 ? safePath(bare) : '';
}

function nameFromFirstLine(code) {
  // 「// Program.cs」「# app.py」「<!-- index.html -->」「/* style.css */」
  var first = code.split('\n', 1)[0].trim();
  var m = first.match(/^(?:\/\/+|#+|--|;|<!--|\/\*+|@?rem)\s*(?:檔案|檔名|file(?:name)?)?\s*[:：]?\s*([^\s*]+?)\s*(?:-->|\*\/)?$/i);
  return m ? safePath(m[1]) : '';
}

/**
 * 取出 Markdown 裡的程式碼區塊。回傳 [{ lang, name, code, named, partial }]：
 * name 一定有值（找不到檔名時用 code-1.cs 這種），named 表示檔名是從回答裡找到的，
 * partial 表示區塊沒有結尾（回答在這裡被截斷）。
 */
export function extractCodeBlocks(markdown) {
  var lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  var blocks = [];
  var open = null;
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    var fence = line.match(/^(\s{0,3})(`{3,}|~{3,})(.*)$/);
    if (!open) {
      if (!fence) continue;
      var before = '';
      for (var j = i - 1; j >= 0 && j >= i - 3; j--) {
        if (lines[j].trim()) { before = lines[j]; break; }
      }
      open = { mark: fence[2], indent: fence[1].length, info: fence[3].trim(), before: before, body: [] };
    } else if (fence && fence[2][0] === open.mark[0] && fence[2].length >= open.mark.length && !fence[3].trim()) {
      blocks.push(open);
      open = null;
    } else {
      open.body.push(open.indent ? line.replace(new RegExp('^\\s{0,' + open.indent + '}'), '') : line);
    }
  }
  if (open) { open.partial = true; blocks.push(open); }

  var used = {};
  var counter = 0;
  return blocks.filter(function (b) { return b.body.join('').trim(); }).map(function (b) {
    var code = b.body.join('\n').replace(/\s+$/, '') + '\n';
    var lang = (b.info.split(/\s+/)[0] || '').toLowerCase();
    if (lang.indexOf('.') >= 0 && safePath(lang)) lang = lang.split('.').pop();
    var name = nameFromInfo(b.info) || nameFromLineBefore(b.before) || nameFromFirstLine(code);
    var named = !!name;
    if (!name) {
      counter++;
      var ext = EXT[lang] || (/^[a-z0-9]{1,8}$/.test(lang) ? lang : 'txt');
      name = ext === 'Dockerfile' ? 'Dockerfile' : 'code-' + counter + '.' + ext;
    }
    // 同一則回答裡重複的檔名：加上序號
    var key = name.toLowerCase();
    if (used[key]) {
      used[key]++;
      var dot = name.lastIndexOf('.');
      var slash = name.lastIndexOf('/');
      name = dot > slash && dot > 0 ? name.slice(0, dot) + '-' + used[key] + name.slice(dot) : name + '-' + used[key];
    } else {
      used[key] = 1;
    }
    return { lang: lang, name: name, code: code, named: named, partial: !!b.partial };
  });
}

/**
 * 要下載的檔案：有檔名的區塊，加上沒有檔名但看起來是程式的區塊（略過指令與執行結果）。
 * 全部都被略過時就全部保留，避免按了下載卻沒有東西。
 */
export function codeFiles(markdown) {
  var blocks = extractCodeBlocks(markdown);
  var files = blocks.filter(function (b) { return b.named || NOT_FILES.indexOf(b.lang) < 0; });
  return files.length ? files : blocks;
}

/** 多則回答合併：同一個檔名以後面的回答為準（模型通常是改完再貼一次）。順序依第一次出現。 */
export function mergeFiles(lists) {
  var order = [];
  var byName = {};
  lists.forEach(function (list) {
    list.forEach(function (f) {
      var key = f.named ? f.name.toLowerCase() : null;
      if (key && byName[key]) { byName[key].code = f.code; byName[key].partial = f.partial; return; }
      var copy = { lang: f.lang, name: f.name, code: f.code, named: f.named, partial: f.partial };
      if (key) byName[key] = copy;
      order.push(copy);
    });
  });
  // 沒有檔名的區塊在不同回答裡會撞名（都叫 code-1.cs）：重新編號
  var seen = {};
  order.forEach(function (f) {
    var key = f.name.toLowerCase();
    if (!seen[key]) { seen[key] = 1; return; }
    seen[key]++;
    var dot = f.name.lastIndexOf('.');
    f.name = dot > 0 ? f.name.slice(0, dot) + '-' + seen[key] + f.name.slice(dot) : f.name + '-' + seen[key];
  });
  return order;
}

function extOf(name) {
  var base = name.split('/').pop();
  var dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : base.toLowerCase();
}

/**
 * 沒有檔名的區塊，從前文推斷是哪個檔案：追問「把 app.js 改成…」時，模型常常只貼程式碼不寫檔名。
 * known 是對話裡先前出現過的檔名，hint 是這則回答前面的提問。
 * 同副檔名的已知檔案裡，提問只提到其中一個就用它；沒提到但只有一個同副檔名的也用它；其餘不猜。
 */
export function inferNames(files, known, hint) {
  hint = String(hint || '').toLowerCase();
  var taken = {};
  files.forEach(function (f) { if (f.named) taken[f.name.toLowerCase()] = true; });
  return files.map(function (f) {
    if (f.named) return f;
    var ext = extOf(f.name);
    var same = known.filter(function (k) { return extOf(k) === ext && !taken[k.toLowerCase()]; });
    var mentioned = same.filter(function (k) {
      return hint.indexOf(k.toLowerCase()) >= 0 || hint.indexOf(k.split('/').pop().toLowerCase()) >= 0;
    });
    var pick = mentioned.length === 1 ? mentioned[0] : (same.length === 1 && !mentioned.length ? same[0] : '');
    if (!pick) return f;
    taken[pick.toLowerCase()] = true;
    return { lang: f.lang, name: pick, code: f.code, named: true, partial: f.partial, inferred: true };
  });
}

/** 對話裡每一則回答的檔案清單（已推斷檔名）。回傳的陣列和 messages 等長，不是回答的位置是 null。 */
export function chatFiles(messages, answerOf) {
  var known = [];
  var hint = '';
  return messages.map(function (m) {
    if (m.role !== 'assistant') {
      if (m.role === 'user') hint = String(m.display || m.content || '').slice(0, 2000);
      return null;
    }
    var files = inferNames(codeFiles(answerOf ? answerOf(m) : m.content), known, hint);
    files.forEach(function (f) {
      if (f.named && !known.some(function (k) { return k.toLowerCase() === f.name.toLowerCase(); })) known.push(f.name);
    });
    return files;
  });
}

var CRC_TABLE = null;
export function crc32(bytes) {
  if (!CRC_TABLE) {
    CRC_TABLE = new Uint32Array(256);
    for (var n = 0; n < 256; n++) {
      var c = n;
      for (var k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
      CRC_TABLE[n] = c >>> 0;
    }
  }
  var crc = 0xFFFFFFFF;
  for (var i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
  return (crc ^ 0xFFFFFFFF) >>> 0;
}

/**
 * 產生 zip（不壓縮，檔名與內容都是 UTF-8）。files: [{ name, code }]，回傳 Uint8Array。
 * 程式碼檔很小，不壓縮就不需要額外的函式庫。
 */
export function makeZip(files, date) {
  var enc = new TextEncoder();
  var d = date || new Date();
  var dosTime = (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1);
  var dosDate = ((Math.max(1980, d.getFullYear()) - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  var chunks = [];
  var central = [];
  var offset = 0;

  function header(size) {
    var buf = new Uint8Array(size);
    return { buf: buf, view: new DataView(buf.buffer) };
  }

  files.forEach(function (f) {
    var name = enc.encode(f.name);
    var data = enc.encode(f.code);
    var crc = crc32(data);
    var local = header(30 + name.length);
    local.view.setUint32(0, 0x04034b50, true);
    local.view.setUint16(4, 20, true);        // 解壓縮需要的版本
    local.view.setUint16(6, 0x0800, true);    // 檔名是 UTF-8
    local.view.setUint16(8, 0, true);         // 不壓縮
    local.view.setUint16(10, dosTime, true);
    local.view.setUint16(12, dosDate, true);
    local.view.setUint32(14, crc, true);
    local.view.setUint32(18, data.length, true);
    local.view.setUint32(22, data.length, true);
    local.view.setUint16(26, name.length, true);
    local.buf.set(name, 30);

    var cen = header(46 + name.length);
    cen.view.setUint32(0, 0x02014b50, true);
    cen.view.setUint16(4, 20, true);
    cen.view.setUint16(6, 20, true);
    cen.view.setUint16(8, 0x0800, true);
    cen.view.setUint16(10, 0, true);
    cen.view.setUint16(12, dosTime, true);
    cen.view.setUint16(14, dosDate, true);
    cen.view.setUint32(16, crc, true);
    cen.view.setUint32(20, data.length, true);
    cen.view.setUint32(24, data.length, true);
    cen.view.setUint16(28, name.length, true);
    cen.view.setUint32(42, offset, true);
    cen.buf.set(name, 46);

    chunks.push(local.buf, data);
    central.push(cen.buf);
    offset += local.buf.length + data.length;
  });

  var centralSize = central.reduce(function (s, c) { return s + c.length; }, 0);
  var end = header(22);
  end.view.setUint32(0, 0x06054b50, true);
  end.view.setUint16(8, files.length, true);
  end.view.setUint16(10, files.length, true);
  end.view.setUint32(12, centralSize, true);
  end.view.setUint32(16, offset, true);

  var out = new Uint8Array(offset + centralSize + 22);
  var pos = 0;
  chunks.concat(central, [end.buf]).forEach(function (c) { out.set(c, pos); pos += c.length; });
  return out;
}

/**
 * 粗估 token 數：中日韓文字一個字約 0.7 個 token，其他約 3.8 個字元一個 token
 * （2026-12-29 用 qwen3.5:9b 實測：中文每字 0.60、程式碼 4.2 字元、英文 5.1 字元一個 token，這裡取稍微保守的值）。
 * 實際比例由呼叫端用模型回報的 prompt_eval_count 校正。
 */
export function estimateTokens(text) {
  text = String(text || '');
  var cjk = (text.match(/[\u2E80-\u9FFF\uAC00-\uD7AF\uF900-\uFAFF\uFF00-\uFFEF]/g) || []).length;
  return Math.ceil(cjk * 0.7 + (text.length - cjk) / 3.8);
}

var IMAGE_TOKENS = 800;
var MESSAGE_OVERHEAD = 6;

export function estimateMessages(messages) {
  return messages.reduce(function (sum, m) {
    return sum + MESSAGE_OVERHEAD + estimateTokens(m.content) + (m.images ? m.images.length * IMAGE_TOKENS : 0);
  }, 0);
}

/**
 * 把對話修剪到 budget（估算的 token 數）以內。
 * history 是不含系統提示的訊息（最後一則是這次的提問）；skip 是先前已經決定不再送出的最早幾則。
 * 超過 budget 時一次多丟一些（降到 budget 的六成），之後幾輪就不必每次都改變開頭，
 * 模型可以沿用已經處理過的前文，不用整段重讀。
 * 只剩最後兩則還是太長時，保留前一則回答的結尾（接續被截斷的回答時需要）。
 * 回傳 { messages, skip, clipped }。
 */
export function fitHistory(history, budget, skip, fixedTokens) {
  fixedTokens = fixedTokens || 0;
  skip = Math.max(0, Math.min(skip || 0, Math.max(0, history.length - 1)));
  function cost(from) { return fixedTokens + estimateMessages(history.slice(from)); }

  if (cost(skip) > budget) {
    var target = Math.max(budget * 0.6, 1);
    while (skip < history.length - 2 && cost(skip) > target) skip++;
  }
  // 開頭要是使用者的訊息（只剩「回答＋提問」兩則時例外，那是要接續的內容）
  while (skip < history.length - 2 && history[skip].role !== 'user') skip++;

  var messages = history.slice(skip);
  var clipped = false;
  if (cost(skip) > budget && messages.length >= 2) {
    var prev = messages[messages.length - 2];
    var room = budget - fixedTokens - estimateMessages([messages[messages.length - 1]]) - MESSAGE_OVERHEAD;
    var text = String(prev.content || '');
    if (room > 200 && estimateTokens(text) > room) {
      // 從結尾往前留到放得下為止
      var keep = text.length;
      while (keep > 200 && estimateTokens(text.slice(text.length - keep)) > room) keep = Math.floor(keep * 0.85);
      var copy = Object.assign({}, prev, { content: '（前面的內容太長，已省略）…\n' + text.slice(text.length - keep) });
      delete copy.images;
      messages = messages.slice(0, -2).concat([copy, messages[messages.length - 1]]);
      clipped = true;
    }
  }
  return { messages: messages, skip: skip, clipped: clipped };
}

/** 留給回答（含思考）的空間：上下文的四成，最少 3000、最多 12000 token。 */
export function replyReserve(contextLength) {
  return Math.round(Math.min(12000, Math.max(3000, contextLength * 0.4)));
}

// ---------- 附加資料夾 ----------

// 建置產物、套件與版本控制資料夾：整個略過（也不往下讀，node_modules 可能有幾萬個檔案）
export var IGNORED_DIRS = ['.git', '.svn', '.hg', '.vs', '.vscode', '.idea', 'bin', 'obj', 'node_modules', 'packages', 'dist',
  'build', 'out', 'target', '.next', '.nuxt', '.cache', 'coverage', '__pycache__', '.venv', 'venv', '.gradle', 'TestResults'];

var TEXT_EXT = ['cs', 'vb', 'fs', 'csproj', 'vbproj', 'fsproj', 'sln', 'props', 'targets', 'razor', 'cshtml', 'aspx', 'ascx', 'xaml',
  'config', 'resx', 'js', 'mjs', 'cjs', 'ts', 'jsx', 'tsx', 'vue', 'svelte', 'html', 'htm', 'css', 'scss', 'less', 'json', 'jsonc',
  'xml', 'yml', 'yaml', 'toml', 'ini', 'env', 'md', 'txt', 'csv', 'tsv', 'sql', 'py', 'java', 'kt', 'go', 'rs', 'c', 'h', 'cpp', 'hpp',
  'php', 'rb', 'swift', 'dart', 'lua', 'r', 'sh', 'ps1', 'psm1', 'cmd', 'bat', 'dockerfile', 'gitignore', 'gitattributes',
  'editorconfig', 'webmanifest', 'svg', 'http', 'graphql', 'proto', 'tf'];
var TEXT_NAMES = ['dockerfile', 'makefile', 'license', 'readme', '.gitignore', '.gitattributes', '.editorconfig', '.env'];
var LOCK_FILES = ['package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'packages.lock.json', 'composer.lock', 'cargo.lock', 'poetry.lock'];

export var MAX_FOLDER_FILE = 512 * 1024;

var LANG_BY_EXT = { cs: 'csharp', vb: 'vbnet', fs: 'fsharp', js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript',
  jsx: 'jsx', tsx: 'tsx', htm: 'html', cshtml: 'html', razor: 'html', aspx: 'html', config: 'xml', csproj: 'xml', props: 'xml',
  targets: 'xml', resx: 'xml', xaml: 'xml', svg: 'xml', yml: 'yaml', md: 'markdown', py: 'python', rs: 'rust', kt: 'kotlin',
  rb: 'ruby', sh: 'bash', ps1: 'powershell', psm1: 'powershell', cmd: 'bat', txt: '', csv: 'csv', jsonc: 'json', webmanifest: 'json' };

/** 程式碼區塊要標的語言（依副檔名）。 */
export function langForPath(path) {
  var ext = extOf(path);
  return ext in LANG_BY_EXT ? LANG_BY_EXT[ext] : ext;
}

/** 這個資料夾名稱要不要整個略過。 */
export function isIgnoredDir(name) {
  var lower = String(name).toLowerCase();
  return IGNORED_DIRS.some(function (d) { return d.toLowerCase() === lower; });
}

/**
 * 資料夾裡的一個檔案要不要列出來給使用者選。path 是相對路徑（用 / 分隔）。
 * 回傳略過的原因；可以附加時回傳空字串。
 */
export function folderSkipReason(path, size) {
  var parts = String(path).split('/');
  var name = parts[parts.length - 1].toLowerCase();
  for (var i = 0; i < parts.length - 1; i++) {
    if (isIgnoredDir(parts[i])) return '建置產物或套件資料夾';
  }
  if (LOCK_FILES.indexOf(name) >= 0 || /\.min\.(js|css)$/.test(name) || /\.(map|designer\.cs|g\.cs)$/.test(name)) return '自動產生的檔案';
  var ext = extOf(name);
  var known = TEXT_EXT.indexOf(ext) >= 0 || TEXT_NAMES.indexOf(name) >= 0 || TEXT_NAMES.indexOf(name.split('.')[0]) >= 0;
  if (!known) return '不是文字檔';
  if (size > MAX_FOLDER_FILE) return '超過 512KB';
  if (size === 0) return '空檔案';
  return '';
}

/** 依檔案大小粗估 token 數（還沒讀內容時用）。 */
export function tokensForSize(bytes) {
  return Math.ceil(bytes / 3.6) + 12;
}

/** 資料夾結構的文字（給模型看整體架構用）：每行一個相對路徑，依路徑排序。 */
export function folderTreeText(paths, limit) {
  limit = limit || 400;
  var sorted = paths.slice().sort(function (a, b) { return a.localeCompare(b); });
  var lines = sorted.slice(0, limit);
  if (sorted.length > limit) lines.push('…（另外還有 ' + (sorted.length - limit) + ' 個檔案）');
  return lines.join('\n');
}

/**
 * 可以寫回資料夾的檔案：有檔名（回答裡寫的或從前文推斷的）而且內容完整。
 * 沒有檔名的區塊不知道要寫到哪裡，被截斷的區塊寫回去會弄壞檔案。
 */
export function writableFiles(files) {
  return files.filter(function (f) { return f.named && !f.partial && safePath(f.name) === f.name; });
}
