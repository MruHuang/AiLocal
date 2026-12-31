import {
  loadJson, saveJson, loadSettings, saveSettings, apiUrl, apiHeaders, fetchJson, escapeHtml, renderMarkdown, splitThink,
  enhanceCode, copyText, loadCatalog, loadModelInfo, hasCap, isChatModel, pickModel, modelLabel, streamChat,
  tokensPerSecond, markNav, onActivity, latestActivity, refreshActivity
} from './common.js';
import {
  codeFiles, chatFiles, mergeFiles, makeZip, estimateMessages, fitHistory, replyReserve, writableFiles, checkProblems,
  unmetExpectations, planSyncChecks, syncCheckProblems, syncCheckSummary, activityAdvice, heavyModelNote, modelContext, pickContext, compactCut, summaryRequest, SUMMARY_SYSTEM_PROMPT, summaryChunks, textToolCall, agentNote, trimToolResults, claimsFileChange
} from './chat-core.js';
import {
  pickFolder, chooseFolderFiles, writeBack, canWriteBack, canWrite, writeFilesDirect, findCheckPages, runPageCheck
} from './folder.js';
import { syncChecksInfo, syncRunChecks, openSyncFolder, syncStartApp, syncStopApp } from './sync-folder.js';
import { agentTools, agentPrompt, createAgentSession } from './agent.js';
import { desktopHello, desktopCall } from './desktop.js';

var STORE_CHATS = 'ailocal.chats';

var PRESETS = {
  dotnet: '你是資深 .NET 架構師，精通 C#、ASP.NET Core、ASP.NET WebForms、VB.NET、Entity Framework、Dapper 與 SQL Server。請一律使用繁體中文回答，程式碼註解也使用繁體中文。回答時先給結論與可直接使用的程式碼，再簡短說明原因。',
  web: '你是資深網頁前端工程師，精通 HTML5、CSS、原生 JavaScript (ES2020+)、jQuery、Kendo UI、AG-Grid 與 WCAG 2.1 AA 無障礙規範。請一律使用繁體中文回答，程式碼註解也使用繁體中文。避免全域變數，函式以參數傳入資料。',
  sql: '你是資深資料庫工程師，精通 SQL Server T-SQL、索引調校與查詢最佳化。請一律使用繁體中文回答。',
  stats: '你是資深統計分析師，熟悉官方統計（年增率、季節性、基期效應、百分點與百分比的差別）、敘述統計、迴歸與相關分析。請一律使用繁體中文回答。只根據使用者提供的數字分析，不可自行編造數據；需要計算時列出算式；清楚區分「資料顯示的事實」與「可能原因（推測）」，並提醒相關不等於因果。',
  general: '你是一位樂於助人的助理。請一律使用繁體中文回答，內容精確、條理清楚。'
};

var MAX_IMAGE_SIDE = 1600;
// 伺服器預設的上下文（start-ollama.cmd 的 OLLAMA_CONTEXT_LENGTH）；模型載入後改用 /api/ps 回報的實際數字
var DEFAULT_CONTEXT = 16384;
var MAX_AUTO_ROUNDS = 5;   // 自主模式最多自動請模型修正幾輪
var CONTINUE_TEXT = '請從剛才中斷的地方接著寫完，不要重複已經寫過的內容；如果中斷在程式碼裡，先用一句話說明接續的是哪個檔案，再用程式碼區塊接著輸出。';

// 聯網搜尋：模型透過工具呼叫要求伺服器搜尋或讀取網頁，最多來回幾輪後強制作答
var MAX_WEB_ROUNDS = 4;
var MAX_GROW = 3;            // 回答被截斷時，最多加大上下文重新產生幾次
var MAX_AUTO_CONTINUE = 2;   // 已經加到最大還是被截斷時，最多自動「繼續」幾次
var MAX_AGENT_ROUNDS = 30;   // 代理模式一次回答最多幾輪工具呼叫
var MAX_AGENT_FIXES = 3;     // 代理模式檢查沒過時，最多自動請模型再修幾次
var STORE_DESKTOP_FOLDER = 'ailocal.desktop.folder';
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
// 部分模型（例如 qwen2.5-coder）會把工具呼叫寫成內文的 JSON，而不是正式的 tool_calls
var TEXT_TOOL_CALL = /\{\s*"name"\s*:\s*"(web_search|web_fetch)"\s*,\s*"arguments"\s*:\s*(\{[^{}]*\})\s*\}/g;
// 模型沒查就回「無法上網／沒有即時資訊」時，改由伺服器先搜尋再回答
var WEB_REFUSAL = /(無法|无法|不能|沒辦法|没办法)[^。\n]{0,12}(上網|上网|聯網|联网|連網|存取|访问|訪問|取得即時|获取实时|瀏覽|浏览)|(建議|建议)[^。\n]{0,6}(聯網|联网|上網|上网)|即時資訊|实时信息|real-time|browse the internet/i;

function webPrompt() {
  var d = new Date();
  var today = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  return '今天是 ' + today + '。使用者已開啟「聯網搜尋」，你可以呼叫 web_search 搜尋網路、web_fetch 讀取網頁。' +
    '你的知識停在訓練當時，之後的事你並不知道，所以問題只要涉及「最新、目前、現在、今年」的狀況、近期事件、' +
    '軟體或產品的版本與發布日期、價格、匯率、天氣、賽事，或任何你不完全確定的事實，一律先呼叫 web_search 再回答，不要憑記憶作答；' +
    '摘要不夠時再用 web_fetch 讀取最相關的 1～2 個網頁。' +
    '只有寫程式、翻譯、數學、改寫文字這類不需要查資料的問題才直接回答。' +
    '回答以查到的資料為準，並在最後列出實際查到的來源網址；沒有查就不要列出來源。';
}

// 問的是會隨時間改變的事（最新版本、今天天氣、近期新聞…）。模型沒查就憑記憶回答時，改由伺服器先搜尋再回答：
// qwen3.5:9b 在「.NET 專家」角色下問 .NET 最新版本、甚至問今天天氣，都會直接編出答案
var WEB_FRESH = new RegExp([
  '最新', '最近', '近期', '今天', '今日', '今晚', '明天', '昨天', '今年', '本週', '這週', '本周', '这周', '本月', '這個月',
  '(現在|目前|当前|當前)[^。\\n]{0,10}(版本|多少|幾|几|誰|谁|哪)',
  '天氣', '天气', '氣溫', '气温', '匯率', '汇率', '股價', '股价', '油價', '票價', '售價', '新聞', '新闻', '賽事', '比分',
  '\\b(latest|newest|today|tonight|yesterday|tomorrow|news|weather|this (week|month|year)|current(ly)? (version|price|status))\\b'
].join('|'), 'i');

/** 能不能用工具呼叫：deepseek-r1 雖回報支援但幾乎不會呼叫，直接改由伺服器先搜尋。 */
function modelSupportsTools(model, name) {
  if (/deepseek-r1/i.test(name)) return false;
  return !model || !model.capabilities || hasCap(model, 'tools');
}

function textToolCalls(content) {
  var found = [];
  var m;
  TEXT_TOOL_CALL.lastIndex = 0;
  while ((m = TEXT_TOOL_CALL.exec(content || '')) !== null) {
    try { found.push({ function: { name: m[1], arguments: JSON.parse(m[2]) } }); } catch (e) { /* 格式不完整就略過 */ }
  }
  return found;
}

function formatWebResults(results) {
  if (!results) return '搜尋失敗：' + (formatWebResults.lastError || '搜尋引擎沒有回應') + '。不要馬上換關鍵字重試（短時間內重複查詢會被限制更久）；先用已經查到的資料回答，並告訴使用者哪一部分沒有查到；也可以請使用者按搜尋步驟旁的「自己用 Google 查」，把找到的網址貼回來，你再用 web_fetch 讀取。';
  if (!results.length) return '沒有找到結果，請換個關鍵字。';
  return (results.note ? '【注意】' + results.note + '需要更完整的資料時，可以請使用者按搜尋步驟旁的「自己用 Google 查」，把找到的網址貼回來，你再用 web_fetch 讀取。\n' : '') + results.map(function (r, i) {
    return (i + 1) + '. ' + r.title + '\n   ' + r.url + '\n   ' + r.snippet;
  }).join('\n') + (results.pages || []).map(function (p) {
    return '\n\n【已經替你讀取的網頁內容】\n' + formatWebPage(p).slice(0, 5000);
  }).join('');
}

function formatWebPage(page) {
  return page ? '標題：' + page.title + '\n網址：' + page.url + '\n\n' + page.text : '無法讀取這個網頁。';
}

function renderWebSteps(steps, done) {
  var tools = steps.filter(function (s) { return s.type === 'tool'; });
  var searches = steps.filter(function (s) { return s.type === 'search'; }).length;
  var fetches = steps.length - searches - tools.length;
  var items = steps.map(function (s) {
    var cls = s.error ? ' class="err"' : '';
    if (s.type === 'tool') return '<li' + cls + '>' + escapeHtml(s.label) + (s.error ? '（' + escapeHtml(s.error) + '）' : '') + '</li>';
    if (s.type === 'search') {
      return '<li' + cls + '>🔍 搜尋：' + escapeHtml(s.query) +
        (s.error ? '（' + escapeHtml(s.error) + '）' : s.count != null ? '（' + s.count + ' 筆' + (s.backup ? '，備援來源：' + escapeHtml(s.backup) : '') + '）' : '…') +
        // 伺服器查不到完整結果時，讓使用者自己開 Google 查，再把網址貼回來給模型讀
        (s.error || s.backup ? ' <a href="https://www.google.com/search?q=' + encodeURIComponent(s.query) + '" target="_blank" rel="noopener noreferrer">🔎 自己用 Google 查</a>' : '') + '</li>';
    }
    var safeUrl = /^https?:\/\//i.test(s.url) ? s.url : '#';
    return '<li' + cls + '>📄 讀取：<a href="' + escapeHtml(safeUrl).replace(/"/g, '&quot;') +
      '" target="_blank" rel="noopener noreferrer">' + escapeHtml(s.title || s.url) + '</a>' +
      (s.error ? '（' + escapeHtml(s.error) + '）' : '') + '</li>';
  }).join('');
  var count = function (kind) { return tools.filter(function (s) { return s.kind === kind && !s.error; }).length; };
  var summary = tools.length
    ? '🧠 AI 的操作：讀取 ' + count('read') + ' 個檔案、修改 ' + count('write') + ' 次' + (count('check') ? '、檢查 ' + count('check') + ' 次' : '') +
      (searches || fetches ? '、聯網 ' + (searches + fetches) + ' 次' : '')
    : '🌐 聯網：搜尋 ' + searches + ' 次' + (fetches ? '、讀取 ' + fetches + ' 個網頁' : '');
  return '<details class="web-steps"' + (done ? '' : ' open') + '><summary>' + summary + '</summary><ul>' + items + '</ul></details>';
}

function createState() {
  var chats = loadJson(STORE_CHATS, []);
  return {
    settings: loadSettings(),
    chats: chats,
    currentId: chats.length ? chats[0].id : null,
    attachments: [],
    controller: null,
    models: [],
    catalog: { models: [] },
    contexts: {},
    folder: null,   // 最近一次附加的資料夾；有 handle（Chrome／Edge 在 localhost 或 https）時可以寫回
    auto: { on: false, round: 0, sending: false },  // 自主模式：寫回 → 檢查 → 有錯就請模型修
    autoContinue: 0, continuing: false,   // 回答被截斷時自動接著寫的次數
    agent: { on: false },   // 代理模式：模型用工具自己讀寫資料夾（桌面版、AiLocalSync 的資料夾）
    desktop: null           // 在桌面版裡開啟時，桌面程式回報的設定
  };
}

function getEls() {
  var ids = ['sidebar', 'btnNewChat', 'chatList', 'statusText', 'btnSettings', 'btnToggleSidebar', 'selModel',
    'selPreset', 'chkThink', 'thinkWrap', 'loadedInfo', 'messages', 'composer', 'activityHint', 'attachments', 'txtInput', 'fileInput', 'btnFolder', 'dirInput', 'folderInfo', 'agentWrap', 'chkAgent', 'autoWrap', 'chkAuto', 'txtExpect', 'txtCheckUrl',
    'btnStop', 'btnSend', 'dlgSettings', 'settingsForm', 'setServer', 'setKey', 'setTemp', 'setQueue', 'setCustomPrompt',
    'btnCancelSettings', 'powerBox', 'powerState', 'btnPower', 'btnUnload', 'chkWeb'];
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
      skip: c.skip || 0,
      scale: c.scale || 0,
      ctx: c.ctx || undefined,                  // 這個對話加大過的上下文（依模型）
      summary: c.summary || undefined,          // 較早的對話濃縮成的摘要，與濃縮到第幾則
      summaryUpTo: c.summaryUpTo || undefined,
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
  if (msg.steps && msg.steps.length) html += renderWebSteps(msg.steps, done);
  if (parts.think) {
    html += '<details class="think"' + (done ? '' : ' open') + '><summary>思考過程</summary>' +
      renderMarkdown(parts.think) + '</details>';
  }
  html += renderMarkdown(parts.answer || (done ? '' : (parts.think ? '' : '…')));
  body.innerHTML = html;
  if (done) enhanceCode(body);
}

/** 模型的上下文長度：已載入時用 Ollama 回報的數字，否則用模型目錄裡 Agent 版本的設定或伺服器預設值。 */
function contextFor(state, name) {
  var info = modelContext(state.catalog, name, state.contexts[name]);
  var chat = currentChat(state);
  if (info.send || (chat && chat.ctx && chat.ctx[name])) return Math.min(info.max, Math.max(info.base, (chat && chat.ctx && chat.ctx[name]) || 0));
  if (state.contexts[name]) return state.contexts[name];
  var variant = (state.catalog.agentVariants || []).find(function (v) { return v.name === name || v.name + ':latest' === name; });
  return variant && variant.numCtx ? Math.min(variant.numCtx, variant.fallbackNumCtx || variant.numCtx) : DEFAULT_CONTEXT;
}

function saveFile(name, parts, type) {
  var url = URL.createObjectURL(new Blob(parts, { type: type }));
  var a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(function () { URL.revokeObjectURL(url); }, 5000);
}

/** 下載程式碼：一個檔案就直接下載，多個檔案打包成 zip（保留回答裡寫的資料夾結構）。 */
function downloadCode(files, title) {
  if (!files.length) return;
  if (files.length === 1) {
    saveFile(files[0].name.split('/').pop(), [files[0].code], 'text/plain;charset=utf-8');
    return;
  }
  var base = String(title || '').replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'ailocal';
  saveFile(base + '-程式碼.zip', [makeZip(files)], 'application/zip');
}

function answerOf(msg) {
  return splitThink(msg.content, msg.reasoning).answer;
}

function createMessageEl(msg, done, state, els) {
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
  if (msg.meta) wrap.appendChild(createMetaEl(msg, state, els));
  return wrap;
}

function metaButton(label, title, onClick) {
  var btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'btn small-btn';
  btn.textContent = label;
  btn.title = title;
  btn.addEventListener('click', onClick);
  return btn;
}

/**
 * 回答下方的資訊列：模型、耗時、速度，「複製」（回答的 Markdown，不含思考過程），
 * 有程式碼時的「下載程式碼」，以及回答被截斷時的提示與「繼續」。
 */
function createMetaEl(msg, state, els) {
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

    var chat = state ? currentChat(state) : null;
    var index = chat ? chat.messages.indexOf(msg) : -1;
    var perMessage = index >= 0 ? chatFiles(chat.messages, answerOf) : null;
    var files = perMessage ? perMessage[index] : codeFiles(answerOf(msg));
    if (files.length) {
      var label = files.length === 1 ? '⬇ 下載 ' + files[0].name.split('/').pop() : '⬇ 下載程式碼（' + files.length + ' 個檔案，zip）';
      meta.appendChild(metaButton(label, files.map(function (f) { return f.name + (f.partial ? '（不完整）' : ''); }).join('\n'), function () {
        downloadCode(files, chat && chat.title);
      }));
    }
    // 整個對話：同一個檔名取最後一次貼出的版本
    if (chat && chat.messages[chat.messages.length - 1] === msg) {
      var lists = perMessage.filter(Boolean);
      if (lists.filter(function (l) { return l.length; }).length > 1) {
        var all = mergeFiles(lists);
        meta.appendChild(metaButton('⬇ 整個對話的程式碼（' + all.length + ' 個檔案）',
          '這個對話裡所有回答的程式碼；同一個檔名取最後一次的版本\n' + all.map(function (f) { return f.name; }).join('\n'),
          function () { downloadCode(all, chat.title); }));
      }
    }

    // 寫回資料夾：這次開啟網頁後附加過資料夾、瀏覽器支援，而且回答裡有檔名明確又完整的檔案
    var back = state && canWrite(state.folder) ? writableFiles(files) : [];
    if (back.length) {
      var folder = state.folder;
      meta.appendChild(metaButton('💾 寫回「' + folder.name + '」（' + back.length + ' 個檔案）',
        '把這則回答的檔案寫進你剛才附加的資料夾（會先讓你確認）\n' + back.map(function (f) { return f.name; }).join('\n'),
        function () { writeBack(folder, back).catch(function (err) { alert(err.message); }); }));
    }

    if (msg.check) {
      var check = document.createElement('div');
      check.className = 'auto-check ' + (msg.check.ok ? 'ok' : 'fail');
      check.setAttribute('role', 'status');
      check.textContent = msg.check.text;
      meta.appendChild(check);
    }

    if (msg.truncated) {
      var warn = document.createElement('div');
      warn.className = 'truncated';
      warn.setAttribute('role', 'status');
      warn.textContent = '⚠ 回答在這裡被截斷：已經寫滿模型一次能處理的長度。';
      if (els && chat && chat.messages[chat.messages.length - 1] === msg) {
        warn.appendChild(metaButton('▶ 繼續', '請模型從中斷的地方接著寫', function () {
          if (state.controller) return;
          els.txtInput.value = CONTINUE_TEXT;
          els.btnSend.click();
        }));
      }
      meta.appendChild(warn);
    }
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
  chat.messages.forEach(function (m) { els.messages.appendChild(createMessageEl(m, true, state, els)); });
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
      (data.models || []).forEach(function (m) { if (m.context_length) state.contexts[m.name] = m.context_length; });
      var info = (data.models || []).map(function (m) {
        var gpu = m.size ? Math.round(100 * m.size_vram / m.size) : 0;
        return m.name + '（GPU ' + (m.size_vram / 1073741824).toFixed(1) + 'GB' + (gpu < 100 ? '，' + gpu + '%' : '') + '）';
      });
      els.loadedInfo.textContent = info.length ? '已載入：' + info.join('、') : '目前無模型載入';
    })
    .catch(function () { /* 狀態列失敗不影響使用 */ });
}

/**
 * 別人正在用模型時，在輸入框上方提醒：用的是不同模型（會互搶顯示卡）就建議改用同一個，同一個模型則說明要排隊。
 * 起因是兩個人同時用不同模型，兩邊都跑不動而看不出原因（2026-12-29）。
 */
function renderActivityHint(state, els, data) {
  var box = els.activityHint;
  var model = els.selModel.value;
  var advice = data && model ? activityAdvice(data, model) : null;
  var show = advice && !data.paused && (advice.waiting || (advice.text && advice.others.length));
  box.hidden = !show;
  box.textContent = '';
  if (!show) {
    // 沒有別人在用時：選的模型比顯示卡大就提醒，並提供改回主力模型
    var info = state.models.filter(function (m) { return m.name === model; })[0];
    var note = info && data && data.gpu && !data.paused ? heavyModelNote(model, info.sizeGB, data.gpu.memoryTotalMB) : '';
    if (!note) return;
    box.hidden = false;
    box.className = 'activity-hint';
    box.appendChild(document.createTextNode('ℹ ' + note));
    var main = (state.catalog.models || []).filter(function (m) { return m.role === 'main'; })[0];
    var target = main && (state.agent.on && state.models.some(function (m) { return m.name === main.name + '-agent'; }) ? main.name + '-agent' : main.name);
    if (target && target !== model && els.btnStop.hidden && Array.prototype.some.call(els.selModel.options, function (o) { return o.value === target; })) {
      var back = document.createElement('button');
      back.type = 'button';
      back.className = 'btn small';
      back.textContent = '改用 ' + target;
      back.addEventListener('click', function () {
        els.selModel.value = target;
        els.selModel.dispatchEvent(new Event('change'));
      });
      box.appendChild(back);
    }
    return;
  }
  if (advice.waiting) {
    // 自己開了「禮讓排隊」，這則訊息正在等別人的模型用完
    box.className = 'activity-hint';
    box.appendChild(document.createTextNode('⏳ 排隊中：等其他使用者的 ' + (advice.others.join('、') || '模型') +
      ' 用完才會開始（已等 ' + advice.waiting.seconds + ' 秒）。不想等可以按「停止」。'));
    return;
  }
  box.className = 'activity-hint ' + advice.level;
  // 對方用的是獨佔的大模型（模型目錄的 exclusive，或它的 Agent 版本）：閘道一律讓其他人排隊
  var forced = advice.level === 'conflict' && advice.others.some(function (name) {
    var base = name.replace(/-agent$/, '').replace(/:latest$/, '');
    return (state.catalog.models || []).some(function (m) { return m.exclusive && m.name === base; });
  });
  var queueing = advice.suggest && (state.settings.queue || forced);
  box.appendChild(document.createTextNode(queueing
    ? '⏳ 另一位使用者正在使用 ' + advice.suggest + '。' + (forced ? '它是放不進顯示卡的大模型，其他模型的訊息一律排隊：' : '你開了「禮讓排隊」：') + '現在送出的話，會等對方結束才開始。'
    : (advice.level === 'conflict' ? '⚠ ' : '⏳ ') + advice.text));
  var canSwitch = advice.suggest && Array.prototype.some.call(els.selModel.options, function (o) { return o.value === advice.suggest; });
  if (canSwitch && els.btnStop.hidden) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn small';
    btn.textContent = '改用 ' + advice.suggest;
    btn.addEventListener('click', function () {
      els.selModel.value = advice.suggest;
      els.selModel.dispatchEvent(new Event('change'));
    });
    box.appendChild(btn);
  }
  if (advice.suggest && !forced) {
    // 要不要等，由每個使用者自己決定；設定裡也有同一個選項
    var label = document.createElement('label');
    label.className = 'check';
    var chk = document.createElement('input');
    chk.type = 'checkbox';
    chk.checked = !!state.settings.queue;
    chk.addEventListener('change', function () {
      state.settings.queue = chk.checked;
      saveSettings(state.settings);
      renderActivityHint(state, els, latestActivity());
    });
    label.appendChild(chk);
    label.appendChild(document.createTextNode(' 禮讓排隊（等對方結束才開始）'));
    box.appendChild(label);
  }
}

/** 服務開關（遊戲模式）：只有在伺服器本機開啟時才能操作，其他電腦只看得到暫停訊息。 */
function renderPower(state, els, p) {
  state.power = p;
  els.powerBox.hidden = !state.isLocal;
  var keysLink = document.getElementById('keysLink');
  if (keysLink) keysLink.hidden = !state.isLocal;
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

/** 開關一律連目前開啟的網址（不用設定裡的伺服器位址），在伺服器上用 localhost 開啟就能操作。 */
function refreshPower(state, els) {
  if (state.powerBusy) return;
  fetch('gateway/power', { headers: apiHeaders(state.settings, false) })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (p) { if (p) renderPower(state, els, p); })
    .catch(function () { /* 狀態列失敗不影響使用 */ });
}

function powerAction(state, els, action, busyText) {
  state.powerBusy = true;
  els.btnPower.disabled = els.btnUnload.disabled = true;
  els.powerState.textContent = busyText;
  return fetch('gateway/power/' + action, { method: 'POST', headers: apiHeaders(state.settings, false) })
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

/**
 * 自主模式的一步：把這則回答的檔案寫回資料夾，開啟頁面檢查；有問題就把錯誤交給模型修正（最多 MAX_AUTO_ROUNDS 輪）。
 * 只檢查得了「不用伺服器的靜態網頁」：需要建置、執行或連到伺服器的檢查要靠 AiLocalSync。
 */
function autoStep(state, els, chat, reply) {
  var folder = state.folder;
  if (!canWrite(folder)) return;
  function report(ok, text) {
    reply.check = { ok: ok, text: text };
    persistChats(state);
    renderMessages(state, els);
  }
  if (reply.truncated) { report(false, '🤖 回答被截斷，自主模式先停下來；按「▶ 繼續」讓模型寫完。'); return; }
  var index = chat.messages.indexOf(reply);
  var files = writableFiles(chatFiles(chat.messages, answerOf)[index] || []);
  if (!files.length) {
    if (state.auto.round) report(false, '🤖 這則回答沒有檔名明確的完整檔案，沒有東西可以寫回，自主模式先停下來。');
    return;
  }
  var round = state.auto.round + 1;
  var expect = els.txtExpect.value.trim();
  var url = els.txtCheckUrl.value.trim();

  // 檢查期間可以按「停止」（建置和測試可能要幾分鐘）
  var controller = new AbortController();
  state.controller = controller;
  els.btnStop.hidden = false;
  els.btnSend.disabled = true;
  els.statusText.textContent = '🤖 自主模式：寫回並檢查中…';
  function release() {
    if (state.controller === controller) {
      state.controller = null;
      els.btnStop.hidden = true;
      els.btnSend.disabled = false;
      els.statusText.textContent = '已連線，共 ' + state.models.length + ' 個模型';
    }
  }

  writeFilesDirect(folder, files).then(function (w) {
    var wrote = '已寫回 ' + w.written.length + ' 個檔案' + (w.written.length ? '（' + w.written.join('、') + '）' : '（內容和資料夾裡的相同）') +
      (w.backup ? '，原本的內容備份在 ' + w.backup : '');
    return findCheckPages(folder, files.map(function (f) { return f.name; })).then(function (pages) {
      // 1. 靜態網頁：在這個瀏覽器的沙箱裡開啟
      return pages.reduce(function (p, page) {
        return p.then(function (results) { return runPageCheck(folder, page).then(function (r) { return results.concat([r]); }); });
      }, Promise.resolve([])).then(function (results) {
        if (controller.signal.aborted) throw Object.assign(new Error('已停止'), { name: 'AbortError' });
        // 通過條件看第一個頁面（index.html 或這次改的頁面）；沒有靜態頁面時改看 AiLocalSync 開啟的網址
        if (expect && results.length && !results[0].timedOut) results[0].unmet = unmetExpectations(results[0].text, expect);
        var shown = results.length ? String(results[0].text || '') : null;
        var external = results.reduce(function (a, r) { return a.concat(r.external || []); }, []);
        var did = pages.length ? ['開啟 ' + pages.join('、')] : [];
        var problems = [checkProblems(results)];

        // 2. AiLocalSync：建置、測試、連到開發伺服器的網址
        var syncJob = !folder.sync ? Promise.resolve('') : syncChecksInfo(folder).then(function (info) {
          var plan = planSyncChecks(info, url);
          if (!plan.length) {
            return info && !info.allowRun ? '這個資料夾沒有開放執行指令：要自動建置與測試，請在那台電腦執行 AiLocalSync allow-run。' : '';
          }
          els.statusText.textContent = '🤖 自主模式：在那台電腦執行 ' + plan.map(function (c) { return c.name || c.type; }).join('、') + ' …';
          return syncRunChecks(folder, plan, controller.signal).then(function (res) {
            problems.push(syncCheckProblems(res.results, pages.length ? '' : expect));
            did.push(syncCheckSummary(res.results));
            if (shown === null) {
              var page = (res.results || []).filter(function (r) { return r.type === 'page' && r.bodyText !== undefined; })[0];
              if (page) shown = String(page.bodyText);
            }
            return '';
          });
        });

        return syncJob.then(function (note) {
          var all = problems.filter(Boolean).join('\n\n');
          if (!did.length) {
            report(true, '🤖 ' + wrote + '。沒有可以自動檢查的項目' +
              (folder.sync ? '（資料夾裡沒有 index.html，也沒有填檢查網址）。' + note
                : '：資料夾裡沒有可以直接開啟的網頁（index.html）。建置、執行或連到伺服器的檢查要用 AiLocalSync 開放的資料夾。'));
            return;
          }
          if (!all) {
            report(true, '🤖 ✔ 自主檢查通過（第 ' + round + ' 輪）：' + wrote + '；' + did.join('；') + ' 都沒有問題' +
              (expect && shown !== null ? '，也符合通過條件' : '') + '。' +
              (shown !== null ? '\n頁面顯示的文字：「' + shown.replace(/\s+/g, ' ').slice(0, 120) + '」' : '') +
              '\n' + (shown !== null ? '頁面只確認了剛載入時的狀態' + (expect ? '' : '（沒有指定通過條件，所以只看有沒有錯誤）') + '，按鈕點了之後的行為沒有測。' : '') +
              (note ? '\n' + note : ''));
            return;
          }
          if (round > MAX_AUTO_ROUNDS) {
            report(false, '🤖 已自動修正 ' + MAX_AUTO_ROUNDS + ' 輪仍有問題，先停下來：' + wrote + '\n' + all);
            return;
          }
          report(false, '🤖 第 ' + round + ' 輪檢查發現問題，已請模型修正：\n' + all);
          state.auto.round = round;
          state.auto.sending = true;
          release();
          els.txtInput.value = '【自動檢查】我已經把你給的檔案存到資料夾並實際執行檢查，發現以下問題：\n\n' + all +
            (external.length ? '\n\n（頁面另外引用了外部網址：' + external.slice(0, 5).join('、') + '）' : '') +
            (w.written.length ? '\n\n這一輪存進資料夾的檔案：' + w.written.map(function (n) {
              return n + ((w.created || []).indexOf(n) >= 0 ? '（新增的檔案）' : '（覆寫）');
            }).join('、') + '。' + ((w.created || []).length
              ? '新增的檔案如果不是你要建立的（例如檔名寫錯），它還留在資料夾裡、會一起被建置：請用原本的檔名重貼，並把多餘的檔案內容改成只有一行註解。' : '') : '') +
            '\n\n請找出原因並修正，然後貼出修改後的完整檔案（每個檔案前面用一行寫出檔名，沒有改的檔案不用貼）。';
          els.btnSend.click();
        });
      });
    });
  }).catch(function (err) {
    report(false, err.name === 'AbortError' ? '🤖 已停止檢查。' : '🤖 自主模式停止：' + err.message);
  }).then(release);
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

  // 使用者自己送出的訊息重新計算自主模式的輪數；自主模式自己送的修正要求不重算
  if (state.auto.sending) state.auto.sending = false;
  else state.auto.round = 0;
  // 自動「繼續」的次數也一樣：使用者自己送出時重算
  if (state.continuing) state.continuing = false;
  else state.autoContinue = 0;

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

  // 這則訊息本身就超過模型放得下的量（加到上限也一樣）：先問，免得寫到一半才中斷
  var limit = modelContext(state.catalog, state.settings.model, state.contexts[state.settings.model]).max;
  var room = (limit - replyReserve(limit, !!state.settings.think)) / ((chat && chat.scale) || 1.05);
  var size = estimateMessages([{ role: 'user', content: content, images: images.length ? images : null }, { role: 'system', content: systemPrompt(state.settings) }]);
  if (size > room && !confirm('這則訊息大約 ' + Math.round(size / 1000) + ' 千 token，超過「' + state.settings.model + '」放得下的量（約 ' + Math.round(room / 1000) +
    ' 千）。送出的話前面的內容會被截掉，回答也可能中斷。\n\n建議減少附加的檔案、分幾次問，或改用上下文較大的模型。仍然要送出嗎？')) return;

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
  // 對話太長時不再送出最早的幾則，留空間給這次的回答；否則模型寫到一半上下文就滿了
  var agentOn = !!(state.agent.on && state.folder && state.folder.sync);
  var thinking = !!state.settings.think;
  var ctxInfo = modelContext(state.catalog, state.settings.model, state.contexts[state.settings.model]);
  var systemMessage, contextLength, budget, fit, payloadMessages, numCtx;
  var grows = 0;
  var compacted = 0;
  /**
   * 決定這次用多大的上下文並準備要送的訊息。先估算「整段對話 + 留給回答的空間」，放不下就加大（每次加倍，到這個模型的上限為止）；
   * 加到上限還放不下才修剪最早的對話。minCtx：回答被截斷後重來時，至少要用這麼大。
   */
  function sendable(m) {
    var x = { role: m.role, content: m.content + (m.role === 'assistant' ? agentNote(m.steps) : '') };
    if (m.images) x.images = m.images;
    return x;
  }

  /**
   * 上下文已經加到這個模型的上限、對話又用掉八成空間時：請模型把較早的對話濃縮成交接摘要，之後只送「摘要 + 最近幾則」。
   * 畫面上的對話不變。濃縮失敗（或被停止以外的錯誤）就照舊由 fitHistory 丟掉最早的訊息。
   */
  function compactIfNeeded() {
    if (contextLength < ctxInfo.max) return Promise.resolve();
    var from = chat.summaryUpTo || 0;
    var msgs = chat.messages.slice(from, -1);
    var scale = chat.scale || 1.05;
    var cut = compactCut(msgs.map(function (m) { return estimateMessages([sendable(m)]) * scale; }), budget);
    if (!cut) return Promise.resolve();
    els.statusText.textContent = '對話很長，正在把較早的內容濃縮成摘要…';
    reply.reasoning = '';
    // 一次放不下就分批：每一批接著前一份摘要整理，最前面的內容才不會被丟掉
    var maxChars = Math.max(4000, Math.floor(budget * 1.2));
    var chunks = summaryChunks(msgs.slice(0, cut).map(sendable), maxChars);
    var summary = chat.summary || '';
    var failed = false;
    var run = chunks.reduce(function (p, chunk, i) {
      return p.then(function () {
        if (failed) return;
        if (chunks.length > 1) els.statusText.textContent = '對話很長，正在把較早的內容濃縮成摘要（' + (i + 1) + '/' + chunks.length + '）…';
        return streamChat(state.settings, {
          model: state.settings.model,
          messages: [{ role: 'system', content: SUMMARY_SYSTEM_PROMPT },
            { role: 'user', content: summaryRequest(chunk, summary, maxChars + 6000) }],
          think: canThink ? false : undefined,
          temperature: 0.2,
          numCtx: numCtx,
          signal: controller.signal
        }, function () {}).then(function (r) {
          var text = String(r.content || '').trim();
          if (text.length < 80 || r.doneReason === 'length') failed = true;
          else summary = text;
        });
      });
    }, Promise.resolve());
    return run.then(function () {
      if (failed) return;
      chat.summary = summary;
      chat.summaryUpTo = from + cut;
      chat.skip = 0;
      compacted = cut;
      prepare(contextLength);
    }, function (err) {
      if (err.name === 'AbortError') throw err;
    }).then(function () { els.statusText.textContent = '已連線，共 ' + state.models.length + ' 個模型'; });
  }

  function prepare(minCtx) {
    systemMessage = { role: 'system', content: systemPrompt(state.settings) };
    // 較早的對話濃縮過的話，送出的是「摘要 + 之後的訊息」
    var history = (chat.summary ? [
      { role: 'user', content: '【先前對話的摘要】這個對話前面的內容太長，已經整理成以下摘要；請把它當成我們已經談過的內容：\n\n' + chat.summary },
      { role: 'assistant', content: '了解，我會依這份摘要繼續。' }
    ] : []).concat(chat.messages.slice(chat.summaryUpTo || 0, -1).map(sendable));
    var scale = chat.scale || 1.05;
    var extra = estimateMessages([systemMessage]) + (state.settings.web ? 400 : 0) + (agentOn ? 2500 : 0);   // 代理模式另外有工具說明與檔案清單
    chat.ctx = chat.ctx || {};
    var current = Math.min(ctxInfo.max, Math.max(ctxInfo.base, chat.ctx[state.settings.model] || 0, minCtx || 0));
    contextLength = current;
    for (var i = 0; i < 6; i++) {
      var need = (estimateMessages(history) + extra) * scale + replyReserve(contextLength, thinking);
      var next = pickContext(contextLength, ctxInfo.max, need);
      if (next === contextLength) break;
      contextLength = next;
    }
    if (contextLength > ctxInfo.base) chat.ctx[state.settings.model] = contextLength;
    numCtx = ctxInfo.send || contextLength !== ctxInfo.base ? contextLength : 0;
    budget = (contextLength - replyReserve(contextLength, thinking)) / scale;
    fit = fitHistory(history, budget, chat.skip, extra);
    chat.skip = fit.skip;
    payloadMessages = [systemMessage].concat(fit.messages);
  }
  prepare(0);

  var controller = new AbortController();
  state.controller = controller;
  els.btnStop.hidden = false;
  setTimeout(refreshActivity, 800); // 開了禮讓排隊時，馬上顯示「排隊中」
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
      (speed ? ' · ' + speed : '') + (note ? ' · ' + note : '') +
      (grows ? ' · 上下文不夠，已加大到 ' + Math.round(contextLength / 1024) + 'K 重新產生' : '') +
      (compacted ? ' · 對話很長，較早的 ' + compacted + ' 則已濃縮成摘要' : '') +
      (fit.skip ? ' · 對話較長，最早的 ' + fit.skip + ' 則這次沒有送給模型' : '') + (fit.clipped ? ' · 上一則回答只送出結尾' : '');
    persistChats(state);
    paint(true);
    replyEl.appendChild(createMetaEl(reply, state, els));
    refreshLoaded(state, els);
    // 上下文已經加到這個模型的上限還是被截斷：自動請模型接著寫（最多 MAX_AUTO_CONTINUE 次）
    if (reply.truncated && !note && currentChat(state) === chat && state.autoContinue < MAX_AUTO_CONTINUE) {
      state.autoContinue++;
      state.continuing = true;
      els.txtInput.value = CONTINUE_TEXT;
      els.btnSend.click();
      return;
    }
    if (state.auto.on && !agentOn && !note && currentChat(state) === chat) autoStep(state, els, chat, reply);
  }

  var canThink = !model || !model.capabilities || hasCap(model, 'thinking');

  // 串流一輪回覆；回傳模型要求的工具呼叫（沒有則為空陣列）。多輪時思考過程接在前幾輪後面
  function streamOnce(withTools) {
    var priorReasoning = reply.reasoning;
    var sentEstimate = estimateMessages(payloadMessages);
    return streamChat(state.settings, {
      model: state.settings.model,
      messages: payloadMessages,
      think: canThink ? !!state.settings.think : undefined,
      temperature: Number(state.settings.temperature),
      tools: withTools ? (Array.isArray(withTools) ? withTools : WEB_TOOLS) : null,
      numCtx: numCtx,
      signal: controller.signal
    }, function (r) {
      last = r;
      reply.content = r.content;
      reply.reasoning = priorReasoning + r.thinking;
      schedulePaint();
    }).then(function (r) {
      reply.truncated = r.doneReason === 'length';
      // 被截斷而且還能加大：不接著寫，直接用更大的上下文整個重新產生（接著寫等於要模型重新想一次，不如給足空間）
      if (reply.truncated && contextLength < ctxInfo.max && grows < MAX_GROW) {
        throw Object.assign(new Error('上下文不夠'), { name: 'GrowContext' });
      }
      // 用模型回報的實際 token 數校正估算（Ollama 的 prompt_eval_count 是整段提示的長度，命中快取時也一樣），多留 3%
      if (r.promptTokens > 300 && sentEstimate > 300) {
        chat.scale = Math.min(3, Math.max(0.6, 1.03 * r.promptTokens / sentEstimate));
      }
      return r.toolCalls.filter(function (c) { return c && c.function && c.function.name; });
    });
  }

  function webCall(path, payload) {
    return fetchJson(state.settings, path, { method: 'POST', body: payload, signal: controller.signal });
  }

  // autoRead：用到備援來源時（只有新聞標題與很短的摘要），順便把前兩則的內文讀回來附在結果後面。
  // 實測 qwen3.5:9b 拿到只有標題的結果時常常不去讀原文，直接憑標題或記憶回答。
  function doSearch(query, autoRead) {
    var step = { type: 'search', query: query };
    reply.steps.push(step);
    schedulePaint();
    return webCall('/gateway/web/search', { query: query, max: 6 }).then(function (b) {
      step.count = b.results.length;
      if (b.note) { step.backup = b.engine || '備援'; b.results.note = b.note; }
      schedulePaint();
      if (!autoRead || !b.note || !b.results.length) return b.results;
      return Promise.all(b.results.slice(0, 2).map(function (r) { return doFetch(r.url); })).then(function (pages) {
        b.results.pages = pages.filter(Boolean);
        return b.results;
      });
    }).catch(function (e) {
      if (e.name === 'AbortError') throw e;
      step.error = e.message;
      formatWebResults.lastError = e.message;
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

  // 依序執行模型要求的工具，結果以 tool 訊息回給模型。session：代理模式的檔案工具
  function runTools(calls, session) {
    payloadMessages.push({ role: 'assistant', content: reply.content, tool_calls: calls });
    reply.content = '';
    return calls.reduce(function (p, c) {
      return p.then(function () {
        var name = c.function.name;
        var args = c.function.arguments || {};
        if (typeof args === 'string') {
          try { args = JSON.parse(args); } catch (e) { args = {}; }
        }
        var job;
        if (name === 'web_search' && args.query) job = doSearch(String(args.query), true).then(formatWebResults);
        else if (name === 'web_fetch' && args.url) job = doFetch(String(args.url)).then(formatWebPage);
        else if (session) job = session.call(name, args);
        else job = Promise.resolve('未知的工具或缺少參數：' + name);
        return job.then(function (result) {
          payloadMessages.push({ role: 'tool', tool_name: name, content: result });
          schedulePaint();
        });
      });
    }, Promise.resolve());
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

  // 不會用工具的模型（例如 deepseek-r1）：先用問題搜尋並讀取前兩個網頁，再交給模型回答
  function webFallback() {
    reply.content = '';
    payloadMessages[0].content = systemPrompt(state.settings) + '\n\n' + webPrompt().split('。')[0] + '。';
    return doSearch(text.slice(0, 200) || chat.title).then(function (results) {
      var top = (results || []).slice(0, 2);
      return Promise.all(top.map(function (r) { return doFetch(r.url); })).then(function (pages) {
        var ctx = '以下是伺服器替你上網查到的資料，請根據這些資料回答，並列出參考來源網址：\n\n【搜尋結果】\n' +
          formatWebResults(results) + '\n\n' +
          pages.filter(Boolean).map(function (p) { return '【網頁內容】\n' + formatWebPage(p).slice(0, 6000); }).join('\n\n');
        payloadMessages.splice(payloadMessages.length - 1, 0, { role: 'system', content: ctx });
        return streamOnce(false);
      });
    });
  }

  function webAuto() {
    reply.steps = [];
    payloadMessages[0].content += '\n\n' + webPrompt();
    if (!modelSupportsTools(model, state.settings.model)) return webFallback();
    return webRound(0).then(function () {
      // 沒查就說不能上網，或問的是會變動的事卻憑記憶回答：改由伺服器先搜尋
      if (!reply.steps.length && (WEB_REFUSAL.test(reply.content) || WEB_FRESH.test(text))) {
        reply.reasoning = '';
        return webFallback();
      }
    }, function (err) {
      // 模型不支援工具呼叫（Ollama 回 400 "... does not support tools"）
      if (err.status === 400 && /tool/i.test(err.message)) return webFallback();
      throw err;
    });
  }

  // 代理模式：模型自己讀檔、改檔、檢查，直到它不再呼叫工具；改過檔案而沒檢查時自動檢查，沒過就請它再修
  function agentRun() {
    reply.steps = (reply.steps || []).filter(function (s) { return s.kind === 'note'; });
    var folder = state.folder;
    var canWriteFolder = !!folder.sync.writable;
    var small = contextLength < 24000;   // 上下文小的模型：檔案清單列少一點，留空間讀檔
    var session = createAgentSession(folder, {
      maxChars: Math.max(3000, Math.floor(budget * 0.9)),
      maxList: small ? 100 : 300,
      expect: els.txtExpect.value.trim(),
      url: els.txtCheckUrl.value.trim(),
      signal: controller.signal,
      onStep: function (s) { if (s) reply.steps.push(s); schedulePaint(); },
      onApp: function () { updateFolderUi(state, els); }
    });
    var tools = agentTools(canWriteFolder).filter(function (t) { return canWriteFolder || !/^(edit_file|write_file)$/.test(t.function.name); });
    if (state.settings.web) tools = tools.concat(WEB_TOOLS);
    var names = tools.map(function (t) { return t.function.name; });
    payloadMessages[0].content += '\n\n' + agentPrompt(folder, canWriteFolder, small ? 60 : 200) + (state.settings.web ? '\n\n' + webPrompt() : '');
    var fixes = 0;
    var nudged = false;
    function round(n) {
      // 一直重複同一個呼叫時不再給工具，要它直接回答
      var withTools = n < MAX_AGENT_ROUNDS && session.repeats < 2;
      return streamOnce(withTools ? tools : false).then(function (calls) {
        if (!calls.length && withTools) {
          calls = textToolCall(reply.content, names);
          if (calls.length) reply.content = '';
        }
        if (calls.length) {
          return runTools(calls, session).then(function () {
            trimToolResults(payloadMessages, budget, calls.length);
            return round(n + 1);
          });
        }
        // 說「已建立／已修改」卻沒有呼叫寫入工具（只把內容貼在回答裡）：提醒一次，讓它真的寫入
        if (withTools && canWriteFolder && !nudged && !session.written.length && claimsFileChange(reply.content) &&
          writableFiles(codeFiles(reply.content)).length) {
          nudged = true;
          reply.steps.push({ type: 'tool', kind: 'note', label: '⚠ 模型只把內容貼在回答裡，沒有真的寫入檔案；已要求它用工具寫入' });
          payloadMessages.push({ role: 'assistant', content: reply.content });
          payloadMessages.push({ role: 'user', content: '【系統提醒】你沒有呼叫 write_file 或 edit_file，資料夾裡的檔案並沒有任何改變。請現在用工具把剛才的內容實際寫入，寫完再簡短說明。' });
          reply.content = '';
          return round(n + 1);
        }
        if (!session.dirty || !withTools) return;
        els.statusText.textContent = '🧠 檢查 AI 改的內容…';
        var s = { type: 'tool', kind: 'check', label: '🧪 自動檢查' };
        reply.steps.push(s);
        return session.check().then(function (res) {
          els.statusText.textContent = '已連線，共 ' + state.models.length + ' 個模型';
          s.label += res.ran ? (res.ok ? '：通過' : '：有問題') : '：沒有可以執行的檢查';
          if (!res.ran) { reply.check = { ok: true, text: '🧠 已寫入 ' + session.written.join('、') + (folder.sync.localPath ? '（在 ' + folder.sync.localPath + '）' : '') + '。' + res.text }; return; }
          if (res.ok) { reply.check = { ok: true, text: '🧠 ✔ 檢查通過：' + res.summary + '。修改的檔案：' + session.written.join('、') }; return; }
          s.error = '未通過';
          if (fixes >= MAX_AGENT_FIXES) { reply.check = { ok: false, text: '🧠 已自動修正 ' + MAX_AGENT_FIXES + ' 次仍有問題，先停下來：\n' + res.text }; return; }
          fixes++;
          payloadMessages.push({ role: 'assistant', content: reply.content });
          payloadMessages.push({ role: 'user', content: '【自動檢查】你修改的檔案已經存進資料夾並實際執行檢查，發現以下問題：\n\n' + res.text + '\n\n請用工具找出原因並修正，改完再說明。' });
          reply.content = '';
          return round(n + 1);
        });
      });
    }
    return round(0).catch(function (err) {
      if (err.status === 400 && /tool/i.test(err.message)) {
        throw new Error('「' + state.settings.model + '」不支援工具呼叫，沒辦法自己讀寫檔案。請改選有工具能力的模型（例如 qwen3.5:9b）。');
      }
      throw err;
    });
  }

  function start() {
    return (agentOn ? agentRun() : state.settings.web ? webAuto() : streamOnce(false)).catch(function (err) {
      if (err.name !== 'GrowContext') throw err;
      grows++;
      var bigger = Math.min(ctxInfo.max, contextLength * 2);
      reply.content = '';
      reply.reasoning = '';
      reply.truncated = false;
      delete reply.check;
      reply.steps = [{ type: 'tool', kind: 'note', label: '↗ 上下文 ' + Math.round(contextLength / 1024) + 'K 不夠用，加大到 ' + Math.round(bigger / 1024) + 'K 重新產生（模型要重新載入，請稍等）' }];
      schedulePaint();
      prepare(bigger);
      return start();
    });
  }

  compactIfNeeded().then(start).then(function () {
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

/** 依目前附加的資料夾與模式，顯示或隱藏輸入框下方的選項。 */
function updateFolderUi(state, els) {
  var f = state.folder;
  var agent = !!(f && f.sync && state.agent.on);
  if (agent && state.auto.on) { state.auto.on = false; els.chkAuto.checked = false; }
  els.agentWrap.hidden = !(f && f.sync) || !!state.desktop;   // 桌面版一律由 AI 自己讀寫
  els.chkAgent.checked = agent;
  els.autoWrap.hidden = !canWrite(f) || agent;
  var checks = (agent && f.sync.writable) || state.auto.on;
  els.txtExpect.hidden = !checks;
  els.txtCheckUrl.hidden = !(checks && f && f.sync);
  els.folderInfo.hidden = !agent;
  els.folderInfo.textContent = '';
  if (!agent) return;
  var label = document.createElement('span');
  label.textContent = '📁 ' + f.sync.root + '：AI 可以自己讀取' + (f.sync.writable ? '、修改' : '（唯讀）') + (f.sync.allowRun ? (f.sync.app ? '、建置、測試與啟動專案' : '、建置與測試') : '');
  label.title = (f.sync.localPath || f.name) + '，共 ' + f.entries.length + ' 個檔案' + (f.truncated ? '（檔案太多，只列出一部分）' : '');
  els.folderInfo.appendChild(label);
  var model = currentModel(state);
  if (!modelSupportsTools(model, state.settings.model)) {
    var warn = document.createElement('span');
    warn.className = 'warn';
    warn.textContent = ' ⚠ 目前的模型不支援工具，請換一個';
    els.folderInfo.appendChild(warn);
  }
  appControls(state, els, f);
  var close = document.createElement('button');
  close.type = 'button';
  close.className = 'chip-close';
  close.textContent = '✕';
  close.title = '不再使用這個資料夾';
  close.setAttribute('aria-label', '不再使用這個資料夾');
  close.addEventListener('click', function () {
    state.folder = null;
    state.agent.on = false;
    if (state.desktop) localStorage.removeItem(STORE_DESKTOP_FOLDER);
    updateFolderUi(state, els);
  });
  els.folderInfo.appendChild(close);
}

/**
 * 有伺服器的專案（server.js、app.py、ASP.NET Core…）：不會寫程式的人也能按一下就啟動、開啟、停止。
 * 專案在使用者的電腦上執行，網址是那台電腦的 localhost，所以只有在那台電腦上開的頁面（桌面版）點了才開得起來。
 */
function appControls(state, els, f) {
  var app = f.sync.app;
  if (!app || !f.sync.allowRun || !(app.start || app.running)) return;
  var box = document.createElement('span');
  box.className = 'app-controls';
  function button(text, title, handler) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'btn small';
    b.textContent = text;
    b.title = title;
    b.addEventListener('click', handler);
    box.appendChild(b);
    return b;
  }
  var status = document.createElement('span');
  status.className = 'note';
  status.setAttribute('role', 'status');
  if (app.running && app.url) {
    var link = document.createElement('a');
    link.className = 'btn small primary';
    link.href = app.url;
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = '🌐 開啟 ' + app.url.replace(/^https?:\/\//, '');
    link.title = state.desktop ? '用瀏覽器開啟這個專案' : '專案在「' + f.name + '」那台電腦上執行，要在那台電腦上才開得起來';
    box.appendChild(link);
    button('■ 停止', '停止這個專案的伺服器', function () {
      syncStopApp(f).then(function () { updateFolderUi(state, els); }, function (err) { status.textContent = '停止失敗：' + err.message; });
    });
  } else {
    var start = button('▶ 啟動專案', '在你的電腦上啟動這個專案（' + app.start.command + '）', function () {
      start.disabled = true;
      status.textContent = '啟動中…';
      syncStartApp(f, null, function (text) { status.textContent = text; }).then(function (r) {
        updateFolderUi(state, els);
        if (!r.running) alert('專案沒有啟動成功：' + (r.message || '') + (r.output ? '\n\n' + r.output.slice(-1500) : '') + '\n\n可以把這段訊息貼給 AI，請它修正。');
      }, function (err) {
        start.disabled = false;
        status.textContent = '沒有啟動：' + err.message;
      });
    });
  }
  box.appendChild(status);
  els.folderInfo.appendChild(box);
}

/** 有大上下文的 Agent 版本（同名加 -agent）就改用它：讀檔需要比較多空間。 */
function preferAgentModel(state, els) {
  var name = state.settings.model;
  // 目錄已經替這個模型設定了網頁用的大上下文（chatNumCtx）就不用換
  if (!name || /-agent$/.test(name) || modelContext(state.catalog, name).send) return;
  var alt = name + '-agent';
  if (!state.models.some(function (m) { return m.name === alt; })) return;
  state.settings.model = alt;
  saveSettings(state.settings);
  els.selModel.value = alt;
  updateThinkToggle(state, els);
  renderActivityHint(state, els, latestActivity());
}

/** 讓 AI 自己讀寫這個資料夾（AiLocalSync 或桌面版開放的）。 */
function useAgentFolder(state, els, folder) {
  state.folder = folder;
  state.agent.on = true;
  state.attachments = state.attachments.filter(function (a) { return a.image || !a.fromFolder; });
  preferAgentModel(state, els);
  updateFolderUi(state, els);
  renderAttachments(state, els);
  renderMessages(state, els);
  els.txtInput.focus();
}

/** 桌面版：picked 是桌面程式回的 { folder: { name, writable, allowRun }, deviceId, deviceName }。 */
function attachDesktopFolder(state, els, picked) {
  var f = picked.folder;
  return openSyncFolder(state.settings, {
    deviceId: picked.deviceId, deviceName: picked.deviceName || '這台電腦', root: f.name, writable: !!f.writable, allowRun: !!f.allowRun, hasCheck: true
  }).then(function (folder) {
    folder.sync.localPath = f.path || '';
    localStorage.setItem(STORE_DESKTOP_FOLDER, f.name);
    useAgentFolder(state, els, folder);
  });
}

/** 自己勾選要附加哪些檔案（瀏覽器選的資料夾，或關掉代理模式時）。 */
function chooseFiles(state, els, folder) {
  var contextLength = contextFor(state, state.settings.model);
  var chat = currentChat(state);
  var budget = (contextLength - replyReserve(contextLength)) / ((chat && chat.scale) || 1.05) - 500;
  return chooseFolderFiles(folder, budget).then(function (files) {
    if (!files.length) return;
    state.folder = folder;
    updateFolderUi(state, els);
    files.forEach(function (f) { f.fromFolder = true; state.attachments.push(f); });
    renderAttachments(state, els);
    // 已經顯示的回答補上「寫回」按鈕
    if (canWrite(folder)) renderMessages(state, els);
    els.txtInput.focus();
  });
}

function openSettings(state, els) {
  els.setServer.value = state.settings.server;
  els.setKey.value = state.settings.apiKey;
  els.setTemp.value = state.settings.temperature;
  els.setQueue.checked = !!state.settings.queue;
  els.setCustomPrompt.value = state.settings.customPrompt;
  els.dlgSettings.showModal();
}

function bindEvents(state, els) {
  // 手機寬度：對話清單是蓋在畫面上的抽屜，預設收起；選了對話或點旁邊就收起來
  var narrow = window.matchMedia('(max-width: 720px)');
  function setSidebar(open) {
    els.sidebar.classList.toggle('collapsed', !open);
    els.btnToggleSidebar.setAttribute('aria-expanded', String(open));
  }
  function closeDrawer() { if (narrow.matches) setSidebar(false); }
  setSidebar(!narrow.matches);
  narrow.addEventListener('change', function () { setSidebar(!narrow.matches); });

  function refresh() {
    renderChatList(state, els, function () { refresh(); closeDrawer(); });
    renderMessages(state, els);
  }

  els.btnNewChat.addEventListener('click', function () {
    state.currentId = null;
    refresh();
    closeDrawer();
    els.txtInput.focus();
  });
  els.btnToggleSidebar.addEventListener('click', function (e) {
    e.stopPropagation();
    setSidebar(els.sidebar.classList.contains('collapsed'));
  });
  document.querySelector('.main').addEventListener('click', function () {
    if (!els.sidebar.classList.contains('collapsed')) closeDrawer();
  });
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !document.querySelector('dialog[open]') && !els.sidebar.classList.contains('collapsed')) closeDrawer();
  });
  els.btnSettings.addEventListener('click', function () { openSettings(state, els); });
  els.btnCancelSettings.addEventListener('click', function () { els.dlgSettings.close(); });
  els.settingsForm.addEventListener('submit', function () {
    state.settings.server = els.setServer.value.trim();
    state.settings.apiKey = els.setKey.value.trim();
    state.settings.temperature = parseFloat(els.setTemp.value) || 0;
    state.settings.queue = els.setQueue.checked;
    state.settings.customPrompt = els.setCustomPrompt.value;
    saveSettings(state.settings);
    loadModels(state, els).then(function () { refreshLoaded(state, els); });
    refreshPower(state, els);
  });
  els.selModel.addEventListener('change', function () {
    state.settings.model = els.selModel.value;
    saveSettings(state.settings);
    updateThinkToggle(state, els);
    // 代理模式要讀很多檔案：選的模型有大上下文的 Agent 版本就改用它
    if (state.agent.on && state.folder) preferAgentModel(state, els);
    renderActivityHint(state, els, latestActivity());
    updateFolderUi(state, els);
  });
  els.chkThink.addEventListener('change', function () {
    state.settings.think = els.chkThink.checked;
    saveSettings(state.settings);
  });
  els.chkWeb.checked = !!state.settings.web;
  els.chkWeb.addEventListener('change', function () {
    state.settings.web = els.chkWeb.checked;
    saveSettings(state.settings);
  });
  els.btnPower.addEventListener('click', function () {
    if (state.power && !state.power.paused && state.power.ollamaRunning) {
      if (state.controller) state.controller.abort();
      powerAction(state, els, 'pause', '暫停中…');
    } else {
      powerAction(state, els, 'resume', '啟動中…（約 5～30 秒）');
    }
  });
  els.btnUnload.addEventListener('click', function () { powerAction(state, els, 'unload', '釋放中…'); });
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
  els.btnFolder.title += canWriteBack() ? '；之後可以把 AI 改好的檔案直接寫回這個資料夾' : '';
  els.btnFolder.addEventListener('click', function () {
    var job = state.desktop
      // 桌面版：用系統的視窗選資料夾，選好就交給 AI 自己讀寫
      ? desktopCall('pickFolder').then(function (r) {
        if (r.cancelled) return null;
        return attachDesktopFolder(state, els, r);
      })
      : pickFolder(els.dirInput, state.settings).then(function (folder) {
        if (!folder) return;
        // AiLocalSync 的資料夾：預設讓 AI 自己讀寫（代理模式），不用勾檔案
        if (folder.sync) { useAgentFolder(state, els, folder); return; }
        state.agent.on = false;
        return chooseFiles(state, els, folder);
      });
    job.catch(function (err) { alert('無法讀取資料夾：' + err.message); });
  });

  els.chkAgent.addEventListener('change', function () {
    state.agent.on = els.chkAgent.checked;
    updateFolderUi(state, els);
    if (!state.agent.on && state.folder) chooseFiles(state, els, state.folder).catch(function (err) { alert('無法讀取資料夾：' + err.message); });
  });

  els.chkAuto.addEventListener('change', function () {
    if (els.chkAuto.checked && !confirm('開啟自主模式後，AI 回答裡的檔案會「不經確認」直接寫進「' + state.folder.name +
      '」（覆寫前會把原本的內容備份到 .ailocal-backup），接著自動開啟網頁檢查；有錯誤就自動請 AI 修正，最多 ' + MAX_AUTO_ROUNDS +
      ' 輪。\n\n建議這個資料夾有版本控制（git）。要開啟嗎？')) {
      els.chkAuto.checked = false;
    }
    state.auto.on = els.chkAuto.checked;
    state.auto.round = 0;
    updateFolderUi(state, els);
  });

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
  var modelsReady = loadModels(state, els).then(function () { refreshLoaded(state, els); renderActivityHint(state, els, latestActivity()); });
  // 桌面版：按鈕改成直接選專案資料夾；上次用的資料夾還開放著就自動接回來
  desktopHello().then(function (info) {
    if (!info) return;
    state.desktop = info;
    els.btnFolder.textContent = '📁 專案資料夾';
    els.btnFolder.title = '選一個專案資料夾，AI 會自己讀取、修改裡面的檔案並檢查';
    var last = localStorage.getItem(STORE_DESKTOP_FOLDER);
    var folder = (info.folders || []).filter(function (f) { return f.name === last; })[0];
    if (!folder) return;
    // 程式剛啟動時背景連線可能還沒連上：先等它（舊版程式沒有 ready，就隔一下重試幾次）
    function attach(triesLeft) {
      return attachDesktopFolder(state, els, { folder: folder, deviceId: info.deviceId, deviceName: info.deviceName }).catch(function (err) {
        if (triesLeft <= 0) throw err;
        return new Promise(function (resolve) { setTimeout(resolve, 1500); }).then(function () { return attach(triesLeft - 1); });
      });
    }
    return modelsReady.then(function () {
      return desktopCall('ready', null, 30000).then(function () { return attach(1); }, function () { return attach(6); });
    }).catch(function () { /* 連不上或資料夾不見了：使用者再選一次即可 */ });
  });
  onActivity(function (data) { renderActivityHint(state, els, data); });
  // 服務開關只在伺服器本機（localhost）開啟時顯示
  fetch('gateway/info', { headers: apiHeaders(state.settings, false) })
    .then(function (r) { return r.ok ? r.json() : null; })
    .then(function (info) { state.isLocal = !!(info && info.local); refreshPower(state, els); })
    .catch(function () { /* 取不到時不顯示開關 */ });
  setInterval(function () { refreshLoaded(state, els); refreshPower(state, els); }, 15000);
  // 其他頁面導過來設定 API Key：index.html#settings
  if (location.hash === '#settings') openSettings(state, els);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
