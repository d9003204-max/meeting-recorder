// 裝置上語音辨識 (Whisper)：音訊不離開手機。
// 為了省記憶體（iPhone 記憶體不足會讓 Safari 當掉），主程式一次只送一小段（約 28 秒）過來。
// 一律使用 WASM：iPhone 上的 WebGPU 會多吃記憶體也較不穩定。
import { pipeline, env, Tensor } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1";

env.allowLocalModels = false;
try { env.backends.onnx.wasm.numThreads = 1; } catch {}

let asr = null, loadedKey = "";

// 語言偵測：transformers.js 不指定語言時會直接當成英文（中文、台語會被「翻」成英文），
// 所以自己做：把音訊送進模型，只看第一個字是哪個語言標記的機率最高。
async function detectLang(audio, cands) {
  const gc = asr.model.generation_config;
  const { input_features } = await asr.processor(audio.subarray(0, 30 * 16000));
  const ids = new Tensor("int64", BigInt64Array.from([BigInt(gc.decoder_start_token_id)]), [1, 1]);
  const out = await asr.model({ input_features, decoder_input_ids: ids });
  const L = out.logits, V = L.dims.at(-1), base = L.data.length - V;
  const sc = [];
  for (const c of cands) { const id = gc.lang_to_id?.[`<|${c}|>`]; if (id != null) sc.push([c, Number(L.data[base + id])]); }
  if (!sc.length) return null;
  const mx = Math.max(...sc.map(x => x[1])); let z = 0;
  for (const x of sc) { x[1] = Math.exp(x[1] - mx); z += x[1]; }
  const probs = {}; for (const [c, v] of sc) probs[c] = v / z;
  return probs;
}

// 偏好中文（手機語言是中文時）：除非其他語言明顯勝出，否則當成中文；台語也會落在中文。
// 判斷不明確時沿用上一段的語言，避免一句話裡語言跳來跳去。
function chooseLang(ps, prefer, prev) {
  if (!ps.length) return prefer || prev || null;
  const [top, pTop] = ps[0], p = Object.fromEntries(ps);
  if (prefer && top !== prefer) {
    const pp = p[prefer] || 0;
    if (!(pTop > 0.5 && pTop > 2 * pp)) return prefer;
  }
  if (pTop < 0.45 && prev) return prev;
  return top;
}

self.onmessage = async e => {
  const d = e.data || {};
  try {
    if (d.type === "load") {
      if (!asr || loadedKey !== d.model) {
        asr = null;
        asr = await pipeline("automatic-speech-recognition", d.model,
          { device: "wasm", dtype: "q8", progress_callback: p => self.postMessage({ type: "load", p }) });
        loadedKey = d.model;
      }
      self.postMessage({ type: "ready" });
    } else if (d.type === "chunk") {
      const opts = { task: "transcribe", return_timestamps: true };
      let probs = null;
      if (d.language) opts.language = d.language;
      else if (d.detect) {
        try { probs = await detectLang(d.audio, d.detect); } catch (err) { probs = null; }
        const ps = probs ? Object.entries(probs).sort((a, b) => b[1] - a[1]) : [];
        opts.language = chooseLang(ps, d.prefer, d.prev);
      }
      const r = await asr(d.audio, opts);
      const dur = d.audio.length / 16000;
      const chunks = (r.chunks && r.chunks.length) ? r.chunks : [{ timestamp: [0, dur], text: r.text || "" }];
      const segments = [];
      for (const c of chunks) {
        const text = (c.text || "").trim(); if (!text) continue;
        const s = (c.timestamp?.[0] ?? 0) + d.offset, en = (c.timestamp?.[1] ?? dur) + d.offset;
        segments.push({ t: +s.toFixed(2), end: +en.toFixed(2), text });
      }
      self.postMessage({ type: "chunk-done", id: d.id, segments, lang: opts.language || null, probs });
    }
  } catch (err) {
    self.postMessage({ type: "error", message: String(err && err.message || err) });
  }
};
