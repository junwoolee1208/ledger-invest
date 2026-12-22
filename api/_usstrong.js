// /api/_usstrong.js
// "미국 강한 종목 따라가기" 전략의 규칙이에요(2026-12-23 사용자 요청).
// 거래대금 상위 80개(_usstrong-pool.js) 중 최근 1년 동안 가장 많이 오른 10개를 사고, 한 달에 한 번 바꿔요. 많이 출렁이는 종목은 조금만 사요.
// 3,000달러 가상계좌만 써요(_strategies.js US_CASH). 국내 지갑·미국 지수 전략의 돈과 섞지 않아요.
//
// 왜 이 방식인지(node tools/us-strong-test.mjs로 다시 볼 수 있어요):
//   급락 매수·실적 발표 전 매수·신고가·덜 출렁이는 종목 등 70가지쯤을 미국 큰 종목에 써 봤는데, 나스닥100을 넘은 건 "강한 종목 따라가기"뿐이었어요.
//   후보를 80개로 넓히고 출렁임에 맞춰 나눠 담으면 수익은 비슷한데 가장 크게 빠지는 폭이 줄었어요. 대신 하락장에선 지수만큼 빠져요.
// 엔진(auto-trade-check.js)과 시험 프로그램이 같은 함수를 써요. 숫자는 여기에만 적어요. _로 시작해서 Vercel 함수 개수에 안 잡혀요.

import { buyCostPct, positionCostBasis, planSell, sellCostPct } from './_costs.js';
import { usHoliday, volOf } from './_usindex.js';
import { US_STRONG_POOL } from './_usstrong-pool.js';

export const US_STRONG_ID = 'us-strong';
export const US_STRONG_STATE_KEY = 'autotrade:usstrong:state';
// { date(마지막으로 점검한 미국 날짜), rebalanced(마지막으로 종목을 바꾼 날), lastTryAt, held, picks, startDate, startValue, startPrice, value, hold, closes, dividend, holdDiv, unsure }
export const US_STRONG_PLAN_KEY = 'autotrade:usstrong:plan'; // 오늘 살 종목 { date, asOf, checked, picks }
export const US_STRONG_SINCE = '2026-12-23';
export const US_STRONG_BENCH = { symbol: 'QQQM', excd: 'NAS' }; // "그냥 보유" 비교 대상(나스닥100)

// band: 목표 금액에서 20% 넘게 벗어난 종목만 맞춰요. minGapDays: 처음 산 뒤 며칠 만에 달이 바뀌어도 바로 다시 바꾸지 않게 해요.
export const US_STRONG_RULE = { lookDays: 252, picks: 10, pool: 80, band: 0.2, use: 0.99, minGapDays: 14 };
const r2 = (v) => Math.round(v * 100) / 100;
const DAY = 86400000;

// ---- 무엇을 살지 ----
// 그해의 후보. 새해 목록을 아직 안 만들었으면 가장 최근 목록을 써요.
export function strongPool(ymd) {
  const y = Object.keys(US_STRONG_POOL).filter((k) => k <= ymd.slice(0, 4)).sort().pop();
  return (US_STRONG_POOL[y] || []).map(([symbol, excd, name]) => ({ symbol, excd, name }));
}
export const strongPoolYears = () => Object.keys(US_STRONG_POOL).sort();

// list: [{ symbol, ret(1년 수익률), vol(20일 출렁임) }] → 많이 오른 10개와 비중(출렁임에 반비례, 합 1)
export function strongPicks(list) {
  const top = list.filter((x) => Number.isFinite(x.ret) && x.vol > 0).sort((a, b) => b.ret - a.ret).slice(0, US_STRONG_RULE.picks);
  const sum = top.reduce((s, x) => s + 1 / x.vol, 0);
  return top.map((x) => Object.assign({}, x, { weight: 1 / x.vol / sum }));
}

// ymd보다 n거래일 앞의 날짜
export function usTradingDaysBefore(ymd, n) {
  let t = Date.parse(ymd);
  while (n > 0) { t -= DAY; const d = new Date(t), w = d.getUTCDay(); if (w && w < 6 && !usHoliday(d.toISOString().slice(0, 10))) n--; }
  return new Date(t).toISOString().slice(0, 10);
}

// 오늘 살 종목 정하기: 후보마다 일봉을 두 번(최근·1년 전) 받아요. 어제 종가까지만 봐요.
// getRows(excd, symbol, 시작, 끝) → [{ date:'YYYYMMDD', close }]. 많이 못 받으면 null(엉뚱한 종목을 사느니 미뤄요).
export async function buildStrongPlan(getRows, nyDate) {
  const c = (d) => d.replace(/-/g, ''), last = usTradingDaysBefore(nyDate, 1), old = usTradingDaysBefore(last, US_STRONG_RULE.lookDays);
  const back = (d, n) => c(new Date(Date.parse(d) - n * DAY).toISOString().slice(0, 10));
  const pool = strongPool(nyDate), got = {};
  const one = async (a) => {
    const g = got[a.symbol] || (got[a.symbol] = {});
    if (!g.now || !g.now.length) g.now = await getRows(a.excd, a.symbol, back(last, 50), c(last)).catch(() => []);
    if (!g.old || !g.old.length) g.old = await getRows(a.excd, a.symbol, back(old, 10), c(old)).catch(() => []);
  };
  // 한투는 1초에 부를 수 있는 횟수가 정해져 있어서 3개씩만 같이 받고, 못 받은 종목은 한 번 더 해요
  for (let round = 0; round < 2; round++) {
    const todo = pool.filter((a) => !got[a.symbol] || !got[a.symbol].now.length || !got[a.symbol].old.length);
    await Promise.all([0, 1, 2].map(async (k) => { for (let i = k; i < todo.length; i += 3) await one(todo[i]); }));
  }
  const list = pool.map((a) => {
    const { now, old: was } = got[a.symbol];
    if (!now.length || now[now.length - 1].date < back(last, 5) || !was.length) return null; // 상장한 지 1년이 안 됐거나 거래가 끝난 종목
    return Object.assign({}, a, { ret: now[now.length - 1].close / was[was.length - 1].close - 1, vol: volOf(now.map((r) => r.close)) });
  }).filter((x) => x && x.vol > 0 && Number.isFinite(x.ret));
  if (list.length < pool.length * 0.85) return null;
  return { date: nyDate, asOf: last, checked: list.length, picks: strongPicks(list) };
}

// ---- 언제 바꿀지 ----
// 처음이거나, 달이 바뀐 뒤 첫 거래일(마지막으로 바꾼 지 14일이 지났을 때)
export function strongRebalanceDue(state, nyDate) {
  const last = state && state.rebalanced;
  return !last || (nyDate.slice(0, 7) !== last.slice(0, 7) && Date.parse(nyDate) - Date.parse(last) >= US_STRONG_RULE.minGapDays * DAY);
}

// ---- 몇 주 사고팔지 ----
// 한 종목에 300달러쯤이라 비싼 주식은 1주가 안 돼요. 토스증권의 소수점 매수처럼 소수 넷째 자리까지 사요.
const floor4 = (q) => Math.floor(q * 1e4 + 1e-6) / 1e4;
export function planUsStrong(positions, cash, picks, prices) {
  const held = Object.keys(positions), names = held.concat(picks.map((p) => p.symbol));
  if (names.some((s) => !(prices[s] > 0))) return null;
  const value = cash + held.reduce((s, k) => s + positions[k].qty * prices[k], 0), R = US_STRONG_RULE;
  const want = Object.fromEntries(picks.map((p) => [p.symbol, p.weight * value * R.use])), sells = [], buys = [];
  held.forEach((s) => {
    const have = positions[s].qty * prices[s];
    if (!want[s]) sells.push({ symbol: s, qty: positions[s].qty });
    else if (have > want[s] * (1 + R.band)) sells.push({ symbol: s, qty: floor4((have - want[s]) / prices[s]) });
  });
  picks.forEach((p) => {
    const miss = want[p.symbol] - (positions[p.symbol] ? positions[p.symbol].qty * prices[p.symbol] : 0);
    if (miss > want[p.symbol] * R.band) buys.push({ symbol: p.symbol, amount: miss });
  });
  return { sells, buys, value };
}
// 전략을 껐을 때: 다음 미국 장에서 모두 팔아요.
export function planStrongExit(positions, prices) {
  const held = Object.keys(positions);
  return held.some((s) => !(prices[s] > 0)) ? null : { sells: held.map((symbol) => ({ symbol, qty: positions[symbol].qty })), buys: [], exit: true };
}

// 계획대로 가상으로 사고팔아요(파는 것 먼저). 원래 계좌는 건드리지 않아요.
export function applyUsStrong(positionsIn, cashIn, plan, picks, prices, costs, base) {
  const positions = Object.assign({}, positionsIn), actions = [], infoOf = Object.fromEntries(picks.map((p) => [p.symbol, p]));
  let cash = cashIn;
  for (const o of plan.sells) {
    const pos = positions[o.symbol], price = prices[o.symbol], sell = planSell(costs, 'US', o.qty, price), all = o.qty >= pos.qty;
    const cost = positionCostBasis(costs, 'US', pos), basis = cost * (o.qty / pos.qty);
    cash += sell.proceeds;
    actions.push(Object.assign({}, base, {
      symbol: o.symbol, name: pos.name, side: 'REBALANCE', qty: o.qty, price,
      pnlPct: r2(((sell.proceeds - basis) / basis) * 100), grossPnlPct: r2(((price - pos.avgPrice) / pos.avgPrice) * 100),
      amount: r2(sell.proceeds), pnlAmount: r2(sell.proceeds - basis), fee: r2(sell.fee), entryDate: pos.entryDate || null,
      reason: plan.exit ? '전략을 꺼서 정리' : all ? `1년 상승률 ${US_STRONG_RULE.picks}위 밖으로 나감` : '많이 오르거나 출렁임이 커져 비중 줄이기'
    }));
    if (all) delete positions[o.symbol];
    else positions[o.symbol] = Object.assign({}, pos, { qty: floor4(pos.qty - o.qty), costBasis: r2(cost - basis) });
  }
  const unit = 1 + buyCostPct(costs, 'US') / 100;
  for (const o of plan.buys) {
    const p = infoOf[o.symbol], price = prices[o.symbol], held = positions[o.symbol];
    const qty = floor4(Math.min(o.amount, cash / unit) / price), gross = qty * price, total = gross * unit;
    if (gross < 5) continue; // 남은 돈이 거의 없어요
    cash -= total;
    positions[o.symbol] = held
      ? Object.assign({}, held, { qty: floor4(held.qty + qty), avgPrice: r2((held.qty * held.avgPrice + gross) / (held.qty + qty)), costBasis: r2(positionCostBasis(costs, 'US', held) + total) })
      : { qty, avgPrice: price, costBasis: r2(total), entryDate: base.date, name: p.name, excd: p.excd, reason: '1년 동안 강한 종목' };
    actions.push(Object.assign({}, base, {
      symbol: o.symbol, name: p.name, side: 'BUY', qty, price, amount: r2(total), fee: r2(total - gross), entryChangePct: null,
      reason: `1년 ${p.ret >= 0 ? '+' : ''}${Math.round(p.ret * 100)}% · 20일 출렁임 ${Math.round(p.vol)}% → 비중 ${Math.round(p.weight * 100)}%`
    }));
  }
  return { positions, cash: r2(cash), actions };
}

// ---- 주식 쪼개기(액면분할) ----
// 한투 일봉은 주식을 쪼개면 그 전 값도 같은 비율로 고쳐 줘요. 전에 본 같은 날 종가와 비교해 딱 떨어지는 배수면 주식 수도 그만큼 늘려요(합치기면 줄여요).
const SPLITS = [1.5, 2, 3, 4, 5, 6, 7, 8, 10, 12, 15, 20, 25, 30, 40, 50];
export function splitOf(saved, rows) {
  const row = (rows || []).find((r) => saved && saved[r.date] > 0 && r.close > 0);
  if (!row) return 1;
  const k = saved[row.date] / row.close;
  return SPLITS.concat(SPLITS.map((x) => 1 / x)).find((x) => Math.abs(k / x - 1) < 0.03) || 1;
}
export function applySplit(pos, k) {
  return Object.assign({}, pos, { qty: floor4(pos.qty * k), avgPrice: r2(pos.avgPrice / k) });
}

// 같은 날 같은 돈으로 나스닥100을 사서 그냥 들고 있었다면(비용은 똑같이 뺌)
export const benchUnits = (startValue, startPrice, costs) => startValue / (startPrice * (1 + buyCostPct(costs, 'US') / 100));
export const benchValue = (startValue, startPrice, price, costs) => (startPrice > 0 && price > 0 ? r2(benchUnits(startValue, startPrice, costs) * price * (1 - sellCostPct(costs, 'US') / 100)) : null);
