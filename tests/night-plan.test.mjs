// 밤에 정하는 "살 종목 목록"을 놓치지 않는지 확인해요(2026-12-29 밤 진화형 목록이 안 만들어졌던 일). 인터넷은 쓰지 않아요.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
Object.assign(process.env, { KV_REST_API_URL: 'http://kv.test', KV_REST_API_TOKEN: 't', KIS_APP_KEY: 't', KIS_APP_SECRET: 't' });

const store = new Map(), days = [];
for (let t = Date.UTC(2025, 9, 1); t <= Date.UTC(2026, 11, 30); t += 86400000) if (new Date(t).getUTCDay() % 6) days.push(new Date(t).toISOString().slice(0, 10).replace(/-/g, ''));
let clock = 0, slow = 0, calls = 0, broken = new Set();
Date.now = () => clock;
const J = (o) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith('http://kv.test')) {
    const c = JSON.parse(opts.body);
    if (c[0] === 'GET') return J({ result: store.get(c[1]) ?? null });
    if (c[0] === 'MGET') return J({ result: c.slice(1).map((k) => store.get(k) ?? null) });
    if (c[0] === 'SET') { if (c.includes('NX') && store.has(c[1])) return J({ result: null }); store.set(c[1], c[2]); return J({ result: 'OK' }); }
    if (c[0] === 'MSET') { for (let i = 1; i < c.length; i += 2) store.set(c[i], c[i + 1]); return J({ result: 'OK' }); }
    return J({ result: null });
  }
  if (u.includes('/oauth2/')) return J({ access_token: 'tok', expires_in: 86400 });
  const q = new URL(u).searchParams, s = q.get('FID_INPUT_ISCD'), today = new Date(clock + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '');
  const list = () => days.filter((d) => d >= q.get('FID_INPUT_DATE_1') && d <= q.get('FID_INPUT_DATE_2') && d <= today).slice(-100).reverse();
  if (u.includes('inquire-daily-indexchartprice')) { calls++; return J({ rt_cd: '0', output2: list().map((d) => ({ stck_bsop_date: d, bstp_nmix_oprc: '400', bstp_nmix_hgpr: '400', bstp_nmix_lwpr: '400', bstp_nmix_prpr: '400', acml_vol: '10' })) }); }
  if (u.includes('inquire-daily-itemchartprice')) {
    calls++; clock += slow;
    if (broken.has(s)) return J({ rt_cd: '1' });
    return J({ rt_cd: '0', output2: list().map((d) => ({ stck_bsop_date: d, stck_oprc: '1000', stck_hgpr: '1000', stck_lwpr: '1000', stck_clpr: '1000', acml_vol: '10' })) });
  }
  return J({});
};
const { EVOLVE_KEY, PLAN_IDS, missedPlans, prepAll } = await import('../api/_nightplan.js');
const { default: backtest } = await import('../api/backtest.js');
const { default: status } = await import('../api/auto-trade-status.js');
const { NEW_HIGH_KEY } = await import('../api/_newhigh.js');
const { checkStored } = await import('../api/_healthcheck.js');
const { LINEUP_VERSION } = await import('../api/_strategies.js');
const { FIXED_UNIVERSE } = await import('../api/_universe.js');

async function call(handler, query, at) {
  clock = Date.parse(at + ':00+09:00');
  let code = 200, out;
  const res = { status: (c) => { code = c; return res; }, json: (o) => { out = o; return res; }, setHeader() {} };
  await handler({ query, headers: {}, method: 'GET' }, res);
  return { code, out, plan: JSON.parse(store.get(EVOLVE_KEY) || 'null') };
}
const evolve = (at) => { store.delete('lock:evolve-prep'); return call(backtest, { mode: 'evolve', prep: '1' }, at); };
const reset = () => { store.clear(); store.set('market:kr-holidays', JSON.stringify({ dates: ['2026-12-25', '2026-12-31', '2027-01-01'] })); broken = new Set(); slow = 0; calls = 0; };

test('저녁에 가격부터 받아서 다음 거래일 목록을 정하고, 정한 뒤엔 다시 받지 않는다', async () => {
  reset();
  const r = await evolve('2026-12-29T19:05');
  assert.equal(r.code, 200, JSON.stringify(r.out));
  assert.equal(r.plan.date, '2026-12-30'); assert.equal(r.plan.asOf, '2026-12-29');
  const n = calls; await evolve('2026-12-29T23:05');
  assert.equal(calls, n);
});
test('밤에 못 정했으면 아침에 정하고, 장중에는 가격을 받지 않는다', async () => {
  reset();
  const day = await evolve('2026-12-30T10:00');
  assert.equal(day.code, 409); assert.equal(calls, 0); assert.equal(day.plan, null);
  const r = await evolve('2026-12-30T07:10');
  assert.equal(r.code, 200, JSON.stringify(r.out)); assert.equal(r.plan.date, '2026-12-30');
});
test('가격 받기가 느려 시간이 모자라면 다음 실행이 이어서 끝낸다', async () => {
  reset(); slow = 1500; // 가격 한 번에 1.5초(다 받으려면 200초가 넘어요)
  const first = await evolve('2026-12-29T19:05');
  assert.equal(first.code, 503); assert.equal(first.plan, null);
  let r; for (const at of ['2026-12-29T19:15', '2026-12-29T19:25', '2026-12-29T19:35', '2026-12-29T19:45', '2026-12-29T19:55']) { r = await evolve(at); if (r.code === 200) break; }
  assert.equal(r.code, 200); assert.equal(r.plan.date, '2026-12-30');
});
test('한 종목을 못 받아도 정하고, 많이 못 받으면 정하지 않는다', async () => {
  reset();
  await evolve('2026-12-28T19:05'); // 어제 값이 남아 있는 상태
  broken = new Set([FIXED_UNIVERSE[0].symbol]);
  assert.equal((await evolve('2026-12-29T19:05')).plan.date, '2026-12-30');
  reset(); await evolve('2026-12-28T19:05');
  broken = new Set(FIXED_UNIVERSE.slice(0, 15).map((u) => u.symbol));
  assert.equal((await evolve('2026-12-29T19:05')).plan.date, '2026-12-29');
});
test('못 받은 묶음은 한 번 더 받는다', async () => {
  const seen = [];
  assert.equal(await prepAll(async (b) => { seen.push(b); return { batches: 3, failed: b === 1 && seen.length < 4 ? ['x'] : [] }; }, 1000, () => 0), true);
  assert.deepEqual(seen, [0, 1, 2, 1]);
});

test('거래일 아침 8시까지 목록이 없으면 홈에서 알린다', async () => {
  const on = Object.fromEntries(PLAN_IDS.map((id) => [id, true]));
  assert.deepEqual(missedPlans(on, { evolved: { date: '2026-12-29' }, 'new-high': { date: '2026-12-30' } }, '2026-12-30'), ['evolved']);
  assert.deepEqual(missedPlans({ evolved: false, 'new-high': true }, {}, '2026-12-30'), ['new-high']);
  const home = async (at, date) => {
    reset();
    store.set('autotrade:config', JSON.stringify({ enabled: true, lineup: LINEUP_VERSION, strategies: { evolved: true, 'new-high': true } }));
    store.set(EVOLVE_KEY, JSON.stringify({ date, picks: [] })); store.set(NEW_HIGH_KEY, JSON.stringify({ date: '2026-12-30', buys: [], below: [] }));
    const r = await call(status, { action: 'home' }, at);
    assert.equal(r.code, 200, JSON.stringify(r.out));
    return r.out.todos.filter((t) => t.key === 'plan-missed').length;
  };
  assert.equal(await home('2026-12-30T08:30', '2026-12-29'), 1);
  assert.equal(await home('2026-12-30T07:30', '2026-12-29'), 0); // 아침 7시대에 다시 해 보는 중
  assert.equal(await home('2026-12-30T08:30', '2026-12-30'), 0);
  assert.equal(await home('2026-12-31T08:30', '2026-12-29'), 0); // 휴장일
});
test('점검표: 밤에는 다음 거래일 목록이 있어야 정상이다', () => {
  const item = (date, at) => checkStored({ 'autotrade:config': { enabled: true, lineup: LINEUP_VERSION, strategies: { evolved: true } }, [EVOLVE_KEY]: { date, state: 'downRise', picks: [] } }, { totalUsd: 0, byFeature: {} }, {}, Date.parse(at + ':00+09:00')).find((x) => x.id === 'evolve').status;
  assert.equal(item('2026-12-29', '2026-12-29T22:10'), 'warn');
  assert.equal(item('2026-12-30', '2026-12-29T22:10'), 'ok');
  assert.equal(item('2026-12-29', '2026-12-29T17:00'), 'ok');
});
test('목록 만들기 크론이 저녁과 아침에 따로 있다', () => {
  const { crons } = JSON.parse(fs.readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
  for (const p of ['/api/backtest?mode=evolve&prep=1', '/api/backtest?mode=newhigh']) assert.equal(crons.filter((c) => c.path === p).length, 2, p);
});
