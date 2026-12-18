// Triune Tool 安裝檢查（Windows、Mac 都能用）：只檢查、建立空的資料庫與桌面捷徑，不安裝任何軟體、不花錢、不連外。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const WIN = process.platform === 'win32';
const MAC = process.platform === 'darwin';
const rows = [];
const add = (need, name, ok, how) => rows.push({ need, name, ok, how });
const run = (cmd, args) => { try { return execFileSync(cmd, args, { encoding: 'utf8', windowsHide: true, timeout: 20000 }).trim(); } catch { return ''; } };

// 1. 作業系統與 Node.js（需要內建 SQLite：22.13 以上）。
add('必要', `作業系統：${WIN ? 'Windows' : MAC ? 'macOS' : process.platform}`, WIN || MAC, '目前支援 Windows 10／11 與 macOS。');
const [maj, min] = process.versions.node.split('.').map(Number);
add('必要', `Node.js ${process.versions.node}`, maj > 22 || (maj === 22 && min >= 13), '到 nodejs.org 下載 LTS 版安裝，再重新執行。');

// 2. 資料庫：開一次就會自動建立空的資料庫。
let dbOk = false;
try { const db = await import('../lib/db.mjs'); db.openDb?.(); dbOk = fs.existsSync(path.join(ROOT, 'hub', 'tri.db')); } catch (e) { console.error(e.message); }
add('必要', 'Triune Tool 資料庫', dbOk, WIN ? '資料夾可能是唯讀的：請把 Triune Tool 放到 D 槽或「文件」底下再執行。' : '資料夾可能是唯讀的：請把 Triune Tool 放到「文件」底下再執行。');

// 3. 三位 AI（至少要有一位）：用和控制台一樣的方法找程式。
const D = await import('../lib/dispatch.mjs');
const found = (fn) => { try { return fn(); } catch { return ''; } };
add('席位', 'Claude Code', Boolean(found(D.resolveClaude)), WIN
  ? '安裝 Claude 桌面 App 並開過一次 Code 分頁，或安裝 Claude Code 命令列版。'
  : '在「終端機」執行 curl -fsSL https://claude.ai/install.sh | bash 安裝 Claude Code，再打 claude 登入一次。');
add('席位', 'Codex（GPT）', Boolean(found(D.resolveCodexExe)), WIN
  ? '到 Microsoft Store 搜尋 Codex 安裝，並用自己的 ChatGPT 帳號登入。'
  : '到 OpenAI 官網下載 Codex 的 Mac 版，放進「應用程式」資料夾，打開並用自己的 ChatGPT 帳號登入。');
add('席位', 'Antigravity 命令列（agy）', Boolean(found(D.resolveAgyExe)), WIN
  ? '安裝 Antigravity，並依它的說明裝好命令列工具 agy，用自己的 Google 帳號登入。'
  : '在「終端機」執行 curl -fsSL https://antigravity.google/cli/install.sh | bash，再打 agy 登入一次。');

// 4. 選配。
const B = await import('../lib/bins.mjs');
add('選配', 'FFmpeg（看影片、抽畫面）', WIN ? Boolean(run('where.exe', ['ffmpeg'])) : Boolean(B.macFfmpeg()), WIN ? '用 winget install Gyan.FFmpeg 安裝；沒有也能用。' : '有 Homebrew 的話執行 brew install ffmpeg；沒有也能用。');
add('選配', 'Tailscale（手機遠端控制）', WIN ? fs.existsSync('C:\\Program Files\\Tailscale\\tailscale.exe') : Boolean(B.macTailscale()), '要用手機控制時再裝，步驟在「遠端連線說明.md」。');

// 5. 桌面捷徑。
let lnk = Boolean(process.env.TRI_NO_SHORTCUT); // 測試用：不動桌面
if (!lnk) try {
  if (WIN) {
    const target = path.join(ROOT, 'Triune Tool.cmd');
    const ico = path.join(ROOT, 'hub', 'console', 'v2', 'img', 'icon.ico');
    const icon = fs.existsSync(ico) ? `$s.IconLocation='${ico.replace(/'/g, "''")}';` : '';
    const ps = `$s=(New-Object -ComObject WScript.Shell).CreateShortcut([Environment]::GetFolderPath('Desktop')+'\\Triune Tool.lnk');$s.TargetPath='${target.replace(/'/g, "''")}';$s.WorkingDirectory='${ROOT.replace(/'/g, "''")}';$s.WindowStyle=7;${icon}$s.Save()`;
    execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true });
  } else {
    // Mac：桌面放一個可以雙擊的「Triune Tool.command」，裡面記著這個資料夾的位置。
    const f = path.join(os.homedir(), 'Desktop', 'Triune Tool.command');
    fs.writeFileSync(f, `#!/bin/bash\n# Triune Tool（這個視窗請保持開著；關掉就停止控制台）\nexport PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.local/bin:$PATH"\ncd '${path.join(ROOT, 'hub').replace(/'/g, "'\\''")}' || exit 1\nnode console/server.mjs --open\n`);
    fs.chmodSync(f, 0o755);
  }
  lnk = true;
} catch {}
add('必要', '桌面捷徑「Triune Tool」', lnk, WIN
  ? '手動建立：在 Triune Tool 資料夾對「Triune Tool.cmd」按右鍵 → 傳送到 → 桌面。'
  : '改用 Triune Tool 資料夾裡的「Triune Tool.command」開啟。');

const seats = rows.filter((r) => r.need === '席位' && r.ok).length;
console.log(`\nTriune Tool 安裝檢查（位置：${ROOT}）\n`);
for (const r of rows) console.log(`${r.ok ? '  ✓' : r.need === '選配' ? '  ・' : '  ✗'} [${r.need}] ${r.name}${r.ok ? '' : `\n       → ${r.how}`}`);
const again = WIN ? '「安裝.cmd」' : '「安裝.command」';
const fatal = rows.some((r) => r.need === '必要' && !r.ok) || seats === 0;
console.log(fatal
  ? `\n還有必要項目沒完成（${seats === 0 ? '至少要裝好一位 AI；' : ''}請照上面 → 的說明處理），處理完再執行一次${again}。\n`
  : `\n完成。已裝好 ${seats}/3 位 AI。雙擊桌面的「Triune Tool」就能開始。\n`);
process.exit(fatal ? 1 : 0);
