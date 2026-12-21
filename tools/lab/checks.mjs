// 시험대(tools/lab.mjs)의 계산 도구 — 데이터를 읽지 않는 순수 계산만 모아서 tests/lab.test.mjs로 확인해요.
// 왜 따로 두나: 판정 기준(고르게 좋음/한 칸만 튐 등)과 무작위 비교는 시험 결과를 믿을지 정하는 규칙이라, 잘못되면 모든 시험이 틀려요.

// ---- 바꿔 볼 숫자 목록 → 조합 ----
// vary: { 'risk.takeProfitPct': [8, 10, 12], 'rules.maxHoldDays': [7, 10] } → [{ 'risk.takeProfitPct': 8, 'rules.maxHoldDays': 7 }, ...]
export function combos(vary) {
  const keys = Object.keys(vary || {});
  let out = [{}];
  for (const k of keys) {
    const vals = Array.isArray(vary[k]) ? vary[k] : [vary[k]];
    out = out.flatMap((c) => vals.map((v) => Object.assign({}, c, { [k]: v })));
  }
  return out;
}

// 숫자 하나만 정했을 때 "옆 숫자" 두 개(±15%, 같은 자릿수로 반올림). 한 칸만 튀는지 보려고 자동으로 같이 돌려요.
export function neighborsOf(v) {
  if (typeof v !== 'number' || !Number.isFinite(v) || v === 0 || Math.abs(v) >= 100) return [];
  const step = Math.abs(v) >= 10 ? 1 : 0.5;
  const round = (x) => Math.round(x / step) * step;
  const lo = round(v * 0.85), hi = round(v * 1.15);
  return [lo === v ? v - step : lo, hi === v ? v + step : hi];
}

// 조합 목록에서 c의 이웃(한 숫자만 한 칸 다른 조합)
export function gridNeighbors(list, c, vary) {
  const keys = Object.keys(vary || {});
  return list.filter((o) => o !== c && keys.filter((k) => o[k] !== c[k]).length === 1 && keys.every((k) => {
    if (o[k] === c[k]) return true;
    const vals = vary[k], i = vals.indexOf(o[k]), j = vals.indexOf(c[k]);
    return i >= 0 && j >= 0 && Math.abs(i - j) === 1;
  }));
}

// ---- 기간 나누기 ----
// 최근 분봉 기간: 앞쪽 warm일은 지표가 덜 차서 빼고, 마지막 holdout일은 "손대지 않는 기간"으로 따로 둬요.
export function splitRecent(dates, warm, holdout) {
  const usable = dates.slice(warm);
  const cut = Math.max(0, usable.length - holdout);
  const main = usable.slice(0, cut), hold = usable.slice(cut);
  const mid = Math.floor(main.length / 2);
  return { main, hold, front: main.slice(0, mid), back: main.slice(mid) };
}
// 시작 날짜를 조금씩 밀어 보기(같은 끝 날짜)
export function shiftedStarts(main, n, gap) {
  const out = [];
  for (let i = 0; i < n && i * gap < main.length - 20; i++) out.push(main.slice(i * gap));
  return out;
}

// ---- 그해 실제 큰 회사 고르기 ----
// bars: { 종목: [{date, close, volume}] }. 그해(year)가 시작되기 전 마지막 lookback 거래일의 평균 거래대금 상위 n개.
// 그해 이후 값은 보지 않아요(미래를 미리 보지 않게). 그 전 기록이 minDays보다 짧은 종목(막 상장한 곳)은 빼요.
export function yearUniverse(bars, year, n = 50, lookback = 60, minDays = 120) {
  const before = String(year) + '0101';
  const rank = [];
  for (const [sym, rows] of Object.entries(bars)) {
    const past = rows.filter((r) => r.date < before);
    if (past.length < minDays) continue;
    const win = past.slice(-lookback);
    const val = win.reduce((s, r) => s + (r.close || 0) * (r.volume || 0), 0) / win.length;
    if (val > 0) rank.push([sym, val]);
  }
  return rank.sort((a, b) => b[1] - a[1]).slice(0, n).map((x) => x[0]);
}

// ---- 무작위 비교 ----
// 같은 시각에 사서 같은 시각에 팔되 종목만 무작위로 바꾼 결과와 비교해요. 차이가 "종목을 고른 실력"이에요.
// trades: 시뮬레이션의 매매 기록(entryDate, entryT, exitDate, exitT, entryPrice, qty, pnlPct)
// priceAt(sym, date, t, which, trade): 그 시각 가격(which='entry'|'exit'), 없으면 null. trade는 전략의 원래 매매(일봉에서 어디쯤 샀는지 맞출 때)
// universeOf(date): 그날 고를 수 있는 종목들, costPct: 왕복 비용(%)
export function randomBaseline(trades, priceAt, universeOf, costPct, draws = 200, seed = 1) {
  const rnd = mulberry32(seed);
  const own = weighted(trades.map((t) => [t.pnlPct, w(t)]));
  const means = [];
  for (let k = 0; k < draws; k++) {
    const rows = [];
    for (const t of trades) {
      const uni = universeOf(t.entryDate);
      if (!uni || !uni.length) continue;
      for (let tries = 0; tries < 5; tries++) {
        const s = uni[Math.floor(rnd() * uni.length)];
        const a = priceAt(s, t.entryDate, t.entryT, 'entry', t), b = priceAt(s, t.exitDate, t.exitT, 'exit', t);
        if (a && b) { rows.push([(b / a - 1) * 100 - costPct, w(t)]); break; }
      }
    }
    if (rows.length) means.push(weighted(rows));
  }
  if (!means.length || own === null) return null;
  means.sort((a, b) => a - b);
  const below = means.filter((m) => m < own).length;
  const avg = means.reduce((s, x) => s + x, 0) / means.length;
  return { own: r2(own), random: r2(avg), skill: r2(own - avg), percentile: Math.round((below / means.length) * 100), trades: trades.length, draws: means.length };
}
function w(t) { return Math.max(1, (t.entryPrice || 0) * (t.qty || 0)); }
function weighted(rows) {
  const ws = rows.reduce((s, r) => s + r[1], 0);
  return ws ? rows.reduce((s, r) => s + r[0] * r[1], 0) / ws : null;
}
export function mulberry32(a) {
  return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
export function skillLabel(rb) {
  if (!rb || rb.trades < 30) return '매매가 30번보다 적어서 아직 판단 못 해요';
  if (rb.percentile >= 90) return '종목을 잘 골랐어요(무작위 100번 중 ' + rb.percentile + '번보다 나음)';
  if (rb.percentile >= 60) return '조금 나아요(무작위보다 ' + rb.percentile + '% 위) — 우연일 수도 있어요';
  return '아무 종목이나 산 것과 비슷하거나 못해요 — 번 돈은 사는 시점·시장 덕이에요';
}

// ---- 판정 ----
// r: { recent, recentMin, years:{연도:수익}, yearSum } · base: 기준(지금 설정)의 같은 값 · nbs: 이웃 조합들의 결과
export function verdict(r, base, nbs) {
  if (!base || r === base) return '기준(지금 설정)';
  if (!Object.keys(base.years || {}).length) { // 옛날 기록을 안 본 시험
    if (r.recent > base.recent + 0.5) return '최근엔 좋아요(옛날 기록은 안 봄 — 확인 필요)';
    return r.recent < base.recent - 0.5 ? '지금보다 나빠요(최근)' : '지금과 비슷해요(최근)';
  }
  const recentBetter = r.recent > base.recent + 0.5;
  const recentWorse = r.recent < base.recent - 0.5;
  const oldBetter = r.yearSum > base.yearSum + 1;
  const oldWorse = r.yearSum < base.yearSum - 1;
  const years = Object.keys(base.years || {}).filter((y) => (base.years[y] || 0) !== 0 || (r.years[y] || 0) !== 0); // 둘 다 매매가 없던 해는 빼요
  const yearWins = years.filter((y) => (r.years[y] ?? 0) > (base.years[y] ?? 0)).length;
  if (!oldBetter && !recentBetter) return recentWorse || oldWorse ? '지금보다 나빠요' : '지금과 비슷해요';
  if (recentBetter && oldWorse) return '최근에만 좋아요(옛날 기록에선 나빠요)';
  if (oldBetter && recentWorse) return '옛날에만 좋아요(최근엔 나빠요)';
  const good = (n) => n.yearSum >= base.yearSum && n.recent >= base.recent - 1;
  if (nbs && nbs.length && nbs.filter(good).length < Math.ceil(nbs.length / 2)) return '한 칸만 튀어요(옆 숫자는 나빠서 운일 수 있어요)';
  if (years.length && yearWins < Math.ceil(years.length / 2)) return '합계는 좋지만 해마다 고르지 않아요(' + yearWins + '/' + years.length + '년만 나음)';
  return '고르게 좋아요';
}

export const r2 = (x) => Math.round(x * 100) / 100;
