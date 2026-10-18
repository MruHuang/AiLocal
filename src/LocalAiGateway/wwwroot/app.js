(function () {
  'use strict';

  var STORE_SETTINGS = 'ailocal.settings';
  var STORE_CHATS = 'ailocal.chats';

  var PRESETS = {
    dotnet: '你是資深 .NET 架構師，精通 C#、ASP.NET Core、ASP.NET WebForms、VB.NET、Entity Framework、Dapper 與 SQL Server。請一律使用繁體中文回答，程式碼註解也使用繁體中文。回答時先給結論與可直接使用的程式碼，再簡短說明原因。',
    web: '你是資深網頁前端工程師，精通 HTML5、CSS、原生 JavaScript (ES2020+)、jQuery、Kendo UI、AG-Grid 與 WCAG 2.1 AA 無障礙規範。請一律使用繁體中文回答，程式碼註解也使用繁體中文。避免全域變數，函式以參數傳入資料。',
    sql: '你是資深資料庫工程師，精通 SQL Server T-SQL、索引調校與查詢最佳化。請一律使用繁體中文回答。',
    general: '你是一位樂於助人的助理。請一律使用繁體中文回答，內容精確、條理清楚。'
  };

  var DEFAULT_SETTINGS = { server: '', apiKey: '', temperature: 0.2, customPrompt: '', model: '', preset: 'dotnet', web: false };

  // 聯網搜尋：模型透過工具呼叫要求伺服器搜尋或讀取網頁，最多來回幾輪後強制作答
  var MAX_WEB_ROUNDS = 4;
  var WEB_TOOLS = [
    {
      type: 'function',
      function: {
        name: 'web_search',
        description: '搜尋網路，取得最新資訊。回傳標題、網址與摘要。',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string', description: '搜尋關鍵字，簡短明確，可用中文或英文' } },
          required: ['query']
        }
      }
    },
    {
      type: 'function',
      function: {
        name: 'web_fetch',
        description: '讀取指定網頁的文字內容，用來取得搜尋摘要以外的細節。',
        parameters: {
          type: 'object',
          properties: { url: { type: 'string', description: '完整網址（http 或 https）' } },
          required: ['url']
        }
      }
    }
  ];

  // 依 Ollama 回報的 capabilities 判斷能否使用工具呼叫；deepseek-r1 雖回報支援但幾乎不會呼叫，直接改用伺服器先搜尋
  function modelSupportsTools(state, model) {
    state.toolCaps = state.toolCaps || {};
    if (/deepseek-r1/i.test(model)) return Promise.resolve(false);
    if (model in state.toolCaps) return Promise.resolve(state.toolCaps[model]);
    return fetch(apiUrl(state.settings, '/api/show'), {
      method: 'POST',
      headers: apiHeaders(state.settings),
      body: JSON.stringify({ model: model })
    }).then(function (r) { return r.ok ? r.json() : {}; }).then(function (info) {
      var ok = (info.capabilities || []).indexOf('tools') >= 0;
      state.toolCaps[model] = ok;
      return ok;
    }).catch(function () { return true; });
  }

  function webPrompt() {
    var d = new Date();
    var today = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    return '今天是 ' + today + '。你可以使用 web_search 搜尋網路、web_fetch 讀取網頁。' +
      '問題涉及最新資訊、近期事件、軟體版本、價格、天氣，或你不確定的事實時，請先搜尋再回答；' +
      '摘要不夠時再讀取最相關的 1～2 個網頁。不需要上網的問題就直接回答。' +
      '回答請以查到的資料為準，並在最後列出參考來源網址。';
  }

  function loadJson(key, fallback) {
    try {
      var raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch (e) {
      return fallback;
    }
  }

  function saveJson(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* 儲存空間不可用時忽略 */ }
  }

  function createState() {
    var settings = Object.assign({}, DEFAULT_SETTINGS, loadJson(STORE_SETTINGS, {}));
    var chats = loadJson(STORE_CHATS, []);
    return { settings: settings, chats: chats, currentId: chats.length ? chats[0].id : null, attachments: [], controller: null };
  }

  function getEls() {
    var ids = ['sidebar', 'btnNewChat', 'chatList', 'statusText', 'btnSettings', 'btnToggleSidebar', 'selModel',
      'selPreset', 'loadedInfo', 'messages', 'composer', 'attachments', 'txtInput', 'fileInput', 'btnStop',
      'btnSend', 'dlgSettings', 'settingsForm', 'setServer', 'setKey', 'setTemp', 'setCustomPrompt', 'btnCancelSettings',
      'powerBox', 'powerState', 'btnPower', 'btnUnload', 'chkWeb'];
    var els = {};
    ids.forEach(function (id) { els[id] = document.getElementById(id); });
    return els;
  }

  function apiUrl(settings, path) {
    var base = (settings.server || '').replace(/\/+$/, '');
    return base + path;
  }

  function apiHeaders(settings) {
    var h = { 'Content-Type': 'application/json' };
    if (settings.apiKey) h.Authorization = 'Bearer ' + settings.apiKey;
    return h;
  }

  function currentChat(state) {
    return state.chats.find(function (c) { return c.id === state.currentId; }) || null;
  }

  function persistChats(state) {
    // 保留最近 100 個對話，避免 localStorage 爆量
    state.chats = state.chats.slice(0, 100);
    saveJson(STORE_CHATS, state.chats);
  }

  function escapeHtml(text) {
    var div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  function renderMarkdown(text) {
    if (window.marked && window.DOMPurify) {
      return window.DOMPurify.sanitize(window.marked.parse(text || ''));
    }
    return '<pre>' + escapeHtml(text || '') + '</pre>';
  }

  // 拆出 <think>…</think>（部分推理模型會把思考過程放在內容中）
  function splitThink(content, reasoning) {
    var think = reasoning || '';
    var answer = content || '';
    var m = answer.match(/^\s*<think>([\s\S]*?)(<\/think>|$)/);
    if (m) {
      think += m[1];
      answer = m[2] ? answer.slice(m[0].length) : '';
    }
    return { think: think.trim(), answer: answer };
  }

  function enhanceCode(container) {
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
        navigator.clipboard.writeText(block.innerText).then(function () {
          btn.textContent = '已複製';
          setTimeout(function () { btn.textContent = '複製'; }, 1500);
        });
      });
      pre.appendChild(btn);
    });
  }

  function renderWebSteps(steps, done) {
    var searches = steps.filter(function (s) { return s.type === 'search'; }).length;
    var fetches = steps.length - searches;
    var items = steps.map(function (s) {
      var cls = s.error ? ' class="err"' : '';
      if (s.type === 'search') {
        return '<li' + cls + '>🔍 搜尋：' + escapeHtml(s.query) + (s.error ? '（' + escapeHtml(s.error) + '）' : s.count != null ? '（' + s.count + ' 筆）' : '…') + '</li>';
      }
      var safeUrl = /^https?:\/\//i.test(s.url) ? s.url : '#';
      return '<li' + cls + '>📄 讀取：<a href="' + escapeHtml(safeUrl).replace(/"/g, '&quot;') + '" target="_blank" rel="noopener noreferrer">' +
        escapeHtml(s.title || s.url) + '</a>' + (s.error ? '（' + escapeHtml(s.error) + '）' : '') + '</li>';
    }).join('');
    var summary = '🌐 聯網：搜尋 ' + searches + ' 次' + (fetches ? '、讀取 ' + fetches + ' 個網頁' : '');
    return '<details class="web-steps"' + (done ? '' : ' open') + '><summary>' + summary + '</summary><ul>' + items + '</ul></details>';
  }

  function fillAssistantBody(body, msg, done) {
    var parts = splitThink(msg.content, msg.reasoning);
    var html = '';
    if (msg.steps && msg.steps.length) html += renderWebSteps(msg.steps, done);
    if (parts.think) {
      html += '<details class="think"' + (done ? '' : ' open') + '><summary>思考過程</summary>' +
        renderMarkdown(parts.think) + '</details>';
    }
    html += renderMarkdown(parts.answer || (done ? '' : '…'));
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
    if (msg.meta) {
      var meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = msg.meta;
      wrap.appendChild(meta);
    }
    return wrap;
  }

  function renderMessages(state, els) {
    var chat = currentChat(state);
    els.messages.innerHTML = '';
    if (!chat || !chat.messages.length) {
      var empty = document.createElement('div');
      empty.className = 'empty';
      empty.innerHTML = '<h2>AiLocal 本地 AI</h2><p>選擇模型與角色後開始提問。所有資料都只在你的電腦上處理。</p>';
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
      chip.textContent = a.name + ' ';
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

  function loadModels(state, els) {
    return fetch(apiUrl(state.settings, '/api/tags'), { headers: apiHeaders(state.settings) })
      .then(function (r) {
        if (r.status === 401) throw new Error('需要 API Key，請到「設定」輸入');
        if (r.status === 429) throw new Error('驗證失敗次數過多，請稍後再試');
        if (r.status === 503) throw new Error('AI 已暫停（遊戲模式）');
        if (!r.ok) throw new Error('取得模型清單失敗 (' + r.status + ')');
        return r.json();
      })
      .then(function (data) {
        var names = (data.models || [])
          .map(function (m) { return m.name; })
          .filter(function (n) { return !/embed/i.test(n); })
          .sort();
        els.selModel.innerHTML = '';
        names.forEach(function (n) {
          var opt = document.createElement('option');
          opt.value = n;
          opt.textContent = n;
          els.selModel.appendChild(opt);
        });
        if (!names.length) {
          els.statusText.textContent = '伺服器上尚未安裝任何模型';
          return;
        }
        var pick = names.indexOf(state.settings.model) >= 0 ? state.settings.model :
          (names.find(function (n) { return n.indexOf('qwen2.5-coder:14b') === 0; }) || names[0]);
        els.selModel.value = pick;
        state.settings.model = pick;
        els.statusText.textContent = '已連線，共 ' + names.length + ' 個模型';
      })
      .catch(function (err) { els.statusText.textContent = err.message; });
  }

  function refreshLoaded(state, els) {
    fetch(apiUrl(state.settings, '/api/ps'), { headers: apiHeaders(state.settings) })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (data) {
        if (!data) return;
        var info = (data.models || []).map(function (m) {
          var gb = (m.size_vram / 1073741824).toFixed(1);
          return m.name + '（GPU ' + gb + 'GB）';
        });
        els.loadedInfo.textContent = info.length ? '已載入：' + info.join('、') : '目前無模型載入';
      })
      .catch(function () { /* 狀態列失敗不影響使用 */ });
  }

  // 服務開關（遊戲模式）：只有在伺服器本機開啟時才能操作，其他電腦只看得到暫停訊息
  function renderPower(state, els, p) {
    state.power = p;
    els.powerBox.hidden = !state.isLocal;
    els.powerBox.classList.toggle('paused', p.paused);
    els.powerBox.classList.toggle('running', !p.paused && p.ollamaRunning);
    var sub = '';
    if (p.paused) {
      els.powerState.textContent = '⏸ AI 已暫停（遊戲模式）';
      sub = '顯示卡已完全釋放，其他電腦也無法使用';
      els.btnPower.textContent = '▶ 啟動 AI';
      els.loadedInfo.textContent = 'AI 已暫停';
    } else if (!p.ollamaRunning) {
      els.powerState.textContent = '⚠ Ollama 未執行';
      els.btnPower.textContent = '▶ 啟動 AI';
    } else {
      els.powerState.textContent = '▶ AI 運作中';
      var vram = (p.loaded || []).reduce(function (s, m) { return s + m.vramGB; }, 0);
      sub = p.loaded && p.loaded.length ? '顯示卡使用約 ' + vram.toFixed(1) + ' GB' : '目前沒有模型佔用顯示卡';
      els.btnPower.textContent = '⏸ 暫停 AI（遊戲模式）';
    }
    if (sub) {
      var s = document.createElement('span');
      s.className = 'sub';
      s.textContent = sub;
      els.powerState.appendChild(s);
    }
    els.btnUnload.hidden = p.paused || !p.ollamaRunning;
    els.btnUnload.disabled = !(p.loaded && p.loaded.length);
  }

  // 開關一律連目前開啟的網址（不用設定裡的伺服器位址），在伺服器上用 localhost 開啟就能操作
  function refreshPower(state, els) {
    if (state.powerBusy) return;
    fetch('gateway/power', { headers: apiHeaders(state.settings) })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (p) { if (p) renderPower(state, els, p); })
      .catch(function () { /* 狀態列失敗不影響使用 */ });
  }

  function powerAction(state, els, action, busyText) {
    state.powerBusy = true;
    els.btnPower.disabled = els.btnUnload.disabled = true;
    els.powerState.textContent = busyText;
    return fetch('gateway/power/' + action, { method: 'POST', headers: apiHeaders(state.settings) })
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (body) {
          if (!r.ok) throw new Error(body.error || ('操作失敗 (' + r.status + ')'));
          return body;
        });
      })
      .then(function (p) {
        state.powerBusy = false;
        els.btnPower.disabled = false;
        renderPower(state, els, p);
        if (action === 'resume') loadModels(state, els).then(function () { refreshLoaded(state, els); });
        if (action === 'pause') els.statusText.textContent = 'AI 已暫停（遊戲模式）';
        if (action === 'unload') refreshLoaded(state, els);
      })
      .catch(function (err) {
        state.powerBusy = false;
        els.btnPower.disabled = false;
        alert(err.message);
        refreshPower(state, els);
      });
  }

  function parseSse(buffer, onData) {
    var lines = buffer.split('\n');
    var rest = lines.pop();
    lines.forEach(function (line) {
      line = line.trim();
      if (line.indexOf('data:') !== 0) return;
      var payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') return;
      try { onData(JSON.parse(payload)); } catch (e) { /* 忽略不完整片段 */ }
    });
    return rest;
  }

  function sendMessage(state, els, refresh) {
    var text = els.txtInput.value.trim();
    if (!text && !state.attachments.length) return;
    if (!state.settings.model) { alert('尚未選擇模型'); return; }

    var chat = currentChat(state);
    if (!chat) {
      chat = { id: String(Date.now()), title: '', messages: [] };
      state.chats.unshift(chat);
      state.currentId = chat.id;
    }

    var content = text;
    state.attachments.forEach(function (a) {
      content += '\n\n檔案 `' + a.name + '`：\n```' + a.lang + '\n' + a.text + '\n```';
    });
    var display = text + (state.attachments.length ? '\n📎 ' + state.attachments.map(function (a) { return a.name; }).join(', ') : '');

    chat.messages.push({ role: 'user', content: content, display: display });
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
      chat.messages.slice(0, -1).map(function (m) { return { role: m.role, content: m.content }; }));

    var controller = new AbortController();
    state.controller = controller;
    els.btnStop.hidden = false;
    els.btnSend.disabled = true;
    var started = Date.now();
    var pending = false;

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
      reply.meta = reply.model + ' · ' + ((Date.now() - started) / 1000).toFixed(1) + ' 秒' + (note ? ' · ' + note : '');
      persistChats(state);
      paint(true);
      var meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = reply.meta;
      replyEl.appendChild(meta);
      refreshLoaded(state, els);
    }

    var useWeb = !!state.settings.web;
    if (useWeb) {
      reply.steps = [];
      payloadMessages[0].content += '\n\n' + webPrompt();
    }

    // 串流一輪回覆；回傳模型要求的工具呼叫（沒有則為空陣列）
    function streamOnce(withTools) {
      var body = {
        model: state.settings.model,
        messages: payloadMessages,
        stream: true,
        temperature: Number(state.settings.temperature)
      };
      if (withTools) body.tools = WEB_TOOLS;
      return fetch(apiUrl(state.settings, '/v1/chat/completions'), {
        method: 'POST',
        headers: apiHeaders(state.settings),
        signal: controller.signal,
        body: JSON.stringify(body)
      }).then(function (res) {
        if (!res.ok) {
          return res.text().then(function (t) {
            var e = new Error('HTTP ' + res.status + '：' + t);
            e.status = res.status;
            e.body = t;
            throw e;
          });
        }
        var calls = [];
        var reader = res.body.getReader();
        var decoder = new TextDecoder();
        var buffer = '';
        function pump() {
          return reader.read().then(function (r) {
            if (r.done) return calls.filter(function (c) { return c && c.name; });
            buffer += decoder.decode(r.value, { stream: true });
            buffer = parseSse(buffer, function (json) {
              var delta = json.choices && json.choices[0] && json.choices[0].delta;
              if (!delta) return;
              if (delta.reasoning) reply.reasoning += delta.reasoning;
              if (delta.reasoning_content) reply.reasoning += delta.reasoning_content;
              if (delta.content) reply.content += delta.content;
              (delta.tool_calls || []).forEach(function (tc, i) {
                var idx = tc.index != null ? tc.index : i;
                var c = calls[idx] || (calls[idx] = { id: '', name: '', args: '' });
                if (tc.id) c.id = tc.id;
                if (tc.function && tc.function.name) c.name = tc.function.name;
                if (tc.function && tc.function.arguments) {
                  c.args += typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments);
                }
              });
            });
            schedulePaint();
            return pump();
          });
        }
        return pump();
      });
    }

    function webCall(path, payload) {
      return fetch(apiUrl(state.settings, path), {
        method: 'POST',
        headers: apiHeaders(state.settings),
        signal: controller.signal,
        body: JSON.stringify(payload)
      }).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (b) {
          if (!r.ok) throw new Error(b.error || ('HTTP ' + r.status));
          return b;
        });
      });
    }

    function doSearch(query) {
      var step = { type: 'search', query: query };
      reply.steps.push(step);
      schedulePaint();
      return webCall('/gateway/web/search', { query: query, max: 6 }).then(function (b) {
        step.count = b.results.length;
        schedulePaint();
        return b.results;
      }).catch(function (e) {
        if (e.name === 'AbortError') throw e;
        step.error = e.message;
        schedulePaint();
        return null;
      });
    }

    function doFetch(url) {
      var step = { type: 'fetch', url: url };
      reply.steps.push(step);
      schedulePaint();
      return webCall('/gateway/web/fetch', { url: url, maxChars: 12000 }).then(function (b) {
        step.title = b.title;
        step.url = b.url;
        schedulePaint();
        return b;
      }).catch(function (e) {
        if (e.name === 'AbortError') throw e;
        step.error = e.message;
        schedulePaint();
        return null;
      });
    }

    function formatResults(results) {
      if (!results) return '搜尋失敗。';
      if (!results.length) return '沒有找到結果，請換個關鍵字。';
      return results.map(function (r, i) {
        return (i + 1) + '. ' + r.title + '\n   ' + r.url + '\n   ' + r.snippet;
      }).join('\n');
    }

    function formatPage(page) {
      return page ? '標題：' + page.title + '\n網址：' + page.url + '\n\n' + page.text : '無法讀取這個網頁。';
    }

    // 依序執行模型要求的工具，結果以 tool 訊息回給模型
    function runTools(calls) {
      payloadMessages.push({
        role: 'assistant',
        content: reply.content,
        tool_calls: calls.map(function (c, i) {
          if (!c.id) c.id = 'call_' + Date.now() + '_' + i;
          return { id: c.id, type: 'function', function: { name: c.name, arguments: c.args || '{}' } };
        })
      });
      reply.content = '';
      return calls.reduce(function (p, c) {
        return p.then(function () {
          var args = {};
          try { args = JSON.parse(c.args || '{}'); } catch (e) { /* 參數格式錯誤時當成空白 */ }
          var job;
          if (c.name === 'web_search' && args.query) job = doSearch(String(args.query)).then(formatResults);
          else if (c.name === 'web_fetch' && args.url) job = doFetch(String(args.url)).then(formatPage);
          else job = Promise.resolve('未知的工具或缺少參數：' + c.name);
          return job.then(function (text) {
            payloadMessages.push({ role: 'tool', tool_call_id: c.id, name: c.name, content: text });
          });
        });
      }, Promise.resolve());
    }

    // 部分模型（例如 qwen2.5-coder）會把工具呼叫寫成內文的 JSON，而不是正式的 tool_calls
    var TEXT_TOOL_CALL = /\{\s*"name"\s*:\s*"(web_search|web_fetch)"\s*,\s*"arguments"\s*:\s*(\{[^{}]*\})\s*\}/g;

    function textToolCalls(content) {
      var found = [];
      var m;
      TEXT_TOOL_CALL.lastIndex = 0;
      while ((m = TEXT_TOOL_CALL.exec(content || '')) !== null) found.push({ id: '', name: m[1], args: m[2] });
      return found;
    }

    function webRound(n) {
      var withTools = n < MAX_WEB_ROUNDS;
      return streamOnce(withTools).then(function (calls) {
        if (!calls.length && withTools) {
          calls = textToolCalls(reply.content);
          if (calls.length) reply.content = '';
        }
        if (calls.length) return runTools(calls).then(function () { return webRound(n + 1); });
      });
    }

    // 不支援工具呼叫的模型（例如 deepseek-r1）：先用問題搜尋並讀取前兩個網頁，再交給模型回答
    function webFallback() {
      reply.content = '';
      payloadMessages[0].content = systemPrompt(state.settings) + '\n\n' + webPrompt().split('。')[0] + '。';
      var query = text.slice(0, 200) || chat.title;
      return doSearch(query).then(function (results) {
        var top = (results || []).slice(0, 2);
        return Promise.all(top.map(function (r) { return doFetch(r.url); })).then(function (pages) {
          var ctx = '以下是伺服器替你上網查到的資料，請根據這些資料回答，並列出參考來源網址：\n\n【搜尋結果】\n' +
            formatResults(results) + '\n\n' +
            pages.filter(Boolean).map(function (p) { return '【網頁內容】\n' + formatPage(p).slice(0, 6000); }).join('\n\n');
          payloadMessages.splice(payloadMessages.length - 1, 0, { role: 'system', content: ctx });
          return streamOnce(false);
        });
      });
    }

    // 模型沒查就回「無法上網／沒有即時資訊」時，改由伺服器先搜尋再回答
    var REFUSAL = /(無法|无法|不能|沒辦法|没办法)[^。\n]{0,12}(上網|上网|聯網|联网|連網|存取|访问|訪問|取得即時|获取实时|瀏覽|浏览)|(建議|建议)[^。\n]{0,6}(聯網|联网|上網|上网)|即時資訊|实时信息|real-time|browse the internet/i;

    function webAuto() {
      return modelSupportsTools(state, state.settings.model).then(function (ok) {
        if (!ok) return webFallback();
        return webRound(0).then(function () {
          if (!reply.steps.length && REFUSAL.test(reply.content)) {
            reply.reasoning = '';
            return webFallback();
          }
        });
      }).catch(function (err) {
        if (err.status === 400 && /tool/i.test(err.body || '')) return webFallback();
        throw err;
      });
    }

    var run = useWeb ? webAuto() : streamOnce(false);

    run.then(function () {
      finish('');
    }).catch(function (err) {
      if (err.name === 'AbortError') { finish('已停止'); return; }
      reply.content += '\n\n> ⚠️ ' + err.message;
      finish('錯誤');
    });
  }

  function readFiles(state, els, files) {
    var langByExt = { cs: 'csharp', vb: 'vbnet', js: 'javascript', ts: 'typescript', html: 'html', htm: 'html',
      css: 'css', sql: 'sql', json: 'json', xml: 'xml', config: 'xml', cshtml: 'html', aspx: 'html', md: 'markdown', py: 'python' };
    Array.prototype.forEach.call(files, function (f) {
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
      saveJson(STORE_SETTINGS, state.settings);
      loadModels(state, els).then(function () { refreshLoaded(state, els); });
    });
    els.selModel.addEventListener('change', function () {
      state.settings.model = els.selModel.value;
      saveJson(STORE_SETTINGS, state.settings);
    });
    els.selPreset.addEventListener('change', function () {
      state.settings.preset = els.selPreset.value;
      saveJson(STORE_SETTINGS, state.settings);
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
    els.btnStop.addEventListener('click', function () { if (state.controller) state.controller.abort(); });
    els.btnPower.addEventListener('click', function () {
      if (state.power && !state.power.paused && state.power.ollamaRunning) {
        if (state.controller) state.controller.abort();
        powerAction(state, els, 'pause', '暫停中…');
      } else {
        powerAction(state, els, 'resume', '啟動中…（約 5～30 秒）');
      }
    });
    els.btnUnload.addEventListener('click', function () { powerAction(state, els, 'unload', '釋放中…'); });
    els.chkWeb.checked = !!state.settings.web;
    els.chkWeb.addEventListener('change', function () {
      state.settings.web = els.chkWeb.checked;
      saveJson(STORE_SETTINGS, state.settings);
    });
    els.fileInput.addEventListener('change', function () {
      readFiles(state, els, els.fileInput.files);
      els.fileInput.value = '';
    });

    refresh();
  }

  function init() {
    var state = createState();
    var els = getEls();
    els.selPreset.value = state.settings.preset;
    if (window.marked) window.marked.setOptions({ gfm: true, breaks: false });
    bindEvents(state, els);
    loadModels(state, els).then(function () { refreshLoaded(state, els); });
    fetch('gateway/info', { headers: apiHeaders(state.settings) })
      .then(function (r) { return r.ok ? r.json() : null; })
      .then(function (info) { state.isLocal = !!(info && info.local); refreshPower(state, els); })
      .catch(function () { /* 取不到時不顯示開關 */ });
    setInterval(function () { refreshLoaded(state, els); refreshPower(state, els); }, 15000);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
