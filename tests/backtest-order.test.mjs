// 스윙 백테스트가 실제 매매처럼 시간 순서대로 사고파는지 확인해요.
import test from 'node:test';
import assert from 'node:assert/strict';
import { simulateStrategy } from '../api/_strategy-sim.js';
import { makeDay, symOf } from './make-day.mjs';

const run = (paths, opt, more) => { const { data, day } = makeDay(paths, opt); return simulateStrategy('selective', data, [day], { recordBuys: true, keepTrades: true, calmRest: 'all', ...more }); };
const at = (minute, v) => (t) => (t >= minute ? v : 100); // 그 시각부터 가격이 v

test('목록 순서가 아니라 먼저 조건에 닿은 종목부터 산다', () => {
  const r = run({ 0: at(800, 104), 20: at(600, 104), 30: at(620, 104) });
  assert.deepEqual(r.buyLog.map((b) => b.symbol), [symOf(20), symOf(30)]);
});
test('지수가 약하면 쉬고, 회복한 순간부터 산다', () => {
  const r = run({ 0: at(600, 104), idx: (t) => (t < 660 ? 98.5 : 100.5) });
  assert.equal(r.buyLog.length, 1);
  assert.ok(r.buyLog[0].t >= 655 && r.buyLog[0].t <= 665, '산 시각 ' + r.buyLog[0].t);
});
test('종일 지수가 약하거나 하락장이면 안 산다', () => {
  assert.equal(run({ 0: at(600, 104), idx: () => 98.5 }).buyLog.length, 0);
  assert.equal(run({ 0: at(600, 104) }, { regime: 'bear-calm' }).buyLog.length, 0);
});
test('장이 열리는 순간이 아니라 지수를 본 뒤(첫 5분 끝)에 산다', () => assert.equal(run({ 0: () => 104 }).buyLog[0].t, 544));
test('손절한 종목을 바로 다시 사지 않는다', () => {
  const r = run({ 0: (t) => (t < 600 ? 100 : t < 700 ? 104 : t < 900 ? 98 : 103) });
  assert.equal(r.trades[0].side, 'STOP_LOSS');
  assert.ok(r.buyLog.length === 1 || r.buyLog[1].t >= r.trades[0].exitT + 10);
});
test('오후 3시에 지수가 크게 빠지면 절반만 판다', () => {
  const r = run({ 0: at(600, 104), idx: (t) => (t < 800 ? 100.5 : 97) });
  assert.deepEqual(r.trades.map((x) => [x.side, x.exitT]), [['RISK_CUT', 900]]);
});
test('실제 자동매매가 멈추는 15:20 뒤엔 안 산다', () => assert.equal(run({ 0: at(922, 104) }).buyLog.length, 0));
test('첫날 손실도 낙폭에 들어가고, 확정 손익은 판 기록의 합이다', () => {
  const r = run({ 0: (t) => (t < 600 ? 100 : t < 700 ? 104 : 90) });
  assert.ok(r.maxDrawdownPct < 0 && Math.abs(r.maxDrawdownPct - r.totalReturnPct) < 0.02);
  assert.equal(r.realizedPnl, r.trades.reduce((s, t) => s + t.pnlAmount, 0));
});
test('지수 분봉이 없어도 계산한다', () => assert.equal(run({ 0: at(600, 104) }, { noIdx: true }).buyLog.length, 1));
test('지수 분봉이 없어 ETF로 대신할 땐 진짜 코스피200의 시가와 비교한다', () => {
  // ETF는 100.2에서 시작했지만 진짜 지수의 시가는 100: 지금 100.1이면 "시가보다 위"라서 사야 해요(2026-12-04 문제).
  const { data, day } = makeDay({ 0: at(600, 104), idx: (t) => (t < 545 ? 100.2 : 100.1) });
  data.maps['069500'] = new Map([[day, { open: 100.2, prevClose: 100 }]]);
  assert.equal(simulateStrategy('selective', data, [day], { recordBuys: true, calmRest: 'all' }).buyLog.length, 1);
  delete data.maps['069500'];
  assert.equal(simulateStrategy('selective', data, [day], { recordBuys: true, calmRest: 'all' }).buyLog.length, 0); // 바로잡지 않으면 못 사요
});
test('들고 있던 종목과 남은 돈에서 시작할 수 있다(맞춰보기용)', () => {
  const held = { qty: 10, costBasis: 1000, avgPrice: 100, firstPrice: 100, peak: 100, tranches: 1, adds: 0, entryDate: '20260820' };
  const r = run({ 0: at(600, 104), 1: at(700, 104) }, {}, { startState: { cash: 5_000_000, positions: { [symOf(0)]: held } } });
  assert.deepEqual(r.buyLog.map((b) => b.symbol), [symOf(1)]);
});
