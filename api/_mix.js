// /api/_mix.js
// "나눠 담기"(2027-01-02 사용자 요청): 미국 주식·한국 주식·미국 국채·금 ETF 4개를 덜 출렁이는 것일수록 더 담고, 달마다 비율을 맞춰요.
// 1천만원 가상계좌를 따로 써요. 국내 지갑(_wallet.js)·모의투자(_broker.js)·1분 엔진과 잇지 말 것.
//
// 시험(tools/lab/factor-plan.md)은 미국에 상장된 SPY·EWY·IEF·GLD를 원화로 바꿔서 했고, 여기선 같은 자산을 담은 국내 ETF를 사요.
// 2022~2026년에 두 묶음을 같은 규칙으로 돌려 비교하니 1년 15.6%와 15.7%, 낙폭은 둘 다 -19%로 거의 같았어요.
//   action=mix      화면용 현황
//   action=mix-run  평일 11시대·13시대(그달 첫 거래일이면 사고팔기), 16시대(하루 값 적기) 크론
import { fetchSymbolHistoryRange } from './_backtest-core.js';
import { loadCosts, planBuy, planSell } from './_costs.js';
import { tradingDayFn } from './_healthcheck.js';
import { KIS_BASE, fetchKisJson, getKisToken, kisHeaders, num } from './_kis.js';
import { kvCommand, kvGetJson, kvMGetJson, kvSetJson } from './_kv.js';
import { KR_HOLIDAYS_KEY, krOpenMinOf } from './_minute-data.js';
import { MIX_ASSETS, MIX_BENCH, MIX_CASH, MIX_KEY, MIX_SINCE, MIX_TAX_PCT, MIX_VOL_MONTHS } from './_mix-rule.js';

const r2 = (v) => Math.round(v * 100) / 100;
export const mixValue = (st, px) => st.cash + MIX_ASSETS.reduce((t, a) => t + ((st.pos[a.s] || {}).qty || 0) * (px[a.s] || 0), 0);
const prevMonth = (m) => new Date(Date.UTC(+m.slice(0, 4), +m.slice(5, 7) - 2, 1)).toISOString().slice(0, 7);

// 담을 비율: 지난 12달 달마다의 등락이 얼마나 출렁였는지(표준편차)의 반비례. 이번 달 값은 아직 안 끝났으니 안 써요.
// bars: { 종목: [{ date:'YYYYMMDD', close }] }. 한 달이라도 빠졌으면 null(엉뚱한 비율로 사지 않게)
export function mixWeights(bars, month) {
  const inv = [];
  for (const a of MIX_ASSETS) {
    const end = {};
    (bars[a.s] || []).forEach((b) => { if (b.close > 0) end[b.date.slice(0, 4) + '-' + b.date.slice(4, 6)] = b.close; });
    const px = []; let m = month;
    for (let i = 0; i <= MIX_VOL_MONTHS; i++) { m = prevMonth(m); if (!end[m]) return null; px.unshift(end[m]); }
    const r = px.slice(1).map((p, i) => p / px[i] - 1), avg = r.reduce((x, y) => x + y, 0) / r.length;
    const vol = Math.sqrt(r.reduce((x, y) => x + (y - avg) ** 2, 0) / r.length);
    if (!(vol > 0)) return null;
    inv.push(1 / vol);
  }
  const sum = inv.reduce((x, y) => x + y, 0);
  return Object.fromEntries(MIX_ASSETS.map((a, i) => [a.s, inv[i] / sum]));
}

// 비율 맞추기: 많이 가진 것을 먼저 팔고, 그 돈으로 모자란 것을 사요. 원래 계좌(st)는 건드리지 않아요.
export function mixRebalance(st, w, px, costs, date) {
  const n = { ...st, pos: Object.fromEntries(Object.entries(st.pos).map(([s, p]) => [s, { ...p }])), trades: st.trades.slice() }, total = mixValue(st, px);
  const gap = (a) => w[a.s] * total - ((n.pos[a.s] || {}).qty || 0) * px[a.s];
  for (const a of MIX_ASSETS) {
    const p = n.pos[a.s], qty = p ? Math.min(p.qty, Math.floor(-gap(a) / px[a.s])) : 0;
    if (qty < 1) continue;
    const sold = planSell(costs, 'KR', qty, px[a.s], { etf: true }), cost = p.cost * qty / p.qty, gain = sold.proceeds - cost;
    const tax = a.tax ? Math.max(0, gain) * MIX_TAX_PCT / 100 : 0; // 국내 주식 ETF는 번 돈에 세금이 없고, 나머지는 15.4%
    n.cash += sold.proceeds - tax; p.qty -= qty; p.cost -= cost;
    if (!p.qty) delete n.pos[a.s];
    n.trades.push({ date, s: a.s, side: 'SELL', qty, price: px[a.s], pnl: Math.round(gain - tax) });
  }
  for (const a of MIX_ASSETS) {
    const buy = planBuy(costs, 'KR', Math.min(gap(a), n.cash), px[a.s]);
    if (buy.qty < 1) continue;
    const p = n.pos[a.s] || (n.pos[a.s] = { qty: 0, cost: 0 });
    p.qty += buy.qty; p.cost += buy.total; n.cash -= buy.total;
    n.trades.push({ date, s: a.s, side: 'BUY', qty: buy.qty, price: px[a.s] });
  }
  n.trades = n.trades.slice(-200); n.w = w; n.month = date.slice(0, 7); n.px = px;
  return n;
}
export const mixNew = (date, px) => ({ v: 1, since: date, cash: MIX_CASH, pos: {}, trades: [], curve: [], bench: px[MIX_BENCH] });
// 하루 값 적기(같은 날은 덮어써요). 마지막 칸은 같은 날 한국 주식만 샀을 때의 값
export function mixMark(st, px, date) {
  const row = [date, Math.round(mixValue(st, px)), Math.round(MIX_CASH * px[MIX_BENCH] / st.bench)];
  return { ...st, px, curve: st.curve.filter((c) => c[0] !== date).concat([row]).slice(-1500) };
}
// ETF를 쪼개거나(분할) 잘못된 값을 받으면 번 돈이 엉터리가 돼요. 지난 값과 30% 넘게 다르면 멈추고 점검표가 알려요.
export const oddPrice = (st, px) => MIX_ASSETS.find((a) => st && st.px && Math.abs(px[a.s] / st.px[a.s] - 1) > 0.3) || null;

async function quotes(token) {
  const px = {};
  await Promise.all(MIX_ASSETS.map(async (a) => {
    const d = await fetchKisJson(`${KIS_BASE}/uapi/domestic-stock/v1/quotations/inquire-price?FID_COND_MRKT_DIV_CODE=J&FID_INPUT_ISCD=${a.s}`, kisHeaders(token, 'FHKST01010100')).catch(() => null);
    const p = d && d.output && num(d.output.stck_prpr); if (p > 0) px[a.s] = p;
  }));
  return Object.keys(px).length === MIX_ASSETS.length ? px : null;
}
async function weightsNow(token, today) {
  const from = `${+today.slice(0, 4) - 2}${today.slice(5, 7)}01`, bars = {};
  for (const a of MIX_ASSETS) bars[a.s] = await fetchSymbolHistoryRange(token, a.s, from, today.replace(/-/g, '')).catch(() => []);
  return mixWeights(bars, today.slice(0, 7));
}

// 지금 할 일: 'trade' 사고팔 수 있는 시간 / 'close' 장이 끝나 하루 값을 적을 시간 / null 쉬기
export function mixPhase(now, holidays) {
  const k = new Date(now + 9 * 3600 * 1000), date = k.toISOString().slice(0, 10), m = k.getUTCHours() * 60 + k.getUTCMinutes();
  if (date < MIX_SINCE || !tradingDayFn(holidays)(date)) return { date, phase: null };
  return { date, phase: m >= krOpenMinOf(date, holidays) + 5 && m < 15 * 60 + 15 ? 'trade' : m >= 15 * 60 + 40 ? 'close' : null };
}

export async function handleMixRun(req, res, now = Date.now()) {
  const got = await kvMGetJson([MIX_KEY, KR_HOLIDAYS_KEY]);
  if (!got) { res.status(503).json({ error: '저장소를 읽지 못했어요.' }); return; } // 빈 계좌로 보고 새로 시작하지 않게
  const { date, phase } = mixPhase(now, (got[KR_HOLIDAYS_KEY] || {}).dates), month = date.slice(0, 7); let st = got[MIX_KEY];
  if (!phase || (phase === 'trade' ? st && st.month === month : !st)) { res.status(200).json({ ok: true, skipped: phase ? '할 일이 없어요.' : '장이 쉬는 시간이에요.' }); return; }
  if ((await kvCommand(['SET', 'lock:mix', '1', 'NX', 'EX', '310'])) !== 'OK') { res.status(200).json({ ok: true, skipped: 'busy' }); return; }
  try {
    st = await kvGetJson(MIX_KEY, st); // 자물쇠를 잡는 사이 다른 실행이 끝냈을 수 있어요
    if (phase === 'trade' && st && st.month === month) { res.status(200).json({ ok: true, skipped: '할 일이 없어요.' }); return; }
    const token = await getKisToken(), px = await quotes(token);
    if (!px) { res.status(503).json({ error: 'ETF 가격을 다 받지 못했어요.' }); return; }
    const odd = oddPrice(st, px);
    if (odd) { res.status(503).json({ error: `${odd.kind} ETF 가격이 지난번과 너무 달라요.` }); return; }
    if (phase === 'trade') {
      const w = await weightsNow(token, date);
      if (!w) { res.status(503).json({ error: '지난 12달 가격을 다 받지 못했어요.' }); return; }
      st = mixRebalance(st || mixNew(date, px), w, px, await loadCosts(), date);
    }
    if (!(await kvSetJson(MIX_KEY, mixMark(st, px, date)))) { res.status(503).json({ error: '저장하지 못했어요.' }); return; }
    res.status(200).json({ ok: true, phase, date });
  } finally { await kvCommand(['DEL', 'lock:mix']); }
}

// 누구나 열 수 있는 주소라 증권사를 너무 자주 부르지 않게 잠깐 들고 있어요.
let held = null;
export async function handleMix(req, res) {
  const got = await kvMGetJson([MIX_KEY]), st = got && got[MIX_KEY];
  if (!got) { res.status(503).json({ error: '저장소를 읽지 못했어요.' }); return; }
  const wait = st ? 30_000 : 600_000;
  if (!held || held.started !== !!st || Date.now() - held.at > wait) {
    held = { at: Date.now(), started: !!st };
    try { const t = await getKisToken(); held[st ? 'px' : 'w'] = st ? await quotes(t) : await weightsNow(t, new Date(Date.now() + 9 * 3600 * 1000).toISOString().slice(0, 10)); } catch (e) { /* 못 받으면 마지막 값을 보여줘요 */ }
  }
  const assets = (w) => MIX_ASSETS.map((a) => ({ ...a, target: w ? r2(w[a.s] * 100) : null }));
  if (!st) { res.status(200).json({ ok: true, none: true, start: MIX_CASH, since: MIX_SINCE, assets: assets(held.w) }); return; }
  const live = held.px && !oddPrice(st, held.px) ? held.px : null, px = live || st.px, value = mixValue(st, px);
  res.status(200).json({
    ok: true, start: MIX_CASH, since: st.since, month: st.month, live: !!live, value: Math.round(value), cash: Math.round(st.cash), bench: r2((px[MIX_BENCH] / st.bench - 1) * 100),
    assets: assets(st.w).map((a) => { const p = st.pos[a.s] || { qty: 0, cost: 0 }, v = p.qty * px[a.s]; return { ...a, qty: p.qty, price: px[a.s], value: Math.round(v), pnl: Math.round(v - p.cost), pct: p.cost ? r2((v / p.cost - 1) * 100) : 0, now: r2(v / value * 100) }; }),
    curve: st.curve, trades: st.trades.slice(-40).reverse()
  });
}
