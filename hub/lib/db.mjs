// SQLite 資料庫（node:sqlite）、單一實例鎖、冪等請求、事件紀錄。
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { HUB, ensureDir, fail, now, sha256, stableJson } from './util.mjs';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
CREATE TABLE IF NOT EXISTS seats (
  slot TEXT PRIMARY KEY, platform TEXT, entry TEXT, mode TEXT,
  allowed_tools TEXT, test_result TEXT, tested_at TEXT, notes TEXT);
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY, title TEXT, brand TEXT, brand_snapshot TEXT,
  brand_sha256 TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS requests (
  request_id TEXT PRIMARY KEY, command TEXT, args_hash TEXT, result TEXT, created_at TEXT);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT, kind TEXT,
  actor TEXT, detail TEXT, created_at TEXT);

CREATE TABLE IF NOT EXISTS meetings (
  id TEXT PRIMARY KEY, project_id TEXT, title TEXT, mode TEXT, host TEXT,
  participants TEXT, agenda_rev INTEGER, round INTEGER, status TEXT,
  paused_reason TEXT, created_at TEXT, updated_at TEXT);
CREATE TABLE IF NOT EXISTS agendas (
  meeting_id TEXT, rev INTEGER, body TEXT, sha256 TEXT, created_at TEXT,
  PRIMARY KEY (meeting_id, rev));
CREATE TABLE IF NOT EXISTS absences (
  meeting_id TEXT, agenda_rev INTEGER, round INTEGER, slot TEXT, reason TEXT,
  resolution TEXT, created_at TEXT, PRIMARY KEY (meeting_id, agenda_rev, round, slot));
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, meeting_id TEXT, agenda_rev INTEGER, round INTEGER,
  slot TEXT, seq INTEGER, body TEXT, reply_to TEXT, checked TEXT, position TEXT,
  change_or_reason TEXT, sealed_at TEXT, source TEXT, created_at TEXT,
  UNIQUE (meeting_id, agenda_rev, round, slot));
CREATE TABLE IF NOT EXISTS blockers (
  id TEXT PRIMARY KEY, meeting_id TEXT, message_id TEXT, slot TEXT, severity TEXT,
  text TEXT, status TEXT, resolution TEXT, created_at TEXT, resolved_at TEXT);
CREATE TABLE IF NOT EXISTS decisions (
  id TEXT PRIMARY KEY, project_id TEXT, meeting_id TEXT, body TEXT, sha256 TEXT,
  status TEXT, supersedes TEXT, approved_at TEXT, created_at TEXT);

CREATE TABLE IF NOT EXISTS tasks (
  project_id TEXT, task_id TEXT, title TEXT, area TEXT, maker TEXT,
  checkers TEXT, deps TEXT, apps TEXT, decision_id TEXT, status TEXT,
  validity TEXT, health TEXT, attempt INTEGER, approved_attempt INTEGER,
  note TEXT, created_at TEXT, updated_at TEXT, PRIMARY KEY (project_id, task_id));
CREATE TABLE IF NOT EXISTS attempts (
  project_id TEXT, task_id TEXT, attempt INTEGER, actor TEXT, dir TEXT,
  status TEXT, started_at TEXT, heartbeat_at TEXT, submitted_at TEXT,
  manifest_sha256 TEXT, verdict TEXT, checker TEXT, evidence TEXT, verified_at TEXT,
  PRIMARY KEY (project_id, task_id, attempt));
CREATE TABLE IF NOT EXISTS artifacts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT, task_id TEXT,
  attempt INTEGER, rel_path TEXT, abs_path TEXT, sha256 TEXT, size INTEGER);
CREATE TABLE IF NOT EXISTS inputs (
  project_id TEXT, task_id TEXT, attempt INTEGER, artifact_id INTEGER,
  PRIMARY KEY (project_id, task_id, attempt, artifact_id));
CREATE TABLE IF NOT EXISTS locks (
  app TEXT PRIMARY KEY, holder TEXT, project_id TEXT, task_id TEXT,
  attempt INTEGER, acquired_at TEXT);

CREATE TABLE IF NOT EXISTS dispatches (
  id TEXT PRIMARY KEY, project_id TEXT, ref_kind TEXT, ref_id TEXT, slot TEXT,
  work_dir TEXT, status TEXT, dispatched_at TEXT, acked_at TEXT, replied_at TEXT,
  verified_at TEXT, duration_s REAL, tokens INTEGER, session_id TEXT, error TEXT);
CREATE TABLE IF NOT EXISTS releases (
  id TEXT PRIMARY KEY, project_id TEXT, tasks TEXT, manifest TEXT,
  manifest_sha256 TEXT, status TEXT, decision_id TEXT, created_at TEXT,
  approved_at TEXT, published_at TEXT);
`;

let db;
export function openDb() {
  if (db) return db;
  ensureDir(HUB);
  db = new DatabaseSync(path.join(HUB, 'tri.db'));
  db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  db.exec(SCHEMA);
  db.prepare("INSERT OR IGNORE INTO meta (key, value) VALUES ('schema_version', '1')").run();
  return db;
}

export function tx(fn) {
  const d = openDb();
  d.exec('BEGIN IMMEDIATE');
  try {
    const r = fn(d);
    d.exec('COMMIT');
    return r;
  } catch (e) {
    d.exec('ROLLBACK');
    throw e;
  }
}

export const q = {
  get: (sql, ...a) => openDb().prepare(sql).get(...a),
  all: (sql, ...a) => openDb().prepare(sql).all(...a),
  run: (sql, ...a) => openDb().prepare(sql).run(...a),
};

export function logEvent(projectId, kind, actor, detail) {
  q.run('INSERT INTO events (project_id, kind, actor, detail, created_at) VALUES (?,?,?,?,?)',
    projectId || null, kind, actor || null,
    typeof detail === 'string' ? detail : JSON.stringify(detail ?? {}), now());
}

// 冪等：同 request_id 同內容回傳原結果；同 request_id 不同內容拒絕。
export function idempotent(requestId, command, args, fn) {
  if (!requestId) return fn();
  const argsHash = sha256(stableJson({ command, args }));
  const prev = q.get('SELECT * FROM requests WHERE request_id = ?', requestId);
  if (prev) {
    if (prev.args_hash !== argsHash) fail('REQUEST_ID_REUSED', `request_id ${requestId} 已用於不同內容的請求，拒絕執行。`);
    return { ...JSON.parse(prev.result), replayed: true };
  }
  const result = fn();
  q.run('INSERT INTO requests (request_id, command, args_hash, result, created_at) VALUES (?,?,?,?,?)',
    requestId, command, argsHash, JSON.stringify(result ?? {}), now());
  return result;
}

// 單一協調器實例鎖（hub/.lock，內含 pid 與啟動時間）。
const LOCK = () => path.join(HUB, '.lock');
function pidAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
export function acquireInstanceLock() {
  ensureDir(HUB);
  const info = JSON.stringify({ pid: process.pid, started_at: now() });
  for (let i = 0; i < 2; i++) {
    try {
      fs.writeFileSync(LOCK(), info, { flag: 'wx' });
      return () => { try { if (JSON.parse(fs.readFileSync(LOCK(), 'utf8')).pid === process.pid) fs.unlinkSync(LOCK()); } catch {} };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let holder;
      try { holder = JSON.parse(fs.readFileSync(LOCK(), 'utf8')); } catch { holder = null; }
      if (holder && pidAlive(holder.pid)) {
        fail('HUB_BUSY', `另一個協調器正在執行（pid ${holder.pid}，${holder.started_at} 開始）。請等它結束。`);
      }
      // 持有者已不存在：接手並留下紀錄。
      try { fs.unlinkSync(LOCK()); } catch {}
      process.stderr.write(`[tri] 前一個協調器（pid ${holder?.pid}）已不存在，接手實例鎖。\n`);
    }
  }
  fail('HUB_BUSY', '無法取得協調器實例鎖。');
}

export function backupDb(label) {
  const dir = ensureDir(path.join(HUB, 'backups'));
  const ts = now().replace(/[-:]/g, '').replace(/\..+/, '');
  const file = path.join(dir, `${ts}_${label}.db`).replace(/\\/g, '/');
  openDb().exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  return file;
}
