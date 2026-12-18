// 右欄「額度・設定」用的區塊：三位的剩餘額度、提醒、遠端裝置（配對與停用）。
// 狀態一律「顏色＋符號＋文字」三重表示。
import { h, SEAT, ago, armed, post, api, clockAt } from './lib.js';

const pctTone = (p) => (p < 10 ? 'red' : p < 20 ? 'amber' : 'green');
const resetAt = (iso) => (iso ? `${clockAt(iso)} 重置` : '');

// ---------- 右欄：三席 ----------
async function refreshUsage(slot, btn, toast) {
  btn.disabled = true; btn.textContent = '讀取中…';
  try { await post('/api/usage/refresh', { slot }); toast(`${SEAT[slot]} 額度已更新`); } catch (e) { toast(e.message, true); }
  document.dispatchEvent(new Event('tri:refresh'));
}
export function usageBlock(slot, u, toast) {
  const btn = h('button', { class: 'refresh', title: '重新讀取這一席的額度' }, '↻ 更新');
  btn.onclick = () => refreshUsage(slot, btn, toast);
  const wins = (u?.windows || []).map((w) => h('div', { class: 'win' },
    h('span', { class: 'wl', text: w.label }), h('span', { class: 'wbar' }, h('i', { class: pctTone(w.remaining), style: `width:${w.remaining}%` })),
    h('b', { class: pctTone(w.remaining), text: `${w.remaining}%` }), h('small', { text: resetAt(w.resets_at) })));
  return h('div', { class: 'wins' },
    h('div', { class: 'whead' }, h('span', { text: `剩餘額度${u?.plan ? `（${u.plan}）` : ''}${u?.updated_at ? `・${ago(u.updated_at)}更新` : ''}` }), btn),
    ...(wins.length ? wins : [h('div', { class: 'small', text: u?.note || '讀取中…' })]));
}

// 右欄「額度・設定」的下半部：提醒、遠端裝置、專案資料夾、紅線（收起來，要看再點開）。
export function renderEnv(el, s, notify) {
  const ns = notify.state();
  const ios = /iPhone|iPad/.test(navigator.userAgent);
  el.replaceChildren(
    h('div', { class: 'sec' }, h('h4', { text: '提醒' }),
      h('div', { class: 'kv' }, h('span', { text: '桌面通知' }), h('span', {},
        ns === 'granted' ? '已開啟：AI 回答完、而你沒在看那個視窗時，會跳通知。' : ns === 'denied' ? '瀏覽器封鎖了通知，請在網址列左邊的設定打開。' : ns === 'unsupported' ? (ios ? 'iPhone／iPad 要先用 Safari 的「加入主畫面」，再從主畫面的圖示打開，才收得到通知。' : '這個瀏覽器不支援通知。') : 'AI 回答完會跳通知，切到別的視窗也不會錯過。',
        ns === 'default' ? h('button', { class: 'file', onclick: () => notify.ask() }, '開啟桌面通知') : null))),
    remoteBox(),
    h('div', { class: 'sec' }, h('h4', { text: '專案資料夾' }), h('div', { class: 'path', text: s.folder || '' })),
    h('details', { class: 'sec' }, h('summary', { text: '紅線（任何人都不能越過）' }),
      h('ul', { class: 'rules' },
        h('li', { text: '零額外花費；不呼叫付費生成。' }),
        h('li', { text: '對外寄送、發佈、上傳只能你本人做。' }),
        h('li', { text: '不刪 01_raw 與已核准的檔案。' }),
        h('li', { text: '改設定要你核准；不碰密碼與 API 金鑰。' }),
        h('li', { text: '工作一律由你分派，三方只給建議。' }))));
}

// ---------- 遠端裝置（Tailscale） ----------
// 這一塊自己定時更新，環境分頁重畫時沿用同一個元素，配對碼不會消失。
const RB = { el: null, who: null, data: null, code: null, at: 0, busy: false };
async function loadRemote() {
  if (RB.busy || Date.now() - RB.at < 10000) return; RB.busy = true;
  try {
    RB.who = await api('/api/remote/whoami');
    if (!RB.who.remote) RB.data = await api('/api/remote/devices');
  } catch {} finally { RB.at = Date.now(); RB.busy = false; drawRemote(); }
}
function remoteBox() {
  if (!RB.el) RB.el = h('div', { class: 'sec', id: 'remoteBox' });
  loadRemote(); drawRemote();
  return RB.el;
}
function drawRemote() {
  const el = RB.el; if (!el) return;
  const who = RB.who; const d = RB.data;
  const title = h('h4', { text: '遠端裝置（手機、平板、其他電腦）' });
  if (!who) return el.replaceChildren(title, h('div', { class: 'small muted', text: '讀取中…' }));
  if (who.remote) {
    const out = h('button', { class: 'file' });
    armed(out, '登出這台裝置', '再按一次登出（之後要重新配對）', async () => { await post('/api/remote/logout'); location.href = '/pair'; });
    return el.replaceChildren(title,
      h('div', { class: 'small' }, h('span', { class: 'remotetag', text: `遠端：${who.device?.name || ''}` })),
      h('div', { class: 'small', text: '遠端可以聊天、派工、看檔案、開放資料夾。永久刪除和裝置管理要回到主機電腦上操作；寄信、發佈、上傳一律只能你本人做。' }), out);
  }
  const ts = d?.tailscale || who.tailscale || {};
  const stage = ts.stage || 'not_installed';
  const order = ['not_installed', 'not_running', 'no_serve', 'ready'];
  const at = order.indexOf(stage);
  const paired = (d?.devices || []).length > 0;
  const STEPS = [
    ['安裝 Tailscale', '到 tailscale.com 下載 Windows 版安裝（步驟在 Triune Tool 資料夾裡的「遠端連線說明.md」）。'],
    ['登入 Tailscale', '點右下角 Tailscale 圖示 → Log in，用你的帳號登入。'],
    ['開啟遠端入口', '在 Tailscale 管理頁開啟 HTTPS Certificates，再跟 Claude 說「Tailscale 裝好了」，由 Claude 幫你開。'],
    ['配對裝置', '在手機打開下面的網址，輸入這裡產生的配對碼。'],
  ];
  const stepState = (i) => (i < 3 ? (at > i ? 'done' : at === i ? 'now' : 'todo') : (at < 3 ? 'todo' : paired ? 'done' : 'now'));
  const steps = h('ol', { class: 'rsteps' }, ...STEPS.map(([t, how], i) => { const st = stepState(i);
    return h('li', { class: st }, h('b', { text: `${st === 'done' ? '✓' : st === 'now' ? '→' : '・'} ${t}` }), st === 'now' ? h('div', { class: 'small', text: how }) : null); }));
  const refresh = h('button', { class: 'file' }, '重新檢查');
  refresh.onclick = async () => { refresh.disabled = true; try { RB.data = await api('/api/remote/devices?force=1'); } catch {} refresh.disabled = false; drawRemote(); };
  const status = `服務主機：這台電腦（${ts.host || '—'}）`;
  const copy = ts.url && stage === 'ready' ? h('button', { class: 'file', onclick: async () => { try { await navigator.clipboard.writeText(ts.url); copy.textContent = '已複製'; } catch { copy.textContent = '請手動選取網址'; } } }, '複製網址') : null;
  const codeBtn = h('button', { class: 'file' }, '產生配對碼');
  codeBtn.onclick = async () => { try { RB.code = await post('/api/remote/code'); drawRemote(); } catch (e) { RB.code = { error: e.message }; drawRemote(); } };
  const code = RB.code && !RB.code.error && Date.parse(RB.code.expires_at) > Date.now()
    ? h('div', {}, h('div', { class: 'paircode', text: RB.code.code }), h('div', { class: 'small muted', text: `在要配對的裝置打開遠端網址輸入這組數字；${clockAt(RB.code.expires_at)} 前有效，只能用一次。` }))
    : RB.code?.error ? h('div', { class: 'small', text: RB.code.error }) : null;
  const devs = (d?.devices || []).map((x) => {
    const b = h('button', { class: 'file' });
    armed(b, '停用', '再按一次停用', async () => { await post('/api/remote/revoke', { id: x.id }); RB.at = 0; loadRemote(); });
    return h('li', {}, h('span', { class: 'grow', text: `${x.name}・最後連線 ${ago(x.last_seen)}` }), b);
  });
  const ACT = { 'r/send': '傳訊息', 'r/upload': '上傳檔案', 'r/stop': '停止回答', 'r/settings': '改設定', 'r/model': '換模型', 'r/dirs/add': '開放資料夾', 'r/dirs/remove': '移除資料夾', 'r/project': '建立專案', 'r/project/trash': '刪除專案', 'r/project/restore': '還原專案', 'r/main/trash': '刪除主控', 'r/main/restore': '還原主控', 'r/memory': '改記憶', 'r/profile': '改名稱', 'remote/pair': '配對', 'remote/logout': '登出' };
  const log = (d?.log || []).filter((l) => l.id).slice(0, 8).map((l) => { const k = l.path.replace('/api/', '');
    return h('li', { text: `${clockAt(l.at)} ${l.device}：${l.method === 'BLOCKED' ? `想${ACT[k] || k}，被擋下` : `${ACT[k] || k}${l.summary && l.summary !== '配對成功' ? `（${l.summary}）` : ''}`}` }); });
  el.replaceChildren(...[title,
    h('div', { class: 'small muted', text: status }), steps,
    stage === 'ready' ? h('div', { class: 'small' }, h('div', { class: 'path', text: ts.url }), copy) : null,
    stage === 'ready' ? h('div', { class: 'small muted', text: '手機、平板、Mac 也要裝 Tailscale 並登入同一個帳號，再用瀏覽器打開這個網址。第一次要輸入配對碼。' }) : null,
    refresh, stage === 'ready' ? codeBtn : null, stage === 'ready' ? code : null,
    h('div', { class: 'small', style: 'margin-top:8px', text: devs.length ? `已配對 ${devs.length} 台：` : '還沒有配對的裝置。' }),
    devs.length ? h('ul', { class: 'devlist' }, ...devs) : null,
    log.length ? h('div', { class: 'small', style: 'margin-top:6px', text: '最近的遠端操作：' }) : null,
    log.length ? h('ul', { class: 'rlog' }, ...log) : null].filter(Boolean));
}
