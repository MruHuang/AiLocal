// API 串接說明頁：依填入的伺服器位址、Key 與模型產生各語言的範例，並可從瀏覽器測試連線。
import {
  loadSettings, fetchJson, copyText, loadCatalog, loadModelInfo, isChatModel, hasCap, pickModel, modelLabel, markNav
} from './common.js';

var serverEl = document.getElementById('server');
var keyEl = document.getElementById('key');
var modelEl = document.getElementById('model');
var hintEl = document.getElementById('addrHint');
var testEl = document.getElementById('testResult');
var isLocalPage = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(location.hostname);
var state = { catalog: { models: [] }, models: [], lang: 'curl', statsLang: 'curl' };

var LANGS = [
  { id: 'curl', label: 'curl' },
  { id: 'powershell', label: 'PowerShell' },
  { id: 'csharp-sdk', label: 'C#（OpenAI SDK）' },
  { id: 'csharp-http', label: 'C#（HttpClient）' },
  { id: 'python', label: 'Python' },
  { id: 'javascript', label: 'JavaScript' }
];

var NOTES = {
  curl: 'Windows 的「命令提示字元」與 macOS / Linux 的終端機都可以直接貼上；在 PowerShell 裡請改用 PowerShell 的範例（引號的規則不同）。命令提示字元裡回應的中文如果顯示成亂碼，先執行 chcp 65001。',
  powershell: 'Windows 內建的 Windows PowerShell 5.1 就能執行。內容先轉成 UTF-8 位元組再送出，中文才不會變成亂碼。',
  'csharp-sdk': '先安裝套件：dotnet add package OpenAI。原本接 OpenAI 的程式只要改 Endpoint 與 Key。',
  'csharp-http': '不需要任何套件，.NET Framework 4.x 的舊專案也能用（System.Text.Json 換成 Newtonsoft.Json 即可）。',
  python: '先安裝套件：pip install openai。原本接 OpenAI 的程式只要改 base_url 與 api_key。',
  javascript: 'Node.js 18 以上或瀏覽器都可以執行，不需要套件。要逐字顯示請參考專案 samples/js 的串流元件。'
};

var STATS_LANGS = [
  { id: 'curl', label: 'curl（CSV 檔）' },
  { id: 'powershell', label: 'PowerShell' },
  { id: 'csharp-http', label: 'C#' },
  { id: 'python', label: 'Python' },
  { id: 'javascript', label: 'JavaScript（JSON）' }
];

var STATS_NOTES = {
  curl: '把 data.csv 換成你的檔案。只要統計量、不要報告時，網址改成 …/gateway/stats/analyze?report=false。回應是一大段 JSON，可以加上 -o result.json 存成檔案。',
  powershell: 'Windows PowerShell 5.1 就能執行。$res.summary 是每個指標一句話的摘要，$res.report 是 Markdown 報告，$res.series 是各指標的統計量。',
  'csharp-http': '不需要任何套件。報告沒有產生時（例如伺服器暫停 AI）report 是 null，原因在 reportError。',
  python: '先安裝套件：pip install requests。data["series"][0]["stats"] 是第一個指標的統計量。',
  javascript: '資料已經在程式裡（例如從資料庫查出來）時，用 JSON 的 rows 送最方便，不必先組成 CSV。Node.js 18 以上或瀏覽器都可以執行。'
};

/** 這一頁一律問目前開啟的伺服器（不用設定裡的伺服器位址），Key 以輸入框為準。 */
function settings() { return { server: '', apiKey: keyEl.value.trim() }; }
function server() { return (serverEl.value.trim() || location.origin).replace(/\/+$/, ''); }
// 沒填 Key 時的示意文字必須是 ASCII：HTTP 標頭放中文，fetch 與 HttpClient 會直接丟例外
function key() { return keyEl.value.trim() || 'YOUR_API_KEY'; }
function model() { return modelEl.value || 'qwen3.5:9b'; }

/** 各語言的字串常值寫法。 */
function dq(s) { return '"' + String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'; }
function psq(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }
/** curl 的 -d 參數：外層雙引號，裡面的雙引號用反斜線跳脫（cmd 與 bash 都通用）。 */
function curlJson(obj) { return '"' + JSON.stringify(obj).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"'; }

function curlCommand(path, body) {
  return 'curl ' + server() + path + ' -H "Authorization: Bearer ' + key() + '" -H "Content-Type: application/json" -d ' + curlJson(body);
}

function sampleText(lang) {
  var s = server();
  var k = key();
  var m = model();
  var ask = '用一句話介紹你自己';
  if (lang === 'powershell') {
    return [
      '$body = @{',
      '    model    = ' + psq(m),
      '    messages = @(@{ role = ' + psq('user') + '; content = ' + psq(ask) + ' })',
      '} | ConvertTo-Json -Depth 5',
      '',
      '$res = Invoke-RestMethod ' + psq(s + '/v1/chat/completions') + ' -Method Post `',
      '    -Headers @{ Authorization = ' + psq('Bearer ' + k) + ' } `',
      '    -ContentType ' + psq('application/json; charset=utf-8') + ' `',
      '    -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 600',
      '',
      '$res.choices[0].message.content'
    ].join('\n');
  }
  if (lang === 'csharp-sdk') {
    return [
      'using System.ClientModel;',
      'using OpenAI;',
      'using OpenAI.Chat;',
      '',
      'var client = new ChatClient(',
      '    model: ' + dq(m) + ',',
      '    credential: new ApiKeyCredential(' + dq(k) + '),',
      '    options: new OpenAIClientOptions',
      '    {',
      '        Endpoint = new Uri(' + dq(s + '/v1') + '),',
      '        NetworkTimeout = TimeSpan.FromMinutes(10)',
      '    });',
      '',
      'ChatCompletion result = await client.CompleteChatAsync(',
      '    new SystemChatMessage("請用繁體中文回答。"),',
      '    new UserChatMessage(' + dq(ask) + '));',
      '',
      'Console.WriteLine(result.Content[0].Text);'
    ].join('\n');
  }
  if (lang === 'csharp-http') {
    return [
      'using System.Net.Http.Headers;',
      'using System.Text;',
      'using System.Text.Json;',
      '',
      'using var http = new HttpClient { Timeout = TimeSpan.FromMinutes(10) };',
      'http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", ' + dq(k) + ');',
      '',
      'var body = JsonSerializer.Serialize(new',
      '{',
      '    model = ' + dq(m) + ',',
      '    messages = new object[]',
      '    {',
      '        new { role = "system", content = "請用繁體中文回答。" },',
      '        new { role = "user", content = ' + dq(ask) + ' }',
      '    }',
      '});',
      '',
      'using var res = await http.PostAsync(' + dq(s + '/v1/chat/completions') + ',',
      '    new StringContent(body, Encoding.UTF8, "application/json"));',
      'res.EnsureSuccessStatusCode();',
      '',
      'using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync());',
      'Console.WriteLine(doc.RootElement.GetProperty("choices")[0]',
      '    .GetProperty("message").GetProperty("content").GetString());'
    ].join('\n');
  }
  if (lang === 'python') {
    return [
      'from openai import OpenAI',
      '',
      'client = OpenAI(base_url=' + dq(s + '/v1') + ', api_key=' + dq(k) + ', timeout=600)',
      '',
      'result = client.chat.completions.create(',
      '    model=' + dq(m) + ',',
      '    messages=[',
      '        {"role": "system", "content": "請用繁體中文回答。"},',
      '        {"role": "user", "content": ' + dq(ask) + '},',
      '    ],',
      ')',
      'print(result.choices[0].message.content)'
    ].join('\n');
  }
  if (lang === 'javascript') {
    return [
      'const res = await fetch(' + dq(s + '/v1/chat/completions') + ', {',
      '  method: "POST",',
      '  headers: {',
      '    "Authorization": ' + dq('Bearer ' + k) + ',',
      '    "Content-Type": "application/json"',
      '  },',
      '  body: JSON.stringify({',
      '    model: ' + dq(m) + ',',
      '    messages: [',
      '      { role: "system", content: "請用繁體中文回答。" },',
      '      { role: "user", content: ' + dq(ask) + ' }',
      '    ]',
      '  })',
      '});',
      'if (!res.ok) throw new Error("HTTP " + res.status + " " + await res.text());',
      '',
      'const data = await res.json();',
      'console.log(data.choices[0].message.content);'
    ].join('\n');
  }
  return curlCommand('/v1/chat/completions', { model: m, messages: [{ role: 'user', content: ask }] });
}

/** 統計分析模式（POST /gateway/stats/analyze）的範例。 */
function statsSampleText(lang) {
  var url = server() + '/gateway/stats/analyze';
  var k = key();
  if (lang === 'powershell') {
    return [
      '$res = Invoke-RestMethod ' + psq(url) + ' -Method Post `',
      '    -Headers @{ Authorization = ' + psq('Bearer ' + k) + ' } `',
      '    -ContentType ' + psq('text/csv') + ' -InFile ' + psq('data.csv') + ' -TimeoutSec 600',
      '',
      '$res.summary      # 每個指標一句話的摘要',
      '$res.report       # 模型寫的分析報告（Markdown）'
    ].join('\n');
  }
  if (lang === 'csharp-http') {
    return [
      'using System.Net.Http.Headers;',
      'using System.Text.Json;',
      '',
      'using var http = new HttpClient { Timeout = TimeSpan.FromMinutes(10) };',
      'http.DefaultRequestHeaders.Authorization = new AuthenticationHeaderValue("Bearer", ' + dq(k) + ');',
      '',
      'var content = new ByteArrayContent(await File.ReadAllBytesAsync("data.csv"));',
      'content.Headers.ContentType = new MediaTypeHeaderValue("text/csv");',
      'using var res = await http.PostAsync(' + dq(url) + ', content);',
      'res.EnsureSuccessStatusCode();',
      '',
      'using var doc = JsonDocument.Parse(await res.Content.ReadAsStringAsync());',
      'var root = doc.RootElement;',
      'foreach (var line in root.GetProperty("summary").EnumerateArray())',
      '    Console.WriteLine(line.GetString());            // 每個指標一句話的摘要',
      'Console.WriteLine(root.GetProperty("report").GetString());  // 模型寫的分析報告（Markdown）'
    ].join('\n');
  }
  if (lang === 'python') {
    return [
      'import requests',
      '',
      'with open("data.csv", "rb") as f:',
      '    res = requests.post(',
      '        ' + dq(url) + ',',
      '        data=f,',
      '        headers={"Authorization": ' + dq('Bearer ' + k) + ', "Content-Type": "text/csv"},',
      '        timeout=600,',
      '    )',
      'res.raise_for_status()',
      'data = res.json()',
      '',
      'print("\\n".join(data["summary"]))  # 每個指標一句話的摘要',
      'print(data["report"])               # 模型寫的分析報告（Markdown）'
    ].join('\n');
  }
  if (lang === 'javascript') {
    return [
      'const res = await fetch(' + dq(url) + ', {',
      '  method: "POST",',
      '  headers: {',
      '    "Authorization": ' + dq('Bearer ' + k) + ',',
      '    "Content-Type": "application/json"',
      '  },',
      '  body: JSON.stringify({',
      '    rows: [',
      '      ["年月", "營收（萬元）", "退貨率(%)"],',
      '      ["2024-01", 1200, 2.1],',
      '      ["2024-02", 1100, 2.4],',
      '      ["2024-03", 1350, 2.2],',
      '      ["2024-04", 1280, 2.0]',
      '    ],',
      '    question: "營收的走勢如何？"   // 不填就寫完整報告',
      '  })',
      '});',
      'const data = await res.json();',
      'if (!res.ok) throw new Error(data.error);',
      '',
      'console.log(data.summary.join("\\n"));          // 每個指標一句話的摘要',
      'console.log(data.report ?? data.reportError);   // 模型寫的回答，或沒有產生的原因'
    ].join('\n');
  }
  return 'curl ' + url + ' -H "Authorization: Bearer ' + k + '" -H "Content-Type: text/csv" --data-binary @data.csv';
}

/** 模型目錄裡這個角色的模型名稱；伺服器上沒裝就找有同樣能力的已安裝模型。 */
function roleModel(role, cap, fallback) {
  var installed = state.models.map(function (m) { return m.name; });
  var want = (state.catalog.models || []).filter(function (m) { return m.role === role; });
  var hit = want.find(function (m) { return installed.indexOf(m.name) >= 0 || installed.indexOf(m.name + ':latest') >= 0; });
  if (hit) return hit.name;
  var same = state.models.find(function (m) { return hasCap(m, cap); });
  if (same) return same.name;
  return want.length ? want[0].name : fallback;
}

function render() {
  var s = server();
  document.getElementById('baseUrl').textContent = s + '/v1';
  document.getElementById('nativeUrl').textContent = s + '/api';

  document.getElementById('sample').textContent = sampleText(state.lang);
  document.getElementById('sampleNote').textContent = NOTES[state.lang];
  document.getElementById('statsSample').textContent = statsSampleText(state.statsLang);
  document.getElementById('statsNote').textContent = STATS_NOTES[state.statsLang];
  [['langTabs', state.lang], ['statsTabs', state.statsLang]].forEach(function (t) {
    document.querySelectorAll('#' + t[0] + ' .btn').forEach(function (btn) {
      var on = btn.getAttribute('data-lang') === t[1];
      btn.setAttribute('aria-selected', String(on));
      btn.tabIndex = on ? 0 : -1;
    });
  });

  var embed = roleModel('embed', 'embedding', 'qwen3-embedding:0.6b');
  var vision = state.models.find(function (m) { return m.name === model() && hasCap(m, 'vision'); }) ||
    state.models.find(function (m) { return isChatModel(m) && hasCap(m, 'vision'); });
  document.getElementById('embedModel').textContent = embed;
  document.getElementById('fimModel').textContent = roleModel('autocomplete', 'insert', 'qwen2.5-coder:1.5b-base');
  document.getElementById('thinkSample').textContent = curlCommand('/api/chat', {
    model: model(), think: false, stream: false, messages: [{ role: 'user', content: '你好' }]
  });
  document.getElementById('imageSample').textContent = curlCommand('/api/chat', {
    model: vision ? vision.name : model(), stream: false,
    messages: [{ role: 'user', content: '這張圖片裡有什麼？', images: ['<圖片的 Base64 字串>'] }]
  });
  document.getElementById('embedSample').textContent = curlCommand('/v1/embeddings', { model: embed, input: '要轉成向量的文字' });

  // 目前選的模型在模型目錄裡的用途說明與能力
  var useEl = document.getElementById('modelUse');
  var name = model();
  var info = (state.catalog.models || []).find(function (m) { return m.name === name || m.name + ':latest' === name; });
  var installed = state.models.find(function (m) { return m.name === name; });
  var caps = [];
  if (hasCap(installed, 'vision')) caps.push('看圖');
  if (hasCap(installed, 'tools')) caps.push('工具呼叫');
  if (hasCap(installed, 'thinking')) caps.push('思考');
  useEl.textContent = (info && info.use ? info.use : '') + (caps.length ? (info && info.use ? '　' : '') + '能力：' + caps.join('、') : '');
}

function fillModels() {
  var chat = state.models.filter(isChatModel);
  var names = chat.map(function (m) { return m.name; });
  if (!names.length) {
    // 讀不到已安裝的清單（沒填 Key、伺服器暫停…）時，先用模型目錄
    names = (state.catalog.models || []).filter(function (m) {
      return m.enabled && ['main', 'coder-max', 'coder', 'general', 'reasoning'].indexOf(m.role) >= 0;
    }).map(function (m) { return m.name; });
  }
  if (!names.length) names = ['qwen3.5:9b'];
  var keep = modelEl.value;
  modelEl.textContent = '';
  names.forEach(function (n) {
    var opt = document.createElement('option');
    opt.value = n;
    opt.textContent = modelLabel(state.catalog, n);
    modelEl.appendChild(opt);
  });
  var pick = names.indexOf(keep) >= 0 ? keep : pickModel(chat, state.catalog, '', null) || names[0];
  modelEl.value = pick;
}

function loadInfo() {
  fetchJson(settings(), '/gateway/info').then(function (info) {
    var port = location.port || (location.protocol === 'https:' ? '443' : '80');
    var addrs = (info && info.lanAddresses || []).map(function (ip) { return location.protocol + '//' + ip + ':' + port; });
    hintEl.textContent = '';
    if (isLocalPage) {
      hintEl.textContent = '你目前是在伺服器本機開啟。程式也在這台電腦上的話用 ' + location.origin +
        '（不需要 Key）；在其他電腦上請改成伺服器的區網位址' + (addrs.length ? '：' : '，例如 http://192.168.x.x:8686。');
      if (addrs.length) {
        var ul = document.createElement('ul');
        ul.className = 'addr-list';
        addrs.forEach(function (a) { var li = document.createElement('li'); li.textContent = a; ul.appendChild(li); });
        hintEl.appendChild(ul);
      }
    } else {
      hintEl.textContent = '已帶入你目前開啟這個網站用的位址。';
    }
  }).catch(function () { /* 沒有 Key 時讀不到位址清單，保留輸入框的內容即可 */ });

  Promise.all([loadCatalog(settings()), loadModelInfo(settings()).catch(function () { return []; })]).then(function (r) {
    state.catalog = r[0];
    state.models = r[1];
    fillModels();
    render();
  });
}

/** 從瀏覽器送一則訊息，確認位址、Key 與模型都正確。一律打目前開啟的網址。 */
function testConnection() {
  var btn = document.getElementById('btnTest');
  var started = Date.now();
  btn.disabled = true;
  testEl.className = 'test-result';
  testEl.textContent = '傳送中…（模型第一次載入要等十幾秒）';
  fetchJson(settings(), '/v1/chat/completions', {
    method: 'POST',
    body: { model: model(), messages: [{ role: 'user', content: '你好，請用一句話回答。' }] }
  }).then(function (data) {
    var text = data && data.choices && data.choices[0] && data.choices[0].message ? data.choices[0].message.content : '';
    testEl.className = 'test-result ok';
    testEl.textContent = '✔ 連線成功（' + ((Date.now() - started) / 1000).toFixed(1) + ' 秒）。模型回答：' + (text || '（空白）');
  }).catch(function (err) {
    testEl.className = 'test-result error';
    testEl.textContent = '✖ ' + (err.status === 401 ? 'API Key 錯誤或沒有填（401）' : err.message + (err.status ? '（' + err.status + '）' : ''));
  }).then(function () { btn.disabled = false; });
}

/** 試跑統計分析模式：送一份虛構的月營收資料（不產生報告），列出回傳的摘要。 */
function testStats() {
  var btn = document.getElementById('btnStatsTest');
  var el = document.getElementById('statsResult');
  var rows = [['年月', '營收（萬元）', '退貨率(%)']];
  [1180, 1050, 1230, 1260, 1310, 1290, 1340, 1380, 1270, 1350, 1460, 1650].forEach(function (v, i) {
    rows.push(['2024-' + String(i + 1).padStart(2, '0'), v, (2.1 + (i % 4) * 0.15).toFixed(2)]);
  });
  var started = Date.now();
  btn.disabled = true;
  el.className = 'test-result';
  el.textContent = '計算中…';
  fetchJson(settings(), '/gateway/stats/analyze', { method: 'POST', body: { rows: rows, report: false } }).then(function (data) {
    el.className = 'test-result ok';
    el.textContent = '✔ 成功（' + ((Date.now() - started) / 1000).toFixed(1) + ' 秒）：' + data.frequencyName + '資料 ' + data.periods.length +
      ' 期、' + data.series.length + ' 個指標。回傳的 summary：\n' + data.summary.map(function (t) { return '• ' + t; }).join('\n');
  }).catch(function (err) {
    el.className = 'test-result error';
    el.textContent = '✖ ' + (err.status === 401 ? 'API Key 錯誤或沒有填（401）'
      : err.status === 404 ? '這台伺服器的版本還沒有統計分析模式，請重新執行 install.cmd 更新（404）'
      : err.message + (err.status ? '（' + err.status + '）' : ''));
  }).then(function () { btn.disabled = false; });
}

/** 語言分頁：boxId 是分頁列，langs 是選項，key 是 state 裡記錄目前選項的欄位，panel 是顯示範例的元素。 */
function buildTabs(boxId, langs, key, panel) {
  var box = document.getElementById(boxId);
  langs.forEach(function (l) {
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn small';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('data-lang', l.id);
    btn.setAttribute('aria-controls', panel);
    btn.textContent = l.label;
    btn.addEventListener('click', function () { state[key] = l.id; render(); });
    box.appendChild(btn);
  });
  // 方向鍵在分頁之間移動
  box.addEventListener('keydown', function (e) {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft') return;
    var i = langs.findIndex(function (l) { return l.id === state[key]; });
    i = (i + (e.key === 'ArrowRight' ? 1 : langs.length - 1)) % langs.length;
    state[key] = langs[i].id;
    render();
    box.querySelector('[data-lang="' + state[key] + '"]').focus();
    e.preventDefault();
  });
}

markNav();
buildTabs('langTabs', LANGS, 'lang', 'sample');
buildTabs('statsTabs', STATS_LANGS, 'statsLang', 'statsSample');
var saved = loadSettings();
if (saved.apiKey) keyEl.value = saved.apiKey;
serverEl.value = location.origin;
serverEl.addEventListener('input', render);
keyEl.addEventListener('input', render);
keyEl.addEventListener('change', loadInfo);
modelEl.addEventListener('change', render);
document.getElementById('btnTest').addEventListener('click', testConnection);
document.getElementById('btnStatsTest').addEventListener('click', testStats);

document.querySelectorAll('[data-copy]').forEach(function (btn) {
  btn.addEventListener('click', function () {
    copyText(document.getElementById(btn.getAttribute('data-copy')).textContent).then(function (ok) {
      if (!ok) return;
      btn.textContent = '已複製';
      setTimeout(function () { btn.textContent = '複製'; }, 1500);
    });
  });
});

fillModels();
render();
loadInfo();
