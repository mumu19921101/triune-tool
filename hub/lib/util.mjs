import { fileURLToPath } from 'node:url';
// 共用小工具：路徑、雜湊、時間、錯誤。
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// 預設是程式所在的 Triune Tool 資料夾（hub 的上一層），放在哪個磁碟都可以。
export const ROOT = path.resolve(process.env.TRI_ROOT || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..'));
export const HUB = path.join(ROOT, 'hub');
export const PROJECTS = path.join(ROOT, 'projects');
export const TEMPLATES = path.join(ROOT, 'templates');

export const SLOTS = ['claude', 'codex', 'antigravity'];
export const ACTORS = [...SLOTS, 'director'];

export class TriError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
export const fail = (code, message) => { throw new TriError(code, message); };

export const now = () => new Date().toISOString();
export const newId = (prefix) => `${prefix}_${randomUUID().slice(0, 8)}`;

export function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex');
}
export function sha256File(p) {
  return sha256(fs.readFileSync(p));
}
export function stableJson(v) {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined)
      .map((k) => `${JSON.stringify(k)}:${stableJson(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v);
}

export function ensureDir(p) {
  fs.mkdirSync(p, { recursive: true });
  return p;
}

// 列出資料夾內所有檔案（相對路徑，用 / 分隔），排除協調器自己的派工檔。
const DISPATCH_FILES = new Set(['briefing.md', 'reply.json', 'reply.md', 'agent_stdout.log', 'agent_stderr.log']);
export function listFiles(dir, { skipDispatch = true } = {}) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) { if (e.name !== '.git' && e.name !== 'node_modules') walk(full); }
      else if (e.isFile()) {
        const rel = path.relative(dir, full).split(path.sep).join('/');
        if (skipDispatch && !rel.includes('/') && DISPATCH_FILES.has(rel)) continue;
        out.push(rel);
      }
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return out.sort();
}

export function parseList(v) {
  if (v === undefined || v === null || v === true || v === '') return [];
  return String(v).split(',').map((s) => s.trim()).filter(Boolean);
}

export function assertSlot(s, { allowDirector = false } = {}) {
  const ok = allowDirector ? ACTORS : SLOTS;
  if (!ok.includes(s)) fail('BAD_ACTOR', `身分必須是 ${ok.join(' / ')}，收到：${s}`);
  return s;
}

export function assertId(s, what) {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(String(s || ''))) fail('BAD_ID', `${what} 只能用英數、底線、連字號：${s}`);
  return s;
}

// 確認路徑在某資料夾之內（防止 ../ 跳出）。
export function within(base, p) {
  const rel = path.relative(path.resolve(base), path.resolve(p));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function writeFileAtomic(p, content) {
  ensureDir(path.dirname(p));
  const tmp = `${p}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, p);
}
