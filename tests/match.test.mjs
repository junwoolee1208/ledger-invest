// 매일 밤 "실제와 백테스트 비교"가 어긋남을 제대로 잡는지 확인해요.
import test from 'node:test';
import assert from 'node:assert/strict';
import { MATCH_SINCE, addMatchDay, comparableRows, compareRow, judgeMatch, startOfDay } from '../api/_match.js';

const buy = (symbol, time) => ({ symbol, time });
const row = (a, s, id = 'selective') => compareRow({ id, name: id, actual: { buys: a }, sim: { buys: s } });
const dayN = (n) => new Date(Date.parse(MATCH_SINCE) + n * 86400000).toISOString().slice(0, 10);
const stateOf = (list) => list.reduce((st, rows, i) => addMatchDay(st, dayN(i), rows, 1), null);

test('같은 종목을 비슷한 시각에 사야 같은 매수다', () => {
  assert.equal(row([buy('A', '09:09')], [buy('A', '09:13')]).both, 1);
  assert.equal(row([buy('A', '09:09')], [buy('A', '09:29')]).both, 0); // 시장 필터가 20분 늦던 문제
  assert.equal(row([buy('A', '09:09')], [buy('B', '09:09')]).both, 0);
});
test('대부분 같으면 정상, 적으면 기다린다', () => {
  const good = { id: 'selective', name: '선별', a: 4, s: 4, both: 3 };
  assert.equal(judgeMatch(stateOf([[good], [good], [good]])).status, 'ok');
  assert.equal(judgeMatch(stateOf([[{ ...good, a: 1, s: 1, both: 1 }]])).status, 'wait');
  assert.equal(judgeMatch(null).status, 'wait');
});
test('고치기 전 수준(14번 중 3번)이면 알린다', () => {
  const st = stateOf([[{ id: 'selective', name: '선별', a: 7, s: 7, both: 1 }], [{ id: 'breakout', name: '돌파', a: 7, s: 7, both: 2 }]]);
  assert.equal(judgeMatch(st).status, 'bad');
});
test('한 전략만 어긋나도, 한쪽만 많이 사도, 하루가 전부 달라도 알린다', () => {
  const one = [{ id: 'breakout', name: '돌파', a: 20, s: 20, both: 20 }, { id: 'selective', name: '선별', a: 7, s: 7, both: 1 }];
  assert.equal(judgeMatch(stateOf([one])).status, 'bad');
  assert.equal(judgeMatch(stateOf([[{ id: 'selective', name: '선별', a: 2, s: 20, both: 2 }]])).status, 'bad');
  assert.equal(judgeMatch(stateOf([[{ id: 'selective', name: '선별', a: 4, s: 4, both: 0 }]])).status, 'bad');
});
test('고치기 전 날짜와 진화형은 판단에서 뺀다', () => {
  assert.equal(judgeMatch(addMatchDay(null, '2026-12-10', [{ id: 'selective', name: '', a: 9, s: 9, both: 0 }], 1)).status, 'wait');
  assert.equal(judgeMatch(stateOf([[{ id: 'evolved', name: '', a: 9, s: 9, both: 0 }]])).status, 'wait');
});
test('그날 켜거나 끄거나 바꾼 전략은 비교하지 않는다', () => {
  const rows = [{ id: 'selective' }, { id: 'momentum' }, { id: 'breakout' }, { id: 'custom-1' }], at = (d) => Date.parse(d + 'T20:00:00+09:00');
  const cfg = { strategies: { selective: true, momentum: true, breakout: false }, lineup: 3 };
  const changes = [{ id: 'x-toggle-momentum', ts: at('2026-12-15'), strategyId: 'momentum' }];
  const ids = (date) => comparableRows(rows, date, cfg, changes, [{ id: 'custom-1' }]).map((r) => r.id);
  assert.deepEqual(ids('2026-12-15'), ['selective', 'custom-1']); // 장이 끝난 뒤 켠 날
  assert.deepEqual(ids('2026-12-16'), ['selective', 'momentum', 'custom-1']);
});
test('그날 아침 계좌를 되돌린다', () => {
  const D = '2026-12-15', P = '2026-12-14';
  const end = { KEEP: { qty: 6, avgPrice: 100, costBasis: 600, entryDate: P }, NEW: { qty: 1, avgPrice: 50, costBasis: 50, entryDate: D } };
  const log = [ // 최신순
    { symbol: 'NEW', side: 'BUY', qty: 1, price: 50, amount: 50 },
    { symbol: 'GONE', side: 'TAKE_PROFIT', qty: 5, price: 110, amount: 550, pnlAmount: 50, grossPnlPct: 10, entryDate: P },
    { symbol: 'KEEP', side: 'RISK_CUT', qty: 4, price: 90, amount: 360, pnlAmount: -40, grossPnlPct: -10, entryDate: P }
  ];
  const s = startOfDay(end, 1000, log, D, 0);
  assert.equal(s.cash, 1000 + 50 - 550 - 360);
  assert.deepEqual(Object.keys(s.positions).sort(), ['GONE', 'KEEP']);
  assert.equal(s.positions.KEEP.qty, 10); assert.equal(s.positions.KEEP.costBasis, 1000);
  assert.ok(Math.abs(s.positions.GONE.avgPrice - 100) < 1e-9); assert.equal(s.positions.GONE.entryDate, '20261214');
  assert.equal(end.KEEP.qty, 6, '원래 계좌는 건드리지 않아요');
});
