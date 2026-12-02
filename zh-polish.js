// 譯文潤飾：讓機器翻譯的中文讀起來更順。只做「確定不會改變意思」的調整：
// 標點全形化、去掉中文字間多餘空格、台灣用語、套用使用者的專有名詞、補句尾標點、刪除重複字詞。
// 另外檢查數字是否和原文一致，不一致就提醒使用者核對（不自動修改）。

// 中國用語 → 台灣用語（OpenCC 之後再補一層；只收會議中常見且意思明確的詞，長詞放前面）
const TW_TERMS = [
  ["視頻會議", "視訊會議"], ["演示文稿", "簡報"], ["幻燈片", "投影片"], ["筆記本電腦", "筆電"], ["互聯網", "網際網路"], ["服務器", "伺服器"],
  ["數據庫", "資料庫"], ["客戶端", "用戶端"], ["二維碼", "QR Code"], ["市場營銷", "行銷"], ["出租車", "計程車"], ["手機號", "手機號碼"],
  ["視頻", "影片"], ["信息", "資訊"], ["用戶", "使用者"], ["默認", "預設"], ["屏幕", "螢幕"], ["軟件", "軟體"], ["硬件", "硬體"],
  ["網絡", "網路"], ["鼠標", "滑鼠"], ["打印", "列印"], ["營銷", "行銷"], ["激活", "啟用"], ["短信", "簡訊"], ["博客", "部落格"],
  ["鏈接", "連結"], ["登錄", "登入"], ["註銷", "登出"], ["賬號", "帳號"], ["賬戶", "帳戶"], ["文檔", "文件"], ["帖子", "貼文"],
  ["點擊", "點選"], ["菜單", "選單"], ["設置", "設定"], ["內存", "記憶體"], ["硬盤", "硬碟"], ["反饋", "回饋"], ["渠道", "管道"],
  ["質量", "品質"], ["地鐵", "捷運"], ["公交車", "公車"], ["早上好", "早安"], ["回頭見", "待會見"], ["靠譜", "可靠"], ["搞定", "完成"],
];

const HALF2FULL = { ",": "，", "?": "？", "!": "！", ";": "；", ":": "：" };
const CJK = "\\u3400-\\u9fff\\uf900-\\ufaff";

export function polishZh(zh, src = "", { end: addEnd = true } = {}) {
  let t = String(zh || "").trim();
  if (!t) return t;
  for (const [a, b] of TW_TERMS) t = t.split(a).join(b);
  // 中文字之間、中文與標點之間的多餘空格
  t = t.replace(new RegExp(`([${CJK}，。！？；：、「」（）])\\s+(?=[${CJK}，。！？；：、「」（）])`, "g"), "$1");
  // 緊鄰中文的半形標點 → 全形（數字裡的小數點、時間的冒號不動）
  t = t.replace(new RegExp(`(?<=[${CJK}])\\s*([,?!;:])\\s*`, "g"), (_, p) => HALF2FULL[p]);
  t = t.replace(new RegExp(`\\s*([,?!;])\\s*(?=[${CJK}])`, "g"), (_, p) => HALF2FULL[p]);
  t = t.replace(new RegExp(`(?<=[${CJK}])\\.(?!\\d)`, "g"), "。");
  t = t.replace(/\(([^()]*)\)/g, (m, x) => new RegExp(`[${CJK}]`).test(x) ? `（${x}）` : m);
  // 英文字與中文之間加空格（台灣常見排版，例如「Amy 會寄出報告」）
  t = t.replace(new RegExp(`([A-Za-z][A-Za-z0-9.+#-]*)(?=[${CJK}])`, "g"), "$1 ").replace(new RegExp(`(?<=[${CJK}])([A-Za-z])`, "g"), " $1");
  // 重複標點、重複的「的的」「了了」
  t = t.replace(/([，。！？；：、])\1+/g, "$1").replace(/[，、]([。！？])/g, "$1");
  t = t.replace(/(的|了|是|在|我們|這個|那個)\1+/g, "$1");
  // 句尾標點跟著原文
  const end = String(src).trim().slice(-1);
  if (!addEnd) return t;
  if (!/[。！？…」）"'”]$/.test(t)) t += end === "?" || end === "？" ? "？" : end === "!" || end === "！" ? "！" : "。";
  else if ((end === "?" || end === "？") && t.endsWith("。")) t = t.slice(0, -1) + "？";
  return t;
}

// 使用者的專有名詞：「錯誤寫法=正確寫法」或「A→B」一行一個；沒有等號的詞（人名等）保持原樣不處理
export function applyGlossary(zh, glossary = "") {
  let t = String(zh || "");
  for (const line of String(glossary).split(/\n|；|;/)) {
    const m = line.split(/=|＝|→|->/).map(x => x.trim());
    if (m.length === 2 && m[0] && m[1] && m[0] !== m[1]) t = t.split(m[0]).join(m[1]);
  }
  return t;
}

// 數字核對：原文的阿拉伯數字在譯文裡找不到，就提醒（例如 15 號、3.5%、2026）
const CN = { 零: 0, 〇: 0, 一: 1, 二: 2, 兩: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function cnNum(t) {   // 中文數字（到「萬」）→ 阿拉伯數字，例如 十五→15、二十三→23、三百→300
  let total = 0, sec = 0, d = 0;
  for (const ch of t) {
    if (ch in CN) d = CN[ch];
    else { const u = { 十: 10, 百: 100, 千: 1000, 萬: 10000 }[ch]; if (u === 10000) { total += (sec + d) * u; sec = 0; } else sec += (d || 1) * u; d = 0; }
  }
  return String(total + sec + d);
}
export function numberMismatch(src, zh) {
  const nums = s => (String(s).match(/\d+(?:[.,:]\d+)*/g) || []).map(x => x.replace(/,/g, ""));
  const zhN = String(zh).replace(/[零〇一二兩三四五六七八九十百千萬]+/g, m => /^[一二兩三四五六七八九十][十百千萬]?$|[十百千萬]/.test(m) || m.length === 1 ? cnNum(m) : m);
  const a = nums(src), b = new Set(nums(zhN));
  return a.filter(x => !b.has(x) && !b.has(x.replace(/^0+(?=\d)/, ""))).length > 0;
}

// 把被切斷的句子接起來再翻譯：同語言、前一段沒有句尾標點、間隔很短，就合成一句
export function buildUnits(segs) {
  const units = [];
  for (const s of segs) {
    const u = units[units.length - 1], prev = u?.[u.length - 1];
    const joinable = prev && prev.lang === s.lang && prev.lang !== "zh"
      && !/[.!?。！？…]["'”)]?$/.test(prev.text.trim())
      && (s.t - (prev.end ?? prev.t)) < 1.5
      && u.reduce((n, x) => n + x.text.length, 0) + s.text.length < 300;
    if (joinable) u.push(s); else units.push([s]);
  }
  return units;
}

// 一句的譯文分回原本的幾段：依原文長度比例，在逗號、句號等斷點切開
export function distribute(zh, segs) {
  if (segs.length === 1) return [zh];
  const clauses = zh.match(/[^，。！？；,]+[，。！？；,]?/g) || [zh];
  const lens = segs.map(s => Math.max(1, s.text.length)), total = lens.reduce((a, b) => a + b, 0);
  const bounds = []; let acc = 0; for (const l of lens) { acc += l; bounds.push(acc / total); }
  const out = segs.map(() => ""), zl = zh.length; let pos = 0;
  for (const c of clauses) {
    const mid = (pos + c.length / 2) / zl; pos += c.length;
    let j = bounds.findIndex(b => mid <= b + 1e-9); if (j < 0) j = segs.length - 1;
    out[j] += c;
  }
  return out;
}
