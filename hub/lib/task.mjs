// 工單：DAG、領工（attempt 資料夾＋輸入副本）、獨占鎖、送審凍結雜湊、交叉驗收、STALE 連鎖。
import fs from 'node:fs';
import path from 'node:path';
import { logEvent, q, tx } from './db.mjs';
import { AGENT_SLOTS, RED_LINES, dispatchOne, markVerified, readReply } from './dispatch.mjs';
import { AREAS, getProject, projectDir, refsSection, renderTasks, stageRefs } from './project.mjs';
import {
  assertId, assertSlot, ensureDir, fail, listFiles, now, parseList, sha256, sha256File, stableJson, within,
} from './util.mjs';

export const APPS = ['premiere', 'after_effects', 'gpu_heavy'];
const SUSPECT_MIN = 30;

export function getTask(projectId, taskId) {
  const t = q.get('SELECT * FROM tasks WHERE project_id = ? AND task_id = ?', projectId, taskId);
  if (!t) fail('NO_TASK', `找不到工單 ${projectId}/${taskId}`);
  return { ...t, checkers: JSON.parse(t.checkers), deps: JSON.parse(t.deps), apps: JSON.parse(t.apps) };
}
const attemptDir = (t, n) => path.join(projectDir(t.project_id), AREAS[t.area], t.task_id, `a${String(n).padStart(2, '0')}`);
const getAttempt = (t, n) => q.get('SELECT * FROM attempts WHERE project_id = ? AND task_id = ? AND attempt = ?', t.project_id, t.task_id, n);

function assertNoCycle(projectId, extra) {
  const all = q.all('SELECT task_id, deps FROM tasks WHERE project_id = ?', projectId)
    .map((r) => [r.task_id, JSON.parse(r.deps)]);
  if (extra) all.push(extra);
  const g = new Map(all);
  const state = new Map();
  const visit = (n, trail) => {
    if (state.get(n) === 1) fail('CYCLE', `工單依賴形成循環：${[...trail, n].join(' → ')}`);
    if (state.get(n) === 2) return;
    state.set(n, 1);
    for (const d of g.get(n) || []) visit(d, [...trail, n]);
    state.set(n, 2);
  };
  for (const n of g.keys()) visit(n, []);
}

export function addTask({ projectId, taskId, title, area, maker, checkers, deps, apps, decision, note }) {
  getProject(projectId); assertId(taskId, 'task_id');
  if (!AREAS[area]) fail('BAD_AREA', `area 只能是 ${Object.keys(AREAS).join('／')}`);
  assertSlot(maker);
  const ch = parseList(checkers).map((s) => assertSlot(s, { allowDirector: true }));
  if (!ch.length) fail('NO_CHECKER', '每張工單至少要指定 1 位驗收人（主驗，可再加備援）。');
  const dp = parseList(deps);
  if (dp.includes(taskId)) fail('CYCLE', `工單不能依賴自己：${taskId}`);
  for (const d of dp) if (!q.get('SELECT 1 FROM tasks WHERE project_id = ? AND task_id = ?', projectId, d)) fail('NO_TASK', `前置工單 ${d} 不存在，請先建立。`);
  const ap = parseList(apps);
  for (const a of ap) if (!APPS.includes(a)) fail('BAD_APP', `獨占資源只能是 ${APPS.join('／')}`);
  if (decision && !q.get('SELECT 1 FROM decisions WHERE id = ?', decision)) fail('NO_DECISION', `決議 ${decision} 不存在。`);
  if (q.get('SELECT 1 FROM tasks WHERE project_id = ? AND task_id = ?', projectId, taskId)) fail('EXISTS', `工單 ${taskId} 已存在。`);
  assertNoCycle(projectId, [taskId, dp]);
  q.run(`INSERT INTO tasks (project_id, task_id, title, area, maker, checkers, deps, apps, decision_id, status,
    validity, health, attempt, approved_attempt, note, created_at, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?, 'READY', 'VALID', 'OK', 0, NULL, ?, ?, ?)`,
  projectId, taskId, title || taskId, area, maker, JSON.stringify(ch), JSON.stringify(dp), JSON.stringify(ap),
  decision || null, note || null, now(), now());
  renderTasks(projectId);
  return { task: taskId, maker, checkers: ch, deps: dp };
}

// 追加前置依賴：只限還沒開始做的工單（attempt 0），並檢查循環。
export function addDeps(projectId, taskId, deps) {
  const t = getTask(projectId, taskId);
  if (t.attempt > 0) fail('ALREADY_STARTED', `${taskId} 已經開始做（attempt ${t.attempt}），不能再改依賴；請開新工單。`);
  const add = parseList(deps);
  for (const d of add) if (!q.get('SELECT 1 FROM tasks WHERE project_id = ? AND task_id = ?', projectId, d)) fail('NO_TASK', `前置工單 ${d} 不存在。`);
  if (add.includes(taskId)) fail('CYCLE', `工單不能依賴自己：${taskId}`);
  const next = [...new Set([...t.deps, ...add])];
  assertNoCycle(projectId, null);
  const all = q.all('SELECT task_id, deps FROM tasks WHERE project_id = ?', projectId)
    .map((r) => [r.task_id, r.task_id === taskId ? next : JSON.parse(r.deps)]);
  const g = new Map(all); const seen = new Set();
  const reach = (n) => { for (const d of g.get(n) || []) { if (d === taskId) fail('CYCLE', `加上依賴後會形成循環：${taskId}`); if (!seen.has(d)) { seen.add(d); reach(d); } } };
  reach(taskId);
  q.run('UPDATE tasks SET deps = ?, updated_at = ? WHERE project_id = ? AND task_id = ?', JSON.stringify(next), now(), projectId, taskId);
  logEvent(projectId, 'deps_added', 'claude', { taskId, add });
  renderTasks(projectId);
  return { task: taskId, deps: next };
}

// 標準依賴鏈 S0→T6，驗收人矩陣採 Codex 審查的建議（主驗在前、備援在後）。
export function planStandard(projectId, { decision, t4Maker = 'claude', t4Apps = '' } = {}) {
  const plan = [
    ['S0', '共用規格（品牌快照、SKU、訊息、CTA、字數、安全區、鏡長、輸出規格）', 'brief', 'claude', 'codex,antigravity', ''],
    ['T1', '內容腳本（雙欄腳本、時碼、網頁文案、宣稱依據）', 'brief', 'claude', 'antigravity,codex', 'S0'],
    ['T2', '物件素材（可編輯母檔、透明圖、網頁衍生圖、授權紀錄）', 'assets', 'antigravity', 'codex,claude', 'S0'],
    ['T3a', '網站骨架（測試資料跑通手機與桌面動線、佔位清單）', 'code', 'codex', 'claude,antigravity', 'S0'],
    ['T3b', '動態字卡（可編輯原始碼、預覽、fps 與起訖幀）', 'code', 'codex', 'claude,antigravity', 'T1,T2'],
    ['T4', '影片整合（可重開工程、聲畫同步、台灣繁中字幕、首幀圖）', 'edit', t4Maker, 'antigravity,codex', 'T1,T2,T3b'],
    ['T5', '網站正式接片（零佔位檔、重跑 build、手機／桌面實測）', 'code', 'codex', 'claude,antigravity', 'T3a,T4,T1,T2'],
    ['T6', '封裝交付（版本與雜湊比對、候選包）', 'review', 'claude', 'codex,director', 'T4,T5'],
  ];
  const out = [];
  for (const [id, title, area, maker, checkers, deps] of plan) {
    out.push(addTask({ projectId, taskId: id, title, area, maker, checkers, deps,
      apps: id === 'T4' ? t4Apps : '', decision }));
  }
  return { planned: out.map((x) => x.task) };
}

function eligibleCheckers(t, maker) {
  return t.checkers.filter((c) => c !== maker).filter((c) => {
    if (c === 'director' || c === 'claude') return true;
    return q.get("SELECT 1 FROM seats WHERE slot = ? AND test_result = 'ok'", c);
  });
}

// revise：已核准的工單要改版（例如商品物件 v01 → v02）。新版核准前，舊核准版照常有效。
export function claim(projectId, taskId, { actor, inputsFrom, revise } = {}) {
  const t = getTask(projectId, taskId);
  const who = assertSlot(actor || t.maker);
  const reclaimable = t.status === 'READY' || t.status === 'CHANGES_REQUESTED'
    || (t.status === 'DONE' && (t.validity === 'STALE' || revise));
  if (!reclaimable) fail('NOT_CLAIMABLE', `${taskId} 目前是 ${t.status}／${t.validity}，不能領工${t.status === 'DONE' ? '（要改版請加 --revise）' : ''}。`);
  for (const d of t.deps) {
    const dt = getTask(projectId, d);
    if (!dt.approved_attempt || dt.validity !== 'VALID') fail('DEPS_NOT_DONE', `前置工單 ${d} 尚未通過驗收或已失效（${dt.status}／${dt.validity}）。`);
  }
  if (t.decision_id) {
    const d = q.get('SELECT * FROM decisions WHERE id = ?', t.decision_id);
    if (d?.status !== 'APPROVED') fail('DECISION_NOT_APPROVED', `依據的決議 ${t.decision_id} 尚未核准。`);
    const open = q.all("SELECT id FROM blockers WHERE meeting_id = ? AND status = 'OPEN'", d.meeting_id);
    if (open.length) fail('OPEN_BLOCKERS', `相關會議還有未決 blocker：${open.map((b) => b.id).join(', ')}`);
  }
  // 領工前就確認有合格的獨立驗收人，避免做完才卡死。
  if (!eligibleCheckers(t, who).length) fail('NO_ELIGIBLE_CHECKER', `${taskId} 沒有可用的獨立驗收人（製作者是 ${who}，驗收名單 ${t.checkers.join('、')}，或席位尚未通過測試）。`);
  const n = t.attempt + 1;
  const dir = attemptDir(t, n);
  if (fs.existsSync(dir)) fail('DIR_EXISTS', `${dir} 已存在，不覆蓋。`);
  const sources = parseList(inputsFrom).length ? parseList(inputsFrom) : t.deps;
  for (const s of sources) if (!t.deps.includes(s)) fail('NOT_A_DEP', `${s} 不是 ${taskId} 的前置工單。`);

  tx(() => {
    for (const app of t.apps) {
      const l = q.get('SELECT * FROM locks WHERE app = ?', app);
      if (l) fail('APP_LOCKED', `${app} 正由 ${l.holder}（${l.project_id}/${l.task_id}）使用中。失聯者不會自動讓出，需由使用者強制釋放。`);
      q.run('INSERT INTO locks (app, holder, project_id, task_id, attempt, acquired_at) VALUES (?,?,?,?,?,?)', app, who, projectId, taskId, n, now());
    }
    q.run(`INSERT INTO attempts (project_id, task_id, attempt, actor, dir, status, started_at, heartbeat_at)
      VALUES (?,?,?,?,?, 'IN_PROGRESS', ?, ?)`, projectId, taskId, n, who, dir, now(), now());
    // 改版中的工單：狀態記為 IN_PROGRESS，但 approved_attempt 不動，下游照用舊核准版。
    q.run(`UPDATE tasks SET status = 'IN_PROGRESS', attempt = ?, health = 'OK', updated_at = ? WHERE project_id = ? AND task_id = ?`,
      n, now(), projectId, taskId);
  });

  // 前置成果複製到 _inputs（唯讀參考），並記錄這次 attempt 實際拿到哪些輸入。
  ensureDir(dir);
  const given = [];
  for (const s of sources) {
    const st = getTask(projectId, s);
    for (const a of q.all('SELECT * FROM artifacts WHERE project_id = ? AND task_id = ? AND attempt = ?', projectId, s, st.approved_attempt)) {
      const dest = path.join(dir, '_inputs', s, a.rel_path);
      ensureDir(path.dirname(dest));
      fs.copyFileSync(a.abs_path, dest);
      try { fs.chmodSync(dest, 0o444); } catch {}
      q.run('INSERT OR IGNORE INTO inputs (project_id, task_id, attempt, artifact_id) VALUES (?,?,?,?)', projectId, taskId, n, a.id);
      given.push(`_inputs/${s}/${a.rel_path}`);
    }
  }
  logEvent(projectId, 'claim', who, { taskId, attempt: n, inputs: given.length });
  renderTasks(projectId);
  return { task: taskId, attempt: n, actor: who, dir, inputs: given, locks: t.apps };
}

export function heartbeat(projectId, taskId) {
  const t = getTask(projectId, taskId);
  q.run('UPDATE attempts SET heartbeat_at = ? WHERE project_id = ? AND task_id = ? AND attempt = ?', now(), projectId, taskId, t.attempt);
  q.run("UPDATE tasks SET health = 'OK', updated_at = ? WHERE project_id = ? AND task_id = ?", now(), projectId, taskId);
  return { task: taskId, attempt: t.attempt, heartbeat: now() };
}

// 超過 30 分鐘沒有心跳只標 SUSPECT；SUSPECT 不等於可以轉派，也不自動釋放鎖。
export function tick(projectId) {
  const limit = new Date(Date.now() - SUSPECT_MIN * 60000).toISOString();
  const rows = q.all(`SELECT a.task_id, a.attempt FROM attempts a JOIN tasks t ON t.project_id = a.project_id
    AND t.task_id = a.task_id AND t.attempt = a.attempt WHERE a.project_id = ? AND a.status = 'IN_PROGRESS'
    AND a.heartbeat_at < ?`, projectId, limit);
  for (const r of rows) q.run("UPDATE tasks SET health = 'SUSPECT' WHERE project_id = ? AND task_id = ?", projectId, r.task_id);
  renderTasks(projectId);
  return { suspect: rows.map((r) => `${r.task_id}/a${r.attempt}`) };
}

function releaseLocks(projectId, taskId) {
  q.run('DELETE FROM locks WHERE project_id = ? AND task_id = ?', projectId, taskId);
}

export function forceReleaseLock(app, reason) {
  const l = q.get('SELECT * FROM locks WHERE app = ?', app);
  if (!l) fail('NO_LOCK', `${app} 目前沒有人持有。`);
  if (!String(reason || '').trim()) fail('NEED_NOTE', '強制釋放必須寫明理由（--note），並先確認對方程序與檔案已停止寫入。');
  q.run('DELETE FROM locks WHERE app = ?', app);
  logEvent(l.project_id, 'lock_force_release', 'director', { app, holder: l.holder, reason });
  renderTasks(l.project_id);
  return { app, released_from: l.holder };
}

export function submit(projectId, taskId, { actor, attempt, used } = {}) {
  const t = getTask(projectId, taskId);
  const n = Number(attempt || t.attempt);
  const at = getAttempt(t, n);
  if (!at) fail('NO_ATTEMPT', `${taskId} 沒有 attempt ${n}。`);
  // 永遠拒收舊任期晚到的結果。
  if (n !== t.attempt || t.status !== 'IN_PROGRESS' || at.status !== 'IN_PROGRESS') {
    logEvent(projectId, 'late_submit_rejected', actor, { taskId, attempt: n, current: t.attempt, status: t.status });
    fail('LATE_ATTEMPT', `拒收：${taskId} 目前是 attempt ${t.attempt}（${t.status}），送來的是 attempt ${n}。`);
  }
  if (actor && actor !== at.actor) fail('NOT_YOURS', `attempt ${n} 是 ${at.actor} 領的，不能由 ${actor} 送審。`);
  const files = listFiles(at.dir).filter((f) => !/^_(inputs|refs)\//.test(f));
  if (!files.length) fail('EMPTY', `${at.dir} 沒有任何產出檔案。`);

  // 輸入副本不可被改動；used 可縮小成「實際用到」的輸入，讓 STALE 只波及真的引用者。
  const rows = q.all(`SELECT i.artifact_id, a.task_id, a.rel_path, a.sha256 FROM inputs i JOIN artifacts a ON a.id = i.artifact_id
    WHERE i.project_id = ? AND i.task_id = ? AND i.attempt = ?`, projectId, taskId, n);
  for (const r of rows) {
    const copy = path.join(at.dir, '_inputs', r.task_id, r.rel_path);
    if (!fs.existsSync(copy) || sha256File(copy) !== r.sha256) fail('INPUT_TAMPERED', `輸入副本 _inputs/${r.task_id}/${r.rel_path} 被修改或刪除，拒收。`);
  }
  // _refs 是參考副本，不是工單輸入；只追蹤 _inputs。
  const usedList = used === undefined ? null : (Array.isArray(used) ? used : parseList(used))
    .map((u) => u.replace(/\\/g, '/')).filter((u) => u.startsWith('_inputs/'));
  if (usedList) {
    const known = new Map(rows.map((r) => [`_inputs/${r.task_id}/${r.rel_path}`, r.artifact_id]));
    const bad = usedList.filter((u) => !known.has(u));
    if (bad.length) fail('BAD_USED', `used 列了不存在的輸入：${bad.join(', ')}`);
    const keep = new Set(usedList.map((u) => known.get(u)));
    for (const r of rows) if (!keep.has(r.artifact_id)) q.run('DELETE FROM inputs WHERE project_id = ? AND task_id = ? AND attempt = ? AND artifact_id = ?', projectId, taskId, n, r.artifact_id);
  }

  const manifest = files.map((f) => {
    const abs = path.join(at.dir, f);
    return { path: f, sha256: sha256File(abs), size: fs.statSync(abs).size };
  });
  const msha = sha256(stableJson(manifest));
  tx(() => {
    for (const f of manifest) {
      q.run('INSERT INTO artifacts (project_id, task_id, attempt, rel_path, abs_path, sha256, size) VALUES (?,?,?,?,?,?,?)',
        projectId, taskId, n, f.path, path.join(at.dir, f.path), f.sha256, f.size);
    }
    q.run(`UPDATE attempts SET status = 'IN_REVIEW', submitted_at = ?, manifest_sha256 = ? WHERE project_id = ? AND task_id = ? AND attempt = ?`,
      now(), msha, projectId, taskId, n);
    q.run("UPDATE tasks SET status = 'IN_REVIEW', updated_at = ? WHERE project_id = ? AND task_id = ?", now(), projectId, taskId);
    releaseLocks(projectId, taskId); // 交審即釋放，不空占 App。
  });
  logEvent(projectId, 'submit', at.actor, { taskId, attempt: n, files: files.length, manifest: msha });
  renderTasks(projectId);
  return { task: taskId, attempt: n, files: manifest.length, manifest_sha256: msha, inputs_used: usedList ?? 'all' };
}

// 舊版被正式取代後，遞迴標記「實際引用它」的下游為 STALE（含送審中與製作中的 attempt）。
// newAttempt 有值時：內容完全相同的檔案（同路徑同雜湊）不算改版，下游改指向新版，不受波及。
function propagateStale(projectId, taskId, oldAttempt, newAttempt = null, seen = new Set()) {
  const key = `${taskId}/${oldAttempt}`;
  if (seen.has(key)) return [];
  seen.add(key);
  if (newAttempt) {
    const fresh = new Map(q.all('SELECT id, rel_path, sha256 FROM artifacts WHERE project_id = ? AND task_id = ? AND attempt = ?',
      projectId, taskId, newAttempt).map((a) => [`${a.rel_path}\n${a.sha256}`, a.id]));
    const refs = q.all(`SELECT i.task_id, i.attempt, i.artifact_id, a.rel_path, a.sha256 FROM inputs i JOIN artifacts a ON a.id = i.artifact_id
      WHERE i.project_id = ? AND a.task_id = ? AND a.attempt = ?`, projectId, taskId, oldAttempt);
    for (const r of refs) {
      const same = fresh.get(`${r.rel_path}\n${r.sha256}`);
      if (same) {
        q.run('UPDATE inputs SET artifact_id = ? WHERE project_id = ? AND task_id = ? AND attempt = ? AND artifact_id = ?',
          same, projectId, r.task_id, r.attempt, r.artifact_id);
      }
    }
  }
  const hits = q.all(`SELECT DISTINCT i.task_id, i.attempt FROM inputs i JOIN artifacts a ON a.id = i.artifact_id
    WHERE i.project_id = ? AND a.task_id = ? AND a.attempt = ?`, projectId, taskId, oldAttempt);
  const marked = [];
  for (const h of hits) {
    const t = getTask(projectId, h.task_id);
    const isApproved = t.approved_attempt === h.attempt;
    const isCurrent = t.attempt === h.attempt && ['IN_PROGRESS', 'IN_REVIEW'].includes(t.status);
    if (!isApproved && !isCurrent) continue;
    q.run("UPDATE tasks SET validity = 'STALE', updated_at = ? WHERE project_id = ? AND task_id = ?", now(), projectId, h.task_id);
    marked.push(h.task_id);
    if (isApproved) marked.push(...propagateStale(projectId, h.task_id, h.attempt, null, seen));
  }
  return marked;
}

export function verify(projectId, taskId, { actor, pass, evidence, note } = {}) {
  const t = getTask(projectId, taskId);
  const who = assertSlot(actor, { allowDirector: true });
  if (t.status !== 'IN_REVIEW') fail('NOT_IN_REVIEW', `${taskId} 目前是 ${t.status}，不能驗收。`);
  const at = getAttempt(t, t.attempt);
  if (!t.checkers.includes(who)) fail('NOT_CHECKER', `${who} 不在 ${taskId} 的驗收名單（${t.checkers.join('、')}）。`);
  if (who === t.maker || who === at.actor) fail('SELF_CHECK', `製作者 ${who} 不能驗收自己的成果。`);
  const ev = parseList(evidence);
  if (!ev.length) fail('NO_EVIDENCE', '驗收必須附證據檔（--evidence），只說「看過了」不算。');
  const evRecs = ev.map((e) => {
    const abs = path.resolve(projectDir(projectId), e);
    if (!within(projectDir(projectId), abs) || !fs.existsSync(abs)) fail('BAD_EVIDENCE', `證據檔不存在或不在專案資料夾內：${e}`);
    return { path: path.relative(projectDir(projectId), abs).split(path.sep).join('/'), sha256: sha256File(abs) };
  });
  // 送審後檔案不可再動。
  for (const a of q.all('SELECT * FROM artifacts WHERE project_id = ? AND task_id = ? AND attempt = ?', projectId, taskId, t.attempt)) {
    if (!fs.existsSync(a.abs_path) || sha256File(a.abs_path) !== a.sha256) fail('ARTIFACT_CHANGED', `送審後檔案被改動：${a.rel_path}。請重新領工送審。`);
  }
  // 輸入若已被新版取代，這份送審要攔下。
  const ins = q.all(`SELECT a.task_id, a.attempt FROM inputs i JOIN artifacts a ON a.id = i.artifact_id
    WHERE i.project_id = ? AND i.task_id = ? AND i.attempt = ?`, projectId, taskId, t.attempt);
  for (const i of ins) {
    const up = getTask(projectId, i.task_id);
    if (up.approved_attempt !== i.attempt || up.validity !== 'VALID') {
      q.run("UPDATE tasks SET validity = 'STALE' WHERE project_id = ? AND task_id = ?", projectId, taskId);
      renderTasks(projectId);
      fail('INPUT_SUPERSEDED', `${taskId} 使用的 ${i.task_id} a${i.attempt} 已被取代或失效，送審作廢，請重新領工。`);
    }
  }
  let stale = [];
  tx(() => {
    q.run(`UPDATE attempts SET verdict = ?, checker = ?, evidence = ?, verified_at = ?, status = ?
      WHERE project_id = ? AND task_id = ? AND attempt = ?`, pass ? 'PASS' : 'FAIL', who, JSON.stringify({ files: evRecs, note }),
    now(), pass ? 'DONE' : 'CHANGES_REQUESTED', projectId, taskId, t.attempt);
    if (pass) {
      const prev = t.approved_attempt;
      q.run(`UPDATE tasks SET status = 'DONE', validity = 'VALID', approved_attempt = ?, updated_at = ?
        WHERE project_id = ? AND task_id = ?`, t.attempt, now(), projectId, taskId);
      if (prev && prev !== t.attempt) stale = propagateStale(projectId, taskId, prev, t.attempt);
    } else {
      q.run("UPDATE tasks SET status = 'CHANGES_REQUESTED', updated_at = ? WHERE project_id = ? AND task_id = ?", now(), projectId, taskId);
    }
  });
  logEvent(projectId, pass ? 'verify_pass' : 'verify_fail', who, { taskId, attempt: t.attempt, evidence: evRecs, note, stale });
  renderTasks(projectId);
  return { task: taskId, attempt: t.attempt, verdict: pass ? 'PASS' : 'FAIL', checker: who, stale_marked: [...new Set(stale)] };
}

export function setStatus(projectId, taskId, status, note) {
  if (!['BLOCKED', 'CANCELLED', 'READY'].includes(status)) fail('BAD_STATUS', '只能手動設為 BLOCKED／CANCELLED／READY（解除阻塞）。');
  const t = getTask(projectId, taskId);
  if (status === 'READY' && t.status !== 'BLOCKED') fail('BAD_STATUS', '只有 BLOCKED 的工單可以改回 READY。');
  q.run('UPDATE tasks SET status = ?, note = COALESCE(?, note), updated_at = ? WHERE project_id = ? AND task_id = ?', status, note, now(), projectId, taskId);
  if (status !== 'READY') releaseLocks(projectId, taskId);
  logEvent(projectId, 'status', 'claude', { taskId, status, note });
  renderTasks(projectId);
  return { task: taskId, status };
}

// ---------- 派工給 Codex／Antigravity ----------
function readBrief(briefFile) {
  if (!briefFile) return '';
  if (!fs.existsSync(briefFile)) fail('NO_FILE', `找不到工單說明 ${briefFile}`);
  return fs.readFileSync(briefFile, 'utf8').replace(/^﻿/, '');
}

export async function dispatchMaker(projectId, taskId, { briefFile, timeoutS } = {}) {
  const t = getTask(projectId, taskId);
  if (t.status !== 'IN_PROGRESS') fail('NOT_IN_PROGRESS', `${taskId} 目前是 ${t.status}，請先 claim。`);
  const at = getAttempt(t, t.attempt);
  if (!AGENT_SLOTS.includes(at.actor)) fail('NOT_AGENT', `attempt ${t.attempt} 由 ${at.actor} 製作，不需要派工。`);
  const inputs = listFiles(at.dir).filter((f) => f.startsWith('_inputs/'));
  const p = getProject(projectId);
  const briefing = `# Triune Tool 工單派工單（製作）
- 專案：${projectId}「${p.title}」
- 工單：${taskId}「${t.title}」　attempt：a${String(t.attempt).padStart(2, '0')}
- 你的席位：${at.actor}　驗收人：${t.checkers.filter((c) => c !== at.actor).join('、')}（你不能自己驗收）
- 工作資料夾：目前資料夾（${at.dir}）
${p.brand_snapshot ? `- 品牌規範：只讀 _refs/brand.md（快照 SHA-256 ${p.brand_sha256.slice(0, 12)}），不讀其他品牌庫\n` : ''}
${RED_LINES}

${refsSection(stageRefs(projectId, at.dir))}
## 工單說明
${readBrief(briefFile) || t.note || '（見工單名稱）'}

## 可用的輸入（唯讀副本）
${inputs.length ? inputs.map((f) => `- ${f}`).join('\n') : '（無）'}

## 產出規則
- 產出檔名：${projectId}_${taskId}_<內容>_v01.<副檔名>，直接放在目前資料夾（可用子資料夾）。
- 不要改動 _inputs 裡的任何檔案。
- 做完先自我檢查，把檢查結果寫進 reply.json 的 selfcheck。

## 回覆格式（必須照做）
在目前資料夾寫出 reply.json（UTF-8）：
{
  "summary": "做了什麼，一段話",
  "files": ["你產出的檔案相對路徑"],
  "used_inputs": ["實際用到的輸入，照上面清單的寫法，例如 _inputs/T1/xxx.md；沒用到就寫空陣列"],
  "selfcheck": ["自我檢查項目與結果"],
  "open_issues": ["做不到或需要使用者決定的事，沒有就空陣列"]
}
`;
  heartbeat(projectId, taskId);
  const r = await dispatchOne({ projectId, refKind: 'task', refId: `${taskId}/a${t.attempt}`, slot: at.actor, workDir: at.dir, briefing, timeoutS });
  heartbeat(projectId, taskId);
  if (r.status !== 'replied') return { ...r, note: '沒有收到合格回覆；工單維持 IN_PROGRESS，可以重新派工或改由他人領工。' };
  const rep = readReply(r.replyPath);
  try {
    if (rep.error) fail('BAD_REPLY', rep.error);
    const v = rep.value;
    if (!String(v.summary || '').trim()) fail('BAD_REPLY', 'reply.json 缺少 summary。');
    const used = Array.isArray(v.used_inputs) ? v.used_inputs : undefined;
    const s = submit(projectId, taskId, { actor: at.actor, attempt: t.attempt, used });
    markVerified(r.id, true);
    return { ...r, status: 'verified', submitted: s, summary: v.summary, open_issues: v.open_issues || [] };
  } catch (e) {
    markVerified(r.id, false, e.message);
    return { ...r, status: 'rejected', error: e.message };
  }
}

export async function dispatchChecker(projectId, taskId, checker, { briefFile, timeoutS } = {}) {
  const t = getTask(projectId, taskId);
  if (t.status !== 'IN_REVIEW') fail('NOT_IN_REVIEW', `${taskId} 目前是 ${t.status}。`);
  const at = getAttempt(t, t.attempt);
  if (!t.checkers.includes(checker) || checker === t.maker || checker === at.actor) fail('NOT_CHECKER', `${checker} 不能驗收 ${taskId}。`);
  if (!AGENT_SLOTS.includes(checker)) fail('NOT_AGENT', `${checker} 不能被派工，請直接用 task verify。`);
  const dir = ensureDir(path.join(projectDir(projectId), '05_review', taskId, `a${String(t.attempt).padStart(2, '0')}`, checker));
  const arts = q.all('SELECT * FROM artifacts WHERE project_id = ? AND task_id = ? AND attempt = ?', projectId, taskId, t.attempt);
  for (const a of arts) {
    const dest = path.join(dir, '_subject', a.rel_path);
    if (!fs.existsSync(dest)) { ensureDir(path.dirname(dest)); fs.copyFileSync(a.abs_path, dest); try { fs.chmodSync(dest, 0o444); } catch {} }
  }
  const briefing = `# Triune Tool 工單派工單（驗收）
- 專案：${projectId}　工單：${taskId}「${t.title}」　受驗 attempt：a${String(t.attempt).padStart(2, '0')}（製作者 ${at.actor}）
- 你的席位：${checker}（獨立驗收人）
- 受驗檔案的唯讀副本在 _subject 資料夾；原檔 SHA-256 已凍結。

## 受驗檔案清單（全部都要檢查）
${arts.map((a) => `- _subject/${a.rel_path}`).join('\n')}

${RED_LINES}

${refsSection(stageRefs(projectId, dir))}
## 驗收重點
${readBrief(briefFile) || t.note || t.title}

## 規則
- 你必須能重跑、量測或逐項核對，並把證據存成檔案放在目前資料夾（例如檢查報告、量測輸出、截圖、build log）。
- 只看截圖，不得判定程式建置或音訊數值通過；無法實際重跑或量測時，verdict 寫 fail 並說明原因。
- 不要修改 _subject 裡的檔案。

## 回覆格式（必須照做）
在目前資料夾寫出 reply.json（UTF-8）：
{
  "verdict": "pass 或 fail",
  "checked": ["檢查項目與結果"],
  "evidence": ["證據檔的相對路徑（相對於目前資料夾），至少 1 個"],
  "notes": "退修時要改什麼；通過時可留空"
}
`;
  const r = await dispatchOne({ projectId, refKind: 'review', refId: `${taskId}/a${t.attempt}/${checker}`, slot: checker, workDir: dir, briefing, timeoutS });
  if (r.status !== 'replied') return r;
  const rep = readReply(r.replyPath);
  try {
    if (rep.error) fail('BAD_REPLY', rep.error);
    const v = rep.value;
    if (!['pass', 'fail'].includes(v.verdict)) fail('BAD_REPLY', 'verdict 只能是 pass 或 fail。');
    const ev = (Array.isArray(v.evidence) ? v.evidence : []).map((e) => path.relative(projectDir(projectId), path.join(dir, e)));
    const res = verify(projectId, taskId, { actor: checker, pass: v.verdict === 'pass', evidence: ev.join(','), note: v.notes || (v.checked || []).join('；') });
    markVerified(r.id, true);
    return { ...r, status: 'verified', result: res, checked: v.checked, notes: v.notes };
  } catch (e) {
    markVerified(r.id, false, e.message);
    return { ...r, status: 'rejected', error: e.message };
  }
}
