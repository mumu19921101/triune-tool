// 交付：候選包（05_review/_releases/<release_id>）→ 使用者核准同一個 manifest → 協調器寫入 06_delivery/<release_id>（只寫一次）。
import fs from 'node:fs';
import path from 'node:path';
import { backupDb, logEvent, q } from './db.mjs';
import { projectDir } from './project.mjs';
import { getTask } from './task.mjs';
import { assertId, ensureDir, fail, now, parseList, sha256, sha256File, stableJson } from './util.mjs';

const stageDir = (p, rid) => path.join(projectDir(p), '05_review', '_releases', rid);
const deliveryDir = (p, rid) => path.join(projectDir(p), '06_delivery', rid);

function getRelease(rid) {
  const r = q.get('SELECT * FROM releases WHERE id = ?', rid);
  if (!r) fail('NO_RELEASE', `找不到交付包 ${rid}`);
  return { ...r, manifest: JSON.parse(r.manifest) };
}

export function candidate(projectId, rid, { tasks }) {
  assertId(rid, 'release_id');
  if (q.get('SELECT 1 FROM releases WHERE id = ?', rid)) fail('EXISTS', `release_id ${rid} 已用過；每次交件請用新的 release_id。`);
  const list = parseList(tasks);
  if (!list.length) fail('NO_TASKS', '請用 --tasks 指定要交付的工單。');
  const files = [];
  for (const tid of list) {
    const t = getTask(projectId, tid);
    if (t.status !== 'DONE' || t.validity !== 'VALID') fail('NOT_DELIVERABLE', `${tid} 是 ${t.status}／${t.validity}，不能交付。`);
    for (const a of q.all('SELECT * FROM artifacts WHERE project_id = ? AND task_id = ? AND attempt = ?', projectId, tid, t.approved_attempt)) {
      if (sha256File(a.abs_path) !== a.sha256) fail('ARTIFACT_CHANGED', `${tid}/${a.rel_path} 與核准版本雜湊不符。`);
      files.push({ task: tid, attempt: t.approved_attempt, path: `${tid}/${a.rel_path}`, src: a.abs_path, sha256: a.sha256, size: a.size });
    }
  }
  const dir = stageDir(projectId, rid);
  if (fs.existsSync(dir)) fail('EXISTS', `${dir} 已存在。`);
  for (const f of files) {
    const dest = path.join(dir, 'files', f.path);
    ensureDir(path.dirname(dest));
    fs.copyFileSync(f.src, dest);
    if (sha256File(dest) !== f.sha256) fail('COPY_MISMATCH', `複製後雜湊不符：${f.path}`);
  }
  const manifest = files.map(({ src, ...rest }) => rest);
  const msha = sha256(stableJson(manifest));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ release_id: rid, project: projectId, manifest_sha256: msha, files: manifest }, null, 2));
  q.run(`INSERT INTO releases (id, project_id, tasks, manifest, manifest_sha256, status, created_at)
    VALUES (?,?,?,?,?, 'CANDIDATE', ?)`, rid, projectId, JSON.stringify(list), JSON.stringify(manifest), msha, now());
  logEvent(projectId, 'release_candidate', 'claude', { rid, files: files.length, msha });
  return { release: rid, files: files.length, manifest_sha256: msha, staging: dir };
}

export function approve(rid, manifestSha) {
  const r = getRelease(rid);
  if (r.status !== 'CANDIDATE') fail('BAD_STATE', `${rid} 是 ${r.status}。`);
  if (manifestSha !== r.manifest_sha256) fail('MANIFEST_MISMATCH', `使用者確認的 manifest（${manifestSha}）和候選包（${r.manifest_sha256}）不是同一版。`);
  q.run("UPDATE releases SET status = 'APPROVED', approved_at = ? WHERE id = ?", now(), rid);
  logEvent(r.project_id, 'release_approved', 'director', { rid, manifestSha });
  return { release: rid, status: 'APPROVED' };
}

export function publish(rid) {
  const r = getRelease(rid);
  if (r.status !== 'APPROVED') fail('NOT_APPROVED', `${rid} 尚未經使用者核准（目前 ${r.status}）。`);
  // 交付當下再核對一次：任何工單換版或失效都擋下。
  for (const f of r.manifest) {
    const t = getTask(r.project_id, f.task);
    if (t.status !== 'DONE' || t.validity !== 'VALID' || t.approved_attempt !== f.attempt) {
      q.run("UPDATE releases SET status = 'VOID' WHERE id = ?", rid);
      fail('RELEASE_VOID', `${f.task} 已換版或失效（目前 a${t.approved_attempt}／${t.validity}），候選包 ${rid} 作廢，請重做候選包。`);
    }
    const staged = path.join(stageDir(r.project_id, rid), 'files', f.path);
    if (sha256File(staged) !== f.sha256) fail('STAGE_CHANGED', `候選包內的 ${f.path} 被改動。`);
  }
  const dest = deliveryDir(r.project_id, rid);
  const partial = `${dest}.partial`;
  if (fs.existsSync(dest)) fail('IMMUTABLE', `${dest} 已存在；交付資料夾只寫一次，不覆寫。`);
  if (fs.existsSync(partial)) fail('PARTIAL_EXISTS', `發現上次中斷的 ${partial}，不會升為正式版。請使用者確認後手動移除再重試。`);
  const backup = backupDb(`release_${rid}`);
  for (const f of r.manifest) {
    const out = path.join(partial, f.path);
    ensureDir(path.dirname(out));
    fs.copyFileSync(path.join(stageDir(r.project_id, rid), 'files', f.path), out);
    if (sha256File(out) !== f.sha256) fail('COPY_MISMATCH', `寫入交付區後雜湊不符：${f.path}（半包留在 ${partial}，不升正式）`);
  }
  fs.writeFileSync(path.join(partial, 'MANIFEST.json'), JSON.stringify({ release_id: rid, manifest_sha256: r.manifest_sha256, published_at: now(), files: r.manifest }, null, 2));
  fs.renameSync(partial, dest);
  q.run("UPDATE releases SET status = 'PUBLISHED', published_at = ? WHERE id = ?", now(), rid);
  logEvent(r.project_id, 'release_published', 'claude', { rid, dest });
  return { release: rid, delivered_to: dest, files: r.manifest.length, backup };
}

export function listReleases(projectId) {
  return q.all('SELECT id, status, manifest_sha256, created_at, approved_at, published_at FROM releases WHERE project_id = ?', projectId);
}
