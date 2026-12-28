// /api/_strategies.js
// 내장 전략의 "이름"과 "기본 위험 규칙(손절/익절/비중/하루 한도)"을 한 곳에 모았습니다.
// 매매 엔진(auto-trade-check.js)과 설정·현황 화면(auto-trade-status.js)이 같은 값을 보도록 공유해요.
// (예전엔 두 파일에 따로 적혀 있어서, 한쪽만 고치면 화면에 보이는 숫자와 실제 매매 규칙이 어긋날 수 있었어요.)
// _로 시작해서 Vercel 함수 개수에 안 잡혀요.

// 화면에 보여줄 순서 그대로입니다.
export const STRATEGY_IDS = ['momentum', 'pullback', 'breakout', 'reversal', 'scalp', 'selective', 'wideswing', 'baseline', 'daytrade', 'evolved', 'regime-adaptive', 'opening-breakout', 'vwap-pullback', 'longterm',
  'staged-dip', 'dip-rebound', 'dip-nextday', 'inverse', 'dip-solo', 'crash-rebound', 'dip-avg', 'new-high', 'us-index', 'us-strong'];

export const STRATEGY_NAMES = {
  momentum: '모멘텀(추세 추종)', pullback: '눌림목(과열 회피)', breakout: '강한 돌파',
  reversal: '역추세(저가 반등)', scalp: '초단타(잦은 매매)', selective: '신중한 선별(엄격)',
  wideswing: '광폭 스윙(길게 보유)', baseline: '기준선(대조군)', daytrade: '데이트레이딩(당일 청산)',
  evolved: '진화형(자동탐색)', 'regime-adaptive': '시장적응형(구간별 자동전환)',
  'opening-breakout': '장 초반 돌파', 'vwap-pullback': '강한 종목 눌림', longterm: '장기 분산(시가총액 상위)',
  'staged-dip': '단계별 저점 매수', 'dip-rebound': '급락 반등 단타', 'dip-nextday': '급락 다음날 매수', inverse: '인버스 ETF(폭락 보험)',
  'dip-solo': '혼자 급락 매수', 'crash-rebound': '급락장 반등', 'dip-avg': '급락 평단 낮추기', 'new-high': '52주 신고가', 'us-index': '미국 지수(출렁임 맞춤)', 'us-strong': '미국 강한 종목 따라가기'
};

// 달러 가상계좌만 쓰는 전략. 국내 지갑·합격 기준표·백테스트 비교에는 넣지 않고, 수익률도 달러 계좌만으로 계산해요.
export const US_ONLY_IDS = ['us-index', 'us-strong'];

// 하락장 전략: 하락장이거나 시장이 크게 빠지는 날 움직여요. 화면에서는 "하락장" 묶음으로 따로 보여줘요.
export const BEAR_IDS = ['dip-rebound', 'dip-nextday', 'inverse', 'crash-rebound'];

// 전략 구성(2026-11-08, 고정 50종목 전환). 저장된 설정의 lineup이 이 번호가 아니면 아래 기본 켜짐/꺼짐을 써요.
// 예전 켜짐 값을 그대로 쓰면 14개가 다시 다 켜지므로, 번호로 "새 구성"인지 구분해요. 카드에서 스위치를 누르면 그때부터 저장된 값을 따라요.
// 꺼진 전략도 기록은 남아 있고, 언제든 다시 켤 수 있어요.
// 뺀 전략: 2026-11-23 사용자가 기준선(대조군)을 아예 빼기로 했어요. 켜기 설정과 상관없이 늘 꺼진 것으로 보고,
// 화면(카드·순위·채점표·알림)에서도 보이지 않아요. 지난 매매 기록은 그대로 남아요.
export const RETIRED_IDS = ['baseline'];
// 구성 3(2026-12-03): 지금까지의 실제 기록·백테스트에서 결과가 좋았던 3개만 켜요.
//   신중한 선별(스윙, 손절 -4%·익절 15%), 강한 돌파(스윙, 손절 -3%·익절 15%), 인버스(2026-12-22부터 폭락 보험, _bear.js INVERSE_RULE).
//   단타는 과거 시험에서 모두 비용(왕복 약 0.33%)에 져서 꺼요. 꺼진 전략이 들고 있던 주식은 엔진이 한 번 정리해요.
export const LINEUP_VERSION = 3;
export const LINEUP_DATE = '2026-12-03';
export const LINEUP_DEFAULTS = {
  selective: true, breakout: true, inverse: true,
  'dip-solo': true, 'crash-rebound': true, // 2026-12-11 사용자 요청으로 추가(가상계좌로 지켜보는 중)
  'dip-avg': true, // 2026-12-13 사용자 요청: 시장 상황을 보고 사용자가 직접 켜고 꺼요
  'new-high': true, // 2026-12-23 사용자 요청: 1년 최고가를 넘은 종목, 규칙은 _newhigh.js
  'us-index': true, // 2026-12-22 사용자 요청: 미국 지수, 규칙은 _usindex.js
  'us-strong': true, // 2026-12-23 사용자 요청: 1년 동안 강한 미국 종목, 규칙은 _usstrong.js
  daytrade: false, scalp: false, 'vwap-pullback': false, 'opening-breakout': false, 'staged-dip': false,
  momentum: false, evolved: false, 'dip-rebound': false, 'dip-nextday': false,
  baseline: false,
  pullback: false, reversal: false, wideswing: false, 'regime-adaptive': false, longterm: false
};
// 나중에 더한 전략이 처음 매매할 수 있는 날. 합격 기준표·밤 비교가 있지도 않던 날을 "안 샀다"고 세지 않게 해요.
export const STRATEGY_SINCE = { 'dip-solo': '2026-12-29', 'crash-rebound': '2026-12-29', 'dip-avg': '2026-12-29', // dip-avg: 첫 목표를 +3%로 바꾼 날
  'staged-dip': '2026-12-21', evolved: '2026-12-21', // 규칙을 통째로 바꿔서 이날부터 새로 세요
  selective: '2026-12-29', breakout: '2026-12-29', momentum: '2026-12-29', // 보통 시장에 쉬기(_entryrules.js CALM_REST_IDS)를 더한 날
  inverse: '2026-12-23', 'new-high': '2026-12-24' };
// 꺼진 전략이 들고 있던 주식을 정리해야 하는 목록 { lineup, ids } — 엔진(auto-trade-check.js)이 정리하고, 끄기 버튼이 더해요.
export const CLOSE_PENDING_KEY = 'autotrade:close-pending';
export function enabledMapOf(cfg) {
  const c = cfg || {};
  const map = c.lineup === LINEUP_VERSION && c.strategies ? Object.assign({}, LINEUP_DEFAULTS, c.strategies) : Object.assign({}, LINEUP_DEFAULTS);
  RETIRED_IDS.forEach((id) => { map[id] = false; });
  return map;
}
export function strategyEnabled(cfg, id) {
  return enabledMapOf(cfg)[id] !== false;
}

// 보유 기간으로 나눈 갈래. 채점표와 화면이 같은 갈래끼리 묶어서 보여줘요. 기준선(base)은 어느 갈래에도 넣지 않아요.
export const HORIZONS = ['day', 'swing', 'long'];
const BUILTIN_HORIZON = {
  daytrade: 'day', scalp: 'day', 'opening-breakout': 'day', 'vwap-pullback': 'day',
  momentum: 'swing', pullback: 'swing', breakout: 'swing', reversal: 'swing', selective: 'swing', wideswing: 'swing',
  evolved: 'swing', 'regime-adaptive': 'swing', longterm: 'long', baseline: 'base',
  'staged-dip': 'swing', 'dip-rebound': 'day', 'dip-nextday': 'swing', inverse: 'swing',
  'dip-solo': 'swing', 'crash-rebound': 'swing', 'dip-avg': 'swing', 'new-high': 'swing', 'us-index': 'long', 'us-strong': 'long'
};
export function normalizeHorizon(v) {
  return HORIZONS.includes(v) ? v : 'swing'; // 갈래를 고르기 전에 저장한 내 전략은 며칠씩 들고 가던 대로 스윙이에요
}
export function horizonOf(id, customList) {
  if (BUILTIN_HORIZON[id]) return BUILTIN_HORIZON[id];
  const c = (customList || []).find((x) => x.id === id);
  return normalizeHorizon(c && c.horizon);
}

// 스윙 전략의 최대 보유 기간. 오래 물려 있는 돈이 새 기회를 막지 않게 해요.
export const SWING_MAX_HOLD_DAYS = 20;
// 두 날짜 사이의 평일 수(거래일 근사). 공휴일 달력은 없어서 공휴일도 하루로 세요.
export function weekdaysBetween(fromIso, toIso) {
  const from = Date.parse(fromIso), to = Date.parse(toIso);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return 0;
  let days = 0;
  for (let t = from + 86400000; t <= to; t += 86400000) {
    const wd = new Date(t).getUTCDay();
    if (wd !== 0 && wd !== 6) days++;
  }
  return days;
}

// 가중치 점수로 사는 전략 — 손절/익절이 전략연구실 탐색 결과를 그대로 따라가서 직접 수정 대상이 아님
export const WEIGHT_BASED_IDS = ['evolved', 'regime-adaptive'];
// 자기 전용 설정 화면이 있는 전략 — 일반 손절/익절 수정 대신 그 화면에서만 바꿈
// 규칙이 코드에 고정된 전략 — 표본이 쌓이기 전에 숫자가 바뀌면 효과를 판단할 수 없어서, 수동 수정·AI 자동조정 대상에서 빼요
// 시험한 숫자(손절·익절) 그대로 지켜봐야 하는 전략 — AI 자동조정(학습 순환)이 숫자를 바꾸지 않아요. 직접 수정은 돼요.
export const NO_AUTO_ADJUST_IDS = ['selective', 'breakout'];
export const FIXED_RULE_IDS = ['opening-breakout', 'vwap-pullback', 'longterm', 'staged-dip', 'dip-rebound', 'dip-nextday', 'inverse', 'dip-solo', 'crash-rebound', 'dip-avg', 'new-high', 'us-index', 'us-strong'];
export const OWN_SETTINGS_IDS = ['daytrade', ...FIXED_RULE_IDS];

// 고정 규칙 전략들의 기본값. 예전엔 momentum만 설정의 cfg.risk를 먼저 봤는데, 숫자를 적는 곳이 두 군데라 여기를 바꿔도 안 바뀌어서 2026-12-20에 없앴어요.
// 실제 매매에는 이 위에 "수동 수정/AI 자동조정" 값(오버라이드)이 덮어써져요.
export const BASE_RISK = {
  momentum: { positionPct: 2.5, stopLossPct: 5, takeProfitPct: 10, maxTradesPerDay: 3 },
  pullback: { positionPct: 5, stopLossPct: 4, takeProfitPct: 8, maxTradesPerDay: 3 },
  breakout: { positionPct: 5, stopLossPct: 3, takeProfitPct: 15, maxTradesPerDay: 2 }, // 2026-12-03 백테스트: 손절 -3%가 가장 안정적
  reversal: { positionPct: 4, stopLossPct: 3, takeProfitPct: 6, maxTradesPerDay: 3 },
  scalp: { positionPct: 3, stopLossPct: 2, takeProfitPct: 3, maxTradesPerDay: 8 },
  selective: { positionPct: 4, stopLossPct: 4, takeProfitPct: 15, maxTradesPerDay: 2 }, // 2026-12-03 백테스트: 손절 -4%·익절 15%가 가장 좋음
  wideswing: { positionPct: 5, stopLossPct: 10, takeProfitPct: 25, maxTradesPerDay: 2 },
  baseline: { positionPct: 5, stopLossPct: 5, takeProfitPct: 10, maxTradesPerDay: 3 },
  // 단계별 저점 매수는 다음 날 아침에 무조건 팔아서, 손절·익절은 장 마감 직전 몇 분 동안의 안전장치예요.
  'staged-dip': { positionPct: 7, stopLossPct: 8, takeProfitPct: 8, maxTradesPerDay: 6 },
  'dip-nextday': { positionPct: 10, stopLossPct: 4, takeProfitPct: 8, maxTradesPerDay: 3 },
  'dip-solo': { positionPct: 6, stopLossPct: 5, takeProfitPct: 5, maxTradesPerDay: 5 },
  'crash-rebound': { positionPct: 6, stopLossPct: 5, takeProfitPct: 5, maxTradesPerDay: 5 },
  // 처음 9%, 더 살 때도 같은 금액씩. 손절·익절은 매매 방식(_methods.js avgdown)이 정해서 여기 값은 화면 표시용이에요.
  'dip-avg': { positionPct: 9, stopLossPct: 5, takeProfitPct: 3.3, maxTradesPerDay: 10 },
  // 52주 신고가: 파는 때는 20일 평균(_newhigh.js)이 정해요. 손절 25%는 하루 만에 무너지는 사고 대비(시험에서 성적은 거의 같음), 익절은 사실상 없음.
  'new-high': { positionPct: 3, stopLossPct: 25, takeProfitPct: 1000, maxTradesPerDay: 10 },
  inverse: { positionPct: 30, stopLossPct: 8, takeProfitPct: 100, maxTradesPerDay: 1 } // 폭락 보험: 폭락 중엔 끝까지 들고 가게 익절은 사실상 없음(파는 때는 _bear.js INVERSE_RULE)
};

// 모든 전략 공통 안전장치(2026-11 손실 분석에서 정한 값)
export const COMMON_RULES = {
  dailyLossLimitPct: 1.5, // 오늘 확정 손실이 원금의 1.5%에 닿으면 그 전략은 그날 더 사지 않아요
  swingMaxExposurePct: 30, // 며칠씩 들고 가는 종목은 계좌의 30%까지만(밤사이 급락 대비)
  riskCutIndexPct: -2, // 장 마감 전 코스피200이 이보다 낮으면 스윙 보유분의 절반을 미리 팔아요
  riskCutFromMin: 15 * 60 // 15:00부터 판단
};

export const STARTING_CASH_KR = 10_000_000; // 가상 원화 자금
export const STARTING_CASH_US = 7_000; // 가상 달러 자금
export const US_CASH = { 'us-strong': 3_000 }; // 달러 자금이 다른 전략(미국 지수 7,000 + 강한 종목 3,000 = 30%만 섞기)

// 전략별 가상계좌(현금/보유종목)가 저장된 KV 키.
// momentum은 예전부터 쌓인 데이터를 그대로 이어가도록 옛 키를 그대로 씁니다.
export function keysFor(strategyId, marketKey) {
  if (strategyId === 'momentum') {
    return marketKey === 'KR'
      ? { positionsKey: 'autotrade:positions', cashKey: 'autotrade:cash', startingCash: STARTING_CASH_KR }
      : { positionsKey: 'autotrade:positions:usd', cashKey: 'autotrade:cash:usd', startingCash: STARTING_CASH_US };
  }
  return marketKey === 'KR'
    ? { positionsKey: `autotrade:strategy:${strategyId}:positions:kr`, cashKey: `autotrade:strategy:${strategyId}:cash:kr`, startingCash: STARTING_CASH_KR }
    : { positionsKey: `autotrade:strategy:${strategyId}:positions:us`, cashKey: `autotrade:strategy:${strategyId}:cash:us`, startingCash: US_CASH[strategyId] || STARTING_CASH_US };
}
