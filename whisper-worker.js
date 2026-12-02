// 裝置上語音辨識 (Whisper)：音訊不離開手機。
// 為了省記憶體（iPhone 記憶體不足會讓 Safari 當掉），主程式一次只送一小段（約 28 秒）過來。
// 一律使用 WASM：iPhone 上的 WebGPU 會多吃記憶體也較不穩定。
import { pipeline, env } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1";

env.allowLocalModels = false;
try { env.backends.onnx.wasm.numThreads = 1; } catch {}

let asr = null, loadedKey = "";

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
      if (d.language) opts.language = d.language;
      const r = await asr(d.audio, opts);
      const dur = d.audio.length / 16000;
      const chunks = (r.chunks && r.chunks.length) ? r.chunks : [{ timestamp: [0, dur], text: r.text || "" }];
      const segments = [];
      for (const c of chunks) {
        const text = (c.text || "").trim(); if (!text) continue;
        const s = (c.timestamp?.[0] ?? 0) + d.offset, en = (c.timestamp?.[1] ?? dur) + d.offset;
        segments.push({ t: +s.toFixed(2), end: +en.toFixed(2), text });
      }
      self.postMessage({ type: "chunk-done", id: d.id, segments });
    }
  } catch (err) {
    self.postMessage({ type: "error", message: String(err && err.message || err) });
  }
};
