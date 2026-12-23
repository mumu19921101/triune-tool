// Triune Tool 聊天室畫面（規格 v3）：主控討論室＋三位分視窗，像一般 AI 聊天一樣用。
import { h, api, post, readToken, getToken, fileUrl, avatar } from '/v2/lib.js';

const $ = (id) => document.getElementById(id);
const NAME = { claude: 'Claude', codex: 'GPT', antigravity: 'Anti', director: '你', system: '系統' };
const SEATS = ['claude', 'codex', 'antigravity'];
const MEDIA_IMG = /\.(png|jpe?g|webp|gif|svg)$/i;
const MEDIA_VID = /\.(mp4|webm|mov|m4v)$/i;
const coarse = () => matchMedia('(pointer: coarse)').matches;
readToken();

let S = null; // 伺服器狀態
let project = localStorage.getItem('r_project') || '';
let win = localStorage.getItem('r_win') || 'main';
let msgs = []; let rev = null;
let attach = []; // { path, name, uploading, thumb }
let lastOk = null;

// ---------- 小工具 ----------
function toast(text, bad = false) {
  const t = h('div', { class: `toast${bad ? ' bad' : ''}`, role: 'status', text });
  document.body.append(t); setTimeout(() => t.remove(), bad ? 6000 : 3200);
}
const hhmm = (iso) => { const d = new Date(iso); return d.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false }); };
const dayOf = (iso) => new Date(iso).toLocaleDateString('zh-TW', { month: 'long', day: 'numeric', weekday: 'short' });
const wan = (n) => (n >= 10000 ? `${(n / 10000).toFixed(n >= 100000 ? 0 : 1)} 萬` : `${n}`);
const winMeta = (id) => S?.windows?.find((w) => w.id === id);
const isSeatWin = (id = win) => SEATS.includes(id);
const seen = (id) => Number(localStorage.getItem(`r_seen:${project}:${id}`) || 0);
const markSeen = (id, n) => localStorage.setItem(`r_seen:${project}:${id}`, String(n));

// 簡單、安全的 Markdown（先轉義再套格式）。
function md(src) {
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  // Codex 的原始引用標記（:codex-file-citation{…}）看不懂，先拿掉（舊訊息也適用）。
  const blocks = []; let s = String(src || '').replace(/:codex-file-citation\{[^}]*\}/g, '').replace(/```[\w-]*\n?([\s\S]*?)```/g, (_, c) => { blocks.push(c); return `\u0000${blocks.length - 1}\u0000`; });
  s = esc(s);
  const cells = (l) => l.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
  const isSep = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l);
  const inline = (t) => t.replace(/`([^`]+)`/g, '<code>$1</code>').replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>')
    .replace(/(^|[\s（(])(https?:\/\/[^\s<）)]+)/g, '$1<a href="$2" target="_blank" rel="noopener">$2</a>');
  const out = []; let list = null;
  const flush = () => { if (list) { out.push(`<${list.t}>${list.items.map((i) => `<li>${inline(i)}</li>`).join('')}</${list.t}>`); list = null; } };
  let para = [];
  const flushP = () => { if (para.length) { out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; } };
  const lines = s.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]; let m;
    // 表格：| a | b | 下一行是 |---|---|
    if (/^\s*\|.*\|\s*$/.test(line) && i + 1 < lines.length && isSep(lines[i + 1])) {
      flushP(); flush();
      const head = cells(line); const rows = []; i += 2;
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) rows.push(cells(lines[i++]));
      i--;
      out.push(`<div class="r-table"><table><thead><tr>${head.map((c) => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${rows.map((r) => `<tr>${head.map((_, j) => `<td>${inline(r[j] ?? '')}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
      continue;
    }
    if ((m = line.match(/^\s*[-*・]\s+(.*)/))) { flushP(); if (list?.t !== 'ul') { flush(); list = { t: 'ul', items: [] }; } list.items.push(m[1]); continue; }
    if ((m = line.match(/^\s*\d+[.)、]\s+(.*)/))) { flushP(); if (list?.t !== 'ol') { flush(); list = { t: 'ol', items: [] }; } list.items.push(m[1]); continue; }
    flush();
    if ((m = line.match(/^#{1,6}\s+(.*)/))) { flushP(); out.push(`<h4>${inline(m[1])}</h4>`); continue; }
    if ((m = line.match(/^\u0000(\d+)\u0000$/))) { flushP(); out.push(`<pre><code>${esc(blocks[m[1]])}</code></pre>`); continue; }
    if (!line.trim()) { flushP(); continue; }
    para.push(line);
  }
  flushP(); flush();
  const div = document.createElement('div'); div.className = 'r-text';
  div.innerHTML = out.join('').replace(/\u0000(\d+)\u0000/g, (_, i) => `<code>${esc(blocks[i])}</code>`);
  return div;
}

function media(files) {
  const imgs = files.filter((f) => MEDIA_IMG.test(f.path)); const vids = files.filter((f) => MEDIA_VID.test(f.path));
  const rest = files.filter((f) => !MEDIA_IMG.test(f.path) && !MEDIA_VID.test(f.path));
  return [
    imgs.length || vids.length ? h('div', { class: 'r-media' },
      ...vids.slice(0, 3).map((f) => h('video', { src: fileUrl(f.path), controls: true, preload: 'metadata', playsinline: true, title: f.name })),
      ...imgs.slice(0, 8).map((f, i) => h('img', { src: fileUrl(f.path), alt: f.name, title: f.name, loading: 'lazy', onclick: () => lightbox(imgs, i) }))) : null,
    rest.length ? h('div', { class: 'r-files' }, ...rest.slice(0, 12).map((f) => h('button', { class: 'r-file', title: f.path, onclick: () => openFile(f) }, `📄 ${f.name}`))) : null,
  ];
}
// 頁內燈箱：不跳出新視窗（手機加到主畫面的 App 也不會被帶到瀏覽器）。左右切換、Esc 關閉。
function lightbox(list, i) {
  const f = list[i]; const many = list.length > 1;
  const nav = (d) => lightbox(list, (i + d + list.length) % list.length);
  dialog(h('div', { class: 'r-light' },
    h('img', { src: fileUrl(f.path), alt: f.name }),
    h('div', { class: 'bar' }, many ? h('button', { 'aria-label': '上一張', onclick: () => nav(-1) }, '‹') : null,
      h('span', { text: `${f.name}${many ? `（${i + 1}／${list.length}）` : ''}` }),
      many ? h('button', { 'aria-label': '下一張', onclick: () => nav(1) }, '›') : null,
      h('button', { onclick: () => copyText(f.path, '已複製路徑') }, '複製路徑'))));
  dlg.classList.add('r-lightdlg');
  dlg.onkeydown = many ? (e) => { if (e.key === 'ArrowLeft') nav(-1); if (e.key === 'ArrowRight') nav(1); } : null;
}
async function copyText(t, msg = '已複製') { try { await navigator.clipboard.writeText(t); toast(msg); } catch { toast('瀏覽器不讓複製，請手動選取', true); } }
const TEXT_FILE = /\.(md|txt|json|srt|vtt|log|csv|html|css|js|mjs|py|ps1)$/i;
// 文字檔直接在頁面裡看（遠端手機也讀得到）；其他檔案顯示位置。
async function openFile(f) {
  if (MEDIA_IMG.test(f.path)) { lightbox([f], 0); return; }
  if (!TEXT_FILE.test(f.path)) {
    dialog(h('h3', { text: f.name }), h('p', { text: '這種檔案沒辦法在這裡預覽，檔案在這裡（在主機電腦上用檔案總管打開）：' }), h('div', { class: 'pre', text: f.path }),
      acts(h('button', { onclick: () => copyText(f.path, '已複製路徑') }, '複製路徑')));
    return;
  }
  dialog(h('h3', { text: f.name }), h('p', { text: '讀取中…' }), null);
  try {
    const r = await api(`/api/file?path=${encodeURIComponent(f.path)}`);
    const body = /\.md$/i.test(f.path) ? md(r.text) : h('div', { class: 'pre r-filetext', text: r.text });
    dialog(h('h3', { text: f.name }), h('small', { class: 'r-path', text: f.path }), body,
      acts(h('button', { onclick: () => copyText(r.text, '已複製內容') }, '複製內容'), h('button', { onclick: () => copyText(f.path, '已複製路徑') }, '複製路徑')));
  } catch (e) { dialog(h('h3', { text: f.name }), h('p', { class: 'r-err', text: `讀不到：${e.message}` }), h('div', { class: 'pre', text: f.path }), null); }
}

// ---------- 對話框 ----------
const dlg = $('dlg');
dlg.addEventListener('close', () => { dlg.classList.remove('r-lightdlg'); dlg.onkeydown = null; });
// 關閉方式：右上角 ✕、點視窗外面、Esc。打過字還沒存的話先問，不會默默把字丟掉。
let dlgInit = new Map();
const dlgFields = () => [...dlg.querySelectorAll('textarea, input[type=text]')];
const dlgDirty = () => dlgFields().some((el) => el.value !== (dlgInit.has(el) ? dlgInit.get(el) : el.defaultValue));
function tryCloseDlg() {
  if (!dlg.open) return;
  if (!dlgDirty()) { dlg.close(); return; }
  if (dlg.querySelector('.r-discard')) return;
  const bar = h('div', { class: 'r-discard' }, h('span', { text: '有未儲存的修改，要放棄嗎？' }),
    h('button', { onclick: () => bar.remove() }, '繼續編輯'),
    h('button', { class: 'danger', onclick: () => dlg.close() }, '放棄修改'));
  dlg.querySelector('.r-xwrap').after(bar);
  bar.scrollIntoView({ block: 'nearest' });
}
dlg.addEventListener('cancel', (e) => { if (dlgDirty()) { e.preventDefault(); tryCloseDlg(); } });
// 只有「按下去和放開都在視窗外」才算點外面（在視窗裡拖曳選字、放開時滑到外面不會誤關）。
const outside = (e) => { const r = dlg.getBoundingClientRect(); return e.target === dlg && (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom); };
let downOut = false;
dlg.addEventListener('pointerdown', (e) => { downOut = outside(e); });
dlg.addEventListener('click', (e) => { if (downOut && outside(e)) tryCloseDlg(); downOut = false; });
function dialog(...kids) {
  dlg.classList.remove('r-lightdlg'); dlg.onkeydown = null;
  const x = h('div', { class: 'r-xwrap' }, h('button', { class: 'r-x', 'aria-label': '關閉', title: '關閉', onclick: tryCloseDlg }, '✕'));
  dlg.replaceChildren(x, ...kids.filter((k) => k != null && k !== false));
  dlgInit = new Map(dlgFields().map((el) => [el, el.value]));
  if (!dlg.open) dlg.showModal();
}
const closeBtn = (t = '取消') => h('button', { onclick: () => dlg.close() }, t);
const acts = (...b) => h('div', { class: 'acts' }, ...b);
function askText(title, desc, { value = '', placeholder = '', ok = '確定', multiline = false } = {}) {
  return new Promise((done) => {
    const inp = multiline ? h('textarea', { placeholder }) : h('input', { type: 'text', placeholder });
    inp.value = value;
    const go = () => { const v = inp.value; dlg.close(); done(v); };
    inp.addEventListener('keydown', (e) => { if (!multiline && e.key === 'Enter' && !e.isComposing) { e.preventDefault(); go(); } });
    dialog(h('h3', { text: title }), desc ? h('p', { text: desc }) : null, inp, acts(h('button', { onclick: () => { dlg.close(); done(null); } }, '取消'), h('button', { class: 'primary', onclick: go }, ok)));
    setTimeout(() => inp.focus(), 30);
  });
}

// ---------- 讀狀態 ----------
// 同一時間只跑一個；跑的途中又被要求「立刻更新」（例如切換專案），就在這次結束後馬上再跑一次。
let ticking = false; let again = false;
async function tick(force = false) {
  if (ticking) { if (force) again = true; return; } ticking = true;
  const askP = project; const askW = win;
  try {
    const q = new URLSearchParams({ project: project || '', win, ...(force || rev == null ? {} : { rev }) });
    const s = await api(`/api/r/state?${q}`);
    // 等回應的期間使用者切換了專案或視窗：這份是舊資料，丟掉，不能把畫面蓋回去。
    if (project !== askP || win !== askW) { again = true; return; }
    online();
    S = s;
    if (s.project !== project) { project = s.project || ''; localStorage.setItem('r_project', project); rev = null; }
    if (project && !s.win) { // 視窗不存在（例如換了專案）：回到第一個主控
      const first = s.windows?.[0]?.id; if (first && first !== win) { win = first; localStorage.setItem('r_win', win); rev = null; again = true; return; }
    }
    if (!envProj || envProj !== project) loadEnv(true);
    if (s.win?.messages) { msgs = s.win.messages; rev = s.win.rev; renderMsgs(); markSeen(win, msgs.length); }
    else if (s.win) rev = s.win.rev;
    notifyDone(s);
    renderSide(); renderTop(); renderHint();
    if (!project || !s.windows?.length) renderEmpty();
  } catch (e) { if (project === askP && win === askW) offline(e); } finally { ticking = false; if (again) { again = false; tick(true); } }
}
// 桌面通知：某個視窗從「回答中」變成回答完，而你沒在看那個視窗（切到別的視窗、別的分頁或縮小）時，跳一則通知。
let busyBefore = { project: null, set: new Set() };
function notifyDone(s) {
  const now = new Set((s.windows || []).filter((w) => w.busy).map((w) => w.id));
  const prev = busyBefore.project === project ? busyBefore.set : now;
  busyBefore = { project, set: now };
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  for (const id of prev) {
    if (now.has(id) || (id === win && !document.hidden)) continue;
    const w = (s.windows || []).find((x) => x.id === id); if (!w) continue;
    try {
      const n = new Notification('Triune Tool：回答完了', { body: `${w.kind === 'seat' ? `${w.title} 的分視窗` : w.title}有新的回覆`, icon: '/v2/img/icon-192.png?v=2', tag: `tri-${project}-${id}` });
      const pj = project; n.onclick = () => { window.focus(); if (pj === project) go(id); n.close(); };
    } catch {}
  }
}
function online() {
  lastOk = new Date();
  if (document.body.classList.contains('offline')) { document.body.classList.remove('offline'); toast('已重新連上'); }
  if ($('banner').dataset.kind === 'offline') { $('banner').hidden = true; $('banner').dataset.kind = ''; }
}
function offline(e) {
  if (e.status === 401) { banner('存取碼不對：請用桌面的「Triune Tool」捷徑重新開啟。'); return; }
  if (e.status) { toast(e.message, true); return; }
  document.body.classList.add('offline');
  banner(`連不上 Triune Tool（畫面停在 ${lastOk ? hhmm(lastOk.toISOString()) : '—'}）。請確認主機電腦開著、Triune Tool 視窗開著${S?.remote ? '、這台裝置的 Tailscale 已打開' : ''}。`, 'offline');
}
function banner(text, kind = '') { const b = $('banner'); b.textContent = text; b.dataset.kind = kind; b.className = 'r-banner'; b.hidden = false; }

// ---------- 左欄：像一般 AI 聊天 App，專案和對話直接列出來 ----------
let menuEl = null;
function closeMenu() { menuEl?.remove(); menuEl = null; }
document.addEventListener('click', (e) => { if (menuEl && !menuEl.contains(e.target)) closeMenu(); }, true);
function moreBtn(label, items) {
  return h('button', { class: 'r-more', title: '更多', 'aria-label': `${label} 的更多動作`, onclick: (e) => {
    e.stopPropagation(); const open = menuEl?.dataset.for === label; closeMenu(); if (open) return;
    const r = e.currentTarget.getBoundingClientRect();
    menuEl = h('div', { class: 'r-menu', role: 'menu', 'data-for': label, style: `top:${Math.min(r.bottom + 4, innerHeight - 130)}px;left:${Math.min(r.left, innerWidth - 190)}px` },
      ...items.map(([t, fn, bad]) => h('button', { role: 'menuitem', class: bad ? 'bad' : '', onclick: () => { closeMenu(); fn(); } }, t)));
    document.body.append(menuEl);
  } }, '⋯');
}
function confirmBox(title, desc, ok, fn) {
  dialog(h('h3', { text: title }), h('p', { text: desc }), acts(closeBtn(), h('button', { class: 'danger', onclick: async () => { dlg.close(); try { await fn(); } catch (e) { toast(e.message, true); } } }, ok)));
}
// 左欄和工具列只在內容真的變了才重畫，不然手機上按到一半按鈕被換掉，會像按了沒反應。
let sideKey = ''; let topKey = '';
function renderSide() {
  const nav = $('wins');
  const key = JSON.stringify([project, win, S.projects, S.trash, S.models, (S.windows || []).map((w) => [w.id, w.title, w.kind, w.busy, w.mode, w.perm, w.count, seen(w.id)])]);
  if (key === sideKey) return; sideKey = key;
  const item = (w) => {
    const n = w.id === win ? 0 : Math.max(0, w.count - seen(w.id));
    const icon = w.kind === 'seat' ? avatar(w.id, 'sm') : h('span', { class: 'r-mainicon', text: '💬' });
    const sub = w.busy ? '回答中…' : w.kind === 'seat' ? `${LEVEL_NAME[levelOf(w)]}・${S.models?.[w.id] || ''}` : `${LEVEL_NAME[levelOf(w)]}模式`;
    const menu = w.kind === 'main'
      ? [['改名', () => renameMain(w)], ['刪除', () => confirmBox(`刪除「${w.title}」？`, '會移到左下角的垃圾桶，對話內容都還在，隨時可以還原。', '移到垃圾桶', async () => { await post('/api/r/main/trash', { project, win: w.id }); if (w.id === win) { win = ''; rev = null; } toast(`已把「${w.title}」移到垃圾桶`); tick(true); }), true]]
      : [['清空對話', () => confirmBox(`清空 ${w.title} 的分視窗？`, '畫面會變成全新的對話。舊對話會另存一份在專案資料夾裡，不會真的丟掉。', '清空', async () => { await post('/api/r/seat/clear', { project, win: w.id }); rev = null; toast('已清空'); tick(true); }), true]];
    return h('div', { class: `r-win${w.id === win ? ' on' : ''}` },
      h('button', { class: 'r-winbtn', onclick: () => go(w.id), ondblclick: () => w.kind === 'main' && renameMain(w) },
        icon, h('span', { class: 't' }, h('b', { text: w.title }), h('small', { text: sub })), w.busy ? h('span', { class: 'dot', title: '回答中' }) : null, n ? h('span', { class: 'n', text: n > 99 ? '99+' : n }) : null),
      moreBtn(`${project}/${w.id}`, menu));
  };
  const projRow = (p) => {
    const cur = p.id === project;
    return h('div', { class: `r-proj${cur ? ' on' : ''}` },
      h('button', { class: 'r-projbtn', 'aria-expanded': String(cur), onclick: () => switchProject(p.id) }, h('span', { class: 'car', text: cur ? '▾' : '▸' }), h('b', { text: p.title || p.id })),
      moreBtn(p.id, [['刪除專案', () => confirmBox(`刪除專案「${p.title}」？`, '會移到左下角的垃圾桶。專案資料夾和所有對話都不會被刪掉，隨時可以還原。', '移到垃圾桶', async () => { await post('/api/r/project/trash', { id: p.id }); if (cur) { project = ''; win = ''; rev = null; } toast(`已把「${p.title}」移到垃圾桶`); tick(true); }), true]]));
  };
  const mains = (S.windows || []).filter((w) => w.kind === 'main'); const seats = (S.windows || []).filter((w) => w.kind === 'seat');
  const list = S.projects.slice().reverse();
  nav.replaceChildren(
    h('div', { class: 'r-group', text: '專案' }),
    ...(list.length ? [] : [h('div', { class: 'r-none', text: '還沒有專案，按上面「＋ 新專案」。' })]),
    ...list.flatMap((p) => p.id !== project ? [projRow(p)] : [projRow(p), h('div', { class: 'r-sub' },
      ...mains.map(item), h('button', { class: 'r-add', onclick: newMain }, '＋ 新增主控'),
      h('div', { class: 'r-group sm', text: '分視窗（一對一）' }), ...seats.map(item))]));
  const nTrash = (S.trash?.projects.length || 0) + (S.trash?.mains.length || 0);
  $('trashBtn').textContent = nTrash ? `🗑 垃圾桶（${nTrash}）` : '🗑 垃圾桶';
}
function switchProject(id) {
  if (id === project) return;
  project = id; localStorage.setItem('r_project', project);
  win = localStorage.getItem(`r_win:${project}`) || 'main'; rev = null; msgs = []; nodes = new Map(); $('msgs').replaceChildren();
  attach.forEach(dropThumb); attach = []; renderChips(); // 附件屬於原本的專案，換專案就清掉，避免送錯地方
  tick(true);
}
$('trashBtn').onclick = openTrash;
// 垃圾桶：還原，或永久刪除（刪掉的是對話紀錄；專案資料夾裡的素材與成果檔案不會被刪）。
function openTrash() {
  const t = S?.trash || { projects: [], mains: [] };
  const when = (iso) => `${dayOf(iso)} ${hhmm(iso)} 刪除`;
  const redo = () => { tick(true).then(() => openTrash()); };
  const del = (label, desc, fn) => confirmBox(`永久刪除「${label}」？`, desc, '永久刪除', async () => { await fn(); toast(`已永久刪除「${label}」`); redo(); });
  const row = (label, sub, restore, destroy, desc) => h('div', { class: 'r-trashrow' }, h('span', {}, h('b', { text: label }), h('small', { text: sub })),
    h('button', { onclick: async () => { try { await restore(); toast(`已還原「${label}」`); redo(); } catch (e) { toast(e.message, true); } } }, '還原'),
    S.remote ? null : h('button', { class: 'danger', onclick: () => del(label, desc, destroy) }, '永久刪除'));
  const mainDesc = '這個主控的對話紀錄會直接刪掉，無法還原。';
  const projDesc = '這個專案的對話、共享記憶和設定會直接刪掉，無法還原。專案資料夾裡的素材與成果檔案不會被刪，要清的話請自己到檔案總管處理。';
  const all = [...t.mains.map((m) => () => post('/api/r/main/destroy', { project, win: m.id })), ...t.projects.map((p) => () => post('/api/r/project/destroy', { id: p.id }))];
  dialog(h('h3', { text: '垃圾桶' }), h('p', { text: S.remote ? '刪除的專案和主控都在這裡，按「還原」就回來了。永久刪除要在主機電腦上操作。' : '刪除的專案和主控都在這裡，按「還原」就回來了；「永久刪除」之後就救不回來。' }),
    t.mains.length ? h('div', { class: 'r-group', text: '這個專案刪掉的主控' }) : null, ...t.mains.map((m) => row(m.title, `${when(m.trashed_at)}・${m.count} 則訊息`, () => post('/api/r/main/restore', { project, win: m.id }), () => post('/api/r/main/destroy', { project, win: m.id }), mainDesc)),
    t.projects.length ? h('div', { class: 'r-group', text: '刪掉的專案' }) : null, ...t.projects.map((p) => row(p.title || p.id, when(p.trashed_at), () => post('/api/r/project/restore', { id: p.id }), () => post('/api/r/project/destroy', { id: p.id }), projDesc)),
    !all.length ? h('p', { text: '垃圾桶是空的。' }) : null,
    acts(all.length > 1 && !S.remote ? h('button', { class: 'danger', onclick: () => confirmBox(`清空垃圾桶（${all.length} 項）？`, '裡面所有主控與專案的對話、記憶都會直接刪掉，無法還原。專案資料夾裡的素材與成果檔案不會被刪。', '全部永久刪除', async () => { let n = 0; for (const f of all) { try { await f(); n++; } catch (e) { toast(e.message, true); } } toast(`已永久刪除 ${n} 項`); redo(); }) }, '清空垃圾桶') : null));
}
function go(id) { if (id === win) { closeSide(); return; } win = id; localStorage.setItem('r_win', win); localStorage.setItem(`r_win:${project}`, win); rev = null; msgs = []; nodes = new Map(); $('msgs').replaceChildren(); closeSide(); tick(true); if (!coarse()) $('input').focus({ preventScroll: true }); }
async function newMain() {
  const t = await askText('新增主控', '這個主控要討論什麼？可以留空，之後雙擊名稱可以改。例如：企劃、剪輯、官網。', { placeholder: '例如：剪輯討論', ok: '建立' });
  if (t === null) return;
  try { const m = await post('/api/r/main', { project, title: t }); go(m.id); } catch (e) { toast(e.message, true); }
}
async function renameMain(w) {
  const t = await askText('改主控名稱', '', { value: w.title, ok: '儲存' });
  if (t === null) return;
  try { await post('/api/r/main/rename', { project, win: w.id, title: t }); tick(true); } catch (e) { toast(e.message, true); }
}
async function newProject() {
  const t = await askText('新增專案', '只要取個名字就好，例如「焙茶新品廣告」。', { placeholder: '專案名稱', ok: '建立' });
  if (t === null) return;
  if (!t.trim()) { toast('請輸入專案名稱', true); return; }
  try { const p = await post('/api/r/project', { title: t.trim() }); project = p.id; win = p.main.id; localStorage.setItem('r_project', project); localStorage.setItem('r_win', win); rev = null; closeSide(); tick(true); toast(`已建立「${p.title}」`); }
  catch (e) { toast(e.message, true); }
}
$('newProj').onclick = newProject;

// ---------- 上方工具列 ----------
function seg(options, cur, onPick, cls = '') {
  return h('span', { class: 'r-seg' }, ...options.map(([v, label, tip]) => h('button', { class: `${v === cur ? 'on' : ''} ${v === cur && v === cls ? 'exec' : ''}`.trim(), title: tip, 'aria-pressed': String(v === cur), onclick: () => v !== cur && onPick(v) }, label)));
}
function renderTop() {
  const w = winMeta(win); const st = S.settings;
  $('winTitle').textContent = !project ? 'Triune Tool' : w ? (w.kind === 'seat' ? `${w.title} 的分視窗` : w.title) : '';
  $('winSub').textContent = !project ? '' : (S.projects.find((p) => p.id === project)?.title || '') + (w?.kind === 'seat' ? '・一對一，直接說就好' : w ? '・群組討論，用 @ 點名' : '');
  const tools = $('tools');
  if (!project || !w) { tools.replaceChildren(); $('tools2').replaceChildren(); topKey = ''; return; }
  const key = JSON.stringify([project, win, w.mode, w.perm, S.settings, S.memPending, S.memJob, S.models, S.dirs?.join('|'), S.output, S.win?.usage, S.win?.threshold, window.innerWidth < 900]);
  if (key === topKey) return; topKey = key;
  const mode = w.mode;
  const usage = S.win?.usage || 0; const th = S.win?.threshold || st.threshold; const pct = Math.min(100, Math.round((usage / th) * 100));
  const grp = (cls, ...k) => h('div', { class: `r-tgrp ${cls}` }, ...k.filter(Boolean));
  const answerSeg = w.kind === 'main' ? seg([['parallel', '平行', '被點名的人各自獨立回答，不參考彼此的意見'], ['review', '互評', '回答你的同時，看另外兩位上一次的意見，表態同意或不同意（每位一則，額度不變）']], st.answer, (v) => setSetting({ answer: v }, v === 'review' ? '已切到互評：回答你的同時，會對另外兩位的意見表態' : '已切到平行：各自獨立回答')) : null;
  tools.replaceChildren(grp('', levelSeg(w)), grp('r-right',
    seg([['on', '記憶開', '三位共用這個專案的筆記本，所有視窗互通'], ['off', '記憶關', '每個視窗各自獨立，不共用筆記本']], st.memory ? 'on' : 'off', (v) => setSetting({ memory: v === 'on' }, v === 'on' ? '記憶已開啟：三位共用專案筆記本' : '記憶已關閉：每個視窗各自獨立')),
    h('button', { class: `r-chip r-gear${S.memPending || S.memJob === 'done' ? ' alert' : ''}`, title: `記憶設定：查看、修改、整理記憶${S.memPending ? `（${S.memPending} 則待審）` : S.memJob === 'running' ? '・整理中' : S.memJob === 'done' ? '・整理好了' : ''}`, 'aria-label': '記憶設定', onclick: openMemory }, '📒', S.memPending || S.memJob === 'done' ? h('i', { class: 'dot' }) : null),
  ));
  $('tools2').replaceChildren(grp('', h('button', { class: 'r-chip r-modelchip', title: '看或更換三位使用的模型與推理強度', onclick: () => openModels() }, w.kind === 'seat' ? (S.models?.[win] || '模型') : '模型'), answerSeg),
    grp('r-right', h('button', { class: 'r-chip', title: `輸出：${S.output || ''}\n來源：${S.dirs?.length ? S.dirs.join('、') : '還沒設定'}`, onclick: openDirs }, '📁 輸出／來源'),
    h('button', { class: 'r-chip r-usage', title: `這個視窗的對話量約 ${usage.toLocaleString()} token；到 ${wan(th)} 會自動摘要。點一下可以調整或立即摘要。`, onclick: openSummary },
      h('span', { class: 'bar' }, h('i', { class: pct > 85 ? 'red' : pct > 60 ? 'amber' : '', style: `width:${Math.max(2, pct)}%` })))));
  // 手機、平板用短的提示字，避免折行被切掉。
  const narrowScr = window.innerWidth < 900;
  input.placeholder = w.kind === 'seat' ? (narrowScr ? `跟 ${NAME[win]} 說…` : `直接跟 ${NAME[win]} 說要做什麼…（可以貼圖、拖檔案）`) : (narrowScr ? '輸入訊息，@ 點名' : '輸入訊息…（@claude、@gpt、@anti 點名，@all 三位一起）');
}
// 「討論｜動手｜全開」三段按鈕（每個視窗各自）：存的仍是 mode（plan/exec）＋ perm（normal/full）。
const LEVEL_TIP = { plan: '只看、只討論，不會改任何檔案（回答後會檢查，有檔案被改就警告）', exec: '可以做東西、新增或修改檔案；會擋刪除、搬移檔案，以及改原始素材和可讀資料夾', full: '什麼都能做，包括刪除、搬移檔案和改原始素材；只擋扣款、扣點數' };
const LEVEL_NAME = { plan: '討論', exec: '動手', full: '全開' };
function levelOf(w) { return w.mode !== 'exec' ? 'plan' : w.perm === 'full' ? 'full' : 'exec'; }
function levelSeg(w) {
  const cur = levelOf(w);
  const el = seg(['plan', 'exec', 'full'].map((v) => [v, LEVEL_NAME[v], LEVEL_TIP[v]]), cur, (v) => setSetting({ win, mode: v === 'plan' ? 'plan' : 'exec', perm: v === 'full' ? 'full' : 'normal' },
    v === 'plan' ? '已切到討論：只討論，不改檔案' : v === 'exec' ? '已切到動手：可以做東西，會擋刪除和改原始素材' : '已切到全開：什麼都能做，只擋扣款、扣點數'), 'exec');
  if (cur === 'full') el.classList.add('perm-full');
  return el;
}
function setPerm(perm) { return setSetting({ win, perm }, perm === 'full' ? '已切到全開' : '已切回動手'); }
function renderPermBar() {
  const bar = $('permBar'); const w = project && winMeta(win);
  const on = !!w && w.perm === 'full' && w.mode === 'exec';
  bar.hidden = !on; if (!on) return;
  if (bar.dataset.k === win) return; bar.dataset.k = win;
  bar.replaceChildren(h('span', { text: '⚠ 權限全開中：AI 可以刪除、搬移檔案，也能改原始素材（扣款、扣點數仍會擋下）' }), h('button', { onclick: () => setPerm('normal') }, '切回動手'));
}
async function setSetting(b, msg) { try { await post('/api/r/settings', { project, ...b }); toast(msg); tick(true); } catch (e) { toast(e.message, true); } }

// ---------- 模型：清單從三位各自的程式讀出來，不寫死 ----------
async function openModels(refresh = false) {
  let c;
  try { c = await api(`/api/r/models${refresh ? '?refresh=1' : ''}`); } catch (e) { toast(e.message, true); return; }
  const ZH = { none: '不思考', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高', ultra: '極限', persistent: '持續' };
  const rows = SEATS.map((k) => {
    const info = c.seats[k] || { options: [] }; const cur = c.choice[k] || ''; const curEff = c.effort[k] || '';
    const anti = k === 'antigravity';
    // Anti 的「模型」是分組後的名字，實際型號在強度裡（例如 Gemini 4 Neon ＋ 高 = gemini-4-neon-high）。
    const optOf = (id) => info.options.find((o) => o.id === id || o.efforts?.some((e) => e.model === id));
    const curOpt = cur ? optOf(cur) : null;
    const curKey = curOpt ? curOpt.id : cur;
    const name = (id) => optOf(id)?.label || id;
    const defLabel = `預設 ${c.defName?.[k] || ''}`.trim();
    const opts = [['', defLabel], ...info.options.map((o) => [o.id, o.label])];
    if (cur && !curOpt) opts.push([cur, cur]);
    opts.push(['__custom', '自己輸入…']);
    const sel = h('select', { 'aria-label': `${NAME[k]} 的模型` }, ...opts.map(([v, t]) => h('option', { value: v, text: t }))); sel.value = curKey;
    // 強度清單：依目前選的模型；沒選模型時用預設模型的清單。
    // Anti：選到「有分強度的型號」時，強度就是換型號；預設模型或沒分強度的模型，改用 Anti 程式本身的 --effort 清單。
    const famMode = anti && Boolean(curOpt?.efforts?.length);
    const effList = (key) => { if (anti) return famMode ? curOpt.efforts : (info.efforts || []); const o = key ? optOf(key) : (k === 'claude' ? { efforts: info.efforts || [] } : k === 'codex' ? optOf(info.default) : null); return o?.efforts || []; };
    const list = effList(curKey);
    const effDef = `預設 ${ZH[c.defEffort?.[k]] || c.defEffort?.[k] || ''}`.trim();
    const curEffKey = famMode ? (curOpt.efforts.find((e) => e.model === cur)?.id || '') : curEff;
    const eopts = famMode ? list.map((e) => [e.id, e.label]) : [['', effDef], ...list.map((e) => [e.id, e.label])];
    const esel = h('select', { 'aria-label': `${NAME[k]} 的推理強度`, title: '推理強度：越高想得越久、答得越仔細，也越耗額度' }, ...eopts.map(([v, t]) => h('option', { value: v, text: t })));
    esel.value = curEffKey; esel.hidden = eopts.length < 2;
    const save = async (model, effort, msg) => { try { await post('/api/r/model', { seat: k, model, effort }); toast(msg); tick(true); openModels(); } catch (e) { toast(e.message, true); } };
    const inp = h('input', { type: 'text', placeholder: '輸入模型名稱，例如 gpt-7-sol' });
    const custom = h('div', { class: 'row', hidden: true }, inp, h('button', { onclick: () => inp.value.trim() && save(inp.value.trim(), '', `${NAME[k]} 改用 ${inp.value.trim()}`) }, '套用'));
    sel.onchange = () => {
      const v = sel.value; custom.hidden = v !== '__custom';
      if (v === '__custom') { inp.focus(); return; }
      if (!v) { save('', famMode ? '' : curEff, `${NAME[k]} 改回預設模型，下次回答生效`); return; }
      const o = optOf(v); const effs = o?.efforts || [];
      if (anti && effs.length) { const pick = effs.find((e) => e.id === curEffKey) || effs.find((e) => e.id === 'high') || effs[0]; save(pick.model, '', `${NAME[k]} 改用 ${pick.modelLabel}，下次回答生效`); return; }
      const keep = (anti ? info.efforts || [] : effs).some((e) => e.id === curEff) ? curEff : '';
      save(v, keep, `${NAME[k]} 改用 ${o?.label || v}${keep ? `・${ZH[keep] || keep}` : ''}，下次回答生效${curEff && !keep ? '；這個模型不支援原本的強度，改回預設' : ''}`);
    };
    esel.onchange = () => {
      const v = esel.value;
      if (famMode) { const e = curOpt.efforts.find((x) => x.id === v); if (e) save(e.model, '', `${NAME[k]} 改用 ${e.modelLabel}，下次回答生效`); return; }
      save(cur, v, `${NAME[k]} 的強度改成 ${v ? ZH[v] || v : '預設'}，下次回答生效`);
    };
    const used = anti && !cur ? c.last.antigravity_default : c.last[k];
    return h('div', { class: 'r-modelrow' }, h('div', { class: 'row' }, avatar(k, 'sm'), h('b', { text: NAME[k] }), sel, esel), custom,
      h('small', { text: `清單來源：${info.source || '—'}${used ? `・上次實際使用：${used}` : ''}` }));
  });
  dialog(h('h3', { text: '三位使用的模型與推理強度' }),
    h('p', { text: '模型和強度的清單都是從三位各自的程式讀出來的，更新或改名後按「重新讀取清單」就會出現，不用改程式。左邊選模型，右邊選推理強度（低／中／高…）：越高想得越久、答得越仔細，也越耗額度。從下一次回答開始生效，所有專案共用；每則回覆旁邊會標出實際用的模型和強度。' }),
    ...rows, acts(h('button', { onclick: () => openModels(true) }, '重新讀取清單')));
}

// ---------- 記憶：管理員、整理、待審、歷史版本 ----------
let memPoll = 0;
async function openMemory() {
  let M;
  try { M = await api(`/api/r/memory?project=${project}`); } catch (e) { toast(e.message, true); return; }
  const reopen = () => openMemory();
  const call = async (url, body, msg) => { try { await post(url, { project, ...body }); if (msg) toast(msg); tick(true); reopen(); } catch (e) { toast(e.message, true); } };
  const keeper = h('select', { 'aria-label': '記憶管理員' }, ...SEATS.map((k) => h('option', { value: k, text: NAME[k] }))); keeper.value = M.keeper;
  keeper.onchange = () => call('/api/r/settings', { memKeeper: keeper.value }, `記憶管理員改成 ${NAME[keeper.value]}`);
  const policy = seg([['direct', '直接寫入', '三位要記的事會直接寫進記憶'], ['review', '先給我審核', '三位要記的事先放進「待審」，你按採用才會寫進去']], M.review ? 'review' : 'direct',
    (v) => call('/api/r/settings', { memReview: v === 'review' }, v === 'review' ? '之後三位要記的事，會先等你審核' : '之後三位要記的事會直接寫入'));
  const K = NAME[M.keeper];

  // 待審
  const pend = M.pending.length ? h('div', { class: 'r-memsec' }, h('h4', { text: `待審（${M.pending.length}）：三位想記下的事，採用了才會寫進記憶` }),
    ...M.pending.map((p) => h('div', { class: 'r-pend' }, h('span', { text: p.full ? `（${NAME[p.seat]} 想整份改寫記憶，${p.text.length} 字）` : p.text.replace(/^-\s*/, '') }),
      p.full ? h('button', { onclick: () => dialog(h('h3', { text: `${NAME[p.seat]} 想改成這樣` }), h('div', { class: 'pre', text: p.text }), acts(h('button', { onclick: reopen }, '返回'))) }, '看內容') : null,
      h('button', { class: 'primary', onclick: () => call('/api/r/memory/pending', { ids: [p.id], accept: true }, '已採用') }, '採用'),
      h('button', { onclick: () => call('/api/r/memory/pending', { ids: [p.id], accept: false }, '已丟掉') }, '丟掉'))),
    acts(h('button', { onclick: () => call('/api/r/memory/pending', { ids: 'all', accept: false }, '待審全部丟掉') }, '全部丟掉'), h('button', { class: 'primary', onclick: () => call('/api/r/memory/pending', { ids: 'all', accept: true }, '待審全部採用') }, '全部採用'))) : null;

  // 整理：進行中、完成（提案）、失敗
  let tidy;
  if (M.job?.status === 'running') {
    tidy = h('div', { class: 'r-memsec' }, h('p', { class: 'r-think', text: `${NAME[M.job.seat]} 正在整理記憶…（通常 1～2 分鐘，整理好會出現在這裡，可以先關掉視窗）` }));
    // 只查進度，不重開視窗；整理完才更新。你正在打字的話，只換掉這一塊，不會洗掉你打的字。
    const my = ++memPoll; let typed = false; dlg.addEventListener('input', () => { if (my === memPoll) typed = true; });
    const poll = async () => {
      if (my !== memPoll || !dlg.open) return;
      let j = null; try { j = (await api(`/api/r/memory?project=${project}`)).job; } catch {}
      if (my !== memPoll || !dlg.open) return;
      if (j?.status === 'running') { setTimeout(poll, 3000); return; }
      if (typed) tidy.replaceChildren(h('p', { text: '整理好了。' }), h('button', { class: 'primary', onclick: reopen }, '查看整理結果'));
      else reopen();
    };
    setTimeout(poll, 3000);
  } else if (M.proposal) {
    const pt = h('textarea', { 'aria-label': '整理後的記憶' }); pt.value = M.proposal.text;
    tidy = h('div', { class: 'r-memsec hl' }, h('h4', { text: `${NAME[M.proposal.seat]} 整理好了（${M.proposal.base.length} 字 → ${M.proposal.text.length} 字）。看過沒問題再按「套用」，舊版會自動備份。` }), pt,
      h('details', {}, h('summary', { text: '對照整理前的內容' }), h('div', { class: 'pre', text: M.proposal.base })),
      acts(h('button', { onclick: () => call('/api/r/memory/discard', {}, '已放棄這次整理') }, '放棄'), h('button', { class: 'primary', onclick: () => call('/api/r/memory/apply', { text: pt.value }, '已換成整理後的記憶（舊版在歷史版本裡）') }, '套用這個版本')));
  } else {
    const note = h('input', { type: 'text', placeholder: '整理時的特別要求（可留空），例如：把剪輯相關的放一起' });
    tidy = h('div', { class: 'r-memsec' }, M.job?.status === 'error' ? h('p', { class: 'r-err', text: `上次整理沒有完成：${M.job.error}` }) : null,
      h('div', { class: 'row' }, note, h('button', { class: 'primary', disabled: !M.text.trim(), onclick: () => call('/api/r/memory/tidy', { seat: M.keeper, note: note.value }, `${K} 開始整理記憶`) }, `請 ${K} 整理記憶`)),
      h('small', { text: `會合併重複、刪掉過時的、依主題分段。整理好先給你看，你按「套用」才會換掉。${M.text.length > 6000 ? `目前記憶 ${M.text.length} 字，偏長，建議整理。` : ''}` }));
  }

  // 歷史版本
  const hist = M.history.length ? h('details', { class: 'r-memsec' }, h('summary', { text: `歷史版本（${M.history.length}）：整份改寫前自動備份` }),
    ...M.history.map((n) => { const label = (() => { const m = n.match(/^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)/); return m ? new Date(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6])).toLocaleString('zh-TW', { hour12: false }) : n; })();
      return h('div', { class: 'r-pend' }, h('span', { text: label }),
        h('button', { onclick: async () => { try { const v = await api(`/api/r/memory/version?project=${project}&name=${encodeURIComponent(n)}`); dialog(h('h3', { text: `${label} 的記憶` }), h('div', { class: 'pre', text: v.text }), acts(h('button', { onclick: reopen }, '返回'), h('button', { class: 'primary', onclick: () => call('/api/r/memory/restore', { name: n }, '已還原這個版本') }, '還原這個版本'))); } catch (e) { toast(e.message, true); } } }, '看內容'));
    })) : null;

  const ta = h('textarea', { 'aria-label': '共享記憶內容' }); ta.value = M.text;
  dialog(h('h3', { text: '共享記憶（這個專案的筆記本）' }),
    h('p', { text: `${S.settings.memory ? '記憶是「開」：三位每次回答前都會先讀這份。' : '記憶是「關」：這份暫時不會被讀取，也不會新增。'}可以直接刪改，也可以交給管理員整理。` }),
    h('div', { class: 'row' }, h('span', { text: '記憶管理員' }), keeper, h('span', { text: '新記憶' }), policy),
    pend, tidy,
    h('h4', { text: '目前的記憶' }), ta, hist,
    acts(h('button', { class: 'primary', onclick: async () => { try { await post('/api/r/memory', { project, text: ta.value }); toast('記憶已儲存（舊版在歷史版本裡）'); reopen(); } catch (e) { toast(e.message, true); } } }, '儲存修改')));
}
async function openSummary() {
  const st = S.settings; let cur = '';
  try { cur = (await api(`/api/r/summary?project=${project}&win=${win}`)).text; } catch {}
  const th = h('select', {}, h('option', { value: 200000, text: '20 萬' }), h('option', { value: 400000, text: '40 萬' })); th.value = st.threshold;
  const who = h('select', {}, ...SEATS.map((k) => h('option', { value: k, text: NAME[k] }))); who.value = st.summarizer;
  th.onchange = () => setSetting({ threshold: Number(th.value) }, `自動摘要門檻改成 ${wan(Number(th.value))}`);
  who.onchange = () => setSetting({ summarizer: who.value }, `之後由 ${NAME[who.value]} 做摘要`);
  dialog(h('h3', { text: '摘要' }),
    h('p', { text: `這個視窗目前的對話量約 ${(S.win?.usage || 0).toLocaleString()} token。每次有人回答都要重讀整段對話，對話越長越耗額度；到門檻時會自動把舊對話壓縮成摘要（保留最近幾則原文）。` }),
    h('div', { class: 'row' }, h('span', { text: '自動摘要門檻' }), th),
    h('div', { class: 'row' }, h('span', { text: '由誰摘要' }), who),
    cur ? h('details', {}, h('summary', { text: '看目前的摘要' }), h('div', { class: 'pre', text: cur })) : h('p', { text: '這個視窗還沒有摘要。' }),
    acts(h('button', { class: 'primary', onclick: async () => { try { await post('/api/r/summarize', { project, win, seat: who.value }); dlg.close(); toast(`${NAME[who.value]} 開始整理摘要`); setTimeout(() => tick(true), 600); } catch (e) { toast(e.message, true); } } }, '立即摘要')));
}

// ---------- 訊息 ----------
let nodes = new Map();
function nearBottom() { const el = $('msgs'); return el.scrollHeight - el.scrollTop - el.clientHeight < 120; }
function renderMsgs() {
  const el = $('msgs'); const stick = nearBottom() || !el.dataset.win || el.dataset.win !== `${project}/${win}`;
  el.dataset.win = `${project}/${win}`;
  if (!msgs.length) { el.replaceChildren(emptyWin()); updateToBottom(); return; }
  // 沒變的訊息沿用原本的元素：播放中的影片不會被打斷。
  const out = []; let day = ''; const next = new Map();
  for (const m of msgs) {
    const d = dayOf(m.ts); if (d !== day) { day = d; out.push(h('div', { class: 'r-notice' }, h('span', { class: 'tm', text: d }))); }
    const sig = [m.status, (m.text || '').length, m.files?.length || 0, m.memory, m.summary ? 1 : 0].join('|');
    const old = nodes.get(m.id);
    const node = old && old.sig === sig ? old.el : msgEl(m);
    next.set(m.id, { sig, el: node }); out.push(node);
  }
  nodes = next;
  el.replaceChildren(...out);
  if (stick) el.scrollTop = el.scrollHeight;
  updateToBottom();
}
// 往上捲時出現「↓」，一鍵回到最新。
function updateToBottom() {
  const el = $('msgs'); const b = $('toBottom');
  const show = el.scrollHeight - el.scrollTop - el.clientHeight > 300;
  b.hidden = !show; if (show) b.style.bottom = `${$('composer').offsetHeight + 12}px`;
}
$('msgs').addEventListener('scroll', updateToBottom, { passive: true });
$('toBottom').onclick = () => $('msgs').scrollTo({ top: $('msgs').scrollHeight, behavior: 'smooth' });
function msgEl(m) {
  if (m.who === 'system') {
    return h('div', { class: 'r-notice' }, h('div', { class: 'in' },
      h('div', { class: 'row' }, m.from ? avatar(m.from, 'sm') : null, m.status === 'running' ? h('span', { class: 'r-think', text: m.text }) : h('span', { class: m.kind === 'error' || m.status === 'error' ? 'r-err' : '', text: m.text }),
        m.link ? h('button', { class: 'r-chip r-small', onclick: () => go(m.link) }, `到 ${NAME[m.link] || ''} 的分視窗 →`) : null, h('span', { class: 'tm', text: hhmm(m.ts) })),
      ...(m.files?.length ? media(m.files) : []),
      m.summary ? h('details', {}, h('summary', { text: '看摘要內容' }), md(m.summary)) : null));
  }
  if (m.who === 'director') {
    return h('div', { class: 'r-m me' }, h('div', { class: 'body' },
      h('div', { class: 'who' }, m.note ? h('span', { class: 'r-tag', text: m.note }) : null, h('b', { text: S.user?.name || '你' }), h('span', { text: hhmm(m.ts) })),
      h('div', { class: 'bubble' }, m.text ? md(m.text) : null, ...(m.files?.length ? media(m.files) : [])),
      m.text ? h('div', { class: 'r-acts' }, h('button', { title: '複製這則', onclick: () => copyText(m.text) }, '複製')) : null));
  }
  const body = [];
  if (m.status === 'running') {
    const sec = Math.round((Date.now() - new Date(m.ts)) / 1000);
    body.push(h('div', { class: 'r-think' }, `${m.round === 2 ? '正在看你和另外兩位的意見' : '思考中'}…`, h('span', { class: 'r-sec', 'data-ts': m.ts, text: secText(sec) }),
      h('button', { class: 'r-stopbtn', title: `停止 ${NAME[m.who]} 這次的回答`, onclick: async (e) => { const b = e.currentTarget; b.disabled = true; try { await post('/api/r/stop', { project, win, seat: m.who }); toast(`已停止 ${NAME[m.who]}`); tick(true); } catch (err) { b.disabled = false; toast(err.message, true); } } }, '⏹ 停止')));
  } else if (m.status === 'error') body.push(h('div', { class: 'r-err', text: m.text }));
  else {
    if (m.handoff) body.push(h('details', { class: 'r-hand' }, h('summary', { text: '從主控帶過來的交接摘要' }), md(m.handoff)));
    body.push(md(m.text));
    if (m.files?.length) body.push(h('div', { class: 'r-small', style: 'padding:6px 0 0;color:var(--muted)', text: `這次改動了 ${m.files.length} 個檔案（已另存一份在 _versions）` }), ...media(m.files));
    body.push(h('div', { class: 'r-acts' }, h('button', { title: '複製這則回覆', onclick: () => copyText(m.text) }, '複製'),
      h('button', { title: '把這則的重點寫進共享記憶', onclick: () => rememberMsg(m) }, '記住這則'),
      isSeatWin() ? null : h('button', { title: '把這則交給其中一位，到它的分視窗動手做', onclick: () => dispatchMsg(m) }, '派到分視窗')));
  }
  return h('div', { class: 'r-m' }, avatar(m.who), h('div', { class: 'body' },
    h('div', { class: 'who' }, h('b', { text: NAME[m.who] || m.who }), m.round === 2 ? h('span', { class: 'r-tag review', text: '互評' }) : null,
      m.memory === 'pending' ? h('span', { class: 'r-tag mem', text: '記憶待審' }) : m.memory ? h('span', { class: 'r-tag mem', text: '已寫入記憶' }) : null,
      m.model ? h('span', { class: 'r-model', title: '這則回覆實際使用的模型與推理強度', text: `${m.model}${m.effort ? `・${{ none: '不思考', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高', ultra: '極限', persistent: '持續' }[m.effort] || m.effort}` : ''}` }) : null, h('span', { text: hhmm(m.ts) })), ...body));
}
const ALIAS_OF = { claude: 'claude', codex: 'gpt', antigravity: 'anti' };
async function rememberMsg(m) {
  const t = await askText('記住這則', '先刪成重點再存（每行一件事），存進這個專案的共享記憶，三位之後回答前都會讀到。', { value: m.text.slice(0, 800), multiline: true, ok: '記住' });
  if (t === null || !t.trim()) return;
  try { const r = await post('/api/r/memory/append', { project, text: t }); toast(`已寫進記憶（${r.n} 條）`); tick(true); } catch (e) { toast(e.message, true); }
}
function dispatchMsg(m) {
  const inp = h('input', { type: 'text', placeholder: '要它做什麼？可留空，例如：照這個方案做出第一版' });
  const pick = (k) => {
    const ex = m.text.length > 600 ? `${m.text.slice(0, 600)}…` : m.text;
    input.value = `@${ALIAS_OF[k]} ${inp.value.trim() || '請依照下面這則去做'}\n\n（參考 ${NAME[m.who]} 的回覆）\n${ex}\n@去分視窗`;
    dlg.close(); autosize(); renderHint(); input.focus(); toast('已放進輸入框，確認內容後按送出');
  };
  dialog(h('h3', { text: '派到分視窗' }), h('p', { text: `把 ${NAME[m.who]} 的這則交給誰去做？會先放進輸入框讓你確認，按送出後它會帶著這裡的討論摘要到自己的分視窗開工。` }), inp,
    acts(...SEATS.map((k) => h('button', { class: 'primary', onclick: () => pick(k) }, avatar(k, 'sm'), ` ${NAME[k]}`)), closeBtn()));
  setTimeout(() => inp.focus(), 30);
}
function emptyWin() {
  if (isSeatWin()) return h('div', { class: 'r-empty' }, avatar(win), h('h2', { text: `${NAME[win]} 的分視窗` }),
    h('div', { text: '這裡是你和它一對一工作的地方，直接打字交代就好，不用 @。' }),
    h('div', { class: 'eg' }, '也可以在主控說 ', h('code', { text: `@${win === 'codex' ? 'gpt' : win === 'antigravity' ? 'anti' : 'claude'} 去做○○ @去分視窗` }), '，它會帶著討論摘要過來開工。'));
  return h('div', { class: 'r-empty' }, h('h2', { text: '在這裡說你想做什麼' }),
    h('div', { text: '三位 AI 都在這個討論室，用 @ 點名誰回答：' }),
    h('div', { class: 'eg' }, h('code', { text: '@all 我要做一支 15 秒的焙茶新品廣告，大家有什麼想法？' }), h('br'),
      h('code', { text: '@claude 腳本你來寫一版' }), '　', h('code', { text: '@anti @gpt 看一下這張圖哪裡要改' }), h('br'),
      h('code', { text: '@gpt 去做字卡動畫 @去分視窗' }), '　← 派到它的分視窗開工', h('br'),
      '可以貼截圖、拖檔案進來，或按輸入框左邊的 ＋'));
}
function renderEmpty() {
  const el = $('msgs');
  // 已經是同一個空白頁就不重畫，正在打的專案名稱才不會被清掉。
  const kind = !S.projects.length || !project ? 'welcome' : 'nomain';
  if (el.dataset.win === `empty:${kind}` && el.firstChild) return;
  if (kind === 'welcome') {
    const inp = h('input', { type: 'text', placeholder: '例如：焙茶新品廣告' });
    const make = async () => { const t = inp.value.trim(); if (!t) { inp.focus(); return; } try { const p = await post('/api/r/project', { title: t }); project = p.id; win = p.main.id; localStorage.setItem('r_project', project); localStorage.setItem('r_win', win); rev = null; tick(true); } catch (e) { toast(e.message, true); } };
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) make(); });
    el.replaceChildren(h('div', { class: 'r-empty' }, h('h2', { text: '歡迎使用 Triune Tool' }), h('div', { text: '先替你的工作取個專案名稱：' }), inp, h('br'), h('button', { class: 'big', onclick: make }, '建立專案')));
    el.dataset.win = 'empty:welcome'; return;
  }
  el.replaceChildren(h('div', { class: 'r-empty' }, h('h2', { text: '先新增一個主控' }), h('div', { text: '主控是三位 AI 和你一起討論的地方。' }), h('button', { class: 'big', onclick: newMain }, '＋ 新增主控')));
  el.dataset.win = 'empty:nomain';
}

// ---------- 輸入框 ----------
const input = $('input');
const AT = [['claude', 'Claude', '點名 Claude'], ['gpt', 'GPT', '點名 GPT（Codex）'], ['anti', 'Anti', '點名 Anti（Antigravity）'], ['all', '三位一起', '三位一起回答'], ['去分視窗', '去分視窗', '讓被點名的人到自己的視窗開工']];
let atSel = 0;
function atQuery() { const v = input.value.slice(0, input.selectionStart); const m = v.match(/@([^\s@]*)$/); return m ? m[1].toLowerCase() : null; }
function renderAt() {
  const q = atQuery(); const pop = $('atpop');
  if (q === null || isSeatWin()) { pop.hidden = true; return; }
  const opts = AT.filter(([k, l]) => k.startsWith(q) || l.toLowerCase().startsWith(q));
  if (!opts.length) { pop.hidden = true; return; }
  atSel = Math.min(atSel, opts.length - 1);
  pop.replaceChildren(...opts.map(([k, l, d], i) => h('button', { class: i === atSel ? 'on' : '', onmousedown: (e) => { e.preventDefault(); pickAt(k); } },
    SEATS.includes({ claude: 'claude', gpt: 'codex', anti: 'antigravity' }[k]) ? avatar({ claude: 'claude', gpt: 'codex', anti: 'antigravity' }[k], 'sm') : h('span', { class: 'r-mainicon', text: k === 'all' ? '👥' : '↪' }), `@${k}`, h('small', { text: d }))));
  pop.hidden = false; pop.dataset.opts = JSON.stringify(opts.map((o) => o[0]));
}
function pickAt(k) {
  const pos = input.selectionStart; const before = input.value.slice(0, pos).replace(/@([^\s@]*)$/, `@${k} `);
  input.value = before + input.value.slice(pos); input.selectionStart = input.selectionEnd = before.length;
  $('atpop').hidden = true; input.focus(); renderHint(); autosize();
}
function mentions(text) {
  const al = { claude: 'claude', c: 'claude', 克勞德: 'claude', gpt: 'codex', codex: 'codex', anti: 'antigravity', antigravity: 'antigravity', agy: 'antigravity' };
  const to = new Set(); let gone = false;
  for (const m of text.matchAll(/@([^\s@，,。：:！!？?、]+)/g)) { const w = m[1].toLowerCase(); if (['all', '三方', '全部', '大家', '三位'].includes(w)) SEATS.forEach((s) => to.add(s)); else if (['去分視窗', '分視窗'].includes(w)) gone = true; else if (al[w]) to.add(al[w]); }
  return { to: SEATS.filter((s) => to.has(s)), go: gone };
}
function renderHint() {
  renderPermBar();
  const hint = $('hint'); const send = $('sendBtn');
  if (!project || !winMeta(win)) { hint.textContent = ''; return; }
  const w = winMeta(win); const text = input.value;
  hint.className = 'r-hint'; send.classList.remove('quiet');
  if (w.kind === 'seat') { hint.replaceChildren(`直接說就好，${NAME[win]} 會回答。`, h('b', { text: { plan: '討論模式：只討論，不改檔案', exec: '動手模式：可以做東西、改檔案', full: '全開：什麼都能做' }[levelOf(w)] }), '。', coarse() ? '' : ' Enter 送出，Shift+Enter 換行。'); return; }
  const m = mentions(text);
  if (!text.trim()) { hint.textContent = `要 @ 一位才會有人回答，或用 @all 請三位一起回答。${coarse() ? '' : 'Enter 送出，Shift+Enter 換行。'}`; return; }
  if (!m.to.length) { hint.className = 'r-hint warn'; hint.textContent = '沒有 @ 任何人：這則只會留在對話裡，沒有人會回答。'; send.classList.add('quiet'); return; }
  const names = m.to.map((k) => NAME[k]).join('、');
  if (m.go) hint.replaceChildren('會把工作派給 ', h('b', { text: names }), '：先整理這裡的討論摘要，帶到各自的分視窗開工。');
  else hint.replaceChildren('會由 ', h('b', { text: names }), ' 回答', (m.to.length > 1 || S.settings.answer === 'review') ? `（${S.settings.answer === 'review' ? '互評：回答你，也對另外兩位的意見表態' : '平行：各自獨立回答'}）` : '', w.mode === 'exec' ? `・${LEVEL_NAME[levelOf(w)]}模式，可以動檔案` : '', '。');
  if (w.mode === 'exec' && m.to.length > 1 && !m.go) { hint.className = 'r-hint warn'; hint.append(`⚠ ${m.to.length} 位會同時在同一個專案改檔案，可能互相蓋掉。`); }
}
function autosize() { input.style.height = 'auto'; input.style.height = `${Math.min(input.scrollHeight, window.innerHeight * 0.4)}px`; }
input.addEventListener('input', () => { atSel = 0; renderAt(); renderHint(); autosize(); });
input.addEventListener('click', renderAt);
input.addEventListener('blur', () => setTimeout(() => { $('atpop').hidden = true; }, 150));
input.addEventListener('keydown', (e) => {
  const pop = $('atpop');
  if (!pop.hidden) {
    const opts = JSON.parse(pop.dataset.opts || '[]');
    if (e.key === 'ArrowDown') { e.preventDefault(); atSel = (atSel + 1) % opts.length; renderAt(); return; }
    if (e.key === 'ArrowUp') { e.preventDefault(); atSel = (atSel - 1 + opts.length) % opts.length; renderAt(); return; }
    if ((e.key === 'Enter' || e.key === 'Tab') && !e.isComposing) { e.preventDefault(); pickAt(opts[atSel]); return; }
    if (e.key === 'Escape') { pop.hidden = true; return; }
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !coarse()) { e.preventDefault(); submit(); }
});
$('sendBtn').onclick = submit;
async function submit() {
  if (!project || !winMeta(win)) return;
  if (attach.some((a) => a.uploading)) { toast('檔案還在上傳，等一下再送出'); return; }
  const text = input.value.trim(); const files = attach.map((a) => ({ path: a.path, name: a.name }));
  if (!text && !files.length) return;
  $('sendBtn').disabled = true;
  try {
    const r = await post('/api/r/send', { project, win, text, files });
    input.value = ''; attach.forEach(dropThumb); attach = []; renderChips(); autosize(); renderHint();
    if (r.note) toast(r.note);
    rev = null; await tick(true); $('msgs').scrollTop = $('msgs').scrollHeight;
  } catch (e) { toast(e.message, true); } finally { $('sendBtn').disabled = false; input.focus({ preventScroll: true }); }
}

// ---------- 附件：上傳、貼上、拖拉、引用專案檔案 ----------
function renderChips() {
  $('chips').replaceChildren(...attach.map((a, i) => h('span', { class: 'c', title: a.path || a.name },
    a.thumb ? h('img', { src: a.thumb, alt: '' }) : h('span', { text: MEDIA_VID.test(a.name) ? '🎬' : '📄' }),
    h('span', { text: a.uploading ? `上傳中… ${a.name}` : a.name }),
    h('button', { 'aria-label': `移除 ${a.name}`, onclick: () => { dropThumb(a); attach.splice(i, 1); renderChips(); } }, '✕'))));
}
// 貼上的縮圖是暫存在記憶體裡的網址，用完要釋放。
function dropThumb(a) { if (a.thumb?.startsWith('blob:')) { URL.revokeObjectURL(a.thumb); a.thumb = null; } }
async function upload(file) {
  if (!project) { toast('請先建立專案', true); return; }
  const a = { name: file.name || `貼上的圖片_${Date.now()}.png`, uploading: true, thumb: /^image\//.test(file.type) ? URL.createObjectURL(file) : null };
  attach.push(a); renderChips();
  try {
    const res = await fetch(`/api/r/upload?project=${encodeURIComponent(project)}&name=${encodeURIComponent(a.name)}`, { method: 'POST', body: file, headers: { 'X-Tri-Token': getToken(), 'X-Requested-With': 'tri' } });
    const j = await res.json(); if (!res.ok) throw new Error(j.error || '上傳失敗');
    a.path = j.path; a.name = j.name.split(/[\\/]/).pop(); a.uploading = false; renderChips();
  } catch (e) { dropThumb(a); const i = attach.indexOf(a); if (i >= 0) attach.splice(i, 1); renderChips(); toast(`${a.name}：${e.message}`, true); }
}
$('fileIn').onchange = (e) => { [...e.target.files].forEach(upload); e.target.value = ''; };
$('attachBtn').onclick = () => {
  if (!project) { toast('請先建立專案', true); return; }
  dialog(h('h3', { text: '附加檔案' }), h('p', { text: '也可以直接把檔案拖進視窗，或在輸入框按 Ctrl+V 貼上截圖。' }),
    acts(h('button', { onclick: () => { dlg.close(); $('fileIn').click(); } }, '📤 上傳檔案（手機可選相簿）'), h('button', { onclick: pickProjectFile }, '📄 引用專案裡的檔案'), h('button', { onclick: () => browseDir('', 'view') }, '🗂 從電腦裡選檔案'), closeBtn()));
};
// 輸出／來源：三位本來就能讀整台電腦。來源＝素材多半在哪（先找這裡），輸出＝成果放哪（每位一個資料夾）。
const SEAT_DIR = { claude: 'Claude', codex: 'GPT', antigravity: 'Anti' };
async function openDirs() {
  let p; try { p = await api(`/api/r/dirs?project=${project}`); } catch (e) { toast(e.message, true); return; }
  const run = async (url, body, msg) => { try { await post(url, { project, ...body }); toast(msg); tick(true); openDirs(); } catch (e) { toast(e.message, true); } };
  const srcRows = (list, scope) => (list.length ? list.map((d) => h('div', { class: 'r-trashrow' }, h('span', {}, h('b', { text: d })),
    h('button', { onclick: () => browseDir(d, 'view') }, '打開看看'),
    h('button', { onclick: () => run('/api/r/dirs/remove', { path: d, scope }, '已移除來源（三位還是讀得到，只是不會先去這裡找）') }, '移除')))
    : [h('p', { class: 'r-small', style: 'color:var(--muted)', text: '（還沒有）' })]);
  const inp = h('input', { type: 'text', placeholder: '或貼上路徑，例如 D:\\ 或 D:\\素材備份' });
  dialog(h('h3', { text: '輸出／來源' }),
    h('p', { text: '三位都能讀整台電腦。「來源」告訴它們素材多半在哪，先從那裡找，比較快也比較省額度；「輸出」是成果和紀錄放的地方。' }),
    h('h4', { text: '📤 輸出（這個專案）' }),
    h('div', { class: 'r-trashrow' }, h('span', {}, h('b', { text: p.output }), h('small', { text: `${p.outputDefault ? '預設位置・' : ''}裡面每位一個資料夾：${Object.values(SEAT_DIR).join('／')}，看過就丟的檔案放「暫存」` })),
      h('button', { onclick: () => browseDir(p.output, 'view') }, '打開看看'),
      h('button', { onclick: () => browseDir(p.outputDefault ? '' : p.output, 'output') }, '換位置'),
      p.outputDefault ? null : h('button', { onclick: () => run('/api/r/output', { path: '' }, '輸出改回預設位置') }, '改回預設')),
    h('h4', { text: '📌 來源（所有專案共用）' }), ...srcRows(p.shared, 'shared'),
    h('h4', { text: '📌 來源（只有這個專案）' }), ...srcRows(p.project, 'project'),
    h('div', { class: 'row' }, inp, h('button', { onclick: () => inp.value.trim() && run('/api/r/dirs/add', { path: inp.value, scope: 'shared' }, '已加入共用來源') }, '加為共用來源')),
    acts(h('button', { onclick: () => browseDir('', 'shared') }, '＋ 加共用來源'), h('button', { onclick: () => browseDir('', 'project') }, '＋ 加這個專案的來源'),
      h('button', { title: '資料夾有大變動時，重新整理給三位看的資料夾地圖', onclick: () => run('/api/r/dirs/map', {}, '資料夾地圖已更新') }, '重新整理地圖')));
}
// 看電腦裡的資料夾和檔案（遠端也能看）。mode：view＝看、output＝選輸出、shared／project＝選來源。
async function browseDir(p, mode = 'view') {
  let r; try { r = await api(`/api/r/browse?path=${encodeURIComponent(p)}`); } catch (e) { toast(e.message, true); return; }
  const go = (x) => browseDir(x, mode);
  const size = (n) => (n > 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.ceil(n / 1024)} KB`);
  let marks = [];
  if (!r.dir) { try { const pl = await api(`/api/r/dirs?project=${project}`); marks = [['📤 輸出資料夾', pl.output], ...[...pl.shared, ...pl.project].map((d) => [`📌 來源：${d}`, d])]; } catch {} }
  const take = (f) => { attach.push({ path: f.path, name: f.name, thumb: MEDIA_IMG.test(f.path) ? fileUrl(f.path) : null }); renderChips(); toast(`已附上「${f.name}」，送出訊息時三位就看得到`); };
  const list = h('div', { class: 'list' },
    ...(r.dir ? [h('button', { onclick: () => go(r.parent || '') }, h('span', { text: '⬆ 上一層' }))] : []),
    ...marks.map(([t, d]) => h('button', { onclick: () => go(d) }, h('span', { text: t }))),
    ...r.items.map((it) => h('button', { onclick: () => go(it.path) }, h('span', { text: `📁 ${it.name}` }))),
    ...(mode === 'view' ? r.files : []).map((f) => h('div', { class: 'r-filepick' },
      h('button', { class: 'name', title: '預覽', onclick: () => openFile(f) }, h('span', { text: `📄 ${f.name}` }), h('small', { text: size(f.size) })),
      h('button', { title: '附到訊息裡', onclick: () => take(f) }, '附上'))),
    ...(!r.items.length && !(mode === 'view' && r.files.length) && r.dir ? [h('div', { style: 'padding:12px;color:var(--muted)', text: '這裡是空的' })] : []));
  const pick = { output: ['設為輸出資料夾', '/api/r/output', {}, '輸出資料夾已更新'], shared: ['加為共用來源', '/api/r/dirs/add', { scope: 'shared' }, '已加入共用來源'], project: ['加為這個專案的來源', '/api/r/dirs/add', { scope: 'project' }, '已加入這個專案的來源'] }[mode];
  const set = (cfg) => async () => { try { await post(cfg[1], { project, path: r.dir, ...cfg[2] }); toast(cfg[3]); tick(true); openDirs(); } catch (e) { toast(e.message, true); } };
  const title = { view: '電腦裡的檔案', output: '選輸出資料夾', shared: '選來源資料夾', project: '選來源資料夾' }[mode];
  dialog(h('h3', { text: title }), h('p', { text: r.dir ? `目前在：${r.dir}` : '先選磁碟（系統資料夾不會列出來）：' }), list,
    acts(r.dir ? h('button', { onclick: () => copyText(r.dir, '已複製路徑') }, '複製路徑') : null,
      mode === 'view' && r.dir ? h('button', { onclick: set(['', '/api/r/dirs/add', { scope: 'shared' }, '已加入共用來源']) }, '設為來源') : null,
      mode === 'view' && r.dir && !/^[A-Za-z]:\\?$/.test(r.dir) ? h('button', { onclick: set(['', '/api/r/output', {}, '輸出資料夾已更新']) }, '設為輸出') : null,
      pick && r.dir && !(mode === 'output' && /^[A-Za-z]:\\?$/.test(r.dir)) ? h('button', { class: 'primary', onclick: set(pick) }, pick[0]) : null));
}
async function pickProjectFile() {
  const q = h('input', { type: 'search', placeholder: '搜尋檔名…' }); const list = h('div', { class: 'list' });
  const load = async () => { try { const r = await api(`/api/r/files?project=${project}&q=${encodeURIComponent(q.value)}`);
    list.replaceChildren(...(r.files.length ? r.files.map((f) => h('button', { onclick: () => { attach.push({ path: f.path, name: f.name, thumb: MEDIA_IMG.test(f.path) ? fileUrl(f.path) : null }); renderChips(); dlg.close(); input.focus(); } },
      h('span', { text: f.name }), h('small', { text: f.size > 1e6 ? `${(f.size / 1e6).toFixed(1)} MB` : `${Math.ceil(f.size / 1024)} KB` }))) : [h('div', { style: 'padding:12px;color:var(--muted)', text: '沒有符合的檔案' })])); } catch (e) { toast(e.message, true); } };
  let t; q.oninput = () => { clearTimeout(t); t = setTimeout(load, 250); };
  dialog(h('h3', { text: '引用專案裡的檔案' }), h('p', { text: '選了之後會附在訊息裡，三位都能直接讀到這個檔案（不會複製）。' }), q, list);
  load(); setTimeout(() => q.focus(), 30);
}
input.addEventListener('paste', (e) => { const fs = [...(e.clipboardData?.files || [])]; if (fs.length) { e.preventDefault(); fs.forEach(upload); } });
let dragN = 0;
window.addEventListener('dragenter', (e) => { if ([...(e.dataTransfer?.types || [])].includes('Files')) { dragN++; $('drop').hidden = false; } });
window.addEventListener('dragleave', () => { dragN = Math.max(0, dragN - 1); if (!dragN) $('drop').hidden = true; });
window.addEventListener('dragover', (e) => e.preventDefault());
window.addEventListener('drop', (e) => { e.preventDefault(); dragN = 0; $('drop').hidden = true; [...(e.dataTransfer?.files || [])].forEach(upload); });

// ---------- 三欄：列表｜聊天｜額度・設定 ----------
// 寬螢幕（≥1200）三欄並排，右欄可收起；中等寬度右欄從右邊滑出；手機／iPad 直拿用頂端「列表・聊天・設定」標籤切換（不用左右滑）。
const phone = () => window.innerWidth <= 900;
const wide = () => window.innerWidth >= 1200;
function setPane(p) {
  document.body.dataset.pane = p;
  document.querySelectorAll('#tabs button').forEach((b) => { const on = b.dataset.pane === p; b.classList.toggle('on', on); b.setAttribute('aria-selected', String(on)); });
  if (p === 'env') loadEnv(true);
  if (p === 'chat') requestAnimationFrame(updateToBottom);
}
document.querySelectorAll('#tabs button').forEach((b) => { b.onclick = () => setPane(b.dataset.pane); });
setPane('chat');
function syncBackdrop() { $('backdrop').hidden = !(document.body.classList.contains('envopen') && !phone() && !wide()); }
function envVisible() {
  if (phone()) return document.body.dataset.pane === 'env';
  if (wide()) return !document.body.classList.contains('envhide');
  return document.body.classList.contains('envopen');
}
function closeEnv() { if (phone()) setPane('chat'); else if (wide()) { document.body.classList.add('envhide'); localStorage.setItem('r_envhide', '1'); } else document.body.classList.remove('envopen'); syncBackdrop(); }
function toggleEnv() {
  if (envVisible()) { closeEnv(); return; }
  if (phone()) setPane('env');
  else if (wide()) { document.body.classList.remove('envhide'); localStorage.setItem('r_envhide', ''); }
  else document.body.classList.add('envopen');
  syncBackdrop(); loadEnv(true);
}
if (localStorage.getItem('r_envhide')) document.body.classList.add('envhide');
function closeSide() { if (phone() && document.body.dataset.pane === 'list') setPane('chat'); }
$('openSide').onclick = () => setPane('list');
$('closeSide').onclick = closeSide;
$('backdrop').onclick = () => { document.body.classList.remove('envopen'); syncBackdrop(); };
$('envBtn').onclick = toggleEnv;
$('envClose').onclick = closeEnv;
window.addEventListener('resize', syncBackdrop);
// Esc 關掉滑出的「額度・設定」（對話框本身就支援 Esc）。
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !dlg.open && document.body.classList.contains('envopen')) { document.body.classList.remove('envopen'); syncBackdrop(); } });

// 右欄內容：「你的名稱」只建一次（打字中不會被重畫洗掉），額度與其他區塊每分鐘更新一次（只在看得到時）。
let envAt = 0; let envProj = null; let envMe = null;
function meBox() {
  const nameIn = h('input', { type: 'text', maxlength: 20, value: S?.user?.custom ? S.user.name : '', placeholder: '例如：小明', 'aria-label': '你的名稱' });
  const saveName = async () => { try { const r = await post('/api/r/profile', { name: nameIn.value }); S.user = r; nodes = new Map(); toast(r.custom ? `之後三位會叫你「${r.name}」` : '已改回預設稱呼「ADMIN」'); tick(true); } catch (e) { toast(e.message, true); } };
  nameIn.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) saveName(); });
  return h('div', { class: 'sec' }, h('h4', { text: '你的名稱' }), h('div', { class: 'small', text: '三位 AI 會用這個名字稱呼你，聊天室裡你的訊息也會顯示這個名字。留空就是「ADMIN」。改名時，記憶和摘要裡的舊稱呼會一起換掉（改之前會先備份）。' }),
    h('div', { class: 'r-namerow' }, nameIn, h('button', { class: 'file', onclick: saveName }, '儲存')));
}
async function loadEnv(force = false) {
  if (!envVisible() || !S) return;
  if (!force && Date.now() - envAt < 60000 && envProj === project) return;
  const body = $('envBody');
  if (body.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return; // 正在打字就先不更新
  envAt = Date.now(); envProj = project;
  if (!body.children.length) body.replaceChildren(h('div', { class: 'small muted', text: '讀取中…' }));
  try {
    const [{ renderEnv, usageBlock }, s] = await Promise.all([import('/v2/side.js'), api(`/api/r/env?project=${encodeURIComponent(project || '')}`)]);
    const notify = { state: () => (!('Notification' in window) ? 'unsupported' : Notification.permission), ask: () => Notification.requestPermission().then(() => loadEnv(true)) };
    envMe ||= meBox();
    const quota = h('div', { class: 'sec' }, h('h4', { text: '三位的剩餘額度' }), ...SEATS.map((k) => h('div', { style: 'margin-bottom:10px' }, h('b', { text: NAME[k] }), usageBlock(k, s.usage?.[k], toast))));
    const env = h('div'); renderEnv(env, s, notify);
    body.replaceChildren(quota, envMe, env);
  } catch (e) { body.replaceChildren(h('div', { class: 'r-err', text: `讀不到：${e.message}` })); }
}
setInterval(() => loadEnv(), 60000);
document.addEventListener('tri:refresh', () => loadEnv(true)); // 額度「↻ 更新」完成後重畫
// ---------- 主題 ----------
function applyTheme() { const t = localStorage.getItem('tri_theme') || 'dark'; document.documentElement.dataset.theme = t; $('themeBtn').textContent = t === 'dark' ? '☀ 淺色' : '☾ 深色'; }
$('themeBtn').onclick = () => { localStorage.setItem('tri_theme', (localStorage.getItem('tri_theme') || 'dark') === 'dark' ? 'light' : 'dark'); applyTheme(); };
applyTheme();

const secText = (sec) => `（${sec < 90 ? `${sec} 秒` : `${Math.floor(sec / 60)} 分`}）`;
// ---------- 輪詢 ----------
tick(true);
setInterval(() => { if (!document.hidden) tick(); }, 1500);
setInterval(() => { if (document.hidden) tick(); }, 8000);
// 「思考中…」的秒數每秒更新。
setInterval(() => { for (const e of document.querySelectorAll('.r-sec')) e.textContent = secText(Math.round((Date.now() - new Date(e.dataset.ts)) / 1000)); }, 1000);
document.addEventListener('visibilitychange', () => { if (!document.hidden) tick(true); });
// 控制台重開後存取碼會換：網址換了新的存取碼就直接沿用，不用重新整理。
window.addEventListener('hashchange', () => { readToken(); $('banner').hidden = true; rev = null; tick(true); });
