// 외국인·기관의 지난 매매 기록을 받아 시험대용으로 모아요(이 PC에서 실행, 사이트엔 아무것도 올리지 않아요).
//   node tools/flow-sync.mjs            ← 고정 50종목, 2017년부터. 다시 돌리면 새 날짜만 받아요
//   node tools/flow-sync.mjs --wide     ← 넓은 후보(해마다 실제로 컸던 회사로 시험할 때)까지
// 증권사 키는 서버에만 있어서 사이트(backtest.js?mode=flow-history)를 거쳐요. 열쇠는 tools/toss.env의 LEDGER_UPLOAD_KEY.
import fs from 'node:fs';
import { FIXED_UNIVERSE } from '../api/_universe.js';
import { POOL } from './lab/pool.mjs';

const DIR = new URL('.lab-data/', import.meta.url), FILE = new URL('flow.json', DIR), FROM = '20170101';
const env = Object.fromEntries(fs.readFileSync(new URL('toss.env', import.meta.url), 'utf8').split(/\r?\n/).map((l) => /^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(l)).filter(Boolean).map((m) => [m[1], m[2]]));
if (!env.LEDGER_UPLOAD_KEY) { console.error('tools/toss.env에 LEDGER_UPLOAD_KEY가 없어요.'); process.exit(1); }
const only = (process.argv.find((a) => a.startsWith('--symbols=')) || '').split('=')[1];
const wide = process.argv.includes('--wide') ? POOL.map((p) => (typeof p === 'string' ? p : p.symbol || p[0])) : [];
const syms = only ? only.split(',') : [...new Set([...FIXED_UNIVERSE.map((u) => u.symbol), ...wide])].filter((s) => /^\d{6}$/.test(s));
const book = fs.existsSync(FILE) ? JSON.parse(fs.readFileSync(FILE)) : {}; // { 종목: { done, rows: [[날짜, 외국인, 기관, 개인, 연기금, 종가], …] } }
const save = () => { fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(book)); };
const get = async (sym, from, to) => {
  const r = await fetch(`${env.LEDGER_URL || 'https://ledger-invest.vercel.app'}/api/backtest?mode=flow-history&sym=${sym}&from=${from}${to ? '&to=' + to : ''}`, { headers: { 'x-ledger-key': env.LEDGER_UPLOAD_KEY }, signal: AbortSignal.timeout(290_000) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.ok) throw new Error(`${r.status} ${j.error || ''}`);
  return j;
};
let at = 0, bad = 0;
async function worker() { // 두 종목씩만: 증권사의 1초당 요청 한도를 넘지 않게
  while (at < syms.length) {
    const sym = syms[at++], b = (book[sym] = book[sym] || { done: false, rows: [] }), map = new Map(b.rows.map((r) => [r[0], r]));
    try {
      // 처음이면 끝까지, 끝까지 받은 적이 있으면 마지막 날부터만
      const from = b.done && b.rows.length ? b.rows[b.rows.length - 1][0] : FROM;
      let to = null, tries = 0;
      do {
        const j = await get(sym, from, to);
        j.rows.forEach((r) => map.set(r[0], r));
        if (j.error && ++tries > 3) throw new Error(j.error);
        to = j.next;
      } while (to);
      b.done = true;
    } catch (e) { bad++; console.log(sym, '실패:', e.message); }
    b.rows = [...map.values()].sort((x, y) => (x[0] < y[0] ? -1 : 1)); save();
    if (b.rows.length) console.log(`${at}/${syms.length}`, sym, b.rows.length + '일', b.rows[0][0], '~', b.rows[b.rows.length - 1][0]);
  }
}
await Promise.all([worker(), worker()]);
console.log(bad ? `${bad}종목을 못 받았어요. 다시 돌리면 이어서 받아요.` : '모두 받았어요.');
