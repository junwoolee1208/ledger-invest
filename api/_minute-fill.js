// /api/_minute-fill.js
// 분봉 백업: 토스(PC)가 멈춰도 사이트 서버가 한국투자증권에서 직접 지난 분봉을 받아 빈 날짜를 채워요.
// _로 시작해서 Vercel 함수 개수에 안 잡혀요. backtest.js(mode=minute-fill)가 부르고, 저장 함수는 토스 올리기와 같이 써요.
//
// 왜 필요한가: 토스는 허용 IP에서만 부를 수 있어서, 집 인터넷 주소가 바뀌면 조용히 멈춰요(2026-11-20부터 3주 동안 끊겼어요).
// 분봉이 없으면 백테스트가 하루 가격으로 어림해서 결과가 크게 틀어져요(강한 돌파: 분봉 +21.7%, 어림 -13.8%).
//
// 규칙
//  - 이미 있는 날짜는 건드리지 않아요. 종목마다 "마지막으로 받은 날" 다음 날부터 차례로 채워요.
//  - 받다가 실패하면 그 종목은 거기서 멈춰요(중간에 구멍이 생기지 않게). 다음 실행이 이어서 받아요.
//  - 장중에는 쉬어요. 한국투자증권 초당 호출 한도를 자동매매가 먼저 쓰게요.
//  - 처음 한 번은 토스에서 받아 둔 날과 비교해서 값이 맞을 때만 채우기 시작해요.

import { KIS_BASE, kisHeaders, num, fetchKisJson, getKisToken } from './_kis.js';
import { kvCommand, kvMGetJson, kvMSetJson, kvSetJson } from './_kv.js';
import { FIXED_UNIVERSE, INVERSE_ETF } from './_universe.js';
import {
  MIN5_PREFIX, MIN5_INDEX_KEY, MIN5_SUM_PREFIX, KR_HOLIDAYS_KEY, INDEX_MIN_SYMBOL, INDEX_PROXY_SYMBOL,
  DAY_START_MIN, DAY_END_MIN, BAR_MIN, aggregateTo5, packDay, unpackDay, daySummary
} from './_minute-data.js';

export const FILL_STATE_KEY = 'bt:min5:v1:fill'; // { at, ok, saved, remaining, through, error, verifiedAt, cursor: { 종목: 'YYYYMMDD' } }
const LOCK_KEY = 'bt:min5:v1:fill-lock';
const REFERENCE = '005930'; // 거래일 달력과 첫 비교에 쓰는 종목(삼성전자)
const START_YMD = '20250901'; // 토스 분봉의 시작 날짜(toss.env FROM_DATE 기본값)와 같게
const KEEP_DAYS = 360; // 한국투자증권은 지난 분봉을 최대 1년만 보관해요
const PER_BATCH = 2; // 종목·날짜 2개 × 4번 = 8번 호출
const BATCH_GAP_MS = 520; // 묶음 사이 간격 → 어느 1초를 잘라도 16번까지(한도 초당 20번 아래)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const kst = (now) => new Date(now + 9 * 3600 * 1000);
const ymdOf = (d) => d.toISOString().slice(0, 10).replace(/-/g, '');
const isoOf = (y) => `${y.slice(0, 4)}-${y.slice(4, 6)}-${y.slice(6, 8)}`;
const addYmd = (y, n) => ymdOf(new Date(Date.parse(isoOf(y) + 'T00:00:00Z') + n * 86400000));
const isWeekday = (y) => { const w = new Date(isoOf(y) + 'T00:00:00Z').getUTCDay(); return w >= 1 && w <= 5; };

export function fillSymbols() {
  return FIXED_UNIVERSE.map((u) => u.symbol).concat([INVERSE_ETF.symbol, INDEX_PROXY_SYMBOL]);
}

/* ---------------- 저장(토스 올리기와 공용) ---------------- */
// docs: [{ sym, month:'YYYY-MM', days:{ YYYYMMDD: 압축 } }]. 같은 달에 이미 있던 다른 날짜는 지우지 않고 합쳐요.
// onlyMissing이면 이미 있는 날짜는 그대로 둬요(백업이 토스 값을 덮지 않게). 반환: 저장한 종목×달 수, 실패하면 null
export async function saveMinuteDocs(docs, { onlyMissing = false } = {}) {
  const byKey = new Map();
  for (const d of docs) {
    const k = MIN5_PREFIX + d.sym + ':' + d.month;
    const x = byKey.get(k) || { sym: d.sym, month: d.month, days: {} };
    Object.assign(x.days, d.days);
    byKey.set(k, x);
  }
  const keys = Array.from(byKey.keys());
  if (!keys.length) return 0;
  // 한 번에 너무 큰 값을 주고받지 않게 15개씩 나눠 읽어요.
  const readAll = async (list) => {
    const out = {};
    for (let i = 0; i < list.length; i += 15) {
      const got = await kvMGetJson(list.slice(i, i + 15));
      if (!got) return null; // 읽기 실패를 "없음"으로 보면 예전 날짜를 지우게 되니 멈춰요
      Object.assign(out, got);
    }
    return out;
  };
  const syms = Array.from(new Set(Array.from(byKey.values()).map((d) => d.sym)));
  const old = await readAll(keys.concat(syms.map((s) => MIN5_SUM_PREFIX + s)));
  if (!old) return null;
  const write = {}, sums = {};
  for (const [k, d] of byKey) {
    const had = (old[k] && old[k].days) || {};
    write[k] = { v: 1, sym: d.sym, month: d.month, days: onlyMissing ? Object.assign({}, d.days, had) : Object.assign({}, had, d.days), at: Date.now() };
    const sum = sums[d.sym] = sums[d.sym] || Object.assign({}, old[MIN5_SUM_PREFIX + d.sym] || {});
    Object.keys(d.days).forEach((ymd) => { const x = daySummary(write[k].days[ymd]); if (x) sum[ymd] = x; });
  }
  syms.forEach((s) => { write[MIN5_SUM_PREFIX + s] = sums[s]; });
  // 값부터 쓰고 목록(index)은 맨 마지막에 써요. 중간에 끊겨도 "받았다"고 잘못 적히지 않아요.
  let chunk = {}, size = 0;
  for (const k of Object.keys(write)) {
    const n = JSON.stringify(write[k]).length;
    if (size && size + n > 700_000) { if (!(await kvMSetJson(chunk))) return null; chunk = {}; size = 0; }
    chunk[k] = write[k]; size += n;
  }
  if (size && !(await kvMSetJson(chunk))) return null;
  const got = await kvMGetJson([MIN5_INDEX_KEY]);
  if (!got) return null;
  const index = got[MIN5_INDEX_KEY] || {};
  index.months = index.months || {}; index.ranges = index.ranges || {};
  for (const d of byKey.values()) {
    index.months[d.sym] = Array.from(new Set((index.months[d.sym] || []).concat([d.month]))).sort();
    const days = Object.keys(d.days).sort(), r = index.ranges[d.sym] || {};
    index.ranges[d.sym] = {
      first: !r.first || days[0] < r.first ? days[0] : r.first,
      last: !r.last || days[days.length - 1] > r.last ? days[days.length - 1] : r.last
    };
  }
  index.updatedAt = Date.now();
  return (await kvSetJson(MIN5_INDEX_KEY, index)) ? byKey.size : null;
}

/* ---------------- 한국투자증권에서 하루치 받기 ---------------- */
// 한 번에 120분씩이라 4번 나눠 받아요. 반환: 5분 묶음 배열 | [](그날 거래 없음) | null(실패)
export async function fetchKisDay5(token, sym, ymd) {
  const pages = await Promise.all(['153000', '133000', '113000', '093000'].map((hour) => fetchKisJson(
    `${KIS_BASE}/uapi/domestic-stock/v1/quotations/inquire-time-dailychartprice?FID_COND_MRKT_DIV_CODE=J&FID_INPUT_ISCD=${sym}` +
    `&FID_INPUT_HOUR_1=${hour}&FID_INPUT_DATE_1=${ymd}&FID_PW_DATA_INCU_YN=N&FID_FAKE_TICK_INCU_YN=`,
    kisHeaders(token, 'FHKST03010230')
  )));
  if (pages.some((p) => !p || !Array.isArray(p.output2))) return null;
  const seen = new Map();
  pages.forEach((p) => p.output2.forEach((r) => {
    if (r.stck_bsop_date !== ymd || !/^\d{6}$/.test(r.stck_cntg_hour || '')) return; // 휴장일을 물으면 다른 날 값이 올 수 있어요
    const t = Number(r.stck_cntg_hour.slice(0, 2)) * 60 + Number(r.stck_cntg_hour.slice(2, 4));
    seen.set(t, { t, o: num(r.stck_oprc), h: num(r.stck_hgpr), l: num(r.stck_lwpr), c: num(r.stck_prpr), v: num(r.cntg_vol) || 0 });
  }));
  return padBars(aggregateTo5(Array.from(seen.values())));
}
// 거래가 없던 5분(장 마감 동시호가 등)은 직전 가격으로 채워요. 토스 분봉과 같은 모양이 돼요.
export function padBars(bars) {
  if (!bars.length) return bars;
  const byT = new Map(bars.map((b) => [b.t, b])), out = [];
  let last = null;
  for (let t = DAY_START_MIN; t < DAY_END_MIN; t += BAR_MIN) {
    const b = byT.get(t);
    if (b) last = b.c;
    if (last !== null) out.push(b || { t, o: last, h: last, l: last, c: last, v: 0 });
  }
  return out;
}
// 두 분봉이 같은 날 같은 종목의 값인지: 같은 5분의 종가가 0.5% 안이면 맞은 것, 90% 이상 맞아야 해요.
export function barsAgree(a, b) {
  const m = new Map((b || []).map((x) => [x.t, x]));
  const both = (a || []).filter((x) => m.has(x.t));
  const hit = both.filter((x) => Math.abs(x.c / m.get(x.t).c - 1) <= 0.005).length;
  return { n: both.length, hit, ok: both.length >= 60 && hit / both.length >= 0.9 };
}

/* ---------------- 무엇을 받아야 하나 ---------------- */
// through: 분봉이 있어야 하는 마지막 날(장이 끝나고 오후 4시가 지났으면 오늘까지)
export function fillThrough(now) {
  const d = kst(now), min = d.getUTCHours() * 60 + d.getUTCMinutes(), today = ymdOf(d);
  return min >= 16 * 60 ? today : addYmd(today, -1);
}
export function marketBusy(now) {
  const d = kst(now), min = d.getUTCHours() * 60 + d.getUTCMinutes();
  return isWeekday(ymdOf(d)) && min >= 8 * 60 + 50 && min < 15 * 60 + 45;
}
// 반환: { 종목: ['YYYYMMDD', ...오래된 날부터] }
export function missingDays({ index, holidays, cursor, refDays, now }) {
  const ranges = (index && index.ranges) || {};
  const through = fillThrough(now);
  const oldest = [START_YMD, addYmd(ymdOf(kst(now)), -KEEP_DAYS)].sort()[1];
  const off = new Set((holidays || []).map((d) => d.replace(/-/g, '')));
  // 삼성전자 분봉이 있는 기간은 그 날짜들이 곧 거래일이에요(받아 둔 휴장일 목록은 앞으로의 날짜뿐이라서).
  const ref = new Set(refDays || []), refLast = (refDays || []).slice().sort().pop() || '';
  const days = [];
  for (let d = oldest; d <= through; d = addYmd(d, 1)) if (isWeekday(d) && !off.has(d) && (d > refLast || ref.has(d))) days.push(d);
  const out = {};
  fillSymbols().forEach((sym) => {
    let after = [(ranges[sym] || {}).last || '', (cursor || {})[sym] || ''].sort()[1];
    // 지수 대신 쓰는 ETF는 토스 지수 분봉이 끝나는 날부터만 있으면 돼요(전날 종가가 필요해서 그날을 포함).
    if (sym === INDEX_PROXY_SYMBOL && !after && ranges[INDEX_MIN_SYMBOL] && ranges[INDEX_MIN_SYMBOL].last) after = addYmd(ranges[INDEX_MIN_SYMBOL].last, -1);
    const need = days.filter((d) => d > after);
    if (need.length) out[sym] = need;
  });
  return out;
}

/* ---------------- 실행 ---------------- */
// 시간이 되는 만큼만 채우고 남은 개수를 알려줘요. 여러 번 불러도 안전해요(있는 날은 건너뛰고, 동시에 두 개가 돌지 않아요).
export async function runMinuteFill({ budgetMs = 40000, now = Date.now(), gapMs = BATCH_GAP_MS } = {}) {
  const t0 = Date.now();
  if (marketBusy(now)) return { ok: true, skipped: 'market-open', message: '장중에는 자동매매가 먼저라 쉬어요. 오후 3시 45분 뒤에 받아요.' };
  const got = await kvMGetJson([MIN5_INDEX_KEY, KR_HOLIDAYS_KEY, FILL_STATE_KEY, MIN5_SUM_PREFIX + REFERENCE]);
  if (!got) return { ok: false, error: '저장소를 읽지 못했어요.' };
  const index = got[MIN5_INDEX_KEY] || { months: {}, ranges: {} };
  const st = Object.assign({ cursor: {} }, got[FILL_STATE_KEY] || {});
  st.cursor = Object.assign({}, st.cursor);
  const need = missingDays({
    index, holidays: (got[KR_HOLIDAYS_KEY] || {}).dates, cursor: st.cursor, refDays: Object.keys(got[MIN5_SUM_PREFIX + REFERENCE] || {}), now
  });
  const total = Object.values(need).reduce((s, l) => s + l.length, 0);
  if (!total) return { ok: true, saved: 0, remaining: 0 };
  if ((await kvCommand(['SET', LOCK_KEY, '1', 'NX', 'EX', '70'])) !== 'OK') return { ok: true, skipped: 'busy', remaining: total, message: '이미 받고 있어요. 잠시 뒤 다시 확인해 주세요.' };
  const finish = async (out) => {
    Object.assign(st, { at: Date.now(), ok: out.ok, saved: out.saved || 0, remaining: out.remaining === undefined ? total : out.remaining, error: out.error || null });
    await kvSetJson(FILL_STATE_KEY, st);
    await kvCommand(['DEL', LOCK_KEY]);
    return out;
  };
  try {
    const token = await getKisToken();
    if (!st.verifiedAt) {
      const day = (index.ranges[REFERENCE] || {}).last;
      if (day) {
        const key = MIN5_PREFIX + REFERENCE + ':' + isoOf(day).slice(0, 7);
        const saved = await kvMGetJson([key]);
        const toss = saved && saved[key] && unpackDay(saved[key].days[day]);
        const mine = await fetchKisDay5(token, REFERENCE, day);
        const cmp = barsAgree(mine, toss);
        await sleep(gapMs);
        st.verify = { day, n: cmp.n, hit: cmp.hit };
        if (!cmp.ok) return finish({ ok: false, error: `한국투자증권 분봉이 받아 둔 값과 달라서 채우지 않았어요(${day}: ${cmp.n}개 중 ${cmp.hit}개 일치).`, remaining: total });
      }
      st.verifiedAt = Date.now();
    }
    // 며칠만 밀린 종목(매일 쓰는 것)을 날짜 순서로 먼저, 1년치가 통째로 없는 새 종목은 나중에 받아요.
    const tasks = [];
    Object.keys(need).forEach((sym) => need[sym].forEach((ymd) => tasks.push({ sym, ymd, late: need[sym].length > 40 ? 1 : 0 })));
    tasks.sort((a, b) => a.late - b.late || (a.ymd < b.ymd ? -1 : a.ymd > b.ymd ? 1 : 0));
    const stopped = new Set(), docs = [], seenEmpty = {};
    let saved = 0, failed = 0, done = 0;
    const settled = addYmd(ymdOf(kst(now)), -3); // 사흘 지난 빈 날은 정말 거래가 없던 날로 봐요(다시 묻지 않게)
    for (let i = 0; i < tasks.length && Date.now() - t0 < budgetMs; ) {
      const batch = [];
      while (i < tasks.length && batch.length < PER_BATCH) { const t = tasks[i++]; if (!stopped.has(t.sym)) batch.push(t); }
      if (!batch.length) break;
      const b0 = Date.now();
      const res = await Promise.all(batch.map((t) => fetchKisDay5(token, t.sym, t.ymd)));
      batch.forEach((t, k) => {
        if (stopped.has(t.sym)) return; // 같은 묶음에서 앞 날짜가 실패했으면 뒤 날짜는 버려요
        const bars = res[k];
        if (!bars) { stopped.add(t.sym); failed++; return; }
        done++;
        if (!bars.length) { if (t.ymd <= settled) seenEmpty[t.sym] = t.ymd; return; }
        docs.push({ sym: t.sym, month: isoOf(t.ymd).slice(0, 7), days: { [t.ymd]: packDay(bars, 1) } });
        saved++;
      });
      if (stopped.size >= 10) break; // 여러 종목이 한꺼번에 실패하면 한국투자증권 쪽 문제라 멈춰요
      const wait = gapMs - (Date.now() - b0);
      if (wait > 0) await sleep(wait);
    }
    if (docs.length && (await saveMinuteDocs(docs, { onlyMissing: true })) === null) return finish({ ok: false, error: '받은 분봉을 저장하지 못했어요.', remaining: total });
    Object.assign(st.cursor, seenEmpty);
    const out = { ok: !failed, saved, failed, remaining: total - done };
    if (failed) out.error = `한국투자증권이 ${failed}종목에 응답하지 않았어요. 다음에 이어서 받아요.`;
    return finish(out);
  } catch (e) {
    console.error('_minute-fill.js error:', e);
    return finish({ ok: false, error: e.message === 'NO_KEYS' ? 'KIS 키가 설정되지 않았어요.' : '분봉을 받는 중 오류가 났어요.', remaining: total });
  }
}
