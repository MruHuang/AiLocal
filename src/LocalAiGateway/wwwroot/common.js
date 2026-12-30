// AiLocal 網頁共用模組：設定、API 呼叫、Markdown、模型清單、串流對話。
// 以 ES module 載入，不建立任何全域變數。
import { activityAdvice } from './chat-core.js';


var STORE_SETTINGS = 'ailocal.settings';

export var DEFAULT_SETTINGS = {
  server: '', apiKey: '', temperature: 0.2, customPrompt: '', model: '', preset: 'dotnet', think: false, web: false, queue: false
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
  var code = '';
  try {
    var j = JSON.parse(bodyText);
    detail = j.error || j.message || '';
    code = typeof j.code === 'string' ? j.code : '';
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
  if (code) err.code = code;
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
  // 加上時間參數：這個回應沒有快取標頭，瀏覽器會自己猜可以沿用多久，目錄更新後會拿到舊的（2026-12-30 遇到）
  return fetchJson(settings, '/gateway/catalog?t=' + Date.now()).then(function (c) {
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

/** 下拉選單的模型名稱：附上角色；Agent 專用版本（models.json 的 agentVariants）標成專案開發用。 */
export function modelLabel(catalog, name) {
  var isVariant = (catalog.agentVariants || []).some(function (v) { return v.name === name || v.name + ':latest' === name; });
  if (isVariant) return name + '（專案開發用，上下文較大）';
  var role = roleOf(catalog, name);
  return ROLE_LABELS[role] ? name + '（' + ROLE_LABELS[role] + '）' : name;
}

function postChat(settings, payload, signal) {
  return fetch(apiUrl(settings, '/api/chat'), {
    method: 'POST',
    // 禮讓排隊：別人正在用不同的模型時，閘道會先讓這個請求等著（ActivityTracker.QueueHeader）
    headers: settings.queue ? Object.assign(apiHeaders(settings), { 'X-AiLocal-Queue': '1' }) : apiHeaders(settings),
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
  // 指定上下文長度（模型目錄的 chatNumCtx，或對話不夠用時加大）；和目前載入的不同時 Ollama 會重新載入模型
  if (req.numCtx > 0) payload.options.num_ctx = req.numCtx;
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
        result.promptTokens = j.prompt_eval_count || 0;
        result.doneReason = j.done_reason || '';   // 'length'：上下文或輸出上限已滿，回答被截斷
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

/** 設定頂端導覽列：標示目前頁面，並加上「安裝 App」按鈕。 */
export function markNav() {
  var page = location.pathname.split('/').pop() || 'index.html';
  document.querySelectorAll('.app-nav a').forEach(function (a) {
    if (a.getAttribute('href') === page) a.setAttribute('aria-current', 'page');
  });
  setupInstall();
  setupActivity();
}

// ---------- 運作狀態：顯示卡、已載入的模型、誰正在使用（/gateway/activity） ----------

var ACTIVITY_INTERVAL = 5000;
var activity = { data: null, listeners: [], timer: null, button: null, panel: null, failures: 0 };

/** 每次拿到新的運作狀態就呼叫 fn(data)；已經有資料時立刻呼叫一次。 */
export function onActivity(fn) {
  activity.listeners.push(fn);
  if (activity.data) fn(activity.data);
}

export function latestActivity() { return activity.data; }

/** 馬上再問一次（剛送出訊息時用，不必等下一個 5 秒）。 */
export function refreshActivity() { if (activity.button) pollActivity(); }

var KIND_LABELS = { chat: '對話', generate: '補完', embed: '向量' };

function gpuText(gpu) {
  return 'GPU ' + gpu.utilization + '% · ' + (gpu.memoryUsedMB / 1024).toFixed(1) + '/' + (gpu.memoryTotalMB / 1024).toFixed(0) + ' GB';
}

function line(parent, className, text) {
  var el = document.createElement('div');
  if (className) el.className = className;
  el.textContent = text;
  parent.appendChild(el);
  return el;
}

function renderActivity(data) {
  var btn = activity.button;
  var advice = activityAdvice(data);
  var busy = (data.active || []).filter(function (a) { return a.kind !== 'embed' && a.state !== 'queued' && !a.background; });
  var level = data.paused ? 'paused' : advice.level;
  btn.hidden = false;
  btn.className = 'btn small nav-activity ' + level;
  var summary = data.paused ? '已暫停' : (data.gpu ? gpuText(data.gpu) : (data.loaded || []).length + ' 個模型已載入');
  var state = data.paused ? 'AI 暫停中' : level === 'conflict' ? '多個模型同時運作，可能變慢'
    : busy.length ? busy.length + ' 個請求進行中' : '閒置';
  btn.querySelector('.label').textContent = summary;
  btn.querySelector('.count').textContent = busy.length ? ' · ' + busy.length + ' 人使用中' : '';
  btn.setAttribute('aria-label', '運作狀態：' + state + '。' + summary);
  btn.title = '運作狀態：' + state + '（按一下看詳細）';
  if (!activity.panel.hidden) renderActivityPanel(data, advice);
}

function renderActivityPanel(data, advice) {
  var panel = activity.panel;
  panel.textContent = '';
  var h = document.createElement('h2');
  h.textContent = '運作狀態';
  panel.appendChild(h);
  if (data.paused) { line(panel, 'note', 'AI 目前暫停中（遊戲模式），要在伺服器本機重新啟動。'); return; }
  if (advice.text) line(panel, 'activity-warn', '⚠ ' + advice.text);
  if (advice.spill.length) {
    line(panel, 'activity-warn', '⚠ ' + advice.spill.join('、') +
      ' 沒有整個放進顯示卡，其餘部分用 CPU 運算，速度會慢很多。等其他模型用完卸載後會恢復。');
  }

  if (data.gpu) {
    line(panel, 'activity-head', '顯示卡');
    line(panel, '', data.gpu.name);
    var used = Math.round(100 * data.gpu.memoryUsedMB / Math.max(1, data.gpu.memoryTotalMB));
    line(panel, 'note', '使用率 ' + data.gpu.utilization + '%　記憶體 ' + (data.gpu.memoryUsedMB / 1024).toFixed(1) + ' / ' +
      (data.gpu.memoryTotalMB / 1024).toFixed(1) + ' GB（' + used + '%）　' + data.gpu.temperature + '°C');
    var bar = document.createElement('div');
    bar.className = 'activity-bar';
    bar.setAttribute('role', 'img');
    bar.setAttribute('aria-label', '顯示卡記憶體已使用 ' + used + '%');
    var fill = document.createElement('span');
    fill.style.width = Math.min(100, used) + '%';
    bar.appendChild(fill);
    panel.appendChild(bar);
  }

  line(panel, 'activity-head', '正在使用');
  var active = data.active || [];
  if (!active.length) line(panel, 'note', '目前沒有人在使用。');
  active.forEach(function (a) {
    line(panel, a.mine ? 'activity-row mine' : 'activity-row',
      (a.background ? '背景工作（旅遊剪輯，有人使用時會自動讓出）' : a.mine ? '你' : '其他使用者') + '：' + (a.model || '（未知模型）') + '　' + (KIND_LABELS[a.kind] || a.kind) + '　' +
      (a.state === 'queued' ? '排隊中，已等 ' : '') + a.seconds + ' 秒');
  });

  line(panel, 'activity-head', '已載入的模型');
  var loaded = data.loaded || [];
  if (!loaded.length) line(panel, 'note', '目前沒有模型載入（第一次使用要等幾秒載入）。');
  loaded.forEach(function (m) {
    line(panel, 'activity-row', m.name + '　' + m.sizeGB.toFixed(1) + ' GB　' +
      (m.gpuPercent >= 100 ? '全部在顯示卡' : '只有 ' + m.gpuPercent + '% 在顯示卡'));
  });
  line(panel, 'note', '每 5 秒更新。只統計經過這台伺服器的請求；模型閒置 30 分鐘後會自動卸載。');
}

function pollActivity() {
  if (document.hidden) return;
  fetchJson(loadSettings(), '/gateway/activity').then(function (data) {
    activity.failures = 0;
    activity.data = data;
    renderActivity(data);
    activity.listeners.forEach(function (fn) { fn(data); });
  }).catch(function (err) {
    // 舊版閘道沒有這個端點：不顯示，也不再問。沒有 Key 或暫時連不上：先藏起來，之後再試
    activity.button.hidden = true;
    activity.panel.hidden = true;
    if (err.status === 404 || ++activity.failures > 20) clearInterval(activity.timer);
  });
}

function setupActivity() {
  var nav = document.querySelector('.app-nav');
  if (!nav || activity.button) return;
  var btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn small nav-activity';
  btn.hidden = true;
  btn.setAttribute('aria-expanded', 'false');
  btn.setAttribute('aria-controls', 'activityPanel');
  var dot = document.createElement('span');
  dot.className = 'dot';
  dot.setAttribute('aria-hidden', 'true');
  var label = document.createElement('span');
  label.className = 'label';
  var count = document.createElement('span');
  count.className = 'count';
  btn.appendChild(dot);
  btn.appendChild(label);
  btn.appendChild(count);
  var panel = document.createElement('div');
  panel.id = 'activityPanel';
  panel.className = 'activity-panel';
  panel.hidden = true;
  function close() { panel.hidden = true; btn.setAttribute('aria-expanded', 'false'); }
  btn.addEventListener('click', function () {
    if (!panel.hidden) { close(); return; }
    panel.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    if (activity.data) renderActivityPanel(activity.data, activityAdvice(activity.data));
  });
  document.addEventListener('click', function (e) {
    if (!panel.hidden && !panel.contains(e.target) && !btn.contains(e.target)) close();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !panel.hidden) { close(); btn.focus(); }
  });
  // 放在「安裝 App」按鈕前面；沒有那個按鈕（已經以 App 開啟）時靠右
  var install = nav.querySelector('.nav-install');
  if (install) { install.classList.add('after-activity'); nav.insertBefore(btn, install); }
  else nav.appendChild(btn);
  document.body.appendChild(panel);
  activity.button = btn;
  activity.panel = panel;
  pollActivity();
  activity.timer = setInterval(pollActivity, ACTIVITY_INTERVAL);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) pollActivity(); });
}

// ---------- App 模式：安裝到主畫面或桌面，之後以獨立視窗開啟（設定在 manifest.webmanifest） ----------

// Chromium 只在 HTTPS 或 localhost 才會給安裝提示；其他情況改成顯示各瀏覽器的操作步驟
var installPrompt = null;
window.addEventListener('beforeinstallprompt', function (e) {
  e.preventDefault();
  installPrompt = e;
});

function isStandalone() {
  return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
}

function installGuide() {
  var ua = navigator.userAgent;
  var iOS = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (iOS) {
    return {
      steps: ['用 Safari 開啟這個頁面', '點「分享」按鈕（方框加上向上的箭頭）', '選「加入主畫面」'],
      note: 'App 的設定和 Safari 分開存放，第一次開啟要到「對話」頁的「設定」再填一次 API Key。'
    };
  }
  if (/Android/.test(ua)) {
    return {
      steps: ['點瀏覽器右上角的「⋮」', '選「加到主畫面」（有些版本顯示「安裝應用程式」）'],
      note: window.isSecureContext ? '' :
        '目前是用 http:// 連線，Android 可能只會建立捷徑（開啟後仍有網址列）；改用 HTTPS 連線（例如透過 Tailscale）才會以獨立視窗開啟。'
    };
  }
  if (/Edg\//.test(ua)) {
    return { steps: ['點右上角的「⋯」', '選「應用程式」→「將此網站安裝為應用程式」'], note: '' };
  }
  if (/Chrome\//.test(ua)) {
    return { steps: ['點右上角的「⋮」', '選「投放、儲存及分享」→「將網頁安裝為應用程式」'], note: '' };
  }
  if (/Safari\//.test(ua)) {
    return { steps: ['點選單列的「檔案」', '選「加入 Dock」'], note: '' };
  }
  return { steps: [], note: '這個瀏覽器不支援安裝成 App，請改用 Edge、Chrome 或 Safari 開啟這個頁面。' };
}

function showInstallGuide() {
  var guide = installGuide();
  var dlg = document.createElement('dialog');
  dlg.className = 'install-app';
  dlg.setAttribute('aria-labelledby', 'installAppTitle');
  var h = document.createElement('h2');
  h.id = 'installAppTitle';
  h.textContent = '安裝成 App';
  var intro = document.createElement('p');
  intro.textContent = '安裝後會有自己的圖示和視窗，不顯示網址列，用起來像一般的 App。';
  dlg.appendChild(h);
  dlg.appendChild(intro);
  if (guide.steps.length) {
    var ol = document.createElement('ol');
    guide.steps.forEach(function (s) {
      var li = document.createElement('li');
      li.textContent = s;
      ol.appendChild(li);
    });
    dlg.appendChild(ol);
  }
  if (guide.note) {
    var note = document.createElement('p');
    note.className = 'note';
    note.textContent = guide.note;
    dlg.appendChild(note);
  }
  var actions = document.createElement('div');
  actions.className = 'dlg-actions';
  var close = document.createElement('button');
  close.type = 'button';
  close.className = 'btn primary';
  close.textContent = '知道了';
  close.addEventListener('click', function () { dlg.close(); });
  actions.appendChild(close);
  dlg.appendChild(actions);
  dlg.addEventListener('close', function () { dlg.remove(); });
  document.body.appendChild(dlg);
  dlg.showModal();
}

function setupInstall() {
  var nav = document.querySelector('.app-nav');
  // 已經是 App，或在桌面版的視窗裡（WebView2）：不用再安裝
  if (!nav || nav.querySelector('.nav-install') || isStandalone() || (window.chrome && window.chrome.webview)) return;
  var btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn small nav-install';
  btn.title = '安裝成 App：有自己的圖示和視窗，不顯示網址列';
  btn.setAttribute('aria-label', '安裝 App');
  var icon = document.createElement('span');
  icon.setAttribute('aria-hidden', 'true');
  icon.textContent = '📲';
  var label = document.createElement('span');
  label.className = 'label';
  label.textContent = ' 安裝 App';
  btn.appendChild(icon);
  btn.appendChild(label);
  btn.addEventListener('click', function () {
    if (!installPrompt) { showInstallGuide(); return; }
    var prompt = installPrompt;
    installPrompt = null; // 每個提示只能用一次
    prompt.prompt();
    prompt.userChoice.then(function (choice) {
      if (choice && choice.outcome === 'accepted') btn.hidden = true;
    });
  });
  window.addEventListener('appinstalled', function () { btn.hidden = true; });
  nav.appendChild(btn);
}
