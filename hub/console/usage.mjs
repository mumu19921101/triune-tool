// 三席的額度剩餘（唯讀）。
// Codex：官方 app-server 的 account/rateLimits/read（唯讀、不耗額度，換帳號會立刻反映）；讀不到時退回本機工作紀錄裡最後一筆 rate_limits。
// Antigravity：官方指令 `agy usage`（唯讀），五分鐘快取。
// Claude：只有 Claude 在對話裡讀得到，由 Claude 寫進 hub/usage_claude.json；畫面標「更新於幾分前」。
import { execFile, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HUB } from '../lib/util.mjs';
import { resolveAgyExe, resolveCodexExe } from '../lib/dispatch.mjs';

const CODEX_SESSIONS = process.env.TRI_CODEX_SESSIONS || path.join(os.homedir(), '.codex', 'sessions');
const CLAUDE_FILE = path.join(HUB, 'usage_claude.json');
const WIN = (m) => (m <= 300 ? '5 小時' : m >= 10000 ? '每週' : `${Math.round(m / 60)} 小時`);

function newestRollout() {
  // 依年／月／日資料夾由新到舊找，找到有 rate_limits 的檔就停。
  const desc = (d) => { try { return fs.readdirSync(d).sort().reverse(); } catch { return []; } };
  const files = [];
  for (const y of desc(CODEX_SESSIONS)) for (const m of desc(path.join(CODEX_SESSIONS, y))) for (const d of desc(path.join(CODEX_SESSIONS, y, m))) {
    const dir = path.join(CODEX_SESSIONS, y, m, d);
    for (const f of desc(dir)) if (f.endsWith('.jsonl')) { const p = path.join(dir, f); try { files.push({ p, t: fs.statSync(p).mtimeMs }); } catch {} }
    if (files.length >= 15) return files.sort((a, b) => b.t - a.t);
  }
  return files.sort((a, b) => b.t - a.t);
}

function tailText(p, bytes = 400000) {
  const st = fs.statSync(p); const n = Math.min(bytes, st.size);
  const fd = fs.openSync(p, 'r'); const buf = Buffer.alloc(n);
  fs.readSync(fd, buf, 0, n, st.size - n); fs.closeSync(fd);
  return buf.toString('utf8');
}

function codex() {
  for (const { p, t } of newestRollout()) {
    let text; try { text = tailText(p); } catch { continue; }
    const lines = text.split('\n').filter((l) => l.includes('"rate_limits"'));
    for (let i = lines.length - 1; i >= 0; i--) {
      let rl = null;
      try { rl = JSON.parse(lines[i])?.payload?.rate_limits; } catch {}
      if (!rl) { const m = lines[i].match(/"rate_limits":(\{.*?"credits":\{[^}]*\}\})/); try { rl = m && JSON.parse(m[1]); } catch {} }
      if (!rl?.primary) continue;
      // 紀錄可能是舊的：重置時間已過就當作滿額。
      const w = (x) => x && (x.resets_at && x.resets_at * 1000 < Date.now()
        ? { label: WIN(x.window_minutes), remaining: 100, resets_at: null, reset_passed: true }
        : { label: WIN(x.window_minutes), remaining: Math.max(0, Math.round(100 - x.used_percent)), resets_at: x.resets_at ? new Date(x.resets_at * 1000).toISOString() : null });
      return { slot: 'codex', ok: true, updated_at: new Date(t).toISOString(), windows: [w(rl.primary), w(rl.secondary)].filter(Boolean),
        note: '取自 Codex 最近一次工作紀錄；Codex 跑過新工作才會更新。' };
    }
  }
  return { slot: 'codex', ok: false, windows: [], note: '找不到 Codex 的額度紀錄（還沒跑過工作）。' };
}

let agyCache = null; let agyAt = 0; let agyBusy = false;
function agyPath() { try { return resolveAgyExe(); } catch { return null; } }
function refreshAgy() {
  if (agyBusy || process.env.TRI_FAKE_AGENT) return;
  const exe = agyPath(); if (!exe) { agyCache = { slot: 'antigravity', ok: false, windows: [], note: '找不到 Antigravity 命令列（agy）。' }; return; }
  agyBusy = true;
  execFile(exe, ['usage'], { timeout: 30000, windowsHide: true, env: { ...process.env, NO_COLOR: '1' } }, (err, out) => {
    agyBusy = false; agyAt = Date.now();
    const windows = [];
    for (const l of String(out || '').split(/\r?\n/)) {
      const c = l.split('\t'); if (c.length < 3) continue;
      const pct = Number(String(c[2]).replace('%', '')); if (Number.isNaN(pct)) continue;
      const group = /gemini/i.test(c[0]) ? 'Gemini' : 'Claude／GPT';
      windows.push({ label: `${group}・${/week/i.test(c[1]) ? '每週' : '5 小時'}`, remaining: pct, resets_at: c[3] || null });
    }
    agyCache = windows.length ? { slot: 'antigravity', ok: true, updated_at: new Date().toISOString(), windows, note: '取自 agy usage（官方指令），每 5 分鐘更新。' }
      : { slot: 'antigravity', ok: false, windows: [], note: `讀不到 agy usage${err ? `：${err.message}` : ''}` };
  });
}
function antigravity() {
  if (Date.now() - agyAt > 5 * 60000) refreshAgy();
  return agyCache || { slot: 'antigravity', ok: false, windows: [], note: '讀取中…' };
}

function claude() {
  try {
    const j = JSON.parse(fs.readFileSync(CLAUDE_FILE, 'utf8'));
    return { slot: 'claude', ok: true, updated_at: j.updated_at, windows: j.windows || [], plan: j.plan,
      note: '即時讀取 Claude 帳號額度（Claude 命令列版的 /usage，不耗 token）；每 5 分鐘自動更新，也可以按「更新」。' };
  } catch { return { slot: 'claude', ok: false, windows: [], note: '讀取中…' }; }
}

// ---------- Claude 即時額度：命令列版的 /usage（本機指令，不呼叫模型、不耗 token） ----------
const MON = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
function parseReset(txt) {
  const m = String(txt).match(/resets\s+(?:([A-Z][a-z]{2})\s+(\d{1,2}),?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)/i);
  if (!m) return null;
  const nowD = new Date(); let h = Number(m[3]) % 12 + (m[5].toLowerCase() === 'pm' ? 12 : 0);
  const d = new Date(nowD.getFullYear(), m[1] ? MON[m[1]] : nowD.getMonth(), m[2] ? Number(m[2]) : nowD.getDate(), h, Number(m[4] || 0));
  if (!m[1] && d < nowD) d.setDate(d.getDate() + 1);
  if (m[1] && d < nowD - 86400000) d.setFullYear(d.getFullYear() + 1);
  return d.toISOString();
}
export function parseClaudeUsage(text) {
  const windows = [];
  for (const line of String(text).split('\n')) {
    const m = line.match(/^Current (session|week)(?:\s*\(([^)]+)\))?:\s*(\d+)% used/);
    if (!m) continue;
    const label = m[1] === 'session' ? '5 小時' : m[2] && !/all models/i.test(m[2]) ? `每週・${m[2]}` : '每週';
    windows.push({ label, remaining: 100 - Number(m[3]), resets_at: parseReset(line) });
  }
  return windows;
}
let claudeAt = 0; let claudeBusy = null;
function claudeLive() {
  if (claudeBusy) return claudeBusy;
  claudeBusy = (async () => {
    if (process.env.TRI_FAKE_AGENT) return null;
    let exe; try { exe = (await import('../lib/dispatch.mjs')).resolveClaude(); } catch { return null; }
    const out = await new Promise((resolve) => {
      const c = spawn(exe, ['-p', '--output-format', 'json', '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}', '--no-session-persistence'],
        { cwd: os.tmpdir(), windowsHide: true });
      let b = ''; const t = setTimeout(() => c.kill(), 60000);
      c.stdout.on('data', (d) => { b += d; }); c.on('error', () => {}); c.on('close', () => { clearTimeout(t); resolve(b); });
      c.stdin.end('/usage');
    });
    let j = null; try { j = JSON.parse(out); } catch {}
    const windows = parseClaudeUsage(j?.result || '');
    if (windows.length) {
      fs.writeFileSync(CLAUDE_FILE, JSON.stringify({ updated_at: new Date().toISOString(), source: 'claude /usage', plan: /subscription/i.test(j.result) ? '訂閱' : undefined, windows }, null, 2));
    }
    return windows;
  })().finally(() => { claudeAt = Date.now(); claudeBusy = null; });
  return claudeBusy;
}

// ---------- Codex 即時額度 ----------
let codexExe = null;
function findCodex() {
  if (codexExe) return codexExe;
  try { codexExe = resolveCodexExe(); } catch {}
  return codexExe;
}
let codexCache = null; let codexAt = 0; let codexBusy = null;
function codexLive() {
  if (codexBusy) return codexBusy;
  codexBusy = new Promise((resolve) => {
    const exe = !process.env.TRI_FAKE_AGENT && findCodex();
    if (!exe) return resolve(null);
    const cx = spawn(exe, ['app-server'], { windowsHide: true });
    let buf = ''; let done = false;
    const finish = (v) => { if (done) return; done = true; try { cx.kill(); } catch {} resolve(v); };
    const send = (o) => { try { cx.stdin.write(JSON.stringify(o) + '\n'); } catch {} };
    cx.on('error', () => finish(null));
    cx.stdout.on('data', (d) => {
      buf += d; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const l = buf.slice(0, i); buf = buf.slice(i + 1);
        let m; try { m = JSON.parse(l); } catch { continue; }
        if (m.id === 1) { send({ method: 'initialized' }); send({ id: 2, method: 'account/rateLimits/read', params: null }); }
        else if (m.id === 2) finish(m.result || null);
      }
    });
    send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'tristudio_console', title: 'Triune Tool', version: '0.1' } } });
    setTimeout(() => finish(null), 20000);
  }).then((r) => {
    codexBusy = null; codexAt = Date.now();
    const rl = r?.rateLimits;
    if (rl?.primary) {
      const w = (x) => x && { label: WIN(x.windowDurationMins), remaining: Math.max(0, Math.round(100 - x.usedPercent)), resets_at: x.resetsAt ? new Date(x.resetsAt * 1000).toISOString() : null };
      codexCache = { slot: 'codex', ok: true, updated_at: new Date().toISOString(), windows: [w(rl.primary), w(rl.secondary)].filter(Boolean),
        plan: rl.planType || null, note: '即時讀取 Codex 帳號額度（官方 app-server，唯讀、不耗額度），每 5 分鐘或按「更新」時重讀。' };
    } else {
      try { codexCache = codex(); codexCache.note = '讀不到即時額度，先用最近一次工作紀錄的數字（可能是舊的）。'; } catch { codexCache = { slot: 'codex', ok: false, windows: [], note: '讀不到 Codex 額度。' }; }
    }
    return codexCache;
  });
  return codexBusy;
}

// 手動更新（控制台的「更新額度」按鈕）：等讀完再回傳。
export async function refresh(slot) {
  if (slot === 'codex' || !slot) await codexLive();
  if (slot === 'claude' || !slot) await claudeLive();
  if (slot === 'antigravity' || !slot) {
    agyAt = 0; refreshAgy();
    for (let i = 0; i < 60 && agyBusy; i++) await new Promise((r) => setTimeout(r, 500));
  }
  return usage();
}

export function usage() {
  if (Date.now() - codexAt > 5 * 60000 && !codexBusy) codexLive();
  if (Date.now() - claudeAt > 5 * 60000 && !claudeBusy) claudeLive();
  if (!codexCache) { try { codexCache = codex(); } catch { codexCache = { slot: 'codex', ok: false, windows: [], note: '讀取中…' }; } }
  return { codex: codexCache, antigravity: antigravity(), claude: claude() };
}

// 用來在確認卡提醒：回傳最吃緊的窗口剩餘 %。
export function lowest(u) {
  const ws = (u?.windows || []).filter((w) => w.remaining != null);
  if (!ws.length) return null;
  return ws.reduce((a, b) => (b.remaining < a.remaining ? b : a));
}
