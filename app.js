// واجهة محرر الفيديو: الحالة، التخزين، الاستيراد، المعاينة، الأدوات، التصدير
import {
  layout, activeAt, drawComposition, exportProject, seekTo, clipDur,
  RATIOS, PRESETS, webCodecsSupported, outputSize, totalDur,
  bgImgs, CHROMA_DEFAULT, CAP_DEFAULT, speechAudio
} from './engine.js';

const el = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const uid = () => Math.random().toString(36).slice(2, 9) + Date.now().toString(36).slice(-3);
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const fmt = (t) => {
  t = Math.max(0, t || 0);
  const m = Math.floor(t / 60), s = t - m * 60;
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(1)}`;
};
const r1 = (v) => Math.round(v * 10) / 10;

// ---------------- التخزين ----------------
const DB = 'vidcut', VER = 1;
let dbp = null;
function db() {
  if (dbp) return dbp;
  dbp = new Promise((res, rej) => {
    const r = indexedDB.open(DB, VER);
    r.onupgradeneeded = () => {
      const d = r.result;
      if (!d.objectStoreNames.contains('projects')) d.createObjectStore('projects', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('blobs')) d.createObjectStore('blobs', { keyPath: 'id' });
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function idbPut(store, val) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, 'readwrite');
    t.objectStore(store).put(val);
    t.oncomplete = () => res(true);
    t.onerror = () => rej(t.error);
  });
}
async function idbGet(store, key) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, 'readonly');
    const q = t.objectStore(store).get(key);
    q.onsuccess = () => res(q.result);
    q.onerror = () => rej(q.error);
  });
}
async function idbDel(store, key) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, 'readwrite');
    t.objectStore(store).delete(key);
    t.oncomplete = () => res(true);
    t.onerror = () => rej(t.error);
  });
}

// ---------------- الحالة ----------------
let P = null;                     // المشروع الحالي
const blobs = new Map();          // blobId -> Blob
const objUrls = new Map();        // blobId -> objectURL
let selKind = 'clip';             // clip | text | audio
let selIdx = 0;
let playhead = 0;
let playing = false;
let pxPerSec = 46;
const history = [];

function newProject() {
  return {
    id: 'p' + Date.now(), name: 'مشروع جديد', ratio: '9:16', bg: 'black',
    clips: [], texts: [], audios: [], caps: [], capStyle: { y: 0.82, size: 0.052, color: '#ffffff', bg: '#000000', bgA: 0.55, bold: true, shadow: true, stroke: '', anim: 'none' }, updatedAt: Date.now()
  };
}

function mkClip(blobId, name, kind, info) {
  const c = {
    id: 'c' + uid(), kind, blobId, name,
    inSec: 0, outSec: kind === 'image' ? 3 : (info.dur || 3),
    imgDur: 3, speed: 1, volume: 1, muted: false,
    fadeIn: 0, fadeOut: 0, rotate: 0, flipH: false, flipV: false, fit: 'cover',
    filter: { preset: 'none', brightness: 1, contrast: 1, saturate: 1 },
    transIn: 'none', transDur: 0.5, thumb: info.thumb || '', srcDur: info.dur || 3
  };
  return c;
}

function urlOf(blobId) {
  if (objUrls.has(blobId)) return objUrls.get(blobId);
  const b = blobs.get(blobId);
  if (!b) return '';
  const u = URL.createObjectURL(b);
  objUrls.set(blobId, u);
  return u;
}
function urlsByIndex() {
  const m = new Map();
  P.clips.forEach((c, i) => m.set(i, urlOf(c.blobId)));
  return m;
}

// ---------------- أدوات مساعدة ----------------
let toastT = null;
function toast(msg) {
  const t = el('toast');
  t.textContent = msg;
  t.classList.add('on');
  clearTimeout(toastT);
  toastT = setTimeout(() => t.classList.remove('on'), 2400);
}

function snapshot() {
  history.push(JSON.stringify(P));
  if (history.length > 12) history.shift();
}
function commit(msg) {
  P.updatedAt = Date.now();
  saveSoon();
  renderAll();
  if (msg) toast(msg);
}
let saveT = null;
function saveSoon() {
  clearTimeout(saveT);
  saveT = setTimeout(save, 400);
}
async function save() {
  try { await idbPut('projects', JSON.parse(JSON.stringify(P))); } catch (e) { console.warn('save', e); }
}

function undo() {
  if (!history.length) return toast('مفيش حاجة أتراجع عنها');
  try { P = JSON.parse(history.pop()); } catch (e) { return; }
  selIdx = Math.min(selIdx, Math.max(0, P.clips.length - 1));
  playhead = Math.min(playhead, totalDur(P));
  commit('تراجع');
}

// ---------------- استيراد الوسائط ----------------
function probeVideo(url) {
  return new Promise((res) => {
    const v = document.createElement('video');
    v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
    let done = false;
    const fin = (out) => { if (done) return; done = true; res(out); };
    v.onloadedmetadata = async () => {
      const dur = isFinite(v.duration) ? v.duration : 0;
      const out = { dur, w: v.videoWidth, h: v.videoHeight, thumb: '' };
      try {
        v.currentTime = Math.min(Math.max(0.2, dur * 0.25), Math.max(0, dur - 0.1));
        await new Promise((r) => { v.onseeked = r; setTimeout(r, 1500); });
        const c = document.createElement('canvas');
        c.width = 160; c.height = 90;
        const cx = c.getContext('2d');
        cx.drawImage(v, 0, 0, 160, 90);
        out.thumb = c.toDataURL('image/jpeg', 0.6);
      } catch (e) {}
      fin(out);
    };
    v.onerror = () => fin({ dur: 0, w: 0, h: 0, thumb: '' });
    setTimeout(() => fin({ dur: v.duration || 0, w: v.videoWidth || 0, h: v.videoHeight || 0, thumb: '' }), 8000);
  });
}
function probeImage(url) {
  return new Promise((res) => {
    const img = new Image();
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = 160; c.height = 90;
      const cx = c.getContext('2d');
      const s = Math.max(160 / img.width, 90 / img.height);
      cx.drawImage(img, (160 - img.width * s) / 2, (90 - img.height * s) / 2, img.width * s, img.height * s);
      res({ dur: 3, w: img.naturalWidth, h: img.naturalHeight, thumb: c.toDataURL('image/jpeg', 0.6) });
    };
    img.onerror = () => res({ dur: 3, w: 0, h: 0, thumb: '' });
    img.src = url;
  });
}

async function importBlob(blob, name) {
  const isImg = /^image\//.test(blob.type) || /\.(jpe?g|png|webp|heic|gif)$/i.test(name || '');
  const id = 'b' + uid();
  try { await idbPut('blobs', { id, blob, name: name || 'file', type: blob.type }); } catch (e) { console.warn(e); }
  blobs.set(id, blob);
  const u = URL.createObjectURL(blob);
  objUrls.set(id, u);
  const info = isImg ? await probeImage(u) : await probeVideo(u);
  const clip = mkClip(id, name || (isImg ? 'صورة' : 'فيديو'), isImg ? 'image' : 'video', info);
  P.clips.push(clip);
  selKind = 'clip'; selIdx = P.clips.length - 1;
  return clip;
}

async function importFiles(files) {
  const arr = Array.from(files || []);
  if (!arr.length) return;
  showBusy('جاري تحميل الملفات…');
  try {
    for (const f of arr) await importBlob(f, f.name);
    if (!P.clips.length) { hideBusy(); return; }
    // ضبط نسبة المشروع من أول مقطع
    if (P.clips.length === arr.length) {
      const c = P.clips[0];
      const info = await dimsOf(c);
      if (info && info.w && info.h) P.ratio = info.w >= info.h ? '16:9' : '9:16';
    }
  } catch (e) { console.error(e); toast('مشكلة في تحميل الملف'); }
  hideBusy();
  commit('تمت الإضافة');
}

function dimsOf(clip) {
  return new Promise((res) => {
    if (clip.kind === 'image') {
      const i = new Image();
      i.onload = () => res({ w: i.naturalWidth, h: i.naturalHeight });
      i.onerror = () => res(null);
      i.src = urlOf(clip.blobId);
    } else {
      const v = document.createElement('video');
      v.muted = true; v.src = urlOf(clip.blobId);
      v.onloadedmetadata = () => res({ w: v.videoWidth, h: v.videoHeight });
      v.onerror = () => res(null);
      setTimeout(() => res(null), 5000);
    }
  });
}

// ---------------- المعاينة ----------------
const cvs = el('stage');
const ctx = cvs.getContext('2d', { alpha: false });
const pv = [mkVideoEl(), mkVideoEl()];
const pvIdx = [-1, -1];
const pvImgs = new Map();
const pvAudio = new Map();

function mkVideoEl() {
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'auto';
  v.setAttribute('playsinline', '');
  return v;
}
function pvSlotFor(i) {
  let s = pvIdx.indexOf(i);
  if (s >= 0) return s;
  s = pvIdx.indexOf(-1);
  if (s < 0) s = 0;
  const el2 = pv[s];
  pvIdx[s] = i;
  el2.src = urlOf(P.clips[i].blobId);
  el2.playbackRate = P.clips[i].speed || 1;
  return s;
}
function pvImg(i) {
  if (pvImgs.has(i)) return pvImgs.get(i);
  const img = new Image();
  img.src = urlOf(P.clips[i].blobId);
  pvImgs.set(i, img);
  return img;
}
function resizeCanvas() {
  const { w, h } = outputSize(P.ratio || '9:16', 540);
  if (cvs.width !== w || cvs.height !== h) { cvs.width = w; cvs.height = h; }
  cvs.style.aspectRatio = `${w} / ${h}`;
}

async function drawStageAt(t) {
  if (!P.clips.length) { el('stageMsg').classList.remove('hide'); return; }
  el('stageMsg').classList.add('hide');
  const lay = layout(P);
  const srcs = new Map();
  const acts = activeAt(lay, P, t);
  for (const a of acts) {
    const c = P.clips[a.i];
    if (c.kind === 'image') { srcs.set(a.i, pvImg(a.i)); continue; }
    const s = pvSlotFor(a.i);
    const srcT = Math.max(0, Math.min(c.outSec, c.inSec + a.local * (c.speed || 1)));
    pv[s].pause();
    await seekTo(pv[s], srcT);
    srcs.set(a.i, pv[s]);
  }
  pv.forEach((v, s) => { if (!acts.some((a) => a.i === pvIdx[s])) { v.pause(); pvIdx[s] = -1; } });
  drawComposition(ctx, cvs.width, cvs.height, P, lay, t, (i) => srcs.get(i) || null);
}

function syncPlayback(lay) {
  const acts = activeAt(lay, P, playhead);
  const used = new Set();
  for (const a of acts) {
    const c = P.clips[a.i];
    if (c.kind === 'image') continue;
    const s = pvSlotFor(a.i);
    const v = pv[s];
    const want = Math.max(0, Math.min(c.outSec, c.inSec + a.local * (c.speed || 1)));
    v.volume = c.muted ? 0 : clamp(c.volume == null ? 1 : c.volume, 0, 1);
    v.muted = !!c.muted;
    v.playbackRate = c.speed || 1;
    if (Math.abs(v.currentTime - want) > 0.3) { try { v.currentTime = want; } catch (e) {} }
    if (v.paused) v.play().catch(() => {});
    used.add(a.i);
  }
  pv.forEach((v, s) => { if (!used.has(pvIdx[s])) { v.pause(); pvIdx[s] = -1; } });

  // الموسيقى
  for (const tr of (P.audios || [])) {
    let au = pvAudio.get(tr.id);
    if (!au) { au = new Audio(urlOf(tr.blobId)); au.loop = !!tr.loop; pvAudio.set(tr.id, au); }
    const st = tr.start || 0;
    const dur = Math.max(0.1, lay.total - st);
    const inRange = playhead >= st && playhead < st + dur;
    au.volume = clamp(tr.volume == null ? 0.6 : tr.volume, 0, 1);
    if (inRange) {
      const want = (tr.offset || 0) + (playhead - st);
      if (Math.abs(au.currentTime - want) > 0.35) { try { au.currentTime = want; } catch (e) {} }
      if (au.paused) au.play().catch(() => {});
    } else if (!au.paused) au.pause();
  }
}

function drawPlayingFrame(lay) {
  const srcs = new Map();
  const acts = activeAt(lay, P, playhead);
  for (const a of acts) {
    const c = P.clips[a.i];
    if (c.kind === 'image') srcs.set(a.i, pvImg(a.i));
    else { const s = pvIdx.indexOf(a.i); if (s >= 0) srcs.set(a.i, pv[s]); }
  }
  drawComposition(ctx, cvs.width, cvs.height, P, lay, playhead, (i) => srcs.get(i) || null);
}

let rafId = 0, lastTs = 0;
function tick(ts) {
  if (!playing) return;
  const lay = layout(P);
  const dt = lastTs ? Math.min(0.12, (ts - lastTs) / 1000) : 0;
  lastTs = ts;
  playhead += dt;
  if (playhead >= lay.total) {
    playhead = lay.total;
    stopPlay();
    renderAll();
    return;
  }
  syncPlayback(lay);
  drawPlayingFrame(lay);
  updateTransport();
  el('ph').style.left = playhead * pxPerSec + 'px';
  rafId = requestAnimationFrame(tick);
}

function play() {
  if (!P.clips.length) return toast('ضيف فيديو الأول');
  const lay = layout(P);
  if (playhead >= lay.total - 0.05) playhead = 0;
  playing = true;
  lastTs = 0;
  el('btnPlay').textContent = '❚❚';
  // تفعيل الصوت بعد لمسة المستخدم
  pv.forEach((v) => { v.muted = false; });
  rafId = requestAnimationFrame(tick);
}
function stopPlay() {
  playing = false;
  cancelAnimationFrame(rafId);
  pv.forEach((v) => { v.pause(); v.muted = true; });
  pvAudio.forEach((a) => { try { a.pause(); } catch (e) {} });
  el('btnPlay').textContent = '▶';
}

// ---------------- الرسم ----------------
function renderAll() {
  resizeCanvas();
  renderTimeline();
  updateTransport();
  if (!playing) drawStageAt(playhead);
  el('projName').textContent = P.name || 'مشروع جديد';
  el('stageMsg').classList.toggle('hide', P.clips.length > 0);
  saveSoon();
}

function updateTransport() {
  const lay = layout(P);
  el('time').textContent = `${fmt(playhead)} / ${fmt(lay.total)}`;
  el('ph').style.left = playhead * pxPerSec + 'px';
  el('tlInfo').textContent = P.clips.length ? `${P.clips.length} مقطع · ${fmt(lay.total)}` : '';
}

function renderTimeline() {
  const lay = layout(P);
  const tl = el('tl');
  const width = Math.max(lay.total * pxPerSec + 40, 320);
  tl.style.width = width + 'px';
  const trkV = el('trkV'), trkT = el('trkT'), trkA = el('trkA');
  trkV.innerHTML = ''; trkT.innerHTML = ''; trkA.innerHTML = '';

  P.clips.forEach((c, i) => {
    const d = lay.durs[i];
    const div = document.createElement('div');
    div.className = 'clip' + (selKind === 'clip' && selIdx === i ? ' on' : '');
    div.style.left = lay.starts[i] * pxPerSec + 'px';
    div.style.width = Math.max(26, d * pxPerSec - 2) + 'px';
    div.innerHTML = `${c.thumb ? `<img src="${c.thumb}" alt="">` : ''}` +
      `<span class="lb">${c.kind === 'image' ? '🖼 ' : ''}${esc(c.name || '')}</span>` +
      `${(c.speed || 1) !== 1 ? `<span class="sp">${c.speed}x</span>` : ''}` +
      `${c.muted ? '<span class="sp" style="left:auto;right:3px">🔇</span>' : ''}`;
    div.onclick = () => { stopPlay(); selKind = 'clip'; selIdx = i; seek(lay.starts[i] + 0.01); renderAll(); };
    trkV.appendChild(div);
  });

  (P.texts || []).forEach((o, i) => {
    const b = document.createElement('div');
    b.className = 'obar t' + (selKind === 'text' && selIdx === i ? ' on' : '');
    b.style.left = o.start * pxPerSec + 'px';
    b.style.width = Math.max(18, (o.end - o.start) * pxPerSec) + 'px';
    b.textContent = (o.type === 'sticker' ? o.text : (o.text || 'نص')).slice(0, 14);
    b.onclick = () => { stopPlay(); selKind = 'text'; selIdx = i; openTextSheet(i); };
    trkT.appendChild(b);
  });

  const trkC = el('trkC');
  trkC.innerHTML = '';
  (P.caps || []).forEach((cp, i) => {
    const b = document.createElement('div');
    b.className = 'obar c';
    b.style.left = cp.start * pxPerSec + 'px';
    b.style.width = Math.max(10, (cp.end - cp.start) * pxPerSec - 1) + 'px';
    b.textContent = cp.text.slice(0, 12);
    b.onclick = () => { stopPlay(); seek(cp.start + 0.05); openCaptionSheet(); };
    trkC.appendChild(b);
  });

  (P.audios || []).forEach((a, i) => {
    const b = document.createElement('div');
    b.className = 'obar a' + (selKind === 'audio' && selIdx === i ? ' on' : '');
    const st = a.start || 0;
    b.style.left = st * pxPerSec + 'px';
    b.style.width = Math.max(18, (lay.total - st) * pxPerSec) + 'px';
    b.textContent = '🎵 ' + (a.name || '');
    b.onclick = () => { stopPlay(); selKind = 'audio'; selIdx = i; openAudioSheet(); };
    trkA.appendChild(b);
  });

  if (!P.clips.length) {
    trkV.innerHTML = '<div class="emptyl" style="position:absolute;inset:0;padding:6px">لسه مفيش مقاطع — دوس «＋ إضافة»</div>';
  }
}

function seek(t) {
  const total = totalDur(P);
  playhead = clamp(t, 0, total);
  if (!playing) drawStageAt(playhead);
  updateTransport();
}

function showBusy(msg) {
  const m = el('modal'), b = el('mbox');
  b.innerHTML = `<h3>${esc(msg)}</h3><div class="prog"><i style="width:35%"></i></div><p class="small">لحظة…</p>`;
  m.classList.add('on');
}
function hideBusy() { el('modal').classList.remove('on'); }

// تصدير للاختبار والاستخدام الداخلي
window.__vid = {
  get project() { return P; },
  setProject(p) { P = p; renderAll(); },
  importBlob, seek, play, stopPlay,
  get playhead() { return playhead; },
  renderAll
};

// ---------------- الأدوات ----------------
const TOOLS = [
  { ic: '＋', lb: 'إضافة', fn: () => el('fileIn').click() },
  { ic: '✂️', lb: 'قص', fn: () => openTrimSheet() },
  { ic: '⧉', lb: 'تقسيم', fn: () => splitAtPlayhead() },
  { ic: '⏱', lb: 'سرعة', fn: () => openSpeedSheet() },
  { ic: '🔊', lb: 'صوت', fn: () => openVolSheet() },
  { ic: '🎨', lb: 'فلتر', fn: () => openFilterSheet() },
  { ic: '🔄', lb: 'تحويل', fn: () => openTransformSheet() },
  { ic: '⇄', lb: 'انتقال', fn: () => openTransSheet() },
  { ic: '🔤', lb: 'نص', fn: () => openTextSheet(null) },
  { ic: '💬', lb: 'ترجمة', fn: () => openCaptionSheet() },
  { ic: '🟩', lb: 'كروما', fn: () => openChromaSheet() },
  { ic: '😀', lb: 'ملصق', fn: () => openStickerSheet() },
  { ic: '🎵', lb: 'موسيقى', fn: () => openMusicSheet() },
  { ic: '⎘', lb: 'نسخ', fn: () => dupClip() },
  { ic: '↔', lb: 'ترتيب', fn: () => openOrderSheet() },
  { ic: '🗑', lb: 'حذف', fn: () => delSel() }
];

function renderTools() {
  const box = el('tools');
  box.innerHTML = '';
  TOOLS.forEach((t) => {
    const b = document.createElement('button');
    b.className = 'tool';
    b.innerHTML = `<b>${t.ic}</b>${t.lb}`;
    b.onclick = () => t.fn();
    box.appendChild(b);
  });
}

function curClip() {
  if (selKind !== 'clip' || !P.clips[selIdx]) return null;
  return P.clips[selIdx];
}
function needClip() {
  const c = curClip();
  if (!c) toast('اختار مقطع من المسار الأول');
  return c;
}

// ---------------- الألواح ----------------
function sheet(title, html, after) {
  const w = el('sheetWrap'), s = el('sheet');
  s.innerHTML = `<h3>${title}<button class="x" id="sheetX">✕</button></h3>${html}`;
  w.classList.add('on');
  el('sheetX').onclick = closeSheet;
  if (after) after(s);
  return s;
}
function closeSheet() { el('sheetWrap').classList.remove('on'); }
el('sheetWrap').addEventListener('click', (e) => { if (e.target.id === 'sheetWrap') closeSheet(); });

function bindRange(id, onVal, fmtv) {
  const inp = el(id), out = el(id + 'v');
  if (!inp) return;
  const upd = () => {
    const v = parseFloat(inp.value);
    if (out) out.textContent = fmtv ? fmtv(v) : v;
    onVal(v);
  };
  inp.oninput = upd;
  upd();
}

// ---- قص ----
function openTrimSheet() {
  const c = needClip(); if (!c) return;
  if (c.kind === 'image') { return openImageDurSheet(); }
  snapshot();
  const src = c.srcDur || c.outSec;
  const html = `
    <p class="sub">حدد بداية ونهاية المقطع. المدة الحالية: <b id="trimDur">${(c.outSec - c.inSec).toFixed(1)}</b> ثانية</p>
    <label>البداية (ث)</label>
    <div class="valline"><input type="range" id="tin" min="0" max="${src.toFixed(2)}" step="0.05" value="${c.inSec}"><b id="tinv">${c.inSec.toFixed(1)}</b></div>
    <label>النهاية (ث)</label>
    <div class="valline"><input type="range" id="tout" min="0" max="${src.toFixed(2)}" step="0.05" value="${c.outSec}"><b id="toutv">${c.outSec.toFixed(1)}</b></div>
    <div class="row" style="margin-top:10px">
      <button class="btn sec sm" id="tSetIn">ابدأ من المشغل</button>
      <button class="btn sec sm" id="tSetOut">انتهِ عند المشغل</button>
    </div>
    <div class="row" style="margin-top:8px">
      <button class="btn sec sm" id="tPlay">▶ عاين من البداية</button>
      <button class="btn sec sm" id="tReset">إلغاء القص</button>
    </div>
    <div class="btns" style="display:flex;gap:8px;margin-top:12px"><button class="btn" id="tDone" style="flex:1">تم</button></div>
    <p class="small" style="margin-top:8px">المدة الأصلية للملف: ${src.toFixed(1)} ثانية</p>`;
  sheet('✂️ قص المقطع', html, () => {
    const lay = layout(P);
    const clipStart = lay.starts[selIdx] || 0;
    const upd = () => {
      if (c.outSec - c.inSec < 0.2) c.outSec = c.inSec + 0.2;
      el('trimDur').textContent = (c.outSec - c.inSec).toFixed(1);
      renderAll();
    };
    bindRange('tin', (v) => { c.inSec = Math.min(v, c.outSec - 0.2); upd(); }, (v) => v.toFixed(1));
    bindRange('tout', (v) => { c.outSec = Math.max(v, c.inSec + 0.2); upd(); }, (v) => v.toFixed(1));
    el('tSetIn').onclick = () => {
      const local = clamp(playhead - clipStart, 0, clipDur(c));
      c.inSec = clamp(c.inSec + local * (c.speed || 1), 0, c.outSec - 0.2);
      el('tin').value = c.inSec; el('tinv').textContent = c.inSec.toFixed(1); upd();
    };
    el('tSetOut').onclick = () => {
      const local = clamp(playhead - clipStart, 0, clipDur(c));
      c.outSec = clamp(c.inSec + local * (c.speed || 1), c.inSec + 0.2, src);
      el('tout').value = c.outSec; el('toutv').textContent = c.outSec.toFixed(1); upd();
    };
    el('tPlay').onclick = () => { seek(clipStart); play(); };
    el('tReset').onclick = () => { c.inSec = 0; c.outSec = src; el('tin').value = 0; el('tout').value = src; upd(); };
    el('tDone').onclick = () => { closeSheet(); commit('تم القص'); };
  });
}

function openImageDurSheet() {
  const c = needClip(); if (!c) return;
  snapshot();
  const html = `<p class="sub">مدة ظهور الصورة على المسار.</p>
    <label>المدة (ثانية)</label>
    <div class="valline"><input type="range" id="idur" min="0.5" max="15" step="0.5" value="${c.imgDur || 3}"><b id="idurv">${c.imgDur || 3}</b></div>
    <div class="btns" style="display:flex;gap:8px;margin-top:12px"><button class="btn" id="iDone" style="flex:1">تم</button></div>`;
  sheet('🖼 مدة الصورة', html, () => {
    bindRange('idur', (v) => { c.imgDur = v; renderAll(); }, (v) => v + 'ث');
    el('iDone').onclick = () => { closeSheet(); commit('تم'); };
  });
}

// ---- تقسيم ----
function splitAtPlayhead() {
  const lay = layout(P);
  let idx = -1, local = 0;
  for (let i = 0; i < P.clips.length; i++) {
    if (playhead > lay.starts[i] + 0.05 && playhead < lay.starts[i] + lay.durs[i] - 0.05) { idx = i; local = playhead - lay.starts[i]; break; }
  }
  if (idx < 0) return toast('حرّك المؤشر جوّه المقطع اللي عايز تقسيمه');
  const c = P.clips[idx];
  if (c.kind === 'image') {
    const d1 = local, d2 = (c.imgDur || 3) - local;
    if (d1 < 0.3 || d2 < 0.3) return toast('المؤشر قريب من الطرف');
    snapshot();
    const b = JSON.parse(JSON.stringify(c)); b.id = 'c' + uid(); b.imgDur = d2;
    c.imgDur = d1;
    P.clips.splice(idx + 1, 0, b);
    return commit('تم التقسيم');
  }
  const cutSrc = c.inSec + local * (c.speed || 1);
  if (cutSrc - c.inSec < 0.15 || c.outSec - cutSrc < 0.15) return toast('المؤشر قريب من الطرف');
  snapshot();
  const b = JSON.parse(JSON.stringify(c));
  b.id = 'c' + uid();
  b.inSec = cutSrc; b.outSec = c.outSec;
  c.outSec = cutSrc;
  P.clips.splice(idx + 1, 0, b);
  selIdx = idx + 1;
  commit('تم التقسيم');
}

// ---- سرعة ----
function openSpeedSheet() {
  const c = needClip(); if (!c) return;
  if (c.kind === 'image') return toast('الصور مالهاش سرعة');
  snapshot();
  const opts = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
  const html = `<p class="sub">غيّر سرعة المقطع. 0.5 = بطيء، 2 = سريع.</p>
    <div class="chips" id="spChips">${opts.map((s) => `<button class="chip${(c.speed || 1) === s ? ' on' : ''}" data-s="${s}">${s}x</button>`).join('')}</div>
    <label>ضبط دقيق</label>
    <div class="valline"><input type="range" id="spd" min="0.25" max="4" step="0.05" value="${c.speed || 1}"><b id="spdv">${(c.speed || 1)}x</b></div>
    <p class="small">المدة بعد التغيير: <b id="spDur">${clipDur(c).toFixed(1)}</b> ثانية</p>
    <div class="btns" style="display:flex;gap:8px;margin-top:12px"><button class="btn" id="spDone" style="flex:1">تم</button></div>`;
  sheet('⏱ سرعة المقطع', html, () => {
    const set = (v) => {
      c.speed = clamp(v, 0.25, 4);
      el('spDur').textContent = clipDur(c).toFixed(1);
      el('spd').value = c.speed; el('spdv').textContent = c.speed + 'x';
      document.querySelectorAll('#spChips .chip').forEach((b) => b.classList.toggle('on', parseFloat(b.dataset.s) === c.speed));
      renderAll();
    };
    document.querySelectorAll('#spChips .chip').forEach((b) => { b.onclick = () => set(parseFloat(b.dataset.s)); });
    bindRange('spd', set, (v) => v + 'x');
    el('spDone').onclick = () => { closeSheet(); commit('تم'); };
  });
}

// ---- صوت المقطع ----
function openVolSheet() {
  const c = needClip(); if (!c) return;
  snapshot();
  const html = `<p class="sub">صوت المقطع الأصلي.</p>
    <label>مستوى الصوت</label>
    <div class="valline"><input type="range" id="vol" min="0" max="1.5" step="0.05" value="${c.volume == null ? 1 : c.volume}"><b id="volv">${Math.round((c.volume == null ? 1 : c.volume) * 100)}%</b></div>
    <div class="chips"><button class="chip${c.muted ? ' on' : ''}" id="mute">🔇 كتم الصوت</button></div>
    <label>تلاشي الصوت في البداية (ث)</label>
    <div class="valline"><input type="range" id="fin" min="0" max="3" step="0.1" value="${c.fadeIn || 0}"><b id="finv">${(c.fadeIn || 0).toFixed(1)}</b></div>
    <label>تلاشي الصوت في النهاية (ث)</label>
    <div class="valline"><input type="range" id="fout" min="0" max="3" step="0.1" value="${c.fadeOut || 0}"><b id="foutv">${(c.fadeOut || 0).toFixed(1)}</b></div>
    <div class="btns" style="display:flex;gap:8px;margin-top:12px"><button class="btn" id="vDone" style="flex:1">تم</button></div>`;
  sheet('🔊 صوت المقطع', html, () => {
    bindRange('vol', (v) => { c.volume = v; renderAll(); }, (v) => Math.round(v * 100) + '%');
    bindRange('fin', (v) => { c.fadeIn = v; }, (v) => v.toFixed(1));
    bindRange('fout', (v) => { c.fadeOut = v; }, (v) => v.toFixed(1));
    el('mute').onclick = () => { c.muted = !c.muted; el('mute').classList.toggle('on', c.muted); renderAll(); };
    el('vDone').onclick = () => { closeSheet(); commit('تم'); };
  });
}

// ---- فلتر وألوان ----
function openFilterSheet() {
  const c = needClip(); if (!c) return;
  snapshot();
  const f = c.filter || {};
  const html = `<p class="sub">فلاتر جاهزة وتعديل يدوي للإضاءة والتباين والألوان.</p>
    <div class="chips" id="prChips">${Object.keys(PRESETS).map((k) => `<button class="chip${(f.preset || 'none') === k ? ' on' : ''}" data-p="${k}">${PRESETS[k].label}</button>`).join('')}</div>
    <label>الإضاءة</label>
    <div class="valline"><input type="range" id="fbr" min="0.4" max="1.8" step="0.02" value="${f.brightness == null ? 1 : f.brightness}"><b id="fbrv">${(f.brightness == null ? 1 : f.brightness).toFixed(2)}</b></div>
    <label>التباين</label>
    <div class="valline"><input type="range" id="fco" min="0.4" max="1.8" step="0.02" value="${f.contrast == null ? 1 : f.contrast}"><b id="fcov">${(f.contrast == null ? 1 : f.contrast).toFixed(2)}</b></div>
    <label>تشبّع الألوان</label>
    <div class="valline"><input type="range" id="fsa" min="0" max="2" step="0.02" value="${f.saturate == null ? 1 : f.saturate}"><b id="fsav">${(f.saturate == null ? 1 : f.saturate).toFixed(2)}</b></div>
    <div class="btns" style="display:flex;gap:8px;margin-top:12px">
      <button class="btn sec" id="fReset" style="flex:1">إعادة ضبط</button>
      <button class="btn" id="fDone" style="flex:1">تم</button></div>`;
  sheet('🎨 فلتر وتعديل', html, () => {
    const setP = (k) => {
      c.filter = c.filter || {}; c.filter.preset = k;
      document.querySelectorAll('#prChips .chip').forEach((b) => b.classList.toggle('on', b.dataset.p === k));
      renderAll();
    };
    document.querySelectorAll('#prChips .chip').forEach((b) => { b.onclick = () => setP(b.dataset.p); });
    bindRange('fbr', (v) => { c.filter = c.filter || {}; c.filter.brightness = v; renderAll(); }, (v) => v.toFixed(2));
    bindRange('fco', (v) => { c.filter = c.filter || {}; c.filter.contrast = v; renderAll(); }, (v) => v.toFixed(2));
    bindRange('fsa', (v) => { c.filter = c.filter || {}; c.filter.saturate = v; renderAll(); }, (v) => v.toFixed(2));
    el('fReset').onclick = () => {
      c.filter = { preset: 'none', brightness: 1, contrast: 1, saturate: 1 };
      el('fbr').value = 1; el('fco').value = 1; el('fsa').value = 1;
      el('fbrv').textContent = '1.00'; el('fcov').textContent = '1.00'; el('fsav').textContent = '1.00';
      document.querySelectorAll('#prChips .chip').forEach((b) => b.classList.toggle('on', b.dataset.p === 'none'));
      renderAll();
    };
    el('fDone').onclick = () => { closeSheet(); commit('تم'); };
  });
}

// ---- تحويل / تدوير ----
function openTransformSheet() {
  const c = needClip(); if (!c) return;
  snapshot();
  const html = `<p class="sub">تدوير وقلب وملء الإطار، وتلاشي الصورة للأسود.</p>
    <label>تدوير</label>
    <div class="chips" id="rotChips">${[0, 90, 180, 270].map((r) => `<button class="chip${(c.rotate || 0) === r ? ' on' : ''}" data-r="${r}">${r}°</button>`).join('')}</div>
    <label>قلب</label>
    <div class="chips"><button class="chip${c.flipH ? ' on' : ''}" id="flH">↔ أفقي</button><button class="chip${c.flipV ? ' on' : ''}" id="flV">↕ رأسي</button></div>
    <label>ملء الإطار</label>
    <div class="chips"><button class="chip${c.fit !== 'contain' ? ' on' : ''}" id="fitC">ملء (قص)</button><button class="chip${c.fit === 'contain' ? ' on' : ''}" id="fitF">احتواء (كامل)</button></div>
    <label>تلاشي للأسود — بداية (ث)</label>
    <div class="valline"><input type="range" id="vfin" min="0" max="2" step="0.1" value="${c.fadeIn || 0}"><b id="vfinv">${(c.fadeIn || 0).toFixed(1)}</b></div>
    <label>تلاشي للأسود — نهاية (ث)</label>
    <div class="valline"><input type="range" id="vfout" min="0" max="2" step="0.1" value="${c.fadeOut || 0}"><b id="vfoutv">${(c.fadeOut || 0).toFixed(1)}</b></div>
    <div class="btns" style="display:flex;gap:8px;margin-top:12px"><button class="btn" id="trDone" style="flex:1">تم</button></div>`;
  sheet('🔄 تحويل المقطع', html, () => {
    document.querySelectorAll('#rotChips .chip').forEach((b) => {
      b.onclick = () => {
        c.rotate = parseInt(b.dataset.r, 10);
        document.querySelectorAll('#rotChips .chip').forEach((x) => x.classList.toggle('on', x === b));
        renderAll();
      };
    });
    el('flH').onclick = () => { c.flipH = !c.flipH; el('flH').classList.toggle('on', c.flipH); renderAll(); };
    el('flV').onclick = () => { c.flipV = !c.flipV; el('flV').classList.toggle('on', c.flipV); renderAll(); };
    el('fitC').onclick = () => { c.fit = 'cover'; el('fitC').classList.add('on'); el('fitF').classList.remove('on'); renderAll(); };
    el('fitF').onclick = () => { c.fit = 'contain'; el('fitF').classList.add('on'); el('fitC').classList.remove('on'); renderAll(); };
    bindRange('vfin', (v) => { c.fadeIn = v; }, (v) => v.toFixed(1));
    bindRange('vfout', (v) => { c.fadeOut = v; }, (v) => v.toFixed(1));
    el('trDone').onclick = () => { closeSheet(); commit('تم'); };
  });
}

// ---- انتقال ----
function openTransSheet() {
  const c = needClip(); if (!c) return;
  if (selIdx === 0) toast('الانتقال بيظهر بين المقطع الأول والتاني');
  snapshot();
  const html = `<p class="sub">شكل دخول المقطع ده بعد اللي قبله.</p>
    <div class="chips" id="trChips">
      <button class="chip${(c.transIn || 'none') === 'none' ? ' on' : ''}" data-t="none">بدون</button>
      <button class="chip${c.transIn === 'fade' ? ' on' : ''}" data-t="fade">تلاشي للأسود</button>
      <button class="chip${c.transIn === 'dissolve' ? ' on' : ''}" data-t="dissolve">مزج (Crossfade)</button>
    </div>
    <label>مدة الانتقال (ث)</label>
    <div class="valline"><input type="range" id="trd" min="0.2" max="2" step="0.1" value="${c.transDur || 0.5}"><b id="trdv">${(c.transDur || 0.5).toFixed(1)}</b></div>
    <p class="small">التلاشي للأسود بيخلّي الشاشة تسود بين المقطعين، والمزج بيدوّب الاتنين في بعض.</p>
    <div class="btns" style="display:flex;gap:8px;margin-top:12px"><button class="btn" id="tr2Done" style="flex:1">تم</button></div>`;
  sheet('⇄ انتقال', html, () => {
    document.querySelectorAll('#trChips .chip').forEach((b) => {
      b.onclick = () => {
        c.transIn = b.dataset.t;
        document.querySelectorAll('#trChips .chip').forEach((x) => x.classList.toggle('on', x === b));
        renderAll();
      };
    });
    bindRange('trd', (v) => { c.transDur = v; renderAll(); }, (v) => v.toFixed(1));
    el('tr2Done').onclick = () => { closeSheet(); commit('تم'); };
  });
}

// ---- نص ----
const COLORS = ['#ffffff', '#000000', '#f5a524', '#ff4d4d', '#4dd2ff', '#35c27a', '#ff7ad9', '#ffe066'];

function openTextSheet(idx) {
  if (!P.clips.length) return toast('ضيف فيديو الأول');
  const lay = layout(P);
  let o;
  if (idx == null) {
    snapshot();
    const st = clamp(playhead, 0, Math.max(0, lay.total - 0.5));
    o = {
      id: 't' + uid(), type: 'text', text: 'اكتب النص هنا', start: st,
      end: Math.min(lay.total, st + 3), x: 0.5, y: 0.8, size: 0.07,
      color: '#ffffff', bg: 'none', bgA: 0.5, bold: true, shadow: true, stroke: '', anim: 'none'
    };
    P.texts.push(o); idx = P.texts.length - 1;
  } else { snapshot(); o = P.texts[idx]; }
  selKind = 'text'; selIdx = idx;
  const pos = [[0.2, 0.15], [0.5, 0.15], [0.8, 0.15], [0.2, 0.5], [0.5, 0.5], [0.8, 0.5], [0.2, 0.85], [0.5, 0.85], [0.8, 0.85]];
  const html = `
    <label>النص</label>
    <textarea id="txT">${esc(o.text)}</textarea>
    <label>الحجم</label>
    <div class="valline"><input type="range" id="txSize" min="0.03" max="0.22" step="0.005" value="${o.size}"><b id="txSizev">${Math.round(o.size * 100)}</b></div>
    <label>اللون</label>
    <div class="chips" id="txCols">${COLORS.map((c) => `<button class="chip" data-c="${c}" style="background:${c};color:${c === '#ffffff' || c === '#ffe066' ? '#111' : '#fff'};border-color:#334">●</button>`).join('')}</div>
    <label>الموضع</label>
    <div class="grid9" id="txPos">${pos.map((p, i) => `<button data-i="${i}" class="${Math.abs(p[0] - o.x) < 0.02 && Math.abs(p[1] - o.y) < 0.02 ? 'on' : ''}">•</button>`).join('')}</div>
    <label>خلفية النص</label>
    <div class="chips" id="txBg">
      <button class="chip${!o.bg || o.bg === 'none' ? ' on' : ''}" data-b="none">بدون</button>
      <button class="chip${o.bg === '#000000' ? ' on' : ''}" data-b="#000000">أسود</button>
      <button class="chip${o.bg === '#f5a524' ? ' on' : ''}" data-b="#f5a524">برتقالي</button>
      <button class="chip${o.bg === '#ffffff' ? ' on' : ''}" data-b="#ffffff">أبيض</button>
    </div>
    <label>حركة النص</label>
    <div class="chips" id="txAnim">
      ${[['none', 'ثابت'], ['fade', 'ظهور'], ['up', 'من تحت'], ['pop', 'تكبير']].map(([k, l]) => `<button class="chip${(o.anim || 'none') === k ? ' on' : ''}" data-a="${k}">${l}</button>`).join('')}
    </div>
    <div class="chips" style="margin-top:8px">
      <button class="chip${o.bold ? ' on' : ''}" id="txBold">عريض</button>
      <button class="chip${o.shadow ? ' on' : ''}" id="txShadow">ظل</button>
      <button class="chip${o.stroke ? ' on' : ''}" id="txStroke">حدود</button>
    </div>
    <label>من (ث)</label>
    <div class="valline"><input type="range" id="txStart" min="0" max="${lay.total.toFixed(2)}" step="0.1" value="${o.start}"><b id="txStartv">${o.start.toFixed(1)}</b></div>
    <label>إلى (ث)</label>
    <div class="valline"><input type="range" id="txEnd" min="0" max="${lay.total.toFixed(2)}" step="0.1" value="${o.end}"><b id="txEndv">${o.end.toFixed(1)}</b></div>
    <div class="btns" style="display:flex;gap:8px;margin-top:12px">
      <button class="btn bad" id="txDel" style="flex:1">حذف النص</button>
      <button class="btn" id="txDone" style="flex:1">تم</button></div>`;
  sheet('🔤 نص على الفيديو', html, () => {
    const upd = () => { renderAll(); drawStageAt(playhead); };
    el('txT').oninput = (e) => { o.text = e.target.value; upd(); };
    bindRange('txSize', (v) => { o.size = v; upd(); }, (v) => Math.round(v * 100));
    document.querySelectorAll('#txCols .chip').forEach((b) => { b.onclick = () => { o.color = b.dataset.c; upd(); }; });
    document.querySelectorAll('#txPos button').forEach((b) => {
      b.onclick = () => {
        const p = pos[parseInt(b.dataset.i, 10)];
        o.x = p[0]; o.y = p[1];
        document.querySelectorAll('#txPos button').forEach((x) => x.classList.toggle('on', x === b));
        upd();
      };
    });
    document.querySelectorAll('#txBg .chip').forEach((b) => {
      b.onclick = () => {
        o.bg = b.dataset.b;
        document.querySelectorAll('#txBg .chip').forEach((x) => x.classList.toggle('on', x === b));
        upd();
      };
    });
    document.querySelectorAll('#txAnim .chip').forEach((b) => {
      b.onclick = () => {
        o.anim = b.dataset.a;
        document.querySelectorAll('#txAnim .chip').forEach((x) => x.classList.toggle('on', x === b));
        upd();
      };
    });
    el('txBold').onclick = () => { o.bold = !o.bold; el('txBold').classList.toggle('on', o.bold); upd(); };
    el('txShadow').onclick = () => { o.shadow = !o.shadow; el('txShadow').classList.toggle('on', o.shadow); upd(); };
    el('txStroke').onclick = () => { o.stroke = o.stroke ? '' : '#000000'; el('txStroke').classList.toggle('on', !!o.stroke); upd(); };
    bindRange('txStart', (v) => { o.start = Math.min(v, o.end - 0.3); }, (v) => v.toFixed(1));
    bindRange('txEnd', (v) => { o.end = Math.max(v, o.start + 0.3); }, (v) => v.toFixed(1));
    el('txDel').onclick = () => {
      P.texts.splice(idx, 1); selKind = 'clip'; selIdx = 0;
      closeSheet(); commit('تم الحذف');
    };
    el('txDone').onclick = () => { closeSheet(); commit('تم'); };
  });
}

// ---- ملصقات ----
function openStickerSheet() {
  if (!P.clips.length) return toast('ضيف فيديو الأول');
  const EM = ['😀','😂','😍','😎','🔥','⭐','✅','❗','📍','📌','🎉','❤️','👍','👏','💯','🚧','📐','📏','🏗️','🛠️','⚠️','🔴','🟡','🟢','1️⃣','2️⃣','3️⃣','A','B','C','→','←','↑','↓','☀️','🌙'];
  const html = `<p class="sub">دوس على أي رمز يتحط على الفيديو في مكان المؤشر.</p>
    <div class="emojis" id="emGrid">${EM.map((e) => `<button data-e="${e}">${e}</button>`).join('')}</div>`;
  sheet('😀 ملصقات ورموز', html, () => {
    document.querySelectorAll('#emGrid button').forEach((b) => {
      b.onclick = () => {
        const lay = layout(P);
        snapshot();
        const st = clamp(playhead, 0, Math.max(0, lay.total - 0.5));
        P.texts.push({
          id: 't' + uid(), type: 'sticker', text: b.dataset.e, start: st,
          end: Math.min(lay.total, st + 3), x: 0.5, y: 0.5, size: 0.18,
          color: '#fff', bg: 'none', bold: false, shadow: false, stroke: '', anim: 'pop'
        });
        selKind = 'text'; selIdx = P.texts.length - 1;
        closeSheet(); commit('تمت الإضافة');
      };
    });
  });
}

// ---- موسيقى ----
async function importAudioFiles(files) {
  const arr = Array.from(files || []);
  if (!arr.length) return;
  snapshot();
  for (const f of arr) {
    const id = 'b' + uid();
    try { await idbPut('blobs', { id, blob: f, name: f.name, type: f.type }); } catch (e) {}
    blobs.set(id, f);
    objUrls.set(id, URL.createObjectURL(f));
    const dur = await new Promise((res) => {
      const a = new Audio(); a.src = objUrls.get(id);
      a.onloadedmetadata = () => res(isFinite(a.duration) ? a.duration : 0);
      a.onerror = () => res(0);
      setTimeout(() => res(a.duration || 0), 5000);
    });
    P.audios.push({ id: 'a' + uid(), blobId: id, name: f.name, start: 0, offset: 0, volume: 0.6, loop: true, fadeIn: 0.5, fadeOut: 0.5, srcDur: dur });
  }
  commit('تمت إضافة الموسيقى');
}

function openMusicSheet() {
  const tracks = P.audios || [];
  const lay = layout(P);
  const html = `
    <p class="sub">ضيف موسيقى خلفية أو تسجيل صوتي من الموبايل.</p>
    <button class="btn" id="mAdd" style="width:100%">＋ إضافة ملف صوت</button>
    <div style="margin-top:12px">${tracks.length ? tracks.map((t, i) => `
      <div style="background:#0b1118;border:1px solid var(--line);border-radius:12px;padding:10px;margin-bottom:9px">
        <div style="display:flex;gap:8px;align-items:center">
          <b style="flex:1;font-size:13.5px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">🎵 ${esc(t.name)}</b>
          <button class="dl" data-del="${i}" style="background:#3a1a1d;color:#ff9a9a;border:1px solid #5a2a2e;border-radius:8px;padding:5px 8px;font-size:12px;font-family:inherit">حذف</button>
        </div>
        <label style="margin-top:8px">مستوى الصوت</label>
        <div class="valline"><input type="range" data-k="volume" data-i="${i}" min="0" max="1.5" step="0.05" value="${t.volume}"><b>${Math.round(t.volume * 100)}%</b></div>
        <label>يبدأ عند (ث)</label>
        <div class="valline"><input type="range" data-k="start" data-i="${i}" min="0" max="${lay.total.toFixed(2)}" step="0.1" value="${t.start}"><b>${t.start.toFixed(1)}</b></div>
        <label>يبدأ من داخل الملف (ث)</label>
        <div class="valline"><input type="range" data-k="offset" data-i="${i}" min="0" max="${Math.max(1, t.srcDur || 10).toFixed(1)}" step="0.1" value="${t.offset}"><b>${t.offset.toFixed(1)}</b></div>
        <div class="chips" style="margin-top:6px"><button class="chip${t.loop ? ' on' : ''}" data-loop="${i}">🔁 تكرار لحد آخر الفيديو</button></div>
      </div>`).join('') : '<div class="emptyl">مفيش موسيقى مضافة</div>'}</div>`;
  sheet('🎵 موسيقى وصوت', html, () => {
    el('mAdd').onclick = () => el('audioIn').click();
    document.querySelectorAll('[data-del]').forEach((b) => {
      b.onclick = () => {
        snapshot();
        P.audios.splice(parseInt(b.dataset.del, 10), 1);
        closeSheet(); commit('تم الحذف'); openMusicSheet();
      };
    });
    document.querySelectorAll('input[data-k]').forEach((inp) => {
      inp.oninput = () => {
        const i = parseInt(inp.dataset.i, 10), k = inp.dataset.k;
        const t = P.audios[i]; if (!t) return;
        t[k] = parseFloat(inp.value);
        inp.nextElementSibling.textContent = k === 'volume' ? Math.round(t[k] * 100) + '%' : t[k].toFixed(1);
        renderAll();
      };
    });
    document.querySelectorAll('[data-loop]').forEach((b) => {
      b.onclick = () => {
        const t = P.audios[parseInt(b.dataset.loop, 10)];
        t.loop = !t.loop; b.classList.toggle('on', t.loop); renderAll();
      };
    });
  });
}

// ---- ترتيب المقاطع ----
function openOrderSheet() {
  if (!P.clips.length) return toast('مفيش مقاطع');
  const html = `<p class="sub">رتّب المقاطع أو احذف.</p>
    ${P.clips.map((c, i) => `<div class="it">
      <span style="color:var(--mut);font-size:12px;width:18px">${i + 1}</span>
      <span class="nm">${esc(c.name)} <span style="color:var(--mut)">(${clipDur(c).toFixed(1)}ث)</span></span>
      <button class="dl" data-up="${i}" style="background:var(--card2);color:var(--tx);border-color:var(--line)">▲</button>
      <button class="dl" data-dn="${i}" style="background:var(--card2);color:var(--tx);border-color:var(--line)">▼</button>
      <button class="dl" data-rm="${i}">✕</button>
    </div>`).join('')}`;
  sheet('↔ ترتيب المقاطع', html, () => {
    const refresh = () => { closeSheet(); renderAll(); openOrderSheet(); };
    document.querySelectorAll('[data-up]').forEach((b) => {
      b.onclick = () => {
        const i = parseInt(b.dataset.up, 10);
        if (i > 0) { snapshot(); [P.clips[i - 1], P.clips[i]] = [P.clips[i], P.clips[i - 1]]; refresh(); }
      };
    });
    document.querySelectorAll('[data-dn]').forEach((b) => {
      b.onclick = () => {
        const i = parseInt(b.dataset.dn, 10);
        if (i < P.clips.length - 1) { snapshot(); [P.clips[i + 1], P.clips[i]] = [P.clips[i], P.clips[i + 1]]; refresh(); }
      };
    });
    document.querySelectorAll('[data-rm]').forEach((b) => {
      b.onclick = () => {
        snapshot();
        P.clips.splice(parseInt(b.dataset.rm, 10), 1);
        selIdx = 0; refresh();
      };
    });
  });
}

// ---- حذف / نسخ ----
function delSel() {
  snapshot();
  if (selKind === 'text' && P.texts[selIdx]) { P.texts.splice(selIdx, 1); selKind = 'clip'; return commit('تم الحذف'); }
  if (selKind === 'audio' && P.audios[selIdx]) { P.audios.splice(selIdx, 1); selKind = 'clip'; return commit('تم الحذف'); }
  if (!P.clips.length) return toast('مفيش حاجة محددة');
  P.clips.splice(selIdx, 1);
  selIdx = Math.max(0, selIdx - 1);
  playhead = Math.min(playhead, totalDur(P));
  commit('تم الحذف');
}

function dupClip() {
  const c = needClip(); if (!c) return;
  snapshot();
  const b = JSON.parse(JSON.stringify(c));
  b.id = 'c' + uid();
  P.clips.splice(selIdx + 1, 0, b);
  selIdx = selIdx + 1;
  commit('تم النسخ');
}

// ---- إعدادات المشروع ----
function openProjectSheet() {
  snapshot();
  const html = `
    <label>اسم المشروع</label>
    <input type="text" id="pjName" value="${esc(P.name)}">
    <label>نسبة العرض</label>
    <div class="chips" id="pjRatio">${Object.keys(RATIOS).map((k) => `<button class="chip${P.ratio === k ? ' on' : ''}" data-r="${k}">${k.replace(':', ' : ')}</button>`).join('')}</div>
    <label>خلفية الفيديو (لو فيه فراغات)</label>
    <div class="chips" id="pjBg">
      <button class="chip${P.bg !== 'blur' ? ' on' : ''}" data-b="black">أسود</button>
      <button class="chip${P.bg === 'blur' ? ' on' : ''}" data-b="blur">ضبابي</button>
    </div>
    <div class="btns" style="display:flex;gap:8px;margin-top:16px">
      <button class="btn sec" id="pjNew" style="flex:1">مشروع جديد</button>
      <button class="btn bad" id="pjClear" style="flex:1">مسح المشروع</button>
    </div>
    <div class="btns" style="display:flex;gap:8px;margin-top:8px">
      <button class="btn" id="pjDone" style="flex:1">تم</button>
    </div>
    <p class="small" style="margin-top:12px">المشروع بيتحفظ على الموبايل تلقائيًا، ويشتغل من غير إنترنت بعد أول فتح.</p>`;
  sheet('⚙︎ إعدادات المشروع', html, () => {
    el('pjName').oninput = (e) => { P.name = e.target.value || 'مشروع جديد'; el('projName').textContent = P.name; };
    document.querySelectorAll('#pjRatio .chip').forEach((b) => {
      b.onclick = () => {
        P.ratio = b.dataset.r;
        document.querySelectorAll('#pjRatio .chip').forEach((x) => x.classList.toggle('on', x === b));
        renderAll();
      };
    });
    document.querySelectorAll('#pjBg .chip').forEach((b) => {
      b.onclick = () => {
        P.bg = b.dataset.b;
        document.querySelectorAll('#pjBg .chip').forEach((x) => x.classList.toggle('on', x === b));
        renderAll();
      };
    });
    el('pjNew').onclick = () => { closeSheet(); newProjectNow(); };
    el('pjClear').onclick = () => {
      P.clips = []; P.texts = []; P.audios = []; P.caps = [];
      selIdx = 0; playhead = 0;
      closeSheet(); commit('تم مسح المشروع');
    };
    el('pjDone').onclick = () => { closeSheet(); commit(); };
  });
}

function newProjectNow() {
  stopPlay();
  P = newProject();
  selIdx = 0; playhead = 0;
  history.length = 0;
  save();
  renderAll();
  toast('مشروع جديد');
}

// ---------------- التصدير ----------------
let exportOpts = { shortSide: 720, fps: 30, quality: 0.1 };

function openExportSheet() {
  if (!P.clips.length) return toast('ضيف فيديو الأول');
  const lay = layout(P);
  const sz720 = outputSize(P.ratio, 720), sz1080 = outputSize(P.ratio, 1080);
  const html = `
    <p class="sub">التصدير بيتم على الموبايل. الوقت المتوقع تقريبًا 2–4 أضعاف مدة الفيديو.</p>
    <label>الجودة</label>
    <div class="chips" id="exQ">
      <button class="chip${exportOpts.shortSide === 720 ? ' on' : ''}" data-s="720">720p (${sz720.w}×${sz720.h})</button>
      <button class="chip${exportOpts.shortSide === 1080 ? ' on' : ''}" data-s="1080">1080p (${sz1080.w}×${sz1080.h})</button>
    </div>
    <label>الإطارات في الثانية</label>
    <div class="chips" id="exF">
      <button class="chip${exportOpts.fps === 30 ? ' on' : ''}" data-f="30">30</button>
      <button class="chip${exportOpts.fps === 24 ? ' on' : ''}" data-f="24">24</button>
    </div>
    <label>جودة الصورة</label>
    <div class="chips" id="exBit">
      <button class="chip" data-q="0.07">أصغر حجمًا</button>
      <button class="chip on" data-q="0.1">متوازن</button>
      <button class="chip" data-q="0.14">أعلى جودة</button>
    </div>
    <p class="small" style="margin-top:10px">المدة: <b>${fmt(lay.total)}</b> · المقاطع: ${P.clips.length} · النص: ${(P.texts || []).length} · الموسيقى: ${(P.audios || []).length}</p>
    ${lay.total > 300 ? '<div class="warnbox">الفيديو طويل (أكثر من 5 دقايق). التصدير ممكن ياخد وقت وممكن التطبيق يتقفل لو الموبايل مش متحمل. الأفضل تقسيمه.</div>' : ''}
    <div class="btns" style="display:flex;gap:8px;margin-top:14px"><button class="btn" id="exGo" style="flex:1">⬆ ابدأ التصدير</button></div>`;
  sheet('⬆ تصدير الفيديو', html, () => {
    document.querySelectorAll('#exQ .chip').forEach((b) => {
      b.onclick = () => { exportOpts.shortSide = parseInt(b.dataset.s, 10); document.querySelectorAll('#exQ .chip').forEach((x) => x.classList.toggle('on', x === b)); };
    });
    document.querySelectorAll('#exF .chip').forEach((b) => {
      b.onclick = () => { exportOpts.fps = parseInt(b.dataset.f, 10); document.querySelectorAll('#exF .chip').forEach((x) => x.classList.toggle('on', x === b)); };
    });
    document.querySelectorAll('#exBit .chip').forEach((b) => {
      b.onclick = () => { exportOpts.quality = parseFloat(b.dataset.q); document.querySelectorAll('#exBit .chip').forEach((x) => x.classList.toggle('on', x === b)); };
    });
    el('exGo').onclick = () => { closeSheet(); runExport({ ...exportOpts }); };
  });
}

async function runExport(opts) {
  stopPlay();
  const m = el('modal'), b = el('mbox');
  m.classList.add('on');
  b.innerHTML = `<h3>جاري التصدير…</h3><div class="prog"><i id="pg"></i></div><p class="small" id="pgTxt">تجهيز…</p><p class="small" id="pgHint">سيب التطبيق مفتوح لحد ما يخلص.</p>
    <div class="btns"><button class="btn sec" id="pgCancel">إلغاء</button></div>`;
  let cancelled = false;
  el('pgCancel').onclick = () => { cancelled = true; el('pgTxt').textContent = 'جاري الإلغاء…'; };
  let wakeLock = null;
  try { if (navigator.wakeLock) wakeLock = await navigator.wakeLock.request('screen'); } catch (e) {}
  const upd = (s) => {
    const pct = Math.round((s.p || 0) * 100);
    const pg = el('pg'); if (pg) pg.style.width = pct + '%';
    const t = el('pgTxt');
    if (t) {
      if (s.phase === 'audio') t.textContent = 'تجهيز الصوت…';
      else if (s.phase === 'frames') t.textContent = `تصدير الإطارات ${s.frame || 0} من ${s.frames || 0}`;
      else if (s.phase === 'finalize') t.textContent = 'إنهاء الملف…';
      else t.textContent = 'خلص';
    }
  };
  try {
    const blob = await exportProject(P, blobs, urlsByIndex(), opts, upd, () => cancelled);
    try { if (wakeLock) wakeLock.release(); } catch (e) {}
    showResult(blob, opts);
  } catch (e) {
    try { if (wakeLock) wakeLock.release(); } catch (er) {}
    console.error(e);
    const msg = String(e && e.message || e);
    let why = 'حصلت مشكلة في التصدير.';
    if (msg === 'NO_WEBCODECS') why = 'المتصفح ده مش بيدعم التصدير المباشر. حدّث Chrome لأحدث إصدار.';
    else if (msg === 'NO_H264') why = 'المتصفح مش قادر يعمل ترميز H.264 على الجهاز ده. جرّب جودة 720p.';
    else if (msg === 'EMPTY') why = 'مفيش مقاطع في المشروع.';
    else if (msg === 'CANCELLED') why = 'تم إلغاء التصدير.';
    b.innerHTML = `<h3>التصدير ما اتمش</h3><p>${esc(why)}</p><p class="small" style="direction:ltr;text-align:left;color:#8fa2b3">${esc(msg.slice(0, 300))}</p>
      <div class="btns"><button class="btn sec" id="exClose" style="flex:1">تمام</button></div>`;
    el('exClose').onclick = () => m.classList.remove('on');
  }
}

function showResult(blob, opts) {
  const m = el('modal'), b = el('mbox');
  const url = URL.createObjectURL(blob);
  const mb = (blob.size / 1048576).toFixed(1);
  const name = `video-${new Date().toISOString().slice(0, 10)}-${uid()}.mp4`;
  b.innerHTML = `<h3>تم التصدير ✅</h3>
    <video id="resVid" controls playsinline src="${url}"></video>
    <p class="small">الحجم: ${mb} ميجا · المقاس: ${outputSize(P.ratio, opts.shortSide).w}×${outputSize(P.ratio, opts.shortSide).h} · ${opts.fps} إطار/ث</p>
    <div class="btns">
      <button class="btn" id="resShare">📤 مشاركة</button>
      <button class="btn sec" id="resSave">⬇ حفظ في الجهاز</button>
    </div>
    <div class="btns"><button class="btn sec" id="resClose">تمام</button></div>
    <p class="small">لو زر «حفظ» مش بيحمّل في التطبيق، استخدم «مشاركة» واختار «حفظ في الملفات» أو واتساب.</p>`;
  el('resClose').onclick = () => { try { el('resVid').pause(); } catch (e) {} m.classList.remove('on'); };
  el('resSave').onclick = () => saveBlob(blob, name);
  el('resShare').onclick = () => shareBlob(blob, name);
}

function saveBlob(blob, name) {
  const a = document.createElement('a');
  const u = URL.createObjectURL(blob);
  a.href = u; a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(u); a.remove(); }, 60000);
  toast('جاري الحفظ…');
}
async function shareBlob(blob, name) {
  try {
    const f = new File([blob], name, { type: blob.type || 'video/mp4' });
    if (navigator.canShare && navigator.canShare({ files: [f] })) {
      await navigator.share({ files: [f], title: name });
      return;
    }
  } catch (e) { if (String(e).includes('cancel')) return; }
  saveBlob(blob, name);
}

// ---------------- التشغيل ----------------
// ---------------- الكروما ----------------
let pickCb = null;

async function loadBgImg(blobId) {
  if (!blobId || bgImgs.has(blobId)) return;
  const b = blobs.get(blobId);
  if (!b) return;
  const img = new Image();
  img.src = urlOf(blobId);
  await new Promise((r) => { img.onload = r; img.onerror = r; setTimeout(r, 5000); });
  bgImgs.set(blobId, img);
}

function openChromaSheet() {
  const c = needClip(); if (!c) return;
  snapshot();
  if (!c.chroma) c.chroma = Object.assign({}, CHROMA_DEFAULT);
  const k = c.chroma;
  const KEYS = [['#00b140', 'أخضر'], ['#00ff00', 'أخضر فاقع'], ['#0047bb', 'أزرق'], ['#0000ff', 'أزرق فاقع']];
  const BGS = [['none', 'شفاف (أسود)'], ['#ffffff', 'أبيض'], ['#f5a524', 'برتقالي'], ['#2563eb', 'أزرق'], ['#16a34a', 'أخضر']];
  const sw = (hex) => `<button class="chip" data-k="${hex}" style="background:${hex};border-color:#556;min-width:44px">&nbsp;</button>`;
  const html = `<p class="sub">شيل الخلفية الخضرا أو الزرقا من المقطع المحدد. اختار لون الخلفية، وظبط الحساسية لحد ما تختفي، وبعدين اختار الخلفية الجديدة.</p>
    <div class="chips"><button class="chip${k.on ? ' on' : ''}" id="cmOn">${k.on ? 'الكروما شغال' : 'شغّل الكروما'}</button></div>
    <label>لون الخلفية اللي هتتشال</label>
    <div class="chips" id="cmKeys">${KEYS.map((x) => sw(x[0])).join('')}
      <input type="color" id="cmCol" value="${k.color}" style="width:44px;height:38px;border:1px solid var(--line);background:none;border-radius:9px">
      <button class="chip" id="cmPick">التقط من الفيديو 🎯</button></div>
    <label>الحساسية (كل ما زادت اتشال لون أكتر)</label>
    <div class="valline"><input type="range" id="cmSim" min="0.05" max="0.7" step="0.01" value="${k.sim}"><b id="cmSimv"></b></div>
    <label>نعومة الحواف</label>
    <div class="valline"><input type="range" id="cmSm" min="0.01" max="0.3" step="0.01" value="${k.smooth}"><b id="cmSmv"></b></div>
    <label>إزالة انعكاس اللون على الحواف</label>
    <div class="valline"><input type="range" id="cmSp" min="0" max="1" step="0.05" value="${k.spill}"><b id="cmSpv"></b></div>
    <label>الخلفية الجديدة</label>
    <div class="chips" id="cmBgs">${BGS.map((x) => `<button class="chip${!k.bgBlob && (k.bgColor || 'none') === x[0] ? ' on' : ''}" data-b="${x[0]}">${x[1]}</button>`).join('')}
      <button class="chip${k.bgBlob ? ' on' : ''}" id="cmBgImg">${k.bgBlob ? 'صورة ✔' : 'صورة من المعرض'}</button></div>
    <p class="small" style="margin-top:8px">لو عايز فيديو تاني ورا الشخص: حط المقطع الأخضر بعد الخلفية واستخدم «انتقال مزج»، أو اختار صورة خلفية هنا. (فيديو فوق فيديو مش موجود لسه.)</p>
    <div class="btns" style="display:flex;gap:8px;margin-top:12px">
      <button class="btn sec" id="cmOff" style="flex:1">إلغاء الكروما</button>
      <button class="btn" id="cmDone" style="flex:1">تم</button></div>`;
  sheet('🟩 كروما — إزالة الخلفية', html, () => {
    const upd = () => { renderAll(); };
    const paintOn = () => { const b = el('cmOn'); b.classList.toggle('on', k.on); b.textContent = k.on ? 'الكروما شغال' : 'شغّل الكروما'; };
    el('cmOn').onclick = () => { k.on = !k.on; paintOn(); upd(); };
    document.querySelectorAll('#cmKeys [data-k]').forEach((b) => { b.onclick = () => { k.color = b.dataset.k; k.on = true; el('cmCol').value = k.color; paintOn(); upd(); }; });
    el('cmCol').oninput = (e) => { k.color = e.target.value; k.on = true; paintOn(); upd(); };
    bindRange('cmSim', (v) => { k.sim = v; if (k.on) upd(); }, (v) => Math.round(v * 100));
    bindRange('cmSm', (v) => { k.smooth = v; if (k.on) upd(); }, (v) => Math.round(v * 100));
    bindRange('cmSp', (v) => { k.spill = v; if (k.on) upd(); }, (v) => Math.round(v * 100));
    document.querySelectorAll('#cmBgs [data-b]').forEach((b) => {
      b.onclick = () => {
        k.bgColor = b.dataset.b; k.bgBlob = '';
        document.querySelectorAll('#cmBgs .chip').forEach((x) => x.classList.toggle('on', x === b));
        el('cmBgImg').textContent = 'صورة من المعرض';
        upd();
      };
    });
    el('cmBgImg').onclick = () => el('bgIn').click();
    el('cmOff').onclick = () => { k.on = false; closeSheet(); commit('اتلغى الكروما'); };
    el('cmDone').onclick = () => { closeSheet(); commit('تم'); };
    el('cmPick').onclick = () => {
      closeSheet();
      toast('دوس على اللون اللي عايز تشيله في الفيديو');
      pickCb = async (cx, cy) => {
        const was = k.on; k.on = false;
        await drawStageAt(playhead);
        const r = cvs.getBoundingClientRect();
        const x = Math.round((cx - r.left) / r.width * cvs.width), y = Math.round((cy - r.top) / r.height * cvs.height);
        const px = ctx.getImageData(clamp(x - 2, 0, cvs.width - 5), clamp(y - 2, 0, cvs.height - 5), 5, 5).data;
        let R = 0, G = 0, B = 0; const n = px.length / 4;
        for (let i = 0; i < px.length; i += 4) { R += px[i]; G += px[i + 1]; B += px[i + 2]; }
        const hx = (v) => ('0' + Math.round(v / n).toString(16)).slice(-2);
        k.color = '#' + hx(R) + hx(G) + hx(B);
        k.on = true;
        renderAll();
        openChromaSheet();
      };
    };
  });
  bindRangeOutputs();
}
function bindRangeOutputs() {}

async function setBgImage(file) {
  const c = curClip();
  if (!c || !c.chroma || !file) return;
  const id = 'b' + uid();
  try { await idbPut('blobs', { id, blob: file, name: file.name, type: file.type }); } catch (e) {}
  blobs.set(id, file);
  c.chroma.bgBlob = id;
  await loadBgImg(id);
  c.chroma.on = true;
  commit('تمت إضافة الخلفية');
  openChromaSheet();
}

// ---------------- الترجمة التلقائية ----------------
let capJob = null;   // { worker, stage, p, loaded, total }
const MODELS = [
  ['Xenova/whisper-tiny', 'سريع', '41 MB', 'أسرع، دقته أقل (العربي ضعيف)'],
  ['Xenova/whisper-base', 'متوسط', '77 MB', 'توازن كويس (الافتراضي)'],
  ['Xenova/whisper-small', 'دقيق', '249 MB', 'أدق للعربي، أبطأ وبياكل رامات']
];
let capModel = 'Xenova/whisper-base', capLang = 'arabic';

function splitSegs(segs, maxChars, maxWords) {
  const out = [];
  for (const s of segs) {
    const words = String(s.text).split(/\s+/).filter(Boolean);
    if (!words.length) continue;
    const groups = []; let cur = [];
    for (const w of words) {
      const len = cur.join(' ').length + w.length + 1;
      if (cur.length && (len > maxChars || cur.length >= maxWords)) { groups.push(cur); cur = []; }
      cur.push(w);
      if (cur.length >= 3 && /[.!?؟،,؛:]$/.test(w)) { groups.push(cur); cur = []; }
    }
    if (cur.length) groups.push(cur);
    const total = groups.reduce((a, g) => a + g.join(' ').length, 0) || 1;
    const dur = Math.max(0.4, s.end - s.start);
    let t = s.start;
    for (const g of groups) {
      const d = dur * g.join(' ').length / total;
      out.push({ id: 'k' + uid(), start: r1(t), end: r1(Math.max(t + 0.4, t + d)), text: g.join(' ') });
      t += d;
    }
  }
  // منع التداخل
  out.sort((a, b) => a.start - b.start);
  for (let i = 0; i < out.length - 1; i++) if (out[i].end > out[i + 1].start) out[i].end = Math.max(out[i].start + 0.3, r1(out[i + 1].start));
  return out;
}

function srtTime(t) {
  const ms = Math.round(t * 1000), h = Math.floor(ms / 3600000), m = Math.floor(ms % 3600000 / 60000), s = Math.floor(ms % 60000 / 1000), z = ms % 1000;
  const p = (n, w) => String(n).padStart(w, '0');
  return `${p(h, 2)}:${p(m, 2)}:${p(s, 2)},${p(z, 3)}`;
}
function exportSrt() {
  const txt = (P.caps || []).map((c, i) => `${i + 1}\n${srtTime(c.start)} --> ${srtTime(c.end)}\n${c.text}\n`).join('\n');
  saveBlob(new Blob(['\ufeff' + txt], { type: 'text/plain;charset=utf-8' }), (P.name || 'captions') + '.srt');
}

function capStop() {
  if (capJob && capJob.worker) { try { capJob.worker.terminate(); } catch (e) {} }
  capJob = null;
}

function capProgressHtml() {
  const j = capJob;
  if (!j) return '';
  let txt = 'تجهيز الصوت…', pct = 5;
  if (j.stage === 'load') {
    const mb = (v) => (v / 1048576).toFixed(0);
    txt = j.total ? `تحميل نموذج الترجمة ${mb(j.loaded)} / ${mb(j.total)} MB (أول مرة بس)` : 'تحميل نموذج الترجمة…';
    pct = j.total ? 5 + 40 * j.loaded / j.total : 8;
  } else if (j.stage === 'run') { txt = `جاري تحويل الكلام لنص… ${Math.round(j.p * 100)}%`; pct = 50 + 50 * j.p; }
  return `<div class="prog"><i id="cgBar" style="width:${pct}%"></i></div><p class="small" id="cgTxt">${txt}</p>
    <div class="btns" style="display:flex;gap:8px"><button class="btn sec" id="cgCancel" style="flex:1">إلغاء</button></div>`;
}
function capRefresh() {
  const bar = el('cgBar');
  if (!bar) return;
  const h = document.createElement('div'); h.innerHTML = capProgressHtml();
  bar.style.width = h.querySelector('#cgBar').style.width;
  el('cgTxt').textContent = h.querySelector('#cgTxt').textContent;
}

async function startCaptions() {
  stopPlay();
  if (!P.clips.some((c) => c.kind === 'video')) return toast('ضيف فيديو فيه صوت الأول');
  capJob = { stage: 'audio', p: 0, loaded: 0, total: 0, worker: null };
  openCaptionSheet();
  let audio = null;
  try { audio = await speechAudio(P, blobs); } catch (e) { console.error(e); }
  if (!capJob) return;
  if (!audio) { capJob = null; toast('مفيش صوت في المقاطع'); return openCaptionSheet(); }
  let w;
  try { w = new Worker('caption-worker.js', { type: 'module' }); } catch (e) { capJob = null; toast('المتصفح مش بيدعم الترجمة على الجهاز'); return openCaptionSheet(); }
  const job = capJob; job.worker = w; job.stage = 'load';
  capRefresh();
  w.onmessage = (ev) => {
    const m = ev.data;
    if (capJob !== job) return;
    if (m.type === 'stage') { job.stage = m.stage; capRefresh(); }
    else if (m.type === 'dl') { job.loaded = m.loaded; job.total = m.total; capRefresh(); }
    else if (m.type === 'prog') { job.stage = 'run'; job.p = m.p; capRefresh(); }
    else if (m.type === 'done') {
      capStop();
      snapshot();
      const caps = splitSegs(m.segs, 34, 7);
      if (!caps.length) { toast('ما لقيتش كلام واضح في الصوت'); return openCaptionSheet(); }
      P.caps = caps;
      if (!P.capStyle) P.capStyle = Object.assign({}, CAP_DEFAULT);
      commit('الترجمة جاهزة: ' + caps.length + ' سطر');
      openCaptionSheet();
    } else if (m.type === 'error') {
      capStop();
      console.error(m.message);
      toast('الترجمة فشلت: ' + String(m.message).slice(0, 80));
      openCaptionSheet();
    }
  };
  w.onerror = (e) => { if (capJob !== job) return; capStop(); toast('تعذر تحميل محرك الترجمة (محتاج نت أول مرة)'); openCaptionSheet(); };
  w.postMessage({ type: 'run', model: capModel, lang: capLang, audio }, [audio.buffer]);
}

function openCaptionSheet() {
  if (capJob) {
    sheet('💬 ترجمة تلقائية', `<p class="sub">الشغل بيتم على موبايلك، سيب التطبيق مفتوح.</p>${capProgressHtml()}`, () => {
      el('cgCancel').onclick = () => { capStop(); closeSheet(); toast('اتلغت الترجمة'); };
    });
    return;
  }
  if (!(P.caps || []).length) {
    const html = `<p class="sub">بيحوّل كلام الفيديو لنص مترجم على الشاشة ومحروق في الملف المصدّر. بيشتغل على الموبايل نفسه من غير سيرفر. أول مرة محتاج نت لتحميل النموذج، وبعدها بيفضل محفوظ.</p>
      <label>لغة الكلام</label>
      <div class="chips" id="cgLang">${[['arabic', 'عربي'], ['english', 'English'], ['auto', 'تلقائي']].map(([k, l]) => `<button class="chip${capLang === k ? ' on' : ''}" data-l="${k}">${l}</button>`).join('')}</div>
      <label>دقة النموذج</label>
      <div class="chips" id="cgMod">${MODELS.map((m) => `<button class="chip${capModel === m[0] ? ' on' : ''}" data-m="${m[0]}">${m[1]} · ${m[2]}</button>`).join('')}</div>
      <p class="small" id="cgModNote" style="margin-top:6px"></p>
      <div class="warnbox">السرعة على الموبايل: تقريبًا من نص مدة الفيديو لضعفها أو أكتر حسب الجهاز. الكلام الواضح من غير موسيقى عالية بيطلع أدق. راجع النص وعدّله بعد التوليد.</div>
      <div class="btns" style="display:flex;gap:8px;margin-top:12px">
        <button class="btn" id="cgGo" style="flex:1">ابدأ الترجمة</button></div>
      <div class="btns" style="display:flex;gap:8px;margin-top:8px"><button class="btn sec" id="cgAdd" style="flex:1">أو اكتب ترجمة يدوي</button></div>`;
    sheet('💬 ترجمة تلقائية', html, () => {
      const note = () => { const m = MODELS.find((x) => x[0] === capModel); el('cgModNote').textContent = m ? m[3] : ''; };
      note();
      document.querySelectorAll('#cgLang .chip').forEach((b) => { b.onclick = () => { capLang = b.dataset.l; document.querySelectorAll('#cgLang .chip').forEach((x) => x.classList.toggle('on', x === b)); }; });
      document.querySelectorAll('#cgMod .chip').forEach((b) => { b.onclick = () => { capModel = b.dataset.m; document.querySelectorAll('#cgMod .chip').forEach((x) => x.classList.toggle('on', x === b)); note(); }; });
      el('cgGo').onclick = () => startCaptions();
      el('cgAdd').onclick = () => { addCaptionAtPlayhead(); openCaptionSheet(); };
    });
    return;
  }
  // تعديل الترجمة
  if (!P.capStyle) P.capStyle = Object.assign({}, CAP_DEFAULT);
  const st = P.capStyle;
  const posOpts = [[0.14, 'فوق'], [0.5, 'وسط'], [0.82, 'تحت']];
  const items = P.caps.map((c, i) => `<div class="capit" data-i="${i}">
      <div class="row" style="align-items:center;direction:ltr">
        <input type="number" class="cs" step="0.1" min="0" value="${c.start}">
        <input type="number" class="ce" step="0.1" min="0" value="${c.end}">
        <button class="chip cg" style="flex:none">▶</button>
        <button class="chip cd" style="flex:none;color:#ff9a9a">✕</button>
      </div>
      <textarea class="ct">${esc(c.text)}</textarea></div>`).join('');
  const html = `<p class="sub">${P.caps.length} سطر. عدّل النص والتوقيت (بالثواني). الشكل بيتطبق على كل الأسطر ومحروق في الفيديو عند التصدير.</p>
    <label>الحجم</label>
    <div class="valline"><input type="range" id="cpSize" min="0.025" max="0.12" step="0.002" value="${st.size}"><b id="cpSizev"></b></div>
    <label>اللون</label>
    <div class="chips" id="cpCols">${COLORS.map((c) => `<button class="chip" data-c="${c}" style="background:${c};color:${c === '#ffffff' || c === '#ffe066' ? '#111' : '#fff'};border-color:#334">●</button>`).join('')}</div>
    <label>الموضع</label>
    <div class="chips" id="cpPos">${posOpts.map(([y, l]) => `<button class="chip${Math.abs(st.y - y) < 0.05 ? ' on' : ''}" data-y="${y}">${l}</button>`).join('')}</div>
    <label>خلفية</label>
    <div class="chips" id="cpBg">${[['none', 'بدون'], ['#000000', 'أسود'], ['#f5a524', 'برتقالي'], ['#ffffff', 'أبيض']].map(([b, l]) => `<button class="chip${(st.bg || 'none') === b ? ' on' : ''}" data-b="${b}">${l}</button>`).join('')}</div>
    <div class="chips" style="margin-top:8px">
      ${[['none', 'ثابت'], ['fade', 'ظهور'], ['up', 'من تحت'], ['pop', 'تكبير']].map(([k, l]) => `<button class="chip${(st.anim || 'none') === k ? ' on' : ''}" data-a="${k}">${l}</button>`).join('')}
    </div>
    <div class="chips" style="margin-top:8px">
      <button class="chip${st.bold ? ' on' : ''}" id="cpBold">عريض</button>
      <button class="chip${st.shadow ? ' on' : ''}" id="cpShadow">ظل</button>
      <button class="chip${st.stroke ? ' on' : ''}" id="cpStroke">حدود</button>
    </div>
    <label>الأسطر</label>
    <div class="list" id="cpList">${items}</div>
    <div class="chips" style="margin-top:6px">
      <button class="chip" id="cpAdd">＋ سطر عند المؤشر</button>
      <button class="chip" id="cpSrt">حفظ ملف SRT</button>
      <button class="chip" id="cpRe">إعادة التوليد</button>
      <button class="chip" id="cpDel" style="color:#ff9a9a">حذف الترجمة</button>
    </div>
    <div class="btns" style="display:flex;gap:8px;margin-top:12px"><button class="btn" id="cpDone" style="flex:1">تم</button></div>`;
  sheet('💬 الترجمة', html, () => {
    const upd = () => { renderAll(); };
    bindRange('cpSize', (v) => { st.size = v; upd(); }, (v) => Math.round(v * 1000) / 10);
    document.querySelectorAll('#cpCols .chip').forEach((b) => { b.onclick = () => { st.color = b.dataset.c; upd(); }; });
    document.querySelectorAll('#cpPos .chip').forEach((b) => { b.onclick = () => { st.y = parseFloat(b.dataset.y); document.querySelectorAll('#cpPos .chip').forEach((x) => x.classList.toggle('on', x === b)); upd(); }; });
    document.querySelectorAll('#cpBg .chip').forEach((b) => { b.onclick = () => { st.bg = b.dataset.b; document.querySelectorAll('#cpBg .chip').forEach((x) => x.classList.toggle('on', x === b)); upd(); }; });
    document.querySelectorAll('[data-a]').forEach((b) => { b.onclick = () => { st.anim = b.dataset.a; document.querySelectorAll('[data-a]').forEach((x) => x.classList.toggle('on', x === b)); upd(); }; });
    el('cpBold').onclick = () => { st.bold = !st.bold; el('cpBold').classList.toggle('on', st.bold); upd(); };
    el('cpShadow').onclick = () => { st.shadow = !st.shadow; el('cpShadow').classList.toggle('on', st.shadow); upd(); };
    el('cpStroke').onclick = () => { st.stroke = st.stroke ? '' : '#000000'; el('cpStroke').classList.toggle('on', !!st.stroke); upd(); };
    const list = el('cpList');
    list.addEventListener('input', (e) => {
      const row = e.target.closest('.capit'); if (!row) return;
      const c = P.caps[parseInt(row.dataset.i, 10)]; if (!c) return;
      if (e.target.classList.contains('ct')) c.text = e.target.value;
      else if (e.target.classList.contains('cs')) c.start = Math.max(0, parseFloat(e.target.value) || 0);
      else if (e.target.classList.contains('ce')) c.end = Math.max(c.start + 0.2, parseFloat(e.target.value) || 0);
      upd();
    });
    list.addEventListener('click', (e) => {
      const row = e.target.closest('.capit'); if (!row) return;
      const i = parseInt(row.dataset.i, 10);
      if (e.target.classList.contains('cg')) { seek(P.caps[i].start + 0.05); }
      else if (e.target.classList.contains('cd')) { snapshot(); P.caps.splice(i, 1); commit(); openCaptionSheet(); }
    });
    el('cpAdd').onclick = () => { addCaptionAtPlayhead(); openCaptionSheet(); };
    el('cpSrt').onclick = exportSrt;
    el('cpRe').onclick = () => { snapshot(); P.caps = []; commit(); openCaptionSheet(); };
    el('cpDel').onclick = () => { snapshot(); P.caps = []; closeSheet(); commit('اتحذفت الترجمة'); };
    el('cpDone').onclick = () => { closeSheet(); commit('تم'); };
  });
}

function addCaptionAtPlayhead() {
  if (!P.clips.length) return toast('ضيف فيديو الأول');
  snapshot();
  const lay = layout(P);
  const s = clamp(playhead, 0, Math.max(0, lay.total - 0.5));
  P.caps = P.caps || [];
  P.caps.push({ id: 'k' + uid(), start: r1(s), end: r1(Math.min(lay.total, s + 2.5)), text: 'نص الترجمة' });
  P.caps.sort((a, b) => a.start - b.start);
  if (!P.capStyle) P.capStyle = Object.assign({}, CAP_DEFAULT);
  commit();
}

async function loadSaved() {
  let saved = null;
  try { saved = await idbGet('projects', 'current'); } catch (e) {}
  if (saved && saved.clips) {
    P = saved;
    const ids = new Set();
    P.clips.forEach((c) => ids.add(c.blobId));
    (P.audios || []).forEach((a) => ids.add(a.blobId));
    let missing = 0;
    for (const id of ids) {
      try {
        const rec = await idbGet('blobs', id);
        if (rec && rec.blob) blobs.set(id, rec.blob);
        else missing++;
      } catch (e) { missing++; }
    }
    if (missing) toast('فيه ملفات مش موجودة في المشروع القديم');
    P.caps = P.caps || [];
    if (!P.capStyle) P.capStyle = Object.assign({}, CAP_DEFAULT);
    for (const c of P.clips) if (c.chroma && c.chroma.bgBlob) { try { const rec = await idbGet('blobs', c.chroma.bgBlob); if (rec && rec.blob) { blobs.set(c.chroma.bgBlob, rec.blob); await loadBgImg(c.chroma.bgBlob); } } catch (e) {} }
  } else {
    P = newProject();
  }
}

function wire() {
  el('btnPlay').onclick = () => {
    if (playing) { stopPlay(); renderAll(); }
    else play();
  };
  el('btnAddTop').onclick = () => el('fileIn').click();
  el('btnUndo').onclick = undo;
  el('btnProj').onclick = openProjectSheet;
  el('btnExport').onclick = openExportSheet;
  el('zIn').onclick = () => { pxPerSec = clamp(pxPerSec * 1.35, 14, 220); renderTimeline(); };
  el('zOut').onclick = () => { pxPerSec = clamp(pxPerSec / 1.35, 14, 220); renderTimeline(); };
  const bf = el('btnFit');
  if (bf) bf.onclick = () => {
    const w = el('stageWrap');
    if (document.fullscreenElement) document.exitFullscreen();
    else if (w.requestFullscreen) w.requestFullscreen().catch(() => {});
  };
  el('fileIn').onchange = async (e) => { const f = Array.from(e.target.files || []); e.target.value = ''; await importFiles(f); };
  el('audioIn').onchange = async (e) => { const f = Array.from(e.target.files || []); e.target.value = ''; await importAudioFiles(f); };
  el('bgIn').onchange = async (e) => { const f = (e.target.files || [])[0]; e.target.value = ''; await setBgImage(f); };
  el('stage').onclick = (ev) => { if (pickCb) { const cb = pickCb; pickCb = null; cb(ev.clientX, ev.clientY); return; } if (playing) { stopPlay(); renderAll(); } else play(); };

  const tl = el('tl');
  const posToTime = (clientX) => {
    const sc = el('tlScroll');
    const r = sc.getBoundingClientRect();
    return (clientX - r.left + sc.scrollLeft) / pxPerSec;
  };
  let dragging = false;
  tl.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.clip') || e.target.closest('.obar')) return;
    stopPlay(); dragging = true; seek(posToTime(e.clientX));
  });
  window.addEventListener('pointermove', (e) => { if (dragging) seek(posToTime(e.clientX)); });
  window.addEventListener('pointerup', () => { dragging = false; });
  document.addEventListener('visibilitychange', () => { if (document.hidden && playing) { stopPlay(); renderAll(); } });
}

async function boot() {
  renderTools();
  wire();
  await loadSaved();
  renderAll();
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  window.__vid.ready = true;
}

// أدوات الاختبار
window.__vid.exportNow = async (opts) => {
  const blob = await exportProject(P, blobs, urlsByIndex(), opts || { shortSide: 720, fps: 30, quality: 0.1 }, () => {}, () => false);
  const ab = await blob.arrayBuffer();
  const u8 = new Uint8Array(ab);
  let s = '';
  for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode.apply(null, u8.subarray(i, i + 8192));
  return { size: blob.size, type: blob.type, b64: btoa(s) };
};
window.__vid.addText = (text, o) => {
  const lay = layout(P);
  const item = Object.assign({
    id: 't' + uid(), type: 'text', text, start: 0, end: Math.min(lay.total, 3),
    x: 0.5, y: 0.5, size: 0.08, color: '#ffffff', bg: 'none', bgA: 0.5,
    bold: true, shadow: true, stroke: '', anim: 'none'
  }, o || {});
  P.texts.push(item); renderAll(); return item;
};
window.__vid.addMusic = async (blob, name) => {
  const id = 'b' + uid();
  await idbPut('blobs', { id, blob, name, type: blob.type });
  blobs.set(id, blob); objUrls.set(id, URL.createObjectURL(blob));
  const dur = await new Promise((res) => {
    const a = new Audio(); a.src = objUrls.get(id);
    a.onloadedmetadata = () => res(isFinite(a.duration) ? a.duration : 0);
    a.onerror = () => res(0);
    setTimeout(() => res(a.duration || 0), 5000);
  });
  P.audios.push({ id: 'a' + uid(), blobId: id, name: name || 'music', start: 0, offset: 0, volume: 0.6, loop: true, fadeIn: 0.3, fadeOut: 0.3, srcDur: dur });
  renderAll();
};
window.__vid.runCaptions = (model, lang) => { capModel = model; capLang = lang; startCaptions(); };
window.__vid.capJob = () => (capJob ? { stage: capJob.stage, p: capJob.p, loaded: capJob.loaded, total: capJob.total } : null);
window.__vid.setBgImage = setBgImage;
window.__vid.setClip = (i, patch) => { Object.assign(P.clips[i], patch); renderAll(); };

boot();
