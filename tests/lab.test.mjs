// 시험대(tools/lab.mjs)의 판정 규칙과 백테스트에 더한 시험용 옵션(universeOf, keepTrades:'all')
// 판정이 틀리면 "좋다"고 고른 숫자가 사실 운일 수 있어서, 규칙을 시험으로 고정해 둬요.
import test from 'node:test';
import assert from 'node:assert/strict';
import { combos, neighborsOf, gridNeighbors, splitRecent, shiftedStarts, yearUniverse, randomBaseline, verdict, skillLabel } from '../tools/lab/checks.mjs';
import { withK200Trend } from '../tools/lab/data.mjs';
import { prepareData, simulateStrategy } from '../api/_strategy-sim.js';
import { FIXED_UNIVERSE, INVERSE_ETF } from '../api/_universe.js';

test('조합: 바꿀 숫자를 모두 섞고, 옆 숫자는 한 칸만 다른 것', () => {
  const vary = { a: [1, 2, 3], b: [10, 20] };
  const list = combos(vary);
  assert.equal(list.length, 6);
  const c = list.find((x) => x.a === 2 && x.b === 10);
  assert.deepEqual(gridNeighbors(list, c, vary).map((x) => [x.a, x.b]).sort(), [[1, 10], [2, 20], [3, 10]]);
  assert.deepEqual(neighborsOf(10), [9, 12]); // ±15%를 한 자리로
  assert.deepEqual(neighborsOf(2.3), [2, 2.5]);
  assert.deepEqual(neighborsOf(200), []); // "없음"을 뜻하는 큰 값은 옆 숫자를 만들지 않아요
});

test('기간: 마지막 손대지 않는 기간은 평소 계산에서 빠지고, 시작 날짜 밀기는 같은 끝 날짜', () => {
  const ds = Array.from({ length: 200 }, (_, i) => String(20250000 + i));
  const p = splitRecent(ds, 16, 40);
  assert.equal(p.hold.length, 40);
  assert.equal(p.main.length, 144);
  assert.ok(p.main[p.main.length - 1] < p.hold[0]);
  assert.deepEqual([p.front.length + p.back.length], [p.main.length]);
  const sh = shiftedStarts(p.main, 5, 6);
  assert.equal(sh.length, 5);
  sh.forEach((x) => assert.equal(x[x.length - 1], p.main[p.main.length - 1]));
});

test('그해 큰 회사: 그해 전 거래대금으로만 고르고(미래를 안 봄), 막 상장한 곳은 뺀다', () => {
  const day = (y, i) => `${y}${String(1 + Math.floor(i / 28)).padStart(2, '0')}${String(1 + (i % 28)).padStart(2, '0')}`;
  const rows = (vol2019, vol2020) => Array.from({ length: 300 }, (_, i) => ({ date: day(2019, i % 280), close: 100, volume: vol2019 }))
    .slice(0, 280).concat(Array.from({ length: 100 }, (_, i) => ({ date: day(2020, i), close: 100, volume: vol2020 })));
  const bars = { BIG: rows(1000, 1), LATER: rows(1, 1e9), NEW: [{ date: '20191230', close: 100, volume: 1e12 }] };
  assert.deepEqual(yearUniverse(bars, 2020, 1), ['BIG']); // 2020년에 커진 LATER는 2020년 목록에 못 들어와요
  assert.ok(!yearUniverse(bars, 2020, 3).includes('NEW'));
});

test('무작위 비교: 늘 오르는 종목만 고르면 위쪽, 아무거나 고른 것과 같으면 가운데', () => {
  const uni = ['UP', 'A', 'B', 'C'];
  const price = { UP: [100, 120], A: [100, 100], B: [100, 101], C: [100, 99] };
  const priceAt = (s, d, t, which) => price[s][which === 'entry' ? 0 : 1];
  const good = Array.from({ length: 40 }, () => ({ symbol: 'UP', entryDate: 'd', exitDate: 'e', entryPrice: 100, qty: 1, pnlPct: 19.7 }));
  const rb = randomBaseline(good, priceAt, () => uni, 0.3, 100, 1);
  assert.ok(rb.percentile >= 95, JSON.stringify(rb));
  assert.match(skillLabel(rb), /잘 골랐/);
  const avg = Array.from({ length: 40 }, () => ({ entryDate: 'd', exitDate: 'e', entryPrice: 100, qty: 1, pnlPct: 4.95 }));
  const rb2 = randomBaseline(avg, priceAt, () => uni, 0.3, 200, 2);
  assert.ok(rb2.percentile > 20 && rb2.percentile < 80, JSON.stringify(rb2));
  assert.match(skillLabel({ trades: 5 }), /30번/);
});

test('판정: 한 칸만 튀면 운, 최근에만·옛날에만 좋으면 그렇게 말한다', () => {
  const base = { recent: 10, years: { 2021: 5, 2022: 5, 2023: 5 }, yearSum: 15 };
  const good = { recent: 12, years: { 2021: 6, 2022: 7, 2023: 6 }, yearSum: 19 };
  assert.equal(verdict(good, base, [good, good]), '고르게 좋아요');
  assert.match(verdict(good, base, [{ recent: 5, yearSum: 10 }, { recent: 6, yearSum: 9 }]), /한 칸만/);
  assert.match(verdict({ recent: 15, years: { 2021: 1, 2022: 1, 2023: 1 }, yearSum: 3 }, base, []), /최근에만/);
  assert.match(verdict({ recent: 5, years: { 2021: 9, 2022: 9, 2023: 9 }, yearSum: 27 }, base, []), /옛날에만/);
  assert.match(verdict({ recent: 11, years: { 2021: 20, 2022: 1, 2023: 1 }, yearSum: 22 }, base, []), /해마다 고르지/);
  assert.match(verdict({ recent: 8, years: { 2021: 4, 2022: 4, 2023: 4 }, yearSum: 12 }, base, []), /나빠요/);
  // 옛날 기록을 안 본 시험은 "고르게"라고 하지 않아요
  assert.match(verdict({ recent: 12, years: {}, yearSum: 0 }, { recent: 10, years: {}, yearSum: 0 }, []), /옛날 기록은 안 봄/);
});

// 가짜 일봉: 종목마다 크게 출렁여서 모멘텀이 사게 해요
const bars = {}, index = [];
let day = Date.parse('2026-01-05');
const dates = [];
while (dates.length < 120) { const d = new Date(day); if (d.getUTCDay() % 6) dates.push(d.toISOString().slice(0, 10).replace(/-/g, '')); day += 86400000; }
FIXED_UNIVERSE.map((u) => u.symbol).concat([INVERSE_ETF.symbol]).forEach((s, i) => {
  let p = 20000;
  bars[s] = dates.map((date, k) => {
    const open = p, close = Math.round(p * (1 + Math.sin(k * 1.7 + i * 0.9) * 0.07)); p = close;
    return { date, open, high: Math.round(Math.max(open, close) * 1.01), low: Math.round(Math.min(open, close) * 0.99), close, volume: 1e6 };
  });
});
dates.forEach((date, k) => { const c = 100 + Math.sin(k / 3) * 4; index.push({ date, open: c, high: c + 1, low: c - 1, close: 100 + Math.sin((k + 1) / 3) * 4 }); });
const data = prepareData(bars, index), period = dates.slice(40);

test('시험대의 시장 흐름은 코스피가 아니라 코스피200으로 계산한다', () => { // 코스피로 계산해서 급등한 날을 보통으로 잘못 나눈 적이 있어요(2026-12-28)
  const x = { bearTrendByDate: new Map([['1', { ret20: 7 }], ['9', { ret20: 1 }]]) };
  const out = withK200Trend(x, [{ date: '1', close: 1 }], (rows) => new Map(rows.map((r) => [r.date, { ret20: 9 }])));
  assert.deepEqual([out.bearTrendByDate.get('1').ret20, out.bearTrendByDate.get('9').ret20], [9, 1]);
});

test('백테스트 시험용 옵션: universeOf로 고를 수 있는 종목을 날마다 바꾸고, keepTrades:all이면 매매를 전부 준다', () => {
  const opts = { dipAvgDays: 'all', trendRest: 'all' };
  const all = simulateStrategy('dip-avg', data, period, Object.assign({ keepTrades: 'all' }, opts));
  assert.ok(all.trades.length > 0);
  const bought = new Set(all.trades.map((t) => t.symbol));
  const only = [...bought][0];
  const one = simulateStrategy('dip-avg', data, period, Object.assign({ keepTrades: 'all', universeOf: () => [only] }, opts));
  assert.ok(one.trades.length > 0);
  assert.ok(one.trades.every((t) => t.symbol === only), '정해 준 종목만 사야 해요');
  const none = simulateStrategy('dip-avg', data, period, Object.assign({ universeOf: () => [] }, opts));
  assert.equal(none.buys, 0);
  // 옵션을 안 주면 예전과 똑같아요(자동매매·사이트 백테스트에 영향 없음)
  const plain = simulateStrategy('dip-avg', data, period, opts);
  assert.equal(plain.finalEquity, all.finalEquity);
});
