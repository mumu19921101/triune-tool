// 任務標籤：放在派工第一句與 briefing.md 第一行，讓 Codex／Antigravity 自己的紀錄清單也能認出是哪件任務，
// 控制台的任務卡顯示同一個標籤，兩邊可以互查。
export function taskTag({ projectId, refKind, refId, id }) {
  const [ref, a, who] = String(refId || '').split('/');
  const ver = a && /^a\d+$/.test(a) ? `第${Number(a.slice(1))}版` : '';
  const what = refKind === 'review' ? '驗收' : refKind === 'advice' ? '徵詢' : refKind === 'meeting' ? '會議' : '製作';
  return `【Triune Tool｜${projectId}｜${ref} ${what}${ver ? `｜${ver}` : ''}｜${id}】`;
}
