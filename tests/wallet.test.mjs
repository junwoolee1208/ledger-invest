// 전략들이 함께 쓰는 1천만원(_wallet.js): 계산·순서·점검표·백테스트
import test from 'node:test';
import assert from 'node:assert/strict';
import { usWalletSummary, walletFree, walletOrder, walletSummary } from '../api/_wallet.js';
import { checkWallet } from '../api/_healthcheck.js';
import { prepareData, simulateStrategy, simulateTogether } from '../api/_strategy-sim.js';
import fs from 'node:fs';
import { clampProposal, liftToFloors } from '../api/_learning.js';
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

test('미국 지갑: 미국 전략의 달러만 더하고, 국내 지갑은 달러를 세지 않는다', () => {
  const kr = { cash: 10_000_000, positions: {} };
  const accounts = {
    'us-index': { kr, us: { startingCash: 7000, cash: 3000, positions: { SPYM: { qty: 10, avgPrice: 400, costBasis: 4000, netEvalAmount: 4150 } } } },
    'us-strong': { kr, us: { startingCash: 3000, cash: 1000, positions: { MU: { qty: 2, avgPrice: 1000 } } } }, // 시세를 못 받으면 산 값으로
    momentum: { kr, us: { startingCash: 7000, cash: 7000, positions: {} } } // 국내 전략의 안 쓰는 달러 계좌는 빼요
  };
  const w = usWalletSummary(accounts);
  assert.deepEqual([w.start, w.value, w.free, w.stocks, w.pnl, w.pct], [10000, 10150, 4000, 6150, 150, 1.5]);
  assert.equal(walletSummary(accounts, null).value, 10_000_000);
  assert.equal(usWalletSummary({}).pct, 0);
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
    const solo = simulateStrategy(id, data, period, { dipAvgDays: 'all', trendRest: 'all', calmRest: 'all' }), t = simulateTogether([id], data, period, { dipAvgDays: 'all', trendRest: 'all', calmRest: 'all' });
    assert.ok(solo.buys > 0, id + '가 한 번은 사야 시험이 돼요');
    assert.equal(t.results[0].finalEquity, solo.finalEquity); assert.equal(t.total.finalEquity, solo.finalEquity); assert.equal(t.results[0].buys, solo.buys);
  }
});

test('백테스트: 함께 쓰면 주식에 든 돈이 지갑을 넘지 않고, 전략마다 번 돈의 합이 지갑과 같다', () => {
  const ids = ['dip-avg', 'dip-solo', 'crash-rebound', 'momentum', 'selective', 'staged-dip'];
  const t = simulateTogether(ids, data, period, { dipAvgDays: 'all', trendRest: 'all', calmRest: 'all', startingCash: 10_000_000, otherCash: [4_000_000] }); // 다른 전략이 600만원을 쓰는 중
  const sum = t.results.reduce((s, r) => s + r.profit, 0);
  assert.ok(Math.abs(sum - t.total.profit) < 10);
  assert.ok(t.total.shortBuys > 0, '돈이 모자란 상황이 있어야 시험이 돼요');
  assert.ok(t.total.equity.every((e) => e.usedPct <= 55), '남은 400만원보다 많이 썼어요');
});

test('돈 나누기: 한 번 사는 돈(비중)은 AI 자동조정이 바꾸지 않는다', () => {
  const cur = { stopLossPct: 5, takeProfitPct: 10, positionPct: 2.5, maxTradesPerDay: 3 };
  assert.equal(clampProposal(cur, { stopLossPct: 6, takeProfitPct: 10, positionPct: 9, maxTradesPerDay: 3 }).positionPct, 2.5);
  assert.equal(clampProposal(cur, { stopLossPct: 6 }).stopLossPct, 6);
  assert.deepEqual(liftToFloors(cur), cur); // 예전 최소값 3%로 끌어올리지 않아요
});

test('돈 나누기: 전략 숫자를 적는 곳은 한 군데(설정의 옛 risk 값이 새 비중을 덮지 않음), 보유 한도는 자동매매도 같은 값', () => {
  for (const f of ['auto-trade-check', 'auto-trade-status', 'backtest']) {
    const src = fs.readFileSync(new URL('../api/' + f + '.js', import.meta.url), 'utf8');
    assert.ok(!/cfg\.risk\b/.test(src), f + '에서 cfg.risk를 다시 쓰고 있어요');
  }
  const engine = fs.readFileSync(new URL('../api/auto-trade-check.js', import.meta.url), 'utf8');
  assert.ok(engine.includes('maxExposurePct: STRATEGY_RULES.evolved.maxExposurePct'), '진화형은 따로 만드는 정의라 한도를 빠뜨리기 쉬워요');
});
