// /api/_entryrules.js
// 전략 규칙 한 곳: "언제 사나 · 시장 필터 · 몇 종목까지 · 며칠까지 · 얼마씩"을 여기에만 적어요. _로 시작해서 Vercel 함수 개수에 안 잡혀요.
// 자동매매(auto-trade-check.js)와 백테스트(_strategy-sim.js)가 모두 이 파일을 읽어요.
// 왜: 예전엔 같은 조건이 두 파일에 따로 적혀 있어서, 한쪽만 바뀌면 백테스트가 실제와 다른 종목을 사도 몰랐어요(2026-12-11에 발견).
// 그래서 전략의 숫자·조건을 바꿀 땐 여기만 고쳐요. 두 파일에 조건을 다시 적지 말 것(tests/same-rules.test.mjs가 막아요).

import { BASE_RISK, SWING_MAX_HOLD_DAYS } from './_strategies.js';
import { normalizeDaytrade } from './_daytrade.js';
import { INTRADAY_RULES } from './_intraday.js';
import { newHighSignal } from './_newhigh.js';
import { DIP_NEXTDAY, DIP_CLOSE, INVERSE_RULE, dipNextDaySignal, dipCloseSignal, inverseSignal, avgRestOf, STAGED_DIP, stagedDipSignal } from './_bear.js';

const VOL_SIZED_RISK = { positionPct: 10, stopLossPct: 2, takeProfitPct: 4, maxTradesPerDay: INTRADAY_RULES.maxBuysPerDay }; // 손절·금액은 종목마다 정하고(sizeByVolatility) 이건 예비값

// band: 어제 종가보다 몇 %일 때 사는지(min~max). from:'down'이면 내려오면서 닿는 전략이에요.
// moment: 등락률만이 아니라 시각·저가 등 "그 순간"을 봐야 하는 전략(백테스트가 분봉을 따라가며 swingBuySignal을 불러요).
// gate: 시장 필터 종류(_bear.js marketGate), maxPositions: 동시에 들 수 있는 종목 수, maxHoldDays: 최대 보유 평일 수
// maxExposurePct: 이 전략이 들고 있을 수 있는 주식(원금 대비 %). 없으면 공통 30%.
// 돈 나누기(2026-12-20 사용자 요청): 1천만원을 함께 쓰면서 급락 평단·진화형을 1.5배로 늘리고 모멘텀·신중한 선별을 절반으로 줄였어요.
// 한 번 사는 돈(positionPct)과 한도(maxExposurePct)를 같은 비율로 바꿔요. 40여 가지 중 2018년부터 네 기간이 모두 나아진 조합이에요.
// 한 번 살 돈보다 한 주가 비싸면 건너뛰어요(사용자 결정 2026-12-20). 모멘텀이 비싼 종목을 한 주씩 사게도 시험했는데, 최근 15개월은 더 벌었지만
// 그 이익의 88%가 SK하이닉스·삼성전기였고 2018~2025년엔 비싼 종목에서 손해였어요. 2018년부터 이어 보면 건너뛰기와 같았어요.
export const STRATEGY_RULES = {
  momentum: { swing: true, gate: 'swing', band: { min: 1 }, maxExposurePct: 15 },
  pullback: { swing: true, gate: 'swing', band: { min: 0.01, max: 2 } }, // 0%보다 크고 2% 이하
  breakout: { swing: true, gate: 'swing', band: { min: 4 } },
  reversal: { swing: true, gate: 'dip', band: { min: -6, max: -2, from: 'down' } },
  selective: { swing: true, gate: 'swing', band: { min: 2.5 }, maxExposurePct: 15 },
  wideswing: { swing: true, gate: 'swing', band: { min: 1.5 } },
  // 진화형(사이클 지도, _cycle.js): 내리는 장의 급락 종목도 사야 해서 시장 필터는 'dip'(-2% 넘게 무너진 날만 쉬기), 성적표와 같은 10거래일 보유.
  // 익절(2026-12-21 사용자 질문으로 다시 시험): 처음 값(+15% 절반·+30% 나머지)은 483번 판 중 82번만 닿아 거의 안 쓰였어요.
  // +10%에 한 번에 다 팔기는 최근 15개월 수익은 같고(+19.2%) 크게 빠진 폭이 -15.6%→-9.7%, 2020~2026 일봉 +85.6%→+127.2%.
  // 이웃 값(+9%·+11%)도 해마다 합이 지금보다 나아서(52 vs 44) 우연이 아니라고 봤어요. 10/20 나눠 팔기는 최근엔 좋았지만 이웃 값(8/16·12/24)이 나빠 안 씀.
  evolved: { swing: true, gate: 'dip', maxHoldDays: 10, maxExposurePct: 45, risk: { positionPct: 12, stopLossPct: 12, takeProfitPct: 10, maxTradesPerDay: 5 } },
  baseline: { gate: 'none' },
  'dip-nextday': { swing: true, moment: true, gate: 'dip', maxPositions: 5, maxHoldDays: DIP_NEXTDAY.maxHoldDays },
  'dip-solo': { swing: true, moment: true, gate: 'solo', maxPositions: 5, maxHoldDays: DIP_CLOSE.maxHoldDays },
  // 급락한 날 15시에 사는 전략이라, 같은 시각에 절반을 파는 "위험 줄이기"를 켜 두면 사자마자 팔려요. 이 전략만 빼요.
  'crash-rebound': { swing: true, moment: true, gate: 'crash', maxPositions: 5, maxHoldDays: DIP_CLOSE.maxHoldDays, noRiskCut: true },
  // 급락 평단 낮추기(2026-12-13): 시장과 상관없이 15시대에 -5% 넘게 빠진 종목을 사요(켜고 끄기는 사용자가 시장을 보고 정해요).
  // 추가매수가 있어서 공통 안전장치 두 개를 이 전략만 바꿔요:
  //  - 스윙 보유 30% 한도 → 90%(한 종목 처음 9% × 최대 3번). 30%면 더 사기가 막혀요.
  //  - 장 마감 전 위험 줄이기 빼기(사는 시각과 겹쳐서 사자마자 팔려요).
  //  - 끄면 들고 있는 주식을 바로 팔지 않고, 새로 사거나 더 사지만 않고 규칙대로 마무리해요(keepOnOff). 하락 중에 끄면 바닥에서 팔게 되니까요.
  //  - 보유 기한 10거래일: 기한 없이 들고 가 보기도 했는데(2026-12-13) +18.6%로 10일(+21.4%)보다 낮았고, 물린 종목이
  //    자리를 오래(최대 249일) 차지해 매매가 절반으로 줄어서 10일로 되돌렸어요.
  // 하루 손실 1.5% 한도는 그대로예요(손절이 없어서 보유 기한에 판 날에만 걸려요).
  // 사는 날은 설정(cfg.dipAvgDays)으로 골라요: auto 과열기엔 쉬기(기본, restOf) / all 매일 / drop 코스피200이 -2% 넘게 빠진 날만(gateOf).
  // 최대 10종목(2026-12-13 사용자 요청): 5종목 +37.1%(낙폭 -7.5%) → 10종목 +48.0%(-9.2%). 15종목·제한 없음은 수익 그대로·낙폭 -12%.
  'dip-avg': { swing: true, moment: true, gate: 'none', maxPositions: 10, maxHoldDays: 10, noRiskCut: true, maxExposurePct: 90, keepOnOff: true },
  // 52주 신고가(2026-12-23): 시장 필터·보유 기한·위험 줄이기를 넣으면 시험에서 나아지지 않아 모두 뺐어요. 한도 30%(10종목 × 3%)는 사용자 결정.
  'new-high': { swing: true, moment: true, gate: 'none', maxPositions: 10, noMaxHold: true, noRiskCut: true, maxExposurePct: 30 },
  inverse: { swing: true, gate: 'none', maxPositions: 1, maxHoldDays: INVERSE_RULE.maxHoldDays, etf: true, noRiskCut: true },
  daytrade: { day: true, gate: 'up' },
  scalp: { day: true, gate: 'up' },
  'opening-breakout': { day: true, gate: 'up', maxPositions: INTRADAY_RULES.maxPositions, sizeVol: true, risk: VOL_SIZED_RISK },
  'vwap-pullback': { day: true, gate: 'up', maxPositions: INTRADAY_RULES.maxPositions, sizeVol: true, risk: VOL_SIZED_RISK },
  // 단계별 저점 매수(2026-12-20부터 하룻밤): 15시에 사서 다음 날 아침에 팔아요. 사는 시각이 "위험 줄이기"와 겹쳐서 그건 빼고,
  // 하룻밤만 들고 가서 보유 한도는 30% 대신 60%(6종목 × 7%라 보통 40% 안팎이에요).
  'staged-dip': { swing: true, moment: true, gate: 'dip', maxPositions: 6, maxHoldDays: STAGED_DIP.maxHoldDays, noRiskCut: true, maxExposurePct: 60 },
  'dip-rebound': { day: true, gate: 'bear', maxPositions: 3, sizeVol: true, risk: { positionPct: 10, stopLossPct: 2, takeProfitPct: 3, maxTradesPerDay: 4 } }
};

// 시장 필터 종류. 급락 평단 낮추기만 설정으로 바뀌어요(자동매매·백테스트가 같이 씀).
// 2025-09~2026-12 백테스트: 매일 +21.4%(낙폭 -9.5%), 시장 -2% 넘게 빠진 날만 +29.5%(낙폭 -5.9%), -3%만 +20.0%.
// -3%가 -2%보다 낮아서 -2%가 우연히 맞은 숫자일 수 있어, 기본은 끄고(매일) 사용자가 고르게 했어요(2026-12-13).
export function gateOf(id, cfg) {
  const r = STRATEGY_RULES[id] || {};
  if (id === 'dip-avg' && dipAvgDaysOf(cfg) === 'drop') return 'avgdrop';
  return r.gate || 'up';
}

// 급락 평단 낮추기의 "사는 날": all 매일 / auto 과열기엔 자동으로 쉬기(기본) / drop 시장 -2% 넘게 빠진 날만.
// 예전 설정(dipAvgDropOnly: true)은 drop으로 읽어요.
export const DIP_AVG_DAYS = ['auto', 'all', 'drop'];
export function dipAvgDaysOf(cfg) {
  if (cfg && DIP_AVG_DAYS.includes(cfg.dipAvgDays)) return cfg.dipAvgDays;
  return cfg && cfg.dipAvgDropOnly ? 'drop' : 'auto';
}

// "오르면 사는" 스윙 3개가 쉬는 시장: 코스피200이 60일 평균 아래일 때(2026-12-20).
// 2018~2026 일봉으로 보면 이런 시장에선 반짝 오른 종목이 다시 밀려 손절되는 일이 많았어요. 쉬면 신중한 선별이 5분봉 +10.7% → +14.6%,
// 2018~2025 일봉 합계 -34% → -21%예요. 강한 돌파는 비슷하고(+15.1 → +15.4%), 모멘텀은 조금 줄지만(+6.8 → +5.9%) 낙폭이 작아졌어요.
export const TREND_REST_IDS = ['selective', 'breakout', 'momentum'];
export const TREND_REST = ['auto', 'all']; // 설정 cfg.trendRest: auto 쉬기(기본) / all 매일
export const trendRestOf = (cfg) => (cfg && cfg.trendRest === 'all' ? 'all' : 'auto');

// 보통 시장에 쉬는 전략(2026-12-28 사용자 아이디어: 급등·급락한 특수한 시장과 보통 시장을 나눠 전략을 쓰기).
// 코스피200이 최근 20거래일에 ±8% 안에서 움직였으면 "보통"이에요. 2018~2025년엔 날의 86~91%가 보통이었는데 최근 15개월은 38%뿐이라,
// 최근에 좋아 보인 전략은 특수한 시장에 맞춰진 것이었어요. 보통 시장엔 급락 평단 낮추기·진화형만 새로 사게 했더니
// 함께 쓰는 지갑의 가장 큰 낙폭이 2018~2020 -37→-22%, 2021~2022 -31→-9%, 2023~2025.8 -26→-18%, 최근 -17→-15%로 줄었어요(나쁜 쪽 계산).
// 더 버는 규칙은 아니에요: 최근 수익은 +108→+101%로 조금 줄고, 좋은 쪽 계산으론 2018~2020·2023~2025.8에도 덜 벌었어요. 기준을 6·10·12%로 바꿔도 비슷해요.
// 시험에 없던 전략(52주 신고가·단계별 저점 매수·미국)과 폭락 보험(인버스)은 그대로 둬요.
export const CALM_REST_IDS = ['selective', 'breakout', 'momentum', 'dip-solo', 'crash-rebound'];
export const CALM = { movePct: 8 }; // 최근 20거래일(_bear.js BEAR_TREND.retDays) 등락이 이보다 크면 급등·급락
export const CALM_REST = ['auto', 'all']; // 설정 cfg.calmRest: auto 쉬기(기본) / all 매일
export const calmRestOf = (cfg) => (cfg && cfg.calmRest === 'all' ? 'all' : 'auto');
// 지금 시장: hot 급등 / crash 급락 / calm 보통 / null 모름. trend는 어제 종가까지 본 값(_bear.js bearTrendOf)
export function marketMoodOf(trend) {
  if (!trend || typeof trend.ret20 !== 'number') return null;
  return trend.ret20 >= CALM.movePct ? 'hot' : trend.ret20 <= -CALM.movePct ? 'crash' : 'calm';
}

// 오늘 새로 사지 않고 쉬는지(시장 필터와 별개). 이미 산 종목의 더 사기·팔기는 그대로 해요.
export function restOf(id, cfg, trend, idxChg) {
  if (id === 'dip-avg' && dipAvgDaysOf(cfg) === 'auto') return avgRestOf(trend, idxChg);
  if (TREND_REST_IDS.includes(id) && trendRestOf(cfg) === 'auto' && trend && typeof trend.vsMa === 'number' && trend.vsMa < 0) {
    return { rest: true, kind: 'below', why: `코스피200이 60일 평균보다 ${trend.vsMa}% 아래라 쉬어요` };
  }
  if (CALM_REST_IDS.includes(id) && calmRestOf(cfg) === 'auto' && marketMoodOf(trend) === 'calm') {
    return { rest: true, kind: 'calm', why: `보통 시장(최근 20거래일 ${trend.ret20 >= 0 ? '+' : ''}${trend.ret20}%)이라 쉬어요` };
  }
  return { rest: false };
}

// 최대 보유 일수(평일). 스윙은 따로 정하지 않으면 20일, 단타·기준선은 없음(null)
export function maxHoldOf(id) {
  const r = STRATEGY_RULES[id];
  if (r && r.noMaxHold) return null; // 보유 기한 없음(목표가에 닿을 때까지)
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

// 스윙·기준선의 "지금 살까?" (단타는 _intraday.js intradayBuySignal). daily: { d1 }, trend: 시장 흐름(_bear.js bearTrendOf)
export function swingBuySignal(id, q, { daily, minutes, trend, lateMin = 0 } = {}) {
  if (id === 'baseline') return true;
  if (id === 'dip-nextday') return dipNextDaySignal(q, daily, minutes);
  if (id === 'dip-solo' || id === 'crash-rebound' || id === 'dip-avg') return dipCloseSignal(q, minutes);
  if (id === 'staged-dip') return stagedDipSignal(q, minutes);
  if (id === 'new-high') return newHighSignal(q, typeof minutes === 'number' ? minutes - lateMin : minutes); // 살 종목은 밤에 정한 목록으로 이미 걸러져 있어요. 늦게 여는 날은 그만큼 늦게까지 사요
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
