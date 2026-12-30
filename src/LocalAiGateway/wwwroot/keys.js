// API Key 管理頁：只在伺服器本機（localhost）能用。請求一律打目前開啟的網址，不帶 Key。
import { copyText, markNav } from './common.js';

var rowsEl = document.getElementById('rows');
var summaryEl = document.getElementById('summary');
var newNoteEl = document.getElementById('newNote');
var newResultEl = document.getElementById('newResult');
var state = { keys: [], shown: {}, fresh: 0 };

function call(method, path, body) {
  return fetch('/gateway/keys' + path, {
    method: method,
    cache: 'no-store',
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined
  }).then(function (res) {
    return res.text().then(function (text) {
      var data = null;
      try { data = text ? JSON.parse(text) : null; } catch (e) { /* 不是 JSON */ }
      if (!res.ok) {
        var err = new Error((data && data.error && (data.error.message || data.error)) || '伺服器回應 ' + res.status);
        err.status = res.status;
        throw err;
      }
      return data;
    });
  });
}

function el(tag, props, children) {
  var node = document.createElement(tag);
  Object.keys(props || {}).forEach(function (k) {
    if (k === 'text') node.textContent = props[k];
    else if (k === 'class') node.className = props[k];
    else node.setAttribute(k, props[k]);
  });
  (children || []).forEach(function (c) { node.appendChild(c); });
  return node;
}

function mask(key) {
  return key.length > 16 ? key.slice(0, 12) + '…' + key.slice(-4) : '…';
}

function when(iso) {
  if (!iso) return '';
  var d = new Date(iso);
  if (isNaN(d)) return '';
  function p(n) { return (n < 10 ? '0' : '') + n; }
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function flash(button, text) {
  var old = button.textContent;
  button.textContent = text;
  setTimeout(function () { button.textContent = old; }, 1500);
}

function row(item) {
  var note = el('input', { type: 'text', maxlength: '200', value: item.note || '', 'aria-label': '第 ' + item.number + ' 組 Key 給誰用', placeholder: '還沒寫備註' });
  var save = el('button', { type: 'button', class: 'btn small', text: '儲存備註' });
  save.hidden = true;
  note.addEventListener('input', function () { save.hidden = note.value.trim() === (item.note || ''); });
  function saveNote() {
    if (save.hidden) return;
    save.disabled = true;
    call('PUT', '/' + item.number, { note: note.value }).then(function () {
      item.note = note.value.trim();
      note.value = item.note;
      save.hidden = true;
      summaryEl.textContent = '第 ' + item.number + ' 組的備註已儲存';
    }).catch(function (e) { summaryEl.textContent = '備註沒有存成功：' + e.message; })
      .then(function () { save.disabled = false; });
  }
  save.addEventListener('click', saveNote);
  note.addEventListener('keydown', function (e) { if (e.key === 'Enter') { e.preventDefault(); saveNote(); } });

  var code = el('code', { text: state.shown[item.number] ? item.key : mask(item.key) });
  var show = el('button', { type: 'button', class: 'btn small', text: state.shown[item.number] ? '隱藏' : '顯示', 'aria-pressed': state.shown[item.number] ? 'true' : 'false' });
  show.addEventListener('click', function () {
    state.shown[item.number] = !state.shown[item.number];
    code.textContent = state.shown[item.number] ? item.key : mask(item.key);
    show.textContent = state.shown[item.number] ? '隱藏' : '顯示';
    show.setAttribute('aria-pressed', state.shown[item.number] ? 'true' : 'false');
  });
  var copy = el('button', { type: 'button', class: 'btn small', text: '複製' });
  copy.addEventListener('click', function () {
    copyText(item.key).then(function () { flash(copy, '已複製'); }, function () { flash(copy, '複製失敗'); });
  });

  var off = el('button', { type: 'button', class: 'btn small danger', text: '停用' });
  off.addEventListener('click', function () {
    var who = item.note ? '（' + item.note + '）' : '';
    if (!confirm('停用第 ' + item.number + ' 組 Key' + who + '？\n\n停用後立刻不能用，而且無法復原。')) return;
    off.disabled = true;
    call('DELETE', '/' + item.number).then(function () {
      summaryEl.textContent = '第 ' + item.number + ' 組已停用';
      return load(true);
    }).catch(function (e) { summaryEl.textContent = '停用失敗：' + e.message; off.disabled = false; });
  });

  var created = when(item.createdAt);
  var noteCell = el('td', {}, [note, save]);
  if (created) noteCell.appendChild(el('div', { class: 'note', text: '建立於 ' + created }));
  var tr = el('tr', {}, [
    el('td', { text: String(item.number) }),
    noteCell,
    el('td', { class: 'key-cell' }, [code, el('div', { class: 'key-actions' }, [show, copy])]),
    el('td', { text: when(item.lastUsedAt) || '（這次啟動後還沒用過）' }),
    el('td', {}, [off])
  ]);
  if (item.number === state.fresh) tr.className = 'fresh';
  return tr;
}

function render(keepSummary) {
  rowsEl.textContent = '';
  state.keys.forEach(function (k) { rowsEl.appendChild(row(k)); });
  if (!state.keys.length) {
    rowsEl.appendChild(el('tr', {}, [el('td', { colspan: '5', text: '還沒有任何 Key。其他電腦要連進來之前，先在上面產生一組。' })]));
  }
  if (!keepSummary) {
    var blank = state.keys.filter(function (k) { return !k.note; }).length;
    summaryEl.textContent = '共 ' + state.keys.length + ' 組' + (blank ? '，其中 ' + blank + ' 組還沒寫備註' : '');
  }
}

function load(keepSummary) {
  return call('GET', '').then(function (data) {
    state.keys = (data && data.keys) || [];
    document.getElementById('manage').hidden = false;
    document.getElementById('blocked').hidden = true;
    render(keepSummary);
  }).catch(function (e) {
    document.getElementById('manage').hidden = true;
    document.getElementById('blocked').hidden = false;
    document.getElementById('blockedText').textContent = e.status === 403 || e.status === 401
      ? '這一頁只能在伺服器這台電腦上使用：請在伺服器上開啟 http://localhost:8686/keys.html。從其他電腦、區網位址或外網網址都不能查看或變更 Key。'
      : e.status === 404
        ? '伺服器的版本還沒有這個功能，請先更新伺服器。'
        : '讀不到 Key 清單：' + e.message;
  });
}

document.getElementById('formNew').addEventListener('submit', function (e) {
  e.preventDefault();
  var button = document.getElementById('btnNew');
  button.disabled = true;
  newResultEl.textContent = '';
  call('POST', '', { note: newNoteEl.value }).then(function (item) {
    state.fresh = item.number;
    state.shown[item.number] = true;
    newNoteEl.value = '';
    newResultEl.textContent = '已產生第 ' + item.number + ' 組，在下面的清單（已顯示完整內容，可以直接複製）。';
    return load();
  }).catch(function (err) { newResultEl.textContent = '沒有產生：' + err.message; })
    .then(function () { button.disabled = false; });
});

markNav();
load();
