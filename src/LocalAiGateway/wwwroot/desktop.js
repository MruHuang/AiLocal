// 桌面版（AiLocal 桌面程式，視窗裡是 WebView2）和程式本身溝通：取得連線設定、用系統的視窗選資料夾。
// 在一般瀏覽器裡 isDesktop() 是 false，其他函式回傳 null。程式那一側在 tools/AiLocalDesktop/MainForm.cs。

var pending = {};
var seq = 0;
var bound = false;

function host() {
  return typeof window !== 'undefined' && window.chrome && window.chrome.webview ? window.chrome.webview : null;
}

export function isDesktop() {
  return !!host();
}

/** 送一個操作給桌面程式，回傳 Promise（程式回 ok: false 時是錯誤）。timeoutMs 省略時一直等（選資料夾的視窗）。 */
export function desktopCall(op, args, timeoutMs) {
  var h = host();
  if (!h) return Promise.reject(new Error('不是桌面版'));
  if (!bound) {
    bound = true;
    h.addEventListener('message', function (e) {
      var data = e.data;
      var p = data && pending[data.id];
      if (!p) return;
      delete pending[data.id];
      if (data.ok) p.resolve(data);
      else p.reject(new Error(data.error || '桌面程式回報錯誤'));
    });
  }
  return new Promise(function (resolve, reject) {
    var id = 'd' + (++seq);
    pending[id] = { resolve: resolve, reject: reject };
    h.postMessage(Object.assign({}, args || {}, { id: id, op: op }));
    if (timeoutMs) {
      setTimeout(function () {
        if (!pending[id]) return;
        delete pending[id];
        reject(new Error('桌面程式沒有回應'));
      }, timeoutMs);
    }
  });
}

/** 桌面程式的設定（伺服器的 Key、裝置代號、已開放的資料夾）；不是桌面版或沒有回應時是 null。 */
export function desktopHello() {
  if (!isDesktop()) return Promise.resolve(null);
  return desktopCall('hello', null, 5000).then(function (info) { return info; }, function () { return null; });
}
