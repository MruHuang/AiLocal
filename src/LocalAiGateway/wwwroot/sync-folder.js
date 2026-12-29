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
    return folder;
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
