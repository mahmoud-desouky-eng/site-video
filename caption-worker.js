// عامل الترجمة التلقائية: Whisper يشتغل على الموبايل نفسه (transformers.js + ONNX wasm)
const VER = '3.7.6';
const LIB = `https://cdn.jsdelivr.net/npm/@huggingface/transformers@${VER}/dist/transformers.min.js`;
let asr = null, asrModel = '';
let cancelled = false;

function post(m) { self.postMessage(m); }

function rms(a, s, e) { let x = 0; const n = Math.max(1, e - s); for (let i = s; i < e; i++) x += a[i] * a[i]; return Math.sqrt(x / n); }

// نقطة قطع هادية قرب نهاية النافذة عشان منقطعش كلمة في النص
function cutPoint(a, s, maxLen, sr) {
  const end = Math.min(a.length, s + maxLen);
  if (end >= a.length) return a.length;
  const lo = s + Math.floor(maxLen * 0.7), fr = Math.floor(sr * 0.02);
  let best = end, bv = 1e9;
  for (let p = lo; p + fr < end; p += fr) { const v = rms(a, p, p + fr); if (v < bv) { bv = v; best = p + (fr >> 1); } }
  return best;
}

self.onmessage = async (ev) => {
  const m = ev.data;
  if (m.type === 'cancel') { cancelled = true; return; }
  if (m.type !== 'run') return;
  cancelled = false;
  try {
    const { pipeline, env } = await import(LIB);
    env.allowLocalModels = false;
    env.useBrowserCache = true;
    post({ type: 'stage', stage: 'load' });
    if (!asr || asrModel !== m.model) {
      asr = null;
      const files = {};
      asr = await pipeline('automatic-speech-recognition', m.model, {
        dtype: 'q8', device: 'wasm',
        progress_callback: (p) => {
          if (p && p.file && p.status === 'progress') {
            files[p.file] = { loaded: p.loaded || 0, total: p.total || 0 };
            let l = 0, t = 0;
            for (const k in files) { l += files[k].loaded; t += files[k].total; }
            post({ type: 'dl', loaded: l, total: t });
          }
        }
      });
      asrModel = m.model;
    }
    if (cancelled) return post({ type: 'cancelled' });
    post({ type: 'stage', stage: 'run' });
    const a = m.audio, sr = 16000;
    const segs = [];
    let s = 0;
    const gate = Math.max(0.004, rms(a, 0, a.length) * 0.08);
    while (s < a.length) {
      if (cancelled) return post({ type: 'cancelled' });
      const e = cutPoint(a, s, sr * 28, sr);
      const w = a.subarray(s, e);
      post({ type: 'prog', p: s / a.length });
      if (e - s > sr * 0.4 && rms(w, 0, w.length) > gate) {
        const opts = { task: 'transcribe', return_timestamps: true };
        if (m.lang && m.lang !== 'auto') opts.language = m.lang;
        const r = await asr(w, opts);
        const off = s / sr, len = (e - s) / sr;
        const ch = (r && r.chunks && r.chunks.length) ? r.chunks : [{ text: r && r.text || '', timestamp: [0, len] }];
        for (const c of ch) {
          const t = String(c.text || '').trim();
          if (!t) continue;
          const t0 = (c.timestamp && c.timestamp[0] != null) ? c.timestamp[0] : 0;
          const t1 = (c.timestamp && c.timestamp[1] != null) ? c.timestamp[1] : len;
          segs.push({ text: t, start: off + t0, end: off + Math.max(t1, t0 + 0.3) });
        }
      }
      s = e;
    }
    post({ type: 'done', segs });
  } catch (err) {
    post({ type: 'error', message: String(err && err.message || err) });
  }
};
