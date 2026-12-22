// 인버스는 큰 폭락 때만 켜지는 보험이에요(2026-12-22). 조금 빠진 날 사거나, 예전 기록을 보고 엉뚱하게 사고파는 일을 막아요.
import test from 'node:test';
import assert from 'node:assert/strict';
import { INVERSE_RULE, bearTrendOf, inverseShouldExit, inverseSignal } from '../api/_bear.js';

const flat = Array(70).fill(100);
const after = (...days) => bearTrendOf(flat.concat(days));

test('천천히 빠질 땐 쉬고, 5일 만에 크게 무너지면 산다', () => {
  assert.equal(after(99.5, 99, 98.5, 98, 97.5).on, false);
  const slow = after(...Array.from({ length: 20 }, (_, i) => 100 - (i + 1) * 0.4)); // 20일에 -8%: 옛 규칙이면 샀을 날
  assert.ok(slow.ret20 <= -5 && slow.vsMa < 0);
  assert.equal(slow.on, false);
  const crash = after(99, 97, 95, 94, 92);
  assert.ok(crash.ret5 <= INVERSE_RULE.dropPct);
  assert.equal(crash.on, true);
  assert.equal(inverseShouldExit(crash), false); // 사자마자 팔지 않아요
});

test('바닥에서 충분히 되돌아오거나 60일 평균을 넘으면 판다', () => {
  assert.equal(inverseShouldExit(after(97, 94, 90, 85, 80, 82)), false); // 바닥에서 +2.5%
  const back = after(97, 94, 90, 85, 80, 85);
  assert.ok(back.up10 >= INVERSE_RULE.reboundPct);
  assert.equal(inverseShouldExit(back), true);
  assert.equal(back.on, false); // 되돌아온 날 다시 사지 않아요
  assert.equal(inverseShouldExit({ vsMa: 0.5, ret5: -1, up10: 1 }), true);
});

test('흐름을 모르거나 옛 모양 기록이면 사지도 팔지도 않는다', () => {
  for (const t of [null, undefined, { on: true, vsMa: -8, ret20: -9, ret10: -7 }]) {
    assert.equal(inverseSignal(t), false);
    assert.equal(inverseShouldExit(t), false);
  }
});
