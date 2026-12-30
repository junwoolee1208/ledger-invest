// 진화형 사이클 지도(_cycle.js), "오르면 사는" 전략의 쉬기, 하룻밤 단계별 저점 매수가 정한 대로 움직이는지 확인해요.
import test from 'node:test';
import assert from 'node:assert/strict';
import { CYCLE, MARKET_STATES, SECTOR_OF, SHAPES, cyclePicks, cyclePlan, cycleReason, cycleRows, marketState, tableFor, trainCells } from '../api/_cycle.js';
import { CYCLE_TABLE } from '../api/_cycle-table.js';
import { stagedDipSignal } from '../api/_bear.js';
import { CALM, CALM_REST_IDS, TREND_REST_IDS, marketMoodOf, restOf } from '../api/_entryrules.js';
import { prepareData, simulateStrategy } from '../api/_strategy-sim.js';
import { STRATEGY_SINCE, horizonOf } from '../api/_strategies.js';
import { gateSince } from '../api/_gate.js';
import { checkStored } from '../api/_healthcheck.js';
import { FIXED_UNIVERSE } from '../api/_universe.js';
import { makeDay, symOf } from './make-day.mjs';

// 평일 n일치 가짜 일봉(종목마다 다르게 출렁여요). upto: 그날까지만 있는 자료
function fakeData(n, upto) {
  const dates = [];
  for (let t = Date.parse('2026-01-05'); dates.length < n; t += 86400000) { const d = new Date(t); if (d.getUTCDay() % 6) dates.push(d.toISOString().slice(0, 10).replace(/-/g, '')); }
  const keep = (r) => !upto || r.date <= upto, bars = {};
  FIXED_UNIVERSE.forEach((u, k) => {
    let p = 50000;
    bars[u.symbol] = dates.map((date, i) => {
      const open = p, close = p * (1 + Math.sin(i * (0.2 + k * 0.01) + k) * 0.035 + 0.001);
      p = close;
      return { date, open, high: Math.max(open, close) * 1.01, low: Math.min(open, close) * 0.99, close, volume: 1e6 };
    }).filter(keep);
  });
  return prepareData(bars, dates.map((date, i) => ({ date, open: 100 + i * 0.1, high: 101 + i * 0.1, low: 99 + i * 0.1, close: 100 + i * 0.1 })).filter(keep));
}
const everyCell = {};
Object.keys(SHAPES).forEach((s, i) => Object.keys(MARKET_STATES).forEach((m) => ['S', 'W'].forEach((f) => { everyCell[[s, m, f].join('|')] = 1 + i / 10; })));
const TABLE = { years: { 2026: everyCell } };

test('50종목 모두 업종이 정해져 있다', () => {
  FIXED_UNIVERSE.forEach((u) => assert.ok(SECTOR_OF[u.symbol], u.name));
});

test('시장 상황 4가지', () => {
  assert.equal(marketState({ vsMa: 3, ret10: 2 }), 'upRise');
  assert.equal(marketState({ vsMa: 3, ret10: -2 }), 'upFall');
  assert.equal(marketState({ vsMa: -3, ret10: 2 }), 'downRise');
  assert.equal(marketState({ vsMa: -3, ret10: -2 }), 'downFall');
  assert.equal(marketState(null), null);
});

test('살 종목은 어제까지의 가격만 보고 정한다', () => {
  const full = fakeData(95), plan = cyclePlan(full, TABLE), i = 85, day = full.allDates[i + 1];
  const cutData = fakeData(95, full.allDates[i]), p = cyclePicks(cutData, i, day, TABLE);
  assert.ok(p.picks.length > 0);
  assert.deepEqual(p.picks.map((x) => x.symbol), plan.get(day));
  for (let k = 1; k < p.picks.length; k++) assert.ok(p.picks[k - 1].avgPct >= p.picks[k].avgPct); // 좋은 칸부터
  assert.equal(new Set(p.picks.map((x) => x.sector)).size, p.picks.length); // 업종마다 하나
});

test('그해의 성적표만 쓰고, 성적표는 그 전 기록으로만 만든다', () => {
  const t = { years: { 2025: { a: 1 }, 2026: { b: 1 } } };
  assert.deepEqual(tableFor('20251230', t), { a: 1 });
  assert.deepEqual(tableFor('20280102', t), { b: 1 }); // 새 표가 없으면 가장 최근 표
  assert.deepEqual(tableFor('20200102', t), {});
  const full = fakeData(130), until = full.allDates[115];
  const min = CYCLE.minDays; CYCLE.minDays = 5;
  assert.deepEqual(trainCells(full, until), trainCells(fakeData(130, full.allDates[114]), until));
  CYCLE.minDays = min;
});

test('저장된 성적표의 칸 이름이 코드와 맞는다', () => {
  assert.ok(Object.keys(CYCLE_TABLE.years).length >= 2);
  Object.values(CYCLE_TABLE.years).forEach((y) => Object.keys(y).forEach((c) => { assert.ok(everyCell[c], c); assert.ok(!cycleReason(c).includes('?')); }));
});

test('백테스트: 목록에 있는 종목만 순서대로 사고, 10거래일 뒤엔 판다', () => {
  const data = fakeData(95), dates = data.allDates.slice(70), a = symOf(7), b = symOf(3);
  const plan = new Map([[dates[0], [a, b]]]);
  const r = simulateStrategy('evolved', data, dates, { evolvedPlan: plan, recordBuys: true, keepTrades: true });
  assert.deepEqual(r.buyLog.map((x) => [x.symbol, x.date]), [[a, dates[0]], [b, dates[0]]]);
  assert.ok(r.trades.every((t) => data.allDates.indexOf(t.exitDate) - data.allDates.indexOf(t.entryDate) <= CYCLE.holdDays));
  assert.ok(simulateStrategy('evolved', data, dates, {}).skipped);
  assert.ok(cycleRows(data, 80).rows.length === 50);
});

test('오르면 사는 전략은 코스피200이 60일 평균 아래면 쉰다(설정으로 끌 수 있음)', () => {
  TREND_REST_IDS.forEach((id) => {
    assert.equal(restOf(id, {}, { vsMa: -1 }, 0).rest, true);
    assert.equal(restOf(id, {}, { vsMa: 1 }, 0).rest, false);
    assert.equal(restOf(id, { trendRest: 'all' }, { vsMa: -1 }, 0).rest, false);
    assert.equal(restOf(id, {}, null, 0).rest, false); // 흐름을 모르면 평소대로
  });
  ['dip-solo', 'crash-rebound', 'evolved', 'inverse'].forEach((id) => assert.equal(restOf(id, {}, { vsMa: -10, ret20: -10 }, 0).rest, false));
});

test('보통 시장(20거래일 ±8% 안)엔 급락 평단·진화형·보험만 새로 사고, 급등·급락이면 모두 쓴다', () => {
  const T = CALM.movePct, up = (ret20) => ({ vsMa: 3, ret20 });
  assert.deepEqual([T, T - 0.01, -T + 0.01, -T].map((r) => marketMoodOf(up(r))), ['hot', 'calm', 'calm', 'crash']);
  assert.equal(marketMoodOf(null), null);
  CALM_REST_IDS.forEach((id) => {
    assert.equal(restOf(id, {}, up(3.8), 0).kind, 'calm', id);
    assert.equal(restOf(id, { calmRest: 'all' }, up(3.8), 0).rest, false, id);
    [T, -T].forEach((r) => assert.equal(restOf(id, {}, up(r), 0).rest, false, id));
    assert.equal(restOf(id, {}, null, 0).rest, false, id); // 흐름을 모르면 평소대로
  });
  // 백테스트도 같은 판단: 평평한 시장엔 안 사고, 설정을 "매일"로 하거나 급등 시장이면 사요
  const { data, day } = makeDay({ 0: () => 103, idx: (t) => 100 + (t - 540) / 1000 }, {});
  const buys = (opts) => simulateStrategy('selective', data, [day], opts).buys;
  assert.deepEqual([buys({}), buys({ calmRest: 'all' })], [0, 1]);
  data.bearTrendByDate = new Map([...data.bearTrendByDate].map(([d, t]) => [d, { ...t, ret20: T + 1 }]));
  assert.equal(buys({}), 1);
  ['dip-avg', 'evolved', 'inverse', 'new-high'].forEach((id) => assert.equal(restOf(id, {}, up(3.8), 0).rest, false, id));
});

test('단계별 저점 매수: 15:00~15:15에만 사고, 당일엔 팔지 않고, 다음 거래일 장이 열리면 판다', () => {
  const q = { price: 97, open: 100, changePct: -3 };
  for (const [m, ok] of [[600, false], [899, false], [900, true], [914, true], [915, false], [undefined, false]]) assert.equal(stagedDipSignal(q, m), ok, String(m));
  assert.equal(stagedDipSignal({ ...q, price: 98.5 }, 905), false);
  assert.equal(stagedDipSignal({ ...q, price: 95.5 }, 905), false);
  const { data, day } = makeDay({ 0: (t) => (t < 600 ? 100 : 97), idx: () => 100 }, {});
  const r = simulateStrategy('staged-dip', data, [day], { recordBuys: true });
  assert.deepEqual([r.buys, r.sells, r.buyLog[0].symbol], [1, 0, symOf(0)]);
  assert.equal(horizonOf('staged-dip'), 'swing');
  const flat = makeDay({ idx: () => 100 }, {});
  const startState = { cash: 9_000_000, positions: { [symOf(0)]: { qty: 10, avgPrice: 100, firstPrice: 100, costBasis: 1000, entryDate: flat.data.allDates[flat.data.allDates.indexOf(flat.day) - 1], peak: 100, tranches: 1, adds: 0 } } };
  const s = simulateStrategy('staged-dip', flat.data, [flat.day], { keepTrades: true, startState });
  assert.deepEqual(s.trades.map((t) => [t.side, t.exitT]), [['MAX_HOLD', 540]]);
});

test('규칙을 바꾼 전략은 바꾼 날부터 새로 센다', () => {
  for (const id of ['staged-dip', 'evolved'].concat(TREND_REST_IDS)) assert.equal(gateSince(id, []).since, STRATEGY_SINCE[id]);
});

test('점검표: 다음 거래일에 살 종목을 못 정하면 알린다', () => {
  const now = Date.parse('2026-12-23T22:00:00+09:00'), cfg = { enabled: true, lineup: 3, strategies: { evolved: true } };
  const item = (ev) => checkStored({ 'autotrade:config': cfg, 'backtest:evolution:v2': ev }, { byFeature: {}, totalUsd: 0, totalCalls: 0 }, {}, now).find((x) => x.id === 'evolve');
  assert.equal(item({ date: '2026-12-24', state: 'downFall', picks: [] }).status, 'ok');
  assert.equal(item({ date: '2026-12-23', state: 'downFall', picks: [] }).status, 'warn'); // 밤 10시엔 내일 것이 있어야 해요(2026-12-29에 이걸 놓쳤어요)
  assert.equal(item({ date: '2026-12-22', state: 'downFall', picks: [] }).status, 'warn');
  assert.equal(item({ week: '20261221', globalBest: {} }).status, 'warn'); // 예전 방식의 기록
});

test('점검표: 시장 나누기를 계산하지 못하면 알린다', () => {
  const now = Date.parse('2026-12-23T22:00:00+09:00'), cfg = { enabled: true, lineup: 3, strategies: { selective: true } };
  const item = (bear, more) => checkStored({ 'autotrade:config': { ...cfg, ...more }, 'autotrade:bear-trend': bear }, { byFeature: {}, totalUsd: 0, totalCalls: 0 }, {}, now).find((x) => x.id === 'mood');
  const t = { date: '2026-12-23', on: false, vsMa: -7, ret20: 3.8, ret5: 0 };
  assert.equal(item(t).status, 'ok');
  assert.match(item(t).note, /보통 시장.*\+3\.8%/);
  assert.match(item({ ...t, ret20: -9 }).note, /급락 시장/);
  assert.equal(item({ date: '2026-12-23', failed: true }).status, 'warn');
  assert.equal(item(null).status, 'warn');
  assert.equal(item(t, { calmRest: 'all' }).status, 'idle');
});
