// /api/_strategy-sim.js
// 기간 백테스트: "이 전략을 그 기간에 썼다면 얼마나 벌었을까?"를 과거 일봉으로 계산해요. _로 시작해서 Vercel 함수 개수에 안 잡혀요.
// backtest.js의 mode=strategy(기간 백테스트)와 mode=method-search(방법 찾기)가 써요. 계산만 하고 저장소·시세 조회는 하지 않아요.
//
// 분봉이 있으면(토스증권에서 받아 올린 5분 묶음, _minute-data.js) 단타 전략은 실제 장중 흐름대로 계산해요:
//  - 5분마다 실제 매매(auto-trade-check.js)와 같은 "살까?" 함수(_intraday.js intradayBuySignal)·시간 규칙(dayRulesFor)·
//    시장 필터(코스피 분봉으로 marketGate)·재매수 규칙(reentryAllowed)·금액 규칙(sizeByVolatility)을 그대로 써요.
//  - 5분 안의 가격 4개 순서만 모르는 거라, 두 계산(보수적·낙관적)의 차이가 아주 작아져요.
//  - 분봉이 없는 날(토스가 주지 않는 옛날 등)은 아래의 하루 가격 4개 방식으로 계산하고, 결과에 분봉 비율을 표시해요.
//
// 스윙도 분봉이 있는 날은 시간 순서대로 계산해요(2026-12-11부터): 5분마다 보유 종목 점검 → 그 순간의 시장 필터 → 조건에 닿은 종목 사기.
//  예전엔 목록 위쪽 종목부터 하루를 통째로 훑어서, 오후에 닿을 종목이 아침에 닿은 종목보다 먼저 사졌고 시장 필터도 시가만 봤어요.
//
// 분봉이 없을 때의 한계(화면에도 "추정치"로 표시해요):
//  - 하루 가격 4개(시가·고가·저가·종가)로 장중 흐름을 흉내 내요.
//    하루 안에서 무엇이 먼저였는지 알 수 없어서 두 가지로 계산해 범위로 보여줘요(pathMode).
//    - 보수적(conservative, 기본): 산 날은 산 뒤에 그날 저가를 한 번 더 찍었다고 봐요 → 같은 날 손절·익절이 둘 다 가능하면 손절 먼저.
//      다른 날은 시가→저가→고가→종가. 반등을 확인하고 사는 전략은 바닥을 미리 알 수 없으니 내려오는 길에 산 것으로 계산해요.
//    - 낙관적(optimistic): 양봉은 시가→저가→고가→종가, 음봉은 시가→고가→저가→종가(흔히 쓰는 근사), 산 뒤 저가를 다시 찍지 않아요.
//    두 계산 중 나쁜 쪽을 대표 숫자로 쓰고 범위를 함께 보여줘요. 방법 찾기의 순위도 나쁜 쪽으로 매겨요(좋게 착각하지 않게).
//  - 그 경로 위에서 손절선·익절선·나눠 사기 가격에 닿는지를 실제 매매와 같은 계산(_methods.js levelsOf)으로 판단해요.
//  - 다음 날 시가가 손절선 아래에서 시작하면 손절선이 아니라 시가에 판 것으로 계산해요(밤사이 급락을 그대로 반영).
//  - 시장 필터는 장중 코스피200 대신 "오늘 시가가 어제 종가보다 얼마나 낮게 시작했는지"와 어제까지의 시장 상황으로 판단해요.
//  - 비용은 자동매매와 같은 _costs.js 설정(기본: 토스증권)을 써요.

import { annotateWithFactors, classifyRegimeByDate } from './_backtest-core.js';
import { DEFAULT_COSTS, planBuy, planSell } from './_costs.js';
import { COMMON_RULES, STRATEGY_NAMES, weekdaysBetween } from './_strategies.js';
import { normalizeDaytrade } from './_daytrade.js';
import { methodOf, levelsOf, firstBuyShare, newPositionFields, applyAdd, describeMethod, methodGrid, shouldSwing } from './_methods.js';
import { FIXED_UNIVERSE, INVERSE_ETF } from './_universe.js';
import { isBearRegime, DIP_NEXTDAY, DIP_CLOSE, STAGED_DIP, stagedDipSignal, inverseSignal, inverseShouldExit, marketGate, reentryAllowed, REENTRY, bearTrendSeries } from './_bear.js';
import { STRATEGY_RULES, gateOf, restOf, maxHoldOf, baseRiskOf, swingBuySignal } from './_entryrules.js'; // 전략 규칙 한 곳(자동매매와 공용)
import { dayRulesFor, intradayBuySignal, SCALP_MIN_CHANGE_PCT, sizeByVolatility, updateIntradayState } from './_intraday.js';
import { hhmmToMin } from './_daytrade.js';
import { DAY_START_MIN, DAY_END_MIN, BAR_MIN, INDEX_MIN_SYMBOL, INDEX_PROXY_SYMBOL, tapeQuoteFn } from './_minute-data.js';
import { ruleSignal, ruleDayRules } from './_rules.js';
import { walletFree, walletOrder } from './_wallet.js';
import { newHighShouldExit } from './_newhigh.js';

export const SIM_STRATEGY_IDS = ['daytrade', 'scalp', 'vwap-pullback', 'opening-breakout', 'staged-dip', 'momentum', 'evolved',
  'dip-rebound', 'dip-nextday', 'dip-solo', 'crash-rebound', 'dip-avg', 'new-high', 'inverse', 'baseline', 'pullback', 'breakout', 'reversal', 'selective', 'wideswing'];

const isoOf = (ymd) => `${ymd.slice(0, 4)}-${ymd.slice(4, 6)}-${ymd.slice(6, 8)}`;
const r2 = (v) => Math.round(v * 100) / 100;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

// ---- 데이터 준비: 종목별 날짜 → 계산에 필요한 값(어제 종가, 어제 등락률, 20일 평균 변동폭, 어제까지의 팩터) ----
export function prepareData(bars, indexRows) {
  const maps = {};
  const dateSet = new Set();
  for (const sym of Object.keys(bars)) {
    const rows = (bars[sym] || []).filter((r) => r && r.open && r.high && r.low && r.close);
    if (rows.length < 2) continue;
    const ann = annotateWithFactors(rows);
    const m = new Map();
    for (let i = 0; i < ann.length; i++) {
      const row = ann[i];
      const prev = ann[i - 1];
      let avgRange = null;
      if (i >= 5) {
        const win = ann.slice(Math.max(0, i - 20), i);
        avgRange = win.reduce((s, x) => s + ((x.high - x.low) / x.close) * 100, 0) / win.length;
      }
      m.set(row.date, {
        date: row.date, open: row.open, high: row.high, low: row.low, close: row.close, changePct: row.changePct,
        prevClose: prev ? prev.close : null, d1: prev ? prev.changePct : null, avgRange,
        factorsPrev: prev ? prev.factors : null
      });
      dateSet.add(row.date);
    }
    maps[sym] = m;
  }
  // 시장 상황(상승·하락·횡보)은 거래대금 상위 10종목의 흐름으로 분류하고, 판단에는 "어제까지"의 결과만 써요(미래를 보지 않게).
  const allDates = Array.from(dateSet).sort();
  const top = FIXED_UNIVERSE.slice(0, 10).map((u) => u.symbol).filter((s) => maps[s]);
  const regimeMaps = {};
  top.forEach((s) => { regimeMaps[s] = maps[s]; });
  const regimeByDate = classifyRegimeByDate(regimeMaps, allDates);
  // 코스피200(없으면 50종목 평균으로 대신)
  const index = new Map();
  const idxRows = (indexRows || []).filter((r) => r && r.open && r.close);
  if (idxRows.length >= 2) {
    for (let i = 1; i < idxRows.length; i++) {
      const r = idxRows[i], p = idxRows[i - 1];
      index.set(r.date, { open: r.open, close: r.close, prevClose: p.close, chg: (r.close / p.close - 1) * 100, gap: (r.open / p.close - 1) * 100 });
    }
  } else {
    const uni = FIXED_UNIVERSE.map((u) => u.symbol).filter((s) => maps[s]);
    for (const d of allDates) {
      let sc = 0, sg = 0, n = 0;
      uni.forEach((s) => { const r = maps[s].get(d); if (r && r.prevClose) { sc += (r.close / r.prevClose - 1) * 100; sg += (r.open / r.prevClose - 1) * 100; n++; } });
      if (n) index.set(d, { chg: sc / n, gap: sg / n, proxy: true });
    }
  }
  // 시장 흐름(인버스·쉬는 날, _bear.js bearTrendOf) — 날짜별 "그날 종가까지 본" 값. 자동매매와 같은 함수예요.
  const bearTrendByDate = bearTrendSeries(idxRows);
  return { maps, allDates, regimeByDate, index, indexIsProxy: !(idxRows.length >= 2), bearTrendByDate };
}

// ---- 전략별 "언제 살지"(하루 가격으로 흉내 낸 버전) ----
// 반환: null(안 삼) | { atOpen } | { level, dir:'up'|'down', allowOpen, after:'high'|'low'|null }
function entrySpec(id, b, ctx) {
  if (!b.prevClose) return null;
  const pc = b.prevClose;
  const chgAt = (p) => (p / pc - 1) * 100;
  switch (id) {
    case 'daytrade': {
      const dt = ctx.daytrade;
      const level = b.open * (1 + dt.minFromOpenPct / 100);
      return chgAt(level) <= dt.maxChangePct ? { level, dir: 'up' } : null;
    }
    case 'scalp': return { level: pc * (1 + SCALP_MIN_CHANGE_PCT / 100), dir: 'up', allowOpen: true };
    case 'opening-breakout': {
      const lift = Math.max(1, 0.3 * (b.avgRange || 3));
      const level = b.open * (1 + lift / 100);
      return chgAt(level) <= 20 ? { level, dir: 'up' } : null;
    }
    case 'vwap-pullback': {
      // 강했던 종목(어제보다 +4~15%까지 오른 날)이 평균 가격까지 내려왔다가 다시 올라설 때. 평균 체결가는 4개 가격의 평균으로 어림해요.
      if (chgAt(b.high) < 4 || chgAt(b.high) > 15) return null;
      const vwapEst = (b.open + b.high + b.low + b.close) / 4;
      if (b.low > vwapEst) return null;
      return { level: vwapEst * 1.003, dir: 'up' };
    }
    case 'staged-dip': // 15시대에 사는 전략이라 분봉이 없는 날은 종가로 판단하고 종가에 사요
      return stagedDipSignal({ price: b.close, open: b.open, changePct: chgAt(b.close) }, STAGED_DIP.startMin) ? { atClose: true } : null;
    case 'dip-rebound': {
      // 시가보다 -3% 넘게 빠진 날. 보수적 계산은 바닥을 미리 알 수 없으니 -3% 지점에서 +1% 위(내려오는 길)에 산 것으로,
      // 낙관적 계산은 실제 저가에서 +1% 반등할 때 산 것으로 봐요.
      if (b.low > b.open * 0.97) return null;
      if (ctx.pathMode === 'optimistic') { const lv = b.low * 1.01; return chgAt(lv) >= -15 ? { level: lv, dir: 'up', after: 'low' } : null; }
      const level = b.open * 0.97 * 1.01;
      return chgAt(level) >= -15 ? { level, dir: 'down' } : null;
    }
    case 'dip-nextday': {
      // 어제 -5% 넘게 빠지고, 오늘 시가 위·저가보다 1% 위에서 끝난 날 종가에 사요(장중 정보를 미리 쓰지 않게 종가로 계산).
      if (typeof b.d1 !== 'number' || b.d1 > DIP_NEXTDAY.maxD1) return null;
      return b.close >= b.open && b.close >= b.low * DIP_NEXTDAY.bounce && chgAt(b.close) >= DIP_NEXTDAY.minChangePct ? { atClose: true } : null;
    }
    case 'dip-solo':
    case 'dip-avg':
    case 'crash-rebound': // 분봉이 없는 날: 장 마감 전 가격 대신 종가로 판단하고 종가에 사요
      return chgAt(b.close) <= DIP_CLOSE.maxChangePct ? { atClose: true } : null;
    case 'baseline': return { atOpen: true };
    case 'evolved': {
      return { atOpen: true }; // 살 종목은 그날 목록(candidates)으로 이미 걸러져 있어요(_cycle.js)
    }
    case 'new-high': return { atOpen: true }; // 살 종목은 그날 목록(opts.newHighPlan)으로 걸러져 있어요
    case 'inverse': {
      // 어제 종가까지 폭락 신호가 켜져 있으면 시가에 사요. 코스피200 일봉이 없으면 실제 매매처럼 사지 않아요.
      return inverseSignal(ctx.trendPrev) ? { atOpen: true } : null;
    }
    default: {
      // "어제보다 몇 %일 때"만 보는 스윙 전략: 조건 숫자는 자동매매와 같은 곳(_entryrules.js)에서 가져와요.
      const r = STRATEGY_RULES[id], band = r && r.band;
      if (!band) return null;
      const at = (v) => (v === undefined ? undefined : pc * (1 + v / 100));
      return band.from === 'down'
        ? { level: at(band.max), dir: 'down', allowOpen: true, minPrice: at(band.min) }
        : { level: at(band.min), dir: 'up', allowOpen: true, maxPrice: at(band.max) };
    }
  }
}

// 전략별 규칙 묶음(실제 매매 정의와 같은 값)
export function strategyProfile(id, opts) {
  const dt = normalizeDaytrade(opts.daytrade);
  // 조립한 전략(_rules.js): 저장된 규칙을 그대로 써요(실제 매매와 같은 값).
  if (opts.rule) {
    const r = opts.rule;
    return {
      id, intraday: r.horizon === 'day', gate: r.gate, maxPositions: r.risk.maxPositions, maxHold: r.horizon === 'day' ? null : r.maxHoldDays,
      sizeVol: false, etf: false, noRiskCut: false, candidates: null, dtCooldown: 10,
      risk: { positionPct: r.risk.positionPct, stopLossPct: r.risk.stopLossPct, takeProfitPct: r.risk.takeProfitPct, maxTradesPerDay: r.risk.maxTradesPerDay }
    };
  }
  // 기본 전략: 시장 필터·종목 수·보유 기한·금액을 자동매매와 같은 곳(_entryrules.js)에서 가져와요. 여기에 숫자를 따로 적지 말 것.
  const r = STRATEGY_RULES[id] || {};
  const p = { id, intraday: !!r.day, gate: gateOf(id, { dipAvgDays: opts.dipAvgDays, dipAvgDropOnly: opts.dipAvgDropOnly }), maxPositions: r.maxPositions || null, maxHold: maxHoldOf(id), sizeVol: !!r.sizeVol,
    etf: !!r.etf, noRiskCut: !!r.noRiskCut, noMaxHold: !!r.noMaxHold, maxExposurePct: r.maxExposurePct || null, candidates: r.etf ? [INVERSE_ETF.symbol] : null };
  const risk = baseRiskOf(id, opts.daytrade);
  if (opts.riskOverrides && opts.riskOverrides[id]) Object.assign(risk, opts.riskOverrides[id]);
  p.risk = risk;
  p.dtCooldown = dt.cooldownMin;
  return p;
}

function gateOk(kind, idx, regimePrev) {
  if (kind === 'none') return true;
  if (kind === 'solo' || kind === 'crash' || kind === 'avgdrop') return !!idx && marketGate(kind, { changePct: idx.chg }).ok; // 장 마감 무렵에 사는 전략이라 시가가 아니라 종가 등락률로
  const gap = idx && typeof idx.gap === 'number' ? idx.gap : 0;
  if (kind === 'bear') return isBearRegime(regimePrev) || gap <= -1;
  if (kind === 'dip') return gap > -2;
  if (gap <= -1) return false;
  if (kind === 'swing' && isBearRegime(regimePrev)) return false;
  return true;
}

// 하루 가격 경로(4점). 보수적: 항상 시가→저가→고가→종가 / 낙관적: 양봉은 시가→저가→고가→종가, 음봉은 시가→고가→저가→종가
function pathOf(b, mode) {
  if (mode === 'optimistic' && b.close < b.open) return { pts: [b.open, b.high, b.low, b.close], hiIdx: 1, loIdx: 2 };
  return { pts: [b.open, b.low, b.high, b.close], hiIdx: 2, loIdx: 1 };
}

// 경로에서 처음 사는 지점을 찾아요. 반환 { price, rest:[이후 점들] } 또는 null
function findEntry(spec, b, mode) {
  const { pts, hiIdx, loIdx } = pathOf(b, mode);
  if (spec.atOpen) return { price: b.open, rest: pts.slice(1) };
  if (spec.atClose) return { price: b.close, rest: [] };
  const okPrice = (p) => (spec.maxPrice ? p <= spec.maxPrice : true) && (spec.minPrice ? p >= spec.minPrice : true);
  if (spec.allowOpen && !spec.after) {
    const hit = spec.dir === 'up' ? b.open >= spec.level : b.open <= spec.level;
    if (hit) return okPrice(b.open) ? { price: b.open, rest: pts.slice(1) } : null;
  }
  const startSeg = spec.after === 'high' ? hiIdx : spec.after === 'low' ? loIdx : 0;
  for (let i = startSeg; i < pts.length - 1; i++) {
    const a = pts[i], c = pts[i + 1];
    const crosses = spec.dir === 'up' ? (a < spec.level && c >= spec.level) : (a > spec.level && c <= spec.level);
    if (!crosses) continue;
    if (!okPrice(spec.level)) return null;
    // 보수적 계산: 저가를 지난 뒤 올라가며 샀다면, 산 뒤에 그 저가를 한 번 더 찍었다고 봐요(같은 날 손절이 먼저).
    const rest = mode !== 'optimistic' && spec.dir === 'up' && i >= loIdx ? [b.low].concat(pts.slice(i + 1)) : pts.slice(i + 1);
    return { price: spec.level, rest };
  }
  return null;
}

// 한 구간(from→to)을 움직이며 손절·익절·나눠 팔기·따라가는 손절·더 사기를 순서대로 처리해요.
// gap=true면 가격이 건너뛴 것(밤사이)이라 선에 닿은 모든 일이 "to" 가격에서 일어나요.
function walk(st, from, to, gap) {
  let cur = from;
  if (st.pos && from > (st.pos.peak || 0)) st.pos.peak = from;
  for (let guard = 0; guard < 12 && st.pos; guard++) {
    const L = levelsOf(st.pos, st.m, st.stop, st.take, st.today);
    const ev = [];
    if (to < cur) {
      // 평단 낮추기: "스윙"선을 지나면 스윙으로 바꾸고(매매는 없음) 선을 다시 계산해요.
      if (L.swing !== null && to <= L.swing) { st.pos.swing = true; if (!gap) cur = Math.max(to, Math.min(cur, L.swing)); continue; }
      if (L.add !== null && L.addDir === 'down' && L.add < cur && L.add >= to) ev.push({ lv: L.add, k: 'add' });
      if (L.stop !== null && L.stop < cur && L.stop >= to) ev.push({ lv: L.stop, k: 'stop' });
      if (L.trail !== null && L.trail < cur && L.trail >= to) ev.push({ lv: L.trail, k: 'trail' });
      if (gap) { // 이미 선 아래에서 시작
        if (L.stop !== null && to <= L.stop && !ev.some((e) => e.k === 'stop')) ev.push({ lv: L.stop, k: 'stop' });
        if (L.trail !== null && to <= L.trail && !ev.some((e) => e.k === 'trail')) ev.push({ lv: L.trail, k: 'trail' });
      }
      ev.sort((x, y) => y.lv - x.lv);
    } else if (to > cur) {
      if (L.add !== null && L.addDir === 'up' && L.add > cur && L.add <= to) ev.push({ lv: L.add, k: 'add' });
      if (L.partial !== null && L.partial > cur && L.partial <= to) ev.push({ lv: L.partial, k: 'partial' });
      if (L.take !== null && L.take > cur && L.take <= to) ev.push({ lv: L.take, k: 'take' });
      if (gap) {
        if (L.partial !== null && to >= L.partial && !ev.some((e) => e.k === 'partial')) ev.push({ lv: L.partial, k: 'partial' });
        if (L.take !== null && to >= L.take && !ev.some((e) => e.k === 'take')) ev.push({ lv: L.take, k: 'take' });
      }
      ev.sort((x, y) => x.lv - y.lv);
    }
    if (!ev.length) break;
    const e = ev[0];
    const px = gap ? to : e.lv;
    if (e.k === 'add') st.onAdd(px);
    else if (e.k === 'partial') st.onSell('PARTIAL_TAKE', px, st.m.sell.firstFrac);
    else if (e.k === 'take') st.onSell('TAKE_PROFIT', px, 1);
    else if (e.k === 'stop') st.onSell('STOP_LOSS', px, 1);
    else st.onSell('TRAIL_STOP', px, 1);
    if (!gap) cur = e.lv;
    if (e.k === 'add' && st.pos && gap) break; // 건너뛴 가격에선 한 번만 더 사요
  }
  if (st.pos && to > (st.pos.peak || 0)) st.pos.peak = to;
}

// ---- 분봉(5분 묶음) 계산 도구 ----
const PT_MIN = [0, 1, 3, 4]; // 5분 묶음 안의 가격 4개(시가→…→종가)가 묶음 시작에서 몇 분째에 나왔다고 볼지
// 5분 묶음의 가격 순서(pathOf와 같은 규칙: 보수적은 시가→저가→고가→종가, 낙관적 음봉은 시가→고가→저가→종가)
function barPts(bar, mode) {
  return mode === 'optimistic' && bar.c < bar.o ? [bar.o, bar.h, bar.l, bar.c] : [bar.o, bar.l, bar.h, bar.c];
}
const INTRADAY_IDS = Object.keys(STRATEGY_RULES).filter((id) => STRATEGY_RULES[id].day);

// 체결 현실화
// 호가 단위(국내 주식, 2023년 개편 기준). ETF·ETN은 5원이에요. "호가 1칸" 모드에서 살 땐 1칸 비싸게, 팔 땐 1칸 싸게 체결돼요.
export function tickSize(price, etf) {
  if (etf) return 5;
  if (price < 2000) return 1;
  if (price < 5000) return 5;
  if (price < 20000) return 10;
  if (price < 50000) return 50;
  if (price < 200000) return 100;
  if (price < 500000) return 500;
  return 1000;
}
const VOL_CAP = 0.1; // 한 번에 그 5분 동안 거래된 양의 10%까지만 살 수 있다고 봐요(많이 사면 값을 밀어 올리니까)
const KR_LAST_TRADE_MIN = 15 * 60 + 20; // 실제 자동매매는 동시호가 전(15:20)까지만 움직여요
const LIMIT_UP = 1.29; // 상한가(+30%) 근처에선 파는 사람이 거의 없어 살 수 없다고 봐요

// 그날 후보의 80% 이상에 분봉이 있어야 분봉으로 계산해요(일부만 있으면 그 종목들만 사는 쏠림이 생겨서).
function minuteDayOk(data, date, candidates) {
  if (!data.minute) return false;
  let n = 0;
  for (const s of candidates) if (data.minute.has(s, date)) n++;
  return n >= Math.max(1, candidates.length * 0.8);
}
// 분봉과 일봉 시가가 크게 다르면(수정주가 차이 등) 그 종목·날짜의 분봉은 쓰지 않아요.
function minuteBarsOf(data, sym, date, b) {
  if (!data.minute || !b) return null;
  const bars = data.minute.get(sym, date);
  if (!bars || !bars.length || Math.abs(bars[0].o / b.open - 1) > 0.03) return null;
  return bars;
}
// 분봉을 "가격 점" 줄로 펼쳐요. pts[i] 가격, mins[i] 그 시각(분), vols[i] 그 5분 거래량, ts[i] 5분 묶음 시작
function flatOf(bars, mode) {
  const pts = [], mins = [], vols = [], ts = [];
  for (const bar of bars) {
    const p = barPts(bar, mode);
    for (let k = 0; k < 4; k++) { pts.push(p[k]); mins.push(bar.t + PT_MIN[k]); vols.push(bar.v); ts.push(bar.t); }
  }
  return { pts, mins, vols, ts };
}

// 엔진의 코스피200 기록(INDEX_TAPE_KEY 모양, 날짜 YYYY-MM-DD)에서 그날 것. data.indexTape 또는 분봉과 함께 읽은 것.
export function indexTapeOf(data, date) {
  const t = data.indexTape || (data.minute && data.minute.indexTape);
  const iso = date.length === 8 ? date.slice(0, 4) + '-' + date.slice(4, 6) + '-' + date.slice(6) : date;
  return t && t.days ? t.days[iso] || null : null;
}
// 코스피 분봉 → 그 시각의 지수 {price, open, changePct}. 코스피가 없는 날은 코스피200 ETF로 대신하고,
// 둘 다 (전날까지) 없으면 null(일봉 기준 필터로 대신해요). 전날과 오늘은 꼭 같은 종목끼리 비교해요.
export function indexQuoteAt(data, date, prevDate) {
  if (!data.minute) return null;
  // 엔진이 그날 직접 받은 코스피200 기록이 있으면 그걸 먼저 써요(실제 매매와 같은 값). 없으면 코스피 분봉 → KODEX 200.
  const tape = tapeQuoteFn(indexTapeOf(data, date));
  if (tape) return tape;
  if (!prevDate) return null;
  const usable = (s) => { const a = data.minute.get(s, date), p = data.minute.get(s, prevDate); return a && a.length && p && p.length ? { bars: a, prev: p } : null; };
  const real = usable(INDEX_MIN_SYMBOL), pick = real || usable(INDEX_PROXY_SYMBOL);
  if (!pick) return null;
  const { bars, prev } = pick;
  let prevClose = prev[prev.length - 1].c, open = bars[0].o;
  if (!real) {
    // ETF로 대신할 땐 기준 가격 두 개를 바로잡아요. 실제 매매는 "지수의 시가"와 비교하는데, ETF 시가와는 조금 달라서
    // 시장 필터가 20분 늦게 풀리는 날이 있었어요(2026-12-04). 분봉엔 마감 경매가 없어서 어제 종가도 일봉 것을 써요.
    const day = data.maps[INDEX_PROXY_SYMBOL] && data.maps[INDEX_PROXY_SYMBOL].get(date), idx = data.index.get(date);
    if (day && day.prevClose && Math.abs(day.open / bars[0].o - 1) < 0.03) {
      prevClose = day.prevClose;
      if (idx && !idx.proxy && Math.abs(idx.gap - (open / prevClose - 1) * 100) < 1.5) open = prevClose * (1 + idx.gap / 100);
    }
  }
  const byT = new Map(bars.map((b) => [b.t, b]));
  let last = bars[0];
  return (t, atEnd) => { // atEnd: 그 5분이 끝날 때의 지수(기본은 시작할 때 — 아직 모르는 값을 쓰지 않게)
    const b = byT.get(t);
    if (b) last = b;
    const price = atEnd ? last.c : last.o;
    return { price, open, changePct: (price / prevClose - 1) * 100 };
  };
}

// 분봉을 따라가며 "그 순간의 시세"(실제 매매가 1분마다 보는 값과 같은 모양)를 만들어 줘요.
function quoteWalker(sym, open, prevClose) {
  let hi = -Infinity, lo = Infinity, pv = 0, vol = 0;
  return {
    at(bar, k, price) {
      if (price > hi) hi = price;
      if (price < lo) lo = price;
      const typ = (bar.o + bar.h + bar.l + bar.c) / 4;
      const fv = bar.v * (k + 1) / 4; // 평균 체결가는 이 5분의 거래량도 지나온 만큼만 넣어요
      const vwap = vol + fv > 0 ? (pv + typ * fv) / (vol + fv) : price;
      return { symbol: sym, price, open, high: hi, low: lo, vwap, changePct: (price / prevClose - 1) * 100 };
    },
    endBar(bar) { const typ = (bar.o + bar.h + bar.l + bar.c) / 4; pv += typ * bar.v; vol += bar.v; }
  };
}

// 단타: 하루 동안 "살 만한 순간" 목록. 계좌 상태와 상관없는 부분(가격·신호·시간·시장 필터)이라 한 번 계산해 두고
// 방법 찾기처럼 같은 전략을 여러 번 돌릴 때 다시 써요. 같은 종목은 5분에 한 번만 남겨요(계산량 줄이기).
// c: { key, rules:{buyStart,buyEnd}, signal(q, minute, iState, nowMs, b, idxQ), needState, pathMode, candidates, prevDate, regimePrev, idxDaily, gateKind }
function daySignals(data, date, c) {
  if (!data._sig) data._sig = new Map();
  let cache = data._sig.get(c.key);
  if (!cache) { cache = new Map(); data._sig.set(c.key, cache); }
  if (cache.has(date)) return cache.get(date);
  const startMin = hhmmToMin(c.rules.buyStart), endMin = hhmmToMin(c.rules.buyEnd);
  const idxAt = indexQuoteAt(data, date, c.prevDate);
  const gateMemo = new Map();
  const gateAt = (t) => {
    if (!gateMemo.has(t)) gateMemo.set(t, idxAt ? marketGate(c.gateKind, idxAt(t), c.regimePrev).ok : gateOk(c.gateKind, c.idxDaily, c.regimePrev));
    return gateMemo.get(t);
  };
  const iState = { date, ranges: {}, touches: {} };
  const events = [], syms = {};
  c.candidates.forEach((sym, ci) => {
    const b = data.maps[sym] && data.maps[sym].get(date);
    if (!b || !b.prevClose) return;
    const bars = minuteBarsOf(data, sym, date, b);
    if (!bars) return;
    syms[sym] = { byT: new Map(bars.map((x) => [x.t, x])), lastClose: bars[bars.length - 1].c };
    const qw = quoteWalker(sym, bars[0].o, b.prevClose);
    let lastEvT = -1;
    for (const bar of bars) {
      const pts = barPts(bar, c.pathMode);
      const idxQ = idxAt ? idxAt(bar.t) : null;
      for (let k = 0; k < 4; k++) {
        const price = pts[k], minute = bar.t + PT_MIN[k];
        const q = qw.at(bar, k, price);
        if (c.needState) updateIntradayState(iState, [q], minute, date, minute * 60000);
        if (minute < startMin || minute >= endMin || bar.t === lastEvT) continue;
        if (!c.signal(q, minute, iState, minute * 60000, b, idxQ)) continue;
        if (!gateAt(bar.t)) continue;
        events.push({ t: bar.t, k, ci, sym, minute, price, q, vol: bar.v });
        lastEvT = bar.t;
      }
      qw.endBar(bar);
    }
  });
  events.sort((a, b) => a.t - b.t || a.ci - b.ci || a.k - b.k);
  const out = { events, syms };
  cache.set(date, out);
  return out;
}

// 스윙: 종목 하루치의 "이 순간 살 만한가, 산다면 얼마에"를 미리 계산해 둬요(방법 찾기처럼 여러 번 돌릴 때 다시 써요).
// 반환 { bars, pts, slot: 시각→몇 번째 5분, fill: 점마다 살 가격(0=조건 아님), between: 그 가격을 지나가며 샀는지 } 또는 null
const SLOTS = Math.ceil((DAY_END_MIN - DAY_START_MIN) / BAR_MIN) + 1;
function swingDay(data, sym, date, b, c) {
  if (!data._swing) data._swing = new Map();
  const key = c.key + '|' + sym + '|' + date;
  if (data._swing.has(key)) return data._swing.get(key);
  let out = null;
  const bars = b && b.prevClose ? minuteBarsOf(data, sym, date, b) : null;
  if (bars) {
    const n = bars.length * 4, pts = new Float64Array(n), fill = new Float64Array(n), between = new Uint8Array(n), slot = new Int16Array(SLOTS).fill(-1);
    const spec = c.signal ? null : entrySpec(c.id, b, c.ctx);
    const qw = c.signal ? quoteWalker(sym, bars[0].o, b.prevClose) : null;
    const okPrice = (p) => (spec.maxPrice ? p <= spec.maxPrice : true) && (spec.minPrice ? p >= spec.minPrice : true);
    bars.forEach((bar, bi) => {
      const s = (bar.t - DAY_START_MIN) / BAR_MIN;
      if (s >= 0 && s < SLOTS) slot[s] = bi;
      const p4 = barPts(bar, c.pathMode);
      for (let k = 0; k < 4; k++) {
        const i = bi * 4 + k, p = pts[i] = p4[k];
        if (qw) { if (c.signal(qw.at(bar, k, p), bar.t + PT_MIN[k], b, c.idxAt ? c.idxAt(bar.t) : null)) fill[i] = p; continue; }
        if (!spec) continue;
        if (spec.atOpen) { fill[i] = p; continue; }
        const up = spec.dir === 'up', met = up ? p >= spec.level : p <= spec.level;
        // 같은 5분 안에서 조건 가격을 지나갔으면 그 가격에, 이미 넘어 있으면 지금 가격에 사요.
        if (k > 0 && met && (up ? pts[i - 1] < spec.level : pts[i - 1] > spec.level)) { if (okPrice(spec.level)) { fill[i] = spec.level; between[i] = 1; } } else if (met && okPrice(p)) fill[i] = p;
      }
      if (qw) qw.endBar(bar);
    });
    out = { bars, pts, fill, between, slot };
  }
  data._swing.set(key, out);
  return out;
}

// 스윙: 분봉 위에서 처음 사는 지점(전략의 가격 조건 entrySpec 기준). 반환 { i, price, between } 또는 null
// between=true면 i-1과 i 사이에서 조건 가격에 닿아 그 가격에 산 거예요.
function findEntryFlat(spec, f) {
  const okPrice = (p) => (spec.maxPrice ? p <= spec.maxPrice : true) && (spec.minPrice ? p >= spec.minPrice : true);
  if (spec.atOpen) return { i: 0, price: f.pts[0] };
  if (spec.atClose) { const i = f.pts.length - 1; return { i, price: f.pts[i] }; }
  if (spec.allowOpen) {
    const o = f.pts[0];
    const hit = spec.dir === 'up' ? o >= spec.level : o <= spec.level;
    if (hit) return okPrice(o) ? { i: 0, price: o } : null;
  }
  for (let i = 1; i < f.pts.length; i++) {
    const a = f.pts[i - 1], c = f.pts[i];
    const crosses = spec.dir === 'up' ? (a < spec.level && c >= spec.level) : (a > spec.level && c <= spec.level);
    if (!crosses) continue;
    return okPrice(spec.level) ? { i, price: spec.level, between: true } : null;
  }
  return null;
}

// 조립한 전략(스윙): 분봉을 따라가며 조건을 처음 만족하는 순간에 사요.
function ruleEntryFlat(rule, f, bars, b, idxAt, gateKind, regimePrev) {
  const qw = quoteWalker('', bars[0].o, b.prevClose);
  for (let i = 0; i < f.pts.length; i++) {
    const bar = bars[Math.floor(i / 4)], k = i % 4;
    const q = qw.at(bar, k, f.pts[i]);
    if (k === 3) qw.endBar(bar);
    const idxQ = idxAt ? idxAt(f.ts[i]) : null;
    if (idxQ && !marketGate(gateKind, idxQ, regimePrev).ok) continue;
    if (ruleSignal(rule, q, f.mins[i], { d1: b.d1, index: idxQ })) return { i, price: f.pts[i] };
  }
  return null;
}

// ---- 한 전략을 기간 동안 돌려요 ----
// data: prepareData 결과(+ data.minute: 분봉 조회기), dates: 시뮬레이션할 날짜(오름차순)
// opts: { costs, startingCash, method, methods, daytrade, evolved, riskOverrides, keepTrades(true=최근 300건, 'all'=전부), universeOf, pathMode, fill:'pct'|'tick', rule,
//         startState: { cash, positions } — 빈 계좌 대신 이 계좌에서 시작(실제와 맞춰보기용) }
export function simulateStrategy(id, data, dates, opts) {
  const run = strategySteps(id, data, dates, opts);
  let step = run.next();
  while (!step.done) step = run.next();
  return step.value;
}

// ---- 여러 전략이 1천만원을 함께 쓰는 시험 ----
// 실제 매매처럼 시간 순서대로 번갈아 움직여요: 같은 시각이면 walletOrder 순서(자동매매와 같아요).
// 전략마다 "장부"(처음 1천만원 + 번 돈 − 들고 있는 주식)를 따로 적고, 실제로 쓸 수 있는 돈은 모두 합친 지갑(_wallet.js)에 남은 만큼이에요.
// each: { 전략: 덮어쓸 opts(조립한 전략의 rule, startState 등) }, opts.otherCash: 여기 없는 전략의 장부(맞춰보기용)
export function simulateTogether(ids, data, dates, opts, each) {
  const startCash = opts.startingCash || 10_000_000;
  const books = [], days = new Map();
  let short = 0;
  const pool = {
    join: (cashOf) => books.push(cashOf),
    free: () => walletFree(books.map((cashOf) => cashOf()).concat(opts.otherCash || []), startCash),
    short: () => { short++; },
    mark: (date, gain, held) => { const d = days.get(date) || { gain: 0, held: 0 }; d.gain += gain; d.held += held; days.set(date, d); }
  };
  const runs = walletOrder(ids).map((id) => ({ id, it: strategySteps(id, data, dates, Object.assign({}, opts, (each || {})[id] || {}, { pool })), out: null, at: 0 }));
  const advance = (x) => { const step = x.it.next(); if (step.done) { x.out = step.value; x.at = Infinity; } else x.at = step.value; };
  runs.forEach(advance);
  for (;;) {
    let next = null;
    for (const x of runs) if (x.at !== Infinity && (!next || x.at < next.at)) next = x;
    if (!next) break;
    advance(next);
  }
  let peak = startCash, mdd = 0, used = 0, full = 0;
  const equity = Array.from(days.keys()).sort().map((date) => {
    const d = days.get(date), value = startCash + d.gain, u = d.held / value;
    peak = Math.max(peak, value); mdd = Math.min(mdd, (value - peak) / peak * 100);
    used += u; if (u >= 0.95) full++;
    return { date, equity: Math.round(value), usedPct: r2(u * 100) };
  });
  const last = equity.length ? equity[equity.length - 1].equity : startCash, n = equity.length || 1;
  return {
    results: runs.map((x) => x.out),
    total: { totalReturnPct: r2((last / startCash - 1) * 100), profit: last - startCash, finalEquity: last, maxDrawdownPct: r2(mdd),
      usedPct: r2(used / n * 100), fullDaysPct: r2(full / n * 100), shortBuys: short, equity }
  };
}

// 한 전략의 하루하루. 함께 쓰는 시험(opts.pool)일 때만 "지금 몇 시"를 내보내며 멈춰서, 다른 전략과 시간 순서가 맞아요.
function* strategySteps(id, data, dates, opts) {
  const rule = opts.rule || null;
  if (!rule && id === 'evolved' && !opts.evolvedPlan) return { id, skipped: '진화형이 살 종목 목록(_cycle.js cyclePlan)이 없어서 계산할 수 없어요.' };
  // 1년 치 일봉과 고정 50종목 밖의 가격이 필요해서 서버에선 계산하지 못해요. PC에서 node tools/new-high.mjs로 시험해요.
  if (!rule && id === 'new-high' && !opts.newHighPlan) return { id, skipped: '52주 신고가는 1년 치 가격이 필요해서 여기서는 계산할 수 없어요.' };
  const tickMode = opts.fill === 'tick';
  const baseCosts = opts.costs || DEFAULT_COSTS;
  // "호가 1칸" 모드는 비율로 빼던 체결 오차(slippagePct) 대신 가격을 1칸 불리하게 잡아요(이중으로 빼지 않게).
  const costs = tickMode ? Object.assign({}, baseCosts, { kr: Object.assign({}, baseCosts.kr, { slippagePct: 0 }) }) : baseCosts;
  const startCash = opts.startingCash || 10_000_000;
  const prof = strategyProfile(id, opts);
  const restCfg = { dipAvgDays: opts.dipAvgDays, dipAvgDropOnly: opts.dipAvgDropOnly, trendRest: opts.trendRest }; // 급락 평단 낮추기 "사는 날" 설정
  const m = opts.method || (rule ? rule.method : methodOf(id, opts.methods));
  const risk = prof.risk;
  const pathMode = opts.pathMode === 'optimistic' ? 'optimistic' : 'conservative';
  const ctxBase = { daytrade: normalizeDaytrade(opts.daytrade), pathMode };
  const allCandidates = prof.candidates || FIXED_UNIVERSE.map((u) => u.symbol);
  const sellOpts = prof.etf ? { etf: true } : undefined;
  const buyFill = (p) => (tickMode ? p + tickSize(p, prof.etf) : p);
  const sellFill = (side, p) => (tickMode && side !== 'TAKE_PROFIT' && side !== 'PARTIAL_TAKE' ? Math.max(1, p - tickSize(p, prof.etf)) : p);
  let cash = opts.startState ? opts.startState.cash : startCash;
  const positions = opts.startState ? JSON.parse(JSON.stringify(opts.startState.positions)) : {};
  const pool = opts.pool || null;
  if (pool) pool.join(() => cash);
  // 지금 쓸 수 있는 돈: 혼자면 내 현금, 함께 쓰면 지갑에 남은 돈까지만
  const free = () => (pool ? Math.min(cash, pool.free()) : cash);
  const trades = [];
  const equity = [];
  let fees = 0, buysCount = 0, minuteDays = 0, curMinute = null;
  const real = { volCapped: 0, limitSkipped: 0, noMinuteDays: 0 };
  const buyLog = []; // 맞춰보기(reconcile)용: 새로 산 기록(종목·날짜·시각·가격)
  const allIdx = new Map(data.allDates.map((d, i) => [d, i]));
  // 단타 "살까?" 판단: 기본 전략은 실제 매매와 같은 함수, 조립한 전략은 조건 블록
  const dayRules = prof.intraday ? (rule ? ruleDayRules(rule) : dayRulesFor(id, opts.daytrade)) : null;
  const daySignal = !prof.intraday ? null : rule
    ? (q, minute, st, nowMs, b, idxQ) => ruleSignal(rule, q, minute, { d1: b.d1, index: idxQ })
    : (q, minute, st, nowMs) => intradayBuySignal(id, q, minute, st, nowMs, opts.daytrade);
  const sigKey = (rule ? 'rule:' + JSON.stringify(rule.conditions) + JSON.stringify(rule.window) + rule.gate : id + '|' + JSON.stringify(opts.daytrade || null)) + '|' + pathMode;

  for (const date of dates) {
    // 진화형: 그날 살 종목만, 성적 좋은 칸부터(실제 매매와 같은 순서)
    // opts.universeOf(date): 시험대(tools/lab.mjs)의 "그해 실제 큰 회사" 시험용 — 그날 고를 수 있는 종목 목록. 자동매매는 안 써요.
    const newHigh = id === 'new-high' && !rule ? opts.newHighPlan.get(date) || null : null; // 52주 신고가: 그날 살 종목·팔 종목(실제 매매와 같은 목록)
    const candidates = id === 'new-high' && !rule ? (newHigh ? newHigh.buys.map((b) => b.symbol) : []) : id === 'evolved' && !rule ? opts.evolvedPlan.get(date) || []
      : !prof.candidates && opts.universeOf ? opts.universeOf(date) : allCandidates;
    const di = allIdx.get(date);
    if (pool) yield di * 10000;
    const prevDate = di > 0 ? data.allDates[di - 1] : null;
    const regimePrev = prevDate ? data.regimeByDate.get(prevDate) : null;
    const idx = data.index.get(date) || null;
    const trendPrev = prevDate && data.bearTrendByDate ? data.bearTrendByDate.get(prevDate) || null : null;
    const ctx = Object.assign({}, ctxBase, { regimePrev, trendPrev, indexPrev: prevDate ? data.index.get(prevDate) : null });
    let realized = 0;
    curMinute = null;
    const soldToday = {}; // 오늘 다 판 종목의 마지막 매도(재매수 규칙용)

    const sellPos = (sym, pos, side, price, frac) => {
      const qty = frac >= 1 ? pos.qty : Math.max(1, Math.floor(pos.qty * frac));
      const sell = planSell(costs, 'KR', qty, sellFill(side, price), sellOpts);
      const basis = pos.costBasis * (qty / pos.qty);
      const pnl = sell.proceeds - basis;
      cash += sell.proceeds; fees += sell.fee; realized += pnl;
      trades.push({ symbol: sym, side, entryDate: pos.entryDate, exitDate: date, entryPrice: r2(pos.firstPrice), exitPrice: r2(price), qty,
        pnlAmount: Math.round(pnl), pnlPct: r2((pnl / basis) * 100), entryT: pos.entryT ?? null, exitT: curMinute, regime: pos.regime || null });
      if (qty >= pos.qty) {
        soldToday[sym] = { ts: (curMinute ?? DAY_START_MIN) * 60000, side, price, pnlPct: (pnl / basis) * 100 };
        delete positions[sym];
        return null;
      }
      const rest = Object.assign(pos, { qty: pos.qty - qty, costBasis: pos.costBasis - basis });
      if (side === 'PARTIAL_TAKE') { rest.partialDone = true; rest.breakeven = true; }
      return rest;
    };
    // 스윙은 계좌의 정한 비율까지만 들고 있어요(실제 매매의 capBudget과 같은 한도, 더 사기에도 적용)
    const capRoom = () => {
      if (!prof.maxHold && !prof.noMaxHold) return Infinity;
      const exposure = Object.values(positions).reduce((s, p) => s + p.costBasis, 0);
      return Math.max(0, (cash + exposure) * ((prof.maxExposurePct || COMMON_RULES.swingMaxExposurePct) / 100) - exposure);
    };
    const makeState = (sym, pos) => {
      const st = { pos, m, stop: pos.stopPct || risk.stopLossPct, take: pos.takePct || risk.takeProfitPct, today: date };
      st.onSell = (side, price, frac) => { st.pos = sellPos(sym, st.pos, side, price, frac); };
      st.onAdd = (price) => {
        if (!st.pos.trancheBudget) return;
        if (realized <= -startCash * (COMMON_RULES.dailyLossLimitPct / 100)) return; // 하루 손실 한도면 더 사지 않아요(실제 매매와 같게)
        const buy = planBuy(costs, 'KR', Math.min(st.pos.trancheBudget, free(), capRoom()), buyFill(price));
        if (buy.qty < 1) return;
        cash -= buy.total; fees += buy.fee;
        const kind = m.buy.type === 'ladder' ? 'ladder' : m.buy.type === 'avgdown' ? 'avgdown' : 'pyramid';
        const next = applyAdd(st.pos, kind, buy.qty, price, buy.total, date);
        Object.assign(st.pos, next);
      };
      return st;
    };
    // 새로 사기(공통): 상한가 근처는 못 사고, 분봉이 있으면 그 5분 거래량의 10%까지만 사요.
    const openPos = (sym, price, budget, b, vol, extra) => {
      if (b && b.prevClose && price >= b.prevClose * LIMIT_UP) { real.limitSkipped++; return null; }
      const fill = buyFill(price);
      let amt = budget * firstBuyShare(m);
      if (typeof vol === 'number') {
        const capAmt = Math.floor(vol * VOL_CAP) * fill;
        if (capAmt < amt) { amt = capAmt; real.volCapped++; }
      }
      const buy = planBuy(costs, 'KR', amt, fill);
      if (buy.qty < 1) return null;
      cash -= buy.total; fees += buy.fee; buysCount++;
      const pos = Object.assign({ qty: buy.qty, avgPrice: price, costBasis: buy.total, entryDate: date, heldDays: 0, entryT: curMinute, regime: regimePrev || null },
        newPositionFields(m, price, budget), extra || {});
      positions[sym] = pos;
      if (opts.recordBuys) buyLog.push({ symbol: sym, date, t: curMinute, price: r2(price), qty: buy.qty });
      return pos;
    };
    // 분봉 가격 점을 따라 보유 종목을 움직여요(from: 시작 점 번호)
    const walkFlat = (sym, f, from, startPx) => {
      let cur = startPx;
      for (let i = from; i < f.pts.length && positions[sym]; i++) {
        curMinute = f.mins[i];
        walk(makeState(sym, positions[sym]), cur, f.pts[i], false);
        cur = f.pts[i];
      }
    };

    // 스윙 한 번에 살 금액(실제 매매의 capBudget과 같은 한도)
    const swingBudget = () => {
      const exposure = Object.values(positions).reduce((s, p) => s + p.costBasis, 0);
      let budget = cash * (risk.positionPct / 100);
      if (prof.maxHold || prof.noMaxHold) budget = Math.max(0, Math.min(budget, (cash + exposure) * ((prof.maxExposurePct || COMMON_RULES.swingMaxExposurePct) / 100) - exposure));
      const can = Math.min(budget, free());
      if (pool && can < budget) pool.short();
      return can;
    };

    // S) 스윙 + 분봉이 있는 날: 5분마다 실제 매매와 같은 순서(보유 종목 점검 → 시장 필터 → 새로 사기)로 계산해요.
    const swingMinutes = !prof.intraday && minuteDayOk(data, date, allCandidates);
    if (swingMinutes) {
      const idxAt = indexQuoteAt(data, date, prevDate);
      const c = { key: sigKey, id, pathMode, ctx, idxAt,
        signal: rule ? (q, minute, b, idxQ) => ruleSignal(rule, q, minute, { d1: b.d1, index: idxQ })
          : STRATEGY_RULES[id] && STRATEGY_RULES[id].moment ? (q, minute, b) => swingBuySignal(id, q, { daily: { d1: b.d1 }, minutes: minute }) : null };
      const dayOf = (sym) => swingDay(data, sym, date, data.maps[sym] && data.maps[sym].get(date), c);
      const lastPx = {};
      // 어제부터 들고 있던 종목: 장 시작 가격에서 먼저 판단해요(밤사이 급락 포함).
      for (const sym of Object.keys(positions)) {
        const pos = positions[sym], b = data.maps[sym] && data.maps[sym].get(date);
        if (!b) continue;
        pos.heldDays = weekdaysBetween(isoOf(pos.entryDate), isoOf(date)); // 실제 매매와 같은 세는 법(평일 수)
        if (shouldSwing(pos, m, Infinity, pos.heldDays)) pos.swing = true; // 평단 낮추기: 다음 날까지 못 올랐으면 스윙
        curMinute = DAY_START_MIN;
        if (!rule && (id === 'inverse' ? inverseShouldExit(trendPrev) : newHigh && newHighShouldExit(newHigh, sym))) { sellPos(sym, pos, 'SIGNAL_EXIT', b.open, 1); continue; }
        if (prof.maxHold && pos.heldDays >= prof.maxHold) { sellPos(sym, pos, 'MAX_HOLD', b.open, 1); continue; }
        const day = dayOf(sym), first = day ? day.pts[0] : b.open;
        walk(makeState(sym, pos), b.prevClose || first, first, true);
        lastPx[sym] = first;
        if (!day) { // 이 종목만 분봉이 없으면 하루 가격 4개로
          const { pts } = pathOf(b, pathMode);
          for (let i = 0; i < pts.length - 1 && positions[sym]; i++) walk(makeState(sym, positions[sym]), pts[i], pts[i + 1], false);
          if (positions[sym]) lastPx[sym] = b.close;
        }
      }
      const days = candidates.map((sym) => [sym, dayOf(sym)]).filter((x) => x[1]);
      const lossLimitS = startCash * (COMMON_RULES.dailyLossLimitPct / 100);
      const gateFixed = idxAt ? null : gateOk(prof.gate, idx, regimePrev); // 지수 분봉이 없으면 시가만 보고 판단
      let buysS = 0;
      for (let t = DAY_START_MIN, s = 0; t < KR_LAST_TRADE_MIN; t += BAR_MIN, s++) {
        const iq = idxAt ? idxAt(t) : null, iqEnd = idxAt ? idxAt(t, true) : null;
        for (let k = 0; k < 4; k++) {
          curMinute = t + PT_MIN[k];
          if (pool) yield di * 10000 + curMinute;
          const nowIdx = k === 3 ? iqEnd : iq;
          for (const sym of Object.keys(positions)) {
            const day = dayOf(sym), bi = day ? day.slot[s] : -1;
            if (bi < 0) continue;
            const px = day.pts[bi * 4 + k];
            if (bi + k > 0 || lastPx[sym] !== px) walk(makeState(sym, positions[sym]), lastPx[sym] ?? px, px, false);
            lastPx[sym] = px;
            const pos = positions[sym];
            if (pos && prof.maxHold && !prof.noRiskCut && nowIdx && curMinute >= COMMON_RULES.riskCutFromMin && nowIdx.changePct <= COMMON_RULES.riskCutIndexPct && pos.cutDate !== date) {
              const rest = sellPos(sym, pos, 'RISK_CUT', px, 0.5);
              if (rest) rest.cutDate = date;
            }
          }
          if (buysS >= risk.maxTradesPerDay || realized <= -lossLimitS) continue;
          if (prof.maxPositions && Object.keys(positions).length >= prof.maxPositions) continue;
          // 장이 막 열린 순간엔 지수가 시가 그대로라 필터가 늘 통과해요. 실제 매매처럼 지수가 움직인 걸 본 뒤(첫 5분 끝)부터 사요.
          if (idxAt && prof.gate !== 'none' && t === DAY_START_MIN && k < 3) continue;
          if (gateFixed === null ? !marketGate(prof.gate, nowIdx, regimePrev).ok : !gateFixed) continue;
          if (restOf(id, restCfg, trendPrev, nowIdx ? nowIdx.changePct : idx ? idx.chg : null).rest) continue; // 과열기엔 쉬기(실제 매매와 같은 판단)
          for (const [sym, day] of days) {
            if (buysS >= risk.maxTradesPerDay || (prof.maxPositions && Object.keys(positions).length >= prof.maxPositions)) break;
            if (positions[sym]) continue;
            const bi = day.slot[s];
            if (bi < 0) continue;
            const i = bi * 4 + k, price = day.fill[i];
            if (!price) continue;
            const b = data.maps[sym].get(date);
            if (soldToday[sym]) {
              // 오늘 판 종목은 "다른 근거"가 있어야 다시 사요. 이때만 저가·평균 체결가가 필요해서 그때 계산해요.
              const qw = quoteWalker(sym, day.bars[0].o, b.prevClose);
              let q = null;
              for (let j = 0; j <= bi; j++) { for (let kk = 0; kk < (j === bi ? k + 1 : 4); kk++) q = qw.at(day.bars[j], kk, day.pts[j * 4 + kk]); if (j < bi) qw.endBar(day.bars[j]); }
              if (!reentryAllowed(soldToday[sym], q, curMinute * 60000, REENTRY.minGapMin).ok) continue;
            }
            if (!openPos(sym, price, swingBudget(), b, day.bars[bi].v)) continue;
            buysS++;
            if (day.between[i]) walk(makeState(sym, positions[sym]), price, day.pts[i], false);
            lastPx[sym] = day.pts[i];
          }
        }
      }
      curMinute = null;
      // 지수 분봉이 없는 날의 위험 줄이기는 하루 종가로 판단해요.
      if (!idxAt && prof.maxHold && !prof.noRiskCut && idx && idx.chg <= COMMON_RULES.riskCutIndexPct) {
        for (const sym of Object.keys(positions)) {
          const b = data.maps[sym] && data.maps[sym].get(date);
          if (!b || positions[sym].cutDate === date || positions[sym].entryDate === date) continue;
          const rest = sellPos(sym, positions[sym], 'RISK_CUT', b.close, 0.5);
          if (rest) rest.cutDate = date;
        }
      }
    }

    // A) 분봉이 없는 날: 어제부터 들고 있는 종목(스윙·기준선) — 분봉이 있으면 장중 흐름대로, 없으면 하루 가격 4개로
    if (!swingMinutes) for (const sym of Object.keys(positions)) {
      const pos = positions[sym];
      const b = data.maps[sym] && data.maps[sym].get(date);
      if (!b) continue;
      pos.heldDays = weekdaysBetween(isoOf(pos.entryDate), isoOf(date)); // 실제 매매와 같은 세는 법(평일 수)
      if (shouldSwing(pos, m, Infinity, pos.heldDays)) pos.swing = true; // 평단 낮추기: 다음 날까지 못 올랐으면 스윙
      curMinute = DAY_START_MIN;
      if (!rule && (id === 'inverse' ? inverseShouldExit(trendPrev) : newHigh && newHighShouldExit(newHigh, sym))) { sellPos(sym, pos, 'SIGNAL_EXIT', b.open, 1); continue; }
      if (prof.maxHold && pos.heldDays >= prof.maxHold) { sellPos(sym, pos, 'MAX_HOLD', b.open, 1); continue; }
      const st = makeState(sym, pos);
      const bars = minuteBarsOf(data, sym, date, b);
      if (bars) {
        const f = flatOf(bars, pathMode);
        walk(st, b.prevClose || f.pts[0], f.pts[0], true);
        if (positions[sym]) walkFlat(sym, f, 1, f.pts[0]);
      } else {
        curMinute = null;
        walk(st, b.prevClose || b.open, b.open, true);
        const { pts } = pathOf(b, pathMode);
        for (let i = 0; i < pts.length - 1 && st.pos; i++) walk(st, pts[i], pts[i + 1], false);
      }
      curMinute = null;
      if (positions[sym] && !prof.intraday && !prof.noRiskCut && prof.maxHold && idx && idx.chg <= COMMON_RULES.riskCutIndexPct && positions[sym].cutDate !== date) {
        const rest = sellPos(sym, positions[sym], 'RISK_CUT', b.close, 0.5);
        if (rest) rest.cutDate = date;
      }
    }

    // B') 단타 + 분봉이 있는 날: 5분마다 실제 매매와 같은 순서(보유 종목 점검 → 새로 사기)로 계산해요.
    const useMinutes = prof.intraday && minuteDayOk(data, date, candidates);
    if (prof.intraday && rule && !useMinutes) real.noMinuteDays++;
    if (useMinutes) {
      minuteDays++;
      const sig = daySignals(data, date, { key: sigKey, rules: dayRules, signal: daySignal, needState: !rule && (id === 'opening-breakout' || id === 'vwap-pullback'),
        pathMode, candidates, prevDate, regimePrev, idxDaily: idx, gateKind: prof.gate });
      const closeMin = hhmmToMin(dayRules.closeAt);
      const ownLimit = typeof dayRules.dailyLossLimitPct === 'number' ? dayRules.dailyLossLimitPct : COMMON_RULES.dailyLossLimitPct;
      const lossLimitM = startCash * (Math.min(ownLimit, COMMON_RULES.dailyLossLimitPct) / 100);
      const gapMin = dayRules.cooldownMin || REENTRY.minGapMin;
      const lastSell = {}, lastPx = {};
      let buysM = 0, ei = 0;
      const ev = sig.events;
      // 보유 종목을 5분 묶음의 가격 4개를 따라 움직여요. 청산 시각(15:10)이 되면 그 가격에 정리해요.
      const stepHeld = (sym, bar, fromK) => {
        const pts = barPts(bar, pathMode);
        for (let k = fromK; k < 4 && positions[sym]; k++) {
          const price = pts[k];
          curMinute = bar.t + PT_MIN[k];
          const before = trades.length;
          if (curMinute >= closeMin) sellPos(sym, positions[sym], 'DAY_CLOSE', price, 1);
          else walk(makeState(sym, positions[sym]), lastPx[sym], price, false);
          lastPx[sym] = price;
          if (!positions[sym] && trades.length > before) {
            const tr = trades[trades.length - 1];
            lastSell[sym] = { ts: curMinute * 60000, side: tr.side, price: tr.exitPrice, pnlPct: tr.pnlPct };
          }
        }
      };
      for (let t = DAY_START_MIN; t < DAY_END_MIN; t += BAR_MIN) {
        if (pool) yield di * 10000 + t;
        for (const sym of Object.keys(positions)) {
          const s = sig.syms[sym], bar = s && s.byT.get(t);
          if (bar) stepHeld(sym, bar, 0);
        }
        while (ei < ev.length && ev[ei].t === t) {
          const e = ev[ei++];
          if (positions[e.sym] || realized <= -lossLimitM || buysM >= risk.maxTradesPerDay) continue;
          if (prof.maxPositions && Object.keys(positions).length >= prof.maxPositions) continue;
          // 오늘 판 종목을 다시 살 때는 "다른 근거"가 있어야 해요(실제 매매와 같은 규칙).
          if (!reentryAllowed(lastSell[e.sym] || null, e.q, e.minute * 60000, gapMin).ok) continue;
          const exposure = Object.values(positions).reduce((s, p) => s + p.costBasis, 0);
          let budget, extra = null;
          if (prof.sizeVol) {
            const sz = sizeByVolatility(e.q, cash + exposure, cash);
            if (!sz) continue;
            budget = sz.budget; extra = { stopPct: sz.stopPct, takePct: sz.takePct };
          } else budget = cash * (risk.positionPct / 100);
          curMinute = e.minute;
          if (!openPos(e.sym, e.price, Math.min(budget, free()), data.maps[e.sym].get(date), e.vol, extra)) continue;
          buysM++;
          lastPx[e.sym] = e.price;
          stepHeld(e.sym, sig.syms[e.sym].byT.get(t), e.k + 1);
        }
      }
      // 분봉이 일찍 끝난 종목 등 남은 건 마지막 가격으로 정리해요.
      Object.keys(positions).forEach((sym) => {
        const px = lastPx[sym] || (sig.syms[sym] && sig.syms[sym].lastClose) || positions[sym].avgPrice;
        sellPos(sym, positions[sym], 'DAY_CLOSE', px, 1);
      });
      curMinute = null;
    }

    // B) 새로 사기(스윙·기준선, 그리고 분봉이 없는 날의 기본 단타) — 분봉이 있으면 장중 언제 조건에 닿았는지까지 봐요.
    const lossLimit = startCash * (COMMON_RULES.dailyLossLimitPct / 100);
    let buysToday = 0;
    if (pool && !useMinutes && !swingMinutes) yield di * 10000 + 1; // 분봉이 없는 날은 모두 팔 것부터 판 뒤에 사요
    const ruleIntradayNoMin = prof.intraday && rule;
    const idxAtDay = rule && !prof.intraday ? indexQuoteAt(data, date, prevDate) : null;
    const gateDaily = rule && idxAtDay ? true : gateOk(prof.gate, idx, regimePrev); // 조립한 스윙은 코스피 분봉이 있으면 순간마다 판단
    if (!useMinutes && !swingMinutes && !ruleIntradayNoMin && gateDaily && !restOf(id, restCfg, trendPrev, idx ? idx.chg : null).rest) {
      for (const sym of candidates) {
        if (realized <= -lossLimit) break;
        if (positions[sym]) continue;
        if (prof.maxPositions && Object.keys(positions).length >= prof.maxPositions) break;
        if (buysToday >= risk.maxTradesPerDay) break;
        const b = data.maps[sym] && data.maps[sym].get(date);
        if (!b || !b.prevClose) continue;
        const bars = prof.intraday ? null : minuteBarsOf(data, sym, date, b);
        let hit = null, f = null;
        if (rule) {
          if (!bars) continue; // 조립한 전략은 분봉이 있는 날만 계산해요(하루 가격 4개로는 조건을 판단할 수 없어서)
          f = flatOf(bars, pathMode);
          hit = ruleEntryFlat(rule, f, bars, b, idxAtDay, prof.gate, regimePrev);
        } else {
          const spec = entrySpec(id, b, ctx);
          if (!spec) continue;
          if (bars) { f = flatOf(bars, pathMode); hit = findEntryFlat(spec, f); }
          else hit = findEntry(spec, b, pathMode);
        }
        if (!hit) continue;
        const exposure = Object.values(positions).reduce((s, p) => s + p.costBasis, 0);
        const accountValue = cash + exposure;
        let budget, extra = null;
        if (prof.sizeVol) {
          const stopPct = Math.round(clamp((b.avgRange || 3) / 2, 1, 4) * 10) / 10;
          extra = { stopPct, takePct: Math.round(stopPct * 2 * 10) / 10 };
          budget = Math.min(cash, accountValue * (Math.min(25, (0.5 / stopPct) * 100) / 100));
        } else budget = cash * (risk.positionPct / 100);
        if (prof.maxHold || prof.noMaxHold) budget = Math.max(0, Math.min(budget, accountValue * ((prof.maxExposurePct || COMMON_RULES.swingMaxExposurePct) / 100) - exposure));
        if (pool && free() < budget) pool.short();
        budget = Math.min(budget, free());
        curMinute = f ? f.mins[hit.i] : null;
        if (!openPos(sym, hit.price, budget, b, f ? f.vols[hit.i] : undefined, extra)) { curMinute = null; continue; }
        buysToday++;
        if (f) walkFlat(sym, f, hit.between ? hit.i : hit.i + 1, hit.price);
        else {
          const st = makeState(sym, positions[sym]);
          let cur = hit.price;
          for (const p of hit.rest) { if (!st.pos) break; walk(st, cur, p, false); cur = p; }
        }
        curMinute = null;
        if (positions[sym] && prof.intraday) sellPos(sym, positions[sym], 'DAY_CLOSE', b.close, 1);
      }
    }
    // 단타가 혹시 남았으면(데이터 빠짐 등) 정리
    if (prof.intraday) Object.keys(positions).forEach((sym) => {
      const b = data.maps[sym] && data.maps[sym].get(date);
      if (b) sellPos(sym, positions[sym], 'DAY_CLOSE', b.close, 1);
    });

    // C) 자산 기록 — 들고 있는 종목은 "지금 팔면 손에 남는 금액"으로 평가
    let value = cash;
    Object.keys(positions).forEach((sym) => {
      const b = data.maps[sym] && data.maps[sym].get(date);
      const px = b ? b.close : positions[sym].avgPrice;
      value += planSell(costs, 'KR', positions[sym].qty, px, sellOpts).proceeds;
    });
    equity.push({ date, equity: Math.round(value) });
    if (pool) pool.mark(date, value - startCash, value - cash);
  }
  const out = summarizeRun(rule ? id : id, m, startCash, equity, trades, fees, buysCount, opts.keepTrades);
  if (rule) out.name = rule.name;
  out.breakdown = breakdownOf(trades);
  out.stats = tradeStats(trades);
  out.realism = { fill: tickMode ? 'tick' : 'pct', volCapped: real.volCapped, limitSkipped: real.limitSkipped };
  if (opts.recordBuys) out.buyLog = buyLog;
  // 신뢰도: 단타는 분봉으로 계산한 날의 비율로 정해요(80% 이상 'minute', 일부 'mixed', 없으면 'low').
  if (prof.intraday) {
    const share = dates.length ? minuteDays / dates.length : 0;
    out.minuteDays = minuteDays;
    out.minuteShare = r2(share * 100);
    out.reliability = share >= 0.8 ? 'minute' : share > 0 ? 'mixed' : 'low';
    if (rule && real.noMinuteDays) out.note = `분봉이 없는 ${real.noMinuteDays}일은 매매하지 않은 것으로 계산했어요.`;
  }
  return out;
}

// 상황별 성적: 시장 상황(산 날 기준), 달(판 날 기준), 요일·시간대(산 때 기준)
const WEEKDAY_KO = ['일', '월', '화', '수', '목', '금', '토'];
function breakdownOf(trades) {
  const group = (keyFn) => {
    const g = new Map();
    trades.forEach((t) => {
      const k = keyFn(t);
      if (k === null || k === undefined) return;
      const x = g.get(k) || { key: k, n: 0, pnl: 0, wins: 0 };
      x.n++; x.pnl += t.pnlAmount; if (t.pnlAmount > 0) x.wins++;
      g.set(k, x);
    });
    return Array.from(g.values()).map((x) => ({ key: x.key, n: x.n, pnl: Math.round(x.pnl), winRate: r2((x.wins / x.n) * 100) }));
  };
  const wd = (d) => WEEKDAY_KO[new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8))).getUTCDay()];
  const byMonth = group((t) => t.exitDate.slice(0, 4) + '-' + t.exitDate.slice(4, 6)).sort((a, b) => a.key.localeCompare(b.key));
  return {
    byRegime: group((t) => t.regime || null).sort((a, b) => b.n - a.n),
    byMonth,
    byWeekday: group((t) => wd(t.entryDate)).sort((a, b) => WEEKDAY_KO.indexOf(a.key) - WEEKDAY_KO.indexOf(b.key)),
    byHour: group((t) => (typeof t.entryT === 'number' ? String(Math.floor(t.entryT / 60)).padStart(2, '0') + '시' : null)).sort((a, b) => a.key.localeCompare(b.key)),
    // 꾸준함: 손익이 난 달 중 이익인 달의 비율
    monthsPositive: byMonth.length ? r2((byMonth.filter((x) => x.pnl > 0).length / byMonth.length) * 100) : null
  };
}

// 우연일 가능성 판단: 거래별 수익률의 평균이 흔들림에 비해 충분히 큰지(t값), 거래 수가 충분한지
function tradeStats(trades) {
  const xs = trades.map((t) => t.pnlPct).filter((v) => Number.isFinite(v));
  const n = xs.length;
  if (n < 2) return { n, meanPct: n ? r2(xs[0]) : null, tStat: null, verdict: 'few' };
  const mean = xs.reduce((s, v) => s + v, 0) / n;
  const sd = Math.sqrt(xs.reduce((s, v) => s + (v - mean) * (v - mean), 0) / (n - 1));
  const t = sd > 0 ? mean / (sd / Math.sqrt(n)) : 0;
  // few: 거래 30건 미만이라 판단하기 일러요 / solid: 평균이 흔들림보다 확실히 큼(|t|≥2) / chance: 우연일 수 있음
  const verdict = n < 30 ? 'few' : Math.abs(t) >= 2 ? 'solid' : 'chance';
  return { n, meanPct: r2(mean), tStat: r2(t), verdict };
}

function summarizeRun(id, m, startCash, equity, trades, fees, buys, keepTrades) {
  const final = equity.length ? equity[equity.length - 1].equity : startCash;
  let peak = startCash, mdd = 0; // 첫날 손실도 낙폭에 들어가게 시작 금액부터 재요
  equity.forEach((e) => { peak = Math.max(peak, e.equity); mdd = Math.min(mdd, (e.equity - peak) / peak * 100); });
  const wins = trades.filter((t) => t.pnlAmount > 0), losses = trades.filter((t) => t.pnlAmount <= 0);
  const avg = (arr) => (arr.length ? r2(arr.reduce((s, t) => s + t.pnlPct, 0) / arr.length) : null);
  const step = Math.max(1, Math.ceil(equity.length / 120));
  const bySide = {};
  trades.forEach((t) => { bySide[t.side] = (bySide[t.side] || 0) + 1; });
  return {
    id, name: STRATEGY_NAMES[id] || id, method: m, methodText: describeMethod(m),
    totalReturnPct: r2((final / startCash - 1) * 100), profit: Math.round(final - startCash), finalEquity: final,
    maxDrawdownPct: r2(mdd), sells: trades.length, buys, winRate: trades.length ? r2((wins.length / trades.length) * 100) : null,
    avgWinPct: avg(wins), avgLossPct: avg(losses), fees: Math.round(fees), bySide,
    equity: equity.filter((_, i) => i % step === 0 || i === equity.length - 1),
    reliability: INTRADAY_IDS.includes(id) ? 'low' : 'mid',
    realizedPnl: trades.reduce((s, t) => s + t.pnlAmount, 0), // 확정 손익 전체(아래 trades는 최근 300건만 담겨요)
    ...(keepTrades ? { trades: (keepTrades === 'all' ? trades.slice() : trades.slice(-300)).reverse() } : {}) // 'all'은 시험대의 무작위 비교용
  };
}

// 같은 기간의 비교 기준: 코스피200(또는 50종목 평균)과 50종목을 똑같이 나눠 사서 들고 있었을 때
export function benchmarks(data, dates) {
  if (!dates.length) return null;
  const first = dates[0], last = dates[dates.length - 1];
  let idxPct = null;
  if (!data.indexIsProxy) {
    const a = data.index.get(first), b = data.index.get(last);
    if (a && b) idxPct = r2((b.close / a.prevClose - 1) * 100);
  } else {
    let v = 1;
    dates.forEach((d) => { const x = data.index.get(d); if (x) v *= 1 + x.chg / 100; });
    idxPct = r2((v - 1) * 100);
  }
  const rets = [];
  FIXED_UNIVERSE.forEach((u) => {
    const mp = data.maps[u.symbol];
    if (!mp) return;
    const a = mp.get(first), b = mp.get(last);
    if (a && b && a.open) rets.push(b.close / a.open - 1);
  });
  return { kospi200Pct: idxPct, kospiIsProxy: data.indexIsProxy, equalWeightPct: rets.length ? r2((rets.reduce((s, x) => s + x, 0) / rets.length) * 100) : null };
}

// ---- 방법 찾기: 한 전략에 여러 사는/파는 방법을 붙여 보고, 앞 기간(2/3)에서 고른 방법이 뒤 기간(1/3)에서도 버는지 확인해요 ----
// 과거에 우연히 딱 맞은 조합을 고르는 실수(과최적화)를 막으려고 기간을 나눠요.
export function searchMethods(id, data, dates, opts) {
  const cut = Math.floor(dates.length * 2 / 3);
  const train = dates.slice(0, cut), test = dates.slice(cut);
  if (train.length < 20 || test.length < 10) return { error: '기간이 너무 짧아요. 최소 3개월 이상 골라 주세요.' };
  const current = opts.rule ? opts.rule.method : methodOf(id, opts.methods);
  const grid = methodGrid();
  const key = (mm) => JSON.stringify(mm);
  if (!grid.some((g) => key(g) === key(current))) grid.unshift(current);
  // 두 가지 순서로 계산해서 나쁜 쪽을 써요.
  const worst = (period, mm) => {
    const x = simulateStrategy(id, data, period, Object.assign({}, opts, { method: mm, keepTrades: false }));
    if (x.skipped) return x;
    const y = simulateStrategy(id, data, period, Object.assign({}, opts, { method: mm, keepTrades: false, pathMode: 'optimistic' }));
    return y.totalReturnPct < x.totalReturnPct ? y : x;
  };
  const rows = grid.map((mm) => {
    const a = worst(train, mm);
    const b = worst(test, mm);
    if (a.skipped) return { skipped: a.skipped };
    return {
      method: mm, methodText: describeMethod(mm), isCurrent: key(mm) === key(current),
      train: { returnPct: a.totalReturnPct, mdd: a.maxDrawdownPct, sells: a.sells, winRate: a.winRate },
      test: { returnPct: b.totalReturnPct, mdd: b.maxDrawdownPct, sells: b.sells, winRate: b.winRate }
    };
  });
  if (rows[0] && rows[0].skipped) return { error: rows[0].skipped };
  rows.sort((x, y) => y.train.returnPct - x.train.returnPct);
  // 추천: 앞 기간 순위가 높은 것부터, 뒤 기간에서도 이익이고 거래가 5건 이상인 첫 조합
  const pick = rows.find((r) => r.train.returnPct > 0 && r.test.returnPct > 0 && r.train.sells >= 5) || null;
  const cur = rows.find((r) => r.isCurrent) || null;
  return {
    id, name: STRATEGY_NAMES[id] || id,
    trainPeriod: [train[0], train[train.length - 1]], testPeriod: [test[0], test[test.length - 1]],
    rows, recommended: pick ? pick.method : null, recommendedText: pick ? pick.methodText : null,
    beatsCurrent: !!(pick && cur && !pick.isCurrent && pick.test.returnPct > cur.test.returnPct)
  };
}

// ---- 여러 구간 검증(워크포워드): 기간을 여러 조각으로 나눠, 매번 "그때까지의 과거"로 고른 방법이 "바로 다음 조각"에서도 벌었는지 봐요 ----
// 한 번만 나누면(앞 2/3·뒤 1/3) 우연히 맞을 수 있어서, 여러 번 반복해 꾸준한지 확인해요. 순위는 두 계산 중 나쁜 쪽으로 매겨요.
export function walkForward(id, data, dates, opts, foldsIn) {
  const folds = Math.max(2, Math.min(6, Math.round(foldsIn || 4)));
  const seg = Math.floor(dates.length / (folds + 1));
  if (seg < 15) return { error: '기간이 너무 짧아요. 여러 구간으로 나누려면 6개월 이상 골라 주세요.' };
  const current = opts.rule ? opts.rule.method : methodOf(id, opts.methods);
  const key = (mm) => JSON.stringify(mm);
  const grid = methodGrid();
  if (!grid.some((g) => key(g) === key(current))) grid.unshift(current);
  const worst = (period, mm) => {
    const x = simulateStrategy(id, data, period, Object.assign({}, opts, { method: mm, keepTrades: false }));
    if (x.skipped || x.reliability === 'minute') return x; // 분봉으로 계산하면 두 순서의 차이가 거의 없어서 한 번만 계산해요
    const y = simulateStrategy(id, data, period, Object.assign({}, opts, { method: mm, keepTrades: false, pathMode: 'optimistic' }));
    return y.totalReturnPct < x.totalReturnPct ? y : x;
  };
  const rows = [];
  for (let f = 1; f <= folds; f++) {
    const train = dates.slice(0, seg * f);
    const test = dates.slice(seg * f, f === folds ? dates.length : seg * (f + 1));
    let best = null, bestRet = -Infinity, bestTrain = null;
    for (const mm of grid) {
      const r = worst(train, mm);
      if (r.skipped) return { error: r.skipped };
      if (r.sells >= 5 && r.totalReturnPct > bestRet) { bestRet = r.totalReturnPct; best = mm; bestTrain = r; }
    }
    if (!best) { best = current; bestTrain = worst(train, current); }
    const t = worst(test, best), c = key(best) === key(current) ? t : worst(test, current);
    rows.push({
      fold: f, trainPeriod: [train[0], train[train.length - 1]], testPeriod: [test[0], test[test.length - 1]],
      chosen: best, chosenText: describeMethod(best), isCurrent: key(best) === key(current),
      trainReturnPct: bestTrain.totalReturnPct, testReturnPct: t.totalReturnPct, testSells: t.sells, currentTestReturnPct: c.totalReturnPct
    });
  }
  const avg = (k) => r2(rows.reduce((s, r) => s + r[k], 0) / rows.length);
  return {
    id, name: opts.rule ? opts.rule.name : (STRATEGY_NAMES[id] || id), folds, rows,
    avgTestReturnPct: avg('testReturnPct'), avgCurrentTestReturnPct: avg('currentTestReturnPct'),
    positiveFolds: rows.filter((r) => r.testReturnPct > 0).length,
    sameChoice: rows.every((r) => key(r.chosen) === key(rows[0].chosen)),
    currentText: describeMethod(current)
  };
}

export const SIM_NOTES = [
  '단타는 토스증권에서 받아 둔 분봉(5분 묶음)이 있는 날엔 실제 장중 흐름대로, 실제 매매와 같은 판단 규칙으로 계산해요(신뢰도 "분봉").',
  '분봉이 없는 날은 하루 가격 4개(시가·고가·저가·종가)로 장중 흐름을 흉내 낸 추정치예요.',
  '하루 안에서 무엇이 먼저였는지 알 수 없어서 두 가지 순서로 계산해요. 큰 숫자는 둘 중 나쁜 쪽이고, 옆에 범위를 함께 보여줘요. 실제는 대개 그 범위 안이에요.',
  '단타는 하루 가격만으로 흉내 내기 어려워 범위가 아주 넓을 수 있어요(신뢰도 낮음). 스윙은 비교적 믿을 만해요.',
  '보수적 계산에서 반등을 확인하고 사는 전략은 그날 바닥을 미리 알 수 없어서, 바닥 전 내려오는 길에 산 것으로 계산해요.',
  '다음 날 시가가 손절선 아래에서 시작하면 시가에 판 것으로 계산해요(밤사이 급락 반영).',
  '비용(수수료·세금·체결 오차)은 자동매매와 같은 설정으로 빼요. "호가 1칸" 모드는 비율 대신 살 땐 1칸 비싸게, 손절·장마감 등으로 팔 땐 1칸 싸게 체결된 것으로 계산해요(목표가 익절은 그 가격).',
  '분봉이 있으면 한 번에 그 5분 동안 거래된 양의 10%까지만 살 수 있고, 상한가(+29%) 근처에선 사지 못한 것으로 계산해요.',
  '조립한 전략은 분봉이 있는 날만 계산해요(하루 가격 4개로는 조건을 판단할 수 없어서).'
];
