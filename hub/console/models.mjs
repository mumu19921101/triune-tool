// 三位的模型與推理強度：清單從各自的程式讀（不寫死），使用者選的存在 hub/rooms/_models.json（全部專案共用）。
// - GPT：讀 Codex 自己維護的模型快取（~/.codex/models_cache.json），每個模型附有它支援的強度；預設值讀 config.toml。不讀 auth.json。
// - Anti：執行 `agy models` 取得清單；強度寫在型號裡（例如 Gemini 4 Neon (High)），依名稱分組成「模型＋強度」。
//   沒指定模型時，回答完從 agy 的 cli.log 讀它實際用的模型。不讀 hub_*.json。
// - Claude：CLI 沒有列模型的指令，用官方別名（fable／opus／sonnet／haiku），別名會自動指向該系列最新版；
//   強度清單從 `claude --help` 的 --effort 說明讀出來。每次回覆後記下實際用到的完整型號。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HUB, ensureDir, writeFileAtomic } from '../lib/util.mjs';
import { resolveAgyExe, resolveClaude } from '../lib/dispatch.mjs';

const FILE = path.join(HUB, 'rooms', '_models.json');
const SEATS = ['claude', 'codex', 'antigravity'];
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const EFFORT_ZH = { none: '不思考', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '很高', max: '最高', ultra: '極限', persistent: '持續' };
const effortLabel = (e) => EFFORT_ZH[e] || e;
// 型號顯示成好讀的名字，不寫死：claude-opus-5-5 → Opus 5.5；其他型號照原名。新型號出來不用改程式。
export function prettyModel(id) {
  if (!id) return '';
  const m = String(id).replace(/\[.*?\]$/, '').match(/^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/);
  if (/^[a-z]+$/.test(id)) return id[0].toUpperCase() + id.slice(1);
  return m ? `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? `.${m[3]}` : ''}` : String(id);
}
// Anti 的型號名「Gemini 4 Neon (High)」→「Gemini 4 Neon 高」（不顯示括號）。
const antiName = (label) => { const m = String(label).match(/^(.*?)\s*\(([^)]+)\)\s*$/); const lv = m?.[2].toLowerCase().replace(/\s+/g, ''); return m && EFFORT_ZH[lv] ? `${m[1]} ${EFFORT_ZH[lv]}` : label; };
// 沒選強度時用「中間值」：程式支援 medium 就用 medium，不然取清單正中間那個。
function midEffort(list) { const ids = (list || []).map((x) => x.id || x); if (!ids.length) return 'medium'; return ids.includes('medium') ? 'medium' : ids[Math.floor((ids.length - 1) / 2)]; }
export function defaultEffort(seat) {
  if (seat === 'codex') { const c = cache.data?.codex || codexList(); const m = c.options.find((o) => o.id === (modelState().choice.codex || c.default)); return midEffort(m?.efforts); }
  return midEffort(cache.data?.[seat]?.efforts);
}
// 預設模型實際是哪一個（顯示用）。
export function defaultName(seat) {
  const s = modelState();
  if (seat === 'claude') return prettyModel(s.last.claude) || 'Claude';
  if (seat === 'antigravity') return antiName(s.last.antigravity_default || '') || 'Anti';
  const c = cache.data?.codex || codexList(); return c.options.find((o) => o.id === c.default)?.label || c.default || 'GPT';
}

export function modelState() {
  const j = readJson(FILE, {});
  return { choice: { claude: '', codex: '', antigravity: '', ...(j.choice || {}) }, effort: { claude: '', codex: '', antigravity: '', ...(j.effort || {}) }, last: { ...(j.last || {}) } };
}
function saveState(s) { ensureDir(path.dirname(FILE)); writeFileAtomic(FILE, JSON.stringify(s, null, 2)); }
export function chosenModel(seat) { return modelState().choice[seat] || ''; }
// 這次呼叫要用的強度：GPT 的強度要是該模型支援的才傳，不支援就交給它自己的預設。
export function chosenEffort(seat) {
  const s = modelState(); const e = s.effort[seat] || defaultEffort(seat);
  if (!e) return '';
  // Anti：型號本身帶強度（例如 gemini-4-neon-high）時不另外傳；預設模型或沒分強度的模型才用 --effort。
  if (seat === 'antigravity') return cache.data?.antigravity?.options.some((f) => f.efforts.some((x) => x.model === s.choice.antigravity)) ? '' : e;
  if (seat === 'codex') {
    const c = codexList(); const m = c.options.find((o) => o.id === (s.choice.codex || c.default));
    if (m && m.efforts.length && !m.efforts.some((x) => x.id === e)) return '';
  }
  return e;
}
export function setModel(seat, model, effort) {
  if (!SEATS.includes(seat)) throw new Error('不認得的席位');
  model = String(model || '').trim(); effort = String(effort || '').trim().toLowerCase();
  if (model && !/^[A-Za-z0-9][\w.\-:[\]/]{0,79}$/.test(model)) throw new Error('模型名稱只能有英數字、點、橫線');
  if (effort && !/^[a-z]{2,15}$/.test(effort)) throw new Error('強度名稱不對');
  const s = modelState(); s.choice[seat] = model; s.effort[seat] = effort; saveState(s); return s;
}
// key 可以是席位，或 antigravity_default（Anti 沒指定模型時實際用的，從它的紀錄檔讀）。
export function noteUsed(key, model) {
  if (!model) return;
  const s = modelState(); const fam = key === 'claude' ? String(model).match(/^claude-([a-z]+)-/)?.[1] : null;
  if (s.last[key] === model && (!fam || s.last[`claude:${fam}`] === model)) return;
  s.last[key] = model; if (fam) s.last[`claude:${fam}`] = model; saveState(s);
}

// ---------- 讀清單 ----------
function codexHome() { return process.env.CODEX_HOME || path.join(os.homedir(), '.codex'); }
function codexList() {
  const j = readJson(path.join(codexHome(), 'models_cache.json'), {});
  const options = (Array.isArray(j.models) ? j.models : []).filter((m) => m && m.slug && m.visibility !== 'hide')
    .map((m) => ({ id: m.slug, label: m.display_name || m.slug, defaultEffort: m.default_reasoning_level || '',
      efforts: (m.supported_reasoning_levels || []).map((x) => (typeof x === 'string' ? x : x.effort)).filter(Boolean).map((e) => ({ id: e, label: effortLabel(e) })) }));
  let def = ''; let defEffort = '';
  try { const t = fs.readFileSync(path.join(codexHome(), 'config.toml'), 'utf8'); def = t.match(/^\s*model\s*=\s*"([^"]+)"/m)?.[1] || ''; defEffort = t.match(/^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m)?.[1] || ''; } catch {}
  return { options, default: def, defaultEffort: defEffort, source: options.length ? 'Codex 的模型清單' : '讀不到 Codex 的模型清單' };
}
export function agyDefault() {
  const f = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'cli.log');
  try {
    const st = fs.statSync(f); const n = Math.min(st.size, 2_000_000); const buf = Buffer.alloc(n);
    const fd = fs.openSync(f, 'r'); fs.readSync(fd, buf, 0, n, st.size - n); fs.closeSync(fd);
    return [...buf.toString('utf8').matchAll(/selected model override to backend: label="([^"]+)"/g)].at(-1)?.[1] || '';
  } catch { return ''; }
}
function runOut(exe, args, ms = 30000) {
  return new Promise((resolve) => {
    let child; try { child = spawn(exe, args, { windowsHide: true }); } catch { resolve(''); return; }
    let out = ''; child.stdout.on('data', (d) => { out += d; }); child.stderr.on('data', (d) => { out += d; });
    const t = setTimeout(() => child.kill(), ms);
    child.on('close', () => { clearTimeout(t); resolve(out); }); child.on('error', () => { clearTimeout(t); resolve(out); });
  });
}
// Anti 的型號：「Gemini 4 Neon (High)」→ 模型「Gemini 4 Neon」＋強度 high。括號裡不是強度的（例如 Orchestrator (Neon)）就是獨立模型。
async function agyList() {
  let exe; try { exe = resolveAgyExe(); } catch { return { options: [], default: '', source: '找不到 Anti 的程式' }; }
  const [out, help] = await Promise.all([runOut(exe, ['models']), runOut(exe, ['--help'])]);
  // 強度清單（給預設模型和沒分強度的模型用）：從 agy --help 的 --effort 說明讀，例如 (none|low|medium|high|xhigh|max)。
  const em = help.slice(help.indexOf('--effort')).slice(0, 300).match(/\(([a-z]+(?:\|[a-z]+)+)\)/);
  const efforts = (em?.[1].split('|') || []).map((e) => ({ id: e, label: effortLabel(e) }));
  const raw = out.split(/\r?\n/).map((l) => l.split('\t')).filter((p) => p.length >= 2 && /^[\w.-]+$/.test(p[0].trim())).map((p) => ({ id: p[0].trim(), label: p[1].trim() }));
  const fams = new Map();
  for (const r of raw) {
    const m = r.label.match(/^(.*?)\s*\(([^)]+)\)\s*$/); const lv = m?.[2].toLowerCase().replace(/\s+/g, '');
    if (m && EFFORT_ZH[lv]) {
      const key = `fam:${m[1]}`; if (!fams.has(key)) fams.set(key, { id: key, label: m[1], efforts: [] });
      fams.get(key).efforts.push({ id: lv, label: effortLabel(lv), model: r.id, modelLabel: r.label });
    } else fams.set(r.id, { id: r.id, label: r.label, efforts: [] });
  }
  const order = Object.keys(EFFORT_ZH);
  for (const f of fams.values()) f.efforts.sort((a, b) => order.indexOf(a.id) - order.indexOf(b.id));
  return { options: [...fams.values()], raw, efforts, default: modelState().last.antigravity_default || '', source: `${raw.length ? 'Anti 的 agy models' : '讀不到 Anti 的模型清單'}${efforts.length ? '；強度讀自 agy --help' : ''}` };
}
async function claudeList() {
  // 別名會自動指向該系列最新版；用過之後顯示實際版本（例如 Opus 5.5）。
  const last = modelState().last;
  const options = ['fable', 'opus', 'sonnet', 'haiku'].map((id) => ({ id, label: prettyModel(last[`claude:${id}`] || (String(last.claude).includes(`-${id}-`) ? last.claude : '')) || `${id[0].toUpperCase()}${id.slice(1)}` }));
  let efforts = []; let exe = '';
  try { exe = resolveClaude(); } catch {}
  if (exe) {
    const help = await runOut(exe, ['--help']);
    const m = help.slice(help.indexOf('--effort')).slice(0, 400).match(/\(([a-z]+(?:\s*,\s*[a-z]+)+)\)/);
    efforts = (m?.[1].split(',') || []).map((x) => x.trim()).filter(Boolean).map((e) => ({ id: e, label: effortLabel(e) }));
  }
  for (const o of options) o.efforts = efforts;
  return { options, default: '', defaultEffort: '', efforts, source: `Claude 官方別名（自動跟上最新版）${efforts.length ? '；強度讀自 claude --help' : ''}` };
}

let cache = { t: 0, data: null };
export async function catalog(force = false) {
  if (!force && cache.data && Date.now() - cache.t < 10 * 60 * 1000) return withState(cache.data);
  const [claude, codex, antigravity] = await Promise.all([claudeList(), codexList(), agyList()]);
  cache = { t: Date.now(), data: { claude, codex, antigravity } }; return withState(cache.data);
}
function withState(data) { const s = modelState(); return { seats: data, choice: s.choice, effort: s.effort, last: s.last,
  defName: Object.fromEntries(SEATS.map((k) => [k, defaultName(k)])), defEffort: Object.fromEntries(SEATS.map((k) => [k, defaultEffort(k)])) }; }

// 顯示用的短名字：「模型 強度」，例如「Opus 5.5 中」。沒選模型就顯示預設模型實際是哪一個。
export function labelOf(seat) {
  const s = modelState(); const c = s.choice[seat]; const list = cache.data?.[seat];
  const e = chosenEffort(seat); const eff = e ? ` ${EFFORT_ZH[e] || e}` : '';
  if (seat === 'antigravity') return c ? `${antiName(list?.raw?.find((o) => o.id === c)?.label || c)}${eff}` : `${defaultName(seat)}${eff}`;
  if (seat === 'claude') return `${c ? (prettyModel(s.last[`claude:${c}`] || (String(s.last.claude).includes(`-${c}-`) ? s.last.claude : '')) || list?.options.find((o) => o.id === c)?.label || c) : defaultName(seat)}${eff}`;
  return `${c ? (list?.options.find((o) => o.id === c)?.label || c) : defaultName(seat)}${eff}`;
}
