// 자동매매가 장중에 계산하는 값이 "어제까지"만 보는지, 백테스트와 같은 값인지 확인해요.
// 왜: 오늘의 덜 끝난 봉이 섞여 진화형 점수와 시장 상황이 백테스트와 달랐고, 연휴 뒤엔 하락장을 놓쳤어요(2026-12-11에 발견).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { factorsAsOf, regimeAsOf, DAILY_LOOKBACK_DAYS } from '../api/_backtest-core.js';
import { prepareData } from '../api/_strategy-sim.js';
import { FIXED_UNIVERSE } from '../api/_universe.js';

// 날마다 조금씩 다르게 움직이는 가짜 일봉(drift: 하루 평균 %)
function makeBars(drift, days = 70) {
  const dates = [];
  for (let t = Date.parse('2026-08-03'); dates.length < days; t += 86400000) { const d = new Date(t); if (d.getUTCDay() % 6) dates.push(d.toISOString().slice(0, 10).replace(/-/g, '')); }
  const bars = {};
  FIXED_UNIVERSE.slice(0, 10).forEach((u, k) => {
    let p = 50000;
    bars[u.symbol] = dates.map((date, i) => { p *= 1 + (drift + 2.5 * Math.sin(i * 1.7 + k)) / 100; return { date, open: p * 0.995, high: p * 1.01, low: p * 0.98, close: p, volume: 1e6 * (1.5 + Math.sin(i + k)) }; });
  });
  return { dates, bars };
}

test('오늘의 덜 끝난 봉이 섞여 와도 판단이 바뀌지 않고, 백테스트와 같다', () => {
  for (const drift of [-0.8, 0, 0.8]) {
    const { dates, bars } = makeBars(drift), today = dates[dates.length - 1], prev = dates[dates.length - 2];
    const data = prepareData(bars, []);
    const partial = Object.fromEntries(Object.entries(bars).map(([s, r]) => [s, r.slice(0, -1).concat({ ...r[r.length - 1], close: r[r.length - 1].open * 1.2, volume: 10 })]));
    const before = Object.fromEntries(Object.entries(bars).map(([s, r]) => [s, r.slice(0, -1)]));
    assert.equal(regimeAsOf(partial, today), data.regimeByDate.get(prev));
    assert.equal(regimeAsOf(before, today), data.regimeByDate.get(prev));
    for (const s of Object.keys(bars)) {
      const v = factorsAsOf(partial[s], today);
      assert.deepEqual(v.factors, data.maps[s].get(today).factorsPrev);
      assert.deepEqual(v, factorsAsOf(before[s], today));
    }
  }
});
test('자료가 모자라면 시장 상황을 지어내지 않는다', () => {
  const { dates, bars } = makeBars(-1), short = Object.fromEntries(Object.entries(bars).map(([s, r]) => [s, r.slice(-15)]));
  assert.equal(regimeAsOf(short, dates[dates.length - 1]), null);
  assert.equal(regimeAsOf({}, '20261214'), null);
  assert.equal(factorsAsOf(short[FIXED_UNIVERSE[0].symbol], dates[dates.length - 1]), null);
});
test('긴 연휴가 있어도 거래일 21일이 넘게 받는다', () => assert.ok(DAILY_LOOKBACK_DAYS * 5 / 7 - 12 > 40)); // 100일 ≈ 평일 71일 − 넉넉히 휴일 12일
test('자동매매가 일봉 계산을 직접 하지 않는다', () => {
  const src = fs.readFileSync(new URL('../api/auto-trade-check.js', import.meta.url), 'utf8');
  for (const w of ['annotateWithFactors', 'classifyRegimeByDate']) assert.ok(!src.includes(w), w + ' 대신 factorsAsOf/regimeAsOf를 쓰세요');
});
