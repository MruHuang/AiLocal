// 代理模式：模型用工具自己看資料夾、讀檔、改檔、執行檢查（桌面版與 AiLocalSync 開放的資料夾）。
// 純函式（路徑整理、替換、清單）在 chat-core.js；這裡負責實際讀寫與檢查。
import { syncRead, syncWrite, syncChecksInfo, syncRunChecks, syncAppInfo, syncStartApp } from './sync-folder.js';
import { findCheckPages, runPageCheck } from './folder.js';
import {
  serverErrorNote, cleanToolPath, resolveToolPath, folderTree, sliceLines, applyEdit, grepLines, folderSkipReason,
  checkProblems, unmetExpectations, planSyncChecks, syncCheckProblems, syncCheckSummary, stackAdvice, compiledProjectNote
} from './chat-core.js';

function tool(name, description, properties, required) {
  return { type: 'function', function: { name: name, description: description, parameters: { type: 'object', properties: properties, required: required || [] } } };
}

var PATH = { type: 'string', description: '相對於專案資料夾的路徑，例如 src/app.js' };

/** 給模型的工具。canRun：這個資料夾可以執行檢查（建置、測試、開啟頁面）。 */
export function agentTools(canRun) {
  var tools = [
    tool('list_files', '列出專案資料夾裡的檔案（路徑與大小）。', { path: { type: 'string', description: '只列這個子資料夾；省略就是整個專案' } }),
    tool('read_file', '讀取一個文字檔的內容。檔案很長時只回傳一段，可以用 start_line 接著讀。',
      { path: PATH, start_line: { type: 'integer', description: '從第幾行開始讀（預設 1）' } }, ['path']),
    tool('search_text', '在專案的所有文字檔裡找一段文字（不分大小寫），回傳「路徑:行號: 內容」。', { query: { type: 'string', description: '要找的文字' } }, ['query']),
    tool('edit_file', '修改既有的檔案：把 old_text 換成 new_text。old_text 必須和檔案裡的文字完全相同，而且只出現一次。小幅修改請用這個。',
      { path: PATH, old_text: { type: 'string', description: '要被換掉的原文（含縮排）' }, new_text: { type: 'string', description: '換上去的內容' } }, ['path', 'old_text', 'new_text']),
    tool('write_file', '建立新檔案，或用完整的新內容覆寫整個檔案（原本的內容會自動備份）。',
      { path: PATH, content: { type: 'string', description: '檔案的完整內容' } }, ['path', 'content'])
  ];
  if (canRun) tools.push(tool('run_checks', '執行專案的檢查（建置、測試、啟動伺服器、開啟網頁看有沒有錯誤），回傳結果。改完檔案後呼叫它確認。', {}));
  return tools;
}

/** 加在系統提示後面的說明：資料夾名稱、檔案清單、工作方式。maxTree：清單最多列幾個檔案（上下文小的模型列少一點）。 */
export function agentPrompt(folder, canRun, maxTree) {
  var compiled = compiledProjectNote(folder.entries.map(function (e) { return e.path; }));
  return '你現在可以用工具直接操作使用者電腦上的專案資料夾「' + folder.sync.root + '」' +
    (folder.sync.localPath ? '（位置：' + folder.sync.localPath + '；使用者問檔案在哪裡時，用這個位置加上相對路徑回答）' : '') + '。工作方式：\n' +
    '1. 需要知道程式內容時，用 read_file 讀檔（不確定在哪裡就用 search_text 或 list_files），不要猜，也不要請使用者貼程式碼。\n' +
    '2. 要建立或修改檔案時，一定要呼叫 edit_file（小幅修改）或 write_file（新檔案、整個重寫）；只把內容貼在回答裡，檔案不會被建立。沒有呼叫工具就不可以說「已建立」或「已修改」。修改既有檔案前一定要先 read_file。\n' +
    (canRun ? '3. 改完後呼叫 run_checks 確認；有錯誤就繼續修，直到通過。\n' : '') +
    (canRun ? '4' : '3') + '. 全部完成後，用繁體中文簡短說明你改了哪些檔案、做了什麼；不用重貼整個檔案。\n' +
    '只是問問題（不需要改檔）時，讀完需要的檔案後直接回答。\n\n' +
    '同樣的工具、同樣的參數不要重複呼叫，結果不會變。\n\n' +
    (compiled ? compiled + '\n\n' : canRun && folder.sync.allowRun && folder.sync.app ? stackAdvice(folder.sync.app) + '\n\n' : '') +
    '專案目前的檔案：\n' + folderTree(folder.entries, '', maxTree || 200);
}

/**
 * 一次回答用的工作階段。opts：{ maxChars（一次讀檔最多回傳幾個字元）, expect（通過條件）, url（檢查網址）, signal, onStep(step) }。
 * call(name, args) 執行一個工具並回傳給模型的文字；dirty 表示改過檔案後還沒檢查。
 */
export function createAgentSession(folder, opts) {
  var cache = {};       // path → 目前的內容（這一輪讀過或寫過的）
  var written = [];
  var session = { dirty: false, written: written, checked: false, repeats: 0 };
  var lastCall = '';

  function paths() { return folder.entries.map(function (e) { return e.path; }); }

  function step(kind, label, path) {
    var s = { type: 'tool', kind: kind, label: label };
    if (path) s.path = path;
    opts.onStep(s);
    return s;
  }

  function read(path) {
    if (cache[path] !== undefined) return Promise.resolve(cache[path]);
    return syncRead(folder, path).then(function (text) {
      if (text != null) cache[path] = text;
      return text;
    });
  }

  function save(path, content, existed) {
    return syncWrite(folder, path, content).then(function () {
      cache[path] = content;
      if (written.indexOf(path) < 0) written.push(path);
      session.dirty = true;
      if (!existed) folder.entries.push({ path: path, size: content.length, file: { text: function () { return Promise.resolve(cache[path]); } } });
      else folder.entries.forEach(function (e) { if (e.path === path) e.size = content.length; });
    });
  }

  function notFound(path) {
    var name = String(path).split('/').pop().toLowerCase();
    var near = paths().filter(function (p) { return p.toLowerCase().indexOf(name.replace(/\.[^.]*$/, '')) >= 0; }).slice(0, 5);
    return '找不到檔案「' + path + '」。' + (near.length ? '相近的檔案：' + near.join('、') + '。' : '請用 list_files 看有哪些檔案。');
  }

  var handlers = {
    list_files: function (args) {
      step('list', '📂 看檔案清單' + (args.path ? '：' + args.path : ''));
      return Promise.resolve(folderTree(folder.entries, args.path, opts.maxList || 300));
    },
    read_file: function (args) {
      var path = resolveToolPath(args.path, paths());
      var s = step('read', '📄 讀取 ' + (path || args.path), path);
      if (!path) { s.error = '找不到'; return Promise.resolve(notFound(args.path)); }
      var entry = folder.entries.filter(function (e) { return e.path === path; })[0];
      var skip = entry && cache[path] === undefined ? folderSkipReason(path, entry.size) : '';
      if (skip === '不是文字檔') { s.error = skip; return Promise.resolve('「' + path + '」不是文字檔，無法讀取。'); }
      return read(path).then(function (text) {
        if (text == null) { s.error = '找不到'; return notFound(path); }
        var part = sliceLines(text, args.start_line, opts.maxChars);
        var head = '檔案 ' + path + '（共 ' + part.total + ' 行' + (part.from > 1 || part.more ? '，以下是第 ' + part.from + '～' + part.to + ' 行' : '') + '）：\n';
        return head + part.text + (part.more ? '\n…（後面還有，要看請用 read_file 並把 start_line 設成 ' + (part.to + 1) + '）' : '');
      });
    },
    search_text: function (args) {
      var query = String(args.query || '').trim();
      var s = step('search', '🔎 在專案裡找「' + query + '」');
      if (!query) { s.error = '沒有關鍵字'; return Promise.resolve('請提供要找的文字。'); }
      var files = folder.entries.filter(function (e) { return !folderSkipReason(e.path, e.size); }).slice(0, 400);
      var hits = [];
      return files.reduce(function (p, e) {
        return p.then(function () {
          if (hits.length >= 40 || (opts.signal && opts.signal.aborted)) return;
          return read(e.path).then(function (text) {
            if (text != null) hits = hits.concat(grepLines(e.path, text, query, 40 - hits.length));
          }, function () { /* 讀不到的檔案略過 */ });
        });
      }, Promise.resolve()).then(function () {
        s.label += '（' + hits.length + (hits.length >= 40 ? '+' : '') + ' 筆）';
        return hits.length ? hits.join('\n') + (hits.length >= 40 ? '\n…（只列出前 40 筆）' : '') : '沒有找到「' + query + '」。';
      });
    },
    edit_file: function (args) {
      var path = resolveToolPath(args.path, paths());
      var s = step('write', '✏️ 修改 ' + (path || args.path), path);
      if (!path) { s.error = '找不到'; return Promise.resolve(notFound(args.path) + '要建立新檔案請用 write_file。'); }
      return read(path).then(function (text) {
        if (text == null) { s.error = '找不到'; return notFound(path); }
        var r = applyEdit(text, args.old_text, args.new_text);
        if (!r.ok) { s.error = '沒有修改'; return '沒有修改 ' + path + '：' + r.error; }
        if (r.text === text) { s.error = '內容相同'; return path + ' 的內容沒有變（new_text 和 old_text 相同）。'; }
        return save(path, r.text, true).then(function () { return '已修改 ' + path + '。'; });
      });
    },
    write_file: function (args) {
      var clean = cleanToolPath(args.path);
      var path = resolveToolPath(args.path, paths()) || clean;
      var existed = paths().indexOf(path) >= 0;
      var s = step('write', (existed ? '💾 覆寫 ' : '🆕 建立 ') + (path || String(args.path)), path);
      if (!path) { s.error = '路徑不合法'; return Promise.resolve('路徑不合法：「' + args.path + '」。請用相對於專案資料夾的路徑，例如 src/app.js。'); }
      if (typeof args.content !== 'string') { s.error = '沒有內容'; return Promise.resolve('缺少 content（檔案的完整內容）。'); }
      // 覆寫前先讀一次：工具端用它確認檔案沒有被別人改過，也順便備份
      return (existed ? read(path) : Promise.resolve(null)).then(function (old) {
        if (old === args.content) { s.error = '內容相同'; return path + ' 的內容和原本相同，沒有寫入。'; }
        return save(path, args.content, existed).then(function () {
          return (existed ? '已覆寫 ' : '已建立 ') + path + '（' + args.content.split('\n').length + ' 行）。';
        });
      });
    },
    run_checks: function () {
      var s = step('check', '🧪 執行檢查');
      return session.check().then(function (r) {
        s.label += r.ran ? (r.ok ? '：通過' : '：有問題') : '：沒有可以執行的檢查';
        if (r.ran && !r.ok) s.error = '未通過';
        return r.ok ? (r.ran ? '檢查全部通過：' + r.summary : r.text) : '檢查發現問題：\n' + r.text;
      });
    }
  };

  /** 檢查：靜態網頁在沙箱裡開啟；資料夾允許執行時再跑建置、測試、檢查網址。回傳 { ok, ran, text, summary }。 */
  /** 需要伺服器的專案：啟動（改過程式就重新啟動）後回傳 { url }；失敗時回傳 { problem }。不是這種專案時回傳 null。 */
  function ensureApp() {
    var sync = folder.sync;
    if (!sync.allowRun || !sync.app) return Promise.resolve(null);
    return syncAppInfo(folder).then(function (app) {
      if (!app || !app.start) return null;
      if (app.running && app.url && !session.dirty) return { url: app.url };
      var s = step('run', '▶ 啟動專案（' + app.start.command + '）');
      return syncStartApp(folder, opts.signal, function (text) { s.label = '⬇ ' + text; opts.onStep(null); }).then(function (r) {
        if (opts.onApp) opts.onApp();
        if (r.running) {
          s.label = '▶ 已啟動專案：' + r.url;
          return { url: r.url, note: r.message && r.message !== '已啟動' ? r.message : '' };
        }
        s.label = '▶ 啟動專案';
        s.error = '沒有成功';
        return { problem: '啟動專案（' + (r.command || app.start.command) + '）沒有成功：' + (r.message || '') + (r.output ? '\n```\n' + r.output + '\n```' : '') };
      }, function (err) {
        if (err.name === 'AbortError') throw err;
        if (opts.onApp) opts.onApp();
        s.error = '沒有成功';
        return { problem: '啟動專案沒有成功：' + err.message };
      });
    });
  }

  session.check = function () {
    return ensureApp().then(function (app) {
      if (app && app.problem) {
        session.dirty = false;
        session.checked = true;
        return { ok: false, ran: true, summary: '啟動專案', text: app.problem };
      }
      // 有伺服器的專案：頁面要從伺服器開（沙箱裡的 fetch 連不到 API），所以不做沙箱頁面檢查
      return (app ? Promise.resolve([]) : findCheckPages(folder, written)).then(function (pages) { return checkWith(pages, app); });
    });
  };

  function checkWith(pages, app) {
    return Promise.resolve(pages).then(function (pages) {
      return pages.reduce(function (p, page) {
        return p.then(function (results) { return runPageCheck(folder, page).then(function (r) { return results.concat([r]); }); });
      }, Promise.resolve([])).then(function (results) {
        if (opts.expect && results.length && !results[0].timedOut) results[0].unmet = unmetExpectations(results[0].text, opts.expect);
        var problems = [checkProblems(results)];
        var did = pages.length ? ['開啟 ' + pages.join('、')] : [];
        if (app) did.push('啟動專案 ' + app.url);
        return syncChecksInfo(folder).then(function (info) {
          var plan = planSyncChecks(info, opts.url || (app && app.url));
          if (!plan.length) return;
          return syncRunChecks(folder, plan, opts.signal).then(function (res) {
            problems.push(syncCheckProblems(res.results, pages.length ? '' : opts.expect));
            did.push(syncCheckSummary(res.results));
          });
        }).then(function () {
          // 伺服器印出的錯誤：同一份只報一次（程式沒改就不會重新啟動，舊的錯誤訊息還在）
          if (!app) return;
          return syncAppInfo(folder).then(function (info) {
            var note = serverErrorNote(info && info.stderr);
            if (!note || note === session.stderrNote) return;
            session.stderrNote = note;
            problems.push(note);
          });
        }).then(function () {
          session.dirty = false;
          session.checked = true;
          var all = problems.filter(Boolean).join('\n\n');
          if (!did.length) return { ok: true, ran: false, summary: '', text: '這個專案沒有可以自動執行的檢查（沒有 index.html，也沒有找到建置或測試的指令）。' };
          return { ok: !all, ran: true, summary: did.join('；'), text: all };
        });
      });
    });
  }

  session.call = function (name, args) {
    var h = handlers[name];
    if (!h) return Promise.resolve('沒有「' + name + '」這個工具。');
    // 模型有時會一直用同樣的參數呼叫同一個工具：第二次起不再執行，直接告訴它
    var key = name + ' ' + JSON.stringify(args || {});
    if (key === lastCall && name !== 'run_checks') {
      session.repeats++;
      opts.onStep({ type: 'tool', kind: 'repeat', label: '↻ 重複呼叫 ' + name, error: '已略過' });
      return Promise.resolve('你剛才已經用同樣的參數呼叫過 ' + name + '，結果和上一次相同，不會再執行。請用已經拿到的資訊繼續：需要別的資料就換一個工具或參數，否則直接回答使用者。');
    }
    lastCall = key;
    session.repeats = 0;
    return h(args || {}).catch(function (err) {
      if (err.name === 'AbortError') throw err;
      opts.onStep({ type: 'tool', kind: 'error', label: '⚠ ' + name + ' 失敗', error: err.message });
      return name + ' 執行失敗：' + err.message;
    });
  };

  return session;
}
