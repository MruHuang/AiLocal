// 透過 AiLocalSync（使用者電腦上的小程式）讀寫資料夾、執行檢查。端點與格式見 docs/SYNC.md。
// 和瀏覽器自己選的資料夾不同：任何電腦、任何瀏覽器都能寫回，也能在那台電腦上跑建置、測試與網址檢查。
import { fetchJson } from './common.js';

function q(params) {
  return Object.keys(params).filter(function (k) { return params[k] !== undefined && params[k] !== ''; })
    .map(function (k) { return k + '=' + encodeURIComponent(params[k]); }).join('&');
}

/** 目前連線中的裝置開放了哪些資料夾。閘道是舊版（沒有這個功能）或沒有裝置時回傳空陣列。 */
export function listSyncFolders(settings) {
  return fetchJson(settings, '/gateway/sync/devices').then(function (data) {
    var list = [];
    ((data && data.devices) || []).forEach(function (d) {
      (d.folders || []).forEach(function (f) {
        list.push({
          deviceId: d.id, deviceName: d.name || d.id, root: f.name, writable: !!f.writable, allowRun: !!f.allowRun,
          hasCheck: (d.features || []).indexOf('check') >= 0
        });
      });
    });
    return list;
  }, function () { return []; });
}

/** 讀出資料夾的檔案清單，做成和瀏覽器選的資料夾相同的形狀。 */
export function openSyncFolder(settings, item) {
  var base = '/gateway/sync/devices/' + encodeURIComponent(item.deviceId);
  var folder = {
    name: item.root + '（' + item.deviceName + '）',
    handle: null,
    sync: { settings: settings, base: base, root: item.root, writable: item.writable, allowRun: item.allowRun, hasCheck: item.hasCheck, sha: {} },
    entries: [], skippedDirs: [], truncated: false
  };
  return fetchJson(settings, base + '/list?' + q({ root: item.root, path: '', recursive: 'true', max: 5000 })).then(function (data) {
    folder.truncated = !!data.truncated;
    folder.entries = (data.entries || []).filter(function (e) { return e.type === 'file'; }).map(function (e) {
      return { path: e.path, size: e.size || 0, file: { text: function () { return syncRead(folder, e.path).then(function (t) { return t == null ? '' : t; }); } } };
    });
    return syncAppInfo(folder).then(function () { return folder; });
  });
}

/** 讀一個檔案；不存在時回傳 null。順便記住內容的雜湊，寫回時用來確認檔案沒有被別人改過。 */
export function syncRead(folder, path) {
  var s = folder.sync;
  return fetchJson(s.settings, s.base + '/file?' + q({ root: s.root, path: path })).then(function (data) {
    s.sha[path] = data.sha256;
    return data.content;
  }, function (err) {
    if (err.status === 404) return null;
    throw err;
  });
}

/** 寫一個檔案。覆寫前的備份由 AiLocalSync 在使用者的電腦上處理。 */
export function syncWrite(folder, path, content) {
  var s = folder.sync;
  var body = { root: s.root, path: path, content: content };
  if (s.sha[path]) body.baseSha256 = s.sha[path];
  return fetchJson(s.settings, s.base + '/file', { method: 'PUT', body: body }).then(function (data) {
    s.sha[path] = data.sha256;
    return data;
  });
}

/** 這個資料夾現在能做哪些檢查（指令、網址、頁面）。舊版工具沒有這個功能時回傳 null。 */
export function syncChecksInfo(folder) {
  var s = folder.sync;
  if (!s.hasCheck) return Promise.resolve(null);
  return fetchJson(s.settings, s.base + '/checks?' + q({ root: s.root })).then(function (info) { return info; }, function () { return null; });
}

/** 執行一組檢查，等全部跑完才回來（建置和測試可能要幾分鐘）。 */
export function syncRunChecks(folder, checks, signal) {
  var s = folder.sync;
  return fetchJson(s.settings, s.base + '/check', { method: 'POST', body: { root: s.root, stopOnFailure: true, checks: checks }, signal: signal });
}

/**
 * 啟動專案的資訊：那台電腦有哪些執行環境（Node.js、Python、.NET）、專案怎麼啟動、是不是正在執行。
 * 結果也記在 folder.sync.app；工具或閘道是舊版（沒有這個功能）時是 null。
 */
export function syncAppInfo(folder) {
  var s = folder.sync;
  return fetchJson(s.settings, s.base + '/app?' + q({ root: s.root })).then(function (info) {
    s.app = info && info.runtimes ? info : null;
    return s.app;
  }, function () {
    s.app = null;
    return null;
  });
}

/** action：start（啟動或重新啟動，等到可以連線才回來）、stop、install-node（下載免安裝版 Node.js）。 */
export function syncApp(folder, action, signal) {
  var s = folder.sync;
  return fetchJson(s.settings, s.base + '/app', { method: 'POST', body: { root: s.root, action: action }, signal: signal });
}

/**
 * 啟動專案；那台電腦沒有 Node.js 時先下載免安裝版再啟動。onStatus(text) 回報進度。
 * 回傳工具的結果 { running, url, message, output, … }，並更新 folder.sync.app。
 */
export function syncStartApp(folder, signal, onStatus) {
  function start() { return syncApp(folder, 'start', signal); }
  return start().catch(function (err) {
    var app = folder.sync.app;
    if (err.code !== 'missing_runtime' || !app || !app.canInstallNode || !/Node\.js/.test(err.message)) throw err;
    if (onStatus) onStatus('第一次使用：下載 Node.js（約 35 MB，放在 AiLocal 自己的資料夾，不改系統設定）…');
    return syncApp(folder, 'install-node', signal).then(start);
  }).then(function (result) {
    var app = folder.sync.app;
    if (app) {
      app.running = !!result.running;
      app.url = result.running ? result.url : '';
      if (result.runtime && app.runtimes[result.runtime]) {
        app.runtimes[result.runtime].available = true;
        app.runtimes[result.runtime].version = result.runtimeVersion || app.runtimes[result.runtime].version;
      }
    }
    return result;
  });
}

export function syncStopApp(folder) {
  return syncApp(folder, 'stop').then(function (result) {
    if (folder.sync.app) { folder.sync.app.running = false; folder.sync.app.url = ''; }
    return result;
  });
}
