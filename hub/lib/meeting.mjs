// 會議室：議題版次、第 1 輪封存（獨立作答）、第 2 輪具名互評、缺席暫停、blocker、決議。
import fs from 'node:fs';
import path from 'node:path';
import { backupDb, logEvent, q, tx } from './db.mjs';
import { AGENT_SLOTS, RED_LINES, dispatchOne, markVerified, readReply } from './dispatch.mjs';
import { getProject, hubDir, refsSection, renderTasks, stageRefs } from './project.mjs';
import { HUB, assertSlot, ensureDir, fail, now, parseList, sha256, writeFileAtomic } from './util.mjs';

const SEVERITIES = ['blocker', 'major', 'minor'];
const BRIEF_LIMIT = 6000;

export function getMeeting(id) {
  const m = q.get('SELECT * FROM meetings WHERE id = ?', id);
  if (!m) fail('NO_MEETING', `找不到會議 ${id}`);
  return { ...m, participants: JSON.parse(m.participants) };
}
const agendaOf = (m) => q.get('SELECT * FROM agendas WHERE meeting_id = ? AND rev = ?', m.id, m.agenda_rev);
const msgsOf = (m, round) => q.all(`SELECT * FROM messages WHERE meeting_id = ? AND agenda_rev = ? AND round = ?
  ORDER BY seq`, m.id, m.agenda_rev, round);
const absencesOf = (m, round) => q.all('SELECT * FROM absences WHERE meeting_id = ? AND agenda_rev = ? AND round = ?',
  m.id, m.agenda_rev, round);
const msgId = (m, round, slot) => `${m.id}-v${m.agenda_rev}-r${round}-${slot}`;

function readText(file, what) {
  if (!file || !fs.existsSync(file)) fail('NO_FILE', `找不到${what}檔案：${file}`);
  return fs.readFileSync(file, 'utf8').replace(/^﻿/, '');
}

export function openMeeting({ projectId, title, mode = 'discuss', participants, agendaFile }) {
  getProject(projectId);
  if (!['discuss', 'consult'].includes(mode)) fail('BAD_MODE', 'mode 只能是 discuss（完整 2 輪）或 consult（單輪徵詢）。');
  const parts = parseList(participants || 'claude,codex,antigravity').map((s) => assertSlot(s));
  if (parts.length < 2) fail('BAD_PARTICIPANTS', '會議至少要 2 個席位。');
  const body = readText(agendaFile, '議題');
  const n = q.get('SELECT COUNT(*) c FROM meetings').c + 1;
  const id = `M${String(n).padStart(3, '0')}`;
  tx(() => {
    q.run(`INSERT INTO meetings (id, project_id, title, mode, host, participants, agenda_rev, round, status,
      created_at, updated_at) VALUES (?,?,?,?, 'claude', ?, 1, 1, 'ROUND1', ?, ?)`,
    id, projectId, title || id, mode, JSON.stringify(parts), now(), now());
    q.run('INSERT INTO agendas (meeting_id, rev, body, sha256, created_at) VALUES (?,1,?,?,?)', id, body, sha256(body), now());
  });
  logEvent(projectId, 'meeting_open', 'claude', { id, mode, parts });
  renderMeeting(id);
  return { meeting: id, mode, participants: parts, agenda_rev: 1 };
}

// 改題目：版次 +1，回到第 1 輪；舊回覆保留但不能補進新題。
export function reviseAgenda(id, agendaFile) {
  const m = getMeeting(id);
  if (['CLOSED', 'CANCELLED'].includes(m.status)) fail('CLOSED', '會議已結束，請開新會議。');
  const body = readText(agendaFile, '議題');
  const rev = m.agenda_rev + 1;
  tx(() => {
    q.run('INSERT INTO agendas (meeting_id, rev, body, sha256, created_at) VALUES (?,?,?,?,?)', id, rev, body, sha256(body), now());
    q.run("UPDATE meetings SET agenda_rev = ?, round = 1, status = 'ROUND1', paused_reason = NULL, updated_at = ? WHERE id = ?",
      rev, now(), id);
  });
  logEvent(m.project_id, 'agenda_revised', 'claude', { id, rev });
  renderMeeting(id);
  return { meeting: id, agenda_rev: rev };
}

function assertActive(m) {
  if (m.status === 'PAUSED') fail('PAUSED', `會議暫停中：${m.paused_reason}。請先由使用者處理缺席（meeting absence）。`);
  if (['CLOSED', 'CANCELLED'].includes(m.status)) fail('CLOSED', `會議已${m.status === 'CLOSED' ? '結束' : '取消'}。`);
}

function insertMessage(m, round, slot, fields, source) {
  const id = msgId(m, round, slot);
  if (q.get('SELECT id FROM messages WHERE id = ?', id)) fail('SEAT_TAKEN', `${slot} 在第 ${round} 輪已經發言（${id}），同一席不能發言兩次。`);
  const seq = q.get('SELECT COUNT(*) c FROM messages WHERE meeting_id = ? AND agenda_rev = ? AND round = ?',
    m.id, m.agenda_rev, round).c + 1;
  tx(() => {
    q.run(`INSERT INTO messages (id, meeting_id, agenda_rev, round, slot, seq, body, reply_to, checked, position,
      change_or_reason, sealed_at, source, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, m.id, m.agenda_rev, round, slot, seq, fields.body || '', JSON.stringify(fields.reply_to || []),
    fields.checked || null, fields.position || null, fields.change_or_reason || null,
    round === 1 ? now() : null, source, now());
    for (const b of fields.blockers || []) {
      const bid = `B${String(q.get('SELECT COUNT(*) c FROM blockers').c + 1).padStart(3, '0')}`;
      q.run(`INSERT INTO blockers (id, meeting_id, message_id, slot, severity, text, status, created_at)
        VALUES (?,?,?,?,?,?, 'OPEN', ?)`, bid, m.id, id, slot, b.severity, b.text, now());
    }
  });
  if (source === 'manual') logEvent(m.project_id, 'manual', 'director', { what: `人工轉貼 ${slot} 的發言`, message: id });
  return id;
}

function checkBlockers(list) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) return fail('BAD_REPLY', 'blockers 必須是陣列。');
  for (const b of list) {
    if (!SEVERITIES.includes(b?.severity) || !String(b?.text || '').trim()) {
      fail('BAD_REPLY', 'blockers 每一項都要有 severity（blocker／major／minor）和 text。');
    }
  }
  // 只有 blocker 等級進入「未決阻擋」清單；major／minor 留在發言內容。
  return list.filter((b) => b.severity === 'blocker');
}

// ---------- 第 1 輪 ----------
function validateRound1(v) {
  const body = String(v?.proposal || v?.body || '').trim();
  if (!body) fail('BAD_REPLY', '第 1 輪回覆必須有 proposal。');
  const extra = v.unique_condition ? `\n\n**獨有條件**：${v.unique_condition}` : '';
  return { body: body + extra, blockers: checkBlockers(v.blockers) };
}

export function sealRound1(id, slot, file, source = 'host') {
  const m = getMeeting(id); assertActive(m);
  if (m.round !== 1) fail('WRONG_ROUND', '已經開票，第 1 輪不能再封存。');
  assertSlot(slot);
  if (!m.participants.includes(slot)) fail('NOT_PARTICIPANT', `${slot} 不是這場會議的席位。`);
  const raw = readText(file, '提案');
  let fields;
  if (file.endsWith('.json')) fields = validateRound1(JSON.parse(raw));
  else fields = { body: raw.trim(), blockers: [] };
  if (!fields.body) fail('BAD_REPLY', '提案是空的。');
  const mid = insertMessage(m, 1, slot, fields, source);
  renderMeeting(id);
  return { message: mid, sealed: true };
}

function runDir(m, round, slot) {
  return ensureDir(path.join(HUB, 'runs', m.project_id, m.id, `v${m.agenda_rev}-r${round}`, slot));
}

function briefingRound1(m, slot) {
  const a = agendaOf(m);
  return `# Triune Tool 會議派工單（第 1 輪・獨立作答）
- 專案：${m.project_id}
- 會議：${m.id}「${m.title}」
- 議題版次：v${m.agenda_rev}（SHA-256 ${a.sha256.slice(0, 12)}）
- 你的席位：${slot}

${RED_LINES}

${refsSection(stageRefs(m.project_id, runDir(m, 1, slot)))}
## 議題
${a.body.slice(0, BRIEF_LIMIT)}${a.body.length > BRIEF_LIMIT ? '\n\n（議題過長已截斷，完整內容請讀協調器資料庫匯出的議題檔。）' : ''}

## 這一輪要做的事
獨立提出你的提案。這一輪你看不到其他席位的內容，也不要去找。請提出至少 1 項只有你這個席位會想到的條件（unique_condition）。

## 回覆格式（必須照做）
在目前資料夾寫出 reply.json（UTF-8），內容是一個 JSON 物件：
{
  "proposal": "你的提案，Markdown 文字",
  "unique_condition": "一項你獨有的條件",
  "blockers": [ { "severity": "blocker 或 major 或 minor", "text": "你認為會阻擋這件事的問題" } ]
}
沒有 blocker 就寫空陣列。不要寫其他檔案。
`;
}

export async function dispatchRound1(id, slots) {
  let m = getMeeting(id); assertActive(m);
  if (m.round !== 1) fail('WRONG_ROUND', '已經開票，不能再派第 1 輪。');
  // 主持人防偏：Claude 必須先封存自己的提案，才可以收別人的。
  if (m.participants.includes(m.host) && !q.get('SELECT id FROM messages WHERE id = ?', msgId(m, 1, m.host))) {
    fail('HOST_NOT_SEALED', `主持人 ${m.host} 必須先用 meeting seal 封存自己的第 1 輪提案，才能派工給其他席位。`);
  }
  const targets = (slots?.length ? slots : m.participants).filter((s) => AGENT_SLOTS.includes(s) && m.participants.includes(s))
    .filter((s) => !q.get('SELECT id FROM messages WHERE id = ?', msgId(m, 1, s)));
  if (!targets.length) return { dispatched: [], note: '沒有需要派工的席位（都已發言，或不是可派工席位）。' };
  const results = await Promise.all(targets.map((slot) => dispatchOne({
    projectId: m.project_id, refKind: 'meeting', refId: `${m.id}/v${m.agenda_rev}/r1`, slot,
    workDir: runDir(m, 1, slot), briefing: briefingRound1(m, slot),
  })));
  m = getMeeting(id);
  const out = [];
  for (const r of results) {
    if (r.status !== 'replied') {
      recordAbsence(m, 1, r.slot, `派工失敗：${r.error}`);
      out.push({ slot: r.slot, status: r.status, error: r.error });
      continue;
    }
    const rep = readReply(r.replyPath);
    try {
      if (rep.error) fail('BAD_REPLY', rep.error);
      const fields = validateRound1(rep.value);
      insertMessage(m, 1, r.slot, fields, 'dispatch');
      markVerified(r.id, true);
      out.push({ slot: r.slot, status: 'verified', duration_s: r.duration_s, tokens: r.tokens });
    } catch (e) {
      markVerified(r.id, false, e.message);
      recordAbsence(m, 1, r.slot, `回覆格式不合格：${e.message}`);
      out.push({ slot: r.slot, status: 'rejected', error: e.message });
    }
  }
  renderMeeting(id);
  // 刻意不輸出提案內容：開票前主持人也不看。
  return { dispatched: out, sealed: `${msgsOf(getMeeting(id), 1).length}/${m.participants.length}` };
}

function recordAbsence(m, round, slot, reason) {
  q.run(`INSERT OR REPLACE INTO absences (meeting_id, agenda_rev, round, slot, reason, resolution, created_at)
    VALUES (?,?,?,?,?, NULL, ?)`, m.id, m.agenda_rev, round, slot, reason, now());
  q.run("UPDATE meetings SET status = 'PAUSED', paused_reason = ?, updated_at = ? WHERE id = ?",
    `${slot} 第 ${round} 輪缺席（${reason}）`, now(), m.id);
  logEvent(m.project_id, 'absence', slot, { meeting: m.id, round, reason });
}

export function markAbsent(id, slot, reason) {
  const m = getMeeting(id); assertSlot(slot);
  recordAbsence(m, m.round, slot, reason || '主持人標記缺席');
  renderMeeting(id);
  return { meeting: id, paused: true };
}

// 使用者處理缺席：retry（補席重派）、skip（降級，記為缺席繼續）、cancel（取消會議）。
export function resolveAbsence(id, slot, resolution) {
  const m = getMeeting(id);
  const a = q.get('SELECT * FROM absences WHERE meeting_id = ? AND agenda_rev = ? AND round = ? AND slot = ?',
    m.id, m.agenda_rev, m.round, slot);
  if (!a) fail('NO_ABSENCE', `${slot} 在目前回合沒有缺席紀錄。`);
  if (!['retry', 'skip', 'cancel'].includes(resolution)) fail('BAD_RESOLUTION', 'resolution 只能是 retry／skip／cancel。');
  tx(() => {
    if (resolution === 'retry') {
      q.run('DELETE FROM absences WHERE meeting_id = ? AND agenda_rev = ? AND round = ? AND slot = ?', m.id, m.agenda_rev, m.round, slot);
      // 舊的派工資料夾改名保存，讓新的派工有乾淨的資料夾。
      const dir = path.join(HUB, 'runs', m.project_id, m.id, `v${m.agenda_rev}-r${m.round}`, slot);
      if (fs.existsSync(dir)) fs.renameSync(dir, `${dir}.failed-${Date.now()}`);
    } else {
      q.run('UPDATE absences SET resolution = ? WHERE meeting_id = ? AND agenda_rev = ? AND round = ? AND slot = ?',
        resolution, m.id, m.agenda_rev, m.round, slot);
    }
    const open = q.get(`SELECT COUNT(*) c FROM absences WHERE meeting_id = ? AND agenda_rev = ? AND round = ?
      AND resolution IS NULL`, m.id, m.agenda_rev, m.round).c;
    if (resolution === 'cancel') q.run("UPDATE meetings SET status = 'CANCELLED', updated_at = ? WHERE id = ?", now(), m.id);
    else if (!open) {
      q.run('UPDATE meetings SET status = ?, paused_reason = NULL, updated_at = ? WHERE id = ?',
        m.round === 1 ? 'ROUND1' : 'ROUND2', now(), m.id);
    }
  });
  logEvent(m.project_id, 'absence_resolved', 'director', { meeting: id, slot, resolution });
  renderMeeting(id);
  return { meeting: id, slot, resolution, status: getMeeting(id).status };
}

const doneSlots = (m, round) => new Set([
  ...msgsOf(m, round).map((x) => x.slot),
  ...absencesOf(m, round).filter((a) => a.resolution === 'skip').map((a) => a.slot),
]);

export function reveal(id) {
  const m = getMeeting(id); assertActive(m);
  if (m.round !== 1) fail('WRONG_ROUND', '已經開過票了。');
  const done = doneSlots(m, 1);
  const missing = m.participants.filter((s) => !done.has(s));
  if (missing.length) fail('NOT_COMPLETE', `還沒收齊第 1 輪：${missing.join('、')}。`);
  const next = m.mode === 'consult' ? { round: 1, status: 'CLOSED' } : { round: 2, status: 'ROUND2' };
  q.run('UPDATE meetings SET round = ?, status = ?, updated_at = ? WHERE id = ?', next.round, next.status, now(), id);
  logEvent(m.project_id, 'reveal', 'claude', { meeting: id });
  renderMeeting(id);
  return { meeting: id, ...next };
}

// ---------- 第 2 輪 ----------
function nextTurn(m) {
  const done = doneSlots(m, 2);
  return m.participants.find((s) => !done.has(s)) || null;
}

function visibleIds(m, slot) {
  return [...msgsOf(m, 1), ...msgsOf(m, 2)].filter((x) => x.slot !== slot).map((x) => x.id);
}

function validateRound2(m, slot, v, basis) {
  for (const k of ['checked', 'position', 'change_or_reason']) {
    if (!String(v?.[k] || '').trim()) fail('BAD_REPLY', `第 2 輪回覆缺少 ${k}。`);
  }
  const replyTo = Array.isArray(v.reply_to) ? v.reply_to.map(String) : [];
  if (!replyTo.length) fail('BAD_REPLY', 'reply_to 至少要引用 1 則其他席位的發言。');
  const visible = visibleIds(m, slot);
  const bad = replyTo.filter((r) => !visible.includes(r));
  if (bad.length) fail('BAD_REPLY', `reply_to 引用了看不到或不存在的發言：${bad.join(', ')}`);
  // 派工後如果又有新發言，這份回覆就過期了（例如漏看前一位的修正）。
  if (basis && visible.some((x) => !basis.includes(x))) {
    fail('REPLY_STALE', '派工之後又有新的發言，這份回覆沒看到，判為過期。請重新派工。');
  }
  const earlier = msgsOf(m, 2).filter((x) => x.slot !== slot).map((x) => x.id);
  if (earlier.length && !replyTo.some((r) => earlier.includes(r))) {
    fail('BAD_REPLY', `你不是第 2 輪第一位，至少要回應 1 則本輪先前的發言：${earlier.join(', ')}`);
  }
  return {
    body: String(v.body || '').trim(), reply_to: replyTo, checked: v.checked, position: v.position,
    change_or_reason: v.change_or_reason, blockers: checkBlockers(v.blockers),
  };
}

function briefingRound2(m, slot) {
  const a = agendaOf(m);
  const fmt = (x) => `### ${x.id}（${x.slot}）\n${x.body}${x.position ? `\n\n- 立場：${x.position}\n- 檢查面向：${x.checked}\n- 修改或理由：${x.change_or_reason}\n- 回應：${JSON.parse(x.reply_to).join(', ')}` : ''}`;
  let r1 = msgsOf(m, 1).map(fmt).join('\n\n');
  let r2 = msgsOf(m, 2).map(fmt).join('\n\n') || '（你是本輪第一位）';
  const absent = absencesOf(m, 1).concat(absencesOf(m, 2)).filter((x) => x.resolution === 'skip').map((x) => x.slot);
  const total = r1.length + r2.length + a.body.length;
  if (total > BRIEF_LIMIT * 2) {
    const file = path.join(runDir(m, 2, slot), 'context_full.md');
    writeFileAtomic(file, `# 議題\n${a.body}\n\n# 第 1 輪\n${r1}\n\n# 第 2 輪\n${r2}\n`);
    r1 = `（內容過長，完整版在同資料夾的 context_full.md，請先讀完。）\n\n${r1.slice(0, BRIEF_LIMIT)}`;
  }
  return `# Triune Tool 會議派工單（第 2 輪・具名互評）
- 專案：${m.project_id}
- 會議：${m.id}「${m.title}」　議題版次：v${m.agenda_rev}
- 你的席位：${slot}
${absent.length ? `- 缺席席位：${absent.join('、')}（不可代表他們表態）\n` : ''}
${RED_LINES}

${refsSection(stageRefs(m.project_id, runDir(m, 2, slot)))}
## 議題
${a.body.slice(0, BRIEF_LIMIT)}

## 第 1 輪提案（已開票）
${r1}

## 第 2 輪先前的回覆
${r2}

## 這一輪要做的事
針對上面的發言具名回應。可以完全同意，不需要硬擠反對；有異議請標明嚴重度。
${msgsOf(m, 2).length ? '你不是本輪第一位，reply_to 至少要包含 1 則「第 2 輪先前的回覆」的編號。' : ''}

## 回覆格式（必須照做）
在目前資料夾寫出 reply.json（UTF-8）：
{
  "reply_to": ["要回應的發言編號，例如 ${msgsOf(m, 1)[0]?.id || 'M001-v1-r1-claude'}"],
  "checked": "你檢查了哪些面向",
  "position": "同意／部分同意／反對，一句話",
  "change_or_reason": "你要求的修改，或你同意／反對的理由",
  "blockers": [ { "severity": "blocker 或 major 或 minor", "text": "問題" } ],
  "body": "其他補充（可留空）"
}
`;
}

export async function dispatchRound2(id) {
  const m = getMeeting(id); assertActive(m);
  if (m.round !== 2) fail('WRONG_ROUND', '還沒開票，或這不是討論模式。');
  const slot = nextTurn(m);
  if (!slot) return { note: '第 2 輪所有席位都已回應，可以 meeting close。' };
  if (!AGENT_SLOTS.includes(slot)) {
    return { turn: slot, note: `輪到 ${slot}。Claude 請寫好 reply.json 後執行 meeting post ${id} --slot ${slot} --file <檔案>。` };
  }
  const basis = visibleIds(m, slot);
  const workDir = runDir(m, 2, slot);
  const r = await dispatchOne({ projectId: m.project_id, refKind: 'meeting', refId: `${m.id}/v${m.agenda_rev}/r2`,
    slot, workDir, briefing: briefingRound2(m, slot) });
  if (r.status !== 'replied') {
    recordAbsence(m, 2, slot, `派工失敗：${r.error}`); renderMeeting(id);
    return { turn: slot, status: r.status, error: r.error };
  }
  const rep = readReply(r.replyPath);
  try {
    if (rep.error) fail('BAD_REPLY', rep.error);
    const fields = validateRound2(getMeeting(id), slot, rep.value, basis);
    const mid = insertMessage(getMeeting(id), 2, slot, fields, 'dispatch');
    markVerified(r.id, true);
    renderMeeting(id);
    return { turn: slot, status: 'verified', message: mid, duration_s: r.duration_s, tokens: r.tokens, next: nextTurn(getMeeting(id)) };
  } catch (e) {
    markVerified(r.id, false, e.message);
    recordAbsence(getMeeting(id), 2, slot, `回覆不合格：${e.message}`); renderMeeting(id);
    return { turn: slot, status: 'rejected', error: e.message };
  }
}

export function postRound2(id, slot, file, source = 'host') {
  const m = getMeeting(id); assertActive(m);
  if (m.round !== 2) fail('WRONG_ROUND', '現在不是第 2 輪。');
  assertSlot(slot);
  const turn = nextTurn(m);
  if (turn !== slot) fail('NOT_YOUR_TURN', `現在輪到 ${turn || '（已結束）'}，不是 ${slot}。`);
  const fields = validateRound2(m, slot, JSON.parse(readText(file, '回覆')), null);
  const mid = insertMessage(m, 2, slot, fields, source);
  renderMeeting(id);
  return { message: mid, next: nextTurn(getMeeting(id)) };
}

export function closeMeeting(id) {
  const m = getMeeting(id); assertActive(m);
  if (m.round !== 2 || nextTurn(m)) fail('NOT_COMPLETE', `第 2 輪還沒結束（輪到 ${nextTurn(m) || '—'}）。`);
  q.run("UPDATE meetings SET status = 'CLOSED', updated_at = ? WHERE id = ?", now(), id);
  renderMeeting(id);
  return { meeting: id, status: 'CLOSED' };
}

export function resolveBlocker(bid, note) {
  const b = q.get('SELECT * FROM blockers WHERE id = ?', bid);
  if (!b) fail('NO_BLOCKER', `找不到 ${bid}`);
  if (b.status !== 'OPEN') fail('ALREADY', `${bid} 已經處理過。`);
  if (!String(note || '').trim()) fail('NEED_NOTE', '解除 blocker 必須寫明理由（--note）。');
  q.run("UPDATE blockers SET status = 'RESOLVED', resolution = ?, resolved_at = ? WHERE id = ?", note, now(), bid);
  const m = getMeeting(b.meeting_id);
  logEvent(m.project_id, 'blocker_resolved', 'director', { bid, note });
  renderMeeting(m.id);
  return { blocker: bid, status: 'RESOLVED' };
}

// ---------- 決議 ----------
export function draftDecision(meetingId, file, supersedes) {
  const m = getMeeting(meetingId);
  if (m.status !== 'CLOSED') fail('NOT_CLOSED', '會議結束後才能起草決議。');
  if (supersedes && !q.get("SELECT id FROM decisions WHERE id = ? AND status = 'APPROVED'", supersedes)) {
    fail('NO_DECISION', `要取代的決議 ${supersedes} 不存在或未核准。`);
  }
  const body = readText(file, '決議草稿');
  const id = `D${String(q.get('SELECT COUNT(*) c FROM decisions').c + 1).padStart(3, '0')}`;
  q.run(`INSERT INTO decisions (id, project_id, meeting_id, body, sha256, status, supersedes, created_at)
    VALUES (?,?,?,?,?, 'DRAFT', ?, ?)`, id, m.project_id, m.id, body, sha256(body), supersedes || null, now());
  return { decision: id, status: 'DRAFT', sha256: sha256(body) };
}

export function approveDecision(id) {
  const d = q.get('SELECT * FROM decisions WHERE id = ?', id);
  if (!d) fail('NO_DECISION', `找不到決議 ${id}`);
  if (d.status !== 'DRAFT') fail('ALREADY', `${id} 狀態是 ${d.status}，不能再核准。`);
  const open = q.all("SELECT id, text FROM blockers WHERE meeting_id = ? AND status = 'OPEN'", d.meeting_id);
  if (open.length) fail('OPEN_BLOCKERS', `還有未決 blocker：${open.map((b) => b.id).join(', ')}。請使用者先逐一處理。`);
  const m = getMeeting(d.meeting_id);
  const file = path.join(hubDir(d.project_id), `DECISION_${id}.md`);
  if (fs.existsSync(file)) fail('IMMUTABLE', `${file} 已存在，決議不可改寫；請開新決議並標 supersedes。`);
  const spoke = new Set([...msgsOf(m, 1), ...msgsOf(m, 2)].map((x) => x.slot));
  const status = m.participants.map((s) => `${s}：${spoke.has(s) ? '有發言' : '缺席（未表態）'}`).join('；');
  const allIn = m.participants.every((s) => spoke.has(s));
  const content = `${'<!-- 由 Triune Tool 協調器寫出，不可修改；要改請開新決議並標 supersedes -->\n'}# 決議 ${id}

- 專案：${d.project_id}
- 來源會議：${m.id}「${m.title}」（${m.mode === 'discuss' ? '討論 2 輪' : '單輪徵詢'}，議題 v${m.agenda_rev}）
- 參與狀態：${status}
- ${allIn ? '全體席位都有發言。' : '**並非全體席位都有發言，不可稱為三方共識。**'}
- 核准人：使用者　核准時間：${now()}
- 內容 SHA-256：${d.sha256}
${d.supersedes ? `- 取代：${d.supersedes}\n` : ''}
---

${d.body}
`;
  writeFileAtomic(file, content);
  try { fs.chmodSync(file, 0o444); } catch {}
  tx(() => {
    q.run("UPDATE decisions SET status = 'APPROVED', approved_at = ? WHERE id = ?", now(), id);
    if (d.supersedes) q.run("UPDATE decisions SET status = 'SUPERSEDED' WHERE id = ?", d.supersedes);
  });
  const backup = backupDb(`decision_${id}`);
  logEvent(d.project_id, 'decision_approved', 'director', { id, sha256: d.sha256 });
  return { decision: id, file, backup, all_participants_spoke: allIn };
}

// ---------- 鏡像 ----------
const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');

export function renderMeeting(id) {
  const m = getMeeting(id);
  const a = agendaOf(m);
  const revealed = m.round >= 2 || m.status === 'CLOSED';
  const r1 = msgsOf(m, 1); const r2 = msgsOf(m, 2);
  const abs = [...absencesOf(m, 1), ...absencesOf(m, 2)];
  const L = ['<!-- 由 Triune Tool 協調器自動產生，請勿手動修改 -->', `# 會議 ${m.id}：${m.title}`, '',
    `- 模式：${m.mode === 'discuss' ? '討論（2 輪）' : '徵詢（單輪）'}　狀態：${m.status}${m.paused_reason ? `（${m.paused_reason}）` : ''}`,
    `- 議題版次：v${m.agenda_rev}　席位：${m.participants.join('、')}　主持：${m.host}`,
    '- 第 1 輪標示為「獨立作答」：三方共用同一台電腦，尚未通過隔離測試，不宣稱保密。', '',
    '## 議題', '', a.body, '', '## 第 1 輪', ''];
  if (!revealed) {
    L.push(`已封存 ${r1.length}／${m.participants.length}：${r1.map((x) => x.slot).join('、') || '—'}。開票前不顯示內容。`);
  } else {
    L.push('| 編號 | 席位 | 提案（原文） |', '|---|---|---|');
    for (const x of r1) L.push(`| ${x.id} | ${x.slot} | ${cell(x.body)} |`);
  }
  if (m.mode === 'discuss') {
    L.push('', '## 第 2 輪（依序）', '');
    if (!r2.length) L.push('（尚無）');
    else {
      L.push('| 順序 | 席位 | 回應 | 檢查面向 | 立場 | 修改或理由 | 補充 |', '|---|---|---|---|---|---|---|');
      for (const x of r2) L.push(`| ${x.seq} | ${x.slot} | ${JSON.parse(x.reply_to).join(', ')} | ${cell(x.checked)} | ${cell(x.position)} | ${cell(x.change_or_reason)} | ${cell(x.body)} |`);
    }
  }
  if (abs.length) {
    L.push('', '## 缺席紀錄', '');
    for (const x of abs) L.push(`- 第 ${x.round} 輪 ${x.slot}：${x.reason}（處理：${x.resolution || '待使用者決定'}）`);
  }
  const bl = q.all('SELECT * FROM blockers WHERE meeting_id = ? ORDER BY id', m.id);
  L.push('', '## Blocker（協調器自動列出，主持人不能刪除）', '');
  if (!revealed) L.push('（開票後顯示）');
  else if (!bl.length) L.push('（無）');
  else for (const b of bl) L.push(`- ${b.id}［${b.status === 'OPEN' ? '未決' : '已解除'}］${b.slot}：${b.text}${b.resolution ? `　→ 使用者：${b.resolution}` : ''}`);
  writeFileAtomic(path.join(hubDir(m.project_id), `MEETING_${m.id}.md`), `${L.join('\n')}\n`);
  renderTasks(m.project_id);
}
