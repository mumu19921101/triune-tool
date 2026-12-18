import os from 'node:os';
// 派工：寫派工單、喚醒 Codex／Antigravity／Claude（官方 CLI）、記錄四態回執與用量。
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { q, logEvent } from './db.mjs';
import { ensureDir, fail, newId, now, writeFileAtomic } from './util.mjs';

import { RUNNING_DIR, pauseState } from './control.mjs';
import { macClaude, macCodex, macAgy } from './bins.mjs';
const WIN = process.platform === 'win32';

export function assertNotPaused() {
  const p = pauseState();
  if (p.paused) fail('PAUSED', `使用者已按下暫停${p.note ? `（${p.note}）` : ''}，不派新工。請到控制台按「開始」。`);
}

// Claude 席：登記為 auto（命令列版已登入、測試通過）時才能被叫醒；否則照舊放收件匣。
export const AGENT_SLOTS = ['codex', 'antigravity'];
export function claudeWakeable() {
  try { return Boolean(q.get("SELECT 1 FROM seats WHERE slot = 'claude' AND mode = 'auto'")); } catch { return false; }
}
if (claudeWakeable()) AGENT_SLOTS.push('claude');
const PROMPT = '請讀取目前資料夾的 briefing.md，並且只執行裡面寫的事。完成後依 briefing.md 的格式寫出 reply.json。';

export { taskTag } from './tag.mjs';
import { taskTag } from './tag.mjs';

export const RED_LINES = `## 紅線（違反任何一條，這次產出作廢）
- 零額外花費：不得呼叫付費或計費方式不明的工具（例如 artcraft-ai、CapCut／InVideo 生成、用 GEMINI_API_KEY 生成）。
- 不得上傳任何檔案到外部雲端，不得寄信、發佈或分享連結。
- 不得刪除或覆寫任何既有檔案；只能在「目前資料夾」新增檔案。_inputs／_subject 資料夾是唯讀參考。
- 不得修改任何設定檔（外掛、MCP、規則、技能）。
- Premiere／After Effects 只由 Claude 操作，你不要操作。
- 你沒有核准權：不得宣稱已核准、已驗收，或代表其他席位同意。
- 所有文字用繁體中文（台灣用語）。`;

function resolveAgy() {
  const seat = q.get("SELECT entry FROM seats WHERE slot = 'antigravity'");
  if (seat?.entry && fs.existsSync(seat.entry)) return seat.entry;
  if (!WIN) return macAgy() || fail('NO_AGY', '找不到 Antigravity 命令列（agy）。請照安裝說明安裝並登入。');
  const p = path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Packages',
    'Google.AntigravityCLI_Microsoft.Winget.Source_8wekyb3d8bbwe', 'agy.exe');
  if (!fs.existsSync(p)) fail('NO_AGY', '找不到 Antigravity CLI（agy.exe）。請先用 seat register 登記路徑。');
  return p;
}

// Claude Code 命令列版隨桌面 App 安裝，路徑含版本號：取最新版。
export function resolveClaude() {
  const seat = q.get("SELECT entry FROM seats WHERE slot = 'claude'");
  if (seat?.entry && fs.existsSync(seat.entry)) return seat.entry;
  if (!WIN) return macClaude() || fail('NO_CLAUDE', '找不到 Claude Code。請安裝 Claude Code 命令列版並登入。');
  const base = path.join(process.env.LOCALAPPDATA || '', 'Claude-Data');
  const found = [];
  const ver = (v) => v.split('.').map((n) => n.padStart(6, '0')).join('.');
  try {
    for (const d of fs.readdirSync(base)) {
      const cc = path.join(base, d, 'claude-code');
      if (!fs.existsSync(cc)) continue;
      for (const v of fs.readdirSync(cc)) for (const h of fs.readdirSync(path.join(cc, v))) {
        const exe = path.join(cc, v, h, 'claude.exe');
        if (fs.existsSync(exe)) found.push({ v: ver(v), exe });
      }
    }
  } catch {}
  found.sort((a, b) => a.v.localeCompare(b.v));
  if (found.length) return found.at(-1).exe;
  // 沒有 Claude 桌面 App 內建的版本時，找一般安裝的 Claude Code（官方安裝程式或 npm）。
  for (const p of [path.join(os.homedir(), '.local', 'bin', 'claude.exe'), path.join(process.env.APPDATA || '', 'npm', 'claude.cmd')]) if (fs.existsSync(p)) return p;
  try { const w = execFileSync('where.exe', ['claude'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/).find((l) => /\.(exe|cmd)$/i.test(l.trim())); if (w) return w.trim(); } catch {}
  fail('NO_CLAUDE', '找不到 Claude 命令列版（claude.exe）。');
}

// ---------- Claude 無人值守的工具範圍 ----------
// 放行（本機、免費）：讀寫檔案、Premiere／After Effects（premiere-pro）、Craft 本機 App（craft）、ffmpeg／ffprobe。
// 不載入：ArtCraft（生圖／生影片扣點數）、claude.ai 雲端連接器（Gmail、Canva、META 廣告、Drive…）。
// 個別封鎖：上網、上傳到 Creative Cloud 資料庫、ElevenLabs 付費轉錄。
export const CLAUDE_ALLOW = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'mcp__premiere-pro', 'mcp__craft', 'Bash(ffmpeg:*)', 'Bash(ffprobe:*)'];
export const CLAUDE_DENY = ['WebFetch', 'WebSearch', 'NotebookEdit', 'mcp__premiere-pro__publish_mogrt_to_library', 'mcp__premiere-pro__transcribe_audio',
  'Bash(curl:*)', 'Bash(wget:*)', 'Bash(rm:*)', 'Bash(del:*)', 'Bash(Remove-Item:*)'];
const FREE_MCP = ['premiere-pro', 'craft'];
// 花錢那一步：送出生成、轉錄、呼叫隱藏工具（裡面有結帳、改方案、建立金鑰）。查詢、估價、看點數、下載成品照常可用。
// 不論權限「一般」或「全開」都擋（使用者規格：擋花錢的過程，不擋工具）。
export const SPEND_TOOLS = ['artcraft_generate_image', 'artcraft_generate_video', 'artcraft_generate_audio', 'artcraft_generate_3d_object', 'artcraft_call_deferred_tool',
  'transcribe_audio', 'publish_mogrt_to_library', 'generate-image', 'create-video'];
// 控制台（Triune Tool 聊天室）用：抄出你 Claude 設定裡全部的外掛，花錢那一步另外用 SPEND_TOOLS 擋。
export function claudeMcpConfigAll() {
  let all = {};
  try { all = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8')).mcpServers || {}; } catch {}
  const file = path.join(path.dirname(RUNNING_DIR), 'claude_mcp_free.json');
  writeFileAtomic(file, JSON.stringify({ mcpServers: all }, null, 2));
  return { file, servers: Object.keys(all) };
}
// Codex 的外掛名稱（只讀設定檔裡的 [mcp_servers.名稱] 標題，不讀內容）。
export function codexMcpNames() {
  try { return [...fs.readFileSync(path.join(os.homedir(), '.codex', 'config.toml'), 'utf8').matchAll(/^\[mcp_servers\.("?)([^\]".]+)\1\]\s*$/gm)].map((m) => m[2]); } catch { return []; }
}
export function claudeMcpConfig() {
  // 每次從你的 Claude 設定（~/.claude.json）抄出免費的兩個外掛，寫成 Triune Tool 專用清單；ArtCraft 永遠不抄。
  let all = {};
  try { all = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.claude.json'), 'utf8')).mcpServers || {}; } catch {}
  const pick = Object.fromEntries(FREE_MCP.filter((k) => all[k]).map((k) => [k, all[k]]));
  const file = path.join(path.dirname(RUNNING_DIR), 'claude_mcp_free.json');
  writeFileAtomic(file, JSON.stringify({ mcpServers: pick }, null, 2));
  return file;
}

function resolveCodex() {
  const seat = q.get("SELECT entry FROM seats WHERE slot = 'codex'");
  if (seat?.entry && fs.existsSync(seat.entry)) return seat.entry;
  if (!WIN) return macCodex() || fail('NO_CODEX', '找不到 Codex。請安裝 Codex 桌面版並登入。');
  // Codex 桌面版路徑含版本號，每次從 Appx 套件位置解析。
  const loc = execFileSync('powershell.exe', ['-NoProfile', '-Command',
    '(Get-AppxPackage -Name OpenAI.Codex | Select-Object -First 1).InstallLocation'], { encoding: 'utf8' }).trim();
  const p = path.join(loc, 'app', 'resources', 'codex.exe');
  if (!loc || !fs.existsSync(p)) fail('NO_CODEX', '找不到 codex.exe。請先用 seat register 登記路徑。');
  return p;
}

function run(cmd, args, { cwd, input, timeoutS, onSpawn }) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(cmd, args, { cwd, windowsHide: true });
    if (onSpawn) onSpawn(child.pid);
    // 邊跑邊寫記錄檔，控制台才能即時看到進度。
    const outLog = fs.createWriteStream(path.join(cwd, 'agent_stdout.log'));
    const errLog = fs.createWriteStream(path.join(cwd, 'agent_stderr.log'));
    let stdout = ''; let stderr = ''; let timedOut = false;
    child.stdout.on('data', (d) => { stdout += d; outLog.write(d); });
    child.stderr.on('data', (d) => { stderr += d; errLog.write(d); });
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutS * 1000);
    child.on('error', (e) => { stderr += String(e); });
    child.on('close', (code) => {
      clearTimeout(timer); outLog.end(); errLog.end();
      resolve({ code, stdout, stderr, timedOut, duration: (Date.now() - t0) / 1000 });
    });
    if (input !== undefined) child.stdin.end(input); else child.stdin.end();
  });
}

async function invoke(slot, workDir, timeoutS, onSpawn, prompt = PROMPT) {
  if (process.env.TRI_FAKE_AGENT) {
    // 測試用：以假代理腳本取代真的模型呼叫。
    const r = await run(process.execPath, [process.env.TRI_FAKE_AGENT, slot, workDir], { cwd: workDir, timeoutS, onSpawn });
    return { ...r, session_id: `fake-${slot}`, tokens: 0, acked: r.code === 0 };
  }
  if (slot === 'antigravity') {
    const r = await run(resolveAgy(), ['-p', prompt, '--mode', 'accept-edits',
      '--print-timeout', `${timeoutS}s`, '--output-format', 'json'], { cwd: workDir, timeoutS: timeoutS + 30, onSpawn });
    let j = null;
    try { j = JSON.parse(r.stdout.trim().split('\n').filter((l) => l.startsWith('{')).pop() || r.stdout); } catch {}
    return {
      ...r,
      session_id: j?.conversation_id || null,
      tokens: j?.usage?.total_tokens ?? null,
      acked: Boolean(j?.conversation_id),
      agentStatus: j?.status,
    };
  }
  if (slot === 'codex') {
    // 只信任這次的 attempt 資料夾；-s workspace-write 限制寫入範圍。
    const r = await run(resolveCodex(), ['exec', '--skip-git-repo-check', '-C', workDir, '-s', 'workspace-write', '-'],
      { cwd: workDir, input: prompt, timeoutS, onSpawn });
    const all = `${r.stdout}\n${r.stderr}`;
    const sid = all.match(/session id:\s*([0-9a-f-]{8,})/i)?.[1] || null;
    const tok = all.match(/tokens used\s*[:\n]\s*([\d,]+)/i)?.[1];
    return { ...r, session_id: sid, tokens: tok ? Number(tok.replace(/,/g, '')) : null, acked: Boolean(sid) || r.code === 0 };
  }
  if (slot === 'claude') {
    // 無人值守：只鎖會花錢或會往外送的功能，其餘本機免費工具放行（使用者 2026-12-16 指示）。
    const r = await run(resolveClaude(), ['-p', '--output-format', 'json', '--permission-mode', 'acceptEdits',
      '--strict-mcp-config', '--mcp-config', claudeMcpConfig(),
      '--allowedTools', ...CLAUDE_ALLOW, '--disallowedTools', ...CLAUDE_DENY],
      { cwd: workDir, input: prompt, timeoutS, onSpawn });
    let j = null;
    try { j = JSON.parse(r.stdout.trim().split('\n').filter((l) => l.startsWith('{')).pop() || r.stdout); } catch {}
    const u = j?.usage || {};
    const tokens = j ? (u.input_tokens || 0) + (u.output_tokens || 0) + (u.cache_creation_input_tokens || 0) : null;
    return { ...r, session_id: j?.session_id || null, tokens, acked: Boolean(j?.session_id) && !j?.is_error, agentStatus: j?.subtype };
  }
  fail('BAD_SLOT', `${slot} 不能被派工。`);
}

// 派工一次：寫 briefing.md → 喚醒 → 記錄四態回執（verified 由呼叫端驗格式後補記）。
export async function dispatchOne({ projectId, refKind, refId, slot, workDir, briefing, timeoutS = 420 }) {
  if (!AGENT_SLOTS.includes(slot)) fail('BAD_SLOT', `${slot} 不能被派工。`);
  const replyPath = path.join(workDir, 'reply.json');
  assertNotPaused();
  if (fs.existsSync(replyPath)) fail('ALREADY_REPLIED', `${workDir} 已有 reply.json，不重複派工。請先處理既有回覆。`);
  // Antigravity 無人值守時，執行指令與 MCP 工具都會被自動拒絕；先講清楚，避免它試了被拒就放棄。
  const note = slot === 'claude'
    ? '\n\n## 這次派工能用的工具（重要）\n- 可以：讀寫目前資料夾的檔案；用 Premiere／After Effects（premiere-pro 工具，動手前先跑 verify_premiere_connection，沒連上就在回覆說明，不要硬做）；用 Craft 本機 App；執行 ffmpeg、ffprobe。\n- 不可以：任何會花錢的生成（ArtCraft 沒有載入）、上網、上傳、刪除檔案；Premiere 的轉錄（付費服務）與上傳到 Creative Cloud 資料庫已封鎖。\n- ffmpeg 輸出一律寫到目前資料夾，不覆寫既有檔案。\n- 無論結果如何，最後一定要寫出 reply.json；做不到的事請寫在回覆裡。\n'
    : slot === 'antigravity'
    ? '\n\n## 這次派工的執行限制（重要）\n- 你不能執行任何終端機指令，也不能呼叫 MCP 工具，只能讀取與寫入目前資料夾裡的檔案。\n- 需要計算（例如字數、時碼）時，請自己逐字、逐項人工計算，並在證據檔裡寫出算式。\n- 無論結果如何，最後一定要寫出 reply.json；做不到的事請寫在回覆裡（驗收就判 fail 並說明原因）。\n'
    : '\n\n## 回覆規則\n無論結果如何，最後一定要寫出 reply.json；做不到的事請寫在回覆裡。\n';
  const id = newId('X');
  const tag = taskTag({ projectId, refKind, refId, id });
  writeFileAtomic(path.join(workDir, 'briefing.md'), `${tag}\n\n${briefing}${note}`);
  q.run(`INSERT INTO dispatches (id, project_id, ref_kind, ref_id, slot, work_dir, status, dispatched_at)
    VALUES (?,?,?,?,?,?, 'dispatched', ?)`, id, projectId, refKind, refId, slot, workDir, now());
  ensureDir(RUNNING_DIR);
  const reg = path.join(RUNNING_DIR, `${id}.json`);
  const stopFlag = path.join(RUNNING_DIR, `${id}.stop`);
  let r;
  try {
    r = await invoke(slot, workDir, timeoutS, (pid) => fs.writeFileSync(reg, JSON.stringify({
      id, pid, slot, project: projectId, refKind, refId, workDir, started_at: now(), timeout_s: timeoutS, tag })), `${tag} ${PROMPT}`);
  } finally {
    try { fs.unlinkSync(reg); } catch {}
  }
  const stopped = fs.existsSync(stopFlag);
  try { fs.unlinkSync(stopFlag); } catch {}
  const replied = fs.existsSync(replyPath);
  let status = replied ? 'replied' : (r.acked ? 'acked' : 'dispatched');
  let error = null;
  if (stopped) error = '使用者中止';
  else if (r.timedOut) error = '逾時';
  else if (r.code !== 0) error = `結束代碼 ${r.code}`;
  else if (!replied) error = '程式已結束，但沒有寫出 reply.json';
  if (error && !replied) status = r.acked ? 'acked' : 'failed';
  q.run(`UPDATE dispatches SET status = ?, acked_at = ?, replied_at = ?, duration_s = ?, tokens = ?,
    session_id = ?, error = ? WHERE id = ?`,
  status, r.acked ? now() : null, replied ? now() : null, r.duration, r.tokens, r.session_id, error, id);
  logEvent(projectId, 'dispatch', slot, { id, refKind, refId, status, error, duration: r.duration, tokens: r.tokens });
  return { id, slot, status, error, duration_s: Math.round(r.duration), tokens: r.tokens, replyPath, tag, session_id: r.session_id };
}

export function markVerified(dispatchId, ok, reason) {
  q.run('UPDATE dispatches SET status = ?, verified_at = ?, error = COALESCE(?, error) WHERE id = ?',
    ok ? 'verified' : 'rejected', now(), ok ? null : reason, dispatchId);
}

export function readReply(replyPath) {
  let raw;
  try { raw = fs.readFileSync(replyPath, 'utf8').replace(/^﻿/, ''); } catch { return { error: '讀不到 reply.json' }; }
  try { return { value: JSON.parse(raw) }; } catch (e) { return { error: `reply.json 不是合法 JSON：${e.message}` }; }
}

// 聊天室（room.mjs）也用同樣的方式找到 Codex 與 Antigravity。
export { resolveCodex as resolveCodexExe, resolveAgy as resolveAgyExe };
