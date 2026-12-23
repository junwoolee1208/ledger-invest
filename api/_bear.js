// /api/_bear.js
// 시장 필터(언제 사도 되는지)와 새 전략 4개(단계별 저점 매수, 급락 반등 단타, 급락 다음날 매수, 인버스)의 판단 규칙이에요.
// 저장소를 읽지 않고 계산만 해서 시험하기 쉽게 따로 뒀어요. _로 시작해서 Vercel 함수 개수에 안 잡혀요.
//
// 왜 필요한가(2026-11 손실 분석): 코스피200이 이틀 동안 -7% 빠지는 날에도 전략들이 계속 사서 손실이 커졌어요.
// 그렇다고 떨어질 때 가만히 있으면 기회도 놓쳐요. 그래서 오르는 장 전략은 쉬게 하고, 하락장 전략이 대신 움직여요.

import { kisHeaders, num, KIS_BASE, fetchKisJson } from './_kis.js';

export function isBearRegime(label) {
  return String(label || '').startsWith('bear');
}

// 코스피200 지금 값·시가·등락률. 실패하면 null(필터는 "모름"으로 보고 막지 않아요 — 하루 내내 매매가 멈추지 않게).
// code: 2001 코스피200(매매 판단에 쓰는 값) · 0001 코스피 · 1001 코스닥(화면 맨 위 띠에만)
export async function fetchIndexQuote(token, code = '2001') {
  try {
    const data = await fetchKisJson(
      `${KIS_BASE}/uapi/domestic-stock/v1/quotations/inquire-index-price?FID_COND_MRKT_DIV_CODE=U&FID_INPUT_ISCD=${code}`,
      kisHeaders(token, 'FHPUP02100000')
    );
    const o = data && data.output;
    if (!o) return null;
    const price = num(o.bstp_nmix_prpr), open = num(o.bstp_nmix_oprc), changePct = num(o.bstp_nmix_prdy_ctrt);
    if (!price) return null;
    return { price, open: open || null, changePct: changePct === null ? null : changePct };
  } catch (e) {
    return null;
  }
}

// 전략 종류별 "새로 사도 되는지" 판단. 이미 들고 있는 종목을 파는 건 언제나 해요.
//   up    : 오르는 장 전략 — 코스피200이 오늘 -1% 아래거나 오늘 시가보다 낮으면 쉬어요
//   swing : 위 조건 + 하락장(20일 흐름)에서는 며칠씩 들고 갈 종목을 새로 사지 않아요
//   dip   : 떨어진 종목을 사는 전략 — 시장 전체가 -2% 넘게 무너지는 날만 쉬어요
//   bear  : 하락장 전략 — 하락장이거나 오늘 시장이 -1% 넘게 빠질 때만 움직여요
//   solo  : 혼자 급락 매수 — 시장은 버티는 날(-1% 위)만. 시장이 어떤지 모르면 사지 않아요
//   crash : 급락장 반등 — 시장 전체가 -3% 넘게 무너진 날만. 시장이 어떤지 모르면 사지 않아요
//   none  : 기준선(대조군) — 비교를 위해 아무 조건 없이 사요
export function marketGate(kind, idx, regime) {
  const known = idx && typeof idx.changePct === 'number';
  const belowOpen = known && idx.open ? idx.price < idx.open : false;
  if (kind === 'none') return { ok: true };
  if (kind === 'avgdrop') { // 급락 평단 낮추기의 "시장 -2% 넘게 빠진 날만" 설정
    if (!known) return { ok: false, why: '코스피200 값을 몰라서 쉬어요' };
    const ok = idx.changePct <= DIP_CLOSE.avgMaxIndexPct;
    return { ok, why: ok ? null : '시장이 -2% 넘게 빠진 날이 아니라 쉬어요' };
  }
  if (kind === 'solo' || kind === 'crash') { // 시장 등락률이 이 전략들의 핵심 조건이라, 값을 모르면 쉬어요
    if (!known) return { ok: false, why: '코스피200 값을 몰라서 쉬어요' };
    const ok = kind === 'solo' ? idx.changePct > DIP_CLOSE.soloMinIndexPct : idx.changePct <= DIP_CLOSE.crashMaxIndexPct;
    return { ok, why: ok ? null : kind === 'solo' ? '시장도 같이 빠지는 날이라 쉬어요' : '시장 전체가 급락한 날이 아니라 쉬어요' };
  }
  if (kind === 'bear') {
    const ok = isBearRegime(regime) || (known && idx.changePct <= -1);
    return { ok, why: ok ? null : '하락장이 아니라 쉬어요' };
  }
  if (kind === 'dip') {
    const ok = !known || idx.changePct > -2;
    return { ok, why: ok ? null : '시장 전체가 -2% 넘게 빠져서 쉬어요' };
  }
  const upOk = !known || (idx.changePct > -1 && !belowOpen);
  if (!upOk) return { ok: false, why: '코스피200이 약해서(-1% 아래 또는 시가 아래) 쉬어요' };
  if (kind === 'swing' && isBearRegime(regime)) return { ok: false, why: '하락장이라 며칠 들고 갈 종목은 새로 사지 않아요' };
  return { ok: true };
}

const fromOpen = (q) => (q.open ? ((q.price - q.open) / q.open) * 100 : null);

// 단계별 저점 매수 — 15:00~15:15에 시가보다 -2~-4% 내려와 있는 종목을 사서 다음 거래일 아침에 팔아요.
// 2026-12-20까지는 09:15부터 나눠 사고 15:10에 모두 파는 단타였어요. 2025-09~2026-12 5분봉 시험에서 -16.5%였고, 조건 1,440가지를 바꿔 봐도
// 앞뒤 기간 모두 +1%를 넘는 단타가 없었어요(장중 반등이 비용만큼도 안 나와요). 하룻밤 들고 가면 앞뒤 기간 모두 이익이라 이렇게 바꿨어요.
export const STAGED_DIP = { startMin: 15 * 60, endMin: 15 * 60 + 15, minFromOpen: -4, maxFromOpen: -2, minChangePct: -8, maxHoldDays: 1 };
export function stagedDipSignal(q, minutes) {
  const fo = fromOpen(q);
  if (fo === null || q.changePct === null || !(minutes >= STAGED_DIP.startMin && minutes < STAGED_DIP.endMin)) return false;
  return fo <= STAGED_DIP.maxFromOpen && fo >= STAGED_DIP.minFromOpen && q.changePct >= STAGED_DIP.minChangePct;
}

// 하락장 단타: 급락 반등 — 시가보다 -3% 넘게 빠졌다가 오늘 저가에서 +1~3% 다시 올라온 종목을 사요(바닥 확인 후).
export const DIP_REBOUND = { startMin: 10 * 60, maxFromOpen: -3, bounceMin: 1.01, bounceMax: 1.03, minChangePct: -15 };
export function dipReboundSignal(q, minutes) {
  const fo = fromOpen(q);
  if (fo === null || !q.low || q.changePct === null || minutes < DIP_REBOUND.startMin) return false;
  return fo <= DIP_REBOUND.maxFromOpen && q.price >= q.low * DIP_REBOUND.bounceMin && q.price <= q.low * DIP_REBOUND.bounceMax &&
    q.changePct >= DIP_REBOUND.minChangePct;
}

// 하락장 스윙: 급락 다음날 매수 — 어제 -5% 넘게 빠진 종목이 오늘 아침 더 빠지지 않고 버티면 사요(2~5일 보유).
// daily: { d1: 어제 등락률 } — 하루 한 번 계산해 둔 값(auto-trade-check.js의 일봉 캐시)
export const DIP_NEXTDAY = { startMin: 9 * 60 + 30, maxD1: -5, minChangePct: -3, bounce: 1.01, maxHoldDays: 5 };
export function dipNextDaySignal(q, daily, minutes) {
  if (!daily || typeof daily.d1 !== 'number' || !q.open || !q.low || q.changePct === null) return false;
  if (minutes < DIP_NEXTDAY.startMin || daily.d1 > DIP_NEXTDAY.maxD1) return false;
  return q.price >= q.open && q.price >= q.low * DIP_NEXTDAY.bounce && q.changePct >= DIP_NEXTDAY.minChangePct;
}

// 오후 급락 매수 두 가지(혼자 급락 매수·급락장 반등, 2026-12-11 사용자 요청): 오늘 -5% 넘게 빠진 종목을 장 마감 전에 사서 다음 날 반등에 팔아요.
// 둘은 종목 조건이 같고 시장 조건만 달라요(marketGate의 solo·crash).
// 과거 시험(2025-09~2026-12, 분봉): 혼자 급락은 앞뒤 기간 모두 이익(우연일 수 있는 수준), 급락장 반등은 최근 7개월 손해 → 가상계좌로 지켜보는 중.
// maxHoldDays 2: 다음 날 하루를 지켜보고, 그때까지 안 팔렸으면 그다음 평일 아침에 팔아요.
export const DIP_CLOSE = { startMin: 15 * 60, endMin: 15 * 60 + 15, maxChangePct: -5, soloMinIndexPct: -1, crashMaxIndexPct: -3, avgMaxIndexPct: -2, maxHoldDays: 2 };
export function dipCloseSignal(q, minutes) {
  if (q.changePct === null || q.changePct === undefined || !(minutes >= DIP_CLOSE.startMin && minutes < DIP_CLOSE.endMin)) return false;
  return q.changePct <= DIP_CLOSE.maxChangePct;
}

// ---- 시장 흐름(하루 한 번, 어제 종가까지) ----
// 코스피200이 60일 평균보다 위인지, 최근 5·10·20거래일에 얼마나 움직였는지. 쉬는 날(_entryrules.js restOf)·진화형·인버스가 같이 써요.
// 오늘 장중 값은 쓰지 않아요(끝난 날 기준으로만 판단해서 자동매매와 백테스트가 같게).
export const BEAR_TREND = { maDays: 60, retDays: 20 };
export const BEAR_TREND_KEY = 'autotrade:bear-trend'; // { date(오늘), asOf(판단에 쓴 마지막 날), on(인버스를 살 폭락인지), close, ma60, ret20, vsMa, ret10, ret5, up10 }
const r2 = (v) => Math.round(v * 100) / 100;
// closes: 오래된 날 → 최근 날 순서의 종가(마지막 값 = 판단 기준일)
export function bearTrendOf(closes) {
  const c = (closes || []).filter((v) => typeof v === 'number' && v > 0);
  const n = c.length;
  if (n < Math.max(BEAR_TREND.maDays, BEAR_TREND.retDays + 1)) return null;
  const last = c[n - 1];
  const ma = c.slice(n - BEAR_TREND.maDays).reduce((s, v) => s + v, 0) / BEAR_TREND.maDays;
  const ret = (last / c[n - 1 - BEAR_TREND.retDays] - 1) * 100;
  const t = { close: r2(last), ma60: r2(ma), ret20: r2(ret), vsMa: r2((last / ma - 1) * 100), ret10: r2((last / c[n - 11] - 1) * 100),
    ret5: r2((last / c[n - 1 - INVERSE_RULE.dropDays] - 1) * 100), up10: r2((last / Math.min(...c.slice(n - INVERSE_RULE.lowDays)) - 1) * 100) };
  return Object.assign({ on: inverseSignal(t) }, t);
}

// 급락 평단 낮추기의 "자동으로 쉬는 날"(2026-12-13 사용자 요청: 손해 보는 시장에선 자동으로 쓰지 않기).
// 지난 거래를 시장 상황별로 나눠 보니, 코스피200이 최근 많이 오른 과열기에 "혼자" 빠진 종목은 앞 기간·뒤 기간 모두 손해였어요
// (시장은 멀쩡한데 그 회사만의 악재로 빠진 경우가 많아 10거래일 안에 못 돌아와요). 그래서 과열기엔 새로 사지 않아요.
// 또 시장이 최근 20일 동안 조금씩(0~-5%) 내려가는 시기에 빠진 종목도 손해였어요(바닥이 아니라 계속 밀리는 중이라).
// 다만 그날 시장 전체가 크게 빠졌으면(다 같이 빠진 날) 이런 시기여도 사요 — 이런 날이 이 전략 이익의 대부분이었어요.
// trend는 어제 종가까지 본 값(bearTrendOf), idxChg는 지금 코스피200 등락률. 자동매매와 백테스트가 같이 써요.
// 2025-09~2026-12 백테스트(나쁜 쪽 경로·비용 포함): 매일 +21.4% → 60일 평균보다 +15% 넘게 높을 때 쉬면 +26.8%(앞 8개월 +17.0%, 뒤 +13.9%).
// 기준을 +20%·최근 10일·20일 흐름으로 바꿔도 모두 +25~27%로 매일보다 나아서(우연히 맞은 숫자가 아님) 가운데 값을 골랐어요.
// "조금씩 내려가는 시기"(20일 -5~0%)까지 쉬면 +37.1%(앞 +17.6%, 뒤 +18.5%, 낙폭 -7.5%). 범위를 -3~0·-7~0·-5~+2로 바꿔도 +36~38%.
export const AVG_REST = { hotRet10Pct: null, hotRet20Pct: null, hotVsMaPct: 15, slideRet20: [-5, 0], unlessDropPct: -2 };
export function avgRestOf(trend, idxChg) {
  if (!trend) return { rest: false }; // 흐름을 모르면 평소대로(매일 사는 전략이라)
  const R = AVG_REST, why = [];
  if (R.hotRet10Pct !== null && trend.ret10 > R.hotRet10Pct) why.push(`최근 10일 +${trend.ret10}%`);
  if (R.hotRet20Pct !== null && trend.ret20 > R.hotRet20Pct) why.push(`최근 20일 +${trend.ret20}%`);
  if (R.hotVsMaPct !== null && trend.vsMa > R.hotVsMaPct) why.push(`60일 평균보다 +${trend.vsMa}%`);
  const slide = !!(R.slideRet20 && typeof trend.ret20 === 'number' && trend.ret20 > R.slideRet20[0] && trend.ret20 <= R.slideRet20[1]);
  if (!why.length && !slide) return { rest: false };
  if (R.unlessDropPct !== null && typeof idxChg === 'number' && idxChg <= R.unlessDropPct) return { rest: false };
  if (why.length) return { rest: true, kind: 'hot', why: `시장이 과열(${why.join(', ')})이라 쉬어요` };
  return { rest: true, kind: 'slide', why: `시장이 조금씩 내려가는 중(최근 20일 ${trend.ret20}%)이라 쉬어요` };
}
// 일봉 목록({date, close}) → 날짜별 "그날 종가까지 본" 판단(백테스트는 어제 날짜의 값을 오늘 써요)
export function bearTrendSeries(rows) {
  const out = new Map();
  const closes = [];
  for (const r of rows || []) {
    closes.push(r.close);
    const t = bearTrendOf(closes);
    if (t) out.set(r.date, t);
  }
  return out;
}
// 코스피200 일봉(KIS). 실패하면 빈 배열. backtest.js(데이터 준비)와 auto-trade-check.js(하루 한 번 판단)가 같이 써요.
export async function fetchIndexDaily(token, startYmd, endYmd) {
  const rows = [];
  let curEnd = endYmd;
  let lastEarliest = null;
  for (let page = 0; page < 15; page++) {
    const url = `${KIS_BASE}/uapi/domestic-stock/v1/quotations/inquire-daily-indexchartprice` +
      `?FID_COND_MRKT_DIV_CODE=U&FID_INPUT_ISCD=2001&FID_INPUT_DATE_1=${startYmd}&FID_INPUT_DATE_2=${curEnd}&FID_PERIOD_DIV_CODE=D`;
    const data = await fetchKisJson(url, kisHeaders(token, 'FHKUP03500100'));
    const out = data && Array.isArray(data.output2) ? data.output2.filter((r) => r.stck_bsop_date) : [];
    if (!out.length) break;
    out.forEach((r) => rows.push({
      date: r.stck_bsop_date, open: num(r.bstp_nmix_oprc), high: num(r.bstp_nmix_hgpr), low: num(r.bstp_nmix_lwpr),
      close: num(r.bstp_nmix_prpr), volume: num(r.acml_vol) || 0
    }));
    const earliest = out[out.length - 1].stck_bsop_date;
    if (earliest <= startYmd || earliest === lastEarliest) break;
    lastEarliest = earliest;
    curEnd = String(Number(earliest) - 1);
  }
  const uniq = new Map();
  rows.forEach((r) => { if (r.date >= startYmd && r.date <= endYmd && r.open && r.close) uniq.set(r.date, r); });
  return Array.from(uniq.values()).sort((a, b) => a.date.localeCompare(b.date));
}

// 인버스 ETF = 큰 폭락 때만 켜지는 보험(2026-12-22 사용자 요청).
//   사기: 코스피200이 60일 평균 아래이면서 5거래일 동안 -6% 넘게 빠졌을 때 / 팔기: 최근 10거래일 바닥에서 +5% 올랐거나 60일 평균 위로 돌아왔을 때.
//   옛 규칙(20일 -5%면 사고 풀리면 팔기, 손절 3·익절 15)과 비교(2018~2026.10 일봉, 1천만원 지갑을 함께 쓴 해마다 수익의 합·나쁜 쪽):
//   수익 +184 → +199%p, 가장 크게 빠진 폭 -30 → -22%(2020년). 인버스를 아예 안 쓰면 +200%p지만 -41%까지 빠졌어요.
//   사는 기준 -5·-7%, 파는 기준 +5.5·+6·+7%도 비슷해요. +4.5% 아래로 낮추면 2020년에 일찍 팔려 낙폭이 -32%로 돌아가니 낮추지 말 것.
//   약점: 낙폭이 준 건 사실상 2020년 한 번 덕이에요. 짧게 크게 출렁인 최근(2025.09~2026.12)엔 혼자 -8%(옛 규칙 +5%)였고,
//   2002~2009년 코스피로는 옛 규칙과 비슷하거나 조금 못했어요. 그래서 수익용이 아니라 보험으로만 봐요.
// 장중에 시장이 빠질 때 바로 사는 방식은 과거 시험에서 손해였어요(반등에 손절당함). 그래서 끝난 날 종가로만 판단해요.
export const INVERSE_RULE = { dropDays: 5, dropPct: -6, lowDays: 10, reboundPct: 5, maxHoldDays: 60 };
// 값이 빠진 예전 기록(ret5·up10 없음)이나 모르는 날엔 사지도 팔지도 않아요(손절은 그대로 작동).
export function inverseSignal(trend) {
  return !!(trend && typeof trend.ret5 === 'number' && trend.vsMa < 0 && trend.ret5 <= INVERSE_RULE.dropPct && trend.up10 < INVERSE_RULE.reboundPct);
}
export function inverseShouldExit(trend) {
  return !!(trend && typeof trend.up10 === 'number') && (trend.vsMa >= 0 || trend.up10 >= INVERSE_RULE.reboundPct);
}

// 같은 날 판 종목을 다시 살 때의 "다른 근거"(재진입 규칙).
//   손해 보고 판 종목(손절·따라가는 손절·위험 줄이기): 바닥에서 +1% 반등하고 평균 체결가 위로 올라왔을 때만
//   이익 보고 판 종목: 판 가격보다 1% 넘게 싸졌을 때만(비싸게 다시 사서 수익을 반납하지 않게)
export const REENTRY = { minGapMin: 10, bounce: 1.01, cheaper: 0.99 };
const LOSS_SIDES = ['STOP_LOSS', 'TRAIL_STOP', 'RISK_CUT', 'SIGNAL_EXIT', 'MAX_HOLD'];
export function reentryAllowed(lastSell, q, nowMs, minGapMin) {
  if (!lastSell) return { ok: true };
  const gap = (minGapMin === undefined ? REENTRY.minGapMin : minGapMin) * 60 * 1000;
  if (nowMs - (lastSell.ts || 0) < gap) return { ok: false, why: '방금 판 종목이라 잠시 쉬어요' };
  const lostMoney = LOSS_SIDES.includes(lastSell.side) || (typeof lastSell.pnlPct === 'number' && lastSell.pnlPct < 0);
  if (lostMoney) {
    const bounced = q.low && q.price >= q.low * REENTRY.bounce && (!q.vwap || q.price >= q.vwap);
    return bounced ? { ok: true, note: '손절 뒤 반등 확인' } : { ok: false, why: '손절한 종목은 반등이 확인돼야 다시 사요' };
  }
  const cheaper = lastSell.price && q.price <= lastSell.price * REENTRY.cheaper;
  return cheaper ? { ok: true, note: '판 가격보다 싸게 다시 매수' } : { ok: false, why: '익절한 종목은 판 가격보다 싸져야 다시 사요' };
}
