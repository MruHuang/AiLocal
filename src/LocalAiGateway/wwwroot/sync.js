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

/** 下載檔的版本與雜湊；伺服器還沒放上程式時提醒。 */
function loadDownloadInfo() {
  var el = document.getElementById('downloadInfo');
  fetch('downloads/AiLocalSync.json', { cache: 'no-store' }).then(function (res) {
    if (!res.ok) throw new Error(String(res.status));
    return res.json();
  }).then(function (info) {
    el.textContent = '';
    var a = document.createElement('a');
    a.href = 'downloads/AiLocalSync.exe';
    a.setAttribute('download', 'AiLocalSync.exe');
    a.textContent = '直接下載 AiLocalSync.exe';
    el.appendChild(document.createTextNode('也可以'));
    el.appendChild(a);
    el.appendChild(document.createTextNode('（瀏覽器可能會警告這是不常下載的程式）。版本 ' + (info.version || '?') +
      '，' + formatBytes(info.size) + '，SHA256 ' + String(info.sha256 || '').slice(0, 16) + '…'));
  }).catch(function () {
    el.className = 'warn';
    el.textContent = '這台伺服器還沒有放上 AiLocalSync 的下載檔。請伺服器管理者在專案資料夾執行 scripts\\update-server.ps1 -WebOnly（或重新執行 install.cmd）。';
  });
}

function cell(text) { var td = document.createElement('td'); td.textContent = text; return td; }

function loadDevices() {
  statusEl.textContent = '讀取中…';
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
  }).catch(function (err) {
    document.getElementById('deviceWrap').hidden = true;
    statusEl.textContent = err.status === 404 ? '這台伺服器的版本還不支援 AiLocalSync，請管理者更新。'
      : err.status === 401 || err.status === 403 ? '需要 API Key 才能讀取清單（填在上面的欄位）。'
        : '讀取失敗：' + err.message;
  });
}

serverEl.value = location.origin;
keyEl.value = loadSettings().apiKey || '';
[serverEl, pathEl, aliasEl].forEach(function (el) { el.addEventListener('input', render); });
[writeEl, runEl].forEach(function (el) { el.addEventListener('change', render); });
keyEl.addEventListener('change', function () { loadInfo(); loadDevices(); });
document.getElementById('btnRefresh').addEventListener('click', loadDevices);

document.querySelectorAll('[data-copy]').forEach(function (btn) {
  btn.addEventListener('click', function () {
    copyText(document.getElementById(btn.getAttribute('data-copy')).textContent).then(function (ok) {
      if (!ok) return;
      btn.textContent = '已複製';
      setTimeout(function () { btn.textContent = '複製'; }, 1500);
    });
  });
});

markNav();
render();
loadInfo();
loadDownloadInfo();
loadDevices();
