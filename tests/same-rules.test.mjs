// 자동매매와 백테스트가 같은 규칙을 쓰는지 확인해요.
// 왜: 같은 조건이 두 파일에 따로 적혀 있어서 백테스트가 실제와 다른 종목을 산 적이 있어요(2026-12-11).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { STRATEGY_DEFS } from '../api/auto-trade-check.js';
import { SIM_STRATEGY_IDS, strategyProfile, simulateStrategy } from '../api/_strategy-sim.js';
import { STRATEGY_RULES, baseRiskOf, maxHoldOf } from '../api/_entryrules.js';
import { horizonOf } from '../api/_strategies.js';
import { SWING_MAX_HOLD_DAYS } from '../api/_strategies.js';
import { FIXED_UNIVERSE } from '../api/_universe.js';
import { makeDay } from './make-day.mjs';

const read = (f) => fs.readFileSync(new URL('../api/' + f, import.meta.url), 'utf8');

test('자동매매의 모든 전략이 규칙 표에 있고, 백테스트도 할 수 있다', () => {
  for (const d of STRATEGY_DEFS) {
    assert.ok(STRATEGY_RULES[d.id], d.id + ' 규칙이 _entryrules.js에 없음');
    assert.ok(SIM_STRATEGY_IDS.includes(d.id), d.id + ' 백테스트가 없음');
    assert.equal(!!STRATEGY_RULES[d.id].day, horizonOf(d.id) === 'day', d.id + ' 단타/스윙 구분이 다름');
  }
});

test('시장 필터·종목 수·보유 기한·금액이 양쪽에서 같다', () => {
  for (const cfg of [{}, { daytrade: { positionPct: 20, stopLossPct: 3 } }]) for (const d of STRATEGY_DEFS) {
    const p = strategyProfile(d.id, { daytrade: cfg.daytrade });
    assert.equal(p.gate, d.gate, d.id + ' 시장 필터');
    assert.equal(p.intraday, !!d.intraday, d.id + ' 단타 여부');
    assert.equal(p.maxPositions, d.maxPositions || null, d.id + ' 종목 수');
    assert.equal(p.maxHold, d.noMaxHold ? null : d.maxHoldDays || (d.horizon === 'swing' ? SWING_MAX_HOLD_DAYS : null), d.id + ' 보유 기한');
    assert.equal(!!p.noMaxHold, !!d.noMaxHold, d.id + ' 기한 없음');
    assert.equal(p.maxHold, maxHoldOf(d.id));
    assert.equal(p.sizeVol, !!d.sizeFor, d.id + ' 금액 정하는 법');
    assert.equal(p.etf, !!d.etf); assert.equal(p.noRiskCut, !!d.noRiskCut);
    assert.deepEqual(p.risk, d.getRisk(cfg), d.id + ' 금액·손절·익절');
    assert.deepEqual(p.risk, baseRiskOf(d.id, cfg.daytrade));
  }
});

test('같은 등락률에서 자동매매가 사면 백테스트도 산다', () => {
  for (const id of Object.keys(STRATEGY_RULES).filter((x) => STRATEGY_RULES[x].band)) {
    const def = STRATEGY_DEFS.find((d) => d.id === id);
    for (let chg = -8; chg <= 8; chg += 0.25) {
      const price = 100000 * (1 + chg / 100);
      const { data, day } = makeDay({ 0: () => price }, { base: 100000 });
      const sim = simulateStrategy(id, data, [day], { recordBuys: true, calmRest: 'all' });
      const real = def.shouldBuy({ symbol: FIXED_UNIVERSE[0].symbol }, { price, changePct: chg }, {});
      assert.equal(sim.buyLog.some((b) => b.symbol === FIXED_UNIVERSE[0].symbol), real, `${id} ${chg}%`);
    }
  }
});

test('모든 전략의 "살까?"가 오류 없이 돈다', () => { // 문법 검사는 빠뜨린 import를 못 잡아요
  const q = { symbol: '005930', price: 103, changePct: 3, open: 100, high: 104, low: 99, vwap: 101 };
  for (const d of STRATEGY_DEFS) {
    d.shouldBuy({ symbol: '005930' }, q, { _minutes: 600, _intraday: { ranges: {}, touches: {} }, _daily: {}, _bearTrend: null });
    if (d.intraday) assert.ok(d.dayRules({}).closeAt, d.id);
    if (d.exitSignal) d.exitSignal({ _bearTrend: null });
  }
});

test('조건·숫자를 두 파일에 다시 적지 않았다', () => {
  const eng = read('auto-trade-check.js'), sim = read('_strategy-sim.js');
  const defs = eng.slice(eng.indexOf('const STRATEGY_DEFS = ['), eng.indexOf('];', eng.indexOf('const STRATEGY_DEFS = [')));
  for (const w of ['shouldBuy', 'getRisk', 'changePct', 'positionPct', 'gate:', 'maxPositions', 'maxHoldDays']) assert.ok(!defs.includes(w), `auto-trade-check.js 전략 정의에 ${w}를 적지 말고 _entryrules.js에 두세요`);
  assert.ok(!/\bpc \* (0|1)\.\d/.test(sim), '_strategy-sim.js에 등락률 숫자를 적지 말고 _entryrules.js에 두세요');
  assert.ok(!sim.includes('BASE_RISK'), '_strategy-sim.js는 baseRiskOf를 쓰세요');
});
