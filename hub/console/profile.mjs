// 用戶設定：使用者自己取的稱呼（三位 AI 會用這個名字稱呼你）。存在 hub/rooms/_profile.json。
import fs from 'node:fs';
import path from 'node:path';
import { HUB } from '../lib/util.mjs';

const FILE = path.join(HUB, 'rooms', '_profile.json');
const DEFAULT_NAME = 'ADMIN';
// 不能取成三位 AI 或系統的名字，不然對話裡分不清是誰在說話。
const RESERVED = /^(claude|codex|gpt|chatgpt|openai|anti|antigravity|gemini|google|anthropic|系統|system|ai)$/i;
let cache = null;

function load() {
  if (!cache) { try { cache = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch { cache = {}; } }
  return cache;
}
export function userName() { return (load().name || '').trim() || DEFAULT_NAME; }
export function profile() { return { name: userName(), custom: Boolean((load().name || '').trim()) }; }
export function setUserName(name) {
  const n = String(name ?? '').replace(/[\r\n\t]/g, ' ').trim();
  if (n.length > 20) throw new Error('名稱最多 20 個字');
  if (/[<>{}【】`]/.test(n)) throw new Error('名稱不能有 < > { } 【 】 ` 這些符號');
  if (RESERVED.test(n.replace(/\s+/g, ''))) throw new Error('名稱不能跟三位 AI 或「系統」一樣，不然對話裡會分不清是誰在說話');
  const p = { ...load(), name: n };
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify(p, null, 2));
  cache = p;
  return profile();
}
