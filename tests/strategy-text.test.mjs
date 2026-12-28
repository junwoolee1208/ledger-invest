// 전략 카드의 설명이 실제 규칙과 맞는지 확인해요. 규칙만 바꾸고 설명을 잊는 일(옛 성적 +52%가 남아 있던 문제, 2026-12-20)을 막아요.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { BASE_RISK, COMMON_RULES, RETIRED_IDS, STRATEGY_IDS, STRATEGY_NAMES, SWING_MAX_HOLD_DAYS, horizonOf } from '../api/_strategies.js';
import { CALM, CALM_REST_IDS, STRATEGY_RULES, TREND_REST_IDS, baseRiskOf, maxHoldOf } from '../api/_entryrules.js';
import { DEFAULT_METHODS } from '../api/_methods.js';
import { AVG_REST, BEAR_TREND, DIP_CLOSE, DIP_NEXTDAY, DIP_REBOUND, INVERSE_RULE, STAGED_DIP, inverseShouldExit, inverseSignal, marketGate } from '../api/_bear.js';
import { SCALP_MIN_CHANGE_PCT, breakoutSignal, dayRulesFor, pullbackSignal, sizeByVolatility } from '../api/_intraday.js';
import { CYCLE, cyclePicks } from '../api/_cycle.js';
import { NEW_HIGH, newHighPlan, newHighShouldExit, newHighSignal, newHighState } from '../api/_newhigh.js';
import { SIM_STRATEGY_IDS } from '../api/_strategy-sim.js';

const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const grab = (name, open, close) => { const i = html.indexOf(`var ${name} = ${open}`); assert.ok(i > 0, name); return new Function('return ' + html.slice(i + name.length + 7, html.indexOf(`\n  ${close};`, i) + 4))(); };
const DEFS = Object.fromEntries(grab('AT_STRATEGY_DEFS', '[', ']').map((d) => [d.id, d])), TESTS = grab('AT_TESTS', '{', '}');
const textOf = (id) => [DEFS[id].easy, DEFS[id].rules, DEFS[id].detail].join(' ');

test('모든 전략에 이름·한 줄 설명·자세한 설명이 있고, 시험할 수 있는 전략엔 시장과 성적이 있다', () => {
  STRATEGY_IDS.forEach((id) => {
    const d = DEFS[id];
    assert.ok(d && d.easy && d.detail, id);
    assert.equal(d.name, STRATEGY_NAMES[id]);
    assert.equal(d.horizon, horizonOf(id), id);
  });
  SIM_STRATEGY_IDS.filter((id) => !RETIRED_IDS.includes(id)).forEach((id) => {
    const t = TESTS[id];
    assert.ok(t && t.market && t.recent.length === 4 && t.recent.concat(t.old || []).every(Number.isFinite), id);
  });
});

test('성적 숫자는 설명 글에 섞어 쓰지 않는다(AT_TESTS에만)', () => {
  Object.keys(DEFS).forEach((id) => assert.ok(!/백테스트/.test(textOf(id)), id));
});

test('설명 속 숫자가 실제 규칙과 같다', () => {
  const R = STRATEGY_RULES, has = (id, ...list) => list.forEach((x) => assert.ok(textOf(id).includes(x), `${id}: 설명에 "${x}"가 없어요`));
  ['momentum', 'breakout', 'selective'].forEach((id) => has(id, `${R[id].band.min}% 이상`));
  has('momentum', `최대 ${SWING_MAX_HOLD_DAYS}거래일`);
  has('pullback', `0~${R.pullback.band.max}%`);
  has('reversal', `${-R.reversal.band.max}~${-R.reversal.band.min}%`);
  ['breakout', 'selective'].forEach((id) => has(id, `-${BASE_RISK[id].stopLossPct}%에서`, `+${BASE_RISK[id].takeProfitPct}%`));
  has('selective', `(${BASE_RISK.selective.positionPct}%)`);
  Object.keys(DEFS).forEach((id) => assert.equal(/60일 평균 아래면 쉬어요/.test(DEFS[id].easy), TREND_REST_IDS.includes(id), id));
  Object.keys(DEFS).forEach((id) => assert.equal(/급등·급락 시장에서만 사요/.test(DEFS[id].easy), CALM_REST_IDS.includes(id), id));
  assert.ok(html.includes(`최근 ${BEAR_TREND.retDays}거래일 동안 ${CALM.movePct}% 넘게 오르거나 내렸을 때만 새로 사요`), '설정 설명의 급등·급락 기준');
  has('scalp', `${SCALP_MIN_CHANGE_PCT}%만 올라도`, dayRulesFor('scalp').buyEnd, dayRulesFor('scalp').closeAt);
  const ob = dayRulesFor('opening-breakout');
  has('opening-breakout', `${ob.buyStart}~${ob.buyEnd}`, `동시에 ${ob.maxPositions}종목`, `하루 ${ob.maxBuysPerDay}번`, `${ob.dailyLossLimitPct}%`);
  const ev = baseRiskOf('evolved');
  has('evolved', `최대 ${maxHoldOf('evolved')}거래일`, `손절 ${ev.stopLossPct}%`, `익절 ${ev.takeProfitPct}%`, `비중 ${ev.positionPct}%`, '강한 업종만');
  has('new-high', `${NEW_HIGH.highDays}거래일 최고가`, `${NEW_HIGH.maDays}일 평균 아래`, `최근 ${NEW_HIGH.rankDays}일`, `${NEW_HIGH.buyUntilMin / 60}시가 지나면`, `최대 ${R['new-high'].maxPositions}종목`, `비중 ${BASE_RISK['new-high'].positionPct}%`, `-${BASE_RISK['new-high'].stopLossPct}%에서`, `한도는 ${R['new-high'].maxExposurePct}%`);
  has('staged-dip', `${STAGED_DIP.maxFromOpen}~${STAGED_DIP.minFromOpen}%`, `최대 ${R['staged-dip'].maxPositions}종목`, `비중 ${BASE_RISK['staged-dip'].positionPct}%`);
  has('dip-nextday', `${DIP_NEXTDAY.maxD1}%`, `${DIP_NEXTDAY.minChangePct}%`, `최대 ${DIP_NEXTDAY.maxHoldDays}거래일`, `손절 ${BASE_RISK['dip-nextday'].stopLossPct}%`);
  has('dip-rebound', `${DIP_REBOUND.maxFromOpen}%`, dayRulesFor('dip-rebound').closeAt);
  has('dip-solo', `${DIP_CLOSE.maxChangePct}%`, `${DIP_CLOSE.soloMinIndexPct}% 위`, `최대 ${R['dip-solo'].maxPositions}개`, `비중 ${BASE_RISK['dip-solo'].positionPct}%`);
  has('crash-rebound', `${DIP_CLOSE.crashMaxIndexPct}% 아래`, `최대 ${R['crash-rebound'].maxPositions}개`, `비중 ${BASE_RISK['crash-rebound'].positionPct}%`);
  const m = DEFAULT_METHODS['dip-avg'].buy;
  has('dip-avg', `최대 ${R['dip-avg'].maxPositions}개`, `최대 ${maxHoldOf('dip-avg')}거래일`, `${m.quickTakePct}%`, `${m.swingTakePct}%`, `${m.addPct}% 더 빠질`, `최대 ${m.times}번`, `${R['dip-avg'].maxExposurePct}%`);
  has('inverse', `${BEAR_TREND.maDays}일 평균`, `${INVERSE_RULE.dropDays}거래일 동안 ${INVERSE_RULE.dropPct}%`, `${INVERSE_RULE.lowDays}거래일 바닥에서 +${INVERSE_RULE.reboundPct}%`, `비중 ${BASE_RISK.inverse.positionPct}%`, `손절 ${BASE_RISK.inverse.stopLossPct}%`);
});

// 규칙의 지문: 전략의 숫자나 판단 코드가 바뀌면 달라져요.
const EXTRA = {
  'new-high': [NEW_HIGH, newHighState, newHighPlan, newHighSignal, newHighShouldExit], evolved: [CYCLE, cyclePicks], 'staged-dip': [STAGED_DIP], 'dip-nextday': [DIP_NEXTDAY], 'dip-rebound': [DIP_REBOUND, sizeByVolatility], inverse: [BEAR_TREND, INVERSE_RULE, inverseSignal, inverseShouldExit],
  'dip-solo': [DIP_CLOSE], 'crash-rebound': [DIP_CLOSE], 'dip-avg': [DIP_CLOSE, AVG_REST], scalp: [SCALP_MIN_CHANGE_PCT],
  'opening-breakout': [breakoutSignal, sizeByVolatility], 'vwap-pullback': [pullbackSignal, sizeByVolatility]
};
const plain = (x) => (typeof x === 'function' ? x.toString().replace(/\/\/.*$/gm, '').replace(/\s+/g, ' ') : x); // 주석·줄바꿈만 바뀐 건 괜찮아요
const printOf = (id) => createHash('sha256').update(JSON.stringify([STRATEGY_RULES[id], baseRiskOf(id), DEFAULT_METHODS[id], dayRulesFor(id), TREND_REST_IDS.includes(id),
  COMMON_RULES, plain(marketGate), (EXTRA[id] || []).map(plain), ...(CALM_REST_IDS.includes(id) ? [CALM] : [])])).digest('hex').slice(0, 12);

test('규칙이 바뀌면 설명과 시험 성적을 다시 확인한다', () => {
  const saved = JSON.parse(fs.readFileSync(new URL('./strategy-text.json', import.meta.url), 'utf8')), now = Object.fromEntries(Object.keys(TESTS).map((id) => [id, printOf(id)]));
  const changed = Object.keys(now).filter((id) => saved[id] !== now[id]);
  assert.deepEqual(changed, [], `규칙이 바뀌었어요: ${changed.join(', ')}. index.html의 AT_STRATEGY_DEFS·AT_TESTS를 다시 시험한 값으로 고친 뒤 tests/strategy-text.json을 이렇게 바꿔요:\n${JSON.stringify(now, null, 1)}`);
});
