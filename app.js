// 會議錄音轉寫 — 單頁 PWA。資料全部存在本機 IndexedDB；只有「翻譯／摘要」時才把文字送到 Claude API。
export const APP_VERSION = "1.5.0";
export const APP_RELEASED = "2026-12-04";

import { extractiveSummary } from "./local-summary.js";
import { polishZh, applyGlossary, numberMismatch, buildUnits, distribute } from "./zh-polish.js";

const SDK_URL = "https://cdn.jsdelivr.net/npm/@anthropic-ai/sdk@1.9.0/+esm";
const OPENCC_URL = "https://cdn.jsdelivr.net/npm/opencc-js@1.0.5/dist/umd/cn2t.js";

// ---------- 語言 ----------
// mode: polish = 已是中文，只做校對與標點；translate = 翻譯成繁體中文
const LANGS = [
  { code: "auto", name: "自動偵測：中文、台語、英文、日文…（建議）", whisper: null, mode: "translate" },
  { code: "zh-TW", name: "只有中文／台語（全程不會出現外語時）", whisper: "chinese", mode: "polish" },
  { code: "cmn-Hans-CN", name: "中文（簡體／中國）", whisper: "chinese", mode: "polish" },
  { code: "yue-Hant-HK", name: "粵語（廣東話）", whisper: "chinese", mode: "translate" },
  { code: "nan-TW", name: "台語為主（以中文字記錄）", whisper: "chinese", mode: "polish", sr: "zh-TW" },
  { code: "en-US", name: "English 英語", whisper: "english", mode: "translate" },
  { code: "ja-JP", name: "日本語 日語", whisper: "japanese", mode: "translate" },
  { code: "ko-KR", name: "한국어 韓語", whisper: "korean", mode: "translate" },
  { code: "vi-VN", name: "Tiếng Việt 越南語", whisper: "vietnamese", mode: "translate" },
  { code: "th-TH", name: "ไทย 泰語", whisper: "thai", mode: "translate" },
  { code: "id-ID", name: "Bahasa Indonesia 印尼語", whisper: "indonesian", mode: "translate" },
  { code: "ms-MY", name: "Bahasa Melayu 馬來語", whisper: "malay", mode: "translate" },
  { code: "fil-PH", name: "Filipino 菲律賓語", whisper: "tagalog", mode: "translate" },
  { code: "fr-FR", name: "Français 法語", whisper: "french", mode: "translate" },
  { code: "de-DE", name: "Deutsch 德語", whisper: "german", mode: "translate" },
  { code: "es-ES", name: "Español 西班牙語", whisper: "spanish", mode: "translate" },
  { code: "it-IT", name: "Italiano 義大利語", whisper: "italian", mode: "translate" },
  { code: "pt-BR", name: "Português 葡萄牙語", whisper: "portuguese", mode: "translate" },
  { code: "ru-RU", name: "Русский 俄語", whisper: "russian", mode: "translate" },
  { code: "ar-SA", name: "العربية 阿拉伯語", whisper: "arabic", mode: "translate" },
  { code: "hi-IN", name: "हिन्दी 印地語", whisper: "hindi", mode: "translate" },
];
// 每段文字的語言（簡碼）：zh 中文（含台語、粵語，以中文字記錄）、en、ja、ko…
const SHORT = c => ({ cmn: "zh", nan: "zh", yue: "zh" })[String(c).split("-")[0]] || String(c).split("-")[0];
const LANG_NAME = { zh: "中文", en: "英文", ja: "日文", ko: "韓文", vi: "越南文", th: "泰文", id: "印尼文", ms: "馬來文", fil: "菲律賓文",
  fr: "法文", de: "德文", es: "西班牙文", it: "義大利文", pt: "葡萄牙文", ru: "俄文", ar: "阿拉伯文", hi: "印地文" };
const langName = k => LANG_NAME[k] || k;
function detectSegLang(text, meetingCode = "auto") {
  if (/[\u3040-\u30ff]/.test(text)) return "ja";
  if (/[\uac00-\ud7af]/.test(text)) return "ko";
  if (/[\u0e00-\u0e7f]/.test(text)) return "th";
  if (/[\u0400-\u04ff]/.test(text)) return "ru";
  if (/[\u0600-\u06ff]/.test(text)) return "ar";
  if (/[\u0900-\u097f]/.test(text)) return "hi";
  const han = (text.match(/[\u4e00-\u9fff]/g) || []).length, lat = (text.match(/[A-Za-z]/g) || []).length;
  const k = SHORT(meetingCode);
  if (han && han * 2 >= lat) return "zh";
  if (lat) return ["zh", "ja", "ko", "th", "ru", "ar", "hi", "auto"].includes(k) ? "en" : k;
  return k === "auto" ? "zh" : k;
}
function langStats(segs) {
  const n = {}; let tot = 0;
  for (const s of segs || []) { const w = (s.text || "").length; n[s.lang || "zh"] = (n[s.lang || "zh"] || 0) + w; tot += w; }
  return Object.entries(n).map(([k, v]) => ({ k, pct: Math.round(v / Math.max(1, tot) * 100) })).filter(x => x.pct >= 3).sort((a, b) => b.pct - a.pct);
}
const statsLabel = m => (m.langStats?.length ? m.langStats.map(x => `${langName(x.k)} ${x.pct}%`).join("・") : langOf(m.lang).name);
const IS_IOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
// iPhone 記憶體有限：其他語言先用小模型翻成英文，再翻成中文（一次只載入一個約 100MB 的模型）
const OPUS_TO_EN = { ja: "Xenova/opus-mt-ja-en", ko: "Xenova/opus-mt-ko-en", vi: "Xenova/opus-mt-vi-en", id: "Xenova/opus-mt-id-en", th: "Xenova/opus-mt-th-en",
  fr: "Xenova/opus-mt-fr-en", de: "Xenova/opus-mt-de-en", es: "Xenova/opus-mt-es-en", it: "Xenova/opus-mt-it-en", ru: "Xenova/opus-mt-ru-en",
  ar: "Xenova/opus-mt-ar-en", hi: "Xenova/opus-mt-hi-en" };
// 多語翻譯（電腦）：M2M100。實測 NLLB 會把「需要再檢討」翻成「沒有任何問題」，意思相反，所以不用。
const LOCAL_MT = { en: { model: "Xenova/opus-mt-en-zh", size: "約 110 MB" }, multi: { model: "Xenova/m2m100_418M", size: "約 630 MB" } };
const M2M = { en: "en", ja: "ja", ko: "ko", vi: "vi", th: "th", id: "id", ms: "ms", fil: "tl", fr: "fr", de: "de", es: "es", it: "it", pt: "pt", ru: "ru", ar: "ar", hi: "hi" };
const langOf = code => LANGS.find(l => l.code === code) || LANGS[0];

const MODELS = [
  { id: "claude-opus-5-5", name: "Claude Opus 5.5（預設，品質最佳）" },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5（較快、較省）" },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5（最快、最省）" },
];
// 自動偵測時讓模型在這些語言中判斷（Whisper 的語言代碼）
const DETECT_CODES = ["zh", "en", "ja", "ko", "vi", "th", "id", "ms", "tl", "fr", "de", "es", "it", "pt", "ru", "ar", "hi"];
const WHISPER_MODELS = [
  { id: "onnx-community/whisper-tiny", name: "省記憶體（約 40MB，準確度較低）" },
  { id: "onnx-community/whisper-base", name: "標準（約 80MB，較快，中文台語準確度普通）" },
  { id: "onnx-community/whisper-small", name: "精準（約 250MB，建議；中文、台語明顯較準）" },
];
const BITRATES = [
  { v: 16000, name: "精簡 16 kbps（約 7 MB／小時）" },
  { v: 24000, name: "標準 24 kbps（約 11 MB／小時）" },
  { v: 32000, name: "清晰 32 kbps（約 14 MB／小時）" },
];

// ---------- 設定 ----------
const ZH_DEVICE = /^zh/i.test(navigator.language || "") || (navigator.languages || []).some(l => /^zh/i.test(l));
const DEFAULTS = { engine: "auto", autoTranslate: false, apiKey: "", model: "claude-opus-5-5", lang: "auto", bitrate: 24000, liveSR: true, autoProcess: true,
  whisperModel: "onnx-community/whisper-small", glossary: "", theme: "auto", sort: "date-desc", recentLocs: [] };
function loadSettings() { try { return { ...DEFAULTS, ...JSON.parse(localStorage.getItem("mr.settings") || "{}") }; } catch { return { ...DEFAULTS }; } }
let S = loadSettings();
function saveSettings() { try { localStorage.setItem("mr.settings", JSON.stringify(S)); } catch {} applyTheme(); }
function applyTheme() { if (S.theme === "auto") document.documentElement.removeAttribute("data-theme"); else document.documentElement.dataset.theme = S.theme; }
applyTheme();
if (!S.v12) { S.v12 = true; saveSettings(); }
// v1.4：舊版「自動偵測」會把中文、台語誤辨識成英文；中文手機改回預設「中文／台語」（多國語言會議仍可選自動偵測）
if (!S.v14) { S.v14 = true; saveSettings(); }
// v1.5：實測發現固定中文會把英文、日文辨識成亂碼；自動偵測（偏向中文）四種語言都正確，所以改回自動偵測。
// 辨識模型改用「精準」：實測中文、台語準確度明顯比「標準」好。
if (!S.v15) {
  if (S.lang === "zh-TW") S.lang = "auto";
  if (S.whisperModel === "onnx-community/whisper-base") S.whisperModel = "onnx-community/whisper-small";
  S.v15 = true; saveSettings();
}

// ---------- IndexedDB ----------
let dbp;
function db() {
  return dbp ||= new Promise((res, rej) => {
    const r = indexedDB.open("meeting-rec", 1);
    r.onupgradeneeded = () => { const d = r.result; d.createObjectStore("meetings", { keyPath: "id" }); d.createObjectStore("audio"); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
}
async function tx(store, mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction(store, mode); const s = t.objectStore(store); let out;
    Promise.resolve(fn(s)).then(v => { out = v; });
    t.oncomplete = () => res(out); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
  });
}
const req = r => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
const DB = {
  all: () => tx("meetings", "readonly", s => req(s.getAll())),
  get: id => tx("meetings", "readonly", s => req(s.get(id))),
  put: m => tx("meetings", "readwrite", s => { m.updatedAt = new Date().toISOString(); s.put(m); }),
  del: id => Promise.all([tx("meetings", "readwrite", s => s.delete(id)), tx("audio", "readwrite", s => s.delete(id))]),
  getAudio: id => tx("audio", "readonly", s => req(s.get(id))),
  putAudio: (id, blob) => tx("audio", "readwrite", s => s.put(blob, id)),
};

// ---------- 當機保護 ----------
// 處理前記下「正在做什麼」；如果 Safari 因記憶體不足當掉，下次開啟就知道，不會自動再跑一次而一直當掉。
const BUSY_KEY = "mr.busy";
function setBusy(id, step) { try { localStorage.setItem(BUSY_KEY, JSON.stringify({ id, step, at: Date.now() })); } catch {} }
function clearBusy() { try { localStorage.removeItem(BUSY_KEY); } catch {} }

// ---------- 小工具 ----------
const $ = (sel, el = document) => el.querySelector(sel);
const esc = s => String(s ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const WD = "日一二三四五六";
function fmtT(sec) {
  sec = Math.max(0, Math.floor(sec || 0)); const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60;
  return (h ? h + ":" + String(m).padStart(2, "0") : String(m).padStart(2, "0")) + ":" + String(s).padStart(2, "0");
}
function fmtDate(iso, withTime = true) {
  const d = new Date(iso); const p = n => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${p(d.getMonth() + 1)}/${p(d.getDate())}（${WD[d.getDay()]}）` + (withTime ? ` ${p(d.getHours())}:${p(d.getMinutes())}` : "");
}
function fmtSize(b) { if (!b) return "0 KB"; return b > 1048576 ? (b / 1048576).toFixed(1) + " MB" : Math.max(1, Math.round(b / 1024)) + " KB"; }
function fmtDur(sec) { sec = Math.round(sec || 0); const h = Math.floor(sec / 3600), m = Math.floor(sec % 3600 / 60), s = sec % 60; return h ? `${h} 小時 ${m} 分` : m ? `${m} 分 ${s} 秒` : `${s} 秒`; }
function toast(msg, ms = 2600) {
  const t = document.createElement("div"); t.className = "toast"; t.textContent = msg; document.body.appendChild(t);
  setTimeout(() => t.remove(), ms);
}
const I = {
  pin: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>',
  clock: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/></svg>',
  cal: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>',
  file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/></svg>',
  lang: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 8l6 6M4 14l6-6 2-3M2 5h12M7 2h1M22 22l-5-10-5 10M14 18h6"/></svg>',
  spark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.9 5.8L20 10l-6.1 1.2L12 17l-1.9-5.8L4 10l6.1-1.2z"/><path d="M19 17l.8 2.2L22 20l-2.2.8L19 23l-.8-2.2L16 20l2.2-.8z"/></svg>',
  share: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12v8a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8"/><path d="M16 6l-4-4-4 4M12 2v13"/></svg>',
  edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/></svg>',
  trash: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6"/></svg>',
  mic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="2" width="6" height="12" rx="3"/><path d="M5 10a7 7 0 0 0 14 0M12 17v5M8 22h8"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 4l13 8-13 8z"/></svg>',
  stop: '<svg viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>',
  star: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l3.1 6.3 6.9 1-5 4.9 1.2 6.8L12 17.8 5.8 21l1.2-6.8-5-4.9 6.9-1z"/></svg>',
  dl: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/></svg>',
  copy: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
  print: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 9V2h12v7M6 18H4a2 2 0 0 1-2-2v-5a2 2 0 0 1 2-2h16a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2h-2"/><rect x="6" y="14" width="12" height="8"/></svg>',
  wave: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M2 12h2M6 8v8M10 4v16M14 7v10M18 10v4M22 12h0"/></svg>',
};

// ---------- 防幻覺：清理裝置上辨識結果 ----------
const HALLUCINATIONS = [
  /字幕(由|提供|製作|志願者)/, /請不吝點(贊|讚)/, /(訂閱|點贊|點讚).*(轉發|打賞|分享)/, /明鏡(與|和)點點/, /中文字幕/,
  /^(謝謝|感謝)(大家|各位)?(的)?(觀看|收看|收聽|觀賞)[。！!\s]*$/, /thanks? (you )?for watching/i, /please subscribe/i,
  /請點(贊|讚)|點(贊|讚)訂閱|訂閱.*(頻道|按鈕)|(喜歡|支持).*請.*(訂閱|點)/, /amara\.org/i, /ご視聴ありがとうございました/, /시청해 ?주셔서 감사합니다/, /^\s*[\p{P}\p{S}\s]*\s*$/u,
];
function cleanSegments(segs) {
  const out = [];
  for (const s of segs) {
    let text = (s.text || "").replace(/\s+/g, " ").trim();
    text = text.replace(/(.{2,24}?)\1{3,}/gu, "$1");       // 迴圈重複 → 只留一次
    text = text.replace(/(\S)\1{4,}/gu, "$1");              // 單字重複（例如「牛牛牛牛…」「點點點…」）
    if ((s.text || "").length > 40 && text.length < (s.text || "").length * 0.3) continue;   // 大半是重複迴圈：整段不可信，捨棄
    if (!text || HALLUCINATIONS.some(r => r.test(text))) continue;
    if (out.length && out[out.length - 1].text === text) continue; // 連續重複
    out.push({ ...s, text });
  }
  return out;
}

// ---------- 繁簡轉換 (OpenCC，台灣用語) ----------
let cc;
let ccFail = 0;
async function toTW(text) {
  if (!cc && Date.now() - ccFail > 30000) {
    try {
      if (!window.OpenCC) await new Promise((res, rej) => { const sc = document.createElement("script"); sc.src = OPENCC_URL; sc.onload = res; sc.onerror = () => { sc.remove(); rej(new Error("opencc")); }; document.head.appendChild(sc); });
      cc = window.OpenCC.Converter({ from: "cn", to: "twp" });
    } catch { ccFail = Date.now(); }   // 載不到轉換程式（例如離線）：保留原文，不中斷整個流程
  }
  return cc ? cc(text) : text;
}

// ---------- 路由 ----------
const view = $("#view");
let cleanup = null;
function go(hash) { if (location.hash === hash) route(); else location.hash = hash; }
window.addEventListener("hashchange", route);
$("#backBtn").onclick = () => { if (history.length > 1) history.back(); else go("#/"); };
$("#settingsBtn").onclick = () => go("#/settings");
// 一按就開始錄：在使用者點擊的當下就啟動麥克風（iPhone 規定要在點擊時啟動），進入錄音頁後直接開錄
const MIC = { audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } };
let pendingRec = null;

// 螢幕變暗：畫面全黑（OLED 幾乎不耗電），但 App 仍在前景，錄音與轉文字持續進行。
// 文字每 20 秒換位置避免烙印；點兩下回到原畫面。
function dimScreen(textFn) {
  if ($(".dim")) return () => {};
  const el = document.createElement("div"); el.className = "dim"; el.setAttribute("role", "button"); el.setAttribute("aria-label", "點兩下回到畫面");
  el.innerHTML = `<div class="dt"></div>`; document.body.appendChild(el);
  const dt = el.firstChild;
  const move = () => { dt.style.top = (10 + Math.random() * 70) + "%"; dt.style.left = (8 + Math.random() * 40) + "%"; };
  const tick = () => { dt.innerHTML = `<i></i>${textFn()}<small>點兩下回到畫面</small>`; };
  move(); tick();
  const t1 = setInterval(tick, 1000), t2 = setInterval(move, 20000);
  let lastTap = 0;
  const close = () => { clearInterval(t1); clearInterval(t2); el.remove(); };
  el.addEventListener("click", () => { const now = Date.now(); if (now - lastTap < 450) close(); lastTap = now; });
  el.addEventListener("dblclick", close);
  return close;
}
$("#newRecBtn").onclick = () => {
  if (window.MediaRecorder && navigator.mediaDevices?.getUserMedia) {
    const streamP = navigator.mediaDevices.getUserMedia(MIC); streamP.catch(() => {});
    let ac = null; try { const AC = window.AudioContext || window.webkitAudioContext; ac = new AC(); ac.resume?.(); } catch {}
    let sr = null; const L = langOf(S.lang);
    if (SRClass && S.liveSR && L.code !== "auto") {
      try { sr = new SRClass(); sr.lang = L.sr || L.code; sr.continuous = true; sr.interimResults = true; sr.maxAlternatives = 1; sr.start(); } catch { sr = null; }
    }
    pendingRec = { streamP, ac, sr };
  }
  go("#/rec");
};
$("#importBtn").onclick = () => {
  let seen = true; try { seen = !!localStorage.getItem("mr.vmSeen"); localStorage.setItem("mr.vmSeen", "1"); } catch {}
  if (IS_IOS && !seen) voiceMemoGuide(); else $("#fileIn").click();
};

async function route() {
  if (cleanup) { const c = cleanup; cleanup = null; await c(); }
  $("#overlay").innerHTML = "";
  const h = location.hash || "#/";
  const [, page, id] = h.split("/");
  const home = !page;
  $("#backBtn").hidden = home; $("#barLogo").hidden = !home; $("#fab").hidden = !home;
  $("#settingsBtn").hidden = page === "settings";
  window.scrollTo(0, 0);
  if (page === "rec") return renderRecord();
  if (page === "m" && id) return renderDetail(id);
  if (page === "settings") return renderSettings();
  return renderList();
}

// ================= 列表 =================
let searchQ = "";
async function renderList() {
  $("#barTitle").textContent = "會議記錄";
  const all = await DB.all();
  view.innerHTML = `
    <div class="tools">
      <input class="input" id="q" type="search" placeholder="搜尋標題、地點、內容…" value="${esc(searchQ)}">
      <select class="input" id="sort" aria-label="排序">
        <option value="date-desc">日期 新→舊</option><option value="date-asc">日期 舊→新</option>
        <option value="loc">地點分組</option>
      </select>
    </div>
    ${IS_IOS && !navigator.standalone && !localStorage.getItem("mr.hideA2HS") ? `<div class="notice info" id="a2hs">建議用 <b>Safari</b> 開啟本頁，再按「分享 → 加入主畫面」，從桌面圖示使用：記憶體較充足、不易當掉，資料也不會跟其他 App 的瀏覽器分開。 <a href="#" id="a2hsX">不再顯示</a></div>` : ""}
    <div id="list"></div>
    <div class="storage" id="storage"></div>
    <div class="about noprint"><img src="icons/icon-192.png" alt=""><br><b>會議記錄</b> v${APP_VERSION}　發行日期 ${APP_RELEASED}</div>`;
  $("#sort").value = S.sort;
  const draw = () => {
    const q = searchQ.trim().toLowerCase();
    let items = all.filter(m => !q || [m.title, m.location, m.attendees, m.notes, ...(m.segments || []).map(s => s.text + " " + (s.zh || "")),
      ...(m.summary?.keyPoints || []).map(k => k.text)].join(" ").toLowerCase().includes(q));
    const byDate = (a, b) => new Date(b.createdAt) - new Date(a.createdAt);
    if (S.sort === "date-asc") items.sort((a, b) => -byDate(a, b)); else items.sort(byDate);
    if (S.sort === "loc") items.sort((a, b) => (a.location || "￿").localeCompare(b.location || "￿", "zh-Hant") || byDate(a, b));
    const el = $("#list");
    if (!all.length) {
      el.innerHTML = `<div class="empty"><img src="icons/icon-192.png" alt=""><div style="font-weight:700;color:var(--ink);font-size:17px">還沒有會議記錄</div>
        <div class="small" style="margin-top:6px">按下方「開始錄音」，或匯入手機裡的錄音檔。<br>錄完一鍵轉成中文逐字稿，重點條列放在最前面。</div></div>`;
      return;
    }
    if (!items.length) { el.innerHTML = `<div class="empty">找不到符合「${esc(searchQ)}」的記錄</div>`; return; }
    let html = "", group = null;
    for (const m of items) {
      const d = new Date(m.createdAt);
      const g = S.sort === "loc" ? (m.location || "未填地點") : `${d.getFullYear()} 年 ${d.getMonth() + 1} 月`;
      if (g !== group) { group = g; html += `<h2 class="sec">${S.sort === "loc" ? I.pin.replace("<svg", '<svg width="13" height="13" style="vertical-align:-2px"') + " " : ""}${esc(g)}</h2>`; }
      const kp = m.summary?.keyPoints?.[0]?.text || m.summary?.overview || (m.segments || []).slice(0, 3).map(s => s.zh || s.text).join(" ");
      const status = m.summary ? `<span class="chip ok">已摘要</span>` : (m.segments?.length ? `<span class="chip brand">已轉文字</span>` : `<span class="chip warn">未轉文字</span>`);
      const openTodos = (m.summary?.actionItems || []).filter(a => !a.done).length;
      html += `<a class="card mcard" href="#/m/${m.id}">
        <div class="t">${esc(m.title || "未命名會議")}</div>
        <div class="meta"><span>${I.cal}${fmtDate(m.createdAt)}</span>${m.location ? `<span>${I.pin}${esc(m.location)}</span>` : ""}
          <span>${I.clock}${fmtT(m.duration)}</span><span>${I.file}${fmtSize(m.size)}</span></div>
        ${kp ? `<div class="pv">${esc(kp)}</div>` : ""}
        <div class="chips">${status}<span class="chip">${esc(m.langStats?.length ? m.langStats.map(x => langName(x.k)).join("・") : langOf(m.lang).name.split("（")[0].split(" ")[0])}</span>${openTodos ? `<span class="chip warn">待辦 ${openTodos}</span>` : ""}${m.recovered ? `<span class="chip warn">已救回</span>` : ""}</div>
      </a>`;
    }
    el.innerHTML = html;
  };
  draw();
  $("#q").oninput = e => { searchQ = e.target.value; draw(); };
  $("#a2hsX") && ($("#a2hsX").onclick = e => { e.preventDefault(); try { localStorage.setItem("mr.hideA2HS", "1"); } catch {} $("#a2hs").remove(); });
  $("#sort").onchange = e => { S.sort = e.target.value; saveSettings(); draw(); };
  if (navigator.storage?.estimate) navigator.storage.estimate().then(e => {
    const total = all.reduce((n, m) => n + (m.size || 0), 0);
    $("#storage").textContent = `共 ${all.length} 筆・錄音合計 ${fmtSize(total)}・可用空間約 ${fmtSize(Math.max(0, e.quota - e.usage))}`;
  });
}

// ================= 錄音 =================
const SRClass = window.SpeechRecognition || window.webkitSpeechRecognition;
function pickMime() {
  const c = ["audio/webm;codecs=opus", "audio/mp4;codecs=mp4a.40.2", "audio/mp4", "audio/webm", "audio/ogg;codecs=opus"];
  return c.find(t => window.MediaRecorder?.isTypeSupported?.(t)) || "";
}
function defaultTitle(d = new Date()) { const p = n => String(n).padStart(2, "0"); return `會議 ${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`; }

async function renderRecord() {
  $("#barTitle").textContent = "新錄音";
  view.innerHTML = `
    <div class="card recbox">
      <div class="grid2">
        <div><label class="f" for="rTitle">會議名稱</label><input class="input" id="rTitle" placeholder="${esc(defaultTitle())}"></div>
        <div><label class="f" for="rLoc">地點</label>
          <div class="inline-in"><input class="input" id="rLoc" list="locList" placeholder="例如：台北總部 3F 會議室">
          <button class="btn" id="geoBtn" title="使用目前位置" aria-label="使用目前位置">${I.pin}</button></div>
          <datalist id="locList">${S.recentLocs.map(l => `<option value="${esc(l)}">`).join("")}</datalist></div>
      </div>
      <div class="grid2">
        <div><label class="f" for="rLang">會議語言</label><select class="input" id="rLang">${LANGS.map(l => `<option value="${l.code}">${esc(l.name)}</option>`).join("")}</select></div>
        <div><label class="f" for="rAtt">與會者（選填，有助於標記待辦負責人）</label><input class="input" id="rAtt" placeholder="王經理、Amy、陳工程師"></div>
      </div>
      <div class="switch" style="margin-top:10px;border-top:0">
        <div><b style="font-size:15px">邊錄邊轉文字</b><div class="small muted" id="liveHint"></div></div>
        <input type="checkbox" id="rLive" ${SRClass && S.liveSR ? "checked" : ""}>
      </div>
      <div class="timer" id="timer">00:00</div>
      <div class="recstate"><span class="dot" id="dot"></span><span id="stateTxt">準備就緒</span></div>
      <canvas class="wave" id="wave"></canvas>
      <div class="ctrls" id="ctrls"></div>
      <div class="row" id="dimRow" style="justify-content:center;margin-top:10px" hidden><button class="btn" id="bDim">🌙 螢幕變暗（省電，持續錄音）</button></div>
      <div class="small muted" style="text-align:center;margin-top:8px" id="bgHint">${IS_IOS
        ? `iPhone 鎖定螢幕後網頁 App 無法錄音。要省電請按「螢幕變暗」；要真的關螢幕錄，<a href="#" id="vmLink">改用語音備忘錄錄音再匯入</a>。`
        : "可以關螢幕或切到其他 App，錄音會在背景持續（少數省電設定較嚴的手機例外）；也可以按「螢幕變暗」。"}</div>
    </div>
    <div class="card live" id="live" hidden></div>`;
  $("#rLang").value = S.lang;
  $("#geoBtn").onclick = () => fillLocation($("#rLoc"));
  const syncLive = () => {
    const auto = $("#rLang").value === "auto";
    $("#rLive").disabled = !SRClass || auto || st.phase !== "idle";
    $("#liveHint").textContent = !SRClass ? "此瀏覽器不支援即時辨識，錄完後會在手機上轉文字。"
      : auto ? "自動偵測語言時，錄完才轉文字（每 30 秒判斷一次語言）。中文、台語會議請選「中文／台語」比較準確。"
      : "使用系統語音辨識即時出字；若錄音異常可關閉，錄完再用手機上辨識。";
  };
  $("#rLang").onchange = syncLive;

  const st = { phase: "idle", chunks: [], segs: [], markers: [], startAt: 0, pausedMs: 0, pauseStart: 0, mime: "", id: uid(), createdAt: null,
    rec: null, stream: null, ac: null, raf: 0, sr: null, srOn: false, utterStart: null, interim: "", wake: null, saveTimer: 0, hiddenAt: 0 };
  const elapsed = () => st.startAt ? ((st.phase === "paused" ? st.pauseStart : performance.now()) - st.startAt - st.pausedMs) / 1000 : 0;

  const drawCtrls = () => {
    const c = $("#ctrls");
    if (st.phase === "idle") c.innerHTML = `<div><button class="bigbtn go" id="bStart" aria-label="開始錄音">${I.mic}</button><div class="ctrl-l">開始錄音</div></div>`;
    else c.innerHTML = `
      <div><button class="bigbtn sec" id="bPause" aria-label="${st.phase === "paused" ? "繼續" : "暫停"}">${st.phase === "paused" ? I.play : I.pause}</button><div class="ctrl-l">${st.phase === "paused" ? "繼續" : "暫停"}</div></div>
      <div><button class="bigbtn stop" id="bStop" aria-label="停止並儲存">${I.stop}</button><div class="ctrl-l">停止並儲存</div></div>
      <div><button class="bigbtn sec" id="bMark" aria-label="標記重點" style="color:var(--accent)">${I.star}</button><div class="ctrl-l">標記重點</div></div>`;
    $("#dimRow").hidden = st.phase === "idle";
    $("#vmLink") && ($("#vmLink").onclick = e => { e.preventDefault(); voiceMemoGuide(); });
    $("#bDim").onclick = () => { st.undim = dimScreen(() => `${fmtT(elapsed())} ${st.phase === "paused" ? "已暫停" : "錄音中"}`); };
    $("#bStart") && ($("#bStart").onclick = start);
    $("#bPause") && ($("#bPause").onclick = togglePause);
    $("#bStop") && ($("#bStop").onclick = stop);
    $("#bMark") && ($("#bMark").onclick = () => { st.markers.push({ t: elapsed() }); toast(`已標記 ${fmtT(elapsed())}`); drawLive(); });
  };
  const drawLive = () => {
    const el = $("#live"); if (!el) return;
    const items = [...st.segs.map(s => ({ ...s, k: "s" })), ...st.markers.map(m => ({ t: m.t, k: "m" }))].sort((a, b) => a.t - b.t);
    el.hidden = !(items.length || st.interim);
    el.innerHTML = `<p class="flow">${items.map(i => i.k === "m" ? ` <span class="mk">★</span> ` : esc(i.text) + (/[\p{L}\p{N}]$/u.test(i.text) ? (/[A-Za-z]$/.test(i.text) ? ". " : "，") : " ")).join("")}${st.interim ? `<span class="interim">${esc(st.interim)}</span>` : ""}</p>`;
    el.scrollTop = el.scrollHeight;
  };
  const setState = (txt, live) => { $("#stateTxt").textContent = txt; $("#dot").classList.toggle("live", !!live); };

  // 即時辨識
  const startSR = (pre) => {
    if (!SRClass || !$("#rLive").checked) { try { pre?.abort(); } catch {} return; }
    const L = langOf($("#rLang").value); if (L.code === "auto") { try { pre?.abort(); } catch {} return; }
    const sr = pre || new SRClass(); st.sr = sr; st.srOn = true;
    if (!pre) { sr.lang = L.sr || L.code; sr.continuous = true; sr.interimResults = true; sr.maxAlternatives = 1; }
    sr.onresult = e => {
      let interim = "";
      for (let i = e.resultIndex; i < e.results.length; i++) {
        const r = e.results[i];
        if (st.utterStart == null) st.utterStart = Math.max(0, elapsed() - 1.5);
        if (r.isFinal) {
          const text = r[0].transcript.trim();
          if (text) st.segs.push({ id: st.segs.length + 1, t: +st.utterStart.toFixed(2), end: +elapsed().toFixed(2), text, conf: r[0].confidence });
          st.utterStart = null;
        } else interim += r[0].transcript;
      }
      st.interim = interim; drawLive();
    };
    sr.onerror = e => {
      if (e.error === "not-allowed" || e.error === "service-not-allowed") { st.srOn = false; toast("系統語音辨識未開啟（iPhone 需在設定開啟「聽寫」）。錄音仍持續，錄完可用裝置上辨識。", 5000); }
    };
    sr.onend = () => { if (st.srOn && st.phase === "rec") setTimeout(() => { try { sr.start(); } catch {} }, 250); };
    if (!pre) try { sr.start(); } catch {}
  };
  const stopSR = () => {
    st.srOn = false;
    if (st.interim.trim()) { st.segs.push({ id: st.segs.length + 1, t: +(st.utterStart ?? elapsed()).toFixed(2), end: +elapsed().toFixed(2), text: st.interim.trim() }); st.interim = ""; st.utterStart = null; }
    try { st.sr?.stop(); } catch {}
  };

  // 波形
  const startWave = () => {
    try {
      const AC = window.AudioContext || window.webkitAudioContext; if (!st.ac) st.ac = new AC(); st.ac.resume?.();
      const src = st.ac.createMediaStreamSource(st.stream); const an = st.ac.createAnalyser(); an.fftSize = 1024; src.connect(an);
      const cv = $("#wave"), g = cv.getContext("2d"), buf = new Uint8Array(an.fftSize), bars = [];
      const color = getComputedStyle(document.documentElement).getPropertyValue("--rec").trim() || "#e11d48";
      const loop = () => {
        st.raf = requestAnimationFrame(loop);
        const dpr = devicePixelRatio || 1, W = cv.clientWidth * dpr, H = cv.clientHeight * dpr;
        if (cv.width !== W) { cv.width = W; cv.height = H; }
        an.getByteTimeDomainData(buf); let s = 0; for (const v of buf) s += (v - 128) ** 2;
        const lvl = st.phase === "rec" ? Math.min(1, Math.sqrt(s / buf.length) / 40) : 0;
        bars.push(lvl); const n = Math.floor(W / (5 * dpr)); while (bars.length > n) bars.shift();
        g.clearRect(0, 0, W, H); g.fillStyle = color;
        bars.forEach((b, i) => { const h = Math.max(2 * dpr, b * H * 0.95); g.globalAlpha = .35 + .65 * (i / n); g.fillRect(i * 5 * dpr, (H - h) / 2, 3 * dpr, h); });
        $("#timer") && ($("#timer").textContent = fmtT(elapsed()));
      };
      loop();
    } catch {}
  };

  // 定期把錄到的內容存進資料庫，App 被關掉也救得回來
  const persistDraft = async (final = false) => {
    const blob = new Blob(st.chunks, { type: st.mime || "audio/mp4" });
    const title = $("#rTitle").value.trim() || defaultTitle(new Date(st.createdAt));
    const loc = $("#rLoc").value.trim();
    const m = (await DB.get(st.id)) || { id: st.id, createdAt: st.createdAt };
    const lang = $("#rLang").value;
    Object.assign(m, { title, location: loc, lang, attendees: $("#rAtt").value.trim(), duration: elapsed(), size: blob.size, mime: st.mime,
      segments: st.segs.map((s, i) => ({ ...s, id: i + 1, lang: detectSegLang(s.text, lang) })), markers: st.markers, engine: st.segs.length ? "live" : null, status: final ? "done" : "recording", glossary: m.glossary ?? S.glossary });
    await DB.putAudio(st.id, blob); await DB.put(m);
    return m;
  };

  async function start(pend) {
    if (st.phase !== "idle") return;
    if (!window.MediaRecorder || !navigator.mediaDevices?.getUserMedia) { alert("此瀏覽器不支援錄音。請使用 iPhone Safari（iOS 14.3 以上）或 Chrome。"); return; }
    st.phase = "starting"; setState("啟動麥克風…");
    try {
      st.stream = await (pend?.streamP || navigator.mediaDevices.getUserMedia(MIC));
    } catch (e) {
      st.phase = "idle"; setState("準備就緒"); drawCtrls(); syncLive();
      try { pend?.sr?.abort(); } catch {} try { pend?.ac?.close?.()?.catch?.(() => {}); } catch {}
      alert("無法使用麥克風：請允許此網站使用麥克風（iPhone：設定 → Safari → 麥克風）。\n" + e.message); return;
    }
    st.ac = pend?.ac || null;
    // 麥克風被中斷（例如來電、拔掉耳機）：自動儲存，不丟資料
    st.stream.getAudioTracks()[0]?.addEventListener("ended", () => { if (st.phase === "rec" || st.phase === "paused") { toast("麥克風被中斷，已自動停止並儲存", 4000); stop(); } });
    st.mime = pickMime();
    st.rec = new MediaRecorder(st.stream, { ...(st.mime ? { mimeType: st.mime } : {}), audioBitsPerSecond: S.bitrate });
    st.mime = st.rec.mimeType || st.mime;
    st.rec.ondataavailable = e => { if (e.data?.size) { st.chunks.push(e.data); st.lastData = Date.now(); } };
    st.rec.start(1000);
    st.createdAt = new Date().toISOString(); st.startAt = performance.now(); st.phase = "rec";
    S.lang = $("#rLang").value; if (!$("#rLive").disabled) S.liveSR = $("#rLive").checked; saveSettings();
    $("#rLang").disabled = true; syncLive();
    try { navigator.storage?.persist?.(); } catch {}
    try { st.wake = await navigator.wakeLock?.request("screen"); } catch {}
    setState("錄音中", true); drawCtrls(); startWave(); startSR(pend?.sr);
    st.saveTimer = setInterval(() => { if (st.chunks.length) persistDraft().catch(() => {}); }, 15000);
  }
  function togglePause() {
    if (st.phase === "rec") { st.rec.pause(); st.pauseStart = performance.now(); st.phase = "paused"; stopSR(); setState("已暫停"); }
    else { st.rec.resume(); st.pausedMs += performance.now() - st.pauseStart; st.phase = "rec"; startSR(); setState("錄音中", true); }
    drawCtrls(); drawLive();
  }
  async function stop() {
    if (st.phase === "idle") return;
    if (st.phase === "paused") { st.pausedMs += performance.now() - st.pauseStart; st.phase = "rec"; }
    const dur = elapsed();
    stopSR(); st.phase = "stopping"; setState("儲存中…");
    await new Promise(res => { st.rec.onstop = res; st.rec.stop(); });
    st.startAt = performance.now() - dur * 1000; st.pausedMs = 0; st.phase = "paused"; st.pauseStart = performance.now();
    teardown();
    const loc = $("#rLoc").value.trim();
    if (loc) { S.recentLocs = [loc, ...S.recentLocs.filter(l => l !== loc)].slice(0, 12); saveSettings(); }
    const m = await persistDraft(true);
    st.phase = "idle"; st.done = true;
    go(`#/m/${m.id}?auto=1`);
  }
  function teardown() {
    try { st.undim?.(); } catch {}
    clearInterval(st.saveTimer); cancelAnimationFrame(st.raf);
    try { st.stream?.getTracks().forEach(t => t.stop()); } catch {}
    try { if (st.ac && st.ac.state !== "closed") st.ac.close().catch(() => {}); } catch {}
    try { st.wake?.release(); } catch {}
  }
  const onVis = async () => {
    if (st.phase !== "rec") return;
    if (document.visibilityState === "hidden") { st.hiddenAt = Date.now(); persistDraft().catch(() => {}); return; }
    const away = st.hiddenAt ? (Date.now() - st.hiddenAt) / 1000 : 0; st.hiddenAt = 0;
    try { st.wake = await navigator.wakeLock?.request("screen"); } catch {}
    // 系統把錄音停掉了（例如 iPhone 鎖定）：先把已錄到的存起來
    if (st.rec?.state === "inactive") { toast("系統在背景停止了錄音，已自動儲存錄到的部分", 5000); stop(); return; }
    // 錄音器還在但在背景時沒有收到聲音資料：提醒中間有一段沒錄到
    const gap = st.lastData ? (Date.now() - st.lastData) / 1000 : 0;
    if (away > 5 && gap > 4) toast(`剛才在背景約 ${Math.round(away)} 秒，系統暫停了錄音（這段沒錄到）。下次請用「螢幕變暗」。`, 6000);
    else if (away > 5) toast(`背景錄音正常，已錄 ${fmtT(elapsed())}`, 2500);
  };
  document.addEventListener("visibilitychange", onVis);
  const beforeUnload = e => { if (st.phase === "rec" || st.phase === "paused") { e.preventDefault(); e.returnValue = ""; } };
  window.addEventListener("beforeunload", beforeUnload);

  cleanup = async () => {
    document.removeEventListener("visibilitychange", onVis); window.removeEventListener("beforeunload", beforeUnload);
    if (!st.done && (st.phase === "rec" || st.phase === "paused")) {
      // 離開頁面時不丟資料：自動停止並儲存
      stopSR();
      await new Promise(res => { st.rec.onstop = res; try { st.rec.stop(); } catch { res(); } });
      teardown(); await persistDraft(true); toast("已自動停止並儲存錄音");
    } else teardown();
  };
  drawCtrls(); syncLive();
  const pend = pendingRec; pendingRec = null;
  if (pend) start(pend);
}

async function fillLocation(input) {
  if (!navigator.geolocation) { toast("此裝置不支援定位"); return; }
  toast("定位中…");
  navigator.geolocation.getCurrentPosition(async p => {
    const { latitude: la, longitude: lo } = p.coords;
    input.dataset.lat = la; input.dataset.lng = lo;
    try {
      const r = await fetch(`https://nominatim.openstreetmap.org/reverse?format=jsonv2&zoom=17&accept-language=zh-TW&lat=${la}&lon=${lo}`);
      const j = await r.json(); const a = j.address || {};
      const name = [a.city || a.county || a.state, a.suburb || a.city_district || a.town, j.name || a.road].filter(Boolean).join(" ");
      input.value = name || j.display_name || `${la.toFixed(4)}, ${lo.toFixed(4)}`;
    } catch { input.value = `${la.toFixed(4)}, ${lo.toFixed(4)}`; }
  }, e => toast("無法取得位置：" + e.message), { enableHighAccuracy: true, timeout: 10000 });
}

// ================= 匯入音檔 =================
$("#fileIn").onchange = async e => {
  const f = e.target.files?.[0]; e.target.value = ""; if (!f) return;
  if (f.size > 300 * 1048576) { alert("檔案超過 300MB，請先壓縮或分段。"); return; }
  const id = uid();
  const dur = await new Promise(res => { const a = new Audio(); a.preload = "metadata"; a.onloadedmetadata = () => res(isFinite(a.duration) ? a.duration : 0); a.onerror = () => res(0); a.src = URL.createObjectURL(f); });
  const m = { id, createdAt: new Date(f.lastModified || Date.now()).toISOString(), title: f.name.replace(/\.[^.]+$/, ""), location: "", lang: S.lang,
    attendees: "", duration: dur, size: f.size, mime: f.type, segments: [], markers: [], status: "done", imported: true, glossary: S.glossary };
  await DB.putAudio(id, f); await DB.put(m);
  go(`#/m/${id}?auto=1`);   // 匯入後自動轉文字、整理重點（可在設定關閉）
};

// iPhone 關螢幕錄音：網頁 App 在 iPhone 鎖定後會被系統停止收音（Apple 的限制），
// 改用內建「語音備忘錄」錄（鎖定也會持續錄），錄完匯入這裡轉文字、翻譯、整理重點。
function voiceMemoGuide() {
  sheet(`<h3>🔒 關螢幕也要錄音（iPhone）</h3>
    <div class="small" style="line-height:1.8">iPhone 不允許網頁 App 在鎖定螢幕後繼續使用麥克風。要關螢幕錄很久的會議，請這樣做：
    <ol style="padding-left:20px;margin:8px 0">
      <li>打開 iPhone 內建的「<b>語音備忘錄</b>」App，按紅色按鈕開始錄音，<b>可以直接鎖定螢幕</b>。</li>
      <li>會議結束後按停止，點那筆錄音的「⋯」→「<b>分享</b>」→「<b>儲存到檔案</b>」。</li>
      <li>回到這個 App，按「<b>匯入音檔</b>」選剛才的檔案，就會自動轉文字、判斷語言、翻譯成中文、整理重點。</li>
    </ol>
    不需要關螢幕時，直接用本 App 錄音也可以；想省電可按「🌙 螢幕變暗」（畫面全黑但持續錄音）。Android 手機可以直接關螢幕錄音。</div>
    <div class="row" style="margin-top:12px;justify-content:flex-end"><button class="btn" data-a="x">知道了</button><button class="btn primary" data-a="imp">匯入音檔</button></div>`,
    (a, close) => { close(); if (a === "imp") $("#fileIn").click(); });
}

// ================= 詳細頁 =================
async function renderDetail(idWithQ) {
  const [id, q] = idWithQ.split("?");
  let m = await DB.get(id);
  if (!m) { view.innerHTML = `<div class="empty">找不到這筆記錄</div>`; return; }
  $("#barTitle").textContent = m.title || "會議記錄";
  const blob = await DB.getAudio(id);
  const url = blob ? URL.createObjectURL(blob) : "";
  const defaultTab = () => (m.segments || []).some(s => s.zh && s.lang !== "zh") ? "both" : "zh";
  let tab = defaultTab(), editing = false;
  const L = langOf(m.lang);

  const save = async () => { await DB.put(m); };
  const segById = new Map();

  function summaryHTML() {
    const sm = m.summary; if (!sm) return "";
    const refs = arr => (arr || []).map(r => segById.get(r)).filter(Boolean);
    const refBtns = arr => { const v = refs(arr); return v.length ? v.slice(0, 4).map(s => `<button class="ref" data-seek="${s.id}">${fmtT(s.t)}</button>`).join("") : `<span class="noref">⚠ 未找到出處，請核對</span>`; };
    const ext = sm.method === "extractive";
    const ol = t => t ? `<div class="oline">${esc(t)}</div>` : "";
    const list = (title, icon, items) => items?.length ? `<h3>${icon} ${title}</h3><ol>${items.map(k => `<li>${esc(k.text)}${refBtns(k.refs)}${ol(k.orig)}</li>`).join("")}</ol>` : "";
    return `<section class="card summary" id="summary">
      ${sm.overview ? `<h3>📌 會議摘要</h3><div class="overview">${esc(sm.overview)}${ol(sm.overviewOrig)}</div>` : ""}
      ${list(ext ? "重點摘錄（原文句子）" : "重點結論", "🔑", sm.keyPoints)}
      ${list("決議事項", "✅", sm.decisions)}
      ${sm.actionItems?.length ? `<h3>📝 待辦事項</h3><ul class="todo">${sm.actionItems.map((a, i) => `<li class="${a.done ? "done" : ""}"><input type="checkbox" data-todo="${i}" ${a.done ? "checked" : ""} aria-label="完成">
        <div><span class="task">${esc(a.task)}</span>${refBtns(a.refs)}${ol(a.taskOrig)}<div class="who">負責：${esc(a.owner || "未提及")}　期限：${esc(a.due || "未提及")}</div></div></li>`).join("")}</ul>` : ""}
      ${list("待確認／未決問題", "❓", sm.openQuestions)}
      ${sm.keywords?.length ? `<h3>🏷️ 關鍵詞</h3><div class="kw">${sm.keywords.map(k => `<span class="chip">${esc(k)}</span>`).join("")}</div>` : ""}
      <div class="aiinfo">${ext ? "免費模式：重點、決議、待辦都是從逐字稿「直接摘錄」的原句，依關鍵詞統計與常見說法挑選，不經改寫，所以不會編造內容，但可能漏掉部分重點，請搭配錄音確認。點時間可跳到原文。" : `由 ${esc(sm.model || "")} 於 ${sm.at ? fmtDate(sm.at) : ""} 依逐字稿整理；每項重點皆附原文時間點，點選可對照錄音。AI 整理僅供參考，重要決議請以錄音為準。`}</div>
    </section>`;
  }

  // 段落檢視（預設）：把一小段一小段的辨識結果接成通順的段落，只在段落開頭標時間；點文字可跳到那裡播放
  function paragraphHTML() {
    const paras = paragraphs(m);
    const zhOf = s => s.zh ?? (s.lang === "zh" ? s.text : null);
    return `<div class="card tx para" id="tx">${paras.map(p => {
      if (p.marker) return `<div class="pmark"><button class="tm" data-t="${p.t}">${fmtT(p.t)}</button>★ 標記重點</div>`;
      const foreign = p.lang !== "zh";
      const span = (s, f, v) => `<span class="s" id="${f === "text" && tab === "both" && foreign ? "o" : ""}seg-${s.id}" data-id="${s.id}" data-t="${s.t}" data-field="${f}" ${editing ? 'contenteditable="true"' : ""}>${esc(v)}</span>`;
      const sep = /^(ja|th)$/.test(p.lang) ? "" : (foreign ? " " : "");
      let main;
      if (tab === "orig") main = p.segs.map(s => span(s, "text", s.text)).join(sep);
      else main = p.segs.map((s, i) => { const z = zhOf(s); return z == null ? `<span class="untr">（未翻譯）</span>${span(s, "text", s.text)} ` : (s.zhCont && !z ? "" : span(s, "zh", z) + (editing ? "" : zhJoint(s, p.segs[i + 1], z.trim())) + (s.warn ? `<span class="noref">⚠ ${esc(s.warn)}</span>` : "")); }).join("") + (!editing && p.lang === "zh" ? endMark(p) : "");
      const orig = tab === "both" && foreign && p.segs.some(s => zhOf(s) != null) ? `<p class="porig">${p.segs.map(s => span(s, "text", s.text)).join(sep)}</p>` : "";
      return `<div class="pblk"><div class="phead"><button class="tm" data-t="${p.t}">${fmtT(p.t)}</button>${foreign ? `<span class="ptag">${esc(langName(p.lang))}</span>` : ""}</div><p class="ptxt">${main}</p>${orig}</div>`;
    }).join("")}</div>`;
  }

  function transcriptHTML() {
    const segs = m.segments || [];
    if (!segs.length) return `<div class="card empty" style="margin-top:12px">尚未轉成文字。按上方「轉文字・整理重點」開始。</div>`;
    if (S.txView !== "seg") return paragraphHTML();
    const items = [...segs.map(s => ({ ...s, k: "s" })), ...(m.markers || []).map((mk, i) => ({ t: mk.t, k: "m", i }))].sort((a, b) => a.t - b.t);
    return `<div class="card tx" id="tx">${items.map(it => {
      if (it.k === "m") return `<div class="tseg marker"><button class="tm" data-t="${it.t}">${fmtT(it.t)}</button><div class="txt">★ 標記重點</div></div>`;
      const useZh = tab !== "orig", zhv = it.zh ?? (it.lang === "zh" ? it.text : null);
      const main = useZh ? (zhv == null ? `<span class="untr">（此段未翻譯）</span> ${esc(it.text)}`
        : it.zhCont && !zhv ? `<span class="muted small">（與上一段合成一句翻譯）</span>` : esc(zhv) + (it.warn ? ` <span class="noref">⚠ ${esc(it.warn)}</span>` : "")) : esc(it.text);
      const tag = it.lang && it.lang !== "zh" ? ` · ${esc(langName(it.lang))}` : "";
      return `<div class="tseg" id="seg-${it.id}" data-id="${it.id}"><button class="tm" data-t="${it.t}">${fmtT(it.t)}<small>#${it.id}${tag}</small></button>
        <div class="txt" data-field="${useZh ? "zh" : "text"}" ${editing ? 'contenteditable="true"' : ""}>${main}</div>
        ${tab === "both" && zhv != null && zhv !== it.text ? `<div class="orig">${esc(it.text)}</div>` : ""}</div>`;
    }).join("")}</div>`;
  }

  function draw() {
    segById.clear(); (m.segments || []).forEach(s => segById.set(s.id, s));
    const segsAll = m.segments || [];
    const hasZh = segsAll.some(s => s.zh || s.lang === "zh");
    const foreign = segsAll.some(s => s.lang && s.lang !== "zh");
    const needTr = segsAll.some(s => s.lang && s.lang !== "zh" && s.zh == null);
    const acts = !segsAll.length
      ? `<button class="btn primary" id="goAll">${I.spark}轉文字・整理重點</button>`
      : (foreign ? `<button class="btn ${needTr ? "primary" : ""}" id="goTr">${I.lang}${needTr ? "翻譯成中文" : "重新翻譯"}</button>` : "")
        + `<button class="btn ${needTr ? "" : "primary"}" id="goSum">${I.spark}${m.summary ? "重新整理重點" : "整理重點"}</button>`;
    view.innerHTML = `
      <section class="card dhead">
        <h2 class="dtitle" id="dTitle" contenteditable="true" spellcheck="false">${esc(m.title || "未命名會議")}</h2>
        <div class="dmeta">
          <span>${I.cal}${fmtDate(m.createdAt)}</span>
          <span>${I.pin}<span id="dLoc" contenteditable="true" style="outline:none;min-width:3em">${esc(m.location || "")}</span>${m.location ? "" : '<span class="muted" id="locHint">點此填地點</span>'}</span>
          <span>${I.clock}${fmtDur(m.duration)}</span><span>${I.file}${fmtSize(m.size)}</span><span>${I.lang}${esc(statsLabel(m))}</span>
        </div>
        ${url ? `<audio id="player" controls preload="metadata" src="${url}"></audio>
        <div class="speed" id="speed"><button data-skip="-15" aria-label="倒退 15 秒">⟲15</button>${[0.75, 1, 1.25, 1.5, 2].map(v => `<button data-v="${v}" class="${v === 1 ? "on" : ""}">${v}×</button>`).join("")}<button data-skip="15" aria-label="快轉 15 秒">15⟳</button></div>` : `<div class="notice">找不到錄音檔</div>`}
        <div class="actions">
          ${acts}
          <button class="btn" id="exportBtn">${I.share}匯出／分享</button>
          <button class="btn" id="moreBtn">⋯ 更多</button>
        </div>
        ${needTr ? `<div class="notice info">偵測到${[...new Set(segsAll.filter(s => s.lang !== "zh").map(s => langName(s.lang)))].join("、")}內容，按「翻譯成中文」會把外語段落翻成中文，重點與會議記錄也會同時列出原文和中文。</div>` : ""}
        ${m.crash ? `<div class="notice" id="crashBox"><b>上次${m.crash.step === "tr" ? "翻譯" : "轉文字"}沒有完成</b>，可能是手機鎖定太久、切到其他 App，或記憶體不足。已停止自動處理。<br>
          ${m.asrCk?.pos ? `已辨識的部分有保存下來，可以從中斷處繼續。` : `建議：用主畫面圖示開啟、先關掉其他 App 再試。`}
          <div class="row" style="margin-top:8px">${m.crash.step === "tr"
            ? `<button class="btn sm primary" data-crash="tr">再試一次</button><button class="btn sm" data-crash="sum">不翻譯，只整理重點</button>`
            : `${m.asrCk?.pos ? `<button class="btn sm primary" data-crash="resume">從中斷處繼續</button>` : `<button class="btn sm primary" data-crash="resume">再試一次</button>`}<button class="btn sm" data-crash="tiny">改用省記憶體模式</button>`}<button class="btn sm" data-crash="x">關閉提示</button></div></div>` : ""}
        ${m.recovered ? `<div class="notice">這段錄音在上次 App 關閉時被自動救回，結尾可能少幾秒。</div>` : ""}
      </section>
      ${summaryHTML()}
      ${m.segments?.length ? `<div class="tabs noprint" id="tabs">
        <button data-tab="zh" class="${tab === "zh" ? "on" : ""}" ${hasZh ? "" : "disabled"}>中文稿</button>
        <button data-tab="orig" class="${tab === "orig" ? "on" : ""}">原文</button>
        <button data-tab="both" class="${tab === "both" ? "on" : ""}" ${hasZh ? "" : "disabled"}>對照</button>
        <button data-edit class="${editing ? "on" : ""}">${editing ? "完成" : "編輯"}</button>
        <button data-view title="切換段落／逐段時間">${S.txView === "seg" ? "段落" : "逐段"}</button></div>` : ""}
      ${transcriptHTML()}
      <section class="card notes noprint">
        <label class="f" style="margin-top:0" for="dAtt">與會者</label><input class="input" id="dAtt" value="${esc(m.attendees || "")}" placeholder="王經理、Amy…">
        <label class="f" for="dGloss">專有名詞／人名（給 AI 參考，提升準確度）</label><textarea class="input" id="dGloss" placeholder="例如：鼎泰豐、TSMC=台積電、Kubernetes">${esc(m.glossary || "")}</textarea>
        <label class="f" for="dNotes">我的筆記</label><textarea class="input" id="dNotes" placeholder="補充說明…">${esc(m.notes || "")}</textarea>
      </section>`;
    bind();
  }

  function bind() {
    const player = $("#player");
    const seek = t => { if (!player) return; player.currentTime = Math.max(0, t - 0.3); player.play().catch(() => {}); };
    $("#dTitle").onblur = async e => { const v = e.target.textContent.trim(); if (v !== m.title) { m.title = v; m.titleEdited = true; $("#barTitle").textContent = v; await save(); } };
    $("#dTitle").onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); e.target.blur(); } };
    $("#dLoc").onfocus = () => $("#locHint")?.remove();
    $("#dLoc").onblur = async e => { const v = e.target.textContent.trim(); if (v !== (m.location || "")) { m.location = v; if (v) { S.recentLocs = [v, ...S.recentLocs.filter(l => l !== v)].slice(0, 12); saveSettings(); } await save(); } };
    $("#dLoc").onkeydown = e => { if (e.key === "Enter") { e.preventDefault(); e.target.blur(); } };
    $("#dAtt").onchange = e => { m.attendees = e.target.value.trim(); save(); };
    $("#dGloss").onchange = e => { m.glossary = e.target.value; save(); };
    $("#dNotes").onchange = e => { m.notes = e.target.value; save(); };
    $("#speed")?.addEventListener("click", e => {
      const b = e.target.closest("button"); if (!b || !player) return;
      if (b.dataset.skip) { player.currentTime = Math.max(0, Math.min(player.duration || 1e9, player.currentTime + +b.dataset.skip)); return; }
      player.playbackRate = +b.dataset.v; $("#speed").querySelectorAll("button[data-v]").forEach(x => x.classList.toggle("on", x === b));
    });
    const run = opts => processMeeting(m, opts).then(r => { if (r) { m = r; tab = defaultTab(); draw(); $("#summary")?.scrollIntoView({ behavior: "smooth" }); } });
    $("#goAll") && ($("#goAll").onclick = () => run({ auto: true }));
    view.querySelectorAll("[data-crash]").forEach(b => b.onclick = async () => {
      const a = b.dataset.crash; delete m.crash; await save();
      if (a === "tiny") {   // 一次降一級：精準 → 標準 → 省記憶體
        S.whisperModel = S.whisperModel.endsWith("small") ? "onnx-community/whisper-base" : "onnx-community/whisper-tiny"; saveSettings();
        toast(`已改用${S.whisperModel.endsWith("base") ? "標準" : "省記憶體"}辨識模型`); run({ asr: true, summary: true });
      }
      else if (a === "sum") run({ summary: true });
      else if (a === "tr") run({ translate: true, summary: true });
      else if (a === "resume") run({ asr: true, summary: true });
      else draw();
    });
    $("#goTr") && ($("#goTr").onclick = () => run({ translate: true, summary: true }));
    $("#goSum") && ($("#goSum").onclick = () => run({ summary: true }));
    $("#exportBtn").onclick = () => exportSheet(m, blob);
    $("#moreBtn").onclick = () => moreSheet();
    $("#tabs")?.addEventListener("click", e => {
      const b = e.target.closest("button"); if (!b || b.disabled) return;
      if (b.hasAttribute("data-edit")) { editing = !editing; if (!editing) toast("已儲存修改"); }
      else if (b.hasAttribute("data-view")) { S.txView = S.txView === "seg" ? "para" : "seg"; saveSettings(); }
      else tab = b.dataset.tab;
      const y = window.scrollY; draw(); window.scrollTo(0, y);
    });
    view.querySelectorAll("[data-seek]").forEach(b => b.onclick = () => {
      const s = segById.get(+b.dataset.seek); if (!s) return;
      const el = $(`#seg-${s.id}`); el?.scrollIntoView({ behavior: "smooth", block: "center" }); el?.classList.add("flash"); setTimeout(() => el?.classList.remove("flash"), 1700);
      seek(s.t);
    });
    view.querySelectorAll(".tm[data-t]").forEach(b => b.onclick = () => seek(+b.dataset.t));
    view.querySelectorAll("[data-todo]").forEach(c => c.onchange = async () => { m.summary.actionItems[+c.dataset.todo].done = c.checked; c.closest("li").classList.toggle("done", c.checked); await save(); });
    if (!editing) view.querySelectorAll(".ptxt .s, .porig .s").forEach(el => el.onclick = () => seek(+el.dataset.t));
    if (editing) view.querySelectorAll(".txt[contenteditable], .s[contenteditable]").forEach(el => el.onblur = async () => {
      const s = segById.get(+(el.dataset.id || el.closest(".tseg").dataset.id)); if (!s) return;
      const v = el.textContent.trim(); const f = el.dataset.field;
      if (v !== (s[f] || "")) { s[f] = v; s.edited = true; await save(); }
    });
    if (player) {
      let last = -1;
      player.ontimeupdate = () => {
        const t = player.currentTime, segs = m.segments || []; let idx = -1;
        for (let i = 0; i < segs.length; i++) { if (segs[i].t <= t + 0.2) idx = i; else break; }
        if (idx === last) return;
        if (last >= 0) $(`#seg-${segs[last]?.id}`)?.classList.remove("now");
        last = idx; if (idx >= 0) $(`#seg-${segs[idx].id}`)?.classList.add("now");
      };
    }
  }

  function moreSheet() {
    sheet(`<h3>更多</h3><div class="menu">
      <button data-a="whisper">${I.wave}<div>重新轉文字並偵測語言<small>在手機上辨識，音訊不上傳；會取代目前的逐字稿</small></div></button>
      <button data-a="replace">${I.edit}<div>尋找與取代（中文稿）<small>一次修正翻錯的人名、用詞，可記住以後自動套用</small></div></button>
      <button data-a="lang">${I.lang}<div>更改會議語言<small>目前：${esc(L.name)}（重新轉文字時套用）</small></div></button>
      <button data-a="del" style="color:var(--danger)">${I.trash}<div>刪除這筆記錄</div></button>
    </div>`, async (a, close) => {
      if (a === "replace") {
        close();
        sheet(`<h3>尋找與取代</h3><div class="small muted">例如把翻錯的「艾米」全部改成「Amy」。</div>
          <label class="f" for="frA">尋找</label><input class="input" id="frA" placeholder="艾米">
          <label class="f" for="frB">取代為</label><input class="input" id="frB" placeholder="Amy">
          <div class="switch" style="margin-top:8px"><div>記住這個用詞，以後的翻譯自動套用</div><input type="checkbox" id="frKeep" checked></div>
          <div class="small muted" id="frN"></div>
          <div class="row" style="margin-top:12px;justify-content:flex-end"><button class="btn" data-a="x">取消</button><button class="btn primary" data-a="ok">全部取代</button></div>`, async (b, c2) => {
          if (b === "x") return c2();
          if (b !== "ok") return;
          const A = $("#frA").value.trim(), B = $("#frB").value.trim(); if (!A) return;
          let n = 0;
          const fix = t => { if (typeof t !== "string" || !t.includes(A)) return t; n += t.split(A).length - 1; return t.split(A).join(B); };
          for (const sg of m.segments || []) { sg.zh = fix(sg.zh); if (sg.lang === "zh") sg.text = fix(sg.text); }
          const sm = m.summary;
          if (sm) { sm.overview = fix(sm.overview); for (const k of [...(sm.keyPoints || []), ...(sm.decisions || []), ...(sm.openQuestions || [])]) k.text = fix(k.text);
            for (const t of sm.actionItems || []) { t.task = fix(t.task); t.owner = fix(t.owner); } sm.keywords = (sm.keywords || []).map(fix); }
          if ($("#frKeep").checked) { const line = `${A}=${B}`; if (!(m.glossary || "").split("\n").includes(line)) m.glossary = [m.glossary, line].filter(Boolean).join("\n"); if (!S.glossary.split("\n").includes(line)) { S.glossary = [S.glossary, line].filter(Boolean).join("\n"); saveSettings(); } }
          await save(); c2(); toast(`已取代 ${n} 處`); draw();
        });
        return;
      }
      if (a === "whisper") { close(); const r = await processMeeting(m, { asr: true, summary: true }); if (r) { m = r; tab = defaultTab(); draw(); } }
      if (a === "lang") {
        close();
        sheet(`<h3>會議語言</h3><select class="input" id="lsel">${LANGS.map(l => `<option value="${l.code}" ${l.code === m.lang ? "selected" : ""}>${esc(l.name)}</option>`).join("")}</select>
          <div class="row" style="margin-top:14px;justify-content:flex-end"><button class="btn primary" data-a="ok">確定</button></div>`, async (b, c2) => {
          if (b === "ok") { m.lang = $("#lsel").value; await save(); c2(); renderDetail(id); }
        });
      }
      if (a === "del") {
        if (confirm(`確定刪除「${m.title}」？錄音與文字稿都會刪除，無法復原。`)) { await DB.del(id); close(); toast("已刪除"); go("#/"); }
      }
    });
  }

  cleanup = () => { if (url) URL.revokeObjectURL(url); };
  draw();
  if (q === "auto=1") {
    history.replaceState(null, "", `#/m/${id}`);
    if (S.autoProcess && !m.crash) {
      const r = await processMeeting(m, { auto: true }); if (r) { m = r; tab = defaultTab(); draw(); }
    }
  }
}

// ---------- 底部選單 ----------
function sheet(html, onAction) {
  const ov = $("#overlay");
  ov.innerHTML = `<div class="scrim"><div class="sheet" role="dialog" aria-modal="true">${html}</div></div>`;
  const close = () => { ov.innerHTML = ""; };
  ov.firstChild.addEventListener("click", e => {
    if (e.target === ov.firstChild) return close();
    const b = e.target.closest("[data-a]"); if (b) onAction?.(b.dataset.a, close, b);
  });
  return close;
}

// ================= 一鍵處理 =================
// 流程：語音辨識（並判斷每段語言）→〔翻譯成中文〕→ 整理重點（外語會議：中文＋原文雙語）
async function processMeeting(m, { auto = false, asr = false, translate = false, summary = true } = {}) {
  const L = langOf(m.lang);
  const useClaude = !!S.apiKey && S.engine !== "local";
  const doAsr = asr || !m.segments?.length;

  let cancelled = false, worker = null, aborter = null;
  let undim = null;
  const close0 = sheet(`<h3>處理中</h3><div class="small muted">${IS_IOS ? "請不要鎖定螢幕或切到其他 App（iPhone 會暫停處理）；要省電可按「螢幕變暗」。萬一中斷，已完成的部分會保留，下次從中斷處繼續。" : "可以按「螢幕變暗」省電。萬一中斷，已完成的部分會保留，下次從中斷處繼續。"}</div>
    <ul class="steps" id="steps"></ul>
    <div class="prog"><i id="pbar"></i></div><div class="small muted" id="ptxt">準備中…</div>
    <div class="row" style="justify-content:flex-end;margin-top:12px"><button class="btn" data-a="dim">🌙 螢幕變暗</button><button class="btn" data-a="cancel">取消</button></div>`, a => {
    if (a === "dim") undim = dimScreen(() => `${$("#pbar")?.style.width || "0%"} 處理中`);
    if (a === "cancel") { cancelled = true; try { worker?.terminate(); } catch {} try { aborter?.(); } catch {} close(); toast("已取消"); }
  });
  const close = () => { try { undim?.(); } catch {} close0(); };
  const addStep = (k, t) => { const ul = $("#steps"); if (ul && !ul.querySelector(`[data-k="${k}"]`)) ul.insertAdjacentHTML("beforeend", `<li data-k="${k}">${t}</li>`); };
  const stepOn = k => document.querySelectorAll(".steps li").forEach(li => { if (li.dataset.k === k) li.className = "on"; else if (li.className === "on") li.className = "ok"; });
  const prog = (p, t) => { const b = $("#pbar"); if (b) b.style.width = Math.round(p * 100) + "%"; if (t != null && $("#ptxt")) $("#ptxt").textContent = t; };
  if (doAsr) addStep("asr", "語音辨識並判斷語言（在手機上進行）");
  if (translate || (auto && S.autoTranslate)) addStep("tr", "翻譯成中文");
  if (summary) addStep("sum", useClaude ? "整理重點、決議與待辦" : "摘錄重點、決議與待辦（直接引用原文）");
  let wakeLock = null; try { wakeLock = await navigator.wakeLock?.request("screen"); } catch {}
  const reWake = async () => { if (document.visibilityState === "visible") try { wakeLock = await navigator.wakeLock?.request("screen"); } catch {} };
  document.addEventListener("visibilitychange", reWake);

  try {
    const work = structuredClone(m);
    if (work.crash) { delete work.crash; m.crash = undefined; }
    // 1. 語音辨識（自動偵測語言時不指定語言，讓模型自己判斷）
    if (doAsr) {
      stepOn("asr"); prog(0, "讀取錄音…");
      const blob = await DB.getAudio(m.id); if (!blob) throw new Error("找不到錄音檔");
      const wm = WHISPER_MODELS.find(w => w.id === S.whisperModel);
      if (!confirmDownload(S.whisperModel, `語音辨識模型（${wm ? wm.name.match(/約 \d+MB/)?.[0] || "" : ""}）`)) { close(); return null; }
      setBusy(m.id, "asr");
      prog(0, "讀取錄音…");
      let audio = await decodeTo16k(blob);
      prog(0, "載入辨識模型（第一次需下載，之後可離線使用）…");
      worker = new Worker(new URL("whisper-worker.js", import.meta.url), { type: "module" });
      const files = {}; let waiting = null;
      worker.onmessage = e => {
        const d = e.data;
        if (d.type === "load" && d.p?.status === "progress" && d.p.total) {
          files[d.p.file] = [d.p.loaded, d.p.total];
          const [l, t] = Object.values(files).reduce((a, [x, y]) => [a[0] + x, a[1] + y], [0, 0]);
          prog(l / t * 0.999, `下載辨識模型 ${fmtSize(l)} / ${fmtSize(t)}`);
        } else if (d.type === "ready" || d.type === "chunk-done") { const w = waiting; waiting = null; w?.res(d); }
        else if (d.type === "error") { const w = waiting; waiting = null; w?.rej(new Error("手機上辨識失敗：" + d.message)); }
      };
      worker.onerror = e => { const w = waiting; waiting = null; w?.rej(new Error("無法載入辨識程式：" + (e.message || "請確認網路連線後再試"))); };
      const ask = (msg, transfer) => new Promise((res, rej) => { waiting = { res, rej }; worker.postMessage(msg, transfer || []); });
      await ask({ type: "load", model: S.whisperModel });
      // 一次只送約 28 秒給模型；在最安靜的地方切開，太安靜（沒人說話）的段落直接略過，避免模型「編造」文字
      const SR16 = 16000, WIN = 28 * SR16, total = audio.length;
      const noise = Math.max(0.002, Math.min(0.01, rmsOf(audio, 0, total, 50) * 0.12));
      // 中斷續做：每辨識完一段就存進度；手機鎖定或 App 被關掉後，下次從中斷處接著辨識
      const ckKey = `${S.whisperModel}|${m.lang}|${total}`;
      const ck = m.asrCk?.key === ckKey ? m.asrCk : null;
      const segs = ck ? [...ck.segs] : []; let pos = ck ? ck.pos : 0, n = 0, prevLang = ck?.prev || null;
      if (ck) toast(`從上次中斷處（${fmtT(pos / SR16)}）繼續辨識`, 3500);
      const detect = L.whisper ? null : DETECT_CODES;
      prog(pos / total, "辨識中…");
      while (pos < total) {
        if (cancelled) return null;
        let end = Math.min(total, pos + WIN);
        if (end < total) end = quietestCut(audio, end - 4 * SR16, end);
        if (rmsOf(audio, pos, end, 4) > noise) {
          const slice = audio.slice(pos, end);
          const r = await ask({ type: "chunk", id: n++, audio: slice, offset: pos / SR16, language: L.whisper,
            detect, prefer: ZH_DEVICE ? "zh" : null, prev: prevLang }, [slice.buffer]);
          if (r.lang) prevLang = r.lang;
          segs.push(...r.segments);
        }
        pos = end;
        prog(pos / total, `辨識中… ${fmtT(pos / SR16)} / ${fmtT(total / SR16)}`);
        m.asrCk = { key: ckKey, pos, segs, prev: prevLang };
        await DB.put({ ...(await DB.get(m.id)), asrCk: m.asrCk }).catch(() => {});
      }
      audio = null;
      worker.terminate(); worker = null;
      if (cancelled) return null;
      const cleaned = cleanSegments(segs);
      work.segments = [];
      for (const [i, s] of cleaned.entries()) {
        const lang = detectSegLang(s.text, m.lang);
        const text = lang === "zh" ? polishZh(m.lang !== "cmn-Hans-CN" ? await toTW(s.text) : s.text, s.text, { end: false }) : s.text;   // 中文：繁體、台灣用語、全形標點
        work.segments.push({ id: i + 1, t: s.t, end: s.end, text, lang });
      }
      work.engine = "whisper"; delete work.summary; work.polished = false; delete work.crash; delete work.asrCk; delete m.asrCk;
      if (!work.segments.length) throw new Error("沒有辨識到任何語音（可能是錄音太小聲或沒有聲音）。");
    }
    for (const s of work.segments) if (!s.lang) s.lang = detectSegLang(s.text, work.lang);
    work.langStats = langStats(work.segments);
    await DB.put(work);
    if (cancelled) return null;

    const foreign = work.segments.some(s => s.lang !== "zh");
    const usage = { input: 0, output: 0 };
    const call = async opts => { if (cancelled) throw new Error("cancelled"); const p = claudeJSON(opts, usage); aborter = p.abort; return await p.result; };

    // 2. 翻譯成中文（按下按鈕，或設定為自動翻譯）。Claude 模式下純中文會議也會順便校對標點。
    const wantTr = (translate || (auto && S.autoTranslate)) && foreign;
    const wantPolish = useClaude && summary && !foreign && !work.polished;
    if (wantTr || wantPolish) {
      addStep("tr", foreign ? "翻譯成中文" : "校對中文逐字稿（標點、用語）"); stepOn("tr");
      if (!useClaude) setBusy(m.id, "tr");
      if (useClaude) { await claudeTranslate(work, call, prog); work.translatedBy = S.model; work.polished = true; }
      else work.translatedBy = await localTranslate(work, prog, w => { worker = w; }, () => cancelled);
      await DB.put(work);
    } else if (translate && !foreign) toast("這場會議都是中文，不需要翻譯");
    if (cancelled) return null;

    // 3. 整理重點
    if (summary) {
      stepOn("sum");
      if (useClaude) {
        prog(0.2, "整理重點中…（長會議約需 1 分鐘）");
        const sumOut = await call(summaryRequest(work, L));
        const valid = new Set(work.segments.map(s => s.id));
        const fix = arr => (arr || []).map(x => ({ ...x, refs: (x.refs || []).filter(r => valid.has(r)) }));
        work.summary = {
          title: sumOut.title, overview: sumOut.overview, overviewOrig: sumOut.overviewOrig || "", keyPoints: fix(sumOut.keyPoints), decisions: fix(sumOut.decisions),
          actionItems: fix(sumOut.actionItems).map(a => ({ ...a, owner: a.owner || "未提及", due: a.due || "未提及", done: false })),
          openQuestions: fix(sumOut.openQuestions), keywords: sumOut.keywords || [], model: S.model, at: new Date().toISOString(), usage,
        };
        if (sumOut.title && !work.titleEdited && (!work.title || /^會議 \d+\/\d+ \d\d:\d\d$/.test(work.title) || work.imported)) work.title = sumOut.title;
      } else {
        prog(0.95, "摘錄重點…");
        const sm = extractiveSummary({ segments: work.segments, markers: work.markers, attendees: work.attendees, duration: work.duration });
        // 外語段落已翻譯時：重點列中文，下方附原文
        const byId = new Map(work.segments.map(s => [s.id, s]));
        const origOf = refs => { const sg = byId.get(refs?.[0]); return sg && sg.lang !== "zh" && sg.zh ? sg.text : ""; };
        for (const k of [...sm.keyPoints, ...sm.decisions, ...sm.openQuestions]) k.orig = origOf(k.refs);
        for (const a of sm.actionItems) a.taskOrig = origOf(a.refs);
        work.summary = { ...sm, method: "extractive", model: "手機上擷取式摘要", at: new Date().toISOString() };
      }
      await DB.put(work);
    }
    prog(1, "完成"); close();
    const stillForeign = work.segments.some(s => s.lang !== "zh" && s.zh == null);
    toast(useClaude && usage.input ? `完成！用量：輸入 ${usage.input.toLocaleString()}、輸出 ${usage.output.toLocaleString()} tokens`
      : stillForeign ? "完成！偵測到外語，可按「翻譯成中文」。" : "完成！", 4000);
    return work;
  } catch (e) {
    if (cancelled || e.message === "cancelled") return null;
    close(); alert(e.message || String(e));
    return await DB.get(m.id); // 回傳已完成的部分（例如辨識成功但翻譯失敗）
  } finally {
    try { worker?.terminate(); } catch {}
    try { wakeLock?.release(); } catch {}
    document.removeEventListener("visibilitychange", reWake);
    try { undim?.(); } catch {}
    clearBusy();
  }
}

// ---------- Claude 翻譯／校對（逐段一一對應，防止遺漏或編造） ----------
async function claudeTranslate(work, call, prog) {
  const segs = work.segments;
  const batches = []; let cur = [], len = 0;
  for (const s of segs) { if (cur.length && (len + s.text.length > 3500 || cur.length >= 80)) { batches.push(cur); cur = []; len = 0; } cur.push(s); len += s.text.length; }
  if (cur.length) batches.push(cur);
  for (let bi = 0; bi < batches.length; bi++) {
    prog(bi / batches.length, `翻譯／校對中… 第 ${bi + 1} / ${batches.length} 批`);
    let todo = batches[bi];
    for (let attempt = 0; attempt < 2 && todo.length; attempt++) {
      const out = await call(translateRequest(work, todo, batches[bi - 1]?.slice(-3), batches[bi + 1]?.slice(0, 3)));
      const got = new Map((out.items || []).map(x => [x.id, (x.zh || "").trim()]));
      for (const s of todo) if (got.get(s.id)) s.zh = got.get(s.id);
      todo = todo.filter(s => !s.zh);
    }
    // 仍缺的段落維持「未翻譯」，絕不自行補字
  }
}

// ---------- 免金鑰翻譯 ----------
function confirmDownload(key, label) {
  try { if (localStorage.getItem("mr.dl." + key)) return true; } catch {}
  const ok = confirm(`第一次使用需要下載${label}到手機，之後就可以離線使用。\n建議先連上 Wi-Fi。要繼續嗎？`);
  if (ok) try { localStorage.setItem("mr.dl." + key, "1"); } catch {}
  return ok;
}
// 翻譯模型一次只處理一句：長段落先依標點切開
function splitForMT(text) {
  const parts = text.split(/(?<=[.!?。！？；;])\s*/).map(x => x.trim()).filter(Boolean);
  const out = [];
  for (const p of parts) {
    if (p.length <= 220) { out.push(p); continue; }
    let cur = ""; for (const b of p.split(/(?<=[,，、])\s*/)) { if (cur && (cur + " " + b).length > 220) { out.push(cur); cur = ""; } cur = cur ? cur + " " + b : b; }
    if (cur) out.push(cur);
  }
  return out.length ? out : [text];
}
async function builtinTranslate(pieces, iso, prog, isCancelled) {
  // Chrome 等瀏覽器內建的翻譯（快、免下載大模型）；iPhone Safari 目前沒有，會改用下方的手機模型
  if (!("Translator" in self) || !iso) return null;
  // 內建翻譯有時會卡住不回應（例如語言包下載不下來）：每一步都設時限，逾時就改用手機上的翻譯模型，不會一直停在「準備中」
  const limit = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), ms))]);
  let t;
  try {
    const av = await limit(self.Translator.availability({ sourceLanguage: iso, targetLanguage: "zh" }), 5000);
    if (av === "unavailable") return null;
    t = await limit(self.Translator.create({ sourceLanguage: iso, targetLanguage: "zh",
      monitor(m) { m.addEventListener("downloadprogress", e => prog(e.loaded * 0.99, "下載瀏覽器內建翻譯…")); } }), av === "available" ? 15000 : 90000);
  } catch { return null; }
  const out = [];
  for (let i = 0; i < pieces.length; i++) {
    if (isCancelled()) throw new Error("cancelled");
    try { out.push(await limit(t.translate(pieces[i]), 30000)); } catch { try { t.destroy(); } catch {} return null; }
    prog((i + 1) / pieces.length, `翻譯中… ${i + 1} / ${pieces.length} 句`);
  }
  try { t.destroy(); } catch {}
  return out;
}
function runMT(model, pieces, src, prog, setWorker) {
  return new Promise((res, rej) => {
    const w = new Worker(new URL("translate-worker.js", import.meta.url), { type: "module" }); setWorker(w);
    const files = {};
    w.onmessage = e => {
      const d = e.data;
      if (d.type === "load" && d.p?.status === "progress" && d.p.total) {
        files[d.p.file] = [d.p.loaded, d.p.total];
        const [l, t] = Object.values(files).reduce((a, [x, y]) => [a[0] + x, a[1] + y], [0, 0]);
        prog(l / t * 0.999, `下載翻譯模型 ${fmtSize(l)} / ${fmtSize(t)}`);
      } else if (d.type === "ready") prog(0, "翻譯中…");
      else if (d.type === "progress") prog(d.done / d.total, `翻譯中… ${d.done} / ${d.total} 句`);
      else if (d.type === "done") { w.terminate(); res(d.out); }
      else if (d.type === "error") { w.terminate(); rej(new Error("手機上翻譯失敗：" + d.message)); }
    };
    w.onerror = e => { w.terminate(); rej(new Error("無法載入翻譯程式：" + (e.message || "請確認網路連線後再試"))); };
    w.postMessage({ type: "translate", texts: pieces, model, src, tgt: src ? (/nllb/.test(model) ? "zho_Hans" : "zh") : undefined });
  });
}
// 依每段偵測到的語言分組翻譯：中文段落只整理標點用語；外語先把被切斷的句子接回整句再翻，翻完潤飾成通順的台灣中文
async function localTranslate(work, prog, setWorker, isCancelled) {
  const gloss = [work.glossary, S.glossary].filter(Boolean).join("\n");
  const finish = (zh, src, end = true) => applyGlossary(polishZh(zh, src, { end }), gloss);
  const groups = new Map(), engines = new Set();
  for (const u of buildUnits(work.segments)) {
    const lang = u[0].lang;
    if (lang === "zh") { for (const s of u) { s.zh = finish(s.text, s.text, false); delete s.zhCont; delete s.warn; } continue; }
    if (!groups.has(lang)) groups.set(lang, []);
    groups.get(lang).push(u);
  }
  for (const [lang, units] of groups) {
    const p2 = (x, t) => prog(x, groups.size > 1 ? `〔${langName(lang)}〕${t}` : t);
    const pieces = [], owner = [];
    const srcOf = u => u.map(s => s.text.trim()).join(/^(ja|th)$/.test(lang) ? "" : " ");
    units.forEach((u, i) => { for (const piece of splitForMT(srcOf(u))) { pieces.push(piece); owner.push(i); } });
    let out = null, engine = "browser";
    try { out = await builtinTranslate(pieces, lang, p2, isCancelled); } catch (e) { if (e.message === "cancelled") throw e; out = null; }
    if (!out && lang !== "en" && (IS_IOS || !M2M[lang])) {
      // iPhone：外語 → 英文 → 中文，兩個小模型輪流載入，避免記憶體不足
      const m1 = OPUS_TO_EN[lang];
      if (!m1) throw new Error(`${langName(lang)}在 iPhone 上無法離線翻譯（模型太大）。可在設定填入 Claude 金鑰來翻譯。`);
      if (!confirmDownload(m1, `${langName(lang)}翻譯模型（約 100 MB）`) || !confirmDownload(LOCAL_MT.en.model, `英文翻譯模型（約 100 MB）`)) throw new Error("cancelled");
      const en = await runMT(m1, pieces, null, (x, t) => p2(x * 0.5, `${langName(lang)}→英文 ${t}`), setWorker);
      if (isCancelled()) throw new Error("cancelled");
      out = await runMT(LOCAL_MT.en.model, en.map(x => x || " "), null, (x, t) => p2(0.5 + x * 0.5, `英文→中文 ${t}`), setWorker);
      engine = `${m1} → ${LOCAL_MT.en.model}`;
    }
    if (!out) {
      const src = M2M[lang]; if (!src) continue;           // 不支援的語言：保持未翻譯
      const isEn = lang === "en";
      let cfg = isEn ? LOCAL_MT.en : LOCAL_MT.multi;
      if (!confirmDownload(cfg.model, `${langName(lang)}翻譯模型（${cfg.size}）`)) throw new Error("cancelled");
      try { out = await runMT(cfg.model, pieces, isEn ? null : src, p2, setWorker); }
      catch (e) {
        if (!isEn || isCancelled()) throw e;
        cfg = LOCAL_MT.multi;                              // 英文小模型失敗時改用多語模型
        if (!confirmDownload(cfg.model, `翻譯模型（${cfg.size}）`)) throw new Error("cancelled");
        out = await runMT(cfg.model, pieces, src, p2, setWorker);
      }
      engine = cfg.model;
    }
    if (isCancelled()) throw new Error("cancelled");
    engines.add(engine);
    const per = units.map(() => []);
    out.forEach((t, k) => per[owner[k]].push(t || ""));
    for (let i = 0; i < units.length; i++) {
      const u = units[i], src = srcOf(u);
      let zh = (await toTW(per[i].join("").replace(/(.{2,24}?)\1{3,}/gu, "$1").trim()));
      // 防呆：譯文異常（空白或長度暴增，常是模型重複輸出）就標為未翻譯，不硬塞
      if (!zh || zh.length > src.length * 2 + 20) { for (const s of u) { delete s.zh; delete s.zhCont; } continue; }
      zh = finish(zh, src);
      const parts = distribute(zh, u);
      u.forEach((s, j) => {
        s.zh = parts[j]; if (!s.zh) s.zhCont = true; else delete s.zhCont;
        if (numberMismatch(j === 0 ? src : "", zh) && j === 0) s.warn = "數字請核對"; else delete s.warn;
      });
    }
  }
  return [...engines].join(", ") || "opencc";
}

// 解碼成 16kHz 單聲道。直接讓解碼器輸出 16kHz，避免先產生 48kHz 的大陣列（長錄音會吃掉數百 MB）。
async function decodeTo16k(blob) {
  const ab = await blob.arrayBuffer();
  const decode = ctx => new Promise((res, rej) => { const p = ctx.decodeAudioData(ab, res, rej); if (p?.then) p.then(res, rej); });
  let buf;
  try { buf = await decode(new OfflineAudioContext(1, 16000, 16000)); }
  catch {
    const AC = window.AudioContext || window.webkitAudioContext; const ac = new AC();
    try { buf = await decode(ac); } finally { try { ac.close().catch(() => {}); } catch {} }
  }
  let data = buf.getChannelData(0);
  if (buf.numberOfChannels > 1) {
    const r = buf.getChannelData(1), mix = new Float32Array(data.length);
    for (let i = 0; i < data.length; i++) mix[i] = (data[i] + r[i]) / 2;
    data = mix;
  }
  if (buf.sampleRate === 16000) return data;
  // 解碼器不支援 16kHz 時，自己降頻（線性內插）
  const ratio = buf.sampleRate / 16000, out = new Float32Array(Math.floor(data.length / ratio));
  for (let i = 0; i < out.length; i++) { const x = i * ratio, k = Math.floor(x), f = x - k; out[i] = data[k] * (1 - f) + (data[k + 1] ?? data[k]) * f; }
  return out;
}
function rmsOf(a, from, to, step = 1) { let s = 0, n = 0; for (let i = from; i < to; i += step) { s += a[i] * a[i]; n++; } return Math.sqrt(s / Math.max(1, n)); }
// 在 [from, to) 範圍內找最安靜的 0.2 秒，從那裡切，避免把一個字切成兩半
function quietestCut(a, from, to) {
  const step = 3200; let best = to, bestE = Infinity;
  for (let p = Math.max(0, from); p + step <= to; p += step / 2) { const e = rmsOf(a, p, p + step, 2); if (e < bestE) { bestE = e; best = p + step / 2; } }
  return Math.floor(best);
}

// ---------- Claude 提示（重點：忠實、不腦補、可追溯） ----------
function glossaryText(m) {
  const g = [m.glossary, S.glossary].filter(Boolean).join("\n").trim();
  return g ? `\n\n<glossary>\n專有名詞與人名的正確寫法（辨識結果若是同音錯字，請依此更正）：\n${g}\n</glossary>` : "";
}
function translateRequest(m, segs, context, after) {
  const system = `你是專業的會議口譯、筆譯與逐字稿校對員。輸入是語音辨識產生的會議逐字稿段落，每段標有偵測到的語言（lang：zh 中文、en 英文、ja 日文、ko 韓文…）。會議可能混用中文、台語（以中文字記錄）、英文、日文、韓文。請把每一段整理成自然、通順的台灣繁體中文：
- 外語段落：依上下文忠實翻譯成台灣繁體中文，譯出說話者真正的意思，像台灣人自然說的話，避免生硬直譯。
- 中文段落：只做校對——加標點、轉繁體與台灣用語、刪除無意義的口頭贅詞、修正有上下文或詞彙表佐證的明顯同音錯字。
- 段落語言標錯時，依實際內容處理。
- 語音辨識常把一句話切成好幾段：翻譯時要看前後文，讓相鄰段落的譯文接起來是一句通順的話（每段仍各自輸出，依原本的斷點分開；某段只是半句時，譯文也可以是半句）。
- 語氣要符合會議場合：口語但不隨便，用「我們」「大家」等自然說法，避免翻譯腔（例如不要寫「這是非常重要的對於我們」）。

規則（務必遵守）：
1. 逐段處理：輸出的 id 必須與輸入一一對應，不可合併、拆分、遺漏或新增段落。
2. 忠實：只處理原文實際說的內容，不可補充、推測、解釋、摘要或美化，不可加入原文沒有的資訊。
3. 數字、金額、日期、時間、百分比、人名、公司名、產品名必須與原文完全一致；外文人名與品牌若無通用中文譯名，保留原文。
4. 使用台灣慣用語（影片、軟體、網路、資訊、專案、品質）。
5. 口頭贅詞（um、uh、嗯、呃）可省略，但不得改變語意或語氣強弱。
6. 因辨識錯誤而無法理解的片段，處理能確定的部分，其餘以「〔聽不清〕」標示，絕對不要猜。`;
  const ctx = context?.length ? `<previous_segments_for_context_only>\n${context.map(s => `#${s.id}: ${s.text}`).join("\n")}\n</previous_segments_for_context_only>\n\n` : "";
  const nxt = after?.length ? `\n\n<next_segments_for_context_only>\n${after.map(s => `#${s.id}: ${s.text}`).join("\n")}\n</next_segments_for_context_only>` : "";
  const user = `${ctx}<segments>\n${JSON.stringify(segs.map(s => ({ id: s.id, lang: s.lang || "zh", text: s.text })))}\n</segments>${nxt}${glossaryText(m)}\n\n請依規則處理 <segments> 內的每一段（前後文僅供理解語境，不要輸出）。`;
  const schema = { type: "object", additionalProperties: false, required: ["items"],
    properties: { items: { type: "array", items: { type: "object", additionalProperties: false, required: ["id", "zh"], properties: { id: { type: "integer" }, zh: { type: "string" } } } } } };
  return { system, user, schema, effort: "medium" };
}
function summaryRequest(m, L) {
  const stats = langStats(m.segments);
  const foreign = stats.filter(x => x.k !== "zh")[0];
  const fname = foreign ? langName(foreign.k) : "";
  const lines = m.segments.map(s => {
    const zh = s.zh || s.text;
    return `[#${s.id} ${fmtT(s.t)}] ${zh}` + (s.lang && s.lang !== "zh" && s.zh ? ` ｜原文(${s.lang})：${s.text}` : "");
  }).join("\n");
  const marks = (m.markers || []).length ? `\n\n<user_marked_moments>\n使用者在錄音時按下「標記重點」的時間點（這些時間附近的內容較重要）：${m.markers.map(k => fmtT(k.t)).join("、")}\n</user_marked_moments>` : "";
  const bilingual = foreign
    ? `11. 這場會議有${fname}內容，會議記錄要雙語：text／task／overview 用台灣繁體中文；orig／taskOrig／overviewOrig 用${fname}寫出同一項內容，盡量沿用逐字稿原文的說法，不可增加中文版沒有的資訊。`
    : `11. 這場會議只有中文：orig、taskOrig、overviewOrig 一律填空字串。`;
  const system = `你是資深的會議記錄秘書。根據會議逐字稿，整理專業、精簡、好讀的會議記錄。

最重要的原則：只能根據逐字稿中「實際出現」的內容整理，絕對不可以編造、推測或補充逐字稿沒有的資訊（包括人名、數字、日期、負責人、期限、決議）。

規則：
1. 每一項重點、決議、待辦、問題都要在 refs 列出支持它的逐字稿段落編號（# 後面的數字），至少 1 個、最多 4 個。找不到出處的內容就不要寫。
2. keyPoints：會議最重要的結論與資訊，依重要性排序，3–10 項，每項一句話、40 字以內，具體寫出「什麼事、結論是什麼」，不要空泛（避免「討論了專案進度」這種句子）。
3. decisions：會議中明確「決定、同意、拍板」的事項；沒有明確決議就給空陣列，不要把討論當成決議。
4. actionItems：明確被指派或承諾要做的事。owner 與 due 只有在逐字稿明確提到時才填，否則填「未提及」。
5. openQuestions：提出但尚未有結論、需要後續確認的問題；沒有就給空陣列。
6. overview：2–3 句話說明這場會議的目的與整體結果。
7. title：15 字以內的中文會議標題。
8. keywords：3–8 個主題關鍵詞（中文）。
9. 逐字稿中標示「〔聽不清〕」的部分不要推測其內容。
10. 如果逐字稿內容太少或與會議無關，就如實精簡整理，不要硬湊項目。
${bilingual}`;
  const user = `<meeting_info>\n會議名稱：${m.title || "（未命名）"}\n日期：${fmtDate(m.createdAt)}\n地點：${m.location || "（未填）"}\n語言：${statsLabel(m)}\n與會者：${m.attendees || "（未填）"}\n</meeting_info>${glossaryText(m)}${marks}\n\n<transcript>\n${lines}\n</transcript>\n\n請整理這場會議的記錄。`;
  const item = { type: "object", additionalProperties: false, required: ["text", "orig", "refs"],
    properties: { text: { type: "string" }, orig: { type: "string" }, refs: { type: "array", items: { type: "integer" } } } };
  const schema = { type: "object", additionalProperties: false, required: ["title", "overview", "overviewOrig", "keyPoints", "decisions", "actionItems", "openQuestions", "keywords"],
    properties: {
      title: { type: "string" }, overview: { type: "string" }, overviewOrig: { type: "string" },
      keyPoints: { type: "array", items: item }, decisions: { type: "array", items: item },
      actionItems: { type: "array", items: { type: "object", additionalProperties: false, required: ["task", "taskOrig", "owner", "due", "refs"],
        properties: { task: { type: "string" }, taskOrig: { type: "string" }, owner: { type: "string" }, due: { type: "string" }, refs: { type: "array", items: { type: "integer" } } } } },
      openQuestions: { type: "array", items: item }, keywords: { type: "array", items: { type: "string" } },
    } };
  return { system, user, schema, effort: "high" };
}

// ---------- Claude API（官方 SDK，於瀏覽器直接呼叫；金鑰只存在這支手機） ----------
let sdkMod;
async function sdk() { return sdkMod ||= await import(SDK_URL); }
function claudeJSON({ system, user, schema, effort }, usage) {
  let stream = null, aborted = false;
  const result = (async () => {
    const { default: Anthropic } = await sdk();
    const client = new Anthropic({ apiKey: S.apiKey, dangerouslyAllowBrowser: true, maxRetries: 3 });
    const params = { model: S.model, max_tokens: 64000, system, messages: [{ role: "user", content: user }],
      output_config: { effort, format: { type: "json_schema", schema } } };
    try {
      // Opus / Sonnet：開啟伺服器端備援，遇到誤判拒答時自動改由其他模型完成
      stream = S.model === "claude-haiku-5-5" ? client.messages.stream(params)
        : client.beta.messages.stream({ ...params, betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" });
      if (aborted) stream.abort();
      const msg = await stream.finalMessage();
      usage.input += (msg.usage?.input_tokens || 0) + (msg.usage?.cache_read_input_tokens || 0); usage.output += msg.usage?.output_tokens || 0;
      if (msg.stop_reason === "refusal") throw new Error("AI 拒絕處理這段內容。可改用其他模型或檢查內容。");
      if (msg.stop_reason === "max_tokens") throw new Error("內容太長，輸出被截斷。請分段錄音後再處理。");
      const text = msg.content.filter(b => b.type === "text").map(b => b.text).join("");
      return JSON.parse(text);
    } catch (e) {
      if (aborted) throw new Error("cancelled");
      throw new Error(friendlyError(e, Anthropic));
    }
  })();
  return { result, abort: () => { aborted = true; try { stream?.abort(); } catch {} } };
}
function friendlyError(e, A) {
  if (A && e instanceof A.AuthenticationError) return "Claude API 金鑰無效，請到設定重新填寫。";
  if (A && e instanceof A.PermissionDeniedError) return "此 API 金鑰沒有使用該模型的權限，請在設定改用其他模型。";
  if (A && e instanceof A.RateLimitError) return "請求太頻繁或額度不足，請稍後再試，或到 Anthropic Console 檢查帳戶額度。";
  if (A && e instanceof A.BadRequestError) return "請求格式錯誤：" + (e.message || "");
  if (A && e instanceof A.APIConnectionError) return "網路連線失敗，請確認網路後再試。";
  if (A && e instanceof A.APIError) return "Claude API 錯誤：" + (e.message || "");
  if (e instanceof SyntaxError) return "AI 回傳格式異常，請再試一次。";
  return e.message || String(e);
}

// ---------- 段落：把辨識出來的短句接成段落 ----------
// 換段的時機：語言改變、停頓超過 4 秒、使用者標記重點，或段落夠長且剛好講完一句
// 段落裡兩句中文之間的標點：前一句沒有標點時，停頓長補「。」、短補「，」（語音辨識常不加標點）
function zhJoint(prev, s, text) {
  if (!prev || !s || !text || !/[\p{L}\p{N}]$/u.test(text)) return "";
  return (s.t - (prev.end ?? prev.t)) > 0.8 ? "。" : "，";
}
const endMark = p => { const z = (p.segs.at(-1).zh ?? p.segs.at(-1).text).trim(); return /[\p{L}\p{N}]$/u.test(z) ? "。" : ""; };
function paragraphs(m) {
  const items = [...(m.segments || []).map(s => ({ t: s.t, s })), ...(m.markers || []).map(k => ({ t: k.t, marker: true }))].sort((a, b) => a.t - b.t);
  const out = []; let cur = null, len = 0;
  for (const it of items) {
    if (it.marker) { out.push({ marker: true, t: it.t }); cur = null; continue; }
    const s = it.s, lang = s.lang || "zh", prev = cur?.segs.at(-1);
    const txt = s.zh ?? s.text;
    const endSent = prev && (/[。！？.!?…」]$/.test((prev.zh ?? prev.text).trim()) || (s.t - (prev.end ?? prev.t)) > 0.8);
    const brk = !cur || cur.lang !== lang || (s.t - (prev.end ?? prev.t)) > 4 || (len > 160 && endSent) || len > 320;
    if (brk) { cur = { t: s.t, lang, segs: [] }; out.push(cur); len = 0; }
    cur.segs.push(s); len += (txt || "").length;
  }
  return out;
}

// ================= 匯出 =================
function buildText(m, fmt) {
  const md = fmt === "md", sm = m.summary;
  const H = (t, lvl = 2) => md ? `${"#".repeat(lvl)} ${t}` : `【${t}】`;
  const segT = id => { const s = m.segments.find(x => x.id === id); return s ? fmtT(s.t) : ""; };
  const refs = r => (r?.length ? ` (${r.map(segT).filter(Boolean).join(", ")})` : "");
  const fk = (m.langStats || []).find(x => x.k !== "zh")?.k;
  const oLabel = fk ? langName(fk) : "原文";
  const O = t => t ? [`${md ? "   > " : "   "}${oLabel}：${t}`] : [];   // 雙語：中文下方附原文
  const out = [];
  out.push(md ? `# ${m.title}` : m.title, "");
  out.push(`日期：${fmtDate(m.createdAt)}`, `地點：${m.location || "—"}`, `長度：${fmtDur(m.duration)}`, `語言：${statsLabel(m)}`);
  if (m.attendees) out.push(`與會者：${m.attendees}`);
  out.push("");
  if (sm) {
    if (sm.overview) out.push(H("會議摘要"), sm.overview, ...(sm.overviewOrig ? [`${oLabel}：${sm.overviewOrig}`] : []), "");
    const sec = (title, items) => { if (items?.length) out.push(H(title), ...items.flatMap((k, i) => [`${i + 1}. ${k.text}${refs(k.refs)}`, ...O(k.orig)]), ""); };
    sec(sm.method === "extractive" ? "重點摘錄" : "重點結論", sm.keyPoints);
    sec("決議事項", sm.decisions);
    if (sm.actionItems?.length) out.push(H("待辦事項"), ...sm.actionItems.flatMap(a => [`${md ? (a.done ? "- [x]" : "- [ ]") : (a.done ? "☑" : "☐")} ${a.task}（負責：${a.owner}；期限：${a.due}）`, ...O(a.taskOrig)]), "");
    sec("待確認問題", sm.openQuestions);
    if (sm.keywords?.length) out.push(H("關鍵詞"), sm.keywords.join("、"), "");
  }
  if (m.notes) out.push(H("筆記"), m.notes, "");
  if (m.segments?.length) {
    const bi = m.segments.some(s => s.lang && s.lang !== "zh" && s.zh);
    out.push(H(bi ? "會議逐字稿（中文／原文對照）" : "會議逐字稿"), "");
    for (const p of paragraphs(m)) {
      if (p.marker) { out.push(`[${fmtT(p.t)}] ★ 標記重點`, ""); continue; }
      const foreign = p.lang !== "zh", sep = foreign && !/^(ja|th)$/.test(p.lang) ? " " : "";
      const zhLine = p.segs.some(s => s.zh != null) || !foreign
        ? p.segs.map((s, i) => { const z = (s.zh ?? (s.zhCont ? "" : s.text)).trim(); return z + zhJoint(s, p.segs[i + 1], z); }).join("") + (p.lang === "zh" ? endMark(p) : "")
        : p.segs.map(s => s.text).join(sep);
      out.push(`[${fmtT(p.t)}] ${zhLine}`);
      if (foreign && p.segs.some(s => s.zh != null)) out.push(`${md ? "> " : ""}${langName(p.lang)}原文：${p.segs.map(s => s.text).join(sep)}`);
      out.push("");
    }
  }
  out.push(md ? "---" : "────────", `由「會議記錄」v${APP_VERSION} 產生・${fmtDate(new Date().toISOString())}${sm ? (sm.method === "extractive" ? "・重點為逐字稿原句摘錄" : "・重點由 AI 依逐字稿整理，僅供參考") : ""}`);
  return out.join("\n");
}
function buildSRT(m) {
  const p = s => { const ms = Math.round(s * 1000), h = Math.floor(ms / 3600000), mi = Math.floor(ms % 3600000 / 60000), se = Math.floor(ms % 60000 / 1000); return `${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}:${String(se).padStart(2, "0")},${String(ms % 1000).padStart(3, "0")}`; };
  return m.segments.map((s, i) => {
    const nx = m.segments[i + 1]; const end = s.end && s.end > s.t ? s.end : (nx ? nx.t : s.t + 4);
    const lines = s.lang && s.lang !== "zh" && s.zh != null ? `${s.zh || "…"}\n${s.text}` : (s.zh || s.text);   // 外語：中文在上、原文在下
    return `${i + 1}\n${p(s.t)} --> ${p(Math.max(s.t + 0.5, end))}\n${lines}\n`;
  }).join("\n");
}
function buildDoc(m) {
  const html = buildText(m, "md").split("\n").map(l => l.startsWith("# ") ? `<h1>${esc(l.slice(2))}</h1>` : l.startsWith("## ") ? `<h2>${esc(l.slice(3))}</h2>` : l === "---" ? "<hr>" : l ? `<p>${esc(l)}</p>` : "").join("\n");
  return `<html xmlns:o="urn:schemas-microsoft-com:office:office" xmlns:w="urn:schemas-microsoft-com:office:word"><head><meta charset="utf-8"><style>body{font-family:"Microsoft JhengHei","PingFang TC",sans-serif;font-size:12pt;line-height:1.6}h1{font-size:18pt}h2{font-size:14pt;color:#1e3a8a;border-bottom:1px solid #ccc;margin-top:16pt}p{margin:3pt 0}</style></head><body>${html}</body></html>`;
}
function safeName(m) { return `${(m.title || "會議").replace(/[\\/:*?"<>|]/g, "_")}_${m.createdAt.slice(0, 10)}`; }
function download(blob, name) { const a = document.createElement("a"); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1500); }
async function shareOrDownload(blob, name) {
  const file = new File([blob], name, { type: blob.type });
  if (navigator.canShare?.({ files: [file] })) { try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === "AbortError") return; } }
  download(blob, name);
}
function exportSheet(m, audio) {
  const has = m.segments?.length;
  const ext = (audio?.type || m.mime || "").includes("webm") ? "webm" : (audio?.type || "").includes("ogg") ? "ogg" : (audio?.type || "").includes("mpeg") ? "mp3" : (audio?.type || "").includes("wav") ? "wav" : "m4a";
  sheet(`<h3>匯出／分享</h3><div class="small muted">文字檔都會把重點摘要放在最前面。</div><div class="menu">
    <button data-a="copy" ${has ? "" : "disabled"}>${I.copy}<div>複製全文<small>貼到 LINE、Email、Notion</small></div></button>
    <button data-a="txt" ${has ? "" : "disabled"}>${I.file}<div>文字檔 .txt</div></button>
    <button data-a="doc" ${has ? "" : "disabled"}>${I.file}<div>Word 文件 .doc</div></button>
    <button data-a="md" ${has ? "" : "disabled"}>${I.file}<div>Markdown .md</div></button>
    <button data-a="srt" ${has ? "" : "disabled"}>${I.file}<div>字幕檔 .srt<small>中文字幕，可配合錄音或影片</small></div></button>
    <button data-a="print" ${has ? "" : "disabled"}>${I.print}<div>列印／存成 PDF</div></button>
    <button data-a="audio" ${audio ? "" : "disabled"}>${I.dl}<div>錄音檔 .${ext}<small>${fmtSize(audio?.size)}</small></div></button>
  </div>`, async (a, close) => {
    const n = safeName(m);
    if (a === "copy") { try { await navigator.clipboard.writeText(buildText(m, "txt")); toast("已複製"); } catch { toast("無法複製，請改用匯出"); } close(); }
    if (a === "txt") { close(); await shareOrDownload(new Blob([buildText(m, "txt")], { type: "text/plain;charset=utf-8" }), n + ".txt"); }
    if (a === "md") { close(); await shareOrDownload(new Blob([buildText(m, "md")], { type: "text/markdown;charset=utf-8" }), n + ".md"); }
    if (a === "doc") { close(); await shareOrDownload(new Blob(["\ufeff" + buildDoc(m)], { type: "application/msword" }), n + ".doc"); }
    if (a === "srt") { close(); await shareOrDownload(new Blob([buildSRT(m)], { type: "application/x-subrip;charset=utf-8" }), n + ".srt"); }
    if (a === "print") { close(); setTimeout(() => window.print(), 200); }
    if (a === "audio") { close(); await shareOrDownload(audio, n + "." + ext); }
  });
}

// ================= 設定 =================
async function renderSettings() {
  $("#barTitle").textContent = "設定";
  view.innerHTML = `
    <h2 class="sec">翻譯與重點摘要</h2>
    <section class="card" style="padding:14px 16px">
      <label class="f" style="margin-top:0" for="sEngine">處理方式</label>
      <select class="input" id="sEngine">
        <option value="auto">自動：有填 Claude 金鑰就用 Claude，沒有就用免費模式</option>
        <option value="local">一律用免費模式（不需金鑰）</option>
      </select>
      <div class="small muted" style="margin-top:6px"><b>免費模式</b>：不需金鑰、不用付費，翻譯在手機上進行（第一次要下載翻譯模型，英文約 100 MB、其他語言約 600 MB 以上）。重點摘要是從逐字稿直接摘錄原句，不會編造內容；翻譯比 Claude 生硬，摘要也不會歸納改寫。</div>
    </section>

    <h2 class="sec">進階：Claude API（選填，翻譯更通順、摘要會歸納整理）</h2>
    <section class="card" style="padding:14px 16px">
      <label class="f" style="margin-top:0" for="sKey">Claude API 金鑰</label>
      <div class="inline-in"><input class="input mono" id="sKey" type="password" autocomplete="off" placeholder="sk-ant-…" value="${esc(S.apiKey)}">
      <button class="btn" id="sTest">測試</button></div>
      <div class="small muted" style="margin-top:6px">金鑰只儲存在這支手機。到 <a href="https://console.anthropic.com/settings/keys" target="_blank" rel="noopener">Anthropic Console</a> 申請（依用量付費，一小時會議約數十元台幣以內，依模型而定）。只有逐字稿文字會送出，錄音檔不會上傳。</div>
      <label class="f" for="sModel">模型</label>
      <select class="input" id="sModel">${MODELS.map(x => `<option value="${x.id}">${esc(x.name)}</option>`).join("")}</select>
      <label class="f" for="sGloss">常用專有名詞／人名（每場會議都會套用）</label>
      <textarea class="input" id="sGloss" placeholder="例如：公司名稱、產品名、同事姓名、英文縮寫=中文全名">${esc(S.glossary)}</textarea>
    </section>

    <h2 class="sec">錄音與轉文字</h2>
    <section class="card" style="padding:4px 16px 12px">
      <label class="f" for="sLang">預設會議語言</label>
      <select class="input" id="sLang">${LANGS.map(l => `<option value="${l.code}">${esc(l.name)}</option>`).join("")}</select>
      <label class="f" for="sBit">錄音品質（檔案大小）</label>
      <select class="input" id="sBit">${BITRATES.map(b => `<option value="${b.v}">${esc(b.name)}</option>`).join("")}</select>
      <label class="f" for="sWhisper">裝置上辨識模型</label>
      <select class="input" id="sWhisper">${WHISPER_MODELS.map(w => `<option value="${w.id}">${esc(w.name)}</option>`).join("")}</select>
      <div class="switch" style="margin-top:10px"><div>錄音停止後自動轉文字並整理重點<div class="small muted">會自動判斷每段是中文、英文、日文或韓文</div></div><input type="checkbox" id="sAuto" ${S.autoProcess ? "checked" : ""}></div>
      <div class="switch"><div>錄完自動翻譯成中文<div class="small muted">關閉時，偵測到外語會顯示「翻譯成中文」按鈕，由你決定要不要翻譯</div></div><input type="checkbox" id="sAutoTr" ${S.autoTranslate ? "checked" : ""}></div>
      <div class="switch"><div>預設開啟「邊錄邊轉文字」<div class="small muted">選「自動偵測」語言時不會即時出字</div></div><input type="checkbox" id="sLive" ${S.liveSR ? "checked" : ""} ${SRClass ? "" : "disabled"}></div>
    </section>

    <h2 class="sec">外觀</h2>
    <section class="card" style="padding:4px 16px 12px">
      <label class="f" for="sTheme">主題</label>
      <select class="input" id="sTheme"><option value="auto">跟隨系統</option><option value="light">淺色</option><option value="dark">深色</option></select>
    </section>

    <h2 class="sec">資料</h2>
    <section class="card" style="padding:14px 16px">
      <div class="small muted" id="sStore">計算中…</div>
      <div class="row" style="margin-top:10px">
        <button class="btn sm" id="sBackup">備份文字稿 (.json)</button>
        <button class="btn sm" id="sBackupA">備份含錄音</button>
        <button class="btn sm" id="sRestore">從備份還原</button>
      </div>
      <div class="small muted" style="margin-top:8px">所有錄音與文字稿只存在這個瀏覽器中。iPhone 若長期未開啟或清除 Safari 資料可能會被刪除，重要會議請定期備份或匯出。</div>
    </section>

    <div class="about"><img src="icons/icon-192.png" alt=""><br><b>會議記錄</b>　版本 v${APP_VERSION}<br>發行日期 ${APP_RELEASED}<br>
      <span class="small">錄音存於本機・手機上語音辨識與翻譯・免金鑰也能用</span></div>`;
  $("#sEngine").value = S.engine; $("#sModel").value = S.model; $("#sLang").value = S.lang; $("#sBit").value = String(S.bitrate); $("#sWhisper").value = S.whisperModel; $("#sTheme").value = S.theme;
  const bindV = (sel, key, conv = v => v) => $(sel).onchange = e => { S[key] = conv(e.target.type === "checkbox" ? e.target.checked : e.target.value); saveSettings(); };
  bindV("#sEngine", "engine"); bindV("#sKey", "apiKey", v => v.trim()); bindV("#sModel", "model"); bindV("#sGloss", "glossary"); bindV("#sLang", "lang"); bindV("#sBit", "bitrate", Number);
  bindV("#sWhisper", "whisperModel"); bindV("#sAuto", "autoProcess"); bindV("#sAutoTr", "autoTranslate"); bindV("#sLive", "liveSR"); bindV("#sTheme", "theme");
  $("#sTest").onclick = async () => {
    S.apiKey = $("#sKey").value.trim(); saveSettings(); if (!S.apiKey) { toast("請先輸入金鑰"); return; }
    $("#sTest").disabled = true; $("#sTest").textContent = "測試中…";
    try {
      const { default: Anthropic } = await sdk();
      const client = new Anthropic({ apiKey: S.apiKey, dangerouslyAllowBrowser: true });
      try { await client.models.retrieve(S.model); toast("✓ 金鑰可用，模型：" + S.model); }
      catch (e) { toast(friendlyError(e, Anthropic), 4500); }
    } catch { toast("無法載入 Claude SDK，請檢查網路"); }
    $("#sTest").disabled = false; $("#sTest").textContent = "測試";
  };
  const all = await DB.all();
  const total = all.reduce((n, m) => n + (m.size || 0), 0);
  const est = await navigator.storage?.estimate?.().catch(() => null);
  const persisted = await navigator.storage?.persisted?.().catch(() => false);
  $("#sStore").textContent = `${all.length} 筆會議・錄音 ${fmtSize(total)}` + (est ? `・本 App 已用 ${fmtSize(est.usage)}` : "") + (persisted ? "・已設為永久保存" : "");
  $("#sBackup").onclick = () => backup(false);
  $("#sBackupA").onclick = () => backup(true);
  $("#sRestore").onclick = () => $("#backupIn").click();
}

async function backup(withAudio) {
  const all = await DB.all(); const items = [];
  for (const m of all) {
    const it = { meeting: m };
    if (withAudio) { const b = await DB.getAudio(m.id); if (b) it.audio = { type: b.type, data: await blobToB64(b) }; }
    items.push(it);
  }
  const d = new Date(); const name = `會議記錄備份_${d.toISOString().slice(0, 10)}${withAudio ? "_含錄音" : ""}.json`;
  await shareOrDownload(new Blob([JSON.stringify({ app: "meeting-rec", version: APP_VERSION, exportedAt: d.toISOString(), items })], { type: "application/json" }), name);
}
const blobToB64 = b => new Promise(res => { const r = new FileReader(); r.onload = () => res(String(r.result).split(",")[1]); r.readAsDataURL(b); });
$("#backupIn").onchange = async e => {
  const f = e.target.files?.[0]; e.target.value = ""; if (!f) return;
  try {
    const j = JSON.parse(await f.text()); if (j.app !== "meeting-rec") throw new Error("不是本 App 的備份檔");
    let n = 0;
    for (const it of j.items || []) {
      if (!it.meeting?.id) continue;
      await DB.put(it.meeting);
      if (it.audio?.data) { const bin = Uint8Array.from(atob(it.audio.data), c => c.charCodeAt(0)); await DB.putAudio(it.meeting.id, new Blob([bin], { type: it.audio.type })); }
      n++;
    }
    toast(`已還原 ${n} 筆記錄`); go("#/");
  } catch (err) { alert("還原失敗：" + err.message); }
};

// ================= 啟動 =================
(async () => {
  // App 在錄音途中被關閉：把殘留的草稿標記為「已救回」
  try {
    for (const m of await DB.all()) if (m.status === "recording") { m.status = "done"; m.recovered = true; await DB.put(m); }
  } catch {}
  // 上次處理到一半當掉：標記在那筆記錄上，並取消自動處理
  try {
    const b = JSON.parse(localStorage.getItem(BUSY_KEY) || "null");
    if (b) {
      clearBusy();
      const m = await DB.get(b.id); if (m) { m.crash = { step: b.step, at: b.at }; await DB.put(m); }
      if (location.hash.includes("?auto=1")) history.replaceState(null, "", location.hash.replace("?auto=1", ""));
    }
  } catch {}
  route();
  if ("serviceWorker" in navigator) navigator.serviceWorker.register("sw.js", { scope: "./" }).catch(() => {});
})();
