// AiLocal 網頁共用模組：設定、API 呼叫、Markdown、模型清單、串流對話。
// 以 ES module 載入，不建立任何全域變數。

var STORE_SETTINGS = 'ailocal.settings';

export var DEFAULT_SETTINGS = {
  server: '', apiKey: '', temperature: 0.2, customPrompt: '', model: '', preset: 'dotnet', think: false, web: false
};

export var ROLE_LABELS = { main: '主力', 'coder-max': '最高品質', coder: '程式', general: '一般問答', reasoning: '推理' };

export function loadJson(key, fallback) {
  try {
    var raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (e) {
    return fallback;
  }
}

/** 寫入 localStorage；空間不足時回傳 false。 */
export function saveJson(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch (e) {
    return false;
  }
}

export function loadSettings() {
  return Object.assign({}, DEFAULT_SETTINGS, loadJson(STORE_SETTINGS, {}));
}

export function saveSettings(settings) {
  saveJson(STORE_SETTINGS, settings);
}

export function apiUrl(settings, path) {
  var base = (settings.server || '').replace(/\/+$/, '');
  return base + path;
}

export function apiHeaders(settings, json) {
  var h = {};
  if (json !== false) h['Content-Type'] = 'application/json';
  if (settings.apiKey) h.Authorization = 'Bearer ' + settings.apiKey;
  return h;
}

/** 把 HTTP 錯誤轉成看得懂的訊息。 */
export function httpError(status, bodyText) {
  var detail = '';
  try {
    var j = JSON.parse(bodyText);
    detail = j.error || j.message || '';
  } catch (e) {
    detail = (bodyText || '').slice(0, 300);
  }
  var msg;
  if (status === 401) msg = '需要 API Key：請到「對話」頁的 ⚙ 設定輸入';
  else if (status === 429) msg = '驗證失敗次數過多，請 15 分鐘後再試';
  else if (status === 502 || status === 503) msg = detail || '無法連線到 Ollama，請確認伺服器上的服務已啟動';
  else msg = detail || ('伺服器回應錯誤 (' + status + ')');
  var err = new Error(msg);
  err.status = status;
  return err;
}

export function fetchJson(settings, path, options) {
  options = options || {};
  var init = { method: options.method || 'GET', headers: apiHeaders(settings, options.body !== undefined) };
  if (options.body !== undefined) init.body = JSON.stringify(options.body);
  if (options.signal) init.signal = options.signal;
  return fetch(apiUrl(settings, path), init).then(function (res) {
    return res.text().then(function (text) {
      if (!res.ok) throw httpError(res.status, text);
      return text ? JSON.parse(text) : null;
    });
  });
}

export function escapeHtml(text) {
  var div = document.createElement('div');
  div.textContent = text == null ? '' : String(text);
  return div.innerHTML;
}

export function renderMarkdown(text) {
  if (window.marked && window.DOMPurify) {
    return window.DOMPurify.sanitize(window.marked.parse(text || ''));
  }
  return '<pre>' + escapeHtml(text || '') + '</pre>';
}

/** 拆出 <think>…</think>（部分推理模型會把思考過程放在內容中）。 */
export function splitThink(content, reasoning) {
  var think = reasoning || '';
  var answer = content || '';
  var m = answer.match(/^\s*<think>([\s\S]*?)(<\/think>|$)/);
  if (m) {
    think += m[1];
    answer = m[2] ? answer.slice(m[0].length) : '';
  }
  return { think: think.trim(), answer: answer };
}

/** 程式碼區塊上色並加上「複製」按鈕。 */
export function enhanceCode(container) {
  container.querySelectorAll('pre code').forEach(function (block) {
    if (window.hljs && !block.dataset.hl) {
      window.hljs.highlightElement(block);
      block.dataset.hl = '1';
    }
    var pre = block.parentElement;
    if (pre.querySelector('.copy-btn')) return;
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'copy-btn';
    btn.textContent = '複製';
    btn.addEventListener('click', function () {
      copyText(block.innerText).then(function (ok) {
        btn.textContent = ok ? '已複製' : '複製';
        setTimeout(function () { btn.textContent = '複製'; }, 1500);
      });
    });
    pre.appendChild(btn);
  });
}

/**
 * 複製文字。https 與 localhost 用 Clipboard API；從外部以 http 連線時沒有 Clipboard API，改用 execCommand。
 * 兩者都失敗時開一個已全選文字的視窗讓使用者手動複製，並回傳 false。
 */
export function copyText(text) {
  text = String(text == null ? '' : text);
  function fallback() {
    if (legacyCopy(text)) return true;
    showManualCopy(text);
    return false;
  }
  if (navigator.clipboard && window.isSecureContext) {
    return navigator.clipboard.writeText(text).then(function () { return true; }, fallback);
  }
  return Promise.resolve(fallback());
}

function legacyCopy(text) {
  // 開著的對話框（showModal）以外的元素都不能選取，所以要放進對話框裡
  var modals = document.querySelectorAll('dialog[open]');
  var host = modals.length ? modals[modals.length - 1] : document.body;
  var span = document.createElement('span');
  span.textContent = text;
  span.style.cssText = 'position:fixed;top:0;left:0;clip:rect(0,0,0,0);white-space:pre;' +
    '-webkit-user-select:text;user-select:text';
  // 直接指定剪貼簿內容，不帶網頁樣式、換行也不會變
  var copied = false;
  span.addEventListener('copy', function (e) {
    if (!e.clipboardData) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', text);
    copied = true;
  });
  host.appendChild(span);

  var active = document.activeElement;
  var sel = window.getSelection();
  var saved = [];
  for (var i = 0; sel && i < sel.rangeCount; i++) saved.push(sel.getRangeAt(i));
  var ok = false;
  try {
    var range = document.createRange();
    range.selectNodeContents(span);
    sel.removeAllRanges();
    sel.addRange(range);
    ok = document.execCommand('copy') && (copied || sel.toString().length > 0);
  } catch (e) {
    ok = false;
  }
  if (sel) {
    sel.removeAllRanges();
    saved.forEach(function (r) { sel.addRange(r); });
  }
  span.remove();
  if (active && active !== document.activeElement && typeof active.focus === 'function') active.focus();
  return ok;
}

function showManualCopy(text) {
  var dlg = document.createElement('dialog');
  dlg.className = 'manual-copy';
  dlg.setAttribute('aria-label', '請手動複製');
  var title = document.createElement('h2');
  title.textContent = '請手動複製';
  var hint = document.createElement('p');
  hint.className = 'muted';
  hint.textContent = '瀏覽器不允許自動複製。文字已全選，請按 Ctrl+C（Mac 按 ⌘+C；手機長按後選「拷貝」）。';
  var ta = document.createElement('textarea');
  ta.value = text;
  ta.rows = 10;
  ta.readOnly = true;
  var actions = document.createElement('div');
  actions.className = 'dlg-actions';
  var close = document.createElement('button');
  close.type = 'button';
  close.className = 'btn';
  close.textContent = '關閉';
  close.addEventListener('click', function () { dlg.close(); });
  actions.appendChild(close);
  dlg.addEventListener('close', function () { dlg.remove(); });
  dlg.append(title, hint, ta, actions);
  document.body.appendChild(dlg);
  dlg.showModal();
  ta.focus();
  ta.select();
}

export function downloadText(fileName, text, type) {
  var blob = new Blob([text], { type: (type || 'text/plain') + ';charset=utf-8' });
  var a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

/** 模型目錄（models.json）；取不到時回傳空目錄。 */
export function loadCatalog(settings) {
  return fetchJson(settings, '/gateway/catalog').then(function (c) {
    return c && Array.isArray(c.models) ? c : { models: [] };
  }, function () { return { models: [] }; });
}

/**
 * 已安裝模型與能力：[{ name, sizeGB, capabilities: [...] }]。
 * 舊版閘道沒有 /gateway/models 時改用 /api/tags（沒有能力資訊，capabilities 為 null）。
 */
export function loadModelInfo(settings) {
  return fetchJson(settings, '/gateway/models').catch(function (err) {
    if (err.status !== 404) throw err;
    return fetchJson(settings, '/api/tags').then(function (data) {
      return (data.models || []).map(function (m) {
        return { name: m.name, sizeGB: Math.round(m.size / 1e8) / 10, capabilities: null };
      });
    });
  }).then(function (list) {
    return (list || []).map(function (m) {
      return { name: m.name, sizeGB: m.sizeGB, capabilities: m.capabilities && m.capabilities.length ? m.capabilities : null };
    });
  });
}

export function hasCap(model, cap) {
  return !!(model && model.capabilities && model.capabilities.indexOf(cap) >= 0);
}

/** 能拿來對話的模型（排除向量模型與自動補完用的 base 模型）。 */
export function isChatModel(model) {
  if (hasCap(model, 'embedding') || /embed/i.test(model.name) || /-base\b/i.test(model.name)) return false;
  return !model.capabilities || hasCap(model, 'completion');
}

export function roleOf(catalog, name) {
  var hit = (catalog.models || []).find(function (m) { return m.name === name || m.name + ':latest' === name; });
  return hit ? hit.role : '';
}

/**
 * 依角色挑預設模型：saved（使用者上次選的）優先，其次依 roles 順序，最後是清單第一個。
 * filter 用來限定能力（例如只要看得懂圖片的模型）。
 */
export function pickModel(models, catalog, saved, roles, filter) {
  var usable = models.filter(filter || function () { return true; });
  if (!usable.length) return '';
  var names = usable.map(function (m) { return m.name; });
  if (saved && names.indexOf(saved) >= 0) return saved;
  var order = roles || ['main', 'coder-max', 'general', 'coder', 'reasoning'];
  for (var i = 0; i < order.length; i++) {
    var want = (catalog.models || []).filter(function (m) { return m.role === order[i]; });
    for (var k = 0; k < want.length; k++) {
      var tag = want[k].name.indexOf(':') >= 0 ? want[k].name : want[k].name + ':latest';
      if (names.indexOf(tag) >= 0) return tag;
      if (names.indexOf(want[k].name) >= 0) return want[k].name;
    }
  }
  return names[0];
}

/** 下拉選單的模型名稱：附上角色。 */
export function modelLabel(catalog, name) {
  var role = roleOf(catalog, name);
  return ROLE_LABELS[role] ? name + '（' + ROLE_LABELS[role] + '）' : name;
}

function postChat(settings, payload, signal) {
  return fetch(apiUrl(settings, '/api/chat'), {
    method: 'POST',
    headers: apiHeaders(settings),
    body: JSON.stringify(payload),
    signal: signal
  }).then(function (res) {
    if (res.ok) return res;
    return res.text().then(function (t) { throw httpError(res.status, t); });
  });
}

/**
 * 以 Ollama 原生 /api/chat 串流對話（可控制思考模式）。
 * req: { model, messages, think (true/false/undefined), temperature, tools, signal }
 * onDelta(result) 每收到一段就呼叫；result = { content, thinking, toolCalls, evalCount, evalDuration }。
 * toolCalls 是模型要求的工具呼叫：[{ function: { name, arguments: {...} } }]（有傳 tools 才會出現）。
 */
export function streamChat(settings, req, onDelta) {
  var payload = { model: req.model, messages: req.messages, stream: true, options: {} };
  if (typeof req.temperature === 'number' && !isNaN(req.temperature)) payload.options.temperature = req.temperature;
  if (req.think === true || req.think === false) payload.think = req.think;
  if (req.tools && req.tools.length) payload.tools = req.tools;

  return postChat(settings, payload, req.signal).catch(function (err) {
    // 不支援思考參數的模型（或舊版 Ollama）：拿掉後重試
    if ('think' in payload && err.name !== 'AbortError' && /think/i.test(err.message)) {
      delete payload.think;
      return postChat(settings, payload, req.signal);
    }
    throw err;
  }).then(function (res) {
    var reader = res.body.getReader();
    var decoder = new TextDecoder();
    var buffer = '';
    var result = { content: '', thinking: '', toolCalls: [], evalCount: 0, evalDuration: 0 };

    function handle(line) {
      line = line.trim();
      if (!line) return;
      var j;
      try { j = JSON.parse(line); } catch (e) { return; }
      if (j.error) throw new Error(j.error);
      var m = j.message || {};
      if (m.thinking) result.thinking += m.thinking;
      if (m.content) result.content += m.content;
      if (Array.isArray(m.tool_calls)) result.toolCalls = result.toolCalls.concat(m.tool_calls);
      if (j.done) {
        result.evalCount = j.eval_count || 0;
        result.evalDuration = j.eval_duration || 0;
      }
      if (onDelta) onDelta(result);
    }

    function pump() {
      return reader.read().then(function (r) {
        if (r.done) {
          buffer += decoder.decode();
          buffer.split('\n').forEach(handle);
          return result;
        }
        buffer += decoder.decode(r.value, { stream: true });
        var lines = buffer.split('\n');
        buffer = lines.pop();
        lines.forEach(handle);
        return pump();
      });
    }
    return pump();
  });
}

/** 每秒產生幾個 token（Ollama 回傳的 eval_count / eval_duration）。 */
export function tokensPerSecond(result) {
  if (!result.evalCount || !result.evalDuration) return '';
  return (result.evalCount / (result.evalDuration / 1e9)).toFixed(1) + ' tok/s';
}

export function formatBytes(n) {
  if (!n && n !== 0) return '';
  if (n >= 1073741824) return (n / 1073741824).toFixed(2) + ' GB';
  if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB';
  return Math.max(1, Math.round(n / 1024)) + ' KB';
}

export function formatSeconds(sec) {
  sec = Math.max(0, Math.round(sec || 0));
  var m = Math.floor(sec / 60);
  var s = sec % 60;
  return m + ':' + (s < 10 ? '0' : '') + s;
}

/** 依目前頁面標示頂端導覽列。 */
export function markNav() {
  var page = location.pathname.split('/').pop() || 'index.html';
  document.querySelectorAll('.app-nav a').forEach(function (a) {
    if (a.getAttribute('href') === page) a.setAttribute('aria-current', 'page');
  });
}
