// 徵詢建議：使用者提問，Codex／Antigravity 平行回覆「誰做什麼、怎麼排」；Claude 的份放進收件匣。
// 建議只是建議：不會建立、領取或派出任何工單，分派一律由使用者決定。
import fs from 'node:fs';
import path from 'node:path';
import { q, logEvent } from './db.mjs';
import { addInbox } from './control.mjs';
import { AGENT_SLOTS, RED_LINES, dispatchOne, markVerified, readReply } from './dispatch.mjs';
import { getProject } from './project.mjs';
import { HUB, ensureDir, fail, now, parseList, writeFileAtomic } from './util.mjs';

const adviceRoot = (projectId) => path.join(HUB, 'runs', projectId, 'advice');

function nextId(projectId) {
  const root = ensureDir(adviceRoot(projectId));
  const n = fs.readdirSync(root).filter((d) => /^A\d{3}$/.test(d)).length + 1;
  return `A${String(n).padStart(3, '0')}`;
}

function snapshot(projectId) {
  const tasks = q.all('SELECT task_id, title, maker, checkers, deps, status, validity, attempt, approved_attempt FROM tasks WHERE project_id = ? ORDER BY task_id', projectId);
  const lines = tasks.map((t) => `| ${t.task_id} | ${t.title} | ${t.maker} | ${JSON.parse(t.checkers).join('、')} | ${JSON.parse(t.deps).join('、') || '—'} | ${t.status}／${t.validity} | a${t.attempt}${t.approved_attempt ? `（核准 a${t.approved_attempt}）` : ''} |`);
  const decisions = q.all("SELECT id, status FROM decisions WHERE project_id = ?", projectId);
  return `## 目前工單狀態\n| 工單 | 名稱 | 預定製作 | 驗收 | 前置 | 狀態 | 版次 |\n|---|---|---|---|---|---|---|\n${lines.join('\n')}\n\n決議：${decisions.map((d) => `${d.id}（${d.status}）`).join('、') || '無'}；正式決議檔在專案 00_hub。`;
}

export async function ask(projectId, question, { slots, timeoutS = 300 } = {}) {
  const p = getProject(projectId);
  if (!String(question || '').trim()) fail('MISSING', '請寫下要徵詢的問題。');
  const who = parseList(slots).length ? parseList(slots) : ['codex', 'antigravity', 'claude'];
  const id = nextId(projectId);
  const dir = ensureDir(path.join(adviceRoot(projectId), id));
  writeFileAtomic(path.join(dir, 'question.md'), `# ${id}　${now()}\n\n${question}\n`);
  const snap = snapshot(projectId);
  const briefing = `# Triune Tool 徵詢建議
- 專案：${projectId}「${p.title}」
- 徵詢編號：${id}
- 你的角色：顧問。使用者會自己決定分派；你只提建議，不要開始做任何工單。

## 使用者的問題
${question}

${snap}

${RED_LINES}

## 回覆格式（寫成目前資料夾的 reply.json）
{
  "summary": "一兩句話的結論",
  "suggestions": [ { "task": "工單編號或新工作", "who": "claude|codex|antigravity|director", "why": "理由" } ],
  "plan": "建議的順序與安排（可多行）",
  "risks": ["風險或要使用者決定的事"]
}
`;
  const out = { id, question, dir, replies: {} };
  const agents = who.filter((s) => AGENT_SLOTS.includes(s));
  if (who.includes('claude')) {
    const item = addInbox({ project: projectId, kind: 'advice', ref: id, text: question });
    out.replies.claude = { status: 'inbox', inbox: item.id };
  }
  await Promise.all(agents.map(async (slot) => {
    const wd = ensureDir(path.join(dir, slot));
    const r = await dispatchOne({ projectId, refKind: 'advice', refId: id, slot, workDir: wd, briefing, timeoutS });
    if (r.status !== 'replied') { out.replies[slot] = { status: r.status, error: r.error }; return; }
    const rep = readReply(r.replyPath);
    if (rep.error) { markVerified(r.id, false, rep.error); out.replies[slot] = { status: 'rejected', error: rep.error }; return; }
    markVerified(r.id, true);
    out.replies[slot] = { status: 'verified', duration_s: r.duration_s, tokens: r.tokens, ...rep.value };
  }));
  logEvent(projectId, 'advice', 'director', { id, slots: who });
  writeFileAtomic(path.join(dir, 'result.json'), JSON.stringify(out, null, 2));
  return out;
}

// Claude 在對話裡回覆徵詢時用：把建議寫進同一個徵詢資料夾。
export function postClaude(projectId, id, replyFile) {
  const dir = path.join(adviceRoot(projectId), id);
  if (!fs.existsSync(dir)) fail('NO_ADVICE', `沒有徵詢 ${id}。`);
  const rep = readReply(replyFile);
  if (rep.error) fail('BAD_REPLY', rep.error);
  const resPath = path.join(dir, 'result.json');
  const res = fs.existsSync(resPath) ? JSON.parse(fs.readFileSync(resPath, 'utf8')) : { id, replies: {} };
  res.replies.claude = { status: 'verified', ...rep.value };
  writeFileAtomic(resPath, JSON.stringify(res, null, 2));
  return res.replies.claude;
}

export function list(projectId) {
  const root = adviceRoot(projectId);
  if (!fs.existsSync(root)) return [];
  return fs.readdirSync(root).filter((d) => /^A\d{3}$/.test(d)).sort().reverse().map((d) => {
    const r = path.join(root, d, 'result.json');
    if (fs.existsSync(r)) return JSON.parse(fs.readFileSync(r, 'utf8'));
    const qf = path.join(root, d, 'question.md');
    return { id: d, question: fs.existsSync(qf) ? fs.readFileSync(qf, 'utf8') : '', replies: {}, pending: true };
  });
}

