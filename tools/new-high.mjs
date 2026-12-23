// 52주 신고가 전략(api/_newhigh.js)을 과거 일봉으로 다시 시험하고, 해마다 쓸 50종목 목록을 만들어요. 이 컴퓨터에서만 돌아요.
//   node tools/new-high.mjs          시험(자동매매와 같은 규칙 함수로 계산, 몇 초)
//   node tools/new-high.mjs --pool   목록 api/_newhigh-pool.js 다시 만들기(해마다 1월에)
// 목록은 "넓은 후보"(lab/pool.mjs) 중 그해가 시작되기 전 60거래일 동안 거래대금이 많던 50개예요. 상장 폐지된 회사는 기록이 없어 빠져서 조금 좋게 나올 수 있어요.
import fs from 'node:fs';
import { loadDailyBars } from './lab/data.mjs';
import { yearUniverse } from './lab/checks.mjs';
import { FIXED_UNIVERSE, INVERSE_ETF } from '../api/_universe.js';

const { bars } = await loadDailyBars({}), idx = bars.IDX, stocks = {};
Object.keys(bars).filter((s) => s !== 'IDX' && s !== INVERSE_ETF.symbol && s !== '252670').forEach((s) => { stocks[s] = bars[s]; });
const last = idx[idx.length - 1].date;

if (process.argv.includes('--pool')) {
  // 다음 해 목록도 지금까지의 기록으로 미리 만들어 둬요(새해 첫날에 비어 있지 않게). 1월에 다시 돌리면 정확한 값으로 바뀌어요.
  const years = {}, names = {}, fixed = new Set(FIXED_UNIVERSE.map((u) => u.symbol));
  for (let y = 2018; y <= Number(last.slice(0, 4)) + 1; y++) years[y] = yearUniverse(stocks, y);
  if (Object.values(years).some((l) => l.length !== 50)) throw new Error('50종목을 채우지 못한 해가 있어요. 목록을 바꾸지 않고 멈춰요.');
  for (const s of [...new Set(Object.values(years).flat())].filter((x) => !fixed.has(x)).sort()) {
    const r = await fetch(`https://m.stock.naver.com/api/stock/${s}/basic`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
    names[s] = r.ok ? (await r.json()).stockName || s : s;
  }
  fs.writeFileSync(new URL('../api/_newhigh-pool.js', import.meta.url),
    '// /api/_newhigh-pool.js — tools/new-high.mjs --pool이 만든 파일이에요. 손으로 고치지 마세요.\n' +
    '// 52주 신고가 전략이 해마다 고를 수 있는 50종목(그해가 시작되기 전 60거래일 평균 거래대금 순). names는 고정 50종목 밖의 이름이에요.\n' +
    `export const NEW_HIGH_POOL = {\n madeTo: '${last}',\n years: {\n${Object.keys(years).map((y) => `  ${y}: ${JSON.stringify(years[y])}`).join(',\n')}\n },\n names: ${JSON.stringify(names)}\n};\n`);
  console.log(last + '까지로 만들었어요. 해:', Object.keys(years).join(', '), '· 고정 50종목 밖:', Object.keys(names).length);
  process.exit(0);
}

const { prepareData, simulateStrategy } = await import('../api/_strategy-sim.js');
const { newHighPlans } = await import('../api/_newhigh.js');
const data = prepareData(stocks, idx), plan = newHighPlans(stocks, data.allDates), f = (x) => (x >= 0 ? '+' : '') + x.toFixed(1);
// 지갑의 30%만 쓰는 전략이라, "1천만원 지갑이 얼마나 늘었나"와 "이 전략이 맡은 300만원 기준"을 같이 봐요.
const run = (from, to, risk) => simulateStrategy('new-high', data, data.allDates.filter((d) => d >= from && d <= to), { newHighPlan: plan, keepTrades: 'all', riskOverrides: risk ? { 'new-high': risk } : null });
const row = (name, r) => console.log(name.padEnd(22), `지갑 ${f(r.totalReturnPct)}% (가장 크게 빠진 폭 ${f(r.maxDrawdownPct)}%) · 맡은 돈 기준 ${f(r.totalReturnPct / 0.3)}% · 매매 ${r.trades.length}번`);
row('2018-04~2025-08', run('20180401', '20250831'));
row('최근 2025-09-24~', run('20250924', last)); row('  앞 ~2026-04', run('20250924', '20260430')); row('  뒤 2026-05~', run('20260501', last));
for (let y = 2018; y <= Number(last.slice(0, 4)); y++) row(String(y), run(y + '0101', y + '1231'));
