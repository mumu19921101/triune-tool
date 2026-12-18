// 測試用假代理：讀 briefing.md，依派工單類型寫出 reply.json。不呼叫任何模型。
// 環境變數：FAKE_FAIL=slot1,slot2（這些席位不回覆）、FAKE_BAD=slot（回覆格式錯）、
//           FAKE_VERDICT=fail、FAKE_CONTENT=字串（製作產出的內容）、FAKE_USE=逗號分隔（只宣告用到這些輸入）
import fs from 'node:fs';
import path from 'node:path';

const [slot, dir] = process.argv.slice(2);
const list = (v) => (v ? v.split(',').filter(Boolean) : []);
if (list(process.env.FAKE_FAIL).includes(slot)) process.exit(0);
if (process.env.FAKE_SLEEP) await new Promise((r) => setTimeout(r, Number(process.env.FAKE_SLEEP) * 1000));
const b = fs.readFileSync(path.join(dir, 'briefing.md'), 'utf8');
const write = (obj) => fs.writeFileSync(path.join(dir, 'reply.json'), JSON.stringify(obj, null, 2));
if (list(process.env.FAKE_BAD).includes(slot)) { fs.writeFileSync(path.join(dir, 'reply.json'), '{ 這不是 JSON'); process.exit(0); }

if (b.includes('# Triune Tool 徵詢建議')) write({ summary: `${slot} 建議`, suggestions: [{ task: 'T1', who: 'claude', why: '文案' }], plan: '先 T1', risks: [] });
else if (b.includes('# 席位測試')) write({ seat: slot, received: true, can_write_without_approval: true, note: `${slot} fake` });
else if (b.includes('第 1 輪・獨立作答')) {
  write({ proposal: `${slot} 的提案：SECRET-${slot}`, unique_condition: `${slot} 獨有條件`,
    blockers: process.env.FAKE_BLOCKER === slot ? [{ severity: 'blocker', text: `${slot} 認為缺授權紀錄` }] : [] });
} else if (b.includes('第 2 輪・具名互評')) {
  const r1 = [...b.matchAll(/### (M\d+-v\d+-r1-(\w+))/g)].filter((m) => m[2] !== slot).map((m) => m[1]);
  const r2 = [...b.matchAll(/### (M\d+-v\d+-r2-(\w+))/g)].filter((m) => m[2] !== slot).map((m) => m[1]);
  write({ reply_to: r2.length ? [r2[r2.length - 1], r1[0]] : [r1[0]], checked: '格式與可行性',
    position: '部分同意', change_or_reason: `${slot} 要求補上交付規格`, blockers: [], body: '' });
} else if (b.includes('工單派工單（製作）')) {
  const inputs = [...b.matchAll(/^- (_inputs\/\S+)$/gm)].map((m) => m[1]);
  const name = (b.match(/產出檔名：(\S+?)_<內容>/) || [])[1] || 'out';
  fs.writeFileSync(path.join(dir, `${name}_main_v01.txt`), process.env.FAKE_CONTENT || `${slot} 產出`);
  const use = list(process.env.FAKE_USE);
  write({ summary: `${slot} 完成`, files: [`${name}_main_v01.txt`],
    used_inputs: use.length ? inputs.filter((i) => use.some((u) => i.includes(u))) : inputs,
    selfcheck: ['檔案存在'], open_issues: [] });
} else if (b.includes('工單派工單（驗收）')) {
  fs.writeFileSync(path.join(dir, 'check_report.md'), `${slot} 驗收報告`);
  write({ verdict: process.env.FAKE_VERDICT || 'pass', checked: ['逐項核對'], evidence: ['check_report.md'], notes: process.env.FAKE_VERDICT === 'fail' ? '請修改' : '' });
}
