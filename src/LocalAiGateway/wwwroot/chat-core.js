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
    var dupOf = '';
    if (used[key]) {
      used[key]++;
      if (named) dupOf = name;
      var dot = name.lastIndexOf('.');
      var slash = name.lastIndexOf('/');
      name = dot > slash && dot > 0 ? name.slice(0, dot) + '-' + used[key] + name.slice(dot) : name + '-' + used[key];
    } else {
      used[key] = 1;
    }
    var block = { lang: lang, name: name, code: code, named: named, partial: !!b.partial };
    if (dupOf) block.dupOf = dupOf;   // 同一則回答裡第二次貼出同一個檔案：下載時兩份都留，寫回時以這一份為準
    return block;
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
      if (f.dupOf) copy.dupOf = f.dupOf;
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

/**
 * 留給回答（含思考）的空間：上下文的四成，最少 3000、最多 12000 token。
 * 開了思考（think）時留六成、最多 24000：思考的內容也算在回答裡，空間不夠會在思考到一半時中斷。
 */
export function replyReserve(contextLength, think) {
  return think
    ? Math.round(Math.min(24000, Math.max(4000, contextLength * 0.6)))
    : Math.round(Math.min(12000, Math.max(3000, contextLength * 0.4)));
}

/**
 * 這個模型在網頁上用多大的上下文。catalog 是模型目錄（models.json），loaded 是 Ollama 回報目前載入的長度（可省略）。
 * 回傳 { base, max, send }：base 是平常用的長度；max 是不夠時最多加大到多少；
 * send 表示每次請求都要帶上 num_ctx（目錄有設定 chatNumCtx 的模型，讓所有人用同一個長度，不會互相重新載入）。
 */
export function modelContext(catalog, name, loaded) {
  var n = String(name || '').replace(/:latest$/, '');
  var m = ((catalog && catalog.models) || []).filter(function (x) { return x.name === n; })[0];
  if (m && m.chatNumCtx) return { base: m.chatNumCtx, max: Math.max(m.chatNumCtx, m.chatMaxNumCtx || 0), send: true };
  var v = ((catalog && catalog.agentVariants) || []).filter(function (x) { return x.name === n; })[0];
  var base = loaded || (v && v.numCtx ? Math.min(v.numCtx, v.fallbackNumCtx || v.numCtx) : 16384);
  return { base: base, max: Math.max(base, (v && v.maxNumCtx) || 32768), send: false };
}

/** 需要 need 個 token 時用多大的上下文：從 current 開始每次加倍，最多到 max。 */
export function pickContext(current, max, need) {
  var c = current;
  while (c < need && c < max) c = Math.min(max, c * 2);
  return c;
}

// ---------- 附加資料夾 ----------

// 建置產物、套件與版本控制資料夾：整個略過（也不往下讀，node_modules 可能有幾萬個檔案）
export var IGNORED_DIRS = ['.ailocal-backup', '.git', '.svn', '.hg', '.vs', '.vscode', '.idea', 'bin', 'obj', 'node_modules', 'packages', 'dist',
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
  var out = [];
  files.forEach(function (f) {
    if (!f.named || f.partial) return;
    // 同一則回答把同一個檔案貼了兩次（先貼片段再貼完整版很常見）：寫回最後一份，不另外存成「檔名-2」
    var name = f.dupOf || f.name;
    if (safePath(name) !== name) return;
    out = out.filter(function (o) { return o.name.toLowerCase() !== name.toLowerCase(); });
    out.push(name === f.name ? f : { lang: f.lang, name: name, code: f.code, named: true, partial: false });
  });
  return out;
}

/**
 * 模型有時會在檔名前面多寫一層資料夾名稱（例如把資料夾本身的名字當成子資料夾：Calc/Program.cs）。
 * 開頭那一層在資料夾裡不存在、去掉後剛好是已經有的檔案時，改用已有的那個路徑，免得寫出重複的檔案。
 * knownPaths 是資料夾裡現有檔案的相對路徑；比對不分大小寫。
 */
export function alignToFolder(files, knownPaths) {
  var known = {};
  var dirs = {};
  (knownPaths || []).forEach(function (p) {
    known[p.toLowerCase()] = p;
    var parts = p.toLowerCase().split('/');
    for (var i = 1; i < parts.length; i++) dirs[parts.slice(0, i).join('/')] = true;
  });
  return files.map(function (f) {
    var parts = String(f.name || '').split('/');
    if (parts.length < 2 || known[f.name.toLowerCase()] || dirs[parts[0].toLowerCase()]) return f;
    for (var i = 1; i < parts.length; i++) {
      var hit = known[parts.slice(i).join('/').toLowerCase()];
      if (hit) {
        var copy = {};
        Object.keys(f).forEach(function (k) { copy[k] = f[k]; });
        copy.name = hit;
        return copy;
      }
    }
    return f;
  });
}

// ---------- 運作狀態：有沒有人同時在用別的模型 ----------

/**
 * 依 /gateway/activity 的資料判斷目前的狀況。model 是這個使用者選的模型（可以不給）。
 * 回傳 { level, others, mine, spill, text, suggest, waiting }：
 *   level   idle（沒人在用）、busy（有人在用，不衝突）、conflict（不同模型同時運作，或模型放不進顯示卡）
 *   others  其他人正在用的模型（不含向量模型：它很小，不會搶資源）
 *   spill   沒有整個放進顯示卡的已載入模型
 *   text    給使用者看的一句話（沒有要提醒的事就是空字串）
 *   suggest 建議改用的模型（別人正在用、而且和你選的不同時）
 *   waiting 你自己正在排隊的請求（開了「禮讓排隊」，等別人的模型用完）：{ model, seconds }，沒有就是 null
 * 排隊中的請求還沒有開始運算，不算在「正在使用」裡。
 */
export function activityAdvice(data, model) {
  data = data || {};
  // 背景工作（旅遊剪輯）會自動讓出，不算有人在用
  var queued = (data.active || []).filter(function (a) { return a.state === 'queued' && !a.background; });
  var active = (data.active || []).filter(function (a) { return a.kind !== 'embed' && a.state !== 'queued' && !a.background; });
  function names(list) {
    var seen = [];
    list.forEach(function (a) { if (a.model && seen.indexOf(a.model) < 0) seen.push(a.model); });
    return seen;
  }
  var others = names(active.filter(function (a) { return !a.mine; }));
  var mine = names(active.filter(function (a) { return a.mine; }));
  var all = names(active);
  var spill = (data.loaded || []).filter(function (m) { return m.sizeGB > 0 && m.gpuPercent < 100; })
    .map(function (m) { return m.name; });
  var different = model ? others.filter(function (n) { return n !== model; }) : [];
  var myWait = queued.filter(function (a) { return a.mine; })[0];
  var result = {
    level: 'idle', others: others, mine: mine, spill: spill, text: '', suggest: '',
    waiting: myWait ? { model: myWait.model, seconds: myWait.seconds } : null
  };
  if (data.paused) { result.text = 'AI 目前暫停中（遊戲模式）。'; return result; }
  if (active.length) result.level = 'busy';
  if (all.length > 1 || different.length) result.level = 'conflict';
  if (different.length) {
    result.suggest = different[0];
    result.text = '另一位使用者正在使用 ' + different.join('、') + '。你選的是 ' + model +
      '，兩個模型同時運作會互搶顯示卡，兩邊都會變得很慢。建議改用同一個模型，或等對方結束。';
  } else if (model && others.indexOf(model) >= 0) {
    result.text = '另一位使用者也正在使用這個模型，回答會排隊，可能要多等一下。';
  } else if (all.length > 1) {
    result.text = '目前同時有 ' + all.length + ' 個模型在運作（' + all.join('、') + '），顯示卡放不下時都會變慢。';
  }
  if (spill.length && result.level !== 'idle') result.level = 'conflict';
  return result;
}

// ---------- 自主模式：在沙箱裡開啟靜態網頁檢查有沒有錯誤 ----------

/** 把頁面裡的相對路徑換成資料夾內的路徑；外部網址、data:、跳出資料夾的路徑回傳 null。 */
export function resolveRel(basePath, ref) {
  ref = String(ref || '').trim().split('#')[0].split('?')[0];
  if (!ref || /^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.indexOf('//') === 0) return null;
  var parts = ref.charAt(0) === '/' ? [] : String(basePath || '').split('/').slice(0, -1);
  var segments = ref.split('/');
  for (var i = 0; i < segments.length; i++) {
    var s = segments[i];
    if (!s || s === '.') continue;
    if (s === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else {
      parts.push(s);
    }
  }
  return parts.join('/');
}

/** 模組裡 import 的路徑（靜態 import、export … from、import('…')）。 */
export function moduleImports(code) {
  var found = [];
  var re = /(?:\bimport\s*(?:[\w*${}\s,]+\s*from\s*)?|\bexport\s*(?:\*|\{[^}]*\})\s*(?:as\s+\w+\s*)?from\s*|\bimport\s*\(\s*)(['"])([^'"\n]+)\1/g;
  var m;
  while ((m = re.exec(code))) found.push({ spec: m[2], index: m.index + m[0].length - m[2].length - 1, quote: m[1] });
  return found;
}

function dataUrl(code, path) {
  return 'data:text/javascript;charset=utf-8,' + encodeURIComponent(code + '\n//# sourceURL=' + path);
}

/**
 * 把一個 ES 模組和它 import 的檔案包成 data: 網址（沙箱裡沒有伺服器可以提供檔案）。
 * getText(path) 回傳 Promise<string|null>。回傳 Promise<網址>；找不到的檔案記在 state.missing。
 */
export function bundleModule(path, getText, state) {
  state.cache = state.cache || {};
  state.stack = state.stack || [];
  // 先看是不是繞回自己：這時快取裡是還沒完成的結果，直接等它會永遠等不到
  if (state.stack.indexOf(path) >= 0) {
    return Promise.reject(new Error('模組互相 import（' + state.stack.concat(path).join(' → ') + '），自動檢查不支援'));
  }
  if (state.cache[path]) return state.cache[path];
  var stack = state.stack.concat(path);
  var job = getText(path).then(function (code) {
    if (code == null) {
      state.missing.push(path);
      return dataUrl('throw new Error(' + JSON.stringify('找不到檔案 ' + path) + ');', path);
    }
    var imports = moduleImports(code).filter(function (i) { return /^\.{0,2}\//.test(i.spec); });
    return Promise.all(imports.map(function (i) {
      var target = resolveRel(path, i.spec);
      if (target == null) return null;
      return bundleModule(target, getText, { cache: state.cache, stack: stack, missing: state.missing });
    })).then(function (urls) {
      var out = '';
      var pos = 0;
      imports.forEach(function (i, n) {
        if (!urls[n]) return;
        out += code.slice(pos, i.index) + urls[n];
        pos = i.index + i.spec.length;
      });
      return dataUrl(out + code.slice(pos), path);
    });
  });
  // 只有成功的結果放進快取；同一個檔案被兩處 import 時共用
  state.cache[path] = job;
  return job;
}

/** 注入頁面最前面的腳本：收集錯誤並回報給外層。token 用來辨認是哪一次檢查。 */
export function checkHarness(token, waitMs) {
  return '<script>(function(){var T=' + JSON.stringify(token) + ',E=[];' +
    // 每個錯誤都先回報一次：頁面卡住、等不到最後的回報時，外層至少拿得到已經發生的錯誤
    'function add(k,m,f,l,c){if(E.length<30){E.push({kind:k,message:String(m).slice(0,600),file:f||"",line:l||0,col:c||0});post(false);}}' +
    'window.addEventListener("error",function(e){if(e.target&&e.target!==window&&e.target.tagName){' +
    'var t=e.target,u=t.src||t.href||"";if(t.tagName==="SCRIPT"||t.tagName==="LINK")add("load","載入失敗："+(t.getAttribute("data-ailocal-src")||u));return;}' +
    'add("error",e.message,e.filename,e.lineno,e.colno);},true);' +
    'window.addEventListener("unhandledrejection",function(e){var r=e.reason;add("promise",r&&(r.stack||r.message)||r);});' +
    'var ce=console.error;console.error=function(){add("console",Array.prototype.map.call(arguments,function(a){return a&&a.stack||(typeof a==="object"?JSON.stringify(a):a);}).join(" "));ce.apply(console,arguments);};' +
    'function post(f){try{parent.postMessage({ailocalCheck:T,final:f,errors:E,title:document.title,text:(document.body&&document.body.innerText||"").trim().slice(0,6000),' +
    'elements:document.body?document.body.querySelectorAll("*").length:0},"*");}catch(x){}}' +
    'window.addEventListener("load",function(){setTimeout(function(){post(true);},' + (waitMs || 1500) + ');});})();<\/script>';
}

function escapeScript(code) {
  return code.replace(/<\/script/gi, '<\\/script');
}

/**
 * 把資料夾裡的一個 HTML 檔做成可以放進沙箱 iframe 的單一文件：樣式與腳本內嵌，模組包成 data: 網址，
 * 最前面加上收集錯誤的腳本。回傳 Promise<{ html, missing, external }>：
 * missing 是頁面引用但資料夾裡沒有的檔案，external 是外部網址（照原樣保留，沙箱裡一樣會去下載）。
 */
export function buildCheckPage(htmlPath, getText, token, waitMs) {
  var missing = [];
  var external = [];
  return getText(htmlPath).then(function (html) {
    if (html == null) throw new Error('找不到 ' + htmlPath);
    var jobs = [];
    var state = { missing: missing };

    function attr(tag, name) {
      var m = tag.match(new RegExp('\\s' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s>]+))', 'i'));
      return m ? (m[1] !== undefined ? m[1] : m[2] !== undefined ? m[2] : m[3]) : null;
    }

    // <link rel="stylesheet" href="…">
    html = html.replace(/<link\b[^>]*>/gi, function (tag) {
      if (!/rel\s*=\s*["']?stylesheet/i.test(tag)) return tag;
      var href = attr(tag, 'href');
      var path = resolveRel(htmlPath, href);
      if (path == null) { if (href) external.push(href); return tag; }
      var mark = '\u0000CSS' + jobs.length + '\u0000';
      jobs.push(getText(path).then(function (css) {
        if (css == null) { missing.push(path); return [mark, '<!-- 找不到 ' + path + ' -->']; }
        return [mark, '<style data-ailocal-src="' + path + '">\n' + css.replace(/<\/style/gi, '<\\/style') + '\n</style>'];
      }));
      return mark;
    });

    // <script src="…"></script>
    html = html.replace(/<script\b([^>]*)>\s*<\/script>/gi, function (tag, attrs) {
      var src = attr(' ' + attrs, 'src');
      if (src == null) return tag;
      var path = resolveRel(htmlPath, src);
      if (path == null) { external.push(src); return tag; }
      var isModule = /type\s*=\s*["']?module/i.test(attrs);
      var rest = attrs.replace(/\ssrc\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, '');
      var mark = '\u0000JS' + jobs.length + '\u0000';
      if (isModule) {
        jobs.push(bundleModule(path, getText, state).then(function (url) {
          return [mark, '<script' + rest + ' data-ailocal-src="' + path + '" src="' + url + '"><\/script>'];
        }));
      } else {
        jobs.push(getText(path).then(function (code) {
          if (code == null) { missing.push(path); return [mark, '<script>console.error(' + JSON.stringify('找不到檔案 ' + path) + ')<\/script>']; }
          return [mark, '<script' + rest + ' data-ailocal-src="' + path + '">' + escapeScript(code) + '\n//# sourceURL=' + path + '\n<\/script>'];
        }));
      }
      return mark;
    });

    return Promise.all(jobs).then(function (pairs) {
      pairs.forEach(function (p) { html = html.split(p[0]).join(p[1]); });
      var harness = checkHarness(token, waitMs);
      // 收集錯誤的腳本要在頁面自己的腳本之前執行
      if (/<head\b[^>]*>/i.test(html)) html = html.replace(/<head\b[^>]*>/i, function (h) { return h + harness; });
      else if (/<html\b[^>]*>/i.test(html)) html = html.replace(/<html\b[^>]*>/i, function (h) { return h + harness; });
      else html = harness + html;
      return { html: html, missing: missing, external: external };
    });
  });
}

/** 錯誤訊息裡的 data: 網址（包起來的模組）換回原本的檔案路徑，模型才看得懂。 */
export function cleanCheckMessage(message) {
  return String(message).replace(/data:text\/javascript[^'"\s]*?sourceURL%3D([^'"\s]+)/g, function (all, path) {
    try { return decodeURIComponent(path); } catch (e) { return path; }
  }).replace(/data:text\/javascript[^'"\s]{40,}/g, '（模組）');
}

/**
 * 使用者指定的通過條件：用逗號或換行分隔；每一項是頁面上必須出現的文字，前面加 ! 表示不可以出現。
 * 回傳沒有滿足的條件說明（都滿足時是空陣列）。
 */
export function unmetExpectations(pageText, spec) {
  pageText = String(pageText || '');
  return String(spec || '').split(/[,，\n]/).map(function (s) { return s.trim(); }).filter(Boolean).map(function (item) {
    if (item.charAt(0) === '!' || item.charAt(0) === '！') {
      var bad = item.slice(1).trim();
      return bad && pageText.indexOf(bad) >= 0 ? '頁面上不應該出現「' + bad + '」，但是出現了' : '';
    }
    return pageText.indexOf(item) < 0 ? '頁面上應該出現「' + item + '」，但是沒有' : '';
  }).filter(Boolean);
}

/** 把檢查結果寫成給模型看的文字。results: [{ page, errors, missing, timedOut, empty, unmet, text }]。沒有問題時回傳空字串。 */
export function checkProblems(results) {
  var lines = [];
  results.forEach(function (r) {
    var own = [];
    (r.missing || []).forEach(function (p) { own.push('引用了資料夾裡不存在的檔案：' + p); });
    if (r.timedOut) own.push('頁面在時限內沒有載入完成（可能有無窮迴圈，或腳本一開始就出錯）');
    (r.errors || []).forEach(function (e) {
      var where = e.file && !/^(about:|data:)/.test(e.file) ? '（' + e.file + (e.line ? ' 第 ' + e.line + ' 行' : '') + '）' : (e.line ? '（第 ' + e.line + ' 行）' : '');
      var kind = e.kind === 'promise' ? '未處理的 Promise 錯誤：' : e.kind === 'console' ? 'console.error：' : e.kind === 'load' ? '' : '執行錯誤：';
      own.push(kind + cleanCheckMessage(e.message) + where);
    });
    (r.unmet || []).forEach(function (u) {
      own.push('不符合指定的條件：' + u + (r.text !== undefined ? '（目前頁面顯示的文字：「' + String(r.text).slice(0, 200) + '」）' : ''));
    });
    if (!own.length && r.empty) own.push('頁面載入後是空白的（body 裡沒有任何內容）');
    if (own.length) {
      lines.push('開啟 ' + r.page + '：');
      own.forEach(function (t, i) { lines.push((i + 1) + '. ' + t); });
    }
  });
  return lines.join('\n');
}

// ---------- 自主模式：AiLocalSync 的檢查（建置、測試、網址） ----------

/**
 * 依工具回報的能力決定要跑哪些檢查。info 是 GET …/checks 的回應，url 是使用者填的「檢查網址」（可空）。
 * 順序：建置 → 測試 → 其他自訂指令 → 網址回應 → 用瀏覽器開啟網址。指令只能用工具端設定好的名稱。
 */
export function planSyncChecks(info, url) {
  var checks = [];
  if (!info) return checks;
  var commands = (info.allowRun ? info.commands || [] : []).filter(function (c) { return c.available !== false; });
  function rank(c) { return /build/i.test(c.name) ? 0 : /test/i.test(c.name) ? 1 : 2; }
  commands.slice().sort(function (a, b) { return rank(a) - rank(b); }).forEach(function (c) {
    checks.push({ type: 'command', name: c.name });
  });
  url = String(url || '').trim();
  if (/^https?:\/\//i.test(url)) {
    // 寫回檔案後開發伺服器可能正在重新啟動，所以給它一點時間
    checks.push({ type: 'http', url: url, retrySeconds: 20 });
    if (info.page && info.page.available) checks.push({ type: 'page', url: url, waitSeconds: 3 });
  }
  return checks.slice(0, (info.limits && info.limits.maxChecksPerRequest) || 10);
}

function tail(text, max) {
  text = String(text || '').trim();
  return text.length > max ? '…（前面省略）\n' + text.slice(text.length - max) : text;
}

/**
 * 把 AiLocalSync 的檢查結果寫成給模型看的文字；全部通過時回傳空字串。
 * expect 是使用者指定的通過條件，套用在頁面顯示的文字（沒有頁面檢查時套用在網址回應的內容）。
 */
export function syncCheckProblems(results, expect) {
  var lines = [];
  var pageText = null;
  var httpBody = null;
  (results || []).forEach(function (r) {
    if (r.type === 'page' && r.bodyText !== undefined && !r.skipped) pageText = r.bodyText;
    if (r.type === 'http' && r.body !== undefined && !r.skipped) httpBody = r.body;
    if (r.skipped || r.passed) return;
    var label = r.type === 'command' ? '執行「' + (r.name || r.command) + '」' : r.type === 'http' ? '連到 ' + (r.name || r.finalUrl || '網址') : '用瀏覽器開啟 ' + (r.name || '頁面');
    lines.push(label + ' 沒有通過：' + (r.message || ''));
    if (r.type === 'command' && r.output) lines.push('```\n' + tail(r.output, 3500) + '\n```');
    if (r.type === 'http' && r.body) lines.push('回應內容開頭：\n```\n' + String(r.body).slice(0, 800) + '\n```');
    (r.exceptions || []).slice(0, 10).forEach(function (e) {
      lines.push('- 執行錯誤：' + e.message + (e.url ? '（' + String(e.url).split('/').pop() + (e.line ? ' 第 ' + e.line + ' 行' : '') + '）' : ''));
    });
    (r.consoleErrors || []).slice(0, 10).forEach(function (e) { lines.push('- console.error：' + (e.text || e.message || e)); });
    (r.failedRequests || []).slice(0, 10).forEach(function (e) { lines.push('- 載入失敗：' + e.url + '（' + (e.status || e.error || '') + '）'); });
  });
  var target = pageText !== null ? pageText : httpBody;
  if (expect && target !== null) {
    unmetExpectations(target, expect).forEach(function (u) {
      lines.push('不符合指定的條件：' + u + (pageText !== null ? '（目前頁面顯示的文字：「' + String(pageText).replace(/\s+/g, ' ').slice(0, 200) + '」）' : ''));
    });
  }
  return lines.join('\n');
}

/** 檢查結果的一行摘要（給使用者看）。 */
export function syncCheckSummary(results) {
  return (results || []).map(function (r) {
    var name = r.name || r.type;
    return (r.skipped ? '－ ' : r.passed ? '✔ ' : '✖ ') + name + (r.durationMs ? '（' + (r.durationMs / 1000).toFixed(1) + ' 秒）' : '');
  }).join('、');
}

// ---------- 代理模式：模型用工具自己讀寫資料夾（桌面版與 AiLocalSync 的資料夾） ----------

/** 把模型給的路徑整理成資料夾裡的相對路徑（/ 分隔）；不合法（往上層、磁碟機、空的）回傳空字串。 */
export function cleanToolPath(path) {
  var p = String(path == null ? '' : path).trim().replace(/^["'`]+|["'`]+$/g, '').replace(/\\/g, '/').replace(/^(\.\/)+/, '').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!p || /^[a-z]:/i.test(p)) return '';
  var parts = p.split('/');
  for (var i = 0; i < parts.length; i++) if (!parts[i] || parts[i] === '.' || parts[i] === '..') return '';
  return parts.join('/');
}

/**
 * 模型給的路徑對到資料夾裡實際的檔案：大小寫不同、前面多寫一層資料夾名稱、或只寫檔名（而且只有一個同名檔）都算。
 * 找不到時回傳空字串。
 */
export function resolveToolPath(path, paths) {
  var p = cleanToolPath(path);
  if (!p) return '';
  var lower = p.toLowerCase();
  var i;
  for (i = 0; i < paths.length; i++) if (paths[i].toLowerCase() === lower) return paths[i];
  var rest = lower;
  while (rest.indexOf('/') >= 0) {
    rest = rest.slice(rest.indexOf('/') + 1);
    for (i = 0; i < paths.length; i++) if (paths[i].toLowerCase() === rest) return paths[i];
  }
  var tails = paths.filter(function (x) { var l = x.toLowerCase(); return l.length > lower.length && l.slice(-lower.length - 1) === '/' + lower; });
  return tails.length === 1 ? tails[0] : '';
}

/** 檔案清單寫成給模型看的文字（每行一個路徑與大小）。prefix 只列某個子資料夾；超過 max 筆時註明。 */
export function folderTree(entries, prefix, max) {
  prefix = cleanToolPath(prefix);
  max = max || 300;
  var list = (entries || []).filter(function (e) {
    return !prefix || e.path.toLowerCase().indexOf(prefix.toLowerCase() + '/') === 0;
  }).filter(function (e) { return folderSkipReason(e.path, e.size) !== '建置產物或套件資料夾'; });
  list.sort(function (a, b) { return a.path < b.path ? -1 : a.path > b.path ? 1 : 0; });
  if (!list.length) return prefix ? '「' + prefix + '」底下沒有檔案（或沒有這個資料夾）。' : '資料夾是空的。';
  var lines = list.slice(0, max).map(function (e) {
    var size = e.size >= 1024 ? Math.round(e.size / 1024) + ' KB' : (e.size || 0) + ' B';
    return e.path + '（' + size + (folderSkipReason(e.path, e.size) ? '，不是可讀的文字檔' : '') + '）';
  });
  if (list.length > max) lines.push('…還有 ' + (list.length - max) + ' 個檔案沒有列出，請用 list_files 指定子資料夾。');
  return lines.join('\n');
}

/**
 * 取出檔案的一段給模型看：從第 startLine 行（1 起算）開始，最多 maxChars 個字元，只在行尾切開。
 * 回傳 { text, from, to, total, more }；more 表示後面還有。
 */
export function sliceLines(text, startLine, maxChars) {
  var lines = String(text == null ? '' : text).split('\n');
  var from = Math.min(Math.max(1, Math.floor(Number(startLine)) || 1), Math.max(1, lines.length));
  var out = [];
  var used = 0;
  var i = from - 1;
  for (; i < lines.length; i++) {
    var len = lines[i].length + 1;
    if (out.length && used + len > maxChars) break;
    out.push(lines[i]);
    used += len;
  }
  return { text: out.join('\n').slice(0, Math.max(maxChars, 200)), from: from, to: from + out.length - 1, total: lines.length, more: i < lines.length };
}

function countOf(text, part) {
  var n = 0;
  for (var at = text.indexOf(part); at >= 0; at = text.indexOf(part, at + part.length)) n++;
  return n;
}

/**
 * 把檔案裡的一段文字換掉。oldText 必須剛好出現一次；換行符號不同（CRLF／LF）或每行結尾多了空白也對得上。
 * 回傳 { ok: true, text } 或 { ok: false, error }。
 */
export function applyEdit(text, oldText, newText) {
  text = String(text == null ? '' : text);
  oldText = String(oldText == null ? '' : oldText);
  newText = String(newText == null ? '' : newText);
  if (!oldText.trim()) return { ok: false, error: 'old_text 是空的。要建立新檔案或整個重寫請用 write_file。' };
  var crlf = text.indexOf('\r\n') >= 0;
  var body = text.replace(/\r\n/g, '\n');
  var oldN = oldText.replace(/\r\n/g, '\n');
  var newN = newText.replace(/\r\n/g, '\n');
  var n = countOf(body, oldN);
  if (n === 0) {
    // 模型常把行尾空白弄丟：兩邊都去掉行尾空白再比一次
    var strip = function (s) { return s.replace(/[ \t]+$/gm, ''); };
    var body2 = strip(body);
    var old2 = strip(oldN).replace(/^\n+|\n+$/g, '');
    if (old2 && countOf(body2, old2) === 1) { body = body2; oldN = old2; newN = newN.replace(/^\n+|\n+$/g, ''); n = 1; }
  }
  if (n === 0) return { ok: false, error: '檔案裡找不到 old_text 的內容。請先用 read_file 看目前的內容，old_text 要和檔案裡的文字完全相同（包含縮排）。' };
  if (n > 1) return { ok: false, error: 'old_text 在檔案裡出現 ' + n + ' 次，無法確定要改哪一處。請多包含前後幾行，讓它只出現一次。' };
  var at = body.indexOf(oldN);
  var result = body.slice(0, at) + newN + body.slice(at + oldN.length);
  return { ok: true, text: crlf ? result.replace(/\n/g, '\r\n') : result };
}

/** 在一個檔案裡找文字（不分大小寫），回傳「路徑:行號: 內容」；最多 max 筆。 */
export function grepLines(path, text, query, max) {
  var q = String(query || '').toLowerCase();
  var out = [];
  if (!q) return out;
  var lines = String(text || '').split('\n');
  for (var i = 0; i < lines.length && out.length < max; i++) {
    if (lines[i].toLowerCase().indexOf(q) >= 0) out.push(path + ':' + (i + 1) + ': ' + lines[i].trim().slice(0, 200));
  }
  return out;
}

/**
 * 模型沒有用正式的工具呼叫，而是把呼叫寫成內文的 JSON（{"name": …, "arguments": {…}}，可能包在 ``` 裡）時取出來。
 * 只有整段回答就是一個（或幾個）這樣的 JSON 時才算，避免把說明文字裡的範例當成呼叫。names 是允許的工具名稱。
 */
export function textToolCall(content, names) {
  var text = String(content || '').trim();
  var fence = text.match(/^```[a-z]*\s*\n([\s\S]*?)\n```$/i);
  if (fence) text = fence[1].trim();
  text = text.replace(/^<tool_call>\s*|\s*<\/tool_call>$/g, '').trim();
  if (text.charAt(0) !== '{' && text.charAt(0) !== '[') return [];
  var data;
  try { data = JSON.parse(text); } catch (e) { return []; }
  var list = Array.isArray(data) ? data : [data];
  var calls = [];
  for (var i = 0; i < list.length; i++) {
    var c = list[i] && list[i].function ? list[i].function : list[i];
    if (!c || typeof c.name !== 'string' || names.indexOf(c.name) < 0) return [];
    var args = c.arguments !== undefined ? c.arguments : c.parameters;
    if (typeof args === 'string') { try { args = JSON.parse(args); } catch (e2) { args = {}; } }
    calls.push({ function: { name: c.name, arguments: args && typeof args === 'object' ? args : {} } });
  }
  return calls;
}

/** 這一輪代理做了什麼的一句話（接在回答後面送給模型，下一輪它才知道自己讀過、改過哪些檔案）。 */
export function agentNote(steps) {
  var read = [];
  var wrote = [];
  (steps || []).forEach(function (s) {
    if (s.type !== 'tool' || s.error || !s.path) return;
    var list = s.kind === 'write' ? wrote : s.kind === 'read' ? read : null;
    if (list && list.indexOf(s.path) < 0) list.push(s.path);
  });
  if (!read.length && !wrote.length) return '';
  return '\n\n（這一輪我用工具' + (read.length ? '讀了 ' + read.slice(0, 20).join('、') : '') +
    (read.length && wrote.length ? '；' : '') + (wrote.length ? '修改或建立了 ' + wrote.slice(0, 20).join('、') : '') +
    '。檔案內容可能已經變動，需要時請重新讀取。）';
}

/**
 * 提示放不下時，把最早的工具結果換成一行說明（模型需要可以再讀一次）。直接改 messages，回傳省略了幾則。
 * keepLast：最後幾則工具結果不動（模型正在用）。
 */
export function trimToolResults(messages, budget, keepLast) {
  var tools = [];
  messages.forEach(function (m, i) { if (m.role === 'tool' && !m.elided) tools.push(i); });
  var n = 0;
  for (var k = 0; k < tools.length - (keepLast || 0) && estimateMessages(messages) > budget; k++) {
    var m = messages[tools[k]];
    if (String(m.content).length < 300) continue;
    m.content = '（這段工具結果已省略以節省空間；需要時請重新呼叫工具。）';
    m.elided = true;
    n++;
  }
  return n;
}

/** 回答有沒有聲稱已經建立或修改了檔案（代理模式用來發現「說有寫、其實沒呼叫工具」）。 */
export function claimsFileChange(text) {
  return /(已經?|我[在將把]?|幫你|為你)[^。\n]{0,24}(建立|新增|寫入|修改|更新|儲存|存[到入]|產生)|(created|written|saved|updated)\b/i.test(String(text || ''));
}

/**
 * 選的模型比顯示卡記憶體還大時的提醒文字；放得下或資料不足時回傳空字串。
 * sizeGB 是模型檔的大小，gpuTotalMB 是顯示卡記憶體；實際佔用還要加上下文，所以放得下的門檻取九成。
 */
export function heavyModelNote(name, sizeGB, gpuTotalMB) {
  var size = Number(sizeGB);
  var total = Number(gpuTotalMB) / 1024;
  if (!(size > 0) || !(total > 0) || size <= total * 0.9) return '';
  return '「' + name + '」約 ' + size.toFixed(0) + ' GB，比顯示卡記憶體（' + total.toFixed(0) + ' GB）大：一部分會在 CPU 上執行，載入要等約半分鐘，而且會把其他模型擠出顯示卡。' +
    '建議只在一個人使用、主力模型處理不好的難題時用它。';
}

// ---------- 對話太長時：把較早的內容濃縮成摘要 ----------

export var SUMMARY_SYSTEM_PROMPT = '你負責把一段很長的對話整理成「交接摘要」，讓接手的助理不看原文也能繼續工作。用繁體中文、條列式，依序寫：\n' +
  '1. 使用者的目標與要求（包含他明確說過的偏好與限制）\n' +
  '2. 已經完成的事（改了哪些檔案、做了什麼）\n' +
  '3. 做過的決定與原因\n' +
  '4. 重要的事實：使用者要你記住的事、名稱、代號、日期、數字、檔名、路徑、函式名稱、設定值、錯誤訊息、關鍵的程式片段（要原樣保留，不可以改寫或自己補）\n' +
  '5. 還沒完成或接下來要做的事\n' +
  '只寫對話裡真的出現過的內容，不要推測，也不要寫開場白或結語。';

/** 把要濃縮的訊息寫成逐字稿；太長時每則只留頭尾，整份超過 maxChars 時去掉最前面的。previous 是上一次的摘要。 */
export function summaryRequest(messages, previous, maxChars) {
  var parts = (messages || []).map(function (m) {
    var text = String(m.content || '');
    if (text.length > 6000) text = text.slice(0, 3500) + '\n…（中間省略）…\n' + text.slice(-2000);
    return (m.role === 'user' ? '【使用者】' : '【助理】') + '\n' + text;
  });
  var body = parts.join('\n\n');
  if (body.length > maxChars) body = '…（更早的內容省略）…\n' + body.slice(body.length - maxChars);
  return (previous ? '這段對話之前已經整理過一次，上一份摘要如下，請把它和後面的新內容合併成一份：\n' + previous + '\n\n' : '') +
    '以下是要整理的對話：\n\n' + body + '\n\n請寫出交接摘要。';
}

/**
 * 要濃縮的訊息一次放不下時分成幾批（每批的逐字稿約 maxChars 以內），一批一批接著前一份摘要整理，
 * 才不會把最前面的內容丟掉（2026-12-30 實測：只留後段時，使用者一開始交代的代號與日期不見了，模型就自己編）。
 */
export function summaryChunks(messages, maxChars) {
  var chunks = [];
  var cur = [];
  var size = 0;
  (messages || []).forEach(function (m) {
    var len = Math.min(String(m.content || '').length, 5600) + 10;
    if (cur.length && size + len > maxChars) { chunks.push(cur); cur = []; size = 0; }
    cur.push(m);
    size += len;
  });
  if (cur.length) chunks.push(cur);
  return chunks;
}

/**
 * 對話用掉太多空間時，決定要把前面幾則濃縮掉。tokens 是每則訊息的估計 token 數（已乘上校正比例），budget 是可用空間。
 * 用量不到八成、或訊息太少時回傳 0；否則回傳要濃縮的則數：最近的訊息保留到約佔三成五的空間，最後一則一定保留。
 */
export function compactCut(tokens, budget) {
  var total = tokens.reduce(function (a, b) { return a + b; }, 0);
  if (tokens.length < 4 || total <= budget * 0.8) return 0;
  var keep = 1;
  var sum = tokens[tokens.length - 1];
  for (var i = tokens.length - 2; i >= 0; i--) {
    if (sum + tokens[i] > budget * 0.35) break;
    sum += tokens[i];
    keep++;
  }
  var cut = tokens.length - keep;
  return cut >= 2 ? cut : 0;
}

// ---------- 需要伺服器與資料庫的專案：依使用者電腦上有的環境給模型的指引 ----------

/** 版本字串 a 是否不低於 b（只比前三段數字）。 */
export function versionAtLeast(a, b) {
  var x = String(a || '').split('.').map(Number);
  var y = String(b || '').split('.').map(Number);
  for (var i = 0; i < 3; i++) {
    var d = (x[i] || 0) - (y[i] || 0);
    if (d !== 0) return d > 0;
  }
  return true;
}

/**
 * app 是工具回報的 { runtimes: { node, python, dotnet: { available, version } }, canInstallNode }。
 * 目標是完全不會寫程式的人也能用：不要求安裝東西、不用外部套件與資料庫伺服器、資料庫用 SQLite。
 * 不限制語言——使用者指定就照他的；沒指定時用電腦上已經有的，都沒有就用 Node.js（工具會自動下載免安裝版）。
 */
/**
 * 伺服器執行中印到錯誤輸出的內容裡有沒有真的錯誤（例外、Traceback）；有就回傳要告訴模型的說明，沒有回傳空字串。
 * 只看得出「像錯誤的字」：Python 的 http.server 會把每個請求都寫到錯誤輸出，那些不算。
 */
export function serverErrorNote(stderr) {
  var t = String(stderr || '').trim();
  if (!t || !/[A-Za-z]*(Error|Exception)\b|Traceback \(most recent call last\)|Unhandled/.test(t)) return '';
  return '伺服器執行時印出了錯誤（頁面呼叫 API、或使用者操作網站時發生的；頁面剛載入時看不出來）。請依訊息修正程式：\n```\n' +
    (t.length > 2500 ? '…' + t.slice(-2500) : t) + '\n```';
}

var COMPILED_PROJECT = /(^|\/)(pom\.xml|build\.gradle(\.kts)?|Cargo\.toml|go\.mod|CMakeLists\.txt)$|\.(sln|slnx|csproj|vbproj|fsproj|vcxproj)$/i;
var COMPILED_NAMES = [[/\.(sln|slnx|csproj|cs)$/i, 'C#'], [/\.(vbproj|vb)$/i, 'VB.NET'], [/\.(fsproj|fs)$/i, 'F#'], [/(pom\.xml|build\.gradle(\.kts)?|\.java|\.kt)$/i, 'Java／Kotlin'],
  [/(Cargo\.toml|\.rs)$/i, 'Rust'], [/(go\.mod|\.go)$/i, 'Go'], [/(CMakeLists\.txt|\.vcxproj|\.cpp|\.cc|\.c|\.h|\.hpp)$/i, 'C／C++']];

/**
 * 資料夾是需要編譯的專案（C#、Java、Go…）時給模型的說明：以閱讀、說明邏輯為主，使用者明講才改。不是就回空字串。
 * 使用者的決定（2026-12-31）：要編譯的程式以查閱邏輯為主，不用編譯的（Node.js、Python、純網頁）才用在新開發的專案。
 */
export function compiledProjectNote(paths) {
  var list = (paths || []).filter(function (p) { return !/(^|\/)(bin|obj|node_modules|target|build|dist)\//i.test(p); });
  if (!list.some(function (p) { return COMPILED_PROJECT.test(p); })) return '';
  var langs = COMPILED_NAMES.filter(function (x) { return list.some(function (p) { return x[0].test(p); }); }).map(function (x) { return x[1]; });
  return '這個資料夾是需要編譯的既有專案（' + (langs.join('、') || '編譯式語言') + '）。在這裡你的主要工作是讀程式、說明邏輯：' +
    '使用者問功能怎麼運作、資料怎麼流、哪裡可能有問題時，讀相關的檔案後用繁體中文講清楚（指出檔名與函式名稱）。\n' +
    '- 使用者沒有明講要修改時，不要改檔案、不要重構，也不要建立新檔案；想到可以改進的地方就用文字建議。\n' +
    '- 使用者明確要求修改或加功能時才動手：沿用專案原本的語言與寫法，只改需要的地方，改完照樣檢查。\n' +
    '- 使用者想在這裡另外做一個新的網站或工具時，建議他另外開一個空資料夾，用不需要編譯的 Node.js 或 Python 來做。';
}

export function stackAdvice(app) {
  if (!app || !app.runtimes) return '';
  var r = app.runtimes;
  function has(n) { return !!(r[n] && r[n].available); }
  var have = [];
  if (has('node')) have.push('Node.js ' + r.node.version);
  if (has('python')) have.push('Python ' + r.python.version);
  if (has('dotnet')) have.push('.NET SDK ' + r.dotnet.version);
  var lines = ['需要伺服器、或要把資料存起來的專案（記帳、訂單、留言板、會員資料這類網站）照下面的方式做：'];
  if (have.length) {
    lines.push('- 這台電腦已經有：' + have.join('、') + '。');
    if (has('node') || has('python')) {
      lines.push('- 新專案只用不需要編譯的語言：' + (has('node') ? 'Node.js 優先，其次 Python' : '這台有 Python 就用 Python') + '。');
      if (!has('node') && app.canInstallNode) lines.push('- 使用者指定 Node.js 也可以：啟動時會自動下載免安裝版。');
    } else if (app.canInstallNode) {
      lines.push('- 新專案只用不需要編譯的語言：這台沒有 Node.js 與 Python，用 Node.js，啟動時會自動下載免安裝版，使用者不用安裝任何東西。');
    } else {
      lines.push('- 新專案只用不需要編譯的語言（Node.js 或 Python）：這台都沒有，先請使用者安裝其中一個（建議 Node.js）。');
    }
  } else if (app.canInstallNode) {
    lines.push('- 這台電腦還沒有 Node.js 或 Python。新專案用 Node.js：啟動時會自動下載免安裝版，使用者不用安裝任何東西。使用者指定 Python 時照他的，並提醒他要先安裝。');
  } else {
    lines.push('- 這台電腦還沒有 Node.js 或 Python：先請使用者安裝其中一個（建議 Node.js）。');
  }
  lines.push('- 不要用需要編譯的語言（C#／.NET、Java、Go、Rust、C++）開新專案，也不要用 TypeScript 這類要先轉譯的寫法；這些只用在閱讀與修改原本就是那種語言的既有專案。');
  lines.push('- 使用者要求用這類要編譯的語言開新專案時（例如「用 C# 做一個網站」）：這一次先不要建立任何檔案，只回覆一段話——說明這裡的新專案建議用 Node.js 或 Python（不用編譯、不用另外安裝開發工具，寫完可以直接啟動），問他要改用哪一種還是堅持原本的；他回覆堅持之後才照他指定的語言做。');
  lines.push('- 使用者點名要用某個套件或框架（例如「用 express」「用 vite」）、或資料夾裡原本就有 package.json 時，一定照他的：把套件寫進 package.json 的 dependencies（加上 "scripts": { "start": "node server.js" }），不用自己安裝，啟動時會自動執行 npm install。只有需要在電腦上編譯的套件不要用（better-sqlite3、sqlite3、bcrypt），改用內建的 node:sqlite、node:crypto。用 express 時要先 app.use(express.json()) 才讀得到 req.body。');
  lines.push('- 使用者沒有點名時：不要用需要另外安裝的套件與資料庫伺服器（不要自己決定用 express、flask、MySQL、MongoDB 這些），只用語言內建的功能。不管哪一種都不要請使用者打任何指令。');
  lines.push('- 資料庫用 SQLite，資料檔 data.db 放在專案資料夾，啟動時用 CREATE TABLE IF NOT EXISTS 建好資料表。');
  if (has('node') && !versionAtLeast(r.node.version, '22.13.0')) {
    lines.push('- Node.js：這台的版本（' + r.node.version + '）沒有內建 SQLite。伺服器寫在 server.js，用內建的 node:http；資料改存在 data.json（用 fs 讀寫整個檔案）。');
  } else {
    lines.push('- Node.js：伺服器寫在 server.js（CommonJS，用 require），用內建的 node:http 與 node:sqlite。node:sqlite 的用法：' +
      "const { DatabaseSync } = require('node:sqlite'); const db = new DatabaseSync('data.db'); db.exec('CREATE TABLE IF NOT EXISTS …'); " +
      "db.prepare('INSERT INTO t (a, b) VALUES (?, ?)').run(a, b); db.prepare('SELECT * FROM t').all(); db.prepare('SELECT * FROM t WHERE id = ?').get(id);。" +
      '使用者沒有點名套件時不要寫 package.json。');
  }
  lines.push('- Python：伺服器寫在 app.py，用內建的 http.server 與 sqlite3，不要用 pip 安裝的套件。');
  lines.push('- 伺服器要聽環境變數 PORT 指定的連接埠（沒有設定時用 3000）。網頁（index.html、CSS、JS）放在 public 資料夾，由同一個伺服器提供；網頁用相對路徑呼叫 API，例如 fetch(\'/api/items\')。');
  lines.push('- 網頁上顯示使用者輸入的文字時用 textContent，不要直接接進 innerHTML。');
  lines.push('- 寫完呼叫 run_checks：它會啟動（改過程式時是重新啟動）伺服器並開啟網頁檢查，有錯誤訊息就照著修。');
  lines.push('- 完成後告訴使用者：按輸入框下方的「🌐 開啟」就能使用；下次要用時按「▶ 啟動專案」。');
  return lines.join('\n');
}
