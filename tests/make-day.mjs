// 시험용 하루 만들기: 평평한 60거래일 뒤, 마지막 날의 5분 가격을 종목·지수별로 직접 정해요.
// paths: { 종목 번호(FIXED_UNIVERSE 순서): (분)=>가격, idx: (분)=>지수 }
import { prepareData } from '../api/_strategy-sim.js';
import { FIXED_UNIVERSE } from '../api/_universe.js';

export const symOf = (i) => FIXED_UNIVERSE[i].symbol;
const DATES = [];
for (let t = Date.parse('2026-06-01'); DATES.length < 62; t += 86400000) {
  const d = new Date(t);
  if (d.getUTCDay() % 6) DATES.push(d.toISOString().slice(0, 10).replace(/-/g, ''));
}
export function makeDay(paths, { base = 100, regime = 'sideways-calm', noIdx = false } = {}) {
  const day = DATES[61], prev = DATES[60], bars = {}, min = {};
  const bar = (t, p) => { const o = p(t), c = p(t + 5); return { t, o, h: Math.max(o, c), l: Math.min(o, c), c, v: 1e6 }; };
  const full = (p) => { const b = []; for (let t = 540; t < 930; t += 5) b.push(bar(t, p)); return b; };
  FIXED_UNIVERSE.forEach((u, i) => {
    const p = paths[i] || (() => base);
    bars[u.symbol] = DATES.map((date, k) => {
      const w = k === 60 ? base : base * (k % 2 ? 1.003 : 0.999);
      return k < 61 ? { date, open: w, high: w * 1.005, low: w * 0.995, close: w, volume: 1e6 } : { date, open: p(540), high: base * 10, low: base / 100, close: p(925), volume: 1e6 };
    });
    min[u.symbol + '|' + day] = full(p);
  });
  if (!noIdx) min['069500|' + day] = full(paths.idx || ((t) => 100 + (t - 540) / 1000));
  min['069500|' + prev] = [bar(925, () => 100)];
  const data = prepareData(bars, DATES.map((date) => ({ date, open: 100, high: 100, low: 100, close: 100 })));
  DATES.forEach((d) => data.regimeByDate.set(d, regime));
  data.minute = { size: 1, has: (s, d) => !!min[s + '|' + d], get: (s, d) => min[s + '|' + d] || null };
  return { data, day };
}
