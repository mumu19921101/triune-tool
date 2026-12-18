// 共用：存取碼、API、DOM 建構（一律用 textContent，代理輸出不會被當成網頁程式碼）。
export const SEAT = { claude: 'Claude', codex: 'Codex', antigravity: 'Antigravity', director: '你', system: '系統' };
export const INITIAL = { claude: 'C', codex: 'X', antigravity: 'A', director: '你', system: '·' };
// 頭像：三席用官方圖示（取自本機安裝的 App），你與系統用文字。
export function avatar(who, size = '') {
  if (['claude', 'codex', 'antigravity'].includes(who)) return h('img', { class: `avatar img ${size}`, src: `/v2/img/${who}.png`, alt: SEAT[who] });
  return h('div', { class: `avatar ${who} ${size}`, text: INITIAL[who] || '·' });
}

let token = '';
export function readToken() {
  const m = location.hash.match(/t=([0-9a-f]+)/);
  if (m) { token = m[1]; sessionStorage.setItem('tri_token', token); }
  else token = sessionStorage.getItem('tri_token') || '';
  return token;
}
export const getToken = () => token;

export async function api(path, opts = {}) {
  const res = await fetch(path, { ...opts, headers: { 'X-Tri-Token': token, 'X-Requested-With': 'tri', 'Content-Type': 'application/json', ...(opts.headers || {}) } });
  const ct = res.headers.get('content-type') || '';
  const body = ct.includes('json') ? await res.json() : await res.blob();
  if (res.status === 401 && body?.pair) { location.href = '/pair'; }
  if (!res.ok) { const e = new Error(body?.error || res.statusText); e.status = res.status; e.body = body; throw e; }
  return body;
}
export const post = (path, data) => api(path, { method: 'POST', body: JSON.stringify(data || {}) });

export function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  return el;
}

export function ago(iso) {
  if (!iso) return '';
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  if (s < 60) return `${Math.round(s)} 秒前`;
  if (s < 3600) return `${Math.round(s / 60)} 分鐘前`;
  if (s < 86400) return `${Math.round(s / 3600)} 小時前`;
  return new Date(iso).toLocaleDateString('zh-TW');
}
// 時刻：今天只顯示時分，其他天加月日。
export function clockAt(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const t = d.toLocaleTimeString('zh-TW', { hour: '2-digit', minute: '2-digit', hour12: false });
  return new Date().toDateString() === d.toDateString() ? t : `${d.getMonth() + 1}/${d.getDate()} ${t}`;
}
export const fileUrl = (p) => `/api/file?path=${encodeURIComponent(p)}&t=${token}${/\.svg$/i.test(p) ? '&as=img' : ''}`;

// 兩次點擊才生效（例如停用遠端裝置）。
export function armed(btn, label, armedLabel, fn) {
  let t = null;
  btn.textContent = label;
  btn.onclick = async () => {
    if (!btn.classList.contains('arm')) {
      btn.classList.add('arm'); btn.textContent = armedLabel;
      t = setTimeout(() => { btn.classList.remove('arm'); btn.textContent = label; }, 4000);
      return;
    }
    clearTimeout(t); btn.classList.remove('arm'); btn.textContent = label;
    await fn();
  };
}

