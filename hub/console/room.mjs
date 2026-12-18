// 聊天室後端（規格 v3）：主控討論室（可多個）＋三位各自的分視窗；共享記憶、摘要、討論／動手／全開、平行／互評。
// 資料放在 hub/rooms/<專案>/：settings.json、memory.md、<視窗>.json。附件與成果放在專案資料夾。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { HUB, PROJECTS, ensureDir, writeFileAtomic, within } from '../lib/util.mjs';
import { resolveClaude, resolveCodexExe, resolveAgyExe, claudeMcpConfigAll, codexMcpNames, SPEND_TOOLS } from '../lib/dispatch.mjs';
import { userName as U } from './profile.mjs';
import { chosenModel, chosenEffort, noteUsed, agyDefault, labelOf } from './models.mjs';

export const SEATS = ['claude', 'codex', 'antigravity'];
export const NAME = { claude: 'Claude', codex: 'GPT', antigravity: 'Anti', director: '你', system: '系統' };
const ALIAS = { claude: 'claude', c: 'claude', 克勞德: 'claude', gpt: 'codex', codex: 'codex', cx: 'codex', anti: 'antigravity', antigravity: 'antigravity', agy: 'antigravity', 反重力: 'antigravity' };
const ALL = ['all', '三方', '全部', '大家', '三位'];
const GO = ['去分視窗', '分視窗'];
const ROOMS = path.join(HUB, 'rooms');
const KEEP_RAW = 8; // 摘要時保留最後幾則原文
const est = (s) => Math.ceil(String(s || '').length * 1.1); // 粗估 token：中文約 1 字 1 token
const id = () => `${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
const now = () => new Date().toISOString();

// ---------- 儲存 ----------
const dirOf = (pid) => { if (!/^[\w-]+$/.test(pid)) throw new Error('專案代號不對'); return path.join(ROOMS, pid); };
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const DEFAULT = { memory: true, threshold: 200000, summarizer: 'claude', answer: 'parallel', mains: [], modes: {}, dirs: [], memKeeper: 'claude', memReview: false, perms: {} };
export function settings(pid) {
  const s = { ...DEFAULT, ...readJson(path.join(dirOf(pid), 'settings.json'), {}) };
  s.modes = { claude: 'exec', codex: 'exec', antigravity: 'exec', ...s.modes };
  for (const m of s.mains) if (!s.modes[m.id]) s.modes[m.id] = 'plan';
  // 每個專案至少要有一個主控（舊版建立的專案沒有）。
  if (!s.mains.some((m) => !m.trashed_at)) {
    const m = { id: 'main', title: '主控', created_at: now() };
    while (s.mains.some((x) => x.id === m.id)) m.id += 'x';
    s.mains.push(m); s.modes[m.id] = 'plan'; saveSettings(pid, s);
  }
  return s;
}
const liveMains = (s) => s.mains.filter((m) => !m.trashed_at);
function saveSettings(pid, s) { ensureDir(dirOf(pid)); writeFileAtomic(path.join(dirOf(pid), 'settings.json'), JSON.stringify(s, null, 2)); }
export const memoryText = (pid) => { try { return fs.readFileSync(path.join(dirOf(pid), 'memory.md'), 'utf8'); } catch { return ''; } };
function saveMemory(pid, text) { ensureDir(dirOf(pid)); writeFileAtomic(path.join(dirOf(pid), 'memory.md'), String(text).slice(0, 200000)); }

const cache = new Map(); // `${pid}/${win}` -> 視窗資料
function validWin(pid, win) { return SEATS.includes(win) || liveMains(settings(pid)).some((m) => m.id === win); }
function load(pid, win) {
  const k = `${pid}/${win}`;
  if (!cache.has(k)) {
    const w = readJson(path.join(dirOf(pid), `${win}.json`), { messages: [], summary: '', upto: 0, rev: 0 });
    // 控制台重開時，還在「回答中」的訊息一定已經中斷。
    for (const m of w.messages) if (m.status === 'running') { m.status = 'error'; m.text = (m.text || '') + '（控制台重新開啟，這次回答中斷了，請再叫一次）'; }
    cache.set(k, w);
  }
  return cache.get(k);
}
function save(pid, win) { const w = load(pid, win); w.rev++; ensureDir(dirOf(pid)); writeFileAtomic(path.join(dirOf(pid), `${win}.json`), JSON.stringify(w)); }
function push(pid, win, msg) { const m = { id: id(), ts: now(), ...msg }; load(pid, win).messages.push(m); save(pid, win); return m; }
function patch(pid, win, mid, fields) { const m = load(pid, win).messages.find((x) => x.id === mid); if (m) Object.assign(m, fields); save(pid, win); return m; }

// ---------- 主控 ----------
export function addMain(pid, title) {
  const s = settings(pid);
  const n = liveMains(s).length + 1;
  const m = { id: n === 1 ? 'main' : `main${n}`, title: String(title || '').trim().slice(0, 40) || (n === 1 ? '主控' : `主控 ${n}`), created_at: now() };
  while (s.mains.some((x) => x.id === m.id)) m.id += 'x';
  s.mains.push(m); s.modes[m.id] = 'plan'; saveSettings(pid, s);
  return m;
}
export function renameMain(pid, win, title) {
  const s = settings(pid); const m = s.mains.find((x) => x.id === win);
  if (!m) throw new Error('沒有這個主控'); m.title = String(title || '').trim().slice(0, 40) || m.title; saveSettings(pid, s); return m;
}
// 刪除主控＝移到垃圾桶（對話檔留著，可以還原）。
export function trashMain(pid, win) {
  const s = settings(pid); const m = s.mains.find((x) => x.id === win && !x.trashed_at);
  if (!m) throw new Error('沒有這個主控');
  if ([...running.values()].some((r) => r.pid === pid && r.win === win)) throw new Error('這個主控還有人在回答，先按「停止」再刪除');
  m.trashed_at = now(); saveSettings(pid, s); settings(pid); return { ok: true };
}
export function restoreMain(pid, win) {
  const s = settings(pid); const m = s.mains.find((x) => x.id === win && x.trashed_at);
  if (!m) throw new Error('垃圾桶裡沒有這個主控'); delete m.trashed_at; saveSettings(pid, s); return { ok: true };
}
// 永久刪除（只能刪垃圾桶裡的）：主控的對話紀錄直接刪掉，無法還原。
export function destroyMain(pid, win) {
  const s = settings(pid); const m = s.mains.find((x) => x.id === win && x.trashed_at);
  if (!m) throw new Error('垃圾桶裡沒有這個主控');
  s.mains = s.mains.filter((x) => x !== m); saveSettings(pid, s);
  cache.delete(`${pid}/${win}`);
  try { fs.unlinkSync(path.join(dirOf(pid), `${win}.json`)); } catch {}
  return { ok: true };
}
// 永久刪除專案的聊天資料（對話、記憶、設定）。專案資料夾裡的素材與成果檔案不在這裡，不會被刪。
export function destroyProjectRooms(pid) {
  if (busyProject(pid)) throw new Error('這個專案還有人在回答，先按「停止」');
  for (const k of [...cache.keys()]) if (k.startsWith(`${pid}/`)) cache.delete(k);
  memJobs.delete(pid);
  fs.rmSync(dirOf(pid), { recursive: true, force: true });
  return { ok: true };
}
export const busyProject = (pid) => [...running.values()].some((r) => r.pid === pid);
export function trashedMains(pid) { return settings(pid).mains.filter((m) => m.trashed_at).map((m) => ({ id: m.id, title: m.title, trashed_at: m.trashed_at, count: load(pid, m.id).messages.length })); }
// 分視窗不能刪，只能清空：舊對話另存一份，不會真的丟掉。
export function clearSeat(pid, win) {
  if (!SEATS.includes(win)) throw new Error('只有分視窗可以清空');
  if ([...running.values()].some((r) => r.pid === pid && r.win === win)) throw new Error('這個視窗還有人在回答或整理摘要，先按「停止」');
  const w = load(pid, win);
  if (w.messages.length) fs.writeFileSync(path.join(dirOf(pid), `${win}_封存_${now().replace(/[:.]/g, '-')}.json`), JSON.stringify(w));
  w.messages = []; w.summary = ''; w.upto = 0; save(pid, win); return { ok: true };
}
export function setSettings(pid, b) {
  const s = settings(pid);
  if (typeof b.memory === 'boolean') s.memory = b.memory;
  if ([200000, 400000].includes(Number(b.threshold))) s.threshold = Number(b.threshold);
  if (SEATS.includes(b.summarizer)) s.summarizer = b.summarizer;
  if (['parallel', 'review'].includes(b.answer)) s.answer = b.answer;
  if (SEATS.includes(b.memKeeper)) s.memKeeper = b.memKeeper;
  if (typeof b.memReview === 'boolean') s.memReview = b.memReview;
  if (b.win && ['plan', 'exec'].includes(b.mode) && validWin(pid, b.win)) s.modes[b.win] = b.mode;
  if (b.win && ['normal', 'full'].includes(b.perm) && validWin(pid, b.win)) { s.perms = { ...s.perms, [b.win]: b.perm }; }
  saveSettings(pid, s); return s;
}
// ---------- 來源與輸出 ----------
// 三位本來就能讀整台電腦，這裡不限制讀取。
// - 來源：告訴三位「素材多半在這裡」，先從這裡找（附一份只列資料夾的地圖），省時間和額度。可以是整個磁碟。
//   分成「所有專案共用」（hub/rooms/_sources.json）和「這個專案另外加的」（settings.dirs，舊版的可讀資料夾自動變成這個）。
//   討論、動手模式下來源裡的檔案不能改；全開才可以。
// - 輸出：成果和紀錄放的地方，每個專案一個，裡面每位一個資料夾（Claude／GPT／Anti）＋「暫存」。預設是專案資料夾裡的 work。
// 系統資料夾（瀏覽、地圖、看檔案都跳過）。Mac：系統資料夾、App、資源庫、家目錄底下的隱藏資料夾。
const BAD_DIR_MAC = /^\/(System|Library|private|usr|bin|sbin|etc|var|opt|Applications|cores|dev)(\/|$)|^\/Users\/[^/]+\/(Library|\.[^/]+)(\/|$)/;
const BAD_DIR = /^[a-z]:\\(windows|program files|program files \(x86\)|programdata|\$recycle\.bin|system volume information|recovery)(\\|$)|\\appdata(\\|$)|\\\.ssh(\\|$)|^[a-z]:\\users\\[^\\]+\\\.[^\\]+(\\|$)/i;
export const badDir = (d) => (process.platform === 'win32' ? BAD_DIR.test(d) : BAD_DIR_MAC.test(d));
// 把使用者給的路徑變成「真實位置」再檢查：Windows 只收有磁碟代號的一般路徑（擋 \\電腦\分享、\\?\ 這類寫法），
// 再展開捷徑、junction（例如 Application Data）和 8.3 短檔名，避免繞過系統資料夾的限制。還不存在的路徑就展開上一層。
export function realPath(p) {
  const r = path.resolve(String(p || '').trim().replace(/^["']|["']$/g, ''));
  if (process.platform === 'win32' ? !/^[A-Za-z]:\\/.test(r) : !r.startsWith('/')) throw new Error('只能用一般的磁碟路徑（例如 D:\\素材）');
  const real = (x) => { try { return fs.realpathSync.native(x); } catch { const up = path.dirname(x); return up === x ? x : path.join(real(up), path.basename(x)); } };
  return real(r);
}
let hubReal = HUB; try { hubReal = fs.realpathSync.native(HUB); } catch {}
export const inHub = (p) => within(HUB, p) || within(hubReal, p);
const SRC_FILE = path.join(ROOMS, '_sources.json');
const MAP_DIR = path.join(ROOMS, '_maps');
export const DIR_NAME = { claude: 'Claude', codex: 'GPT', antigravity: 'Anti' };
const samePath = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);
const cleanPath = (p) => realPath(p);
const isRoot = (d) => d === path.parse(d).root || /^[a-z]:\\?$/i.test(d);
function checkDir(p) {
  const d = cleanPath(p);
  let st; try { st = fs.statSync(d); } catch { throw new Error(`找不到這個資料夾：${d}`); }
  if (!st.isDirectory()) throw new Error(`這不是資料夾：${d}`);
  return d;
}
const uniq = (list) => list.filter((d, i) => list.findIndex((x) => samePath(x, d)) === i);
export function sharedSources() { return (readJson(SRC_FILE, {}).dirs || []).filter((d) => fs.existsSync(d)); }
export function projectSources(pid) { return settings(pid).dirs.filter((d) => fs.existsSync(d)); }
export function sourcesOf(pid) { return uniq([...sharedSources(), ...projectSources(pid)]); }
export function outputRoot(pid) { const o = settings(pid).output; return o && fs.existsSync(o) ? o : path.join(projDir(pid), 'work'); }
export function ownDir(pid, seat) {
  const root = outputRoot(pid); const d = path.join(root, DIR_NAME[seat]);
  // 舊版的成果資料夾叫 work/codex、work/antigravity：第一次用到時改成新名字（Windows 的 claude／Claude 本來就是同一個）。
  const old = path.join(root, seat);
  if (!fs.existsSync(d) && fs.existsSync(old)) { try { fs.renameSync(old, d); } catch {} }
  return d;
}
export const tempDir = (pid) => path.join(outputRoot(pid), '暫存');
// 資料夾地圖：只列資料夾名稱（前 4 層、最多 1500 行），三位先看地圖再進去找，不必把整個磁碟列一遍。
const mapFile = (d) => path.join(MAP_DIR, `${d.replace(/[:\\/]+/g, '_').replace(/^_+|_+$/g, '') || 'root'}.txt`);
function buildMap(d) {
  const rows = []; const MAXR = 1500; const until = Date.now() + 6000; let cut = false;
  const walk = (dir, depth) => {
    let ents = []; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    const subs = ents.filter((e) => e.isDirectory() && !e.name.startsWith('.') && !e.name.startsWith('$') && !['node_modules', 'Auto-Save', '__pycache__', 'site-packages', 'venv', '.venv'].includes(e.name) && !/\.(dist-info|egg-info)$/i.test(e.name))
      .map((e) => path.join(dir, e.name)).filter((f) => !badDir(f) && !within(HUB, f)).sort((a, b) => a.localeCompare(b, 'zh-Hant'));
    for (const f of subs) {
      if (rows.length >= MAXR || Date.now() > until) { cut = true; return; }
      rows.push(`${'  '.repeat(depth)}${path.basename(f)}${path.sep}`);
      if (depth < 3) walk(f, depth + 1);
    }
  };
  walk(d, 0);
  const out = mapFile(d); ensureDir(path.dirname(out));
  fs.writeFileSync(out, `# 來源資料夾「${d}」的資料夾地圖（${new Date().toLocaleString('zh-TW', { hour12: false })} 產生）\n# 只列資料夾、前 4 層${cut ? '；資料夾太多，只列了一部分' : ''}。縮排表示上下層；完整路徑 = ${d} + 一層層的資料夾名稱。\n\n${rows.join('\n')}\n`);
  return out;
}
// 地圖不存在或超過 7 天就重做。
function mapOf(d) { const f = mapFile(d); try { if (Date.now() - fs.statSync(f).mtimeMs < 7 * 864e5) return f; } catch {} try { return buildMap(d); } catch { return null; } }
export function addSource(pid, p, scope = 'shared') {
  const d = checkDir(p);
  if (scope === 'project') { const s = settings(pid); if (!s.dirs.some((x) => samePath(x, d))) { s.dirs.push(d); saveSettings(pid, s); } }
  else { const j = readJson(SRC_FILE, {}); const list = j.dirs || []; if (!list.some((x) => samePath(x, d))) { list.push(d); ensureDir(ROOMS); writeFileAtomic(SRC_FILE, JSON.stringify({ dirs: list }, null, 2)); } }
  buildMap(d);
  return { dir: d, scope };
}
export function removeSource(pid, p, scope = 'shared') {
  const d = cleanPath(p);
  if (scope === 'project') { const s = settings(pid); s.dirs = s.dirs.filter((x) => !samePath(x, d)); saveSettings(pid, s); }
  else { const j = readJson(SRC_FILE, {}); writeFileAtomic(SRC_FILE, JSON.stringify({ dirs: (j.dirs || []).filter((x) => !samePath(x, d)) }, null, 2)); }
  return { ok: true };
}
export function refreshMaps(pid) { for (const d of sourcesOf(pid)) buildMap(d); return { ok: true }; }
export function setOutput(pid, p) {
  const s = settings(pid);
  if (!String(p || '').trim()) { delete s.output; saveSettings(pid, s); return { output: outputRoot(pid) }; }
  const d = cleanPath(p);
  if (isRoot(d)) throw new Error('輸出不能是整個磁碟，請選或建一個資料夾');
  if (badDir(d)) throw new Error('這是系統資料夾，不能當輸出');
  if (inHub(d)) throw new Error('這是控制台自己的資料夾，不能當輸出');
  if (!fs.existsSync(d)) { if (!fs.existsSync(path.dirname(d))) throw new Error(`找不到上一層資料夾：${path.dirname(d)}`); ensureDir(d); }
  else if (!fs.statSync(d).isDirectory()) throw new Error(`這不是資料夾：${d}`);
  s.output = d; saveSettings(pid, s); return { output: d };
}
export function placesInfo(pid) {
  const root = outputRoot(pid);
  return { output: root, outputDefault: !settings(pid).output, own: Object.fromEntries(SEATS.map((k) => [k, path.join(root, DIR_NAME[k])])), temp: tempDir(pid),
    shared: sharedSources(), project: projectSources(pid) };
}
// 寫入保護：來源資料夾在討論、動手模式不能改。來源裡面包含專案或輸出資料夾時（例如來源是整個 D 槽），
// 就往下一層展開，只保護「不含專案／輸出」的那些資料夾，讓三位還能寫自己的輸出。
export function protectDirs(pid) {
  const keep = [projDir(pid), outputRoot(pid)]; const out = [];
  const add = (d, depth) => {
    if (out.length >= 80) return;
    const inside = keep.filter((k) => within(d, k));
    if (!inside.length) { out.push(d); return; }
    if (inside.some((k) => samePath(k, d)) || depth > 5) return;
    let ents = []; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) if (e.isDirectory() && !e.name.startsWith('$')) add(path.join(d, e.name), depth + 1);
  };
  for (const d of sourcesOf(pid)) add(d, 0);
  return out;
}
// 瀏覽電腦（遠端也能看電腦裡有什麼）：沒給路徑就列出磁碟；資料夾和檔案都列，系統資料夾跳過。
export function browse(p) {
  if (!p && process.platform !== 'win32') {
    let vols = []; try { vols = fs.readdirSync('/Volumes').map((n) => path.join('/Volumes', n)).filter((x) => { try { return fs.realpathSync(x) !== '/'; } catch { return false; } }); } catch {}
    return { dir: '', items: [{ name: `家目錄（${path.basename(os.homedir())}）`, path: os.homedir() }, ...vols.map((x) => ({ name: path.basename(x), path: x }))], files: [] };
  }
  if (!p) return { dir: '', items: 'CDEFGHIJKLMNOPQRSTUVWXYZ'.split('').map((l) => `${l}:\\`).filter((x) => { try { return fs.statSync(x).isDirectory(); } catch { return false; } }).map((x) => ({ name: x, path: x })), files: [] };
  const d = realPath(p); let ents = [];
  if (badDir(d) || inHub(d)) throw new Error('這是系統資料夾，不開放瀏覽');
  try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { throw new Error('打不開這個資料夾'); }
  const ok = (e) => !e.name.startsWith('$') && !e.name.startsWith('.') && !/^(desktop\.ini|thumbs\.db)$/i.test(e.name);
  const files = ents.filter((e) => e.isFile() && ok(e)).slice(0, 500).map((e) => { const f = path.join(d, e.name); let st = null; try { st = fs.statSync(f); } catch {} return { name: e.name, path: f, size: st?.size || 0, mtime: st?.mtimeMs || 0 }; })
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant'));
  return { dir: d, parent: isRoot(d) || /^\/Volumes\/[^/]+$/.test(d) || d === os.homedir() ? '' : path.dirname(d),
    items: ents.filter((e) => e.isDirectory() && ok(e) && !badDir(path.join(d, e.name))).map((e) => ({ name: e.name, path: path.join(d, e.name) })).sort((a, b) => a.name.localeCompare(b.name, 'zh-Hant')), files };
}

// 使用者改名：把每個專案的記憶與對話摘要裡的舊稱呼（包括以前的「總監」）換成新名稱。換之前先備份記憶，可以在記憶視窗還原。
export function renameUser(olds, to) {
  const names = [...new Set(olds.map((x) => String(x || '').trim()).filter((x) => x.length >= 2 && x !== to && x !== '用戶'))];
  if (!names.length || !to) return { changed: 0 };
  const src = names.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'); const has = new RegExp(src); const all = new RegExp(src, 'g');
  let n = 0; let pids = [];
  try { pids = fs.readdirSync(ROOMS, { withFileTypes: true }).filter((e) => e.isDirectory() && /^[\w-]+$/.test(e.name)).map((e) => e.name); } catch {}
  for (const pid of pids) {
    const cur = memoryText(pid);
    if (has.test(cur)) { backupMemory(pid); saveMemory(pid, cur.replace(all, to)); n++; }
    let wins = []; try { wins = fs.readdirSync(dirOf(pid)).filter((f) => /^[\w-]+\.json$/.test(f)).map((f) => f.slice(0, -5)); } catch {}
    for (const win of wins) {
      if (!Array.isArray(readJson(path.join(dirOf(pid), `${win}.json`), {}).messages)) continue; // 只處理對話視窗的檔案
      const w = load(pid, win);
      if (w.summary && has.test(w.summary)) { w.summary = w.summary.replace(all, to); save(pid, win); n++; }
    }
  }
  return { changed: n };
}

export function setMemory(pid, text) { backupMemory(pid); saveMemory(pid, text); return { ok: true }; }
// 使用者按「記住這則」：直接加進記憶（是使用者自己的決定，不必審核）。
export function appendMemory(pid, text) {
  const lines = String(text).split('\n').map((x) => x.replace(/^[-・\s]+/, '').trim()).filter(Boolean);
  if (!lines.length) throw new Error('沒有內容');
  const day = now().slice(0, 10); const cur = memoryText(pid).trimEnd();
  saveMemory(pid, `${cur ? `${cur}\n` : ''}${lines.map((x) => `- ${x}（${U()}，${day}）`).join('\n')}\n`);
  return { ok: true, n: lines.length };
}

// ---------- 記憶管理：管理員整理、待審、歷史版本 ----------
const memHistDir = (pid) => path.join(dirOf(pid), 'memory_history');
const pendFile = (pid) => path.join(dirOf(pid), 'memory_pending.json');
const propFile = (pid) => path.join(dirOf(pid), 'memory_proposal.json');
// 整份覆蓋前先存一份舊版（保留最近 20 份），改壞了可以還原。
function backupMemory(pid) {
  const cur = memoryText(pid); if (!cur.trim()) return;
  const d = memHistDir(pid); ensureDir(d);
  fs.writeFileSync(path.join(d, `${now().replace(/[-:]/g, '').replace(/\.(\d+)Z$/, '$1')}.md`), cur);
  const all = fs.readdirSync(d).filter((f) => f.endsWith('.md')).sort();
  for (const f of all.slice(0, Math.max(0, all.length - 20))) { try { fs.unlinkSync(path.join(d, f)); } catch {} }
}
const memJobs = new Map(); // pid -> { seat, status, error, since }
export function memoryInfo(pid) {
  let history = []; try { history = fs.readdirSync(memHistDir(pid)).filter((f) => f.endsWith('.md')).sort().reverse(); } catch {}
  const s = settings(pid);
  return { text: memoryText(pid), keeper: s.memKeeper, review: s.memReview, pending: readJson(pendFile(pid), []), proposal: readJson(propFile(pid), null), history, job: memJobs.get(pid) || null };
}
export function memoryVersion(pid, name) {
  if (!/^[\dT]+\.md$/.test(String(name))) throw new Error('沒有這個版本');
  try { return fs.readFileSync(path.join(memHistDir(pid), name), 'utf8'); } catch { throw new Error('沒有這個版本'); }
}
export function restoreMemory(pid, name) { const t = memoryVersion(pid, name); backupMemory(pid); saveMemory(pid, t); return { ok: true }; }
// 待審的記憶：使用者採用或丟掉。
export function pendingAction(pid, ids, accept) {
  const all = readJson(pendFile(pid), []); const pick = all.filter((p) => ids === 'all' || ids.includes(p.id));
  if (accept) for (const p of pick) {
    if (p.full) { backupMemory(pid); saveMemory(pid, p.text); }
    else { const cur = memoryText(pid).trimEnd(); saveMemory(pid, `${cur ? `${cur}\n` : ''}${p.text}\n`); }
  }
  writeFileAtomic(pendFile(pid), JSON.stringify(all.filter((p) => !pick.includes(p)), null, 2));
  return { ok: true, n: pick.length };
}
// 請管理員整理記憶：結果先放成「提案」，使用者看過按「套用」才會換掉。
export async function tidyMemory(pid, seat, note = '') {
  const s = settings(pid); seat = SEATS.includes(seat) ? seat : s.memKeeper;
  if (memJobs.get(pid)?.status === 'running') throw new Error('已經在整理了，等它完成');
  if (running.has(seat)) throw new Error(`${NAME[seat]} 正在回答別的問題，等它回完再請它整理`);
  const cur = memoryText(pid); if (!cur.trim()) throw new Error('記憶是空的，沒有東西可以整理');
  const job = { seat, status: 'running', since: now() }; memJobs.set(pid, job);
  const pend = readJson(pendFile(pid), []);
  const prompt = `你是 Triune Tool 專案「${pid}」的記憶管理員（${NAME[seat]}）。下面是三位共用的專案記憶（筆記本），請整理成一份乾淨的新版本：\n- 合併重複的條目；同一件事前後矛盾時，保留較新的（看條目後面的日期），舊的刪掉。\n- 刪掉已經過時、只是過程閒聊、沒有後續價值的條目。\n- 依主題分段（例如：${U()}偏好、定案決定、檔案與位置、待辦／未決），每段用「## 標題」，條目用「- 」。\n- 不要編造新內容；保留原本的日期與是誰記的（括號裡的資訊）。\n- 精簡，但定案的決定和${U()}偏好一條都不能漏。\n${note ? `\n${U()}對這次整理的額外要求：${note}\n` : ''}\n只輸出整理後的完整記憶內容本身，不要加說明或前言。\n\n## 目前的記憶\n${cur}${pend.length ? `\n\n## 參考：還在等${U()}審核的新條目（不要放進去，只是讓你知道）\n${pend.map((p) => `- ${p.text}`).join('\n')}` : ''}\n\n## 這一輪\n請輸出整理後的完整記憶。`;
  (async () => {
    const r = await withSeat(seat, pid, '_memory', null, (onChild) => callSeat(seat, prompt, { cwd: projDir(pid), mode: 'plan', timeoutS: 600, onChild }));
    if (r.error) { Object.assign(job, { status: 'error', error: r.error }); return; }
    const text = takeMarks(r.text.replace(/【\/?記憶全文】/g, '')).text;
    noteUsed(seat, r.model);
    writeFileAtomic(propFile(pid), JSON.stringify({ seat, text, base: cur, ts: now(), model: r.model || null }, null, 2));
    Object.assign(job, { status: 'done' });
  })().catch((e) => Object.assign(job, { status: 'error', error: e.message }));
  return { started: true, seat };
}
export function applyProposal(pid, text) {
  const p = readJson(propFile(pid), null); if (!p) throw new Error('沒有整理好的版本');
  // 整理需要一點時間，這段期間新記下的條目（整理時還沒有的）要補回去，不能被整理版蓋掉。
  const base = new Set(String(p.base || '').split('\n').map((x) => x.trim()).filter(Boolean));
  const added = memoryText(pid).split('\n').filter((x) => x.trim() && !base.has(x.trim()));
  let out = (typeof text === 'string' && text.trim() ? text : p.text).trimEnd();
  if (added.length) out += `\n\n## 整理期間新記下的\n${added.join('\n')}`;
  backupMemory(pid); saveMemory(pid, `${out}\n`);
  try { fs.unlinkSync(propFile(pid)); } catch {} memJobs.delete(pid); return { ok: true, kept: added.length };
}
export function discardProposal(pid) { try { fs.unlinkSync(propFile(pid)); } catch {} memJobs.delete(pid); return { ok: true }; }

// ---------- 讀出畫面需要的狀態 ----------
const running = new Map(); // seat -> { pid, win, child, msgId }
function context(pid, win) {
  const w = load(pid, win); const s = settings(pid);
  const msgs = w.messages.slice(w.upto).filter((m) => m.status !== 'running');
  return est((s.memory ? memoryText(pid) : '') + w.summary + msgs.map((m) => m.text || '').join('\n'));
}
export function view(pid, win, rev) {
  const s = settings(pid);
  const wins = [...liveMains(s).map((m) => ({ id: m.id, kind: 'main', title: m.title })), ...SEATS.map((k) => ({ id: k, kind: 'seat', title: NAME[k] }))];
  const meta = wins.map((x) => { const w = load(pid, x.id); const last = w.messages.at(-1);
    return { ...x, mode: s.modes[x.id], perm: s.perms?.[x.id] || 'normal', last: last?.ts || null, count: w.messages.length, busy: [...running.values()].some((r) => r.pid === pid && r.win === x.id) }; });
  const out = { settings: s, windows: meta, dirs: sourcesOf(pid), output: outputRoot(pid), memorySize: memoryText(pid).length, memPending: readJson(pendFile(pid), []).length, memJob: memJobs.get(pid)?.status || (fs.existsSync(propFile(pid)) ? 'done' : null),
    models: Object.fromEntries(SEATS.map((k) => [k, labelOf(k)])),
    seats: Object.fromEntries(SEATS.map((k) => { const r = running.get(k); return [k, r ? { busy: true, project: r.pid, win: r.win, since: r.since } : { busy: false }]; })) };
  if (win && validWin(pid, win)) {
    const w = load(pid, win);
    out.win = { id: win, rev: w.rev, usage: context(pid, win), threshold: s.threshold, summarized: w.upto, hasSummary: Boolean(w.summary) };
    if (rev == null || rev === '' || Number(rev) !== w.rev) out.win.messages = w.messages;
  }
  return out;
}
export const summaryText = (pid, win) => (validWin(pid, win) ? load(pid, win).summary : '');

// ---------- 解析 @ ----------
export function parseAt(text) {
  const to = new Set(); let go = false;
  for (const m of String(text).matchAll(/@([^\s@，,。：:！!？?、]+)/g)) {
    const w = m[1].toLowerCase();
    if (ALL.includes(w)) SEATS.forEach((k) => to.add(k));
    else if (GO.includes(w)) go = true;
    else if (ALIAS[w]) to.add(ALIAS[w]);
  }
  return { to: SEATS.filter((k) => to.has(k)), go };
}

// ---------- 組提示 ----------
const projDir = (pid) => path.join(PROJECTS, pid);
const fileLine = (f) => `${f.name}（${f.path}）`;
function lineOf(m) {
  const who = m.who === 'director' ? U() : m.who === 'system' ? '系統' : NAME[m.who] || m.who;
  const files = m.files?.length ? `\n  ${m.who === 'director' ? '附件' : '這次改動的檔案'}：${m.files.map(fileLine).join('、')}` : '';
  const hand = m.handoff ? `（交接摘要：${m.handoff}）\n` : '';
  return `[${m.ts.slice(5, 16).replace('T', ' ')}] ${who}：${hand}${m.text || ''}${files}`;
}
function preamble(pid, seat, win, mode, { memory, task, perm = 'normal' } = {}) {
  const isMain = !SEATS.includes(win);
  const dir = projDir(pid);
  return [
    `你是 Triune Tool 的 ${NAME[seat]}。你和另外兩位 AI（${SEATS.filter((k) => k !== seat).map((k) => NAME[k]).join('、')}）以及「${U()}」（使用者）在同一個專案協作，彼此平起平坐。`,
    isMain ? `你現在在「主控討論室」：大家一起討論，${U()} 用 @ 指定誰回答。` : `你現在在你自己的「分視窗」：這裡是 ${U()} 和你一對一工作的地方。`,
    `專案資料夾：${dir}`,
    (() => { const ds = sourcesOf(pid); return `讀取：整台電腦的檔案你都可以讀。${ds.length ? `${U()}的素材多半在下面的「來源資料夾」，先從這裡找，找不到再去電腦其他地方；每個來源附一份資料夾地圖，先看地圖找到大概位置再進去，不要把整個磁碟逐一列出（很花時間和額度）：\n${ds.map((d) => { const m = mapOf(d); return `- ${d}${m ? `（資料夾地圖：${m}）` : ''}`; }).join('\n')}` : `${U()}還沒設定來源資料夾，要找的東西不清楚在哪時，先問${U()}，不要在整台電腦亂找。`}`; })(),
    `輸出資料夾：${outputRoot(pid)}。你的成果和工作紀錄一律放在你自己的資料夾 ${ownDir(pid, seat)}（可以自己建子資料夾）；看過就丟的畫面、中間檔放 ${tempDir(pid)}。`,
    mode === 'exec'
      ? `目前是「動手模式」：你可以新增、修改檔案，成果放在你自己的輸出資料夾。不要刪除既有檔案，不要動 01_raw 和來源資料夾裡的檔案。`
      : `目前是「討論模式」：只能看檔案、查資料、討論，不可以新增或修改任何檔案（暫存區除外；回答後系統會檢查，有檔案被改會通知${U()}）。`,
    perm === 'full'
      ? `權限：${U()}把這個視窗設成「全開」，你可以使用所有工具和指令，包括刪除、搬移檔案；動到既有檔案前想清楚，不確定就先問。`
      : `權限：你可以使用所有工具、外掛和終端機指令。系統會擋下：刪除、搬移、改名檔案的指令；修改 01_raw 和來源資料夾${mode === 'exec' ? '' : '；討論模式下新增或修改檔案'}。被擋下時會回傳「Permission denied」之類的訊息，請改用其他做法，不要重複嘗試。`,
    `花錢：會扣款、扣點數的動作（AI 生圖、生影片、AI 配音、雲端轉錄、結帳、購買、升級方案、建立 API 金鑰）一律不能送出，系統也會擋下。需要時先用估價工具查價，回報${U()}由他決定；也不要用程式或指令直接連付費服務繞過。`,
    '規則：不寄信、不發佈、不上傳到外部；用繁體中文（台灣用語）；像在聊天群組裡一樣自然回覆，直接說重點，有自己的判斷，不要只附和別人，也不要替別人發言。',
    seat === 'antigravity' ? '找檔案先讀來源資料夾的地圖。' : '',
    `附件與檔案路徑都在本機，需要時直接讀取（圖片可以直接看）。影片可以用 ffprobe 看資訊、用 ffmpeg 抽畫面或偵測換鏡頭點來看內容。ffmpeg 的輸出${mode === 'exec' ? `：要交給${U()}的成果放你自己的輸出資料夾，看過就丟的畫面放暫存區` : `一律放在暫存區 ${tempDir(pid)}（不算修改檔案）`}；絕對不可以寫進來源資料夾或 01_raw，不可以使用 -y 覆蓋任何既有檔案。對話中有網址時可以打開來讀。`,
    memory != null ? `\n## 專案共享記憶（三位共用的筆記本）\n${memory || '（目前是空的）'}\n\n若有值得記下的事（${U()}說「記住」、定案的決定、你完成的工作），在回覆最後加上：\n【記憶】一行一件事【/記憶】\n若${U()}要你修改整份記憶，改用：【記憶全文】修改後的完整內容【/記憶全文】` : '',
    task ? `\n## 分視窗工作完成時\n請在回覆最後加上一句給主控討論室的精簡通知：【通知】一句話說明做了什麼【/通知】${memory != null ? '，並用【記憶】寫一行：做了什麼、檔案在哪。' : ''}` : '',
  ].filter(Boolean).join('\n');
}
function history(pid, win, exclude = new Set()) {
  const w = load(pid, win);
  const msgs = w.messages.slice(w.upto).filter((m) => m.status !== 'running' && !exclude.has(m.id) && m.kind !== 'typing');
  return (w.summary ? `## 先前對話摘要\n${w.summary}\n\n` : '') + `## 對話紀錄\n${msgs.map(lineOf).join('\n') || '（還沒有對話）'}`;
}

// ---------- 呼叫三位 ----------
// 結束一個程式和它開出來的所有子程式（Windows 的 child.kill() 只會關最外層，裡面的 AI 程式會留著）。
function killTree(child) {
  if (!child || child.exitCode != null) return;
  child.__stopped = true;
  if (process.platform === 'win32' && child.pid) { try { spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }).on('error', () => {}); return; } catch {} }
  // Mac：AI 程式開在自己的程式群組裡，整組一起結束。
  if (child.pid) { try { process.kill(-child.pid, 'SIGTERM'); return; } catch {} }
  try { child.kill(); } catch {}
}
function runCli(cmd, args, { cwd, input, timeoutS, onChild }) {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd, windowsHide: true, detached: process.platform !== 'win32' });
    onChild?.(child);
    let out = ''; let err = ''; let timedOut = false;
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    const t = setTimeout(() => { timedOut = true; killTree(child); }, timeoutS * 1000);
    child.on('error', (e) => { err += String(e); });
    // AI 程式提早結束時，寫入提示會出錯（EPIPE）；不接住的話整個控制台會關掉。
    child.stdin.on('error', (e) => { err += `\n寫入提示失敗：${e.code || e.message}`; });
    child.on('close', (code) => { clearTimeout(t); resolve({ code, out, err, timedOut, killed: child.killed || Boolean(child.__stopped) }); });
    if (input != null) child.stdin.end(input); else child.stdin.end();
  });
}
function lastJson(s) { try { return JSON.parse(String(s).trim().split('\n').filter((l) => l.startsWith('{')).pop()); } catch { return null; } }

async function callSeat(seat, prompt, { cwd, mode, perm = 'normal', images = [], timeoutS, onChild, dirs = [], addDirs = [], own = null }) {
  ensureDir(cwd); ensureDir(path.join(cwd, '.tri', '畫面暫存')); // 規劃模式不能建資料夾，先替它們建好
  if (process.env.TRI_FAKE_AGENT) {
    // 測試用：不呼叫模型，回一段可預期的文字；執行模式在分視窗時寫一個檔案。
    const r = await runCli(process.execPath, ['-e', `setTimeout(()=>{},${Number(process.env.FAKE_SLEEP || 0.3) * 1000})`], { cwd, timeoutS, onChild });
    if (r.killed) return { error: '已中止' };
    const ask = prompt.slice(prompt.lastIndexOf('## 這一輪') + 7).slice(0, 300).replace(/\s+/g, ' ');
    let text = `（測試）${NAME[seat]} 收到：${ask.slice(0, 80)}`;
    if (/現在是「互評」/.test(prompt)) text += `（互評：看到 ${(prompt.match(/### \S+ 的意見/g) || []).map((x) => x.slice(4, -4)).join('、') || '沒有人'} 的意見）`;
    if (/記住/.test(ask)) text += `\n【記憶】${NAME[seat]} 記下：${ask.slice(0, 40)}【/記憶】`;
    if (/【交接摘要】/.test(prompt)) text = `【交接摘要】測試摘要：主控要我做事【/交接摘要】\n${text}`;
    if (mode === 'exec' && /分視窗工作完成時/.test(prompt)) {
      const d = own || path.join(cwd, 'work', seat); ensureDir(d);
      fs.writeFileSync(path.join(d, `fake_${Date.now()}.txt`), text);
      if (process.env.FAKE_STRAY) fs.writeFileSync(path.join(cwd, `stray_${seat}_${Date.now()}.txt`), text); // 測試：成果資料夾以外的檔案
      text += '\n【通知】做好一份測試檔【/通知】\n【記憶】測試檔放在 work【/記憶】';
    }
    if (process.env.FAKE_STRAY && mode !== 'exec') fs.writeFileSync(path.join(cwd, `stray_plan_${seat}_${Date.now()}.txt`), text); // 測試：討論模式偷改檔
    if (/摘要員/.test(prompt)) text = `測試摘要（${NAME[seat]}）：大家討論了一些事。\n【記憶】摘要定案：測試【/記憶】`;
    return { text, tokens: 0, model: chosenModel(seat) || `測試-${seat}`, effort: chosenEffort(seat) || null };
  }
  const model = chosenModel(seat); const effort = chosenEffort(seat);
  const exec = mode === 'exec';
  if (seat === 'claude') {
    // 權限：預設全部放行（黑名單），只擋下面這些；被擋只回傳錯誤，Claude 會換做法，不會整則失敗。
    const mcp = claudeMcpConfigAll();
    const spend = mcp.servers.flatMap((sv) => SPEND_TOOLS.map((t) => `mcp__${sv}__${t}`));
    const full = exec && perm === 'full';
    const protect = [...dirs, path.join(cwd, '01_raw')].flatMap((d) => { const u = d.replace(/\\/g, '/'); const forms = process.platform === 'win32' ? [`/${u}`, `//${u[0].toLowerCase()}${u.slice(2)}`] : [`/${u}`]; return ['Edit', 'Write'].flatMap((t) => forms.map((f) => `${t}(${f}/**)`)); });
    const bash = (ws) => ws.map((w) => `Bash(${w}:*)`);
    const noDelete = bash(['rm', 'rmdir', 'del', 'erase', 'rd', 'Remove-Item', 'mv', 'move', 'ren', 'rename', 'Move-Item', 'Rename-Item']);
    const noWrite = ['Write', 'Edit', 'NotebookEdit', ...bash(['cp', 'copy', 'xcopy', 'robocopy', 'mkdir', 'md', 'touch', 'tee', 'Copy-Item', 'New-Item', 'Set-Content', 'Add-Content', 'Out-File']), 'Bash(ffmpeg * -y *)', 'Bash(ffmpeg -y *)'];
    const allow = ['Read', 'Glob', 'Grep', 'Bash', 'WebFetch', 'WebSearch', ...(exec ? ['Write', 'Edit'] : []), ...mcp.servers.map((sv) => `mcp__${sv}`)];
    const deny = full ? spend : [...spend, ...noDelete, ...(exec ? protect : noWrite)];
    const r = await runCli(resolveClaude(), ['-p', '--output-format', 'json', '--permission-mode', full ? 'bypassPermissions' : exec ? 'acceptEdits' : 'default',
      ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []), '--strict-mcp-config', '--mcp-config', mcp.file, ...addDirs.flatMap((d) => ['--add-dir', d]), '--allowedTools', ...allow, '--disallowedTools', ...deny],
    { cwd, input: prompt, timeoutS, onChild });
    const j = lastJson(r.out);
    if (r.killed && !r.timedOut) return { error: '已中止' };
    if (!j || j.is_error) return { error: r.timedOut ? '逾時' : (j?.result || r.err.slice(-400) || `結束代碼 ${r.code}`) };
    const u = j.usage || {};
    const used = Object.entries(j.modelUsage || {}).sort((a, b) => (b[1]?.outputTokens || 0) - (a[1]?.outputTokens || 0))[0]?.[0] || model;
    return { text: j.result || '', tokens: (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_creation_input_tokens || 0), model: used, effort: effort || null };
  }
  if (seat === 'codex') {
    const outFile = path.join(cwd, '.tri', `codex_last_${Date.now()}.txt`); ensureDir(path.dirname(outFile));
    // 權限：一律不用沙盒（沙盒看不到裝在使用者資料夾的 python、ffmpeg，會卡住；使用者決定拿掉）。
    // GPT 沒有「擋刪除、擋寫檔」的設定方式：規劃模式只靠提示詞要求不改檔；花錢那一步一律用 disabled_tools 關掉。
    const spend = codexMcpNames().flatMap((sv) => ['-c', `mcp_servers.${/^[A-Za-z0-9_-]+$/.test(sv) ? sv : JSON.stringify(sv)}.disabled_tools=${JSON.stringify(SPEND_TOOLS)}`]);
    const sandbox = ['--dangerously-bypass-approvals-and-sandbox'];
    const args = ['--search', 'exec', '--skip-git-repo-check', '-C', cwd, ...sandbox, ...spend, '-o', outFile];
    if (model) args.push('-m', model);
    if (effort) args.push('-c', `model_reasoning_effort=${effort}`);
    for (const im of images) args.push('-i', im);
    args.push('-');
    const r = await runCli(resolveCodexExe(), args, { cwd, input: prompt, timeoutS, onChild });
    let text = ''; try { text = fs.readFileSync(outFile, 'utf8'); fs.unlinkSync(outFile); } catch {}
    if (r.killed && !r.timedOut) return { error: '已中止' };
    if (!text.trim()) return { error: r.timedOut ? '逾時' : (r.err.split('\n').filter((l) => /error|錯誤/i.test(l)).slice(-3).join('\n') || `結束代碼 ${r.code}`) };
    const tok = `${r.out}\n${r.err}`.match(/tokens used\s*[:\n]\s*([\d,]+)/i)?.[1];
    const used = `${r.err}\n${r.out}`.match(/^model:\s*(\S+)/m)?.[1] || model;
    const usedEffort = `${r.err}\n${r.out}`.match(/^reasoning effort:\s*(\S+)/m)?.[1] || effort || null;
    return { text, tokens: tok ? Number(tok.replace(/,/g, '')) : null, model: used, effort: usedEffort };
  }
  if (seat === 'antigravity') {
    // 命令列參數有長度上限：完整內容寫成檔案，請 Anti 先讀。
    const f = path.join(cwd, '.tri', `anti_prompt_${Date.now()}.md`); ensureDir(path.dirname(f)); fs.writeFileSync(f, prompt);
    const short = `請先完整讀取這個檔案，裡面是你的角色、規則、對話紀錄和${U()}這一輪的要求：${f}\n讀完後直接照裡面的要求回覆（回覆內容就是你在聊天室說的話）。`;
    // 只在這次呼叫有效的權限（--settings，不改 Anti 自己的設定檔）：
    // - 規劃模式：禁止一切寫檔；執行模式：禁止寫進來源資料夾和 01_raw。
    // - 指令與外掛工具（MCP）全部放行（控制台呼叫時無法跳出詢問，沒放行的一用就整個失敗）；
    //   再用 deny 擋下刪除／搬移／改名、規劃模式的寫檔指令、會扣點數的 AI 生成外掛。deny 被擋只回傳錯誤，Anti 會改做法，不會失敗。
    // Anti 自己的 plan 模式完全不執行指令（只寫計畫），所以一律用 accept-edits，再靠上面的規則限制。
    const sf = path.join(cwd, '.tri', 'agy_tristudio_settings.json');
    const noWrite = exec ? [...dirs, path.join(cwd, '01_raw')].map((d) => `write_file(${d})`) : ['write_file(*)'];
    const cmd = (words) => `command(regex:(?i).*(^|[\\s;&|(])(${words})(\\s.*)?$)`;
    const denyCmd = [cmd('del|erase|rm|rmdir|rd|ri|remove-item|clear-content|format|move|mv|ren|rename|move-item|rename-item'),
      ...(exec ? [] : [cmd('copy|cp|xcopy|robocopy|mkdir|md|ni|new-item|set-content|sc|add-content|out-file|tee|tee-object|copy-item'), 'command(regex:.*>.*)'])];
    let antiServers = []; try { antiServers = fs.readdirSync(path.join(os.homedir(), '.gemini', 'antigravity', 'mcp')); } catch {}
    const spend = antiServers.flatMap((sv) => SPEND_TOOLS.map((t) => `mcp(${sv}/${t})`));
    const full = exec && perm === 'full';
    fs.writeFileSync(sf, JSON.stringify({ permissions: { allow: ['command(*)', 'mcp(*)', 'write_file(*)'], deny: full ? spend : [...denyCmd, ...spend, ...noWrite] } }));
    const r = await runCli(resolveAgyExe(), ['-p', short, ...(model ? ['--model', model] : []), ...(effort ? ['--effort', effort] : []), '--settings', sf, '--mode', 'accept-edits', ...addDirs.flatMap((d) => ['--add-dir', d]), '--print-timeout', `${timeoutS}s`, '--output-format', 'json'],
      { cwd, timeoutS: timeoutS + 30, onChild });
    try { fs.unlinkSync(f); } catch {}
    const j = lastJson(r.out);
    if (r.killed && !r.timedOut) return { error: '已中止' };
    if (!j?.response) return { error: r.timedOut ? '逾時' : (r.err.slice(-400) || j?.status || `結束代碼 ${r.code}`) };
    let used = model;
    if (!model) { used = agyDefault(); noteUsed('antigravity_default', used); } // 沒指定時，從 Anti 的紀錄檔讀它實際用的模型
    return { text: j.response, tokens: j.usage?.total_tokens ?? null, model: used, effort: effort || null };
  }
  return { error: '不認得的席位' };
}

// 回覆裡的標記：記憶、通知、交接摘要。標記從顯示文字裡拿掉。
function takeMarks(text) {
  // Codex 有時會留下原始的引用標記（:codex-file-citation{…}），畫面上看不懂，先拿掉。
  text = String(text).replace(/:codex-file-citation\{[^}]*\}/g, '');
  const grab = (tag) => { const out = []; text = text.replace(new RegExp(`【${tag}】([\\s\\S]*?)【/${tag}】`, 'g'), (_, x) => { out.push(x.trim()); return ''; }); return out; };
  const full = grab('記憶全文'); const mem = grab('記憶'); const note = grab('通知'); const hand = grab('交接摘要');
  return { text: text.trim(), memFull: full.at(-1) ?? null, mem, note: note.at(-1) || null, handoff: hand.at(-1) || null };
}
function applyMemory(pid, seat, marks) {
  const s = settings(pid);
  if (!s.memory) return false;
  // 「先給我審核」：寫入的內容先放進待審清單，使用者在記憶視窗採用後才會寫進去。
  const toPending = (items) => { const all = readJson(pendFile(pid), []); all.push(...items.map((x) => ({ id: id(), seat, ts: now(), ...x }))); writeFileAtomic(pendFile(pid), JSON.stringify(all, null, 2)); return 'pending'; };
  if (marks.memFull != null) { if (s.memReview) return toPending([{ text: marks.memFull, full: true }]); backupMemory(pid); saveMemory(pid, marks.memFull); return true; }
  if (marks.mem.length) {
    const day = now().slice(0, 10);
    const add = marks.mem.flatMap((x) => x.split('\n')).map((x) => x.replace(/^[-・\s]+/, '').trim()).filter(Boolean).map((x) => `- ${x}（${NAME[seat]}，${day}）`);
    if (s.memReview) return add.length ? toPending(add.map((text) => ({ text }))) : false;
    const cur = memoryText(pid).trimEnd();
    saveMemory(pid, (cur ? `${cur}\n` : '') + add.join('\n') + '\n'); return true;
  }
  return false;
}

// ---------- 檔案變化（執行模式）與版本保留 ----------
const SKIP = new Set(['_versions', '.tri', 'node_modules', '.git']);
// max：最多記幾個檔案。超過就標記 cut（沒記完），比對時不當成「檔案不見了」。
function snapshot(root, max = 30000) {
  const m = new Map(); let n = 0;
  const walk = (d) => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) { if (n > max) { m.cut = true; return; } const f = path.join(d, e.name);
      if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(f); } else { try { const s = fs.statSync(f); m.set(f, `${s.size}:${s.mtimeMs}`); n++; } catch {} } } };
  walk(root); return m;
}
// 回答前後的檔案快照：專案資料夾＋輸出資料夾（輸出在專案外時），暫存區不算。
function snapAll(pid) {
  const cwd = projDir(pid); const out = outputRoot(pid); const m = snapshot(cwd);
  if (!within(cwd, out)) { const o = snapshot(out); for (const [k, v] of o) m.set(k, v); if (o.cut) m.cut = true; }
  const tmp = tempDir(pid); for (const k of [...m.keys()]) if (within(tmp, k)) m.delete(k);
  return m;
}
function checkGuard(pid, win, seat, guard) {
  for (const [d, before] of guard) {
    if (before.cut) continue; // 太大的資料夾不做前後比對（每次回答都整個掃一遍會卡住）
    const after = snapshot(d, GUARD_MAX); if (after.cut) continue;
    const bad = [...changed(before, after).map((f) => `新增或修改：${path.relative(d, f)}`), ...[...before.keys()].filter((f) => !after.has(f)).map((f) => `不見了：${path.relative(d, f)}`)];
    if (bad.length) push(pid, win, { who: 'system', kind: 'error', text: `⚠ 警告：${NAME[seat]} 這次回答期間，來源資料夾「${d}」有檔案被動過（來源資料夾在討論、動手模式不應該被改）。請檢查：\n${bad.slice(0, 20).join('\n')}${bad.length > 20 ? `\n…還有 ${bad.length - 20} 個` : ''}\n（也可能是你或其他程式同時在改這個資料夾。）` });
  }
}
const GUARD_MAX = 5000;
// 討論模式：回答前後比對專案資料夾（.tri 暫存除外），有檔案被動過就在對話裡警告。只能提醒，不能阻止。
function checkPlan(pid, win, seat, cwd, before, others) {
  if (before.cut) return;
  const after = snapAll(pid); if (after.cut) return;
  const skip = (f) => f.includes(`${path.sep}.tri${path.sep}`);
  const bad = [...changed(before, after).filter((f) => !skip(f)).map((f) => `新增或修改：${path.relative(cwd, f)}`), ...[...before.keys()].filter((f) => !skip(f) && !after.has(f)).map((f) => `不見了：${path.relative(cwd, f)}`)];
  if (bad.length) push(pid, win, { who: 'system', kind: 'error', text: `⚠ 注意：${NAME[seat]} 在「討論」模式回答期間，專案或輸出資料夾有 ${bad.length} 個檔案被動過（討論模式不應該改檔${others ? '；這段時間也有其他 AI 在同一個專案工作，不一定是它' : ''}）：\n${bad.slice(0, 20).join('\n')}${bad.length > 20 ? `\n…等 ${bad.length} 個` : ''}` });
}
function changed(before, after) { return [...after].filter(([f, sig]) => before.get(f) !== sig).map(([f]) => f); }
function keepVersions(pid, seat, files) {
  if (!files.length) return null;
  const root = projDir(pid); const out = outputRoot(pid);
  const dst = path.join(root, '_versions', `${now().replace(/[-:]/g, '').slice(0, 15)}_${seat}`);
  for (const f of files) {
    try { if (fs.statSync(f).size > 300 * 1024 * 1024) continue; const to = within(root, f) ? path.join(dst, path.relative(root, f)) : path.join(dst, '輸出資料夾', path.relative(out, f)); ensureDir(path.dirname(to)); fs.copyFileSync(f, to); } catch {}
  }
  return dst;
}
const MEDIA = /\.(png|jpe?g|webp|gif|svg|mp4|webm|mov)$/i;

// ---------- 摘要 ----------
export async function summarize(pid, win, seat, { auto = false } = {}) {
  const s = settings(pid); seat = SEATS.includes(seat) ? seat : s.summarizer;
  const w = load(pid, win);
  const done = w.messages.filter((m) => m.status !== 'running');
  const cut = Math.max(w.upto, w.messages.length - KEEP_RAW);
  if (cut <= w.upto) return { skipped: true, reason: '新的對話還不多，不需要摘要' };
  if (running.has(seat)) return { error: `${NAME[seat]} 還在忙，等它回完再摘要，或改請別人摘要` };
  const part = w.messages.slice(w.upto, cut).filter((m) => m.status !== 'running');
  const prompt = `${preamble(pid, seat, win, 'plan', { memory: s.memory ? memoryText(pid) : null })}\n\n你這次的角色是「摘要員」。請把下面的舊摘要和對話整理成一份新的摘要，讓之後加入的人不讀原文也能接著討論。\n保留：定案的決定、各自的主張與理由、還沒解決的問題、檔案與版本位置、${U()}的偏好。用條列，精簡但不要漏掉決定。\n${s.memory ? '定案的事請另外用【記憶】標記寫入共享記憶。' : ''}\n\n## 舊摘要\n${w.summary || '（無）'}\n\n## 要整理的對話\n${part.map(lineOf).join('\n')}\n\n## 這一輪\n請輸出新的摘要。`;
  const note = push(pid, win, { who: 'system', kind: 'notice', status: 'running', text: `${auto ? '對話量到了門檻，' : ''}${NAME[seat]} 正在整理摘要…` });
  const r = await withSeat(seat, pid, win, note.id, (onChild) => callSeat(seat, prompt, { cwd: projDir(pid), mode: 'plan', timeoutS: 900, onChild, dirs: protectDirs(pid) }));
  if (r.error) { patch(pid, win, note.id, { status: 'error', text: `摘要沒有完成：${r.error}` }); return { error: r.error }; }
  const mk = takeMarks(r.text); applyMemory(pid, seat, mk);
  w.summary = mk.text; w.upto = cut;
  patch(pid, win, note.id, { status: 'done', text: `${NAME[seat]} 整理了摘要（前 ${cut} 則對話已壓縮，之後大家讀摘要＋最近 ${w.messages.length - cut} 則）。`, summary: mk.text });
  return { ok: true, upto: cut, done: done.length };
}

// 每位工作的起訖時間（最近 100 筆），用來判斷「改了哪些檔案」時有沒有別人同時在做。
const spans = [];
async function withSeat(seat, pid, win, msgId, fn) {
  running.set(seat, { pid, win, msgId, since: now(), child: null });
  const span = { seat, pid, start: Date.now(), end: null }; spans.push(span); if (spans.length > 100) spans.shift();
  // 找不到 AI 程式等意外錯誤，一律變成「沒有回答成功」，不讓訊息一直停在「回答中」。
  try { return await fn((child) => { const r = running.get(seat); if (r) r.child = child; }); }
  catch (e) { return { error: e?.message || String(e) }; }
  finally { running.delete(seat); span.end = Date.now(); }
}
// 停止：指定 seat 時只停那一位，沒指定就停這個視窗裡所有正在回答的。
export function stop(pid, win, seat = null) {
  let n = 0;
  for (const [k, r] of running) if (r.pid === pid && (!win || r.win === win) && (!seat || k === seat)) { killTree(r.child); n++; }
  return { stopped: n };
}

// 錯誤訊息翻成白話，附上怎麼處理；原始訊息留在最後一行，方便回報問題。
function friendlyError(err, mode) {
  const e = String(err || '');
  const tip = (() => {
    if (e === '已中止') return null;
    if (e === '逾時') return `回答太久，超過時間上限（${mode === 'exec' ? '30' : '10'} 分鐘）已停止。可以把工作拆小一點再問一次。`;
    const perm = e.match(/required the "(\w+)" permission/);
    if (perm) return `它想用的功能（${{ mcp: '外掛工具', command: '終端機指令', read_file: '讀檔', write_file: '寫檔' }[perm[1]] || perm[1]}）被系統擋下，這一輪沒有產生回答。再問一次通常就好；一直發生的話，可以把這個視窗切到「全開」。`;
    if (/rate.?limit|usage limit|quota|exceeded|429|too many requests|credit/i.test(e)) return '這位 AI 的額度用完，或暫時被限制使用。稍後再試，或先請別位回答。';
    if (/unauthori[sz]ed|401|403|log ?in|sign ?in|auth|token expired|credentials/i.test(e)) return '這位 AI 需要重新登入：在它自己的 App 或終端機登入一次，再回來問。';
    if (/找不到|ENOENT|not recognized|not found.*(claude|codex|agy)/i.test(e)) return '找不到這位 AI 的程式，可能還沒安裝或沒登入。請重跑一次安裝檢查。';
    if (/overloaded|529|503|502|500|internal server|unavailable/i.test(e)) return 'AI 的伺服器暫時太忙，稍後再試一次。';
    if (/ECONN|ETIMEDOUT|ENOTFOUND|getaddrinfo|network|fetch failed|socket/i.test(e)) return '連不上網路或 AI 的伺服器。檢查網路後再試一次。';
    if (/context|too long|max.*tokens|prompt is too long/i.test(e)) return '這個視窗的對話太長了。按上方的用量條，選「立即摘要」後再問一次。';
    return '發生沒預料到的錯誤。再問一次看看；一直發生的話，把下面的原始訊息拿給 Claude 看。';
  })();
  if (!tip) return e;
  return `${tip}\n原始訊息：${e.replace(/\s+/g, ' ').slice(0, 300)}`;
}

// ---------- 一位回答一次 ----------
async function answer(pid, win, seat, { round = '', excludeIds, taskFrom = null, images = [], second = null }) {
  const s = settings(pid); const mode = s.modes[win] || (SEATS.includes(win) ? 'exec' : 'plan');
  const ph = push(pid, win, { who: seat, status: 'running', text: '', round: second ? 2 : 1 });
  if (running.has(seat)) { patch(pid, win, ph.id, { status: 'error', text: `${NAME[seat]} 還在回答別的地方的問題，等它回完再叫一次。` }); return null; }
  const isSeatWin = SEATS.includes(win);
  const perm = mode === 'exec' && s.perms?.[win] === 'full' ? 'full' : 'normal'; // 全開只在執行模式有效
  const pre = preamble(pid, seat, win, mode, { memory: s.memory ? memoryText(pid) : null, task: isSeatWin && mode === 'exec', perm });
  const hist = second ? second.history : history(pid, win, excludeIds);
  const ask = second ? second.ask : round;
  const prompt = `${pre}\n\n${hist}\n\n## 這一輪\n${ask}`;
  const cwd = projDir(pid);
  const before = snapAll(pid); // 動手：記錄做了哪些檔案；討論：事後檢查有沒有偷改
  // 來源資料夾：回答前後比對，有變動就警告（太大的、或包含專案／輸出的資料夾略過）
  const guard = sourcesOf(pid).filter((d) => !within(d, cwd) && !within(d, outputRoot(pid))).map((d) => [d, snapshot(d, GUARD_MAX)]);
  const own = ownDir(pid, seat); if (mode === 'exec') ensureDir(own); // 每位自己的成果資料夾
  ensureDir(tempDir(pid)); // 討論模式不能建資料夾，先替它們建好暫存區
  const t0 = Date.now();
  const r = await withSeat(seat, pid, win, ph.id, (onChild) => callSeat(seat, prompt, { cwd, mode, perm, images, timeoutS: mode === 'exec' ? 1800 : 600, onChild, dirs: protectDirs(pid), addDirs: within(cwd, outputRoot(pid)) ? [] : [outputRoot(pid)], own }));
  // 這段時間有沒有別人也在同一個專案工作（時間有重疊就算）。
  const t1 = Date.now(); const others = spans.some((x) => x.pid === pid && x.seat !== seat && x.start <= t1 && (x.end == null || x.end >= t0));
  checkGuard(pid, win, seat, guard);
  if (mode !== 'exec') checkPlan(pid, win, seat, cwd, before, others);
  if (r.error) { patch(pid, win, ph.id, { status: 'error', text: `${NAME[seat]} 沒有回答成功：${friendlyError(r.error, mode)}` }); return null; }
  const mk = takeMarks(r.text);
  const memWrote = applyMemory(pid, seat, mk);
  let files = [];
  let ver = null;
  if (mode === 'exec') {
    // 「做了哪些檔案」：自己的輸出資料夾裡的一定算自己的；別位的輸出資料夾不算；
    // 其他地方的變動，只有這段時間沒有別人在同一個專案工作時才算自己的（不然分不出是誰做的）。
    const all = changed(before, snapAll(pid)).filter((f) => !f.includes(`${path.sep}.tri${path.sep}`));
    const mates = SEATS.filter((k) => k !== seat).map((k) => ownDir(pid, k));
    const ch = all.filter((f) => within(own, f) || (!others && !mates.some((d) => within(d, f))));
    ver = keepVersions(pid, seat, ch);
    files = ch.slice(0, 30).map((f) => ({ path: f, name: within(cwd, f) ? path.relative(cwd, f) : path.relative(path.dirname(outputRoot(pid)), f) }));
  }
  noteUsed(seat, r.model);
  const m = patch(pid, win, ph.id, { status: 'done', text: mk.text, files, tokens: r.tokens, model: r.model || undefined, effort: r.effort || undefined, memory: memWrote || undefined, handoff: mk.handoff || undefined, version: ver || undefined });
  // 分視窗有成果：在主控放一則精簡通知（回到派工的那個主控；沒有就第一個主控）。
  if (isSeatWin && (files.length || mk.note)) {
    const target = taskFrom || settings(pid).mains[0]?.id;
    if (target) push(pid, target, { who: 'system', kind: 'notice', from: seat, link: seat, text: `${NAME[seat]}：${mk.note || mk.text.split('\n')[0].slice(0, 80)}`, files: files.filter((f) => MEDIA.test(f.path)).slice(0, 4) });
  }
  return m;
}

// ---------- 送出一則訊息 ----------
export function send(pid, win, text, files = [], { remote = false } = {}) {
  if (!validWin(pid, win)) throw new Error('沒有這個視窗');
  text = String(text || '').trim(); files = (files || []).filter((f) => { if (!f?.path) return false; let p; try { p = realPath(f.path); return !badDir(p) && fs.statSync(p).isFile(); } catch { return false; } }).slice(0, 20);
  if (!text && !files.length) throw new Error('沒有內容');
  const isSeatWin = SEATS.includes(win);
  const at = parseAt(text);
  const to = isSeatWin ? [win] : at.to;
  const me = push(pid, win, { who: 'director', text, files, to });
  if (!to.length) return { message: me, note: '沒有 @ 任何人，這則只留在對話裡。' };
  const images = files.filter((f) => /\.(png|jpe?g|webp)$/i.test(f.path)).map((f) => f.path);
  const s = settings(pid);
  (async () => {
    await autoSummarize(pid, win);
    if (!isSeatWin && at.go) { await Promise.all(to.map((seat) => handoff(pid, win, seat, me, images))); return; }
    const head = `${U()}剛才${isSeatWin ? '對你說' : ` @ 了 ${to.map((k) => NAME[k]).join('、')}`}：\n${text}${files.length ? `\n附件：${files.map(fileLine).join('、')}` : ''}`;
    // 互評：只有一輪。每位回答使用者這則的同時，看另外兩位「最近一次」的發言，表態同意或不同意。
    const review = !isSeatWin && s.answer === 'review';
    const latest = (seat) => load(pid, win).messages.filter((m) => m.who === seat && m.status === 'done' && m.ts <= me.ts).at(-1);
    await Promise.all(to.map((seat) => {
      if (!review) return answer(pid, win, seat, { round: `${head}\n${to.length > 1 ? '這一輪其他被點名的人也會各自回答，你看不到他們這一輪的答案，請獨立給出你的看法。' : ''}`, images });
      const others = SEATS.filter((k) => k !== seat).map((k) => [k, latest(k)]).filter(([, m]) => m);
      const ask = others.length
        ? `${head}\n\n現在是「互評」。下面是另外${others.length === 1 ? '一位' : '兩位'}最近一次的發言：\n\n${others.map(([k, m]) => `### ${NAME[k]} 的意見\n${m.text}`).join('\n\n')}\n\n請在同一則回覆裡完成：\n1. 回應${U()}這則的意見或問題。\n2. 針對另外${others.length === 1 ? '這位' : '兩位'}的觀點逐點表態：同意哪裡、不同意哪裡、為什麼；必要時修正你自己先前的看法。\n不要只是附和，同意的部分一句帶過即可，重點放在分歧和你的判斷。${to.length > 1 ? '其他被點名的人這一輪也在同時回答，你看不到他們這一輪的新內容。' : ''}`
        : `${head}\n（現在是「互評」，但另外兩位在這個討論室還沒有發言，請先獨立回答。）`;
      return answer(pid, win, seat, { second: { history: history(pid, win), ask }, images });
    }));
  })().catch((e) => push(pid, win, { who: 'system', kind: 'error', text: `出錯了：${e.message}` }));
  return { message: me, to };
}

// 派到分視窗：先摘要主控討論，帶著摘要與任務進分視窗開工。
async function handoff(pid, mainWin, seat, msg, images) {
  const task = msg.text.replace(/@[^\s@]+/g, (x) => (parseAt(x).to.length || parseAt(x).go ? '' : x)).replace(/\s+/g, ' ').trim();
  push(pid, mainWin, { who: 'system', kind: 'notice', from: seat, link: seat, text: `已派 ${NAME[seat]} 到分視窗：${task.slice(0, 60)}` });
  const mainTitle = settings(pid).mains.find((m) => m.id === mainWin)?.title || '主控';
  await autoSummarize(pid, seat);
  const tm = push(pid, seat, { who: 'director', text: task, files: msg.files, from: mainWin, kind: 'task', note: `從「${mainTitle}」派來` });
  const ask = `${U()}在「${mainTitle}」把這件工作派給你，請在你的分視窗完成：\n${task}${msg.files?.length ? `\n附件：${msg.files.map(fileLine).join('、')}` : ''}\n\n開始前，請先在回覆最前面用【交接摘要】…【/交接摘要】寫下你從主控討論帶過來的重點（定案、要求、別人提醒的注意事項），之後接著做事並回報結果。\n\n## 主控討論室的內容（交接用）\n${history(pid, mainWin)}`;
  await answer(pid, seat, seat, { round: ask, images, taskFrom: mainWin, excludeIds: new Set([tm.id]) });
  // 交接摘要顯示在分視窗開頭，也讓之後的對話讀得到。
}

// 動手前若超過門檻，先自動摘要。
export async function autoSummarize(pid, win) {
  const s = settings(pid);
  if (context(pid, win) > s.threshold) return summarize(pid, win, s.summarizer, { auto: true });
  return null;
}

// ---------- 附件與檔案 ----------
export function uploadTarget(pid, name) {
  const safe = String(name || 'file').replace(/[\\/:*?"<>|\x00-\x1f]/g, '_').slice(-120) || 'file';
  const dir = path.join(projDir(pid), '00_chat_files', now().slice(0, 10));
  ensureDir(dir);
  // 先「佔住」檔名（已經有人用就換下一個編號）：同時上傳好幾張都叫 image.jpg 的照片也不會互相蓋掉。
  const e = path.extname(safe);
  for (let i = 1; i < 10000; i++) {
    const f = path.join(dir, i === 1 ? safe : `${path.basename(safe, e)}_${i}${e}`);
    try { fs.closeSync(fs.openSync(f, 'wx')); return f; } catch (err) { if (err.code !== 'EEXIST') throw err; }
  }
  throw new Error('同名檔案太多，請改個檔名');
}
export function listFiles(pid, q = '') {
  const root = projDir(pid); const outRoot = outputRoot(pid); const out = [];
  const walk = (d, base, prefix = '') => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) { if (out.length > 4000) return; const f = path.join(d, e.name);
      if (e.isDirectory()) { if (!SKIP.has(e.name) && e.name !== '暫存') walk(f, base, prefix); } else { try { const s = fs.statSync(f); out.push({ path: f, name: prefix + path.relative(base, f), size: s.size, mtime: s.mtimeMs }); } catch {} } } };
  walk(root, root);
  if (!within(root, outRoot)) walk(outRoot, outRoot, '輸出／');
  const k = String(q).toLowerCase();
  return out.filter((f) => !k || f.name.toLowerCase().includes(k)).sort((a, b) => b.mtime - a.mtime).slice(0, 300);
}
