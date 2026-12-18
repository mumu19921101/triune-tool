// 頻道清單（每個專案各一份）：主控頻道可以新增多個；三席頻道預設各一條。
// 刪除＝移到垃圾桶（可還原）；在垃圾桶再按「永久刪除」才真的銷毀。
// 注意：頻道只是「看的方式」。刪掉席位頻道不會刪掉協調器裡的工作紀錄，之後可從「新增頻道」加回來。
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { HUB, writeFileAtomic } from '../lib/util.mjs';

const FILE = path.join(HUB, 'console_channels.json');
const SEAT_TITLE = { codex: 'Codex', antigravity: 'Antigravity', claude: 'Claude' };
const now = () => new Date().toISOString();

let data = null;
function load() {
  if (data) return data;
  try { data = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { data = {}; }
  return data;
}
const save = () => writeFileAtomic(FILE, JSON.stringify(data, null, 2));

function defaults() {
  const t = now();
  return {
    list: [
      { id: 'main', kind: 'control', feed: true, title: '主控頻道', pinned: true, created_at: t, trashed_at: null },
      ...['codex', 'antigravity', 'claude'].map((s) => ({ id: `seat:${s}`, kind: 'seat', slot: s, title: SEAT_TITLE[s], pinned: false, created_at: t, trashed_at: null })),
    ],
    destroyed: [],
  };
}
function proj(pid) {
  const d = load();
  if (!d[pid]) { d[pid] = defaults(); save(); }
  return d[pid];
}

export function list(pid) { return proj(pid).list; }
// 永久刪除過的頻道：{ id: 刪除時間 }。之後同名席位頻道加回來時，刪除前的筆記不再出現。
export const destroyedAt = (pid) => Object.fromEntries(proj(pid).destroyed.map((x) => [x.id, x.at]));
export const get = (pid, id) => proj(pid).list.find((c) => c.id === id);
export const alive = (pid, id) => { const c = get(pid, id); return Boolean(c && !c.trashed_at); };

export function create(pid, { kind = 'control', title, slot }) {
  const p = proj(pid);
  if (kind === 'seat') {
    if (!SEAT_TITLE[slot]) throw new Error('沒有這個席位');
    const ex = p.list.find((c) => c.id === `seat:${slot}`);
    if (ex) { if (ex.trashed_at) { ex.trashed_at = null; save(); return ex; } throw new Error(`${SEAT_TITLE[slot]} 頻道已經在了`); }
    const c = { id: `seat:${slot}`, kind: 'seat', slot, title: SEAT_TITLE[slot], pinned: false, created_at: now(), trashed_at: null };
    p.list.push(c); save(); return c;
  }
  if (kind === 'feed') {
    const ex = p.list.find((c) => c.id === 'main');
    if (ex) { if (ex.trashed_at) { ex.trashed_at = null; save(); return ex; } throw new Error('全案動態的主控頻道已經在了'); }
    const c = { id: 'main', kind: 'control', feed: true, title: '主控頻道', pinned: true, created_at: now(), trashed_at: null };
    p.list.unshift(c); save(); return c;
  }
  const name = String(title || '').trim().slice(0, 40) || '新的主控頻道';
  const c = { id: `ctl-${randomUUID().slice(0, 8)}`, kind: 'control', title: name, pinned: false, created_at: now(), trashed_at: null };
  p.list.push(c); save(); return c;
}

function must(pid, id) { const c = get(pid, id); if (!c) throw new Error('沒有這個頻道'); return c; }
export function rename(pid, id, title) {
  const c = must(pid, id); const t = String(title || '').trim().slice(0, 40);
  if (!t) throw new Error('名稱不能空白');
  c.title = t; save(); return c;
}
export function pin(pid, id, on) { const c = must(pid, id); c.pinned = Boolean(on); save(); return c; }
export function trash(pid, id) { const c = must(pid, id); c.trashed_at = now(); c.pinned = false; save(); return c; }
export function restore(pid, id) { const c = must(pid, id); c.trashed_at = null; save(); return c; }
export function destroy(pid, id) {
  const p = proj(pid); const c = must(pid, id);
  if (!c.trashed_at) throw new Error('要先移到垃圾桶，才能永久刪除。');
  p.list = p.list.filter((x) => x.id !== id);
  p.destroyed = p.destroyed.filter((x) => x.id !== id).concat({ id, at: now() });
  save(); return { destroyed: id };
}

// 某件事要通知到哪個頻道：優先指定的，不在（被刪或在垃圾桶）就退到第一條還在的主控頻道。
export function route(pid, want) {
  if (want && alive(pid, want)) return want;
  const ctl = proj(pid).list.find((c) => c.kind === 'control' && !c.trashed_at);
  return ctl?.id || null;
}

// ---------- 專案＝主控：一個專案就是一條主控頻道 ----------
// 專案在控制台的顯示設定（釘選、垃圾桶、移除）。只影響控制台怎麼列，不動專案資料夾與協調器紀錄。
function pmeta() {
  const d = load();
  d._projects ||= { pinned: [], trashed: {}, removed: [] };
  return d._projects;
}
export function projectView(projects) {
  const m = pmeta();
  return projects.filter((p) => !m.removed.includes(p.id))
    .map((p) => ({ ...p, pinned: m.pinned.includes(p.id), trashed_at: m.trashed[p.id] || null }));
}
export function projectPin(id, on) { const m = pmeta(); m.pinned = m.pinned.filter((x) => x !== id); if (on) m.pinned.push(id); save(); return { id, pinned: Boolean(on) }; }
export function projectTrash(id) { const m = pmeta(); m.trashed[id] = now(); m.pinned = m.pinned.filter((x) => x !== id); save(); return { id, trashed_at: m.trashed[id] }; }
export function projectRestore(id) { const m = pmeta(); delete m.trashed[id]; save(); return { id, trashed_at: null }; }
export function projectRemove(id) {
  const m = pmeta();
  if (!m.trashed[id]) throw new Error('要先移到垃圾桶，才能永久移除。');
  delete m.trashed[id]; m.removed.push(id); save();
  return { removed: id };
}
