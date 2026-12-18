// 遠端連線（Tailscale）：裝置配對、身分驗證、遠端限制、操作紀錄。
// 控制台仍只聽 127.0.0.1；遠端是透過 `tailscale serve` 轉進來，主機名是 <電腦>.<tailnet>.ts.net。
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes, randomInt, createHash, timingSafeEqual } from 'node:crypto';
import { execFile } from 'node:child_process';
import os from 'node:os';
import { macTailscale } from '../lib/bins.mjs';

export function createRemote(HUB) {
  const DEV_FILE = path.join(HUB, 'console_devices.json');
  const LOG_FILE = path.join(HUB, 'console_remote_log.jsonl');
  const COOKIE = 'tri_dev';
  const sha = (s) => createHash('sha256').update(s).digest('hex');
  const load = () => { try { return JSON.parse(fs.readFileSync(DEV_FILE, 'utf8')); } catch { return []; } };
  const save = (d) => { const tmp = DEV_FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(d, null, 2)); fs.renameSync(tmp, DEV_FILE); };
  let devices = load();
  let pairing = null; // { code, expires, tries }

  const isLocalHost = (host) => /^(127\.0\.0\.1|localhost):\d+$/.test(host);
  // 只接受 Tailscale 給的網址（xxx.yyy.ts.net），其他主機名一律拒絕（防 DNS 重新綁定）。
  const isRemoteHost = (host) => /^[a-z0-9-]{1,63}\.[a-z0-9-]{1,63}\.ts\.net(:443)?$/i.test(host);
  // 透過 tailscale serve 轉進來的請求一定帶有轉發標頭；只要有就當成遠端（只會更嚴，不會放寬）。
  const isRemote = (req) => isRemoteHost(String(req.headers.host || '')) || Boolean(req.headers['x-forwarded-for'] || req.headers['tailscale-user-login'] || req.headers['x-forwarded-host']);
  const tsLogin = (req) => String(req.headers['tailscale-user-login'] || '').slice(0, 120) || null;
  const MAX_AGE = 180 * 86400 * 1000;

  function cookieOf(req) {
    const m = String(req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([0-9a-f]{64})`));
    return m ? m[1] : null;
  }
  let lastSeenSave = 0;
  function device(req) {
    const tok = cookieOf(req); if (!tok) return null;
    const h = Buffer.from(sha(tok));
    const d = devices.find((x) => !x.revoked && x.hash.length === h.length && timingSafeEqual(Buffer.from(x.hash), h));
    if (!d) return null;
    // 180 天到期（伺服器端也檢查，不只靠瀏覽器）。
    if (Date.now() - Date.parse(d.created_at) > MAX_AGE) return null;
    // 配對時記下的 Tailscale 帳號，之後必須相同（共用 tailnet 時，別人的帳號拿到憑證也不能用）。
    const login = tsLogin(req);
    if (d.ts_login && login !== d.ts_login) return null;
    if (d) { d.last_seen = new Date().toISOString(); if (Date.now() - lastSeenSave > 60000) { lastSeenSave = Date.now(); save(devices); } }
    return d || null;
  }

  // 配對碼：只能在主機電腦上產生；10 分鐘內有效、只能用一次、輸錯 5 次作廢。
  function newCode() {
    pairing = { code: String(randomInt(0, 1e6)).padStart(6, '0'), expires: Date.now() + 10 * 60000, tries: 0 };
    return { code: pairing.code, expires_at: new Date(pairing.expires).toISOString() };
  }
  function pair(code, name, req) {
    if (!pairing || Date.now() > pairing.expires) { pairing = null; return { error: '配對碼已過期或還沒產生，請在主機電腦的 Triune Tool 重新產生。' }; }
    if (String(code || '').trim() !== pairing.code) {
      if (++pairing.tries >= 5) { pairing = null; return { error: '輸錯太多次，這組配對碼已作廢，請重新產生。' }; }
      return { error: `配對碼不對（還可以試 ${5 - pairing.tries} 次）。` };
    }
    pairing = null;
    const tok = randomBytes(32).toString('hex');
    const d = { id: randomBytes(4).toString('hex'), name: String(name || '').trim().slice(0, 30) || '未命名裝置', hash: sha(tok),
      created_at: new Date().toISOString(), last_seen: new Date().toISOString(), ts_login: req ? tsLogin(req) : null };
    devices.push(d); save(devices);
    log(d, 'PAIR', '/api/remote/pair', '配對成功', req);
    // SameSite=Lax：從 LINE、備忘錄點連結打開也認得；POST 另外要求自訂標頭，別的網站無法代送。
    return { device: { id: d.id, name: d.name }, cookie: `${COOKIE}=${tok}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${180 * 86400}` };
  }
  function revoke(id) {
    const d = devices.find((x) => x.id === id && !x.revoked);
    if (!d) return { error: '找不到這台裝置' };
    d.revoked = new Date().toISOString(); save(devices);
    log(null, 'REVOKE', '/api/remote/revoke', `停用 ${d.name}`);
    return { ok: true };
  }
  const list = () => devices.filter((d) => !d.revoked).map(({ id, name, created_at, last_seen, ts_login }) => ({ id, name, created_at, last_seen, ts_login,
    expires_at: new Date(Date.parse(created_at) + MAX_AGE).toISOString() }));
  const clearCookie = `${COOKIE}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;

  // 遠端不能做的事：改設定、永久刪除、管理裝置。這些要回到主機電腦上操作。
  function blocked(p, body) {
    if (p === '/api/r/main/destroy' || p === '/api/r/project/destroy') return '永久刪除要在主機電腦上操作；遠端只能移到垃圾桶或還原。';
    if (p.startsWith('/api/remote/') &&!['/api/remote/logout', '/api/remote/whoami'].includes(p)) return '裝置管理要在主機電腦上操作。';
    return null;
  }

  function log(d, method, p, summary, req) {
    const line = { at: new Date().toISOString(), device: d ? d.name : '主機電腦', id: d?.id || null, login: req ? tsLogin(req) : null, method, path: p, summary: String(summary || '').slice(0, 200) };
    try { fs.appendFileSync(LOG_FILE, JSON.stringify(line) + '\n'); } catch {}
  }
  function recentLog(n = 30) {
    try { return fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n').slice(-n).reverse().map((l) => JSON.parse(l)); } catch { return []; }
  }
  // 摘要：只記動作，不記長文字。
  const summarize = (p, b) => [b.action, b.kind, b.project, b.task || b.args?.task, b.id, b.text ? String(b.text).slice(0, 60) : ''].filter(Boolean).join(' ');

  // Tailscale 網址（裝好並登入後才有）。
  let tsCache = null; let tsAt = 0;
  // 階段：not_installed 未安裝 → not_running 已安裝未登入 → no_serve 已連線但還沒開遠端入口 → ready 遠端入口可用
  const run = (exe, args) => new Promise((ok) => execFile(exe, args, { windowsHide: true, timeout: 8000 }, (e, out) => ok({ e, out })));
  async function tailscale(port, force) {
    if (!force && Date.now() - tsAt < 30000 && tsCache) return tsCache;
    const exe = process.platform === 'win32' ? (fs.existsSync('C:/Program Files/Tailscale/tailscale.exe') ? 'C:/Program Files/Tailscale/tailscale.exe' : 'tailscale') : (macTailscale() || 'tailscale');
    const host = process.env.COMPUTERNAME || os.hostname();
    const st = await run(exe, ['status', '--json']);
    let r = { host, stage: 'not_installed', url: null };
    if (!(st.e && st.e.code === 'ENOENT')) {
      let j = null; try { j = JSON.parse(st.out); } catch {}
      r.stage = j?.BackendState === 'Running' ? 'no_serve' : 'not_running';
      r.url = j?.Self?.DNSName ? `https://${j.Self.DNSName.replace(/\.$/, '')}` : null;
      if (r.stage === 'no_serve') {
        const sv = await run(exe, ['serve', 'status', '--json']);
        if (new RegExp(`127\\.0\\.0\\.1:${port}|localhost:${port}`).test(sv.out || '')) r.stage = 'ready';
      }
    }
    tsAt = Date.now(); tsCache = r; return r;
  }

  return { isLocalHost, isRemoteHost, isRemote, tsLogin, device, newCode, pair, revoke, list, blocked, log, recentLog, summarize, clearCookie, tailscale };
}
