// /api/_cycle.js
// 진화형(자동탐색)의 "사이클 지도"(2026-12-20): 시장 상황 4가지 × 업종 흐름 2가지 × 종목 모양 6가지로 칸을 나누고,
// 2018년부터의 기록에서 이익이 컸던 칸에 지금 들어와 있는 종목을 사요. _로 시작해서 Vercel 함수 개수에 안 잡혀요.
//
// 왜 이렇게 나눴나(2018~2026 일봉, 해마다 "그 전 기록만" 보고 고른 시험):
//  - 종목 모양만 보면 열흘 평균 +0.9%, 시장 상황까지 보면 +1.5%로 좋아졌어요.
//  - 업종 "이름"으로 나누면 좋아지지 않았어요(지난번 1등 업종이 다음번엔 자주 바뀌어요). 대신 "지금 시장보다 강한 업종인지"로 나누면
//    오르는 장에선 강한 업종의 강한 종목, 내리는 장에선 강한 업종의 급락 종목이 되풀이해서 좋았어요.
// 계산은 어제 종가까지만 보고, 자동매매와 백테스트가 같은 함수(cyclePicks)를 써요.
// 칸별 성적표(_cycle-table.js)는 tools/cycle-train.mjs가 만들어요. 해마다 1월에 다시 돌려요.

import { FIXED_UNIVERSE } from './_universe.js';
import { CYCLE_TABLE } from './_cycle-table.js';

export const CYCLE = { holdDays: 10, costPct: 0.35, minDays: 40, minT: 1.3, warmDays: 60 };

const GROUPS = {
  '반도체·전자': ['000660', '005930', '009150', '402340', '036930', '042700', '007660', '011070', '066570'],
  '2차전지': ['006400', '373220', '086520', '003670'],
  '자동차': ['005380', '012330', '000270', '307950'],
  '금융': ['105560', '086790', '055550', '316140', '032830', '000810'],
  '중공업·방산·전력': ['034020', '298040', '010120', '267260', '012450', '079550', '010140', '329180', '028050'],
  'IT·인터넷': ['064400', '018260', '035420', '352820', '277810'],
  '바이오': ['068270', '196170', '207940'],
  '소비·내수': ['278470', '033780', '003230', '017670', '003490', '180640'],
  '지주·소재': ['034730', '000150', '028260', '005490']
};
export const SECTOR_OF = Object.fromEntries(Object.entries(GROUPS).flatMap(([g, list]) => list.map((s) => [s, g])));

// 시장 상황 4가지: 코스피200이 60일 평균보다 위인지 × 최근 10거래일에 올랐는지(_bear.js bearTrendOf 값)
export const MARKET_STATES = { upRise: '오르는 중', upFall: '오르다 쉬는 중', downRise: '빠졌다가 회복 중', downFall: '내리는 중' };
export function marketState(trend) {
  if (!trend || typeof trend.vsMa !== 'number' || typeof trend.ret10 !== 'number') return null;
  return (trend.vsMa > 0 ? 'up' : 'down') + (trend.ret10 > 0 ? 'Rise' : 'Fall');
}

// 종목 모양 6가지(겹칠 수 있어요)
export const SHAPES = { strong: '최근 한 달 강한 종목', weak: '최근 한 달 약한 종목', drop: '어제 급락', jump: '어제 급등', high: '60일 최고가 근처', dip: '오르던 종목의 눌림' };

// 산 이유로 남길 글(예: "오르는 중 · 어제 급등 · 강한 업종")
export function cycleReason(cell) {
  const [shape, state, flow] = String(cell || '').split('|');
  return `${MARKET_STATES[state] || '?'} · ${SHAPES[shape] || '?'} · ${flow === 'S' ? '강한 업종' : '약한 업종'}`;
}

// 날짜 번호로 바로 찾는 종가표(한 번 만들어 다시 써요)
function closesOf(data) {
  if (data._cycleCloses) return data._cycleCloses;
  const at = new Map(data.allDates.map((d, i) => [d, i])), out = {};
  FIXED_UNIVERSE.forEach(({ symbol }) => {
    const row = out[symbol] = new Array(data.allDates.length).fill(null);
    if (data.maps[symbol]) data.maps[symbol].forEach((b, d) => { const i = at.get(d); if (i !== undefined) row[i] = b.close; });
  });
  data._cycleCloses = out;
  return out;
}

// i번째 날 종가까지 보고, 종목마다 어느 칸에 있는지. 반환 { state, rows:[{ symbol, sector, strongSector, cells }], sectors } 또는 null
export function cycleRows(data, i) {
  const state = marketState(data.bearTrendByDate && data.bearTrendByDate.get(data.allDates[i]));
  if (!state || i < CYCLE.warmDays) return null;
  const cl = closesOf(data);
  const ret = (s, n) => (cl[s][i] && cl[s][i - n] ? (cl[s][i] / cl[s][i - n] - 1) * 100 : null);
  const r20 = {}, bySector = {};
  FIXED_UNIVERSE.forEach(({ symbol }) => { const v = ret(symbol, 20); if (v !== null) { r20[symbol] = v; const g = SECTOR_OF[symbol]; if (g) (bySector[g] = bySector[g] || []).push(v); } });
  const sorted = Object.values(r20).sort((a, b) => a - b), n = sorted.length;
  if (n < 20) return null;
  const mean = (a) => a.reduce((x, y) => x + y, 0) / a.length;
  const lo = sorted[Math.floor(n / 3)], hi = sorted[Math.floor((n * 2) / 3)], avg = mean(sorted);
  const sectors = Object.keys(bySector).map((name) => { const pct = mean(bySector[name]); return { name, pct: Math.round(pct * 10) / 10, strong: pct > avg }; }).sort((a, b) => b.pct - a.pct);
  const strongOf = Object.fromEntries(sectors.map((s) => [s.name, s.strong]));
  const rows = [];
  for (const { symbol } of FIXED_UNIVERSE) {
    const r60 = ret(symbol, 60), r1 = ret(symbol, 1), r5 = ret(symbol, 5), m = r20[symbol];
    if (m === undefined || r60 === null) continue;
    let top = 0;
    for (let k = i - 59; k <= i; k++) top = Math.max(top, cl[symbol][k] || 0);
    const shapes = [];
    if (m >= hi) shapes.push('strong');
    if (m <= lo) shapes.push('weak');
    if (r1 !== null && r1 <= -3) shapes.push('drop');
    if (r1 !== null && r1 >= 3) shapes.push('jump');
    if (cl[symbol][i] >= top * 0.98) shapes.push('high');
    if (r60 > 10 && r5 !== null && r5 < -3) shapes.push('dip');
    const strongSector = !!strongOf[SECTOR_OF[symbol]];
    rows.push({ symbol, sector: SECTOR_OF[symbol] || null, strongSector, cells: shapes.map((s) => [s, state, strongSector ? 'S' : 'W'].join('|')) });
  }
  return { state, rows, sectors };
}

// 그해에 쓸 성적표: 그해가 시작되기 전 기록으로만 만든 표(미래를 미리 보지 않게). 새해 표가 아직 없으면 가장 최근 표를 써요.
export function tableFor(ymd, table = CYCLE_TABLE) {
  const ok = Object.keys(table.years).filter((y) => y <= ymd.slice(0, 4)).sort();
  return ok.length ? table.years[ok[ok.length - 1]] : {};
}

// i번째 날 종가까지 보고 다음 거래일(nextYmd)에 살 종목(성적 좋은 칸부터)
export function cyclePicks(data, i, nextYmd, table) {
  const r = cycleRows(data, i);
  if (!r) return null;
  const good = tableFor(nextYmd, table), picks = [];
  // 강한 업종(최근 20거래일이 50종목 평균보다 좋은 업종)의 종목만 사요(2026-12-20). 최근 6개월 손해가 모두 약한 업종에서 나왔고,
  // 점수를 흔든 5번 시험의 가운데 값이 최근 6개월 -2.1% → +1.7%, 2020~2026년 합계 +52% → +65%, 낙폭 -10.7% → -8.7%였어요(약한 업종만 사면 +21%).
  // 시장 상황에 따라 전략을 통째로 끄는 방법 11가지도 시험했지만 또렷이 나은 게 없어서 계속 켜 둬요(안 맞는 날은 살 종목이 저절로 줄어요).
  r.rows.filter((x) => x.strongSector).forEach((x) => {
    let cell = null;
    x.cells.forEach((c) => { if (good[c] && (!cell || good[c] > good[cell])) cell = c; });
    if (cell) picks.push({ symbol: x.symbol, sector: x.sector, cell, avgPct: good[cell] });
  });
  picks.sort((a, b) => b.avgPct - a.avgPct); // 같은 칸이면 원래 순서(거래대금 순)
  // 업종마다 가장 좋은 한 종목만: 한 업종에 몰리면 그 업종이 꺾일 때 한꺼번에 잃어요. (강한 업종만 고르기 전) 점수를 흔든
  // 9번 시험에서 제한이 없으면 최근 6개월 -5~-8%·낙폭 -12%, 업종당 하나면 0~-3%·-9%였어요.
  const used = new Set();
  return { state: r.state, sectors: r.sectors, picks: picks.filter((p) => !used.has(p.sector) && used.add(p.sector)) };
}

// 백테스트용: 날짜 → 그날 살 종목 목록
export function cyclePlan(data, table) {
  const plan = new Map(), dates = data.allDates;
  for (let i = CYCLE.warmDays; i < dates.length - 1; i++) {
    const p = cyclePicks(data, i, dates[i + 1], table);
    plan.set(dates[i + 1], p ? p.picks.map((x) => x.symbol) : []);
  }
  return plan;
}

// 성적표 만들기(tools/cycle-train.mjs): 칸마다 "다음 날 시가에 사서 10거래일 뒤 시가에 판" 평균(비용 뺌)을 구해요.
// 같은 날 종목끼리는 서로 닮아서 하루를 한 번으로 세고, 우연이 아닐 만한 칸(t ≥ 1.3, 40일 이상)만 남겨요. 적게 나온 칸은 점수를 깎아요.
export function trainCells(data, untilYmd) {
  const dates = data.allDates, H = CYCLE.holdDays, sum = {};
  for (let i = CYCLE.warmDays; i + 1 + H < dates.length && dates[i + 1 + H] < untilYmd; i++) {
    const r = cycleRows(data, i);
    if (!r) continue;
    const today = {};
    r.rows.forEach((x) => {
      const a = data.maps[x.symbol].get(dates[i + 1]), b = data.maps[x.symbol].get(dates[i + 1 + H]);
      if (!a || !b) return;
      const v = (b.open / a.open - 1) * 100 - CYCLE.costPct;
      x.cells.forEach((c) => { const d = today[c] = today[c] || [0, 0]; d[0] += v; d[1]++; });
    });
    Object.keys(today).forEach((c) => (sum[c] = sum[c] || []).push(today[c][0] / today[c][1]));
  }
  const out = {};
  Object.keys(sum).sort().forEach((c) => {
    const x = sum[c], n = x.length;
    if (n < CYCLE.minDays) return;
    const m = x.reduce((a, b) => a + b, 0) / n, sd = Math.sqrt(x.reduce((a, b) => a + (b - m) ** 2, 0) / n);
    if (m > 0 && m / (sd / Math.sqrt(n / (H / 2))) > CYCLE.minT) out[c] = Math.round((m * n / (n + 60)) * 100) / 100;
  });
  return out;
}
