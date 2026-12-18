// 使用者控制：暫停／開始、中止執行中的代理、Claude 收件匣。只動檔案，不寫資料庫，控制台與 CLI 共用。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { HUB, ensureDir, fail, newId, now, writeFileAtomic } from './util.mjs';

export const PAUSE_FILE = path.join(HUB, 'PAUSED');
export const RUNNING_DIR = path.join(HUB, 'running');
export const INBOX_DIR = path.join(HUB, 'inbox');

export function pauseState() {
  if (!fs.existsSync(PAUSE_FILE)) return { paused: false };
  try { return { paused: true, ...JSON.parse(fs.readFileSync(PAUSE_FILE, 'utf8')) }; } catch { return { paused: true }; }
}

export function pause(note, by = 'director') {
  writeFileAtomic(PAUSE_FILE, JSON.stringify({ at: now(), by, note: note || '' }));
  return pauseState();
}

export function resume() {
  try { fs.unlinkSync(PAUSE_FILE); } catch {}
  return pauseState();
}

function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// 執行中的代理程式（由 dispatchOne 登記）。程式已不在的登記檔視為殘留，一併清掉。
export function listRunning() {
  if (!fs.existsSync(RUNNING_DIR)) return [];
  const out = [];
  for (const f of fs.readdirSync(RUNNING_DIR)) {
    if (!f.endsWith('.json')) continue;
    const p = path.join(RUNNING_DIR, f);
    let r; try { r = JSON.parse(fs.readFileSync(p, 'utf8')); } catch { continue; }
    if (!pidAlive(r.pid)) { try { fs.unlinkSync(p); } catch {} continue; }
    out.push({ ...r, elapsed_s: Math.round((Date.now() - Date.parse(r.started_at)) / 1000) });
  }
  return out.sort((a, b) => a.started_at.localeCompare(b.started_at));
}

// 立即中止：先留中止旗標（讓派工紀錄寫「使用者中止」），再結束整個程式樹。
export function stop(dispatchId) {
  const r = listRunning().find((x) => x.id === dispatchId);
  if (!r) fail('NOT_RUNNING', `${dispatchId} 目前沒有在執行。`);
  fs.writeFileSync(path.join(RUNNING_DIR, `${dispatchId}.stop`), now());
  try { if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(r.pid), '/T', '/F'], { stdio: 'ignore' }); else process.kill(r.pid, 'SIGTERM'); } catch {}
  return { stopped: dispatchId, slot: r.slot, ref: `${r.refKind}:${r.refId}` };
}

// Claude 收件匣：Claude 不能被程式喚醒，使用者在控制台交給 Claude 的事先放這裡，
// 使用者下次在對話裡叫 Claude 時，Claude 先處理收件匣。
export function addInbox({ project, kind, ref, text, by = 'director' }) {
  ensureDir(INBOX_DIR);
  const id = newId('IN');
  const item = { id, project: project || null, kind, ref: ref || null, text: text || '', by, status: 'open', created_at: now() };
  writeFileAtomic(path.join(INBOX_DIR, `${id}.json`), JSON.stringify(item, null, 2));
  return item;
}

export function listInbox({ all = false } = {}) {
  if (!fs.existsSync(INBOX_DIR)) return [];
  return fs.readdirSync(INBOX_DIR).filter((f) => f.endsWith('.json'))
    .map((f) => { try { return JSON.parse(fs.readFileSync(path.join(INBOX_DIR, f), 'utf8')); } catch { return null; } })
    .filter((x) => x && (all || x.status === 'open'))
    .sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export function closeInbox(id, note) {
  const p = path.join(INBOX_DIR, `${id}.json`);
  if (!fs.existsSync(p)) fail('NO_INBOX', `收件匣沒有 ${id}。`);
  const item = JSON.parse(fs.readFileSync(p, 'utf8'));
  Object.assign(item, { status: 'done', done_at: now(), note: note || '' });
  writeFileAtomic(p, JSON.stringify(item, null, 2));
  return item;
}

// 對話紀錄：使用者在控制台打的筆記、確認過的指令、Claude 在對話串裡的回覆。
// 只追加、不改寫（每個專案一個 jsonl），控制台把它和協調器事件一起投影成對話串。
export const logFile = (project) => path.join(HUB, 'runs', project, 'director_log.jsonl');

export function addLog({ project, thread = 'main', kind = 'note', text = '', by = 'director', card = null, job = null, extra = null }) {
  if (!project) fail('NEED_PROJECT', '要指定專案。');
  ensureDir(path.dirname(logFile(project)));
  const item = { id: newId('L'), ts: now(), project, thread, kind, by, text: String(text), card, job, ...(extra ? { extra } : {}) };
  fs.appendFileSync(logFile(project), JSON.stringify(item) + '\n', 'utf8');
  return item;
}

export function listLog(project) {
  try {
    return fs.readFileSync(logFile(project), 'utf8').split('\n').filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}
