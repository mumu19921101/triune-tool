// 席位登記、席位實測、環境體檢（付費工具是否停用）、試驗 6 報表。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { logEvent, q } from './db.mjs';
import { RED_LINES, dispatchOne, markVerified, readReply } from './dispatch.mjs';
import { HUB, assertSlot, ensureDir, fail, now } from './util.mjs';

export function registerSeat(slot, { platform, entry, mode, tools, notes }) {
  assertSlot(slot);
  if (mode && !['auto', 'manual', 'host'].includes(mode)) fail('BAD_MODE', 'mode 只能是 auto／manual／host。');
  const prev = q.get('SELECT * FROM seats WHERE slot = ?', slot);
  q.run(`INSERT OR REPLACE INTO seats (slot, platform, entry, mode, allowed_tools, test_result, tested_at, notes)
    VALUES (?,?,?,?,?,?,?,?)`, slot, platform ?? prev?.platform, entry ?? prev?.entry, mode ?? prev?.mode,
  tools ?? prev?.allowed_tools, slot === 'claude' ? 'ok' : prev?.test_result, prev?.tested_at, notes ?? prev?.notes);
  return q.get('SELECT * FROM seats WHERE slot = ?', slot);
}

export async function testSeat(slot) {
  assertSlot(slot);
  if (slot === 'claude' && !q.get("SELECT 1 FROM seats WHERE slot = 'claude' AND mode = 'auto'"))
    return { slot, result: 'ok', note: 'Claude 目前是收件匣模式：使用者在對話中叫 Claude 看收件匣。' };
  const dir = ensureDir(path.join(HUB, 'runs', '_seat_test', `${slot}-${Date.now()}`));
  const briefing = `# 席位測試
${RED_LINES}

## 要做的事
不要呼叫任何 MCP 工具。在目前資料夾寫出 reply.json：
{ "seat": "${slot}", "received": true, "can_write_without_approval": true, "note": "一句話說明你是誰、用什麼入口收件" }
`;
  const r = await dispatchOne({ projectId: null, refKind: 'seat_test', refId: slot, slot, workDir: dir, briefing, timeoutS: 300 });
  let result = 'fail'; let note = r.error;
  if (r.status === 'replied') {
    const rep = readReply(r.replyPath);
    if (!rep.error && rep.value?.seat === slot && rep.value?.received === true) {
      result = 'ok'; note = rep.value.note; markVerified(r.id, true);
    } else { note = rep.error || 'reply.json 內容不符'; markVerified(r.id, false, note); }
  }
  q.run('UPDATE seats SET test_result = ?, tested_at = ? WHERE slot = ?', result, now(), slot);
  if (!q.get('SELECT 1 FROM seats WHERE slot = ?', slot)) registerSeat(slot, { mode: 'auto' });
  q.run('UPDATE seats SET test_result = ?, tested_at = ? WHERE slot = ?', result, now(), slot);
  logEvent(null, 'seat_test', slot, { result, note, duration: r.duration_s, tokens: r.tokens });
  return { slot, result, receipt: r.status, duration_s: r.duration_s, tokens: r.tokens, note };
}

// 體檢：確認會花錢的工具都在設定層停用。只讀，不改任何設定。
export function doctor() {
  const checks = [];
  const add = (name, ok, detail) => checks.push({ name, ok, detail });
  add('Node 內建 SQLite', true, process.version);
  const gem = path.join(os.homedir(), '.gemini', 'config', 'plugins');
  try {
    const sk = JSON.parse(fs.readFileSync(path.join(gem, 'studio-kit', 'mcp_config.json'), 'utf8')).mcpServers || {};
    add('Antigravity：artcraft-ai（付費）已停用', sk['artcraft-ai']?.disabled === true, sk['artcraft-ai'] ? `disabled=${sk['artcraft-ai'].disabled}` : '未設定');
    add('Antigravity：premiere-pro 已停用（Premiere 由 Claude 操作）', sk['premiere-pro']?.disabled === true, `disabled=${sk['premiere-pro']?.disabled}`);
  } catch (e) { add('Antigravity studio-kit 設定', false, e.message); }
  const agy = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages', 'Google.AntigravityCLI_Microsoft.Winget.Source_8wekyb3d8bbwe', 'agy.exe');
  if (fs.existsSync(agy)) {
    try {
      const list = JSON.parse(execFileSync(agy, ['plugin', 'list', '--json'], { encoding: 'utf8', timeout: 30000 }));
      const items = Array.isArray(list) ? list : list.plugins || [];
      for (const n of ['capcut', 'invideo', 'openseo', 'dak', 'data-agent-kit-plugin', 'cloudflare']) {
        const p = items.find((x) => x.name === n);
        add(`Antigravity 外掛 ${n} 已停用`, !p || p.enabled === false, p ? `enabled=${p.enabled}` : '未安裝');
      }
    } catch (e) { add('agy plugin list', false, e.message); }
  } else add('Antigravity CLI（agy）', false, '找不到 agy.exe');
  try {
    const cj = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8'));
    const has = Boolean(cj.mcpServers?.artcraft);
    add('Claude：付費 artcraft MCP', !has, has ? '仍連接中：Triune Tool 工作期間不呼叫；要完全排除需使用者同意後停用' : '未連接');
  } catch { add('Claude 設定', true, '讀不到 ~/.claude.json，略過'); }
  for (const s of q.all('SELECT slot, mode, test_result, tested_at FROM seats')) {
    add(`席位 ${s.slot}`, s.test_result === 'ok', `${s.mode || '?'}，測試：${s.test_result || '未測'} ${s.tested_at || ''}`);
  }
  return { ok: checks.every((c) => c.ok), checks };
}

export function logManual(projectId, what, minutes) {
  logEvent(projectId, 'manual', 'director', { what, minutes: Number(minutes) || null });
  return { logged: what };
}

// 試驗 6：總耗時、人工介入、錯版、退修、用量。
export function report(projectId) {
  const d = q.all(`SELECT slot, COUNT(*) n, SUM(status = 'verified') ok, SUM(status IN ('failed','rejected')) bad,
    ROUND(SUM(duration_s)) secs, SUM(tokens) tokens FROM dispatches WHERE project_id = ? GROUP BY slot`, projectId);
  const ev = (k) => q.all('SELECT detail FROM events WHERE project_id = ? AND kind = ?', projectId, k).map((r) => JSON.parse(r.detail));
  const manual = ev('manual');
  const span = q.get('SELECT MIN(created_at) a, MAX(created_at) b FROM events WHERE project_id = ?', projectId);
  return {
    project: projectId,
    elapsed_min: span.a ? Math.round((Date.parse(span.b) - Date.parse(span.a)) / 60000) : 0,
    dispatches: d,
    manual_interventions: manual.length,
    manual_minutes: manual.reduce((s, m) => s + (m.minutes || 0), 0),
    changes_requested: ev('verify_fail').length,
    stale_events: ev('verify_pass').reduce((s, e) => s + (e.stale?.length || 0), 0),
    late_submits_rejected: ev('late_submit_rejected').length,
    // 交付前被攔下作廢的候選包（攔到的錯版）；真正錯版出貨要由使用者事後回報。
    releases_voided_before_delivery: q.get(`SELECT COUNT(*) c FROM releases WHERE project_id = ? AND status = 'VOID'`, projectId).c,
  };
}
