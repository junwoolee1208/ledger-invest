// 오후 급락 매수 두 전략(혼자 급락 매수·급락장 반등)이 정한 날·시각에만 사고, 정한 때에 파는지 확인해요.
import test from 'node:test';
import assert from 'node:assert/strict';
import { marketGate, dipCloseSignal } from '../api/_bear.js';
import { simulateStrategy } from '../api/_strategy-sim.js';
import { STRATEGY_DEFS } from '../api/auto-trade-check.js';
import { STRATEGY_NAMES, STRATEGY_SINCE, strategyEnabled, LINEUP_VERSION } from '../api/_strategies.js';
import { gateSince, GATE_FROM } from '../api/_gate.js';
import { makeDay, symOf } from './make-day.mjs';

const buys = (id, stock, idx) => {
  const { data, day } = makeDay({ 0: () => 100 * (1 + stock / 100), idx: () => 100 + idx }, {});
  return simulateStrategy(id, data, [day], { recordBuys: true, calmRest: 'all' }); // 평평한 가짜 시장이라 "보통 시장엔 쉬기"는 꺼요
};

test('시장 조건에 맞는 전략만 산다', () => {
  for (const [stock, idx, solo, crash] of [[-6, 0, 1, 0], [-6, -0.9, 1, 0], [-6, -2, 0, 0], [-6, -3.5, 0, 1], [-4.5, 0, 0, 0], [-4.5, -3.5, 0, 0]]) {
    assert.equal(buys('dip-solo', stock, idx).buyLog.length, solo, `혼자 급락 ${stock}/${idx}`);
    assert.equal(buys('crash-rebound', stock, idx).buyLog.length, crash, `급락장 ${stock}/${idx}`);
  }
});

test('15:00~15:15에만 산다', () => {
  const q = { price: 94, changePct: -6 };
  for (const [m, ok] of [[899, false], [900, true], [914, true], [915, false], [undefined, false]]) assert.equal(dipCloseSignal(q, m), ok, String(m));
  assert.equal(dipCloseSignal({ price: 94, changePct: null }, 900), false);
  const [b] = buys('dip-solo', -6, 0).buyLog;
  assert.equal(b.symbol, symOf(0));
  assert.ok(b.t >= 900 && b.t < 915);
});

test('급락장 반등은 사자마자 "위험 줄이기"로 절반을 팔지 않는다', () => {
  const r = buys('crash-rebound', -6, -4);
  assert.equal(r.buys, 1);
  assert.equal(r.sells, 0);
});

test('시장 값을 모르면 사지 않는다', () => {
  for (const kind of ['solo', 'crash']) for (const idx of [null, undefined, { price: 1, changePct: null }]) assert.equal(marketGate(kind, idx, null).ok, false);
});

test('이름이 같고, 이미 저장된 설정에서도 켜지며, 만들기 전 날짜는 세지 않는다', () => {
  for (const id of ['dip-solo', 'crash-rebound']) {
    assert.equal(STRATEGY_DEFS.find((d) => d.id === id).name, STRATEGY_NAMES[id]);
    assert.ok(strategyEnabled({ lineup: LINEUP_VERSION, strategies: { selective: true } }, id)); // 새 전략이 없던 때 저장한 설정
    assert.equal(strategyEnabled({ lineup: LINEUP_VERSION, strategies: { [id]: false } }, id), false);
    assert.equal(gateSince(id, []).since, STRATEGY_SINCE[id]);
  }
  assert.equal(gateSince('wideswing', []).since, GATE_FROM);
});

test('점검표: 코스피200 값을 못 받은 날을 알린다', async () => {
  const { checkStored } = await import('../api/_healthcheck.js');
  const now = Date.parse('2026-12-14T21:00:00+09:00');
  const statusOf = (idx, strategies) => checkStored({ 'autotrade:config': { enabled: true, lineup: LINEUP_VERSION, strategies }, 'autotrade:heartbeat': { at: Date.parse('2026-12-14T15:10:00+09:00'), idx } },
    { totalUsd: 0, byFeature: {} }, {}, now).find((x) => x.id === 'dip-close').status;
  assert.equal(statusOf(true, {}), 'ok');
  assert.equal(statusOf(false, {}), 'warn');
  assert.equal(statusOf(undefined, {}), 'idle'); // 예전 기록에는 이 값이 없어요
  assert.equal(statusOf(false, { 'dip-solo': false, 'crash-rebound': false }), 'idle');
});
