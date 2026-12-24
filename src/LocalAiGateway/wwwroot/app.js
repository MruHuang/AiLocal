import {
  loadJson, saveJson, loadSettings, saveSettings, apiUrl, apiHeaders, renderMarkdown, splitThink, enhanceCode, copyText,
  loadCatalog, loadModelInfo, hasCap, isChatModel, pickModel, modelLabel, streamChat, tokensPerSecond, markNav
} from './common.js';

var STORE_CHATS = 'ailocal.chats';

var PRESETS = {
  dotnet: '你是資深 .NET 架構師，精通 C#、ASP.NET Core、ASP.NET WebForms、VB.NET、Entity Framework、Dapper 與 SQL Server。請一律使用繁體中文回答，程式碼註解也使用繁體中文。回答時先給結論與可直接使用的程式碼，再簡短說明原因。',
  web: '你是資深網頁前端工程師，精通 HTML5、CSS、原生 JavaScript (ES2020+)、jQuery、Kendo UI、AG-Grid 與 WCAG 2.1 AA 無障礙規範。請一律使用繁體中文回答，程式碼註解也使用繁體中文。避免全域變數，函式以參數傳入資料。',
  sql: '你是資深資料庫工程師，精通 SQL Server T-SQL、索引調校與查詢最佳化。請一律使用繁體中文回答。',
  stats: '你是資深統計分析師，熟悉官方統計（年增率、季節性、基期效應、百分點與百分比的差別）、敘述統計、迴歸與相關分析。請一律使用繁體中文回答。只根據使用者提供的數字分析，不可自行編造數據；需要計算時列出算式；清楚區分「資料顯示的事實」與「可能原因（推測）」，並提醒相關不等於因果。',
  general: '你是一位樂於助人的助理。請一律使用繁體中文回答，內容精確、條理清楚。'
};

var MAX_IMAGE_SIDE = 1600;

function createState() {
  var chats = loadJson(STORE_CHATS, []);
  return {
    settings: loadSettings(),
    chats: chats,
    currentId: chats.length ? chats[0].id : null,
    attachments: [],
    controller: null,
    models: [],
    catalog: { models: [] }
  };
}

function getEls() {
  var ids = ['sidebar', 'btnNewChat', 'chatList', 'statusText', 'btnSettings', 'btnToggleSidebar', 'selModel',
    'selPreset', 'chkThink', 'thinkWrap', 'loadedInfo', 'messages', 'composer', 'attachments', 'txtInput', 'fileInput',
    'btnStop', 'btnSend', 'dlgSettings', 'settingsForm', 'setServer', 'setKey', 'setTemp', 'setCustomPrompt',
    'btnCancelSettings'];
  var els = {};
  ids.forEach(function (id) { els[id] = document.getElementById(id); });
  return els;
}

function currentChat(state) {
  return state.chats.find(function (c) { return c.id === state.currentId; }) || null;
}

function currentModel(state) {
  return state.models.find(function (m) { return m.name === state.settings.model; }) || null;
}

/** 圖片只留在這次開啟的頁面（太大，不存進 localStorage）。 */
function persistChats(state) {
  state.chats = state.chats.slice(0, 100);
  var slim = state.chats.map(function (c) {
    return {
      id: c.id,
      title: c.title,
      messages: c.messages.map(function (m) {
        if (!m.images) return m;
        var copy = Object.assign({}, m, { imageCount: m.images.length });
        delete copy.images;
        return copy;
      })
    };
  });
  // 空間不足時只保留較新的對話
  for (var keep = slim.length; keep > 0; keep = Math.floor(keep / 2)) {
    if (saveJson(STORE_CHATS, slim.slice(0, keep))) return;
  }
}

function fillAssistantBody(body, msg, done) {
  var parts = splitThink(msg.content, msg.reasoning);
  var html = '';
  if (parts.think) {
    html += '<details class="think"' + (done ? '' : ' open') + '><summary>思考過程</summary>' +
      renderMarkdown(parts.think) + '</details>';
  }
  html += renderMarkdown(parts.answer || (done ? '' : (parts.think ? '' : '…')));
  body.innerHTML = html;
  if (done) enhanceCode(body);
}

function createMessageEl(msg, done) {
  var wrap = document.createElement('article');
  wrap.className = 'msg ' + msg.role;
  var role = document.createElement('div');
  role.className = 'role';
  role.textContent = msg.role === 'user' ? '你' : (msg.model || 'AI');
  var body = document.createElement('div');
  body.className = 'body';
  if (msg.role === 'user') body.textContent = msg.display || msg.content;
  else fillAssistantBody(body, msg, done);
  wrap.appendChild(role);
  wrap.appendChild(body);
  if (msg.meta) wrap.appendChild(createMetaEl(msg));
  return wrap;
}

/** 回答下方的資訊列：模型、耗時、速度，以及「複製」按鈕（複製回答的 Markdown，不含思考過程）。 */
function createMetaEl(msg) {
  var meta = document.createElement('div');
  meta.className = 'meta';
  var info = document.createElement('span');
  info.textContent = msg.meta;
  meta.appendChild(info);
  if (msg.role === 'assistant') {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn small-btn';
    btn.textContent = '複製';
    btn.setAttribute('aria-label', '複製這則回答');
    btn.addEventListener('click', function () {
      copyText(splitThink(msg.content, msg.reasoning).answer.trim()).then(function (ok) {
        if (!ok) return;
        btn.textContent = '已複製';
        setTimeout(function () { btn.textContent = '複製'; }, 1500);
      });
    });
    meta.appendChild(btn);
  }
  return meta;
}

function renderMessages(state, els) {
  var chat = currentChat(state);
  els.messages.innerHTML = '';
  if (!chat || !chat.messages.length) {
    var empty = document.createElement('div');
    empty.className = 'empty';
    empty.innerHTML = '<h2>AiLocal 本地 AI</h2><p>選擇模型與角色後開始提問。所有資料都只在你的電腦上處理。</p>' +
      '<p>可附加程式檔；選用看得懂圖片的模型時，也可以附加截圖。</p>';
    els.messages.appendChild(empty);
    return;
  }
  chat.messages.forEach(function (m) { els.messages.appendChild(createMessageEl(m, true)); });
  els.messages.scrollTop = els.messages.scrollHeight;
}

function renderChatList(state, els, onChange) {
  els.chatList.innerHTML = '';
  state.chats.forEach(function (c) {
    var li = document.createElement('li');
    li.className = c.id === state.currentId ? 'active' : '';
    li.tabIndex = 0;
    var title = document.createElement('span');
    title.className = 'title';
    title.textContent = c.title || '新對話';
    var del = document.createElement('button');
    del.type = 'button';
    del.className = 'del';
    del.setAttribute('aria-label', '刪除對話 ' + (c.title || ''));
    del.textContent = '✕';
    del.addEventListener('click', function (e) {
      e.stopPropagation();
      if (!confirm('確定刪除這個對話？')) return;
      state.chats = state.chats.filter(function (x) { return x.id !== c.id; });
      if (state.currentId === c.id) state.currentId = state.chats.length ? state.chats[0].id : null;
      persistChats(state);
      onChange();
    });
    li.addEventListener('click', function () { state.currentId = c.id; onChange(); });
    li.addEventListener('keydown', function (e) { if (e.key === 'Enter') { state.currentId = c.id; onChange(); } });
    li.appendChild(title);
    li.appendChild(del);
    els.chatList.appendChild(li);
  });
}

function renderAttachments(state, els) {
  els.attachments.innerHTML = '';
  state.attachments.forEach(function (a, i) {
    var chip = document.createElement('span');
    chip.className = 'chip';
    chip.textContent = (a.image ? '🖼 ' : '') + a.name + ' ';
    var x = document.createElement('button');
    x.type = 'button';
    x.textContent = '✕';
    x.setAttribute('aria-label', '移除附件 ' + a.name);
    x.addEventListener('click', function () {
      state.attachments.splice(i, 1);
      renderAttachments(state, els);
    });
    chip.appendChild(x);
    els.attachments.appendChild(chip);
  });
}

function systemPrompt(settings) {
  if (settings.preset === 'custom') return settings.customPrompt || PRESETS.general;
  return PRESETS[settings.preset] || PRESETS.general;
}

/** 依模型能力更新「思考」切換。 */
function updateThinkToggle(state, els) {
  var m = currentModel(state);
  var known = m && m.capabilities;
  var can = !known || hasCap(m, 'thinking');
  els.chkThink.disabled = !can;
  els.chkThink.checked = can && !!state.settings.think;
  els.thinkWrap.title = can ? '先思考再回答：品質較好，但要等比較久' : '這個模型沒有思考模式';
}

function loadModels(state, els) {
  return Promise.all([loadModelInfo(state.settings), loadCatalog(state.settings)])
    .then(function (r) {
      state.catalog = r[1];
      state.models = r[0].filter(isChatModel).sort(function (a, b) { return a.name.localeCompare(b.name); });
      els.selModel.innerHTML = '';
      state.models.forEach(function (m) {
        var opt = document.createElement('option');
        opt.value = m.name;
        opt.textContent = modelLabel(state.catalog, m.name) + (hasCap(m, 'vision') ? ' 🖼' : '');
        els.selModel.appendChild(opt);
      });
      if (!state.models.length) {
        els.statusText.textContent = '伺服器上尚未安裝任何模型';
        return;
      }
      var pick = pickModel(state.models, state.catalog, state.settings.model);
      els.selModel.value = pick;
      state.settings.model = pick;
      updateThinkToggle(state, els);
      els.statusText.textContent = '已連線，共 ' + state.models.length + ' 個模型';
    })
    .catch(function (err) { els.statusText.textContent = err.message; });
}

function refreshLoaded(state, els) {
  fetch(apiUrl(state.settings, '/api/ps'), { headers: apiHeaders(state.settings, false) })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (data) {
      if (!data) return;
      var info = (data.models || []).map(function (m) {
        var gpu = m.size ? Math.round(100 * m.size_vram / m.size) : 0;
        return m.name + '（GPU ' + (m.size_vram / 1073741824).toFixed(1) + 'GB' + (gpu < 100 ? '，' + gpu + '%' : '') + '）';
      });
      els.loadedInfo.textContent = info.length ? '已載入：' + info.join('、') : '目前無模型載入';
    })
    .catch(function () { /* 狀態列失敗不影響使用 */ });
}

function sendMessage(state, els, refresh) {
  var text = els.txtInput.value.trim();
  if (!text && !state.attachments.length) return;
  if (!state.settings.model) { alert('尚未選擇模型'); return; }
  var model = currentModel(state);
  var images = state.attachments.filter(function (a) { return a.image; });
  if (images.length && model && model.capabilities && !hasCap(model, 'vision')) {
    alert('「' + model.name + '」看不懂圖片，請改選有 🖼 標示的模型，或移除圖片附件');
    return;
  }

  var chat = currentChat(state);
  if (!chat) {
    chat = { id: String(Date.now()), title: '', messages: [] };
    state.chats.unshift(chat);
    state.currentId = chat.id;
  }

  var content = text;
  state.attachments.forEach(function (a) {
    if (!a.image) content += '\n\n檔案 `' + a.name + '`：\n```' + a.lang + '\n' + a.text + '\n```';
  });
  var display = text + (state.attachments.length ? '\n📎 ' + state.attachments.map(function (a) { return a.name; }).join(', ') : '');

  var userMsg = { role: 'user', content: content || '請描述這張圖片', display: display };
  if (images.length) userMsg.images = images.map(function (a) { return a.image; });
  chat.messages.push(userMsg);
  if (!chat.title) chat.title = text.slice(0, 30) || state.attachments[0].name;
  state.attachments = [];
  renderAttachments(state, els);
  els.txtInput.value = '';

  var reply = { role: 'assistant', content: '', reasoning: '', model: state.settings.model };
  chat.messages.push(reply);
  persistChats(state);
  refresh();

  var replyEl = els.messages.lastElementChild;
  var bodyEl = replyEl.querySelector('.body');
  var payloadMessages = [{ role: 'system', content: systemPrompt(state.settings) }].concat(
    chat.messages.slice(0, -1).map(function (m) {
      var x = { role: m.role, content: m.content };
      if (m.images) x.images = m.images;
      return x;
    }));

  var controller = new AbortController();
  state.controller = controller;
  els.btnStop.hidden = false;
  els.btnSend.disabled = true;
  var started = Date.now();
  var pending = false;
  var last = null;

  function paint(done) {
    fillAssistantBody(bodyEl, reply, done);
    els.messages.scrollTop = els.messages.scrollHeight;
  }

  function schedulePaint() {
    if (pending) return;
    pending = true;
    requestAnimationFrame(function () { pending = false; paint(false); });
  }

  function finish(note) {
    state.controller = null;
    els.btnStop.hidden = true;
    els.btnSend.disabled = false;
    var speed = last ? tokensPerSecond(last) : '';
    reply.meta = reply.model + ' · ' + ((Date.now() - started) / 1000).toFixed(1) + ' 秒' +
      (speed ? ' · ' + speed : '') + (note ? ' · ' + note : '');
    persistChats(state);
    paint(true);
    replyEl.appendChild(createMetaEl(reply));
    refreshLoaded(state, els);
  }

  var canThink = !model || !model.capabilities || hasCap(model, 'thinking');
  streamChat(state.settings, {
    model: state.settings.model,
    messages: payloadMessages,
    think: canThink ? !!state.settings.think : undefined,
    temperature: Number(state.settings.temperature),
    signal: controller.signal
  }, function (r) {
    last = r;
    reply.content = r.content;
    reply.reasoning = r.thinking;
    schedulePaint();
  }).then(function () {
    finish('');
  }).catch(function (err) {
    if (err.name === 'AbortError') { finish('已停止'); return; }
    reply.content += '\n\n> ⚠️ ' + err.message;
    finish('錯誤');
  });
}

/** 圖片縮到長邊 1600px 以內再轉 JPEG，減少傳輸與模型處理時間。 */
function readImage(file) {
  return new Promise(function (resolve, reject) {
    var url = URL.createObjectURL(file);
    var img = new Image();
    img.onload = function () {
      var scale = Math.min(1, MAX_IMAGE_SIDE / Math.max(img.naturalWidth, img.naturalHeight));
      var canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
      var ctx = canvas.getContext('2d');
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL('image/jpeg', 0.88).split(',')[1]);
    };
    img.onerror = function () { URL.revokeObjectURL(url); reject(new Error('無法讀取圖片 ' + file.name)); };
    img.src = url;
  });
}

function readFiles(state, els, files) {
  var langByExt = { cs: 'csharp', vb: 'vbnet', js: 'javascript', ts: 'typescript', html: 'html', htm: 'html',
    css: 'css', sql: 'sql', json: 'json', xml: 'xml', config: 'xml', cshtml: 'html', aspx: 'html', md: 'markdown', py: 'python',
    csv: 'csv', txt: '' };
  Array.prototype.forEach.call(files, function (f) {
    if (/^image\/(png|jpeg|webp|gif|bmp)$/.test(f.type)) {
      if (f.size > 20 * 1024 * 1024) { alert(f.name + ' 超過 20MB'); return; }
      readImage(f).then(function (b64) {
        state.attachments.push({ name: f.name, image: b64 });
        renderAttachments(state, els);
      }, function (err) { alert(err.message); });
      return;
    }
    if (f.size > 512 * 1024) { alert(f.name + ' 超過 512KB，請只附加相關片段'); return; }
    var reader = new FileReader();
    reader.onload = function () {
      var ext = (f.name.split('.').pop() || '').toLowerCase();
      state.attachments.push({ name: f.name, text: String(reader.result), lang: langByExt[ext] || '' });
      renderAttachments(state, els);
    };
    reader.readAsText(f);
  });
}

function openSettings(state, els) {
  els.setServer.value = state.settings.server;
  els.setKey.value = state.settings.apiKey;
  els.setTemp.value = state.settings.temperature;
  els.setCustomPrompt.value = state.settings.customPrompt;
  els.dlgSettings.showModal();
}

function bindEvents(state, els) {
  function refresh() {
    renderChatList(state, els, refresh);
    renderMessages(state, els);
  }

  els.btnNewChat.addEventListener('click', function () {
    state.currentId = null;
    refresh();
    els.txtInput.focus();
  });
  els.btnToggleSidebar.addEventListener('click', function () { els.sidebar.classList.toggle('collapsed'); });
  els.btnSettings.addEventListener('click', function () { openSettings(state, els); });
  els.btnCancelSettings.addEventListener('click', function () { els.dlgSettings.close(); });
  els.settingsForm.addEventListener('submit', function () {
    state.settings.server = els.setServer.value.trim();
    state.settings.apiKey = els.setKey.value.trim();
    state.settings.temperature = parseFloat(els.setTemp.value) || 0;
    state.settings.customPrompt = els.setCustomPrompt.value;
    saveSettings(state.settings);
    loadModels(state, els).then(function () { refreshLoaded(state, els); });
  });
  els.selModel.addEventListener('change', function () {
    state.settings.model = els.selModel.value;
    saveSettings(state.settings);
    updateThinkToggle(state, els);
  });
  els.chkThink.addEventListener('change', function () {
    state.settings.think = els.chkThink.checked;
    saveSettings(state.settings);
  });
  els.selPreset.addEventListener('change', function () {
    state.settings.preset = els.selPreset.value;
    saveSettings(state.settings);
    if (state.settings.preset === 'custom' && !state.settings.customPrompt) openSettings(state, els);
  });
  els.composer.addEventListener('submit', function (e) {
    e.preventDefault();
    if (!state.controller) sendMessage(state, els, refresh);
  });
  els.txtInput.addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      els.composer.requestSubmit();
    }
  });
  // 直接貼上截圖
  els.txtInput.addEventListener('paste', function (e) {
    var items = Array.prototype.filter.call((e.clipboardData && e.clipboardData.files) || [], function (f) {
      return /^image\//.test(f.type);
    });
    if (items.length) readFiles(state, els, items);
  });
  els.btnStop.addEventListener('click', function () { if (state.controller) state.controller.abort(); });
  els.fileInput.addEventListener('change', function () {
    readFiles(state, els, els.fileInput.files);
    els.fileInput.value = '';
  });

  refresh();
}

function init() {
  markNav();
  var state = createState();
  var els = getEls();
  els.selPreset.value = (PRESETS[state.settings.preset] || state.settings.preset === 'custom') ? state.settings.preset : 'dotnet';
  if (window.marked) window.marked.setOptions({ gfm: true, breaks: false });
  bindEvents(state, els);
  loadModels(state, els).then(function () { refreshLoaded(state, els); });
  setInterval(function () { refreshLoaded(state, els); }, 15000);
  // 其他頁面導過來設定 API Key：index.html#settings
  if (location.hash === '#settings') openSettings(state, els);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
