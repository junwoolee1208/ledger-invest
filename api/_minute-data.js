// /api/_minute-data.js
// 토스증권 Open API에서 받은 과거 분봉(1분 단위 가격)을 백테스트용으로 줄여 저장·복원하는 공용 코드예요.
// _로 시작해서 Vercel 함수 개수에 안 잡혀요. 이 PC에서 도는 tools/toss-sync.mjs와 서버(backtest.js)가 같이 써요.
//
// 왜 5분 묶음으로 저장하나: 1분봉을 50종목 × 1년치 그대로 두면 저장소 무료 용량과 읽는 시간이 너무 커요.
// 5분 안의 시가·고가·저가·종가를 남기면 하루 가격 4개로 흉내 내던 것보다 훨씬 실제에 가깝고, 크기는 1/5이에요.
//
// 왜 토스에서 받나: 토스 API는 허용 IP(이 PC)에서만 부를 수 있어서, 사이트 서버(Vercel)는 직접 못 불러요.
// 그래서 이 PC가 받아서 사이트의 backtest.js(mode=toss-upload)로 올리고, 백테스트는 저장소에서 읽기만 해요.
// 토스가 멈추면 서버가 한국투자증권에서 빈 날짜를 대신 채워요(_minute-fill.js).

export const MIN5_PREFIX = 'bt:min5:v1:'; // + 종목 + ':' + YYYY-MM → { v:1, sym, month, days: { YYYYMMDD: '압축 문자열' } }
export const MIN5_INDEX_KEY = 'bt:min5:v1:index'; // { updatedAt, months: { 종목: ['2026-10', ...] } }
export const TOSS_META_KEY = 'toss:meta:v1'; // { updatedAt, ranking1mo, warnings, sectorOf }
export const KR_HOLIDAYS_KEY = 'market:kr-holidays'; // { updatedAt, from, to, dates: ['2026-12-25', ...] } — 자동매매가 휴장일에 쉬게
export const INDEX_MIN_SYMBOL = 'KOSPI';
// 지수 분봉의 대역: 코스피200을 따라가는 ETF(KODEX 200). 한국투자증권은 지수의 지난 분봉을 날짜로 안 줘서,
// 토스 지수 분봉이 없는 날은 이 ETF의 등락으로 시장 필터를 계산해요.
export const INDEX_PROXY_SYMBOL = '069500';
export const TOSS_SYNC_STATUS_KEY = 'toss:sync-status'; // { ok, at, cmd, error, ip, hint } — PC의 toss-sync가 성공·실패를 올려요(홈 "지금 할 일"용)
export const HEARTBEAT_KEY = 'autotrade:heartbeat'; // { at, date, idx: 코스피200 값을 받았는지 } — 자동매매 엔진이 장중 10분마다 "살아 있음"을 남겨요 // 시장 필터용 지수(토스는 코스피200 대신 코스피를 줘요)

export const BAR_MIN = 5; // 묶음 크기(분)
export const DAY_START_MIN = 9 * 60; // 09:00
// 장이 한 시간 늦게(10:00) 열리는 날: 새해 첫 거래일(마감은 15:30 그대로)과 수능날. 9시엔 시세가 어제 그대로라 그 값으로 사고팔면 안 돼요(2026-12-28).
// 새해 첫 거래일은 휴장일 목록으로 저절로 찾고, 수능날은 해마다 날짜를 적어요(11월까지 안 적으면 기능 점검표가 알려줘요).
// 수능날은 마감도 16:30으로 늦지만, 자동매매는 평소처럼 15:20까지만 움직여요.
export const LATE_OPEN_MIN = 10 * 60;
export const EXAM_DAYS = [];
export function krOpenMinOf(date, holidays) {
  if (EXAM_DAYS.includes(date)) return LATE_OPEN_MIN;
  if (date.slice(5) > '01-12') return DAY_START_MIN;
  const off = holidays || [];
  for (let t = Date.parse(date.slice(0, 4) + '-01-02T00:00:00Z'); ; t += 86400000) { // 1월 1일은 늘 쉬어요
    const d = new Date(t).toISOString().slice(0, 10), w = new Date(t).getUTCDay();
    if (w >= 1 && w <= 5 && !off.includes(d)) return d === date ? LATE_OPEN_MIN : DAY_START_MIN;
  }
}
export const DAY_END_MIN = 15 * 60 + 30; // 15:30 (장전·장후 시간외는 빼요 — 자동매매는 정규장에서만 해요)

// 엔진이 장중에 직접 받은 코스피200 값 기록(2026-12-22). 백테스트의 시장 필터가 실제 매매와 똑같은 값을 보게 하려고요.
// 왜: 토스 분봉은 코스피200이 아니라 코스피이고, 토스가 끊기면 KODEX 200(ETF)으로 대신하는데, ETF는 지수와 0.2%p쯤 달라서
//     기준선 근처에서 판단이 갈렸어요(2026-12-15 15시: 지수는 -3% 아래라 급락장 반등이 샀는데 ETF는 -2.84%).
// { days: { 'YYYY-MM-DD': { prevClose, open, pts: [[분, 값], ...] } } } — 5분 묶음마다 처음 받은 값 하나(하루 약 78번 저장)
export const INDEX_TAPE_KEY = 'index:tape:v1';
export const TAPE_KEEP_DAYS = 20;
// 새 값을 더한 기록을 돌려줘요. 이 5분 묶음에 이미 값이 있거나 값이 이상하면 null(저장하지 않음).
export function tapeAdd(doc, date, minute, q) {
  if (!q || !(q.price > 0) || typeof q.changePct !== 'number' || minute < DAY_START_MIN || minute >= DAY_END_MIN) return null;
  const old = (doc && doc.days) || {};
  const bucket = DAY_START_MIN + Math.floor((minute - DAY_START_MIN) / BAR_MIN) * BAR_MIN;
  const prev = old[date];
  const lastPt = prev && prev.pts[prev.pts.length - 1];
  if (lastPt && lastPt[0] >= bucket) return null;
  const day = prev
    ? { prevClose: prev.prevClose, open: prev.open || q.open || null, pts: prev.pts.concat([[minute, q.price]]) }
    : { prevClose: Math.round((q.price / (1 + q.changePct / 100)) * 100) / 100, open: q.open || null, pts: [[minute, q.price]] };
  const days = Object.assign({}, old, { [date]: day });
  const keep = Object.keys(days).sort().slice(-TAPE_KEEP_DAYS);
  return { days: Object.fromEntries(keep.map((k) => [k, days[k]])) };
}
// 백테스트용: 그날 기록이 충분하면 (5분 묶음 시작 분, atEnd) → { price, open, changePct }, 아니면 null
export function tapeQuoteFn(day) {
  if (!day || !Array.isArray(day.pts) || day.pts.length < 10 || !(day.prevClose > 0)) return null;
  const pts = day.pts, open = day.open || pts[0][1];
  const q = (price) => ({ price, open, changePct: (price / day.prevClose - 1) * 100 });
  return (t, atEnd) => {
    // 그 5분 묶음이 시작할 때 = 그 묶음에서 엔진이 처음 받은 값(없으면 그 전 값). 끝날 때 = 다음 묶음의 첫 값.
    let i = -1;
    for (let k = 0; k < pts.length && pts[k][0] < t + BAR_MIN; k++) i = k;
    if (i < 0) return q(pts[0][1]);
    if (atEnd && i + 1 < pts.length) return q(pts[i + 1][1]);
    return q(pts[i][1]);
  };
}

const b36 = (n) => Math.round(n).toString(36);
const p36 = (s) => parseInt(s, 36);

// 1분봉 [{ t: 시작 시각(자정부터 분), o, h, l, c, v }] → 5분 묶음 같은 모양. 정규장 밖은 버려요.
export function aggregateTo5(bars1) {
  const out = new Map();
  for (const b of bars1) {
    if (!(b.t >= DAY_START_MIN && b.t < DAY_END_MIN) || !(b.o > 0 && b.h > 0 && b.l > 0 && b.c > 0)) continue;
    const t = DAY_START_MIN + Math.floor((b.t - DAY_START_MIN) / BAR_MIN) * BAR_MIN;
    const x = out.get(t);
    if (!x) out.set(t, { t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v || 0, _first: b.t, _last: b.t });
    else {
      if (b.t < x._first) { x.o = b.o; x._first = b.t; }
      if (b.t >= x._last) { x.c = b.c; x._last = b.t; }
      x.h = Math.max(x.h, b.h); x.l = Math.min(x.l, b.l); x.v += b.v || 0;
    }
  }
  return Array.from(out.values()).sort((a, b) => a.t - b.t).map(({ t, o, h, l, c, v }) => ({ t, o, h, l, c, v }));
}

// 하루치 5분 묶음 → 짧은 문자열. "기준가|칸,시가,고가,저가,종가,거래량;..." (가격은 기준가와의 차이, 36진수)
// 지수(소수점 둘째 자리)도 담을 수 있게 scale(가격×scale을 정수로)을 앞에 붙여요.
export function packDay(bars, scale) {
  if (!bars.length) return '';
  const sc = scale || 1;
  const base = Math.round(bars[0].o * sc);
  const rel = (p) => b36(Math.round(p * sc) - base);
  const body = bars.map((b) => [b36((b.t - DAY_START_MIN) / BAR_MIN), rel(b.o), rel(b.h), rel(b.l), rel(b.c), b36(b.v || 0)].join(',')).join(';');
  return `${sc === 1 ? '' : b36(sc)}~${b36(base)}|${body}`;
}

export function unpackDay(s) {
  if (!s || typeof s !== 'string') return [];
  const bar = s.indexOf('|');
  if (bar < 0) return [];
  const head = s.slice(0, bar).split('~');
  const sc = head[0] ? p36(head[0]) : 1;
  const base = p36(head[1]);
  return s.slice(bar + 1).split(';').filter(Boolean).map((x) => {
    const [t, o, h, l, c, v] = x.split(',').map(p36);
    return { t: DAY_START_MIN + t * BAR_MIN, o: (base + o) / sc, h: (base + h) / sc, l: (base + l) / sc, c: (base + c) / sc, v: v || 0 };
  });
}

// 업로드 받은 값이 우리가 만든 모양인지 확인해요(저장소에 이상한 값이 들어가지 않게).
const PACK_RE = /^[0-9a-z]*~-?[0-9a-z]+\|[0-9a-z,;\-]*$/;
export function validPacked(s) {
  return typeof s === 'string' && s.length < 20000 && PACK_RE.test(s);
}
export function validMonth(m) {
  return typeof m === 'string' && /^\d{4}-(0[1-9]|1[0-2])$/.test(m);
}
export function validYmd(d) {
  return typeof d === 'string' && /^\d{8}$/.test(d);
}

// 기간(YYYYMMDD~YYYYMMDD)에 걸치는 달 목록 ['2026-09', ...]
export function monthsBetween(startYmd, endYmd) {
  const out = [];
  let y = Number(startYmd.slice(0, 4)), m = Number(startYmd.slice(4, 6));
  const ey = Number(endYmd.slice(0, 4)), em = Number(endYmd.slice(4, 6));
  for (let guard = 0; guard < 60 && (y < ey || (y === ey && m <= em)); guard++) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    m++; if (m > 12) { m = 1; y++; }
  }
  return out;
}

// 저장소에서 읽은 달 단위 값들 → 백테스트가 쓰는 조회기. 압축은 필요할 때만 풀어요(쓰지 않는 날은 풀지 않게).
// docs: [{ sym, days: { YYYYMMDD: '압축 문자열' } }]
export function minuteAccessor(docs) {
  const raw = new Map(), memo = new Map();
  for (const d of docs || []) {
    if (!d || !d.sym || !d.days) continue;
    for (const ymd of Object.keys(d.days)) raw.set(d.sym + '|' + ymd, d.days[ymd]);
  }
  return {
    size: raw.size,
    has: (sym, ymd) => raw.has(sym + '|' + ymd),
    get(sym, ymd) {
      const k = sym + '|' + ymd;
      if (memo.has(k)) return memo.get(k);
      const s = raw.get(k);
      const v = s ? unpackDay(s) : null;
      memo.set(k, v);
      return v;
    }
  };
}

// 데이터 점검용 하루 요약: + 종목 → { YYYYMMDD: [시가, 고가, 저가, 종가, 5분 묶음 수] } (올릴 때 서버가 계산해 둬요)
export const MIN5_SUM_PREFIX = 'bt:min5:v1:sum:';
export function daySummary(packed) {
  const bars = unpackDay(packed);
  if (!bars.length) return null;
  let h = -Infinity, l = Infinity;
  bars.forEach((b) => { if (b.h > h) h = b.h; if (b.l < l) l = b.l; });
  return [bars[0].o, h, l, bars[bars.length - 1].c, bars.length];
}
