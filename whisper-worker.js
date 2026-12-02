// 裝置上語音辨識 (Whisper)：音訊不離開手機。
// 防幻覺：先依音量切段、靜音段直接略過（Whisper 最容易在靜音處「編造」文字）。
import { pipeline, env } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1";

env.allowLocalModels = false;

const SR = 16000;
let asr = null, loadedKey = "";

function rms(a) { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * a[i]; return Math.sqrt(s / Math.max(1, a.length)); }

// 在 [from, to) 範圍內找最安靜的 0.2 秒，從那裡切，避免把一個字切成兩半。
function quietestCut(a, from, to) {
  const step = SR / 5; let best = to, bestE = Infinity;
  for (let p = from; p + step <= to; p += step / 2) {
    const e = rms(a.subarray(p, p + step));
    if (e < bestE) { bestE = e; best = p + step / 2; }
  }
  return Math.floor(best);
}

async function load(model) {
  const progress_callback = p => self.postMessage({ type: "load", p });
  const hasGPU = !!(self.navigator && self.navigator.gpu);
  if (hasGPU) {
    try {
      return await pipeline("automatic-speech-recognition", model,
        { device: "webgpu", dtype: { encoder_model: "fp32", decoder_model_merged: "q4" }, progress_callback });
    } catch (_) { /* 退回 WASM */ }
  }
  return await pipeline("automatic-speech-recognition", model, { device: "wasm", dtype: "q8", progress_callback });
}

self.onmessage = async e => {
  const { type, audio, model, language } = e.data || {};
  if (type !== "run") return;
  try {
    if (!asr || loadedKey !== model) { asr = await load(model); loadedKey = model; }
    self.postMessage({ type: "ready" });
    const WIN = 28 * SR, out = [];
    // 依整段錄音的音量決定靜音門檻（太小聲的環境也能辨識）
    const noise = Math.max(0.002, Math.min(0.01, rms(audio) * 0.12));
    let pos = 0;
    while (pos < audio.length) {
      let end = Math.min(audio.length, pos + WIN);
      if (end < audio.length) end = quietestCut(audio, end - 4 * SR, end);
      const slice = audio.subarray(pos, end);
      if (rms(slice) > noise) {
        const opts = { task: "transcribe", return_timestamps: true };
        if (language) opts.language = language;
        const r = await asr(slice, opts);
        const chunks = (r.chunks && r.chunks.length) ? r.chunks : [{ timestamp: [0, slice.length / SR], text: r.text || "" }];
        for (const c of chunks) {
          const s = (c.timestamp?.[0] ?? 0) + pos / SR;
          const en = (c.timestamp?.[1] ?? slice.length / SR) + pos / SR;
          const text = (c.text || "").trim();
          if (text) out.push({ t: +s.toFixed(2), end: +en.toFixed(2), text });
        }
      }
      pos = end;
      self.postMessage({ type: "progress", done: pos, total: audio.length });
    }
    self.postMessage({ type: "done", segments: out });
  } catch (err) {
    self.postMessage({ type: "error", message: String(err && err.message || err) });
  }
};
