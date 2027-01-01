// /api/_flow.js
// 외국인·기관 매매 기록 모으기(2027-01-01 사용자 요청: "큰 영향을 주면 그에 따라 빠르게 매매하게 해줘").
// 정말 영향을 주는지 시험하려면 옛날 기록이 필요한데, 두 가지가 없었어요.
//   1) 날마다 확정된 매매 금액: 한국투자증권이 날짜를 정해 지난 기록을 줘요. PC의 tools/flow-sync.mjs가 mode=flow-history로 받아 시험대에 써요(저장소엔 안 남김).
//   2) 장중 추정치: 하루 몇 번 나오는 값이고 지난 날 것은 어디서도 못 받아요. 그래서 평일 저녁마다 그날 것을 모아 둬요(mode=flow-run).
// **기록만 해요. 시험에서 고르게 좋다고 나오기 전에는 매매에 쓰지 않아요.** 사이트 성적표(2026-12)에선 둘이 같이 산 종목이 오히려 평균보다 못했어요.
import { KIS_BASE, fetchKisJson, kisHeaders, num } from './_kis.js';

export const FLOW_STATE_KEY = 'flow:state'; // { date, symbols, slots, days }
export const flowMonthKey = (ymd) => 'flow:est:' + ymd.slice(0, 6); // { '20270104': { 종목: [[회차, 외국인, 기관], …] } } 수량(주), 그날 쌓인 값
export const FLOW_SINCE = '2027-01-04';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const addYmd = (d, n) => new Date(Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8)) + n * 86400000).toISOString().slice(0, 10).replace(/-/g, '');

// 하루 한 줄: [날짜, 외국인, 기관, 개인, 연기금(기금), 종가]. 앞의 넷은 순매수 금액(백만원)
export function parseDays(data) {
  return ((data && data.output2) || []).map((r) => [r.stck_bsop_date, num(r.frgn_ntby_tr_pbmn), num(r.orgn_ntby_tr_pbmn), num(r.prsn_ntby_tr_pbmn), num(r.fund_ntby_tr_pbmn), num(r.stck_clpr)])
    .filter((r) => /^\d{8}$/.test(r[0] || '') && (r[1] !== null || r[2] !== null));
}
// 장중 추정치: 회차(하루에 여러 번)마다 그때까지 쌓인 수량
export function parseEstimate(data) {
  return ((data && data.output2) || []).map((r) => [num(r.bsop_hour_gb), num(r.frgn_fake_ntby_qty), num(r.orgn_fake_ntby_qty)])
    .filter((r) => r[0] !== null && (r[1] !== null || r[2] !== null)).sort((a, b) => a[0] - b[0]);
}
export const fetchEstimate = async (token, sym) => parseEstimate(await fetchKisJson(`${KIS_BASE}/uapi/domestic-stock/v1/quotations/investor-trend-estimate?MKSC_SHRN_ISCD=${sym}`, kisHeaders(token, 'HHPTJ04160200')));
const fetchDays = async (token, sym, to) => {
  const d = await fetchKisJson(`${KIS_BASE}/uapi/domestic-stock/v1/quotations/investor-trade-by-stock-daily?FID_COND_MRKT_DIV_CODE=J&FID_INPUT_ISCD=${sym}&FID_INPUT_DATE_1=${to}&FID_ORG_ADJ_PRC=&FID_ETC_CLS_CODE=`, kisHeaders(token, 'FHPTJ04160001'));
  return d ? parseDays(d) : null;
};

// to에서 from까지 거꾸로 받아요. 시간이 모자라면 next(다음에 이어 받을 날짜)를 돌려줘요. next가 null이면 끝.
export async function collectDays(token, sym, from, to, { budgetMs = 200_000, gapMs = 70, get = fetchDays, now = Date.now } = {}) {
  const rows = new Map(), t0 = now();
  let cur = to, calls = 0;
  while (cur >= from) {
    if (now() - t0 > budgetMs) return { rows: [...rows.values()], next: cur, calls };
    const got = await get(token, sym, cur); calls++;
    if (got === null) return { rows: [...rows.values()], next: cur, calls, error: '증권사가 답하지 않았어요.' }; // 못 받은 것과 "더 없음"을 섞지 않아요
    const fresh = got.filter((r) => r[0] <= cur && !rows.has(r[0]));
    if (!fresh.length) break; // 그 앞 기록이 없어요
    fresh.forEach((r) => { if (r[0] >= from) rows.set(r[0], r); });
    cur = addYmd(fresh.map((r) => r[0]).sort()[0], -1);
    await sleep(gapMs);
  }
  return { rows: [...rows.values()].sort((a, b) => (a[0] < b[0] ? -1 : 1)), next: null, calls };
}

// 오늘 장중 추정치를 한 번 모아요. 값에 날짜가 없어서, 장이 끝난 그날 저녁에만 오늘 것으로 적을 수 있어요.
export async function recordEstimates(token, symbols, get = fetchEstimate) {
  const out = {};
  for (let i = 0; i < symbols.length; i += 5) {
    (await Promise.all(symbols.slice(i, i + 5).map((s) => get(token, s).then((r) => [s, r], () => [s, []])))).forEach(([s, r]) => { if (r.length) out[s] = r; });
    await sleep(get === fetchEstimate ? 350 : 0);
  }
  return out;
}
