// /api/auto-trade-status.js
// 자동매매 "설정"(켬/끔, 리스크 규칙, 감시종목)과 "현황 조회"(계좌/보유종목/매매기록)를 한 파일에
// 모았습니다. (예전엔 auto-trade-config.js / auto-trade-log.js 2개 파일이었는데, Vercel 무료
// (Hobby) 플랜의 "배포당 서버리스 함수 12개" 제한을 넘어서 배포가 실패하는 문제가 생겨 하나로
// 합쳤습니다. 각 기능의 내부 로직은 그대로입니다.)
//
// 쿼리: action=config (기본값) | log | changes | custom | manual-edit | cost-config | daytrade-config
//       | strategies | strategy-toggle | reset-account | calendar | calendar-day
//   action=config, GET  : 설정 조회 (인증 불필요 — auto-trade-check.js도 같이 씀)
//   action=config, POST : 설정 저장 (로그인한 본인만, Firebase ID 토큰 필요)
//   action=log,    GET  : 전략별 계좌 현황 + 보유종목(실시간 평가금액/손익 포함) + 매매기록 조회
//   action=strategies,      GET  : "내 전략" 카드용 목록(켜짐/숨김 여부 + 지금 적용 중인 손절·익절 등)
//   action=strategy-toggle, POST : 전략 켜기/끄기/숨기기를 즉시 저장
//   action=reset-account,   POST : 한 전략의 가상계좌만 처음 상태(현금 원금, 보유종목 없음)로 되돌림
//   action=calendar,        GET  : month=YYYY-MM 의 날짜별 손익 요약(손익 캘린더)
//   action=calendar-day,    GET  : date=YYYY-MM-DD 의 매매 하나하나(캘린더 "자세히 보기")
//   action=ai-usage,        GET  : 이번 달 AI 사용액(기능별)·예산·기능별 모델·AI 연결 상태(마지막 실패 이유)
//   action=ai-config,       POST : 월 AI 예산과 기능별 모델 저장(로그인한 본인만)
//   action=experiments,     GET  : 학습하는 자동조정의 실험 기록·가장 좋았던 설정·경고(사는 조건 문제 등)
//   action=scorecard,       GET  : 전략별 7개 부문 채점표(하루 한 번 계산, ?refresh=1) + 점수 기록 + 최근 심층 평가서
//   action=scorecard-weights, POST: 채점표 부문별 가중치 저장
//   action=scorecard-detail, GET : strategy=ID&period=7|30|90|all — 전략 상세 성적표(세부 지표·기준선 비교·개선 가이드·나눠 보기)
//   action=deep-eval,       GET  : 최근 AI 심층 평가서 / POST(로그인) 또는 GET ?auto=1&key=…(주 1회 스케줄러): 새로 받기
//   action=pick-config,     GET  : 종목 고르기 기준 + 마지막으로 고른 결과 / POST: 기준 저장(로그인한 본인만)
//   action=chat,            POST : AI 전략 상담(로그인, 하루 30번) — 데이터 조회·그래프·표·변경 "제안"
//   action=reset-all-risk,  POST : 모든 전략의 숫자를 처음 값으로 되돌리고 실험을 새로 시작(선택: 가상계좌도 초기화)
//   action=methods,         GET  : 전략별 사는/파는 방법 / POST(로그인): 방법 저장·되돌리기
//   action=universe,        GET  : 고정 50종목 목록 + 마지막 점검 / POST(로그인): 지금 점검
//   action=report,          GET  : 평일·주말 보고서(목록과 본문) / report-run: 만들기(vercel.json 크론)
//   action=avoid-list,      GET  : "피해야 할 전략" 목록 / POST(로그인): { items } 저장 또는 { reset:true } 처음 목록으로

import { fetchT } from './_time.js'; // 기다리는 한도가 있는 fetch
import { getKisToken, kisHeaders, num, KIS_BASE } from './_kis.js';
import { kvGetJson, kvSetJson, kvCommand, kvMGetJson, kvMSetJson, kvReady } from './_kv.js';
import {
  COST_CONFIG_KEY, REALIZED_KEY_PREFIX, DEFAULT_COSTS, normalizeCosts, loadCosts,
  planSell, positionCostBasis, estimateOverseasTax
} from './_costs.js';
import { DEFAULT_DAYTRADE, normalizeDaytrade, describeDaytrade } from './_daytrade.js';
import {
  STRATEGY_IDS, STRATEGY_NAMES, WEIGHT_BASED_IDS, OWN_SETTINGS_IDS, FIXED_RULE_IDS, BASE_RISK, keysFor, horizonOf, normalizeHorizon,
  BEAR_IDS, LINEUP_VERSION, LINEUP_DEFAULTS, LINEUP_DATE, enabledMapOf, RETIRED_IDS, NO_AUTO_ADJUST_IDS, CLOSE_PENDING_KEY, US_ONLY_IDS
} from './_strategies.js';
import runEngine from './auto-trade-check.js'; // 밤 크론(us-run)이 엔진을 그대로 불러요
import { US_INDEX_ID, US_INDEX_STATE_KEY, nyNow, usIndexDue, usMarketOpen, usSessionOf } from './_usindex.js';
import { US_STRONG_ID, US_STRONG_PLAN_KEY, US_STRONG_STATE_KEY, buildStrongPlan, strongRebalanceDue } from './_usstrong.js';
import { BEAR_TREND_KEY, bearTrendOf } from './_bear.js';
import { BROKER_CONFIG_KEY, BROKER_MONEY_KEY, BROKER_STATE_KEY, MONEY_FRESH_MS, brokerBusy, brokerConfig, brokerEmpty, brokerMoney, brokerState, brokerView, isHalted, paperClient, paperReady, runBroker } from './_broker.js';
import { WATCH_KEY, WATCH_SYMBOLS_KEY, TELEGRAM_KEY, cleanSymbols, watchDue, viewItems, runNewsWatch, linkTelegram, unlinkTelegram, sendTelegramText } from './_newswatch.js';
import { NEW_HIGH_KEY } from './_newhigh.js';
import { handleMix, handleMixRun } from './_mix.js'; // 나눠 담기(별도 1천만원 가상계좌)
import { runJob, retryJobs } from './_jobs.js'; // 예약 작업: 걸린 시간 기록·끊긴 작업 다시 돌리기
import { EVOLVE_KEY, missedPlans } from './_nightplan.js'; // 오늘 살 종목 목록이 없는 전략 찾기
import { HEALTH_KEY, tradingDayFn, lastClosedDay, refreshMatchItem, runHealthCheck, loadHealth, healthTodos, recordUsage, markUsageSince, markReviewed } from './_healthcheck.js'; // 기능 점검표
import { fetchIndexDaily } from './_bear.js';
import { JOURNAL_KEY, SIGNAL_SCORE_KEY, recordDay, gradeDays, scoreJournal } from './_signalscore.js'; // 시그널 성적표
import { GATE_KEY, GATE_FROM, GATE_RULE, gateSince, realizedSince, indexSince, judgeGate } from './_gate.js'; // 전략 합격 기준표
import { upcoming, EARNINGS_WATCH } from './_events.js'; // 경제 일정
import { DAILY_KEY, buildSummary, summaryText } from './_daily.js'; // 하루 요약
import { DROPS_KEY, viewDrops } from './_drops.js'; // 급락 이유
import { REPORT_INDEX_KEY, REPORT_PREFIX, REPORT_KEEP, addDays, buildDayReport, buildWeekReport, fetchMarketFlow, fetchSectors, holdings, judgeIdea, planRows, planSells, topFlows, tradeRows, weekPnl, writeFeedback, writeDaySummary } from './_report.js'; // 평일·주말 보고서
import { SIGNALS_KEY, SIGNAL_RULE, NEWS_MODES, newsModeOf, flowTone, fetchInvestorFlow } from './_signals.js';
const BASELINE_ON = !RETIRED_IDS.includes('baseline'); // 기준선을 뺐으면 채점표는 "본전(0%)"과 비교해요
import { METHODS_KEY, DEFAULT_METHODS, methodOf, normalizeMethod, describeMethod } from './_methods.js';
import { EVENING_KEY, eveningDue, runEvening, fetchEveningQuote, eveningSummary } from './_evening.js'; // 저녁 가격 기록(매매엔 안 씀)
import { normalizeRule, describeRule } from './_rules.js'; // 전략연구실 "전략 조립"으로 만든 전략
import { MIN5_INDEX_KEY, TOSS_META_KEY, KR_HOLIDAYS_KEY, TOSS_SYNC_STATUS_KEY, HEARTBEAT_KEY, LATE_OPEN_MIN, krOpenMinOf } from './_minute-data.js';
import { clipRisk, DIP_AVG_DAYS, dipAvgDaysOf, TREND_REST, trendRestOf, CALM_REST, calmRestOf, restOf } from './_entryrules.js';
import { MATCH_KEY, addMatchDay, comparableRows, compareRow, judgeMatch } from './_match.js'; // 실제와 백테스트 비교(매일 밤)
import {
  FIXED_UNIVERSE, INVERSE_ETF, UNIVERSE_CHOSEN_AT, UNIVERSE_RULE, UNIVERSE_REVIEW_KEY, universeReviewState, fetchUniverseStats
} from './_universe.js';
import { LONGTERM_STATE_KEY } from './_longterm.js';
import { WALLET_KEY, usWalletSummary, walletRestartWrites, walletSummary, walletSetupKeys, walletSetupWrites } from './_wallet.js'; // 전략들이 함께 쓰는 1천만원
import { isSellSide, ensureBackfilled, DAILY_KEY_PREFIX, TRADES_KEY_PREFIX } from './_ledger.js';
import { EXPERIMENTS_KEY, BEST_RISK_KEY, FLAGS_KEY, LEARN, lessonLine, VERDICT_TEXT } from './_learning.js';
import {
  SCORECARD_CACHE_KEY, SCORECARD_HISTORY_KEY, SCORECARD_WEIGHTS_KEY, SCORECARD_DETAIL_PREFIX, CATEGORIES,
  normalizeWeights, scoreStrategy, scoreProfit, totalOf, gradeOf
} from './_scorecard.js';
import { runDeepEval, DEEPEVAL_LATEST_KEY, DEEPEVAL_HISTORY_KEY } from './_deepeval.js';
import { fetchOverseasHistoryRange, fetchSymbolHistory } from './_backtest-core.js';
import { PICK_REPORT_KEY, SCREEN_CACHE_KEY, DEFAULT_SCREEN, normalizeScreen } from './_picks.js';
import { runChat } from './_chat.js';
import { resetAllStrategies, cancelExperimentsFor, RESET_INFO_KEY } from './_reset.js';
import {
  AI_CONFIG_KEY, AI_MODELS, AI_FEATURES, AI_LAST_OK_KEY, AI_LAST_ERROR_KEY, AI_REASON_TEXT,
  normalizeAiConfig, loadAiUsage, modelFor
} from './_ai.js';

// 주간 AI 심층 평가서·AI 상담처럼 AI가 길게 생각하는 기능도 있어요.
// 예약 작업이 여기서 돌아서 300초까지 기다려요(Vercel 무료 플랜 최댓값, vercel.json의 fluid가 켜져 있어야 해요). 바꾸면 _jobs.js의 JOB_LIMIT_MS도 같이 바꿔요.
export const config = { maxDuration: 300 };

const FIREBASE_API_KEY = 'AIzaSyCI9mlo-KCsDagXdP4h07sPufTIns2FfZc';
const CONFIG_KEY = 'autotrade:config';
const LOG_KEY = 'autotrade:log';
const CHANGES_KEY = 'autotrade:strategy-changes'; // auto-trade-check.js의 하루 1회 자동조정이 쓰는 것과 같은 키
const OVERRIDES_KEY = 'autotrade:strategy-overrides'; // auto-trade-check.js와 같은 키 (AI 자동조정 + 수동편집이 같이 씀)
const CUSTOM_KEY = 'autotrade:custom-strategies'; // 사용자가 진화형 탐색 결과를 저장한 커스텀 전략 목록
const MAX_CHANGES = 200;

function todayKST() {
  const d = new Date(Date.now() + 9 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}


const DEFAULT_CONFIG = {
  enabled: false,
  mode: 'dryrun', // 'dryrun' | 'live' — 모의투자 키 연결 전까지는 dryrun 고정
  symbols: [], // 관심종목 외 추가로 감시할 종목 (보통은 프론트에서 관심종목을 합쳐서 채움)
  useAiCandidates: true, // 거래대금 상위 안전 종목도 감시 대상에 포함할지(옛 이름 그대로 저장돼 있어요)
  risk: {
    positionPct: 5, // 1회 매매당 총자산 대비 비중(%) — "모멘텀" 전략에 적용됨
    stopLossPct: 5, // 손절 기준(%)
    takeProfitPct: 10, // 익절 기준(%)
    maxTradesPerDay: 3 // 하루 최대 매매 횟수
  },
  // 외부 스케줄러(cron-job.org 등)는 자주 호출돼도, 아래 주기보다 적게 지났으면 auto-trade-check.js/backtest.js가
  // 실제 점검(전략 자동조정/진화형 탐색)을 건너뛰고 그냥 매매만 체크해요. 주기를 바꾸고 싶으면 여기 설정만 바꾸면 되고,
  // 스케줄러 쪽 호출 간격은 그대로 둬도 돼요.
  adjustIntervalHours: 24, // 전략 자동조정(실거래 성과 기반) 실행 주기
  evolveIntervalHours: 24, // 진화형 탐색 자동 실행 주기
  // 전략 켜짐/꺼짐: 2026-11-08 새 구성(_strategies.js LINEUP_DEFAULTS). lineup 번호가 같을 때만 저장된 값을 따라요.
  strategies: Object.assign({}, LINEUP_DEFAULTS),
  lineup: LINEUP_VERSION,
  updatedAt: null
};

/* ==================== action=config ==================== */

async function verifyIdToken(idToken) {
  const r = await fetchT(`https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${FIREBASE_API_KEY}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken })
  });
  if (!r.ok) return null;
  const data = await r.json();
  const user = data.users && data.users[0];
  return user ? { uid: user.localId, email: String(user.email || '').toLowerCase() } : null;
}

async function handleConfig(req, res) {
  if (req.method === 'GET') {
    const cfg = await kvGetJson(CONFIG_KEY, DEFAULT_CONFIG);
    res.status(200).json(cfg);
    return;
  }

  if (req.method === 'POST') {
    if (!(await requireUid(req, res))) return;

    let body = req.body;
    if (typeof body === 'string') {
      try { body = JSON.parse(body); } catch (e) { body = {}; }
    }
    body = body || {};

    // 데이트레이딩 설정·전략 켜기/끄기·숨김은 "내 전략" 카드에서 따로 바로 저장돼서, 이 "설정 저장" 버튼이 덮어쓰지 않도록
    // 요청에 안 들어 있으면 기존 값을 그대로 이어받습니다. momentum 손절/익절(risk)도 이제 카드에서 바꾸므로 같은 방식이에요.
    const prev = (await kvGetJson(CONFIG_KEY, null)) || {};
    const risk = Object.assign({}, DEFAULT_CONFIG.risk, prev.risk || {}, body.risk || {});
    // 전략 켜기/끄기는 카드 스위치에서만 바꿔요. 이 저장 버튼은 지금 켜짐 상태(새 구성 기준)를 그대로 이어받아요.
    const strategiesIn = enabledMapOf(prev);
    const next = {
      daytrade: normalizeDaytrade(prev.daytrade),
      screen: normalizeScreen(prev.screen),
      hidden: Array.isArray(prev.hidden) ? prev.hidden : [],
      offInfo: prev.offInfo || {}, // 전략을 끈 이유(카드 스위치에서 저장) — 설정 저장으로 지워지지 않게 이어받아요
      enabled: !!body.enabled,
      mode: 'dryrun', // 실거래 전환은 모의투자 검증 후 서버 코드에서 명시적으로만 바꿉니다.
      symbols: Array.isArray(body.symbols) ? body.symbols.slice(0, 50) : [],
      useAiCandidates: body.useAiCandidates !== false,
      risk: {
        positionPct: Math.max(1, Math.min(50, Number(risk.positionPct) || DEFAULT_CONFIG.risk.positionPct)),
        stopLossPct: Math.max(1, Math.min(50, Number(risk.stopLossPct) || DEFAULT_CONFIG.risk.stopLossPct)),
        takeProfitPct: Math.max(1, Math.min(200, Number(risk.takeProfitPct) || DEFAULT_CONFIG.risk.takeProfitPct)),
        maxTradesPerDay: Math.max(1, Math.min(50, Number(risk.maxTradesPerDay) || DEFAULT_CONFIG.risk.maxTradesPerDay))
      },
      adjustIntervalHours: Math.max(1, Math.min(168, Number(body.adjustIntervalHours) || DEFAULT_CONFIG.adjustIntervalHours)),
      evolveIntervalHours: Math.max(1, Math.min(168, Number(body.evolveIntervalHours) || DEFAULT_CONFIG.evolveIntervalHours)),
      // 뉴스·공시 판단을 매매에 쓰는 방식(record 기록만 / on 켜기 / off 끄기). 요청에 없으면 이어받아요.
      newsMode: NEWS_MODES.includes(body.newsMode) ? body.newsMode : newsModeOf(prev),
      // 급락 평단 낮추기 "사는 날"(auto 과열기엔 쉬기 / all 매일 / drop 시장 -2% 넘게 빠진 날만). 요청에 없으면 이어받아요.
      trendRest: TREND_REST.includes(body.trendRest) ? body.trendRest : trendRestOf(prev),
      calmRest: CALM_REST.includes(body.calmRest) ? body.calmRest : calmRestOf(prev), // 보통 시장에 쉬기(auto) / 매일(all)
      dipAvgDays: DIP_AVG_DAYS.includes(body.dipAvgDays) ? body.dipAvgDays : dipAvgDaysOf(prev),
      strategies: STRATEGY_IDS.reduce((acc, id) => {
        acc[id] = strategiesIn[id] !== false;
        return acc;
      }, {}),
      lineup: LINEUP_VERSION,
      updatedAt: Date.now()
    };

    const ok = await kvSetJson(CONFIG_KEY, next);
    if (!ok) {
      res.status(500).json({ error: '설정 저장에 실패했습니다.' });
      return;
    }
    res.status(200).json(next);
    return;
  }

  res.status(405).json({ error: '허용되지 않은 메서드입니다.' });
}

/* ==================== 공용 인증 helper ====================
   주인만 바꿀 수 있어요(2026-12-23): 회원가입이 열려 있어서 "로그인했는지"만 보면 다른 사람도 설정을 바꿀 수 있었어요.
   환경변수 OWNER_EMAIL과 같은 이메일로 로그인한 사람만 통과해요. OWNER_EMAIL이 없으면 아무도 바꿀 수 없어요(열어 두지 않아요). */

async function requireUid(req, res) {
  const authHeader = req.headers.authorization || '';
  const idToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null;
  const fail = (code, error) => { res.status(code).json({ error }); return null; };
  if (!idToken) return fail(401, '인증 토큰이 없습니다.');
  const owner = String(process.env.OWNER_EMAIL || '').trim().toLowerCase();
  if (!owner) return fail(403, 'Vercel 환경변수에 OWNER_EMAIL(내 로그인 이메일)을 넣어야 바꿀 수 있어요.');
  let user;
  try {
    user = await verifyIdToken(idToken);
  } catch (e) {
    return fail(500, '인증 확인 중 오류가 발생했습니다.');
  }
  if (!user) return fail(401, '유효하지 않은 인증 토큰입니다.');
  if (user.email !== owner) return fail(403, '이 사이트의 주인만 바꿀 수 있어요.');
  return user.uid;
}

/* ==================== action=cost-config (매매 비용·세금 설정) ====================
   GET : 현재 설정(없으면 토스증권 기준 기본값) + 기본값을 같이 돌려줍니다(화면의 "기본값으로" 버튼용).
   POST: 로그인한 본인만 저장. body: { costs } 또는 { reset: true } */
async function handleCostConfig(req, res) {
  if (req.method === 'GET') {
    const costs = await loadCosts();
    res.status(200).json({ costs, defaults: DEFAULT_COSTS });
    return;
  }
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'GET 또는 POST만 지원합니다.' });
    return;
  }
  const uid = await requireUid(req, res);
  if (!uid) return;
  const body = req.body || {};
  const next = body.reset ? normalizeCosts(DEFAULT_COSTS) : normalizeCosts(body.costs);
  next.updatedAt = Date.now();
  await kvSetJson(COST_CONFIG_KEY, next);
  res.status(200).json({ ok: true, costs: next });
}

function readBody(req) {
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  return body || {};
}

/* ==================== action=strategies ("내 전략" 카드 목록) ====================
   카드마다 필요한 것: 이름, 종류(일반/단타/가중치/커스텀), 켜짐·숨김 여부, 지금 실제로 적용 중인 손절·익절·비중·한도.
   "지금 적용 중인 값" = 기본값(_strategies.js) 위에 수동 수정/AI 자동조정 값(오버라이드)을 덮어쓴 것 — 매매 엔진과 같은 계산이에요. */
async function handleStrategies(req, res) {
  try {
    res.status(200).json({ strategies: await buildStrategyList(), daytradeDefaults: DEFAULT_DAYTRADE });
  } catch (e) {
    console.error('auto-trade-status.js(strategies) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

// 카드 목록과 AI 상담(get_overview)이 같이 쓰는 "전략 목록 만들기"
async function buildStrategyList() {
  {
    const [cfgRaw, overrides, customList, experiments, flags, longterm, methods, bearTrendRaw, usIndex, usStrong] = await Promise.all([
      kvGetJson(CONFIG_KEY, null), kvGetJson(OVERRIDES_KEY, {}), kvGetJson(CUSTOM_KEY, []),
      kvGetJson(EXPERIMENTS_KEY, []), kvGetJson(FLAGS_KEY, {}), kvGetJson(LONGTERM_STATE_KEY, null), kvGetJson(METHODS_KEY, {}),
      kvGetJson(BEAR_TREND_KEY, null), kvGetJson(US_INDEX_STATE_KEY, null), kvGetJson(US_STRONG_STATE_KEY, null)
    ]);
    // 인버스 카드에 보여줄 "지금 하락장 판단"(엔진이 하루 한 번 계산해 둔 값, 실패했으면 어제 값)
    const bearTrend = bearTrendRaw ? (bearTrendRaw.failed ? bearTrendRaw.prev || null : bearTrendRaw) : null;
    // 카드에 보여줄 학습 상태: 지금 실험/관찰 중인지, 몇 건 쌓였는지, 최근 채점 결과
    function learningOf(id) {
      const mine = experiments.filter((e) => e.strategyId === id);
      const active = mine.find((e) => e.status === 'running') || mine.find((e) => e.status === 'observing');
      const lastJudged = mine.find((e) => e.status === 'judged');
      const judged = mine.filter((e) => e.status === 'judged' && e.result);
      return {
        active: active ? slimExperiment(active) : null,
        lastJudged: lastJudged ? slimExperiment(lastJudged) : null,
        judgedCount: judged.length,
        counts: { improved: judged.filter((e) => e.result.verdict === 'improved').length, worse: judged.filter((e) => e.result.verdict === 'worse').length,
          other: judged.filter((e) => !['improved', 'worse'].includes(e.result.verdict)).length },
        flag: flags[id] || null
      };
    }
    const cfg = cfgRaw || DEFAULT_CONFIG;
    const enabledMap = enabledMapOf(cfg);
    const hidden = Array.isArray(cfg.hidden) ? cfg.hidden : [];
    const list = STRATEGY_IDS.filter((id) => !RETIRED_IDS.includes(id)).map((id) => {
      let kind = 'builtin', risk = null, daytrade = null;
      if (WEIGHT_BASED_IDS.includes(id)) kind = 'weight';
      else if (FIXED_RULE_IDS.includes(id)) kind = 'fixed';
      else if (id === 'daytrade') {
        kind = 'daytrade';
        daytrade = normalizeDaytrade(cfg.daytrade);
        risk = { positionPct: daytrade.positionPct, stopLossPct: daytrade.stopLossPct, takeProfitPct: daytrade.takeProfitPct, maxTradesPerDay: daytrade.maxBuysPerDay };
      } else {
        const base = BASE_RISK[id];
        risk = clipRisk(Object.assign({}, base, overrides[id] || {}), base);
      }
      const method = WEIGHT_BASED_IDS.includes(id) && id !== 'evolved' || horizonOf(id) === 'long' ? null : methodOf(id, methods);
      // 꺼진 이유: 새 구성(LINEUP_DATE) 뒤에 직접 끈 기록이 있으면 그것, 아니면 새 구성에서 기본으로 꺼 둔 전략인지
      const own = cfg.offInfo && cfg.offInfo[id];
      const byLineup = LINEUP_DEFAULTS[id] === false && (!own || !own.date || own.date < LINEUP_DATE);
      const off = enabledMap[id] === false
        ? (byLineup ? { by: 'lineup', date: LINEUP_DATE } : own || { by: 'manual', date: null })
        : null;
      // 지금 새로 사기를 쉬는 이유(어제 종가 기준). 켜져 있는데 왜 안 사는지 카드에서 바로 보이게 해요.
      const rest = enabledMap[id] !== false ? restOf(id, cfg, bearTrend, null) : { rest: false };
      return { id, name: STRATEGY_NAMES[id], kind, resting: rest.rest ? rest.why : null, horizon: horizonOf(id), bear: BEAR_IDS.includes(id), enabled: enabledMap[id] !== false, hidden: hidden.includes(id), risk, daytrade, learning: learningOf(id), off,
        locked: NO_AUTO_ADJUST_IDS.includes(id), ...(id === 'inverse' ? { bearTrend } : {}),
        method, methodText: method ? describeMethod(method) : null,
        ...(id === 'longterm' ? { longterm } : {}), ...(id === US_INDEX_ID ? { usIndex } : {}), ...(id === US_STRONG_ID ? { usStrong } : {}) };
    });
    customList.forEach((c) => {
      const nr = c.type === 'rule' ? normalizeRule(c) : null;
      list.push({
        id: c.id, name: c.name, kind: 'custom', horizon: normalizeHorizon(c.horizon), enabled: c.enabled !== false, hidden: false, createdAt: c.createdAt || null,
        risk: nr && nr.rule ? { positionPct: nr.rule.risk.positionPct, stopLossPct: nr.rule.risk.stopLossPct, takeProfitPct: nr.rule.risk.takeProfitPct, maxTradesPerDay: nr.rule.risk.maxTradesPerDay } : null,
        ...(nr && nr.rule ? { isRule: true, ruleText: describeRule(nr.rule), methodText: describeMethod(nr.rule.method) } : {})
      });
    });
    return list;
  }
}


/* ==================== action=methods (전략별 사는/파는 방법) ====================
   GET : 전략별 지금 쓰는 방법과 설명
   POST(로그인): { strategyId, method } 저장 / { strategyId, reset: true } 처음 방법으로. 전략연구실 "방법 찾기"의 [이 방법 적용]이 써요.
   기준선(대조군)은 비교 기준이라 바꾸지 않아요. 바꾼 내용은 "전략 변경 이력"에 남겨요.
   이미 들고 있는 종목은 산 때의 방법을 끝까지 따르고, 새로 사는 종목부터 새 방법을 써요. */
async function handleMethods(req, res) {
  try {
    if (req.method === 'GET') {
      const saved = await kvGetJson(METHODS_KEY, {});
      const out = {};
      STRATEGY_IDS.forEach((id) => {
        const m = methodOf(id, saved);
        out[id] = { method: m, text: describeMethod(m), changed: !!saved[id] };
      });
      res.status(200).json({ methods: out });
      return;
    }
    if (req.method !== 'POST') { res.status(405).json({ error: '허용되지 않은 메서드입니다.' }); return; }
    const uid = await requireUid(req, res);
    if (!uid) return;
    const body = readBody(req);
    const id = String(body.strategyId || '');
    if (!STRATEGY_IDS.includes(id)) { res.status(400).json({ error: '알 수 없는 전략입니다.' }); return; }
    if (id === 'baseline') { res.status(400).json({ error: '기준선은 비교 기준이라 방법을 바꾸지 않아요.' }); return; }
    const saved = await kvGetJson(METHODS_KEY, {});
    const before = methodOf(id, saved);
    if (body.reset) delete saved[id];
    else saved[id] = normalizeMethod(body.method, DEFAULT_METHODS[id]);
    const after = methodOf(id, saved);
    await kvSetJson(METHODS_KEY, saved);
    const changes = await kvGetJson(CHANGES_KEY, []);
    changes.unshift({
      id: Date.now() + '-method-' + id, ts: Date.now(), date: todayKST(),
      strategyId: id, strategyName: STRATEGY_NAMES[id] || id, source: body.source === 'backtest' ? 'backtest' : 'manual',
      diagnosis: body.reset ? '사는/파는 방법을 처음 방법으로 되돌렸어요.'
        : (body.source === 'backtest' ? '전략연구실 "방법 찾기"에서 앞 기간에 고르고 뒤 기간에서도 이익이었던 방법으로 바꿨어요.' : '사는/파는 방법을 직접 바꿨어요.') +
          (body.note ? ' ' + String(body.note).slice(0, 200) : ''),
      statsAtChange: null, beforeDescription: describeMethod(before), afterDescription: describeMethod(after)
    });
    if (changes.length > 200) changes.length = 200;
    await kvSetJson(CHANGES_KEY, changes);
    res.status(200).json({ ok: true, method: after, text: describeMethod(after) });
  } catch (e) {
    console.error('auto-trade-status.js(methods) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

/* ==================== action=universe (고정 50종목) ====================
   GET : 목록 + 마지막 점검 결과(점검할 때가 됐는지)
   POST(로그인): { review: true } 지금 점검 — 50종목의 20일 평균 거래대금·시가총액을 새로 받아 기준 밖 종목을 알려줘요.
   자동으로 바꾸지 않아요(목록이 계속 바뀌면 전략끼리 비교가 흐려져서). 바꿀지는 사용자가 정해요. */
async function handleUniverse(req, res) {
  try {
    if (req.method === 'GET') {
      const st = universeReviewState(await kvGetJson(UNIVERSE_REVIEW_KEY, null));
      res.status(200).json({
        list: FIXED_UNIVERSE, inverse: INVERSE_ETF, chosenAt: UNIVERSE_CHOSEN_AT, rule: UNIVERSE_RULE,
        review: st.review, reviewDue: st.due, reviewAgeDays: st.ageDays
      });
      return;
    }
    if (req.method !== 'POST') { res.status(405).json({ error: '허용되지 않은 메서드입니다.' }); return; }
    const uid = await requireUid(req, res);
    if (!uid) return;
    const token = await getKisToken();
    const rows = await fetchUniverseStats(token);
    const review = { at: Date.now(), date: todayKST(), rows, flagged: rows.filter((r) => r.flags.length).length };
    await kvSetJson(UNIVERSE_REVIEW_KEY, review);
    res.status(200).json({ ok: true, review });
  } catch (e) {
    console.error('auto-trade-status.js(universe) error:', e);
    res.status(500).json({ error: e.message === 'NO_KEYS' ? 'KIS 키가 설정되지 않았습니다.' : '서버 오류가 발생했습니다.' });
  }
}

/* ==================== action=strategy-toggle (켜기/끄기/숨기기 즉시 저장) ====================
   body: { strategyId, enabled?: boolean, hidden?: boolean }
   숨기면 자동으로 꺼져요(안 보이는 전략이 몰래 매매하면 안 되니까). 커스텀 전략은 커스텀 목록의 켜짐 여부를 바꿉니다. */
async function handleStrategyToggle(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST만 지원합니다.' }); return; }
  const uid = await requireUid(req, res);
  if (!uid) return;
  const body = readBody(req);
  const id = String(body.strategyId || '');
  try {
    if (id.startsWith('custom-')) {
      const list = await kvGetJson(CUSTOM_KEY, []);
      const item = list.find((s) => s.id === id);
      if (!item) { res.status(404).json({ error: '해당 전략을 찾을 수 없습니다.' }); return; }
      if (typeof body.enabled === 'boolean') item.enabled = body.enabled;
      await kvSetJson(CUSTOM_KEY, list);
      res.status(200).json({ ok: true });
      return;
    }
    if (!STRATEGY_IDS.includes(id)) { res.status(400).json({ error: '알 수 없는 전략입니다.' }); return; }
    if (RETIRED_IDS.includes(id) && body.enabled === true) { res.status(400).json({ error: '뺀 전략이라 다시 켤 수 없어요.' }); return; }
    const cfg = (await kvGetJson(CONFIG_KEY, null)) || Object.assign({}, DEFAULT_CONFIG);
    cfg.strategies = enabledMapOf(cfg); // 새 구성 기준 지금 상태에서 시작해요
    cfg.lineup = LINEUP_VERSION;
    let hidden = Array.isArray(cfg.hidden) ? cfg.hidden.slice() : [];
    if (typeof body.hidden === 'boolean') {
      hidden = hidden.filter((h) => h !== id);
      if (body.hidden) { hidden.push(id); cfg.strategies[id] = false; }
    }
    if (typeof body.enabled === 'boolean') cfg.strategies[id] = body.enabled;
    cfg.hidden = hidden;
    // 끈 이유: 사용자가 적은 이유(없으면 "직접 끔")와 날짜. 다시 켜면 지워요.
    cfg.offInfo = Object.assign({}, cfg.offInfo || {});
    if (cfg.strategies[id] === false) cfg.offInfo[id] = { at: Date.now(), date: todayKST(), by: 'manual', note: String(body.note || '').trim().slice(0, 200) || null };
    else delete cfg.offInfo[id];
    cfg.updatedAt = Date.now();
    await kvSetJson(CONFIG_KEY, cfg);
    // 끈 전략이 들고 있는 주식은 자동매매가 다음 실행(장중)에 정리해요. 다시 켜면 정리 목록에서 빼요.
    // (목록이 아직 없으면 lineup을 비워 둬요 — 엔진이 "새 구성 첫 실행" 정리를 건너뛰지 않게)
    if (typeof body.enabled === 'boolean' || body.hidden === true) {
      const pend = (await kvGetJson(CLOSE_PENDING_KEY, null)) || { lineup: null, ids: [] };
      const ids = (Array.isArray(pend.ids) ? pend.ids : []).filter((x) => x !== id);
      if (cfg.strategies[id] === false) ids.push(id);
      await kvSetJson(CLOSE_PENDING_KEY, Object.assign({}, pend, { ids }));
    }
    if (typeof body.enabled === 'boolean') {
      const changes = await kvGetJson(CHANGES_KEY, []);
      changes.unshift({ id: Date.now() + '-toggle-' + id, ts: Date.now(), date: todayKST(), strategyId: id, strategyName: STRATEGY_NAMES[id] || id, source: 'manual',
        diagnosis: body.enabled ? '전략을 다시 켰어요.' : '전략을 껐어요.' + (cfg.offInfo[id] && cfg.offInfo[id].note ? ' 이유: ' + cfg.offInfo[id].note : ''),
        statsAtChange: null, beforeDescription: body.enabled ? '꺼짐' : '켜짐', afterDescription: body.enabled ? '켜짐' : '꺼짐' });
      if (changes.length > MAX_CHANGES) changes.length = MAX_CHANGES;
      await kvSetJson(CHANGES_KEY, changes);
    }
    res.status(200).json({ ok: true, enabled: cfg.strategies[id] !== false, hidden: hidden.includes(id) });
  } catch (e) {
    console.error('auto-trade-status.js(strategy-toggle) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

/* ==================== action=avoid-list ("피해야 할 전략" 목록) ====================
   지금까지의 실제 기록·백테스트에서 손해였던 방식을 적어 두는 메모장이에요. 사용자가 추가·수정·삭제할 수 있어요.
   strategyIds에 전략을 연결해 두면, 그 전략을 켤 때 화면이 "피해야 할 전략에 있어요" 확인을 한 번 더 물어요.
   매매 엔진은 이 목록을 읽지 않아요(켜고 끄기는 사용자가 정해요). */
const AVOID_KEY = 'autotrade:avoid-list';
const DAY_IDS = ['daytrade', 'scalp', 'opening-breakout', 'vwap-pullback', 'dip-rebound'];
const DEFAULT_AVOID = [
  { id: 'a1', title: '단타 전략 전부(당일에 사고팔기)', result: '과거 시험 모두 손해', strategyIds: DAY_IDS,
    reason: '한 번 사고팔 때 수수료·세금이 약 0.33%라, 조금 번 것을 비용으로 다 까먹어요. 1분봉으로 다시 계산해도 결론이 같았어요.' },
  { id: 'a2', title: '하루에 여러 번 나눠 사기', result: '거래 횟수만큼 비용이 쌓여 손해', strategyIds: [],
    reason: '나눠 살수록 수수료·세금이 여러 번 나가요. 꼭 한다면 하루 1번으로 제한해야 해요.' },
  { id: 'a3', title: '크게 빠진 날 바로 인버스 사기', result: '-6.7% ~ -45%', strategyIds: [],
    reason: '하루 -2%·-3%, 이틀 -4% 빠진 뒤 사는 방식을 시험했어요. 크게 빠진 다음 날 반등이 많아서 바로 손절당해요.' },
  { id: 'a4', title: '오후에 인버스 사기', result: '-17% ~ -21%', strategyIds: [],
    reason: '오후까지 기다렸다 사면 이미 빠질 만큼 빠진 뒤라 늦어요.' },
  { id: 'a5', title: '너무 예민한 하락장 판단', result: '-21% ~ -48%', strategyIds: [],
    reason: '20일 평균 아래, 5일 -3% 같은 기준은 작은 흔들림에도 하락장이라고 착각해요.' },
  { id: 'a6', title: '너무 둔한 하락장 판단', result: '-12%', strategyIds: [],
    reason: '120일 평균 아래 같은 기준은 하락장을 너무 늦게 알아채요.' },
  { id: 'a7', title: '인버스를 따라가는 손절 3%로 팔기', result: '-0.1% (한 번에 팔기는 +10.4%)', strategyIds: [],
    reason: '하락장 안의 작은 반등에 자주 팔리고 다음 날 다시 사서 비용만 늘었어요.' }
];
function cleanAvoidItems(list) {
  const out = [];
  (Array.isArray(list) ? list : []).slice(0, 40).forEach((x, i) => {
    const title = String((x && x.title) || '').trim().slice(0, 60);
    if (!title) return;
    out.push({
      id: String((x && x.id) || '').replace(/[^\w-]/g, '').slice(0, 30) || 'a' + Date.now().toString(36) + i,
      title,
      result: String((x && x.result) || '').trim().slice(0, 80),
      reason: String((x && x.reason) || '').trim().slice(0, 500),
      strategyIds: (Array.isArray(x && x.strategyIds) ? x.strategyIds : []).filter((s) => STRATEGY_IDS.includes(s) && !RETIRED_IDS.includes(s))
    });
  });
  return out;
}
async function handleAvoidList(req, res) {
  try {
    if (req.method === 'GET') {
      const saved = await kvGetJson(AVOID_KEY, null);
      res.status(200).json({ items: saved && Array.isArray(saved.items) ? saved.items : DEFAULT_AVOID, updatedAt: saved ? saved.updatedAt || null : null });
      return;
    }
    if (req.method !== 'POST') { res.status(405).json({ error: 'GET 또는 POST만 지원합니다.' }); return; }
    const uid = await requireUid(req, res);
    if (!uid) return;
    const body = readBody(req);
    const items = body.reset ? DEFAULT_AVOID : cleanAvoidItems(body.items);
    const saved = { items, updatedAt: Date.now() };
    if (!(await kvSetJson(AVOID_KEY, saved))) { res.status(500).json({ error: '저장하지 못했어요.' }); return; }
    res.status(200).json(saved);
  } catch (e) {
    console.error('auto-trade-status.js(avoid-list) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

/* ==================== action=reset-account (가상계좌 초기화) ====================
   2026-12-20부터 쓰지 않아요(지갑 하나를 함께 써서). 옛 화면에서 눌러도 이유를 알려주기만 해요.
   설정은 그대로 두고 "새 출발"만 하는 기능이라, 설정을 크게 바꾼 뒤 공정하게 다시 비교하고 싶을 때 써요.
   지난 매매 기록과 손익 캘린더는 지우지 않아요(그날그날 있었던 일이니까). "전략 변경 이력"에 기록을 남깁니다. */
async function handleResetAccount(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST만 지원합니다.' }); return; }
  const uid = await requireUid(req, res);
  if (!uid) return;
  // 이제 모든 전략이 1천만원을 함께 써서(_wallet.js), 한 전략만 되돌리면 지갑 돈이 갑자기 늘거나 줄어요. 처음부터 하려면 모두 함께 해요.
  res.status(400).json({ error: '돈을 함께 써서 한 전략만 초기화할 수 없어요. "모든 전략 처음부터 다시"를 눌러 주세요.' });
}

/* ==================== action=calendar / calendar-day (손익 캘린더) ====================
   _ledger.js의 날짜별 장부를 읽습니다. 장부가 아직 없으면(이 기능이 생기기 전) 남아 있는 매매 기록으로 한 번 채워요. */
async function strategyNameMap() {
  const names = Object.assign({}, STRATEGY_NAMES);
  (await kvGetJson(CUSTOM_KEY, [])).forEach((c) => { names[c.id] = c.name; });
  return names;
}

async function handleCalendar(req, res) {
  const month = String(req.query.month || todayKST().slice(0, 7));
  if (!/^\d{4}-\d{2}$/.test(month)) { res.status(400).json({ error: 'month는 YYYY-MM 형식이어야 합니다.' }); return; }
  try {
    await ensureBackfilled(await kvGetJson(LOG_KEY, []));
    const [days, names] = await Promise.all([kvGetJson(DAILY_KEY_PREFIX + month, {}), strategyNameMap()]);
    res.status(200).json({ month, today: todayKST(), days, names });
  } catch (e) {
    console.error('auto-trade-status.js(calendar) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

async function handleCalendarDay(req, res) {
  const date = String(req.query.date || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) { res.status(400).json({ error: 'date는 YYYY-MM-DD 형식이어야 합니다.' }); return; }
  try {
    const [trades, month, names] = await Promise.all([
      kvGetJson(TRADES_KEY_PREFIX + date, []), kvGetJson(DAILY_KEY_PREFIX + date.slice(0, 7), {}), strategyNameMap()
    ]);
    res.status(200).json({ date, summary: month[date] || null, trades, names });
  } catch (e) {
    console.error('auto-trade-status.js(calendar-day) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

/* ==================== action=experiments / reset-all-risk (학습하는 자동조정) ==================== */

// 화면에 보낼 때는 거래 표본(손익 목록)을 개수로만 줄여서 보내요(용량 절약).
function slimExperiment(e) {
  const out = Object.assign({}, e, {
    sampleCount: (e.samples || []).length,
    controlSampleCount: (e.controlSamples || []).length,
    needed: e.status === 'running' ? LEARN.minTrades : (e.status === 'observing' ? LEARN.beforeTrades : null),
    lesson: e.status === 'judged' ? lessonLine(e) : null,
    verdictText: e.result ? (VERDICT_TEXT[e.result.verdict] || e.result.verdict) : (VERDICT_TEXT[e.status] || null)
  });
  delete out.samples;
  delete out.controlSamples;
  return out;
}

async function handleExperiments(req, res) {
  try {
    const [experiments, best, flags] = await Promise.all([
      kvGetJson(EXPERIMENTS_KEY, []), kvGetJson(BEST_RISK_KEY, {}), kvGetJson(FLAGS_KEY, {})
    ]);
    const strategyId = req.query.strategy ? String(req.query.strategy) : null;
    const list = experiments.filter((e) => !strategyId || e.strategyId === strategyId).map(slimExperiment);
    res.status(200).json({ experiments: list, best, flags, rules: LEARN });
  } catch (e) {
    console.error('auto-trade-status.js(experiments) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

async function handleResetAllRisk(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST만 지원합니다.' }); return; }
  const uid = await requireUid(req, res);
  if (!uid) return;
  const body = readBody(req);
  try {
    const { resetCount } = await resetAllStrategies({
      resetAccounts: !!body.resetAccounts, today: todayKST(), resetIdNames: STRATEGY_NAMES,
      reason: '사용자가 모든 전략의 숫자(손절·익절·비중·하루 횟수)를 처음 값으로 되돌리고 실험을 새로 시작했어요.'
    });
    res.status(200).json({ ok: true, resetCount });
  } catch (e) {
    console.error('auto-trade-status.js(reset-all-risk) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

/* ==================== action=ai-usage / ai-config (AI 사용량과 예산) ====================
   _ai.js가 AI를 부를 때마다 쌓아둔 사용량(토큰 × 가격)을 읽어서 설정 탭의 계기판에 보여줍니다.
   status: 마지막 실패가 마지막 성공보다 나중이면 "지금 AI가 끊긴 상태"로 보고, 이유를 쉬운 말로 알려줘요. */
async function handleAiUsage(req, res) {
  try {
    const [cfgRaw, usage, lastOk, lastError] = await Promise.all([
      kvGetJson(AI_CONFIG_KEY, null), loadAiUsage(), kvGetJson(AI_LAST_OK_KEY, null), kvGetJson(AI_LAST_ERROR_KEY, null)
    ]);
    const cfg = normalizeAiConfig(cfgRaw);
    const failing = !!(lastError && (!lastOk || lastError.at > lastOk.at));
    const features = Object.keys(AI_FEATURES).map((id) => Object.assign(
      { id, label: AI_FEATURES[id].label, heavy: AI_FEATURES[id].heavy, model: modelFor(cfg, id) },
      usage.byFeature[id] || { usd: 0, calls: 0, inTok: 0, outTok: 0, fails: 0 }
    ));
    res.status(200).json({
      month: new Date(Date.now() + 9 * 60 * 60 * 1000).toISOString().slice(0, 7),
      budgetUsd: cfg.monthlyBudgetUsd,
      totalUsd: usage.totalUsd, totalCalls: usage.totalCalls,
      features,
      models: Object.keys(AI_MODELS).map((id) => ({ id, label: AI_MODELS[id].label, inUsd: AI_MODELS[id].inUsd, outUsd: AI_MODELS[id].outUsd })),
      status: {
        failing,
        lastOkAt: lastOk ? lastOk.at : null,
        lastError: lastError ? Object.assign({}, lastError, { text: AI_REASON_TEXT[lastError.reason] || lastError.message }) : null,
        hasKey: !!process.env.ANTHROPIC_API_KEY
      }
    });
  } catch (e) {
    console.error('auto-trade-status.js(ai-usage) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

async function handleAiConfig(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST만 지원합니다.' }); return; }
  const uid = await requireUid(req, res);
  if (!uid) return;
  const body = readBody(req);
  const next = normalizeAiConfig({ monthlyBudgetUsd: body.monthlyBudgetUsd, models: body.models });
  next.updatedAt = Date.now();
  await kvSetJson(AI_CONFIG_KEY, next);
  res.status(200).json({ ok: true, config: next });
}

/* ==================== action=scorecard / scorecard-weights / deep-eval (채점표) ====================
   채점표는 하루 한 번 계산해서 저장해 두고 다시 써요(시세를 수십 번 조회해야 해서). ?refresh=1이면 새로 계산.
   매일 계산한 종합 점수를 기록해 두어, 1주 전보다 올랐는지(↑) 내렸는지(↓)와 점수 변화 그래프를 보여줘요. */

function kstDateMinus(days) {
  return new Date(Date.now() + 9 * 60 * 60 * 1000 - days * 86400000).toISOString().slice(0, 10);
}

// 날짜별 장부(_ledger.js)에서 최근 n일의 매매 하나하나를 모아요. (최근 400건만 남는 매매 기록과 달리 오래된 날도 남아 있어요)
async function loadRecentTrades(days) {
  const dates = Array.from({ length: days }, (_, i) => kstDateMinus(i));
  const lists = await Promise.all(dates.map((d) => kvGetJson(TRADES_KEY_PREFIX + d, [])));
  return lists.flat();
}

// 채점표용: 가짜 계좌를 초기화했다면 그 전 거래는 빼요(지금 계좌와 안 맞는 지난 성적이 섞이지 않게). 기록 자체는 캘린더·이력에 남아 있어요.
async function loadScoringTrades(days) {
  const [list, info] = await Promise.all([loadRecentTrades(days), kvGetJson(RESET_INFO_KEY, {})]);
  const since = (info && info.scoreSince) || 0;
  return list.filter((t) => (t.ts || 0) >= since);
}

// 초기화보다 먼저 계산해 둔 저장본은 쓰지 않아요.
// ms 뒤로 국내 정규장(평일 9:00~15:30)이 잠깐이라도 열렸는지. 휴장일은 열린 것으로 쳐요(한 번 더 계산할 뿐이라 안전).
export function marketOpenedSince(ms, now = Date.now()) {
  for (let d = new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10), i = 0; i < 10; i++, d = isoAddDays(d, 1)) {
    const open = Date.parse(d + 'T09:00:00+09:00'), close = Date.parse(d + 'T15:30:00+09:00');
    if (open > now) return false;
    const w = new Date(d + 'T00:00:00Z').getUTCDay();
    if (w >= 1 && w <= 5 && close > ms) return true;
  }
  return true;
}
async function cacheIsCurrent(cached) {
  if (!cached || !cached.computedAt) return false;
  // 계산한 뒤로 장이 열린 적이 없으면(밤·주말) 결과가 같아서 다시 계산하지 않아요.
  // 장중에는 오늘 계산한 것을 그대로 쓰고, 장이 끝나면 그날 매매까지 넣어 한 번 더 계산해요.
  const beforeClose = kstNowParts().min < 15 * 60 + 30;
  if (marketOpenedSince(cached.computedAt) && !(cached.date === todayKST() && beforeClose)) return false;
  const info = await kvGetJson(RESET_INFO_KEY, {});
  return (cached.computedAt || 0) >= ((info && info.scoreSince) || 0);
}

function accountPct(acct) {
  let posValue = 0;
  Object.values(acct.positions || {}).forEach((p) => {
    posValue += (p.netEvalAmount !== undefined && p.netEvalAmount !== null) ? p.netEvalAmount : (p.costBasis || p.qty * p.avgPrice);
  });
  return acct.startingCash ? ((acct.cash + posValue - acct.startingCash) / acct.startingCash) * 100 : 0;
}

async function buildScorecard() {
  const today = todayKST();
  const [cfgRaw, overrides, customList, experiments, flags, weightsRaw, trades] = await Promise.all([
    kvGetJson(CONFIG_KEY, null), kvGetJson(OVERRIDES_KEY, {}), kvGetJson(CUSTOM_KEY, []),
    kvGetJson(EXPERIMENTS_KEY, []), kvGetJson(FLAGS_KEY, {}), kvGetJson(SCORECARD_WEIGHTS_KEY, null), loadScoringTrades(30)
  ]);
  const cfg = cfgRaw || DEFAULT_CONFIG;
  const weights = normalizeWeights(weightsRaw);
  const names = Object.assign({}, STRATEGY_NAMES);
  customList.forEach((c) => { names[c.id] = c.name; });
  const ids = STRATEGY_IDS.filter((id) => !RETIRED_IDS.includes(id)).concat(customList.map((c) => c.id));

  // 가짜 계좌 수익률(보유 주식은 지금 팔면 남는 금액으로) — 전략 성적 순위와 같은 계산
  // 계좌는 명령 1번으로 한꺼번에 읽어요(전에는 전략마다 차례로 읽어서 느렸어요).
  const loaded = await loadAccounts(ids);
  if (!loaded) throw new Error('KV_READ_FAILED'); // 빈 계좌로 채점해서 저장하지 않게 멈춰요
  const accounts = loaded.accounts;
  const costs = await loadCosts();
  let token = null;
  if (process.env.KIS_APP_KEY && process.env.KIS_APP_SECRET) {
    try { token = await getKisToken(); await attachLivePrices(accounts, token, costs); } catch (e) { token = null; }
  }
  const pctOf = (id) => {
    const a = accounts[id];
    const krPct = accountPct(a.kr), usPct = accountPct(a.us);
    if (US_ONLY_IDS.includes(id)) return usPct; // 안 쓰는 원화 계좌와 평균 내면 수익률이 절반으로 보여요
    return (krPct * a.kr.startingCash + usPct * a.us.startingCash) / (a.kr.startingCash + a.us.startingCash);
  };

  // 산 날·판 날 뒤의 가격을 보려고 국내 종목의 최근 일봉을 가져와요(종목당 한 번, 최대 40종목, 10개씩 동시에).
  const histories = {};
  if (token) {
    const symbols = Array.from(new Set(trades.filter((t) => /^\d{6}$/.test(t.symbol)).map((t) => t.symbol))).slice(0, 40);
    for (let i = 0; i < symbols.length; i += 10) {
      await Promise.all(symbols.slice(i, i + 10).map(async (s) => {
        try { histories[s] = await fetchSymbolHistory(token, s, 50); } catch (e) { histories[s] = []; }
      }));
    }
  }

  const history = await kvGetJson(SCORECARD_HISTORY_KEY, []);
  const weekAgo = history.find((h) => h.date <= kstDateMinus(7));
  const enabledMap = enabledMapOf(cfg);
  const analyze = (id) => scoreStrategy({
    id, trades: trades.filter((t) => (t.strategy || 'momentum') === id), accountPct: pctOf(id),
    experiments: experiments.filter((e) => e.strategyId === id), histories,
    startingCash: { KR: accounts[id].kr.startingCash, US: accounts[id].us.startingCash },
    learnable: isLearnable(id, customList), isDaytrade: horizonOf(id, customList) === 'day'
  });
  // 수익성은 같은 기간 기준선(대조군)의 확정 손익과 비교해요
  const baselineRes = BASELINE_ON ? analyze('baseline') : null;
  const strategies = ids.map((id) => {
    const mine = experiments.filter((e) => e.strategyId === id);
    const custom = customList.find((c) => c.id === id);
    const res = id === 'baseline' && baselineRes ? baselineRes : analyze(id);
    const profit = baselineRes ? scoreProfit(res.analysis, baselineRes.realizedPct, id === 'baseline') : scoreProfit(res.analysis, 0, false, '본전(0%)');
    if (profit) res.cats.profit = profit;
    // 장기 전략은 한 달에 한 번만 움직여서 며칠 단위 채점 항목이 맞지 않아요. 점수를 매기지 않고 수익률로만 봐요.
    const horizon = horizonOf(id, customList);
    if (horizon === 'long') res.cats = {};
    const total = horizon === 'long' ? null : totalOf(res.cats, weights);
    let risk = null;
    if (BASE_RISK[id]) risk = Object.assign({}, BASE_RISK[id], overrides[id] || {});
    const prev = weekAgo && weekAgo.totals ? weekAgo.totals[id] : null;
    return {
      id, name: names[id], horizon, enabled: custom ? custom.enabled !== false : enabledMap[id] !== false,
      total, grade: gradeOf(total), trend: (typeof prev === 'number' && typeof total === 'number') ? total - prev : null,
      cats: res.cats, sells: res.sells, buys: res.buys, confidence: horizon === 'long' ? '판단 전(최소 1년)' : res.confidence, risk,
      flag: flags[id] ? flags[id].note : null,
      lessons: mine.filter((e) => e.status === 'judged').slice(0, 5).map(lessonLine)
    };
  });

  // 시스템 전체 부문: 자동조정이 실제로 배우고 있는지
  const judgedAll = experiments.filter((e) => e.status === 'judged' && e.result);
  const system = {
    judged: judgedAll.length,
    improved: judgedAll.filter((e) => e.result.verdict === 'improved').length,
    worse: judgedAll.filter((e) => e.result.verdict === 'worse').length,
    rolledBack: judgedAll.filter((e) => e.result.rolledBackTo).length,
    running: experiments.filter((e) => e.status === 'running').length
  };

  const data = { date: today, computedAt: Date.now(), weights, categories: CATEGORIES, strategies, system, tradesConsidered: trades.length, priced: !!token };

  // 하루 한 번 종합 점수 기록(점수 변화 그래프·1주 추세용)
  const totals = {};
  strategies.forEach((s) => { totals[s.id] = s.total; });
  const nextHistory = [{ date: today, totals }].concat(history.filter((h) => h.date !== today)).slice(0, 120);
  await Promise.all([kvSetJson(SCORECARD_CACHE_KEY, data), kvSetJson(SCORECARD_HISTORY_KEY, nextHistory)]);
  return data;
}

function isLearnable(id, customList) {
  return !WEIGHT_BASED_IDS.includes(id) && !OWN_SETTINGS_IDS.includes(id) && id !== 'baseline' && !customList.find((c) => c.id === id);
}

// ---- 전략 상세 성적표: 기간(7·30·90일·전체) 선택, 부문별 세부 지표 + 기준선 같은 지표, 개선 가이드, 나눠 보기 ----
// 계산이 무거워서(시세 조회) 전략·기간마다 하루 한 번 계산해 저장해 두고 다시 써요. ?refresh=1이면 새로 계산.
const DETAIL_PERIODS = { '7': 7, '30': 30, '90': 90, all: 120 };

async function buildScorecardDetail(id, period) {
  const days = DETAIL_PERIODS[period] || 30;
  const [cfgRaw, overrides, customList, experiments, flags, weightsRaw, trades] = await Promise.all([
    kvGetJson(CONFIG_KEY, null), kvGetJson(OVERRIDES_KEY, {}), kvGetJson(CUSTOM_KEY, []),
    kvGetJson(EXPERIMENTS_KEY, []), kvGetJson(FLAGS_KEY, {}), kvGetJson(SCORECARD_WEIGHTS_KEY, null), loadScoringTrades(days)
  ]);
  const cfg = cfgRaw || DEFAULT_CONFIG;
  const names = Object.assign({}, STRATEGY_NAMES);
  customList.forEach((c) => { names[c.id] = c.name; });
  if (!names[id]) return null;
  const weights = normalizeWeights(weightsRaw);

  const accounts = {};
  for (const sid of (BASELINE_ON ? [id, 'baseline'] : [id])) {
    const [kr, us] = await Promise.all([loadAccount(sid, 'KR'), loadAccount(sid, 'US')]);
    accounts[sid] = { kr, us };
  }
  const costs = await loadCosts();
  let token = null;
  if (process.env.KIS_APP_KEY && process.env.KIS_APP_SECRET) {
    try { token = await getKisToken(); await attachLivePrices(accounts, token, costs); } catch (e) { token = null; }
  }
  const pctOf = (sid) => {
    const a = accounts[sid];
    if (US_ONLY_IDS.includes(sid)) return accountPct(a.us);
    return (accountPct(a.kr) * a.kr.startingCash + accountPct(a.us) * a.us.startingCash) / (a.kr.startingCash + a.us.startingCash);
  };
  const mineTrades = trades.filter((t) => (t.strategy || 'momentum') === id);
  const baseTrades = trades.filter((t) => t.strategy === 'baseline');

  // 산 뒤·판 뒤 가격(1·3·5거래일)을 보려고 국내 종목 일봉을 가져와요(이 전략 우선, 최대 40종목, 5개씩 동시에)
  const histories = {};
  if (token) {
    const symbols = Array.from(new Set(mineTrades.concat(baseTrades).filter((t) => /^\d{6}$/.test(t.symbol)).map((t) => t.symbol))).slice(0, 40);
    for (let i = 0; i < symbols.length; i += 5) {
      await Promise.all(symbols.slice(i, i + 5).map(async (s) => {
        try { histories[s] = await fetchSymbolHistory(token, s, days + 20); } catch (e) { histories[s] = []; }
      }));
    }
  }

  const run = (sid, list) => scoreStrategy({
    id: sid, trades: list, accountPct: pctOf(sid), experiments: experiments.filter((e) => e.strategyId === sid), histories,
    startingCash: { KR: accounts[sid].kr.startingCash, US: accounts[sid].us.startingCash },
    learnable: isLearnable(sid, customList), isDaytrade: horizonOf(sid, customList) === 'day'
  });
  const base = BASELINE_ON ? run('baseline', baseTrades) : null;
  const mine = id === 'baseline' && base ? base : run(id, mineTrades);
  const profit = base ? scoreProfit(mine.analysis, base.realizedPct, id === 'baseline') : scoreProfit(mine.analysis, 0, false, '본전(0%)');
  if (profit) mine.cats.profit = profit;
  if (base) {
    const baseProfit = scoreProfit(base.analysis, base.realizedPct, true);
    if (baseProfit) base.cats.profit = baseProfit;
  }

  // 세부 지표마다 기준선의 같은 지표를 붙여요(괄호 속 날짜·건수는 빼고 이름으로 짝지음)
  const keyOf = (label) => label.replace(/\(.*?\)/g, '').trim();
  const metrics = {};
  Object.keys(mine.analysis.metrics).forEach((cat) => {
    metrics[cat] = mine.analysis.metrics[cat].map((m) => {
      const b = base ? (base.analysis.metrics[cat] || []).find((x) => keyOf(x.label) === keyOf(m.label)) : null;
      return Object.assign({}, m, { baseline: b && id !== 'baseline' ? b.value : null });
    });
  });

  const total = totalOf(mine.cats, weights);
  let risk = null;
  if (BASE_RISK[id]) risk = Object.assign({}, BASE_RISK[id], overrides[id] || {});
  if (flags[id]) mine.analysis.guides.unshift({ cat: 'entry', level: 'bad', text: '⚠️ ' + flags[id].note });

  return {
    id, name: names[id], period, days, date: todayKST(), computedAt: Date.now(), priced: !!token,
    total, grade: gradeOf(total), cats: mine.cats, baselineCats: base ? base.cats : null, baselineTotal: base ? totalOf(base.cats, weights) : null,
    metrics, guides: mine.analysis.guides, breakdowns: mine.analysis.breakdowns,
    sells: mine.sells, buys: mine.buys, confidence: mine.confidence, risk,
    lessons: experiments.filter((e) => e.strategyId === id && e.status === 'judged').slice(0, 8).map(lessonLine),
    categories: CATEGORIES, weights
  };
}

async function handleScorecardDetail(req, res) {
  const id = String(req.query.strategy || '');
  const period = DETAIL_PERIODS[String(req.query.period)] ? String(req.query.period) : '30';
  try {
    const key = SCORECARD_DETAIL_PREFIX + id + ':' + period;
    const cached = await kvGetJson(key, null);
    if ((await cacheIsCurrent(cached)) && req.query.refresh !== '1') { res.status(200).json(cached); return; }
    const data = await buildScorecardDetail(id, period);
    if (!data) { res.status(404).json({ error: '그런 전략이 없어요.' }); return; }
    await kvSetJson(key, data);
    res.status(200).json(data);
  } catch (e) {
    console.error('auto-trade-status.js(scorecard-detail) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

async function handleScorecard(req, res) {
  try {
    const cached = await kvGetJson(SCORECARD_CACHE_KEY, null);
    const data = ((await cacheIsCurrent(cached)) && req.query.refresh !== '1') ? cached : await buildScorecard();
    const [history, deepEval, pickReport] = await Promise.all([
      kvGetJson(SCORECARD_HISTORY_KEY, []), kvGetJson(DEEPEVAL_LATEST_KEY, null), kvGetJson(PICK_REPORT_KEY, null)
    ]);
    res.status(200).json(Object.assign({}, data, { categories: CATEGORIES, history: history.slice(0, 60).reverse(), deepEval, pickReport }));
  } catch (e) {
    console.error('auto-trade-status.js(scorecard) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

async function handleScorecardWeights(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST만 지원합니다.' }); return; }
  const uid = await requireUid(req, res);
  if (!uid) return;
  const weights = normalizeWeights(readBody(req).weights);
  await kvSetJson(SCORECARD_WEIGHTS_KEY, weights);
  await kvCommand(['DEL', SCORECARD_CACHE_KEY]); // 가중치가 바뀌었으니 다음에 새로 계산
  res.status(200).json({ ok: true, weights });
}

// 실행: 화면 버튼(로그인 필요, POST) 또는 외부 스케줄러(GET ?auto=1&key=자동매매_시크릿키, 주 1회 권장)
// 자동 실행은 마지막 평가 후 6일이 안 지났으면 건너뛰어요(스케줄러를 더 자주 걸어도 비용이 안 늘게).
async function handleDeepEval(req, res) {
  const isAuto = req.query.auto === '1';
  if (req.method === 'GET' && !isAuto) {
    const [latest, history] = await Promise.all([kvGetJson(DEEPEVAL_LATEST_KEY, null), kvGetJson(DEEPEVAL_HISTORY_KEY, [])]);
    res.status(200).json({ latest, history });
    return;
  }
  if (isAuto) {
    if (!process.env.AUTO_TRADE_SECRET || req.query.key !== process.env.AUTO_TRADE_SECRET) { res.status(401).json({ error: '인증 키가 올바르지 않습니다.' }); return; }
    const latest = await kvGetJson(DEEPEVAL_LATEST_KEY, null);
    if (latest && Date.now() - latest.at < 6 * 86400000) { res.status(200).json({ skipped: true, reason: 'recent', lastAt: latest.at }); return; }
  } else {
    const uid = await requireUid(req, res);
    if (!uid) return;
  }
  try {
    const cached = await kvGetJson(SCORECARD_CACHE_KEY, null);
    const scorecard = (await cacheIsCurrent(cached)) ? cached : await buildScorecard();
    const [pickReport, regimeCache] = await Promise.all([kvGetJson(PICK_REPORT_KEY, null), kvGetJson('autotrade:regime:cache', null)]);
    const result = await runDeepEval({ scorecard, pickReport, regimeLabel: regimeCache ? regimeCache.label : null, today: todayKST() });
    if (!result.ok) { res.status(502).json({ error: 'AI 심층 평가를 만들지 못했어요. ' + result.message, reason: result.reason }); return; }
    res.status(200).json({ ok: true, latest: result.report });
  } catch (e) {
    console.error('auto-trade-status.js(deep-eval) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

/* ==================== action=pick-config (종목 고르기 기준) ====================
   기준은 자동매매 설정(cfg.screen)에 저장해요. 기준이 바뀌면 저장해 둔 고르기 결과를 지워서 다음 실행 때 새 기준으로 고르게 해요. */
async function handlePickConfig(req, res) {
  if (req.method === 'GET') {
    const [cfg, last] = await Promise.all([kvGetJson(CONFIG_KEY, null), kvGetJson(SCREEN_CACHE_KEY, null)]);
    res.status(200).json({ screen: normalizeScreen(cfg && cfg.screen), defaults: DEFAULT_SCREEN, last });
    return;
  }
  if (req.method !== 'POST') { res.status(405).json({ error: 'GET 또는 POST만 지원합니다.' }); return; }
  const uid = await requireUid(req, res);
  if (!uid) return;
  const cfg = (await kvGetJson(CONFIG_KEY, null)) || Object.assign({}, DEFAULT_CONFIG);
  cfg.screen = normalizeScreen(readBody(req).screen);
  cfg.updatedAt = Date.now();
  await kvSetJson(CONFIG_KEY, cfg);
  await kvCommand(['DEL', SCREEN_CACHE_KEY]);
  res.status(200).json({ ok: true, screen: cfg.screen });
}

/* ==================== action=chat (AI 전략 상담) ====================
   로그인한 본인만, 하루 CHAT_DAILY_LIMIT번까지. 대화 엔진은 _chat.js, 여기는 AI가 쓰는 도구들을 실제로 실행해요.
   AI는 설정을 직접 바꿀 수 없고 propose_change로 "제안"만 해요 → 화면의 제안 카드에서 사용자가 [적용]을 눌러야 저장돼요. */
const CHAT_DAILY_LIMIT = 30;

const CHAT_TOOLS = [
  { name: 'get_overview', description: '모든 전략의 지금 상태(켜짐 여부, 숫자 설정, 가짜 계좌 수익률, 실험 진행 상황, 경고)를 가져온다. 전략에 대한 질문이면 보통 이것부터 부른다.',
    input_schema: { type: 'object', properties: {} } },
  { name: 'get_trades', description: '최근 매매 기록(최대 60일)을 가져온다. 전략·종류(sell=판 것, buy=산 것)·기간으로 거를 수 있다.',
    input_schema: { type: 'object', properties: {
      strategyId: { type: 'string', description: '전략 id. 비우면 전체' }, days: { type: 'integer', minimum: 1, maximum: 60 },
      side: { type: 'string', enum: ['sell', 'buy', 'all'] }, limit: { type: 'integer', minimum: 1, maximum: 150 } } } },
  { name: 'get_changes', description: '전략 설정이 언제·왜·어떻게 바뀌었는지(변경 이력)를 가져온다.',
    input_schema: { type: 'object', properties: { strategyId: { type: 'string' }, limit: { type: 'integer', minimum: 1, maximum: 50 } } } },
  { name: 'get_experiments', description: '자동조정 실험 기록(가설, 채점 결과, 배운 것)을 가져온다.',
    input_schema: { type: 'object', properties: { strategyId: { type: 'string' } } } },
  { name: 'get_scorecard', description: '전략별 채점표(수익성·안정성·승률손익비·매수 정확도·매도 타이밍·비용 효율·학습 7개 부문 점수와 근거, 종합 등급)를 가져온다.',
    input_schema: { type: 'object', properties: {} } },
  { name: 'get_scorecard_detail', description: '전략 하나의 상세 성적표를 가져온다: 부문별 세부 지표(기준선 같은 지표와 비교), 개선 가이드(원인 거래 포함), 종목·월·주·시장 상황·시간대별 성적. "왜 ○○ 점수가 낮아?" 같은 질문에 쓴다.',
    input_schema: { type: 'object', properties: { strategyId: { type: 'string' }, period: { type: 'string', enum: ['7', '30', '90', 'all'] } }, required: ['strategyId'] } },
  { name: 'get_calendar', description: '한 달의 날짜별 손익 요약(전략별 포함)을 가져온다.',
    input_schema: { type: 'object', properties: { month: { type: 'string', description: 'YYYY-MM' } }, required: ['month'] } },
  { name: 'get_pick_report', description: '종목 고르기 성적표(고른 종목·걸러낸 종목의 3거래일 뒤 결과, 상태별 교훈)를 가져온다.',
    input_schema: { type: 'object', properties: {} } },
  { name: 'get_deep_eval', description: '가장 최근의 주간 AI 심층 평가서를 가져온다.', input_schema: { type: 'object', properties: {} } },
  { name: 'get_settings', description: '데이트레이딩 설정, 매매 비용(수수료·세금) 설정, 이번 달 AI 사용량을 가져온다.', input_schema: { type: 'object', properties: {} } },
  { name: 'propose_change', description: '전략 설정 변경을 "제안"한다. 바로 적용되지 않고 사용자 화면에 제안 카드로 뜨며, 사용자가 [적용]을 눌러야 바뀐다. ' +
      'type=risk: 내장 전략의 손절·익절·비중·하루 횟수(기준선·진화형·시장적응형·데이트레이딩·커스텀은 불가). type=daytrade: 데이트레이딩 설정 일부. type=toggle: 전략 켜기/끄기.',
    input_schema: { type: 'object', properties: {
      type: { type: 'string', enum: ['risk', 'daytrade', 'toggle'] }, strategyId: { type: 'string' },
      values: { type: 'object', description: 'risk: {stopLossPct, takeProfitPct, positionPct, maxTradesPerDay} 중 바꿀 것 / daytrade: {buyStart:"HH:MM", stopLossPct, ...} 중 바꿀 것 / toggle: {enabled: true|false}' },
      reason: { type: 'string', description: '왜 이렇게 바꾸자고 하는지, 숫자 근거 포함 1~2문장' } }, required: ['type', 'values', 'reason'] } },
  { name: 'show_chart', description: '사용자 화면의 대화창에 그래프를 그린다. 데이터를 보여달라고 하거나 비교가 필요할 때 쓴다. 그린 뒤 글로 핵심만 요약한다.',
    input_schema: { type: 'object', properties: {
      chartType: { type: 'string', enum: ['bar', 'line', 'pie'] }, title: { type: 'string' },
      labels: { type: 'array', items: { type: 'string' } },
      datasets: { type: 'array', items: { type: 'object', properties: { label: { type: 'string' }, data: { type: 'array', items: { type: 'number' } } }, required: ['label', 'data'] } } },
      required: ['chartType', 'title', 'labels', 'datasets'] } },
  { name: 'show_table', description: '사용자 화면의 대화창에 표를 그린다.',
    input_schema: { type: 'object', properties: {
      title: { type: 'string' }, columns: { type: 'array', items: { type: 'string' } },
      rows: { type: 'array', items: { type: 'array', items: { type: ['string', 'number', 'null'] } } } },
      required: ['title', 'columns', 'rows'] } }
];

function chatSystemPrompt(today) {
  return `너는 LEDGER 사이트의 "AI 전략 상담"이야. 오늘은 ${today}야.
사용자는 투자 초보이고, 이 사이트는 가짜 돈 1천만원 하나를 여러 자동매매 전략이 함께 쓰는 시뮬레이션이야(실제 주문 없음).
- 답하기 전에 도구로 실제 데이터를 확인하고, 숫자 근거를 들어 중학생도 알 수 있는 쉬운 한국어로 짧게 답해. 모르는 건 지어내지 마.
- 데이터를 보여달라고 하거나 비교가 도움이 되면 show_chart / show_table로 그래프·표를 그리고, 글로는 핵심만 요약해.
- 설정을 바꾸자는 요청에는 propose_change로 "제안"만 해. 너는 직접 바꿀 수 없어. 사용자가 화면의 [적용] 버튼을 눌러야 바뀐다고 말하고, 이미 바꿨다고 말하지 마.
- 기준선(baseline)은 사용자가 뺀 전략이라 다루지 마. 거래가 10건 미만이면 결론을 조심스럽게 말해.
- 새 매수 규칙(예: RSI 조건 추가), 새 지표, 새 화면 기능처럼 코드가 바뀌어야 하는 요청이면 "코드 수정이 필요해요"라고 말하고,
  개발자(Claude Code)에게 그대로 전달할 "개발 요청서"를 \`\`\` 블록 안에 정리해 줘: 무엇을 / 왜(데이터 근거) / 어떻게 확인할지.
- 실제 돈으로 어떤 주식을 사거나 팔라는 개인 맞춤 투자 조언은 하지 마. 이 시뮬레이션 안의 전략 설계 이야기만 해.`;
}

function compactTrade(t) {
  return { date: t.date, time: t.ts ? new Date(t.ts + 9 * 3600000).toISOString().slice(11, 16) : null, strategy: t.strategy || 'momentum', market: t.market,
    symbol: t.symbol, name: t.name, side: t.side, qty: t.qty, price: t.price, pnlPct: t.pnlPct, pnlAmount: t.pnlAmount, fee: t.fee,
    entryChangePct: t.entryChangePct, reason: t.aiReason || t.reason };
}

async function handleChat(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST만 지원합니다.' }); return; }
  const uid = await requireUid(req, res);
  if (!uid) return;
  const body = readBody(req);
  const history = (Array.isArray(body.messages) ? body.messages : [])
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .slice(-20);
  if (!history.length || history[history.length - 1].role !== 'user') { res.status(400).json({ error: '보낼 메시지가 없어요.' }); return; }
  while (history.length && history[0].role !== 'user') history.shift(); // 대화는 사용자 말로 시작해야 해요

  const today = todayKST();
  const countKey = 'chat:count:' + today;
  const used = Number(await kvCommand(['INCR', countKey])) || 1;
  if (used === 1) await kvCommand(['EXPIRE', countKey, '172800']);
  if (used > CHAT_DAILY_LIMIT) { res.status(429).json({ error: `오늘 AI 상담 횟수(${CHAT_DAILY_LIMIT}번)를 다 썼어요. 내일 다시 이용해 주세요.` }); return; }

  const proposals = [];
  const visuals = [];
  const editable = STRATEGY_IDS.filter((id) => !WEIGHT_BASED_IDS.includes(id) && !OWN_SETTINGS_IDS.includes(id) && id !== 'baseline');

  async function execTool(name, input) {
    if (name === 'get_overview') {
      const list = await buildStrategyList();
      const out = [];
      const all = (await loadAccounts(list.map((s) => s.id))) || { accounts: {} };
      for (const s of list) {
        const { kr, us } = all.accounts[s.id] || { kr: { positions: {}, cash: 0, startingCash: 1 }, us: { positions: {}, cash: 0, startingCash: 1 } };
        out.push({ id: s.id, name: s.name, kind: s.kind, enabled: s.enabled, hidden: s.hidden, risk: s.risk,
          krReturnPct: Math.round(accountPct(kr) * 100) / 100, usReturnPct: Math.round(accountPct(us) * 100) / 100,
          holdings: Object.keys(kr.positions || {}).length + Object.keys(us.positions || {}).length,
          learning: s.learning ? { active: s.learning.active ? { status: s.learning.active.status, progress: `${s.learning.active.sampleCount}/${s.learning.active.needed}`, hypothesis: s.learning.active.hypothesis || null } : null,
            lastVerdict: s.learning.lastJudged ? s.learning.lastJudged.verdictText : null, flag: s.learning.flag ? s.learning.flag.note : null } : null });
      }
      return { note: '모든 전략이 1천만원 지갑 하나를 함께 써요. 전략 수익률은 그 전략이 번 돈을 1천만원으로 나눈 몫이고, 보유 주식을 산 가격 기준으로 계산한 근사치. usWallet은 미국 전략만 쓰는 달러 계좌(단위: 달러)로 국내 지갑과 따로예요', usWallet: usWalletSummary(all.accounts), wallet: walletSummary(all.accounts, await kvGetJson(WALLET_KEY, null)), strategies: out };
    }
    if (name === 'get_trades') {
      const days = Math.max(1, Math.min(60, Number(input.days) || 14));
      let list = (await loadRecentTrades(days)).sort((a, b) => b.ts - a.ts);
      if (input.strategyId) list = list.filter((t) => (t.strategy || 'momentum') === input.strategyId);
      if (input.side === 'sell') list = list.filter((t) => isSellSide(t.side));
      if (input.side === 'buy') list = list.filter((t) => t.side === 'BUY');
      return { total: list.length, trades: list.slice(0, Math.max(1, Math.min(150, Number(input.limit) || 60))).map(compactTrade) };
    }
    if (name === 'get_changes') {
      let list = await kvGetJson(CHANGES_KEY, []);
      if (input.strategyId) list = list.filter((c) => c.strategyId === input.strategyId);
      return { changes: list.slice(0, Math.min(50, Number(input.limit) || 20)).map((c) => ({ date: c.date, strategy: c.strategyName, source: c.source,
        why: String(c.diagnosis || '').slice(0, 300), before: c.before || c.beforeDescription || null, after: c.after || c.afterDescription || null })) };
    }
    if (name === 'get_experiments') {
      let list = await kvGetJson(EXPERIMENTS_KEY, []);
      if (input.strategyId) list = list.filter((e) => e.strategyId === input.strategyId);
      return { experiments: list.slice(0, 30).map(slimExperiment) };
    }
    if (name === 'get_scorecard') {
      const cached = await kvGetJson(SCORECARD_CACHE_KEY, null);
      const sc = (await cacheIsCurrent(cached)) ? cached : await buildScorecard();
      return { date: sc.date, strategies: sc.strategies.map((s) => ({ id: s.id, name: s.name, total: s.total, grade: s.grade, confidence: s.confidence, trend: s.trend, cats: s.cats })), system: sc.system };
    }
    if (name === 'get_scorecard_detail') {
      const period = DETAIL_PERIODS[String(input.period)] ? String(input.period) : '30';
      const key = SCORECARD_DETAIL_PREFIX + input.strategyId + ':' + period;
      const cached = await kvGetJson(key, null);
      const d = (await cacheIsCurrent(cached)) ? cached : await buildScorecardDetail(String(input.strategyId), period);
      if (!d) return { error: '그런 전략이 없어요.' };
      if (d !== cached) await kvSetJson(key, d);
      return { name: d.name, period: d.period, total: d.total, grade: d.grade, confidence: d.confidence, cats: d.cats, baselineCats: d.baselineCats,
        metrics: d.metrics, guides: d.guides.map((g) => ({ cat: g.cat, text: g.text, trades: (g.trades || []).slice(0, 8) })), breakdowns: d.breakdowns };
    }
    if (name === 'get_calendar') {
      const month = /^\d{4}-\d{2}$/.test(String(input.month)) ? input.month : today.slice(0, 7);
      return { month, days: await kvGetJson(DAILY_KEY_PREFIX + month, {}) };
    }
    if (name === 'get_pick_report') return (await kvGetJson(PICK_REPORT_KEY, null)) || { summary: '아직 채점된 고르기 기록이 없어요.' };
    if (name === 'get_deep_eval') {
      const d = await kvGetJson(DEEPEVAL_LATEST_KEY, null);
      return d ? { date: d.date, report: d.report || d.rawText } : { note: '아직 받은 심층 평가서가 없어요.' };
    }
    if (name === 'get_settings') {
      const cfg = (await kvGetJson(CONFIG_KEY, null)) || DEFAULT_CONFIG;
      const usage = await loadAiUsage();
      return { daytrade: normalizeDaytrade(cfg.daytrade), costs: await loadCosts(), aiUsageThisMonthUsd: Math.round(usage.totalUsd * 1000) / 1000 };
    }
    if (name === 'propose_change') {
      const values = input.values || {};
      const reason = String(input.reason || '').slice(0, 300);
      const list = await buildStrategyList();
      if (input.type === 'toggle') {
        const s = list.find((x) => x.id === input.strategyId);
        if (!s) return { error: '그런 전략이 없어요.' };
        if (typeof values.enabled !== 'boolean') return { error: 'values.enabled는 true/false여야 해요.' };
        proposals.push({ id: 'p' + (proposals.length + 1), type: 'toggle', strategyId: s.id, strategyName: s.name, before: { enabled: s.enabled }, after: { enabled: values.enabled }, reason });
        return { ok: true, note: '사용자 화면에 제안 카드로 보여줬어요. 사용자가 [적용]을 눌러야 바뀌어요.' };
      }
      if (input.type === 'daytrade') {
        const cfg = (await kvGetJson(CONFIG_KEY, null)) || DEFAULT_CONFIG;
        const before = normalizeDaytrade(cfg.daytrade);
        const after = normalizeDaytrade(Object.assign({}, before, values));
        if (JSON.stringify(before) === JSON.stringify(after)) return { error: '바뀌는 값이 없어요(허용 범위 밖의 값은 자동으로 맞춰져요).' };
        proposals.push({ id: 'p' + (proposals.length + 1), type: 'daytrade', strategyId: 'daytrade', strategyName: STRATEGY_NAMES.daytrade, before, after, reason });
        return { ok: true, applied: false, after, note: '사용자 화면에 제안 카드로 보여줬어요. 사용자가 [적용]을 눌러야 바뀌어요.' };
      }
      if (input.type === 'risk') {
        if (!editable.includes(input.strategyId)) return { error: '이 전략은 숫자를 바꿀 수 없어요(기준선·진화형·시장적응형은 불가, 데이트레이딩은 type=daytrade 사용).' };
        const s = list.find((x) => x.id === input.strategyId);
        const before = s.risk;
        const after = clipRisk(Object.assign({}, before, values), before);
        if (JSON.stringify(before) === JSON.stringify(after)) return { error: '바뀌는 값이 없어요.' };
        proposals.push({ id: 'p' + (proposals.length + 1), type: 'risk', strategyId: s.id, strategyName: s.name, before, after, reason });
        return { ok: true, applied: false, after, note: '사용자 화면에 제안 카드로 보여줬어요. 사용자가 [적용]을 눌러야 바뀌어요(바꾸면 진행 중이던 실험은 중단돼요).' };
      }
      return { error: 'type은 risk, daytrade, toggle 중 하나예요.' };
    }
    if (name === 'show_chart') {
      if (visuals.length >= 4) return { error: '한 답에 그래프·표는 4개까지예요.' };
      const labels = (input.labels || []).slice(0, 60).map(String);
      const datasets = (input.datasets || []).slice(0, 8).map((d) => ({ label: String(d.label || ''), data: (d.data || []).slice(0, 60).map((v) => (Number.isFinite(Number(v)) ? Number(v) : null)) }));
      visuals.push({ kind: 'chart', chartType: ['bar', 'line', 'pie'].includes(input.chartType) ? input.chartType : 'bar', title: String(input.title || ''), labels, datasets });
      return { ok: true, note: '그래프를 그렸어요. 글로는 핵심만 요약하세요.' };
    }
    if (name === 'show_table') {
      if (visuals.length >= 4) return { error: '한 답에 그래프·표는 4개까지예요.' };
      visuals.push({ kind: 'table', title: String(input.title || ''), columns: (input.columns || []).slice(0, 10).map(String),
        rows: (input.rows || []).slice(0, 50).map((r) => (Array.isArray(r) ? r.slice(0, 10) : [])) });
      return { ok: true, note: '표를 그렸어요.' };
    }
    return { error: '모르는 도구예요: ' + name };
  }

  try {
    const result = await runChat({ system: chatSystemPrompt(today), history, tools: CHAT_TOOLS, execTool });
    if (!result.ok) { res.status(502).json({ error: 'AI 상담을 하지 못했어요. ' + result.message, reason: result.reason }); return; }
    res.status(200).json({ reply: result.text, proposals, visuals, costUsd: result.costUsd, usedToday: used, dailyLimit: CHAT_DAILY_LIMIT });
  } catch (e) {
    console.error('auto-trade-status.js(chat) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

/* ==================== action=daytrade-config (데이트레이딩 설정) ====================
   GET : 현재 설정(없으면 기본값) + 기본값(화면의 "기본값으로" 버튼용)
   POST: 로그인한 본인만 저장. body: { daytrade } 또는 { reset: true }
   자동매매 설정(CONFIG_KEY) 안의 daytrade 칸에만 저장하고, 다른 설정은 건드리지 않습니다.
   바뀐 내용은 "전략 변경 이력"에도 남겨서, 설정을 바꾼 뒤 성과가 어땠는지 비교할 수 있게 합니다. */
async function handleDaytradeConfig(req, res) {
  if (req.method === 'GET') {
    const cfg = await kvGetJson(CONFIG_KEY, null);
    res.status(200).json({ daytrade: normalizeDaytrade(cfg && cfg.daytrade), defaults: DEFAULT_DAYTRADE });
    return;
  }
  if (req.method !== 'POST') {
    res.status(405).json({ error: 'GET 또는 POST만 지원합니다.' });
    return;
  }
  const uid = await requireUid(req, res);
  if (!uid) return;
  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  body = body || {};

  try {
    const cfg = (await kvGetJson(CONFIG_KEY, null)) || Object.assign({}, DEFAULT_CONFIG);
    const before = normalizeDaytrade(cfg.daytrade);
    const after = body.reset ? normalizeDaytrade(DEFAULT_DAYTRADE) : normalizeDaytrade(body.daytrade);
    cfg.daytrade = after;
    cfg.updatedAt = Date.now();
    const ok = await kvSetJson(CONFIG_KEY, cfg);
    if (!ok) {
      res.status(500).json({ error: '설정 저장에 실패했습니다.' });
      return;
    }

    if (JSON.stringify(before) !== JSON.stringify(after)) {
      const changes = await kvGetJson(CHANGES_KEY, []);
      changes.unshift({
        id: Date.now() + '-daytrade',
        ts: Date.now(), date: todayKST(),
        strategyId: 'daytrade', strategyName: STRATEGY_NAMES.daytrade,
        source: body.source === 'chat' ? 'chat' : 'manual',
        diagnosis: body.source === 'chat'
          ? 'AI 상담에서 제안하고 사용자가 적용했어요. ' + String(body.note || '').slice(0, 300)
          : (body.reset ? '사용자가 데이트레이딩 설정을 기본값으로 되돌렸습니다.' : '사용자가 데이트레이딩 설정을 직접 수정했습니다.'),
        statsAtChange: null,
        beforeDescription: describeDaytrade(before),
        afterDescription: describeDaytrade(after)
      });
      if (changes.length > MAX_CHANGES) changes.length = MAX_CHANGES;
      await kvSetJson(CHANGES_KEY, changes);
    }

    res.status(200).json({ ok: true, daytrade: after });
  } catch (e) {
    console.error('auto-trade-status.js(daytrade-config) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

/* ==================== action=custom (커스텀 전략 추가/수정/삭제) ====================
   전략연구실의 "진화형 탐색" 결과를 사용자가 이름을 붙여 저장해둔, 가중치 기반 커스텀 전략 목록입니다.
   기존 8개 내장 전략과 달리 완전히 추가/수정/삭제가 가능합니다(단, 매수 로직이 가중치 점수 방식으로
   고정되어 있어 국내 종목만 지원 — "진화형(자동탐색)"과 같은 구조). */

async function handleCustom(req, res) {
  if (req.method === 'GET') {
    const list = await kvGetJson(CUSTOM_KEY, []);
    res.status(200).json({ strategies: list });
    return;
  }

  if (req.method !== 'POST') {
    res.status(405).json({ error: '허용되지 않은 메서드입니다.' });
    return;
  }

  const uid = await requireUid(req, res);
  if (!uid) return;

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  body = body || {};
  const op = body.op || 'save';

  try {
    const list = await kvGetJson(CUSTOM_KEY, []);

    // 조립한 전략 저장(새로 만들기 / id가 있으면 고치기). 백테스트와 실제 매매가 같은 규칙(_rules.js)을 써요.
    if (op === 'save-rule') {
      const nr = normalizeRule(body.rule);
      if (nr.error) { res.status(400).json({ error: nr.error }); return; }
      const existing = body.id ? list.find((s) => s.id === body.id && s.type === 'rule') : null;
      const id = existing ? existing.id : 'custom-rule-' + Date.now();
      const entry = Object.assign({ id, enabled: true, createdAt: Date.now() }, existing ? { enabled: existing.enabled, createdAt: existing.createdAt } : {}, nr.rule, { updatedAt: Date.now() });
      const next = existing ? list.map((s) => (s.id === id ? entry : s)) : [entry].concat(list);
      if (next.length > 20) { res.status(400).json({ error: '커스텀 전략은 20개까지예요. 안 쓰는 전략을 지워 주세요.' }); return; }
      await kvSetJson(CUSTOM_KEY, next);
      const changes = await kvGetJson(CHANGES_KEY, []);
      changes.unshift({
        id: Date.now() + '-rule-' + id, ts: Date.now(), date: todayKST(), strategyId: id, strategyName: entry.name, source: 'manual',
        diagnosis: existing ? '조립한 전략의 규칙을 고쳤어요. 이미 들고 있는 종목은 산 때의 방법을 따라요.' : '전략연구실 "전략 조립"으로 새 전략을 만들어 가상계좌 자동매매에 올렸어요.',
        statsAtChange: null, beforeDescription: existing ? describeRule(normalizeRule(existing).rule || nr.rule) : null, afterDescription: describeRule(nr.rule)
      });
      if (changes.length > MAX_CHANGES) changes.length = MAX_CHANGES;
      await kvSetJson(CHANGES_KEY, changes);
      res.status(200).json({ ok: true, strategy: entry, strategies: next });
      return;
    }

    if (op === 'save') {
      const name = String(body.name || '').trim().slice(0, 40);
      if (!name) { res.status(400).json({ error: '전략 이름을 입력해주세요.' }); return; }
      if (!body.weights || typeof body.buyThreshold !== 'number') {
        res.status(400).json({ error: '저장할 전략 데이터(weights/buyThreshold)가 올바르지 않습니다.' });
        return;
      }
      const entry = {
        id: 'custom-' + Date.now(),
        name,
        weights: body.weights,
        buyThreshold: body.buyThreshold,
        exit: body.exit || {},
        sizing: body.sizing || {},
        horizon: normalizeHorizon(body.horizon),
        enabled: true,
        createdAt: Date.now()
      };
      list.unshift(entry);
      if (list.length > 20) list.length = 20; // 너무 많아지면 매 실행마다 종목별 팩터 계산이 느려지므로 상한
      await kvSetJson(CUSTOM_KEY, list);
      res.status(200).json({ ok: true, strategy: entry, strategies: list });
      return;
    }

    if (op === 'toggle') {
      const id = body.id;
      const item = list.find((s) => s.id === id);
      if (!item) { res.status(404).json({ error: '해당 전략을 찾을 수 없습니다.' }); return; }
      item.enabled = body.enabled !== false;
      await kvSetJson(CUSTOM_KEY, list);
      res.status(200).json({ ok: true, strategies: list });
      return;
    }

    if (op === 'delete') {
      const id = body.id;
      const next = list.filter((s) => s.id !== id);
      await kvSetJson(CUSTOM_KEY, next);
      // 그 전략이 쌓아둔 가상 현금/보유종목 기록도 같이 정리합니다.
      await Promise.all([
        keepWalletGain(id).then(() => Promise.all([kvCommand(['DEL', `autotrade:strategy:${id}:positions:kr`]), kvCommand(['DEL', `autotrade:strategy:${id}:cash:kr`])])),
        kvCommand(['DEL', `autotrade:strategy:${id}:positions:us`]),
        kvCommand(['DEL', `autotrade:strategy:${id}:cash:us`])
      ]);
      res.status(200).json({ ok: true, strategies: next });
      return;
    }

    res.status(400).json({ error: 'op은 save, toggle, delete 중 하나여야 합니다.' });
  } catch (e) {
    console.error('auto-trade-status.js(custom) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

/* ==================== action=manual-edit (내장 전략 위험 파라미터 수동 수정) ====================
   8개 내장 전략은 매수 로직 자체는 고정이지만, 손절/익절/비중/일일한도는 사용자가 직접 바꿀 수 있습니다.
   (AI가 하루 1회 자동으로 조정하는 것과 같은 저장소(OVERRIDES_KEY)를 쓰기 때문에, 수동으로 바꾼 값도
   그대로 다음 자동매매 실행부터 적용되고, "전략 변경 이력"에도 남습니다.) */

async function handleManualEdit(req, res) {
  if (req.method !== 'POST') {
    res.status(405).json({ error: '허용되지 않은 메서드입니다.' });
    return;
  }
  const uid = await requireUid(req, res);
  if (!uid) return;

  let body = req.body;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch (e) { body = {}; }
  }
  body = body || {};
  const strategyId = body.strategyId;
  const editableIds = STRATEGY_IDS.filter((id) => !WEIGHT_BASED_IDS.includes(id) && !OWN_SETTINGS_IDS.includes(id));
  if (!editableIds.includes(strategyId)) {
    res.status(400).json({ error: '수동 편집은 내장 전략(진화형/시장적응형/데이트레이딩 제외)에만 적용할 수 있습니다. 데이트레이딩은 "데이트레이딩 설정"에서 바꿔주세요.' });
    return;
  }
  if (strategyId === 'baseline') {
    res.status(400).json({ error: '기준선은 다른 전략과 비교하는 "대조군"이라 숫자를 바꿀 수 없어요.' });
    return;
  }
  if (!body.risk || typeof body.risk !== 'object') {
    res.status(400).json({ error: 'risk 값이 필요합니다.' });
    return;
  }

  try {
    const overrides = await kvGetJson(OVERRIDES_KEY, {});
    const before = overrides[strategyId] || null;
    const after = clipRisk(body.risk, before || undefined);

    overrides[strategyId] = Object.assign({}, after, { updatedAt: Date.now() });
    await kvSetJson(OVERRIDES_KEY, overrides);
    // 사람이 직접 숫자를 바꾸면 진행 중인 실험은 공정하게 채점할 수 없어서 "중단됨"으로 닫고, 새 설정으로 다시 관찰을 시작해요.
    const experiments = await kvGetJson(EXPERIMENTS_KEY, []);
    cancelExperimentsFor(experiments, strategyId, '사용자가 숫자를 직접 바꿨어요.');
    await kvSetJson(EXPERIMENTS_KEY, experiments);

    const changes = await kvGetJson(CHANGES_KEY, []);
    changes.unshift({
      id: Date.now() + '-' + strategyId,
      ts: Date.now(), date: todayKST(),
      strategyId, strategyName: STRATEGY_NAMES[strategyId],
      // 사용자가 직접 수정(manual) 또는 AI 상담 제안을 적용(chat) — AI 자동조정(live)/백테스트(backtest)와 구분
      source: body.source === 'chat' ? 'chat' : 'manual',
      diagnosis: body.source === 'chat'
        ? 'AI 상담에서 제안하고 사용자가 적용했어요. ' + String(body.note || '').slice(0, 300)
        : '사용자가 설정 화면에서 직접 위험 파라미터를 수정했습니다.',
      statsAtChange: null,
      before, after
    });
    if (changes.length > MAX_CHANGES) changes.length = MAX_CHANGES;
    await kvSetJson(CHANGES_KEY, changes);

    res.status(200).json({ ok: true, overrides: overrides[strategyId] });
  } catch (e) {
    console.error('auto-trade-status.js(manual-edit) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

/* ==================== action=log ==================== */

// 여러 전략의 계좌(국내·해외)를 저장소 명령 1번으로 함께 읽어요. 예전엔 전략마다 따로 읽어서(약 40번 차례로) 화면이 6~7초 걸렸어요.
// extraKeys를 주면 같은 명령에 같이 읽어서 got에 담아 돌려줘요. 읽기 실패면 null.
async function loadAccounts(ids, extraKeys) {
  const keyOf = {};
  const keys = (extraKeys || []).slice();
  ids.forEach((id) => {
    keyOf[id] = { KR: keysFor(id, 'KR'), US: keysFor(id, 'US') };
    keys.push(keyOf[id].KR.positionsKey, keyOf[id].KR.cashKey, keyOf[id].US.positionsKey, keyOf[id].US.cashKey);
  });
  const got = await kvMGetJson(keys);
  if (!got) return null;
  const acc = (k) => {
    const cash = got[k.cashKey];
    return { positions: got[k.positionsKey] || {}, cash: typeof cash === 'number' ? cash : k.startingCash, startingCash: k.startingCash };
  };
  const accounts = {};
  ids.forEach((id) => { accounts[id] = { kr: acc(keyOf[id].KR), us: acc(keyOf[id].US) }; });
  return { accounts, got };
}

// 내 전략을 지울 때 그 전략이 번 돈·잃은 돈은 지갑에 남겨요(들고 있던 주식은 산 값으로 쳐요). 안 남기면 지갑 돈이 이유 없이 바뀌어요.
async function keepWalletGain(id) {
  const a = await loadAccount(id, 'KR'), w = await kvGetJson(WALLET_KEY, null);
  if (!w) return;
  const held = Object.values(a.positions).reduce((s, p) => s + (p.costBasis || p.qty * p.avgPrice), 0);
  await kvSetJson(WALLET_KEY, Object.assign({}, w, { extra: (w.extra || 0) + a.cash + held - a.startingCash }));
}

async function loadAccount(strategyId, marketKey) {
  const keys = keysFor(strategyId, marketKey);
  const saved = (await kvMGetJson([keys.positionsKey, keys.cashKey])) || {}; // 화면을 열 때마다 계좌 수만큼 호출돼서 명령 1번으로 함께 읽어요
  const cash = saved[keys.cashKey];
  return { positions: saved[keys.positionsKey] || {}, cash: typeof cash === 'number' ? cash : keys.startingCash, startingCash: keys.startingCash };
}

async function fetchDomesticQuote(token, symbol) {
  try {
    const url = `${KIS_BASE}/uapi/domestic-stock/v1/quotations/inquire-price?FID_COND_MRKT_DIV_CODE=J&FID_INPUT_ISCD=${symbol}`;
    const r = await fetchT(url, { headers: kisHeaders(token, 'FHKST01010100') });
    if (!r.ok) return null;
    const data = await r.json();
    if (data.rt_cd !== '0' || !data.output) return null;
    return { price: num(data.output.stck_prpr) };
  } catch (e) {
    return null;
  }
}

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
      if (o && o.last && num(o.last) !== null) return { price: num(o.last) };
    } catch (e) {
      // 다음 거래소 시도
    }
  }
  return null;
}

// 보유 종목의 손익을 "지금 팔면 실제로 남는 돈" 기준으로 계산합니다:
// (현재가×수량 − 예상 매도비용[수수료·거래세·환전]) − (매수금액 + 매수비용)
function fillNetPnl(pos, costs, market, price, digits) {
  const round = (v) => Math.round(v * digits) / digits;
  const basis = positionCostBasis(costs, market, pos);
  const sell = planSell(costs, market, pos.qty, price);
  pos.currentPrice = price;
  pos.evalAmount = round(sell.gross);
  pos.netEvalAmount = round(sell.proceeds);
  pos.costBasis = round(basis);
  pos.unrealizedPnlAmount = round(sell.proceeds - basis);
  pos.unrealizedPnlPct = Math.round(((sell.proceeds - basis) / basis) * 10000) / 100;
}

// 보유 종목에 현재가/평가금액/미실현 손익(%,금액)을 채워 넣습니다. 시세 조회는 종목당 한 번만(캐시 공유).
async function attachLivePrices(strategies, token, costs) {
  const krCache = new Map();
  const usCache = new Map();

  async function getKr(symbol) {
    if (!krCache.has(symbol)) krCache.set(symbol, await fetchDomesticQuote(token, symbol));
    return krCache.get(symbol);
  }
  async function getUs(symbol, excd) {
    if (!usCache.has(symbol)) usCache.set(symbol, await fetchOverseasQuote(token, symbol, excd));
    return usCache.get(symbol);
  }

  // 먼저 서로 다른 종목만 모아 10개씩 동시에 받아요(자동매매 엔진과 같은 속도 — 한투 초당 제한 안). 예전엔 하나씩 차례로 받았어요.
  const krSyms = new Set(), usSyms = new Map();
  Object.values(strategies).forEach((s) => {
    Object.keys(s.kr.positions || {}).forEach((sym) => krSyms.add(sym));
    Object.entries(s.us.positions || {}).forEach(([sym, p]) => { if (!usSyms.has(sym)) usSyms.set(sym, p && p.excd); });
  });
  const krList = Array.from(krSyms);
  for (let i = 0; i < krList.length; i += 10) await Promise.all(krList.slice(i, i + 10).map((sym) => getKr(sym)));
  const usList = Array.from(usSyms.entries());
  for (let i = 0; i < usList.length; i += 5) await Promise.all(usList.slice(i, i + 5).map(([sym, excd]) => getUs(sym, excd)));
  for (const id of Object.keys(strategies)) {
    const s = strategies[id];
    for (const symbol of Object.keys(s.kr.positions || {})) {
      const q = krCache.get(symbol);
      if (q && q.price !== null) fillNetPnl(s.kr.positions[symbol], costs, 'KR', q.price, 1);
    }
    for (const symbol of Object.keys(s.us.positions || {})) {
      const q = usCache.get(symbol);
      if (q && q.price !== null) fillNetPnl(s.us.positions[symbol], costs, 'US', q.price, 100);
    }
  }
}

/* ==================== action=trades-search (매매 기록 검색) ====================
   매매 기록은 날짜별 장부(autotrade:trades:YYYY-MM-DD, _ledger.js)에 지워지지 않게 쌓여 있어요(전략 초기화로도 안 지워져요).
   기간·전략·종목·구분·결과·사유 글자로 골라 보고, 원인 분석용 숫자(산 순간 상황·보유 시간·최고/최저)까지 같이 돌려줘요.
   query: from, to (YYYY-MM-DD, 최대 186일), strategy, q(종목명·코드), side(buy|sell|win-side|loss-side 또는 매도 종류),
          result(win|loss), text(사유에 들어간 글자), limit(최대 2000) */
const SEARCH_MAX_DAYS = 186;
const WIN_SIDES = ['TAKE_PROFIT', 'PARTIAL_TAKE'];
const LOSS_SIDES_S = ['STOP_LOSS', 'TRAIL_STOP', 'RISK_CUT'];
async function handleTradesSearch(req, res) {
  try {
    const q = req.query || {};
    const isDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(String(s || ''));
    const to = isDate(q.to) ? String(q.to) : todayKST();
    let from = isDate(q.from) ? String(q.from) : new Date(Date.parse(to) - 29 * 86400000).toISOString().slice(0, 10);
    if (from > to) from = to;
    const days = [];
    for (let d = Date.parse(to); d >= Date.parse(from) && days.length < SEARCH_MAX_DAYS; d -= 86400000) days.push(new Date(d).toISOString().slice(0, 10));
    await ensureBackfilled(await kvGetJson(LOG_KEY, []));
    const all = [];
    for (let i = 0; i < days.length; i += 31) {
      const part = days.slice(i, i + 31);
      const got = await kvMGetJson(part.map((d) => TRADES_KEY_PREFIX + d));
      if (!got) { res.status(503).json({ error: '저장소를 읽지 못했어요. 잠시 뒤 다시 해 주세요.' }); return; }
      part.forEach((d) => (got[TRADES_KEY_PREFIX + d] || []).forEach((e) => all.push(e)));
    }
    const strategy = String(q.strategy || ''), text = String(q.text || '').trim(), kw = String(q.q || '').trim().toLowerCase();
    const side = String(q.side || ''), result = String(q.result || '');
    const matched = all.filter((e) => {
      if (strategy && (e.strategy || 'momentum') !== strategy) return false;
      if (kw && !(String(e.symbol || '').toLowerCase().includes(kw) || String(e.name || '').toLowerCase().includes(kw))) return false;
      const sell = isSellSide(e.side);
      if (side === 'buy' && e.side !== 'BUY') return false;
      if (side === 'sell' && !sell) return false;
      if (side === 'win-side' && !WIN_SIDES.includes(e.side)) return false;
      if (side === 'loss-side' && !LOSS_SIDES_S.includes(e.side)) return false;
      if (side && !['buy', 'sell', 'win-side', 'loss-side'].includes(side) && e.side !== side) return false;
      if (result === 'win' && !(sell && (e.pnlAmount || 0) > 0)) return false;
      if (result === 'loss' && !(sell && (e.pnlAmount || 0) <= 0)) return false;
      if (text && !(String(e.reason || '') + ' ' + String(e.aiReason || '') + ' ' + String(e.note || '')).includes(text)) return false;
      return true;
    }).sort((a, b) => (b.ts || 0) - (a.ts || 0));
    // 요약: 매도 건수·승률·손익 합계, 매도 종류별, 그리고 원인 분석 숫자의 평균(이긴 거래 vs 진 거래)
    const sells = matched.filter((e) => isSellSide(e.side) && !e.partial);
    const sumOf = (list, f) => list.reduce((s, e) => s + (typeof e[f] === 'number' ? e[f] : 0), 0);
    const avgOf = (list, fn) => { const xs = list.map(fn).filter((v) => typeof v === 'number' && Number.isFinite(v)); return xs.length ? Math.round((xs.reduce((s, v) => s + v, 0) / xs.length) * 100) / 100 : null; };
    const profile = (list) => ({
      n: list.length,
      holdMin: avgOf(list, (e) => e.holdMin), mfePct: avgOf(list, (e) => e.mfePct), maePct: avgOf(list, (e) => e.maePct),
      fromOpen: avgOf(list, (e) => e.entryCtx && e.entryCtx.fromOpen), vsVwap: avgOf(list, (e) => e.entryCtx && e.entryCtx.vsVwap),
      entryChangePct: avgOf(list, (e) => e.entryChangePct), index: avgOf(list, (e) => e.entryCtx && e.entryCtx.index)
    });
    const isUs = (e) => e.market === 'US', kr = (list) => list.filter((e) => !isUs(e)), us = (list) => list.filter(isUs); // 원과 달러를 그대로 더하면 안 돼요
    const wins = sells.filter((e) => (e.pnlAmount || 0) > 0), losses = sells.filter((e) => (e.pnlAmount || 0) <= 0);
    const bySide = {};
    matched.forEach((e) => { const k = e.side || '-'; bySide[k] = bySide[k] || { n: 0, pnl: 0 }; bySide[k].n++; bySide[k].pnl += e.pnlAmount || 0; });
    Object.values(bySide).forEach((v) => { v.pnl = Math.round(v.pnl); });
    const limit = Math.max(1, Math.min(2000, Number(q.limit) || 500));
    res.status(200).json({
      ok: true, from, to, total: matched.length, shown: Math.min(limit, matched.length), names: await strategyNameMap(),
      summary: {
        buys: matched.filter((e) => e.side === 'BUY' && !e.add).length, sells: sells.length,
        winRate: sells.length ? Math.round((wins.length / sells.length) * 1000) / 10 : null,
        pnl: Math.round(sumOf(kr(sells), 'pnlAmount')), fees: Math.round(sumOf(kr(matched), 'fee')),
        us: us(matched).length ? { pnl: Math.round(sumOf(us(sells), 'pnlAmount') * 100) / 100, fees: Math.round(sumOf(us(matched), 'fee') * 100) / 100 } : null,
        bySide, win: profile(wins), loss: profile(losses)
      },
      rows: matched.slice(0, limit)
    });
  } catch (e) {
    console.error('auto-trade-status.js(trades-search) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

/* ==================== action=home (홈 화면: "지금 할 일" + 오늘 전략 순위) ====================
   여러 곳을 한 번에 모아서, 사용자가 직접 챙겨야 하는 일만 급한 순서로 돌려줘요.
   - 급함(urgent): 토스 연결 실패, 자동매매 꺼짐·멈춤
   - 주의(warn): 분봉이 밀림, 전략이 오늘 하루 손실 한도에 닿음
   - 제안(suggest): 최근 연패 중인 전략 검토, 50종목 월간 점검
   - 알림(info): 다가오는 휴장일, 투자 유의 종목
   읽기는 명령 3번(MGET 2번 + 이름표)으로 끝내요. 홈을 열 때만 불려서 저장소 한도에 부담이 없어요. */
const HOME_LEVELS = ['urgent', 'warn', 'suggest', 'info'];
const TODO_DISMISS_KEY = 'home:todo-dismissed'; // { 알림key: { sig, at, until } }

/* ==================== action=todo-dismiss (홈 알림 지우기·다시 보기, POST·로그인) ====================
   body { key, sig } → 그 알림을 숨겨요(급한 알림은 하루, 나머지는 7일. 그 전에 상황이 바뀌면 다시 떠요).
   body { restore: true } → 숨긴 알림을 모두 다시 보여줘요. */
async function handleTodoDismiss(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST만 지원합니다.' }); return; }
  const uid = await requireUid(req, res);
  if (!uid) return;
  const body = readBody(req);
  try {
    const map = await kvGetJson(TODO_DISMISS_KEY, {}) || {};
    if (body.restore) { await kvSetJson(TODO_DISMISS_KEY, {}); res.status(200).json({ ok: true }); return; }
    const key = String(body.key || '').slice(0, 80);
    if (!key) { res.status(400).json({ error: '어떤 알림인지 알 수 없어요.' }); return; }
    const days = body.level === 'urgent' ? 1 : 7;
    map[key] = { sig: body.sig === undefined ? null : body.sig, at: Date.now(), until: Date.now() + days * 86400000 };
    // 오래된 기록은 정리해요(저장소 크기)
    Object.keys(map).forEach((k) => { if (map[k].until && map[k].until < Date.now()) delete map[k]; });
    await kvSetJson(TODO_DISMISS_KEY, map);
    res.status(200).json({ ok: true });
  } catch (e) {
    console.error('auto-trade-status.js(todo-dismiss) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}
function kstNowParts() {
  const d = new Date(Date.now() + 9 * 3600 * 1000);
  return { date: d.toISOString().slice(0, 10), min: d.getUTCHours() * 60 + d.getUTCMinutes() };
}
const isoAddDays = (iso, n) => new Date(Date.parse(iso) + n * 86400000).toISOString().slice(0, 10);
const ymdToIso = (s) => (s ? s.slice(0, 4) + '-' + s.slice(4, 6) + '-' + s.slice(6, 8) : null);
function agoText(ms) {
  const m = Math.round((Date.now() - ms) / 60000);
  if (m < 60) return m + '분 전';
  if (m < 1440) return Math.round(m / 60) + '시간 전';
  return Math.round(m / 1440) + '일 전';
}
const wonText = (v) => (v >= 0 ? '+' : '') + Math.round(v).toLocaleString('ko-KR') + '원';

// "계속 지는 전략" 알림 기준. 판 횟수가 적으면 우연일 수 있어서(2026-12-11 사용자 요청: 8번은 너무 적음) 30번 넘게 쌓인 뒤에만 알려요.
// 지금 전략 숫자(손절·익절)를 쓰기 시작한 날(LINEUP_DATE)부터, 길어도 최근 90일만 세요. 예전 숫자로 한 매매와 섞이지 않게요.
const LOSING_MIN_SELLS = 30;
const LOSING_MAX_WIN = 0.2;
const LOSING_DAYS = 90;
// months: { 'YYYY-MM': 월별 장부 } → 전략별 판 횟수·이긴 횟수·국내 손익
function losingStrategies(months, from, today) {
  const by = {};
  Object.values(months).forEach((days) => Object.keys(days || {}).forEach((d) => {
    if (d < from || d > today) return;
    const rows = days[d].byStrategy || {};
    Object.keys(rows).forEach((id) => {
      const s = by[id] = by[id] || { id, sells: 0, wins: 0, pnl: 0 };
      s.sells += rows[id].sells || 0; s.wins += rows[id].wins || 0; s.pnl += rows[id].krPnl || 0;
    });
  }));
  return Object.values(by).filter((s) => s.sells >= LOSING_MIN_SELLS && s.wins / s.sells < LOSING_MAX_WIN && s.pnl < 0).sort((a, b) => a.pnl - b.pnl);
}

async function handleHome(req, res) {
  try {
    const now = kstNowParts();
    const days = [];
    for (let i = 0; i < 10; i++) days.push(isoAddDays(now.date, -i));
    const back90 = isoAddDays(now.date, -LOSING_DAYS);
    const losingFrom = back90 > LINEUP_DATE ? back90 : LINEUP_DATE;
    const dailyKeys = [];
    for (let m = losingFrom.slice(0, 7); m <= now.date.slice(0, 7); m = isoAddDays(m + '-01', 32).slice(0, 7)) dailyKeys.push(DAILY_KEY_PREFIX + m);
    const [snap, tradesGot, names] = await Promise.all([
      kvMGetJson([CONFIG_KEY, MIN5_INDEX_KEY, TOSS_META_KEY, KR_HOLIDAYS_KEY, TOSS_SYNC_STATUS_KEY, HEARTBEAT_KEY, UNIVERSE_REVIEW_KEY, TODO_DISMISS_KEY, HEALTH_KEY, DAILY_KEY, GATE_KEY, BROKER_CONFIG_KEY, BROKER_STATE_KEY, EVOLVE_KEY, NEW_HIGH_KEY].concat(dailyKeys)),
      kvMGetJson(days.map((d) => TRADES_KEY_PREFIX + d)),
      strategyNameMap()
    ]);
    if (!snap || !tradesGot) { res.status(503).json({ error: '저장소를 읽지 못했어요. 잠시 뒤 다시 해 주세요.' }); return; }
    const holidays = (snap[KR_HOLIDAYS_KEY] && snap[KR_HOLIDAYS_KEY].dates) || [];
    const isTradingDay = (d) => { const w = new Date(d + 'T00:00:00Z').getUTCDay(); return w >= 1 && w <= 5 && !holidays.includes(d); };
    const todayTrading = isTradingDay(now.date);
    const openMin = krOpenMinOf(now.date, holidays); // 새해 첫 거래일은 10시
    const marketOpen = todayTrading && now.min >= openMin && now.min < 15 * 60 + 30;
    const todos = [];
    // key: 알림 이름(같은 알림인지), sig: 지금 상황(바뀌면 숨긴 알림도 다시 떠요), fix: 알림 안에서 바로 처리하는 버튼
    const add = (level, icon, title, text, go, key, sig, fix) => todos.push({ level, icon, title, text, go: go || null, key: key || title, sig: sig === undefined ? null : sig, fix: fix || null });

    // 1) 토스 데이터: PC가 올린 성공·실패 상태와, 분봉이 마지막 거래일까지 왔는지
    const sync = snap[TOSS_SYNC_STATUS_KEY];
    const idx = snap[MIN5_INDEX_KEY];
    // 50종목의 80%(백테스트가 분봉으로 계산하는 기준) 이상이 받아진 마지막 날
    const lasts = idx && idx.ranges ? FIXED_UNIVERSE.map((u) => (idx.ranges[u.symbol] || {}).last || '').sort().reverse() : [];
    const lastMin = lasts[Math.ceil(FIXED_UNIVERSE.length * 0.8) - 1] || null;
    // 분봉이 있어야 하는 마지막 날: 오늘이 거래일이고 오후 4시 30분이 지났으면 오늘, 아니면 그 전 거래일
    let expect = now.date;
    if (!(todayTrading && now.min >= 16 * 60 + 30)) { expect = isoAddDays(expect, -1); while (!isTradingDay(expect)) expect = isoAddDays(expect, -1); }
    const lastIso = ymdToIso(lastMin);
    let behind = 0;
    if (lastIso) for (let d = isoAddDays(lastIso, 1); d <= expect && behind < 60; d = isoAddDays(d, 1)) if (isTradingDay(d)) behind++;
    const syncBad = !!(sync && !sync.ok);
    const fillFix = { type: 'fill', label: '지금 받기' };
    if (syncBad && lastIso && behind < 2) {
      // 분봉은 한국투자증권이 대신 채우고 있어서 급하지 않아요. 토스에서만 받는 정보만 멈춰 있어요.
      add('info', '🔌', '토스 연결이 끊겨 있어요', '분봉은 한국투자증권에서 대신 받고 있어서 백테스트는 괜찮아요. 투자 유의 종목·거래대금 순위만 예전 값이에요.' +
        (sync.ip ? ' 다시 연결하려면 토스증권 웹 → 설정 → Open API → 허용 IP 관리에 ' + sync.ip + '를 추가해 주세요.' : ''), 'data', 'toss-backup', String(sync.error || '') + '|' + String(sync.ip || ''),
        sync.ip ? { type: 'copy', text: sync.ip, label: '주소 복사' } : null);
    } else if (syncBad) {
      const ipText = sync.error === 'IP_NOT_ALLOWED'
        ? '토스가 이 PC의 인터넷 주소' + (sync.ip ? '(' + sync.ip + ')' : '') + '를 막았어요. 토스증권 웹 → 설정 → Open API → 허용 IP 관리에 이 주소를 추가해 주세요. 집 인터넷 주소는 공유기를 다시 켜면 바뀔 수 있어요.'
        : (sync.hint || sync.error || '이유를 알 수 없어요.');
      add('urgent', '🔌', '토스 데이터 받기가 실패했어요', ipText + ' (' + agoText(sync.at) + ')', 'data', 'toss-sync', String(sync.error || '') + '|' + String(sync.ip || ''),
        sync.ip ? { type: 'copy', text: sync.ip, label: '주소 복사' } : null);
    } else if (!lastIso) {
      add('urgent', '📥', '토스 분봉이 아직 없어요', '이 PC에서 node tools/toss-sync.mjs all 을 실행해 주세요.', 'data', 'toss-none', null);
    } else if (behind >= 2) {
      add('warn', '📥', '토스 분봉이 ' + behind + '거래일 밀렸어요', '마지막 분봉 ' + lastIso + '. PC가 꺼져 있었을 수 있어요. 평일 저녁에 한국투자증권에서도 저절로 채워요.', 'data', 'toss-behind', lastIso, fillFix);
    }

    // 2) 자동매매 엔진: 꺼짐 / 장중인데 멈춤(10분마다 남기는 기록이 25분 넘게 없음)
    const cfg = snap[CONFIG_KEY];
    if (!cfg || !cfg.enabled) add('urgent', '⏸️', '자동매매가 꺼져 있어요', '자동매매 탭 맨 위의 설정에서 켤 수 있어요.', 'auto', 'engine-off', null);
    else if (marketOpen && now.min >= openMin + 30) {
      const hb = snap[HEARTBEAT_KEY];
      const agoMin = hb ? (Date.now() - hb.at) / 60000 : null;
      if (hb && agoMin > 25) add('urgent', '🛑', '자동매매가 멈춘 것 같아요', '장중인데 마지막으로 돈 지 ' + Math.round(agoMin) + '분 지났어요. cron-job.org에서 1분마다 부르는 작업이 켜져 있는지 확인해 주세요.', null, 'engine-stall', String(hb.at));
    }

    // 진화형·52주 신고가는 밤에 정해 둔 목록으로만 매매해요. 아침까지 못 정했으면 그날은 조용히 쉬게 되니 알려요.
    if (cfg && cfg.enabled && todayTrading && now.min >= 8 * 60 && now.min < 15 * 60 + 30) {
      const missed = missedPlans(enabledMapOf(cfg), { evolved: snap[EVOLVE_KEY], 'new-high': snap[NEW_HIGH_KEY] }, now.date);
      if (missed.length) add('warn', '📋', '오늘 살 종목을 정하지 못했어요', missed.map((id) => names[id] || id).join('·') + ' 전략이 오늘은 매매를 쉬어요. 다른 전략은 그대로 움직여요. 내일도 뜨면 Claude에게 알려 주세요.', 'auto', 'plan-missed', now.date + '|' + missed.join(','));
    }

    // 모의투자 주문이 스스로 멈췄는지(이 주소는 누구나 볼 수 있어서 종목·금액은 적지 않아요)
    const bk = brokerState(snap[BROKER_STATE_KEY]), bkCfg = brokerConfig(snap[BROKER_CONFIG_KEY]);
    if (bkCfg.on && isHalted(bk, bkCfg)) add('urgent', '🛑', '모의투자 주문이 멈췄어요', '이유를 확인하고 다시 시작해 주세요. 그동안 새 주문은 나가지 않아요.', 'auto', 'broker-halt', String(bk.halt.at));

    // 3) 전략 순위(오늘, 아직 매매가 없으면 가장 최근 매매일) + 오늘 손실 한도에 닿은 전략
    const SELLS = ['STOP_LOSS', 'TAKE_PROFIT', 'DAY_CLOSE', 'MAX_HOLD', 'REBALANCE', 'PARTIAL_TAKE', 'TRAIL_STOP', 'RISK_CUT', 'SIGNAL_EXIT'];
    const statsOf = (list) => {
      const by = {};
      list.forEach((e) => {
        const id = e.strategy || 'momentum';
        if (RETIRED_IDS.includes(id)) return;
        const s = by[id] = by[id] || { id, name: names[id] || id, pnl: 0, buys: 0, sells: 0, wins: 0 };
        if (e.side === 'BUY' && !e.add) s.buys++;
        if (SELLS.includes(e.side) && (e.market || 'KR') === 'KR') {
          s.pnl += e.pnlAmount || 0;
          if (!e.partial) { s.sells++; if ((e.pnlAmount || 0) > 0) s.wins++; }
        }
      });
      return Object.values(by).map((s) => Object.assign(s, { pnl: Math.round(s.pnl) }));
    };
    let rankDay = null, rankList = [];
    for (const d of days) {
      const list = tradesGot[TRADES_KEY_PREFIX + d] || [];
      const st = statsOf(list).filter((s) => s.sells > 0 || s.buys > 0);
      if (st.length) { rankDay = d; rankList = st; break; }
    }
    const lossLimit = 10_000_000 * 0.015; // 모든 전략 공통 하루 손실 한도 1.5%(_strategies.js COMMON_RULES)
    if (rankDay === now.date) rankList.filter((s) => s.pnl <= -lossLimit).forEach((s) => {
      add('warn', '🧯', s.name + ' — 오늘 하루 손실 한도에 닿았어요', '오늘 ' + wonText(s.pnl) + '(매도 ' + s.sells + '번 중 이익 ' + s.wins + '번). 오늘은 더 사지 않아요. 왜 잃었는지 매매 기록에서 볼 수 있어요.', 'trades:' + s.id,
        'losslimit:' + s.id, now.date);
    });

    // 4) 계속 지는 전략(30번 이상 팔았는데 이긴 비율 20% 미만이고 손해) — 가장 많이 잃은 3개만
    const onMap = enabledMapOf(cfg || {});
    const isOnNow = (id) => !RETIRED_IDS.includes(id) && (id.startsWith('custom-') ? true : onMap[id] !== false);
    const months = {};
    dailyKeys.forEach((k) => { months[k] = snap[k] || {}; });
    losingStrategies(months, losingFrom, now.date).filter((s) => isOnNow(s.id)).slice(0, 3).forEach((s) => {
      const name = names[s.id] || s.id;
      add('suggest', '🔍', name + ' — ' + s.sells + '번 팔아 ' + s.wins + '번만 이익', losingFrom.slice(5).replace('-', '/') + '부터 손익 ' + wonText(s.pnl) + '. 계속 쓸지 끌지 정해 주세요. 끄면 이 알림은 사라져요.', 'trades:' + s.id,
        'losing:' + s.id, null, s.id.startsWith('custom-') ? null : { type: 'off', id: s.id, name, label: '이 전략 끄기' });
    });

    // 5) 50종목 월간 점검
    const uniSt = universeReviewState(snap[UNIVERSE_REVIEW_KEY]);
    if (uniSt.due) add('suggest', '🗓️', '고정 50종목을 점검할 때예요', uniSt.ageDays + '일 전에 ' + (uniSt.review ? '점검했어요.' : '골랐어요.') + ' 거래대금·시가총액 기준에서 벗어난 종목이 있는지 확인해요.', 'universe', 'universe', null);

    // 5-2-1) 경제 일정: 발표 전날부터(40시간 안) 가까운 2개
    upcoming((snap[DAILY_KEY] || {}).earnings, Date.now(), Date.now() + 40 * 3600 * 1000).slice(0, 2).forEach((e) => {
      add('info', '📅', e.when + ' ' + e.name, e.why + '.', null, 'event:' + e.id, null);
    });
    // 5-2-2) 합격 기준을 모두 통과한 전략
    ((snap[GATE_KEY] || {}).rows || []).filter((r) => r.verdict === 'pass' && isOnNow(r.id)).forEach((r) => {
      add('suggest', '🏅', r.name + ' 전략이 합격 기준을 통과했어요', r.sells + '번 팔아 다섯 가지 기준을 모두 넘었어요.', 'scorecard', 'gate:' + r.id, r.since);
    });

    // 5-3) 기능 점검: 고장 난 기능과 월간 점검할 때
    healthTodos(snap[HEALTH_KEY]).forEach((t) => add(t.level, t.icon, t.title, t.text, 'health', t.key, t.sig));

    // 6) 7일 안의 휴장일
    const soon = holidays.filter((d) => d >= now.date && d <= isoAddDays(now.date, 7));
    if (soon.length) add('info', '🏖️', soon.join(', ') + ' 휴장', '이날은 장이 열리지 않아 자동매매가 쉬어요.', null, 'holiday', soon.join(','));

    const late = [0, 1, 2, 3, 4, 5, 6, 7].map((i) => isoAddDays(now.date, i)).find((d) => isTradingDay(d) && krOpenMinOf(d, holidays) === LATE_OPEN_MIN);
    if (late) add('info', '⏰', Number(late.slice(5, 7)) + '월 ' + Number(late.slice(8)) + '일은 10시에 장이 열려요', '평소보다 한 시간 늦게 열려서 자동매매도 10시부터 움직여요.', null, 'late-open', late);

    // 7) 투자 유의 종목
    const meta = snap[TOSS_META_KEY];
    const warns = meta && meta.warnings ? Object.keys(meta.warnings) : [];
    if (warns.length) {
      const nm = {}; FIXED_UNIVERSE.forEach((u) => { nm[u.symbol] = u.name; });
      add('info', '🚨', '투자 유의 종목 ' + warns.length + '개', warns.map((s) => nm[s] || s).join(', ') + ' — 단기과열·투자경고 지정이라 값이 크게 흔들릴 수 있어요.', null, 'warnings', warns.slice().sort().join(','));
    }

    // 사용자가 지운 알림은 숨겨요. 다만 상황이 바뀌면(sig가 달라지면) 또는 숨긴 기간이 지나면 다시 떠요.
    const dismissed = snap[TODO_DISMISS_KEY] || {};
    const hiddenTodos = [];
    const shown = todos.filter((t) => {
      const d = dismissed[t.key];
      const hide = d && d.sig === t.sig && (!d.until || d.until > Date.now());
      if (hide) hiddenTodos.push({ key: t.key, title: t.title });
      return !hide;
    });
    todos.length = 0; shown.forEach((t) => todos.push(t));
    todos.sort((a, b) => HOME_LEVELS.indexOf(a.level) - HOME_LEVELS.indexOf(b.level));
    const sorted = rankList.slice().sort((a, b) => b.pnl - a.pnl);
    res.status(200).json({
      ok: true, now, marketOpen, todos, hiddenTodos,
      // 오늘 장이 열리고 닫히는 시각(ms). 쉬는 날이면 null. 관심종목을 장중에만 1분마다 새로 받게 해요.
      sessions: { kr: todayTrading ? [openMin, 15 * 60 + 30].map((m) => Date.parse(now.date + 'T00:00:00+09:00') + m * 60000) : null, us: usSessionOf(Date.now()) },
      ranking: rankDay ? {
        date: rankDay, isToday: rankDay === now.date, total: Math.round(rankList.reduce((s, x) => s + x.pnl, 0)), count: rankList.length,
        top: sorted.filter((s) => s.pnl > 0).slice(0, 5), bottom: sorted.filter((s) => s.pnl < 0).reverse().slice(0, 5)
      } : null,
      data: { lastMinute: lastIso, expect, sync: sync ? { ok: sync.ok, at: sync.at } : null }
    });
  } catch (e) {
    console.error('auto-trade-status.js(home) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

/* ==================== action=strategy-pnl (기간별 전략 손익) ====================
   days=1(오늘)·7·30: 그 기간에 판 것(실현 손익)만 전략별로 합쳐요. 아직 들고 있는 종목의 오르내림은 빠져요.
   수익률은 함께 쓰는 지갑의 처음 돈(1,000만원) 대비예요. */
async function handlePeriodPnl(req, res) {
  try {
    const days = Math.max(1, Math.min(31, Number(req.query.days) || 1));
    const today = todayKST();
    const dates = [];
    for (let i = 0; i < days; i++) dates.push(new Date(Date.parse(today) - i * 86400000).toISOString().slice(0, 10));
    const got = await kvMGetJson(dates.map((d) => TRADES_KEY_PREFIX + d));
    if (!got) { res.status(503).json({ error: '저장소를 읽지 못했어요.' }); return; }
    const by = {};
    dates.forEach((d) => (got[TRADES_KEY_PREFIX + d] || []).forEach((e) => {
      const id = e.strategy || 'momentum', us = US_ONLY_IDS.includes(id); // 달러 계좌만 쓰는 전략은 달러로 세요
      if ((e.market || 'KR') !== (us ? 'US' : 'KR')) return;
      if (RETIRED_IDS.includes(id)) return;
      const s = by[id] = by[id] || { pnl: 0, sells: 0, wins: 0, buys: 0 };
      if (e.side === 'BUY' && !e.add) s.buys++;
      if (isSellSide(e.side)) { s.pnl += e.pnlAmount || 0; if (!e.partial) { s.sells++; if ((e.pnlAmount || 0) > 0) s.wins++; } }
    }));
    Object.keys(by).forEach((id) => {
      const us = US_ONLY_IDS.includes(id);
      by[id].pct = Math.round((by[id].pnl / (us ? keysFor(id, 'US').startingCash : 10_000_000)) * 10000) / 100;
      by[id].pnl = Math.round(by[id].pnl);
    });
    res.status(200).json({ ok: true, days, from: dates[dates.length - 1], to: today, strategies: by });
  } catch (e) {
    console.error('auto-trade-status.js(strategy-pnl) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

async function handleLog(req, res) {
  try {
    // 기본 전략 계좌 + 설정·기록을 한 번에, 커스텀 전략 계좌는 목록을 안 뒤에 한 번 더(저장소 명령 2번).
    const year = todayKST().slice(0, 4);
    const first = await loadAccounts(STRATEGY_IDS, [WALLET_KEY, CUSTOM_KEY, COST_CONFIG_KEY, LOG_KEY, REALIZED_KEY_PREFIX + year, KR_HOLIDAYS_KEY]);
    if (!first) { res.status(503).json({ error: '저장소를 읽지 못했어요. 잠시 뒤 다시 해 주세요.' }); return; }
    const customList = Array.isArray(first.got[CUSTOM_KEY]) ? first.got[CUSTOM_KEY] : [];
    const strategies = {};
    for (const id of STRATEGY_IDS) strategies[id] = Object.assign({ name: STRATEGY_NAMES[id] }, first.accounts[id]);
    // 커스텀 전략(사용자가 진화형 탐색 결과를 저장한 것)도 같은 방식으로 계좌 현황을 합쳐서 보여줍니다.
    if (customList.length) {
      const second = (await loadAccounts(customList.map((c) => c.id))) || { accounts: {} };
      for (const c of customList) {
        const a = second.accounts[c.id] || { kr: { positions: {}, cash: keysFor(c.id, 'KR').startingCash, startingCash: keysFor(c.id, 'KR').startingCash }, us: { positions: {}, cash: keysFor(c.id, 'US').startingCash, startingCash: keysFor(c.id, 'US').startingCash } };
        strategies[c.id] = Object.assign({ name: c.name, custom: true, enabled: c.enabled !== false }, a);
      }
    }

    const costs = normalizeCosts(first.got[COST_CONFIG_KEY] || null);
    const hasAnyPosition = Object.values(strategies).some((s) => Object.keys(s.kr.positions || {}).length || Object.keys(s.us.positions || {}).length);
    if (hasAnyPosition && process.env.KIS_APP_KEY && process.env.KIS_APP_SECRET) {
      try {
        const token = await getKisToken();
        await attachLivePrices(strategies, token, costs);
      } catch (e) {
        console.error('auto-trade-status.js(log) live price error:', e);
      }
    }

    const logAndRealized = first.got;
    const log = logAndRealized[LOG_KEY] || [];

    // 올해 실현손익(전략별 가상계좌 기준)과 해외주식 양도세 추정치.
    // 매매 기록(log)은 최근 400건까지만 남기 때문에, 1년치 합계는 auto-trade-check.js가 매도할 때마다
    // 따로 누적해두는 연간 장부(REALIZED_KEY_PREFIX+연도)에서 읽습니다. 달러 손익은 매도 당시 환율로 원화 환산돼 있어요.
    const realized = logAndRealized[REALIZED_KEY_PREFIX + year] || {};
    const taxByStrategy = {};
    Object.keys(realized || {}).forEach((id) => {
      const r = realized[id] || {};
      taxByStrategy[id] = Object.assign({
        usPnlUsd: Math.round((r.usPnlUsd || 0) * 100) / 100,
        usPnlKrw: Math.round(r.usPnlKrw || 0),
        krPnlKrw: Math.round(r.krPnlKrw || 0),
        usTrades: r.usTrades || 0,
        krTrades: r.krTrades || 0
      }, estimateOverseasTax(costs, r.usPnlKrw || 0));
    });

    // "오늘 단타 성적" — 화면에 보내는 log는 최근 80건뿐이라, 하루 매매가 많아도 정확하도록 전체 log에서 여기서 계산합니다.
    const today = todayKST();
    const dtToday = log.filter((e) => horizonOf(e.strategy, customList) === 'day' && e.date === today);
    const dtSells = dtToday.filter((e) => isSellSide(e.side));
    const daytradeToday = {
      date: today,
      buys: dtToday.filter((e) => e.side === 'BUY').length,
      sells: dtSells.length,
      wins: dtSells.filter((e) => e.pnlPct > 0).length,
      pnlAmount: Math.round(dtSells.reduce((a, e) => a + (e.pnlAmount || 0), 0)),
      feeAmount: Math.round(dtToday.reduce((a, e) => a + (e.fee || 0), 0)) // 수수료·세금·슬리피지 합계
    };

    const nowKst = kstNowParts(), wd = new Date(nowKst.date + 'T00:00:00Z').getUTCDay(), closed = (first.got[KR_HOLIDAYS_KEY] || {}).dates || [];
    res.status(200).json({
      strategies,
      wallet: walletSummary(strategies, first.got[WALLET_KEY]), // 전략들이 함께 쓰는 1천만원
      usWallet: usWalletSummary(strategies), // 미국 전략들의 달러 계좌 합계
      markets: { kr: wd >= 1 && wd <= 5 && !closed.includes(nowKst.date) && nowKst.min >= krOpenMinOf(nowKst.date, closed) && nowKst.min < 930, us: usMarketOpen(Date.now()) },
      costs,
      daytradeToday,
      taxSummary: { year, byStrategy: taxByStrategy },
      log: log.slice(0, 80),
      kr: strategies.momentum.kr, us: strategies.momentum.us,
      positions: strategies.momentum.kr.positions, cash: strategies.momentum.kr.cash, startingCash: strategies.momentum.kr.startingCash
    });
  } catch (e) {
    console.error('auto-trade-status.js(log) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

/* ==================== action=changes (전략 변경 이력) ==================== */

// "전략 변경 이력" 탭에서 보여줄 데이터: 각 변경이 언제/왜/어떻게 일어났는지(auto-trade-check.js가 이미 기록해둔 것)에,
// 그 설정이 "실제로 쓰인 기간"(이 변경 ~ 같은 전략의 다음 변경)의 성과를 붙여줍니다.
// 예전엔 변경 뒤의 "모든" 거래를 그 변경의 결과로 쳐서, 그다음 변경들의 결과까지 섞여 있었어요.
// 실험으로 바뀐 경우엔 실험 채점 결과(좋아짐/나빠짐…)를 그대로 붙여요.
// ?strategy=ID 를 주면 그 전략의 설정 변화(손절·익절·비중)와 누적 확정 손익 그래프용 데이터도 같이 줘요.
async function handleChanges(req, res) {
  try {
    const [changes, log, ledgerTrades, experiments] = await Promise.all([
      kvGetJson(CHANGES_KEY, []), kvGetJson(LOG_KEY, []), loadRecentTrades(60), kvGetJson(EXPERIMENTS_KEY, [])
    ]);
    // 날짜별 장부(60일) + 최근 매매 기록을 합쳐 매도만 모아요(같은 거래가 두 번 세어지지 않게 시각·종목·전략으로 구분).
    const seen = new Set();
    const sells = ledgerTrades.concat(log).filter((e) => {
      if (!isSellSide(e.side)) return false;
      const k = e.ts + '|' + e.symbol + '|' + e.strategy;
      if (seen.has(k)) return false;
      seen.add(k);
      return true;
    });
    const expById = {};
    experiments.forEach((e) => { expById[e.id] = e; });

    const stat = (list) => {
      if (!list.length) return null;
      const wins = list.filter((e) => e.pnlPct > 0);
      return {
        trades: list.length,
        winRate: Math.round((wins.length / list.length) * 1000) / 10,
        avgPnlPct: Math.round((list.reduce((a, e) => a + (e.pnlPct || 0), 0) / list.length) * 100) / 100
      };
    };

    const enriched = changes.map((c, i) => {
      // 같은 전략의 바로 다음(더 최신) 변경 시각 — changes는 최신순이라 앞쪽에서 찾아요
      let nextTs = Infinity;
      for (let j = i - 1; j >= 0; j--) { if (changes[j].strategyId === c.strategyId) { nextTs = changes[j].ts; break; } }
      const period = sells.filter((e) => e.strategy === c.strategyId && e.ts > c.ts && e.ts <= nextTs);
      const exp = c.experimentId ? expById[c.experimentId] : null;
      return Object.assign({}, c, {
        periodStats: stat(period),
        periodOpen: nextTs === Infinity, // 아직 이 설정이 쓰이는 중
        experiment: exp ? {
          status: exp.status, verdict: exp.result ? exp.result.verdict : null, verdictText: exp.result ? (VERDICT_TEXT[exp.result.verdict] || exp.result.verdict) : null,
          effectPctPoint: exp.result ? exp.result.effectPctPoint : null, sampleCount: (exp.samples || []).length, needed: LEARN.minTrades,
          rolledBack: !!(exp.result && exp.result.rolledBackTo)
        } : null
      });
    });

    // 위쪽 요약: 최근 30일
    const since = Date.now() - 30 * 86400000;
    const recent = changes.filter((c) => c.ts >= since);
    const judged = experiments.filter((e) => e.status === 'judged' && e.result && e.result.judgedAt >= since);
    const summary = {
      changes: recent.length,
      experimentsStarted: recent.filter((c) => c.source === 'live' && c.experimentId).length,
      improved: judged.filter((e) => e.result.verdict === 'improved').length,
      worse: judged.filter((e) => e.result.verdict === 'worse').length,
      noEffect: judged.filter((e) => e.result.verdict === 'no-effect').length,
      rolledBack: judged.filter((e) => e.result.rolledBackTo).length,
      running: experiments.filter((e) => e.status === 'running').length
    };

    // 전략 하나를 골랐으면 그래프용 데이터
    let series = null;
    const sid = req.query.strategy ? String(req.query.strategy) : null;
    if (sid) {
      const settings = changes.filter((c) => c.strategyId === sid && c.after && typeof c.after.stopLossPct === 'number')
        .slice().reverse().map((c) => ({ ts: c.ts, date: c.date, stopLossPct: c.after.stopLossPct, takeProfitPct: c.after.takeProfitPct, positionPct: c.after.positionPct }));
      const months = [0, 1, 2].map((k) => { const d = new Date(Date.now() + 9 * 3600000); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - k); return d.toISOString().slice(0, 7); });
      const monthData = await Promise.all(months.map((m) => kvGetJson(DAILY_KEY_PREFIX + m, {})));
      const days = [];
      monthData.forEach((md) => Object.keys(md).forEach((date) => {
        const row = md[date].byStrategy && md[date].byStrategy[sid];
        if (row) days.push({ date, krPnl: row.krPnl || 0, usPnl: row.usPnl || 0 });
      }));
      days.sort((a, b) => a.date.localeCompare(b.date));
      let cum = 0;
      const pnl = days.map((d) => { cum += d.krPnl; return { date: d.date, cumKrPnl: Math.round(cum) }; });
      const lessons = experiments.filter((e) => e.strategyId === sid && e.status === 'judged').map((e) => ({ line: lessonLine(e), verdict: e.result.verdict, date: e.result.judgedAt }));
      series = { strategyId: sid, settings, pnl, lessons };
    }

    res.status(200).json({ changes: enriched, summary, series });
  } catch (e) {
    console.error('auto-trade-status.js(changes) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

/* ==================== action=signals (홈 "오늘 시그널") ====================
   GET: 50종목 중 뉴스·공시 점수가 뚜렷한 종목(호재·악재 위 5개씩) + "기록만" 모드 비교(악재로 봤는데 산 매매의 성적).
   자동매매가 30분마다 모아 둔 값을 읽기만 해서 AI 비용이 들지 않아요. */
async function handleSignals(req, res) {
  try {
    const got = (await kvMGetJson([SIGNALS_KEY, CONFIG_KEY, LOG_KEY, SIGNAL_SCORE_KEY, DROPS_KEY])) || {};
    const st = got[SIGNALS_KEY] || {};
    const cfg = got[CONFIG_KEY] || {};
    const log = Array.isArray(got[LOG_KEY]) ? got[LOG_KEY] : [];
    const nameOf = {};
    FIXED_UNIVERSE.concat(INVERSE_ETF ? [INVERSE_ETF] : []).forEach((u) => { if (u && u.symbol) nameOf[u.symbol] = u.name; });
    const rows = Object.entries(st.bySymbol || {}).filter(([symbol]) => nameOf[symbol]).map(([symbol, s]) => {
      const f = s.flow || null;
      const top = (s.items || [])[0] || null;
      return {
        symbol, name: nameOf[symbol] || symbol,
        score: typeof s.score === 'number' ? s.score : 0, reason: s.reason || '',
        flow: flowTone(f), f5: f ? f.f5 : null, i5: f ? f.i5 : null, unit: f ? f.unit : null,
        risk: s.risk || [], latest: top ? { t: top.t, at: top.at, k: top.k } : null, scoredAt: s.scoredAt || null
      };
    });
    const good = rows.filter((r) => r.score >= SIGNAL_RULE.goodScore).sort((a, b) => b.score - a.score).slice(0, 5);
    const bad = rows.filter((r) => r.score <= SIGNAL_RULE.badScore || (r.risk && r.risk.length)).sort((a, b) => a.score - b.score).slice(0, 5);
    // "기록만" 비교: 산 때 악재로 봤던 매매(팔린 것)와 나머지의 성적
    const sells = log.filter((e) => isSellSide(e.side) && e.signal && typeof e.signal.score === 'number');
    const grp = (arr) => ({
      count: arr.length,
      pnlAmount: Math.round(arr.reduce((s, e) => s + (Number(e.pnlAmount) || 0), 0)),
      winRate: arr.length ? Math.round(arr.filter((e) => (Number(e.pnlAmount) || 0) > 0).length / arr.length * 100) : null
    });
    const badSells = sells.filter((e) => e.signal.score <= SIGNAL_RULE.badScore);
    const otherSells = sells.filter((e) => e.signal.score > SIGNAL_RULE.badScore);
    const wouldSkipBuys = log.filter((e) => e.newsWouldSkip).length;
    res.status(200).json({
      drops: viewDrops(got[DROPS_KEY]),
      updatedAt: st.updatedAt || null, mode: newsModeOf(cfg), count: rows.length,
      good, bad, score: got[SIGNAL_SCORE_KEY] || null, compare: { wouldSkipBuys, bad: grp(badSells), other: grp(otherSells) }
    });
  } catch (e) {
    console.error('auto-trade-status.js(signals) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

/* ==================== action=watch / watch-run (뉴스 요약) ====================
   watch      GET : 중요한 뉴스·관심종목 기사 요약
              POST(로그인): { symbols: [{s,n}] } 관심종목 올리기 / { link: '6자리 숫자' } 텔레그램 연결 / { unlink: true } 연결 끊기
   watch-run  GET : 새 뉴스 찾기(평일 아침 크론, 오래됐을 때 홈). 30분에 한 번만 실제로 돌아서 여러 번 불러도 AI 비용이 늘지 않아요. */
async function handleWatch(req, res) {
  try {
    if (req.method === 'POST') {
      const uid = await requireUid(req, res);
      if (!uid) return;
      const body = readBody(req);
      if (Array.isArray(body.symbols)) {
        const ok = await kvSetJson(WATCH_SYMBOLS_KEY, { at: Date.now(), list: cleanSymbols(body.symbols) });
        res.status(ok ? 200 : 503).json(ok ? { ok: true } : { error: '저장하지 못했어요.' });
        return;
      }
      const out = body.unlink ? await unlinkTelegram() : await linkTelegram(body.link);
      res.status(out.error ? 400 : 200).json(out);
      return;
    }
    const got = await kvMGetJson([WATCH_KEY, WATCH_SYMBOLS_KEY, CONFIG_KEY, TELEGRAM_KEY]);
    if (!got) { res.status(503).json({ error: '저장소를 읽지 못했어요. 잠시 뒤 다시 해 주세요.' }); return; }
    const st = got[WATCH_KEY] || {}, syms = got[WATCH_SYMBOLS_KEY] || {}, mode = newsModeOf(got[CONFIG_KEY] || {});
    res.status(200).json({
      ok: true, mode, scannedAt: st.okAt || null, due: mode !== 'off' && watchDue(st, syms.at || 0, Date.now()), hasSymbols: !!(syms.list || []).length,
      items: viewItems(st, syms.list || [], Date.now()),
      telegram: { ready: !!process.env.TELEGRAM_BOT_TOKEN, linked: !!(got[TELEGRAM_KEY] && got[TELEGRAM_KEY].chatId) }
    });
  } catch (e) {
    console.error('auto-trade-status.js(watch) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}
async function handleWatchRun(req, res) {
  try {
    const got = await kvMGetJson([WATCH_KEY, WATCH_SYMBOLS_KEY, CONFIG_KEY, SIGNALS_KEY]);
    if (!got) { res.status(503).json({ error: '저장소를 읽지 못했어요.' }); return; }
    const syms = got[WATCH_SYMBOLS_KEY] || {};
    if (newsModeOf(got[CONFIG_KEY] || {}) === 'off') { res.status(200).json({ ok: true, skipped: 'off' }); return; }
    if (!watchDue(got[WATCH_KEY], syms.at || 0, Date.now())) { res.status(200).json({ ok: true, skipped: 'recent' }); return; }
    if (!(await holdRun('watch-run'))) { res.status(200).json({ ok: true, skipped: 'busy' }); return; }
    const w = await runNewsWatch(await getKisToken(), got[WATCH_KEY], syms.list || [], got[SIGNALS_KEY], { now: Date.now(), maxFetch: 60, timeoutMs: 25_000 });
    if (!(await kvSetJson(WATCH_KEY, w.state))) { res.status(503).json({ error: '저장하지 못했어요.' }); return; }
    res.status(200).json({ ok: w.ok, added: w.added });
  } catch (e) {
    console.error('auto-trade-status.js(watch-run) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

/* ==================== action=health / health-run / usage (기능 점검표) ====================
   health      GET : 마지막 점검 결과 + 월간 돌아보기 / POST(로그인) { reviewed: true } : 월간 점검 끝냄
   health-run  GET : 지금 점검(vercel.json 크론이 평일 밤에 부르고, 설정의 [지금 점검] 버튼도 불러요)
   usage       POST(로그인) { views: [...] } : 오늘 연 화면(브라우저가 화면마다 하루 한 번만 보내요) */
const SITE_URL = 'https://' + (process.env.VERCEL_PROJECT_PRODUCTION_URL || 'ledger-invest.vercel.app');
async function handleHealth(req, res) {
  try {
    if (req.method === 'POST') {
      const uid = await requireUid(req, res);
      if (!uid) return;
      if (!readBody(req).reviewed || !(await markReviewed())) { res.status(503).json({ error: '저장하지 못했어요. 잠시 뒤 다시 해 주세요.' }); return; }
    }
    const out = await loadHealth();
    if (!out) { res.status(503).json({ error: '저장소를 읽지 못했어요. 잠시 뒤 다시 해 주세요.' }); return; }
    res.status(200).json(Object.assign({ ok: true }, out));
  } catch (e) {
    console.error('auto-trade-status.js(health) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}
// 전략마다 1천만원이던 계좌를 지갑 하나로 바꿔요(딱 한 번, _wallet.js). 장이 열린 동안엔 매매 엔진이 하니 여기서는 쉬어요.
async function setupWalletOnce() {
  const now = kstNowParts();
  if (now.min >= 8 * 60 + 50 && now.min < 15 * 60 + 40 && isWeekday(now.date)) return 'market-hours';
  const ids = STRATEGY_IDS.concat((await kvGetJson(CUSTOM_KEY, [])).map((c) => c.id));
  const got = await kvMGetJson(walletSetupKeys(ids));
  if (!got) return 'read-failed';
  const writes = walletSetupWrites(got, ids, now.date, Date.now());
  if (!writes) return 'ready';
  return (await kvMSetJson(writes)) ? 'created' : 'write-failed';
}
const isWeekday = (d) => { const w = new Date(d + 'T00:00:00Z').getUTCDay(); return w >= 1 && w <= 5; };
async function handleHealthRun(req, res) {
  try {
    // 누구나 부를 수 있는 주소라 2분에 한 번만 실제로 돌아요(저장소·한국투자증권 호출을 아끼려고).
    if ((await kvCommand(['SET', 'health:lock', '1', 'NX', 'EX', '120'])) !== 'OK') { res.status(200).json({ ok: true, skipped: true, message: '방금 점검했어요. 2분 뒤에 다시 할 수 있어요.' }); return; }
    const out = await runHealthCheck({
      base: SITE_URL, env: process.env,
      fetchIndex: async (from, to) => fetchIndexDaily(await getKisToken(), from, to)
    });
    if (out.error) { res.status(503).json(out); return; }
    res.status(200).json({ ok: true, wallet: await setupWalletOnce(), at: out.at, bad: out.log[0].bad, warn: out.log[0].warn });
  } catch (e) {
    console.error('auto-trade-status.js(health-run) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}
async function handleUsage(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST만 지원합니다.' }); return; }
  const uid = await requireUid(req, res);
  if (!uid) return;
  try {
    const n = await recordUsage(readBody(req).views);
    if (n) await markUsageSince();
    res.status(200).json({ ok: true, n });
  } catch (e) {
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

/* ==================== action=daily-close / daily / gate-run / gate ====================
   daily-close GET : 장 마감 뒤 하루 한 번(vercel.json 크론, 오후 4시대) — 시그널 채점 + 하루 요약 + 텔레그램
   daily       GET : 마지막 하루 요약과 2주 안의 경제 일정
   gate-run    GET : 밤에 한 번(분봉이 채워진 뒤) — 켜진 전략의 합격 기준 계산
   gate        GET : 합격 기준표
   match-run   GET : 밤에 한 번 — 실제로 산 종목과 백테스트가 같은지 비교(_match.js)
   모두 AI를 부르지 않고, 매매에도 영향을 주지 않아요. */
// 잠금은 함수가 돌 수 있는 시간(300초)보다 길어야 겹쳐 돌지 않아요.
async function holdRun(name, sec = 310) { return (await kvCommand(['SET', 'lock:' + name, '1', 'NX', 'EX', String(sec)])) === 'OK'; }
/* ==================== action=broker (모의투자 주문) ====================
   GET : 상태(주인만 — 계좌 금액이 들어 있어요)
   POST: { op: 'check'(연결 확인) | 'start' | 'stop' | 'resume'(잔고에 맞추고 다시 시작) | 'limits', limits }
   여기서는 주문을 내지 않아요. 주문은 엔진(auto-trade-check.js)만 내요. */
async function handleBroker(req, res) {
  if (!(await requireUid(req, res))) return;
  try {
    const got = await kvMGetJson([BROKER_CONFIG_KEY, BROKER_STATE_KEY, BROKER_MONEY_KEY]);
    if (!got) { res.status(503).json({ error: '저장소를 읽지 못했어요. 잠시 뒤 다시 해 주세요.' }); return; }
    const cfg = brokerConfig(got[BROKER_CONFIG_KEY]), state = brokerState(got[BROKER_STATE_KEY]), ready = paperReady(process.env);
    let seen = got[BROKER_MONEY_KEY];
    const reply = (more) => res.status(200).json(Object.assign({ ok: true, broker: brokerView(state, cfg, ready, STRATEGY_NAMES, seen) }, more || {}));
    const readBalance = async (timeoutMs) => {
      const b = await paperClient(process.env, { timeoutMs }).balance();
      if (b.ok) { seen = { total: b.total, cash: b.cash, at: Date.now() }; await kvSetJson(BROKER_MONEY_KEY, seen); }
      return b;
    };
    if (req.method === 'GET') {
      // live=1: 잔고가 오래됐으면 새로 받아요. 엔진이 주문을 처리하는 중이면 방해하지 않게 저장된 값만 보여 줘요
      const m = brokerMoney(state, seen);
      if (req.query.live && ready && !brokerBusy(state) && !(m && Date.now() - m.at < MONEY_FRESH_MS)) {
        const b = await readBalance(6000).catch(() => ({ ok: false, msg: '증권사가 답하지 않아요' }));
        if (!b.ok) { reply({ balanceError: b.msg }); return; }
      }
      reply(); return;
    }
    if (req.method !== 'POST') { res.status(405).json({ error: 'GET 또는 POST만 지원합니다.' }); return; }
    const body = readBody(req), op = String(body.op || ''), now = Date.now();
    if (op === 'check' || op === 'start') {
      if (!ready) { res.status(400).json({ error: 'Vercel 환경변수에 모의투자 키 3개가 모두 있어야 해요.' }); return; }
      const b = await readBalance(9000);
      if (!b.ok) { res.status(502).json({ error: '모의투자 계좌에 연결하지 못했어요: ' + b.msg }); return; }
      if (op === 'check') { reply({ message: '연결됐어요. 방금 받은 잔고예요' }); return; }
      if (b.total < cfg.capital) { res.status(400).json({ error: '모의계좌 총액이 쓸 돈(' + cfg.capital.toLocaleString('ko-KR') + '원)보다 적어요. "쓸 돈"을 줄이거나 모의투자를 다시 신청해 주세요.' }); return; }
      cfg.on = true; cfg.onAt = now;
      if (body.together === true) { await startTogether(res, state, b, cfg, now, reply); return; }
    } else if (op === 'stop') cfg.on = false;
    else if (op === 'resume') { cfg.on = true; cfg.resumeAt = now; }
    else if (op === 'limits') Object.assign(cfg, brokerConfig(Object.assign({}, cfg, body.limits, { on: cfg.on, onAt: cfg.onAt, resumeAt: cfg.resumeAt })));
    else { res.status(400).json({ error: '알 수 없는 요청이에요.' }); return; }
    if (!(await kvSetJson(BROKER_CONFIG_KEY, cfg))) { res.status(503).json({ error: '저장하지 못했어요. 다시 눌러 주세요.' }); return; }
    reply();
  } catch (e) {
    console.error('auto-trade-status.js(broker) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}
// 국내 가상계좌를 주식 없는 1천만원으로 되돌리면서 모의투자를 켜요(2026-12-23 사용자 요청). 한 명령으로 저장해서 한쪽만 바뀌지 않아요.
async function startTogether(res, state, balance, cfg, now, reply) {
  const no = (code, error) => { res.status(code).json({ error }); };
  if (!brokerEmpty(state) || Object.keys(balance.held).length) return no(400, '모의계좌에 이미 주식이나 남은 주문이 있어서 같이 시작할 수 없어요.');
  const t = kstNowParts(), wd = new Date(t.date + 'T00:00:00Z').getUTCDay();
  const got = await kvMGetJson([KR_HOLIDAYS_KEY, CUSTOM_KEY]);
  if (!got) return no(503, '저장소를 읽지 못했어요. 잠시 뒤 다시 해 주세요.');
  const tradingDay = wd >= 1 && wd <= 5 && !((got[KR_HOLIDAYS_KEY] || {}).dates || []).includes(t.date);
  // 장중이나 하루 정리(16시대) 전에 비우면 그날 기록이 어긋나요
  if (tradingDay && t.min >= 8 * 60 + 50 && t.min < 17 * 60) return no(400, '장이 열리는 날은 오후 5시부터 다음 날 아침 8시 50분 사이에만 할 수 있어요.');
  if (!(await holdRun('auto-trade', 35))) return no(503, '자동매매가 돌고 있어요. 1분 뒤에 다시 눌러 주세요.');
  const ids = STRATEGY_IDS.concat((got[CUSTOM_KEY] || []).map((c) => c.id));
  const old = await kvMGetJson(walletSetupKeys(ids));
  if (!old) return no(503, '저장소를 읽지 못했어요. 잠시 뒤 다시 해 주세요.');
  const startDate = tradingDay && t.min >= 17 * 60 ? isoAddDays(t.date, 1) : t.date;
  const writes = walletRestartWrites(old, ids, t.date, now, startDate);
  writes[BROKER_CONFIG_KEY] = cfg;
  if (!(await kvMSetJson(writes))) return no(503, '저장하지 못했어요. 가상계좌는 그대로예요. 다시 눌러 주세요.');
  // 화면용 계산값만 비워요(다시 계산돼요)
  await Promise.all([kvCommand(['DEL', LONGTERM_STATE_KEY]), kvCommand(['DEL', SCORECARD_CACHE_KEY])]).catch(() => {});
  reply({ message: '가상계좌와 모의투자를 1,000만원부터 같이 시작했어요', walletReset: true });
}
// 장이 끝난 뒤: 낸 주문의 마지막 체결과 잔고를 확인해요(새 주문은 안 내요).
async function closeBroker(today) {
  const got = await kvMGetJson([BROKER_CONFIG_KEY, BROKER_STATE_KEY]);
  if (!got || !got[BROKER_STATE_KEY] || !paperReady(process.env)) return;
  const cfg = brokerConfig(got[BROKER_CONFIG_KEY]), state = brokerState(got[BROKER_STATE_KEY]);
  if (!cfg.on && !brokerBusy(state)) return;
  const out = await runBroker({ state, cfg, client: paperClient(process.env), today, minutes: 0, canSend: false, deadline: Date.now() + 15_000, save: (s) => kvSetJson(BROKER_STATE_KEY, s), readConfig: async () => cfg });
  if (out.notify) await sendTelegramText(out.notify);
}

async function handleDailyClose(req, res) {
  try {
    const now = kstNowParts(), ymd = now.date.replace(/-/g, '');
    if (!(await holdRun('daily-close'))) { res.status(200).json({ ok: true, skipped: 'busy' }); return; }
    const got = await kvMGetJson([CONFIG_KEY, KR_HOLIDAYS_KEY, SIGNALS_KEY, JOURNAL_KEY, WATCH_KEY, HEALTH_KEY, DAILY_KEY, COST_CONFIG_KEY, TRADES_KEY_PREFIX + now.date]);
    if (!got) { res.status(503).json({ error: '저장소를 읽지 못했어요.' }); return; } // 빈 일지로 덮어쓰지 않게 멈춰요
    const token = await getKisToken();
    const from = isoAddDays(now.date, -40).replace(/-/g, '');
    const indexRows = await fetchIndexDaily(token, from, ymd);
    // 장이 끝나기 전이거나 쉬는 날이면 오늘 종가가 없어서 하지 않아요.
    const closed = now.min >= 15 * 60 + 30 && indexRows.some((r) => r.date === ymd) && !((got[KR_HOLIDAYS_KEY] || {}).dates || []).includes(now.date);
    if (!closed) { res.status(200).json({ ok: true, skipped: 'market', message: '장이 끝난 거래일에만 정리해요.' }); return; }

    // 1) 시그널 채점: 50종목 일봉을 한 번씩 받아요
    const syms = FIXED_UNIVERSE.map((u) => u.symbol), bars = {};
    for (let i = 0; i < syms.length; i += 8) {
      await Promise.all(syms.slice(i, i + 8).map(async (s) => { try { const rows = await fetchSymbolHistory(token, s, 40); if (rows.length) bars[s] = rows; } catch (e) { /* 못 받은 종목은 다음 날 채워요 */ } }));
    }
    let score = null;
    const writes = {};
    const signalsOn = newsModeOf(got[CONFIG_KEY] || {}) !== 'off';
    const journal = signalsOn ? recordDay(got[JOURNAL_KEY], (got[SIGNALS_KEY] || {}).bySymbol, syms, now.date) : { days: (got[JOURNAL_KEY] || {}).days || {} };
    if (Object.keys(journal.days).length) {
      gradeDays(journal, bars);
      score = scoreJournal(journal, Date.now());
      writes[JOURNAL_KEY] = journal;
      writes[SIGNAL_SCORE_KEY] = score;
    }

    // 2) 미국 주요 기업 실적일(30일) — 못 받으면 지난번 것을 그대로 써요
    const prev = got[DAILY_KEY] || {};
    let earnings = prev.earnings || [];
    if (process.env.FINNHUB_API_KEY) {
      try {
        const r = await fetch('https://finnhub.io/api/v1/calendar/earnings?from=' + isoAddDays(now.date, -1) + '&to=' + isoAddDays(now.date, 30) + '&token=' + process.env.FINNHUB_API_KEY, { signal: AbortSignal.timeout(8000) });
        const d = r.ok ? await r.json() : null;
        if (d && Array.isArray(d.earningsCalendar)) earnings = d.earningsCalendar.filter((e) => EARNINGS_WATCH[e.symbol]).map((e) => ({ symbol: e.symbol, date: e.date, hour: e.hour || null }));
      } catch (e) { /* 주소에 열쇠가 있어서 오류 내용은 기록하지 않아요 */ }
    }

    // 3) 들고 있는 주식(켜진 전략)과 하루 요약
    const customs = await kvGetJson(CUSTOM_KEY, []);
    const onMap = enabledMapOf(got[CONFIG_KEY] || {});
    const ids = STRATEGY_IDS.filter((id) => onMap[id] && !RETIRED_IDS.includes(id)).concat(customs.filter((c) => c.enabled !== false).map((c) => c.id));
    const loaded = await loadAccounts(ids), held = [];
    if (loaded) {
      try { await attachLivePrices(loaded.accounts, token, normalizeCosts(got[COST_CONFIG_KEY] || null)); } catch (e) { /* 시세가 없으면 개수만 보여줘요 */ }
      Object.values(loaded.accounts).forEach((a) => Object.values(a.kr.positions || {}).forEach((p) => held.push({ name: p.name, pnl: p.unrealizedPnlAmount || 0 })));
    }
    const names = Object.assign({}, STRATEGY_NAMES);
    customs.forEach((c) => { names[c.id] = c.name; });
    const isTrading = tradingDayFn((got[KR_HOLIDAYS_KEY] || {}).dates);
    let next = isoAddDays(now.date, 1);
    while (!isTrading(next)) next = isoAddDays(next, 1);
    const summary = buildSummary({
      date: now.date, now: Date.now(), trades: got[TRADES_KEY_PREFIX + now.date], isSell: isSellSide, names, held, indexRows, watch: got[WATCH_KEY], score, health: got[HEALTH_KEY],
      events: upcoming(earnings, Date.now(), Date.parse(next + 'T23:59:00+09:00'))
    });
    const sentBefore = prev.sentDay === now.date;
    writes[DAILY_KEY] = { last: summary, earnings, sentDay: now.date, list: [summary].concat((prev.list || []).filter((x) => x.date !== now.date)).slice(0, 10) };
    if (!(await kvMSetJson(writes))) { res.status(503).json({ error: '저장하지 못했어요.' }); return; }
    const sent = sentBefore ? false : await sendTelegramText(summaryText(summary)); // 저장된 뒤에 하루 한 번만 보내요
    try { await closeBroker(now.date); } catch (e) { console.error('auto-trade-status.js(broker close) error:', e); }
    res.status(200).json({ ok: true, date: now.date, bars: Object.keys(bars).length, journalDays: Object.keys(journal.days).length, sent, summary });
  } catch (e) {
    console.error('auto-trade-status.js(daily-close) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}
async function handleDaily(req, res) {
  const got = await kvMGetJson([DAILY_KEY]);
  if (!got) { res.status(503).json({ error: '저장소를 읽지 못했어요. 잠시 뒤 다시 해 주세요.' }); return; }
  const d = got[DAILY_KEY] || {};
  res.status(200).json({ ok: true, last: d.last || null, events: upcoming(d.earnings, Date.now(), Date.now() + 35 * 86400000).slice(0, 8) });
}
/* ==================== action=report-run / report (평일·주말 보고서) ====================
   report-run GET : kind=day 평일 21시대, kind=week 토요일·일요일 10시대(일요일은 토요일에 다 못 했을 때만). vercel.json 크론이 불러요.
                    이미 다 만든 보고서는 다시 만들지 않아서, 누가 여러 번 불러도 AI 비용이 늘지 않아요.
   report     GET : 목록과 보고서 하나(id 없으면 가장 최근 것) */
async function handleReport(req, res) {
  const got = await kvMGetJson([REPORT_INDEX_KEY]);
  if (!got) { res.status(503).json({ error: '저장소를 읽지 못했어요. 잠시 뒤 다시 해 주세요.' }); return; }
  const list = got[REPORT_INDEX_KEY] || [], want = String(req.query.id || ''), hit = want ? list.find((x) => x.id === want) : list[0];
  if (req.query.list === '1') { res.status(200).json({ ok: true, list }); return; }
  if (want && !hit) { res.status(404).json({ error: '그 보고서는 없어요.' }); return; }
  const doc = hit ? await kvMGetJson([REPORT_PREFIX + hit.id]) : {};
  if (!doc) { res.status(503).json({ error: '저장소를 읽지 못했어요. 잠시 뒤 다시 해 주세요.' }); return; }
  res.status(200).json({ ok: true, list, report: hit ? doc[REPORT_PREFIX + hit.id] || null : null });
}
// 보고서와 목록을 같이 저장해요. 오래된 보고서는 목록에서 빠지고 본문도 지워요(저장 공간이 끝없이 늘지 않게).
async function saveReport(doc, index) {
  const all = [{ id: doc.id, kind: doc.kind, date: doc.date, title: doc.title }].concat(index.filter((x) => x.id !== doc.id)).sort((a, b) => b.date.localeCompare(a.date));
  const keep = ['day', 'week'].flatMap((k) => all.filter((x) => x.kind === k).slice(0, REPORT_KEEP[k])), next = all.filter((x) => keep.includes(x));
  if (!(await kvMSetJson({ [REPORT_PREFIX + doc.id]: doc, [REPORT_INDEX_KEY]: next }))) return null;
  const old = all.filter((x) => !keep.includes(x)).map((x) => REPORT_PREFIX + x.id);
  if (old.length) await kvCommand(['DEL', ...old]);
  return next;
}
async function handleReportRun(req, res) {
  try {
    const week = req.query.kind === 'week', t0 = Date.now(), now = kstNowParts(), wd = new Date(now.date + 'T00:00:00Z').getUTCDay();
    if (week && wd !== 0 && wd !== 6) { res.status(200).json({ ok: true, skipped: 'weekday' }); return; }
    const pre = await kvMGetJson([KR_HOLIDAYS_KEY, REPORT_INDEX_KEY]);
    if (!pre) { res.status(503).json({ error: '저장소를 읽지 못했어요.' }); return; }
    const isTrading = tradingDayFn((pre[KR_HOLIDAYS_KEY] || {}).dates), last = lastClosedDay(t0, isTrading), index = pre[REPORT_INDEX_KEY] || [];
    let next = isoAddDays(last, 1);
    while (!isTrading(next)) next = isoAddDays(next, 1);
    // 평일 보고서는 장이 끝난 날 저녁부터 다음 날 새벽까지만. 더 늦으면 가격이 바뀌어서 "그날 현황"이 아니에요. 쉬는 날 저녁엔 만들 게 없어요.
    const fresh = last === now.date ? now.min >= 17 * 60 : isoAddDays(last, 1) === now.date && now.min < 7 * 60;
    if (!week && !fresh) { res.status(200).json({ ok: true, skipped: 'market' }); return; }
    const sat = wd === 0 ? isoAddDays(now.date, -1) : now.date, date = week ? sat : last, id = (week ? 'week:' : 'day:') + date;
    const from = week ? addDays(sat, -5) : last, to = week ? addDays(sat, -1) : last;
    const before = index.find((x) => x.kind === 'day' && x.date < from); // 지난 보고서의 지갑과 견줘서 그날·그 주에 번 돈을 알아요
    const dates = [];
    for (let d = from; d <= to; d = isoAddDays(d, 1)) dates.push(d);
    const months = Array.from(new Set([from, to].map((d) => DAILY_KEY_PREFIX + d.slice(0, 7))));
    const got = await kvMGetJson([CONFIG_KEY, CUSTOM_KEY, COST_CONFIG_KEY, WALLET_KEY, WATCH_KEY, DAILY_KEY, HEALTH_KEY, GATE_KEY, EVOLVE_KEY, NEW_HIGH_KEY, AVOID_KEY, REPORT_PREFIX + id]
      .concat(before ? [REPORT_PREFIX + before.id] : [], months, dates.map((d) => TRADES_KEY_PREFIX + d)));
    if (!got) { res.status(503).json({ error: '저장소를 읽지 못했어요.' }); return; }
    const saved = got[REPORT_PREFIX + id];
    if (saved && !saved.partial && (week || saved.summary || saved.aiTries >= 3)) { res.status(200).json({ ok: true, skipped: 'done', id }); return; }
    if (!(await holdRun('report-' + (week ? 'week' : 'day')))) { res.status(200).json({ ok: true, skipped: 'busy' }); return; }

    // 계좌(모든 전략 — 꺼진 전략이 들고 있는 것도 지갑에 들어가요)와 지금 시세
    const cfg = got[CONFIG_KEY] || {}, customs = Array.isArray(got[CUSTOM_KEY]) ? got[CUSTOM_KEY] : [], onMap = enabledMapOf(cfg);
    const names = Object.assign({}, STRATEGY_NAMES, Object.fromEntries(customs.map((c) => [c.id, c.name])));
    const loaded = await loadAccounts(STRATEGY_IDS.concat(customs.map((c) => c.id)));
    if (!loaded) { res.status(503).json({ error: '저장소를 읽지 못했어요.' }); return; }
    const accounts = loaded.accounts, token = await getKisToken();
    try { await attachLivePrices(accounts, token, normalizeCosts(got[COST_CONFIG_KEY] || null)); } catch (e) { console.error('auto-trade-status.js(report prices) error:', e); }
    const ids = STRATEGY_IDS.filter((x) => onMap[x] && !RETIRED_IDS.includes(x)).concat(customs.filter((c) => c.enabled !== false).map((c) => c.id));
    const ymd = last.replace(/-/g, ''), indexRows = await fetchIndexDaily(token, isoAddDays(last, -130).replace(/-/g, ''), ymd);
    // 어제까지가 아니라 마지막 거래일 종가까지 본 흐름이에요. 다음 거래일에 엔진이 보는 값과 같아요.
    const trend = indexRows.length && indexRows[indexRows.length - 1].date === ymd ? bearTrendOf(indexRows.map((r) => r.close)) : null;
    const plan = planRows({ ids, names, cfg, trend, next, evolve: got[EVOLVE_KEY], newHigh: got[NEW_HIGH_KEY], accounts });
    const trades = tradeRows(dates.flatMap((d) => got[TRADES_KEY_PREFIX + d] || []), names, isSellSide);
    const common = {
      date, next, now: t0, plan, sells: planSells({ next, newHigh: got[NEW_HIGH_KEY], accounts, names }), held: holdings(accounts, names, last),
      wallet: walletSummary(accounts, got[WALLET_KEY]), usWallet: usWalletSummary(accounts),
      events: upcoming((got[DAILY_KEY] || {}).earnings, t0, Date.parse((week ? isoAddDays(next, 4) : next) + 'T23:59:00+09:00')).slice(0, 8).map((e) => ({ when: e.when, name: e.name, why: e.why }))
    };
    const old = before ? got[REPORT_PREFIX + before.id] : null, prev = old && old.wallet ? { date: old.date, kr: old.wallet.kr, us: old.wallet.us } : null;
    const pctFrom = (startYmd) => { const a = indexRows.filter((r) => r.date < startYmd).pop(), b = indexRows[indexRows.length - 1]; return a && b && b.date >= startYmd ? Math.round((b.close / a.close - 1) * 1000) / 10 : null; };

    if (!week) {
      const flows = {}, syms = FIXED_UNIVERSE.map((u) => u.symbol), nameOf = (s) => FIXED_UNIVERSE.find((u) => u.symbol === s).name;
      const [flow, sectors] = await Promise.all([fetchMarketFlow(token, ymd), fetchSectors(token)]);
      for (let i = 0; i < syms.length; i += 8) await Promise.all(syms.slice(i, i + 8).map(async (s) => { flows[s] = await fetchInvestorFlow(token, s); }));
      const day = (ms) => new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10);
      const news = ((got[WATCH_KEY] || {}).items || []).filter((x, i, a) => x.top && day(x.at) === date && a.findIndex((y) => y.title === x.title) === i).slice(0, 6).map((x) => ({ title: x.title, text: x.sum, dir: x.dir || 0 }));
      const doc = buildDayReport(Object.assign(common, { flow, sectors, stockFlow: topFlows(flows, nameOf, ymd), evolve: got[EVOLVE_KEY], daily: (got[DAILY_KEY] || {}).last, prevWallet: prev, news, trades, k200: pctFrom(ymd) }));
      // 숫자부터 저장하고, 요약 글은 그다음에(AI가 늦거나 안 돼도 보고서는 볼 수 있게). 하루에 세 번까지만 불러요.
      doc.aiTries = (saved && saved.aiTries) || 0; doc.summary = (saved && saved.summary) || null;
      let list = await saveReport(doc, index);
      if (!list) { res.status(503).json({ error: '저장하지 못했어요.' }); return; }
      if (doc.aiTries < 3) {
        const s = await writeDaySummary(doc, 40_000);
        doc.aiTries++;
        if (s.summary) doc.summary = s.summary; else console.error('auto-trade-status.js(report summary):', s.error);
        doc.partial = doc.missing.length > 0 || (!doc.summary && doc.aiTries < 3);
        list = await saveReport(doc, list);
        if (!list) { res.status(503).json({ error: '저장하지 못했어요.' }); return; }
      }
      res.status(200).json({ ok: true, id, partial: doc.partial, missing: doc.missing, ms: Date.now() - t0 }); return;
    }

    const sold = trades.filter((t) => t.pct !== null && t.side !== 'BUY').sort((a, b) => b.pct - a.pct);
    const doc = buildWeekReport(Object.assign(common, {
      from, to, pnl: weekPnl(Object.fromEntries(months.map((k) => [k, got[k]])), names, from, to), prev, k200: pctFrom(from.replace(/-/g, '')), health: got[HEALTH_KEY],
      gate: ((got[GATE_KEY] || {}).rows || []).map((r) => ({ name: r.name, verdict: r.verdict, sells: r.sells })), best: sold[0] || null, worst: sold.length > 1 ? sold[sold.length - 1] : null
    }));
    // 숫자부터 저장해 두면, AI가 늦어서 끊겨도 보고서는 볼 수 있어요.
    doc.aiTries = ((saved && saved.aiTries) || 0) + 1;
    if (saved && saved.feedback) { doc.feedback = saved.feedback; doc.ideas = saved.ideas || []; doc.aiTries = saved.aiTries; }
    let list = await saveReport(doc, index);
    if (!list) { res.status(503).json({ error: '저장하지 못했어요.' }); return; }
    if (!doc.feedback && doc.aiTries <= 3) {
      const olds = index.filter((x) => x.kind === 'week' && x.id !== id).slice(0, 8), past = (olds.length ? await kvMGetJson(olds.map((x) => REPORT_PREFIX + x.id)) : {}) || {};
      const fb = await writeFeedback(doc, trades, Object.values(past).flatMap((p) => p.ideas || []), (got[AVOID_KEY] || {}).items || DEFAULT_AVOID, 140_000);
      if (fb.feedback) Object.assign(doc, fb); else { doc.aiError = fb.error; console.error('auto-trade-status.js(report ai):', fb.error); }
    }
    // 아이디어마다 최근 1년 4개월을 백테스트해요(손대지 않고 그대로 보여 줘요).
    for (const idea of doc.ideas) {
      const left = 285_000 - (Date.now() - t0);
      if (idea.test || left < 30_000) continue;
      const d = await callBacktest('mode=strategy&ids=draft&start=' + isoAddDays(last, -485) + '&end=' + last + '&cash=10000000&rule=' + encodeURIComponent(JSON.stringify(idea.raw)), Math.min(70_000, left - 10_000));
      idea.test = d && d.results ? judgeIdea(d.results[0], (d.benchmark || {}).equalWeightPct) : null;
    }
    doc.partial = doc.missing.length > 0 || (doc.feedback ? doc.ideas.some((i) => !i.test) : doc.aiTries < 3);
    list = await saveReport(doc, list);
    if (!list) { res.status(503).json({ error: '저장하지 못했어요.' }); return; }
    res.status(200).json({ ok: true, id, partial: doc.partial, missing: doc.missing, ideas: doc.ideas.length, ms: Date.now() - t0 });
  } catch (e) {
    console.error('auto-trade-status.js(report-run) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}
async function callBacktest(path, ms) {
  try { const r = await fetch(SITE_URL + '/api/backtest?' + path, { signal: AbortSignal.timeout(ms) }); return r.ok ? await r.json() : null; } catch (e) { return null; }
}
// 백테스트용 과거 가격을 오늘 것까지 준비해요(이미 받은 건 다시 안 받아요).
async function prepareBars(t0, limitMs) {
  for (let b = 0, n = 1; b < n && b < 12; b++) {
    const d = Date.now() - t0 < limitMs ? await callBacktest('mode=strategy-prep&batch=' + b, 60_000) : null;
    if (!d || !d.ok) return false;
    n = d.batches;
  }
  return true;
}
// 마지막 거래일에 실제로 산 종목·시각과 백테스트를 비교해 저장하고, 어긋나면 점검표·홈 알림에 바로 보이게 해요.
async function handleMatchRun(req, res) {
  try {
    if (!(await holdRun('match'))) { res.status(200).json({ ok: true, skipped: 'busy' }); return; }
    const t0 = Date.now(), got = await kvMGetJson([KR_HOLIDAYS_KEY, MATCH_KEY, CONFIG_KEY, CHANGES_KEY, CUSTOM_KEY]);
    if (!got) { res.status(503).json({ error: '저장소를 읽지 못했어요.' }); return; }
    if (!(got[CONFIG_KEY] || {}).enabled) { res.status(200).json({ ok: true, skipped: 'off', message: '자동매매가 꺼져 있어요.' }); return; }
    const last = lastClosedDay(t0, tradingDayFn((got[KR_HOLIDAYS_KEY] || {}).dates));
    // ?date=YYYY-MM-DD: 토스 자료가 늦게 올라온 날을 다시 비교할 때(마지막 거래일보다 뒤는 안 돼요)
    const asked = String(req.query.date || '');
    const date = /^\d{4}-\d{2}-\d{2}$/.test(asked) && asked <= last ? asked : last;
    if (!(await prepareBars(t0, 180_000))) { res.status(503).json({ error: '과거 가격을 준비하지 못했어요.' }); return; }
    if (enabledMapOf(got[CONFIG_KEY]).evolved) await callBacktest('mode=evolve', 30_000); // gate-run이 진화형 목록을 못 정했으면 여기서 한 번 더(이미 정했으면 바로 끝나요)
    const d = await callBacktest('mode=reconcile&date=' + date, Math.max(5000, 270_000 - (Date.now() - t0)));
    if (!d || !d.ok) { res.status(503).json({ error: '백테스트를 돌리지 못했어요.' }); return; }
    // 지수 값이 없던 날은 시장 필터를 KODEX 200으로 대신 계산해서 멀쩡해도 어긋나 보여요(2026-12-14·15).
    // 2026-12-22부터는 엔진이 받은 코스피200 기록(INDEX_TAPE_KEY)이 있어 토스가 끊겨도 비교해요. 기록도 코스피 분봉도 없는 날만 빼요.
    // 다른 이유로 건너뛰는 날보다 먼저 봐요: 예전에 넣어 둔 그날 비교를 지워야 해서요.
    // 그런 날은 비교에서 빼고(예전에 넣었으면 지워요), 토스 연결 문제는 점검표 "토스 연결"이 알려요.
    if (d.hasIndexMinute === false) {
      const kept = { at: Date.now(), days: ((got[MATCH_KEY] && got[MATCH_KEY].days) || []).filter((x) => x.date !== date) };
      if (!(await kvSetJson(MATCH_KEY, kept))) { res.status(503).json({ error: '저장하지 못했어요.' }); return; }
      await refreshMatchItem(kept);
      res.status(200).json({ ok: true, skipped: 'index', date }); return;
    }
    // 분봉이 없으면 산 시각을 비교할 수 없어요. 계좌를 되돌리지 못했을 때도 멀쩡한데 어긋나 보여서 저장하지 않아요.
    if (!d.hasMinutes || !d.fromAccount) { res.status(200).json({ ok: true, skipped: d.hasMinutes ? 'account' : 'minutes', date }); return; }
    const state = addMatchDay(got[MATCH_KEY], date, comparableRows(d.rows, date, got[CONFIG_KEY], got[CHANGES_KEY], got[CUSTOM_KEY]).map((r) => compareRow(r)), Date.now());
    if (!(await kvSetJson(MATCH_KEY, state))) { res.status(503).json({ error: '저장하지 못했어요.' }); return; }
    await refreshMatchItem(state);
    res.status(200).json({ ok: true, date, ms: Date.now() - t0, rows: state.days[0].rows, judge: judgeMatch(state) });
  } catch (e) {
    console.error('auto-trade-status.js(match-run) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}
/* ==================== action=evening-run / evening (저녁 가격 기록, 기록만) ====================
   evening-run GET : vercel.json 크론이 평일 16~19시대에 불러요. 들고 있는 종목의 저녁 가격을 기록하고, 목표가·손절가에 닿았으면 남겨요.
   evening     GET : 기록 요약(저녁에 팔았다면 실제보다 나았는지)과 최근 기록 */
async function handleEveningRun(req, res) {
  try {
    const now = Date.now();
    const pre = await kvMGetJson([KR_HOLIDAYS_KEY]);
    if (!pre) { res.status(503).json({ error: '저장소를 읽지 못했어요.' }); return; }
    const due = eveningDue(now, (pre[KR_HOLIDAYS_KEY] || {}).dates);
    if (!due.ok) { res.status(200).json({ ok: true, skipped: due.why }); return; }
    if (!(await holdRun('evening'))) { res.status(200).json({ ok: true, skipped: 'busy' }); return; }
    const posKeys = STRATEGY_IDS.map((id) => keysFor(id, 'KR').positionsKey);
    const got = await kvMGetJson([EVENING_KEY, METHODS_KEY].concat(posKeys));
    if (!got) { res.status(503).json({ error: '저장소를 읽지 못했어요.' }); return; }
    const token = await getKisToken();
    const log = await kvGetJson(LOG_KEY, []);
    const r = await runEvening(got, Array.isArray(log) ? log : [], (sym) => fetchEveningQuote(token, sym), now);
    if (!(await kvSetJson(EVENING_KEY, r.state))) { res.status(503).json({ error: '저장하지 못했어요.' }); return; }
    res.status(200).json({ ok: true, ...r.state.lastRun, added: r.added });
  } catch (e) {
    console.error('auto-trade-status.js(evening-run) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}
async function handleEvening(req, res) {
  try {
    const st = await kvGetJson(EVENING_KEY, null);
    res.status(200).json({ ok: true, summary: eveningSummary(st), lastRun: st ? st.lastRun : null, events: st ? (st.events || []).slice(0, 50) : [] });
  } catch (e) {
    console.error('auto-trade-status.js(evening) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}
/* ==================== action=us-run (미국 지수 전략 예비 실행) ====================
   vercel.json 크론이 미국 장중(한국 밤 0시대·1시대)에 불러요. cron-job.org가 밤에 쉬거나 멈춰도 하루 한 번은 판단하게요.
   판단은 엔진이 하루 한 번만 하니(usIndexDue) 여러 번 불러도 매매가 늘지 않아요. */
async function handleUsRun(req, res) {
  try {
    const got = await kvMGetJson([CONFIG_KEY, US_INDEX_STATE_KEY, US_STRONG_STATE_KEY, US_STRONG_PLAN_KEY]);
    if (!got) { res.status(503).json({ error: '저장소를 읽지 못했어요.' }); return; }
    const cfg = got[CONFIG_KEY] || {}, on = enabledMapOf(cfg), ny = nyNow(Date.now()).date, strong = got[US_STRONG_STATE_KEY] || {}, plan = got[US_STRONG_PLAN_KEY];
    // 강한 종목을 바꾸는 날이면 살 종목부터 정해요. 엔진(60초)이 하기엔 오래 걸려서 여기(300초)서 해 두고, 엔진은 읽기만 해요.
    // 엔진이 먼저 돌아 "목록 없음"으로 10분 쉬고 있을 수 있어서, 그 쉬는 시간은 무시하고 확인해요.
    const needPlan = cfg.enabled && on[US_STRONG_ID] !== false && usIndexDue(Object.assign({}, strong, { lastTryAt: 0 }), true, Date.now()) && strongRebalanceDue(strong, ny) && !(plan && plan.date === ny);
    if (!needPlan && !usIndexDue(got[US_INDEX_STATE_KEY], on[US_INDEX_ID] !== false, Date.now()) && !usIndexDue(strong, on[US_STRONG_ID] !== false, Date.now())) { res.status(200).json({ ok: true, skipped: 'not-due' }); return; }
    if (!(await holdRun('us-run'))) { res.status(200).json({ ok: true, skipped: 'busy' }); return; }
    let planned = null;
    if (needPlan) {
      try {
        const token = await getKisToken(), made = await buildStrongPlan((excd, sym, from, to) => fetchOverseasHistoryRange(token, excd, sym, from, to), ny);
        planned = !!made && !!(await kvMSetJson({ [US_STRONG_PLAN_KEY]: made, [US_STRONG_STATE_KEY]: Object.assign({}, strong, { lastTryAt: 0 }) }));
      } catch (e) { planned = false; console.error('auto-trade-status.js(us-strong plan) error:', e); }
    }
    let code = 200, out = {};
    const inner = { status(c) { code = c; return inner; }, json(o) { out = o; return inner; }, setHeader() { return inner; } };
    await runEngine({ method: 'GET', headers: {}, query: { key: process.env.AUTO_TRADE_SECRET } }, inner);
    res.status(code).json(out.error ? { error: out.error } : { ok: true, skipped: out.reason || null, trades: (out.actions || []).filter((a) => US_ONLY_IDS.includes(a.strategy)).length, ...(planned === null ? {} : { planned }) });
  } catch (e) {
    console.error('auto-trade-status.js(us-run) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}
/* ==================== action=jobs-retry (끊긴 예약 작업 다시 돌리기) ====================
   vercel.json 크론이 17시대·21시대·1시대에 불러요. 실패하거나 시간초과로 끊긴 작업이 없으면 바로 끝나요(_jobs.js). */
async function handleJobsRetry(req, res) {
  if (!(await holdRun('jobs-retry'))) { res.status(200).json({ ok: true, skipped: 'busy' }); return; }
  const out = await retryJobs(SITE_URL);
  res.status(out.error ? 503 : 200).json(out);
}
async function handleGateRun(req, res) {
  try {
    if (!(await holdRun('gate'))) { res.status(200).json({ ok: true, skipped: 'busy' }); return; }
    const t0 = Date.now(), today = todayKST();
    const monthKeys = [];
    for (let m = GATE_FROM.slice(0, 7); m <= today.slice(0, 7); m = isoAddDays(m + '-01', 32).slice(0, 7)) monthKeys.push(DAILY_KEY_PREFIX + m);
    const got = await kvMGetJson([CONFIG_KEY, CUSTOM_KEY, CHANGES_KEY, GATE_KEY].concat(monthKeys));
    if (!got) { res.status(503).json({ error: '저장소를 읽지 못했어요.' }); return; }
    const customs = (got[CUSTOM_KEY] || []).filter((c) => c.enabled !== false), onMap = enabledMapOf(got[CONFIG_KEY] || {});
    const ids = STRATEGY_IDS.filter((id) => onMap[id] && !RETIRED_IDS.includes(id) && !US_ONLY_IDS.includes(id)).concat(customs.map((c) => c.id)); // 미국 지수는 코스피200과 견줄 수 없어서 카드의 "그냥 보유"와 비교해요
    const names = Object.assign({}, STRATEGY_NAMES);
    customs.forEach((c) => { names[c.id] = c.name; });
    const months = Object.fromEntries(monthKeys.map((k) => [k, got[k]]));
    const indexRows = await fetchIndexDaily(await getKisToken(), isoAddDays(GATE_FROM, -10).replace(/-/g, ''), today.replace(/-/g, ''));
    const list = ids.map((id) => Object.assign({ id, name: names[id] || id }, gateSince(id, got[CHANGES_KEY])));
    list.forEach((s) => { s.real = realizedSince(months, s.id, s.since); s.market = indexSince(indexRows, s.since); s.sim = null; });

    // 같은 기간 백테스트: 과거 가격을 오늘 것까지 준비한 뒤, 시작일이 같은 전략끼리 한 번에 계산해요.
    if (onMap['new-high']) await callBacktest('mode=newhigh', 60_000); // 52주 신고가: 20시대에 못 정했으면 여기서 한 번 더(이미 정했으면 바로 끝나요)
    const api = callBacktest, ready = await prepareBars(t0, 150_000);
    let cut = !ready; // 백테스트 비교까지 다 끝내지 못했는지. 그러면 jobs-retry가 다시 돌려요
    if (ready) {
      await callBacktest('mode=evolve', 30_000); // 진화형: 다음 거래일에 살 종목을 정해요(이미 정했으면 바로 끝나요)
      const groups = {};
      list.filter((s) => s.real.sells > 0).forEach((s) => { (groups[s.since] = groups[s.since] || []).push(s); });
      // 실제처럼 켜진 전략 모두가 1천만원을 함께 쓰게 돌리고, 그중 시작일이 같은 전략의 결과만 가져와요.
      for (const since of Object.keys(groups)) {
        const part = groups[since], left = 270_000 - (Date.now() - t0);
        if (left < 5000) { cut = true; break; }
        const d = await api('mode=strategy&ids=' + encodeURIComponent(ids.slice(0, 12).join(',')) + '&together=1&start=' + since + '&end=' + today + '&cash=10000000', left);
        ((d && d.results) || []).forEach((r) => {
          const s = part.find((x) => x.id === r.id);
          if (s && !r.skipped && typeof r.realizedPnl === 'number') s.sim = r.realizedPnl / 10_000_000 * 100; // 실제와 똑같이 "판 것"만 세요
        });
      }
    }
    const doc = { at: Date.now(), date: today, rule: GATE_RULE, rows: list.map(judgeGate) };
    if (!(await kvSetJson(GATE_KEY, doc))) { res.status(503).json({ error: '저장하지 못했어요.' }); return; }
    res.status(200).json(Object.assign({ ok: true, simReady: ready, partial: cut, ms: Date.now() - t0 }, doc));
  } catch (e) {
    console.error('auto-trade-status.js(gate-run) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}
async function handleGate(req, res) {
  const got = await kvMGetJson([GATE_KEY]);
  if (!got) { res.status(503).json({ error: '저장소를 읽지 못했어요. 잠시 뒤 다시 해 주세요.' }); return; }
  res.status(200).json(Object.assign({ ok: true, rule: GATE_RULE, rows: [] }, got[GATE_KEY] || {}));
}

/* ==================== 진입점 ==================== */

export default async function handler(req, res) {
  if (!kvReady()) {
    res.status(500).json({ error: 'KV(Upstash Redis)가 설정되지 않았습니다.' });
    return;
  }
  const action = (req.query.action || 'config').trim();
  if (action === 'log') return handleLog(req, res);
  if (action === 'trades-search') return handleTradesSearch(req, res);
  if (action === 'home') return handleHome(req, res);
  if (action === 'todo-dismiss') return handleTodoDismiss(req, res);
  if (action === 'strategy-pnl') return handlePeriodPnl(req, res);
  if (action === 'changes') return handleChanges(req, res);
  if (action === 'custom') return handleCustom(req, res);
  if (action === 'manual-edit') return handleManualEdit(req, res);
  if (action === 'cost-config') return handleCostConfig(req, res);
  if (action === 'daytrade-config') return handleDaytradeConfig(req, res);
  if (action === 'strategies') return handleStrategies(req, res);
  if (action === 'strategy-toggle') return handleStrategyToggle(req, res);
  if (action === 'reset-account') return handleResetAccount(req, res);
  if (action === 'calendar') return handleCalendar(req, res);
  if (action === 'calendar-day') return handleCalendarDay(req, res);
  if (action === 'ai-usage') return handleAiUsage(req, res);
  if (action === 'ai-config') return handleAiConfig(req, res);
  if (action === 'experiments') return handleExperiments(req, res);
  if (action === 'reset-all-risk') return handleResetAllRisk(req, res);
  if (action === 'scorecard') return handleScorecard(req, res);
  if (action === 'scorecard-weights') return handleScorecardWeights(req, res);
  if (action === 'scorecard-detail') return handleScorecardDetail(req, res);
  if (action === 'deep-eval') return handleDeepEval(req, res);
  if (action === 'chat') return handleChat(req, res);
  if (action === 'pick-config') return handlePickConfig(req, res);
  if (action === 'methods') return handleMethods(req, res);
  if (action === 'universe') return handleUniverse(req, res);
  if (action === 'avoid-list') return handleAvoidList(req, res);
  if (action === 'signals') return handleSignals(req, res);
  if (action === 'watch') return handleWatch(req, res);
  if (action === 'watch-run') return runJob('watch-run', handleWatchRun, req, res);
  if (action === 'health') return handleHealth(req, res);
  if (action === 'health-run') return runJob('health-run', handleHealthRun, req, res);
  if (action === 'usage') return handleUsage(req, res);
  if (action === 'daily-close') return runJob('daily-close', handleDailyClose, req, res);
  if (action === 'daily') return handleDaily(req, res);
  if (action === 'broker') return handleBroker(req, res);
  if (action === 'report') return handleReport(req, res);
  if (action === 'report-run') return req.query.kind === 'week' ? runJob('report-week', handleReportRun, req, res) : runJob('report-day', handleReportRun, req, res);
  if (action === 'gate-run') return runJob('gate-run', handleGateRun, req, res);
  if (action === 'match-run') return runJob('match-run', handleMatchRun, req, res);
  if (action === 'gate') return handleGate(req, res);
  if (action === 'evening-run') return runJob('evening-run', handleEveningRun, req, res);
  if (action === 'evening') return handleEvening(req, res);
  if (action === 'mix') return handleMix(req, res);
  if (action === 'mix-run') return runJob('mix-run', handleMixRun, req, res);
  if (action === 'us-run') return runJob('us-run', handleUsRun, req, res);
  if (action === 'jobs-retry') return handleJobsRetry(req, res);
  return handleConfig(req, res);
}
