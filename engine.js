// محرك المونتاج: حساب المسار الزمني، رسم الإطارات، وخلط الصوت، والتصدير MP4
import { Muxer, ArrayBufferTarget } from './mp4-muxer.mjs';

export const RATIOS = { '9:16': [9, 16], '16:9': [16, 9], '1:1': [1, 1], '4:5': [4, 5] };

export const PRESETS = {
  none:    { label: 'بدون',       f: '' },
  vivid:   { label: 'ساطع',       f: 'saturate(1.35) contrast(1.08)' },
  warm:    { label: 'دافئ',       f: 'sepia(0.22) saturate(1.25) hue-rotate(-8deg)' },
  cool:    { label: 'بارد',       f: 'saturate(1.05) hue-rotate(12deg) brightness(1.02)' },
  mono:    { label: 'أبيض وأسود', f: 'grayscale(1) contrast(1.12)' },
  cinema:  { label: 'سينمائي',    f: 'contrast(1.18) saturate(0.9) brightness(0.95) sepia(0.12)' },
  soft:    { label: 'باهت',       f: 'contrast(0.9) brightness(1.08) saturate(0.85)' },
  vintage: { label: 'قديم',       f: 'sepia(0.45) contrast(0.95) saturate(0.85) brightness(1.03)' }
};

export const CAP_DEFAULT = { y: 0.82, size: 0.052, color: '#ffffff', bg: '#000000', bgA: 0.55, bold: true, shadow: true, stroke: '', anim: 'none' };

export function clamp(v, a, b) { return v < a ? a : v > b ? b : v; }

export function filterStr(c) {
  const p = PRESETS[(c.filter && c.filter.preset) || 'none'] || PRESETS.none;
  const f = c.filter || {};
  const b = f.brightness == null ? 1 : f.brightness;
  const ct = f.contrast == null ? 1 : f.contrast;
  const s = f.saturate == null ? 1 : f.saturate;
  const extra = (b !== 1 || ct !== 1 || s !== 1) ? `brightness(${b}) contrast(${ct}) saturate(${s})` : '';
  return (p.f + ' ' + extra).trim();
}

export function clipDur(c) {
  if (c.kind === 'image') return Math.max(0.3, c.imgDur || 3);
  return Math.max(0.1, (c.outSec - c.inSec) / (c.speed || 1));
}

// بدايات المقاطع على المسار الزمني (الانتقال المزج يقلل المدة الكلية)
export function layout(p) {
  const durs = (p.clips || []).map(clipDur);
  const starts = [];
  let t = 0;
  for (let i = 0; i < durs.length; i++) {
    if (i > 0) {
      const cur = p.clips[i];
      if (cur.transIn === 'dissolve') {
        const ov = Math.min(cur.transDur || 0.5, durs[i - 1] * 0.5, durs[i] * 0.5);
        t -= ov;
      }
    }
    starts.push(Math.max(0, t));
    t = Math.max(0, t) + durs[i];
  }
  return { durs, starts, total: Math.max(0, t) };
}

export function totalDur(p) { return layout(p).total; }

export function activeAt(lay, p, t) {
  const out = [];
  for (let i = 0; i < lay.starts.length; i++) {
    const s = lay.starts[i], e = s + lay.durs[i];
    if (t >= s - 1e-6 && t < e - 1e-6) out.push({ i, local: t - s });
  }
  return out;
}

function easeOut(x) { return 1 - Math.pow(1 - clamp(x, 0, 1), 3); }

function roundRect(ctx, x, y, w, h, r) {
  r = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawFitPlain(ctx, W, H, src, clip, alpha) {
  const sw = src.videoWidth || src.naturalWidth || 0;
  const sh = src.videoHeight || src.naturalHeight || 0;
  if (!sw || !sh) return;
  const rot = ((clip.rotate || 0) % 360 + 360) % 360;
  const rw = (rot === 90 || rot === 270) ? sh : sw;
  const rh = (rot === 90 || rot === 270) ? sw : sh;
  const scale = (clip.fit === 'contain') ? Math.min(W / rw, H / rh) : Math.max(W / rw, H / rh);
  ctx.save();
  ctx.globalAlpha = alpha;
  const f = filterStr(clip);
  if (f) ctx.filter = f;
  ctx.translate(W / 2, H / 2);
  if (rot) ctx.rotate(rot * Math.PI / 180);
  if (clip.flipH) ctx.scale(-1, 1);
  if (clip.flipV) ctx.scale(1, -1);
  ctx.drawImage(src, -sw * scale / 2, -sh * scale / 2, sw * scale, sh * scale);
  ctx.restore();
}

// ---------- الكروما (إزالة الخلفية الخضراء/الزرقاء) ----------
export const bgImgs = new Map();   // blobId -> HTMLImageElement (صورة خلفية الكروما)
export const CHROMA_DEFAULT = { on: false, color: '#00b140', sim: 0.34, smooth: 0.1, spill: 0.6, bgColor: 'none', bgBlob: '' };
let scr = null, sctx = null;

function hexRgb(h) {
  const m = /^#?([0-9a-f]{6})$/i.exec(h || '');
  const n = m ? parseInt(m[1], 16) : 0x00b140;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

// يطبق الكروما على بيانات بكسل RGBA (يعدل ألفا ويشيل انعكاس اللون)
export function keyPixels(d, c) {
  const [kr, kg, kb] = hexRgb(c.color);
  const kcb = 128 - 0.168736 * kr - 0.331264 * kg + 0.5 * kb;
  const kcr = 128 + 0.5 * kr - 0.418688 * kg - 0.081312 * kb;
  const sim = clamp(c.sim == null ? 0.34 : c.sim, 0, 1);
  const sm = Math.max(0.005, c.smooth == null ? 0.1 : c.smooth);
  const spill = clamp(c.spill == null ? 0.6 : c.spill, 0, 1);
  const dom = (kg >= kr && kg >= kb) ? 1 : (kb >= kr && kb >= kg) ? 2 : 0;   // القناة الغالبة
  const inv = 1 / 181;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i], g = d[i + 1], b = d[i + 2];
    const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
    const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
    const dx = cb - kcb, dy = cr - kcr;
    const dist = Math.sqrt(dx * dx + dy * dy) * inv;
    let a = (dist - sim) / sm;
    a = a <= 0 ? 0 : a >= 1 ? 1 : a;
    if (a < 1 && a > 0 || (a === 1 && spill > 0)) {
      if (spill > 0) {
        if (dom === 1) { const lim = (r + b) * 0.5; if (g > lim) d[i + 1] = g - (g - lim) * spill; }
        else if (dom === 2) { const lim = (r + g) * 0.5; if (b > lim) d[i + 2] = b - (b - lim) * spill; }
        else { const lim = (g + b) * 0.5; if (r > lim) d[i] = r - (r - lim) * spill; }
      }
    }
    d[i + 3] = a * d[i + 3];
  }
}

function drawBgCover(ctx, W, H, img) {
  const sw = img.naturalWidth || img.width, sh = img.naturalHeight || img.height;
  if (!sw || !sh) return;
  const s = Math.max(W / sw, H / sh);
  ctx.drawImage(img, (W - sw * s) / 2, (H - sh * s) / 2, sw * s, sh * s);
}

function drawKeyed(ctx, W, H, src, clip, alpha) {
  const c = clip.chroma;
  if (!scr) { scr = document.createElement('canvas'); sctx = scr.getContext('2d', { willReadFrequently: true }); }
  if (scr.width !== W || scr.height !== H) { scr.width = W; scr.height = H; }
  sctx.setTransform(1, 0, 0, 1, 0, 0);
  sctx.clearRect(0, 0, W, H);
  drawFitPlain(sctx, W, H, src, clip, 1);
  const id = sctx.getImageData(0, 0, W, H);
  keyPixels(id.data, c);
  sctx.putImageData(id, 0, 0);
  ctx.save();
  ctx.globalAlpha = alpha;
  const bi = c.bgBlob ? bgImgs.get(c.bgBlob) : null;
  if (bi) drawBgCover(ctx, W, H, bi);
  else if (c.bgColor && c.bgColor !== 'none') { ctx.fillStyle = c.bgColor; ctx.fillRect(0, 0, W, H); }
  ctx.drawImage(scr, 0, 0);
  ctx.restore();
}

function drawFit(ctx, W, H, src, clip, alpha) {
  if (clip.chroma && clip.chroma.on) return drawKeyed(ctx, W, H, src, clip, alpha);
  drawFitPlain(ctx, W, H, src, clip, alpha);
}

function drawClip(ctx, W, H, clip, src, alpha, local) {
  const dur = clipDur(clip);
  let a = alpha;
  if (clip.fadeIn > 0 && local < clip.fadeIn) a *= local / clip.fadeIn;
  if (clip.fadeOut > 0 && local > dur - clip.fadeOut) a *= Math.max(0, (dur - local) / clip.fadeOut);
  if (a <= 0.002) return;
  drawFit(ctx, W, H, src, clip, a);
}

export function overlayVisible(o, t) { return t >= o.start - 1e-6 && t <= o.end + 1e-6; }

export function drawOverlay(ctx, W, H, o, t) {
  if (!overlayVisible(o, t)) return;
  const dur = Math.max(0.1, o.end - o.start);
  const lt = t - o.start;
  const A = Math.min(0.4, dur / 3);
  let alpha = 1, dy = 0, sc = 1;
  if (o.anim === 'fade') {
    alpha = Math.min(1, lt / A, (dur - lt) / A);
  } else if (o.anim === 'up') {
    const p1 = clamp(lt / A, 0, 1), p2 = clamp((dur - lt) / A, 0, 1);
    alpha = Math.min(p1, p2);
    dy = (1 - easeOut(p1)) * H * 0.06;
  } else if (o.anim === 'pop') {
    const p1 = clamp(lt / (A * 0.8), 0, 1), p2 = clamp((dur - lt) / A, 0, 1);
    alpha = Math.min(1, p1 * 1.4, p2);
    sc = 0.75 + 0.25 * easeOut(p1);
  }
  if (alpha <= 0.004) return;

  const size = Math.max(8, (o.size || 0.07) * H);
  const weight = o.bold ? '800' : '500';
  const font = `${weight} ${size}px system-ui,-apple-system,"Segoe UI",Roboto,"Noto Naskh Arabic",Tahoma,sans-serif`;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.translate(o.x * W, o.y * H + dy);
  ctx.scale(sc, sc);
  ctx.font = font;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.direction = /[\u0590-\u08FF]/.test(String(o.text || '')) ? 'rtl' : 'ltr';

  if (o.type === 'sticker') {
    ctx.fillText(o.text, 0, 0);
    ctx.restore();
    return;
  }

  // لفّ النص على أكثر من سطر
  const maxW = W * 0.88;
  const words = String(o.text || '').split(/\s+/).filter(Boolean);
  const lines = [];
  let cur = '';
  for (const w of words) {
    const test = cur ? cur + ' ' + w : w;
    if (ctx.measureText(test).width > maxW && cur) { lines.push(cur); cur = w; }
    else cur = test;
  }
  if (cur) lines.push(cur);
  if (!lines.length) { ctx.restore(); return; }
  const lh = size * 1.28;
  const blockH = lh * lines.length;
  const y0 = -blockH / 2 + lh / 2;

  if (o.bg && o.bg !== 'none') {
    let wmax = 0;
    for (const l of lines) wmax = Math.max(wmax, ctx.measureText(l).width);
    const padX = size * 0.32, padY = size * 0.18;
    ctx.save();
    ctx.globalAlpha = alpha * (o.bgA == null ? 0.55 : o.bgA);
    ctx.fillStyle = o.bg;
    roundRect(ctx, -wmax / 2 - padX, -blockH / 2 - padY, wmax + padX * 2, blockH + padY * 2, size * 0.24);
    ctx.fill();
    ctx.restore();
    ctx.globalAlpha = alpha;
  }
  if (o.shadow) {
    ctx.shadowColor = 'rgba(0,0,0,.75)';
    ctx.shadowBlur = size * 0.22;
    ctx.shadowOffsetY = size * 0.04;
  }
  if (o.stroke) {
    ctx.lineWidth = Math.max(1.5, size * 0.09);
    ctx.strokeStyle = o.stroke;
    ctx.lineJoin = 'round';
    for (let i = 0; i < lines.length; i++) ctx.strokeText(lines[i], 0, y0 + i * lh);
  }
  ctx.fillStyle = o.color || '#ffffff';
  for (let i = 0; i < lines.length; i++) ctx.fillText(lines[i], 0, y0 + i * lh);
  ctx.restore();
}

// ---------- تجهيز المصادر ----------
function mkVideo() {
  const v = document.createElement('video');
  v.muted = true; v.playsInline = true; v.preload = 'auto';
  v.setAttribute('playsinline', ''); v.crossOrigin = 'anonymous';
  return v;
}

export function seekTo(el, t) {
  return new Promise(res => {
    const target = Math.max(0, t);
    if (el.readyState >= 2 && Math.abs(el.currentTime - target) < 0.004) return res();
    let done = false;
    const fin = () => { if (done) return; done = true; el.removeEventListener('seeked', fin); res(); };
    el.addEventListener('seeked', fin);
    try {
      const max = isFinite(el.duration) ? Math.max(0, el.duration - 0.02) : target;
      el.currentTime = Math.min(target, max);
    } catch (e) { fin(); }
    setTimeout(fin, 900);
  });
}

function waitMeta(el) {
  return new Promise(res => {
    if (el.readyState >= 1) return res();
    let done = false;
    const fin = () => { if (done) return; done = true; el.removeEventListener('loadedmetadata', fin); res(); };
    el.addEventListener('loadedmetadata', fin);
    setTimeout(fin, 4000);
  });
}

class SourcePool {
  constructor(project, urls) {
    this.p = project;
    this.urls = urls;          // Map clipIndex -> objectURL
    this.slots = [ { el: mkVideo(), idx: -1 }, { el: mkVideo(), idx: -1 } ];
    this.imgs = new Map();
  }
  async image(i) {
    if (this.imgs.has(i)) return this.imgs.get(i);
    const img = new Image();
    img.src = this.urls.get(i);
    await new Promise(r => { img.onload = r; img.onerror = r; setTimeout(r, 5000); });
    this.imgs.set(i, img);
    return img;
  }
  async prepare(i, srcTime) {
    const clip = this.p.clips[i];
    if (!clip) return null;
    if (clip.kind === 'image') return await this.image(i);
    let slot = this.slots.find(s => s.idx === i);
    if (!slot) {
      slot = this.slots.find(s => s.idx === -1) || this.slots[0];
      const url = this.urls.get(i);
      if (!url) return null;
      slot.el.src = url;
      slot.idx = i;
      await waitMeta(slot.el);
    }
    await seekTo(slot.el, srcTime);
    return slot.el;
  }
  destroy() {
    for (const s of this.slots) { try { s.el.removeAttribute('src'); s.el.load(); } catch (e) {} }
    this.imgs.clear();
  }
}

// ---------- الصوت ----------
function gainEnv(param, start, dur, fadeIn, fadeOut, level) {
  const t0 = Math.max(0, start);
  const lv = Math.max(0.0001, level == null ? 1 : level);
  param.setValueAtTime(0.0001, t0);
  const fi = Math.min(fadeIn || 0, dur * 0.9);
  if (fi > 0.01) param.linearRampToValueAtTime(lv, t0 + fi);
  else param.setValueAtTime(lv, t0 + 0.005);
  const fo = Math.min(fadeOut || 0, dur * 0.9);
  if (fo > 0.01) {
    param.setValueAtTime(lv, Math.max(t0 + fi + 0.01, t0 + dur - fo));
    param.linearRampToValueAtTime(0.0001, t0 + dur);
  }
}

export function hasAudio(p) {
  return (p.audios || []).length > 0 || (p.clips || []).some(c => c.kind === 'video' && !c.muted && (c.volume || 0) > 0);
}

export async function mixAudio(p, lay, blobs, sampleRate, AudioCtor) {
  if (!hasAudio(p)) return null;
  const ctx = new AudioCtor(2, Math.max(1, Math.ceil(lay.total * sampleRate)), sampleRate);
  const cache = new Map();
  const decode = async (blobId) => {
    if (cache.has(blobId)) return cache.get(blobId);
    let buf = null;
    const blob = blobs.get(blobId);
    if (blob) {
      try { buf = await ctx.decodeAudioData(await blob.arrayBuffer()); } catch (e) { buf = null; }
    }
    cache.set(blobId, buf);
    return buf;
  };

  for (let i = 0; i < p.clips.length; i++) {
    const c = p.clips[i];
    if (c.kind !== 'video' || c.muted || !(c.volume > 0)) continue;
    const buf = await decode(c.blobId);
    if (!buf) continue;
    const dur = lay.durs[i];
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.playbackRate.value = c.speed || 1;
    const g = ctx.createGain();
    // مستوى الصوت + تلاشي الدخول والخروج
    gainEnv(g.gain, lay.starts[i], dur, c.fadeIn, c.fadeOut, c.volume);
    src.connect(g).connect(ctx.destination);
    const srcDur = Math.max(0.01, (c.outSec - c.inSec));
    try { src.start(lay.starts[i], Math.max(0, c.inSec), srcDur); } catch (e) {}
  }

  for (const a of (p.audios || [])) {
    const buf = await decode(a.blobId);
    if (!buf || !(a.volume > 0)) continue;
    const start = Math.max(0, a.start || 0);
    if (start >= lay.total) continue;
    const avail = Math.max(0.05, lay.total - start);
    const src = ctx.createBufferSource();
    src.buffer = buf;
    src.loop = !!a.loop;
    if (a.loop) { src.loopStart = 0; src.loopEnd = buf.duration; }
    const g = ctx.createGain();
    gainEnv(g.gain, start, avail, a.fadeIn || 0, a.fadeOut || 0, a.volume);
    src.connect(g).connect(ctx.destination);
    const off = Math.max(0, Math.min(a.offset || 0, Math.max(0, buf.duration - 0.05)));
    try {
      if (a.loop) src.start(start, off);
      else src.start(start, off, Math.min(avail, Math.max(0.05, buf.duration - off)));
    } catch (e) {}
  }

  return await ctx.startRendering();
}

// ---------- التصدير ----------
export function outputSize(ratio, shortSide) {
  const [rw, rh] = RATIOS[ratio] || RATIOS['9:16'];
  let w, h;
  if (rw <= rh) { w = shortSide; h = Math.round(shortSide * rh / rw); }
  else { h = shortSide; w = Math.round(shortSide * rw / rh); }
  const even = (n) => Math.max(2, Math.round(n / 2) * 2);
  return { w: even(w), h: even(h) };
}

async function pickVideoCodec(w, h, fps, bitrate) {
  const big = Math.max(w, h) > 1280;
  const cands = big
    ? ['avc1.4d0028', 'avc1.640028', 'avc1.420028', 'avc1.42001f']
    : ['avc1.42001f', 'avc1.4d0028', 'avc1.640028'];
  for (const c of cands) {
    try {
      const r = await VideoEncoder.isConfigSupported({ codec: c, width: w, height: h, bitrate, framerate: fps });
      if (r && r.supported) return c;
    } catch (e) {}
  }
  return null;
}

async function pickAudioCodec(sampleRate) {
  for (const c of ['mp4a.40.2', 'opus']) {
    try {
      const r = await AudioEncoder.isConfigSupported({ codec: c, sampleRate, numberOfChannels: 2, bitrate: 128000 });
      if (r && r.supported) return c;
    } catch (e) {}
  }
  return null;
}

export function webCodecsSupported() {
  return typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined' && typeof Muxer !== 'undefined';
}

/**
 * تصدير المشروع إلى MP4.
 * opts: {shortSide, fps, quality}
 * onProgress({phase, p, frame, frames})
 */
export async function exportProject(p, blobs, urls, opts, onProgress, isCancelled) {
  if (!webCodecsSupported()) throw new Error('NO_WEBCODECS');
  const fps = opts.fps || 30;
  const { w: W, h: H } = outputSize(p.ratio || '9:16', opts.shortSide || 720);
  const bitrate = Math.round(W * H * fps * (opts.quality || 0.1));
  const vcodec = await pickVideoCodec(W, H, fps, bitrate);
  if (!vcodec) throw new Error('NO_H264');

  const lay = layout(p);
  if (!p.clips.length) throw new Error('EMPTY');

  const sampleRate = 48000;
  const acodec = hasAudio(p) ? await pickAudioCodec(sampleRate) : null;

  onProgress({ phase: 'audio', p: 0.02 });

  // 1) خلط الصوت
  let mix = null;
  if (acodec) {
    mix = await mixAudio(p, lay, blobs, sampleRate, OfflineAudioContext);
    onProgress({ phase: 'audio', p: 0.1 });
  }

  // 2) تجهيز الـ muxer
  const target = new ArrayBufferTarget();
  const muxOpts = {
    target,
    video: { codec: 'avc', width: W, height: H, frameRate: fps },
    fastStart: 'in-memory'
  };
  if (acodec) muxOpts.audio = { codec: acodec === 'opus' ? 'opus' : 'aac', numberOfChannels: 2, sampleRate };
  const muxer = new Muxer(muxOpts);

  let encErr = null;
  const venc = new VideoEncoder({
    output: (chunk, meta) => { try { muxer.addVideoChunk(chunk, meta); } catch (e) { encErr = e; } },
    error: (e) => { encErr = e; }
  });
  venc.configure({ codec: vcodec, width: W, height: H, bitrate, framerate: fps });

  let aenc = null;
  if (acodec) {
    aenc = new AudioEncoder({
      output: (chunk, meta) => { try { muxer.addAudioChunk(chunk, meta); } catch (e) { encErr = e; } },
      error: (e) => { encErr = e; }
    });
    aenc.configure({ codec: acodec, sampleRate, numberOfChannels: 2, bitrate: 128000 });
  }

  // 3) الصوت أولاً (سريع نسبيًا)
  if (aenc && mix) {
    const total = mix.length;
    const CH = mix.numberOfChannels;
    const CHUNK = 8192;
    for (let off = 0; off < total; off += CHUNK) {
      const n = Math.min(CHUNK, total - off);
      const data = new Float32Array(n * CH);
      for (let c = 0; c < CH; c++) {
        const src = mix.getChannelData(c);
        data.set(src.subarray(off, off + n), c * n);
      }
      const ad = new AudioData({
        format: 'f32-planar', sampleRate, numberOfFrames: n, numberOfChannels: CH,
        timestamp: Math.round(off / sampleRate * 1e6), data
      });
      aenc.encode(ad);
      ad.close();
      if (aenc.encodeQueueSize > 20) await new Promise(r => setTimeout(r, 0));
    }
    await aenc.flush();
    onProgress({ phase: 'audio', p: 0.14 });
  }

  // 4) الإطارات
  const canvas = document.createElement('canvas');
  canvas.width = W; canvas.height = H;
  const ctx = canvas.getContext('2d', { alpha: false });
  const pool = new SourcePool(p, urls);
  const frames = Math.max(1, Math.round(lay.total * fps));
  const sources = new Map();
  const getSrc = (i) => sources.get(i) || null;

  try {
    for (let f = 0; f < frames; f++) {
      if (isCancelled && isCancelled()) throw new Error('CANCELLED');
      if (encErr) throw encErr;
      const t = f / fps;
      const acts = activeAt(lay, p, t);
      sources.clear();
      for (const a of acts) {
        const c = p.clips[a.i];
        const srcT = c.kind === 'image' ? 0 : Math.max(0, Math.min((c.outSec || 0), (c.inSec || 0) + a.local * (c.speed || 1)));
        const el = await pool.prepare(a.i, srcT);
        if (el) sources.set(a.i, el);
      }
      drawComposition(ctx, W, H, p, lay, t, getSrc);
      const frame = new VideoFrame(canvas, {
        timestamp: Math.round(f * 1e6 / fps),
        duration: Math.round(1e6 / fps)
      });
      venc.encode(frame, { keyFrame: f % Math.round(fps * 2) === 0 });
      frame.close();
      if (venc.encodeQueueSize > 6) {
        await new Promise(r => {
          const check = () => (venc.encodeQueueSize <= 3 ? r() : setTimeout(check, 4));
          check();
        });
      }
      if (f % 3 === 0) onProgress({ phase: 'frames', p: 0.14 + 0.8 * (f / frames), frame: f, frames });
    }
    await venc.flush();
    if (encErr) throw encErr;
    onProgress({ phase: 'finalize', p: 0.97 });
    muxer.finalize();
    const buf = target.buffer;
    onProgress({ phase: 'done', p: 1 });
    return new Blob([buf], { type: 'video/mp4' });
  } finally {
    pool.destroy();
    try { venc.close(); } catch (e) {}
    try { if (aenc) aenc.close(); } catch (e) {}
  }
}

export function drawComposition(ctx, W, H, p, lay, t, getSrc) {
  ctx.save();
  ctx.filter = 'none';
  ctx.globalAlpha = 1;
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, W, H);
  const acts = activeAt(lay, p, t);

  if (p.bg === 'blur' && acts.length) {
    const a0 = acts[0], clip = p.clips[a0.i], src = getSrc(a0.i);
    if (src && !(clip.chroma && clip.chroma.on)) {
      ctx.save();
      ctx.filter = 'blur(26px) brightness(0.5) saturate(0.9)';
      drawFit(ctx, W, H, src, { rotate: clip.rotate, flipH: clip.flipH, flipV: clip.flipV, fit: 'cover', filter: {} }, 1);
      ctx.restore();
    }
  }

  for (let k = 0; k < acts.length; k++) {
    const a = acts[k], clip = p.clips[a.i], src = getSrc(a.i);
    if (!src) continue;
    let alpha = 1;
    if (k > 0) {
      const ovStart = lay.starts[a.i];
      const ovEnd = lay.starts[a.i - 1] + lay.durs[a.i - 1];
      alpha = clamp((t - ovStart) / Math.max(0.01, ovEnd - ovStart), 0, 1);
    }
    drawClip(ctx, W, H, clip, src, alpha, a.local);
  }

  for (const o of (p.texts || [])) drawOverlay(ctx, W, H, o, t);
  if (p.caps && p.caps.length) {
    const st = p.capStyle || CAP_DEFAULT;
    for (const cp of p.caps) {
      if (t < cp.start - 1e-6 || t > cp.end + 1e-6) continue;
      drawOverlay(ctx, W, H, Object.assign({ type: 'text' }, st, { text: cp.text, start: cp.start, end: cp.end, x: 0.5 }), t);
    }
  }
  ctx.restore();
             }

// صوت الكلام للترجمة التلقائية: 16kHz أحادي، بنفس توقيت المسار الزمني (يحترم القص والسرعة)
export async function speechAudio(p, blobs) {
  const pp = { clips: p.clips.map(c => Object.assign({}, c, { muted: false, volume: 1 })), audios: [] };
  const lay = layout(p);
  const buf = await mixAudio(pp, lay, blobs, 16000, OfflineAudioContext);
  if (!buf) return null;
  const n = buf.length, ch = buf.numberOfChannels;
  const out = new Float32Array(n);
  for (let c = 0; c < ch; c++) { const d = buf.getChannelData(c); for (let i = 0; i < n; i++) out[i] += d[i] / ch; }
  return out;
}
