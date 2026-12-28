// 시험대의 일꾼: 과거 가격을 한 번 준비해 두고, 받은 조합을 하나씩 계산해 결과를 돌려줘요(여러 개가 동시에 돌아요).
import { parentPort, workerData } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { loadRecent, loadDailyBars, withK200Trend } from './data.mjs';
import { splitRecent, shiftedStarts, yearUniverse, randomBaseline, r2 } from './checks.mjs';

const { spec } = workerData;
// spec.api: 규칙을 고친 사본 폴더(없는 규칙을 시험할 때). 없으면 진짜 api 폴더.
const API = spec.api ? pathToFileURL(path.resolve(spec.api)).href.replace(/\/?$/, '/') : new URL('../../api/', import.meta.url).href;
const S = await import(API + '_strategy-sim.js');
const E = await import(API + '_entryrules.js');
const MT = await import(API + '_methods.js');
const CO = await import(API + '_costs.js');
const CY = await import(API + '_cycle.js');
const U = await import(API + '_universe.js');
const BR = await import(API + '_bear.js');
const FIXED = U.FIXED_UNIVERSE.map((u) => u.symbol);
const COST = CO.buyCostPct(CO.DEFAULT_COSTS, 'KR') + CO.sellCostPct(CO.DEFAULT_COSTS, 'KR');
const id = spec.strategy;

// ---- 데이터 준비(한 번) ----
let R = null, D = null;
if (!spec.noRecent) {
  const x = await loadRecent({ offline: true });
  const data = withK200Trend(S.prepareData(x.bars, x.idx), x.trendRows, BR.bearTrendSeries);
  data.minute = { size: 1, has: (s, d) => !!(x.min[s] && x.min[s][d]), get: (s, d) => (x.min[s] && x.min[s][d]) || null };
  R = { data, min: x.min, parts: splitRecent(data.allDates, spec.warm, spec.holdout) };
}
if (!spec.noOld) {
  const cache = await loadDailyBars({ wide: spec.universe === 'yearly', offline: true });
  const pick = (syms) => { const b = {}; syms.forEach((s) => { if (cache.bars[s]) b[s] = cache.bars[s]; }); return b; };
  const fixedSyms = FIXED.concat([U.INVERSE_ETF.symbol]);
  D = { fixed: S.prepareData(pick(fixedSyms), cache.bars.IDX) };
  if (spec.universe === 'yearly') {
    const wide = Object.keys(cache.bars).filter((s) => s !== 'IDX');
    D.wide = S.prepareData(pick(wide), cache.bars.IDX);
    D.uniByYear = {};
    for (const y of spec.years.map((x) => x[0].slice(0, 4))) D.uniByYear[y] = yearUniverse(pick(wide), Number(y));
  }
}

// ---- 조합 적용 ----
const RULES = E.STRATEGY_RULES[id] ? E.STRATEGY_RULES[id] : null;
const keepRules = RULES ? JSON.parse(JSON.stringify(RULES)) : null;
const modCache = {};
async function apply(combo) {
  if (RULES) { Object.keys(RULES).forEach((k) => delete RULES[k]); Object.assign(RULES, JSON.parse(JSON.stringify(keepRules))); }
  const opts = { riskOverrides: { [id]: {} } };
  let method = null;
  for (const [key, v] of Object.entries(combo)) {
    const [head, ...rest] = key.split('.');
    if (head === 'risk') opts.riskOverrides[id][rest.join('.')] = v;
    else if (head === 'rules') { if (!RULES) throw new Error(id + '은 규칙(STRATEGY_RULES)이 없어요'); setPath(RULES, rest, v); }
    else if (head === 'opts') setPath(opts, rest, v);
    else if (head === 'method') { method = method || JSON.parse(JSON.stringify(MT.methodOf(id))); if (rest.length) setPath(method, rest, v); else method = v; }
    else if (head.startsWith('mod:')) { // mod:_bear.AVG_REST.hotVsMaPct=15 — 다른 규칙 파일의 숫자
      const file = head.slice(4);
      const m = modCache[file] = modCache[file] || await import(API + file + '.js');
      const [exp, ...p] = rest;
      if (!m[exp] || typeof m[exp] !== 'object') throw new Error(`${file}.js에 ${exp}가 없어요`);
      setPath(m[exp], p, v);
    } else throw new Error('모르는 이름: ' + key + ' (risk. / rules. / method. / opts. / mod:파일. 로 시작해야 해요)');
  }
  if (method) opts.method = MT.normalizeMethod(method, MT.methodOf(id));
  return opts;
}
function setPath(o, p, v) { let x = o; for (let i = 0; i < p.length - 1; i++) x = x[p[i]] = x[p[i]] || {}; x[p[p.length - 1]] = v; }
// mod: 로 바꾼 값은 조합마다 원래대로 돌려놔야 해서, 처음 값을 기억해 둬요
const modSnap = {};
async function snapMods(combo) {
  for (const key of Object.keys(combo)) if (key.startsWith('mod:')) {
    const [head, exp] = key.split('.');
    const file = head.slice(4);
    const m = modCache[file] = modCache[file] || await import(API + file + '.js');
    if (!modSnap[file + '.' + exp]) modSnap[file + '.' + exp] = JSON.parse(JSON.stringify(m[exp]));
  }
}
async function restoreMods() {
  for (const [k, v] of Object.entries(modSnap)) {
    const [file, exp] = k.split('.');
    const o = modCache[file][exp];
    Object.keys(o).forEach((x) => delete o[x]); Object.assign(o, JSON.parse(JSON.stringify(v)));
  }
}

// ---- 계산 ----
const run = (data, dates, opts, mode, extra) => S.simulateStrategy(id, data, dates, Object.assign({ startingCash: 1e7, pathMode: mode, fill: 'pct' }, opts, extra || {}));
const both = (data, dates, opts, extra) => {
  const a = run(data, dates, opts, 'conservative', extra), b = run(data, dates, opts, 'optimistic', extra);
  return a.totalReturnPct <= b.totalReturnPct ? { low: a, high: b } : { low: b, high: a };
};
const plans = {};
const planOf = (key, data) => (id === 'evolved' ? (plans[key] = plans[key] || CY.cyclePlan(data)) : null);
const sum = (x) => ({ pct: x.totalReturnPct, dd: x.maxDrawdownPct, sells: x.sells, win: x.winRate, skipped: !!x.skipped });

// 5분봉 가격: 그 시각(분)에 열린 묶음의 시가(산 때) / 그 묶음의 종가(판 때). 시각을 모르면 그날 첫 시가·마지막 종가.
function minutePrice(min) {
  return (s, date, t, which) => {
    const bars = min[s] && min[s][date];
    if (!bars || !bars.length) return null;
    if (t === null || t === undefined) return which === 'entry' ? bars[0].o : bars[bars.length - 1].c;
    let b = bars[0];
    for (const x of bars) { if (x.t <= t) b = x; else break; }
    return which === 'entry' ? b.o : b.c;
  };
}
// 일봉 가격: 전략이 그날 시가에 샀으면 무작위 종목도 시가, 종가면 종가, 그 사이면 가운데 값(하루 안 시각을 모르니까)
function baselineDaily(data, trades, universeOf) {
  const where = (t, d, p) => {
    const b = data.maps[t.symbol] && data.maps[t.symbol].get(d);
    if (!b) return 'mid';
    return Math.abs(p / b.open - 1) < 0.002 ? 'open' : Math.abs(p / b.close - 1) < 0.002 ? 'close' : 'mid';
  };
  const priceAt = (s, date, _t, which, t) => {
    const b = data.maps[s] && data.maps[s].get(date);
    if (!b) return null;
    const w = which === 'entry' ? where(t, t.entryDate, t.entryPrice) : where(t, t.exitDate, t.exitPrice);
    return w === 'open' ? b.open : w === 'close' ? b.close : (b.open + b.close) / 2;
  };
  return randomBaseline(trades, priceAt, universeOf, COST, spec.random, 7);
}

async function evaluate(combo) {
  await snapMods(combo);
  const opts = await apply(combo);
  const out = { combo };
  try {
    if (R) {
      const p = R.parts, ev = { evolvedPlan: planOf('recent', R.data) };
      const full = both(R.data, p.main, opts, Object.assign({ keepTrades: 'all' }, ev));
      const shifts = shiftedStarts(p.main, spec.shifts, 6).slice(1).map((ds) => run(R.data, ds, opts, 'conservative', ev).totalReturnPct);
      const all = [full.low.totalReturnPct].concat(shifts);
      out.recent = {
        full: sum(full.low), high: full.high.totalReturnPct,
        front: run(R.data, p.front, opts, 'conservative', ev).totalReturnPct,
        back: run(R.data, p.back, opts, 'conservative', ev).totalReturnPct,
        shiftMean: r2(all.reduce((a, b) => a + b, 0) / all.length), shiftMin: Math.min(...all),
        bySide: full.low.bySide || null
      };
      const trades = (full.low.trades || []).filter((t) => t.exitDate);
      out.recent.random = spec.random ? randomBaseline(trades, minutePrice(R.min), () => FIXED, COST, spec.random, 3) : null;
      if (spec.final && p.hold.length) out.hold = sum(both(R.data, p.hold, opts, ev).low);
    }
    if (D) {
      const ev = { evolvedPlan: planOf('daily', D.fixed) };
      out.years = {}; out.yearsHigh = {}; out.yearsN = {};
      for (const [a, b] of spec.years) {
        const ds = D.fixed.allDates.filter((d) => d >= a && d <= b);
        const x = both(D.fixed, ds, opts, ev);
        out.years[a.slice(0, 4)] = x.low.totalReturnPct; out.yearsHigh[a.slice(0, 4)] = x.high.totalReturnPct; out.yearsN[a.slice(0, 4)] = x.low.sells || 0;
      }
      const first = spec.years[0][0], last = spec.years[spec.years.length - 1][1];
      const whole = run(D.fixed, D.fixed.allDates.filter((d) => d >= first && d <= last), opts, 'conservative', Object.assign({ keepTrades: 'all' }, ev));
      out.old = sum(whole);
      out.old.random = spec.random ? baselineDaily(D.fixed, (whole.trades || []).filter((t) => t.exitDate), () => FIXED) : null;
      if (D.wide) {
        if (id === 'evolved') out.yearly = { unsupported: '진화형은 업종·성적표가 고정 50종목으로 만들어져서 그해 종목 시험을 못 해요' };
        else {
          out.yearly = { years: {} };
          for (const [a, b] of spec.years) {
            const y = a.slice(0, 4), uni = D.uniByYear[y];
            const ds = D.wide.allDates.filter((d) => d >= a && d <= b);
            out.yearly.years[y] = run(D.wide, ds, opts, 'conservative', { universeOf: () => uni }).totalReturnPct;
          }
          const ds = D.wide.allDates.filter((d) => d >= first && d <= last);
          const w = run(D.wide, ds, opts, 'conservative', { keepTrades: 'all', universeOf: (d) => D.uniByYear[d.slice(0, 4)] || [] });
          out.yearly.random = spec.random ? baselineDaily(D.wide, (w.trades || []).filter((t) => t.exitDate), (d) => D.uniByYear[d.slice(0, 4)] || []) : null;
          out.yearly.newNames = Object.fromEntries(Object.entries(D.uniByYear).map(([y, u]) => [y, u.filter((s) => !FIXED.includes(s)).length]));
        }
      }
    }
  } finally { await restoreMods(); }
  return out;
}

parentPort.on('message', async (msg) => {
  try { parentPort.postMessage({ i: msg.i, res: await evaluate(msg.combo) }); }
  catch (e) { parentPort.postMessage({ i: msg.i, error: String(e && e.stack || e) }); }
});
parentPort.postMessage({ ready: true });
