#!/usr/bin/env node
// Triune Tool：聊天室（主控＋三位分視窗）。只在本機 127.0.0.1 開放，需要存取碼；遠端走 Tailscale 配對。
import { spawn, exec, execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { usage, refresh as refreshUsage } from './usage.mjs';
import * as CH from './channels.mjs';
import { timingSafeEqual } from 'node:crypto';
import { createRemote } from './remote.mjs';
import * as RO from './room.mjs';
import * as MD from './models.mjs';
import * as PF from './profile.mjs';
MD.catalog().catch(() => {}); // 開機先讀一次三位的模型清單
import { HUB, PROJECTS, within } from '../lib/util.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TRI = path.join(HERE, '..', 'tri.mjs');
const PORT = Number(process.env.TRI_CONSOLE_PORT) || 7420;
const TOKEN_FILE = path.join(HUB, `console_token_${PORT}`);
const AGENTS = ['codex', 'antigravity', 'claude'];

// 開瀏覽器：Windows 用 start，Mac 用 open。
const openBrowser = (url) => (process.platform === 'win32' ? exec(`start "" "${url}"`) : execFile(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], () => {}));

// ---------- 唯讀資料庫 ----------
let rdb = null;
function db() {
  if (!rdb) rdb = new DatabaseSync(path.join(HUB, 'tri.db'), { readOnly: true });
  return rdb;
}
const all = (sql, ...a) => { try { return db().prepare(sql).all(...a); } catch { rdb = null; return []; } };
const get = (sql, ...a) => { try { return db().prepare(sql).get(...a); } catch { rdb = null; return undefined; } };

// 建立專案時呼叫 tri.mjs（專案資料夾與資料庫由它負責）。
function tri(args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [TRI, ...args], { cwd: path.dirname(TRI), windowsHide: true });
    let out = ''; let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('close', () => {
      let v; try { v = JSON.parse(out); } catch { v = { error: 'BAD_OUTPUT', message: (out + err).slice(-2000) }; }
      resolve(v);
    });
  });
}

// ---------- 狀態快照 ----------
function tail(file, bytes = 6000) {
  try {
    const st = fs.statSync(file); const n = Math.min(bytes, st.size);
    const fd = fs.openSync(file, 'r'); const buf = Buffer.alloc(n);
    fs.readSync(fd, buf, 0, n, st.size - n); fs.closeSync(fd);
    return buf.toString('utf8');
  } catch { return ''; }
}

// ⚙ 額度・設定 用的輕量狀態（額度、今日用量、專案資料夾）。
function envState(project) {
  const pid = project && get('SELECT id FROM projects WHERE id = ?', project) ? project : null;
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const seatUse = Object.fromEntries(AGENTS.map((s) => [s, get(`SELECT COUNT(*) n, COALESCE(SUM(tokens),0) tokens, COALESCE(SUM(duration_s),0) secs
    FROM dispatches WHERE slot = ? AND dispatched_at >= ?`, s, today.toISOString())]));
  return { project: pid, folder: pid ? path.join(PROJECTS, pid) : '', usage: usage(), seatUse };
}
const V2_DIR = path.join(HERE, 'v2');
const V3_DIR = path.join(HERE, 'v3');
const STATIC_TYPES = { '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
const RM = createRemote(HUB);

// ---------- HTTP ----------
let TOKEN = randomBytes(18).toString('hex');

// 頁面一律不允許內嵌程式。
const CSP = (inline) => `default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; script-src 'self'${inline ? " 'unsafe-inline'" : ''}; connect-src 'self'; frame-ancestors 'none'`;
function send(res, code, body, type = 'application/json; charset=utf-8', inline = false) {
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': CSP(inline) });
  res.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let b = ''; req.on('data', (d) => { b += d; if (b.length > 2e6) { reject(new Error('內容太大')); req.destroy(); } });
    req.on('error', reject);
    req.on('end', () => { try { resolve(b ? JSON.parse(b) : {}); } catch (e) { reject(e); } });
  });
}

const TEXT_EXT = new Set(['.md', '.json', '.txt', '.csv', '.srt', '.vtt', '.log', '.html', '.css', '.svg', '.py', '.ps1', '.mjs', '.js']);
const IMG = { '.gif': 'image/gif', '.png': 'image/png', '.webp': 'image/webp', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.svg': 'image/svg+xml' };
const VIDEO = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime', '.m4v': 'video/mp4' };

const server = http.createServer(async (req, res) => {
  try {
    // 只接受本機主機名，或 Tailscale 轉進來的 xxx.ts.net（防 DNS 重新綁定）。
    const host = String(req.headers.host || '');
    const remote = RM.isRemote(req);
    if (!RM.isRemoteHost(host) && !RM.isLocalHost(host)) return send(res, 403, { error: '只限本機或你的 Tailscale 裝置' });
    const url = new URL(req.url, `http://${host}`);
    const dev = remote ? RM.device(req) : null;
    // 遠端：還沒配對的裝置只能看到配對頁。
    if (remote && !dev) {
      if (url.pathname === '/api/remote/pair' && req.method === 'POST') {
        if (req.headers['x-requested-with'] !== 'tri') return send(res, 403, { error: '請從配對頁操作。' });
        const b = await readBody(req);
        const r = RM.pair(b.code, b.name, req);
        if (r.error) return send(res, 400, { error: r.error });
        res.setHeader('Set-Cookie', r.cookie);
        return send(res, 200, { device: r.device });
      }
      if (url.pathname === '/' || url.pathname === '/index.html') { res.writeHead(302, { Location: '/pair' }); return res.end(); }
      if (url.pathname === '/pair') return send(res, 200, fs.readFileSync(path.join(V2_DIR, 'pair.html')), 'text/html; charset=utf-8');
      if (!url.pathname.startsWith('/v2/')) return send(res, 401, { error: '這台裝置還沒配對。', pair: true });
    }
    if (url.pathname === '/pair') { res.writeHead(302, { Location: '/' }); return res.end(); }
    if (url.pathname === '/' || url.pathname === '/index.html') {
      return send(res, 200, fs.readFileSync(path.join(V3_DIR, 'index.html')), 'text/html; charset=utf-8');
    }
    if (url.pathname.startsWith('/v3/')) {
      const f = path.resolve(V3_DIR, '.' + url.pathname.slice(3));
      if (!within(V3_DIR, f) || !fs.existsSync(f) || !STATIC_TYPES[path.extname(f)]) return send(res, 404, { error: '沒有這個檔案' });
      return send(res, 200, fs.readFileSync(f), STATIC_TYPES[path.extname(f)]);
    }
    if (url.pathname.startsWith('/v2/')) {
      const f = path.resolve(V2_DIR, '.' + url.pathname.slice(3));
      if (!within(V2_DIR, f) || !fs.existsSync(f) || !STATIC_TYPES[path.extname(f)]) return send(res, 404, { error: '沒有這個檔案' });
      return send(res, 200, fs.readFileSync(f), STATIC_TYPES[path.extname(f)]);
    }
    // 其餘都要驗證：主機電腦用存取碼（自訂標頭）；遠端裝置用配對後的登入憑證。
    if (!remote) {
      const tok = req.headers['x-tri-token'] || (req.method === 'GET' && url.pathname === '/api/file' ? url.searchParams.get('t') : null);
      const okTok = typeof tok === 'string' && tok.length === TOKEN.length && timingSafeEqual(Buffer.from(tok), Buffer.from(TOKEN));
      if (!okTok) return send(res, 401, { error: '存取碼不對，請用桌面的「Triune Tool」捷徑重新開啟。' });
    } else if (req.method === 'POST' && req.headers['x-requested-with'] !== 'tri') {
      return send(res, 403, { error: '請從控制台頁面操作。' });
    }
    if (req.method === 'GET' && url.pathname === '/api/remote/whoami') {
      return send(res, 200, { remote, device: dev ? { id: dev.id, name: dev.name } : null, tailscale: remote ? null : await RM.tailscale(PORT, url.searchParams.get('force') === '1') });
    }
    if (req.method === 'GET' && url.pathname === '/api/remote/devices') {
      if (remote) return send(res, 403, { error: '裝置管理要在主機電腦上操作。' });
      return send(res, 200, { devices: RM.list(), log: RM.recentLog(30), tailscale: await RM.tailscale(PORT, url.searchParams.get('force') === '1') });
    }

    // ---------- 聊天室（規格 v3） ----------
    const rp = String(url.searchParams.get('project') || '');
    const liveProjects = () => CH.projectView(all('SELECT id, title, created_at FROM projects ORDER BY created_at')).filter((p) => !p.trashed_at);
    const needProject = (pid) => { if (!get('SELECT id FROM projects WHERE id = ?', pid)) throw Object.assign(new Error('沒有這個專案'), { code: 404 }); return pid; };
    if (req.method === 'GET' && url.pathname === '/api/r/state') {
      const projects = liveProjects();
      const pid = projects.some((p) => p.id === rp) ? rp : projects.at(-1)?.id || null;
      const trash = { projects: CH.projectView(all('SELECT id, title FROM projects ORDER BY created_at')).filter((p) => p.trashed_at).map((p) => ({ id: p.id, title: p.title, trashed_at: p.trashed_at })), mains: pid ? RO.trashedMains(pid) : [] };
      return send(res, 200, { user: PF.profile(), projects, trash, project: pid, folder: pid ? path.join(PROJECTS, pid) : '', remote, ...(pid ? RO.view(pid, String(url.searchParams.get('win') || ''), url.searchParams.get('rev')) : {}) });
    }
    if (req.method === 'GET' && url.pathname === '/api/r/files') return send(res, 200, { files: RO.listFiles(needProject(rp), url.searchParams.get('q') || '') });
    if (req.method === 'GET' && url.pathname === '/api/r/dirs') return send(res, 200, RO.placesInfo(needProject(rp)));
    if (req.method === 'GET' && url.pathname === '/api/r/browse') { return send(res, 200, RO.browse(url.searchParams.get('path') || '')); }
    if (req.method === 'GET' && url.pathname === '/api/r/memory') return send(res, 200, RO.memoryInfo(needProject(rp)));
    if (req.method === 'GET' && url.pathname === '/api/r/memory/version') return send(res, 200, { text: RO.memoryVersion(needProject(rp), String(url.searchParams.get('name') || '')) });
    if (req.method === 'GET' && url.pathname === '/api/r/env') return send(res, 200, envState(rp));
    if (req.method === 'GET' && url.pathname === '/api/r/models') return send(res, 200, await MD.catalog(url.searchParams.get('refresh') === '1'));
    if (req.method === 'GET' && url.pathname === '/api/r/summary') return send(res, 200, { text: RO.summaryText(needProject(rp), String(url.searchParams.get('win') || '')) });
    if (req.method === 'POST' && url.pathname === '/api/r/upload') {
      // 原始檔案直接串流寫進專案的 00_chat_files（手機相簿、拖拉、貼上都走這裡）。
      const f = RO.uploadTarget(needProject(rp), String(url.searchParams.get('name') || 'file'));
      const max = 2 * 1024 * 1024 * 1024; let n = 0;
      // 上傳失敗（超過大小、連線中斷）時把寫到一半的檔案刪掉，不留殘檔。
      try {
        await new Promise((ok, bad) => { const w = fs.createWriteStream(f);
          req.on('data', (d) => { n += d.length; if (n > max) { req.destroy(); w.destroy(); bad(new Error('檔案超過 2GB')); } });
          req.on('aborted', () => { w.destroy(); bad(new Error('上傳中斷')); });
          req.pipe(w); w.on('finish', ok); w.on('error', bad); req.on('error', bad); });
      } catch (e) { try { fs.unlinkSync(f); } catch {} throw e; }
      if (remote) RM.log(dev, 'POST', url.pathname, `上傳 ${path.basename(f)}`, req);
      return send(res, 200, { path: f, name: path.relative(path.join(PROJECTS, rp), f), size: n });
    }
    if (req.method === 'GET' && url.pathname === '/api/file') {
      let p; try { p = RO.realPath(url.searchParams.get('path')); } catch (e) { return send(res, 403, { error: e.message }); }
      if (!(within(PROJECTS, p) || within(path.join(HUB, 'runs'), p) || (!RO.inHub(p) && !RO.badDir(p)))) return send(res, 403, { error: '這個位置是系統或控制台自己的檔案，不開放查看' });
      if (!fs.existsSync(p)) return send(res, 404, { error: '找不到檔案' });
      if (fs.statSync(p).isDirectory()) {
        return send(res, 200, { dir: p, entries: fs.readdirSync(p, { withFileTypes: true }).map((e) => ({ name: e.name, dir: e.isDirectory(), size: e.isDirectory() ? null : fs.statSync(path.join(p, e.name)).size })) });
      }
      const ext = path.extname(p).toLowerCase();
      if (IMG[ext] && (ext !== '.svg' || url.searchParams.get('as') === 'img')) return send(res, 200, fs.readFileSync(p), IMG[ext]);
      if (VIDEO[ext]) {
        // 影片要支援分段讀取，瀏覽器才能拖時間軸。
        const size = fs.statSync(p).size;
        const m = String(req.headers.range || '').match(/bytes=(\d*)-(\d*)/);
        const start = m && m[1] ? Number(m[1]) : 0;
        const end = !m ? size - 1 : m[2] ? Math.min(Number(m[2]), size - 1) : Math.min(start + 4 * 1024 * 1024 - 1, size - 1);
        if (start >= size || start > end) { res.writeHead(416, { 'Content-Range': `bytes */${size}` }); return res.end(); }
        res.writeHead(m ? 206 : 200, { 'Content-Type': VIDEO[ext], 'Accept-Ranges': 'bytes', 'Content-Length': end - start + 1,
          ...(m ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
        return fs.createReadStream(p, { start, end }).on('error', () => res.destroy()).pipe(res);
      }
      if (TEXT_EXT.has(ext)) return send(res, 200, { path: p, text: tail(p, 200000) });
      return send(res, 415, { error: '這種檔案請用檔案總管開啟' });
    }
    if (req.method !== 'POST') return send(res, 404, { error: '沒有這個路徑' });
    const body = await readBody(req);
    if (remote) {
      const why = RM.blocked(url.pathname, body);
      if (why) { RM.log(dev, 'BLOCKED', url.pathname, why, req); return send(res, 403, { error: why }); }
      if (url.pathname !== '/api/usage/refresh') RM.log(dev, 'POST', url.pathname, RM.summarize(url.pathname, body), req);
    }
    if (url.pathname.startsWith('/api/r/')) {
      const pid = String(body.project || '');
      switch (url.pathname) {
        case '/api/r/project': {
          const title = String(body.title || '').trim().slice(0, 60);
          if (!title) return send(res, 400, { error: '請輸入專案名稱' });
          const d = new Date(); const pidNew = `p${d.getFullYear() % 100}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}_${randomBytes(2).toString('hex')}`;
          const r = await tri(['project', 'init', pidNew, '--title', title]);
          if (r.error) return send(res, 400, { error: r.message });
          return send(res, 200, { id: pidNew, title, main: RO.settings(pidNew).mains[0] });
        }
        case '/api/r/main': return send(res, 200, RO.addMain(needProject(pid), body.title));
        case '/api/r/dirs/add': return send(res, 200, RO.addSource(needProject(pid), body.path, body.scope === 'project' ? 'project' : 'shared'));
        case '/api/r/dirs/remove': return send(res, 200, RO.removeSource(needProject(pid), body.path, body.scope === 'project' ? 'project' : 'shared'));
        case '/api/r/dirs/map': return send(res, 200, RO.refreshMaps(needProject(pid)));
        case '/api/r/output': return send(res, 200, RO.setOutput(needProject(pid), body.path));
        case '/api/r/main/trash': return send(res, 200, RO.trashMain(needProject(pid), String(body.win || '')));
        case '/api/r/main/restore': return send(res, 200, RO.restoreMain(needProject(pid), String(body.win || '')));
        case '/api/r/seat/clear': return send(res, 200, RO.clearSeat(needProject(pid), String(body.win || '')));
        case '/api/r/project/trash': { const id = needProject(String(body.id || '')); if (RO.busyProject(id)) return send(res, 400, { error: '這個專案還有人在回答，先按「停止」再刪除' }); return send(res, 200, CH.projectTrash(id)); }
        case '/api/r/profile': { const old = PF.userName(); const p = PF.setUserName(body.name); RO.renameUser(['總監', old], p.name); return send(res, 200, p); }
        case '/api/r/main/destroy': return send(res, 200, RO.destroyMain(needProject(pid), String(body.win || '')));
        case '/api/r/project/destroy': { const id = String(body.id || ''); if (RO.busyProject(id)) return send(res, 400, { error: '這個專案還有人在回答，先按「停止」' }); const r = CH.projectRemove(id); RO.destroyProjectRooms(id); return send(res, 200, r); }
        case '/api/r/project/restore': return send(res, 200, CH.projectRestore(String(body.id || '')));
        case '/api/r/main/rename': return send(res, 200, RO.renameMain(needProject(pid), String(body.win || ''), body.title));
        case '/api/r/send': return send(res, 200, RO.send(needProject(pid), String(body.win || ''), body.text, Array.isArray(body.files) ? body.files : [], { remote }));
        case '/api/r/settings': return send(res, 200, RO.setSettings(needProject(pid), body));
        case '/api/r/memory': return send(res, 200, RO.setMemory(needProject(pid), String(body.text ?? '')));
        case '/api/r/memory/append': return send(res, 200, RO.appendMemory(needProject(pid), String(body.text || '')));
        case '/api/r/memory/tidy': return send(res, 200, await RO.tidyMemory(needProject(pid), body.seat, String(body.note || '').slice(0, 500)));
        case '/api/r/memory/apply': return send(res, 200, RO.applyProposal(needProject(pid), body.text));
        case '/api/r/memory/discard': return send(res, 200, RO.discardProposal(needProject(pid)));
        case '/api/r/memory/pending': return send(res, 200, RO.pendingAction(needProject(pid), body.ids === 'all' ? 'all' : (Array.isArray(body.ids) ? body.ids.map(String) : []), Boolean(body.accept)));
        case '/api/r/memory/restore': return send(res, 200, RO.restoreMemory(needProject(pid), String(body.name || '')));
        case '/api/r/model': return send(res, 200, MD.setModel(String(body.seat || ''), body.model, body.effort));
        case '/api/r/summarize': { needProject(pid); RO.summarize(pid, String(body.win || ''), body.seat).catch(() => {}); return send(res, 200, { started: true }); }
        case '/api/r/stop': return send(res, 200, RO.stop(needProject(pid), body.win ? String(body.win) : null, RO.SEATS.includes(body.seat) ? body.seat : null));
        default: return send(res, 404, { error: '沒有這個路徑' });
      }
    }
    switch (url.pathname) {
      case '/api/remote/code': return send(res, 200, RM.newCode());
      case '/api/remote/revoke': return send(res, 200, RM.revoke(String(body.id || '')));
      case '/api/remote/logout': { if (dev) RM.revoke(dev.id); res.setHeader('Set-Cookie', RM.clearCookie); return send(res, 200, { ok: true }); }
      case '/api/usage/refresh': return send(res, 200, await refreshUsage(['codex', 'antigravity', 'claude'].includes(body.slot) ? body.slot : null));
      default: return send(res, 404, { error: '沒有這個路徑' });
    }
  } catch (e) {
    if (res.headersSent) { res.destroy(); return; } // 已經開始回應（例如影片串流）就只能中斷，不能再送一次標頭
    return send(res, e.code === 404 ? 404 : (e instanceof Error && !e.code ? 400 : 500), { error: String(e.message || e) });
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    // 已經開著：直接用既有的存取碼打開瀏覽器。
    let t = ''; try { t = fs.readFileSync(TOKEN_FILE, 'utf8').trim(); } catch {}
    console.log('控制台已經在執行，直接打開。');
    if (process.argv.includes('--open')) openBrowser(`http://127.0.0.1:${PORT}/#t=${t}`);
    setTimeout(() => process.exit(0), 500);
  } else { console.error(e); process.exit(1); }
});

// 以前的稱呼「總監」：開機時把記憶與摘要裡的換成目前的名稱（預設 ADMIN）。
try { RO.renameUser(['總監'], PF.userName()); } catch (e) { console.error('改稱呼失敗：', e.message); }

server.listen(PORT, '127.0.0.1', () => {
  fs.writeFileSync(TOKEN_FILE, TOKEN);
  const u = `http://127.0.0.1:${PORT}/#t=${TOKEN}`;
  console.log(`Triune Tool：${u}\n這個視窗請保持開著；關掉就停止控制台（不影響已派出的工作）。`);
  if (process.argv.includes('--open')) openBrowser(u);
});
