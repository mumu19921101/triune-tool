// 在 Mac（和 Linux）上找三位 AI 的程式。Windows 沿用 dispatch.mjs 原本的找法。
// 找的順序：常見安裝位置 → 使用者登入時的 PATH（和終端機裡打指令看到的一樣）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const HOME = os.homedir();
const isFile = (p) => { try { return Boolean(p) && fs.statSync(p).isFile(); } catch { return false; } };
const COMMON = (name) => [
  path.join(HOME, '.local', 'bin', name), // Claude Code、Antigravity 官方安裝程式的位置
  `/opt/homebrew/bin/${name}`, // Homebrew（Apple 晶片）
  `/usr/local/bin/${name}`, // Homebrew（Intel）、Node 官方安裝檔
  path.join(HOME, '.npm-global', 'bin', name),
  path.join(HOME, 'bin', name),
];
// 從登入用的 shell 查（雙擊開控制台時，PATH 可能沒有載入 ~/.zshrc 裡加的路徑）。
function fromShell(name) {
  if (!/^[\w.-]+$/.test(name)) return null;
  try {
    const sh = process.env.SHELL || '/bin/zsh';
    const out = execFileSync(sh, ['-lic', `command -v ${name}`], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] });
    const p = out.trim().split('\n').pop();
    return isFile(p) ? p : null;
  } catch { return null; }
}
export function unixBin(name, extra = []) {
  for (const p of [...extra, ...COMMON(name)]) if (isFile(p)) return p;
  return fromShell(name);
}
// Claude Code：一般安裝的命令列版；沒有的話，找 Claude 桌面 App 內建的版本（路徑含版本號，取最新）。
export function macClaude() {
  const p = unixBin('claude'); if (p) return p;
  const found = [];
  const ver = (v) => v.split('.').map((n) => n.padStart(6, '0')).join('.');
  for (const app of ['Claude', 'Claude-3p']) {
    const cc = path.join(HOME, 'Library', 'Application Support', app, 'claude-code');
    let vs = []; try { vs = fs.readdirSync(cc); } catch { continue; }
    for (const v of vs) {
      const d = path.join(cc, v); const cands = [path.join(d, 'claude')];
      try { for (const x of fs.readdirSync(d)) cands.push(path.join(d, x, 'claude')); } catch {}
      for (const c of cands) if (isFile(c)) found.push({ v: ver(v), exe: c });
    }
  }
  found.sort((a, b) => a.v.localeCompare(b.v));
  return found.at(-1)?.exe || null;
}
// Codex：Codex 桌面版裡附的命令列，或另外裝的 codex。
export const macCodex = () => unixBin('codex', ['/Applications/Codex.app/Contents/Resources/codex', path.join(HOME, 'Applications', 'Codex.app', 'Contents', 'Resources', 'codex')]);
export const macAgy = () => unixBin('agy');
export const macFfmpeg = () => unixBin('ffmpeg');
export const macTailscale = () => unixBin('tailscale', ['/Applications/Tailscale.app/Contents/MacOS/Tailscale']);
