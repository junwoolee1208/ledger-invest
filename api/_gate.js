// /api/_gate.js
// 전략 합격 기준표: "이 정도면 믿어도 된다"를 미리 정해 두고, 켜진 전략이 통과했는지 봐요(며칠 성적만 보고 켜고 끄지 않게).
// _로 시작해서 Vercel 함수 개수에 안 잡혀요. 여기는 계산만 하고, 자료 모으기는 auto-trade-status.js(action=gate-run)가 해요.
// 합격해도 실제 주문으로 바뀌지 않아요. 매매 코드는 이 값을 읽지 않아요.

import { STRATEGY_SINCE } from './_strategies.js';

export const GATE_KEY = 'gate:v1'; // { at, date, rows, index }
export const GATE_FROM = '2026-12-04'; // 지금 구성·숫자로 처음 매매한 날
export const GATE_RULE = { minSells: 30, maxDropPct: 10, maxGapPct: 3 };
const CASH = 10_000_000;
const iso = (ms) => new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(d) + n * 86400000).toISOString().slice(0, 10);
const r1 = (v) => Math.round(v * 10) / 10;
const pct = (v) => (v >= 0 ? '+' : '') + r1(v).toFixed(1) + '%';

// 언제부터 셀지: 켜거나 숫자·방법을 바꾸면 다른 전략이 된 셈이라, 바꾼 다음 날부터 새로 세요.
export function gateSince(id, changes) {
  let since = STRATEGY_SINCE[id] > GATE_FROM ? STRATEGY_SINCE[id] : GATE_FROM, changed = false;
  (changes || []).forEach((c) => {
    if (!c || !c.ts || /-lineup-/.test(String(c.id))) return;
    if (c.strategyId !== id && !(c.strategyId === 'all' && /reset/.test(String(c.id)))) return;
    const d = addDays(iso(c.ts), 1);
    if (d > since) { since = d; changed = true; }
  });
  return { since, changed };
}
// 날짜별 장부(months)에서 확정 손익·판 횟수·가장 크게 빠진 폭
export function realizedSince(months, id, since) {
  const out = { sells: 0, wins: 0, pnl: 0, dropPct: 0 };
  let peak = 0;
  const days = {};
  Object.values(months || {}).forEach((m) => Object.keys(m || {}).forEach((d) => { if (d >= since) days[d] = m[d]; }));
  Object.keys(days).sort().forEach((d) => {
    const r = (days[d].byStrategy || {})[id];
    if (!r) return;
    out.sells += r.sells || 0; out.wins += r.wins || 0; out.pnl += r.krPnl || 0;
    peak = Math.max(peak, out.pnl);
    out.dropPct = Math.max(out.dropPct, (peak - out.pnl) / (CASH + peak) * 100);
  });
  out.pct = out.pnl / CASH * 100;
  return out;
}
// indexRows: [{date:'YYYYMMDD', close}] 코스피200. 세기 시작한 날의 전날 종가부터
export function indexSince(indexRows, since) {
  const ymd = since.replace(/-/g, ''), before = (indexRows || []).filter((r) => r.date < ymd).pop(), last = (indexRows || [])[(indexRows || []).length - 1];
  return before && last && last.date >= ymd ? (last.close / before.close - 1) * 100 : null;
}
// s: { id, name, since, changed, real, market(%), sim(%|null) }
export function judgeGate(s) {
  const R = GATE_RULE, x = s.real, enough = x.sells >= R.minSells, has = x.sells > 0;
  // ok: true 통과 / false 못 미침 / null 아직 모름
  const checks = [
    { id: 'count', label: '판 횟수', ok: enough ? true : null, text: `${x.sells}/${R.minSells}번` },
    { id: 'profit', label: '번 돈', ok: has ? x.pct > 0 : null, text: has ? pct(x.pct) : '—' },
    { id: 'market', label: '시장보다', ok: has && s.market !== null ? x.pct > s.market : null, text: s.market === null ? '—' : `코스피200 ${pct(s.market)}` },
    { id: 'drop', label: '크게 빠진 폭', ok: has ? x.dropPct <= R.maxDropPct : null, text: has ? `-${r1(x.dropPct).toFixed(1)}%` : '—' },
    { id: 'sim', label: '백테스트와 차이', ok: has && typeof s.sim === 'number' ? Math.abs(x.pct - s.sim) <= R.maxGapPct : null, text: typeof s.sim === 'number' ? `${r1(Math.abs(x.pct - s.sim)).toFixed(1)}%p` : '—' }
  ];
  const bad = checks.filter((c) => c.ok === false);
  // 30번이 안 됐으면 우연일 수 있어서 합격·불합격을 말하지 않아요. 다만 크게 빠진 폭은 횟수와 상관없이 바로 불합격이에요.
  const verdict = checks.every((c) => c.ok === true) ? 'pass' : bad.some((c) => c.id === 'drop') || (enough && bad.length) ? 'fail' : 'testing';
  return { id: s.id, name: s.name, since: s.since, changed: s.changed, verdict, checks, sells: x.sells };
}
