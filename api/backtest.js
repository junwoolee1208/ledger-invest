// /api/backtest.js
// "전략연구실" 탭의 백테스트 + 진화형 탐색 기능을 모두 담당합니다 (원래 backtest.js / backtest-evolve.js /
// evolve-auto.js 세 개의 파일이었는데, Vercel 무료(Hobby) 플랜의 "배포당 서버리스 함수 12개" 제한을
// 넘어서 배포가 실패하는 문제가 생겨 하나의 함수로 합쳤습니다. 동작 로직은 그대로이고, 어떤 기능을
// 쓸지는 쿼리 파라미터 mode로 구분합니다.
//
// mode=presets (기본값, 생략 가능): 고정 9개 전략(가중치·청산·사이징 조합)을 과거 데이터로 한 번에
//   비교하고 AI가 피드백을 줍니다. 예전 /api/backtest 와 동일.
// mode=strategy-prep / strategy / method-search: 고정 50종목으로 실제 자동매매 전략을 기간 백테스트하고,
//   사는/파는 방법 조합을 비교해요(로직은 _strategy-sim.js, 설명은 아래 해당 함수 위 주석).
// mode=evolve: 진화형 자동탐색. 사이클 지도(_cycle.js)로 다음 거래일에 살 종목을 정해요.
//   prep=1이면 과거 가격부터 받아요(vercel.json 크론 19시대·아침 7시대). 밤의 gate-run·match-run과 화면 버튼도 불러요. 정해진 날은 다시 계산하지 않아요.

import { getKisToken, kisHeaders, num, KIS_BASE, fetchKisJson } from './_kis.js';
import {
  fetchSymbolHistory, fetchSymbolHistoryRange, fetchOverseasHistoryRange, fetchInvestorTrend,
  annotateWithFactors, runBacktest, classifyRegimeByDate, REGIME_LABELS, STARTING_CASH, FEE_PCT
} from './_backtest-core.js';
import { DEFAULT_LINEAGES, describeStrategy, advanceGeneration } from './_evolve-core.js';
import { MARKET_STATES, SHAPES, cyclePicks, cyclePlan } from './_cycle.js'; // 진화형 자동탐색: 사이클 지도로 살 종목 정하기
import { NEW_HIGH, NEW_HIGH_KEY, newHighName, newHighPlan, newHighPool } from './_newhigh.js'; // 52주 신고가: 다음 거래일에 살 종목·팔 종목 정하기
import { tradingDayFn, lastClosedDay } from './_healthcheck.js';
import { runJob } from './_jobs.js'; // 예약 작업: 걸린 시간 기록
import { EVOLVE_KEY, prepAll } from './_nightplan.js'; // 밤에 살 종목 목록을 놓치지 않게 과거 가격부터 다 받기
import { kvCommand, kvGetJson, kvSetJson, kvReady, kvMGetJson, kvMSetJson } from './_kv.js';
import { FIXED_UNIVERSE, INVERSE_ETF, universeName } from './_universe.js';
import { METHODS_KEY } from './_methods.js';
import { WALLET_KEY, WALLET_CASH, WALLET_BEFORE_KEY } from './_wallet.js';
import { prepareData, simulateStrategy, simulateTogether, searchMethods, walkForward, benchmarks, SIM_STRATEGY_IDS, SIM_NOTES, indexTapeOf } from './_strategy-sim.js';
import { normalizeRule, describeRule } from './_rules.js';
import { strategyEnabled, keysFor, STRATEGY_IDS, OWN_SETTINGS_IDS, WEIGHT_BASED_IDS } from './_strategies.js';
import { startOfDay } from './_match.js'; // 실제와 맞춰보기: 그날 아침 계좌 되돌리기
import { fetchIndexDaily } from './_bear.js';
import { dipAvgDaysOf, trendRestOf, calmRestOf } from './_entryrules.js'; // 급락 평단 낮추기 "사는 날" 설정을 백테스트에도 똑같이
import {
  MIN5_PREFIX, MIN5_INDEX_KEY, TOSS_META_KEY, KR_HOLIDAYS_KEY, INDEX_MIN_SYMBOL, INDEX_PROXY_SYMBOL, TOSS_SYNC_STATUS_KEY, INDEX_TAPE_KEY,
  validPacked, validMonth, validYmd, monthsBetween, minuteAccessor, unpackDay, MIN5_SUM_PREFIX, tapeQuoteFn
} from './_minute-data.js';
import { FLOW_STATE_KEY, flowMonthKey, collectDays, recordEstimates } from './_flow.js'; // 외국인·기관 매매 기록 모으기(기록만)
import { saveMinuteDocs, runMinuteFill, FILL_STATE_KEY } from './_minute-fill.js'; // 토스가 멈췄을 때 한국투자증권으로 분봉 채우기
const CUSTOM_KEY = 'autotrade:custom-strategies'; // auto-trade-status.js와 같은 키 — 조립한 전략(type:'rule')도 여기 있어요
import { loadCosts, buyCostPct, sellCostPct } from './_costs.js';
import { askClaude } from './_ai.js'; // AI 호출 공용 창구(사용량·예산·실패 이유 기록)

// 분봉으로 단타를 계산하면 저장소에서 읽는 양이 많아요.
// 예약 작업이 여기서 돌아서 300초까지 기다려요(Vercel 무료 플랜 최댓값, vercel.json의 fluid가 켜져 있어야 해요). 바꾸면 _jobs.js의 JOB_LIMIT_MS도 같이 바꿔요.
export const config = { maxDuration: 300 };

const CONFIG_KEY = 'autotrade:config';
// 자동 실행 때마다 이 중 하나를 무작위로 골라서 백테스트해요 — 특정 구간(예: 최근 1년만 좋았던 시기)에만
// 맞춰지는 걸 피하려고 1~4년 치 중 매번 다른 기간을 시도합니다.
const AUTO_LOOKBACK_OPTIONS_DAYS = [365, 730, 1095, 1460];
const CHANGES_KEY = 'autotrade:strategy-changes'; // auto-trade-check.js의 "전략 변경 이력"과 같은 키 — 소스만 'backtest'로 구분
const MAX_CHANGES = 200;
const STARTING_CASH_US = 7_000;

// ---- 시장 상황 적응형(regime) 탐색 — 상승/하락/횡보 × 평온/고변동 = 최대 6개 구간마다 따로 전략을 찾습니다 ----
const REGIME_KEY_PREFIX = 'backtest:evolution:regime:';
const REGIME_AUTO_LASTRUN_KEY = 'backtest:regime-evolve:lastrun';
const REGIME_ROTATION_KEY = 'backtest:regime-evolve:rotation'; // 매 실행마다 6구간 중 하나씩 돌아가며 탐색(한 번에 다 하면 느려서)
const REGIME_KOREAN = {
  bull: '상승장', bear: '하락장', sideways: '횡보장', calm: '평온', turbulent: '고변동'
};
function regimeLabelKo(label) {
  const [trend, vol] = label.split('-');
  return (REGIME_KOREAN[trend] || trend) + '·' + (REGIME_KOREAN[vol] || vol);
}

function todayKST() {
  // 서버 시간이 UTC라 KST(+9)로 보정해서 "날짜"를 계산합니다(auto-trade-check.js와 동일한 방식).
  const d = new Date(Date.now() + 9 * 60 * 60 * 1000);
  return d.toISOString().slice(0, 10);
}

/* ==================== mode=presets (고정 9개 전략 비교) ==================== */

const PRESETS = [
  { id: 'momentum_fixed', name: '모멘텀 중심 + 고정 손절/익절', weights: { momentum: 0.6, volume: 0.2, trend: 0.2, rsi: 0 }, buyThreshold: 0.3, exit: { type: 'fixed', stopLossPct: 5, takeProfitPct: 10 }, sizing: { type: 'equal', positionPct: 10, maxPositions: 5 } },
  { id: 'trend_trailing', name: '추세추종 + 트레일링스탑', weights: { momentum: 0.2, volume: 0.1, trend: 0.7, rsi: 0 }, buyThreshold: 0.3, exit: { type: 'trailing', trailingPct: 8 }, sizing: { type: 'equal', positionPct: 10, maxPositions: 5 } },
  { id: 'reversal_fixed', name: '역추세(RSI 과매도) + 타이트 손절', weights: { momentum: -0.3, volume: 0.1, trend: -0.2, rsi: 0.6 }, buyThreshold: 0.3, exit: { type: 'fixed', stopLossPct: 3, takeProfitPct: 6 }, sizing: { type: 'equal', positionPct: 10, maxPositions: 5 } },
  { id: 'volume_fixed', name: '거래량 중심 + 고정 손절/익절', weights: { momentum: 0.2, volume: 0.6, trend: 0.2, rsi: 0 }, buyThreshold: 0.3, exit: { type: 'fixed', stopLossPct: 5, takeProfitPct: 10 }, sizing: { type: 'equal', positionPct: 10, maxPositions: 5 } },
  { id: 'balanced', name: '복합 균형형', weights: { momentum: 0.25, volume: 0.25, trend: 0.25, rsi: 0.25 }, buyThreshold: 0.3, exit: { type: 'fixed', stopLossPct: 5, takeProfitPct: 10 }, sizing: { type: 'equal', positionPct: 10, maxPositions: 5 } },
  { id: 'concentrated', name: '모멘텀 + 집중투자(상위 2종목)', weights: { momentum: 0.6, volume: 0.2, trend: 0.2, rsi: 0 }, buyThreshold: 0.3, exit: { type: 'fixed', stopLossPct: 5, takeProfitPct: 10 }, sizing: { type: 'concentrated', positionPct: 35, maxPositions: 2 } },
  { id: 'balanced_trailing', name: '복합 균형형 + 트레일링스탑', weights: { momentum: 0.25, volume: 0.25, trend: 0.25, rsi: 0.25 }, buyThreshold: 0.3, exit: { type: 'trailing', trailingPct: 10 }, sizing: { type: 'equal', positionPct: 10, maxPositions: 5 } },
  { id: 'balanced_regime', name: '복합 균형형 + 시장상황 필터', weights: { momentum: 0.25, volume: 0.25, trend: 0.25, rsi: 0.25 }, buyThreshold: 0.3, exit: { type: 'fixed', stopLossPct: 5, takeProfitPct: 10 }, sizing: { type: 'equal', positionPct: 10, maxPositions: 5 }, regimeFilter: true },
  { id: 'baseline', name: '기준선(대조군, 조건 없음)', weights: { momentum: 0, volume: 0, trend: 0, rsi: 0 }, buyThreshold: -999, exit: { type: 'fixed', stopLossPct: 5, takeProfitPct: 10 }, sizing: { type: 'equal', positionPct: 10, maxPositions: 5 } }
];

async function askPresetFeedback(results, apiKey) {
  if (!apiKey) return null;
  const lines = results.map((r, i) =>
    `${i + 1}. ${r.name} — 총수익 ${r.totalReturnPct}%, MDD ${r.maxDrawdownPct}%, 거래 ${r.trades}회, 승률 ${r.winRate ?? '—'}%, ` +
    `평균익절 ${r.avgWinPct ?? '—'}%, 평균손절 ${r.avgLossPct ?? '—'}%, 손익비 ${r.profitFactor ?? '—'}, 시장노출 ${r.timeInMarketPct}%`
  ).join('\n');

  const prompt =
`아래는 서로 다른 매매 전략 9개를 같은 과거 데이터로 백테스트한 결과야 (수익률 높은 순으로 정렬됨).

${lines}

이 결과를 보고:
1. 1위 전략이 왜 잘됐는지 (예: 승률이 높아서인지, 손익비가 좋아서인지, 거래를 적게 해서인지 등 숫자 근거로) 설명해줘.
2. 최하위 전략이 왜 부진했는지 숫자 근거로 설명해줘.
3. 다음에 시도해볼 만한 개선 방향을 2가지 정도 구체적으로 제안해줘 (예: "익절 폭을 넓혀보면 어떨까" 같은 식).

한국어로 5~7문장 이내, 너무 원론적인 말 말고 위 숫자들을 직접 인용하면서 설명해줘.`;

  const ai = await askClaude({ feature: 'backtest-feedback', prompt, maxTokens: 4000 });
  return ai.ok ? ai.text : null;
}

async function handlePresets(req, res) {
  const rawSymbols = (req.query.symbols || '').split(',').map((s) => s.trim()).filter(Boolean);
  const krSymbols = rawSymbols.filter((s) => /^\d{6}$/.test(s)).slice(0, 15);
  const skippedNonKr = rawSymbols.length - krSymbols.length;

  if (krSymbols.length === 0) {
    res.status(400).json({ error: '백테스트할 국내 종목 코드가 없습니다. (해외 종목은 이번 백테스트에서 지원되지 않아요)' });
    return;
  }
  if (!process.env.KIS_APP_KEY || !process.env.KIS_APP_SECRET) {
    res.status(500).json({ error: 'KIS_APP_KEY / KIS_APP_SECRET이 설정되지 않았습니다.' });
    return;
  }

  const lookbackDays = Math.min(1825, Math.max(180, Number(req.query.days) || 730));

  try {
    const token = await getKisToken();
    const symbolMaps = {};
    const dateSet = new Set();

    for (const symbol of krSymbols) {
      const history = await fetchSymbolHistory(token, symbol, lookbackDays);
      if (history.length < 25) continue;
      const annotated = annotateWithFactors(history);
      const map = new Map();
      annotated.forEach((row) => { map.set(row.date, row); dateSet.add(row.date); });
      symbolMaps[symbol] = map;
    }

    const usedSymbols = Object.keys(symbolMaps);
    if (usedSymbols.length === 0) {
      res.status(404).json({ error: '유효한 과거 데이터를 가져오지 못했습니다.' });
      return;
    }
    const dates = Array.from(dateSet).sort();

    const costs = await loadCosts();
    const results = PRESETS.map((preset) => Object.assign({ id: preset.id, name: preset.name }, runBacktest(preset, symbolMaps, dates, { costs })))
      .sort((a, b) => b.totalReturnPct - a.totalReturnPct);

    const feedback = await askPresetFeedback(results, process.env.ANTHROPIC_API_KEY);

    res.status(200).json({
      symbols: usedSymbols,
      skippedNonKr,
      periodFrom: dates[0], periodTo: dates[dates.length - 1],
      startingCash: STARTING_CASH,
      feePct: Math.round((buyCostPct(costs, 'KR') + sellCostPct(costs, 'KR')) * 1000) / 1000, // 왕복 비용(매수+매도, 설정값 기준)
      broker: costs.broker,
      results,
      feedback,
      note: '가격/거래량 기반 팩터만 백테스트 가능해요(수급·호가·AI의견은 과거 이력이 없어 제외). 체결가는 종가 기준 단순화, 슬리피지는 반영 안 됐어요.'
    });
  } catch (e) {
    console.error('backtest.js(presets) error:', e);
    if (e.message === 'NO_KEYS') {
      res.status(500).json({ error: 'KIS_APP_KEY / KIS_APP_SECRET이 설정되지 않았습니다.' });
    } else {
      res.status(500).json({ error: '서버 오류가 발생했습니다.' });
    }
  }
}

/* ==================== mode=evolve (진화형 자동탐색: 사이클 지도) ====================
   마지막 거래일 종가까지 보고 다음 거래일에 살 종목을 정해요(계산은 _cycle.js).
   조회·계산만 하고, 정한 뒤에는 그날 목록을 바꾸지 않아서 로그인 없이 여러 번 불려도 결과가 같아요.
   저녁 7시대 크론이 prep=1로 불러서 가격부터 받고 정해요. 못 정했으면 밤(gate-run·match-run)과 다음 날 아침 7시대에 다시 해요. 화면의 "다음 거래일 보기" 버튼도 같은 주소예요. */
function freshLineages() {
  return DEFAULT_LINEAGES.map((l) => ({ id: l.id, label: l.label, head: l.head, bestEver: null, bestStats: null, generation: 0 }));
}
const cycleView = (s) => ({
  ok: true, date: s.date, asOf: s.asOf, state: s.state, stateName: MARKET_STATES[s.state], sectors: s.sectors, updatedAt: s.updatedAt,
  picks: s.picks.map((p) => { const [shape, , flow] = p.cell.split('|'); return { symbol: p.symbol, name: p.name, sector: p.sector, why: SHAPES[shape] + (flow === 'S' ? ' · 강한 업종' : ' · 약한 업종'), avgPct: p.avgPct }; })
});
async function handleEvolve(req, res) {
  try {
    const got = await kvMGetJson([EVOLVE_KEY, KR_HOLIDAYS_KEY]);
    if (!got) { res.status(503).json({ error: '저장소를 읽지 못했어요. 잠시 뒤 다시 해 주세요.' }); return; }
    const saved = got[EVOLVE_KEY] && got[EVOLVE_KEY].picks ? got[EVOLVE_KEY] : null; // picks가 없으면 예전 방식의 기록
    const now = Date.now(), isTrading = tradingDayFn((got[KR_HOLIDAYS_KEY] || {}).dates), last = lastClosedDay(now, isTrading);
    let next = new Date(Date.parse(last) + 86400000).toISOString().slice(0, 10);
    while (!isTrading(next)) next = new Date(Date.parse(next) + 86400000).toISOString().slice(0, 10);
    if (saved && saved.date === next) { res.status(200).json(cycleView(saved)); return; }

    if (req.query.prep === '1') {
      // 장중에 받으면 덜 끝난 값이라 종가가 확정된 뒤에만 받아요(그날 저녁이거나 다음 날 장이 열리기 전).
      const kst = new Date(now + 9 * 3600 * 1000), today = kst.toISOString().slice(0, 10), h = kst.getUTCHours();
      if (isTrading(today) && h >= 9 && h < 16) { res.status(409).json({ error: '장이 끝난 뒤(16시부터) 정할 수 있어요.' }); return; }
      if ((await kvCommand(['SET', 'lock:evolve-prep', '1', 'NX', 'EX', '310'])) !== 'OK') { res.status(409).json({ error: '지금 정하는 중이에요. 잠시 뒤 다시 해 주세요.' }); return; }
      if (!(await prepAll(prepBatch, 200_000))) { res.status(503).json({ error: '과거 가격을 다 받지 못했어요. 다음 실행에서 이어서 해요.', needPrep: true }); return; }
    }
    const input = await loadSimInputs();
    if (input.error) { res.status(503).json({ error: input.error }); return; }
    // 마지막 거래일 종가까지 있어야 정해요(장중에 받은 덜 끝난 값·하루 밀린 값으로 정하면 엉뚱한 종목을 사요).
    // 새 값을 못 받은 종목은 빼고 정해요. 10개가 넘거나 지수가 옛 값이면 정하지 않고 다음 실행에 맡겨요.
    const old = input.staleOf(last);
    old.forEach((s) => { delete input.bars[s]; });
    const lastYmd = last.replace(/-/g, ''), have = Object.values(input.bars).filter((rows) => rows.some((r) => r.date === lastYmd)).length;
    const indexOk = (input.indexRows || []).some((r) => r.date === lastYmd);
    if (input.missing.length + old.length > 10 || have < 40 || !indexOk || old.includes(INDEX_BARS_SYMBOL)) {
      if (saved) { res.status(200).json(Object.assign(cycleView(saved), { waiting: true })); return; }
      res.status(409).json({ error: '과거 가격을 준비하는 중이에요. 오늘 밤에 자동으로 정해져요.', needPrep: true }); return;
    }
    Object.keys(input.bars).forEach((s) => { input.bars[s] = input.bars[s].filter((r) => r.date <= lastYmd); });
    const data = prepareData(input.bars, input.indexRows.filter((r) => r.date <= lastYmd));
    const n = cyclePicks(data, data.allDates.length - 1, next.replace(/-/g, ''));
    if (!n) { res.status(409).json({ error: '과거 가격이 60거래일보다 짧아서 아직 정할 수 없어요.', needPrep: true }); return; }
    const doc = { date: next, asOf: last, state: n.state, sectors: n.sectors, picks: n.picks.map((p) => Object.assign({ name: universeName(p.symbol) }, p)), updatedAt: now };
    if (!(await kvSetJson(EVOLVE_KEY, doc))) { res.status(503).json({ error: '저장하지 못했어요. 잠시 뒤 다시 해 주세요.' }); return; }
    res.status(200).json(Object.assign(cycleView(doc), { decided: true }));
  } catch (e) {
    console.error('backtest.js(evolve) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}
/* ==================== mode=newhigh (52주 신고가: 다음 거래일에 살 종목·팔 종목) ====================
   그해 50종목의 1년 치 일봉을 받아 마지막 거래일 종가까지 보고 정해요(계산은 _newhigh.js, AI 안 씀).
   평일 20시대 크론이 부르고, 못 정했으면 23시대 gate-run과 다음 날 아침 6시대 크론이 한 번 더 불러요. 정한 날은 다시 계산하지 않아서 여러 번 불려도 결과가 같아요. */
async function handleNewHigh(req, res) {
  try {
    const got = await kvMGetJson([NEW_HIGH_KEY, KR_HOLIDAYS_KEY]);
    if (!got) { res.status(503).json({ error: '저장소를 읽지 못했어요. 잠시 뒤 다시 해 주세요.' }); return; }
    const saved = got[NEW_HIGH_KEY], now = Date.now(), isTrading = tradingDayFn((got[KR_HOLIDAYS_KEY] || {}).dates), last = lastClosedDay(now, isTrading);
    let next = last;
    do next = new Date(Date.parse(next) + 86400000).toISOString().slice(0, 10); while (!isTrading(next));
    const view = (d) => ({ ok: true, date: d.date, asOf: d.asOf, buys: d.buys.map((x) => ({ symbol: x.symbol, name: newHighName(x.symbol), up: x.up })), below: d.below.length, missing: d.missing.length });
    if (saved && saved.date === next) { res.status(200).json(view(saved)); return; }
    // 장이 막 끝난 때는 종가가 아직 안 들어왔을 수 있어서 16시부터 정해요.
    const kst = new Date(now + 9 * 3600 * 1000);
    if (last === kst.toISOString().slice(0, 10) && kst.getUTCHours() < 16) { res.status(409).json({ error: '오늘 종가가 확정된 뒤(16시부터) 정할 수 있어요.' }); return; }
    if ((await kvCommand(['SET', 'lock:newhigh', '1', 'NX', 'EX', '310'])) !== 'OK') { res.status(409).json({ error: '지금 정하는 중이에요. 잠시 뒤 다시 해 주세요.' }); return; }
    const token = await getKisToken(), lastYmd = last.replace(/-/g, ''), nextYmd = next.replace(/-/g, ''), pool = newHighPool(nextYmd), bars = {};
    for (let i = 0; i < pool.length; i += 5) {
      await Promise.all(pool.slice(i, i + 5).map(async (s) => {
        try { bars[s] = (await fetchSymbolHistory(token, s, 400)).filter((r) => r.date <= lastYmd && r.close); } catch (e) { /* 못 받은 종목은 missing으로 */ }
      }));
    }
    // 어떤 쪽이 빠졌는지 모르는 짧은 기록으로는 "1년 최고가"를 잘못 볼 수 있어요. 신고가 판단은 245일이 다 있을 때만 해요(newHighState).
    const plan = newHighPlan(bars, lastYmd, nextYmd), full = pool.filter((s) => (bars[s] || []).length > NEW_HIGH.highDays).length;
    if (plan.missing.length > 5 || full < 40) { res.status(503).json({ error: `가격을 다 받지 못했어요(못 받은 종목 ${plan.missing.length}개). 다음 실행에서 다시 해요.` }); return; }
    const doc = Object.assign({ date: next, asOf: last, updatedAt: now }, plan);
    if (!(await kvSetJson(NEW_HIGH_KEY, doc))) { res.status(503).json({ error: '저장하지 못했어요. 잠시 뒤 다시 해 주세요.' }); return; }
    res.status(200).json(Object.assign(view(doc), { decided: true }));
  } catch (e) {
    console.error('backtest.js(newhigh) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}
// 백테스트용: 진화형이 날마다 살 종목 목록. 진화형을 계산할 때만 만들어요.
function withCycle(ids, data, opts) {
  return ids.includes('evolved') ? Object.assign({}, opts, { evolvedPlan: cyclePlan(data) }) : opts;
}

/* ==================== mode=regime-evolve (시장 상황별 전용 전략 탐색) ====================
   trend(상승/하락/횡보) × volatility(평온/고변동) = 6개 구간 각각에, "그 구간에서만 매수"하도록
   고정한 채로 진화 탐색을 돌려서 구간별 최적 전략을 따로 찾습니다. 종목별 청산(손절/익절)은 구간과
   무관하게 항상 그대로 진행되니(_backtest-core.js의 runBacktest 참고) 날짜를 건너뛰지 않고도 포지션
   추적이 끊기지 않습니다. 한 번 호출에 6구간을 다 돌리면 느려지니, 호출마다 1구간씩 돌아가며 진행합니다. */

async function prepareSymbolMapsAndDates(token, krSymbols, lookbackDays) {
  const symbolMaps = {};
  const dateSet = new Set();
  for (const symbol of krSymbols) {
    const hist = await fetchSymbolHistory(token, symbol, lookbackDays);
    if (hist.length < 25) continue;
    const annotated = annotateWithFactors(hist);
    const map = new Map();
    annotated.forEach((row) => { map.set(row.date, row); dateSet.add(row.date); });
    symbolMaps[symbol] = map;
  }
  return { symbolMaps, dates: Array.from(dateSet).sort() };
}

// 자동(크론) 실행: auto-trade-check.js의 "시장적응형" 실거래 전략이 쓸 구간별 최적 전략을 찾아둡니다.
// AUTO_TRADE_SECRET으로 보호하고, evolveIntervalHours 주기를 똑같이 따릅니다(진화형 탐색과 같은 간격).
async function handleRegimeEvolveAuto(req, res) {
  const secret = process.env.AUTO_TRADE_SECRET;
  if (!secret || (req.query.key || '') !== secret) {
    res.status(401).json({ error: '인증 키가 올바르지 않습니다.' });
    return;
  }
  if (!process.env.KIS_APP_KEY || !process.env.KIS_APP_SECRET) {
    res.status(500).json({ error: 'KIS_APP_KEY / KIS_APP_SECRET이 설정되지 않았습니다.' });
    return;
  }

  try {
    const cfg = await kvGetJson(CONFIG_KEY, null);
    const intervalHours = Math.max(1, Math.min(168, Number(cfg && cfg.evolveIntervalHours) || 24));
    const lastRunTs = await kvGetJson(REGIME_AUTO_LASTRUN_KEY, 0);
    const dueAt = (typeof lastRunTs === 'number' ? lastRunTs : 0) + intervalHours * 3600 * 1000;
    if (Date.now() < dueAt) {
      res.status(200).json({ skipped: true, reason: 'interval_not_elapsed', nextRunInMs: dueAt - Date.now() });
      return;
    }

    const krSymbols = ((cfg && cfg.symbols) || []).filter((s) => /^\d{6}$/.test(s)).slice(0, 15);
    if (krSymbols.length === 0) {
      res.status(200).json({ skipped: true, reason: 'no_kr_symbols' });
      return;
    }

    const rotation = await kvGetJson(REGIME_ROTATION_KEY, { index: 0 });
    const label = REGIME_LABELS[rotation.index % REGIME_LABELS.length];
    const lookbackDays = AUTO_LOOKBACK_OPTIONS_DAYS[Math.floor(Math.random() * AUTO_LOOKBACK_OPTIONS_DAYS.length)];

    const token = await getKisToken();
    const { symbolMaps, dates } = await prepareSymbolMapsAndDates(token, krSymbols, lookbackDays);
    if (Object.keys(symbolMaps).length === 0) {
      res.status(200).json({ skipped: true, reason: 'no_data' });
      return;
    }
    const regimeByDate = classifyRegimeByDate(symbolMaps, dates);

    const stateKey = REGIME_KEY_PREFIX + label;
    const state = await kvGetJson(stateKey, null);
    const lineages = (state && state.lineages) ? state.lineages : freshLineages();
    const prevGlobalBest = (state && state.globalBest) || null;

    const { lineages: newLineages, globalBest, globalImproved } = advanceGeneration(lineages, symbolMaps, dates, { forceRegimeFilter: label, regimeByDate, costs: await loadCosts() });

    await kvSetJson(stateKey, { lineages: newLineages, globalBest, updatedAt: Date.now(), lookbackDays });
    await kvSetJson(REGIME_ROTATION_KEY, { index: rotation.index + 1 });
    await kvSetJson(REGIME_AUTO_LASTRUN_KEY, Date.now());

    if (globalImproved) {
      try {
        const changes = await kvGetJson(CHANGES_KEY, []);
        const s = globalBest.stats;
        const koName = regimeLabelKo(label);
        const diagnosis = prevGlobalBest
          ? `"${koName}" 구간 전용 백테스트(최근 ${lookbackDays}일) 결과 수익률 ${prevGlobalBest.stats.totalReturnPct}%→${s.totalReturnPct}%로 개선돼 이 구간의 전략을 갱신했어요. (승률 ${s.winRate ?? '—'}%, MDD ${s.maxDrawdownPct}%)`
          : `"${koName}" 구간 전용 백테스트(최근 ${lookbackDays}일)로 처음 전략을 찾았어요. (수익률 ${s.totalReturnPct}%, 승률 ${s.winRate ?? '—'}%, MDD ${s.maxDrawdownPct}%)`;
        changes.unshift({
          id: Date.now() + '-regime-' + label,
          ts: Date.now(), date: todayKST(), strategyId: 'regime-adaptive', strategyName: '시장적응형(' + koName + ')',
          source: 'backtest',
          diagnosis,
          statsAtChange: { totalReturnPct: s.totalReturnPct, maxDrawdownPct: s.maxDrawdownPct, winRate: s.winRate, profitFactor: s.profitFactor, periodFrom: dates[0], periodTo: dates[dates.length - 1] },
          beforeDescription: prevGlobalBest ? describeStrategy(prevGlobalBest.strategy) : null,
          afterDescription: describeStrategy(globalBest.strategy)
        });
        if (changes.length > MAX_CHANGES) changes.length = MAX_CHANGES;
        await kvSetJson(CHANGES_KEY, changes);
      } catch (e) {
        console.error('backtest.js(regime-evolve/auto) 변경 이력 기록 실패:', e);
      }
    }

    res.status(200).json({ ok: true, label, globalImproved, lookbackDays, globalBest: { description: describeStrategy(globalBest.strategy), stats: globalBest.stats } });
  } catch (e) {
    console.error('backtest.js(regime-evolve/auto) error:', e);
    if (e.message === 'NO_KEYS') {
      res.status(500).json({ error: 'KIS_APP_KEY / KIS_APP_SECRET이 설정되지 않았습니다.' });
    } else {
      res.status(500).json({ error: '서버 오류가 발생했습니다.' });
    }
  }
}

// 수동 실행: 전략연구실에서 특정 구간을 골라 "지금 한 세대 탐색"해볼 수 있게 합니다(테스트/확인용).
async function handleRegimeEvolveManual(req, res) {
  const label = req.query.label;
  if (!REGIME_LABELS.includes(label)) {
    res.status(400).json({ error: 'label 파라미터가 올바르지 않습니다. (예: bull-calm)' });
    return;
  }
  const rawSymbols = (req.query.symbols || '').split(',').map((s) => s.trim()).filter(Boolean);
  const krSymbols = rawSymbols.filter((s) => /^\d{6}$/.test(s)).slice(0, 15);
  if (krSymbols.length === 0) {
    res.status(400).json({ error: '백테스트할 국내 종목 코드가 없습니다.' });
    return;
  }
  if (!process.env.KIS_APP_KEY || !process.env.KIS_APP_SECRET) {
    res.status(500).json({ error: 'KIS_APP_KEY / KIS_APP_SECRET이 설정되지 않았습니다.' });
    return;
  }
  const lookbackDays = Math.min(1825, Math.max(180, Number(req.query.days) || 730));

  try {
    const token = await getKisToken();
    const { symbolMaps, dates } = await prepareSymbolMapsAndDates(token, krSymbols, lookbackDays);
    if (Object.keys(symbolMaps).length === 0) {
      res.status(404).json({ error: '유효한 과거 데이터를 가져오지 못했습니다.' });
      return;
    }
    const regimeByDate = classifyRegimeByDate(symbolMaps, dates);

    const stateKey = REGIME_KEY_PREFIX + label;
    const state = await kvGetJson(stateKey, null);
    const lineages = (state && state.lineages) ? state.lineages : freshLineages();

    const { lineages: newLineages, globalBest, globalImproved } = advanceGeneration(lineages, symbolMaps, dates, { forceRegimeFilter: label, regimeByDate, costs: await loadCosts() });
    await kvSetJson(stateKey, { lineages: newLineages, globalBest, updatedAt: Date.now(), lookbackDays });

    // 이 구간에 해당하는 날짜가 과거 데이터에 얼마나 있었는지도 같이 보여줍니다(너무 적으면 신뢰하기 어려움).
    const daysInRegime = dates.filter((d) => regimeByDate.get(d) === label).length;

    res.status(200).json({
      ok: true, label, labelKo: regimeLabelKo(label), globalImproved, daysInRegime, totalDays: dates.length,
      globalBest: { description: describeStrategy(globalBest.strategy), stats: globalBest.stats }
    });
  } catch (e) {
    console.error('backtest.js(regime-evolve/manual) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

// 전략연구실에서 6개 구간의 현재 상태를 한 번에 보여줍니다.
async function handleRegimeStatus(req, res) {
  try {
    const entries = await Promise.all(REGIME_LABELS.map(async (label) => {
      const state = await kvGetJson(REGIME_KEY_PREFIX + label, null);
      if (!state || !state.globalBest) return { label, labelKo: regimeLabelKo(label), found: false };
      return {
        label, labelKo: regimeLabelKo(label), found: true,
        description: describeStrategy(state.globalBest.strategy),
        stats: state.globalBest.stats, lookbackDays: state.lookbackDays, updatedAt: state.updatedAt
      };
    }));
    res.status(200).json({ regimes: entries });
  } catch (e) {
    console.error('backtest.js(regime-status) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

/* ==================== mode=detail (전략 상세 분석: 날짜·시장·종목·전략을 직접 설정) ==================== */

async function findOverseasExchange(token, symbol, hint) {
  const ALL = ['NAS', 'NYS', 'AMS'];
  const order = hint && ALL.includes(hint) ? [hint, ...ALL.filter((e) => e !== hint)] : ALL;
  for (const excd of order) {
    try {
      const url = `${KIS_BASE}/uapi/overseas-price/v1/quotations/price-detail?AUTH=&EXCD=${excd}&SYMB=${symbol}`;
      const data = await fetchKisJson(url, kisHeaders(token, 'HHDFS76200200'));
      if (data && data.output && data.output.last) return excd;
    } catch (e) {
      // 다음 거래소 시도
    }
  }
  return null;
}

function cleanDateParam(v, fallback) {
  const s = String(v || '').replace(/[^0-9]/g, '');
  return /^\d{8}$/.test(s) ? s : fallback;
}

// 프론트에서 받은 전략 설정을 안전한 범위로 정리합니다(이상한 값이 와도 서버가 죽지 않도록).
function sanitizeStrategy(raw) {
  raw = raw || {};
  const w = raw.weights || {};
  const clipW = (v) => Math.max(-1, Math.min(1, Number(v) || 0));
  const weights = {
    momentum: clipW(w.momentum), volume: clipW(w.volume), trend: clipW(w.trend),
    rsi: clipW(w.rsi), supply: clipW(w.supply)
  };
  const buyThreshold = Math.max(-1, Math.min(1, Number(raw.buyThreshold) || 0));

  const exitType = raw.exit && raw.exit.type === 'trailing' ? 'trailing' : 'fixed';
  const exit = exitType === 'trailing'
    ? { type: 'trailing', trailingPct: Math.max(1, Math.min(50, Number(raw.exit.trailingPct) || 8)) }
    : {
        type: 'fixed',
        stopLossPct: Math.max(1, Math.min(50, Number((raw.exit || {}).stopLossPct) || 5)),
        takeProfitPct: Math.max(1, Math.min(200, Number((raw.exit || {}).takeProfitPct) || 10))
      };

  const sizingType = raw.sizing && raw.sizing.type === 'concentrated' ? 'concentrated' : 'equal';
  const sizing = {
    type: sizingType,
    positionPct: Math.max(1, Math.min(100, Number((raw.sizing || {}).positionPct) || 10)),
    maxPositions: Math.max(1, Math.min(20, Math.round(Number((raw.sizing || {}).maxPositions) || 5)))
  };

  return { weights, buyThreshold, exit, sizing, regimeFilter: !!raw.regimeFilter };
}

async function handleDetail(req, res) {
  const market = (req.query.market || 'KR').toUpperCase() === 'US' ? 'US' : 'KR';
  const rawSymbols = (req.query.symbols || '').split(',').map((s) => s.trim()).filter(Boolean);
  const symbols = (market === 'KR'
    ? rawSymbols.filter((s) => /^\d{6}$/.test(s))
    : rawSymbols.filter((s) => /^[A-Za-z.]{1,10}$/.test(s)).map((s) => s.toUpperCase())
  ).slice(0, 10);

  if (symbols.length === 0) {
    res.status(400).json({ error: market === 'KR' ? '국내 종목 코드(6자리 숫자)를 입력해 주세요.' : '해외 종목 티커를 입력해 주세요.' });
    return;
  }
  if (!process.env.KIS_APP_KEY || !process.env.KIS_APP_SECRET) {
    res.status(500).json({ error: 'KIS_APP_KEY / KIS_APP_SECRET이 설정되지 않았습니다.' });
    return;
  }

  const todayYmd = (() => {
    const d = new Date();
    return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  })();
  const defaultStart = (() => {
    const d = new Date();
    d.setDate(d.getDate() - 365);
    return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
  })();
  const startYmd = cleanDateParam(req.query.startDate, defaultStart);
  const endYmd = cleanDateParam(req.query.endDate, todayYmd);
  if (startYmd >= endYmd) {
    res.status(400).json({ error: '시작일이 종료일보다 앞서야 합니다.' });
    return;
  }

  const strategy = sanitizeStrategy((() => {
    try { return typeof req.query.strategy === 'string' ? JSON.parse(req.query.strategy) : req.query.strategy; }
    catch (e) { return {}; }
  })());

  const wantSupply = market === 'KR' && req.query.useSupply === '1';

  try {
    const token = await getKisToken();
    const symbolMaps = {};
    const dateSet = new Set();
    let supplyUsedForAny = false;
    const skippedSymbols = [];

    for (const symbol of symbols) {
      let history = [];
      if (market === 'KR') {
        history = await fetchSymbolHistoryRange(token, symbol, startYmd, endYmd);
      } else {
        const excd = await findOverseasExchange(token, symbol);
        if (!excd) { skippedSymbols.push(symbol); continue; }
        history = await fetchOverseasHistoryRange(token, excd, symbol, startYmd, endYmd);
      }
      if (history.length < 20) { skippedSymbols.push(symbol); continue; }

      let supplyMap = null;
      if (wantSupply) {
        try {
          const trend = await fetchInvestorTrend(token, symbol);
          if (trend.length > 0) {
            supplyMap = new Map(trend.map((t) => [t.date, t.foreignNet]));
            supplyUsedForAny = true;
          }
        } catch (e) {
          // 수급 데이터는 "시도"일 뿐이라 실패해도 나머지 백테스트는 그대로 진행합니다.
        }
      }

      const annotated = annotateWithFactors(history, supplyMap);
      const map = new Map();
      annotated.forEach((row) => { map.set(row.date, row); dateSet.add(row.date); });
      symbolMaps[symbol] = map;
    }

    const usedSymbols = Object.keys(symbolMaps);
    if (usedSymbols.length === 0) {
      res.status(404).json({ error: '유효한 과거 데이터를 가져오지 못했습니다. (기간이 너무 짧거나 종목 코드를 확인해 주세요)' });
      return;
    }
    const dates = Array.from(dateSet).sort();
    const startingCash = market === 'US' ? STARTING_CASH_US : STARTING_CASH;

    const costs = await loadCosts();
    const stats = runBacktest(strategy, symbolMaps, dates, { startingCash, includeDetails: true, costs });

    res.status(200).json({
      market, symbols: usedSymbols, skippedSymbols,
      periodFrom: dates[0], periodTo: dates[dates.length - 1],
      startingCash, feePct: Math.round((buyCostPct(costs, market) + sellCostPct(costs, market)) * 1000) / 1000, broker: costs.broker,
      strategy,
      supplyRequested: wantSupply, supplyUsed: supplyUsedForAny,
      stats: {
        totalReturnPct: stats.totalReturnPct, maxDrawdownPct: stats.maxDrawdownPct, trades: stats.trades,
        winRate: stats.winRate, avgWinPct: stats.avgWinPct, avgLossPct: stats.avgLossPct,
        profitFactor: stats.profitFactor, timeInMarketPct: stats.timeInMarketPct, finalEquity: stats.finalEquity
      },
      equityCurve: stats.equityCurveFull,
      tradeList: stats.tradeList,
      note: wantSupply
        ? (supplyUsedForAny
            ? '외국인·기관 수급 데이터를 일부 반영했어요. 단, KIS가 과거 며칠치를 주는지는 공식적으로 확인되지 않아 짧은 기간만 반영됐을 수 있어요.'
            : '외국인·기관 수급 데이터 반영을 시도했지만, 이번 종목/기간에서는 가져오지 못해 가격·거래량 팩터만으로 계산됐어요.')
        : '가격/거래량 기반 팩터로 계산했어요. 체결가는 종가 기준 단순화, 슬리피지는 반영 안 됐어요.'
    });
  } catch (e) {
    console.error('backtest.js(detail) error:', e);
    if (e.message === 'NO_KEYS') {
      res.status(500).json({ error: 'KIS_APP_KEY / KIS_APP_SECRET이 설정되지 않았습니다.' });
    } else {
      res.status(500).json({ error: '서버 오류가 발생했습니다.' });
    }
  }
}


/* ==================== 기간 백테스트(전략 선택) · 방법 찾기 ====================
   고정 50종목 + 인버스 ETF + 코스피200의 일봉을 저장소에 하루 동안 보관해 두고(bt:bars:v1:종목),
   화면에서 고른 전략·기간으로 _strategy-sim.js가 계산해요.
   - mode=strategy-prep&batch=0..N : 일봉 준비(다 받는 데 40초쯤 걸려서 나눠 받아요). 마지막 장이 끝난 뒤에 받은 건 건너뛰어요.
   - mode=strategy&ids=a,b&start=YYYYMMDD&end=YYYYMMDD&cash=10000000 : 기간 백테스트
   - mode=method-search&id=...&start=...&end=... : 사는/파는 방법 조합 비교(앞 2/3 기간에서 고르고 뒤 1/3에서 확인)
   조회·계산만 하고 매매나 설정은 바꾸지 않아서 로그인 없이 쓸 수 있어요(방법 "적용"은 auto-trade-status.js에서 로그인 후). */

const BARS_PREFIX = 'bt:bars:v1:';
const BARS_LOOKBACK_DAYS = 450; // 약 300거래일(14개월). 저장소 값 크기를 1MB 아래로 유지하려고 이만큼만 보관해요
const INDEX_BARS_SYMBOL = 'KOSPI200';
const PREP_BATCH = 9;

function barsSymbols() {
  return FIXED_UNIVERSE.map((u) => u.symbol).concat([INVERSE_ETF.symbol, INDEX_PROXY_SYMBOL, INDEX_BARS_SYMBOL]);
}
function kstToday() {
  return new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10);
}
function ymdDaysAgo(days) {
  return new Date(Date.now() + 9 * 3600 * 1000 - days * 86400000).toISOString().slice(0, 10).replace(/-/g, '');
}
// 저장 크기를 줄이려고 "날짜,시가,고가,저가,종가,거래량;..." 한 줄 문자열로 보관해요.
function packRows(rows) {
  return rows.map((r) => [r.date, r.open, r.high, r.low, r.close, r.volume || 0].join(',')).join(';');
}
function unpackRows(s) {
  if (!s) return [];
  return String(s).split(';').map((x) => {
    const [date, open, high, low, close, volume] = x.split(',');
    return { date, open: Number(open), high: Number(high), low: Number(low), close: Number(close), volume: Number(volume) };
  });
}

// 코스피200 일봉은 _bear.js의 fetchIndexDaily(자동매매의 하락장 판단과 같은 함수)로 받아요.

async function handleStrategyPrep(req, res) {
  try {
    res.status(200).json(await prepBatch(Number(req.query.batch) || 0));
  } catch (e) {
    console.error('backtest.js(strategy-prep) error:', e);
    res.status(500).json({ error: e.message === 'NO_KEYS' ? 'KIS 키가 설정되지 않았습니다.' : '서버 오류가 발생했습니다.' });
  }
}
async function prepBatch(wanted) {
  const all = barsSymbols();
  const batches = Math.ceil(all.length / PREP_BATCH);
  const batch = Math.max(0, Math.min(batches - 1, wanted));
  const list = all.slice(batch * PREP_BATCH, (batch + 1) * PREP_BATCH);
  const today = kstToday();
  const cached = (await kvMGetJson(list.map((s) => BARS_PREFIX + s).concat(KR_HOLIDAYS_KEY))) || {};
  // 마지막 거래일의 장이 끝난 뒤(15:40~)에 받은 값이면 다음 장이 끝날 때까지 새로 받을 게 없어요.
  // 예전엔 날짜가 바뀌면 같은 값을 40초 들여 또 받아서, 아침·주말 작업이 시간초과에 가까워졌어요.
  const closedAt = Date.parse(lastClosedDay(Date.now(), tradingDayFn((cached[KR_HOLIDAYS_KEY] || {}).dates)) + 'T15:40:00+09:00');
  const fresh0 = (v) => !!v && (v.ts || 0) >= closedAt;
  const need = list.filter((s) => !fresh0(cached[BARS_PREFIX + s]));
  const failed = [];
  if (need.length) {
    const token = await getKisToken();
    const start = ymdDaysAgo(BARS_LOOKBACK_DAYS), end = ymdDaysAgo(0);
    const fresh = {};
    for (let i = 0; i < need.length; i += 3) {
      await Promise.all(need.slice(i, i + 3).map(async (sym) => {
        try {
          const rows = sym === INDEX_BARS_SYMBOL ? await fetchIndexDaily(token, start, end) : await fetchSymbolHistoryRange(token, sym, start, end);
          if (rows.length >= 20) fresh[BARS_PREFIX + sym] = { at: today, ts: Date.now(), rows: packRows(rows) };
          else failed.push(sym);
        } catch (e) {
          failed.push(sym);
        }
      }));
    }
    if (Object.keys(fresh).length) await kvMSetJson(fresh);
  }
  return { ok: true, batch, batches, done: batch === batches - 1, fetched: need.length - failed.length, failed };
}

// 저장해 둔 일봉을 4번에 나눠 읽어요(한 번에 너무 큰 값을 주고받지 않게).
async function loadSimInputs() {
  const syms = barsSymbols();
  const bars = {};
  let indexRows = null;
  const gotAt = {}; // 종목마다 받은 시각
  const missing = [];
  for (let i = 0; i < syms.length; i += 14) {
    const part = syms.slice(i, i + 14);
    const got = await kvMGetJson(part.map((s) => BARS_PREFIX + s));
    if (!got) return { error: '저장소를 읽지 못했어요. 잠시 뒤 다시 해 주세요.' };
    part.forEach((s) => {
      const v = got[BARS_PREFIX + s];
      if (!v) { missing.push(s); return; }
      const rows = unpackRows(v.rows);
      gotAt[s] = v.ts || 0;
      if (s === INDEX_BARS_SYMBOL) indexRows = rows; else bars[s] = rows;
    });
  }
  const [cfg, methods, costs, overrides, customs] = await Promise.all([
    kvGetJson(CONFIG_KEY, null), kvGetJson(METHODS_KEY, {}), loadCosts(), kvGetJson('autotrade:strategy-overrides', {}),
    kvGetJson(CUSTOM_KEY, [])
  ]);
  // 실제 매매와 같은 숫자: 자동조정 값이 있으면 그 위에 덮어써요.
  const riskOverrides = {};
  Object.keys(overrides || {}).forEach((id) => {
    if (OWN_SETTINGS_IDS.includes(id) || WEIGHT_BASED_IDS.includes(id)) return; // 실제 매매도 이 전략들엔 자동조정 값을 안 써요
    const o = overrides[id] || {};
    riskOverrides[id] = {};
    ['positionPct', 'stopLossPct', 'takeProfitPct', 'maxTradesPerDay'].forEach((f) => { if (typeof o[f] === 'number') riskOverrides[id][f] = o[f]; });
  });
  return {
    bars, indexRows, missing, staleOf: (day) => Object.keys(gotAt).filter((s) => gotAt[s] < Date.parse(day + 'T15:40:00+09:00')), customs: Array.isArray(customs) ? customs : [],
    opts: {
      costs, methods: methods || {}, daytrade: cfg && cfg.daytrade, riskOverrides, dipAvgDays: dipAvgDaysOf(cfg), trendRest: trendRestOf(cfg), calmRest: calmRestOf(cfg)
    }
  };
}

/* ==================== 토스증권 분봉·메타 (이 PC의 tools/toss-sync.mjs가 올려요) ====================
   - mode=toss-upload (POST, 헤더 x-ledger-key = AUTO_TRADE_SECRET): { kind:'min5', items:[{sym, month, days}] } 또는
     { kind:'meta', meta:{...}, holidays:{from,to,dates} }. 토스 API는 허용 IP(사용자 PC)에서만 불러서 서버는 받기만 해요.
   - mode=toss-status (GET): 받아 둔 분봉 범위·메타 요약(화면 표시용). */
const DAY_INTRADAY_IDS = ['daytrade', 'scalp', 'vwap-pullback', 'opening-breakout', 'dip-rebound'];
function minuteSymbols() {
  return FIXED_UNIVERSE.map((u) => u.symbol).concat([INVERSE_ETF.symbol, INDEX_MIN_SYMBOL]);
}

async function handleTossUpload(req, res) {
  if (req.method !== 'POST') { res.status(405).json({ error: 'POST만 지원합니다.' }); return; }
  const secret = process.env.AUTO_TRADE_SECRET;
  if (!secret) { res.status(500).json({ error: 'AUTO_TRADE_SECRET 환경변수가 설정되지 않았습니다.' }); return; }
  if ((req.headers['x-ledger-key'] || '') !== secret) { res.status(401).json({ error: '올리기 열쇠(LEDGER_UPLOAD_KEY)가 맞지 않아요.' }); return; }
  let body = req.body;
  if (typeof body === 'string') { try { body = JSON.parse(body); } catch (e) { body = {}; } }
  body = body || {};
  try {
    if (body.kind === 'min5') {
      const allowed = new Set(minuteSymbols());
      const items = Array.isArray(body.items) ? body.items.slice(0, 120) : [];
      const docs = [];
      let bad = 0;
      for (const it of items) {
        if (!it || !allowed.has(it.sym) || !validMonth(it.month) || !it.days || typeof it.days !== 'object') { bad++; continue; }
        const days = {};
        const prefix = it.month.replace('-', '');
        Object.keys(it.days).slice(0, 31).forEach((d) => { if (validYmd(d) && d.startsWith(prefix) && validPacked(it.days[d])) days[d] = it.days[d]; });
        if (!Object.keys(days).length) { bad++; continue; }
        docs.push({ sym: it.sym, month: it.month, days });
      }
      if (!docs.length) { res.status(400).json({ error: '올릴 수 있는 값이 없어요.', bad }); return; }
      // 같은 달의 다른 날짜(한국투자증권 백업으로 채운 날)는 남기고 합쳐요. 같은 날짜는 토스 값이 우선이에요.
      const saved = await saveMinuteDocs(docs);
      if (saved === null) { res.status(503).json({ error: '저장소에 쓰지 못했어요.' }); return; }
      res.status(200).json({ ok: true, saved, bad });
      return;
    }
    if (body.kind === 'meta') {
      const meta = body.meta && typeof body.meta === 'object' ? body.meta : null;
      if (!meta || JSON.stringify(meta).length > 300_000) { res.status(400).json({ error: '메타 값이 이상해요.' }); return; }
      const hol = body.holidays || {};
      const dates = Array.isArray(hol.dates) ? hol.dates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)).slice(0, 60) : [];
      const ok = await kvMSetJson({
        [TOSS_META_KEY]: Object.assign({}, meta, { updatedAt: Date.now() }),
        [KR_HOLIDAYS_KEY]: { updatedAt: Date.now(), from: hol.from || null, to: hol.to || null, dates }
      });
      if (!ok) { res.status(503).json({ error: '저장소에 쓰지 못했어요.' }); return; }
      res.status(200).json({ ok: true, holidays: dates.length });
      return;
    }
    if (body.kind === 'status') {
      // PC의 toss-sync가 끝날 때마다 성공·실패를 올려요. 실패 이유(예: 허용 IP 아님)와 그때 PC 주소를 홈에 보여줘요.
      const st = body.status || {};
      const clean = (v, n) => (v === null || v === undefined ? null : String(v).slice(0, n));
      const ok = await kvSetJson(TOSS_SYNC_STATUS_KEY, { ok: !!st.ok, at: Date.now(), cmd: clean(st.cmd, 40), error: clean(st.error, 200), ip: clean(st.ip, 45), hint: clean(st.hint, 300) });
      res.status(ok ? 200 : 503).json({ ok: !!ok });
      return;
    }
    res.status(400).json({ error: 'kind는 min5, meta, status 중 하나여야 해요.' });
  } catch (e) {
    console.error('backtest.js(toss-upload) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

// mode=minute-fill: 한국투자증권으로 빠진 분봉 채우기. Vercel 크론(vercel.json)이 평일 저녁에 두 번 부르고, 홈 알림 버튼도 불러요.
// 빠진 날짜만 채우고 한 번에 하나만 돌아서(잠금) 로그인 없이 불려도 괜찮아요(strategy-prep과 같은 방식).
async function handleMinuteFill(req, res) {
  const out = await runMinuteFill();
  res.status(200).json(out);
}

async function handleTossStatus(req, res) {
  try {
    const got = (await kvMGetJson([MIN5_INDEX_KEY, TOSS_META_KEY, KR_HOLIDAYS_KEY, TOSS_SYNC_STATUS_KEY, FILL_STATE_KEY])) || {};
    const index = got[MIN5_INDEX_KEY] || null;
    const meta = got[TOSS_META_KEY] || null;
    let first = null, last = null, symbols = 0;
    if (index && index.ranges) {
      const ours = new Set(minuteSymbols()); // 예전 목록에서 빠진 종목은 세지 않아요
      Object.keys(index.ranges).forEach((s) => {
        if (s === INDEX_MIN_SYMBOL || !ours.has(s)) return;
        const r = index.ranges[s];
        symbols++;
        if (r.first && (!first || r.first < first)) first = r.first;
        if (r.last && (!last || r.last > last)) last = r.last;
      });
    }
    res.status(200).json({
      ok: true,
      minutes: index ? { updatedAt: index.updatedAt, symbols, first, last, hasIndex: !!(index.ranges && index.ranges[INDEX_MIN_SYMBOL]) } : null,
      meta: meta ? { updatedAt: meta.updatedAt, ranking1mo: meta.ranking1mo || null, warnings: meta.warnings || {}, sectorOf: meta.sectorOf || {} } : null,
      holidays: got[KR_HOLIDAYS_KEY] || null,
      sync: got[TOSS_SYNC_STATUS_KEY] || null,
      fill: got[FILL_STATE_KEY] ? { at: got[FILL_STATE_KEY].at, ok: got[FILL_STATE_KEY].ok, remaining: got[FILL_STATE_KEY].remaining, error: got[FILL_STATE_KEY].error } : null
    });
  } catch (e) {
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

// 기간에 걸친 달의 분봉만 읽어요. 없으면 null → 하루 가격 4개 방식으로 계산해요.
async function loadMinuteData(startYmd, endYmd) {
  const head = await kvMGetJson([MIN5_INDEX_KEY, INDEX_TAPE_KEY]);
  const index = head && head[MIN5_INDEX_KEY];
  if (!index || !index.months) return null;
  const months = new Set(monthsBetween(startYmd, endYmd));
  const syms = FIXED_UNIVERSE.map((u) => u.symbol).concat([INVERSE_ETF.symbol, INDEX_MIN_SYMBOL, INDEX_PROXY_SYMBOL]);
  const isIndex = (s) => s === INDEX_MIN_SYMBOL || s === INDEX_PROXY_SYMBOL;
  // 지수는 기간 시작 전날 값이 필요해서 한 달 앞도 읽어요.
  const before = monthsBetween(startYmd, startYmd)[0];
  const keys = [];
  syms.forEach((s) => (index.months[s] || []).forEach((m) => {
    if (months.has(m) || (isIndex(s) && m < before && monthsBetween(m, before).length === 2)) keys.push(MIN5_PREFIX + s + ':' + m);
  }));
  if (!keys.length) return null;
  // 15개씩 묶어 4묶음을 동시에 읽어요(긴 기간도 몇 초 안에 끝나게).
  const docs = [];
  const chunks = [];
  for (let i = 0; i < keys.length; i += 15) chunks.push(keys.slice(i, i + 15));
  for (let i = 0; i < chunks.length; i += 4) {
    const got = await Promise.all(chunks.slice(i, i + 4).map((c) => kvMGetJson(c)));
    if (got.some((g) => !g)) return null;
    got.forEach((g) => Object.values(g).forEach((d) => docs.push(d)));
  }
  const acc = minuteAccessor(docs);
  acc.indexTape = head[INDEX_TAPE_KEY] || null; // 엔진이 받은 코스피200 기록(시장 필터가 실제와 같은 값을 보게)
  return acc.size ? acc : null;
}

function simDates(data, startYmd, endYmd) {
  return data.allDates.filter((d) => d >= startYmd && d <= endYmd);
}
function cleanYmd(v, fb) {
  const s = String(v || '').replace(/-/g, '');
  return /^\d{8}$/.test(s) ? s : fb;
}

// 조립한 전략: 저장된 것(custom-…, type:'rule')이나 아직 저장 안 한 초안(?rule=JSON)
function ruleOptsFor(id, input, query) {
  if (id === 'draft' && query && query.rule) {
    let raw = null;
    try { raw = JSON.parse(String(query.rule)); } catch (e) { return { error: '초안 전략 모양이 이상해요.' }; }
    const nr = normalizeRule(raw);
    return nr.error ? { error: nr.error } : { rule: nr.rule };
  }
  const saved = (input.customs || []).find((c) => c.id === id && c.type === 'rule');
  if (!saved) return null;
  const nr = normalizeRule(saved);
  return nr.error ? { error: nr.error } : { rule: nr.rule };
}
function isKnownId(id, input) {
  return SIM_STRATEGY_IDS.includes(id) || id === 'draft' || (input.customs || []).some((c) => c.id === id && c.type === 'rule');
}
// 기간 안의 분봉을 읽어요(스윙도 분봉으로 계산하므로 항상). ?minutes=0이면 하루 가격만으로 빠르게 계산해요.
async function attachMinutes(data, req, startYmd, endYmd) {
  if (String(req.query.minutes || '1') === '0') return;
  data.minute = await loadMinuteData(startYmd, endYmd);
}
const fillOf = (req) => (req.query.fill === 'tick' ? 'tick' : 'pct');

async function handleStrategySim(req, res) {
  try {
    const input = await loadSimInputs();
    if (input.error) { res.status(503).json({ error: input.error }); return; }
    const ids = String(req.query.ids || '').split(',').map((s) => s.trim()).filter((s) => isKnownId(s, input)).slice(0, 12);
    if (!ids.length) { res.status(400).json({ error: '전략을 하나 이상 골라 주세요.' }); return; }
    if (input.missing.length > 10) { res.status(409).json({ error: '과거 가격을 먼저 준비해야 해요.', needPrep: true, missing: input.missing.length }); return; }
    const data = prepareData(input.bars, input.indexRows);
    const startYmd = cleanYmd(req.query.start, ymdDaysAgo(180)), endYmd = cleanYmd(req.query.end, ymdDaysAgo(0));
    await attachMinutes(data, req, startYmd, endYmd);
    const dates = simDates(data, startYmd, endYmd);
    if (dates.length < 5) { res.status(400).json({ error: '고른 기간에 거래일이 너무 적어요(보관 중인 기간: ' + (data.allDates[25] || '') + ' ~ ' + (data.allDates[data.allDates.length - 1] || '') + ').' }); return; }
    const cash = Math.max(1_000_000, Math.min(1_000_000_000, Number(req.query.cash) || 10_000_000));
    const fill = fillOf(req);
    // 하루 안의 가격 순서를 두 가지로 계산해서, 나쁜 쪽을 대표 결과로 쓰고 범위(range)를 같이 보여줘요.
    input.opts = withCycle(ids, data, input.opts);
    // together=1: 실제 매매처럼 고른 전략들이 시작 금액을 함께 써요. 결과의 total이 지갑 전체, results는 그 안에서 전략마다 번 몫이에요.
    let total = null, results = null;
    if (String(req.query.together || '') === '1') {
      const each = {}, bad = [];
      ids.forEach((id) => { const ro = ruleOptsFor(id, input, req.query); if (ro && ro.error) bad.push({ id, skipped: ro.error }); else each[id] = ro || {}; });
      const good = Object.keys(each), base = Object.assign({}, input.opts, { startingCash: cash, keepTrades: true, fill });
      const a = simulateTogether(good, data, dates, base, each), b = simulateTogether(good, data, dates, Object.assign({}, base, { pathMode: 'optimistic' }), each);
      const main = b.total.totalReturnPct < a.total.totalReturnPct ? b : a, other = main === a ? b : a;
      total = main.total;
      total.range = { low: main.total.totalReturnPct, high: other.total.totalReturnPct };
      const step = Math.max(1, Math.ceil(total.equity.length / 120));
      total.equity = total.equity.filter((_, i) => i % step === 0 || i === total.equity.length - 1);
      results = main.results.map((r) => {
        const o = other.results.find((x) => x.id === r.id), rule = (each[r.id] || {}).rule;
        if (!r.skipped && o && !o.skipped) r.range = { low: Math.min(r.totalReturnPct, o.totalReturnPct), high: Math.max(r.totalReturnPct, o.totalReturnPct) };
        if (rule) { r.isRule = true; r.ruleText = describeRule(rule); }
        return r;
      }).concat(bad);
    } else results = ids.map((id) => {
      const ro = ruleOptsFor(id, input, req.query);
      if (ro && ro.error) return { id, skipped: ro.error };
      const base = Object.assign({}, input.opts, { startingCash: cash, keepTrades: true, fill }, ro || {});
      const a = simulateStrategy(id, data, dates, base);
      if (a.skipped) return a;
      const b = simulateStrategy(id, data, dates, Object.assign({}, base, { pathMode: 'optimistic' }));
      const main = b.totalReturnPct < a.totalReturnPct ? b : a;
      main.range = { low: Math.min(a.totalReturnPct, b.totalReturnPct), high: Math.max(a.totalReturnPct, b.totalReturnPct) };
      if (ro && ro.rule) { main.isRule = true; main.ruleText = describeRule(ro.rule); }
      return main;
    });
    res.status(200).json({
      ok: true, period: [dates[0], dates[dates.length - 1]], tradingDays: dates.length, startingCash: cash, fill,
      available: [data.allDates[25] || data.allDates[0], data.allDates[data.allDates.length - 1]],
      results, total, benchmark: benchmarks(data, dates), missing: input.missing, notes: SIM_NOTES, hasMinutes: !!data.minute
    });
  } catch (e) {
    console.error('backtest.js(strategy) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

// 방법 찾기 / 여러 구간 검증(워크포워드) — 같은 준비 과정을 써요.
async function prepareOne(req, res, defaultDays) {
  const id = String(req.query.id || '');
  const input = await loadSimInputs();
  if (input.error) { res.status(503).json({ error: input.error }); return null; }
  if (!isKnownId(id, input)) { res.status(400).json({ error: '알 수 없는 전략입니다.' }); return null; }
  if (input.missing.length > 10) { res.status(409).json({ error: '과거 가격을 먼저 준비해야 해요.', needPrep: true }); return null; }
  const ro = ruleOptsFor(id, input, req.query);
  if (ro && ro.error) { res.status(400).json({ error: ro.error }); return null; }
  const data = prepareData(input.bars, input.indexRows);
  const startYmd = cleanYmd(req.query.start, ymdDaysAgo(defaultDays)), endYmd = cleanYmd(req.query.end, ymdDaysAgo(0));
  await attachMinutes(data, req, startYmd, endYmd);
  const dates = simDates(data, startYmd, endYmd);
  return { id, data, dates, opts: Object.assign({}, withCycle([id], data, input.opts), { fill: fillOf(req) }, ro || {}) };
}

async function handleMethodSearch(req, res) {
  try {
    const p = await prepareOne(req, res, 365);
    if (!p) return;
    const out = searchMethods(p.id, p.data, p.dates, p.opts);
    if (out.error) { res.status(400).json(out); return; }
    res.status(200).json(Object.assign({ ok: true, notes: SIM_NOTES, hasMinutes: !!p.data.minute }, out));
  } catch (e) {
    console.error('backtest.js(method-search) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

async function handleWalkForward(req, res) {
  try {
    const p = await prepareOne(req, res, 365);
    if (!p) return;
    const out = walkForward(p.id, p.data, p.dates, p.opts, Number(req.query.folds) || 4);
    if (out.error) { res.status(400).json(out); return; }
    res.status(200).json(Object.assign({ ok: true, hasMinutes: !!p.data.minute }, out));
  } catch (e) {
    console.error('backtest.js(walk-forward) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

// 매매 기록 한 줄을 눌렀을 때 그날 5분 차트를 그리려고 하루치 분봉을 돌려줘요.
async function handleMinuteDay(req, res) {
  try {
    const sym = String(req.query.sym || '');
    const ymd = cleanYmd(req.query.date, '');
    // KODEX 200(지수 대신 쓰는 분봉)도 읽게 해요: 토스가 끊긴 날의 지수를 시험대(tools/lab.mjs)가 받아 가요
    if (!(minuteSymbols().includes(sym) || sym === INDEX_PROXY_SYMBOL) || !ymd) { res.status(400).json({ error: '종목·날짜가 올바르지 않아요.' }); return; }
    const doc = await kvGetJson(MIN5_PREFIX + sym + ':' + ymd.slice(0, 4) + '-' + ymd.slice(4, 6), null);
    const packed = doc && doc.days && doc.days[ymd];
    if (!packed) { res.status(404).json({ error: '그날 분봉이 없어요.' }); return; }
    res.status(200).json({ ok: true, sym, date: ymd, bars: unpackDay(packed) });
  } catch (e) {
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

// 데이터 점검표: 종목별로 일봉 날짜 중 분봉이 빠진 날, 분봉이 덜 찬 날, 일봉과 값이 크게 다른 날을 찾아요.
async function handleDataCheck(req, res) {
  try {
    const index = await kvGetJson(MIN5_INDEX_KEY, null);
    if (!index || !index.ranges) { res.status(200).json({ ok: true, empty: true }); return; }
    const syms = FIXED_UNIVERSE.map((u) => u.symbol).concat([INVERSE_ETF.symbol]);
    const sums = {}, daily = {};
    for (let i = 0; i < syms.length; i += 13) {
      const part = syms.slice(i, i + 13);
      const got = await kvMGetJson(part.map((s) => MIN5_SUM_PREFIX + s).concat(part.map((s) => BARS_PREFIX + s)));
      if (!got) { res.status(503).json({ error: '저장소를 읽지 못했어요.' }); return; }
      part.forEach((s) => { sums[s] = got[MIN5_SUM_PREFIX + s] || null; daily[s] = got[BARS_PREFIX + s] ? unpackRows(got[BARS_PREFIX + s].rows) : []; });
    }
    let first = null, last = null;
    syms.forEach((s) => { const r = index.ranges[s]; if (r) { if (!first || r.first < first) first = r.first; if (!last || r.last > last) last = r.last; } });
    const rows = syms.map((s) => {
      const u = FIXED_UNIVERSE.find((x) => x.symbol === s) || INVERSE_ETF;
      const sum = sums[s];
      const days = daily[s].filter((d) => d.date >= first && d.date <= last);
      if (!sum) return { symbol: s, name: u.name, noSummary: true, expected: days.length, have: index.ranges[s] ? null : 0 };
      const missing = [], partial = [], mismatch = [];
      days.forEach((d) => {
        const x = sum[d.date];
        if (!x) { missing.push(d.date); return; }
        const [o, h, l, , n] = x;
        if (n < 70) partial.push(d.date);
        if (Math.abs(o / d.open - 1) > 0.01 || Math.abs(h / d.high - 1) > 0.02 || Math.abs(l / d.low - 1) > 0.02) mismatch.push(d.date);
      });
      return { symbol: s, name: u.name, expected: days.length, have: days.length - missing.length, missing: missing.length, partial: partial.length, mismatch: mismatch.length,
        examples: missing.slice(0, 3).map((d) => '빠짐 ' + d).concat(partial.slice(0, 2).map((d) => '덜 참 ' + d), mismatch.slice(0, 2).map((d) => '값 다름 ' + d)) };
    });
    const sumUp = (k) => rows.reduce((t, r) => t + (r[k] || 0), 0);
    res.status(200).json({
      ok: true, first, last, updatedAt: index.updatedAt || null, hasIndex: !!index.ranges[INDEX_MIN_SYMBOL],
      totals: { expected: sumUp('expected'), have: sumUp('have'), missing: sumUp('missing'), partial: sumUp('partial'), mismatch: sumUp('mismatch'), noSummary: rows.filter((r) => r.noSummary).length },
      rows
    });
  } catch (e) {
    console.error('backtest.js(data-check) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

// 실제 매매와 맞춰보기: 그날 가상계좌가 실제로 한 매매와, 같은 날을 백테스트로 돌린 결과를 나란히 놓아요.
// 둘이 크게 다르면 백테스트나 매매 엔진 어딘가가 실제와 다르게 계산한다는 신호예요.
const toHm = (min) => (typeof min === 'number' ? String(Math.floor(min / 60)).padStart(2, '0') + ':' + String(min % 60).padStart(2, '0') : null);
async function handleReconcile(req, res) {
  try {
    const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.date || '')) ? String(req.query.date) : kstToday();
    const ymd = date.replace(/-/g, '');
    const input = await loadSimInputs();
    if (input.error) { res.status(503).json({ error: input.error }); return; }
    const data = prepareData(input.bars, input.indexRows);
    if (!data.allDates.includes(ymd)) { res.status(400).json({ error: '그날 일봉이 아직 없어요(장이 끝난 뒤 과거 가격 준비를 다시 하면 생겨요).' }); return; }
    data.minute = await loadMinuteData(ymd, ymd);
    const [log, cfg] = await Promise.all([kvGetJson('autotrade:log', []), kvGetJson(CONFIG_KEY, null)]);
    const dayLog = (log || []).filter((e) => e.date === date && e.market === 'KR');
    const ids = new Set(dayLog.map((e) => e.strategy).filter((id) => isKnownId(id, input)));
    if (cfg) SIM_STRATEGY_IDS.forEach((id) => { if (strategyEnabled(cfg, id)) ids.add(id); });
    input.opts = withCycle(Array.from(ids), data, input.opts);
    const kstHm = (ts) => { const d = new Date(ts + 9 * 3600 * 1000); return String(d.getUTCHours()).padStart(2, '0') + ':' + String(d.getUTCMinutes()).padStart(2, '0'); };
    // 그날이 마지막 매매일이면, 그날 아침 실제 계좌(들고 있던 종목·남은 돈)에서 시작해요. 더 옛날은 계좌를 되돌릴 수 없어 빈 계좌로 해요.
    const isLast = !(log || []).some((e) => e.market === 'KR' && e.date > date);
    // 지갑을 함께 쓰기 시작한 뒤(_wallet.js)로는 백테스트도 전략들이 같은 돈을 나눠 쓰게 돌려요. 그 전 날짜는 보관해 둔 옛 계좌로, 전략마다 따로 비교해요.
    const bookIds = SIM_STRATEGY_IDS.concat(STRATEGY_IDS, (input.customs || []).map((c) => c.id), Array.from(ids)).filter((x, i, a) => a.indexOf(x) === i);
    const acctKeys = isLast ? [WALLET_KEY].concat(...bookIds.map((id) => { const k = keysFor(id, 'KR'); return [k.positionsKey, k.cashKey]; })) : [];
    let acct = acctKeys.length ? await kvMGetJson(acctKeys) : null;
    let wallet = acct && acct[WALLET_KEY], together = !!(wallet && date >= wallet.date);
    if (wallet && !together) {
      acct = ((await kvGetJson(wallet.beforeKey || WALLET_BEFORE_KEY, null)) || {}).accounts || null;
      // 지갑을 비우고 다시 시작한 날의 매매는, 비우기 전 지갑(그때도 함께 썼어요)으로 비교해요
      if (wallet.prev) { wallet = wallet.prev; together = !!acct && date >= wallet.date; }
    }
    ids.delete('new-high'); // 서버에는 1년 치 가격이 없어 백테스트를 못 해요. 빼 두면 그 전략이 쓴 돈은 아래 otherCash로 지갑에서 빠져요.
    const startOf = (id) => { const k = keysFor(id, 'KR'); return acct ? startOfDay(acct[k.positionsKey], acct[k.cashKey], dayLog.filter((e) => e.strategy === id), date, k.startingCash) : null; };
    let shared = null;
    if (together) {
      const each = {};
      ids.forEach((id) => { const ro = ruleOptsFor(id, input, null); if (!(ro && ro.error)) each[id] = Object.assign({ startState: startOf(id) }, ro || {}); });
      const otherCash = bookIds.filter((id) => !each[id]).map((id) => startOf(id).cash).concat([WALLET_CASH + (wallet.extra || 0)]);
      shared = new Map(simulateTogether(Object.keys(each), data, [ymd], Object.assign({}, input.opts, { keepTrades: true, recordBuys: true, otherCash }), each).results.map((r) => [r.id, r]));
    }
    const rows = Array.from(ids).map((id) => {
      const ro = ruleOptsFor(id, input, null);
      if (ro && ro.error) return null;
      const mine = dayLog.filter((e) => e.strategy === id), startState = startOf(id);
      const sim = shared ? shared.get(id) : simulateStrategy(id, data, [ymd], Object.assign({}, input.opts, { keepTrades: true, recordBuys: true, startState }, ro || {}));
      if (sim.skipped) return null;
      const aBuys = mine.filter((e) => e.side === 'BUY' && !e.add).map((e) => ({ symbol: e.symbol, name: e.name, time: kstHm(e.ts), price: e.price }));
      const aSells = mine.filter((e) => e.side !== 'BUY');
      const sBuys = (sim.buyLog || []).map((b) => ({ symbol: b.symbol, time: toHm(b.t), price: b.price }));
      const sSells = (sim.trades || []).filter((t) => t.exitDate === ymd);
      const aSet = new Set(aBuys.map((b) => b.symbol)), sSet = new Set(sBuys.map((b) => b.symbol));
      return {
        id, name: ro && ro.rule ? ro.rule.name : (sim.name || id), usedMinutes: sim.reliability === 'minute' || (sim.reliability === 'mid' && !!data.minute),
        actual: { buys: aBuys, sells: aSells.length, pnl: Math.round(aSells.reduce((s, e) => s + (e.pnlAmount || 0), 0)) },
        sim: { buys: sBuys, sells: sSells.length, pnl: Math.round(sSells.reduce((s, t) => s + t.pnlAmount, 0)) },
        matched: Array.from(aSet).filter((s) => sSet.has(s)), onlyActual: Array.from(aSet).filter((s) => !sSet.has(s)), onlySim: Array.from(sSet).filter((s) => !aSet.has(s))
      };
    }).filter(Boolean).sort((a, b) => (b.actual.buys.length + b.sim.buys.length) - (a.actual.buys.length + a.sim.buys.length));
    res.status(200).json({
      ok: true, date, hasMinutes: !!data.minute && FIXED_UNIVERSE.filter((u) => data.minute.has(u.symbol, ymd)).length >= FIXED_UNIVERSE.length * 0.8, rows, fromAccount: !!acct,
      // 코스피 분봉(토스)이 있었는지. 없으면 시장 필터를 KODEX 200 분봉으로 대신해서, 실제 매매(코스피200 지수)와 몇 분~한 시간 어긋날 수 있어요.
      // 엔진의 코스피200 기록이 있으면 그날은 실제와 같은 지수로 계산돼요(토스가 끊겨도).
      hasIndexMinute: !!data.minute && (!!tapeQuoteFn(indexTapeOf(data, ymd)) || data.minute.has(INDEX_MIN_SYMBOL, ymd)),
      indexSource: !data.minute ? null : tapeQuoteFn(indexTapeOf(data, ymd)) ? 'engine' : data.minute.has(INDEX_MIN_SYMBOL, ymd) ? 'kospi' : 'etf',
      names: Object.fromEntries(FIXED_UNIVERSE.map((u) => [u.symbol, u.name]).concat([[INVERSE_ETF.symbol, INVERSE_ETF.name]])),
      notes: [
        ...(date < '2026-12-11' ? ['종목 목록을 12월 11일에 새로 골랐어요. 그전 날짜는 당시엔 없던 종목이 백테스트 쪽에 섞일 수 있어요.'] : []),
        acct ? '백테스트도 그날 아침 실제 계좌(들고 있던 종목·남은 돈)에서 시작했어요.' : '백테스트는 그날 아침 빈 계좌에서 시작해요. 스윙은 실제 계좌에 이미 들고 있던 종목 수·현금 때문에 산 종목이 다를 수 있어요.',
        !data.minute ? '그날 분봉이 없어 하루 가격으로 계산했어요.' : tapeQuoteFn(indexTapeOf(data, ymd))
          ? '시장 필터는 실제 매매가 그날 받은 코스피200 값(5분마다 기록)으로 판단했어요. 실제는 1분마다 봐서 시각이 몇 분 다를 수 있어요.'
          : '시장 필터는 코스피 분봉(없으면 KODEX 200)으로 판단했어요. 실제 매매가 보는 코스피200과 조금 달라서 기준선 근처에선 판단이 갈릴 수 있어요.',
        '그날 분봉은 이 PC의 toss-sync가 장 마감 뒤 올린 다음부터 볼 수 있어요.'
      ]
    });
  } catch (e) {
    console.error('backtest.js(reconcile) error:', e);
    res.status(500).json({ error: '서버 오류가 발생했습니다.' });
  }
}

/* ==================== 외국인·기관 매매 기록 (규칙은 _flow.js, 기록만) ====================
   - mode=flow-history (헤더 x-ledger-key): 종목 하나의 지난 기록. tools/flow-sync.mjs가 불러요. 장중엔 자동매매와 겹쳐서 쉬어요.
   - mode=flow-run (평일 17시대 크론): 오늘 장중 추정치를 모아요.  - mode=flow-est&month=YYYYMM: 모아 둔 추정치 */
async function handleFlow(req, res, mode) {
  const now = new Date(Date.now() + 9 * 3600 * 1000), today = now.toISOString().slice(0, 10), ymd = today.replace(/-/g, ''), min = now.getUTCHours() * 60 + now.getUTCMinutes();
  if (mode === 'flow-est') {
    const month = String(req.query.month || ymd.slice(0, 6));
    if (!/^\d{6}$/.test(month)) { res.status(400).json({ error: '달은 YYYYMM으로 적어 주세요.' }); return; }
    res.status(200).json({ ok: true, month, days: (await kvGetJson(flowMonthKey(month), null)) || {} }); return;
  }
  const head = await kvMGetJson([KR_HOLIDAYS_KEY, FLOW_STATE_KEY, flowMonthKey(ymd)]);
  if (!head) { res.status(503).json({ error: '저장소를 읽지 못했어요.' }); return; }
  const open = tradingDayFn((head[KR_HOLIDAYS_KEY] || {}).dates)(today);
  if (mode === 'flow-history') {
    const secret = process.env.AUTO_TRADE_SECRET, sym = String(req.query.sym || ''), from = String(req.query.from || '20170101'), to = String(req.query.to || ymd);
    if (!secret || (req.headers['x-ledger-key'] || '') !== secret) { res.status(401).json({ error: '열쇠(LEDGER_UPLOAD_KEY)가 맞지 않아요.' }); return; }
    if (!/^\d{6}$/.test(sym) || !validYmd(from) || !validYmd(to)) { res.status(400).json({ error: '종목이나 날짜가 올바르지 않아요.' }); return; }
    if (open && min >= 8 * 60 + 30 && min < 16 * 60) { res.status(409).json({ error: '장중에는 자동매매와 겹쳐서 받지 않아요. 16시 뒤에 다시 해 주세요.' }); return; }
    res.status(200).json({ ok: true, sym, ...(await collectDays(await getKisToken(), sym, from, to)) }); return;
  }
  // flow-run
  if (!open) { res.status(200).json({ ok: true, skipped: '쉬는 날이에요.' }); return; }
  if (min < 15 * 60 + 40) { res.status(200).json({ ok: true, skipped: '장이 끝난 뒤에 모아요.' }); return; }
  const doc = head[flowMonthKey(ymd)] || {}, old = doc[ymd] || {}, need = FIXED_UNIVERSE.map((u) => u.symbol).filter((s) => !old[s]);
  if (need.length) doc[ymd] = { ...old, ...(await recordEstimates(await getKisToken(), need)) };
  const got = doc[ymd] || {}, n = Object.keys(got).length, enough = n >= FIXED_UNIVERSE.length * 0.8, prev = head[FLOW_STATE_KEY] || {};
  if (need.length && n) await kvMSetJson({ [flowMonthKey(ymd)]: doc, [FLOW_STATE_KEY]: { date: today, symbols: n, slots: Math.max(...Object.values(got).map((r) => r.length)), days: (prev.days || 0) + (prev.date === today ? 0 : 1) } });
  res.status(200).json({ ok: true, date: today, symbols: n, ...(enough ? {} : { partial: true }) });
}

/* ==================== 진입점 ==================== */

export default async function handler(req, res) {
  const mode = (req.query.mode || 'presets').trim();

  if (mode === 'newhigh') return runJob('newhigh', handleNewHigh, req, res);
  if (mode === 'evolve') {
    if (!kvReady()) {
      res.status(500).json({ error: 'KV(Upstash Redis)가 설정되지 않았습니다.' });
      return;
    }
    return runJob('evolve', handleEvolve, req, res);
  }

  if (mode === 'regime-evolve') {
    if (!kvReady()) {
      res.status(500).json({ error: 'KV(Upstash Redis)가 설정되지 않았습니다.' });
      return;
    }
    if (req.query.auto === '1') return handleRegimeEvolveAuto(req, res);
    return handleRegimeEvolveManual(req, res);
  }

  if (mode === 'regime-status') {
    if (!kvReady()) {
      res.status(500).json({ error: 'KV(Upstash Redis)가 설정되지 않았습니다.' });
      return;
    }
    return handleRegimeStatus(req, res);
  }

  if (mode === 'flow-run') return runJob('flow-run', (q, r) => handleFlow(q, r, mode), req, res);
  if (mode === 'flow-history' || mode === 'flow-est') return handleFlow(req, res, mode);
  if (mode === 'detail') return handleDetail(req, res);

  if (['toss-upload', 'toss-status', 'minute-fill', 'walk-forward', 'minute-day', 'data-check', 'reconcile'].includes(mode)) {
    if (!kvReady()) {
      res.status(500).json({ error: 'KV(Upstash Redis)가 설정되지 않았습니다.' });
      return;
    }
    if (mode === 'toss-upload') return handleTossUpload(req, res);
    if (mode === 'minute-fill') return runJob('minute-fill', handleMinuteFill, req, res);
    if (mode === 'toss-status') return handleTossStatus(req, res);
    if (mode === 'walk-forward') return handleWalkForward(req, res);
    if (mode === 'minute-day') return handleMinuteDay(req, res);
    if (mode === 'data-check') return handleDataCheck(req, res);
    return handleReconcile(req, res);
  }

  if (mode === 'strategy-prep' || mode === 'strategy' || mode === 'method-search') {
    if (!kvReady()) {
      res.status(500).json({ error: 'KV(Upstash Redis)가 설정되지 않았습니다.' });
      return;
    }
    if (mode === 'strategy-prep') return handleStrategyPrep(req, res);
    if (mode === 'strategy') return handleStrategySim(req, res);
    return handleMethodSearch(req, res);
  }

  return handlePresets(req, res);
}
