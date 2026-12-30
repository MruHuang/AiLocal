import {
  loadSettings, apiUrl, apiHeaders, fetchJson, httpError, loadCatalog, loadModelInfo, hasCap, isChatModel,
  pickModel, modelLabel, copyText, formatBytes, formatSeconds, markNav
} from './common.js';
import { isDesktop, desktopCall } from './desktop.js';

var API = '/gateway/travel';
var JOB_NAMES = { analyze: 'AI 看畫面', plan: '產生剪輯腳本', render: '輸出影片', 'import': '從資料夾匯入' };
var STATUS_NAMES = { queued: '排隊中', running: '處理中', done: '完成', error: '失敗', canceled: '已取消' };
var TRANSITION_SECONDS = { crossfade: 0.5, fadeblack: 0.35, none: 0 };
var AUDIO_EXT = /\.(mp3|m4a|aac|wav|flac|ogg|opus)$/i;

var state = {
  settings: loadSettings(),
  catalog: { models: [] },
  models: [],
  env: null,
  projects: [],
  project: null,
  draft: null,
  dirty: false,
  pollTimer: 0,
  saveTimer: 0,
  uploading: false,
  clipSig: ''
};
var els = {};

function byId(id) { return document.getElementById(id); }

function el(tag, className, text) {
  var e = document.createElement(tag);
  if (className) e.className = className;
  if (text !== undefined && text !== null) e.textContent = text;
  return e;
}

function button(text, className, label, onClick) {
  var b = el('button', 'btn ' + (className || ''), text);
  b.type = 'button';
  if (label) b.setAttribute('aria-label', label);
  b.addEventListener('click', onClick);
  return b;
}

function media(p, path, download) {
  return apiUrl(state.settings, '/travel-media/' + p.id + '/' + path + '?t=' + encodeURIComponent(p.mediaToken) +
    (download ? '&download=1' : ''));
}

function api(path, options) {
  return fetchJson(state.settings, API + path, options);
}

function showError(err) {
  alert(err.message || String(err));
}

function busy() {
  return !!(state.project && state.project.busy) || state.uploading;
}

function clonePlan(plan) {
  var p = plan ? JSON.parse(JSON.stringify(plan)) : null;
  return p || { title: '', segments: [], description: '', hashtags: [], source: 'manual' };
}

function clipById(id) {
  return (state.project.clips || []).find(function (c) { return c.id === id; }) || null;
}

function fmtNum(v, digits) {
  return Number(v || 0).toFixed(digits === undefined ? 1 : digits).replace(/\.0+$/, '');
}

function localTime(iso) {
  if (!iso) return '';
  var d = new Date(iso);
  return isNaN(d) ? '' : d.toLocaleString('zh-TW', { hour12: false });
}

// ---------- 環境與模型 ----------

function loadEnv() {
  return api('/status').then(function (s) {
    state.env = s;
    var lines = [];
    if (!s.available) {
      lines.push('⚠ ' + s.message);
    } else {
      var v = /ffmpeg version (\S+)/.exec(s.version || '');
      lines.push('FFmpeg ' + (v ? v[1].slice(0, 24) : '已安裝'));
      lines.push(s.nvenc ? '編碼：NVIDIA 硬體加速' : '編碼：CPU（較慢）');
      if (!s.font) lines.push('⚠ 找不到中文字型，影片不會有字幕');
    }
    lines.push('可用空間：' + s.freeGB + ' GB');
    els.envStatus.textContent = lines.join('\n');
  }).catch(function (err) {
    state.env = { available: false };
    els.envStatus.textContent = '';
    els.envStatus.appendChild(document.createTextNode(err.message + ' '));
    if (err.status === 401) {
      var a = el('a', '', '前往設定');
      a.href = 'index.html#settings';
      els.envStatus.appendChild(a);
    }
  });
}

function loadModels() {
  return Promise.all([loadModelInfo(state.settings), loadCatalog(state.settings)]).then(function (r) {
    state.models = r[0].filter(isChatModel).sort(function (a, b) { return a.name.localeCompare(b.name); });
    state.catalog = r[1];
  }).catch(function () {
    state.models = [];
  });
}

function fillModelSelect(select, models, value, emptyLabel) {
  select.innerHTML = '';
  if (emptyLabel) select.appendChild(new Option(emptyLabel, ''));
  models.forEach(function (m) { select.appendChild(new Option(modelLabel(state.catalog, m.name), m.name)); });
  if (value && !models.some(function (m) { return m.name === value; })) {
    select.appendChild(new Option(value + '（伺服器上沒有）', value));
  }
  select.value = value;
}

// ---------- 專案清單 ----------

function loadProjects() {
  return api('/projects').then(function (list) {
    state.projects = list || [];
    renderProjectList();
  });
}

function renderProjectList() {
  els.projectList.innerHTML = '';
  state.projects.forEach(function (p) {
    var li = el('li', state.project && state.project.id === p.id ? 'active' : '');
    li.tabIndex = 0;
    var t = el('span', 'title', (p.busy ? '⏳ ' : '') + p.title);
    t.title = p.clipCount + ' 個素材、' + p.outputCount + ' 部影片';
    li.appendChild(t);
    li.addEventListener('click', function () { selectProject(p.id); });
    li.addEventListener('keydown', function (e) { if (e.key === 'Enter') selectProject(p.id); });
    els.projectList.appendChild(li);
  });
}

function createProject() {
  var d = new Date();
  var title = '旅行 ' + d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  api('/projects', { method: 'POST', body: { title: title } }).then(function (p) {
    return loadProjects().then(function () { openProject(p); });
  }).catch(showError);
}

function selectProject(id) {
  if (state.dirty && state.project && state.project.id !== id && !confirm('腳本有尚未儲存的修改，確定要切換專案？')) return;
  api('/projects/' + id).then(openProject).catch(showError);
}

function openProject(p) {
  stopPoll();
  state.project = p;
  state.draft = clonePlan(p.plan);
  state.dirty = false;
  state.clipSig = '';
  history.replaceState(null, '', '#p=' + p.id);
  renderProjectList();
  renderAll();
}

// ---------- 畫面 ----------

function renderAll() {
  var p = state.project;
  els.emptyState.hidden = !!p;
  els.editor.hidden = !p;
  if (!p) return;
  els.txtTitle.value = p.title;
  renderClips(true);
  renderMusic();
  renderSettings();
  renderJob();
  renderPlan();
  renderOutputs();
  updateButtons();
  if (p.busy) startPoll();
}

function clipSignature(p) {
  return (p.clips || []).map(function (c) {
    return c.id + ':' + c.frames.filter(function (f) { return f.desc !== null && f.desc !== undefined; }).length + ':' + (c.summary || '');
  }).join('|');
}

function renderClips(force) {
  var p = state.project;
  var sig = clipSignature(p);
  if (!force && sig === state.clipSig) return;
  state.clipSig = sig;

  var videos = p.clips.filter(function (c) { return c.kind === 'video'; });
  var total = videos.reduce(function (s, c) { return s + c.duration; }, 0);
  els.clipSummary.textContent = p.clips.length
    ? '（' + videos.length + ' 段影片、' + (p.clips.length - videos.length) + ' 張照片，影片共 ' + formatSeconds(total) + '）'
    : '';

  els.clipGrid.innerHTML = '';
  p.clips.forEach(function (c) {
    var li = el('li', 'clip');
    if (c.thumb) {
      var img = el('img', 'thumb');
      img.src = media(p, c.thumb);
      img.alt = c.originalName;
      img.loading = 'lazy';
      li.appendChild(img);
    }
    var badges = el('div', 'badges');
    badges.appendChild(el('span', 'badge', c.kind === 'video' ? formatSeconds(c.duration) : '照片'));
    if (c.height > c.width) badges.appendChild(el('span', 'badge', '直式'));
    if (c.hdr) badges.appendChild(el('span', 'badge', 'HDR'));
    if (c.kind === 'video' && !c.hasAudio) badges.appendChild(el('span', 'badge', '無聲'));
    li.appendChild(badges);

    li.appendChild(el('div', 'clip-name', c.originalName));
    var meta = [c.width + '×' + c.height, formatBytes(c.size)];
    if (c.takenAt) meta.push(localTime(c.takenAt));
    li.appendChild(el('div', 'muted small', meta.join(' · ')));

    var analyzed = c.frames.filter(function (f) { return f.desc !== null && f.desc !== undefined; });
    if (c.summary) li.appendChild(el('div', 'summary', c.summary));
    else li.appendChild(el('div', 'muted small', analyzed.length ? '' : '尚未經 AI 分析'));

    if (analyzed.length) {
      var det = el('details', 'frames');
      det.appendChild(el('summary', '', 'AI 看到的畫面（' + analyzed.length + '）'));
      var ul = el('ul', 'frame-list');
      c.frames.forEach(function (f) {
        if (f.desc === null || f.desc === undefined) return;
        var fi = el('li');
        var fimg = el('img');
        fimg.src = media(p, f.file);
        fimg.alt = f.desc;
        fimg.loading = 'lazy';
        fi.appendChild(fimg);
        var info = el('div');
        info.appendChild(el('strong', '', (c.kind === 'video' ? formatSeconds(f.t) + ' · ' : '') + '分數 ' + f.score));
        info.appendChild(el('div', '', f.desc));
        if (f.tags && f.tags.length) info.appendChild(el('div', 'muted small', f.tags.join('、')));
        fi.appendChild(info);
        ul.appendChild(fi);
      });
      det.appendChild(ul);
      li.appendChild(det);
    }

    li.appendChild(button('刪除', 'small-btn', '刪除素材 ' + c.originalName, function () {
      if (!confirm('刪除「' + c.originalName + '」？腳本中用到它的片段也會一併移除。')) return;
      api('/projects/' + p.id + '/clips/' + c.id, { method: 'DELETE' }).then(reloadProject).catch(showError);
    }));
    els.clipGrid.appendChild(li);
  });

  // 加入片段的下拉選單
  els.selAddClip.innerHTML = '';
  p.clips.forEach(function (c) {
    els.selAddClip.appendChild(new Option((c.kind === 'video' ? '🎬 ' : '🖼 ') + c.originalName, c.id));
  });
}

function renderMusic() {
  var m = state.project.music;
  els.musicInfo.textContent = m ? m.originalName + '（' + formatSeconds(m.duration) + '）' : '未選擇';
  els.btnRemoveMusic.hidden = !m;
}

function renderSettings() {
  var s = state.project.settings;
  var f = els.settingsForm.elements;
  f.aspect.value = s.aspect;
  f.targetSeconds.value = s.targetSeconds;
  f.style.value = s.style;
  f.transition.value = s.transition;
  f.fitMode.value = s.fitMode;
  f.quality.value = s.quality || 'standard';
  f.photoSeconds.value = s.photoSeconds;
  f.originalVolume.value = s.originalVolume;
  f.musicVolume.value = s.musicVolume;
  f.captions.checked = s.captions;
  f.showTitle.checked = s.showTitle;
  f.keepOriginalAudio.checked = s.keepOriginalAudio;

  var visionModels = state.models.filter(function (m) { return !m.capabilities || hasCap(m, 'vision'); });
  var vision = s.visionModel || pickModel(visionModels, state.catalog, '', ['main', 'general', 'coder-max']);
  fillModelSelect(els.selVision, visionModels, vision, visionModels.length ? '' : '（伺服器上沒有看得懂圖片的模型）');
  if (!visionModels.length) els.selVision.value = '';

  // 新專案預設用主力模型寫腳本；選「不用 AI」則依畫面分數自動挑選
  var text = s.textModel || (state.project.plan ? '' : pickModel(state.models, state.catalog, '', ['main', 'general']));
  fillModelSelect(els.selText, state.models, text, '不用 AI（依畫面分數自動挑選）');
}

function readSettingsForm() {
  var f = els.settingsForm.elements;
  return {
    aspect: f.aspect.value,
    targetSeconds: Number(f.targetSeconds.value) || 60,
    style: f.style.value,
    transition: f.transition.value,
    fitMode: f.fitMode.value,
    quality: f.quality.value,
    photoSeconds: Number(f.photoSeconds.value) || 3.5,
    originalVolume: Number(f.originalVolume.value),
    musicVolume: Number(f.musicVolume.value),
    captions: f.captions.checked,
    showTitle: f.showTitle.checked,
    keepOriginalAudio: f.keepOriginalAudio.checked,
    visionModel: f.visionModel.value,
    textModel: f.textModel.value
  };
}

function saveSettingsNow() {
  clearTimeout(state.saveTimer);
  state.saveTimer = 0;
  var p = state.project;
  if (!p || p.busy) return Promise.resolve();
  return api('/projects/' + p.id, { method: 'PATCH', body: { settings: readSettingsForm() } }).then(function (resp) {
    p.settings = resp.settings;
    els.settingsNote.textContent = '設定已儲存';
    renderPlanInfo();
  }).catch(function (err) {
    els.settingsNote.textContent = '設定沒有儲存：' + err.message;
  });
}

function renderJob() {
  var job = state.project.job;
  els.jobPanel.hidden = !job;
  if (!job) return;
  var running = job.status === 'running' || job.status === 'queued';
  els.jobProgress.value = job.status === 'done' ? 1 : Math.max(0, Math.min(1, job.progress || 0));
  var text = (JOB_NAMES[job.kind] || job.kind) + '：' + (STATUS_NAMES[job.status] || job.status);
  if (job.message) text += ' — ' + job.message;
  if (job.status === 'error' && job.error) text += '\n' + job.error;
  els.jobMessage.textContent = text;
  els.jobMessage.className = job.status === 'error' ? 'error' : '';
  els.jobProgress.hidden = !running && job.status !== 'done';
  els.jobLog.textContent = (job.log || []).join('\n');
}

function updateButtons() {
  var p = state.project;
  var b = busy();
  var ff = state.env && state.env.available;
  var hasClips = p.clips.length > 0;
  var hasPlan = state.draft.segments.length > 0;
  els.btnAnalyze.disabled = b || !ff || !hasClips;
  els.btnPlan.disabled = b || !hasClips;
  els.btnPreview.disabled = b || !ff || !hasPlan;
  els.btnRender.disabled = b || !ff || !hasPlan;
  els.btnCancel.hidden = !p.busy;
  els.btnDeleteProject.disabled = b;
  els.btnSavePlan.disabled = b || !state.dirty;
  els.btnAddSeg.disabled = b || !hasClips;
  els.fileClips.disabled = b;
  els.btnImport.disabled = b || !ff;
  els.fileMusic.disabled = b;
  els.btnRemoveMusic.disabled = b;
  els.dropzone.classList.toggle('disabled', b);
  Array.prototype.forEach.call(els.settingsForm.elements, function (x) { x.disabled = b; });
  els.editor.querySelectorAll('.seg-table input, .seg-table button, #planTitle, #planDesc, #planTags').forEach(function (x) {
    x.disabled = b;
  });
  els.clipGrid.querySelectorAll('button').forEach(function (x) { x.disabled = b; });
}

// ---------- 腳本 ----------

function segDuration(seg) {
  return Math.max(0, (Number(seg.end) || 0) - (Number(seg.start) || 0));
}

function renderPlanInfo() {
  var d = state.draft;
  var n = d.segments.length;
  if (!n) { els.planInfo.textContent = ''; return; }
  var overlap = state.project.settings.transition === 'crossfade' ? TRANSITION_SECONDS.crossfade : 0;
  var total = d.segments.reduce(function (s, x) { return s + segDuration(x); }, 0) - Math.max(0, n - 1) * overlap;
  var src = d.source === 'ai' ? 'AI 編排' + (d.model ? '（' + d.model + '）' : '') : d.source === 'auto' ? '依分數自動挑選' : '手動編排';
  els.planInfo.textContent = '（' + n + ' 段，約 ' + formatSeconds(total) + '，' + src + '）';
}

function markDirty() {
  state.dirty = true;
  els.planDirty.textContent = '有尚未儲存的修改';
  els.btnSavePlan.disabled = busy();
  renderPlanInfo();
}

function segThumb(seg, clip) {
  if (clip.kind === 'video' && clip.frames.length) {
    var mid = (seg.start + seg.end) / 2;
    var best = clip.frames.reduce(function (a, f) { return Math.abs(f.t - mid) < Math.abs(a.t - mid) ? f : a; });
    return best.file;
  }
  return clip.thumb;
}

function renderPlan() {
  var d = state.draft;
  var p = state.project;
  els.planTitle.value = d.title || '';
  els.planDesc.value = d.description || '';
  els.planTags.value = (d.hashtags || []).join(' ');
  els.planEmpty.hidden = d.segments.length > 0;
  els.planDirty.textContent = state.dirty ? '有尚未儲存的修改' : '';
  els.segBody.innerHTML = '';

  d.segments.forEach(function (seg, i) {
    var clip = clipById(seg.clipId);
    if (!clip) return;
    var tr = el('tr');
    tr.appendChild(el('td', 'num', String(i + 1)));

    var tdImg = el('td');
    var thumb = segThumb(seg, clip);
    if (thumb) {
      var img = el('img', 'seg-thumb');
      img.src = media(p, thumb);
      img.alt = '';
      img.loading = 'lazy';
      tdImg.appendChild(img);
    }
    tr.appendChild(tdImg);
    tr.appendChild(el('td', 'clip-cell', clip.originalName));

    var isImage = clip.kind === 'image';
    var durCell = el('td', 'num', fmtNum(segDuration(seg)) + ' 秒');
    var startIn = numberInput(seg.start, 0, isImage ? 0 : clip.duration, '片段 ' + (i + 1) + ' 開始秒數');
    startIn.disabled = isImage;
    var endIn = numberInput(seg.end, 0.5, isImage ? 15 : clip.duration, '片段 ' + (i + 1) + (isImage ? ' 顯示秒數' : ' 結束秒數'));
    startIn.addEventListener('input', function () {
      seg.start = Number(startIn.value) || 0;
      durCell.textContent = fmtNum(segDuration(seg)) + ' 秒';
      markDirty();
    });
    endIn.addEventListener('input', function () {
      seg.end = Number(endIn.value) || 0;
      durCell.textContent = fmtNum(segDuration(seg)) + ' 秒';
      markDirty();
    });
    var tdS = el('td');
    tdS.appendChild(startIn);
    var tdE = el('td');
    tdE.appendChild(endIn);
    tr.appendChild(tdS);
    tr.appendChild(tdE);
    tr.appendChild(durCell);

    var tdC = el('td');
    var cap = el('input');
    cap.type = 'text';
    cap.maxLength = 40;
    cap.value = seg.caption || '';
    cap.setAttribute('aria-label', '片段 ' + (i + 1) + ' 字幕');
    cap.addEventListener('input', function () { seg.caption = cap.value; markDirty(); });
    tdC.appendChild(cap);
    tr.appendChild(tdC);

    var tdA = el('td', 'row-actions');
    tdA.appendChild(button('↑', 'icon', '片段 ' + (i + 1) + ' 往前移', function () { moveSeg(i, -1); }));
    tdA.appendChild(button('↓', 'icon', '片段 ' + (i + 1) + ' 往後移', function () { moveSeg(i, 1); }));
    tdA.appendChild(button('✕', 'icon', '移除片段 ' + (i + 1), function () {
      d.segments.splice(i, 1);
      markDirty();
      renderPlan();
      updateButtons();
    }));
    tr.appendChild(tdA);
    els.segBody.appendChild(tr);
  });
  renderPlanInfo();
}

function numberInput(value, min, max, label) {
  var input = el('input');
  input.type = 'number';
  input.step = '0.1';
  input.min = String(min);
  if (max) input.max = String(Math.round(max * 10) / 10);
  input.value = fmtNum(value);
  input.setAttribute('aria-label', label);
  return input;
}

function moveSeg(i, delta) {
  var segs = state.draft.segments;
  var j = i + delta;
  if (j < 0 || j >= segs.length) return;
  var t = segs[i];
  segs[i] = segs[j];
  segs[j] = t;
  markDirty();
  renderPlan();
  updateButtons();
  var btn = els.segBody.querySelectorAll('tr')[j];
  if (btn) btn.querySelector('.row-actions button:nth-child(' + (delta < 0 ? 1 : 2) + ')').focus();
}

function addSegment() {
  var clip = clipById(els.selAddClip.value);
  if (!clip) return;
  var s = state.project.settings;
  var len = clip.kind === 'image' ? s.photoSeconds : Math.min(clip.duration, s.style === 'cinematic' ? 5 : s.style === 'warm' ? 4 : 3);
  state.draft.segments.push({ clipId: clip.id, start: 0, end: Math.round(len * 10) / 10, caption: '' });
  markDirty();
  renderPlan();
  updateButtons();
}

function savePlan() {
  var p = state.project;
  var d = state.draft;
  d.title = els.planTitle.value.trim();
  d.description = els.planDesc.value.trim();
  d.hashtags = els.planTags.value.split(/\s+/).filter(Boolean);
  if (d.source !== 'manual' && state.dirty) d.source = 'manual';
  return api('/projects/' + p.id + '/plan', { method: 'PUT', body: d }).then(function (resp) {
    state.project = resp;
    state.draft = clonePlan(resp.plan);
    state.dirty = false;
    renderPlan();
    updateButtons();
  });
}

// ---------- 成品 ----------

function renderOutputs() {
  var p = state.project;
  els.outputs.innerHTML = '';
  els.outEmpty.hidden = p.outputs.length > 0;
  p.outputs.forEach(function (o) {
    var li = el('li', 'output');
    var head = el('div', 'output-head');
    head.appendChild(el('strong', '', o.title));
    head.appendChild(el('span', 'badge', o.preview ? '預覽' : '成品'));
    li.appendChild(head);
    li.appendChild(el('div', 'muted small', [localTime(o.created), formatSeconds(o.duration), o.width + '×' + o.height,
      formatBytes(o.size)].join(' · ')));

    var actions = el('div', 'actions');
    var player = null;
    actions.appendChild(button('▶ 播放', '', '播放 ' + o.title, function () {
      if (player) { player.remove(); player = null; return; }
      player = el('video', 'player');
      player.controls = true;
      player.preload = 'metadata';
      player.playsInline = true;
      player.src = media(p, o.file);
      li.appendChild(player);
      player.play().catch(function () { /* 瀏覽器不允許自動播放時由使用者按播放 */ });
    }));
    var dl = el('a', 'btn', '下載 MP4');
    dl.href = media(p, o.file, true);
    actions.appendChild(dl);
    if (o.srt) {
      var srt = el('a', 'btn', '字幕 SRT');
      srt.href = media(p, o.srt, true);
      actions.appendChild(srt);
    }
    actions.appendChild(button('刪除', 'danger', '刪除影片 ' + o.title, function () {
      if (!confirm('刪除這部影片？')) return;
      api('/projects/' + p.id + '/outputs?file=' + encodeURIComponent(o.file), { method: 'DELETE' })
        .then(reloadProject).catch(showError);
    }));
    li.appendChild(actions);
    els.outputs.appendChild(li);
  });
}

// ---------- 從資料夾匯入 ----------
// 不用一個一個上傳：指定使用者電腦上的資料夾（桌面版或 AiLocalSync 開放的），伺服器在背景一個一個讀進來、邊收邊看畫面。

var importFolders = [];

/** 瀏覽器：列出連線中的電腦開放的資料夾（要 0.4.0 以上的工具）。桌面版不用列，按鈕直接跳選擇視窗。 */
function loadImportFolders() {
  if (isDesktop()) {
    els.btnImport.textContent = '📁 選擇資料夾並匯入…';
    els.importNote.textContent = '資料夾裡的照片與影片會在背景一個一個讀進來並分析，不用等它完成。';
    return Promise.resolve();
  }
  return fetchJson(state.settings, '/gateway/sync/devices').then(function (data) {
    importFolders = [];
    ((data && data.devices) || []).forEach(function (d) {
      if ((d.features || []).indexOf('media') < 0) return;
      (d.folders || []).forEach(function (f) { importFolders.push({ deviceId: d.id, deviceName: d.name || d.id, root: f.name }); });
    });
  }, function () { importFolders = []; }).then(function () {
    els.selImport.textContent = '';
    importFolders.forEach(function (f, i) { els.selImport.appendChild(new Option(f.root + '（' + f.deviceName + '）', String(i))); });
    els.selImport.hidden = !importFolders.length;
    els.btnImport.textContent = importFolders.length ? '📁 匯入這個資料夾' : '🔄 重新整理';
    els.importNote.textContent = importFolders.length
      ? '照片與影片會在背景一個一個讀進來並分析。'
      : '沒有連線中的電腦。在放素材的電腦開啟 AiLocal 桌面版（側欄「🖥 桌面版／連接我的電腦」下載），在旅遊剪輯頁選資料夾即可。';
  });
}

function importFolder() {
  if (busy()) return;
  var pick;
  if (isDesktop()) {
    pick = desktopCall('pickFolder', { readOnly: true }).then(function (r) {
      return r.cancelled ? null : { deviceId: r.deviceId, root: r.folder.name };
    });
  } else if (!importFolders.length) {
    loadImportFolders();
    return;
  } else {
    pick = Promise.resolve(importFolders[Number(els.selImport.value) || 0]);
  }
  pick.then(function (target) {
    if (!target) return;
    var base = '/gateway/sync/devices/' + encodeURIComponent(target.deviceId);
    return fetchJson(state.settings, base + '/media?root=' + encodeURIComponent(target.root) + '&path=').then(function (list) {
      var entries = list.entries || [];
      if (!entries.length) throw new Error('這個資料夾裡沒有照片或影片。');
      var total = entries.reduce(function (sum, e) { return sum + (e.size || 0); }, 0);
      var vision = els.selVision.value;
      var ok = confirm('找到 ' + entries.length + ' 個照片與影片（共 ' + formatBytes(total) + '）' + (list.truncated ? '，超過上限的部分下次再匯入' : '') + '。\n\n' +
        '伺服器會在背景一個一個讀進來' + (vision ? '，每收到一個就讓 AI 先看畫面' : '') + '；已經匯入過的會略過。\n' +
        '過程中那台電腦要保持開機連線，可以關掉這個頁面，隨時能按「取消」。\n\n開始匯入？');
      if (!ok) return;
      return saveSettingsNow().then(function () {
        return startJob('/import', { device: target.deviceId, root: target.root, path: '', model: vision, analyze: !!vision });
      });
    });
  }).catch(showError);
}

// ---------- 工作與輪詢 ----------

function startJob(path, body) {
  var p = state.project;
  return api('/projects/' + p.id + path, { method: 'POST', body: body || {} }).then(function (resp) {
    state.project = resp;
    renderJob();
    updateButtons();
    startPoll();
    loadProjects();
  });
}

function startPoll() {
  if (state.pollTimer) return;
  state.pollTimer = setTimeout(poll, 1200);
}

function stopPoll() {
  clearTimeout(state.pollTimer);
  state.pollTimer = 0;
}

function poll() {
  state.pollTimer = 0;
  var id = state.project && state.project.id;
  if (!id) return;
  api('/projects/' + id).then(function (resp) {
    if (!state.project || state.project.id !== id) return;
    var wasPlan = (state.project.job && state.project.job.kind === 'plan') || (resp.job && resp.job.kind === 'plan');
    state.project = resp;
    if (resp.busy) {
      renderJob();
      if (resp.job && resp.job.kind === 'analyze') renderClips(false);
      startPoll();
      return;
    }
    // 工作結束：腳本與成品可能都變了
    if (wasPlan || !state.dirty) {
      state.draft = clonePlan(resp.plan);
      state.dirty = false;
    }
    renderAll();
    loadProjects();
    loadEnv();
  }).catch(function (err) {
    els.jobMessage.textContent = '無法取得進度：' + err.message + '（稍後重試）';
    state.pollTimer = setTimeout(poll, 4000);
  });
}

function reloadProject() {
  return api('/projects/' + state.project.id).then(function (resp) {
    state.project = resp;
    if (!state.dirty) state.draft = clonePlan(resp.plan);
    else {
      // 素材刪除後，草稿中對應的片段也要拿掉
      state.draft.segments = state.draft.segments.filter(function (s) { return clipById(s.clipId); });
    }
    state.clipSig = '';
    renderAll();
    loadProjects();
  });
}

// ---------- 上傳 ----------

function uploadFile(p, file, kind, item) {
  return new Promise(function (resolve) {
    var xhr = new XMLHttpRequest();
    xhr.open('PUT', apiUrl(state.settings, API + '/projects/' + p.id + '/' + kind + '?name=' + encodeURIComponent(file.name)));
    var h = apiHeaders(state.settings, false);
    Object.keys(h).forEach(function (k) { xhr.setRequestHeader(k, h[k]); });
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = function (e) {
      if (!e.lengthComputable) return;
      item.bar.value = e.loaded / e.total;
      item.text.textContent = file.name + ' — ' + Math.round(100 * e.loaded / e.total) + '%';
      if (e.loaded === e.total) item.text.textContent = file.name + ' — 上傳完成，伺服器處理中…';
    };
    xhr.onload = function () {
      if (xhr.status >= 200 && xhr.status < 300) {
        item.li.classList.add('ok');
        item.text.textContent = file.name + ' — 完成';
        item.bar.value = 1;
        resolve(true);
      } else {
        item.li.classList.add('error');
        item.text.textContent = file.name + ' — ' + httpError(xhr.status, xhr.responseText).message;
        resolve(xhr.status !== 409);
      }
    };
    xhr.onerror = function () {
      item.li.classList.add('error');
      item.text.textContent = file.name + ' — 連線中斷';
      resolve(true);
    };
    xhr.send(file);
  });
}

/** musicOnly = true：從「選擇音樂」來的檔案，一律當背景音樂上傳。 */
function uploadFiles(files, musicOnly) {
  var p = state.project;
  if (!p || busy() || !files.length) return;
  var list = Array.prototype.slice.call(files);
  var music = list.filter(function (f) { return musicOnly || /^audio\//.test(f.type) || AUDIO_EXT.test(f.name); });
  var clips = list.filter(function (f) { return music.indexOf(f) < 0; });
  var jobs = clips.map(function (f) { return { file: f, kind: 'clips' }; });
  if (music.length) jobs.push({ file: music[0], kind: 'music' });

  state.uploading = true;
  updateButtons();
  els.uploads.innerHTML = '';
  var items = jobs.map(function (j) {
    var li = el('li');
    var text = el('div', 'small', j.file.name + ' — 等待中（' + formatBytes(j.file.size) + '）');
    var bar = el('progress');
    bar.max = 1;
    bar.value = 0;
    bar.setAttribute('aria-label', j.file.name + ' 上傳進度');
    li.appendChild(text);
    li.appendChild(bar);
    els.uploads.appendChild(li);
    return { li: li, text: text, bar: bar };
  });

  var chain = Promise.resolve(true);
  jobs.forEach(function (j, i) {
    chain = chain.then(function (go) { return go ? uploadFile(p, j.file, j.kind, items[i]) : false; });
  });
  chain.then(function () {
    state.uploading = false;
    return reloadProject();
  }).then(function () {
    var failed = els.uploads.querySelectorAll('li.error').length;
    if (!failed) setTimeout(function () { els.uploads.innerHTML = ''; }, 3000);
  }).catch(showError);
}

// ---------- 事件 ----------

function bind() {
  els.btnNewProject.addEventListener('click', createProject);
  els.btnNewProject2.addEventListener('click', createProject);
  els.btnDeleteProject.addEventListener('click', function () {
    var p = state.project;
    if (!confirm('刪除專案「' + p.title + '」？所有上傳的素材與輸出的影片都會刪除，無法復原。')) return;
    api('/projects/' + p.id, { method: 'DELETE' }).then(function () {
      state.project = null;
      state.dirty = false;
      history.replaceState(null, '', location.pathname);
      return loadProjects();
    }).then(function () {
      if (state.projects.length) selectProject(state.projects[0].id);
      else renderAll();
    }).catch(showError);
  });
  els.txtTitle.addEventListener('change', function () {
    var title = els.txtTitle.value.trim();
    if (!title) { els.txtTitle.value = state.project.title; return; }
    api('/projects/' + state.project.id, { method: 'PATCH', body: { title: title } }).then(function (resp) {
      state.project.title = resp.title;
      loadProjects();
    }).catch(showError);
  });

  els.fileClips.addEventListener('change', function () { uploadFiles(els.fileClips.files); els.fileClips.value = ''; });
  els.fileMusic.addEventListener('change', function () {
    var f = els.fileMusic.files[0];
    els.fileMusic.value = '';
    if (f) uploadFiles([f], true);
  });
  els.btnRemoveMusic.addEventListener('click', function () {
    api('/projects/' + state.project.id + '/music', { method: 'DELETE' }).then(reloadProject).catch(showError);
  });
  ['dragenter', 'dragover'].forEach(function (type) {
    els.dropzone.addEventListener(type, function (e) {
      e.preventDefault();
      if (!busy()) els.dropzone.classList.add('over');
    });
  });
  ['dragleave', 'drop'].forEach(function (type) {
    els.dropzone.addEventListener(type, function () { els.dropzone.classList.remove('over'); });
  });
  els.dropzone.addEventListener('drop', function (e) {
    e.preventDefault();
    uploadFiles(e.dataTransfer.files);
  });

  els.settingsForm.addEventListener('input', function () {
    clearTimeout(state.saveTimer);
    els.settingsNote.textContent = '';
    state.saveTimer = setTimeout(saveSettingsNow, 600);
  });
  els.settingsForm.addEventListener('submit', function (e) { e.preventDefault(); });

  els.btnImport.addEventListener('click', importFolder);

  els.btnAnalyze.addEventListener('click', function () {
    var model = els.selVision.value;
    if (!model) { alert('請先在「影片設定」選擇看畫面的模型（需支援圖片，例如 qwen3.5:9b）'); return; }
    var p = state.project;
    var pending = p.clips.some(function (c) { return !c.frames.length || c.frames.some(function (f) { return f.desc === null || f.desc === undefined; }); });
    var force = false;
    if (!pending) {
      if (!confirm('所有素材都分析過了，要用目前選的模型全部重新分析嗎？')) return;
      force = true;
    }
    saveSettingsNow().then(function () { return startJob('/analyze', { model: model, force: force }); }).catch(showError);
  });
  els.btnPlan.addEventListener('click', function () {
    if (state.draft.segments.length && !confirm('重新產生會取代目前的腳本（包含手動修改），確定？')) return;
    var p = state.project;
    var analyzed = p.clips.some(function (c) { return c.frames.some(function (f) { return f.desc !== null && f.desc !== undefined; }); });
    if (!analyzed && els.selText.value && !confirm('素材還沒經過「AI 看畫面」，AI 只能依檔名與時間編排。仍要繼續嗎？')) return;
    state.dirty = false;
    saveSettingsNow().then(function () { return startJob('/plan', { model: els.selText.value }); }).catch(showError);
  });
  els.btnPreview.addEventListener('click', function () { render(true); });
  els.btnRender.addEventListener('click', function () { render(false); });
  els.btnCancel.addEventListener('click', function () {
    api('/projects/' + state.project.id + '/cancel', { method: 'POST', body: {} }).catch(showError);
  });

  els.btnAddSeg.addEventListener('click', addSegment);
  els.btnSavePlan.addEventListener('click', function () {
    savePlan().then(function () { els.planDirty.textContent = '已儲存'; }).catch(showError);
  });
  [els.planTitle, els.planDesc, els.planTags].forEach(function (x) { x.addEventListener('input', markDirty); });
  els.btnCopyDesc.addEventListener('click', function () {
    var text = [els.planTitle.value.trim(), els.planDesc.value.trim(), els.planTags.value.trim()].filter(Boolean).join('\n\n');
    copyText(text).then(function (ok) { els.btnCopyDesc.textContent = ok ? '已複製' : '複製說明與 Hashtag'; });
    setTimeout(function () { els.btnCopyDesc.textContent = '複製說明與 Hashtag'; }, 2000);
  });

  window.addEventListener('beforeunload', function (e) {
    if (state.dirty || state.uploading) { e.preventDefault(); e.returnValue = ''; }
  });
}

function render(preview) {
  var go = state.dirty ? savePlan() : Promise.resolve();
  go.then(saveSettingsNow).then(function () { return startJob('/render', { preview: preview }); }).catch(showError);
}

function init() {
  markNav();
  ['projectList', 'btnNewProject', 'btnNewProject2', 'envStatus', 'emptyState', 'editor', 'txtTitle', 'btnDeleteProject',
    'clipSummary', 'dropzone', 'fileClips', 'importRow', 'selImport', 'btnImport', 'importNote', 'uploads', 'clipGrid', 'musicInfo', 'fileMusic', 'btnRemoveMusic',
    'settingsForm', 'settingsNote', 'selVision', 'selText', 'btnAnalyze', 'btnPlan', 'btnPreview', 'btnRender', 'btnCancel',
    'jobPanel', 'jobProgress', 'jobMessage', 'jobLog', 'planInfo', 'planEmpty', 'planTitle', 'segBody', 'selAddClip',
    'btnAddSeg', 'planDirty', 'btnSavePlan', 'planDesc', 'planTags', 'btnCopyDesc', 'outEmpty', 'outputs'
  ].forEach(function (id) { els[id] = byId(id); });
  bind();
  loadImportFolders();

  Promise.all([loadEnv(), loadModels(), loadProjects().catch(function () { /* 已在狀態列顯示 */ })]).then(function () {
    var m = /^#p=([\w-]+)$/.exec(location.hash);
    var want = m && state.projects.some(function (p) { return p.id === m[1]; }) ? m[1] : (state.projects[0] && state.projects[0].id);
    if (want) selectProject(want);
    else renderAll();
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
