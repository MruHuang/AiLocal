// 「連接我的電腦」頁：提供 AiLocalSync 的下載與設定指令，並顯示目前連線的裝置。
import { loadSettings, fetchJson, copyText, formatBytes, markNav } from './common.js';

var serverEl = document.getElementById('server');
var pathEl = document.getElementById('path');
var aliasEl = document.getElementById('alias');
var writeEl = document.getElementById('optWrite');
var runEl = document.getElementById('optRun');
var keyEl = document.getElementById('key');
var hintEl = document.getElementById('addrHint');
var statusEl = document.getElementById('deviceStatus');
var dlStatusEl = document.getElementById('downloadStatus');
var SETUP_MARKER = '#AILOCALSYNC-SETUP#';   // 和 tools/AiLocalSync/Guided.cs 的 EmbeddedSetup 一致
var SETUP_END = '#END#';
var isLocalPage = /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(location.hostname);
var EXE = '$env:LOCALAPPDATA\\AiLocalSync\\AiLocalSync.exe';

/** 這一頁一律問目前開啟的伺服器（不用設定裡的伺服器位址），Key 以輸入框為準。 */
function settings() { return { server: '', apiKey: keyEl.value.trim() }; }
function server() { return (serverEl.value.trim() || location.origin).replace(/\/+$/, ''); }
function psq(s) { return "'" + String(s).replace(/'/g, "''") + "'"; }
function run(args) { return '& "' + EXE + '" ' + args; }

/** 名稱只留英文、數字、- 與 _；沒填時取資料夾路徑的最後一段。 */
function alias() {
  var raw = aliasEl.value.trim() || pathEl.value.trim().replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
  var clean = raw.replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').toLowerCase();
  return clean || 'myapp';
}

function render() {
  var s = server();
  var name = alias();
  var path = pathEl.value.trim() || 'C:\\Projects\\MyApp';
  document.getElementById('cmdDownload').textContent =
    '$dir = "$env:LOCALAPPDATA\\AiLocalSync"; New-Item -ItemType Directory -Force $dir | Out-Null\n' +
    'Invoke-WebRequest ' + psq(s + '/downloads/AiLocalSync.exe') + ' -OutFile "$dir\\AiLocalSync.exe" -UseBasicParsing';
  document.getElementById('cmdSetup').textContent = run('setup --server ' + psq(s));
  document.getElementById('cmdAdd').textContent = run('add ' + name + ' ' + psq(path) +
    (writeEl.checked ? ' --write' : '') + (runEl.checked ? ' --allow-run' : ''));
  document.getElementById('cmdRun').textContent = run('run');
  document.getElementById('cmdCheck').textContent = run('check add ' + name + ' lint -- npm run lint');
  document.getElementById('runNote').textContent = runEl.checked
    ? '因為勾了「允許執行檢查指令」，程式會顯示說明並要你輸入 yes 確認。'
    : (writeEl.checked ? '可讀寫。' : '唯讀，網頁不能改裡面的檔案。');
}

function loadInfo() {
  fetchJson(settings(), '/gateway/info').then(function (info) {
    var port = location.port || (location.protocol === 'https:' ? '443' : '80');
    var addrs = (info && info.lanAddresses || []).map(function (ip) { return location.protocol + '//' + ip + ':' + port; });
    hintEl.textContent = '';
    if (!isLocalPage) { hintEl.textContent = '已帶入你目前開啟這個網站用的位址。'; return; }
    hintEl.textContent = '你目前是在伺服器本機開啟。資料夾也在這台電腦上的話用 ' + location.origin +
      '（不需要 Key）；在其他電腦上請改成伺服器的區網位址' + (addrs.length ? '：' : '，例如 http://192.168.x.x:8686。');
    if (addrs.length) {
      var ul = document.createElement('ul');
      ul.className = 'addr-list';
      addrs.forEach(function (a) { var li = document.createElement('li'); li.textContent = a; ul.appendChild(li); });
      hintEl.appendChild(ul);
    }
  }).catch(function () { /* 沒有 Key 時讀不到位址清單，保留輸入框的內容即可 */ });
}

/** 下載檔的版本與大小；伺服器還沒放上程式時提醒。 */
function loadDownloadInfo() {
  [['AiLocalDesktop', 'downloadInfo', 'btnDownload'], ['AiLocalSync', 'toolInfo', 'btnDownloadTool']].forEach(function (item) {
    fetch('downloads/' + item[0] + '.json', { cache: 'no-store' }).then(function (res) {
      if (!res.ok) throw new Error(String(res.status));
      return res.json();
    }).then(function (info) {
      document.getElementById(item[1]).textContent = '版本 ' + (info.version || '?') + '，' + formatBytes(info.size);
    }).catch(function () {
      document.getElementById(item[2]).disabled = true;
      document.getElementById(item[1]).textContent = '這台伺服器還沒有放上 ' + item[0] + ' 的下載檔。請伺服器管理者在專案資料夾執行 scripts\\update-server.ps1 -WebOnly（或重新執行 install.cmd）。';
    });
  });
}

function isLoopbackUrl(url) {
  try { return /^(localhost|127\.0\.0\.1|\[::1\])$/i.test(new URL(url).hostname); } catch (e) { return false; }
}

/** 附在執行檔後面的設定：程式第一次執行時讀出來，Key 會改用 Windows 的加密存放。 */
function setupTrailer(serverUrl, apiKey) {
  var json = JSON.stringify({ server: serverUrl, apiKey: apiKey, name: '' });
  var bytes = new TextEncoder().encode(json);
  var bin = '';
  bytes.forEach(function (b) { bin += String.fromCharCode(b); });
  return '\n' + SETUP_MARKER + btoa(bin) + SETUP_END + '\n';
}

/** 先用填入的位址與 Key 向伺服器確認，沒問題才把設定附在程式後面交給瀏覽器下載。 */
function downloadConfigured(file, btn) {
  var s = server();
  var apiKey = keyEl.value.trim();
  function fail(text) { dlStatusEl.className = 'test-result error'; dlStatusEl.textContent = '✖ ' + text; btn.disabled = false; }
  dlStatusEl.className = 'test-result';
  if (!/^https?:\/\/[^\s/]+/i.test(s)) { fail('伺服器位址要以 http:// 或 https:// 開頭。'); return; }
  if (!apiKey && !isLoopbackUrl(s)) { fail('請先填入你的 API Key（向伺服器管理者索取）。只有程式和伺服器在同一台電腦、位址用 localhost 時才能留空。'); return; }
  btn.disabled = true;
  dlStatusEl.textContent = '檢查位址與 Key …';
  // 一律打要寫進程式的那個位址：這樣位址打錯、或 Key 不對，現在就會知道
  var headers = apiKey ? { Authorization: 'Bearer ' + apiKey } : {};
  fetch(s + '/gateway/sync/devices', { headers: headers, cache: 'no-store' }).then(function (res) {
    if (res.status === 401 || res.status === 403) throw new Error('API Key 不正確，或已經被停用。');
    if (res.status === 429) throw new Error('驗證失敗次數過多，這台電腦被暫時鎖定，請 15 分鐘後再試。');
    if (res.status === 404) throw new Error('這台伺服器的版本還不支援 AiLocalSync，請管理者更新。');
    if (!res.ok) throw new Error('伺服器回應錯誤（' + res.status + '）。');
    dlStatusEl.textContent = 'Key 沒問題，準備下載檔 …';
    return fetch('downloads/' + file, { cache: 'no-store' });
  }, function () {
    throw new Error('連不到 ' + s + '，請確認位址正確、這台電腦開得了那個網址。');
  }).then(function (res) {
    if (!res.ok) throw new Error('伺服器上沒有下載檔（' + res.status + '）。');
    return res.arrayBuffer();
  }).then(function (buf) {
    var blob = new Blob([buf, setupTrailer(s, apiKey)], { type: 'application/octet-stream' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = file;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 60000);
    dlStatusEl.className = 'test-result ok';
    dlStatusEl.textContent = '✔ 已開始下載 ' + file + '（已帶入 ' + s + (apiKey ? ' 與你的 Key' : '') + '）。' + (file === 'AiLocalDesktop.exe' ? '接著做下面的步驟 ②。' : '下載完按兩下執行。');
    btn.disabled = false;
    loadDevices();
  }).catch(function (err) { fail(err.message); });
}

function cell(text) { var td = document.createElement('td'); td.textContent = text; return td; }

function loadDevices() {
  if (!statusEl.textContent) statusEl.textContent = '讀取中…';
  fetchJson(settings(), '/gateway/sync/devices').then(function (data) {
    var list = (data && data.devices) || [];
    var rows = document.getElementById('deviceRows');
    rows.textContent = '';
    list.forEach(function (d) {
      var tr = document.createElement('tr');
      tr.appendChild(cell(d.name + (d.version ? '（' + d.version + '）' : '')));
      var td = document.createElement('td');
      (d.folders || []).forEach(function (f) {
        var div = document.createElement('div');
        div.textContent = f.name + '：' + (f.writable ? '可讀寫' : '唯讀') + (f.allowRun ? '、可執行檢查' : '');
        td.appendChild(div);
      });
      if (!(d.folders || []).length) td.textContent = '（沒有開放資料夾）';
      tr.appendChild(td);
      var at = d.connectedAt ? new Date(d.connectedAt) : null;
      tr.appendChild(cell(at && !isNaN(at) ? at.toLocaleString() : ''));
      rows.appendChild(tr);
    });
    document.getElementById('deviceWrap').hidden = !list.length;
    statusEl.textContent = list.length ? '有 ' + list.length + ' 台裝置連線中。'
      : '目前沒有裝置連線。完成上面的步驟、看到程式顯示「已連線」後，按「重新整理」。';
    if (list.length) clearInterval(pollTimer);
  }).catch(function (err) {
    document.getElementById('deviceWrap').hidden = true;
    statusEl.textContent = err.status === 404 ? '這台伺服器的版本還不支援 AiLocalSync，請管理者更新。'
      : err.status === 401 || err.status === 403 ? '填入 API Key 後才能讀取清單。'
        : '讀取失敗：' + err.message;
  });
}

serverEl.value = location.origin;
keyEl.value = loadSettings().apiKey || '';
[serverEl, pathEl, aliasEl].forEach(function (el) { el.addEventListener('input', render); });
[writeEl, runEl].forEach(function (el) { el.addEventListener('change', render); });
keyEl.addEventListener('change', function () { loadInfo(); loadDevices(); });
document.getElementById('btnRefresh').addEventListener('click', loadDevices);
document.getElementById('btnDownload').addEventListener('click', function (e) { downloadConfigured('AiLocalDesktop.exe', e.currentTarget); });
document.getElementById('btnDownloadTool').addEventListener('click', function (e) { downloadConfigured('AiLocalSync.exe', e.currentTarget); });

document.querySelectorAll('[data-copy]').forEach(function (btn) {
  btn.addEventListener('click', function () {
    copyText(document.getElementById(btn.getAttribute('data-copy')).textContent).then(function (ok) {
      if (!ok) return;
      btn.textContent = '已複製';
      setTimeout(function () { btn.textContent = '複製'; }, 1500);
    });
  });
});

// 使用者在另一個視窗操作程式：每 5 秒看一次，連上就停
var pollTimer = setInterval(function () { if (!document.hidden) loadDevices(); }, 5000);

markNav();
render();
loadInfo();
loadDownloadInfo();
loadDevices();
