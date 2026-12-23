// /api/_newhigh.js
// 52주 신고가 전략(2026-12-23 사용자 요청): 1년 동안 가장 높던 값을 넘어선 종목을 사서, 20일 평균 아래로 내려오면 팔아요. 가상계좌만 써요.
// _로 시작해서 Vercel 함수 개수에 안 잡혀요. 밤의 종목 정하기(backtest.js mode=newhigh)·자동매매·백테스트가 모두 이 함수를 써요.
//
// 왜 이 규칙인가: 공개된 투자법 24가지를 같은 조건으로 시험했을 때 이것만 앞·뒤 기간 모두, 그리고 옆 숫자(60~245일, 10~60일 평균, 5~15종목)에서도 고르게 벌었어요.
// 열 번 중 여섯은 작게 잃고 네 번 크게 버는 방식이라, 익절을 두거나 손절을 -8·-15%로 좁히면 오히려 나빠졌어요.
// 왜 고정 50종목이 아닌가: 지금의 큰 회사로 예전을 시험하면 성적이 부풀어요. 그래서 이 전략만 해마다 "그 전까지 거래가 많던 50종목"(_newhigh-pool.js)을 써요.
import { NEW_HIGH_POOL } from './_newhigh-pool.js';
import { FIXED_UNIVERSE } from './_universe.js';

export const NEW_HIGH = {
  highDays: 245, // 직전 245거래일(약 1년)의 장중 최고가를 종가로 넘으면 신고가
  maDays: 20, // 종가가 20일 평균 아래로 내려오면 다음 날 아침에 팔기
  rankDays: 60, // 살 종목이 많으면 최근 60일 동안 많이 오른 것부터
  buyUntilMin: 10 * 60, // 장 시작에 사는 걸로 시험해서, 10시가 지나면 그날은 새로 사지 않아요
  maxChangePct: 29 // 상한가 근처는 실제로 살 수 없어요
};
export const NEW_HIGH_KEY = 'autotrade:newhigh:plan'; // { date: 이 목록을 쓸 거래일, asOf, pool, buys, below, missing }

// 그날 쓸 50종목. 새해 목록이 아직 없으면 가장 최근 목록을 써요(점검표가 1월 중순부터 알려요).
export function newHighPool(ymd, pool = NEW_HIGH_POOL) {
  const ok = Object.keys(pool.years).filter((y) => y <= ymd.slice(0, 4)).sort();
  return ok.length ? pool.years[ok[ok.length - 1]] : [];
}
export const newHighPoolYears = () => Object.keys(NEW_HIGH_POOL.years);
export function newHighName(symbol) {
  const u = FIXED_UNIVERSE.find((x) => x.symbol === symbol);
  return u ? u.name : NEW_HIGH_POOL.names[symbol] || symbol;
}

// rows(오래된 날부터)의 i번째 날 종가까지 본 상태. 기록이 1년보다 짧으면 신고가를 알 수 없어 사지 않아요.
export function newHighState(rows, i) {
  const R = NEW_HIGH, c = (k) => rows[k].close;
  if (i < R.maDays - 1) return null;
  let sum = 0;
  for (let k = i - R.maDays + 1; k <= i; k++) sum += c(k);
  let top = Infinity;
  if (i >= R.highDays) { top = 0; for (let k = i - R.highDays; k < i; k++) top = Math.max(top, rows[k].high || c(k)); }
  return { below: c(i) < sum / R.maDays, isHigh: c(i) > top, score: i >= R.rankDays ? c(i) / c(i - R.rankDays) - 1 : 0 };
}

// 마지막 거래일(asOf) 종가까지 보고 다음 거래일(next)에 할 일을 정해요. 날짜는 YYYYMMDD.
// buys: 살 종목(많이 오른 순), below: 들고 있으면 팔 종목, missing: 그날 값이 없어 판단하지 못한 종목(들고 있어도 그대로 둬요)
export function newHighPlan(bars, asOf, next, indexOf) {
  const pool = newHighPool(next), buys = [], below = [], missing = [];
  pool.forEach((symbol) => {
    const rows = bars[symbol] || [], i = indexOf ? indexOf(symbol, asOf) : rows.findIndex((r) => r.date === asOf);
    const s = i >= 0 ? newHighState(rows, i) : null;
    if (!s) { missing.push(symbol); return; }
    if (s.below) below.push(symbol);
    else if (s.isHigh) buys.push({ symbol, up: Math.round(s.score * 1000) / 10 });
  });
  buys.sort((a, b) => b.up - a.up);
  return { pool, buys, below, missing };
}

// 지금 사도 되는지(살 종목은 목록으로 이미 정해져 있어요)
export const newHighSignal = (q, minutes) => q.changePct < NEW_HIGH.maxChangePct && (typeof minutes !== 'number' || minutes < NEW_HIGH.buyUntilMin);
// 들고 있는 종목을 오늘 팔지: 20일 평균 아래로 내려왔거나, 새해에 목록에서 빠졌을 때. 오늘 날짜의 목록이 없으면 팔지 않고 기다려요.
export const newHighShouldExit = (plan, symbol) => !!plan && (plan.below.includes(symbol) || !plan.pool.includes(symbol));

// 백테스트용: 날짜 → 그날 할 일
export function newHighPlans(bars, allDates) {
  const at = {}, out = new Map();
  Object.keys(bars).forEach((s) => { at[s] = new Map(bars[s].map((r, i) => [r.date, i])); });
  const indexOf = (s, d) => { const i = at[s] && at[s].get(d); return i === undefined ? -1 : i; };
  for (let i = 1; i < allDates.length; i++) out.set(allDates[i], newHighPlan(bars, allDates[i - 1], allDates[i], indexOf));
  return out;
}
