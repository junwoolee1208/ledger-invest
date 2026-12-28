// "급락 평단 낮추기"(매매 방식 avgdown): 규칙 계산과 백테스트가 자동매매와 같은 뜻으로 움직이는지 확인해요.
import test from 'node:test';
import assert from 'node:assert/strict';
import { methodOf, normalizeMethod, levelsOf, exitDecision, addDecision, applyAdd, shouldSwing, newPositionFields, describeMethod } from '../api/_methods.js';
import { simulateStrategy } from '../api/_strategy-sim.js';
import { STRATEGY_DEFS } from '../api/auto-trade-check.js';
import { STRATEGY_NAMES, STRATEGY_SINCE, strategyEnabled, LINEUP_VERSION } from '../api/_strategies.js';
import { makeDay, symOf } from './make-day.mjs';

const M = methodOf('dip-avg');
const P = (o) => Object.assign({ qty: 10, avgPrice: 100, costBasis: 1000, entryDate: 'D0' }, newPositionFields(M, 100, 600), o);

test('스윙 전에는 손절 없이 평단 +2.3%에 팔고, 더 사지 않는다', () => {
  const L = levelsOf(P(), M, 5, 10, 'D1');
  assert.deepEqual([L.stop, L.add, Math.round(L.take * 10) / 10, L.swing], [null, null, 102.3, 97]);
  assert.equal(exitDecision(P(), 50, M, 5, 10, 'D1'), null); // 손절 없음
  assert.equal(exitDecision(P(), 102.3, M, 5, 10, 'D1').side, 'TAKE_PROFIT');
  assert.equal(addDecision(P(), 90, M, 5, 10, 'D1'), null);
});

test('3% 더 빠지거나 다음 날까지 못 오르면 스윙', () => {
  assert.equal(shouldSwing(P(), M, 97.1, 0), false);
  assert.equal(shouldSwing(P(), M, 97, 0), true);
  assert.equal(shouldSwing(P(), M, 100, 1), false);
  assert.equal(shouldSwing(P(), M, 100, 2), true);
  assert.equal(shouldSwing(P({ swing: true }), M, 90, 5), false); // 이미 스윙
  assert.equal(shouldSwing(P(), methodOf('dip-solo'), 50, 9), false); // 다른 전략엔 해당 없음
});

test('스윙에선 마지막 산 값의 -5%마다 하루 1번, 최대 2번 더 사고 평단 +3.3%에 판다', () => {
  let p = P({ swing: true });
  assert.equal(addDecision(p, 95, M, 5, 10, 'D0'), null); // 산 날은 안 사요
  assert.deepEqual(addDecision(p, 95, M, 5, 10, 'D1'), { budget: 600, kind: 'avgdown' });
  assert.equal(addDecision(p, 95.1, M, 5, 10, 'D1'), null);
  p = applyAdd(p, 'avgdown', 10, 95, 950, 'D1');
  assert.deepEqual([p.adds, p.avgPrice, p.addDate, !!p.breakeven], [1, 97.5, 'D1', false]);
  assert.equal(addDecision(p, 80, M, 5, 10, 'D1'), null); // 오늘은 이미 샀어요
  assert.ok(addDecision(p, 90.25, M, 5, 10, 'D2'));
  p = applyAdd(p, 'avgdown', 10, 90, 900, 'D2');
  assert.equal(addDecision(p, 50, M, 5, 10, 'D3'), null); // 최대 2번
  assert.equal(Math.round(levelsOf(p, M, 5, 10, 'D3').take * 100) / 100, Math.round(p.avgPrice * 1.033 * 100) / 100);
});

test('저장된 이상한 값은 안전한 범위로 맞추고, 설명이 나온다', () => {
  const n = normalizeMethod({ buy: { type: 'avgdown', addPct: 0, times: 99, quickTakePct: 'x' } }, M);
  assert.deepEqual([n.buy.addPct, n.buy.times, n.buy.quickTakePct], [1, 4, 2.3]);
  assert.match(describeMethod(M), /평단 낮추기.*손절 없음/);
});

test('백테스트: 15시대 -5% 종목을 시장과 상관없이 사고("매일" 설정), 위험 줄이기로 팔지 않는다', () => {
  for (const idx of [0, -4]) {
    const { data, day } = makeDay({ 0: () => 94, idx: () => 100 + idx }, {});
    const r = simulateStrategy('dip-avg', data, [day], { recordBuys: true, dipAvgDays: 'all' });
    assert.equal(r.buys, 1, String(idx));
    assert.equal(r.sells, 0, String(idx));
    assert.ok(r.buyLog[0].t >= 900 && r.buyLog[0].t < 915);
  }
});

test('백테스트: 어제 산 종목이 더 빠지면 스윙으로 바꿔 더 사고, 평단 위에서 판다', () => {
  // 09:00 100 → 10:00 94(스윙·더 사기, 평단 약 97.4) → 14:00 101(평단 +3.3% 넘음)
  const path = (t) => (t < 600 ? 100 - (t - 540) / 10 : t < 840 ? 94 + (t - 600) / 48 : 101);
  const { data, day } = makeDay({ 0: path }, {});
  const prev = data.allDates[data.allDates.indexOf(day) - 1];
  const pos = Object.assign({ qty: 60, avgPrice: 100, costBasis: 6004, entryDate: prev, heldDays: 0 }, newPositionFields(M, 100, 6000));
  const r = simulateStrategy('dip-avg', data, [day], { startState: { cash: 94000, positions: { [symOf(0)]: pos } }, keepTrades: true });
  assert.equal(r.sells, 1);
  const t = r.trades.find((x) => x.side === 'TAKE_PROFIT');
  assert.ok(t && t.qty > 60, JSON.stringify(r.trades)); // 더 산 몫까지 같이 팔았어요
});

test('이름이 같고, 이미 저장된 설정에서도 켜지며, 처음 매매하는 날이 적혀 있다', () => {
  assert.equal(STRATEGY_DEFS.find((d) => d.id === 'dip-avg').name, STRATEGY_NAMES['dip-avg']);
  assert.ok(strategyEnabled({ lineup: LINEUP_VERSION, strategies: { selective: true } }, 'dip-avg'));
  assert.equal(STRATEGY_SINCE['dip-avg'], '2026-12-14');
});

test('점검표: 보유 기한이 지났는데 안 팔린 종목을 알리고, 꺼도 마무리 중이면 보여준다', async () => {
  const { checkStored } = await import('../api/_healthcheck.js');
  const at = Date.parse('2026-12-31T21:00:00+09:00'), K = 'autotrade:strategy:dip-avg:positions:kr';
  const item = (positions, on = true) => checkStored({ 'autotrade:config': { enabled: true, lineup: LINEUP_VERSION, strategies: { 'dip-avg': on } }, [K]: positions }, { totalUsd: 0, byFeature: {} }, {}, at).find((x) => x.id === 'dip-avg');
  assert.equal(item({}).status, 'ok');
  assert.equal(item({ A: { entryDate: '2026-12-28', adds: 1 } }).note, '1종목 보유 중 · 더 산 횟수 1번');
  assert.equal(item({ A: { entryDate: '2026-12-14' } }).status, 'warn'); // 13거래일째
  assert.equal(item({ A: { entryDate: '2026-12-28' } }, false).note, '꺼져 있어요 · 1종목 규칙대로 마무리 중');
  assert.equal(item({}, false).status, 'idle');
});

test('시장 필터 설정: 자동매매와 백테스트가 같은 필터를 쓴다', async () => {
  const { gateOf } = await import('../api/_entryrules.js');
  const { marketGate } = await import('../api/_bear.js');
  const { strategyProfile } = await import('../api/_strategy-sim.js');
  assert.equal(gateOf('dip-avg', {}), 'none');
  assert.equal(gateOf('dip-avg', { dipAvgDays: 'drop' }), 'avgdrop');
  assert.equal(gateOf('dip-avg', { dipAvgDropOnly: true }), 'avgdrop'); // 예전 설정도 그대로
  assert.equal(gateOf('dip-solo', { dipAvgDays: 'drop' }), 'solo'); // 다른 전략엔 영향 없음
  assert.equal(strategyProfile('dip-avg', { dipAvgDays: 'drop' }).gate, 'avgdrop');
  for (const [chg, ok] of [[-1.9, false], [-2, true], [-5, true], [null, false]]) assert.equal(marketGate('avgdrop', { price: 1, changePct: chg }, null).ok, ok, String(chg));
  for (const [idx, n] of [[-1, 0], [-2.5, 1]]) {
    const { data, day } = makeDay({ 0: () => 94, idx: () => 100 + idx }, {});
    assert.equal(simulateStrategy('dip-avg', data, [day], { dipAvgDays: 'drop' }).buys, n, String(idx));
  }
});

test('과열기 자동 쉬기: 어제까지 흐름이 과열이면 새로 사지 않고(그날 -2% 넘게 빠지면 예외), 자동매매·백테스트가 같은 판단', async () => {
  const { restOf, dipAvgDaysOf } = await import('../api/_entryrules.js');
  const { avgRestOf, AVG_REST, bearTrendOf } = await import('../api/_bear.js');
  const hot = { vsMa: AVG_REST.hotVsMaPct + 1, ret10: 0, ret20: 3 }, calm = { vsMa: 0, ret10: 0, ret20: 3 }, slide = { vsMa: -3, ret10: 0, ret20: -2 };
  assert.equal(dipAvgDaysOf({}), 'auto'); // 기본은 자동
  assert.equal(restOf('dip-avg', {}, hot, -0.5).rest, true);
  assert.equal(restOf('dip-avg', {}, hot, -2.5).rest, false); // 다 같이 빠진 날은 사요
  assert.equal(restOf('dip-avg', {}, calm, -0.5).rest, false);
  assert.equal(restOf('dip-avg', {}, slide, -0.5).kind, 'slide'); // 조금씩 내려가는 시기
  assert.equal(restOf('dip-avg', {}, slide, -2.5).rest, false);
  assert.equal(restOf('dip-avg', {}, { vsMa: -12, ret20: -8 }, -0.5).rest, false); // 크게 빠진 뒤는 오히려 잘 맞아서 사요
  assert.equal(restOf('dip-avg', {}, null, -0.5).rest, false); // 흐름을 모르면 평소대로
  assert.equal(restOf('dip-avg', { dipAvgDays: 'all' }, hot, -0.5).rest, false);
  assert.equal(restOf('dip-solo', { calmRest: 'all' }, hot, -0.5).rest, false); // 다른 전략엔 영향 없음
  assert.match(avgRestOf(hot, 0).why, /과열/);
  const t = bearTrendOf(Array.from({ length: 70 }, (_, i) => 100 + i)); // 엔진이 하루 한 번 저장하는 값에 10일 흐름도 있어요
  assert.ok(typeof t.ret10 === 'number' && typeof t.vsMa === 'number');
  // 백테스트: 같은 날·같은 종목이라도 어제 흐름이 과열이면 안 사요
  for (const [trend, n] of [[calm, 1], [hot, 0]]) {
    const { data, day } = makeDay({ 0: () => 94, idx: () => 99.5 }, {});
    data.bearTrendByDate = new Map(data.allDates.filter((d) => d < day).map((d) => [d, trend]));
    assert.equal(simulateStrategy('dip-avg', data, [day], {}).buys, n, JSON.stringify(trend));
  }
});

test('백테스트의 일봉 계산(분봉 없는 날)도 모든 시장 필터 종류를 안다', async () => {
  const src = (await import('node:fs')).readFileSync(new URL('../api/_bear.js', import.meta.url), 'utf8');
  const kinds = [...src.slice(src.indexOf('export function marketGate')).split('\n}')[0].matchAll(/kind === '([a-z]+)'/g)].map((m) => m[1]);
  const sim = (await import('node:fs')).readFileSync(new URL('../api/_strategy-sim.js', import.meta.url), 'utf8');
  const gateOkSrc = sim.slice(sim.indexOf('function gateOk')).split('\n}')[0];
  for (const k of new Set(kinds)) assert.ok(gateOkSrc.includes(`'${k}'`), `gateOk에 '${k}' 처리가 없어요(일봉 백테스트가 실제 매매와 달라져요)`);
});
