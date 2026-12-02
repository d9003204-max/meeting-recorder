// 免金鑰翻譯：在手機上執行翻譯模型（音訊與文字都不上傳）。
// 英文用 opus-mt（較小、較快），其他語言用 NLLB-200（支援 200 種語言）。
import { pipeline, env } from "https://cdn.jsdelivr.net/npm/@huggingface/transformers@3.8.1";

env.allowLocalModels = false;
let tr = null, loaded = "";

self.onmessage = async e => {
  const { type, texts, model, src, tgt } = e.data || {};
  if (type !== "translate") return;
  try {
    if (!tr || loaded !== model) {
      tr = await pipeline("translation", model, { dtype: "q8", device: "wasm", progress_callback: p => self.postMessage({ type: "load", p }) });
      loaded = model;
    }
    self.postMessage({ type: "ready" });
    const out = [];
    for (let i = 0; i < texts.length; i++) {
      const t = (texts[i] || "").trim();
      let r = "";
      if (t) {
        const opts = { max_new_tokens: 256 };
        if (src) { opts.src_lang = src; opts.tgt_lang = tgt; }
        const res = await tr(t, opts);
        r = ((Array.isArray(res) ? res[0] : res)?.translation_text || "").trim();
      }
      out.push(r);
      self.postMessage({ type: "progress", done: i + 1, total: texts.length });
    }
    self.postMessage({ type: "done", out });
  } catch (err) {
    self.postMessage({ type: "error", message: String(err && err.message || err) });
  }
};
