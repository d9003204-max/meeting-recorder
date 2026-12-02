// 免金鑰「擷取式」重點摘要：只挑選逐字稿裡原本就有的句子，不改寫、不生成，所以不會編造內容。
// 方法：斷詞 → 關鍵詞權重 (TF-IDF) → 句子相似度圖 (TextRank) → 依標記點、數字、決議字眼加權 → 去除重複。
// 決議／待辦／待確認問題則用中文常見說法的規則來辨識。

const STOP = new Set(("的 了 是 我 你 他 她 它 我們 你們 他們 大家 這 那 這個 那個 這些 那些 這樣 那樣 就 也 都 在 有 和 跟 與 及 或 啊 嗯 呃 喔 哦 欸 吧 呢 嘛 啦 耶 然後 所以 因為 可是 但是 不過 還是 一個 一些 什麼 怎麼 為什麼 如果 就是 對 對對 好 好的 要 會 可以 能 沒有 不是 不會 其實 應該 可能 現在 今天 一下 一樣 比較 還有 等等 這邊 那邊 東西 部分 時候 覺得 知道 看看 一點 他們 自己 OK ok 嗎 喔喔 還 再 又 很 太 更 最 被 把 讓 給 從 到 為 以 而 之 其 中 上 下 裡 個 些 種 次 位 點 說 講 想 做 用 去 來 看"
  + " the a an and or but so to of in on at for with is are was were be been it this that these those i you he she we they my your our their me him us them do does did have has had not no yes yeah okay ok um uh like just really very can could will would should there here what which who how when where then than as by from about into also well right gonna going get got know think").split(/\s+/));

const DECIDE = /(決定|決議|定案|拍板|確定(要|是|了|改|用)|同意|通過|就(這樣|這麼)(辦|定|做)|採用|改(成|為|到)|最後(就)?(用|選|以|是)|agreed?|decided?|decision|approved?|go with)/i;
const ACTION = /(負責|會(在.{0,10})?(準備|寄|提供|完成|更新|整理|安排|送|交|處理|聯絡|規劃)|交給|請.{0,10}(處理|準備|確認|提供|完成|更新|聯絡|聯繫|追蹤|整理|寄|送|回覆|安排|規劃|修正|測試)|(我|他|她|你)(來|會|再|去)(處理|準備|確認|提供|完成|更新|聯絡|聯繫|追蹤|整理|寄|問|看|安排|跟進|修|做)|(之前|以前|為止)(要|會|得|必須)?(完成|交|給|寄|提供)|下(週|周|禮拜|星期|個月)|明天|後天|截止|期限|deadline|will (send|prepare|update|check|follow|share|finish|handle)|action item|by (monday|tuesday|wednesday|thursday|friday|next week|tomorrow))/i;
const QUESTION = /([?？]\s*$|還不確定|待確認|再(確認|討論|研究|評估)|還沒(決定|確定|定)|不清楚|要不要|是否|未定|not sure|tbd|to be decided|open question)/i;
const DUE = /(\d{1,2}\s*[\/月]\s*\d{1,2}\s*[日號]?|(下|這|本)?(週|周|禮拜|星期)[一二三四五六日天]|明天|後天|下(週|周|禮拜|星期|個月)|月底|年底|週末|今天|(monday|tuesday|wednesday|thursday|friday|tomorrow|next week|end of (the )?(week|month)))/i;
const NUM = /\d|[一二三四五六七八九十百千萬億]+(元|萬|億|%|趴|個|人|天|週|月|年|號)/;

let seg = null;
try { seg = new Intl.Segmenter("zh-Hant", { granularity: "word" }); } catch { seg = null; }

function words(text) {
  const out = [];
  if (seg) {
    for (const w of seg.segment(text)) {
      if (!w.isWordLike) continue;
      const v = w.segment.toLowerCase();
      if (STOP.has(v) || (v.length < 2 && !/\d/.test(v))) continue;
      out.push(v);
    }
  } else {
    // 沒有斷詞器：中文用雙字、英文用單字
    for (const m of text.toLowerCase().matchAll(/[a-z0-9]+|[一-鿿]+/g)) {
      const t = m[0];
      if (/^[a-z0-9]+$/.test(t)) { if (!STOP.has(t) && t.length > 1) out.push(t); }
      else for (let i = 0; i < t.length - 1; i++) { const b = t.slice(i, i + 2); if (!STOP.has(b)) out.push(b); }
    }
  }
  return out;
}

// 把逐字稿切成句子，每句記住它來自哪一段（出處）。
function sentences(segments, pick) {
  const out = [];
  for (const s of segments) {
    const text = (pick(s) || "").trim(); if (!text) continue;
    let parts = text.split(/(?<=[。！？!?；;])\s*|(?<=\.)\s+(?=[A-Z])/).map(x => x.trim()).filter(Boolean);
    // 很長又沒有標點的句子（即時辨識常見）：在逗號處切開
    parts = parts.flatMap(p => {
      if (p.length <= 80) return [p];
      const bits = p.split(/(?<=[，,、])/); const res = []; let cur = "";
      for (const b of bits) { if (cur && (cur + b).length > 60) { res.push(cur); cur = ""; } cur += b; }
      if (cur) res.push(cur);
      return res;
    });
    for (const p of parts) out.push({ text: p.replace(/[，,、]\s*$/, ""), segId: s.id, t: s.t, w: words(p) });
  }
  return out;
}

function sim(a, b) {
  if (!a.set.size || !b.set.size) return 0;
  let n = 0; for (const x of a.set) if (b.set.has(x)) n++;
  return n / (Math.log(a.set.size + 1) + Math.log(b.set.size + 1));
}

export function extractiveSummary({ segments, markers = [], attendees = "", duration = 0 }, pick = s => s.zh ?? s.text) {
  const S = sentences(segments, pick).filter(s => s.text.replace(/[\s\p{P}]/gu, "").length >= 6);
  for (const s of S) s.set = new Set(s.w);
  const N = S.length;
  if (!N) return { overview: "逐字稿內容太少，無法整理重點。", keyPoints: [], decisions: [], actionItems: [], openQuestions: [], keywords: [] };

  // 關鍵詞權重
  const df = new Map(), tf = new Map();
  for (const s of S) { for (const w of s.set) df.set(w, (df.get(w) || 0) + 1); for (const w of s.w) tf.set(w, (tf.get(w) || 0) + 1); }
  const wt = w => Math.log(1 + (tf.get(w) || 0)) * Math.log(1 + N / (df.get(w) || 1));
  const keywords = [...tf.keys()].filter(w => (tf.get(w) || 0) >= 2 && w.length >= 2 && !/^\d+$/.test(w))
    .sort((a, b) => wt(b) * Math.sqrt(tf.get(b)) - wt(a) * Math.sqrt(tf.get(a))).slice(0, 8);

  // TextRank
  const M = Math.min(N, 1500);
  const base = S.slice(0, M);
  const W = base.map(() => []);
  const outSum = new Array(M).fill(0);
  for (let i = 0; i < M; i++) for (let j = i + 1; j < M; j++) {
    const v = sim(base[i], base[j]); if (v > 0) { W[i].push([j, v]); W[j].push([i, v]); outSum[i] += v; outSum[j] += v; }
  }
  let rank = new Array(M).fill(1);
  for (let it = 0; it < 25; it++) {
    const nx = new Array(M).fill(0.15);
    for (let i = 0; i < M; i++) for (const [j, v] of W[i]) if (outSum[j]) nx[i] += 0.85 * rank[j] * v / outSum[j];
    rank = nx;
  }
  const markT = markers.map(m => m.t);
  const scored = base.map((s, i) => {
    let sc = rank[i] * (0.6 + 0.4 * Math.min(1, s.w.reduce((a, w) => a + wt(w), 0) / 12));
    if (NUM.test(s.text)) sc *= 1.2;
    if (DECIDE.test(s.text)) sc *= 1.35;
    if (markT.some(t => s.t >= t - 25 && s.t <= t + 10)) sc *= 1.8;   // 使用者錄音時按了「標記重點」
    if (s.text.length < 10) sc *= 0.6;
    return { ...s, sc };
  });

  // 依分數挑選，並避免挑到意思重複的句子
  const K = Math.max(4, Math.min(8, Math.round(N / 12)));
  const chosen = [];
  for (const s of [...scored].sort((a, b) => b.sc - a.sc)) {
    if (chosen.length >= K) break;
    if (chosen.some(c => c.segId === s.segId || sim(c, s) > 0.9)) continue;
    chosen.push(s);
  }
  chosen.sort((a, b) => a.t - b.t);

  const names = attendees.split(/[、,，;；\s]+/).map(x => x.trim()).filter(x => x.length >= 1);
  const uniq = (arr, cap) => { const seen = new Set(), out = []; for (const s of arr) { if (seen.has(s.text)) continue; seen.add(s.text); out.push(s); if (out.length >= cap) break; } return out; };

  const decisions = uniq(S.filter(s => DECIDE.test(s.text) && !QUESTION.test(s.text)), 8);
  const actions = uniq(S.filter(s => ACTION.test(s.text) && !QUESTION.test(s.text)), 10).map(s => ({
    task: s.text, owner: names.find(n => s.text.includes(n)) || "未提及", due: ((s.text.match(DUE) || [])[0] || "未提及").trim(), refs: [s.segId], done: false,
  }));
  const questions = uniq(S.filter(s => QUESTION.test(s.text)), 8);

  const overview = `本次會議約 ${Math.max(1, Math.round(duration / 60))} 分鐘，逐字稿共 ${segments.length} 段`
    + (keywords.length ? `，主要談到：${keywords.slice(0, 5).join("、")}` : "") + "。"
    + `從原文中摘錄出 ${chosen.length} 項重點` + (decisions.length ? `、${decisions.length} 項可能的決議` : "") + (actions.length ? `、${actions.length} 項可能的待辦` : "") + "。";

  return {
    overview,
    keyPoints: chosen.map(s => ({ text: s.text, refs: [s.segId] })),
    decisions: decisions.map(s => ({ text: s.text, refs: [s.segId] })),
    actionItems: actions,
    openQuestions: questions.map(s => ({ text: s.text, refs: [s.segId] })),
    keywords,
  };
}
