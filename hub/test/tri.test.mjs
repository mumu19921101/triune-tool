// V0 協調器測試：對應規格 4.2 的六項試驗與 Codex 追加的反例。用假代理，不呼叫任何模型。
// 執行：node --test D:\Triune-Tool\hub\test
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TRI = path.join(HERE, '..', 'tri.mjs');
const FAKE = path.join(HERE, 'fake_agent.mjs');

function sandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'tri-test-'));
  const env = { ...process.env, TRI_ROOT: root, TRI_FAKE_AGENT: FAKE };
  const run = (args, extraEnv = {}) => {
    const r = spawnSync(process.execPath, [TRI, ...args], { env: { ...env, ...extraEnv }, encoding: 'utf8' });
    let out; try { out = JSON.parse(r.stdout); } catch { out = { raw: r.stdout, stderr: r.stderr }; }
    return out;
  };
  const ok = (args, extraEnv) => { const o = run(args, extraEnv); assert.ok(!o.error, `${args.join(' ')} → ${JSON.stringify(o)}`); return o; };
  const err = (code, args, extraEnv) => { const o = run(args, extraEnv); assert.equal(o.error, code, `${args.join(' ')} → ${JSON.stringify(o)}`); return o; };
  const file = (name, content) => { const p = path.join(root, '_in', name); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, content); return p; };
  const D = ['--as', 'director', '--director-said', '使用者：同意'];
  return { root, run, ok, err, file, D };
}

function setup(s, id = 'demo') {
  s.ok(['seat', 'register', 'claude', '--mode', 'host']);
  s.ok(['seat', 'test', 'codex']);
  s.ok(['seat', 'test', 'antigravity']);
  s.ok(['project', 'init', id, '--title', '示範', '--brand-file', s.file('brand.md', '# 虛構品牌\n主色 #123456')]);
  return id;
}

test('試驗 1：兩輪討論、主持人先封存、開票前不外露、第 2 輪必須引用前一位', () => {
  const s = sandbox(); setup(s);
  const m = s.ok(['meeting', 'open', 'demo', '--agenda-file', s.file('agenda.md', '議題：15 秒短片'), '--title', '方向']).meeting;
  s.err('HOST_NOT_SEALED', ['meeting', 'dispatch', m]);
  s.ok(['meeting', 'seal', m, '--slot', 'claude', '--file', s.file('c.md', 'Claude 提案：SECRET-claude')]);
  const r1 = s.ok(['meeting', 'dispatch', m]);
  assert.deepEqual(r1.dispatched.map((x) => x.status), ['verified', 'verified']);
  assert.ok(!JSON.stringify(r1).includes('SECRET-codex'), '派工結果不可外露提案內容');
  const mirror = path.join(s.root, 'projects', 'demo', '00_hub', `MEETING_${m}.md`);
  assert.ok(!fs.readFileSync(mirror, 'utf8').includes('SECRET'), '開票前鏡像不可顯示提案');
  s.ok(['meeting', 'reveal', m]);
  assert.ok(fs.readFileSync(mirror, 'utf8').includes('SECRET-codex'));
  // 第 2 輪：輪到 claude（主持人自己發言）。
  assert.equal(s.ok(['meeting', 'dispatch', m]).turn, 'claude');
  s.err('BAD_REPLY', ['meeting', 'post', m, '--slot', 'claude', '--file', s.file('bad.json', JSON.stringify({ reply_to: ['不存在'], checked: 'x', position: 'x', change_or_reason: 'x' }))]);
  s.err('NOT_YOUR_TURN', ['meeting', 'post', m, '--slot', 'codex', '--file', s.file('cx.json', '{}')]);
  s.ok(['meeting', 'post', m, '--slot', 'claude', '--file', s.file('c2.json', JSON.stringify({ reply_to: [`${m}-v1-r1-codex`], checked: '品牌', position: '同意', change_or_reason: '補 CTA' }))]);
  const c = s.ok(['meeting', 'dispatch', m]);
  assert.equal(c.status, 'verified'); assert.equal(c.next, 'antigravity');
  assert.equal(s.ok(['meeting', 'dispatch', m]).status, 'verified');
  s.ok(['meeting', 'close', m]);
  const d = s.ok(['decision', 'draft', m, '--file', s.file('d.md', '定案：A 案')]).decision;
  s.err('DIRECTOR_ONLY', ['decision', 'approve', d]);
  const ap = s.ok(['decision', 'approve', d, ...s.D]);
  assert.equal(ap.all_participants_spoke, true);
  s.err('ALREADY', ['decision', 'approve', d, ...s.D]);
});

test('試驗 1 反例：一方離線會暫停，跳過後決議不得稱三方共識', () => {
  const s = sandbox(); setup(s);
  const m = s.ok(['meeting', 'open', 'demo', '--agenda-file', s.file('a.md', '議題'), '--mode', 'consult']).meeting;
  s.ok(['meeting', 'seal', m, '--slot', 'claude', '--file', s.file('c.md', '提案')]);
  const r = s.ok(['meeting', 'dispatch', m], { FAKE_FAIL: 'antigravity' });
  assert.equal(r.dispatched.find((x) => x.slot === 'antigravity').status, 'acked', '有收件但沒回覆，記為 acked，不算回覆');
  s.err('PAUSED', ['meeting', 'reveal', m]);
  s.err('DIRECTOR_ONLY', ['meeting', 'absence', m, '--slot', 'antigravity', '--resolution', 'skip']);
  s.ok(['meeting', 'absence', m, '--slot', 'antigravity', '--resolution', 'skip', ...s.D]);
  s.ok(['meeting', 'reveal', m]);
  const d = s.ok(['decision', 'draft', m, '--file', s.file('d.md', '定案')]).decision;
  const ap = s.ok(['decision', 'approve', d, ...s.D]);
  assert.equal(ap.all_participants_spoke, false);
  assert.ok(fs.readFileSync(ap.file, 'utf8').includes('不可稱為三方共識'));
});

test('試驗 1 反例：格式錯誤的回覆被拒、改題目後舊回覆不能補入', () => {
  const s = sandbox(); setup(s);
  const m = s.ok(['meeting', 'open', 'demo', '--agenda-file', s.file('a.md', '議題 v1')]).meeting;
  s.ok(['meeting', 'seal', m, '--slot', 'claude', '--file', s.file('c.md', '提案')]);
  const r = s.ok(['meeting', 'dispatch', m], { FAKE_BAD: 'codex' });
  assert.equal(r.dispatched.find((x) => x.slot === 'codex').status, 'rejected');
  const v2 = s.ok(['meeting', 'agenda', m, '--file', s.file('a2.md', '議題 v2')]);
  assert.equal(v2.agenda_rev, 2);
  s.err('HOST_NOT_SEALED', ['meeting', 'dispatch', m]);
});

test('試驗 2：冪等重送與同席不能發言兩次', () => {
  const s = sandbox(); setup(s);
  const a = s.file('a.md', '議題');
  const first = s.ok(['meeting', 'open', 'demo', '--agenda-file', a, '--request-id', 'req-1']);
  const again = s.ok(['meeting', 'open', 'demo', '--agenda-file', a, '--request-id', 'req-1']);
  assert.equal(again.meeting, first.meeting); assert.equal(again.replayed, true);
  s.err('REQUEST_ID_REUSED', ['meeting', 'open', 'demo', '--agenda-file', a, '--title', '不同', '--request-id', 'req-1']);
  const m = first.meeting;
  s.ok(['meeting', 'seal', m, '--slot', 'claude', '--file', s.file('c.md', '一'), '--request-id', 'r-a']);
  s.err('SEAT_TAKEN', ['meeting', 'seal', m, '--slot', 'claude', '--file', s.file('c2.md', '二'), '--request-id', 'r-b']);
  s.ok(['meeting', 'dispatch', m]);
  const again2 = s.ok(['meeting', 'dispatch', m]);
  assert.equal(again2.dispatched.length, 0, '已發言的席位不重複派工');
});

function makeChain(s) {
  // A（物件）→ V（影片，只用主圖）、W（網站，用小圖＋V）
  s.ok(['task', 'add', 'demo', 'A', '--title', '物件', '--area', 'assets', '--maker', 'antigravity', '--checkers', 'codex,claude']);
  s.ok(['task', 'add', 'demo', 'V', '--title', '影片', '--area', 'edit', '--maker', 'claude', '--checkers', 'antigravity,codex', '--deps', 'A', '--apps', 'premiere']);
  s.ok(['task', 'add', 'demo', 'W', '--title', '網站', '--area', 'code', '--maker', 'codex', '--checkers', 'claude,antigravity', '--deps', 'A,V']);
}
function evidence(s) {
  const rel = `05_review/ev_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.md`;
  const abs = path.join(s.root, 'projects', 'demo', rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, '驗收紀錄');
  return rel;
}
function produceA(s, files) {
  const c = s.ok(['task', 'claim', 'demo', 'A', '--revise']);
  for (const [n, v] of Object.entries(files)) fs.writeFileSync(path.join(c.dir, n), v);
  s.ok(['task', 'submit', 'demo', 'A', '--as', 'antigravity']);
  const ev = path.join(s.root, 'projects', 'demo', '05_review', `A_${c.attempt}.md`);
  fs.mkdirSync(path.dirname(ev), { recursive: true }); fs.writeFileSync(ev, '驗收');
  return s.ok(['task', 'verify', 'demo', 'A', '--as', 'codex', '--pass', '--evidence', `05_review/A_${c.attempt}.md`]);
}

test('試驗 3：舊 attempt 晚到被拒、獨占鎖不自動讓出、協調器同時只能一個', () => {
  const s = sandbox(); setup(s); makeChain(s);
  const c1 = s.ok(['task', 'claim', 'demo', 'A']);
  s.err('NOT_CLAIMABLE', ['task', 'claim', 'demo', 'A']);
  fs.writeFileSync(path.join(c1.dir, 'p.png'), 'v1');
  s.ok(['task', 'submit', 'demo', 'A', '--as', 'antigravity']);
  const ev = path.join(s.root, 'projects', 'demo', '05_review', 'ev.md'); fs.mkdirSync(path.dirname(ev), { recursive: true }); fs.writeFileSync(ev, 'x');
  s.ok(['task', 'verify', 'demo', 'A', '--as', 'claude', '--fail', '--evidence', '05_review/ev.md']);
  s.ok(['task', 'claim', 'demo', 'A']);
  s.err('LATE_ATTEMPT', ['task', 'submit', 'demo', 'A', '--attempt', '1']);
  // 獨占鎖
  s.ok(['task', 'add', 'demo', 'P1', '--title', '剪', '--area', 'edit', '--maker', 'claude', '--checkers', 'codex', '--apps', 'premiere']);
  s.ok(['task', 'add', 'demo', 'P2', '--title', '剪2', '--area', 'edit', '--maker', 'claude', '--checkers', 'codex', '--apps', 'premiere']);
  s.ok(['task', 'claim', 'demo', 'P1']);
  s.err('APP_LOCKED', ['task', 'claim', 'demo', 'P2']);
  s.err('DIRECTOR_ONLY', ['lock', 'release', 'premiere', '--note', 'x']);
  s.ok(['lock', 'release', 'premiere', '--note', '確認 P1 已停止寫入', ...s.D]);
  s.ok(['task', 'claim', 'demo', 'P2']);
  // 協調器實例鎖：用目前活著的 pid 假裝有另一個協調器在跑。
  fs.writeFileSync(path.join(s.root, 'hub', '.lock'), JSON.stringify({ pid: process.pid, started_at: 'x' }));
  s.err('HUB_BUSY', ['task', 'list', 'demo']);
  fs.unlinkSync(path.join(s.root, 'hub', '.lock'));
  // 已不存在的 pid 會被接手
  fs.writeFileSync(path.join(s.root, 'hub', '.lock'), JSON.stringify({ pid: 999999, started_at: 'x' }));
  s.ok(['task', 'list', 'demo']);
});

test('試驗 4：自己不能驗自己、沒證據不能過、沒合格驗收人不能領工、使用者專屬動作', () => {
  const s = sandbox(); setup(s); makeChain(s);
  const c = s.ok(['task', 'claim', 'demo', 'A']);
  fs.writeFileSync(path.join(c.dir, 'p.png'), 'v1');
  s.ok(['task', 'submit', 'demo', 'A', '--as', 'antigravity']);
  s.err('NOT_CHECKER', ['task', 'verify', 'demo', 'A', '--as', 'antigravity', '--pass', '--evidence', 'x']);
  s.err('MISSING', ['task', 'verify', 'demo', 'A', '--as', 'codex', '--pass']);
  s.err('BAD_EVIDENCE', ['task', 'verify', 'demo', 'A', '--as', 'codex', '--pass', '--evidence', '../../etc']);
  s.ok(['task', 'add', 'demo', 'X', '--title', 'x', '--area', 'brief', '--maker', 'codex', '--checkers', 'codex']);
  s.err('NO_ELIGIBLE_CHECKER', ['task', 'claim', 'demo', 'X']);
  s.err('CYCLE', ['task', 'add', 'demo', 'Y', '--title', 'y', '--area', 'brief', '--maker', 'claude', '--checkers', 'codex', '--deps', 'Y']);
  // blocker 擋住決議核准，只有使用者能解除
  const m = s.ok(['meeting', 'open', 'demo', '--agenda-file', s.file('a.md', '議題'), '--mode', 'consult']).meeting;
  s.ok(['meeting', 'seal', m, '--slot', 'claude', '--file', s.file('c.md', '提案')]);
  s.ok(['meeting', 'dispatch', m], { FAKE_BLOCKER: 'codex' });
  s.ok(['meeting', 'reveal', m]);
  const d = s.ok(['decision', 'draft', m, '--file', s.file('d.md', '定案')]).decision;
  s.err('OPEN_BLOCKERS', ['decision', 'approve', d, ...s.D]);
  s.err('DIRECTOR_ONLY', ['blocker', 'resolve', 'B001', '--note', 'x']);
  s.ok(['blocker', 'resolve', 'B001', '--note', '授權紀錄已補', ...s.D]);
  s.ok(['decision', 'approve', d, ...s.D]);
  // 沒有 --director-said 原話也不行
  s.err('DIRECTOR_ONLY', ['blocker', 'resolve', 'B001', '--as', 'director', '--note', 'x']);
});

test('試驗 5：草稿不誤傷、正式換版連鎖 STALE、內容沒變的檔案不受波及、交付前作廢', () => {
  const s = sandbox(); setup(s); makeChain(s);
  produceA(s, { 'product.png': 'P1', 'thumb.png': 'T1' });
  // V（Claude 製作）只用主圖
  const v = s.ok(['task', 'claim', 'demo', 'V']);
  assert.ok(v.inputs.includes('_inputs/A/product.png'));
  fs.writeFileSync(path.join(v.dir, 'cut.xml'), '<xml/>');
  s.err('BAD_USED', ['task', 'submit', 'demo', 'V', '--used', '_inputs/A/nope.png']);
  s.ok(['task', 'submit', 'demo', 'V', '--used', '_inputs/A/product.png']);
  assert.equal(s.ok(['lock', 'list']).length, 0, '送審即釋放 premiere 鎖');
  s.ok(['task', 'review', 'demo', 'V', '--checker', 'antigravity']);
  // W（Codex 製作，假代理）只用小圖與 V
  s.ok(['task', 'claim', 'demo', 'W']);
  const wd = s.ok(['task', 'dispatch', 'demo', 'W'], { FAKE_USE: 'thumb.png,cut.xml' });
  assert.equal(wd.status, 'verified');
  const rv = s.ok(['task', 'review', 'demo', 'W', '--checker', 'antigravity']);
  assert.equal(rv.result.verdict, 'PASS');
  // 交付候選包並由使用者核准
  const cand = s.ok(['release', 'candidate', 'demo', 'R1', '--tasks', 'V,W']);
  s.err('MANIFEST_MISMATCH', ['release', 'approve', 'R1', '--manifest-sha', 'abc', ...s.D]);
  s.ok(['release', 'approve', 'R1', '--manifest-sha', cand.manifest_sha256, ...s.D]);
  // 草稿：A 開 attempt 2、寫了新小圖但還沒核准 → 下游不受影響
  s.err('NOT_CLAIMABLE', ['task', 'claim', 'demo', 'A']);
  const draft = s.ok(['task', 'claim', 'demo', 'A', '--revise']);
  fs.writeFileSync(path.join(draft.dir, 'product.png'), 'P1');
  fs.writeFileSync(path.join(draft.dir, 'thumb.png'), 'T2-新小圖');
  assert.ok(s.ok(['task', 'list', 'demo']).filter((t) => t.task_id !== 'A').every((t) => t.validity === 'VALID'));
  // 只換網頁小圖：主圖內容不變 → V 保持有效，W 失效
  s.ok(['task', 'submit', 'demo', 'A', '--as', 'antigravity']);
  const re = s.ok(['task', 'verify', 'demo', 'A', '--as', 'claude', '--pass', '--evidence', 'brief_ev.md'].map((x) => x === 'brief_ev.md' ? evidence(s) : x));
  assert.deepEqual(re.stale_marked.sort(), ['W']);
  const list = Object.fromEntries(s.ok(['task', 'list', 'demo']).map((t) => [t.task_id, t.validity]));
  assert.deepEqual(list, { A: 'VALID', V: 'VALID', W: 'STALE' });
  // 已核准的舊候選包在交付當下被攔下
  s.err('RELEASE_VOID', ['release', 'publish', 'R1']);
  // 換主圖 → V 失效，並遞迴讓 W 失效
  s.ok(['task', 'claim', 'demo', 'W']);
  s.ok(['task', 'dispatch', 'demo', 'W'], { FAKE_USE: 'thumb.png,cut.xml' });
  s.ok(['task', 'review', 'demo', 'W', '--checker', 'antigravity']);
  const re2 = produceA(s, { 'product.png': 'P2-新主圖', 'thumb.png': 'T2-新小圖' });
  assert.deepEqual([...new Set(re2.stale_marked)].sort(), ['V', 'W']);
  s.err('DEPS_NOT_DONE', ['task', 'claim', 'demo', 'W']);
  // 重做 V、W 後重新交付，交付資料夾只寫一次
  const v2 = s.ok(['task', 'claim', 'demo', 'V']);
  fs.writeFileSync(path.join(v2.dir, 'cut.xml'), '<xml v2/>');
  s.ok(['task', 'submit', 'demo', 'V', '--used', '_inputs/A/product.png']);
  s.ok(['task', 'review', 'demo', 'V', '--checker', 'antigravity']);
  s.ok(['task', 'claim', 'demo', 'W']);
  s.ok(['task', 'dispatch', 'demo', 'W'], { FAKE_USE: 'thumb.png,cut.xml' });
  s.ok(['task', 'review', 'demo', 'W', '--checker', 'antigravity']);
  const c2 = s.ok(['release', 'candidate', 'demo', 'R2', '--tasks', 'V,W']);
  s.err('NOT_APPROVED', ['release', 'publish', 'R2']);
  s.ok(['release', 'approve', 'R2', '--manifest-sha', c2.manifest_sha256, ...s.D]);
  const pub = s.ok(['release', 'publish', 'R2']);
  assert.ok(fs.existsSync(path.join(pub.delivered_to, 'MANIFEST.json')));
  s.err('NOT_APPROVED', ['release', 'publish', 'R2']);
  s.err('EXISTS', ['release', 'candidate', 'demo', 'R2', '--tasks', 'V,W']);
});

test('驗收退修、輸入副本被改會拒收、送審後檔案被改會拒驗', () => {
  const s = sandbox(); setup(s); makeChain(s);
  produceA(s, { 'product.png': 'P1' });
  const v = s.ok(['task', 'claim', 'demo', 'V']);
  fs.chmodSync(path.join(v.dir, '_inputs', 'A', 'product.png'), 0o666);
  fs.writeFileSync(path.join(v.dir, '_inputs', 'A', 'product.png'), '偷改');
  fs.writeFileSync(path.join(v.dir, 'cut.xml'), '<xml/>');
  s.err('INPUT_TAMPERED', ['task', 'submit', 'demo', 'V']);
  s.ok(['task', 'status', 'demo', 'V', '--set', 'CANCELLED']);
  // W 由假代理退修
  s.ok(['task', 'add', 'demo', 'Z', '--title', 'z', '--area', 'code', '--maker', 'codex', '--checkers', 'antigravity', '--deps', 'A']);
  s.ok(['task', 'claim', 'demo', 'Z']);
  s.ok(['task', 'dispatch', 'demo', 'Z']);
  const f = s.ok(['task', 'review', 'demo', 'Z', '--checker', 'antigravity'], { FAKE_VERDICT: 'fail' });
  assert.equal(f.result.verdict, 'FAIL');
  const z2 = s.ok(['task', 'claim', 'demo', 'Z']);
  assert.equal(z2.attempt, 2);
  s.ok(['task', 'dispatch', 'demo', 'Z']);
  const art = fs.readdirSync(z2.dir).find((n) => n.endsWith('.txt'));
  fs.writeFileSync(path.join(z2.dir, art), '送審後偷改');
  const r = s.run(['task', 'review', 'demo', 'Z', '--checker', 'antigravity']);
  assert.equal(r.status, 'rejected'); assert.match(r.error, /送審後檔案被改動/);
});

test('試驗 6：報表與人工介入紀錄', () => {
  const s = sandbox(); setup(s);
  s.ok(['log-manual', 'demo', '貼上 Antigravity 的回覆', '--minutes', '3']);
  const r = s.ok(['report', 'demo']);
  assert.equal(r.manual_interventions, 1); assert.equal(r.manual_minutes, 3);
});

test('使用者控制：暫停擋派工、徵詢建議不派工、Claude 收件匣', () => {
  const s = sandbox(); setup(s);
  s.ok(['pause', '--note', '午休']);
  s.err('PAUSED', ['seat', 'test', 'codex']);
  s.ok(['resume']);
  const a = s.ok(['advice', 'ask', 'demo', '--file', s.file('q.md', 'T1 給誰做？')]);
  assert.equal(a.id, 'A001');
  assert.equal(a.replies.codex.status, 'verified');
  assert.equal(a.replies.antigravity.summary, 'antigravity 建議');
  assert.equal(a.replies.claude.status, 'inbox');
  const inbox = s.ok(['inbox', 'list']);
  assert.equal(inbox.length, 1); assert.equal(inbox[0].kind, 'advice');
  s.ok(['advice', 'post', 'demo', 'A001', '--file', s.file('cl.json', JSON.stringify({ summary: 'Claude 建議', suggestions: [], plan: '', risks: [] }))]);
  assert.equal(s.ok(['advice', 'list', 'demo'])[0].replies.claude.summary, 'Claude 建議');
  s.ok(['inbox', 'done', inbox[0].id, '--note', '已回覆']);
  assert.equal(s.ok(['inbox', 'list']).length, 0);
  assert.equal(s.ok(['task', 'list', 'demo']).length, 0, '徵詢不可建立工單');
  assert.deepEqual(s.ok(['running']), []);
});
