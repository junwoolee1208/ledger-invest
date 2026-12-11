// /api/_entryrules.js
// 전략 규칙 한 곳: "언제 사나 · 시장 필터 · 몇 종목까지 · 며칠까지 · 얼마씩"을 여기에만 적어요. _로 시작해서 Vercel 함수 개수에 안 잡혀요.
// 자동매매(auto-trade-check.js)와 백테스트(_strategy-sim.js)가 모두 이 파일을 읽어요.
// 왜: 예전엔 같은 조건이 두 파일에 따로 적혀 있어서, 한쪽만 바뀌면 백테스트가 실제와 다른 종목을 사도 몰랐어요(2026-12-11에 발견).
// 그래서 전략의 숫자·조건을 바꿀 땐 여기만 고쳐요. 두 파일에 조건을 다시 적지 말 것(tests/same-rules.test.mjs가 막아요).

import { BASE_RISK, SWING_MAX_HOLD_DAYS } from './_strategies.js';
import { normalizeDaytrade } from './_daytrade.js';
import { INTRADAY_RULES } from './_intraday.js';
import { DIP_NEXTDAY, INVERSE_RULE, dipNextDaySignal, inverseSignal } from './_bear.js';

const VOL_SIZED_RISK = { positionPct: 10, stopLossPct: 2, takeProfitPct: 4, maxTradesPerDay: INTRADAY_RULES.maxBuysPerDay }; // 손절·금액은 종목마다 정하고(sizeByVolatility) 이건 예비값

// band: 어제 종가보다 몇 %일 때 사는지(min~max). from:'down'이면 내려오면서 닿는 전략이에요.
// gate: 시장 필터 종류(_bear.js marketGate), maxPositions: 동시에 들 수 있는 종목 수, maxHoldDays: 최대 보유 평일 수
export const STRATEGY_RULES = {
  momentum: { swing: true, gate: 'swing', band: { min: 1 } },
  pullback: { swing: true, gate: 'swing', band: { min: 0.01, max: 2 } }, // 0%보다 크고 2% 이하
  breakout: { swing: true, gate: 'swing', band: { min: 4 } },
  reversal: { swing: true, gate: 'dip', band: { min: -6, max: -2, from: 'down' } },
  selective: { swing: true, gate: 'swing', band: { min: 2.5 } },
  wideswing: { swing: true, gate: 'swing', band: { min: 1.5 } },
  evolved: { swing: true, gate: 'swing' },
  baseline: { gate: 'none' },
  'dip-nextday': { swing: true, gate: 'dip', maxPositions: 5, maxHoldDays: DIP_NEXTDAY.maxHoldDays },
  inverse: { swing: true, gate: 'none', maxPositions: 1, maxHoldDays: INVERSE_RULE.maxHoldDays, etf: true, noRiskCut: true },
  daytrade: { day: true, gate: 'up' },
  scalp: { day: true, gate: 'up' },
  'opening-breakout': { day: true, gate: 'up', maxPositions: INTRADAY_RULES.maxPositions, sizeVol: true, risk: VOL_SIZED_RISK },
  'vwap-pullback': { day: true, gate: 'up', maxPositions: INTRADAY_RULES.maxPositions, sizeVol: true, risk: VOL_SIZED_RISK },
  'staged-dip': { day: true, gate: 'dip', maxPositions: 4 },
  'dip-rebound': { day: true, gate: 'bear', maxPositions: 3, sizeVol: true, risk: { positionPct: 10, stopLossPct: 2, takeProfitPct: 3, maxTradesPerDay: 4 } }
};

// 최대 보유 일수(평일). 스윙은 따로 정하지 않으면 20일, 단타·기준선은 없음(null)
export function maxHoldOf(id) {
  const r = STRATEGY_RULES[id];
  return r ? r.maxHoldDays || (r.swing ? SWING_MAX_HOLD_DAYS : null) : null;
}

// 전략의 기본 금액·손절·익절·하루 매수 횟수(자동조정·사용자 설정은 부르는 쪽에서 덮어써요)
export function baseRiskOf(id, daytradeCfg) {
  if (id === 'daytrade') {
    const s = normalizeDaytrade(daytradeCfg);
    return { positionPct: s.positionPct, stopLossPct: s.stopLossPct, takeProfitPct: s.takeProfitPct, maxTradesPerDay: s.maxBuysPerDay };
  }
  const r = STRATEGY_RULES[id];
  return Object.assign({}, (r && r.risk) || BASE_RISK[id] || BASE_RISK.baseline);
}

export const inBand = (band, changePct) => changePct !== null && changePct !== undefined &&
  (band.min === undefined || changePct >= band.min) && (band.max === undefined || changePct <= band.max);

// 스윙·기준선의 "지금 살까?" (단타는 _intraday.js intradayBuySignal). daily: { d1 }, trend: 느린 하락장 판단
export function swingBuySignal(id, q, { daily, minutes, trend } = {}) {
  if (id === 'baseline') return true;
  if (id === 'dip-nextday') return dipNextDaySignal(q, daily, minutes);
  if (id === 'inverse') return inverseSignal(trend);
  const r = STRATEGY_RULES[id];
  return !!(r && r.band && inBand(r.band, q.changePct));
}

// 숫자가 비었거나 너무 크고 작으면 안전한 범위로 맞춰요
export function clipRisk(r, fallback) {
  const f = fallback || { positionPct: 5, stopLossPct: 5, takeProfitPct: 10, maxTradesPerDay: 3 };
  return {
    positionPct: Math.max(1, Math.min(50, Number(r.positionPct) || f.positionPct)),
    stopLossPct: Math.max(1, Math.min(50, Number(r.stopLossPct) || f.stopLossPct)),
    takeProfitPct: Math.max(1, Math.min(200, Number(r.takeProfitPct) || f.takeProfitPct)),
    maxTradesPerDay: Math.max(1, Math.min(50, Math.round(Number(r.maxTradesPerDay) || f.maxTradesPerDay)))
  };
}

// 진화형·커스텀(가중치 점수) 전략의 금액·손절·익절. trailing 청산은 트레일링 폭을 손절로, 그 2.5배를 익절로 봐요(근사치).
export function evolvedRiskFrom(strategy) {
  const sizing = strategy.sizing || {}, exit = strategy.exit || {};
  const raw = exit.type === 'trailing'
    ? { stopLossPct: exit.trailingPct, takeProfitPct: (exit.trailingPct || 8) * 2.5 }
    : { stopLossPct: exit.stopLossPct, takeProfitPct: exit.takeProfitPct };
  return clipRisk({ positionPct: sizing.positionPct, stopLossPct: raw.stopLossPct, takeProfitPct: raw.takeProfitPct, maxTradesPerDay: sizing.maxPositions });
}
