// /api/auto-trade-check.js
// 외부 무료 스케줄러(cron-job.org 등)가 주기적으로 호출하는 자동매매 실행 엔드포인트입니다.
//
// 지금은 아직 한국투자증권 "모의투자" API 키가 없는 상태라, 실제 모의투자 주문을 넣는 대신
// Vercel KV 안에서 가상의 현금과 보유종목을 직접 추적하는 "내부 시뮬레이션"으로
// 매매 신호/리스크 규칙 로직을 미리 검증합니다.
//
// 여러 매매 전략(STRATEGY_DEFS)을 서로 다른 가상계좌로 동시에 "경쟁"시켜서, 나중에 수익률이
// 가장 좋은 전략을 골라 실거래(모의투자 → 추후 실전)에 채택하는 방식으로 설계했습니다.
// 각 전략은 시장(국내/해외)별로 완전히 독립된 가상 현금/보유종목을 가집니다.
//
// 자동매매 종목은 고정 50종목(_universe.js)이에요(2026-11-08부터). 관심종목·해외 종목은 새로 사지 않고,
// 이미 들고 있던 해외 종목은 보유 종목 점검(손절·익절)으로 정리돼요.
// 사는 방법·파는 방법은 _methods.js, 시장 필터·하락장 전략·재매수 규칙은 _bear.js에 있어요.
//
// 보안: 아무나 이 URL을 호출해서 매매를 조작하지 못하도록, 쿼리 파라미터 key가
// 환경변수 AUTO_TRADE_SECRET과 일치할 때만 동작합니다.

import { capture, reply } from './_jobs.js';
import { fetchT } from './_time.js'; // 기다리는 한도가 있는 fetch
import { getKisToken, kisHeaders, num, KIS_BASE } from './_kis.js';
import { kvCommand, kvGetJson, kvSetJson, kvMGetJson, kvMSetJson, kvReady } from './_kv.js';
import { fetchOverseasHistoryRange, fetchSymbolHistory, scoreForStrategy, DAILY_LOOKBACK_DAYS, factorsAsOf, regimeAsOf } from './_backtest-core.js';
import { normalizeCosts, COST_CONFIG_KEY, planBuy, planSell, positionCostBasis, fetchUsdKrw, REALIZED_KEY_PREFIX } from './_costs.js';
import { hhmmToMin } from './_daytrade.js';
import { WALLET_KEY, WALLET_CASH, walletFree, walletOrder, walletSetupKeys, walletSetupWrites } from './_wallet.js'; // 전략들이 함께 쓰는 1천만원
import {
  BASE_RISK, keysFor, STARTING_CASH_US, SWING_MAX_HOLD_DAYS, weekdaysBetween, normalizeHorizon, COMMON_RULES, strategyEnabled,
  enabledMapOf, STRATEGY_IDS, STRATEGY_NAMES, LINEUP_VERSION, LINEUP_DATE, NO_AUTO_ADJUST_IDS, CLOSE_PENDING_KEY
} from './_strategies.js';
import { cycleReason } from './_cycle.js'; // 진화형: 산 이유 글
import { STRATEGY_RULES, gateOf, restOf, baseRiskOf, swingBuySignal, evolvedRiskFrom } from './_entryrules.js'; // 전략 규칙 한 곳(백테스트와 공용)
import { FIXED_UNIVERSE, universeCandidates, INVERSE_ETF } from './_universe.js';
import { METHODS_KEY, methodOf, normalizeMethod, exitDecision, addDecision, applyAdd, firstBuyShare, newPositionFields, shouldSwing, levelsOf, REST_IDS, restFilled, restPriceOf } from './_methods.js';
import { fetchIndexQuote, marketGate, inverseShouldExit, reentryAllowed, REENTRY, BEAR_TREND_KEY, bearTrendOf, fetchIndexDaily } from './_bear.js';
import { INTRADAY_STATE_KEY, INTRADAY_RULES, DAY_CLOSE_RULES, sizeByVolatility, updateIntradayState, dayRulesFor, intradayBuySignal } from './_intraday.js';
import {
  LONGTERM_STATE_KEY, MIN_TARGETS, rebalanceDue, indexUpdateDue, planRebalance, fetchLongTermTargets, fetchKospi200
} from './_longterm.js';
import { US_INDEX_ID, US_INDEX_ASSETS, US_INDEX_STATE_KEY, US_DIVIDEND_TAX_PCT, applyUsIndex, dividendOf, holdUnits, holdValue, nyNow, recentCloses, planUsExit, planUsIndex, usIndexDue, volOf } from './_usindex.js'; // 미국 지수(출렁임 맞춤)
import { US_STRONG_ID, US_STRONG_BENCH, US_STRONG_PLAN_KEY, US_STRONG_STATE_KEY, applySplit, applyUsStrong, benchUnits, benchValue, planStrongExit, planUsStrong, splitOf, strongRebalanceDue } from './_usstrong.js'; // 미국 강한 종목
import { isSellSide, recordEntries, ensureBackfilled } from './_ledger.js';
import { askClaude, extractJson } from './_ai.js'; // AI 호출 공용 창구(사용량·예산·실패 이유 기록)
import { RESET_INFO_KEY, cancelExperimentsFor } from './_reset.js';
import { SIGNALS_KEY, DART_MAP_KEY, SIGNAL_RULE, refreshSignalBatch, signalBrief, signalPriority, newsModeOf } from './_signals.js';
import {
  EXPERIMENTS_KEY, BEST_RISK_KEY, FLAGS_KEY, MAX_EXPERIMENTS, LEARN, RISK_FIELDS, RISK_LABELS,
  summarize, clampProposal, liftToFloors, judge, readyToJudge, forbiddenDirections, applyForbidden, lessonLine
} from './_learning.js';
import { DEEPEVAL_LATEST_KEY } from './_deepeval.js';
import { WATCH_KEY, WATCH_SYMBOLS_KEY, runNewsWatch, sendTelegramText, watchDue } from './_newswatch.js'; // 중요한 뉴스·관심종목 기사 요약(매매에는 쓰지 않아요)
import { DROPS_KEY, dropBrief, dropEntries, dropsDue, runDrops, DROP_RULE } from './_drops.js'; // 급락 이유(기록만, 매매 판단에는 쓰지 않아요)
import { tradingDayFn } from './_healthcheck.js';
import { BROKER_CONFIG_KEY, BROKER_STATE_KEY, brokerBusy, brokerConfig, brokerState, catchUp, enqueueTrades, paperClient, paperReady, runBroker } from './_broker.js'; // 모의투자 주문(실전 주문은 없어요)
import { KR_HOLIDAYS_KEY, HEARTBEAT_KEY, INDEX_TAPE_KEY, tapeAdd, krOpenMinOf } from './_minute-data.js';
import { normalizeRule, ruleSignal, ruleDayRules } from './_rules.js'; // 화면에서 조립한 전략(전략연구실 "전략 조립") // 토스증권 장 운영 달력에서 받아 둔 국내 휴장일(tools/toss-sync.mjs meta)

export const config = { maxDuration: 60 };

const CONFIG_KEY = 'autotrade:config';
const LOG_KEY = 'autotrade:log';
// 아직 전체 기록(LOG_KEY)에 옮기지 못한 매매. 계좌(현금·보유 종목)와 한 번에 저장해서, 실행이 중간에 끊겨도 기록이 사라지지 않아요.
// 2026-12-14 주성엔지니어링: 계좌엔 판 돈이 들어왔는데 30초 제한에 걸려 매도 기록만 빠졌던 문제를 막아요. 다음 실행이 recoverPending으로 되살려요.
const pendingKeyOf = (keys) => keys.positionsKey + ':pending';
const entryId = (e) => [e.ts, e.strategy, e.market, e.symbol, e.side, e.qty].join('|');
// 지난 실행이 남긴 매매 중 기록에 없는 것만 돌려줘요(오래된 것부터).
export function recoverPending(lists, log) {
  const seen = new Set(log.map(entryId));
  return lists.flat().filter((e) => e && e.ts && !seen.has(entryId(e)) && seen.add(entryId(e))).sort((a, b) => a.ts - b.ts);
}
const MAX_LOG = 400;

// ---- 전략 자동 조정(설정한 주기마다, "전략 변경 이력" 탭에서 보이는 기록) ----
const OVERRIDES_KEY = 'autotrade:strategy-overrides'; // 전략별로 자동 조정된 손절/익절/비중/매매한도
const CHANGES_KEY = 'autotrade:strategy-changes'; // 왜/어떻게/언제 바꿨는지 기록 (auto-trade-status.js / backtest.js도 같은 키를 씀)
const ADJUST_LASTRUN_KEY = 'autotrade:strategy-adjust:lastrun';
const MAX_CHANGES = 200;

// ---- 진화형(자동탐색) 전략 — 전략연구실의 "진화형 탐색"이 찾아낸 최신 조합을 실시간으로 그대로 따라감 ----
import { NEW_HIGH_KEY, newHighName, newHighShouldExit } from './_newhigh.js'; // 52주 신고가: 밤에 정한 살 종목·팔 종목
import { EVOLVE_KEY } from './_nightplan.js'; // 진화형이 다음 거래일에 살 종목(저장은 backtest.js mode=evolve)
// 종목별 팩터는 "하루치 일봉" 기준이라 같은 날 안에서는 바뀌지 않습니다. 외부 스케줄러가 몇 분 간격으로
// 자주 호출해도, 하루에 한 번만 계산해서 캐시해두고 재사용합니다(새 후보가 생기면 그 종목만 추가 계산).
const EVOLVED_FACTORS_KEY = 'autotrade:evolved-factors:cache';

// ---- 커스텀 전략 — 사용자가 전략연구실의 "진화형 탐색" 결과를 이름 붙여 저장해둔 것 ----
// "진화형(자동탐색)"과 완전히 같은 가중치 점수 매수 로직을 쓰고(그래서 국내 종목만 지원), 다른 점은
// backtest.js가 계속 갱신하는 최신 globalBest를 "그대로" 따르지 않고, 저장했던 시점의 조합을 그대로 고정해서 쓴다는 것입니다.
const CUSTOM_STRATEGIES_KEY = 'autotrade:custom-strategies'; // auto-trade-status.js와 같은 키

// ---- 시장적응형(regime) 전략 — 오늘의 시장 상황(상승/하락/횡보 × 평온/고변동)을 분류해서, backtest.js가
// 그 구간 전용으로 찾아둔 전략을 그날그날 갈아 끼웁니다 ----
const REGIME_KEY_PREFIX = 'backtest:evolution:regime:'; // backtest.js와 같은 키
const REGIME_CACHE_KEY = 'autotrade:regime:cache'; // 오늘 시장 상황 분류 결과 캐시(하루 1번만 계산)
const REGIME_LASTUSED_KEY = 'autotrade:regime:lastused'; // 구간이 바뀌었는지 비교해서 "전략 변경 이력"에 남기기 위함
const REGIME_SAMPLE_SIZE = 10; // 시장 상황 분류용으로 쓸 종목 수(너무 많이 돌리지 않도록 상한)
const REGIME_KOREAN = { bull: '상승장', bear: '하락장', sideways: '횡보장', calm: '평온', turbulent: '고변동' };
function regimeLabelKo(label) {
  const [trend, vol] = label.split('-');
  return (REGIME_KOREAN[trend] || trend) + '·' + (REGIME_KOREAN[vol] || vol);
}

// 오늘의 시장 상황(구간)을 분류합니다. 하루 안에서는 결과가 바뀌지 않으니 캐시해서 재사용합니다
// (진화형 팩터 캐시와 같은 원칙 — EVOLVED_FACTORS_KEY 주석 참고).
async function classifyTodayRegime(token, krCandidates, today, cached) {
  if (cached && cached.date === today && cached.v === 2) return cached.label;
  const rows = {}, sample = krCandidates.slice(0, REGIME_SAMPLE_SIZE);
  for (let i = 0; i < sample.length; i += 5) { // 5개씩(한국투자증권 초당 호출 제한)
    await Promise.all(sample.slice(i, i + 5).map(async (cand) => {
      try { rows[cand.symbol] = await fetchSymbolHistory(token, cand.symbol, DAILY_LOOKBACK_DAYS); } catch (e) { /* 한 종목 실패해도 나머지로 계속 */ }
    }));
  }
  const label = regimeAsOf(rows, today.replace(/-/g, ''));
  if (!label) return (cached && cached.label) || null; // 못 받았으면 마지막으로 알던 상황을 쓰고, 저장하지 않아 다음 실행에서 다시 해요
  await kvSetJson(REGIME_CACHE_KEY, { v: 2, date: today, label });
  return label;
}

// 전략별 정의 — 여기엔 이름과 "자동매매에서만 필요한 것"만 적어요.
// 언제 사는지·시장 필터·종목 수·보유 기한·금액·단타 시간 규칙은 전부 _entryrules.js(와 _intraday.js)에 있고 백테스트와 같이 써요.
// 여기에 조건이나 숫자를 따로 적으면 백테스트가 실제와 다른 종목을 사게 되니 적지 말 것(tests/same-rules.test.mjs가 막아요).
// horizon: 보유 기간 갈래(day=당일 청산, swing=최대 20거래일, base=비교용).
// ownRules: 규칙을 사용자 설정이나 코드가 정해서 AI 자동조정·수동 수정 값을 덮어쓰지 않는 전략.
// krOnly: 미국장은 한국 날짜가 자정에 바뀌어 "오늘 산 종목" 판단이 어긋나서 국내만 하는 전략.
const DAY = { horizon: 'day', ownRules: true, intraday: true, krOnly: true };
const STRATEGY_DEFS = [
  { id: 'momentum', name: '모멘텀(추세 추종)', horizon: 'swing' },
  { id: 'pullback', name: '눌림목(과열 회피)', horizon: 'swing' }, // 많이 오른 종목보다 완만하게 움직이기 시작한 종목
  { id: 'breakout', name: '강한 돌파', horizon: 'swing' }, // 더 강한 상승만 골라 추세를 오래 타요
  { id: 'reversal', name: '역추세(저가 반등)', horizon: 'swing' }, // 조금 빠진 종목의 단기 반등. 틀리면 빨리 손절
  { id: 'scalp', name: '초단타(잦은 매매)', horizon: 'day', intraday: true, krOnly: true }, // 문턱이 낮아 자주 사고, 장 마감 전에 모두 팔아요
  { id: 'selective', name: '신중한 선별(엄격)', horizon: 'swing' }, // 강한 조건에서만, 한 번에 크게
  { id: 'wideswing', name: '광폭 스윙(길게 보유)', horizon: 'swing' }, // 손절·익절 폭을 넓게 잡아 오래 들고 가요
  { id: 'baseline', name: '기준선(대조군, 조건 없음)', horizon: 'base' }, // 2026-11-23부터 늘 꺼짐(RETIRED_IDS)
  // 숫자는 모두 사용자가 "데이트레이딩 설정"에서 정한 값(cfg.daytrade)을 따라요. 그래서 AI 자동조정·수동 수정 대상이 아니에요.
  { id: 'daytrade', name: '데이트레이딩(당일 청산)', ...DAY },
  // 손절·익절·금액은 살 때 종목마다 정해요(sizeFor).
  { id: 'opening-breakout', name: '장 초반 돌파', ...DAY, usesIntradayState: true },
  { id: 'vwap-pullback', name: '강한 종목 눌림', ...DAY, usesIntradayState: true },
  // 15시에 시가보다 내려와 있는 종목을 사서 다음 날 아침에 팔아요(2026-12-20에 단타에서 바꿈).
  { id: 'staged-dip', name: '단계별 저점 매수', horizon: 'swing', ownRules: true, krOnly: true },
  // 하락장 전략: 크게 빠진 종목이 바닥에서 반등하는 걸 확인하고 사서, 작은 이익에 팔고 당일 정리해요.
  { id: 'dip-rebound', name: '급락 반등 단타', ...DAY },
  // 하락장 전략: 어제 크게 빠진 종목이 오늘 버티면 사서 2~5일 들고 가요. 떨어진 "다음에" 사니까 사기 전 밤사이 급락은 피해요.
  { id: 'dip-nextday', name: '급락 다음날 매수', horizon: 'swing', ownRules: true, krOnly: true, usesDaily: true },
  // 오늘 크게 빠진 종목을 15시에 사서 다음 날 반등에 팔아요. 시장은 버티는데 혼자 빠진 날 / 시장 전체가 무너진 날로 나눠 따로 지켜봐요.
  { id: 'dip-solo', name: '혼자 급락 매수', horizon: 'swing', ownRules: true, krOnly: true },
  { id: 'crash-rebound', name: '급락장 반등', horizon: 'swing', ownRules: true, krOnly: true },
  { id: 'dip-avg', name: '급락 평단 낮추기', horizon: 'swing', ownRules: true, krOnly: true },
  {
    // 1년 최고가를 넘은 종목을 사서 20일 평균 아래로 내려오면 팔아요. 살 종목·팔 종목은 밤에 정해 둔 오늘 목록(cfg._newHigh)을 봐요.
    id: 'new-high', name: '52주 신고가', horizon: 'swing', ownRules: true, krOnly: true,
    candidates: (cfg) => ((cfg._newHigh || {}).buys || []).map((b) => ({ symbol: b.symbol, name: newHighName(b.symbol), reason: `1년 최고가를 넘음(60일 동안 ${b.up > 0 ? '+' : ''}${b.up}%)` })),
    exitSignal: (cfg, symbol) => newHighShouldExit(cfg._newHigh, symbol)
  },
  {
    // 하락장 전략: 시장이 떨어질수록 오르는 상품을 사요. 큰 폭락 때만 켜지는 보험이에요(_bear.js INVERSE_RULE).
    // 50종목 밖의 예외 상품이라 후보를 따로 줘요. 시장이 빠질수록 버는 상품이라 "위험 줄이기(절반 매도)"는 하지 않아요.
    id: 'inverse', name: '인버스 ETF(폭락 보험)', horizon: 'swing', ownRules: true, krOnly: true,
    candidates: () => [Object.assign({ reason: '하락장 대비(인버스)' }, INVERSE_ETF)],
    exitSignal: (cfg) => inverseShouldExit(cfg._bearTrend)
  }
];

// 원인 분석·학습용: 산 순간의 상황을 숫자로 남겨요(시가 대비, 평균 체결가 대비, 고가에서 밀린 폭, 코스피, 시각).
// 팔 때 기록에 그대로 옮겨서 "어떤 상황에서 산 게 잘 됐나/안 됐나"를 나중에 검색·분석할 수 있어요.
const r2c = (v) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v * 100) / 100 : null);
function entryContextOf(q, cfg) {
  const kst = new Date(Date.now() + 9 * 3600 * 1000);
  return {
    hm: String(kst.getUTCHours()).padStart(2, '0') + ':' + String(kst.getUTCMinutes()).padStart(2, '0'),
    fromOpen: q.open ? r2c((q.price / q.open - 1) * 100) : null,
    vsVwap: q.vwap ? r2c((q.price / q.vwap - 1) * 100) : null,
    offHigh: q.high ? r2c((1 - q.price / q.high) * 100) : null,
    index: cfg._index && typeof cfg._index.changePct === 'number' ? r2c(cfg._index.changePct) : null
  };
}

// 화면에서 조립한 전략(type:'rule')을 실제 매매 정의로 바꿔요. 백테스트(_strategy-sim.js)와 같은 ruleSignal로 판단해요.
// 커스텀 전략 목록에 함께 저장돼서 켜기/끄기·삭제·계좌 키는 기존 커스텀 전략과 같아요. 자동조정 대상은 아니에요(규칙은 사용자가 정해요).
function ruleDefOf(c) {
  const nr = normalizeRule(c);
  if (nr.error) return null;
  const r = nr.rule;
  return {
    id: c.id, name: r.name, horizon: r.horizon, ownRules: true, krOnly: true, gate: r.gate, maxPositions: r.risk.maxPositions,
    ...(r.horizon === 'day' ? { intraday: true, dayRules: () => ruleDayRules(r) } : { maxHoldDays: r.maxHoldDays }),
    getRisk: () => ({ positionPct: r.risk.positionPct, stopLossPct: r.risk.stopLossPct, takeProfitPct: r.risk.takeProfitPct, maxTradesPerDay: r.risk.maxTradesPerDay }),
    shouldBuy: (cand, q, cfg) => ruleSignal(r, q, cfg._minutes, {
      d1: cfg._daily && cfg._daily[cand.symbol] ? cfg._daily[cand.symbol].d1 : null,
      index: cfg._index
    }),
    method: r.method
  };
}

// 사는 조건·시장 필터·종목 수·보유 기한·금액은 _entryrules.js 한 곳에서 가져와요(백테스트와 같은 값).
// 사는 조건도 공용 함수(단타는 intradayBuySignal, 나머지는 swingBuySignal)를 그대로 써요. 여기에 조건을 따로 적으면 백테스트와 어긋나니 적지 말 것.
STRATEGY_DEFS.forEach((d) => {
  const r = STRATEGY_RULES[d.id];
  d.gate = r.gate;
  if (r.maxPositions) d.maxPositions = r.maxPositions;
  if (r.maxHoldDays) d.maxHoldDays = r.maxHoldDays;
  if (r.etf) d.etf = true;
  if (r.noRiskCut) d.noRiskCut = true;
  if (r.maxExposurePct) d.maxExposurePct = r.maxExposurePct;
  if (r.keepOnOff) d.keepOnOff = true;
  if (r.noMaxHold) d.noMaxHold = true;
  if (r.sizeVol) d.sizeFor = sizeByVolatility;
  d.getRisk = (cfg) => baseRiskOf(d.id, cfg.daytrade);
  if (r.day) {
    d.dayRules = (cfg) => dayRulesFor(d.id, cfg.daytrade);
    d.shouldBuy = (cand, q, cfg) => intradayBuySignal(d.id, q, cfg._minutes, cfg._intraday, Date.now(), cfg.daytrade);
  } else d.shouldBuy = (cand, q, cfg) => swingBuySignal(d.id, q, { daily: cfg._daily && cfg._daily[cand.symbol], minutes: cfg._minutes, trend: cfg._bearTrend, lateMin: cfg._lateMin });
});
// 시험용 미리 넣기(2026-12-13 사용자 요청): "급락 평단 낮추기"를 월요일 장 시작부터 시험해 보려고, 금요일(12/11)에 이 전략이
// 15시에 샀을 종목을 같은 백테스트 코드(_strategy-sim.js)로 뽑아 그 가격으로 가상계좌에 넣어요. 12/14 첫 실행에서 계좌가 비어 있을 때 한 번만.
// 기록에는 seed 표시와 함께 12/11 매수로 남고, 오늘 새로 산 횟수에는 세지 않아요. 12/14가 지나면 지워도 돼요.
export const DIP_AVG_SEED = {
  strategy: 'dip-avg', on: '2026-12-14', from: '2026-12-11', at: Date.parse('2026-12-11T15:00:00+09:00'),
  items: [
    { symbol: '005930', name: '삼성전자', price: 176700, chg: -6.1 },
    { symbol: '036930', name: '주성엔지니어링', price: 138600, chg: -8.3 },
    { symbol: '105560', name: 'KB금융', price: 144400, chg: -6.0 },
    { symbol: '042700', name: '한미반도체', price: 160000, chg: -5.9 },
    { symbol: '066570', name: 'LG전자', price: 146100, chg: -5.3 },
    // 2026-12-13 최대 종목 수를 10개로 늘려서, 그 규칙으로 금요일에 더 샀을 5종목도 넣어요(같은 백테스트 코드로 뽑음)
    { symbol: '010120', name: 'LS ELECTRIC', price: 143400, chg: -6.8 },
    { symbol: '086790', name: '하나금융지주', price: 115100, chg: -8.4 },
    { symbol: '180640', name: '한진칼', price: 184200, chg: -7.5 },
    { symbol: '055550', name: '신한지주', price: 85800, chg: -6.7 },
    { symbol: '196170', name: '알테오젠', price: 169000, chg: -6.2 }
  ]
};
export { STRATEGY_DEFS }; // 시험(tests/same-rules.test.mjs)에서 백테스트와 같은지 확인할 때 써요


function todayKST() {
  // 서버 시간이 UTC라 KST(+9)로 보정해서 "날짜"를 계산합니다.
  const d = new Date(Date.now() + 9 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

// ---- 장 운영시간 ----
// 장이 닫혀 있을 때 받은 시세는 "마지막 체결가"라 실제로는 그 가격에 사고팔 수 없어요. 예전엔 스케줄러가 밤에 불러도
// 그대로 가상매매가 일어나 결과가 부풀려질 수 있었기 때문에, 이제 모든 전략이 장중에만 매매합니다.
// 국내는 15:20부터 동시호가(한 번에 체결되는 마감 경매)라 그 전까지만, 미국은 정규장(뉴욕 09:30~16:00)만 봅니다.
// 국내 휴장일은 토스증권 장 운영 달력에서 받아 둔 목록(KR_HOLIDAYS_KEY)으로 걸러요. 목록이 없거나 오래되면 평일은 연 것으로 봐요.
const KR_OPEN_MIN = 9 * 60;
const KR_CLOSE_MIN = 15 * 60 + 20;
const US_OPEN_MIN = 9 * 60 + 30; // 뉴욕 현지 시각 — 서머타임은 Intl이 알아서 반영
const US_CLOSE_MIN = 16 * 60;

// minutes: 그 시장 현지 시각을 "자정부터 몇 분"으로 바꾼 값 (단타 전략의 시간대 규칙에 씀)
function marketClock(marketKey) {
  if (marketKey === 'KR') {
    const d = new Date(Date.now() + 9 * 60 * 60 * 1000);
    const day = d.getUTCDay();
    const minutes = d.getUTCHours() * 60 + d.getUTCMinutes();
    return { open: day >= 1 && day <= 5 && minutes >= KR_OPEN_MIN && minutes < KR_CLOSE_MIN, minutes };
  }
  const { minutes, weekday } = nyNow(Date.now());
  return { open: weekday && minutes >= US_OPEN_MIN && minutes < US_CLOSE_MIN, minutes };
}

async function fetchDomesticQuote(token, symbol) {
  const url = `${KIS_BASE}/uapi/domestic-stock/v1/quotations/inquire-price?FID_COND_MRKT_DIV_CODE=J&FID_INPUT_ISCD=${symbol}`;
  const r = await fetchT(url, { headers: kisHeaders(token, 'FHKST01010100') });
  if (!r.ok) return null;
  const data = await r.json();
  if (data.rt_cd !== '0' || !data.output) return null;
  const o = data.output;
  return {
    symbol, name: o.hts_kor_isnm || symbol,
    price: num(o.stck_prpr), changePct: num(o.prdy_ctrt),
    // 오늘 시가·고가·저가와 평균 체결가(거래량을 반영한 평균 가격) — 단타 전략이 장중 흐름을 볼 때 써요(추가 API 호출 없음)
    open: num(o.stck_oprc), high: num(o.stck_hgpr), low: num(o.stck_lwpr), vwap: num(o.wghn_avrg_stck_prc),
    vol: num(o.acml_vol), prog: num(o.pgtr_ntby_qty) // 오늘 거래량·프로그램 순매수(급락 이유 근거용)
  };
}

// 해외 종목은 거래소(NAS/NYS/AMS)를 모를 때 하나씩 순서대로 조회합니다.
async function fetchOverseasQuote(token, symbol, preferredExcd) {
  const ALL = ['NAS', 'NYS', 'AMS'];
  const order = preferredExcd ? [preferredExcd, ...ALL.filter((e) => e !== preferredExcd)] : ALL;
  for (const excd of order) {
    try {
      const url = `${KIS_BASE}/uapi/overseas-price/v1/quotations/price-detail?AUTH=&EXCD=${excd}&SYMB=${symbol}`;
      const r = await fetchT(url, { headers: kisHeaders(token, 'HHDFS76200200') });
      if (!r.ok) continue;
      const data = await r.json();
      const o = data && data.output;
      if (o && o.last && num(o.last) !== null) {
        return { symbol, name: o.name || o.e_name || symbol, price: num(o.last), changePct: num(o.rate), excd };
      }
    } catch (e) {
      // 다음 거래소로 계속 시도
    }
  }
  return null;
}

// 손절매가 발생했을 때 "왜 손해를 봤는지"를 AI가 짧게 추정해서 설명해줍니다.
// (익절은 원인 설명이 필요 없으니 손절에만 호출 — API 호출 횟수를 아낍니다.)
async function explainStopLoss(ctx, apiKey) {
  if (!apiKey) return null;
  const prompt =
`자동매매 전략이 아래 종목을 손절매했어. 왜 손해를 봤을지 2문장 이내로 짧게 한국어로 추정해줘.
확정적으로 말하지 말고 추정 톤으로("~때문일 수 있어요" 같은 식으로) 써줘. 종목명 반복은 최소화하고 바로 원인 추정부터 말해줘.

전략: ${ctx.strategyName} (손절 기준: -${ctx.stopLossPct}%)
종목: ${ctx.name} (${ctx.symbol})
매수 사유: ${ctx.buyReason || '정보 없음'}
매수가: ${ctx.avgPrice} → 손절가: ${ctx.price} (${ctx.pnlPct}%)
보유 기간: ${ctx.holdingDays}일 (매수일 ${ctx.entryDate} → 매도일 ${ctx.today})`;

  const ai = await askClaude({ feature: 'stoploss-reason', prompt, maxTokens: 2000, timeoutMs: 15_000, retries: 0 });
  return ai.ok ? ai.text : null;
}

// ---- 학습하는 자동조정 (규칙은 _learning.js) ----
// 전략마다 기록이 "관찰 중(observing) → 실험 중(running) → 채점 완료(judged)" 순서로 돌아요.
//   관찰 중: 지금 설정으로 거래 10건을 모아요(이게 다음 실험의 "바꾸기 전" 비교 기준이 돼요).
//   실험 중: AI가 가설을 세워 숫자를 바꾸고, 새 설정으로 거래 10건이 쌓일 때까지 기다려요.
//   채점: 바꾸기 전 10건 + 같은 기간의 대조군(기준선)과 비교해 좋아짐/효과 없음/나빠짐을 매기고,
//         나빠졌으면 지금까지 가장 좋았던 설정으로 되돌려요. 결과는 교훈으로 남아 다음 실험 때 AI에게 전달돼요.
// 기준선(대조군)은 비교 기준이라 절대 바꾸지 않고, 규칙이 따로 정해진 전략(ownRules)도 대상이 아니에요.
function isAdjustable(def) {
  // 시험한 숫자 그대로 지켜보는 전략(NO_AUTO_ADJUST_IDS)은 AI가 손절·익절을 바꾸지 않아요.
  return !def.ownRules && def.id !== 'baseline' && !NO_AUTO_ADJUST_IDS.includes(def.id);
}

function sellSamplesFromLog(log, strategyId, sinceTs, limit) {
  return log
    .filter((e) => e.strategy === strategyId && isSellSide(e.side) && e.ts >= (sinceTs || 0))
    .sort((a, b) => a.ts - b.ts)
    .slice(-(limit || 50))
    .map((e) => ({ ts: e.ts, pnlPct: e.pnlPct, side: e.side, entryChangePct: e.entryChangePct }));
}

function riskOnly(r) {
  return { stopLossPct: r.stopLossPct, takeProfitPct: r.takeProfitPct, positionPct: r.positionPct, maxTradesPerDay: r.maxTradesPerDay };
}

// AI에게 다음 실험을 설계하게 합니다. 지금까지의 실험 결과(교훈)와 다시 하면 안 되는 방향을 함께 줘서,
// 이미 실패한 쪽으로 또 바꾸지 않고 "무엇을 배웠고, 그래서 이번엔 무엇을 왜 시도하는지"를 쓰게 해요.
async function askNextExperiment(def, current, stats, history, forbidden, regimeText, weeklyAdvice) {
  const lessons = history.length
    ? history.map((e, i) => `${i + 1}. ${lessonLine(e)}${e.hypothesis ? ` / 그때 가설: ${e.hypothesis}` : ''}`).join('\n')
    : '아직 없음(첫 실험)';
  const forbiddenText = forbidden.length
    ? forbidden.map((k) => { const [f, d] = k.split(':'); return `${RISK_LABELS[f]} ${d === 'up' ? '올리기' : '내리기'}`; }).join(', ')
    : '없음';
  const prompt =
`너는 자동매매 전략의 숫자 설정을 "실험"으로 개선하는 연구원이야. 아래 자료를 보고 다음에 할 일을 하나 골라.

전략: ${def.name}
오늘 시장 상황: ${regimeText || '알 수 없음'}
지금 설정: 손절 ${current.stopLossPct}%, 익절 ${current.takeProfitPct}%, 1회 매수 비중 ${current.positionPct}%, 하루 최대 매수 ${current.maxTradesPerDay}회

지금 설정으로 한 최근 거래 ${stats.trades}건(수수료·세금 뺀 손익 기준):
- 승률 ${stats.winRate}%, 평균 손익 ${stats.avgPnlPct}%
- 손절로 끝난 비율 ${stats.stopLossShare}%
- 고점 매수 비율(산 날 이미 어제보다 10% 넘게 오른 상태) ${stats.chaseShare === null ? '기록 없음' : stats.chaseShare + '%'}

지금까지의 실험과 결과(교훈):
${lessons}

다시 시도하면 안 되는 방향(같은 방향으로 바꿔서 2번 이상 나빠짐): ${forbiddenText}

주간 AI 심층 평가서의 제안(참고만, 위 규칙이 우선): ${weeklyAdvice || '없음'}

규칙:
- 한 번에 바꿀 수 있는 폭은 지금 값의 ±30%, 하루 횟수는 ±1회. 비중은 전략끼리 돈을 나눠 정한 값이라 바꾸지 마. 하루 횟수는 최소 2회.
- 결과를 해석할 수 있게, 가능하면 한두 개 값만 바꿔.
- 승률이 매우 낮고(20% 미만) 손절 비율이 높거나 고점 매수가 많으면, 손절·익절 숫자보다 "사는 조건"이 문제일 가능성이 커. 그럴 땐 숫자를 바꾸지 말고 buy-rule-problem을 골라.
- 지금 설정이 괜찮아 보이면 hold를 골라도 돼.

아래 JSON 형식으로만 답해(다른 설명 없이):
{"action":"experiment 또는 hold 또는 buy-rule-problem","lessonUsed":"지금까지 실험에서 배운 점을 1문장으로","hypothesis":"이번에 바꾸면 왜 나아질지 1~2문장","expected":"어떤 숫자가 어떻게 변할지(예: 손절 비율 70%→50% 이하)","diagnosis":"지금 성적의 원인 2문장, 숫자 근거","stopLossPct":숫자,"takeProfitPct":숫자,"positionPct":숫자,"maxTradesPerDay":숫자}`;

  const ai = await askClaude({ feature: 'adjust', prompt, maxTokens: 8000, timeoutMs: 20_000, retries: 0 });
  return ai.ok ? extractJson(ai.text, 'object') : null;
}

function pushChange(changes, entry) {
  changes.unshift(Object.assign({ id: Date.now() + '-' + entry.strategyId + '-' + Math.random().toString(36).slice(2, 6), ts: Date.now() }, entry));
}

// 설정에서 정한 주기(cfg.adjustIntervalHours, 기본 24시간)마다 한 번 돌아요(스케줄러가 더 자주 불러도 건너뜀).
// 돌려받는 overrides(전략별 지금 적용 중인 숫자)는 이번 매매에 바로 쓰여요.
async function maybeRunLearningCycle(cfg, today, log, snap) {
  const overrides = snap[OVERRIDES_KEY] || {};
  const intervalHours = Math.max(1, Math.min(168, Number(cfg.adjustIntervalHours) || 24));
  const lastRunTs = snap[ADJUST_LASTRUN_KEY] || 0;
  if (Date.now() < (typeof lastRunTs === 'number' ? lastRunTs : 0) + intervalHours * 3600 * 1000) return overrides;
  await kvSetJson(ADJUST_LASTRUN_KEY, Date.now()); // 중간에 실패해도 같은 주기 안에서 무한 재시도하지 않게 먼저 기록

  try {
    const [experiments, best, flags, changes, regimeCache, deepEval, resetInfo] = await Promise.all([
      kvGetJson(EXPERIMENTS_KEY, []), kvGetJson(BEST_RISK_KEY, {}), kvGetJson(FLAGS_KEY, {}),
      kvGetJson(CHANGES_KEY, []), kvGetJson(REGIME_CACHE_KEY, null), kvGetJson(DEEPEVAL_LATEST_KEY, null), kvGetJson(RESET_INFO_KEY, {})
    ]);
    const learnSince = (resetInfo && resetInfo.learnSince) || 0; // 전략을 초기화했다면 그 전 거래로는 판단하지 않아요
    // 주간 심층 평가서가 전략별로 제안한 "다음 실험"을 자동조정 AI에게 참고자료로 넘겨요(평가 → 실험이 이어지도록).
    const adviceFor = (id) => {
      const s = deepEval && deepEval.report && Array.isArray(deepEval.report.strategies) ? deepEval.report.strategies.find((x) => x.id === id) : null;
      if (!s || !Array.isArray(s.nextExperiments) || !s.nextExperiments.length) return null;
      return `${deepEval.date} 평가: ` + s.nextExperiments.map((n) => `${n.what} (이유: ${n.why})`).join(' / ');
    };
    const regimeLabel = regimeCache && regimeCache.label ? regimeLabelKo(regimeCache.label) : null;
    const now = Date.now();

    // (1회) 대조군 복구 — 예전 자동조정이 기준선까지 바꿔놔서 비교가 안 되던 것을 원래 값으로 돌려요.
    if (overrides.baseline) {
      pushChange(changes, {
        date: today, strategyId: 'baseline', strategyName: '기준선(대조군)', source: 'system',
        diagnosis: '기준선은 다른 전략과 비교하는 "대조군"이라 바뀌면 안 돼요. 예전 자동조정이 바꿔둔 값을 원래 값으로 되돌렸어요.',
        before: riskOnly(overrides.baseline), after: riskOnly(BASE_RISK.baseline)
      });
      delete overrides.baseline;
    }

    for (const def of STRATEGY_DEFS.filter((d) => isAdjustable(d) && strategyEnabled(cfg, d.id))) {
      let current = riskOnly(Object.assign({}, def.getRisk(cfg), overrides[def.id] || {}));

      // (1회) 바닥 아래로 내려가 있던 설정(비중 1%, 하루 1번 등)을 최소값으로 올려요 — 그대로면 거의 매매를 안 해서 배울 수가 없어요.
      const lifted = liftToFloors(current);
      if (RISK_FIELDS.some((f) => lifted[f] !== current[f])) {
        pushChange(changes, {
          date: today, strategyId: def.id, strategyName: def.name, source: 'system',
          diagnosis: '하루 횟수가 너무 작아져서 거의 매매를 하지 않는 상태였어요. 배울 데이터가 쌓이도록 최소값(하루 2번)까지 올렸어요.',
          before: current, after: lifted
        });
        overrides[def.id] = Object.assign({}, lifted, { updatedAt: now });
        current = lifted;
      }

      const mine = experiments.filter((e) => e.strategyId === def.id);
      const running = mine.find((e) => e.status === 'running');
      let observing = mine.find((e) => e.status === 'observing');

      // ① 실험 중이고 거래가 충분히 쌓였으면 → 채점
      if (running && readyToJudge(running, now)) {
        const res = judge(running);
        running.status = 'judged';
        running.result = Object.assign({}, res, { judgedAt: now });
        let rolledBack = null;
        if (res.verdict === 'worse') {
          rolledBack = Object.assign({}, (best[def.id] && best[def.id].risk) || running.before, { positionPct: current.positionPct }); // 비중은 전략끼리 돈을 나눈 값이라 옛값으로 되돌리지 않아요
          overrides[def.id] = Object.assign({}, rolledBack, { updatedAt: now });
          running.result.rolledBackTo = rolledBack;
        }
        if (res.verdict === 'improved' && (!best[def.id] || res.after.avgPnlPct > best[def.id].avgPnlPct)) {
          best[def.id] = { risk: running.after, avgPnlPct: res.after.avgPnlPct, at: now, experimentId: running.id };
        }
        pushChange(changes, {
          date: today, strategyId: def.id, strategyName: def.name, source: 'system', experimentId: running.id,
          diagnosis: `실험 채점: ${lessonLine(running)}` + (rolledBack ? ` → 나빠져서 ${best[def.id] ? '지금까지 가장 좋았던' : '바꾸기 전'} 설정으로 되돌렸어요.` : ''),
          statsAtChange: res.after, before: running.after, after: rolledBack || running.after
        });
        // 되돌리지 않았으면 이번 실험의 거래가 곧 "지금 설정"의 기록이라, 다음 실험의 비교 기준으로 바로 써요.
        if (!observing) {
          observing = { id: 'obs-' + now + '-' + def.id, strategyId: def.id, strategyName: def.name, status: 'observing',
            startedAt: now, risk: rolledBack || running.after, samples: rolledBack ? [] : (running.samples || []).slice(-LEARN.beforeTrades) };
          experiments.unshift(observing);
        }
        continue; // 같은 날 바로 또 바꾸지 않아요
      }
      if (running) continue; // 아직 거래가 덜 쌓였어요

      // ② 관찰 기록이 없으면 만들어요. 처음엔 남아 있는 매매 기록에서 "지금 설정으로 한 거래"를 가져와 바로 시작해요.
      if (!observing) {
        const since = Math.max(overrides[def.id] && overrides[def.id].updatedAt ? overrides[def.id].updatedAt : 0, learnSince);
        observing = { id: 'obs-' + now + '-' + def.id, strategyId: def.id, strategyName: def.name, status: 'observing',
          startedAt: now, risk: current, samples: sellSamplesFromLog(log, def.id, since, LEARN.beforeTrades) };
        experiments.unshift(observing);
      }

      // 사는 조건 문제 자동 감지: 최근 20건 승률이 20% 미만이면 숫자를 더 바꾸지 않고 표시만 해요(30% 이상 회복하면 해제).
      const recent = summarize(sellSamplesFromLog(log, def.id, learnSince, LEARN.buyRuleWindow));
      if (recent.trades >= LEARN.buyRuleWindow && recent.winRate < LEARN.buyRuleWinRate) {
        if (!flags[def.id]) flags[def.id] = { type: 'buy-rule', at: now, winRate: recent.winRate,
          note: `최근 ${recent.trades}건 승률 ${recent.winRate}% — 손절·익절 숫자보다 "사는 조건"이 안 맞을 가능성이 커요. 끄거나 과거 데이터로 다시 시험해 보세요.` };
        continue;
      }
      if (flags[def.id] && flags[def.id].type === 'buy-rule' && recent.winRate !== null && recent.winRate >= 30) delete flags[def.id];
      if (flags[def.id]) continue;

      // ③ 관찰한 거래가 모이면 → AI에게 다음 실험을 설계하게 해요.
      // 초기화 뒤 첫 실험은 매도 30건이 쌓인 뒤에 해요(표본이 적을 때 숫자를 바꾸면 배우는 게 아니라 흔들리기만 해요 — 11월 교훈).
      const judgedSinceReset = mine.some((e) => e.status === 'judged' && (e.startedAt || 0) >= learnSince);
      const need = judgedSinceReset ? LEARN.beforeTrades : LEARN.firstExperimentTrades;
      if ((observing.samples || []).length < need) continue;
      const stats = summarize(observing.samples.slice(-LEARN.beforeTrades));
      const history = mine.filter((e) => e.status === 'judged').slice(0, 10);
      const forbidden = forbiddenDirections(mine);
      const proposal = await askNextExperiment(def, current, stats, history, forbidden, regimeLabel, adviceFor(def.id));
      if (!proposal) continue; // AI 실패 — 다음 주기에 다시 시도(관찰 기록은 그대로)

      if (proposal.action === 'buy-rule-problem') {
        flags[def.id] = { type: 'buy-rule', at: now, winRate: stats.winRate, note: String(proposal.diagnosis || '').slice(0, 300) };
        observing.samples = [];
        continue;
      }
      if (proposal.action !== 'experiment') { // hold: 지금 설정 유지, 다음 10건을 더 보고 다시 판단
        observing.samples = [];
        observing.holds = (observing.holds || 0) + 1;
        continue;
      }

      const after = applyForbidden(current, clampProposal(current, proposal), forbidden);
      if (RISK_FIELDS.every((f) => after[f] === current[f])) { observing.samples = []; continue; }

      const exp = {
        id: 'exp-' + now + '-' + def.id, strategyId: def.id, strategyName: def.name, status: 'running',
        startedAt: now, startDate: today, regimeLabel,
        before: current, after,
        hypothesis: String(proposal.hypothesis || '').slice(0, 300),
        expected: String(proposal.expected || '').slice(0, 200),
        lessonUsed: String(proposal.lessonUsed || '').slice(0, 300),
        diagnosis: String(proposal.diagnosis || '').slice(0, 400),
        beforeStats: stats,
        controlBeforeStats: summarize(sellSamplesFromLog(log, 'baseline', learnSince, LEARN.beforeTrades)),
        samples: [], controlSamples: []
      };
      experiments.splice(experiments.indexOf(observing), 1); // 관찰 기록은 이 실험의 "바꾸기 전" 기준이 됐으니 정리
      experiments.unshift(exp);
      overrides[def.id] = Object.assign({}, after, { updatedAt: now });
      pushChange(changes, {
        date: today, strategyId: def.id, strategyName: def.name, source: 'live', experimentId: exp.id,
        diagnosis: `${exp.diagnosis} 가설: ${exp.hypothesis}${exp.expected ? ' (기대: ' + exp.expected + ')' : ''}`,
        statsAtChange: stats, before: current, after
      });
    }

    if (experiments.length > MAX_EXPERIMENTS) experiments.length = MAX_EXPERIMENTS;
    if (changes.length > MAX_CHANGES) changes.length = MAX_CHANGES;
    await Promise.all([
      kvSetJson(OVERRIDES_KEY, overrides), kvSetJson(EXPERIMENTS_KEY, experiments),
      kvSetJson(BEST_RISK_KEY, best), kvSetJson(FLAGS_KEY, flags), kvSetJson(CHANGES_KEY, changes)
    ]);
  } catch (e) {
    console.error('auto-trade-check.js(learning cycle) error:', e);
  }
  return overrides;
}

// 이번 실행에서 생긴 매도들을 진행 중인 실험·관찰 기록에 표본으로 더합니다(매 실행마다, AI 호출 없이 계산만).
// 기준선(대조군)의 매도는 진행 중인 모든 실험의 "같은 기간 대조군" 표본이 돼요.
async function recordLearningSamples(actions) {
  const sells = actions.filter((a) => isSellSide(a.side));
  if (!sells.length) return;
  const experiments = await kvGetJson(EXPERIMENTS_KEY, []);
  let dirty = false;
  for (const a of sells) {
    const sample = { ts: a.ts, pnlPct: a.pnlPct, side: a.side, entryChangePct: a.entryChangePct };
    for (const e of experiments) {
      if (e.status !== 'running' && e.status !== 'observing') continue;
      if (e.strategyId === a.strategy) {
        e.samples = (e.samples || []).concat(sample).slice(-50);
        dirty = true;
      }
      if (a.strategy === 'baseline' && e.status === 'running') {
        e.controlSamples = (e.controlSamples || []).concat(sample).slice(-50);
        dirty = true;
      }
    }
  }
  if (dirty) await kvSetJson(EXPERIMENTS_KEY, experiments);
}

// 여러 전략이 같은 후보군을 동시에 평가하므로, 이번 실행 동안은 종목별 시세를 한 번만 조회해서
// 캐시로 재사용합니다. 전략들이 동시에 돌기 때문에 결과가 아니라 "진행 중인 요청"을 저장해요.
// 결과를 저장하면 첫 응답이 오기 전에 전략마다 같은 종목을 또 조회해서, KIS 초당 호출 제한에 걸릴 수 있어요.
function makeQuoteFetcher(token, marketKey, cache) {
  return function fetchQuote(symbol, preferredExcd) {
    if (!cache.has(symbol)) {
      const request = marketKey === 'KR' ? fetchDomesticQuote(token, symbol) : fetchOverseasQuote(token, symbol, preferredExcd);
      cache.set(symbol, request.catch(() => null)); // 한 종목이 실패해도 그 종목만 이번 실행에서 건너뛰어요
    }
    return cache.get(symbol);
  };
}

// 한 전략 x 한 마켓에 대한 손절/익절 + 신규매수 평가를 수행합니다.
// log는 handler에서 실행 시작 시 딱 한 번만 읽어서 넘겨주는 전체 매매 로그입니다(읽기 전용으로만 씀) —
// 여러 전략이 매번 전체 로그를 KV에서 다시 읽던 것을 없애서 호출 수를 줄입니다.
// costs: _costs.js의 매매 비용 설정(수수료·거래세·환전) — 살 때/팔 때 실제로 빠지는 돈을 반영해서,
// 가상계좌 현금과 기록되는 손익(pnlPct/pnlAmount)이 실제 계좌에 남는 돈과 최대한 같아지게 합니다.
// 손절/익절 "발동" 기준은 증권사 주문처럼 주가 등락률(가격 기준) 그대로 두고, 기록되는 손익만 비용을 뺀 값으로 남깁니다.
// accounts: handler가 명령 1번으로 함께 읽어 둔 계좌 값이에요.
async function processStrategyMarket(strategyDef, marketKey, fetchQuote, cfg, candidates, today, risk, apiKey, log, costs, accounts) {
  // 장이 닫혀 있으면 아무것도 하지 않습니다(손절·익절도 — 닫힌 장의 가격으론 실제로 팔 수 없으니까요).
  const clock = marketClock(marketKey);
  // 휴장일엔 시계로는 '장중'이어도 국내 계좌를 읽지 않았으니 절대 손대지 않아요(빈 계좌로 덮어쓰는 일 방지).
  if (!clock.open || (marketKey === 'KR' && cfg._krHoliday)) return { actions: [], cash: null, positions: null };

  const keys = keysFor(strategyDef.id, marketKey);
  const positions = accounts[keys.positionsKey] || {};
  let cash = accounts[keys.cashKey];
  if (typeof cash !== 'number') cash = keys.startingCash;
  // 국내는 모든 전략이 1천만원 지갑을 함께 써요(_wallet.js). cash는 이 전략의 장부이고, 실제로 쓸 수 있는 돈은 지갑에 남은 만큼이에요.
  const wallet = marketKey === 'KR' ? cfg._wallet : null;
  const cashBefore = cash;
  const freeCash = () => {
    if (!wallet) return cash;
    wallet.set(strategyDef.id, cash);
    return Math.min(cash, walletFree([...wallet.values()]));
  };
  const intraday = !!strategyDef.intraday;
  const dt = intraday ? strategyDef.dayRules(cfg) : null; // 단타 규칙(시간·손실한도·재매수 대기)
  const method = methodOf(strategyDef.id, cfg._methods); // 사는 방법·파는 방법(_methods.js)
  const sellOpts = strategyDef.etf ? { etf: true } : undefined; // ETF는 팔 때 거래세가 없어요
  const nowMs = Date.now();
  const digits = marketKey === 'KR' ? 1 : 100;
  const mine = (e) => e.strategy === strategyDef.id && e.market === marketKey;
  const isFirstBuy = (e) => e.side === 'BUY' && !e.add && !e.seed; // 나눠 사기·더 사기·시험용 미리 넣기는 "새로 산 횟수"에 넣지 않아요

  // 오늘 새로 산 횟수(하루 한도용). 파는 건 한도와 상관없이 언제든 해요(손실 방어·이익 확정이 막히면 안 돼요).
  const tradesToday = log.filter((e) => e.date === today && mine(e) && isFirstBuy(e)).length;
  const positionPct = risk.positionPct || 5;
  const stopLossPct = risk.stopLossPct || 5;
  const takeProfitPct = risk.takeProfitPct || 10;
  const maxTradesPerDay = risk.maxTradesPerDay || 3;
  const maxHoldDays = strategyDef.noMaxHold ? null : strategyDef.maxHoldDays || (strategyDef.horizon === 'swing' ? SWING_MAX_HOLD_DAYS : null);
  const methodFor = (pos) => (pos.method ? normalizeMethod(pos.method, method) : method); // 산 때의 방식을 끝까지 따라요

  const actions = [];
  let dirty = false; // 매매는 없어도 최고가 기록 등이 바뀌어 저장해야 하는지

  // 0) 시험용 미리 넣기(DIP_AVG_SEED): 첫 실행·빈 계좌일 때만이라 두 번 들어가지 않아요.
  const seed = DIP_AVG_SEED;
  if (strategyDef.id === seed.strategy && marketKey === 'KR' && !strategyDef.noNewBuy && today === seed.on && !Object.keys(positions).length &&
    cash === keys.startingCash && !log.some((e) => mine(e) && e.seed)) {
    for (const s of seed.items) {
      const budget = cash * (positionPct / 100);
      const buy = planBuy(costs, marketKey, budget, s.price);
      if (buy.qty < 1) continue;
      cash -= buy.total;
      const reason = `시험용: ${seed.from.slice(5).replace('-', '/')} 15시 가격으로 미리 넣음`;
      positions[s.symbol] = {
        qty: buy.qty, avgPrice: s.price, costBasis: Math.round(buy.total * digits) / digits, entryDate: seed.from, name: s.name, excd: null, reason,
        entryChangePct: s.chg, entryRegime: null, entryTs: seed.at, entryCtx: null, ...newPositionFields(method, s.price, budget), method, signal: null, seed: true
      };
      actions.push({ ts: seed.at, date: seed.from, market: marketKey, strategy: strategyDef.id, symbol: s.symbol, name: s.name, side: 'BUY',
        qty: buy.qty, price: s.price, amount: Math.round(buy.total * digits) / digits, fee: Math.round(buy.fee * digits) / digits, reason, mode: 'dryrun',
        entryChangePct: s.chg, regime: null, seed: true });
    }
  }

  // 일부 또는 전부 팔고 기록을 남겨요. 일부만 팔면 원가도 판 비율만큼만 빼요.
  function recordSell(symbol, pos, q, side, qty) {
    const sell = planSell(costs, marketKey, qty, q.price, sellOpts);
    const fullBasis = positionCostBasis(costs, marketKey, pos); // 매수금액 + 매수비용
    const basis = fullBasis * (qty / pos.qty);
    const netPnlAmount = sell.proceeds - basis; // 이번 매도로 실제로 남은(잃은) 돈
    const grossPnlPct = ((q.price - pos.avgPrice) / pos.avgPrice) * 100;
    cash += sell.proceeds;
    const partial = qty < pos.qty;
    if (partial) positions[symbol] = Object.assign({}, pos, { qty: pos.qty - qty, costBasis: Math.round((fullBasis - basis) * digits) / digits });
    else delete positions[symbol];
    const entry = {
      ts: nowMs, date: today, market: marketKey, strategy: strategyDef.id,
      symbol, name: pos.name || q.name || symbol, side,
      qty, price: q.price,
      pnlPct: Math.round((netPnlAmount / basis) * 10000) / 100, // 비용(수수료·세금·환전) 뺀 실제 수익률
      grossPnlPct: Math.round(grossPnlPct * 100) / 100, // 단순 주가 등락률(참고용)
      amount: Math.round(sell.proceeds * digits) / digits,
      pnlAmount: Math.round(netPnlAmount * digits) / digits,
      fee: Math.round(sell.fee * digits) / digits,
      mode: 'dryrun',
      reason: pos.reason || null,
      entryChangePct: typeof pos.entryChangePct === 'number' ? pos.entryChangePct : null, // 산 날의 전일 대비 등락률(고점 매수 분석용)
      // 채점표 상세 분석용: 산 날·산 때 시장 상황 → 보유 기간, 시장 상황별 성적을 계산해요
      entryDate: pos.entryDate || null, entryRegime: pos.entryRegime || null, regime: cfg._regime || null,
      // 원인 분석·학습용: 산 순간의 상황, 보유 시간(분), 들고 있는 동안 최고(mfe)·최저(mae) 수익률
      entryCtx: pos.entryCtx || null,
      ...(pos.drop ? { drop: pos.drop } : {}), // 산 날 급락 이유 — 이유별 성적 비교용
      signal: pos.signal || null, // 산 때의 뉴스·수급 판단 — 이유별 성적 비교용
      holdMin: pos.entryTs ? Math.round((nowMs - pos.entryTs) / 60000) : null,
      mfePct: pos.avgPrice ? r2c(((Math.max(pos.peak || 0, q.price) / pos.avgPrice) - 1) * 100) : null,
      maePct: pos.avgPrice ? r2c(((Math.min(pos.trough || pos.avgPrice, q.price) / pos.avgPrice) - 1) * 100) : null,
      ...(partial ? { partial: true } : {})
    };
    actions.push(entry);
    return entry;
  }

  // 1) 보유 종목 점검 — 당일 청산 / 흐름 전환 / 손절·익절·나눠 팔기·따라가는 손절 / 보유 기한 / 장 마감 전 위험 줄이기
  const rests = marketKey === 'KR' && !strategyDef.closeOnly && REST_IDS.includes(strategyDef.id); // 목표가에 미리 걸어 두는 전략
  for (const symbol of Object.keys(positions)) {
    let pos = positions[symbol];
    const q = await fetchQuote(symbol, pos.excd);
    if (!q || q.price === null) continue;
    // 걸어 둔 주문이 먼저예요: 지난번에 본 뒤로 목표가를 지났으면 걸어 둔 가격에 팔린 거예요.
    if (rests && restFilled(pos, q, today)) {
      recordSell(symbol, pos, Object.assign({}, q, { price: pos.rest.p }), 'TAKE_PROFIT', pos.qty).note = '목표가에 걸어 둔 주문';
      continue;
    }
    const m = methodFor(pos);
    // 평단 낮추기: 더 빠졌거나 다음 날까지 목표에 못 닿았으면 "스윙"으로 바꿔요(목표가 올라가고 더 사기가 열려요).
    if (pos.entryDate && shouldSwing(pos, m, q.price, weekdaysBetween(pos.entryDate, today))) {
      pos = positions[symbol] = Object.assign({}, pos, { swing: true });
      dirty = true;
    }
    const stopPct = pos.stopPct || stopLossPct, takePct = pos.takePct || takeProfitPct;

    let decision = null;
    // 단타: 청산 시각이 넘었거나, (스케줄러가 멈췄던 등의 이유로) 어제 산 게 남아 있으면 손익과 상관없이 정리합니다.
    if (strategyDef.closeOnly) decision = { side: 'SIGNAL_EXIT', offClose: true }; // 꺼진 전략: 손익과 상관없이 정리
    else if (intraday && (clock.minutes >= hhmmToMin(dt.closeAt) || pos.entryDate !== today)) decision = { side: 'DAY_CLOSE' };
    else if (strategyDef.exitSignal && strategyDef.exitSignal(cfg, symbol)) decision = { side: 'SIGNAL_EXIT' };
    else {
      decision = exitDecision(pos, q.price, m, stopPct, takePct, today);
      if (!decision && maxHoldDays && pos.entryDate && weekdaysBetween(pos.entryDate, today) >= maxHoldDays) decision = { side: 'MAX_HOLD' };
      // 장 마감 전에 시장이 크게 빠지고 있으면, 밤사이 더 빠질 위험에 대비해 스윙 보유분의 절반을 미리 팔아요(하루 한 번).
      if (!decision && !intraday && marketKey === 'KR' && strategyDef.horizon === 'swing' && !strategyDef.noRiskCut &&
        cfg._index && typeof cfg._index.changePct === 'number' && cfg._index.changePct <= COMMON_RULES.riskCutIndexPct &&
        clock.minutes >= COMMON_RULES.riskCutFromMin && pos.cutDate !== today) decision = { side: 'RISK_CUT', frac: 0.5 };
    }

    if (decision) {
      const qty = decision.frac ? Math.max(1, Math.floor(pos.qty * decision.frac)) : pos.qty;
      const entry = recordSell(symbol, pos, q, decision.side, qty);
      if (positions[symbol]) {
        // 일부만 팔았으면: 나눠 팔기는 손절선을 본전으로 올리고, 위험 줄이기는 오늘 다시 줄이지 않게 표시해요.
        if (decision.side === 'PARTIAL_TAKE') positions[symbol] = Object.assign({}, positions[symbol], { partialDone: true, breakeven: true });
        if (decision.side === 'RISK_CUT') positions[symbol] = Object.assign({}, positions[symbol], { cutDate: today });
      }
      if (decision.breakeven) entry.note = '본전 손절(이익 일부를 확정한 뒤 본전으로 올린 손절선)';
      if (decision.offClose) entry.note = '전략을 꺼서 정리';
      // 단타는 손절이 자주 나서, 매번 AI에게 원인을 묻지 않습니다(API 비용 절약).
      if (decision.side === 'STOP_LOSS' && !intraday && !decision.breakeven) {
        const holdingDays = Math.max(0, Math.round((Date.parse(today) - Date.parse(pos.entryDate)) / 86400000));
        // AI 설명은 늦을 수 있어서 모든 전략의 매매가 끝난 뒤에 한꺼번에 물어봐요(차례로 도는 다른 전략이 기다리지 않게).
        (cfg._askLater = cfg._askLater || []).push(async () => { entry.aiReason = await explainStopLoss({
          strategyName: strategyDef.name, stopLossPct: stopPct,
          name: entry.name, symbol, buyReason: pos.reason,
          avgPrice: pos.avgPrice, price: q.price, pnlPct: entry.pnlPct,
          holdingDays, entryDate: pos.entryDate, today
        }, apiKey); });
      }
      continue;
    }
    // 따라가는 손절에 쓰는 "산 뒤 최고가"는 0.5% 넘게 올랐을 때만 새로 적어요(1분마다 저장하지 않게).
    if (q.price > (pos.peak || pos.avgPrice) * 1.005) {
      positions[symbol] = Object.assign({}, pos, { peak: q.price });
      dirty = true;
    } else if (q.price < (pos.trough || pos.avgPrice) * 0.995) {
      positions[symbol] = Object.assign({}, pos, { trough: q.price });
      dirty = true;
    }
    // 오늘 걸어 둘 가격. 하루에 한 번, 그리고 목표가가 바뀔 때만 새로 적어요.
    if (rests) {
      const p = restPriceOf(levelsOf(pos, m, stopPct, takePct, today).take, q), old = pos.rest;
      if (p ? !(old && old.d === today && old.p === p) : old) {
        positions[symbol] = Object.assign({}, positions[symbol], { rest: p ? { d: today, p, hi: Math.max(q.high || 0, q.price) } : null });
        dirty = true;
      }
    }
  }

  // 2) 새로 사도 되는지: 시장 필터 + 오늘 손실 한도 + (단타) 매수 시간대
  const todaysSells = log.filter((e) => mine(e) && e.date === today && isSellSide(e.side)).concat(actions.filter((a) => isSellSide(a.side)));
  const realizedToday = todaysSells.reduce((sum, e) => sum + (e.pnlAmount || 0), 0);
  const ownLimit = dt && typeof dt.dailyLossLimitPct === 'number' ? dt.dailyLossLimitPct : COMMON_RULES.dailyLossLimitPct;
  const lossLimitPct = Math.min(ownLimit, COMMON_RULES.dailyLossLimitPct);
  const underLossLimit = realizedToday > -keys.startingCash * (lossLimitPct / 100);
  const inWindow = !intraday || (clock.minutes >= hhmmToMin(dt.buyStart) && clock.minutes < hhmmToMin(dt.buyEnd));
  const gate = marketKey === 'KR' ? marketGate(STRATEGY_RULES[strategyDef.id] ? gateOf(strategyDef.id, cfg) : strategyDef.gate || 'up', cfg._index, cfg._regime) : { ok: true };
  // 더 사기는 이미 산 종목을 관리하는 일이라 시장 필터·쉬는 날과 상관없이 해요(백테스트와 같아요). 하루 손실 한도는 둘 다 지켜요.
  const addAllowed = !strategyDef.closeOnly && !strategyDef.noNewBuy && underLossLimit && inWindow;
  const rest = marketKey === 'KR' ? restOf(strategyDef.id, cfg, cfg._bearTrend, cfg._index && cfg._index.changePct) : { rest: false };
  const buyAllowed = addAllowed && gate.ok && !rest.rest;

  const exposureNow = () => Object.values(positions).reduce((sum, p) => sum + positionCostBasis(costs, marketKey, p), 0);
  const accountValueNow = () => cash + exposureNow();
  // 며칠씩 들고 가는 전략은 계좌의 30%까지만 들고 있어요(밤사이 급락에 한꺼번에 물리지 않게).
  const capBudget = (budget) => {
    if (strategyDef.horizon !== 'swing') return Math.min(budget, freeCash());
    const room = accountValueNow() * ((strategyDef.maxExposurePct || COMMON_RULES.swingMaxExposurePct) / 100) - exposureNow();
    return Math.max(0, Math.min(budget, freeCash(), room));
  };

  // 3) 나눠 사기·더 사기: 이미 산 종목이 정한 가격에 닿으면 남겨둔 몫을 더 사요.
  if (addAllowed) {
    for (const symbol of Object.keys(positions)) {
      const pos = positions[symbol];
      const m = methodFor(pos);
      if (m.buy.type === 'single' || (intraday && pos.entryDate !== today)) continue;
      const q = await fetchQuote(symbol, pos.excd);
      if (!q || q.price === null) continue;
      const add = addDecision(pos, q.price, m, pos.stopPct || stopLossPct, pos.takePct || takeProfitPct, today);
      if (!add) continue;
      const buy = planBuy(costs, marketKey, capBudget(add.budget), q.price);
      if (buy.qty < 1) continue;
      cash -= buy.total;
      const next = applyAdd(pos, add.kind, buy.qty, q.price, buy.total, today);
      next.avgPrice = Math.round(next.avgPrice * 100) / 100;
      next.costBasis = Math.round(next.costBasis * digits) / digits;
      positions[symbol] = next;
      actions.push({
        ts: nowMs, date: today, market: marketKey, strategy: strategyDef.id,
        symbol, name: pos.name || symbol, side: 'BUY', add: true,
        qty: buy.qty, price: q.price, amount: Math.round(buy.total * digits) / digits,
        fee: Math.round(buy.fee * digits) / digits, mode: 'dryrun', regime: cfg._regime || null,
        reason: add.kind === 'avgdown' ? `평단 낮추기 ${next.adds}번째(마지막 산 값보다 -${m.buy.addPct}%)` : add.kind === 'ladder' ? `나눠 사기 ${next.tranches}번째(첫 매수가보다 싸짐)` : '오르는 중이라 더 사기(손절선은 본전으로)'
      });
    }
  }

  // 4) 새로 사기 (하루 한도 안에서만)
  const lastSellToday = (symbol) => {
    const list = actions.filter((a) => a.symbol === symbol && isSellSide(a.side) && !a.partial);
    if (list.length) return list[list.length - 1];
    return log.find((e) => mine(e) && e.date === today && e.symbol === symbol && isSellSide(e.side) && !e.partial) || null; // 기록은 최신순
  };
  const minGapMin = dt && dt.cooldownMin ? dt.cooldownMin : REENTRY.minGapMin;
  let cands = strategyDef.candidates ? strategyDef.candidates(cfg) : candidates;
  const useSignals = marketKey === 'KR' && !strategyDef.etf && cfg._signals;
  if (useSignals && cfg._newsMode === 'on') {
    // 같은 조건이면 호재 뉴스·외국인/기관 순매수가 있는 종목을 먼저 사요(원래 순서는 유지하며 점수로만 앞당김).
    cands = cands.map((c, i) => ({ c, i, p: signalPriority(signalBrief(cfg._signals, c.symbol)) }))
      .sort((a, b) => b.p - a.p || a.i - b.i).map((x) => x.c);
  }
  if (buyAllowed) {
    for (const cand of cands) {
      if (positions[cand.symbol]) continue; // 이미 보유 중이면 스킵
      if (strategyDef.maxPositions && Object.keys(positions).length >= strategyDef.maxPositions) break;
      const remainingSlots = maxTradesPerDay - (tradesToday + actions.filter(isFirstBuy).length);
      if (remainingSlots <= 0) break;

      const q = await fetchQuote(cand.symbol);
      if (!q || q.price === null || q.changePct === null) continue;
      if (!strategyDef.shouldBuy(cand, q, cfg)) continue;
      // 오늘 판 종목을 다시 살 때는 "다른 근거"가 있어야 해요(_bear.js reentryAllowed).
      const re = reentryAllowed(lastSellToday(cand.symbol), q, nowMs, minGapMin);
      if (!re.ok) continue;
      // 뉴스·공시 판단: 강한 악재면 켜짐 모드에선 안 사고, 기록만 모드에선 "걸렀을 것"이라고 표시만 해요.
      const sig = useSignals ? signalBrief(cfg._signals, cand.symbol) : null;
      const badNews = !!(sig && sig.score <= SIGNAL_RULE.badScore);
      if (badNews && cfg._newsMode === 'on') continue;

      const accountValue = accountValueNow();
      const sized = strategyDef.sizeFor ? strategyDef.sizeFor(q, accountValue, cash) : null;
      if (strategyDef.sizeFor && !sized) continue;
      const budget = capBudget(sized ? sized.budget : cash * (positionPct / 100));
      // 나눠 사기·더 사기는 처음엔 일부만 사고 나머지를 남겨둬요(합쳐도 예산 안).
      const buy = planBuy(costs, marketKey, budget * firstBuyShare(method), q.price);
      if (buy.qty < 1) continue; // 1주도 못 사면(비싼 종목) 비중을 넘겨서 사지 않고 건너뛰어요
      const qty = buy.qty;
      const why = marketKey === 'KR' ? dropBrief(cfg._drops, cand.symbol, today) : null;

      cash -= buy.total;
      const displayName = cand.name || q.name || cand.symbol;
      const reason = cand.reason ? cand.reason + (re.note ? ` · ${re.note}` : '') : (re.note || null);
      positions[cand.symbol] = {
        qty, avgPrice: q.price, costBasis: Math.round(buy.total * digits) / digits,
        entryDate: today, name: displayName, excd: q.excd || null, reason,
        entryChangePct: q.changePct, // 산 순간 이미 어제보다 몇 % 올라 있었는지 — 팔 때 기록에 옮겨 "고점 매수" 여부를 따져요
        entryRegime: cfg._regime || null, // 산 날의 시장 상황(상승장·하락장…) — 시장 상황별 성적용
        entryTs: nowMs, entryCtx: marketKey === 'KR' ? entryContextOf(q, cfg) : null, // 원인 분석용(팔 때 기록에 옮겨요)
        ...(sized ? { stopPct: sized.stopPct, takePct: sized.takePct } : {}),
        ...newPositionFields(method, q.price, budget),
        method,
        signal: sig, ...(why ? { drop: why } : {})
      };
      actions.push({
        ts: nowMs, date: today, market: marketKey, strategy: strategyDef.id,
        symbol: cand.symbol, name: displayName, side: 'BUY',
        qty, price: q.price, amount: Math.round(buy.total * digits) / digits,
        fee: Math.round(buy.fee * digits) / digits, reason, mode: 'dryrun', entryChangePct: q.changePct, regime: cfg._regime || null,
        signal: sig, ...(why ? { drop: why } : {}), ...(badNews && cfg._newsMode === 'record' ? { newsWouldSkip: true } : {})
      });
    }
  }

  // 바뀐 게 없으면 계좌가 그대로라 저장하지 않아요. 저장에 실패하면 이번 매매를 기록하지 않아요:
  // 계좌는 그대로인데 매매 기록만 남으면 장부가 어긋나고, 그대로 두면 다음 실행 때 같은 판단을 다시 할 수 있어요.
  if (actions.length || dirty) {
    const pend = pendingKeyOf(keys);
    const saved = await kvMSetJson(Object.assign({ [keys.positionsKey]: positions, [keys.cashKey]: cash }, actions.length ? { [pend]: (accounts[pend] || []).concat(actions) } : {}));
    if (!saved) {
      console.error('auto-trade-check.js: 계좌 저장 실패', strategyDef.id, marketKey);
      if (wallet) wallet.set(strategyDef.id, cashBefore); // 매매가 없던 일이 됐으니 지갑도 되돌려요
      return { actions: [], cash: null, positions: null };
    }
  }

  if (wallet) wallet.set(strategyDef.id, cash);
  if (marketKey === 'KR') {
    // 저장까지 된 계좌만 적어 둬요: 20초쯤 뒤 한 번 더 볼 목록(secondLook)과, 모의투자에 걸어 둘 주문
    accounts[keys.positionsKey] = positions; accounts[keys.cashKey] = cash;
    if (cfg._held && Object.keys(positions).length) cfg._held.push({ def: strategyDef, risk, accounts, pend: pendingKeyOf(keys), symbols: Object.keys(positions) });
    if (cfg._rests && REST_IDS.includes(strategyDef.id)) {
      cfg._rests.known.push(strategyDef.id);
      if (rests) Object.entries(positions).forEach(([symbol, p]) => { if (p.rest && p.rest.d === today) cfg._rests.want.push({ strategy: strategyDef.id, symbol, name: p.name, price: p.rest.p }); });
    }
  }
  return { actions, cash, positions, gate: gate.ok ? null : gate.why };
}

// ---- 시장 흐름(인버스·쉬는 날·진화형): 하루 한 번(그날 첫 실행) 코스피200 일봉으로 계산해 저장하고, 그날은 저장된 값을 써요 ----
// 실패하면 어제 판단을 그대로 쓰고 30분 뒤 다시 시도해요(1분마다 KIS를 부르지 않게).
async function bearTrendToday(token, today, cached) {
  const prevOf = (c) => (c ? (c.failed ? c.prev || null : c) : null);
  if (cached && cached.date === today && !(cached.failed && Date.now() >= (cached.retryAt || 0))) return prevOf(cached);
  const todayYmd = today.replace(/-/g, '');
  const startYmd = new Date(Date.parse(today) - 150 * 86400000).toISOString().slice(0, 10).replace(/-/g, '');
  let trend = null;
  try {
    const done = (await fetchIndexDaily(token, startYmd, todayYmd)).filter((r) => r.date < todayYmd); // 오늘(장중) 값은 빼요
    const t = bearTrendOf(done.map((r) => r.close));
    if (t) trend = Object.assign({ date: today, asOf: done[done.length - 1].date, at: Date.now() }, t);
  } catch (e) {
    console.error('auto-trade-check.js(bear trend) error:', e);
  }
  if (trend) { await kvSetJson(BEAR_TREND_KEY, trend); return trend; }
  const prev = prevOf(cached);
  await kvSetJson(BEAR_TREND_KEY, { date: today, failed: true, retryAt: Date.now() + 30 * 60000, prev });
  return prev;
}

// ---- 전략 구성이 바뀐 첫 실행: 시험한 숫자로 지켜볼 전략의 예전 자동조정 값·진행 중 실험을 지워요(한 번만) ----
// snap 안의 값도 같이 고쳐서, 이번 실행부터 바로 새 숫자로 매매해요.
async function migrateLineupOnce(snap, today) {
  const overrides = snap[OVERRIDES_KEY] || {};
  const methods = snap[METHODS_KEY] || {};
  const writes = [];
  if (NO_AUTO_ADJUST_IDS.some((id) => overrides[id])) {
    NO_AUTO_ADJUST_IDS.forEach((id) => { delete overrides[id]; });
    snap[OVERRIDES_KEY] = overrides;
    writes.push(kvSetJson(OVERRIDES_KEY, overrides));
  }
  // 인버스는 "한 번에 팔기"로 시험했어요. 예전에 저장한 방식(따라가는 손절 3%)이 있으면 지워서 기본값을 따르게 해요.
  if (methods.inverse) {
    delete methods.inverse;
    snap[METHODS_KEY] = methods;
    writes.push(kvSetJson(METHODS_KEY, methods));
  }
  const experiments = await kvGetJson(EXPERIMENTS_KEY, []);
  NO_AUTO_ADJUST_IDS.forEach((id) => cancelExperimentsFor(experiments, id, '전략 구성 변경(시험한 숫자로 고정)'));
  writes.push(kvSetJson(EXPERIMENTS_KEY, experiments));
  const changes = await kvGetJson(CHANGES_KEY, []);
  changes.unshift({
    id: Date.now() + '-lineup-' + LINEUP_VERSION, ts: Date.now(), date: today, strategyId: 'selective', strategyName: '전략 구성 ' + LINEUP_VERSION, source: 'manual',
    diagnosis: `${LINEUP_DATE} 결과가 좋았던 3개(신중한 선별·강한 돌파·인버스)만 켜고 나머지는 껐어요. 신중한 선별은 손절 -4%·익절 15%, 강한 돌파는 손절 -3%·익절 15%로 고정(AI 자동조정 안 함), 인버스는 느린 하락장 판단(60일 평균 아래 + 20일 -5%)으로 바꿨어요. 꺼진 전략이 들고 있던 주식은 정리해요.`,
    statsAtChange: null, beforeDescription: '구성 ' + (LINEUP_VERSION - 1), afterDescription: '구성 ' + LINEUP_VERSION
  });
  if (changes.length > MAX_CHANGES) changes.length = MAX_CHANGES;
  writes.push(kvSetJson(CHANGES_KEY, changes));
  await Promise.all(writes);
}

// ---- 꺼진 전략이 들고 있던 주식 정리 ----
// 끈 전략은 새로 사지 않지만, 예전엔 들고 있던 주식이 그대로 묶여 있었어요. 정리할 목록이 있을 때만 그 계좌를 읽어요
// (평소엔 첫 읽기에 들어 있는 목록 1개만 보니 저장소 호출이 늘지 않아요). 시세를 못 받은 종목은 다음 실행에서 다시 해요.
async function closeDisabledStrategies(cfg, saved, fetchQuote, today, log, costs, apiKey) {
  const enabled = enabledMapOf(cfg);
  const migrate = !saved || saved.lineup !== LINEUP_VERSION;
  let ids = saved && Array.isArray(saved.ids) ? saved.ids.slice() : [];
  if (migrate) STRATEGY_IDS.forEach((id) => { if (enabled[id] === false) ids.push(id); });
  ids = Array.from(new Set(ids)).filter((id) => STRATEGY_IDS.includes(id) && enabled[id] === false); // 다시 켠 전략은 정리하지 않아요
  const before = saved && Array.isArray(saved.ids) ? saved.ids.length : 0;
  if (!ids.length) {
    if (migrate || before) await kvSetJson(CLOSE_PENDING_KEY, { lineup: LINEUP_VERSION, ids: [], at: Date.now() });
    return [];
  }
  const keyList = [];
  ids.forEach((id) => { const k = keysFor(id, 'KR'); keyList.push(k.positionsKey, k.cashKey); });
  const accounts = await kvMGetJson(keyList);
  if (!accounts) return []; // 읽기 실패: 다음 실행에서 다시
  const actions = [], left = [];
  for (const id of ids) {
    // 끄면 바로 팔지 않는 전략(평단 낮추기): 새로 사거나 더 사지만 않고, 들고 있는 건 원래 규칙대로 팔아요.
    const keep = STRATEGY_DEFS.find((d) => d.id === id && d.keepOnOff);
    if (keep) {
      const kdef = Object.assign({}, keep, { noNewBuy: true });
      const r = await processStrategyMarket(kdef, 'KR', fetchQuote, cfg, [], today, kdef.getRisk(cfg), apiKey, log, costs, accounts);
      actions.push(...r.actions);
      if (!r.positions || Object.keys(r.positions).length) left.push(id);
      continue;
    }
    const def = { id, name: STRATEGY_NAMES[id] || id, closeOnly: true, horizon: 'swing', krOnly: true, etf: id === 'inverse', getRisk: () => ({}), shouldBuy: () => false };
    const r = await processStrategyMarket(def, 'KR', fetchQuote, cfg, [], today, {}, apiKey, log, costs, accounts);
    actions.push(...r.actions);
    if (!r.positions || Object.keys(r.positions).length) left.push(id);
  }
  await kvSetJson(CLOSE_PENDING_KEY, { lineup: LINEUP_VERSION, ids: left, at: Date.now() });
  return actions;
}

// backtest.js의 진화형 탐색이 찾아낸 가중치 점수(weights/buyThreshold)와 청산/비중(exit/sizing)을 그대로
// 진화형 전략의 매수 판단에 필요한 "어제까지의" 팩터 점수를 후보 종목마다 계산해둡니다.
// (국내 종목만 지원 — 진화형 탐색 자체가 국내 일봉 데이터로만 돌아가기 때문)
// 후보가 늘어도 하루 첫 실행이 30초 제한에 걸리지 않게, 한 종목씩이 아니라 5개씩 나눠서 받아요.
// daily: 오늘을 뺀 "끝난 날" 기준 값(어제 등락률 d1) — 급락 다음날 매수 전략이 써요.
async function buildFactorMap(token, krCandidates, today) {
  const map = new Map();
  const todayYmd = today.replace(/-/g, '');
  for (let i = 0; i < krCandidates.length; i += 5) {
    await Promise.all(krCandidates.slice(i, i + 5).map(async (cand) => {
      try {
        const v = factorsAsOf(await fetchSymbolHistory(token, cand.symbol, DAILY_LOOKBACK_DAYS), todayYmd);
        if (v) map.set(cand.symbol, v);
      } catch (e) {
        // 한 종목 실패해도 나머지는 계속 진행
      }
    }));
  }
  return map;
}

// 장기 분산 전략: 한 달에 한 번 시가총액 상위 10개로 비중을 맞춰요(규칙은 _longterm.js).
// 매달 첫 조정 때만 계좌를 읽어서, 평소 실행에는 저장소 호출이 늘지 않아요.
async function runLongTermRebalance(token, today, savedState, fetchQuote, costs, cfg) {
  const keys = keysFor('longterm', 'KR');
  const state = Object.assign({}, savedState || {}, { lastTryAt: Date.now() });
  const accounts = await kvMGetJson([keys.positionsKey, keys.cashKey]);
  if (!accounts) return []; // 읽기 실패: 시도 시각도 남기지 않아 다음 실행에서 다시 해요

  const positions = accounts[keys.positionsKey] || {};
  let cash = typeof accounts[keys.cashKey] === 'number' ? accounts[keys.cashKey] : keys.startingCash;
  // 다른 전략이 쓰고 있는 돈은 빼고 나눠요(지갑에 남은 만큼만). 장부에는 나중에 다시 더해요.
  cfg._wallet.set('longterm', cash);
  const usedByOthers = Math.max(0, cash - walletFree([...cfg._wallet.values()]));
  cash -= usedByOthers;
  const targets = await fetchLongTermTargets(token);
  const prices = {};
  targets.forEach((t) => { prices[t.symbol] = t.price; });
  await Promise.all(Object.keys(positions).filter((s) => !prices[s]).map(async (s) => {
    const q = await fetchQuote(s);
    if (q && q.price) prices[s] = q.price;
  }));
  const plan = targets.length >= MIN_TARGETS ? planRebalance(positions, cash, targets, prices) : null;
  if (!plan) {
    console.error('auto-trade-check.js(longterm): 조정을 미뤘어요. 받은 후보', targets.length);
    await kvSetJson(LONGTERM_STATE_KEY, state);
    return [];
  }

  const base = { date: today, market: 'KR', strategy: 'longterm', mode: 'dryrun', regime: cfg._regime || null };
  const actions = [];
  for (const o of plan.sells) {
    const pos = positions[o.symbol];
    const sell = planSell(costs, 'KR', o.qty, prices[o.symbol]);
    const basis = positionCostBasis(costs, 'KR', pos) * (o.qty / pos.qty); // 일부만 팔면 원가도 그 비율만큼만 빼요
    cash += sell.proceeds;
    actions.push(Object.assign({}, base, {
      ts: Date.now(), symbol: o.symbol, name: pos.name || o.symbol, side: 'REBALANCE', qty: o.qty, price: prices[o.symbol],
      pnlPct: Math.round(((sell.proceeds - basis) / basis) * 10000) / 100,
      grossPnlPct: Math.round(((prices[o.symbol] - pos.avgPrice) / pos.avgPrice) * 10000) / 100,
      amount: Math.round(sell.proceeds), pnlAmount: Math.round(sell.proceeds - basis), fee: Math.round(sell.fee),
      reason: '월간 비중 조정', entryDate: pos.entryDate || null, entryRegime: pos.entryRegime || null
    }));
    if (o.qty >= pos.qty) delete positions[o.symbol];
    else positions[o.symbol] = Object.assign({}, pos, { qty: pos.qty - o.qty, costBasis: Math.round(positionCostBasis(costs, 'KR', pos) - basis) });
  }
  for (const o of plan.buys) {
    const buy = planBuy(costs, 'KR', Math.min(o.budget, cash), o.price);
    if (buy.qty < 1) continue;
    cash -= buy.total;
    const held = positions[o.symbol];
    positions[o.symbol] = held
      ? Object.assign({}, held, {
        qty: held.qty + buy.qty,
        avgPrice: Math.round((held.qty * held.avgPrice + buy.qty * o.price) / (held.qty + buy.qty)),
        costBasis: Math.round(positionCostBasis(costs, 'KR', held) + buy.total)
      })
      : { qty: buy.qty, avgPrice: o.price, costBasis: Math.round(buy.total), entryDate: today, name: o.name, excd: null,
        reason: '시가총액 상위', entryChangePct: null, entryRegime: cfg._regime || null };
    actions.push(Object.assign({}, base, {
      ts: Date.now(), symbol: o.symbol, name: o.name, side: 'BUY', qty: buy.qty, price: o.price,
      amount: Math.round(buy.total), fee: Math.round(buy.fee), reason: '시가총액 상위', entryChangePct: null
    }));
  }

  const index = await fetchKospi200(token);
  state.lastMonth = today.slice(0, 7);
  state.startDate = state.startDate || today;
  state.rebalances = (state.rebalances || 0) + 1;
  if (index) { state.startIndex = state.startIndex || index; state.lastIndex = index; state.indexDate = today; }
  cash += usedByOthers;
  // 계좌와 조정 기록을 함께 저장해요. 실패하면 이번 매매를 기록하지 않고, 다음 실행에서 다시 판단해요.
  const saved = await kvMSetJson({ [keys.positionsKey]: positions, [keys.cashKey]: cash, [LONGTERM_STATE_KEY]: state, [pendingKeyOf(keys)]: actions });
  if (!saved) {
    console.error('auto-trade-check.js(longterm): 계좌 저장 실패');
    return [];
  }
  return actions;
}

// 미국 강한 종목 따라가기: 미국 장이 열린 날 한 번 점검(쪼개기·배당·비교 값)하고, 달이 바뀌면 종목을 바꿔요(규칙은 _usstrong.js).
// 살 종목은 auto-trade-status.js의 us-run이 미리 정해 둬요. 바꾸는 날인데 목록이 없으면 사지 않고 10분 뒤 다시 봐요.
async function runUsStrong(token, today, on, fetchQuote, costs) {
  const keys = keysFor(US_STRONG_ID, 'US'), now = Date.now(), ny = nyNow(now), B = US_STRONG_BENCH;
  const got = await kvMGetJson([keys.positionsKey, keys.cashKey, US_STRONG_STATE_KEY, US_STRONG_PLAN_KEY]);
  if (!got) return []; // 읽기 실패: 빈 계좌로 보고 사지 않게 다음 실행에서 다시 해요
  const old = got[US_STRONG_STATE_KEY] || {}, state = Object.assign({}, old, { lastTryAt: now });
  if (!usIndexDue(got[US_STRONG_STATE_KEY], on, now)) return [];
  const later = async (why, unsure) => { // 이번엔 못 했어요: 계좌는 그대로 두고 10분 뒤 다시
    console.error('auto-trade-check.js(us-strong): ' + why);
    await kvSetJson(US_STRONG_STATE_KEY, Object.assign({}, old, { lastTryAt: now }, unsure ? { unsure } : {}));
    return [];
  };
  const change = on && strongRebalanceDue(old, ny.date), plan = got[US_STRONG_PLAN_KEY];
  if (change && !(plan && plan.date === ny.date)) return later('오늘 살 종목이 아직 정해지지 않았어요');

  let positions = Object.assign({}, got[keys.positionsKey] || {}), cash = typeof got[keys.cashKey] === 'number' ? got[keys.cashKey] : keys.startingCash;
  const picks = change ? plan.picks : [], excd = { [B.symbol]: B.excd };
  Object.keys(positions).forEach((s) => { excd[s] = positions[s].excd; });
  picks.forEach((p) => { excd[p.symbol] = p.excd; });
  const names = Object.keys(excd), ymd = (n) => new Date(Date.parse(ny.date) - n * 86400000).toISOString().slice(0, 10).replace(/-/g, '');
  const prices = {}, rowsOf = {};
  await Promise.all([0, 1, 2, 3].map(async (k) => { // 한투 초당 호출 제한 때문에 4종목씩
    for (let i = k; i < names.length; i += 4) {
      const s = names[i], [q, rows] = await Promise.all([fetchQuote(s, excd[s]).catch(() => null), fetchOverseasHistoryRange(token, excd[s], s, ymd(12), ymd(1)).catch(() => [])]);
      prices[s] = q && q.price > 0 ? q.price : null; rowsOf[s] = rows.filter((r) => r.close > 0);
    }
  }));
  // 시세가 없거나 어제와 45% 넘게 다르면(쪼개기가 일봉에 아직 반영되지 않았거나 잘못된 값) 사고팔지 않고 미뤄요.
  // 닷새째 그대로면 인수·상장폐지나 진짜 폭락으로 보고, 지금 값(없으면 마지막 종가)으로 진행해요. 한 종목 때문에 전체가 멈추지 않게요.
  const unsure = {};
  let wait = null;
  names.forEach((s) => {
    const last = rowsOf[s].length ? rowsOf[s][rowsOf[s].length - 1].close : null, saved = Object.values((old.closes || {})[s] || {}).pop();
    if (prices[s] && last && Math.abs(prices[s] / last - 1) < 0.45) return;
    unsure[s] = (old.unsure || {})[s] || ny.date;
    const since = (Date.parse(ny.date) - Date.parse(unsure[s])) / 86400000, fallback = prices[s] || last || saved || (positions[s] && positions[s].avgPrice);
    if (since >= 5 && fallback) prices[s] = fallback; else wait = s;
  });
  if (wait) return later(wait + ' 시세가 이상해요', unsure);
  state.unsure = unsure;

  // 지난번 점검 뒤의 주식 쪼개기와 배당(세금 뺌). 팔고 사기 전 주식 수로 세요.
  const closes = {}, net = 1 - US_DIVIDEND_TAX_PCT / 100;
  for (const s of names) {
    const saved = (old.closes || {})[s], rows = rowsOf[s], k = splitOf(saved, rows), per = dividendOf(saved, rows) * net;
    closes[s] = rows.length ? recentCloses(rows) : saved || null;
    if (k !== 1 && positions[s]) positions[s] = applySplit(positions[s], k);
    if (k !== 1 && s === B.symbol && state.startPrice) state.startPrice /= k;
    if (per && positions[s]) { const paid = per * positions[s].qty; cash += paid; state.dividend = (state.dividend || 0) + paid; }
    if (per && s === B.symbol && state.startPrice) state.holdDiv = (state.holdDiv || 0) + per * benchUnits(state.startValue, state.startPrice, costs);
  }
  let r = { positions, cash: Math.round(cash * 100) / 100, actions: [] };
  const base = { ts: now, date: today, market: 'US', strategy: US_STRONG_ID, mode: 'dryrun', regime: null }, start = cash;
  if (change || !on) {
    const todo = on ? planUsStrong(positions, cash, picks, prices) : planStrongExit(positions, prices);
    if (!todo) return later('가격을 모르는 종목이 있어요');
    r = applyUsStrong(positions, cash, todo, picks, prices, costs, base);
  }
  state.date = ny.date;
  state.held = Object.keys(r.positions).length > 0;
  state.closes = Object.fromEntries(Object.keys(r.positions).concat(B.symbol).map((s) => [s, closes[s]]));
  if (on) {
    if (change) { state.rebalanced = ny.date; state.picks = picks.map((p) => ({ symbol: p.symbol, name: p.name, ret: Math.round(p.ret * 100), weight: Math.round(p.weight * 100) })); }
    if (!state.startPrice) Object.assign(state, { startDate: ny.date, startValue: start, startPrice: prices[B.symbol], dividend: 0, holdDiv: 0 });
    // 지금 모두 팔면 남는 돈과, 같은 돈으로 나스닥100을 들고 있었을 때를 같은 순간의 가격으로 비교해요(둘 다 비용 뺌)
    state.value = Math.round((r.cash + Object.keys(r.positions).reduce((s, sym) => s + planSell(costs, 'US', r.positions[sym].qty, prices[sym]).proceeds, 0)) * 100) / 100;
    state.hold = Math.round((benchValue(state.startValue, state.startPrice, prices[B.symbol], costs) + (state.holdDiv || 0)) * 100) / 100;
  } else Object.assign(state, { startPrice: null, rebalanced: null, picks: [] }); // 다시 켜면 그날 새로 골라 처음부터 비교해요
  const saved = await kvMSetJson({ [keys.positionsKey]: r.positions, [keys.cashKey]: r.cash, [US_STRONG_STATE_KEY]: state, ...(r.actions.length ? { [pendingKeyOf(keys)]: r.actions } : {}) });
  if (!saved) { console.error('auto-trade-check.js(us-strong): 계좌 저장 실패'); return []; }
  return r.actions;
}

// 미국 지수(출렁임 맞춤): 미국 장이 열린 날 한 번, 최근 20일 출렁임에 맞춰 비중을 고쳐요(규칙은 _usindex.js).
// 하루 한 번만 계좌를 읽어서 평소 실행에는 저장소 호출이 늘지 않아요. 국내 지갑과는 돈을 섞지 않아요.
async function runUsIndex(token, today, on, fetchQuote, costs) {
  const keys = keysFor(US_INDEX_ID, 'US'), now = Date.now(), ny = nyNow(now);
  const got = await kvMGetJson([keys.positionsKey, keys.cashKey, US_INDEX_STATE_KEY]);
  if (!got) return []; // 읽기 실패: 빈 계좌로 보고 사지 않게 다음 실행에서 다시 해요
  const state = Object.assign({}, got[US_INDEX_STATE_KEY] || {}, { lastTryAt: now });
  if (!usIndexDue(got[US_INDEX_STATE_KEY], on, now)) return []; // 앞 실행이 방금 끝냈어요
  const positions = got[keys.positionsKey] || {}, book = typeof got[keys.cashKey] === 'number' ? got[keys.cashKey] : keys.startingCash;

  // 출렁임은 어제까지의 종가로만 계산해요(오늘 봉은 아직 덜 끝났어요).
  const ymd = (daysAgo) => new Date(Date.parse(ny.date) - daysAgo * 86400000).toISOString().slice(0, 10).replace(/-/g, '');
  const data = {};
  await Promise.all(US_INDEX_ASSETS.map(async (a) => {
    try {
      const [q, rows] = await Promise.all([fetchQuote(a.symbol, a.excd), fetchOverseasHistoryRange(token, a.excd, a.symbol, ymd(50), ymd(1))]);
      const fresh = rows.length && rows[rows.length - 1].date >= ymd(6); // 오래된 일봉이면 지금 출렁임이 아니에요
      data[a.symbol] = { price: q && q.price, vol: fresh ? volOf(rows.map((r) => r.close)) : null, rows };
    } catch (e) { data[a.symbol] = {}; }
  }));
  // 지난번 판단 뒤에 나온 배당(세금 뺀 금액)을 우리 계좌와 "그냥 보유" 양쪽에 넣어요. 팔고 사기 전 주식 수로 세요.
  let cash = book;
  const closes = {}, net = 1 - US_DIVIDEND_TAX_PCT / 100;
  for (const a of US_INDEX_ASSETS) {
    const rows = data[a.symbol].rows || [], per = dividendOf((state.closes || {})[a.symbol], rows) * net;
    closes[a.symbol] = rows.length ? recentCloses(rows) : (state.closes || {})[a.symbol] || null;
    if (!per) continue;
    const got1 = per * (positions[a.symbol] ? positions[a.symbol].qty : 0);
    cash += got1; state.dividend = (state.dividend || 0) + got1;
    if (state.startPrices) state.holdDiv = (state.holdDiv || 0) + per * holdUnits(state.startValue, state.startPrices, a.symbol, costs);
  }
  const priced = Object.keys(positions).every((s) => data[s] && data[s].price > 0);
  const plan = on ? planUsIndex(positions, cash, data) : priced ? planUsExit(positions) : null;
  if (!plan) {
    console.error('auto-trade-check.js(us-index): 시세나 일봉을 받지 못해 10분 뒤 다시 해요');
    await kvSetJson(US_INDEX_STATE_KEY, Object.assign({}, got[US_INDEX_STATE_KEY] || {}, { lastTryAt: now })); // 배당은 계좌에 넣지 못했으니 센 것도 남기지 않아요
    return [];
  }
  const r = applyUsIndex(positions, cash, plan, data, costs, { ts: now, date: today, market: 'US', strategy: US_INDEX_ID, mode: 'dryrun', regime: null });
  state.date = ny.date;
  state.closes = closes;
  state.held = Object.keys(r.positions).length > 0;
  if (on) {
    const prices = Object.fromEntries(US_INDEX_ASSETS.map((a) => [a.symbol, data[a.symbol].price]));
    if (!state.startPrices) Object.assign(state, { startDate: ny.date, startValue: plan.value, startPrices: prices, dividend: 0, holdDiv: 0 });
    // 지금 모두 팔면 남는 돈(비용 뺌)과, 같은 돈으로 그냥 들고 있었을 때를 같은 가격으로 비교해요
    state.value = Math.round((r.cash + Object.keys(r.positions).reduce((s, sym) => s + planSell(costs, 'US', r.positions[sym].qty, prices[sym]).proceeds, 0)) * 100) / 100;
    state.hold = Math.round((holdValue(state.startValue, state.startPrices, prices, costs) + (state.holdDiv || 0)) * 100) / 100;
    state.weights = Object.fromEntries(US_INDEX_ASSETS.map((a) => [a.symbol, Math.round(plan.weights[a.symbol] * a.share)])); // 전체 돈에서 차지하는 목표(%)
    state.vols = Object.fromEntries(US_INDEX_ASSETS.map((a) => [a.symbol, Math.round(data[a.symbol].vol * 10) / 10]));
  } else state.startPrices = null; // 다시 켜면 그날부터 새로 비교해요
  // 계좌·판단·매매 기록을 함께 저장해요. 실패하면 이번 매매는 없던 일이 되고 다음 실행이 다시 해요.
  const saved = await kvMSetJson({ [keys.positionsKey]: r.positions, [keys.cashKey]: r.cash, [US_INDEX_STATE_KEY]: state, ...(r.actions.length ? { [pendingKeyOf(keys)]: r.actions } : {}) });
  if (!saved) { console.error('auto-trade-check.js(us-index): 계좌 저장 실패'); return []; }
  return r.actions;
}

// 앞 실행이 도는 동안 겹치지 않게 잠가요. 잠금은 함수가 돌 수 있는 시간(60초)보다 길고, 끝나면 바로 풀어서 1분 뒤 실행을 막지 않아요.
// 답을 보낸 뒤에는 서버가 멈출 수 있어서, 잠금을 푼 다음에 답을 보내요.
const ENGINE_LOCK = 'lock:auto-trade', LOCK_SEC = 65;
export const SECOND_LOOK = { atMs: 20_000, lateMs: 21_000 }; // 시작하고 몇 초 뒤에 한 번 더 보는지(시험에선 0으로 꺼요)
export default async function handler(req, res) {
  const lock = {}, out = await capture((r) => runEngine(req, r, lock));
  if (lock.at && Date.now() - lock.at < (LOCK_SEC - 5) * 1000) await kvCommand(['DEL', ENGINE_LOCK]); // 오래 걸렸으면 이미 풀려 남의 잠금일 수 있어서 두어요
  reply(res, out);
}
async function runEngine(req, res, lock) {
  const t0 = Date.now(); // 실행 시간 제한(60초) 안에서 뉴스 모으기를 할지 판단해요
  if (!kvReady()) {
    res.status(500).json({ error: 'KV(Upstash Redis)가 설정되지 않았습니다.' });
    return;
  }
  const secret = process.env.AUTO_TRADE_SECRET;
  if (!secret) {
    res.status(500).json({ error: 'AUTO_TRADE_SECRET 환경변수가 설정되지 않았습니다.' });
    return;
  }
  if ((req.query.key || '') !== secret) {
    res.status(401).json({ error: '인증 키가 올바르지 않습니다.' });
    return;
  }
  if (!process.env.KIS_APP_KEY || !process.env.KIS_APP_SECRET) {
    res.status(500).json({ error: 'KIS_APP_KEY / KIS_APP_SECRET이 설정되지 않았습니다.' });
    return;
  }

  // 국내·미국 둘 다 장이 닫혀 있으면 저장소도 안 읽고 바로 끝냅니다(스케줄러가 1분마다 불러도 낭비 없음).
  let krOpen = marketClock('KR').open;
  const usOpen = marketClock('US').open;
  if (!krOpen && !usOpen) {
    res.status(200).json({ skipped: true, reason: 'market-closed' });
    return;
  }

  // 저장소 무료 한도가 "명령 횟수" 기준이라, 이번 실행에 필요한 값을 명령 1번으로 함께 읽어요.
  // 읽기에 실패하면 이번 실행을 통째로 건너뜁니다. 그대로 진행하면 계좌가 빈 것으로 보여서 덮어쓸 수 있어요.
  // 진화형·커스텀·시장적응형은 국내 전용이라, 국내장이 닫혀 있으면 읽지 않아요.
  const snap = await kvMGetJson([
    CONFIG_KEY, LOG_KEY, OVERRIDES_KEY, ADJUST_LASTRUN_KEY, COST_CONFIG_KEY, REGIME_CACHE_KEY, METHODS_KEY, KR_HOLIDAYS_KEY,
    ...(krOpen ? [BROKER_CONFIG_KEY, BROKER_STATE_KEY, CUSTOM_STRATEGIES_KEY, EVOLVE_KEY, NEW_HIGH_KEY, REGIME_LASTUSED_KEY, EVOLVED_FACTORS_KEY, INTRADAY_STATE_KEY, LONGTERM_STATE_KEY, BEAR_TREND_KEY, CLOSE_PENDING_KEY, WALLET_KEY, SIGNALS_KEY, WATCH_KEY, WATCH_SYMBOLS_KEY, DROPS_KEY, INDEX_TAPE_KEY] : []),
    ...(usOpen ? [US_INDEX_STATE_KEY, US_STRONG_STATE_KEY] : [])
  ]);
  if (!snap) {
    res.status(503).json({ error: '저장소를 읽지 못해 이번 실행을 건너뛰었어요.' });
    return;
  }
  // 국내 휴장일(설날·추석·대체공휴일 등)엔 시세가 어제 그대로라 국내 매매를 하지 않아요.
  const holidays = snap[KR_HOLIDAYS_KEY];
  const krHoliday = !!(krOpen && holidays && Array.isArray(holidays.dates) && holidays.dates.includes(todayKST()));
  if (krHoliday) {
    krOpen = false;
    if (!usOpen) {
      res.status(200).json({ skipped: true, reason: 'kr-holiday' });
      return;
    }
  }
  // 새해 첫 거래일·수능날은 10시에 열려요. 그 전엔 휴장일처럼 국내 매매를 쉬어요(시세가 어제 그대로라).
  const krOpenMin = krOpenMinOf(todayKST(), holidays && holidays.dates);
  const krNotYet = krOpen && marketClock('KR').minutes < krOpenMin;
  if (krNotYet) {
    krOpen = false;
    if (!usOpen) {
      res.status(200).json({ skipped: true, reason: 'kr-late-open' });
      return;
    }
  }
  const cfg = snap[CONFIG_KEY];
  if (!cfg || !cfg.enabled) {
    res.status(200).json({ skipped: true, reason: 'disabled' });
    return;
  }
  // 앞 실행이 아직 도는 중이면 쉬어요. 이제 돈을 함께 쓰니, 겹쳐 돌면 같은 돈을 두 번 쓸 수 있어요.
  // 미국 전략 둘은 하루 한 번 판단하는 그 실행만 잠가요(평소 밤 실행에서 저장소 명령이 늘지 않게).
  const usIndexNow = usOpen && usIndexDue(snap[US_INDEX_STATE_KEY], strategyEnabled(cfg, US_INDEX_ID), Date.now());
  const usStrongNow = usOpen && usIndexDue(snap[US_STRONG_STATE_KEY], strategyEnabled(cfg, US_STRONG_ID), Date.now());
  if ((krOpen || usIndexNow || usStrongNow) && (await kvCommand(['SET', ENGINE_LOCK, '1', 'NX', 'EX', String(LOCK_SEC)])) !== 'OK') {
    res.status(200).json({ skipped: true, reason: 'busy' });
    return;
  }
  if (krOpen || usIndexNow || usStrongNow) lock.at = Date.now();
  cfg._lateMin = krOpenMin - KR_OPEN_MIN; // 오늘 장이 평소보다 몇 분 늦게 여는지
  cfg._krHoliday = krHoliday || krNotYet; // 이번 실행 동안만 쓰는 값(저장되지 않음)

  try {
    const token = await getKisToken();
    const today = todayKST();

    // 자동매매 종목은 고정 50종목(_universe.js)이에요. 관심종목·해외 종목은 더 이상 새로 사지 않고,
    // 이미 들고 있던 해외 종목은 아래 각 전략의 보유 종목 점검(손절·익절)으로 자연스럽게 정리돼요.
    const krCandidates = krOpen ? universeCandidates() : [];
    const usCandidates = [];

    const krQuoteCache = new Map();
    const usQuoteCache = new Map();
    const fetchKrQuote = makeQuoteFetcher(token, 'KR', krQuoteCache);
    const fetchUsQuote = makeQuoteFetcher(token, 'US', usQuoteCache);

    const isOn = (id) => strategyEnabled(cfg, id); // 새 전략 구성(_strategies.js LINEUP) 기준 켜짐/꺼짐
    const activeDefs = STRATEGY_DEFS.filter((def) => isOn(def.id));
    cfg._methods = snap[METHODS_KEY] || {}; // 전략별 사는/파는 방법(이번 실행 동안만 쓰는 값)
    cfg._minutes = marketClock('KR').minutes;
    // 코스피200(시장 필터·인버스·위험 줄이기에 써요). 실행마다 한 번만 받아요.
    cfg._index = krOpen ? await fetchIndexQuote(token) : null;
    // 받은 코스피200 값을 5분 묶음마다 한 번 남겨요(_minute-data.js INDEX_TAPE_KEY) — 밤의 실제·백테스트 비교가 같은 값을 쓰게.
    // 묶음이 바뀔 때만 저장해서 하루 약 78번이에요. 실패해도 매매와 상관없어요.
    if (krOpen && cfg._index) {
      const tape = tapeAdd(snap[INDEX_TAPE_KEY], today, cfg._minutes, cfg._index);
      if (tape) { try { await kvSetJson(INDEX_TAPE_KEY, tape); } catch (e) { /* 다음 묶음에 다시 */ } }
    }
    // 종목 시그널(뉴스·공시 점수 + 외국인·기관 매매). 설정 newsMode: record(기록만, 기본) | on(악재 거르기·근거 우선) | off
    cfg._newsMode = newsModeOf(cfg);
    cfg._signals = krOpen && cfg._newsMode !== 'off' ? snap[SIGNALS_KEY] || null : null;
    cfg._drops = krOpen && cfg._newsMode !== 'off' ? snap[DROPS_KEY] || null : null; // 산 기록에 이유를 붙이는 용도로만
    // 시장 흐름(인버스·쉬는 날 판단, 하루 한 번 계산, 실패하면 어제 판단). 이번 실행 동안만 쓰는 값이에요.
    cfg._bearTrend = krOpen ? await bearTrendToday(token, today, snap[BEAR_TREND_KEY]) : null;
    // 52주 신고가: 오늘 날짜로 정한 목록만 써요(밤에 못 정했으면 사지도 팔지도 않고 기다려요).
    cfg._newHigh = krOpen && snap[NEW_HIGH_KEY] && snap[NEW_HIGH_KEY].date === today ? snap[NEW_HIGH_KEY] : null;
    // 전략 구성이 바뀐 뒤 첫 실행이면 예전 자동조정 값·실험을 정리해요(한 번만).
    const closePending = krOpen ? snap[CLOSE_PENDING_KEY] || null : null;
    if (krOpen && (!closePending || closePending.lineup !== LINEUP_VERSION)) {
      try { await migrateLineupOnce(snap, today); } catch (e) { console.error('auto-trade-check.js(lineup migrate) error:', e); }
    }

    // 오늘의 시장 상황(상승장·하락장·횡보장 × 평온·고변동)을 매매 기록마다 남겨서, 채점표의 "시장 적응력"을 계산해요.
    // 하루 한 번만 계산해 저장하니(classifyTodayRegime 캐시) 자주 불려도 부담이 없어요. 실패해도 매매는 계속돼요.
    // cfg._regime은 이번 실행 동안만 쓰는 값이에요(설정에 저장되지 않음).
    try {
      // 09:30 전처럼 후보가 너무 적으면 한두 종목만 보고 하루치를 판단하게 되니, 저장된 값을 그대로 써요.
      cfg._regime = krCandidates.length >= 3 ? await classifyTodayRegime(token, krCandidates, today, snap[REGIME_CACHE_KEY]) : (snap[REGIME_CACHE_KEY] || {}).label || null;
    } catch (e) {
      cfg._regime = null;
    }

    const results = {};
    const allActions = [];
    cfg._held = []; cfg._rests = { known: [], want: [] };

    // 전체 매매 로그는 이번 실행에서 딱 한 번만 읽어옵니다. 각 전략이 "오늘 몇 번 매매했는지" 셀 때
    // 이 메모리 안의 log만 참조하고, 새로 생긴 매매는 맨 끝에서 한 번만 합쳐서 저장합니다
    // (전략마다 매번 KV에서 로그를 다시 읽고/쓰던 것을 없애, 동시 실행 시 덮어쓰기 충돌 위험도 줄입니다).
    const log = snap[LOG_KEY] || [];

    const apiKey = process.env.ANTHROPIC_API_KEY;
    const overrides = await maybeRunLearningCycle(cfg, today, log, snap);
    const costs = normalizeCosts(snap[COST_CONFIG_KEY] || null); // 매매 비용 설정(기본: 토스증권) — 자동매매 탭에서 바꿀 수 있음

    // 가중치 전략(진화형·커스텀·시장적응형)은 국내 전용이에요. 국내장이 닫혀 있으면 아래 목록이 비어서 건너뛰어요.
    const customList = krOpen ? (snap[CUSTOM_STRATEGIES_KEY] || []).filter((c) => c.enabled !== false) : [];
    // 조립한 전략은 아래 일반 전략과 같은 길(processStrategyMarket)로, 나머지 커스텀은 가중치 점수 길로 돌아요.
    const ruleDefs = customList.filter((c) => c.type === 'rule').map(ruleDefOf).filter(Boolean);
    ruleDefs.forEach((d) => { cfg._methods[d.id] = d.method; });
    const evolveState = krOpen && isOn('evolved') ? snap[EVOLVE_KEY] : null;
    const evolvedOn = krOpen && isOn('evolved');
    // 오늘 날짜로 정한 목록만 써요(밤에 못 정했으면 새로 사지 않고, 들고 있는 종목은 규칙대로 팔아요).
    const evolvedPicks = evolveState && evolveState.date === today && Array.isArray(evolveState.picks) ? evolveState.picks : [];
    const regimeLabel = krOpen && isOn('regime-adaptive')
      ? (cfg._regime || await classifyTodayRegime(token, krCandidates, today, snap[REGIME_CACHE_KEY]))
      : null;

    // 이번 실행에서 쓸 계좌를 명령 1번으로 함께 읽어요. 열린 시장의 계좌만 읽습니다.
    // 지갑이 아직 없으면(함께 쓰기로 바꾼 뒤 첫 실행) 옛 계좌를 보관하고 새로 시작해요. 실패하면 이번 실행은 쉬어요.
    const allIds = STRATEGY_IDS.concat((krOpen ? snap[CUSTOM_STRATEGIES_KEY] || [] : []).map((c) => c.id));
    if (krOpen && !snap[WALLET_KEY]) {
      const got = await kvMGetJson(walletSetupKeys(allIds));
      const writes = got && walletSetupWrites(got, allIds, today, Date.now());
      if (!got || (writes && !(await kvMSetJson(writes)))) {
        res.status(503).json({ error: '지갑을 준비하지 못해 이번 실행을 건너뛰었어요.' });
        return;
      }
      snap[WALLET_KEY] = (writes && writes[WALLET_KEY]) || got[WALLET_KEY];
    }
    const accountKeys = [];
    const addAccount = (id, market) => { const k = keysFor(id, market); accountKeys.push(k.positionsKey, k.cashKey); };
    activeDefs.forEach((def) => {
      if (krOpen) addAccount(def.id, 'KR');
      if (usOpen && !def.krOnly) addAccount(def.id, 'US');
    });
    if (evolvedOn) addAccount('evolved', 'KR');
    customList.forEach((c) => addAccount(c.id, 'KR'));
    if (regimeLabel) { addAccount('regime-adaptive', 'KR'); accountKeys.push(REGIME_KEY_PREFIX + regimeLabel); }
    // 끈 전략이 남긴 것도 되살리게 모든 전략의 "옮기지 못한 매매"를 같이 읽어요(명령 횟수는 그대로 1번).
    const pendingKeys = STRATEGY_IDS.concat(customList.map((c) => c.id)).flatMap((id) => [pendingKeyOf(keysFor(id, 'KR')), pendingKeyOf(keysFor(id, 'US'))]);
    // 꺼진 전략이 번 돈·잃은 돈도 지갑에 들어 있어서, 장부(현금)는 모든 전략 것을 읽어요.
    const bookKeys = krOpen ? allIds.map((id) => keysFor(id, 'KR').cashKey).filter((k) => !accountKeys.includes(k)) : [];
    const accounts = await kvMGetJson(accountKeys.concat(bookKeys, pendingKeys));
    if (!accounts) {
      res.status(503).json({ error: '저장소를 읽지 못해 이번 실행을 건너뛰었어요.' });
      return;
    }

    if (krOpen) {
      cfg._wallet = new Map(allIds.map((id) => [id, accounts[keysFor(id, 'KR').cashKey]]));
      cfg._wallet.set('_extra', WALLET_CASH + ((snap[WALLET_KEY] || {}).extra || 0)); // 지운 전략이 남긴 손익
    }
    const leftKeys = pendingKeys.filter((k) => Array.isArray(accounts[k]) && accounts[k].length);
    const recovered = recoverPending(leftKeys.map((k) => accounts[k]), log);
    recovered.forEach((e) => log.unshift(e));
    if (recovered.length) console.error('auto-trade-check.js: 지난 실행이 끊겨 남은 매매 기록을 되살렸어요', recovered.length);

    // 새 단타 전략은 장 초반 범위와 "평균 체결가에 닿은 시각"을 봐요. 바뀐 게 있을 때만 저장해서 평소엔 쓰기가 늘지 않아요.
    // 시세는 8개씩 나눠 먼저 받아 둬요. 뒤에 도는 전략들은 받아 둔 값을 다시 써서 한꺼번에 몰리지 않아요.
    const krMinutes = marketClock('KR').minutes;
    // 50종목 시세를 10개씩 나눠 먼저 받아 둬요. 뒤에 동시에 도는 전략들은 받아 둔 값을 다시 써서 초당 호출 제한에 걸리지 않아요.
    const krQuotesNow = [];
    if (krOpen) {
      for (let i = 0; i < krCandidates.length; i += 10) {
        const batch = await Promise.all(krCandidates.slice(i, i + 10).map((c) => fetchKrQuote(c.symbol)));
        batch.forEach((q) => { if (q && q.price !== null) krQuotesNow.push(q); });
      }
    }
    if (krOpen && activeDefs.some((d) => d.usesIntradayState) &&
      krMinutes >= hhmmToMin(INTRADAY_RULES.buyStart) - 1 && krMinutes < hhmmToMin(INTRADAY_RULES.buyEnd)) {
      const quotes = krQuotesNow;
      const { state, dirty } = updateIntradayState(snap[INTRADAY_STATE_KEY], quotes, krMinutes, today, Date.now());
      cfg._intraday = state; // 이번 실행 동안만 쓰는 값(cfg._regime과 같은 방식, 설정에 저장되지 않음)
      if (dirty) await kvSetJson(INTRADAY_STATE_KEY, state);
    }

    // 일봉으로 계산하는 값(진화형 점수 팩터, 급락 다음날 매수의 "어제 등락률")은 하루 안에서 바뀌지 않아서
    // 하루 한 번만 계산해 저장해 두고 다시 써요. 오늘 계산해 둔 종목은 건너뛰고, 빠진 종목만 새로 받아요.
    const needDaily = customList.length || regimeLabel || activeDefs.some((d) => d.usesDaily);
    let factorMap = new Map();
    if (krOpen && needDaily) {
      const cachedEntry = snap[EVOLVED_FACTORS_KEY] || null;
      const fresh = cachedEntry && cachedEntry.date === today && cachedEntry.v === 3;
      const cachedFactors = fresh && cachedEntry.factors ? cachedEntry.factors : {};
      const cachedDaily = fresh && cachedEntry.daily ? cachedEntry.daily : {};
      const missing = krCandidates.filter((c) => !cachedFactors[c.symbol]);
      let factorsObj = cachedFactors, dailyObj = cachedDaily;
      if (missing.length) {
        const freshMap = await buildFactorMap(token, missing, today);
        factorsObj = Object.assign({}, cachedFactors);
        dailyObj = Object.assign({}, cachedDaily);
        for (const [sym, v] of freshMap) { factorsObj[sym] = v.factors; if (v.daily) dailyObj[sym] = v.daily; }
        // 일봉이 부족한 종목은 계속 비어 있으니, 새로 계산된 값이 있을 때만 저장해요.
        if (freshMap.size) await kvSetJson(EVOLVED_FACTORS_KEY, { v: 3, date: today, factors: factorsObj, daily: dailyObj });
      }
      factorMap = new Map(Object.entries(factorsObj));
      cfg._daily = dailyObj;
    }

    // 1천만원을 함께 쓰니 한 전략씩 차례로 돌아요(동시에 돌면 같은 돈을 두 번 쓸 수 있어요).
    // 시세는 위에서 미리 받아 둬서 차례로 해도 빨라요. 순서는 백테스트와 같은 walletOrder예요.
    const defOf = new Map(activeDefs.concat(ruleDefs).map((d) => [d.id, d]));
    for (const id of walletOrder([...defOf.keys()])) {
      const def = defOf.get(id);
      // 전략별로 AI가 자동 조정한 값(오버라이드)이 있으면 하드코딩된 기본값/사용자 설정 위에 덮어씁니다.
      // (규칙이 따로 정해진 전략은 오버라이드를 적용하지 않음)
      const risk = def.ownRules ? def.getRisk(cfg) : Object.assign({}, def.getRisk(cfg), overrides[def.id] || {});
      const [krResult, usResult] = await Promise.all([
        processStrategyMarket(def, 'KR', fetchKrQuote, cfg, krCandidates, today, risk, apiKey, log, costs, accounts),
        def.krOnly
          ? { actions: [], cash: STARTING_CASH_US, positions: {} } // 국내 전용 전략(단타)은 해외 계좌를 쓰지 않음
          : processStrategyMarket(def, 'US', fetchUsQuote, cfg, usCandidates, today, risk, apiKey, log, costs, accounts)
      ]);
      results[def.id] = { kr: { cash: krResult.cash, positions: krResult.positions }, us: { cash: usResult.cash, positions: usResult.positions } };
      allActions.push(...krResult.actions, ...usResult.actions);
    }

    // ---- 진화형(자동탐색) + 커스텀 전략 — 둘 다 "가중치 점수 ≥ 매수기준"이면 사는 같은 방식이라
    // (국내 종목만 지원), 종목별 팩터 계산을 한 번만 해서 같이 씁니다.
    // 위에서 이미 데운(캐시에 들어있는) 시세를 그대로 재사용하도록, 다른 전략들 처리가 끝난 뒤에 실행합니다.
    // 시장적응형: 오늘의 시장 상황(구간)을 분류하고, backtest.js가 그 구간 전용으로 찾아둔 전략을 가져옵니다.
    let regimeStrategy = null;
    if (regimeLabel) {
      const regimeState = accounts[REGIME_KEY_PREFIX + regimeLabel];
      regimeStrategy = regimeState && regimeState.globalBest && regimeState.globalBest.strategy;

      // 어제와 구간이 달라졌으면("상승장" → "하락장" 등) 전략 변경 이력에 남겨서, 왜 전략이 바뀌었는지 보이게 합니다.
      const lastUsed = snap[REGIME_LASTUSED_KEY] || null;
      if (regimeStrategy && lastUsed !== regimeLabel) {
        try {
          const changes = await kvGetJson(CHANGES_KEY, []);
          changes.unshift({
            id: Date.now() + '-regime-switch',
            ts: Date.now(), date: today, strategyId: 'regime-adaptive', strategyName: '시장적응형(' + regimeLabelKo(regimeLabel) + ')',
            source: 'backtest',
            diagnosis: lastUsed
              ? `시장 상황이 "${regimeLabelKo(lastUsed)}"에서 "${regimeLabelKo(regimeLabel)}"으로 바뀌어, 그 구간 전용으로 찾아둔 전략으로 전환했습니다.`
              : `시장 상황을 "${regimeLabelKo(regimeLabel)}"으로 분류해, 이 구간 전용 전략을 처음 적용했습니다.`,
            statsAtChange: null,
            beforeDescription: null, afterDescription: null
          });
          if (changes.length > MAX_CHANGES) changes.length = MAX_CHANGES;
          await kvSetJson(CHANGES_KEY, changes);
        } catch (e) {
          console.error('auto-trade-check.js(regime switch log) error:', e);
        }
        await kvSetJson(REGIME_LASTUSED_KEY, regimeLabel);
      }
    }

    if (evolvedOn) {
      const bySymbol = new Map(krCandidates.map((c) => [c.symbol, c]));
      const list = evolvedPicks.filter((p) => bySymbol.has(p.symbol)).map((p) => Object.assign({}, bySymbol.get(p.symbol), { reason: cycleReason(p.cell) }));
      const def = { id: 'evolved', name: '진화형(자동탐색)', horizon: 'swing', maxHoldDays: STRATEGY_RULES.evolved.maxHoldDays, maxExposurePct: STRATEGY_RULES.evolved.maxExposurePct, candidates: () => list, shouldBuy: () => true };
      const result = await processStrategyMarket(def, 'KR', fetchKrQuote, cfg, list, today, baseRiskOf('evolved'), apiKey, log, costs, accounts);
      results.evolved = { kr: { cash: result.cash, positions: result.positions }, us: { cash: STARTING_CASH_US, positions: {} } };
      allActions.push(...result.actions);
    }

    if (customList.length || regimeStrategy) {
      // 팩터는 위에서 하루 한 번 계산해 둔 factorMap을 그대로 써요.

      // 가중치 기반 전략(커스텀 여러 개 + 시장적응형)을 돌릴 목록으로 모읍니다 — 서로 다른 KV 키를 쓰니 병렬 처리 가능.
      const weightDefs = [];
      customList.filter((c) => c.type !== 'rule').forEach((c) => weightDefs.push({ id: c.id, name: c.name, strategy: c, horizon: normalizeHorizon(c.horizon) }));
      if (regimeStrategy) weightDefs.push({ id: 'regime-adaptive', name: '시장적응형(' + regimeLabelKo(regimeLabel) + ')', strategy: regimeStrategy, horizon: 'swing' });

      for (const wd of weightDefs) { // 지갑을 함께 쓰니 차례로
        const def = {
          id: wd.id, name: wd.name, horizon: wd.horizon, gate: wd.horizon === 'day' ? 'up' : 'swing',
          ...(wd.horizon === 'day' ? { intraday: true, dayRules: () => DAY_CLOSE_RULES } : {}),
          shouldBuy: (cand) => {
            const factors = factorMap.get(cand.symbol);
            if (!factors) return false;
            return scoreForStrategy(factors, wd.strategy.weights) >= wd.strategy.buyThreshold;
          }
        };
        const risk = evolvedRiskFrom(wd.strategy);
        const result = await processStrategyMarket(def, 'KR', fetchKrQuote, cfg, krCandidates, today, risk, apiKey, log, costs, accounts);
        results[wd.id] = { kr: { cash: result.cash, positions: result.positions }, us: { cash: STARTING_CASH_US, positions: {} } };
        allActions.push(...result.actions);
      }
    }

    // 장기 분산: 조정할 달이면 조정하고, 아니면 하루 한 번 코스피200만 적어요. 실패해도 다른 전략의 매매에는 영향이 없어요.
    if (krOpen && isOn('longterm')) {
      try {
        const ltState = snap[LONGTERM_STATE_KEY];
        if (rebalanceDue(ltState, today, krMinutes, Date.now())) {
          allActions.push(...await runLongTermRebalance(token, today, ltState, fetchKrQuote, costs, cfg));
        } else if (indexUpdateDue(ltState, today, krMinutes)) {
          const index = await fetchKospi200(token);
          if (index) await kvSetJson(LONGTERM_STATE_KEY, Object.assign({}, ltState, { startIndex: ltState.startIndex || index, lastIndex: index, indexDate: today }));
        }
      } catch (e) {
        console.error('auto-trade-check.js(longterm) error:', e);
      }
    }

    // 미국 지수: 실패해도 다른 전략의 매매에는 영향이 없어요.
    if (usIndexNow) {
      try {
        allActions.push(...await runUsIndex(token, today, isOn(US_INDEX_ID), fetchUsQuote, costs));
      } catch (e) {
        console.error('auto-trade-check.js(us-index) error:', e);
      }
    }
    if (usStrongNow) {
      try {
        allActions.push(...await runUsStrong(token, today, isOn(US_STRONG_ID), fetchUsQuote, costs));
      } catch (e) {
        console.error('auto-trade-check.js(us-strong) error:', e);
      }
    }

    // 꺼진 전략이 들고 있던 주식 정리(정리할 게 있을 때만 계좌를 읽어요). 실패해도 다른 매매에는 영향이 없어요.
    if (krOpen) {
      try {
        allActions.push(...await closeDisabledStrategies(cfg, closePending, fetchKrQuote, today, log, costs, apiKey));
      } catch (e) {
        console.error('auto-trade-check.js(close disabled) error:', e);
      }
    }

    // 손절 이유 AI: 매매는 이미 저장돼 있어서, 여기서 끊겨도 다음 실행이 기록을 되살려요(설명만 빠져요).
    if (cfg._askLater && Date.now() - t0 < 12_000) await Promise.all(cfg._askLater.map((ask) => ask().catch(() => null)));

    const brokerCfg = brokerConfig(snap[BROKER_CONFIG_KEY]), broker = krOpen ? brokerState(snap[BROKER_STATE_KEY]) : null;
    // 매매를 기록·장부에 적기. 1분에 두 번 봐서 두 번 불릴 수 있어요. 기록 저장에 실패하면 false(다음 실행에서 다시 해요).
    const settle = async (acts, recovered, leftKeys) => {
    // 이번에 생긴 모든 매매 기록을 한 번에 합쳐서 딱 한 번만 저장합니다.
    // 되살린 기록(recovered)은 이미 log에 있어요. 저장과 "옮기지 못한 매매" 비우기를 한 번에 해서 두 번 적히지 않아요.
    // 저장에 실패하면 장부에도 더하지 않고, 다음 실행이 통째로 다시 해요.
    let newEntries = recovered.concat(acts);
    // 모의투자: 이번 매매를 주문 줄에 세워요. 기록과 같은 명령으로 저장해서 빠지거나 두 번 서지 않아요.
    const brokerAdded = broker ? enqueueTrades(broker, newEntries, brokerCfg, Date.now()) : 0;
    let ok = true;
    if (newEntries.length || leftKeys.length) {
      for (const entry of acts) log.unshift(entry);
      if (log.length > MAX_LOG) log.length = MAX_LOG;
      const done = new Set(leftKeys.concat(acts.map((e) => pendingKeyOf(keysFor(e.strategy, e.market)))));
      const savedLog = await kvMSetJson(Object.assign({ [LOG_KEY]: log }, brokerAdded ? { [BROKER_STATE_KEY]: broker } : {}, Object.fromEntries([...done].map((k) => [k, []]))));
      if (!savedLog) { console.error('auto-trade-check.js: 매매 기록 저장 실패(다음 실행에서 다시 해요)'); newEntries = []; ok = false; } // 주문도 다음 실행에서
    }

    // 학습하는 자동조정: 이번 매도들을 진행 중인 실험의 표본으로 더해요(계산만, AI 호출 없음).
    try {
      await recordLearningSamples(newEntries);
    } catch (e) {
      console.error('auto-trade-check.js(learning samples) error:', e);
    }

    // 손익 캘린더용 날짜별 장부(_ledger.js) — 위 매매 기록은 400건만 남지만, 이 장부는 지워지지 않아요.
    // 장부가 처음 만들어지는 순간엔 방금 매매까지 포함된 log 전체로 채우니, 그때는 따로 더하지 않습니다(두 번 더해짐 방지).
    try {
      if (newEntries.length) {
        const backfilled = await ensureBackfilled(log);
        if (!backfilled) await recordEntries(newEntries);
      }
    } catch (e) {
      console.error('auto-trade-check.js(daily ledger) error:', e);
    }

    // 연간 실현손익 장부 — 해외주식 양도세(연 단위 합산)를 계산하려면 1년치 합계가 필요한데,
    // 매매 기록은 최근 400건만 남으니 매도가 생길 때마다 여기에 따로 누적합니다.
    // 달러 손익은 "매도 당시" 환율로 원화 환산해서 쌓습니다(실제 신고도 거래일 환율 기준이라 이게 더 정확해요).
    const isSell = (a) => isSellSide(a.side);
    const newSells = newEntries.filter(isSell);
    if (newSells.length) {
      try {
        const year = today.slice(0, 4);
        const ledgerKey = REALIZED_KEY_PREFIX + year;
        let ledger = await kvGetJson(ledgerKey, null);
        // 장부가 처음 만들어지는 경우: 이미 남아있는 올해 매매 기록(방금 추가한 것 포함)으로 한 번 채워 넣습니다.
        // (이 기능 전 기록은 비용이 안 빠진 손익이라 약간 높게 잡히고, 달러 손익은 지금 환율로 환산된 근사치예요.)
        const sells = ledger ? newSells : log.filter((e) => isSell(e) && String(e.date || '').startsWith(year));
        ledger = ledger || {};
        const usdKrw = sells.some((a) => a.market === 'US') ? await fetchUsdKrw() : null;
        for (const a of sells) {
          const row = ledger[a.strategy] || { krPnlKrw: 0, krTrades: 0, usPnlUsd: 0, usPnlKrw: 0, usTrades: 0, usFxMissing: 0 };
          if (a.market === 'KR') {
            row.krPnlKrw += a.pnlAmount || 0;
            row.krTrades += 1;
          } else {
            row.usPnlUsd += a.pnlAmount || 0;
            if (usdKrw) row.usPnlKrw += (a.pnlAmount || 0) * usdKrw;
            else row.usFxMissing += 1; // 환율 조회 실패 — 원화 합계에서 빠졌다는 표시
            row.usTrades += 1;
          }
          ledger[a.strategy] = row;
        }
        await kvSetJson(ledgerKey, ledger);
      } catch (e) {
        console.error('auto-trade-check.js(realized ledger) error:', e);
      }
    }
    return ok;
    };
    const settled = await settle(allActions, recovered, leftKeys);

    // 모의투자 주문: 가상 매매·장부를 모두 저장한 뒤에만 해요. 실패해도 가상 매매에는 영향이 없어요.
    // again: 20초 뒤 두 번째로 볼 때. 새로 판 것만 바로 보내고, 정기 확인(잔고·남은 주식 찾기)은 하지 않아요.
    const sendOrders = async (deadline, again) => {
    if (broker && paperReady(process.env) && (brokerCfg.on || brokerBusy(broker))) {
      try {
        // 가상계좌는 팔았는데 모의계좌에 남은 주식 찾기. 꺼진 전략의 보유는 10분마다만 읽어요(저장소 명령 아끼기).
        const missing = !again && krMinutes % 10 === 0 ? Object.keys(broker.book).filter((id) => !results[id]) : [];
        const extra = missing.length ? await kvMGetJson(missing.map((id) => keysFor(id, 'KR').positionsKey)) : null;
        if (!again) catchUp(broker, (id) => (results[id] ? results[id].kr.positions : extra && missing.includes(id) ? extra[keysFor(id, 'KR').positionsKey] || {} : null), brokerCfg, Date.now(), today);
        const out = await runBroker({
          state: broker, cfg: brokerCfg, client: paperClient(process.env), today, minutes: again ? -1 : krMinutes, canSend: true, deadline, rests: cfg._rests,
          save: (s) => kvSetJson(BROKER_STATE_KEY, s),
          readConfig: async () => { const got = await kvMGetJson([BROKER_CONFIG_KEY]); return got && brokerConfig(got[BROKER_CONFIG_KEY]); }
        });
        if (out.notify) await sendTelegramText(out.notify);
      } catch (e) {
        console.error('auto-trade-check.js(broker) error:', e);
      }
    }
    };
    if (settled) await sendOrders(t0 + 22_000, false);

    // 종목 시그널 모으기: 30분마다 한 바퀴, 한 번에 10종목(뉴스 제목·외국인/기관 매매·새 소식만 AI 점수).
    // 실행 제한에 걸리지 않게 앞 작업이 오래 걸린 실행에선 건너뛰고 다음 실행에서 해요.
    // 매매 기록을 모두 저장한 뒤에 돌아요(느린 일이 먼저면, 끊겼을 때 기록이 늦어져요).
    if (krOpen && cfg._newsMode !== 'off' && Date.now() - t0 < 15000) {
      try {
        const quoteMap = Object.fromEntries(krQuotesNow.map((q) => [q.symbol, q]));
        const r = await refreshSignalBatch(token, snap[SIGNALS_KEY], krCandidates, { dartKey: process.env.DART_API_KEY, quotes: quoteMap });
        if (r.changed) await kvSetJson(SIGNALS_KEY, r.state);
        if (r.corpAdds && Object.keys(r.corpAdds).length) { // 공시에서 본 회사코드 지도(종목분석에서 공시를 찾을 때 써요)
          const map = await kvGetJson(DART_MAP_KEY, {});
          let changed = false;
          for (const [code, corp] of Object.entries(r.corpAdds)) if (map[code] !== corp) { map[code] = corp; changed = true; }
          if (changed) await kvSetJson(DART_MAP_KEY, map);
        }
      } catch (e) {
        console.error('auto-trade-check.js(signals) error:', e);
      }
    }

    // 급락 이유: 14:45부터 오늘 5% 넘게 빠진 종목의 근거를 1분마다 조금씩 모으고 이유를 정리해요. 매매를 모두 저장한 뒤에 돌아서 실패해도 매매에는 영향이 없어요.
    if (krOpen && cfg._newsMode !== 'off' && Date.now() - t0 < 8000 && krQuotesNow.length >= DROP_RULE.minQuotes) {
      try {
        const step = dropsDue(snap[DROPS_KEY], today, cfg._minutes, dropEntries(FIXED_UNIVERSE, krQuotesNow), Date.now());
        if (step) {
        const isTrading = tradingDayFn((holidays || {}).dates);
        let prevTradingDay = today;
        do { prevTradingDay = new Date(Date.parse(prevTradingDay) - 86400000).toISOString().slice(0, 10); } while (!isTrading(prevTradingDay));
        await kvSetJson(DROPS_KEY, await runDrops(token, snap[DROPS_KEY], {
          step, universe: FIXED_UNIVERSE, quotes: krQuotesNow, index: cfg._index ? cfg._index.changePct : null, signals: snap[SIGNALS_KEY],
          today, prevTradingDay, now: Date.now(), timeoutMs: 13_000
        }));
        }
      } catch (e) {
        console.error('auto-trade-check.js(drops) error:', e);
      }
    }

    // 뉴스 요약: 중요한 뉴스와 관심종목 기사를 30분마다 정리해 홈에 올려요. 매매 기록을 모두 저장한 뒤 맨 끝에 돌아서,
    // 여기서 오래 걸리거나 실패해도 매매에는 영향이 없어요. 시간이 넉넉한 실행에서만 해요.
    const watchSyms = snap[WATCH_SYMBOLS_KEY] || {};
    if (krOpen && cfg._newsMode !== 'off' && Date.now() - t0 < 8000 && watchDue(snap[WATCH_KEY], watchSyms.at || 0, Date.now())) {
      try {
        const w = await runNewsWatch(token, snap[WATCH_KEY], watchSyms.list || [], snap[SIGNALS_KEY], { now: Date.now(), maxFetch: 6, timeoutMs: 13_000 });
        await kvSetJson(WATCH_KEY, w.state);
      } catch (e) {
        console.error('auto-trade-check.js(news watch) error:', e);
      }
    }

    const mainMs = Date.now() - t0; // 두 번째 확인을 기다리는 시간은 "느려졌는지"에 넣지 않아요
    // 1분에 두 번 보기(2026-12-30 사용자 요청): 가진 종목만 시세를 새로 받아 팔 때가 됐는지 한 번 더 봐요. 새로 사거나 더 사지는 않아요.
    // 예약 서비스(cron-job.org)가 30초까지만 기다려서, 앞 일이 오래 걸린 실행에선 건너뛰어요. 저장소는 팔았을 때만 써요.
    let look = null;
    const held = krOpen && settled && SECOND_LOOK.atMs ? cfg._held : [];
    if (held.length && mainMs <= SECOND_LOOK.lateMs) {
      try {
        await new Promise((r) => setTimeout(r, Math.max(0, SECOND_LOOK.atMs - mainMs)));
        const fetchAgain = makeQuoteFetcher(token, 'KR', new Map()), symbols = [...new Set(held.flatMap((h) => h.symbols))], acts = [];
        for (let i = 0; i < symbols.length; i += 10) await Promise.all(symbols.slice(i, i + 10).map((s) => fetchAgain(s)));
        cfg._held = null; cfg._askLater = null; cfg._rests = { known: [], want: [] };
        for (const h of held) {
          h.accounts[h.pend] = []; // 앞에서 기록에 옮겼어요
          const r = await processStrategyMarket(Object.assign({}, h.def, { noNewBuy: true }), 'KR', fetchAgain, cfg, [], today, h.risk, apiKey, log, costs, h.accounts);
          acts.push(...r.actions);
        }
        if (acts.length) {
          allActions.push(...acts);
          if (await settle(acts, [], [])) await sendOrders(t0 + 26_000, true);
        }
        look = 'ok';
      } catch (e) {
        look = 'error';
        console.error('auto-trade-check.js(second look) error:', e);
      }
    }

    // 홈 "지금 할 일"이 "자동매매가 멈췄는지"를 알 수 있게 장중 10분마다 한 번 시각을 남겨요(매번 쓰면 저장소 한도를 써서).
    if (krOpen && marketClock('KR').minutes % 10 === 0) {
      try { await kvSetJson(HEARTBEAT_KEY, { at: Date.now(), date: today, idx: !!cfg._index, ms: mainMs, look }); } catch (e) { /* 기록 실패는 매매와 상관없어요 */ }
    }

    res.status(200).json({ ok: true, actions: allActions, strategies: results, checkedAt: Date.now() });
  } catch (e) {
    console.error('auto-trade-check.js error:', e);
    if (e.message === 'NO_KEYS') {
      res.status(500).json({ error: 'KIS_APP_KEY / KIS_APP_SECRET이 설정되지 않았습니다.' });
    } else {
      res.status(500).json({ error: '서버 오류가 발생했습니다.' });
    }
  }
}
