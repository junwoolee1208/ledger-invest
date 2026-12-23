// 52주 신고가(api/_newhigh.js): 규칙 계산과 밤에 종목을 정하는 일(backtest.js mode=newhigh)을 확인해요. 인터넷은 쓰지 않아요.
import test from 'node:test';
import assert from 'node:assert/strict';
Object.assign(process.env, { KV_REST_API_URL: 'http://kv.test', KV_REST_API_TOKEN: 't', KIS_APP_KEY: 't', KIS_APP_SECRET: 't' });

const store = new Map(), days = [];
for (let t = Date.UTC(2025, 9, 1); t <= Date.UTC(2026, 11, 23); t += 86400000) if (new Date(t).getUTCDay() % 6) days.push(new Date(t).toISOString().slice(0, 10).replace(/-/g, ''));
let clock = 0, daily = 0, broken = new Set(), closeOf = () => 100;
Date.now = () => clock;
const J = (o) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith('http://kv.test')) {
    const c = JSON.parse(opts.body);
    if (c[0] === 'GET') return J({ result: store.get(c[1]) ?? null });
    if (c[0] === 'MGET') return J({ result: c.slice(1).map((k) => store.get(k) ?? null) });
    if (c[0] === 'SET') { if (c.includes('NX') && store.has(c[1])) return J({ result: null }); store.set(c[1], c[2]); return J({ result: 'OK' }); }
    return J({ result: null });
  }
  if (u.includes('/oauth2/')) return J({ access_token: 'tok', expires_in: 86400 });
  if (u.includes('inquire-daily-itemchartprice')) {
    daily++;
    const q = new URL(u).searchParams, s = q.get('FID_INPUT_ISCD');
    if (broken.has(s)) return J({ rt_cd: '1' });
    const list = days.filter((d) => d >= q.get('FID_INPUT_DATE_1') && d <= q.get('FID_INPUT_DATE_2')).slice(-100).reverse();
    return J({ rt_cd: '0', output2: list.map((d) => { const p = String(closeOf(s, d)); return { stck_bsop_date: d, stck_oprc: p, stck_hgpr: p, stck_lwpr: p, stck_clpr: p, acml_vol: '10' }; }) });
  }
  return J({});
};
const { NEW_HIGH, NEW_HIGH_KEY, newHighName, newHighPlans, newHighPool, newHighShouldExit, newHighSignal, newHighState } = await import('../api/_newhigh.js');
const { default: backtest } = await import('../api/backtest.js');
const { prepareData, simulateStrategy } = await import('../api/_strategy-sim.js');
const { checkStored } = await import('../api/_healthcheck.js');
const { LINEUP_VERSION } = await import('../api/_strategies.js');
const POOL = newHighPool('20261224'), [UP, DOWN] = POOL;
const rowsOf = (n, f) => Array.from({ length: n }, (_, i) => ({ date: days[i], open: f(i), high: f(i), low: f(i), close: f(i), volume: 1 }));

test('신고가·20일 평균을 그날 종가까지만 보고 판단한다', () => {
  const n = NEW_HIGH.highDays + 1, flat = rowsOf(n, (i) => (i === n - 1 ? 101 : 100));
  assert.equal(newHighState(flat, n - 1).isHigh, true);
  assert.equal(newHighState(flat.slice(1), n - 2).isHigh, false); // 1년 기록이 안 되면 사지 않아요
  flat[3].high = 102; // 장중 최고가를 넘어야 해요
  assert.equal(newHighState(flat, n - 1).isHigh, false);
  assert.equal(newHighState(rowsOf(30, (i) => 100 - i), 29).below, true);
  const more = flat.concat(rowsOf(1, () => 1)); // 뒤의 값이 바뀌어도 그날 판단은 같아요
  assert.deepEqual(newHighState(more, n - 1), newHighState(flat, n - 1));
});

test('해마다 50종목이고, 새해 목록이 없으면 가장 최근 것을 쓴다', () => {
  for (const y of ['2018', '2026', '2027']) { const p = newHighPool(y + '0105'); assert.equal(new Set(p).size, 50); p.forEach((s) => assert.notEqual(newHighName(s), s)); }
  assert.deepEqual(newHighPool('20350105'), newHighPool('20270105'));
  assert.equal(newHighShouldExit(null, UP), false);
  assert.equal(newHighSignal({ changePct: 29.5 }, 541), false);
});

async function decide(at) {
  clock = Date.parse(at + ':00+09:00');
  let code = 200, out;
  const res = { status: (c) => { code = c; return res; }, json: (o) => { out = o; return res; }, setHeader() {} };
  await backtest({ query: { mode: 'newhigh' }, headers: {}, method: 'GET' }, res);
  return { code, out, plan: JSON.parse(store.get(NEW_HIGH_KEY) || 'null') };
}
test('밤에 다음 거래일 할 일을 정하고, 정한 뒤엔 다시 받지 않는다', async () => {
  store.set('market:kr-holidays', JSON.stringify({ dates: ['2026-12-25'] }));
  closeOf = (s, d) => (s === UP && d === '20261223' ? 120 : s === DOWN && d === '20261223' ? 90 : 100);
  assert.equal((await decide('2026-12-23T15:40')).code, 409); // 종가가 확정되기 전
  const r = await decide('2026-12-23T20:05');
  assert.equal(r.code, 200, JSON.stringify(r.out));
  assert.equal(r.plan.date, '2026-12-24');
  assert.deepEqual(r.plan.buys.map((b) => b.symbol), [UP]);
  assert.deepEqual(r.plan.below, [DOWN]);
  const n = daily;
  await decide('2026-12-23T23:05');
  assert.equal(daily, n);
});
test('가격을 많이 못 받으면 정하지 않는다', async () => {
  store.clear(); broken = new Set(POOL.slice(0, 10));
  const r = await decide('2026-12-23T20:05');
  assert.equal(r.code, 503); assert.equal(r.plan, null);
  broken = new Set();
});

test('백테스트: 목록대로 아침에 사고, 평균 아래로 내려온 다음 날 아침에 판다. 목록이 없으면 계산하지 않는다', () => {
  const n = 262, bars = { [UP]: rowsOf(n, (i) => (i < 250 ? 1000 : i < 256 ? 1100 : 900)) }, data = prepareData(bars, rowsOf(n, () => 100)), dates = data.allDates.slice(245);
  const r = simulateStrategy('new-high', data, dates, { newHighPlan: newHighPlans(bars, data.allDates), keepTrades: 'all', recordBuys: true });
  assert.deepEqual(r.buyLog.map((b) => b.date), [days[251]]);
  assert.deepEqual(r.trades.map((t) => [t.side, t.exitDate]), [['SIGNAL_EXIT', days[257]]]);
  assert.ok(simulateStrategy('new-high', data, dates, {}).skipped);
});

test('점검표: 저녁에 종목을 못 정했으면 알린다', () => {
  const item = (plan, at) => checkStored({ 'autotrade:config': { enabled: true, lineup: LINEUP_VERSION, strategies: {} }, [NEW_HIGH_KEY]: plan }, { totalUsd: 0, byFeature: {} }, {}, Date.parse(at + ':00+09:00')).find((x) => x.id === 'newhigh').status;
  const plan = (date) => ({ date, pool: POOL, buys: [], below: [], missing: [] });
  assert.equal(item(null, '2026-12-23T19:00'), 'idle');
  assert.equal(item(plan('2026-12-28'), '2026-12-28T17:00'), 'ok');
  assert.equal(item(plan('2026-12-28'), '2026-12-28T22:00'), 'warn'); // 다음 날 것이 있어야 해요
  assert.equal(item(plan('2026-12-29'), '2026-12-28T22:00'), 'ok');
});
