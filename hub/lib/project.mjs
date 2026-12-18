// 專案建立、品牌快照、目錄規則、唯讀鏡像（00_hub）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { q, logEvent } from './db.mjs';
import {
  PROJECTS, TEMPLATES, assertId, ensureDir, fail, now, sha256File, writeFileAtomic,
} from './util.mjs';

export const AREAS = {
  brief: '01_brief', assets: '02_assets', code: '03_code', edit: '04_edit', review: '05_review',
};
const LAYOUT = ['00_hub', '01_raw', '01_brief', '02_assets', '03_code', '04_edit', '05_review', '06_delivery'];

export const projectDir = (id) => path.join(PROJECTS, assertId(id, 'project_id'));
export const hubDir = (id) => path.join(projectDir(id), '00_hub');

export function getProject(id) {
  const p = q.get('SELECT * FROM projects WHERE id = ?', id);
  if (!p) fail('NO_PROJECT', `找不到專案 ${id}，請先執行 project init。`);
  return p;
}

export function initProject({ id, title, brand, brandFile, fromTemplate }) {
  assertId(id, 'project_id');
  if (q.get('SELECT id FROM projects WHERE id = ?', id)) fail('EXISTS', `專案 ${id} 已存在。`);
  const dir = projectDir(id);
  if (fs.existsSync(dir) && fs.readdirSync(dir).length) fail('EXISTS', `資料夾 ${dir} 已存在且不是空的。`);
  for (const d of LAYOUT) ensureDir(path.join(dir, d));

  // 範本保持唯讀：只複製，不搬移。
  if (fromTemplate) {
    const src = path.join(TEMPLATES, assertId(fromTemplate, 'template'));
    if (!fs.existsSync(src)) fail('NO_TEMPLATE', `找不到範本 ${src}`);
    for (const sub of ['01_raw', '01_brief']) {
      const s = path.join(src, sub);
      if (fs.existsSync(s)) fs.cpSync(s, path.join(dir, sub), { recursive: true, errorOnExist: true });
    }
    if (!brandFile && fs.existsSync(path.join(src, 'brand.md'))) brandFile = path.join(src, 'brand.md');
  }

  // 品牌快照：全案只引用這份，避免品牌庫中途改版。
  let snapshot = null; let brandSha = null;
  const source = brandFile || (brand ? path.join(os.homedir(), 'brand', brand, 'brand.md') : null);
  if (source) {
    if (!fs.existsSync(source)) fail('NO_BRAND', `找不到品牌規範：${source}`);
    snapshot = path.join(dir, '01_brief', 'brand_snapshot', 'brand.md');
    ensureDir(path.dirname(snapshot));
    fs.copyFileSync(source, snapshot);
    brandSha = sha256File(snapshot);
    writeFileAtomic(path.join(path.dirname(snapshot), 'SOURCE.txt'),
      `來源：${source}\nSHA-256：${brandSha}\n快照時間：${now()}\n`);
  }
  q.run('INSERT INTO projects (id, title, brand, brand_snapshot, brand_sha256, created_at) VALUES (?,?,?,?,?,?)',
    id, title || id, brand || (fromTemplate ? `template:${fromTemplate}` : null), snapshot, brandSha, now());
  logEvent(id, 'project_init', 'claude', { title, brand, fromTemplate, brandSha });
  renderTasks(id);
  return { project: id, dir, brand_snapshot: snapshot, brand_sha256: brandSha };
}

// 把品牌快照與 01_brief 第一層的文件複製到工作資料夾的 _refs（唯讀）。
// 代理在無人值守模式只能讀自己的工作資料夾，參考檔必須放進來，不放寬它的權限。
export function stageRefs(projectId, workDir) {
  const p = getProject(projectId);
  const refs = path.join(workDir, '_refs');
  const out = [];
  const put = (src, name) => {
    const dest = path.join(refs, name);
    ensureDir(refs);
    if (!fs.existsSync(dest)) { fs.copyFileSync(src, dest); try { fs.chmodSync(dest, 0o444); } catch {} }
    out.push({ ref: `_refs/${name}`, source: src });
  };
  if (p.brand_snapshot && fs.existsSync(p.brand_snapshot)) put(p.brand_snapshot, 'brand.md');
  const brief = path.join(projectDir(projectId), '01_brief');
  if (fs.existsSync(brief)) {
    for (const e of fs.readdirSync(brief, { withFileTypes: true })) {
      if (e.isFile() && /\.(md|txt|json|csv)$/i.test(e.name)) put(path.join(brief, e.name), e.name);
    }
  }
  return out;
}

export function refsSection(refs) {
  if (!refs.length) return '';
  return `## 參考資料（唯讀副本，在目前資料夾的 _refs）
只讀這些副本；議題裡提到的原始路徑對應如下，不要去讀原始路徑。
${refs.map((r) => `- ${r.ref}　←　${r.source}`).join('\n')}
`;
}

// ---------- 唯讀鏡像 ----------
const HEADER = '<!-- 由 Triune Tool 協調器自動產生，請勿手動修改；正本在 Triune Tool\\hub\\tri.db -->\n';
const cell = (s) => String(s ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, '<br>');

export function renderTasks(projectId) {
  const tasks = q.all('SELECT * FROM tasks WHERE project_id = ? ORDER BY task_id', projectId);
  const locks = q.all('SELECT * FROM locks');
  const lines = [HEADER, `# ${projectId} 工單狀態`, '', `更新時間：${now()}`, ''];
  if (!tasks.length) lines.push('（尚未建立工單）');
  else {
    lines.push('| 工單 | 名稱 | 製作 | 驗收（主／備） | 前置 | 進度 | 版本有效性 | 執行健康 | 目前 attempt | 已核准 attempt |',
      '|---|---|---|---|---|---|---|---|---|---|');
    for (const t of tasks) {
      lines.push(`| ${t.task_id} | ${cell(t.title)} | ${t.maker} | ${JSON.parse(t.checkers).join('／')} | ${JSON.parse(t.deps).join(', ') || '—'} | ${t.status} | ${t.validity} | ${t.health} | ${t.attempt || '—'} | ${t.approved_attempt || '—'} |`);
    }
  }
  lines.push('', '## 獨占資源鎖', '');
  if (!locks.length) lines.push('（目前沒有人持有）');
  else for (const l of locks) lines.push(`- ${l.app}：${l.holder}（${l.project_id}/${l.task_id} a${l.attempt}，${l.acquired_at} 起）`);
  const blockers = q.all(`SELECT b.* FROM blockers b JOIN meetings m ON m.id = b.meeting_id
    WHERE m.project_id = ? AND b.status = 'OPEN' AND (m.round >= 2 OR m.status = 'CLOSED')
    ORDER BY b.created_at`, projectId);
  lines.push('', '## 未決 blocker（只有使用者能解除）', '');
  if (!blockers.length) lines.push('（無）');
  else for (const b of blockers) lines.push(`- ${b.id}［${b.severity}］${b.slot}：${cell(b.text)}（會議 ${b.meeting_id}）`);
  writeFileAtomic(path.join(hubDir(projectId), 'TASKS.md'), `${lines.join('\n')}\n`);
}
