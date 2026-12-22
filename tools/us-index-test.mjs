// 미국 지수(출렁임 맞춤) 전략을 과거 기록으로 다시 시험해요. 실행: node tools/us-index-test.mjs
// 실제 매매와 같은 함수(api/_usindex.js)로 주식 수·수수료·환전 비용·양도세(1년 이익 − 250만원의 22%)·배당(세금 15% 뺌)까지 계산하고, 그냥 보유와 비교해요.
// 가격은 야후 공개 일봉, 그냥 보유는 받은 배당으로 다시 사요. SPYM·QQQM은 기록이 짧아서 같은 지수의 SPY·QQQ를 지금 가격 크기로 줄여서 써요.
import { DEFAULT_COSTS } from '../api/_costs.js';
import { STARTING_CASH_US } from '../api/_strategies.js';
import { US_DIVIDEND_TAX_PCT, US_INDEX_ASSETS, US_INDEX_RULE, applyUsIndex, planUsIndex, volOf } from '../api/_usindex.js';

const get = async (s) => {
  const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(s)}?period1=915148800&period2=${Math.floor(Date.now() / 1000)}&interval=1d&events=div`, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  const j = (await r.json()).chart.result[0], q = j.indicators.quote[0], adj = (j.indicators.adjclose || [{}])[0].adjclose || q.close;
  const div = Object.fromEntries(Object.values((j.events || {}).dividends || {}).map((d) => [new Date(d.date * 1000).toISOString().slice(0, 10), d.amount]));
  return new Map(j.timestamp.map((t, i) => [new Date(t * 1000).toISOString().slice(0, 10), { close: q.close[i], open: q.open[i], adj: adj[i] }]).map(([d, v]) => [d, Object.assign(v, { div: div[d] || 0 })]).filter(([, v]) => v.close > 0 && v.open > 0));
};
const [spy, qqq, fx] = await Promise.all(['SPY', 'QQQ', 'KRW=X'].map(get));
const days = [...spy.keys()].filter((d) => qqq.has(d)), src = { SPYM: spy, QQQM: qqq };
let last = 1200; // 2003년 12월 전엔 환율 기록이 없어 1,200원으로 봐요(세금 공제 계산에만 영향)
const rate = days.map((d) => { const v = fx.get(d); if (v) last = v.close; return last; });
const SIZE = { SPYM: 85, QQQM: 275 }; // 시작하는 날의 한 주 가격(지금과 같은 크기)

function run(from, to, hold, bump = 1) {
  const idx = days.map((d, i) => i).filter((i) => days[i] >= from && days[i] < to && i > US_INDEX_RULE.volDays);
  const k = Object.fromEntries(US_INDEX_ASSETS.map((a) => [a.symbol, SIZE[a.symbol] / src[a.symbol].get(days[idx[0]]).open]));
  let pos = {}, cash = STARTING_CASH_US, peak = 0, dd = 0, trades = 0, tax = 0, gain = 0, year = days[idx[0]].slice(0, 4), value = cash;
  const payTax = (r) => { const t = Math.max(0, gain * r - DEFAULT_COSTS.overseasTax.deductionKrw) * DEFAULT_COSTS.overseasTax.ratePct / 100 / r; cash -= t; tax += t; gain = 0; };
  const first = rate[idx[0]];
  let peakK = 0, ddK = 0;
  for (const i of idx) {
    if (days[i].slice(0, 4) !== year) { payTax(rate[i]); year = days[i].slice(0, 4); }
    const data = Object.fromEntries(US_INDEX_ASSETS.map((a) => [a.symbol, { price: src[a.symbol].get(days[i]).open * k[a.symbol],
      vol: hold ? 0.01 : volOf(days.slice(i - US_INDEX_RULE.volDays - 1, i).map((d) => src[a.symbol].get(d).adj)) * bump }]));
    let paid = 0;
    US_INDEX_ASSETS.forEach((a) => { if (pos[a.symbol]) paid += pos[a.symbol].qty * src[a.symbol].get(days[i]).div * k[a.symbol] * (1 - US_DIVIDEND_TAX_PCT / 100); });
    cash += paid;
    if (hold && i !== idx[0] && paid) {
      const buys = US_INDEX_ASSETS.map((a) => ({ symbol: a.symbol, qty: Math.floor(cash * a.share / data[a.symbol].price) })).filter((b) => b.qty > 0);
      const r = applyUsIndex(pos, cash, { sells: [], buys, weights: {} }, data, DEFAULT_COSTS, { date: days[i] });
      pos = r.positions; cash = r.cash;
    }
    if (!hold || i === idx[0]) {
      const r = applyUsIndex(pos, cash, planUsIndex(pos, cash, data), data, DEFAULT_COSTS, { date: days[i] });
      pos = r.positions; cash = r.cash; trades += r.actions.length; gain += r.actions.reduce((s, a) => s + (a.pnlAmount || 0), 0);
    }
    value = cash + US_INDEX_ASSETS.reduce((s, a) => s + (pos[a.symbol] ? pos[a.symbol].qty : 0) * src[a.symbol].get(days[i]).close * k[a.symbol], 0);
    peak = Math.max(peak, value); dd = Math.min(dd, value / peak - 1);
    peakK = Math.max(peakK, value * rate[i]); ddK = Math.min(ddK, value * rate[i] / peakK - 1);
  }
  // 마지막에 모두 팔았다고 보고 세금까지 내요
  const li = idx[idx.length - 1], unreal = US_INDEX_ASSETS.reduce((s, a) => s + (pos[a.symbol] ? pos[a.symbol].qty * src[a.symbol].get(days[li]).close * k[a.symbol] * 0.998 - pos[a.symbol].costBasis : 0), 0);
  gain += unreal; const b = cash; payTax(rate[li]); value -= b - cash;
  const yrs = idx.length / 252, ann = (r) => ((r ** (1 / yrs) - 1) * 100).toFixed(1);
  return `해마다 달러 ${ann(value / STARTING_CASH_US)}%(낙폭 ${(dd * 100).toFixed(0)}%) · 원화 ${ann(value * rate[li] / STARTING_CASH_US / first)}%(낙폭 ${(ddK * 100).toFixed(0)}%) · 1년 매매 ${(trades / yrs).toFixed(1)}번 · 낸 세금 ${Math.round(tax)}달러`;
}
for (const [a, b] of [['2000-02', '2004'], ['2004', '2012'], ['2012', '2018'], ['2018', '2099'], ['2004', '2099'], ['2000-02', '2099']]) {
  console.log(`\n${a} ~ ${b === '2099' ? '지금' : b}`);
  console.log('  그냥 보유    ', run(a, b, true));
  console.log('  출렁임 맞춤  ', run(a, b, false));
  console.log('  (기준 15% 낮게)', run(a, b, false, 1 / 0.85));
  console.log('  (기준 15% 높게)', run(a, b, false, 1 / 1.15));
}
