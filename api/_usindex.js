// /api/_usindex.js
// "미국 지수(출렁임 맞춤)" 전략의 규칙이에요(2026-12-22 사용자 요청).
// S&P500(SPYM)과 나스닥100(QQQM)을 30:70으로 담고, 시장이 심하게 출렁이면 비중을 줄였다가 잔잔해지면 다시 늘려요.
// 국내 지갑(_wallet.js)과 섞지 않고 달러 가상계좌(STARTING_CASH_US)만 써요. 미국 지수가 돈을 오래 묶으면 국내 급락 매수에 쓸 돈이 모자라서예요.
//
// 왜 이 방식인지(tools/us-index-test.mjs로 다시 볼 수 있어요):
//   우리 국내 전략을 미국 78종목에 써 보니 지수를 그냥 들고 있는 것보다 못했고, 200일 평균·떨어질 때 더 사기 같은 매매도 그냥 보유를 못 이겼어요.
//   출렁임 맞춤만 숫자를 바꿔도(기준 12~22%, 10~60일) 낙폭이 꾸준히 줄었어요. 대신 계속 오르는 장에선 그냥 보유보다 덜 벌어요.
//   나스닥 70%: 100%가 시험 성적은 더 좋았지만, 이미 많이 오른 걸 알고 고르는 것이라 한쪽에 다 걸지 않았어요. 2배 상품은 이자·비용 때문에 이득이 없었어요.
// 엔진(auto-trade-check.js)과 시험 프로그램이 같은 함수를 써요. 숫자는 여기에만 적어요. _로 시작해서 Vercel 함수 개수에 안 잡혀요.

import { buyCostPct, positionCostBasis, planBuy, planSell, sellCostPct } from './_costs.js';

export const US_INDEX_ID = 'us-index';
export const US_INDEX_STATE_KEY = 'autotrade:usindex:state';
// { date(마지막으로 판단한 미국 날짜), lastTryAt, held(주식을 들고 있는지), startDate, startValue, startPrices, value, hold, vols, weights, closes, dividend, holdDiv }
export const US_INDEX_SINCE = '2026-12-23'; // 처음 매매하는 미국 날짜(점검표가 이날부터 봐요)

// targetVol: 이만큼(연 %) 출렁일 때까지는 자기 몫을 다 채우고, 더 출렁이면 그만큼 줄여요. 나스닥이 원래 더 출렁여서 기준이 높아요.
export const US_INDEX_ASSETS = [
  { symbol: 'SPYM', name: 'S&P500 ETF(SPYM)', excd: 'AMS', share: 0.3, targetVol: 15 },
  { symbol: 'QQQM', name: '나스닥100 ETF(QQQM)', excd: 'NAS', share: 0.7, targetVol: 20 }
];
// band: 목표와 실제 비중이 자기 몫의 10%p 넘게 벌어졌을 때만 매매(작은 차이로 사고팔면 비용만 나가요)
// 매매 시각: 뉴욕 10:00~12:55. 장 시작 직후는 가격이 흔들리고, 일찍 닫는 날은 13:00에 끝나요.
export const US_INDEX_RULE = { volDays: 20, band: 0.1, startMin: 10 * 60, endMin: 12 * 60 + 55 };
const RETRY_MS = 10 * 60 * 1000;
const r2 = (v) => Math.round(v * 100) / 100;

// 최근 20거래일 출렁임(연 %). closes: 오래된 날 → 최근 날, 어제 종가까지. 모자라면 null.
export function volOf(closes) {
  const c = (closes || []).filter((v) => typeof v === 'number' && v > 0), n = US_INDEX_RULE.volDays;
  if (c.length < n + 1) return null;
  let sum = 0;
  for (let i = c.length - n; i < c.length; i++) sum += Math.log(c[i] / c[i - 1]) ** 2;
  return Math.sqrt((sum / n) * 252) * 100;
}

// 자기 몫을 얼마나 채울지(0~1)
export function fillOf(vol, targetVol) {
  return vol > 0 ? Math.min(1, targetVol / vol) : 1;
}

// 무엇을 몇 주 사고팔지 계산만 해요. 가격이나 출렁임을 하나라도 모르면 null(잘못 계산하느니 미뤄요).
// data: { [종목]: { price, vol } }
export function planUsIndex(positions, cash, data) {
  if (US_INDEX_ASSETS.some((a) => !(data[a.symbol] && data[a.symbol].price > 0 && data[a.symbol].vol > 0))) return null;
  const qtyOf = (s) => (positions[s] ? positions[s].qty : 0);
  const value = cash + US_INDEX_ASSETS.reduce((s, a) => s + qtyOf(a.symbol) * data[a.symbol].price, 0);
  const sells = [], buys = [], weights = {};
  for (const a of US_INDEX_ASSETS) {
    const { price, vol } = data[a.symbol];
    const fill = fillOf(vol, a.targetVol), sleeve = value * a.share;
    weights[a.symbol] = Math.round(fill * 100);
    if (Math.abs(fill - (qtyOf(a.symbol) * price) / sleeve) <= US_INDEX_RULE.band) continue;
    const diff = Math.round((sleeve * fill) / price) - qtyOf(a.symbol);
    if (diff < 0) sells.push({ symbol: a.symbol, qty: -diff });
    else if (diff > 0) buys.push({ symbol: a.symbol, qty: diff });
  }
  return { sells, buys, value, weights };
}

// 계획대로 가상으로 사고팔아요. 원래 계좌는 건드리지 않고 새 계좌와 매매 기록을 돌려줘요.
export function applyUsIndex(positionsIn, cashIn, plan, data, costs, base) {
  const positions = Object.assign({}, positionsIn), actions = [];
  let cash = cashIn;
  const assetOf = (s) => US_INDEX_ASSETS.find((a) => a.symbol === s);
  const why = (s) => `${US_INDEX_RULE.volDays}일 출렁임 ${Math.round(data[s].vol)}% → 자기 몫의 ${plan.weights[s]}%`;
  for (const o of plan.sells) {
    const pos = positions[o.symbol], price = data[o.symbol].price;
    const sell = planSell(costs, 'US', o.qty, price);
    const cost = positionCostBasis(costs, 'US', pos), basis = cost * (o.qty / pos.qty); // 일부만 팔면 원가도 그 비율만큼만 빼요
    cash += sell.proceeds;
    actions.push(Object.assign({}, base, {
      symbol: o.symbol, name: assetOf(o.symbol).name, side: 'REBALANCE', qty: o.qty, price,
      pnlPct: r2(((sell.proceeds - basis) / basis) * 100), grossPnlPct: r2(((price - pos.avgPrice) / pos.avgPrice) * 100),
      amount: r2(sell.proceeds), pnlAmount: r2(sell.proceeds - basis), fee: r2(sell.fee), reason: why(o.symbol), entryDate: pos.entryDate || null
    }));
    if (o.qty >= pos.qty) delete positions[o.symbol];
    else positions[o.symbol] = Object.assign({}, pos, { qty: pos.qty - o.qty, costBasis: r2(cost - basis) });
  }
  for (const o of plan.buys) {
    const price = data[o.symbol].price;
    // 비용까지 내고 살 수 있는 만큼만(현금이 모자라면 덜 사요)
    const max = planBuy(costs, 'US', cash, price);
    if (max.qty < 1) continue;
    let buy = max;
    if (max.qty > o.qty) { const unit = max.total / max.qty; buy = { qty: o.qty, total: unit * o.qty, fee: (max.fee / max.qty) * o.qty }; }
    cash -= buy.total;
    const held = positions[o.symbol];
    positions[o.symbol] = held
      ? Object.assign({}, held, { qty: held.qty + buy.qty, avgPrice: r2((held.qty * held.avgPrice + buy.qty * price) / (held.qty + buy.qty)), costBasis: r2(positionCostBasis(costs, 'US', held) + buy.total) })
      : { qty: buy.qty, avgPrice: price, costBasis: r2(buy.total), entryDate: base.date, name: assetOf(o.symbol).name, excd: assetOf(o.symbol).excd, reason: '미국 지수' };
    actions.push(Object.assign({}, base, {
      symbol: o.symbol, name: assetOf(o.symbol).name, side: 'BUY', qty: buy.qty, price, amount: r2(buy.total), fee: r2(buy.fee), reason: why(o.symbol), entryChangePct: null
    }));
  }
  return { positions, cash: r2(cash), actions };
}

// 전략을 껐을 때: 다음 미국 장에서 모두 팔아요.
export function planUsExit(positions) {
  return { sells: Object.keys(positions).map((symbol) => ({ symbol, qty: positions[symbol].qty })), buys: [], weights: {}, exit: true };
}

// ---- 언제 할지 ----
// 지금 뉴욕 날짜·시각(서머타임은 Intl이 알아서 반영)
export function nyNow(ms) {
  const p = {};
  new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(ms)).forEach((x) => { p[x.type] = x.value; });
  const date = `${p.year}-${p.month}-${p.day}`;
  return { date, minutes: Number(p.hour) * 60 + Number(p.minute), weekday: isWeekday(date) };
}
const isWeekday = (ymd) => { const w = new Date(ymd + 'T00:00:00Z').getUTCDay(); return w >= 1 && w <= 5; };

// 뉴욕 증권거래소 휴장일(규칙이 정해져 있어서 해마다 고칠 필요가 없어요). 토요일이면 금요일, 일요일이면 월요일에 쉬어요(새해 첫날이 토요일이면 안 쉼).
export function usHoliday(ymd) {
  const y = Number(ymd.slice(0, 4)), iso = (d) => d.toISOString().slice(0, 10), D = (m, d) => new Date(Date.UTC(y, m - 1, d));
  const nth = (m, wd, n) => D(m, 1 + ((wd - D(m, 1).getUTCDay() + 7) % 7) + (n - 1) * 7);
  const seen = (d) => { const w = d.getUTCDay(); return new Date(d.getTime() + (w === 6 ? -1 : w === 0 ? 1 : 0) * 86400000); };
  const lastMay = D(5, 31); lastMay.setUTCDate(31 - ((lastMay.getUTCDay() + 6) % 7));
  // 부활절(그레고리력 계산) 이틀 전 금요일
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, h = (19 * a + b - Math.floor(b / 4) - Math.floor((b - Math.floor((b + 8) / 25) + 1) / 3) + 15) % 30;
  const l = (32 + 2 * (b % 4) + 2 * Math.floor(c / 4) - h - (c % 4)) % 7, k = h + l - 7 * Math.floor((a + 11 * h + 22 * l) / 451) + 114;
  const goodFriday = new Date(Date.UTC(y, Math.floor(k / 31) - 1, (k % 31) + 1) - 2 * 86400000);
  return [seen(D(1, 1)), nth(1, 1, 3), nth(2, 1, 3), goodFriday, lastMay, seen(D(6, 19)), seen(D(7, 4)), nth(9, 1, 1), nth(11, 4, 4), seen(D(12, 25))].some((d) => iso(d) === ymd);
}

// 지금 미국 정규장이 열려 있는지(화면의 장 상태 표시용)
export function usMarketOpen(ms) {
  const ny = nyNow(ms);
  return ny.weekday && !usHoliday(ny.date) && ny.minutes >= 570 && ny.minutes < 960;
}

// 뉴욕의 오늘 정규장이 열리고 닫히는 시각(ms). 쉬는 날이면 null. 홈 관심종목이 장중에만 새로 받게 할 때 써요.
export function usSessionOf(ms) {
  const ny = nyNow(ms), at = (min) => (Math.floor(ms / 60000) + min - ny.minutes) * 60000;
  return ny.weekday && !usHoliday(ny.date) ? [at(570), at(960)] : null;
}

// 하루에 한 번만 판단해요. 실패하면 10분 뒤 다시 해요(1분마다 시세를 부르지 않게).
// 꺼져 있으면(on=false) 들고 있는 주식이 남았을 때만 정리하러 돌아요.
export function usIndexDue(state, on, nowMs) {
  const s = state || {}, ny = nyNow(nowMs);
  if (!on && !s.held) return false;
  return ny.weekday && ny.minutes >= US_INDEX_RULE.startMin && ny.minutes < US_INDEX_RULE.endMin && s.date !== ny.date && !usHoliday(ny.date) && nowMs - (s.lastTryAt || 0) >= RETRY_MS;
}

// 점검표용: 판단 시간이 끝난 미국 거래일 중 놓친 날 수(0이면 정상). since: 처음 매매하는 날
export function usIndexMissed(state, nowMs, since = US_INDEX_SINCE) {
  const ny = nyNow(nowMs), from = state && state.date ? state.date : null;
  let n = 0;
  for (let t = Date.parse(from || since) + (from ? 86400000 : 0); t <= Date.parse(ny.date); t += 86400000) {
    const d = new Date(t).toISOString().slice(0, 10);
    if (isWeekday(d) && !usHoliday(d) && (d < ny.date || ny.minutes >= US_INDEX_RULE.endMin)) n++;
  }
  return n;
}

// ---- 배당 ----
export const US_DIVIDEND_TAX_PCT = 15; // 미국이 배당을 줄 때 먼저 떼는 세금
// 한국투자증권 일봉은 배당이 나오면 그 전 날들의 값을 배당만큼 낮춰 줘요. 전에 본 같은 날 종가와 비교하면 한 주에 얼마 나왔는지 알 수 있어요.
// saved: 지난번에 본 { 날짜: 종가 }. 며칠 늦게 고쳐져도 잡히게 가장 오래된 같은 날로 비교해요. 0.05%보다 작으면 오차, 3%보다 크면 배당이 아니라 주식 쪼개기 등이라 세지 않아요.
export function dividendOf(saved, rows) {
  const row = (rows || []).find((r) => saved && saved[r.date] > 0 && r.close > 0);
  if (!row) return 0;
  const drop = 1 - row.close / saved[row.date];
  if (drop < 0.0005 || drop > 0.03) return 0;
  const lastSeen = Object.keys(saved).sort().pop(); // 배당 직전 종가로 바꿔요
  return drop * saved[lastSeen];
}
export function recentCloses(rows) {
  return Object.fromEntries((rows || []).slice(-5).map((r) => [r.date, r.close]));
}

// 같은 날 같은 돈으로 같은 비율(30:70)로 사서 그냥 들고 있었다면 지금 얼마인지(화면의 비교용)
// 사고파는 비용은 우리 계좌와 똑같이 빼서 비교해요.
export function holdUnits(startCash, startPrices, symbol, costs) {
  return (startCash * US_INDEX_ASSETS.find((a) => a.symbol === symbol).share) / (startPrices[symbol] * (1 + buyCostPct(costs, 'US') / 100));
}
export function holdValue(startCash, startPrices, prices, costs) {
  if (!startPrices || US_INDEX_ASSETS.some((a) => !(startPrices[a.symbol] > 0 && prices[a.symbol] > 0))) return null;
  return r2(US_INDEX_ASSETS.reduce((s, a) => s + holdUnits(startCash, startPrices, a.symbol, costs) * prices[a.symbol], 0) * (1 - sellCostPct(costs, 'US') / 100));
}
