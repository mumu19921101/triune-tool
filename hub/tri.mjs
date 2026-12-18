#!/usr/bin/env node
// Triune Tool V0 協調器（單一寫入者）。由 Claude 在對話中執行：node D:\Triune-Tool\hub\tri.mjs <指令>
import { acquireInstanceLock, idempotent, logEvent, q } from './lib/db.mjs';
import * as M from './lib/meeting.mjs';
import * as P from './lib/project.mjs';
import * as R from './lib/release.mjs';
import * as S from './lib/seat.mjs';
import * as T from './lib/task.mjs';
import * as A from './lib/advice.mjs';
import * as C from './lib/control.mjs';
import fs from 'node:fs';
import { TriError, fail } from './lib/util.mjs';

const HELP = `Triune Tool V0 協調器　用法：node tri.mjs <群組> <動作> [參數]

環境
  doctor                                   體檢：付費工具是否停用、席位狀態（只讀）
  seat register <slot> [--platform --entry --mode auto|manual|host --tools --notes]
  seat test <slot>                         實際派一張測試單，記錄四態回執
  seat list

專案
  project init <id> [--title --brand <客戶> | --brand-file <檔> | --from-template _demo_brand]
  project show <id>

會議室（discuss＝2 輪；consult＝單輪徵詢）
  meeting open <project> --agenda-file <檔> [--title --mode --participants claude,codex,antigravity]
  meeting agenda <mid> --file <檔>         改題目（版次 +1，回到第 1 輪）
  meeting seal <mid> --slot <s> --file <檔> [--manual]   封存第 1 輪提案（Claude 必須先封存）
  meeting dispatch <mid> [--slots codex,antigravity]    第 1 輪平行派工；第 2 輪依序派下一位
  meeting reveal <mid>                     收齊後開票
  meeting post <mid> --slot <s> --file <reply.json> [--manual]   第 2 輪發言（Claude 或人工轉貼）
  meeting absent <mid> --slot <s> --reason <文字>
  meeting absence <mid> --slot <s> --resolution retry|skip|cancel   ＊使用者
  meeting close <mid>
  meeting show <mid>
  blocker resolve <bid> --note <理由>      ＊使用者
  decision draft <mid> --file <檔> [--supersedes Dxxx]
  decision approve <did>                   ＊使用者

工單
  task plan <project> [--decision Dxxx --t4-maker claude --t4-apps premiere]   建立標準 S0–T6
  task add <project> <tid> --title --area brief|assets|code|edit|review --maker --checkers a,b [--deps --apps --decision --note]
  task deps <project> <tid> --add T2r     追加前置依賴（限尚未開工的工單）
  task list <project>
  task claim <project> <tid> [--as <slot> --inputs-from T1,T2 --revise]   --revise：已核准的工單開新版
  task dispatch <project> <tid> [--brief-file <檔> --timeout 秒]     派給 Codex／Antigravity 製作
  task submit <project> <tid> [--as <slot> --attempt n --used _inputs/T1/x.md,...]
  task review <project> <tid> --checker <slot> [--brief-file <檔>]   派給 Codex／Antigravity 驗收
  task verify <project> <tid> --as <slot> --pass|--fail --evidence <檔,...> [--note]
  task heartbeat <project> <tid>
  task tick <project>                      超過 30 分鐘無心跳標 SUSPECT
  task status <project> <tid> --set BLOCKED|CANCELLED|READY [--note]
  lock list
  lock release <app> --note <理由>         ＊使用者（先確認對方已停止寫入）

交付
  release candidate <project> <release_id> --tasks T4,T5
  release approve <release_id> --manifest-sha <雜湊>   ＊使用者
  release publish <release_id>
  release list <project>

使用者控制（不需實例鎖，派工中也能用）
  pause [--note <原因>]                    暫停：不再派新工（執行中的會跑完）
  resume                                   開始：解除暫停
  running                                  列出執行中的代理程式
  stop <dispatch_id>                       立即中止某個執行中的代理
  inbox list [--all]                       Claude 收件匣（使用者在控制台交給 Claude 的事）
  inbox done <inbox_id> [--note]
  say post <project> --thread <main|task:T1|advice:A001> (--text|--file) [--as claude]   在控制台對話串留言

徵詢建議（只提建議，不會派工）
  advice ask <project> --file <問題.md> [--slots codex,antigravity,claude]
  advice post <project> <Axxx> --file <reply.json>   Claude 回覆徵詢
  advice list <project>

紀錄
  log-manual <project> <做了什麼> [--minutes n]   記錄使用者人工介入
  report <project>                         試驗 6 對照數據

通用參數
  --request-id <id>   冪等：同 ID 同內容回傳原結果，同 ID 不同內容拒絕
  ＊使用者指令需加 --as director --director-said "使用者在對話中的原話"（逐字記錄）
`;

function parseArgs(argv) {
  const pos = []; const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) opt[k] = true;
      else { opt[k] = next; i++; }
    } else pos.push(a);
  }
  return { pos, opt };
}

function requireDirector(opt, what) {
  if (opt.as !== 'director') fail('DIRECTOR_ONLY', `「${what}」只有使用者可以做。請加 --as director --director-said "使用者原話"。`);
  const said = String(opt['director-said'] || '').trim();
  if (!said || said === 'true') fail('DIRECTOR_ONLY', '必須用 --director-said 逐字記錄使用者在對話中的授權原話。');
  logEvent(null, 'director_authorization', 'director', { what, said });
}

const need = (v, name) => (v === undefined || v === true || v === '' ? fail('MISSING', `缺少 ${name}`) : v);

async function main() {
  const { pos, opt } = parseArgs(process.argv.slice(2));
  const [group, action, a1, a2] = pos;
  if (!group || group === 'help' || opt.help) { process.stdout.write(HELP); return null; }
  // 使用者控制指令只動檔案，不需要實例鎖（派工中也能暫停或中止）。
  const ctl = `${group} ${action ?? ''}`.trim();
  if (group === 'pause') return C.pause(opt.note, opt.as || 'claude');
  if (group === 'resume') return C.resume();
  if (group === 'running') return C.listRunning();
  if (group === 'stop') return C.stop(need(action, 'dispatch_id'));
  if (ctl === 'inbox list') return C.listInbox({ all: Boolean(opt.all) });
  if (ctl === 'inbox done') return C.closeInbox(need(a1, 'inbox_id'), opt.note);
  if (ctl === 'say post') {
    const who = opt.as || 'claude';
    if (!['claude', 'director'].includes(who)) fail('BAD_ACTOR', 'say post 只給 Claude（或使用者）在對話串留言。');
    const text = opt.file ? fs.readFileSync(opt.file, 'utf8').replace(/^\uFEFF/, '') : need(opt.text, '--text 或 --file');
    return C.addLog({ project: need(a1, 'project'), thread: opt.thread || 'main', kind: 'say', by: who, text });
  }
  const release = acquireInstanceLock();
  try {
    const idem = (fn) => idempotent(opt['request-id'], pos.join(' '), opt, fn);
    switch (['doctor', 'log-manual', 'report'].includes(group) ? group : `${group} ${action ?? ''}`.trim()) {
      case 'doctor': return S.doctor();
      case 'seat register': return idem(() => S.registerSeat(need(a1, 'slot'), { platform: opt.platform, entry: opt.entry, mode: opt.mode, tools: opt.tools, notes: opt.notes }));
      case 'seat test': return await S.testSeat(need(a1, 'slot'));
      case 'seat list': return q.all('SELECT * FROM seats');

      case 'project init': return idem(() => P.initProject({ id: need(a1, 'project_id'), title: opt.title, brand: opt.brand, brandFile: opt['brand-file'], fromTemplate: opt['from-template'] }));
      case 'project show': return { project: P.getProject(need(a1, 'project_id')), tasks: q.all('SELECT task_id, status, validity, health, attempt, approved_attempt FROM tasks WHERE project_id = ?', a1), meetings: q.all('SELECT id, title, mode, status, round, agenda_rev FROM meetings WHERE project_id = ?', a1) };

      case 'meeting open': return idem(() => M.openMeeting({ projectId: need(a1, 'project'), title: opt.title, mode: opt.mode, participants: opt.participants, agendaFile: need(opt['agenda-file'], '--agenda-file') }));
      case 'meeting agenda': return idem(() => M.reviseAgenda(need(a1, 'meeting'), need(opt.file, '--file')));
      case 'meeting seal': return idem(() => M.sealRound1(need(a1, 'meeting'), need(opt.slot, '--slot'), need(opt.file, '--file'), opt.manual ? 'manual' : 'host'));
      case 'meeting dispatch': {
        const m = M.getMeeting(need(a1, 'meeting'));
        return await (m.round === 1 ? M.dispatchRound1(a1, opt.slots ? String(opt.slots).split(',') : null) : M.dispatchRound2(a1));
      }
      case 'meeting reveal': return idem(() => M.reveal(need(a1, 'meeting')));
      case 'meeting post': return idem(() => M.postRound2(need(a1, 'meeting'), need(opt.slot, '--slot'), need(opt.file, '--file'), opt.manual ? 'manual' : 'host'));
      case 'meeting absent': return idem(() => M.markAbsent(need(a1, 'meeting'), need(opt.slot, '--slot'), opt.reason));
      case 'meeting absence': requireDirector(opt, '處理缺席'); return idem(() => M.resolveAbsence(need(a1, 'meeting'), need(opt.slot, '--slot'), need(opt.resolution, '--resolution')));
      case 'meeting close': return idem(() => M.closeMeeting(need(a1, 'meeting')));
      case 'meeting show': { const m = M.getMeeting(need(a1, 'meeting')); M.renderMeeting(a1); return { ...m, mirror: `${P.hubDir(m.project_id)}\\MEETING_${m.id}.md` }; }
      case 'blocker resolve': requireDirector(opt, '解除 blocker'); return idem(() => M.resolveBlocker(need(a1, 'blocker'), opt.note));
      case 'decision draft': return idem(() => M.draftDecision(need(a1, 'meeting'), need(opt.file, '--file'), opt.supersedes));
      case 'decision approve': requireDirector(opt, '核准決議'); return idem(() => M.approveDecision(need(a1, 'decision')));

      case 'task plan': return idem(() => T.planStandard(need(a1, 'project'), { decision: opt.decision, t4Maker: opt['t4-maker'], t4Apps: opt['t4-apps'] }));
      case 'task add': return idem(() => T.addTask({ projectId: need(a1, 'project'), taskId: need(a2, 'task'), title: opt.title, area: need(opt.area, '--area'), maker: need(opt.maker, '--maker'), checkers: need(opt.checkers, '--checkers'), deps: opt.deps, apps: opt.apps, decision: opt.decision, note: opt.note }));
      case 'task deps': return idem(() => T.addDeps(need(a1, 'project'), need(a2, 'task'), need(opt.add, '--add')));
      case 'task list': P.renderTasks(need(a1, 'project')); return q.all('SELECT task_id, title, maker, checkers, deps, status, validity, health, attempt, approved_attempt FROM tasks WHERE project_id = ? ORDER BY task_id', a1);
      case 'task claim': return idem(() => T.claim(need(a1, 'project'), need(a2, 'task'), { actor: opt.as, inputsFrom: opt['inputs-from'], revise: Boolean(opt.revise) }));
      case 'task dispatch': return await T.dispatchMaker(need(a1, 'project'), need(a2, 'task'), { briefFile: opt['brief-file'], timeoutS: Number(opt.timeout) || 420 });
      case 'task submit': return idem(() => T.submit(need(a1, 'project'), need(a2, 'task'), { actor: opt.as, attempt: opt.attempt, used: opt.used === undefined ? undefined : (opt.used === true ? [] : opt.used) }));
      case 'task review': return await T.dispatchChecker(need(a1, 'project'), need(a2, 'task'), need(opt.checker, '--checker'), { briefFile: opt['brief-file'], timeoutS: Number(opt.timeout) || 420 });
      case 'task verify': {
        if (opt.as === 'director') requireDirector(opt, '使用者驗收');
        if (Boolean(opt.pass) === Boolean(opt.fail)) fail('MISSING', '請指定 --pass 或 --fail 其中一個。');
        return idem(() => T.verify(need(a1, 'project'), need(a2, 'task'), { actor: need(opt.as, '--as'), pass: Boolean(opt.pass), evidence: need(opt.evidence, '--evidence'), note: opt.note }));
      }
      case 'task heartbeat': return T.heartbeat(need(a1, 'project'), need(a2, 'task'));
      case 'task tick': return T.tick(need(a1, 'project'));
      case 'task status': return idem(() => T.setStatus(need(a1, 'project'), need(a2, 'task'), need(opt.set, '--set'), opt.note));
      case 'lock list': return q.all('SELECT * FROM locks');
      case 'lock release': requireDirector(opt, '強制釋放獨占鎖'); return idem(() => T.forceReleaseLock(need(a1, 'app'), opt.note));

      case 'release candidate': return idem(() => R.candidate(need(a1, 'project'), need(a2, 'release_id'), { tasks: opt.tasks }));
      case 'release approve': requireDirector(opt, '核准交付包'); return idem(() => R.approve(need(a1, 'release_id'), need(opt['manifest-sha'], '--manifest-sha')));
      case 'release publish': return idem(() => R.publish(need(a1, 'release_id')));
      case 'release list': return R.listReleases(need(a1, 'project'));

      case 'advice ask': return await A.ask(need(a1, 'project'), fs.readFileSync(need(opt.file, '--file'), 'utf8').replace(/^\uFEFF/, ''), { slots: opt.slots, timeoutS: Number(opt.timeout) || 300 });
      case 'advice post': return A.postClaude(need(a1, 'project'), need(a2, 'advice_id'), need(opt.file, '--file'));
      case 'advice list': return A.list(need(a1, 'project'));

      case 'log-manual': return S.logManual(need(action, 'project'), need(a1, '做了什麼'), opt.minutes);
      case 'report': return S.report(need(action, 'project'));
      default: fail('UNKNOWN', `不認得的指令：${group} ${action ?? ''}。執行 node tri.mjs help 看用法。`);
    }
  } finally {
    release();
  }
  return null;
}

main().then((r) => {
  if (r !== null && r !== undefined) process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
}).catch((e) => {
  const out = e instanceof TriError ? { error: e.code, message: e.message } : { error: 'INTERNAL', message: e.stack || String(e) };
  process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  process.exitCode = 1;
});
