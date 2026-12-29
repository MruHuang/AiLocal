// 對話頁的「附加資料夾」與「寫回資料夾」。
// 讀取：所有瀏覽器都能用（<input webkitdirectory>，使用者選資料夾後瀏覽器會問一次是否允許）。
// 寫回：只有 Chrome／Edge 在 https 或 localhost 才有的 File System Access API（showDirectoryPicker）；
//       有這個功能時讀取也改用它，之後同一個資料夾可以直接把 AI 改好的檔案寫回去。
import {
  isIgnoredDir, folderSkipReason, tokensForSize, folderTreeText, langForPath, writableFiles, alignToFolder, buildCheckPage
} from './chat-core.js';
import { formatBytes } from './common.js';
import { listSyncFolders, openSyncFolder, syncRead, syncWrite } from './sync-folder.js';

var MAX_ENTRIES = 5000;

/** 這個瀏覽器、這個網址能不能直接寫回資料夾。 */
export function canWriteBack() {
  return !!(window.showDirectoryPicker && window.isSecureContext);
}

function walk(dir, prefix, entries) {
  // 逐層讀取；建置產物與套件資料夾直接跳過，不往下讀
  var iterator = dir.entries();
  function next() {
    return iterator.next().then(function (r) {
      if (r.done || entries.length >= MAX_ENTRIES) return;
      var name = r.value[0];
      var handle = r.value[1];
      var path = prefix + name;
      if (handle.kind === 'directory') {
        if (isIgnoredDir(name)) { entries.skippedDirs.push(path); return next(); }
        return walk(handle, path + '/', entries).then(next);
      }
      return handle.getFile().then(function (file) {
        entries.push({ path: path, size: file.size, file: file });
      }, function () { /* 讀不到的檔案略過 */ }).then(next);
    });
  }
  return next();
}

/** 用 File System Access API 選資料夾。使用者取消時回傳 null。 */
function pickWithHandle() {
  return window.showDirectoryPicker({ id: 'ailocal-folder', mode: 'read' }).then(function (handle) {
    var entries = [];
    entries.skippedDirs = [];
    return walk(handle, '', entries).then(function () {
      return { name: handle.name, handle: handle, entries: entries, skippedDirs: entries.skippedDirs, truncated: entries.length >= MAX_ENTRIES };
    });
  }, function (err) {
    if (err && err.name === 'AbortError') return null;
    throw err;
  });
}

/** 用 <input webkitdirectory> 選資料夾（唯讀）。 */
function pickWithInput(input) {
  return new Promise(function (resolve) {
    function done() {
      input.removeEventListener('change', done);
      input.removeEventListener('cancel', cancel);
      var files = Array.prototype.slice.call(input.files || []);
      input.value = '';
      if (!files.length) { resolve(null); return; }
      var root = (files[0].webkitRelativePath || '').split('/')[0] || '資料夾';
      var entries = files.slice(0, MAX_ENTRIES).map(function (f) {
        var rel = f.webkitRelativePath || f.name;
        return { path: rel.indexOf('/') >= 0 ? rel.slice(rel.indexOf('/') + 1) : rel, size: f.size, file: f };
      });
      resolve({ name: root, handle: null, entries: entries, skippedDirs: [], truncated: files.length > MAX_ENTRIES });
    }
    function cancel() {
      input.removeEventListener('change', done);
      input.removeEventListener('cancel', cancel);
      resolve(null);
    }
    input.addEventListener('change', done);
    input.addEventListener('cancel', cancel);
    input.click();
  });
}

/** 讓使用者選一個資料夾。回傳 { name, handle, entries: [{ path, size, file }] }，取消時是 null。 */
/** 這個資料夾能不能寫回：瀏覽器給了控制代碼，或是 AiLocalSync 開放成可寫的資料夾。 */
export function canWrite(folder) {
  return !!(folder && (folder.handle || (folder.sync && folder.sync.writable)));
}

function pickBrowser(input) {
  return canWriteBack() ? pickWithHandle() : pickWithInput(input);
}

/** 有 AiLocalSync 的裝置連線時，先問要用哪一個來源。回傳 'browser'、清單裡的一項，或 null（取消）。 */
function chooseSource(list) {
  return new Promise(function (resolve) {
    var dlg = openDialog('', '附加資料夾');
    dlg.appendChild(el('p', 'note', '「AiLocalSync」是在那台電腦上執行的小程式開放的資料夾：可以寫回，開放執行的還能自動建置與測試。'));
    var box = el('div', 'folder-sources');
    var choice = null;
    function add(label, sub, value) {
      var btn = el('button', 'btn', label);
      btn.type = 'button';
      if (sub) btn.appendChild(el('span', 'sub', sub));
      btn.addEventListener('click', function () { choice = value; dlg.close(); });
      box.appendChild(btn);
    }
    add('💻 這台電腦上的資料夾', canWriteBack() ? '由瀏覽器選擇，可以寫回' : '由瀏覽器選擇，只能讀取', 'browser');
    list.forEach(function (item) {
      add('🔗 ' + item.root + '（' + item.deviceName + '）',
        (item.writable ? '可以寫回' : '唯讀') + (item.allowRun ? '，可以自動建置與測試' : ''), item);
    });
    dlg.appendChild(box);
    var help = el('a', 'note', '怎麼開放其他資料夾：連接我的電腦');
    help.href = 'sync.html';
    help.target = '_blank';
    dlg.appendChild(help);
    var actions = el('div', 'dlg-actions');
    var cancel = el('button', 'btn', '取消');
    cancel.type = 'button';
    cancel.addEventListener('click', function () { dlg.close(); });
    actions.appendChild(cancel);
    dlg.appendChild(actions);
    dlg.addEventListener('close', function () { resolve(choice); });
    dlg.showModal();
  });
}

/** 讓使用者選一個資料夾（瀏覽器選擇，或 AiLocalSync 開放的）。取消時是 null。 */
export function pickFolder(input, settings) {
  return listSyncFolders(settings).then(function (list) {
    if (!list.length) return pickBrowser(input);
    return chooseSource(list).then(function (choice) {
      if (!choice) return null;
      return choice === 'browser' ? pickBrowser(input) : openSyncFolder(settings, choice);
    });
  });
}

function el(tag, className, text) {
  var node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function openDialog(className, title) {
  var dlg = el('dialog', 'folder-dialog ' + className);
  var heading = el('h2', '', title);
  heading.id = 'folderDlgTitle' + Date.now();
  dlg.setAttribute('aria-labelledby', heading.id);
  dlg.appendChild(heading);
  document.body.appendChild(dlg);
  dlg.addEventListener('close', function () { dlg.remove(); });
  return dlg;
}

/**
 * 選擇要附加哪些檔案。budget 是這個模型大約還放得下的 token 數。
 * 回傳 Promise：[{ name, text, lang }]（取消時是空陣列）。
 */
export function chooseFolderFiles(folder, budget) {
  return new Promise(function (resolve) {
    var usable = [];
    var skipped = {};
    folder.entries.forEach(function (e) {
      var reason = folderSkipReason(e.path, e.size);
      if (reason) skipped[reason] = (skipped[reason] || 0) + 1;
      else usable.push(e);
    });
    usable.sort(function (a, b) { return a.path.localeCompare(b.path); });
    var total = usable.reduce(function (s, e) { return s + tokensForSize(e.size); }, 0);
    var fits = total <= budget;

    var dlg = openDialog('', '附加資料夾：' + folder.name);
    var skipText = Object.keys(skipped).map(function (k) { return k + ' ' + skipped[k] + ' 個'; });
    if (folder.skippedDirs.length) skipText.unshift('略過的資料夾 ' + folder.skippedDirs.length + ' 個');
    dlg.appendChild(el('p', 'note', '可以附加的文字檔有 ' + usable.length + ' 個。' +
      (skipText.length ? '沒有列出：' + skipText.join('、') + '。' : '') +
      (folder.truncated ? '資料夾太大，只讀了前 ' + MAX_ENTRIES + ' 個檔案。' : '')));
    if (!usable.length) {
      var closeOnly = el('div', 'dlg-actions');
      var ok = el('button', 'btn primary', '關閉');
      ok.type = 'button';
      ok.addEventListener('click', function () { dlg.close(); });
      closeOnly.appendChild(ok);
      dlg.appendChild(closeOnly);
      dlg.addEventListener('close', function () { resolve([]); });
      dlg.showModal();
      return;
    }

    var tools = el('div', 'folder-tools');
    var filter = el('input');
    filter.type = 'search';
    filter.placeholder = '篩選檔名或路徑，例如 .cs 或 Services/';
    filter.setAttribute('aria-label', '篩選檔案');
    var all = el('button', 'btn small-btn', '全選（目前顯示的）');
    var none = el('button', 'btn small-btn', '全不選');
    all.type = none.type = 'button';
    tools.appendChild(filter);
    tools.appendChild(all);
    tools.appendChild(none);
    dlg.appendChild(tools);

    var list = el('ul', 'folder-list');
    list.setAttribute('aria-label', '資料夾裡的檔案');
    var rows = usable.map(function (e, i) {
      var li = el('li');
      var label = el('label');
      var box = el('input');
      box.type = 'checkbox';
      box.checked = fits;
      label.appendChild(box);
      label.appendChild(el('span', 'path', e.path));
      label.appendChild(el('span', 'size', formatBytes(e.size)));
      li.appendChild(label);
      list.appendChild(li);
      return { entry: e, box: box, li: li, index: i };
    });
    dlg.appendChild(list);

    var treeLabel = el('label', 'folder-tree-opt');
    var treeBox = el('input');
    treeBox.type = 'checkbox';
    treeBox.checked = true;
    treeLabel.appendChild(treeBox);
    treeLabel.appendChild(el('span', '', '同時附上資料夾結構（所有檔案的路徑清單，讓模型知道整體架構）'));
    dlg.appendChild(treeLabel);

    var status = el('p', 'folder-status');
    status.setAttribute('role', 'status');
    dlg.appendChild(status);

    var actions = el('div', 'dlg-actions');
    var cancel = el('button', 'btn', '取消');
    var attach = el('button', 'btn primary', '附加');
    cancel.type = attach.type = 'button';
    actions.appendChild(cancel);
    actions.appendChild(attach);
    dlg.appendChild(actions);

    var treePaths = folder.entries.map(function (e) { return e.path; });
    var treeTokens = tokensForSize(folderTreeText(treePaths).length * 1.5);

    function update() {
      var picked = rows.filter(function (r) { return r.box.checked; });
      var tokens = picked.reduce(function (s, r) { return s + tokensForSize(r.entry.size); }, 0) + (treeBox.checked ? treeTokens : 0);
      var over = tokens > budget;
      status.textContent = '已選 ' + picked.length + ' 個檔案，約 ' + tokens.toLocaleString() + ' token；這個模型這次大約放得下 ' +
        Math.max(0, Math.round(budget)).toLocaleString() + ' token。' +
        (over ? '超過了：模型會讀不完或回答被截斷，請少選一些，或改用標示「專案開發用」的模型。' : '');
      status.classList.toggle('over', over);
      attach.disabled = !picked.length && !treeBox.checked;
      attach.textContent = '附加' + (picked.length ? ' ' + picked.length + ' 個檔案' : '');
    }

    filter.addEventListener('input', function () {
      var q = filter.value.trim().toLowerCase();
      rows.forEach(function (r) { r.li.hidden = !!q && r.entry.path.toLowerCase().indexOf(q) < 0; });
    });
    all.addEventListener('click', function () { rows.forEach(function (r) { if (!r.li.hidden) r.box.checked = true; }); update(); });
    none.addEventListener('click', function () { rows.forEach(function (r) { r.box.checked = false; }); update(); });
    list.addEventListener('change', update);
    treeBox.addEventListener('change', update);
    cancel.addEventListener('click', function () { dlg.close(); });

    var result = [];
    attach.addEventListener('click', function () {
      var picked = rows.filter(function (r) { return r.box.checked; }).map(function (r) { return r.entry; });
      attach.disabled = true;
      attach.textContent = '讀取中…';
      Promise.all(picked.map(function (e) {
        return e.file.text().then(function (text) { return { name: e.path, text: text, lang: langForPath(e.path) }; });
      })).then(function (files) {
        // 開頭有 NUL 的是二進位檔（副檔名看起來像文字而已）
        result = files.filter(function (f) { return f.text.slice(0, 2000).indexOf('\u0000') < 0; });
        if (treeBox.checked) {
          result.unshift({ name: folder.name + ' 的資料夾結構', text: folderTreeText(treePaths), lang: '' });
        }
        dlg.close();
      }, function (err) {
        status.textContent = '讀取失敗：' + err.message;
        status.classList.add('over');
        attach.disabled = false;
      });
    });
    dlg.addEventListener('close', function () { resolve(result); });

    update();
    if (!fits) {
      status.textContent = '整個資料夾約 ' + total.toLocaleString() + ' token，超過這個模型這次放得下的 ' +
        Math.max(0, Math.round(budget)).toLocaleString() + ' token，所以沒有預先勾選；請勾選和問題有關的檔案。';
    }
    dlg.showModal();
  });
}

function fileHandleAt(root, path, create) {
  var parts = path.split('/');
  var name = parts.pop();
  return parts.reduce(function (p, part) {
    return p.then(function (dir) { return dir.getDirectoryHandle(part, { create: create }); });
  }, Promise.resolve(root)).then(function (dir) { return dir.getFileHandle(name, { create: create }); });
}

/** 讀資料夾裡的一個文字檔；不存在時回傳 null。 */
/** 可以寫回的檔案，檔名對齊資料夾裡已有的路徑。 */
function filesToWrite(folder, files) {
  return alignToFolder(writableFiles(files), (folder.entries || []).map(function (e) { return e.path; }));
}

export function readFolderText(folder, path) {
  if (folder.sync) return syncRead(folder, path);
  return fileHandleAt(folder.handle, path, false).then(function (fh) { return fh.getFile(); }).then(function (f) { return f.text(); },
    function () { return null; });
}

var BACKUP_DIR = '.ailocal-backup';

/**
 * 自主模式用：不逐次詢問，直接把檔案寫回資料夾。覆寫前把原本的內容存到 .ailocal-backup/<時間>/ 底下。
 * 回傳 Promise<{ written: [檔名], created: [其中原本不存在的檔名], backup: 備份資料夾或空字串 }>。
 */
export function writeFilesDirect(folder, files) {
  files = filesToWrite(folder, files);
  if (folder.sync) {
    // 備份由 AiLocalSync 在那台電腦上做；先讀一次，內容相同就不寫，也取得寫回時要比對的雜湊
    var done = [];
    var fresh = [];
    return files.reduce(function (p, f) {
      return p.then(function () { return syncRead(folder, f.name); }).then(function (old) {
        if (old === f.code) return;
        return syncWrite(folder, f.name, f.code).then(function () { done.push(f.name); if (old == null) fresh.push(f.name); });
      });
    }, Promise.resolve()).then(function () { return { written: done, created: fresh, backup: done.length ? 'AiLocalSync 的 backups 資料夾' : '' }; });
  }
  var d = new Date();
  function two(n) { return (n < 10 ? '0' : '') + n; }
  var stamp = d.getFullYear() + two(d.getMonth() + 1) + two(d.getDate()) + '-' + two(d.getHours()) + two(d.getMinutes()) + two(d.getSeconds());
  var backup = '';
  var written = [];
  var created = [];
  var permission = folder.handle.requestPermission ? folder.handle.requestPermission({ mode: 'readwrite' }) : Promise.resolve('granted');
  return permission.then(function (state) {
    if (state !== 'granted') throw new Error('沒有取得寫入「' + folder.name + '」的權限');
    return files.reduce(function (p, f) {
      return p.then(function () { return readFolderText(folder, f.name); }).then(function (old) {
        if (old == null || old === f.code) return old;
        backup = BACKUP_DIR + '/' + stamp;
        return fileHandleAt(folder.handle, backup + '/' + f.name, true).then(function (fh) { return fh.createWritable(); })
          .then(function (w) { return w.write(old).then(function () { return w.close(); }); }).then(function () { return old; });
      }).then(function (old) {
        if (old === f.code) return;   // 內容沒變就不寫
        return fileHandleAt(folder.handle, f.name, true).then(function (fh) { return fh.createWritable(); })
          .then(function (w) { return w.write(f.code).then(function () { return w.close(); }); })
          .then(function () { written.push(f.name); if (old == null) created.push(f.name); });
      });
    }, Promise.resolve());
  }).then(function () { return { written: written, created: created, backup: backup }; });
}

/** 要開啟檢查的頁面：資料夾根目錄的 index.html，加上這次寫回的 HTML 檔（最多三個）。 */
export function findCheckPages(folder, writtenNames) {
  var pages = writtenNames.filter(function (n) { return /\.html?$/i.test(n) && n.indexOf(BACKUP_DIR) !== 0; });
  return readFolderText(folder, 'index.html').then(function (text) {
    if (text != null && pages.indexOf('index.html') < 0) pages.unshift('index.html');
    return pages.slice(0, 3);
  });
}

/**
 * 在沙箱 iframe 裡開啟資料夾中的一個 HTML 頁面，收集執行錯誤。
 * 沙箱沒有 allow-same-origin：頁面的腳本碰不到這個網站的資料（API Key、對話紀錄）。
 * 回傳 Promise<{ page, errors, missing, external, timedOut, empty }>。
 */
export function runPageCheck(folder, page, timeoutMs) {
  var token = 'chk' + Date.now() + Math.random().toString(36).slice(2);
  return buildCheckPage(page, function (p) { return readFolderText(folder, p); }, token, 1500).then(function (built) {
    return new Promise(function (resolve) {
      var frame = document.createElement('iframe');
      frame.setAttribute('sandbox', 'allow-scripts');
      frame.setAttribute('aria-hidden', 'true');
      frame.tabIndex = -1;
      frame.style.cssText = 'position:fixed;left:-10000px;top:0;width:1024px;height:768px;border:0;';
      var latest = null;
      var timer = setTimeout(function () { finish(true); }, timeoutMs || 10000);
      function onMessage(e) {
        if (e.source !== frame.contentWindow || !e.data || e.data.ailocalCheck !== token) return;
        latest = e.data;
        if (e.data.final) finish(false);
      }
      function finish(timedOut) {
        clearTimeout(timer);
        window.removeEventListener('message', onMessage);
        frame.remove();
        resolve({
          page: page,
          errors: latest ? latest.errors : [],
          missing: built.missing,
          external: built.external,
          timedOut: timedOut,
          text: latest ? latest.text : '',
          empty: !timedOut && !!latest && !latest.elements && !latest.text
        });
      }
      window.addEventListener('message', onMessage);
      frame.srcdoc = built.html;
      document.body.appendChild(frame);
    });
  }, function (err) {
    return { page: page, errors: [{ kind: 'error', message: err.message }], missing: [], external: [], timedOut: false, empty: false };
  });
}

/**
 * 把回答裡的檔案寫回資料夾：先列出每個檔案是新增還是覆寫，使用者勾選確認後才寫。
 * 要在按鈕的點擊事件裡呼叫（瀏覽器要求寫入權限時需要使用者的操作）。
 */
export function writeBack(folder, files) {
  files = filesToWrite(folder, files);
  if (!canWrite(folder) || !files.length) return Promise.resolve(0);
  var handle = folder.handle;

  function writeOne(f) {
    if (folder.sync) return syncWrite(folder, f.name, f.code);
    return fileHandleAt(handle, f.name, true).then(function (fh) { return fh.createWritable(); }).then(function (w) {
      return w.write(f.code).then(function () { return w.close(); });
    });
  }

  var permission = handle && handle.requestPermission ? handle.requestPermission({ mode: 'readwrite' }) : Promise.resolve('granted');
  return permission.then(function (state) {
    if (state !== 'granted') throw new Error('沒有取得寫入「' + folder.name + '」的權限');
    // 讀得到就是已經存在（AiLocalSync 的資料夾順便取得寫回時要比對的雜湊）
    return files.reduce(function (p, f) {
      return p.then(function (list) {
        return readFolderText(folder, f.name).then(function (old) { return list.concat([old != null]); });
      });
    }, Promise.resolve([]));
  }).then(function (exists) {
    return new Promise(function (resolve) {
      var dlg = openDialog('', '寫回資料夾：' + folder.name);
      dlg.appendChild(el('p', 'note', folder.sync ? '勾選的檔案會經由 AiLocalSync 寫進那台電腦的資料夾。標示「覆寫」的檔案會先由 AiLocalSync 備份再取代。'
        : '勾選的檔案會直接寫進你電腦上的這個資料夾。標示「覆寫」的檔案原本的內容會被取代，網頁無法復原；建議資料夾有版本控制（git）或先備份。'));
      var list = el('ul', 'folder-list');
      var rows = files.map(function (f, i) {
        var li = el('li');
        var label = el('label');
        var box = el('input');
        box.type = 'checkbox';
        box.checked = true;
        label.appendChild(box);
        label.appendChild(el('span', 'path', f.name + (f.inferred ? '（檔名是依前文推斷的）' : '')));
        label.appendChild(el('span', 'size ' + (exists[i] ? 'overwrite' : 'create'), exists[i] ? '覆寫' : '新增'));
        li.appendChild(label);
        list.appendChild(li);
        return { file: f, box: box };
      });
      dlg.appendChild(list);
      var status = el('p', 'folder-status');
      status.setAttribute('role', 'status');
      dlg.appendChild(status);
      var actions = el('div', 'dlg-actions');
      var cancel = el('button', 'btn', '取消');
      var write = el('button', 'btn primary', '寫入');
      cancel.type = write.type = 'button';
      actions.appendChild(cancel);
      actions.appendChild(write);
      dlg.appendChild(actions);

      var written = 0;
      cancel.addEventListener('click', function () { dlg.close(); });
      write.addEventListener('click', function () {
        var picked = rows.filter(function (r) { return r.box.checked; }).map(function (r) { return r.file; });
        if (!picked.length) { dlg.close(); return; }
        write.disabled = cancel.disabled = true;
        status.classList.remove('over');
        status.textContent = '寫入中…';
        // 一個一個寫：其中一個失敗時知道已經寫了哪些
        picked.reduce(function (p, f) {
          return p.then(function () {
            return writeOne(f).then(function () { written++; });
          });
        }, Promise.resolve()).then(function () {
          status.textContent = '✔ 已寫入 ' + written + ' 個檔案。';
          cancel.textContent = '關閉';
          cancel.disabled = false;
          write.hidden = true;
        }, function (err) {
          status.textContent = '寫入失敗（已寫入 ' + written + ' 個）：' + err.message;
          status.classList.add('over');
          cancel.disabled = false;
          write.disabled = false;
        });
      });
      dlg.addEventListener('close', function () { resolve(written); });
      dlg.showModal();
    });
  });
}
