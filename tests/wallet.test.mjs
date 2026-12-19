// 전략들이 함께 쓰는 1천만원(_wallet.js): 계산·순서·점검표·백테스트
import test from 'node:test';
import assert from 'node:assert/strict';
import { walletFree, walletOrder, walletSummary } from '../api/_wallet.js';
import { checkWallet } from '../api/_healthcheck.js';
import { prepareData, simulateStrategy, simulateTogether } from '../api/_strategy-sim.js';
import { FIXED_UNIVERSE, INVERSE_ETF } from '../api/_universe.js';

test('남은 돈 = 1천만원 + 전략마다 늘거나 준 만큼의 합(0보다 작아지지 않음)', () => {
  assert.equal(walletFree([]), 10_000_000);
  assert.equal(walletFree([7_000_000, 10_200_000, undefined]), 7_200_000);
  assert.equal(walletFree([1_000_000, 500_000]), 0);
});

test('사는 순서: 조립한 전략은 뒤, 진화형은 맨 뒤', () => {
  assert.deepEqual(walletOrder(['evolved', 'custom-1', 'dip-avg', 'momentum']), ['momentum', 'dip-avg', 'custom-1', 'evolved']);
});

test('지갑 요약: 전략마다 번 돈을 더하면 지갑이 번 돈과 같다', () => {
  const w = walletSummary({
    a: { kr: { cash: 8_000_000, positions: { X: { qty: 1, costBasis: 2_000_000, netEvalAmount: 2_100_000 } } } },
    b: { kr: { cash: 9_950_000, positions: {} } }
  }, { date: '2026-12-21', extra: 10_000 });
  assert.deepEqual([w.value, w.free, w.stocks, w.pnl], [10_060_000, 7_960_000, 2_100_000, 60_000]);
});

test('점검표: 가진 돈보다 많이 샀으면 찾아낸다', () => {
  const pos = [{ X: { costBasis: 6_000_000 } }, { Y: { costBasis: 6_000_000 } }];
  assert.equal(checkWallet([4_000_000, 4_000_000], pos, { extra: 0 }).status, 'bad');
  assert.equal(checkWallet([4_000_000, null], [pos[0], {}], { extra: 0 }).status, 'ok');
});

// 가짜 일봉 120일: 종목마다 다르게 크게 출렁여서 여러 전략이 사게 해요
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

test('백테스트: 전략 하나만 함께 쓰기로 돌리면 혼자 돌린 것과 똑같다', () => {
  for (const id of ['dip-avg', 'momentum']) {
    const solo = simulateStrategy(id, data, period, { dipAvgDays: 'all', trendRest: 'all' }), t = simulateTogether([id], data, period, { dipAvgDays: 'all', trendRest: 'all' });
    assert.ok(solo.buys > 0, id + '가 한 번은 사야 시험이 돼요');
    assert.equal(t.results[0].finalEquity, solo.finalEquity); assert.equal(t.total.finalEquity, solo.finalEquity); assert.equal(t.results[0].buys, solo.buys);
  }
});

test('백테스트: 함께 쓰면 주식에 든 돈이 지갑을 넘지 않고, 전략마다 번 돈의 합이 지갑과 같다', () => {
  const ids = ['dip-avg', 'dip-solo', 'crash-rebound', 'momentum', 'selective', 'staged-dip'];
  const t = simulateTogether(ids, data, period, { dipAvgDays: 'all', trendRest: 'all', startingCash: 10_000_000, otherCash: [4_000_000] }); // 다른 전략이 600만원을 쓰는 중
  const sum = t.results.reduce((s, r) => s + r.profit, 0);
  assert.ok(Math.abs(sum - t.total.profit) < 10);
  assert.ok(t.total.shortBuys > 0, '돈이 모자란 상황이 있어야 시험이 돼요');
  assert.ok(t.total.equity.every((e) => e.usedPct <= 55), '남은 400만원보다 많이 썼어요');
});
