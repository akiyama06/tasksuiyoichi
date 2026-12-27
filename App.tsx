import React, { useState, useEffect, useCallback, useRef } from "react";


const SUPABASE_URL = "https://tmlhnmnxfvzjximrjchl.supabase.co";
const SUPABASE_KEY = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6InRtbGhubW54ZnZ6anhpbXJqY2hsIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODA0OTg5NzgsImV4cCI6MjA5NjA3NDk3OH0.7WPuWsFpQYOQMF4h54zkmtihvSMyrI_9qIUpghLILgA";
const CAT_KEY = "tasksuiyoichi-categories";
const ME_KEY = "tasksuiyoichi-me";

async function sbFetch(path, options = {}) {
  let res;
  try {
    res = await fetch(`${SUPABASE_URL}/rest/v1${path}`, {
      ...options,
      headers: {
        "apikey": SUPABASE_KEY,
        "Authorization": `Bearer ${SUPABASE_KEY}`,
        "Content-Type": "application/json",
        "Prefer": options.prefer || "return=representation",
        ...(options.headers || {})
      }
    });
  } catch {
    throw new Error("通信できませんでした。電波の状態を確認してください");
  }
  const text = await res.text();
  if (!res.ok) {
    // エラー本文はJSONなので、画面には読める部分だけを出す
    let body = null;
    try { body = JSON.parse(text); } catch {}
    const err = new Error(body?.message || text || `エラー ${res.status}`);
    err.status = res.status;
    err.code = body?.code;
    throw err;
  }
  return text ? JSON.parse(text) : null;
}

// 一覧の読み込み。Supabaseは1回で最大1,000件しか返さないため、最後まで分けて読む
// （1,000件を超えると、古い支出が黙って集計から抜けてしまう）
const PAGE_SIZE = 1000;
async function sbFetchAll(path) {
  const byId = new Map(); // 読み込み中に追加があって同じ行が2回来ても、二重に数えない
  for (let offset = 0; ; offset += PAGE_SIZE) {
    const rows = (await sbFetch(`${path}&limit=${PAGE_SIZE}&offset=${offset}`)) || [];
    rows.forEach(r => { if (!byId.has(r.id)) byId.set(r.id, r); });
    if (rows.length < PAGE_SIZE) return [...byId.values()];
  }
}

// 各テーブルの読み込み方（同時刻のデータでも順番がぶれないよう id も並び順に使う）
const TABLE_PATHS = {
  tasks: "/tasks?order=created_at.asc,id.asc",
  posts: "/posts?order=created_at.desc,id.desc",
  expenses: "/expenses?order=created_at.desc,id.desc",
  requests: "/requests?order=created_at.asc,id.asc",
  stocks: "/stocks?order=created_at.asc,id.asc",
};

const ASSIGNEES_ALL = ["はやて", "ひとみ", "ふたり"];
const ASSIGNEES = ["はやて", "ひとみ"];
const DEFAULT_CATS = ["家事", "買い物", "お出かけ"];
const FOR_OPTIONS = ["はやて", "ひとみ", "ふたり"];

// 「確定のEnter」と「送信のEnter」を区別する。日本語変換を確定するEnterでは送信しない
// （Safariは変換確定の直後に isComposing=false でEnterを送ってくるので keyCode 229 も見る）
function isSubmitEnter(e) {
  return e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229;
}

// ゴミ箱。この端末に保存して、再読み込みしても30日間は復元できるようにする
const TRASH_DAYS = 30;
function useSavedTrash(name) {
  const key = `tasksuiyoichi-trash-${name}`;
  const [items, setItems] = useState(() => {
    try {
      const limit = Date.now() - TRASH_DAYS * 86400000;
      const saved = JSON.parse(localStorage.getItem(key) || "[]");
      return Array.isArray(saved) ? saved.filter(x => new Date(x.deletedAt).getTime() > limit) : [];
    } catch { return []; }
  });
  useEffect(() => {
    try { localStorage.setItem(key, JSON.stringify(items)); }
    catch {
      // 写真つきの投稿で容量を超えたら、写真なしで保存する（開いている間は写真つきで復元できる）
      try { localStorage.setItem(key, JSON.stringify(items.map(x => x.image ? { ...x, image: null, imageLost: true } : x))); } catch {}
    }
  }, [key, items]);
  return [items, setItems];
}

// 読んだメモ・コメントの記録。この端末に人ごとに保存する（以前は開き直すたびに未読へ戻っていた）
function useSeen(me) {
  const key = `tasksuiyoichi-seen-${me}`;
  const read = () => { try { const v = JSON.parse(localStorage.getItem(key) || "[]"); return Array.isArray(v) ? v : []; } catch { return []; } };
  const [seen, setSeen] = useState(() => new Set(read()));
  useEffect(() => { setSeen(new Set(read())); }, [key]);
  const markSeen = useCallback(ids => {
    setSeen(prev => {
      if (ids.every(id => prev.has(id))) return prev;
      const next = [...new Set([...prev, ...ids])].slice(-3000);
      try { localStorage.setItem(key, JSON.stringify(next)); } catch {}
      return new Set(next);
    });
  }, [key]);
  return [seen, markSeen];
}
const memoKey = (task, m) => `memo_${task.id}_${m.at}`;
const commentKey = c => `comment_${c.id}`;

// 写真を長辺1280pxまで縮小する（スマホの写真は1枚で数MBあり、そのまま保存すると一覧の読み込みが重くなる）
const MAX_IMAGE_PX = 1280;
function readAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
async function shrinkImage(file) {
  const original = await readAsDataUrl(file);
  if (file.type === "image/gif") return original; // 動くGIFは縮小すると止まってしまうのでそのまま
  try {
    const img = new Image();
    await new Promise((resolve, reject) => { img.onload = resolve; img.onerror = reject; img.src = original; });
    const scale = Math.min(1, MAX_IMAGE_PX / Math.max(img.naturalWidth, img.naturalHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext("2d");
    ctx.fillStyle = "#fff"; // 透過画像の背景が黒くならないように
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
    const small = canvas.toDataURL("image/jpeg", 0.82);
    return small.length < original.length ? small : original;
  } catch { return original; } // この端末で開けない形式はそのまま使う
}

// 表示中のエラーでアプリ全体が真っ白にならないようにする
class ErrorBoundary extends React.Component {
  constructor(props) { super(props); this.state = { error: null }; }
  static getDerivedStateFromError(error) { return { error }; }
  componentDidCatch(error) { console.error("[表示エラー]", error); }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div style={{ textAlign: "center", padding: "48px 0", color: "#888", fontSize: 13, lineHeight: 1.8 }}>
        このタブを表示できませんでした。<br />ほかのタブはそのまま使えます。
        <div style={{ fontSize: 11, color: "#bbb", margin: "8px 0 14px", wordBreak: "break-word" }}>{String(this.state.error?.message || this.state.error)}</div>
        <button onClick={() => window.location.reload()} style={{ background: "#111", border: "none", borderRadius: 8, color: "#fff", fontSize: 13, padding: "8px 16px", cursor: "pointer", fontFamily: "inherit" }}>読み込み直す</button>
      </div>
    );
  }
}

function formatDate(iso) {
  const d = new Date(iso);
  return d.toLocaleDateString("ja-JP", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function formatDateShort(iso) {
  const d = new Date(iso);
  return d.toLocaleDateString("ja-JP", { month: "numeric", day: "numeric" });
}

// 金額表示: 端末の言語設定に左右されないよう ja-JP 固定。マイナスは「-¥1,234」の形にする
function fmt(n) {
  const v = Math.round(Number(n) || 0);
  return (v < 0 ? "-¥" : "¥") + Math.abs(v).toLocaleString("ja-JP");
}

// ---- 金額まわりの共通処理 ----
const MAX_AMOUNT = 99999999; // 1件あたりの上限（1億円未満）。桁の打ち間違い防止

// DBの amount を数値として扱う（文字列やnullが来ても計算が壊れないように）
function amountOf(e) {
  const n = Number(e?.amount);
  return Number.isFinite(n) ? n : 0;
}

// 入力文字列の正規化: 全角数字・全角記号を半角にし、カンマ・¥・円・空白を取り除く
function normalizeAmountText(raw) {
  return String(raw ?? "").normalize("NFKC").replace(/[,\s¥円]/g, "");
}

// 入力欄の表示用: 数字だけならカンマ区切りに整形。小数点などが混ざっていたら手を加えず残す
// （勝手に記号を消すと「980.5」が「9,805」になってしまうため）
function formatAmountInput(raw) {
  const s = normalizeAmountText(raw);
  if (!/^\d*$/.test(s)) return raw;
  if (!s) return "";
  return s.replace(/^0+(?=\d)/, "").replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

// 登録時の金額チェック。1円単位の正の整数だけを受け付ける
function parseAmount(raw) {
  const s = normalizeAmountText(raw);
  if (!s) return { error: "金額を入力してください" };
  if (!/^\d+$/.test(s)) return { error: "金額は1円単位の数字で入力してください（小数点・マイナス・記号は使えません）" };
  const v = parseInt(s, 10);
  if (v <= 0) return { error: "0円より大きい金額を入力してください" };
  if (v > MAX_AMOUNT) return { error: `金額が大きすぎます（${fmt(MAX_AMOUNT)}まで）` };
  return { value: v };
}

// 支出のうち person が負担する額（1円単位）。精算と家計簿で必ずこの関数を使う。
// 「ふたり」の支出は折半し、奇数円の端数1円はこれまで通り ひとみ 側に寄せる。
function shareOf(e, person) {
  const a = amountOf(e);
  if (e.for_who === "はやて" || e.for_who === "ひとみ") return e.for_who === person ? a : 0;
  const half = Math.floor(a / 2);
  return person === "はやて" ? half : a - half;
}

function monthKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

// 支出の対象月。record_month が無い古いデータは、作成日時を端末の時刻（日本時間）で月に直す
// （created_at はUTCなので先頭7文字をそのまま使うと、毎月1日の0〜9時の分が前月になる）
function expenseMonth(e) {
  if (e.record_month) return e.record_month;
  if (!e.created_at) return "";
  const d = new Date(e.created_at);
  return isNaN(d.getTime()) ? String(e.created_at).slice(0, 7) : monthKey(d);
}

function Linkify({ text }) {
  const parts = text.split(/(https?:\/\/[^\s]+)/g);
  return (
    <span>
      {parts.map((part, i) =>
        /^https?:\/\//.test(part)
          ? <a key={i} href={part} target="_blank" rel="noreferrer" style={{ color: "#4096ff", wordBreak: "break-all" }}>{part}</a>
          : part
      )}
    </span>
  );
}

function Confetti({ active }) {
  const [particles, setParticles] = useState([]);
  useEffect(() => {
    if (!active) return;
    setParticles(Array.from({ length: 40 }, (_, i) => ({
      id: i, x: 10 + Math.random() * 80,
      color: ["#f4a7b9","#a8d5ba","#c3b1e1","#f9d89c","#a8c8f0","#ff6b6b","#ffd93d"][i % 7],
      delay: Math.random() * 0.4, size: 6 + Math.random() * 8,
      round: Math.random() > 0.5
    })));
    const t = setTimeout(() => setParticles([]), 1800);
    return () => clearTimeout(t);
  }, [active]);
  if (!particles.length) return null;
  return (
    <div style={{ position: "fixed", inset: 0, pointerEvents: "none", zIndex: 999, overflow: "hidden" }}>
      {particles.map(p => (
        <div key={p.id} style={{
          position: "absolute", left: `${p.x}%`, top: "30%",
          width: p.size, height: p.size, background: p.color,
          borderRadius: p.round ? "50%" : "2px",
          animation: `fall 1.4s ease-out ${p.delay}s forwards`
        }} />
      ))}
      <style>{`@keyframes fall{0%{transform:translateY(0) rotate(0deg) scale(1);opacity:1}100%{transform:translateY(200px) rotate(720deg) scale(0.2);opacity:0}}`}</style>
    </div>
  );
}

function UserSelect({ onSelect }) {
  return (
    <div style={{ minHeight: "100vh", background: "#fff", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", fontFamily: "'Hiragino Sans','Noto Sans JP',sans-serif" }}>
      <div style={{ fontSize: 20, fontWeight: 700, color: "#111", marginBottom: 8 }}>タスク水洋一</div>
      <div style={{ fontSize: 13, color: "#aaa", marginBottom: 40 }}>どちらですか？</div>
      <div style={{ display: "flex", gap: 16 }}>
        {ASSIGNEES.map(name => (
          <button key={name} onClick={() => onSelect(name)} style={{
            width: 120, height: 120, borderRadius: 20, border: "2px solid #e0e0e0", background: "#fafafa",
            cursor: "pointer", fontFamily: "inherit", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 10
          }}>
            <div style={{ width: 50, height: 50, borderRadius: "50%", background: name === "はやて" ? "#a8c8f0" : "#f4a7b9", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 20, fontWeight: 700, color: "#555" }}>{name[0]}</div>
            <div style={{ fontSize: 14, fontWeight: 600, color: "#111" }}>{name}</div>
          </button>
        ))}
      </div>
    </div>
  );
}

function TaskItem({ task, onUpdate, onAddMemo, onDelete, categories, me, seen, markSeen }) {
  const [open, setOpen] = useState(false);
  const [memo, setMemo] = useState("");
  const [memoAuthor, setMemoAuthor] = useState(me);
  const unreadMemoKeys = (task.memos||[]).filter(m => m.author && m.author !== me).map(m => memoKey(task, m)).filter(k => !seen.has(k));
  const hasUnread = unreadMemoKeys.length > 0;
  const taskUnread = task.created_by && task.created_by !== me && !(task.read_by||[]).includes(me);

  const toggleDone = () => onUpdate(task.id, { done: !task.done });
  const toggleFlag = () => onUpdate(task.id, { flagged: !task.flagged });
  const addMemo = async () => {
    const text = memo.trim();
    if (!text) return;
    setMemo("");
    const ok = await onAddMemo(task.id, { text, at: new Date().toISOString(), author: memoAuthor });
    if (!ok) setMemo(text); // 保存できなかったら入力を戻す
  };
  const setAssignee = a => onUpdate(task.id, { assignee: task.assignee === a ? null : a });
  const setCategory = c => onUpdate(task.id, { category: task.category === c ? null : c });
  const progress = task.done ? 100 : Math.min(90, (task.memos||[]).length * 20);
  const assigneeColor = { "はやて": "#a8c8f0", "ひとみ": "#f4a7b9", "ふたり": "#a8d5ba" };

  // 開いている間に見えているメモは既読にする
  useEffect(() => { if (open && unreadMemoKeys.length > 0) markSeen(unreadMemoKeys); }, [open, unreadMemoKeys.join()]);

  const handleOpen = () => {
    const next = !open;
    setOpen(next);
    if (next && taskUnread) {
      onUpdate(task.id, { read_by: [...new Set([...(task.read_by||[]), me])] });
    }
  };

  return (
    <div style={{ borderBottom: `1px solid ${task.flagged ? "#ffd6d6" : "#f0f0f0"}`, background: task.flagged ? "#fffafa" : "transparent" }}>
      <div style={{ display: "flex", alignItems: "center", padding: "14px 0", gap: 10 }}>
        <button onClick={toggleFlag} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 15, padding: 0, flexShrink: 0, opacity: task.flagged ? 1 : 0.2 }}>🚩</button>
        <button onClick={toggleDone} style={{ width: 22, height: 22, borderRadius: "50%", border: `1.5px solid ${task.done ? "#aaa" : "#333"}`, background: task.done ? "#aaa" : "transparent", cursor: "pointer", flexShrink: 0, fontSize: 12, display: "flex", alignItems: "center", justifyContent: "center", color: "#fff" }}>{task.done && "✓"}</button>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
            <div style={{ fontSize: 14, color: task.done ? "#aaa" : "#111", textDecoration: task.done ? "line-through" : "none", ...(open ? { wordBreak: "break-word" } : { whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", maxWidth: 150 }) }}>{task.title}</div>
            {taskUnread && <span style={{ fontSize: 9, color: "#fff", background: "#e05", borderRadius: 10, padding: "1px 5px" }}>NEW</span>}
            {task.assignee && <span style={{ fontSize: 10, padding: "1px 7px", borderRadius: 10, background: (assigneeColor[task.assignee]||"#eee")+"66", color: "#555" }}>{task.assignee}</span>}
            {task.category && <span style={{ fontSize: 10, padding: "1px 7px", borderRadius: 10, background: "#f5f5f5", color: "#888" }}>{task.category}</span>}
          </div>
          <div style={{ marginTop: 5, height: 3, background: "#f0f0f0", borderRadius: 2 }}>
            <div style={{ height: "100%", borderRadius: 2, width: `${progress}%`, background: task.done ? "#aaa" : (task.flagged ? "#e05" : "#333"), transition: "width 0.4s" }} />
          </div>
        </div>
        <button onClick={handleOpen} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 12, color: (hasUnread||taskUnread) ? "#e05" : "#aaa", padding: "0 4px", whiteSpace: "nowrap", position: "relative" }}>
          {(task.memos||[]).length > 0 ? `メモ ${task.memos.length}` : "メモ"}
          {(hasUnread||taskUnread) && <span style={{ position: "absolute", top: -2, right: -2, width: 7, height: 7, borderRadius: "50%", background: "#e05" }} />}
          <span style={{ marginLeft: 4, display: "inline-block", transform: open ? "rotate(180deg)" : "none", transition: "transform 0.2s" }}>▾</span>
        </button>
        <button onClick={() => onDelete(task.id)} style={{ background: "none", border: "none", cursor: "pointer", color: "#ccc", fontSize: 16, padding: "0 2px" }}>×</button>
      </div>
      {open && (
        <div style={{ paddingBottom: 14, paddingLeft: 34 }}>
          <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
            {ASSIGNEES_ALL.map(a => (
              <button key={a} onClick={() => setAssignee(a)} style={{ fontSize: 11, padding: "3px 10px", borderRadius: 10, cursor: "pointer", border: `1px solid ${task.assignee === a ? "#333" : "#e0e0e0"}`, background: task.assignee === a ? "#111" : "transparent", color: task.assignee === a ? "#fff" : "#888", fontFamily: "inherit" }}>{a}</button>
            ))}
          </div>
          {categories.length > 0 && (
            <div style={{ display: "flex", gap: 6, marginBottom: 12, flexWrap: "wrap" }}>
              {categories.map(c => (
                <button key={c} onClick={() => setCategory(c)} style={{ fontSize: 11, padding: "3px 10px", borderRadius: 10, cursor: "pointer", border: `1px solid ${task.category === c ? "#333" : "#e0e0e0"}`, background: task.category === c ? "#111" : "transparent", color: task.category === c ? "#fff" : "#888", fontFamily: "inherit" }}>{c}</button>
              ))}
            </div>
          )}
          {(task.memos||[]).map((m, i) => (
            <div key={i} style={{ marginBottom: 10, background: m.author && m.author !== me ? "#fff8f5" : "transparent", borderRadius: 6, padding: "4px 6px" }}>
              <div style={{ fontSize: 13, color: "#333", lineHeight: 1.6 }}>{m.text}</div>
              <div style={{ fontSize: 11, color: "#bbb" }}>
                {m.author && <span style={{ fontWeight: 600, marginRight: 4, color: m.author !== me ? "#e05" : "#888" }}>{m.author}</span>}
                {formatDate(m.at)}
              </div>
            </div>
          ))}
          {(task.memos||[]).length === 0 && <div style={{ fontSize: 13, color: "#ccc", marginBottom: 8 }}>まだメモがありません</div>}
          <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
            {ASSIGNEES.map(a => (
              <button key={a} onClick={() => setMemoAuthor(a)} style={{ fontSize: 11, padding: "3px 10px", borderRadius: 10, cursor: "pointer", border: `1px solid ${memoAuthor === a ? "#333" : "#e0e0e0"}`, background: memoAuthor === a ? "#111" : "transparent", color: memoAuthor === a ? "#fff" : "#888", fontFamily: "inherit" }}>{a}</button>
            ))}
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <input value={memo} onChange={e => setMemo(e.target.value)} onKeyDown={e => isSubmitEnter(e) && addMemo()} placeholder="進捗メモを追加..." style={{ flex: 1, border: "none", borderBottom: "1px solid #e0e0e0", padding: "6px 0", fontSize: 13, outline: "none", background: "transparent", color: "#333" }} />
            <button onClick={addMemo} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 13, color: "#333", fontWeight: 600 }}>追加</button>
          </div>
        </div>
      )}
    </div>
  );
}

function TasksTab({ me, tasks, setTasks, setTrash, categories, setCategories, seen, markSeen, fetchAll }) {
  const [input, setInput] = useState("");
  const [filter, setFilter] = useState("all");
  const [catFilter, setCatFilter] = useState(null);
  const [showFlagged, setShowFlagged] = useState(false);
  const [showCatEditor, setShowCatEditor] = useState(false);
  const [newCat, setNewCat] = useState("");

  const addTask = async () => {
    const title = input.trim();
    if (!title) return;
    setInput("");
    try {
      await sbFetch("/tasks", { method: "POST", body: JSON.stringify({ title, done: false, flagged: false, memos: [], assignee: null, category: null, created_by: me, read_by: [me] }) });
      fetchAll();
    } catch(e) { setInput(title); alert("タスク追加エラー（追加されていません）: " + e.message); }
  };
  // 変えた項目だけを保存する（タスク全体を送ると、同時に相手が変えた項目まで古い内容で上書きしてしまう）
  const updateTask = async (id, fields) => {
    setTasks(t => t.map(x => x.id === id ? { ...x, ...fields } : x));
    try {
      await sbFetch(`/tasks?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(fields), prefer: "return=minimal" });
    } catch(e) { alert("変更を保存できませんでした: " + e.message); fetchAll(); }
  };
  // メモは直前に最新の一覧を読んでから足す（相手が同時に書いたメモを消さないため）
  const addMemo = async (id, memo) => {
    try {
      const [latest] = (await sbFetch(`/tasks?id=eq.${id}&select=memos`)) || [];
      if (!latest) { alert("このタスクは削除されています"); fetchAll(); return false; }
      const memos = [...(latest.memos||[]), memo];
      await sbFetch(`/tasks?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ memos }), prefer: "return=minimal" });
      setTasks(t => t.map(x => x.id === id ? { ...x, memos } : x));
      return true;
    } catch(e) { alert("メモを保存できませんでした: " + e.message); return false; }
  };
  const deleteTask = async id => {
    const task = tasks.find(t => t.id === id);
    if (!task) return;
    setTrash(tr => [{ ...task, deletedAt: new Date().toISOString() }, ...tr]);
    setTasks(t => t.filter(x => x.id !== id));
    try { await sbFetch(`/tasks?id=eq.${id}`, { method: "DELETE", prefer: "return=minimal" }); }
    catch(e) {
      setTrash(tr => tr.filter(x => x.id !== id));
      alert("削除エラー（削除されていません）: " + e.message);
      fetchAll();
    }
  };
  // 相手の端末で追加したカテゴリも、タスクに付いていれば選べるようにする
  const allCategories = [...categories];
  tasks.forEach(t => { if (t.category && !allCategories.includes(t.category)) allCategories.push(t.category); });
  const addCategory = () => {
    if (!newCat.trim() || allCategories.includes(newCat.trim())) return;
    setCategories(c => [...c, newCat.trim()]); setNewCat("");
  };
  const deleteCategory = async c => {
    const used = tasks.filter(t => t.category === c);
    if (used.length > 0 && !window.confirm(`「${c}」が付いているタスクが${used.length}件あります。\nカテゴリを削除すると、これらは「カテゴリなし」になります（タスクは消えません）。削除しますか？`)) return;
    if (used.length > 0) {
      try {
        await sbFetch(`/tasks?category=eq.${encodeURIComponent(c)}`, { method: "PATCH", body: JSON.stringify({ category: null }), prefer: "return=minimal" });
        setTasks(t => t.map(task => task.category === c ? { ...task, category: null } : task));
      } catch(e) { alert("カテゴリを削除できませんでした: " + e.message); return; }
    }
    setCategories(cats => cats.filter(x => x !== c));
    if (catFilter === c) setCatFilter(null); // 消したカテゴリで絞り込んだままにしない
  };

  let filtered = tasks.filter(t => filter === "all" ? true : filter === "done" ? t.done : !t.done);
  if (catFilter) filtered = filtered.filter(t => t.category === catFilter);
  if (showFlagged) filtered = filtered.filter(t => t.flagged);
  const doneCount = tasks.filter(t => t.done).length;
  const flaggedCount = tasks.filter(t => t.flagged && !t.done).length;

  return (
    <div>
      <div style={{ fontSize: 13, color: "#aaa", marginBottom: 16 }}>
        {tasks.length === 0 ? "タスクを追加してください" : `${doneCount} / ${tasks.length} 完了`}
        {flaggedCount > 0 && <span style={{ marginLeft: 8, color: "#e05" }}>🚩 {flaggedCount}件</span>}
      </div>
      <div style={{ display: "flex", gap: 10, marginBottom: 20, borderBottom: "2px solid #111", paddingBottom: 10 }}>
        <input value={input} onChange={e => setInput(e.target.value)} onKeyDown={e => isSubmitEnter(e) && addTask()} placeholder="新しいタスク..." style={{ flex: 1, border: "none", outline: "none", fontSize: 14, background: "transparent", color: "#111" }} />
        <button onClick={addTask} style={{ background: "#111", border: "none", borderRadius: 6, color: "#fff", fontSize: 20, width: 32, height: 32, cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>+</button>
      </div>
      <div style={{ display: "flex", gap: 16, marginBottom: 12, alignItems: "center" }}>
        {[["all","すべて"],["todo","未完了"],["done","完了"]].map(([v, l]) => (
          <button key={v} onClick={() => setFilter(v)} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 13, padding: "4px 0", color: filter === v ? "#111" : "#bbb", borderBottom: filter === v ? "1.5px solid #111" : "1.5px solid transparent", fontFamily: "inherit" }}>{l}</button>
        ))}
        <button onClick={() => setShowFlagged(f => !f)} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 13, padding: "4px 0", marginLeft: "auto", color: showFlagged ? "#e05" : "#ccc", fontFamily: "inherit" }}>🚩 重要</button>
      </div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 16, alignItems: "center" }}>
        <button onClick={() => setCatFilter(null)} style={{ fontSize: 11, padding: "3px 10px", borderRadius: 10, cursor: "pointer", border: `1px solid ${catFilter === null ? "#333" : "#e0e0e0"}`, background: catFilter === null ? "#111" : "transparent", color: catFilter === null ? "#fff" : "#888", fontFamily: "inherit" }}>すべて</button>
        {allCategories.map(c => (
          <button key={c} onClick={() => setCatFilter(catFilter === c ? null : c)} style={{ fontSize: 11, padding: "3px 10px", borderRadius: 10, cursor: "pointer", border: `1px solid ${catFilter === c ? "#333" : "#e0e0e0"}`, background: catFilter === c ? "#111" : "transparent", color: catFilter === c ? "#fff" : "#888", fontFamily: "inherit" }}>{c}</button>
        ))}
        <button onClick={() => setShowCatEditor(o => !o)} style={{ fontSize: 11, padding: "3px 10px", borderRadius: 10, cursor: "pointer", border: "1px dashed #ccc", background: "transparent", color: "#aaa", fontFamily: "inherit" }}>＋編集</button>
      </div>
      {showCatEditor && (
        <div style={{ background: "#fafafa", borderRadius: 12, padding: "14px 16px", marginBottom: 16, border: "1px solid #f0f0f0" }}>
          <div style={{ fontSize: 12, color: "#888", marginBottom: 10 }}>カテゴリ管理</div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 10 }}>
            {allCategories.map(c => (
              <div key={c} style={{ display: "flex", alignItems: "center", gap: 4, background: "#fff", border: "1px solid #e0e0e0", borderRadius: 10, padding: "2px 8px 2px 10px", fontSize: 12 }}>
                {c}
                <button onClick={() => deleteCategory(c)} style={{ background: "none", border: "none", cursor: "pointer", color: "#ccc", fontSize: 14, padding: 0, lineHeight: 1 }}>×</button>
              </div>
            ))}
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <input value={newCat} onChange={e => setNewCat(e.target.value)} onKeyDown={e => isSubmitEnter(e) && addCategory()} placeholder="新しいカテゴリ..." style={{ flex: 1, border: "none", borderBottom: "1px solid #e0e0e0", padding: "5px 0", fontSize: 13, outline: "none", background: "transparent" }} />
            <button onClick={addCategory} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 13, color: "#333", fontWeight: 600 }}>追加</button>
          </div>
        </div>
      )}
      {filtered.length === 0 && <div style={{ textAlign: "center", padding: "48px 0", color: "#ccc", fontSize: 13 }}>{showFlagged ? "重要なタスクはありません" : filter === "done" ? "完了したタスクはありません" : "タスクがありません"}</div>}
      {filtered.map(task => (
        <TaskItem key={task.id} task={task} onUpdate={updateTask} onAddMemo={addMemo} onDelete={deleteTask} categories={allCategories} me={me} seen={seen} markSeen={markSeen} />
      ))}
    </div>
  );
}

function PostsTab({ me, posts, setPosts, setPostsTrash, seen, markSeen, fetchAll }) {
  const [input, setInput] = useState("");
  const [author, setAuthor] = useState(me);
  const [commentInputs, setCommentInputs] = useState({});
  const [commentAuthors, setCommentAuthors] = useState({});
  const [openComments, setOpenComments] = useState({});
  const isUnread = p => p.author !== me && !(p.read_by||[]).includes(me);
  const unreadIds = posts.filter(p => !(p.read_by||[]).includes(me)).map(p => p.id).join();
  useEffect(() => {
    if (!unreadIds) return;
    // タブを開いた瞬間に既読にするとNEWバッジが一瞬で消えて見えないため、少し待ってから既読にする（v2の挙動）
    // 開いている間に届いた投稿も、同じように既読にする
    const timer = setTimeout(async () => {
      const unread = posts.filter(p => !(p.read_by||[]).includes(me));
      try {
        await Promise.all(unread.map(p => sbFetch(`/posts?id=eq.${p.id}`, { method: "PATCH", body: JSON.stringify({ read_by: [...(p.read_by||[]), me] }), prefer: "return=minimal" })));
        setPosts(ps => ps.map(p => (p.read_by||[]).includes(me) ? p : { ...p, read_by: [...(p.read_by||[]), me] }));
      } catch {} // 既読の保存だけの失敗は知らせない（次に開いたときにやり直す）
    }, 1500);
    return () => clearTimeout(timer);
  }, [unreadIds, me]);

  const [image, setImage] = useState(null);

  const handleImage = async e => {
    const file = e.target.files[0];
    e.target.value = ""; // 取り消したあとに同じ写真を選び直せるように
    if (!file) return;
    try { setImage(await shrinkImage(file)); } catch { alert("写真を読み込めませんでした"); }
  };

  const addPost = async () => {
    if (!input.trim() && !image) return;
    const cnt = input.trim();
    setInput(""); setImage(null);
    try {
      await sbFetch("/posts", { method: "POST", body: JSON.stringify({ author, content: cnt, image: image||null, likes: {}, comments: [], created_by: author, read_by: [author] }) });
      fetchAll();
    } catch(e) { setInput(cnt); setImage(image); alert("投稿エラー（投稿されていません）: " + e.message); }
  };

  const deletePost = async id => {
    const post = posts.find(x => x.id === id);
    if (!post) return;
    setPostsTrash(t => [{ ...post, deletedAt: new Date().toISOString() }, ...t]);
    setPosts(prev => prev.filter(x => x.id !== id));
    try { await sbFetch(`/posts?id=eq.${id}`, { method: "DELETE", prefer: "return=minimal" }); }
    catch(e) {
      setPostsTrash(t => t.filter(x => x.id !== id));
      alert("削除エラー（削除されていません）: " + e.message);
      fetchAll();
    }
  };

  // いいね・コメントは直前に最新の内容を読んでから足す（相手が同時に付けた分を消さないため）
  const patchLatest = async (postId, column, change) => {
    const [latest] = (await sbFetch(`/posts?id=eq.${postId}&select=${column}`)) || [];
    if (!latest) { fetchAll(); throw new Error("この投稿は削除されています"); }
    const value = change(latest[column]);
    await sbFetch(`/posts?id=eq.${postId}`, { method: "PATCH", body: JSON.stringify({ [column]: value }), prefer: "return=minimal" });
    setPosts(ps => ps.map(p => p.id !== postId ? p : { ...p, [column]: value }));
  };

  const toggleLike = async (postId, who) => {
    const post = posts.find(p => p.id === postId);
    if (!post) return;
    const on = !post.likes?.[who];
    setPosts(ps => ps.map(p => p.id !== postId ? p : { ...p, likes: { ...p.likes, [who]: on } }));
    try { await patchLatest(postId, "likes", likes => ({ ...likes, [who]: on })); }
    catch(e) { alert("いいねを保存できませんでした: " + e.message); fetchAll(); }
  };

  const addComment = async (postId) => {
    const text = (commentInputs[postId] || "").trim();
    const ca = commentAuthors[postId] || me;
    if (!text) return;
    const newComment = { id: Date.now(), author: ca, text, at: new Date().toISOString(), read_by: [ca] };
    setCommentInputs(c => ({ ...c, [postId]: "" }));
    try { await patchLatest(postId, "comments", comments => [...(comments||[]), newComment]); markSeen([commentKey(newComment)]); }
    catch(e) {
      setCommentInputs(c => ({ ...c, [postId]: text }));
      alert("コメントを保存できませんでした: " + e.message);
    }
  };

  const isUnreadComment = c => c.author !== me && !seen.has(commentKey(c));
  const hasUnreadComment = p => (p.comments||[]).some(isUnreadComment);
  // コメント欄を閉じたとき（または別のタブへ移ったとき）に既読にする。開いている間は色で新着が分かる
  const commentsOf = postId => (posts.find(p => p.id === postId)?.comments || []).map(commentKey);
  const handleOpenComments = postId => {
    if (openComments[postId]) markSeen(commentsOf(postId));
    setOpenComments(o => ({ ...o, [postId]: !o[postId] }));
  };
  const markOpenRef = useRef(() => {});
  markOpenRef.current = () => markSeen(Object.keys(openComments).filter(id => openComments[id]).flatMap(id => (posts.find(p => String(p.id) === id)?.comments || []).map(commentKey)));
  useEffect(() => () => markOpenRef.current(), []);
  const likeCount = likes => Object.values(likes||{}).filter(Boolean).length;

  return (
    <div>
      <div style={{ background: "#fafafa", borderRadius: 14, padding: "14px 16px", marginBottom: 20, border: "1px solid #f0f0f0" }}>
        <div style={{ display: "flex", gap: 6, marginBottom: 10 }}>
          {ASSIGNEES.map(a => (
            <button key={a} onClick={() => setAuthor(a)} style={{ fontSize: 12, padding: "4px 12px", borderRadius: 10, cursor: "pointer", border: `1px solid ${author === a ? "#333" : "#e0e0e0"}`, background: author === a ? "#111" : "transparent", color: author === a ? "#fff" : "#888", fontFamily: "inherit" }}>{a}</button>
          ))}
        </div>
        <textarea value={input} onChange={e => setInput(e.target.value)} placeholder="なにかつぶやく..." rows={3}
          style={{ width: "100%", border: "none", outline: "none", resize: "none", fontSize: 14, background: "transparent", color: "#111", fontFamily: "inherit", lineHeight: 1.6 }}
        />
        {image && (
          <div style={{ position: "relative", display: "inline-block", marginTop: 8 }}>
            <img src={image} alt="" style={{ maxWidth: "100%", maxHeight: 200, borderRadius: 10, display: "block" }} />
            <button onClick={() => setImage(null)} style={{ position: "absolute", top: 4, right: 4, background: "rgba(0,0,0,0.5)", border: "none", borderRadius: "50%", color: "#fff", width: 24, height: 24, cursor: "pointer", fontSize: 14, display: "flex", alignItems: "center", justifyContent: "center" }}>×</button>
          </div>
        )}
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: 8 }}>
          <label style={{ cursor: "pointer", color: "#bbb", fontSize: 12, display: "flex", alignItems: "center", gap: 4, border: "1px solid #e0e0e0", borderRadius: 8, padding: "4px 10px" }}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><path d="M21 15l-5-5L5 21"/></svg>
            写真
            <input type="file" accept="image/*" onChange={handleImage} style={{ display: "none" }} />
          </label>
          <button onClick={addPost} style={{ background: "#111", border: "none", borderRadius: 8, color: "#fff", fontSize: 13, padding: "6px 16px", cursor: "pointer", fontFamily: "inherit", fontWeight: 600 }}>投稿</button>
        </div>
      </div>
      {posts.length === 0 && <div style={{ textAlign: "center", padding: "48px 0", color: "#ccc", fontSize: 13 }}>まだ投稿がありません</div>}
      {posts.map(p => (
        <div key={p.id} style={{ borderBottom: "1px solid #f0f0f0", padding: "16px 0", background: isUnread(p) ? "#fff8f5" : "transparent", borderLeft: isUnread(p) ? "3px solid #e05" : "3px solid transparent", paddingLeft: isUnread(p) ? 10 : 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
            <div style={{ width: 30, height: 30, borderRadius: "50%", background: p.author === "はやて" ? "#a8c8f0" : "#f4a7b9", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, fontWeight: 600, color: "#555", flexShrink: 0 }}>{(p.author||"?")[0]}</div>
            <span style={{ fontSize: 13, fontWeight: 600, color: "#111" }}>{p.author}</span>
            <span style={{ fontSize: 11, color: "#bbb" }}>{formatDate(p.created_at)}</span>
            {isUnread(p) && <span style={{ fontSize: 10, color: "#fff", background: "#e05", borderRadius: 10, padding: "1px 6px" }}>NEW</span>}
            <button onClick={() => deletePost(p.id)} style={{ marginLeft: "auto", background: "none", border: "none", cursor: "pointer", color: "#ddd", fontSize: 14, padding: "0 2px" }}>×</button>
          </div>
          <div style={{ fontSize: 14, color: "#333", lineHeight: 1.7, paddingLeft: 38, marginBottom: 10 }}>
            {(p.content||"").split("\n").map((line, i, lines) => (
              <span key={i}><Linkify text={line} />{i < lines.length - 1 && <br />}</span>
            ))}
            {p.image && <img src={p.image} alt="" style={{ marginTop: 8, maxWidth: "100%", borderRadius: 10, display: "block" }} />}
          </div>
          <div style={{ display: "flex", gap: 16, paddingLeft: 38, marginBottom: 8, alignItems: "center" }}>
            {ASSIGNEES.map(who => (
              <button key={who} onClick={() => toggleLike(p.id, who)} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 12, color: p.likes?.[who] ? "#e05" : "#bbb", fontFamily: "inherit", display: "flex", alignItems: "center", gap: 4 }}>
                {p.likes?.[who] ? "♥" : "♡"} {who}
              </button>
            ))}
            {likeCount(p.likes) > 0 && <span style={{ fontSize: 12, color: "#e05" }}>{likeCount(p.likes)}件のいいね</span>}
            <button onClick={() => handleOpenComments(p.id)} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 12, color: hasUnreadComment(p) && !openComments[p.id] ? "#e05" : "#bbb", fontFamily: "inherit", marginLeft: "auto" }}>
              💬 {(p.comments||[]).length > 0 ? `${p.comments.length}件` : "コメント"}
              {hasUnreadComment(p) && !openComments[p.id] && <span style={{ marginLeft: 4, fontSize: 10, color: "#fff", background: "#e05", borderRadius: 10, padding: "1px 5px" }}>NEW</span>}
            </button>
          </div>
          {openComments[p.id] && (
            <div style={{ paddingLeft: 38 }}>
              {(p.comments||[]).map(c => (
                <div key={c.id} style={{ marginBottom: 8, background: isUnreadComment(c) ? "#fff0ee" : "transparent", borderRadius: 6, padding: "3px 6px" }}>
                  <span style={{ fontSize: 12, fontWeight: 600, color: c.author !== me ? "#e05" : "#555", marginRight: 6 }}>{c.author}</span>
                  <span style={{ fontSize: 13, color: "#333" }}>{c.text}</span>
                  <div style={{ fontSize: 10, color: "#bbb", marginTop: 2 }}>{formatDate(c.at)}</div>
                </div>
              ))}
              <div style={{ display: "flex", gap: 6, marginBottom: 6 }}>
                {ASSIGNEES.map(a => (
                  <button key={a} onClick={() => setCommentAuthors(ca => ({ ...ca, [p.id]: a }))} style={{ fontSize: 11, padding: "2px 8px", borderRadius: 10, cursor: "pointer", border: `1px solid ${(commentAuthors[p.id]||me) === a ? "#333" : "#e0e0e0"}`, background: (commentAuthors[p.id]||me) === a ? "#111" : "transparent", color: (commentAuthors[p.id]||me) === a ? "#fff" : "#888", fontFamily: "inherit" }}>{a}</button>
                ))}
              </div>
              <div style={{ display: "flex", gap: 8 }}>
                <input value={commentInputs[p.id] || ""} onChange={e => setCommentInputs(c => ({ ...c, [p.id]: e.target.value }))} onKeyDown={e => isSubmitEnter(e) && addComment(p.id)} placeholder="コメントを追加..." style={{ flex: 1, border: "none", borderBottom: "1px solid #e0e0e0", padding: "5px 0", fontSize: 13, outline: "none", background: "transparent" }} />
                <button onClick={() => addComment(p.id)} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 13, color: "#333", fontWeight: 600 }}>送信</button>
              </div>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}



const DEFAULT_EXPENSE_TAGS = ["食費", "日用品", "外食", "交通費", "娯楽", "医療", "衣服", "インフラ", "その他"];
const EXP_TAG_KEY = "tasksuiyoichi-expense-tags";
const TAG_PALETTE = ["#a8c8f0","#a8d5ba","#f4a7b9","#f9d89c","#c3b1e1","#ffb3b3","#f0c8a0","#b0e0e6","#d8bfd8","#c8e6c9","#ffe0b2","#e1bee7"];
function tagColorFor(tag, index) { return TAG_PALETTE[index % TAG_PALETTE.length]; }
function buildTagColors(tags) {
  const map = {};
  tags.forEach((t, i) => { map[t] = tagColorFor(t, i); });
  return map;
}

// 精算対象（最新の精算バーより新しい支出）を取り出す。expenses は created_at の新しい順
function unsettledItems(expenses) {
  const lastBarIdx = expenses.findIndex(e => e.type === "settlement");
  return (lastBarIdx === -1 ? expenses : expenses.slice(0, lastBarIdx)).filter(e => e.type !== "settlement");
}

function calcSettlement(expenses) {
  let hB=0,tB=0,hP=0,tP=0;
  expenses.forEach(e => {
    const a = amountOf(e);
    hB += shareOf(e, "はやて");
    tB += shareOf(e, "ひとみ");
    if (e.paid_by==="はやて") hP+=a; else tP+=a;
  });
  const hBal=hP-hB, tBal=tP-tB;
  let settler=null,receiver=null,settleAmt=0;
  if (hBal>0){settler="ひとみ";receiver="はやて";settleAmt=hBal;}
  else if(tBal>0){settler="はやて";receiver="ひとみ";settleAmt=tBal;}
  return {hP,tP,hB,tB,hBal,tBal,settler,receiver,settleAmt};
}

// 今月から6か月分。必ず「1日」で計算する（31日に setMonth すると前月が飛んで同じ月が重複するため）
function getMonths() {
  const now = new Date();
  return Array.from({ length: 6 }, (_, i) => monthKey(new Date(now.getFullYear(), now.getMonth() - i, 1)));
}

// 月のボタンの表示。今年以外は年も付ける（例: 26年12月）
function monthLabel(m) {
  return Number(m.slice(0, 4)) === new Date().getFullYear() ? `${m.slice(5)}月` : `${m.slice(2, 4)}年${m.slice(5)}月`;
}

// 家計簿で選べる月。直近6か月に加えて、支出が残っている古い月も出す
function getViewMonths(expenses) {
  const set = new Set(getMonths());
  expenses.forEach(e => { const m = e.type !== "settlement" && expenseMonth(e); if (m) set.add(m); });
  return [...set].sort().reverse();
}

function PieChart({ data, total, tagColors }) {
  if (total === 0 || data.length === 0) return (
    <div style={{ textAlign: "center", padding: "30px 0", color: "#ccc", fontSize: 13 }}>データがありません</div>
  );
  let cumulative = 0;
  const size = 160, cx = 80, cy = 80, r = 60;
  const slices = data.map(d => {
    const pct = d.amount / total;
    const startAngle = cumulative * 2 * Math.PI - Math.PI / 2;
    cumulative += pct;
    const endAngle = cumulative * 2 * Math.PI - Math.PI / 2;
    const x1 = cx + r * Math.cos(startAngle), y1 = cy + r * Math.sin(startAngle);
    const x2 = cx + r * Math.cos(endAngle), y2 = cy + r * Math.sin(endAngle);
    return { ...d, path: `M ${cx} ${cy} L ${x1} ${y1} A ${r} ${r} 0 ${pct > 0.5 ? 1 : 0} 1 ${x2} ${y2} Z`, pct };
  });
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 16 }}>
      <svg width={size} height={size} style={{ flexShrink: 0 }}>
        {/* 1カテゴリで100%のときは始点と終点が同じ点になり弧が描けないため、円で描く */}
        {slices.map((s, i) => s.pct >= 0.9999
          ? <circle key={i} cx={cx} cy={cy} r={r} fill={tagColors[s.tag]||"#ddd"} />
          : <path key={i} d={s.path} fill={tagColors[s.tag]||"#ddd"} stroke="#fff" strokeWidth={1.5} />)}
        <circle cx={cx} cy={cy} r={r * 0.52} fill="#fff" />
        <text x={cx} y={cy - 6} textAnchor="middle" fontSize={9} fill="#aaa">合計</text>
        <text x={cx} y={cy + 10} textAnchor="middle" fontSize={12} fontWeight="bold" fill="#111">{fmt(total)}</text>
      </svg>
      <div style={{ flex: 1, minWidth: 0 }}>
        {slices.map((s, i) => (
          <div key={i} style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 7 }}>
            <div style={{ width: 9, height: 9, borderRadius: "50%", background: tagColors[s.tag]||"#ddd", flexShrink: 0 }} />
            <div style={{ flex: 1, fontSize: 12, color: "#333" }}>{s.tag}</div>
            <div style={{ fontSize: 11, color: "#aaa" }}>{Math.round(s.pct * 100)}%</div>
            <div style={{ fontSize: 12, fontWeight: 600, color: "#111" }}>{fmt(s.amount)}</div>
          </div>
        ))}
      </div>
    </div>
  );
}

function TagSelector({ value, onChange, tags, tagColors, onAddTag }) {
  const [adding, setAdding] = useState(false);
  const [newTag, setNewTag] = useState("");

  const submit = () => {
    const t = newTag.trim();
    if (!t) return;
    onAddTag(t);
    onChange(t);
    setNewTag("");
    setAdding(false);
  };

  return (
    <div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        {tags.map(tag => (
          <button key={tag} onClick={() => onChange(tag)} style={{
            fontSize: 11, padding: "3px 10px", borderRadius: 10, cursor: "pointer",
            border: `1px solid ${value === tag ? "#555" : "#e0e0e0"}`,
            background: value === tag ? (tagColors[tag]||"#eee") : "transparent",
            color: value === tag ? "#333" : "#888", fontFamily: "inherit",
            fontWeight: value === tag ? 600 : 400
          }}>{tag}</button>
        ))}
        {onAddTag && (
          <button onClick={() => setAdding(a => !a)} style={{
            fontSize: 11, padding: "3px 10px", borderRadius: 10, cursor: "pointer",
            border: "1px dashed #ccc", background: "transparent", color: "#aaa", fontFamily: "inherit"
          }}>＋タグ追加</button>
        )}
      </div>
      {adding && (
        <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
          <input value={newTag} onChange={e => setNewTag(e.target.value)} onKeyDown={e => isSubmitEnter(e) && submit()}
            placeholder="新しいタグ名"
            style={{ flex: 1, border: "none", borderBottom: "1px solid #e0e0e0", padding: "5px 0", fontSize: 12, outline: "none", background: "transparent" }}
          />
          <button onClick={submit} style={{ background: "none", border: "none", cursor: "pointer", fontSize: 12, color: "#333", fontWeight: 600 }}>追加</button>
        </div>
      )}
    </div>
  );
}

function MoneyItem({ item, onDelete, onTagChange, onMonthChange, months, onForWhoChange, onPaidByChange, tags, tagColors }) {
  const [showTags, setShowTags] = useState(false);
  const [showMonth, setShowMonth] = useState(false);
  const [showForWho, setShowForWho] = useState(false);
  const [showPaidBy, setShowPaidBy] = useState(false);
  const paidBg = {"はやて":"#e3f2fd","ひとみ":"#fce4ec"};
  const paidTxt = {"はやて":"#1565c0","ひとみ":"#880e4f"};
  const forBg = {"はやて":"#e3f2fd","ひとみ":"#fce4ec","ふたり":"#e8f5e9"};
  const forTxt = {"はやて":"#1565c0","ひとみ":"#880e4f","ふたり":"#1b5e20"};

  if (item.type === "settlement") {
    return (
      <div style={{ margin: "8px 0", display: "flex", alignItems: "center", gap: 10 }}>
        <div style={{ flex: 1, height: 1, background: "linear-gradient(90deg,#a8d5ba,#a8c8f0)" }} />
        <div style={{ background: "linear-gradient(135deg,#e8f5e9,#e3f2fd)", border: "1px solid #c8e6c9", borderRadius: 20, padding: "5px 14px", fontSize: 11, color: "#555", whiteSpace: "nowrap", flexShrink: 0 }}>
          {(item.settle_amount||0) === 0 ? `✓ 精算済み · ${formatDateShort(item.created_at)}` : `✓ ${item.settler}→${item.receiver} ${fmt(item.settle_amount||0)} · ${formatDateShort(item.created_at)}`}
        </div>
        <div style={{ flex: 1, height: 1, background: "linear-gradient(90deg,#a8c8f0,#a8d5ba)" }} />
      </div>
    );
  }

  return (
    <div style={{ borderBottom: "1px solid #f0f0f0" }}>
      <div style={{ padding: "12px 0", display: "flex", alignItems: "center", gap: 10 }}>
        <div onClick={() => { setShowPaidBy(!showPaidBy); setShowForWho(false); setShowTags(false); setShowMonth(false); }} style={{ width: 32, height: 32, borderRadius: "50%", background: paidBg[item.paid_by]||"#eee", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11, fontWeight: 700, color: paidTxt[item.paid_by]||"#555", flexShrink: 0, cursor: "pointer" }}>{(item.paid_by||"?")[0]}</div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 14, color: "#111", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{item.title}</div>
          <div style={{ display: "flex", alignItems: "center", gap: 5, marginTop: 3, flexWrap: "wrap" }}>
            <span onClick={() => { setShowForWho(!showForWho); setShowPaidBy(false); setShowTags(false); setShowMonth(false); }} style={{ fontSize: 10, color: forTxt[item.for_who], background: forBg[item.for_who], borderRadius: 8, padding: "1px 6px", cursor: "pointer" }}>{item.for_who} ✎</span>
            <span onClick={() => { setShowTags(!showTags); setShowForWho(false); setShowPaidBy(false); setShowMonth(false); }} style={{ fontSize: 10, color: "#555", background: (tagColors[item.tag]||"#eee"), borderRadius: 8, padding: "1px 6px", cursor: "pointer", opacity: 0.8 }}>{item.tag||"未分類"} ✎</span>
            {onMonthChange && (
              <span onClick={() => { setShowMonth(!showMonth); setShowTags(false); setShowForWho(false); setShowPaidBy(false); }} style={{ fontSize: 10, color: "#888", background: "#f0f0f0", borderRadius: 8, padding: "1px 6px", cursor: "pointer" }}>
                {expenseMonth(item).slice(5)}月 ✎
              </span>
            )}
            <span style={{ fontSize: 10, color: "#bbb" }}>{formatDateShort(item.created_at)}</span>
          </div>
          {showTags && (
            <div style={{ marginTop: 8 }}>
              <TagSelector value={item.tag} onChange={tag => { onTagChange(item.id, tag); setShowTags(false); }} tags={tags} tagColors={tagColors} />
            </div>
          )}
          {showMonth && months && (
            <div style={{ marginTop: 8, display: "flex", gap: 6, flexWrap: "wrap" }}>
              {[...new Set([...months, expenseMonth(item)])].filter(Boolean).map(m => (
                <button key={m} onClick={() => { onMonthChange(item.id, m); setShowMonth(false); }} style={{
                  fontSize: 11, padding: "3px 10px", borderRadius: 10, cursor: "pointer",
                  border: `1px solid ${expenseMonth(item)===m?"#333":"#e0e0e0"}`,
                  background: expenseMonth(item)===m?"#111":"transparent",
                  color: expenseMonth(item)===m?"#fff":"#888",
                  fontFamily: "inherit"
                }}>{monthLabel(m)}</button>
              ))}
            </div>
          )}
          {showForWho && (
            <div style={{ marginTop: 8, display: "flex", gap: 6 }}>
              {["はやて","ひとみ","ふたり"].map(f => (
                <button key={f} onClick={() => { onForWhoChange(item.id, f); setShowForWho(false); }} style={{
                  fontSize: 11, padding: "3px 10px", borderRadius: 10, cursor: "pointer",
                  border: `1px solid ${item.for_who===f?"#333":"#e0e0e0"}`,
                  background: item.for_who===f?"#111":"transparent",
                  color: item.for_who===f?"#fff":"#888", fontFamily: "inherit"
                }}>{f}</button>
              ))}
            </div>
          )}
          {showPaidBy && (
            <div style={{ marginTop: 8, display: "flex", gap: 6 }}>
              {["はやて","ひとみ"].map(p => (
                <button key={p} onClick={() => { onPaidByChange(item.id, p); setShowPaidBy(false); }} style={{
                  fontSize: 11, padding: "3px 10px", borderRadius: 10, cursor: "pointer",
                  border: `1px solid ${item.paid_by===p?"#333":"#e0e0e0"}`,
                  background: item.paid_by===p?"#111":"transparent",
                  color: item.paid_by===p?"#fff":"#888", fontFamily: "inherit"
                }}>{p}</button>
              ))}
            </div>
          )}
        </div>
        <div style={{ fontSize: 15, fontWeight: 700, color: "#111", flexShrink: 0 }}>{fmt(item.amount)}</div>
        <button onClick={() => onDelete(item.id)} style={{ background: "none", border: "none", cursor: "pointer", color: "#ccc", fontSize: 16, padding: "0 2px" }}>×</button>
      </div>
    </div>
  );
}

function MoneyTab({ me, expenses, setExpenses, setExpTrash, fetchAll }) {
  const MONTHS = getMonths();
  const [mtab, setMtab] = useState("input");
  const [title, setTitle] = useState("");
  const [amount, setAmount] = useState("");
  const [paidBy, setPaidBy] = useState(me);
  const [forWho, setForWho] = useState("ふたり");
  const [tags, setTags] = useState(() => {
    try { return JSON.parse(localStorage.getItem(EXP_TAG_KEY) || JSON.stringify(DEFAULT_EXPENSE_TAGS)); } catch { return DEFAULT_EXPENSE_TAGS; }
  });
  const [tag, setTag] = useState(tags[0] || "食費");

  useEffect(() => { localStorage.setItem(EXP_TAG_KEY, JSON.stringify(tags)); }, [tags]);

  // タグはこれまで通り端末ごと(localStorage)に保存するが、表示・選択・集計では
  // 実際の支出に付いているタグ（相手の端末で追加したタグなど）も含める
  const allTags = [...tags];
  expenses.forEach(e => { if (e.type !== "settlement" && e.tag && !allTags.includes(e.tag)) allTags.push(e.tag); });
  const tagColors = buildTagColors(allTags);

  const addNewTag = (t) => {
    if (!t.trim() || tags.includes(t.trim())) return;
    setTags(prev => [...prev, t.trim()]);
  };
  // 自分で選ぶまでは常に「今月」。開いたまま月をまたいでも、前の月に登録されないようにする
  const [pickedInputMonth, setInputMonth] = useState(null);
  const [pickedViewMonth, setViewMonth] = useState(null);
  const inputMonth = pickedInputMonth || MONTHS[0];
  const viewMonth = pickedViewMonth || MONTHS[0];
  const VIEW_MONTHS = getViewMonths(expenses);
  const [kakeiboTarget, setKakeiboTarget] = useState("ふたり");
  const [showConfirm, setShowConfirm] = useState(false);
  const [cracker, setCracker] = useState(false);
  const amtRef = useRef();
  const submittingRef = useRef(false);   // 追加ボタンの連打で二重登録しないように
  const composingRef = useRef(false);    // 日本語入力(IME)の変換中は整形しない

  const activeItems = unsettledItems(expenses);
  const { hP, tP, hB, tB, hBal, tBal, settler, receiver, settleAmt } = calcSettlement(activeItems);
  const total = activeItems.reduce((s, e) => s + amountOf(e), 0);
  const amountCheck = amount ? parseAmount(amount) : null;

  const addExpense = async () => {
    if (submittingRef.current) return;
    const t = title.trim();
    if (!t) { alert("品名を入力してください"); return; }
    const parsed = parseAmount(amount);
    if (parsed.error) { alert(parsed.error); amtRef.current?.focus(); return; }
    submittingRef.current = true;
    const prevTitle = title, prevAmount = amount;
    setTitle(""); setAmount("");
    try {
      await sbFetch("/expenses", { method: "POST", body: JSON.stringify({ type: "expense", title: t, amount: parsed.value, paid_by: paidBy, for_who: forWho, tag, record_month: inputMonth, settler: "", receiver: "", settle_amount: 0 }) });
      fetchAll();
    } catch(e) {
      // 保存できなかったときは入力内容を戻して、そのまま再試行できるようにする
      setTitle(prevTitle); setAmount(prevAmount);
      alert("追加エラー（登録されていません）: " + e.message);
    } finally {
      submittingRef.current = false;
    }
  };

  // 精算済み（最新の精算バーより古い）かどうか
  const isSettled = id => {
    const lastBarIdx = expenses.findIndex(e => e.type === "settlement");
    return lastBarIdx !== -1 && expenses.findIndex(x => x.id === id) > lastBarIdx;
  };

  const deleteExpense = async id => {
    const item = expenses.find(x => x.id === id);
    if (!item) return;
    // 削除時点で精算済みだったかを記録しておき、復元時の扱いに使う
    const wasSettled = isSettled(id);
    if (wasSettled && !window.confirm(`「${item.title}」は精算済みです。\n削除しても、済んだ精算の金額は変わりません。削除しますか？`)) return;
    setExpTrash(t => [{ ...item, deletedAt: new Date().toISOString(), wasSettled }, ...t]);
    setExpenses(prev => prev.filter(x => x.id !== id));
    try {
      await sbFetch(`/expenses?id=eq.${id}`, { method: "DELETE", prefer: "return=minimal" });
    } catch(e) {
      setExpTrash(t => t.filter(x => x.id !== id));
      alert("削除エラー（削除されていません）: " + e.message);
      fetchAll();
    }
  };

  const updateExpense = async (id, fields) => {
    // 支払った人・誰のための変更は精算額に関わるので、精算済みのときは確認する
    if (("paid_by" in fields || "for_who" in fields) && isSettled(id)
      && !window.confirm("この支出は精算済みです。\n変更しても、済んだ精算の金額は変わりません。変更しますか？")) return;
    setExpenses(prev => prev.map(x => x.id === id ? { ...x, ...fields } : x));
    try {
      await sbFetch(`/expenses?id=eq.${id}`, { method: "PATCH", body: JSON.stringify(fields), prefer: "return=minimal" });
    } catch(e) {
      alert("変更を保存できませんでした: " + e.message);
      fetchAll(); // 画面をDBの状態に戻す
    }
  };

  const doSettle = async () => {
    setShowConfirm(false);
    try {
      // 精算バーを入れる直前に最新データで計算し直す。
      // 相手がちょうど追加した支出が画面に未反映のまま「精算済み」扱いになるのを防ぐ
      const latest = await sbFetchAll(TABLE_PATHS.expenses);
      const items = unsettledItems(latest);
      const s = calcSettlement(items);
      const latestTotal = items.reduce((sum, e) => sum + amountOf(e), 0);
      if (items.length !== activeItems.length || latestTotal !== total || s.settleAmt !== settleAmt || s.settler !== settler) {
        setExpenses(latest);
        alert("精算の直前に支出が更新されていました。最新の金額を確認してから、もう一度「精算する」を押してください。");
        return;
      }
      await sbFetch("/expenses", { method: "POST", body: JSON.stringify({ type: "settlement", title: "", amount: 0, paid_by: "", for_who: "", tag: "", record_month: MONTHS[0], settler: s.settler||"", receiver: s.receiver||"", settle_amount: s.settleAmt||0 }) });
      setCracker(true);
      setTimeout(() => setCracker(false), 100);
      fetchAll();
    } catch(e) { alert("精算エラー（精算されていません）: " + e.message); }
  };

  // 間違えて精算したときの取り消し。消すのは精算バーだけで、支出は1件も消えない（未精算に戻る）
  const undoSettle = async bar => {
    if (!window.confirm(`${formatDateShort(bar.created_at)}の精算を取り消しますか？\nこの精算に含まれていた支出が、未精算に戻ります（支出は消えません）。`)) return;
    try {
      const latest = await sbFetchAll(TABLE_PATHS.expenses);
      if (latest.find(e => e.type === "settlement")?.id !== bar.id) {
        setExpenses(latest);
        alert("精算の状況が更新されていました。最新の履歴を確認してください。");
        return;
      }
      await sbFetch(`/expenses?id=eq.${bar.id}`, { method: "DELETE", prefer: "return=minimal" });
      fetchAll();
    } catch(e) { alert("取り消しエラー（精算はそのままです）: " + e.message); }
  };

  // 家計簿で数える額。「ふたり」表示は全額、個人表示はその人の負担分（精算と同じ shareOf で計算）
  // → はやて ＋ ひとみ ＝ ふたり の合計が1円単位で一致する
  const kakeiboAmount = e => kakeiboTarget === "ふたり" ? amountOf(e) : shareOf(e, kakeiboTarget);
  const getKakeiboItems = () => {
    const mi = expenses.filter(e => e.type !== "settlement" && expenseMonth(e) === viewMonth);
    if (kakeiboTarget === "ふたり") return mi;
    const other = kakeiboTarget === "はやて" ? "ひとみ" : "はやて";
    return mi.filter(e => e.for_who !== other);
  };
  const kakeiboItems = getKakeiboItems();
  const kakeiboTotal = kakeiboItems.reduce((s, e) => s + kakeiboAmount(e), 0);
  // カテゴリ別の内訳。タグ無し（復元データ等）は「未分類」、この端末に無いタグも漏らさず集計する
  const tagTotals = {};
  kakeiboItems.forEach(e => { const k = e.tag || "未分類"; tagTotals[k] = (tagTotals[k] || 0) + kakeiboAmount(e); });
  const tagOrder = [...allTags, "未分類"];
  const tagData = Object.keys(tagTotals)
    .sort((a, b) => tagOrder.indexOf(a) - tagOrder.indexOf(b))
    .map(t => ({ tag: t, amount: tagTotals[t] }))
    .filter(d => d.amount > 0);

  const tabStyle = v => ({
    border: "none", cursor: "pointer", fontFamily: "inherit", fontSize: 12,
    padding: "5px 12px", borderRadius: 20,
    background: mtab === v ? "#111" : "#f0f0f0",
    color: mtab === v ? "#fff" : "#666",
    fontWeight: mtab === v ? 600 : 400
  });

  return (
    <div>
      <Confetti active={cracker} />
      <div style={{ display: "flex", gap: 6, marginBottom: 20 }}>
        {[["input","入力"],["settle","精算"],["kakeibo","家計簿"]].map(([v,l]) => (
          <button key={v} style={tabStyle(v)} onClick={() => setMtab(v)}>{l}</button>
        ))}
      </div>

      {mtab === "input" && (
        <>
          <div style={{ background: "#fafafa", borderRadius: 14, padding: "14px 16px", marginBottom: 16, border: "1px solid #f0f0f0" }}>
            <div style={{ fontSize: 12, color: "#888", marginBottom: 10 }}>支出を追加</div>
            <div style={{ marginBottom: 10 }}>
              <div style={{ fontSize: 11, color: "#aaa", marginBottom: 6 }}>対象月</div>
              <div data-noswipe style={{ display: "flex", gap: 6, overflowX: "auto" }}>
                {MONTHS.map(m => (
                  <button key={m} onClick={() => setInputMonth(m)} style={{ fontSize: 11, padding: "3px 10px", borderRadius: 10, cursor: "pointer", border: `1px solid ${inputMonth===m?"#333":"#e0e0e0"}`, background: inputMonth===m?"#111":"transparent", color: inputMonth===m?"#fff":"#888", fontFamily: "inherit", flexShrink: 0 }}>{monthLabel(m)}</button>
                ))}
              </div>
            </div>
            <div style={{ marginBottom: 10 }}>
              <div style={{ fontSize: 11, color: "#aaa", marginBottom: 6 }}>支払った人</div>
              <div style={{ display: "flex", gap: 6 }}>
                {["はやて","ひとみ"].map(a => (
                  <button key={a} onClick={() => setPaidBy(a)} style={{ fontSize: 12, padding: "4px 12px", borderRadius: 10, cursor: "pointer", border: `1px solid ${paidBy===a?"#333":"#e0e0e0"}`, background: paidBy===a?"#111":"transparent", color: paidBy===a?"#fff":"#888", fontFamily: "inherit" }}>{a}</button>
                ))}
              </div>
            </div>
            <div style={{ marginBottom: 10 }}>
              <div style={{ fontSize: 11, color: "#aaa", marginBottom: 6 }}>誰のための支出</div>
              <div style={{ display: "flex", gap: 6 }}>
                {FOR_OPTIONS.map(a => (
                  <button key={a} onClick={() => setForWho(a)} style={{ fontSize: 12, padding: "4px 12px", borderRadius: 10, cursor: "pointer", border: `1px solid ${forWho===a?"#333":"#e0e0e0"}`, background: forWho===a?"#111":"transparent", color: forWho===a?"#fff":"#888", fontFamily: "inherit" }}>{a}</button>
                ))}
              </div>
            </div>
            <div style={{ marginBottom: 10 }}>
              <div style={{ fontSize: 11, color: "#aaa", marginBottom: 6 }}>カテゴリ</div>
              <TagSelector value={tag} onChange={setTag} tags={allTags} tagColors={tagColors} onAddTag={addNewTag} />
            </div>
            <input value={title} onChange={e => setTitle(e.target.value)} placeholder="品名"
              onKeyDown={e => { if (isSubmitEnter(e)) { e.preventDefault(); amtRef.current?.focus(); } }}
              style={{ width: "100%", border: "none", borderBottom: "1px solid #e0e0e0", padding: "8px 0", fontSize: 14, outline: "none", background: "transparent", marginBottom: 10, boxSizing: "border-box" }}
            />
            <div style={{ display: "flex", gap: 8 }}>
              <div style={{ flex: 1, display: "flex", alignItems: "center", borderBottom: "1px solid #e0e0e0" }}>
                <span style={{ fontSize: 14, color: "#aaa", marginRight: 4 }}>¥</span>
                <input ref={amtRef} value={amount}
                  onChange={e => setAmount(composingRef.current ? e.target.value : formatAmountInput(e.target.value))}
                  onCompositionStart={() => { composingRef.current = true; }}
                  onCompositionEnd={e => { composingRef.current = false; setAmount(formatAmountInput(e.currentTarget.value)); }}
                  onKeyDown={e => isSubmitEnter(e) && addExpense()}
                  placeholder="金額" type="text" inputMode="numeric" autoComplete="off"
                  style={{ flex: 1, border: "none", padding: "8px 0", fontSize: 14, outline: "none", background: "transparent" }}
                />
              </div>
              <button onClick={addExpense} style={{ background: "#111", border: "none", borderRadius: 8, color: "#fff", fontSize: 13, padding: "8px 16px", cursor: "pointer", fontFamily: "inherit", fontWeight: 600 }}>追加</button>
            </div>
            {amountCheck?.error && <div style={{ fontSize: 11, color: "#e05", marginTop: 6 }}>{amountCheck.error}</div>}
          </div>
          {expenses.length === 0
            ? <div style={{ textAlign: "center", padding: "40px 0", color: "#ccc", fontSize: 13 }}>支出がありません</div>
            : expenses.map(item => <MoneyItem key={item.id} item={item} onDelete={deleteExpense} onTagChange={(id,t)=>updateExpense(id,{tag:t})} onMonthChange={(id,m)=>updateExpense(id,{record_month:m})} months={MONTHS} onForWhoChange={(id,f)=>updateExpense(id,{for_who:f})} onPaidByChange={(id,p)=>updateExpense(id,{paid_by:p})} tags={allTags} tagColors={tagColors} />)
          }
        </>
      )}

      {mtab === "settle" && (
        <>
          {showConfirm && (
            <div style={{ position: "fixed", inset: 0, background: "rgba(0,0,0,0.45)", zIndex: 200, display: "flex", alignItems: "center", justifyContent: "center", padding: 24 }}>
              <div style={{ background: "#fff", borderRadius: 18, padding: 24, width: "100%", maxWidth: 320, boxShadow: "0 8px 40px rgba(0,0,0,0.18)" }}>
                <div style={{ fontSize: 16, fontWeight: 700, color: "#111", marginBottom: 10 }}>精算の確認</div>
                <div style={{ fontSize: 13, color: "#555", marginBottom: 20, lineHeight: 1.7 }}>
                  {settleAmt===0 ? "精算不要です。精算バーを挿入しますか？"
                    : <><span style={{ fontWeight: 700, color: "#e05" }}>{settler}</span> が <span style={{ fontWeight: 700, color: "#e05" }}>{receiver}</span> に <span style={{ fontWeight: 700 }}>{fmt(settleAmt)}</span> 支払います。精算バーを挿入しますか？</>}
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                  <button onClick={doSettle} style={{ background: "#111", border: "none", borderRadius: 10, color: "#fff", fontSize: 13, padding: "12px", cursor: "pointer", fontFamily: "inherit", fontWeight: 600 }}>精算する 🎉</button>
                  <button onClick={() => setShowConfirm(false)} style={{ background: "none", border: "1px solid #e0e0e0", borderRadius: 10, color: "#aaa", fontSize: 13, padding: "12px", cursor: "pointer", fontFamily: "inherit" }}>キャンセル</button>
                </div>
              </div>
            </div>
          )}
          {activeItems.length > 0 ? (
            <div style={{ background: "#fafafa", borderRadius: 14, padding: 16, marginBottom: 16, border: "1px solid #f0f0f0" }}>
              <div style={{ fontSize: 12, color: "#888", marginBottom: 12 }}>精算状況</div>
              <div style={{ display: "flex", gap: 10, marginBottom: 12 }}>
                {["はやて","ひとみ"].map(name => {
                  const paid=name==="はやて"?hP:tP, burden=name==="はやて"?hB:tB, bal=name==="はやて"?hBal:tBal;
                  return (
                    <div key={name} style={{ flex: 1, background: "#fff", borderRadius: 10, padding: "10px 12px", border: "1px solid #f0f0f0" }}>
                      <div style={{ fontSize: 11, color: "#aaa", marginBottom: 4 }}>{name}</div>
                      <div style={{ fontSize: 12, color: "#888" }}>支払: <span style={{ fontWeight: 600, color: "#111" }}>{fmt(paid)}</span></div>
                      <div style={{ fontSize: 12, color: "#888" }}>負担: <span style={{ fontWeight: 600, color: "#111" }}>{fmt(burden)}</span></div>
                      <div style={{ fontSize: 11, marginTop: 4, color: bal>=0?"#4caf50":"#e05", fontWeight: 600 }}>{bal>=0?"+":""}{fmt(bal)}</div>
                    </div>
                  );
                })}
              </div>
              <div style={{ fontSize: 13, textAlign: "center", padding: "10px", background: "#fff", borderRadius: 10, border: "1px solid #f0f0f0", marginBottom: 8 }}>
                {settleAmt===0 ? <span style={{ color: "#4caf50", fontWeight: 600 }}>精算不要 🎉</span>
                  : <span><span style={{ fontWeight: 700, color: "#e05" }}>{settler}</span> → <span style={{ fontWeight: 700 }}>{receiver}</span> に <span style={{ fontSize: 18, fontWeight: 700 }}>{fmt(settleAmt)}</span> 支払う</span>}
              </div>
              <div style={{ fontSize: 11, color: "#bbb", textAlign: "center", marginBottom: 10 }}>合計 {fmt(total)}</div>
              <button onClick={() => setShowConfirm(true)} style={{ width: "100%", background: "#111", border: "none", borderRadius: 10, color: "#fff", fontSize: 13, padding: "10px", cursor: "pointer", fontFamily: "inherit", fontWeight: 600 }}>✓ 精算する</button>
            </div>
          ) : (
            <div style={{ textAlign: "center", padding: "40px 0", color: "#ccc", fontSize: 13 }}>精算する支出がありません</div>
          )}
          {expenses.some(e => e.type === "settlement") && (
            <div style={{ marginTop: 8 }}>
              <div style={{ fontSize: 12, color: "#aaa", marginBottom: 8 }}>精算履歴</div>
              {expenses.filter(e => e.type === "settlement").map((item, i) => (
                <div key={item.id} style={{ margin: "8px 0", display: "flex", alignItems: "center", gap: 10 }}>
                  <div style={{ flex: 1, height: 1, background: "linear-gradient(90deg,#a8d5ba,#a8c8f0)" }} />
                  <div style={{ background: "linear-gradient(135deg,#e8f5e9,#e3f2fd)", border: "1px solid #c8e6c9", borderRadius: 20, padding: "5px 14px", fontSize: 11, color: "#555", whiteSpace: "nowrap", flexShrink: 0 }}>
                    {(item.settle_amount||0)===0 ? `✓ 精算済み · ${formatDateShort(item.created_at)}` : `✓ ${item.settler}→${item.receiver} ${fmt(item.settle_amount||0)} · ${formatDateShort(item.created_at)}`}
                  </div>
                  {i === 0
                    ? <button onClick={() => undoSettle(item)} style={{ background: "none", border: "1px solid #e0e0e0", borderRadius: 8, fontSize: 11, color: "#999", padding: "3px 8px", cursor: "pointer", fontFamily: "inherit", flexShrink: 0 }}>取り消す</button>
                    : <div style={{ flex: 1, height: 1, background: "linear-gradient(90deg,#a8c8f0,#a8d5ba)" }} />}
                </div>
              ))}
            </div>
          )}
        </>
      )}

      {mtab === "kakeibo" && (
        <>
          <div data-noswipe style={{ display: "flex", gap: 6, marginBottom: 12, overflowX: "auto" }}>
            {VIEW_MONTHS.map(m => (
              <button key={m} onClick={() => setViewMonth(m)} style={{ border: "none", cursor: "pointer", fontFamily: "inherit", fontSize: 12, padding: "4px 12px", borderRadius: 20, flexShrink: 0, background: viewMonth===m?"#111":"#f0f0f0", color: viewMonth===m?"#fff":"#666", fontWeight: viewMonth===m?600:400 }}>{monthLabel(m)}</button>
            ))}
          </div>
          <div style={{ display: "flex", gap: 6, marginBottom: 16 }}>
            {["ふたり","はやて","ひとみ"].map(t => (
              <button key={t} onClick={() => setKakeiboTarget(t)} style={{ border: "none", cursor: "pointer", fontFamily: "inherit", fontSize: 12, padding: "5px 14px", borderRadius: 20, background: kakeiboTarget===t?(t==="はやて"?"#a8c8f0":t==="ひとみ"?"#f4a7b9":"#a8d5ba"):"#f0f0f0", color: kakeiboTarget===t?"#333":"#666", fontWeight: kakeiboTarget===t?600:400 }}>{t}</button>
            ))}
          </div>
          <div style={{ background: "#fafafa", borderRadius: 14, padding: 16, marginBottom: 16, border: "1px solid #f0f0f0" }}>
            <div style={{ fontSize: 12, color: "#888", marginBottom: 4 }}>{viewMonth.slice(0,4)}年{viewMonth.slice(5)}月 · {kakeiboTarget}</div>
            <div style={{ fontSize: 26, fontWeight: 700, color: "#111", marginBottom: 16 }}>{fmt(kakeiboTotal)}</div>
            <PieChart data={tagData} total={kakeiboTotal} tagColors={tagColors} />
          </div>
          {kakeiboItems.length === 0
            ? <div style={{ textAlign: "center", padding: "30px 0", color: "#ccc", fontSize: 13 }}>この月の支出がありません</div>
            : kakeiboItems.map(item => (
              <div key={item.id} style={{ borderBottom: "1px solid #f0f0f0", padding: "10px 0", display: "flex", alignItems: "center", gap: 10 }}>
                <div style={{ width: 9, height: 9, borderRadius: "50%", background: tagColors[item.tag]||"#ddd", flexShrink: 0 }} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ fontSize: 13, color: "#111", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{item.title}</div>
                  <div style={{ fontSize: 11, color: "#bbb" }}>{item.tag||"未分類"} · {item.paid_by} · {item.for_who}</div>
                </div>
                <div style={{ textAlign: "right", flexShrink: 0 }}>
                  <div style={{ fontSize: 13, fontWeight: 600, color: "#111" }}>{fmt(kakeiboAmount(item))}</div>
                  {kakeiboAmount(item) !== amountOf(item) && <div style={{ fontSize: 10, color: "#bbb" }}>全額 {fmt(item.amount)}</div>}
                </div>
              </div>
            ))
          }
        </>
      )}
    </div>
  );
}

const REQUEST_SECTIONS = [
  { key: "hayate", label: "はやて", color: "#a8c8f0", placeholder: "例：洗濯物をたたんでほしい" },
  { key: "hitomi", label: "ひとみ", color: "#f4a7b9", placeholder: "例：連絡をこまめにしてほしい" },
  { key: "fine", label: "罰金", color: "#f9d89c", placeholder: "例：約束を忘れたらコンビニでおごる" },
];

function RequestSection({ section, items, onAdd, onDelete, onEdit }) {
  const [input, setInput] = useState("");
  const [editingId, setEditingId] = useState(null);
  const [editText, setEditText] = useState("");

  const submit = async () => {
    const t = input.trim();
    if (!t) return;
    setInput("");
    if (!(await onAdd(section.key, t))) setInput(t); // 保存できなかったら入力を戻す
  };

  const saveEdit = () => {
    const t = editText.trim();
    if (t && editingId !== null && items.find(x => x.id === editingId)?.content !== t) onEdit(editingId, t);
    setEditingId(null);
  };

  return (
    <div style={{ background: "#fafafa", borderRadius: 14, padding: "14px 16px", marginBottom: 16, border: "1px solid #f0f0f0" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
        <div style={{ width: 10, height: 10, borderRadius: "50%", background: section.color }} />
        <div style={{ fontSize: 14, fontWeight: 700, color: "#111" }}>{section.label}</div>
        <div style={{ fontSize: 11, color: "#bbb" }}>{items.length}件</div>
      </div>
      {items.length === 0 && <div style={{ fontSize: 13, color: "#ccc", padding: "6px 0 10px" }}>まだありません</div>}
      {items.map(item => (
        <div key={item.id} style={{ display: "flex", alignItems: "flex-start", gap: 10, padding: "8px 0", borderBottom: "1px solid #f0f0f0" }}>
          <div style={{ marginTop: 7, width: 5, height: 5, borderRadius: "50%", background: section.color, flexShrink: 0 }} />
          {editingId === item.id ? (
            <input
              autoFocus
              value={editText}
              onChange={e => setEditText(e.target.value)}
              onKeyDown={e => isSubmitEnter(e) && saveEdit()}
              onBlur={saveEdit}
              style={{ flex: 1, border: "none", borderBottom: "1px solid #ccc", padding: "2px 0", fontSize: 14, outline: "none", background: "transparent", color: "#111", fontFamily: "inherit" }}
            />
          ) : (
            <div
              onClick={() => { setEditingId(item.id); setEditText(item.content); }}
              style={{ flex: 1, fontSize: 14, color: "#222", lineHeight: 1.6, cursor: "text", wordBreak: "break-word" }}
            >{item.content}</div>
          )}
          <button onClick={() => onDelete(item.id)} style={{ background: "none", border: "none", cursor: "pointer", color: "#ccc", fontSize: 16, padding: "0 2px", flexShrink: 0 }}>×</button>
        </div>
      ))}
      <div style={{ display: "flex", gap: 8, marginTop: 10 }}>
        <input
          value={input}
          onChange={e => setInput(e.target.value)}
          onKeyDown={e => isSubmitEnter(e) && submit()}
          placeholder={section.placeholder}
          style={{ flex: 1, border: "none", borderBottom: "1px solid #e0e0e0", padding: "6px 0", fontSize: 14, outline: "none", background: "transparent", color: "#111", fontFamily: "inherit" }}
        />
        <button onClick={submit} style={{ background: section.color, border: "none", borderRadius: 8, color: "#333", fontSize: 12, padding: "6px 14px", cursor: "pointer", fontFamily: "inherit", fontWeight: 600 }}>追加</button>
      </div>
    </div>
  );
}

function RequestsTab({ requests, setRequests, fetchAll }) {
  const add = async (section, content) => {
    try {
      await sbFetch("/requests", { method: "POST", body: JSON.stringify({ section, content }) });
      fetchAll();
      return true;
    } catch (e) { alert("要望の追加エラー（追加されていません）: " + e.message); return false; }
  };

  const del = async id => {
    const item = requests.find(x => x.id === id);
    if (!item || !window.confirm(`「${item.content}」を削除しますか？\n（要望にはゴミ箱がないため、元に戻せません）`)) return;
    setRequests(prev => prev.filter(x => x.id !== id));
    try { await sbFetch(`/requests?id=eq.${id}`, { method: "DELETE", prefer: "return=minimal" }); }
    catch (e) { alert("削除エラー（削除されていません）: " + e.message); fetchAll(); }
  };

  const edit = async (id, content) => {
    setRequests(prev => prev.map(x => x.id === id ? { ...x, content } : x));
    try { await sbFetch(`/requests?id=eq.${id}`, { method: "PATCH", body: JSON.stringify({ content }), prefer: "return=minimal" }); }
    catch (e) { alert("変更を保存できませんでした: " + e.message); fetchAll(); }
  };

  return (
    <div>
      <div style={{ fontSize: 12, color: "#aaa", marginBottom: 14 }}>文字をタップで編集できます</div>
      {REQUEST_SECTIONS.map(s => (
        <RequestSection key={s.key} section={s} items={requests.filter(r => r.section === s.key)} onAdd={add} onDelete={del} onEdit={edit} />
      ))}
    </div>
  );
}

// ---- ストック（日用品などの残りの数） ----
const STOCK_UNITS = ["個", "ロール", "箱", "本", "袋", "パック", "枚"];
const STOCK_PRESETS = [
  ["トイレットペーパー", "ロール"], ["ティッシュ", "箱"], ["キッチンペーパー", "ロール"], ["洗濯洗剤", "個"],
  ["食器用洗剤", "本"], ["シャンプー", "本"], ["ハンドソープ", "本"], ["歯みがき粉", "本"],
  ["ゴミ袋", "枚"], ["ラップ", "本"], ["水", "本"], ["お米", "袋"],
];
const MAX_STOCK = 9999;
const clampStock = n => Math.min(MAX_STOCK, Math.max(0, n));
const buyTitle = name => `${name}を買う`;

// 残りの数を保存する。
// ・±ボタン(delta): 「自分が見ていた数のままなら更新」という条件をつけて保存し、違っていたら最新の数から計算し直す
//   → 2人が同時に1つずつ減らしても、ちゃんと2つ減る
// ・数字の直接入力(fixed): 数え直した結果なので、そのまま上書きする
async function saveStockQuantity(id, { delta, fixed }, known, me) {
  let current = known;
  for (let i = 0; i < 5; i++) {
    const body = { quantity: clampStock((fixed ?? current) + delta), updated_by: me, updated_at: new Date().toISOString() };
    const cond = fixed == null ? `&quantity=eq.${current}` : "";
    // keepalive: 押してすぐアプリを閉じても保存が届くように
    const rows = await sbFetch(`/stocks?id=eq.${id}${cond}`, { method: "PATCH", body: JSON.stringify(body), keepalive: true });
    if (rows && rows.length) return rows[0];
    const [latest] = (await sbFetch(`/stocks?id=eq.${id}&select=quantity`)) || [];
    if (!latest) throw new Error("この品は削除されています");
    current = latest.quantity;
  }
  throw new Error("ほかの操作と重なりました。もう一度お試しください");
}

const chipStyle = on => ({ fontSize: 12, padding: "5px 12px", borderRadius: 12, cursor: "pointer", border: `1px solid ${on ? "#333" : "#e0e0e0"}`, background: on ? "#111" : "transparent", color: on ? "#fff" : "#888", fontFamily: "inherit" });

// 「− 数字 ＋」。数字をタップすると直接入力できる
function Stepper({ label, value, unit, low, onStep, onSet }) {
  const [editing, setEditing] = useState(false);
  const [text, setText] = useState("");
  const cancelled = useRef(false);
  const commit = () => {
    setEditing(false);
    const s = normalizeAmountText(text);
    if (cancelled.current || !s) return;
    if (!/^\d+$/.test(s) || Number(s) > MAX_STOCK) { alert(`0〜${MAX_STOCK}の数字で入力してください`); return; }
    if (Number(s) !== value) onSet(Number(s));
  };
  const btn = disabled => ({ width: 40, height: 40, borderRadius: "50%", border: "1px solid #ddd", background: "#fff", color: disabled ? "#ddd" : "#333", fontSize: 20, lineHeight: 1, padding: 0, cursor: disabled ? "default" : "pointer", fontFamily: "inherit", flexShrink: 0, touchAction: "manipulation" });
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
      <button aria-label={`${label}を1減らす`} disabled={value <= 0} onClick={() => onStep(-1)} style={btn(value <= 0)}>−</button>
      {editing ? (
        <input autoFocus value={text} inputMode="numeric" autoComplete="off" aria-label={`${label}の数`}
          onFocus={ev => ev.target.select()}
          onChange={ev => setText(ev.target.value)}
          onKeyDown={ev => { if (isSubmitEnter(ev)) ev.currentTarget.blur(); if (ev.key === "Escape") { cancelled.current = true; ev.currentTarget.blur(); } }}
          onBlur={commit}
          style={{ width: 54, height: 40, boxSizing: "border-box", border: "1px solid #333", borderRadius: 8, textAlign: "center", fontSize: 18, fontWeight: 700, outline: "none", fontFamily: "inherit", padding: 0 }}
        />
      ) : (
        <button aria-label={`${label}の数を入力`} onClick={() => { cancelled.current = false; setText(String(value)); setEditing(true); }}
          style={{ width: 54, height: 40, border: "none", background: "none", cursor: "pointer", fontFamily: "inherit", padding: 0, color: low ? "#e05" : "#111" }}>
          <div style={{ fontSize: 20, fontWeight: 700, lineHeight: 1.1 }}>{value}</div>
          <div style={{ fontSize: 10, color: "#aaa", whiteSpace: "nowrap" }}>{unit}</div>
        </button>
      )}
      <button aria-label={`${label}を1増やす`} disabled={value >= MAX_STOCK} onClick={() => onStep(1)} style={btn(value >= MAX_STOCK)}>＋</button>
    </div>
  );
}

function UnitPicker({ value, onChange }) {
  const units = STOCK_UNITS.includes(value) ? STOCK_UNITS : [...STOCK_UNITS, value];
  return (
    <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
      {units.map(u => <button key={u} onClick={() => onChange(u)} style={chipStyle(value === u)}>{u}</button>)}
    </div>
  );
}

// 品の追加・編集で共通の入力欄（品名・単位・買い足しの目安）
function StockFields({ form, setForm, onEnter }) {
  const label = { fontSize: 11, color: "#aaa", marginBottom: 6 };
  return (
    <>
      <input value={form.name} onChange={ev => setForm(f => ({ ...f, name: ev.target.value }))} onKeyDown={ev => isSubmitEnter(ev) && onEnter()} placeholder="品名（例：トイレットペーパー）" maxLength={60}
        style={{ width: "100%", boxSizing: "border-box", border: "none", borderBottom: "1px solid #e0e0e0", padding: "8px 0", fontSize: 14, outline: "none", background: "transparent", marginBottom: 14, fontFamily: "inherit" }} />
      <div style={label}>数え方</div>
      <div style={{ marginBottom: 14 }}><UnitPicker value={form.unit} onChange={unit => setForm(f => ({ ...f, unit }))} /></div>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
        <div style={{ fontSize: 12, color: "#888" }}>この数以下で「買い足し」</div>
        <Stepper label="買い足しの目安" value={form.min} unit={form.unit} onStep={d => setForm(f => ({ ...f, min: clampStock(f.min + d) }))} onSet={min => setForm(f => ({ ...f, min }))} />
      </div>
    </>
  );
}

function StockItem({ item, quantity, onStep, onSet, onSave, onDelete }) {
  const [form, setForm] = useState(null); // 編集中の内容（閉じているときは null）
  const low = quantity <= item.min_quantity;
  const toggle = () => setForm(f => f ? null : { name: item.name, unit: item.unit, min: item.min_quantity });
  const save = async () => { if (await onSave(item, form)) setForm(null); };
  return (
    <div style={{ borderBottom: "1px solid #f0f0f0" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 0" }}>
        <button onClick={toggle} aria-expanded={!!form} style={{ flex: 1, minWidth: 0, textAlign: "left", background: "none", border: "none", padding: 0, cursor: "pointer", fontFamily: "inherit" }}>
          <div style={{ fontSize: 14, color: "#111", wordBreak: "break-word", lineHeight: 1.4 }}>{item.name}</div>
          <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 3, height: 16, whiteSpace: "nowrap", overflow: "hidden" }}>
            {low && <span style={{ fontSize: 10, color: "#fff", background: "#e05", borderRadius: 8, padding: "1px 7px", flexShrink: 0 }}>{quantity === 0 ? "なし" : "買い足し"}</span>}
            <span style={{ fontSize: 10, color: "#bbb", overflow: "hidden", textOverflow: "ellipsis" }}>{formatDateShort(item.updated_at || item.created_at)} {item.updated_by || ""}</span>
          </div>
        </button>
        <Stepper label={item.name} value={quantity} unit={item.unit} low={low} onStep={onStep} onSet={onSet} />
      </div>
      {form && (
        <div style={{ background: "#fafafa", borderRadius: 12, border: "1px solid #f0f0f0", padding: "8px 14px 14px", marginBottom: 12 }}>
          <StockFields form={form} setForm={setForm} onEnter={save} />
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button onClick={() => onDelete(item)} style={{ background: "none", border: "none", color: "#e05", fontSize: 12, padding: "8px 0", cursor: "pointer", fontFamily: "inherit", marginRight: "auto" }}>この品を削除</button>
            <button onClick={toggle} style={{ background: "none", border: "1px solid #e0e0e0", borderRadius: 8, color: "#888", fontSize: 13, padding: "8px 14px", cursor: "pointer", fontFamily: "inherit" }}>閉じる</button>
            <button onClick={save} style={{ background: "#111", border: "none", borderRadius: 8, color: "#fff", fontSize: 13, padding: "8px 16px", cursor: "pointer", fontFamily: "inherit", fontWeight: 600 }}>保存</button>
          </div>
        </div>
      )}
    </div>
  );
}

const EMPTY_STOCK = { name: "", unit: "個", min: 1, quantity: 1 };

function StockTab({ me, stocks, setStocks, ready, tasks, fetchStocks, fetchTasks }) {
  const [draft, setDraft] = useState({});       // 保存待ちの間に表示する数 { id: 数 }
  const work = useRef({});                      // 品ごとの保存待ちの変更
  const stocksRef = useRef(stocks);
  stocksRef.current = stocks;
  const [adding, setAdding] = useState(false);
  const [form, setForm] = useState(EMPTY_STOCK);
  const [lowIds, setLowIds] = useState(null);   // 「買い足し」表示にしたときの品の一覧（null は「すべて」表示）
  const busyRef = useRef(false);

  const quantityOf = s => draft[s.id] ?? s.quantity;
  const isLow = s => quantityOf(s) <= s.min_quantity;
  const show = (id, n) => setDraft(d => ({ ...d, [id]: n }));
  const unshow = id => setDraft(d => { const { [id]: _, ...rest } = d; return rest; });

  // ためておいた変更を保存する
  const flush = async id => {
    const w = work.current[id];
    if (!w || w.busy) return; // 保存中に押された分は、終わってから続けて保存する
    clearTimeout(w.timer);
    const change = { delta: w.delta, fixed: w.fixed };
    w.delta = 0; w.fixed = null; w.busy = true;
    try {
      const known = stocksRef.current.find(x => x.id === id)?.quantity ?? 0;
      const row = await saveStockQuantity(id, change, known, me);
      stocksRef.current = stocksRef.current.map(x => x.id === id ? row : x);
      setStocks(prev => prev.map(x => x.id === id ? row : x));
      w.busy = false;
      if (w.delta !== 0 || w.fixed != null) {
        w.shown = clampStock((w.fixed ?? row.quantity) + w.delta);
        show(id, w.shown);
        flush(id);
      } else {
        delete work.current[id];
        unshow(id);
        fetchStocks();
      }
    } catch(e) {
      delete work.current[id];
      unshow(id);
      alert("数を保存できませんでした: " + e.message);
      fetchStocks();
    }
  };

  const change = (s, apply, wait) => {
    const w = work.current[s.id] || (work.current[s.id] = { delta: 0, fixed: null, shown: s.quantity, busy: false });
    apply(w);
    show(s.id, w.shown);
    clearTimeout(w.timer);
    w.timer = setTimeout(() => flush(s.id), wait);
  };
  // 続けて押した分はまとめて1回で保存する
  const step = (s, d) => change(s, w => { const next = clampStock(w.shown + d); w.delta += next - w.shown; w.shown = next; }, 600);
  const setTo = (s, n) => change(s, w => { w.fixed = n; w.delta = 0; w.shown = n; }, 0);

  // タブを移ったり、アプリを閉じたりするときは待たずに保存する
  const flushAll = useRef(() => {});
  flushAll.current = () => Object.keys(work.current).forEach(id => flush(Number(id)));
  useEffect(() => {
    const onHide = () => { if (document.visibilityState === "hidden") flushAll.current(); };
    document.addEventListener("visibilitychange", onHide);
    return () => { document.removeEventListener("visibilitychange", onHide); flushAll.current(); };
  }, []);

  const sameName = (name, exceptId) => stocks.find(s => s.id !== exceptId && s.name.normalize("NFKC").trim() === name.normalize("NFKC").trim());

  const addStock = async () => {
    if (busyRef.current) return;
    const name = form.name.trim();
    if (!name) { alert("品名を入力してください"); return; }
    if (sameName(name)) { alert(`「${name}」はもう登録されています。一覧の数を変えてください。`); return; }
    busyRef.current = true;
    try {
      await sbFetch("/stocks", { method: "POST", body: JSON.stringify({ name, quantity: form.quantity, unit: form.unit, min_quantity: form.min, updated_by: me }) });
      setForm(EMPTY_STOCK);
      await fetchStocks();
    } catch(e) { alert("追加エラー（追加されていません）: " + e.message); }
    finally { busyRef.current = false; }
  };

  const saveStock = async (item, f) => {
    const name = f.name.trim();
    if (!name) { alert("品名を入力してください"); return false; }
    if (sameName(name, item.id)) { alert(`「${name}」はもう登録されています。`); return false; }
    try {
      const fields = { name, unit: f.unit, min_quantity: f.min };
      await sbFetch(`/stocks?id=eq.${item.id}`, { method: "PATCH", body: JSON.stringify(fields), prefer: "return=minimal" });
      setStocks(prev => prev.map(x => x.id === item.id ? { ...x, ...fields } : x));
      return true;
    } catch(e) { alert("変更を保存できませんでした: " + e.message); return false; }
  };

  const deleteStock = async item => {
    if (!window.confirm(`「${item.name}」をストックから削除しますか？`)) return;
    if (work.current[item.id]) { clearTimeout(work.current[item.id].timer); delete work.current[item.id]; }
    setStocks(prev => prev.filter(x => x.id !== item.id));
    try { await sbFetch(`/stocks?id=eq.${item.id}`, { method: "DELETE", prefer: "return=minimal" }); }
    catch(e) { alert("削除エラー（削除されていません）: " + e.message); fetchStocks(); }
  };

  if (!ready) return (
    <div style={{ textAlign: "center", padding: "40px 10px", color: "#888", fontSize: 13, lineHeight: 1.9 }}>
      ストック用のテーブルがまだありません。<br />Supabaseの「SQL Editor」で、stocks テーブルを作るSQLを1回だけ実行してください。
      <div style={{ marginTop: 16 }}><button onClick={() => fetchStocks()} style={{ background: "#111", border: "none", borderRadius: 8, color: "#fff", fontSize: 13, padding: "8px 16px", cursor: "pointer", fontFamily: "inherit" }}>もう一度確認する</button></div>
    </div>
  );

  const lowItems = stocks.filter(isLow);
  // 買い足し表示中に数を増やしても、押している行が急に消えないよう、切り替えた時点の品は残しておく
  const visible = lowIds ? stocks.filter(s => lowIds.includes(s.id) || isLow(s)) : stocks;
  const presets = STOCK_PRESETS.filter(([name]) => !sameName(name));
  const showForm = adding || stocks.length === 0;
  const openTitles = new Set(tasks.filter(t => !t.done).map(t => t.title));
  const toBuy = lowItems.filter(s => !openTitles.has(buyTitle(s.name)));

  const addBuyTasks = async () => {
    if (busyRef.current || toBuy.length === 0) return;
    busyRef.current = true;
    try {
      await sbFetch("/tasks", { method: "POST", body: JSON.stringify(toBuy.map(s => ({ title: buyTitle(s.name), done: false, flagged: false, memos: [], assignee: null, category: "買い物", created_by: me, read_by: [me] }))) });
      await fetchTasks();
    } catch(e) { alert("タスク追加エラー（追加されていません）: " + e.message); }
    finally { busyRef.current = false; }
  };

  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 14 }}>
        <button onClick={() => setLowIds(null)} style={chipStyle(!lowIds)}>すべて {stocks.length}</button>
        <button onClick={() => setLowIds(lowItems.map(s => s.id))} style={chipStyle(!!lowIds)}>買い足し {lowItems.length}</button>
        {stocks.length > 0 && <button onClick={() => setAdding(a => !a)} style={{ marginLeft: "auto", background: adding ? "none" : "#111", border: `1px solid ${adding ? "#e0e0e0" : "#111"}`, borderRadius: 8, color: adding ? "#888" : "#fff", fontSize: 13, padding: "7px 14px", cursor: "pointer", fontFamily: "inherit", fontWeight: 600 }}>{adding ? "閉じる" : "＋ 品を追加"}</button>}
      </div>

      {showForm && (
        <div style={{ background: "#fafafa", borderRadius: 14, padding: "14px 16px", marginBottom: 16, border: "1px solid #f0f0f0" }}>
          {presets.length > 0 && (
            <>
              <div style={{ fontSize: 11, color: "#aaa", marginBottom: 6 }}>よくある品（タップで入力）</div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 10 }}>
                {presets.map(([name, unit]) => <button key={name} onClick={() => setForm(f => ({ ...f, name, unit }))} style={chipStyle(form.name === name)}>{name}</button>)}
              </div>
            </>
          )}
          <StockFields form={form} setForm={setForm} onEnter={addStock} />
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 14 }}>
            <div style={{ fontSize: 13, color: "#111", fontWeight: 600 }}>いまの残り</div>
            <Stepper label="いまの残り" value={form.quantity} unit={form.unit} onStep={d => setForm(f => ({ ...f, quantity: clampStock(f.quantity + d) }))} onSet={quantity => setForm(f => ({ ...f, quantity }))} />
          </div>
          <button onClick={addStock} style={{ width: "100%", background: "#111", border: "none", borderRadius: 10, color: "#fff", fontSize: 14, padding: "11px", cursor: "pointer", fontFamily: "inherit", fontWeight: 600 }}>ストックに追加</button>
        </div>
      )}

      {lowIds && lowItems.length > 0 && (
        <button onClick={addBuyTasks} disabled={toBuy.length === 0} style={{ width: "100%", background: toBuy.length ? "#fff" : "#fafafa", border: "1px solid #e0e0e0", borderRadius: 10, color: toBuy.length ? "#333" : "#aaa", fontSize: 13, padding: "10px", marginBottom: 6, cursor: toBuy.length ? "pointer" : "default", fontFamily: "inherit" }}>
          {toBuy.length ? `🛒 ${toBuy.length}品を「買い物」タスクに追加` : "✓ 買い物タスクに入っています"}
        </button>
      )}

      {visible.length === 0
        ? <div style={{ textAlign: "center", padding: "36px 0", color: "#ccc", fontSize: 13 }}>{lowIds ? "買い足しが必要な品はありません 🎉" : "まだ登録がありません"}</div>
        : visible.map(s => <StockItem key={s.id} item={s} quantity={quantityOf(s)} onStep={d => step(s, d)} onSet={n => setTo(s, n)} onSave={saveStock} onDelete={deleteStock} />)}
      {visible.length > 0 && <div style={{ fontSize: 11, color: "#bbb", textAlign: "center", marginTop: 12 }}>数字をタップで直接入力、品名をタップで編集できます</div>}
    </div>
  );
}

function ExpTrashTab({ expTrash, setExpTrash, setExpenses, fetchAll }) {
  const restoreExpense = async id => {
    const item = expTrash.find(x => x.id === id);
    if (!item) return;
    const body = {
      type: "expense", title: item.title, amount: amountOf(item), paid_by: item.paid_by, for_who: item.for_who,
      tag: item.tag ?? null,
      // 対象月を必ず引き継ぐ（無い古いデータは元の作成日時から求める）
      record_month: expenseMonth(item) || null,
      settler: "", receiver: "", settle_amount: 0
    };
    // 削除時点で精算済みだった支出は、元の作成日時で戻して「精算済み」の位置に置く。
    // （今の日時で戻すと未精算に入り直して、同じ支出を二重に精算してしまう）
    // 未精算だった支出は今の日時で戻す（削除後に精算していても、次の精算に含まれるように）
    if (item.wasSettled && item.created_at) body.created_at = item.created_at;
    try {
      await sbFetch("/expenses", { method: "POST", body: JSON.stringify(body) });
      setExpTrash(t => t.filter(x => x.id !== id)); // 保存できてからゴミ箱から消す
      fetchAll();
    } catch(e) { alert("復元エラー（復元されていません）: " + e.message); }
  };
  return (
    <div>
      {expTrash.length === 0 ? (
        <div style={{ textAlign: "center", padding: "48px 0", color: "#ccc", fontSize: 13 }}>ゴミ箱は空です</div>
      ) : (
        <>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
            <span style={{ fontSize: 11, color: "#bbb" }}>この端末で消したものを{TRASH_DAYS}日間残します</span>
            <button onClick={() => setExpTrash([])} style={{ background: "none", border: "1px solid #e0e0e0", borderRadius: 8, fontSize: 12, color: "#aaa", padding: "4px 12px", cursor: "pointer", fontFamily: "inherit" }}>すべて削除</button>
          </div>
          {expTrash.map(item => (
            <div key={item.id} style={{ borderBottom: "1px solid #f0f0f0", padding: "12px 0", display: "flex", alignItems: "center", gap: 12 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 14, color: "#aaa", textDecoration: "line-through", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{item.title}</div>
                <div style={{ fontSize: 11, color: "#ccc", marginTop: 2 }}>{fmt(item.amount)} · {item.paid_by}が支払 · {item.for_who} · {item.tag||"未分類"} · {expenseMonth(item).slice(5)}月分{item.wasSettled ? " · 精算済み" : ""} · 削除: {formatDateShort(item.deletedAt)}</div>
              </div>
              <button onClick={() => restoreExpense(item.id)} style={{ background: "#111", border: "none", borderRadius: 8, color: "#fff", fontSize: 12, padding: "5px 12px", cursor: "pointer", fontFamily: "inherit", flexShrink: 0 }}>復元</button>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

function TrashTab({ trash, setTrash, fetchAll }) {
  const restoreTask = async item => {
    try {
      await sbFetch("/tasks", { method: "POST", body: JSON.stringify({ title: item.title, done: item.done, flagged: item.flagged||false, memos: item.memos||[], assignee: item.assignee, category: item.category, created_by: item.created_by, read_by: item.read_by||[] }) });
      setTrash(t => t.filter(x => x.id !== item.id)); // 保存できてからゴミ箱から消す
      fetchAll();
    } catch(e) { alert("復元エラー（復元されていません）: " + e.message); }
  };
  return (
    <div>
      {trash.length === 0 ? (
        <div style={{ textAlign: "center", padding: "48px 0", color: "#ccc", fontSize: 13 }}>ゴミ箱は空です</div>
      ) : (
        <>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
            <span style={{ fontSize: 11, color: "#bbb" }}>この端末で消したものを{TRASH_DAYS}日間残します</span>
            <button onClick={() => setTrash([])} style={{ background: "none", border: "1px solid #e0e0e0", borderRadius: 8, fontSize: 12, color: "#aaa", padding: "4px 12px", cursor: "pointer", fontFamily: "inherit" }}>すべて削除</button>
          </div>
          {trash.map(item => (
            <div key={item.id} style={{ borderBottom: "1px solid #f0f0f0", padding: "14px 0", display: "flex", alignItems: "center", gap: 12 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 14, color: "#aaa", textDecoration: "line-through", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{item.title}</div>
                <div style={{ fontSize: 11, color: "#ccc", marginTop: 3 }}>削除: {formatDate(item.deletedAt)}</div>
              </div>
              <button onClick={() => restoreTask(item)} style={{ background: "#111", border: "none", borderRadius: 8, color: "#fff", fontSize: 12, padding: "5px 12px", cursor: "pointer", fontFamily: "inherit", flexShrink: 0 }}>復元</button>
            </div>
          ))}
        </>
      )}
    </div>
  );
}

// つぶやきのゴミ箱（これまで未定義で、🗑️を押すとアプリ全体が真っ白になっていた）
function PostsTrashTab({ postsTrash, setPostsTrash, fetchAll }) {
  const restorePost = async item => {
    try {
      await sbFetch("/posts", { method: "POST", body: JSON.stringify({ author: item.author, content: item.content || "", image: item.image || null, likes: item.likes || {}, comments: item.comments || [], created_by: item.created_by || item.author, read_by: item.read_by || [] }) });
      setPostsTrash(t => t.filter(x => x.id !== item.id));
      fetchAll();
    } catch(e) { alert("復元エラー（復元されていません）: " + e.message); }
  };
  return (
    <div>
      {postsTrash.length === 0 ? (
        <div style={{ textAlign: "center", padding: "48px 0", color: "#ccc", fontSize: 13 }}>ゴミ箱は空です</div>
      ) : (
        <>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
            <span style={{ fontSize: 11, color: "#bbb" }}>この端末で消したものを{TRASH_DAYS}日間残します</span>
            <button onClick={() => setPostsTrash([])} style={{ background: "none", border: "1px solid #e0e0e0", borderRadius: 8, fontSize: 12, color: "#aaa", padding: "4px 12px", cursor: "pointer", fontFamily: "inherit" }}>すべて削除</button>
          </div>
          {postsTrash.map(item => (
            <div key={item.id} style={{ borderBottom: "1px solid #f0f0f0", padding: "14px 0", display: "flex", alignItems: "center", gap: 12 }}>
              <div style={{ width: 30, height: 30, borderRadius: "50%", background: item.author === "はやて" ? "#a8c8f0" : "#f4a7b9", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, fontWeight: 600, color: "#555", flexShrink: 0 }}>{(item.author||"?")[0]}</div>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ fontSize: 14, color: "#aaa", textDecoration: "line-through", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{item.content || (item.image ? "（写真）" : "")}</div>
                <div style={{ fontSize: 11, color: "#ccc", marginTop: 3 }}>{item.author} · 削除: {formatDate(item.deletedAt)}{item.imageLost ? " · 写真は復元できません" : ""}</div>
              </div>
              <button onClick={() => restorePost(item)} style={{ background: "#111", border: "none", borderRadius: 8, color: "#fff", fontSize: 12, padding: "5px 12px", cursor: "pointer", fontFamily: "inherit", flexShrink: 0 }}>復元</button>
            </div>
          ))}
        </>
      )}
    </div>
  );
}


const MAIN_TABS = ["tasks", "posts", "money", "stocks", "requests"];
// ゴミ箱タブ → 所属するメインタブ（スワイプ時の位置判定用）
const TRASH_PARENT = { "task-trash": "tasks", "posts-trash": "posts", "exp-trash": "money" };

function SwipeHandler({ tab, setTab, children }) {
  const startX = React.useRef(0);
  const startY = React.useRef(0);
  const ignore = React.useRef(false);

  const onTouchStart = e => {
    startX.current = e.touches[0].clientX;
    startY.current = e.touches[0].clientY;
    // 横スクロールする行（タブ一覧・月の選択）の上で始まった操作はスワイプとして扱わない
    // 入力欄の中（カーソル移動など）も同じ。タブが変わると書きかけの内容が消えてしまうため
    ignore.current = !!(e.target.closest && e.target.closest("[data-noswipe], input, textarea"));
  };

  const onTouchEnd = e => {
    if (ignore.current) return;
    const dx = e.changedTouches[0].clientX - startX.current;
    const dy = e.changedTouches[0].clientY - startY.current;
    if (Math.abs(dx) < 60 || Math.abs(dy) > Math.abs(dx)) return;
    const idx = MAIN_TABS.indexOf(TRASH_PARENT[tab] || tab);
    if (idx === -1) return;
    if (dx < 0 && idx < MAIN_TABS.length - 1) setTab(MAIN_TABS[idx + 1]);
    if (dx > 0 && idx > 0) setTab(MAIN_TABS[idx - 1]);
  };

  return (
    <div
      onTouchStart={onTouchStart}
      onTouchEnd={onTouchEnd}
      style={{ minHeight: "100vh", background: "#fff", fontFamily: "'Hiragino Sans','Noto Sans JP',sans-serif" }}
    >
      {children}
    </div>
  );
}

export default function App() {
  const [me, setMe] = useState(() => localStorage.getItem(ME_KEY) || null);
  const [tab, setTab] = useState("tasks");
  const [tasks, setTasks] = useState([]);
  const [posts, setPosts] = useState([]);
  const [trash, setTrash] = useSavedTrash("tasks");
  const [postsTrash, setPostsTrash] = useSavedTrash("posts");
  const [expenses, setExpenses] = useState([]);
  const [expTrash, setExpTrash] = useSavedTrash("expenses");
  const [seen, markSeen] = useSeen(me);
  const [requests, setRequests] = useState([]);
  const [stocks, setStocks] = useState([]);
  const [stocksReady, setStocksReady] = useState(true); // stocks テーブルが作成済みか
  const [loadError, setLoadError] = useState(false);
  const [loaded, setLoaded] = useState(false); // 最初の読み込みが終わったか
  const [categories, setCategories] = useState(() => {
    try { return JSON.parse(localStorage.getItem(CAT_KEY) || JSON.stringify(DEFAULT_CATS)); } catch { return DEFAULT_CATS; }
  });

  useEffect(() => { localStorage.setItem(CAT_KEY, JSON.stringify(categories)); }, [categories]);

  const loadSeq = useRef({}); // テーブルごとの読み込み番号。遅れて届いた古い結果で上書きしないため

  // 1つのテーブルを読み込む。成功したら true
  const loadTable = useCallback(async name => {
    const setters = { tasks: setTasks, posts: setPosts, expenses: setExpenses, requests: setRequests, stocks: setStocks };
    const seq = loadSeq.current[name] = (loadSeq.current[name] || 0) + 1;
    try {
      const rows = await sbFetchAll(TABLE_PATHS[name]);
      if (loadSeq.current[name] === seq) setters[name](rows);
      if (name === "stocks") setStocksReady(true);
      return true;
    } catch(err) {
      // ストック用のテーブルを作る前でも、ほかのタブは今まで通り使えるようにする
      // （404 / PGRST205 = テーブルがない、42501 = テーブルへの許可がない）
      if (name === "stocks" && (err.status === 404 || err.code === "PGRST205" || err.code === "42501")) { setStocksReady(false); return true; }
      // 読み込み失敗時は前回のデータを残したまま、画面に注意を出す（「データが消えた」と誤解しないように）
      console.error(`[データ取得] ${name}`, err);
      return false;
    }
  }, []);

  // only にテーブル名の配列を渡すと、そのテーブルだけ読み直す
  const fetchAll = useCallback(async only => {
    if (!me) return;
    const names = Array.isArray(only) ? only : Object.keys(TABLE_PATHS);
    const ok = (await Promise.all(names.map(loadTable))).every(Boolean);
    if (!ok) setLoadError(true);
    else if (!Array.isArray(only)) { setLoadError(false); setLoaded(true); }
  }, [me, loadTable]);

  useEffect(() => {
    if (!me) return;
    fetchAll();

    // Supabase Realtime via WebSocket
    const REALTIME_URL = SUPABASE_URL.replace("https://", "wss://") + "/realtime/v1/websocket?apikey=" + SUPABASE_KEY + "&vsn=1.0.0";
    let ws;
    let reconnectTimer;
    let heartbeatTimer;
    let ref = 1;
    let opened = false;       // 一度でもつながったか（2回目以降は、切れていた間の変更を読み直す）
    let waitingReply = false; // 生存確認の返事待ち
    let disposed = false; // 後始末後は再接続しない（ユーザー切替のたびに古い接続が増え続けるのを防ぐ）
    const changeTimers = {};

    // 変更のあったテーブルだけを読み直す。続けて届いた通知は1回にまとめる
    const onTableChanged = table => {
      clearTimeout(changeTimers[table]);
      changeTimers[table] = setTimeout(() => fetchAll([table]), 150);
    };

    const connect = () => {
      if (disposed) return;
      const sock = ws = new WebSocket(REALTIME_URL);

      sock.onopen = () => {
        Object.keys(TABLE_PATHS).forEach(table => {
          sock.send(JSON.stringify({
            topic: `realtime:public:${table}`,
            event: "phx_join",
            payload: { config: { broadcast: { self: false }, presence: { key: "" }, postgres_changes: [{ event: "*", schema: "public", table }] } },
            ref: String(ref++)
          }));
        });
        if (opened) fetchAll();
        opened = true;
        // 20秒ごとに生存確認。前回の返事がなければ切れているとみなしてつなぎ直す
        waitingReply = false;
        heartbeatTimer = setInterval(() => {
          if (waitingReply) { sock.close(); return; }
          waitingReply = true;
          sock.send(JSON.stringify({ topic: "phoenix", event: "heartbeat", payload: {}, ref: String(ref++) }));
        }, 20000);
      };

      sock.onmessage = e => {
        try {
          const msg = JSON.parse(e.data);
          if (msg.topic === "phoenix") { waitingReply = false; return; }
          if (msg.event === "postgres_changes" || (msg.payload && msg.payload.data && msg.payload.data.type)) {
            const table = msg.payload?.data?.table || String(msg.topic || "").split(":").pop();
            if (TABLE_PATHS[table]) onTableChanged(table); else fetchAll();
          }
        } catch {}
      };

      sock.onclose = () => {
        clearInterval(heartbeatTimer);
        if (!disposed) { clearTimeout(reconnectTimer); reconnectTimer = setTimeout(connect, 3000); }
      };

      sock.onerror = () => sock.close();
    };

    connect();

    // 別のアプリから戻ったとき・電波が戻ったときに最新を読み直す（裏にいる間は通知が届かないため）
    const refresh = () => { if (document.visibilityState === "visible") fetchAll(); };
    document.addEventListener("visibilitychange", refresh);
    window.addEventListener("online", refresh);

    return () => {
      disposed = true;
      document.removeEventListener("visibilitychange", refresh);
      window.removeEventListener("online", refresh);
      Object.values(changeTimers).forEach(clearTimeout);
      clearInterval(heartbeatTimer);
      clearTimeout(reconnectTimer);
      if (ws) ws.close();
    };
  }, [me, fetchAll]);

  // 開いているゴミ箱が空になったら（全部復元・すべて削除）、ゴミ箱のタブも消えるので元のタブに戻る
  const trashCount = { "task-trash": trash.length, "posts-trash": postsTrash.length, "exp-trash": expTrash.length }[tab];
  useEffect(() => { if (trashCount === 0) setTab(TRASH_PARENT[tab]); }, [tab, trashCount]);

  // スワイプで移ったタブがタブ一覧の外に隠れていたら、見える位置まで動かす
  const tabBarRef = useRef(null);
  useEffect(() => {
    const bar = tabBarRef.current, btn = bar?.querySelector("[aria-current]");
    if (!btn) return;
    const b = bar.getBoundingClientRect(), t = btn.getBoundingClientRect();
    if (t.left < b.left || t.right > b.right) bar.scrollBy({ left: t.left - b.left - (b.width - t.width) / 2, behavior: "smooth" });
  }, [tab, me]);

  const handleSelectUser = name => {
    setMe(name);
    localStorage.setItem(ME_KEY, name);
  };

  const handleLogout = () => {
    setMe(null);
    localStorage.removeItem(ME_KEY);
  };

  const tasksUnread = me ? tasks.filter(t => !t.done && t.created_by && t.created_by !== me && !(t.read_by||[]).includes(me)).length : 0;
  const postsUnread = me && tab !== "posts" ? posts.filter(p => !(p.read_by||[]).includes(me)).length : 0;

  if (!me) return <UserSelect onSelect={handleSelectUser} />;

  const tabStyle = v => ({
    background: "none", border: "none", cursor: "pointer", fontSize: 14, padding: "10px 14px",
    color: tab === v ? "#111" : "#bbb",
    borderBottom: tab === v ? "2px solid #111" : "2px solid transparent",
    fontFamily: "inherit", fontWeight: tab === v ? 600 : 400, marginBottom: -1, position: "relative"
  });

  return (
    <SwipeHandler tab={tab} setTab={setTab}>
      <div style={{ maxWidth: 480, margin: "0 auto", padding: "0 20px" }}>
        <div style={{ padding: "28px 0 0", display: "flex", justifyContent: "space-between", alignItems: "flex-end" }}>
          <div style={{ fontSize: 20, fontWeight: 700, color: "#111" }}>タスク水洋一 <span style={{fontSize:10, color:"#4caf50"}}>v4.1</span></div>
          <button onClick={handleLogout} style={{ background: "none", border: "1px solid #e0e0e0", borderRadius: 20, fontSize: 11, color: "#aaa", padding: "3px 10px", cursor: "pointer", display: "flex", alignItems: "center", gap: 6, fontFamily: "inherit" }}>
            <div style={{ width: 16, height: 16, borderRadius: "50%", background: me === "はやて" ? "#a8c8f0" : "#f4a7b9", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 9, fontWeight: 700, color: "#555" }}>{me[0]}</div>
            {me}
          </button>
        </div>

        {(() => {
          const TABS = [
            ["tasks","タスク",tasksUnread,"#a8c8f0"],
            ["task-trash","🗑️",trash.length,"#a8c8f0"],
            ["posts","つぶやき",postsUnread,"#f4a7b9"],
            ["posts-trash","🗑️",postsTrash.length,"#f4a7b9"],
            ["money","お金",0,"#a8d5ba"],
            ["exp-trash","🗑️",expTrash.length,"#a8d5ba"],
            ["stocks","ストック",stocks.filter(s => s.quantity <= s.min_quantity).length,"#c3b1e1"],
            ["requests","要望",0,"#f9d89c"],
          ].filter(([v, , count]) => !TRASH_PARENT[v] || count > 0); // ゴミ箱は、消したものがあるときだけ出す
          return (
            <div style={{ marginTop: 12, marginBottom: 20 }}>
              <div ref={tabBarRef} data-noswipe style={{ display: "flex", gap: 5, overflowX: "auto", paddingTop: 3, paddingBottom: 2 }}>
                {TABS.map(([v, l, badge, color]) => {
                  const isActive = tab === v;
                  const isTrash = v.includes("trash");
                  return (
                    <button key={v} aria-current={isActive ? "page" : undefined} onClick={() => setTab(v)} style={{
                      border: "none", cursor: "pointer", fontFamily: "inherit",
                      fontSize: isTrash ? 12 : 13,
                      padding: isTrash ? "5px 6px" : "6px 11px",
                      borderRadius: 20,
                      background: isActive ? color : `${color}33`,
                      color: isActive ? "#fff" : "#666",
                      fontWeight: isActive ? 600 : 400,
                      flexShrink: 0,
                      position: "relative",
                      transition: "all 0.2s",
                      marginRight: isTrash ? 3 : 0
                    }}>
                      {l}
                      {badge > 0 && <span style={{ position: "absolute", top: -2, right: -2, background: isTrash ? "#bbb" : "#e05", color: "#fff", borderRadius: 10, fontSize: 8, padding: "1px 4px", fontWeight: 700 }}>{badge}</span>}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })()}

        {loadError && (
          <div style={{ background: "#fff4f4", border: "1px solid #ffd6d6", borderRadius: 10, padding: "8px 12px", marginBottom: 16, fontSize: 12, color: "#c03", display: "flex", alignItems: "center", gap: 8 }}>
            <span style={{ flex: 1 }}>⚠️ データを読み込めませんでした。表示が古いか空になっている可能性があります。</span>
            <button onClick={() => fetchAll()} style={{ background: "none", border: "1px solid #f0b0b0", borderRadius: 8, fontSize: 11, color: "#c03", padding: "3px 10px", cursor: "pointer", fontFamily: "inherit", flexShrink: 0 }}>再読み込み</button>
          </div>
        )}

        {!loaded && !loadError ? <div style={{ textAlign: "center", padding: "60px 0", color: "#ccc", fontSize: 13 }}>読み込み中…</div> : <>
        <ErrorBoundary key={tab}>
        {tab === "tasks" && <TasksTab me={me} tasks={tasks} setTasks={setTasks} setTrash={setTrash} seen={seen} markSeen={markSeen} categories={categories} setCategories={setCategories} fetchAll={() => fetchAll(["tasks"])} />}
        {tab === "task-trash" && <TrashTab trash={trash} setTrash={setTrash} fetchAll={() => fetchAll(["tasks"])} />}
        {tab === "posts" && <PostsTab me={me} posts={posts} setPosts={setPosts} setPostsTrash={setPostsTrash} seen={seen} markSeen={markSeen} fetchAll={() => fetchAll(["posts"])} />}
        {tab === "posts-trash" && <PostsTrashTab postsTrash={postsTrash} setPostsTrash={setPostsTrash} fetchAll={() => fetchAll(["posts"])} />}
        {tab === "money" && <MoneyTab me={me} expenses={expenses} setExpenses={setExpenses} setExpTrash={setExpTrash} fetchAll={() => fetchAll(["expenses"])} />}
        {tab === "exp-trash" && <ExpTrashTab expTrash={expTrash} setExpTrash={setExpTrash} setExpenses={setExpenses} fetchAll={() => fetchAll(["expenses"])} />}
        {tab === "stocks" && <StockTab me={me} stocks={stocks} setStocks={setStocks} ready={stocksReady} tasks={tasks} fetchStocks={() => fetchAll(["stocks"])} fetchTasks={() => fetchAll(["tasks"])} />}
        {tab === "requests" && <RequestsTab requests={requests} setRequests={setRequests} fetchAll={() => fetchAll(["requests"])} />}
        </ErrorBoundary>
        </>}

        <div style={{ marginTop: 32, fontSize: 12, color: "#ccc", textAlign: "center", paddingBottom: 40 }}>
          ログイン中: {me} · リアルタイム自動更新
        </div>
      </div>
    </SwipeHandler>
  );
}
