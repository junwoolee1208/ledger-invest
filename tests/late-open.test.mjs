// 장이 10시에 여는 날(새해 첫 거래일·수능날)을 제대로 찾는지. 9시부터 매매하면 어제 값으로 사고팔게 돼요(2026-12-28).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { EXAM_DAYS, krOpenMinOf } from '../api/_minute-data.js';
import { checkStored } from '../api/_healthcheck.js';
import { simulateStrategy } from '../api/_strategy-sim.js';
import { FIXED_UNIVERSE } from '../api/_universe.js';
import { makeDay } from './make-day.mjs';

test('새해 첫 거래일만 10시에 연다', () => {
  const at = (d, off) => krOpenMinOf(d, off) / 60;
  assert.deepEqual(['2026-01-02', '2027-01-04', '2028-01-03'].map((d) => at(d)), [10, 10, 10]);
  assert.deepEqual(['2026-01-05', '2027-01-05', '2026-12-29', '2027-01-02', '2027-07-01'].map((d) => at(d)), [9, 9, 9, 9, 9]);
  assert.deepEqual(['2027-01-04', '2027-01-05'].map((d) => at(d, ['2027-01-04'])), [9, 10]); // 4일이 쉬는 날이면 5일이 첫날
});

test('수능날 날짜를 안 적었으면 10월부터 점검표가 알린다', () => {
  const item = (d) => checkStored({ 'autotrade:config': { enabled: true } }, { byFeature: {}, totalUsd: 0, totalCalls: 0 }, {}, Date.parse(d + 'T22:00:00+09:00')).find((x) => x.id === 'exam');
  assert.equal(item('2027-06-01'), undefined);
  assert.equal(!!item('2027-10-05'), !EXAM_DAYS.some((d) => d.startsWith('2027')));
});

test('백테스트: 10시에 연 날도 지수를 본 뒤(첫 5분 끝)에 산다', () => {
  const { data, day } = makeDay({ 0: () => 103, idx: (t) => 100 + (t - 540) / 1000 }, {});
  const get = data.minute.get;
  data.minute.get = (s, d) => { const b = get(s, d); return b && d === day ? b.filter((x) => x.t >= 600) : b; };
  const r = simulateStrategy('selective', data, [day], { recordBuys: true, calmRest: 'all' });
  assert.equal(r.buyLog[0].symbol, FIXED_UNIVERSE[0].symbol);
  assert.ok(r.buyLog[0].t > 600 && r.buyLog[0].t <= 605, String(r.buyLog[0].t));
});

test('개장 시간을 엔진·홈에서 따로 계산하지 않는다', () => {
  for (const f of ['auto-trade-check.js', 'auto-trade-status.js']) assert.match(fs.readFileSync(new URL('../api/' + f, import.meta.url), 'utf8'), /krOpenMinOf\(/);
});
