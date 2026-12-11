// /api/_signalscore.js
// 시그널 성적표: AI의 호재·악재 판단과 외국인·기관 매매가 실제로 맞았는지, 산 종목만이 아니라 50종목 전부를 매일 채점해요.
// _로 시작해서 Vercel 함수 개수에 안 잡혀요. 장 마감 뒤 하루 한 번(action=daily-close) 돌고 AI를 부르지 않아요.
//
// 채점 방법: 판단한 날의 종가에서 1·3·5거래일 뒤 종가까지의 등락을 봐요.
//   - "맞음"은 그냥 오른 게 아니라 50종목 평균보다 더 오른(호재)·덜 오른(악재) 경우예요. 시장이 다 같이 오른 날 호재가 전부 맞은 것처럼 보이지 않게요.
//   - 같은 소식을 며칠 동안 여러 번 세지 않게, AI가 그날 새로 판단한 것만 호재·악재로 세요. 외국인·기관 매매는 날마다 바뀌어서 매일 세요.

import { SIGNAL_RULE, flowTone } from './_signals.js';

export const JOURNAL_KEY = 'signals:journal'; // { days: { 'YYYY-MM-DD': { 종목: [AI점수|null, 수급(1·0·-1)|null, 평균 대비[1·3·5일], 실제 등락[1·3·5일]] } } }
export const SIGNAL_SCORE_KEY = 'signals:score'; // 화면용 요약(작아서 홈이 읽기 가벼워요)
export const HORIZONS = [1, 3, 5];
const KEEP_DAYS = 120;
const MIN_N = 30; // 이만큼 쌓이기 전에는 "맞다·틀리다"를 말하지 않아요

const iso = (ms) => new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10);
const r2 = (v) => Math.round(v * 100) / 100;
const flowSide = (flow) => { const t = flow ? flowTone(flow) : null; return !t ? null : /^buy/.test(t) ? 1 : /^sell/.test(t) ? -1 : 0; };

// 오늘 판단을 일지에 적어요. signals: signals:v1의 bySymbol
export function recordDay(journal, bySymbol, symbols, today) {
  const days = Object.assign({}, (journal && journal.days) || {});
  const put = (day, sym, score, flow) => {
    const d = days[day] = Object.assign({}, days[day] || {});
    const old = d[sym] || [null, null, [], []];
    d[sym] = [score === null ? old[0] : score, flow === null ? old[1] : flow, old[2], old[3]];
  };
  symbols.forEach((sym) => {
    const s = (bySymbol || {})[sym];
    if (!s) return;
    put(today, sym, null, flowSide(s.flow));
    // 판단한 날에 적어요(며칠 전 판단이 남아 있으면 그날 것으로). 이미 적힌 날은 그날 마지막 판단으로 바꿔요.
    if (s.scoredAt && typeof s.score === 'number') { const day = iso(s.scoredAt); if (day <= today) put(day, sym, s.score, null); }
  });
  const keep = Object.keys(days).sort().slice(-KEEP_DAYS);
  return { days: Object.fromEntries(keep.map((d) => [d, days[d]])) };
}

// 그 뒤 종가가 생긴 칸을 채워요. bars: { 종목: [{date:'YYYYMMDD', close}] } (수정주가, 날짜순)
export function gradeDays(journal, bars) {
  const syms = Object.keys(bars), at = {};
  syms.forEach((s) => { at[s] = new Map(bars[s].map((b, i) => [b.date, i])); });
  const ret = (s, ymd, n) => {
    const i = at[s] ? at[s].get(ymd) : undefined;
    if (i === undefined || !bars[s][i + n] || !bars[s][i].close || !bars[s][i + n].close) return null;
    return (bars[s][i + n].close / bars[s][i].close - 1) * 100;
  };
  Object.keys(journal.days).forEach((day) => {
    const row = journal.days[day], ymd = day.replace(/-/g, '');
    HORIZONS.forEach((n, k) => {
      const todo = Object.keys(row).filter((s) => typeof row[s][3][k] !== 'number');
      if (!todo.length) return;
      const all = syms.map((s) => ret(s, ymd, n)).filter((v) => v !== null);
      if (all.length < syms.length * 0.8 || !all.length) return; // 평균을 낼 만큼 값이 모였을 때만
      const avg = all.reduce((a, b) => a + b, 0) / all.length;
      todo.forEach((s) => { const v = ret(s, ymd, n); if (v !== null) { row[s][2][k] = r2(v - avg); row[s][3][k] = r2(v); } });
    });
  });
  return journal;
}

// 요약: 묶음(호재·악재·외국인기관 매수·매도)마다 1·3·5일 뒤 성적
export function scoreJournal(journal, now) {
  const groups = { good: [], bad: [], buy: [], sell: [] };
  const days = Object.keys((journal && journal.days) || {}).sort();
  days.forEach((d) => Object.values(journal.days[d]).forEach((e) => {
    if (typeof e[0] === 'number') { if (e[0] >= SIGNAL_RULE.goodScore) groups.good.push(e); else if (e[0] <= SIGNAL_RULE.badScore) groups.bad.push(e); }
    if (e[1] === 1) groups.buy.push(e); else if (e[1] === -1) groups.sell.push(e);
  }));
  const out = {};
  Object.keys(groups).forEach((g) => {
    const dir = g === 'good' || g === 'buy' ? 1 : -1;
    const by = HORIZONS.map((n, k) => {
      const l = groups[g].filter((e) => typeof e[2][k] === 'number');
      const avg = (i) => (l.length ? r2(l.reduce((s, e) => s + e[i][k], 0) / l.length) : null);
      return { days: n, n: l.length, hit: l.filter((e) => e[2][k] * dir > 0).length, vsAvg: avg(2), raw: avg(3) };
    });
    const m = by[1]; // 대표는 3거래일 뒤
    out[g] = { total: groups[g].length, by, verdict: m.n < MIN_N ? 'counting' : m.hit / m.n >= 0.55 && m.vsAvg * dir > 0 ? 'good' : m.hit / m.n <= 0.45 && m.vsAvg * dir < 0 ? 'opposite' : 'luck' };
  });
  return { at: now, from: days[0] || null, days: days.length, minN: MIN_N, groups: out };
}
