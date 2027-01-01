// 외국인·기관 매매 기록 모으기(api/_flow.js)를 확인해요. 인터넷은 쓰지 않아요.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
Object.assign(process.env, { KV_REST_API_URL: 'http://kv.test', KV_REST_API_TOKEN: 't', AUTO_TRADE_SECRET: 'k', KIS_APP_KEY: 'a', KIS_APP_SECRET: 'b' });
const store = new Map(); let kis = 0;
globalThis.fetch = async (url, opts = {}) => {
  url = String(url);
  if (url.startsWith('http://kv.test')) {
    const c = JSON.parse(opts.body); let result = null;
    if (c[0] === 'MGET') result = c.slice(1).map((k) => store.get(k) ?? null);
    if (c[0] === 'GET') result = store.get(c[1]) ?? null;
    if (c[0] === 'SET') { store.set(c[1], c[2]); result = 'OK'; }
    if (c[0] === 'MSET') { for (let i = 1; i < c.length; i += 2) store.set(c[i], c[i + 1]); result = 'OK'; }
    return new Response(JSON.stringify({ result }));
  }
  if (url.includes('tokenP')) return new Response(JSON.stringify({ access_token: 'T', expires_in: 86400 }));
  kis++;
  return new Response(JSON.stringify({ rt_cd: '0', output2: [{ bsop_hour_gb: '2', frgn_fake_ntby_qty: '-50', orgn_fake_ntby_qty: '7' }, { bsop_hour_gb: '1', frgn_fake_ntby_qty: '10', orgn_fake_ntby_qty: '0' }] }));
};
const { collectDays, parseDays, parseEstimate, FLOW_STATE_KEY, flowMonthKey } = await import('../api/_flow.js');
const { checkStored } = await import('../api/_healthcheck.js');
const { LINEUP_VERSION } = await import('../api/_strategies.js');
const { default: backtest } = await import('../api/backtest.js');
const at = (s) => Date.parse(s + '+09:00');
const call = async (query, headers = {}) => { const o = { status(c) { o.code = c; return o; }, json(b) { o.body = b; return o; }, setHeader() {} }; await backtest({ query, headers, method: 'GET' }, o); return o; };
const atTime = async (s, run) => { const real = Date.now; Date.now = () => at(s); try { return await run(); } finally { Date.now = real; } };

test('증권사 답을 하루 한 줄로 바꾸고, 빈 날은 뺀다', () => {
  assert.deepEqual(parseDays({ output2: [{ stck_bsop_date: '20261230', frgn_ntby_tr_pbmn: '-120', orgn_ntby_tr_pbmn: '30', prsn_ntby_tr_pbmn: '90', fund_ntby_tr_pbmn: '5', stck_clpr: '1000' }, { stck_bsop_date: '20261229' }, {}] }), [['20261230', -120, 30, 90, 5, 1000]]);
  assert.deepEqual(parseDays(null), []);
  assert.deepEqual(parseEstimate({ output2: [{ bsop_hour_gb: '3', frgn_fake_ntby_qty: '9', orgn_fake_ntby_qty: '' }, { bsop_hour_gb: '1', frgn_fake_ntby_qty: '1', orgn_fake_ntby_qty: '2' }] }), [[1, 1, 2], [3, 9, null]]);
});

test('지난 기록을 거꾸로 이어 받고, 빠지거나 겹치는 날이 없다', async () => {
  const days = Array.from({ length: 28 }, (_, i) => '202602' + String(i + 1).padStart(2, '0'));
  const get = async (t, s, to) => days.filter((d) => d <= to).slice(-5).map((d) => [d, 1, 1, 1, 1, 1]);
  const r = await collectDays('T', 'A', '20260204', '20260228', { get, gapMs: 0 });
  assert.deepEqual([r.next, r.rows.map((x) => x[0])], [null, days.slice(3)]);
  // 더 앞 기록이 없으면 멈춰요(끝없이 묻지 않아요)
  assert.equal((await collectDays('T', 'A', '20100101', '20260228', { get, gapMs: 0 })).next, null);
  // 못 받은 건 "끝"이 아니라 이어 받을 날짜를 돌려줘요
  let n = 0; const cut = await collectDays('T', 'A', '20260201', '20260228', { get: async (...a) => (++n > 2 ? null : get(...a)), gapMs: 0 });
  assert.deepEqual([cut.next, !!cut.error, cut.rows.length], ['20260218', true, 10]);
  let clock = 0; const slow = await collectDays('T', 'A', '20260201', '20260228', { get, gapMs: 0, budgetMs: 10, now: () => (clock += 6) });
  assert.ok(slow.next && !slow.error);
});

test('지난 기록은 열쇠가 있어야 하고, 장중에는 자동매매와 겹치지 않게 쉰다', async () => {
  const q = { mode: 'flow-history', sym: '005930' };
  assert.equal((await call(q)).code, 401);
  kis = 0; assert.equal((await atTime('2027-01-04T11:00:00', () => call(q, { 'x-ledger-key': 'k' }))).code, 409); assert.equal(kis, 0);
  assert.equal((await call({ ...q, sym: '../x' }, { 'x-ledger-key': 'k' })).code, 400);
});

test('장중 추정치는 장이 끝난 거래일에만, 하루 한 번만 모은다', async () => {
  store.clear(); store.set('market:kr-holidays', JSON.stringify({ dates: ['2027-01-01'] })); kis = 0;
  for (const t of ['2027-01-01T17:45:00', '2027-01-03T17:45:00', '2027-01-04T14:00:00']) assert.ok((await atTime(t, () => call({ mode: 'flow-run' }))).body.skipped, t);
  assert.equal(kis, 0);
  const r = await atTime('2027-01-04T17:45:00', () => call({ mode: 'flow-run' }));
  assert.deepEqual([r.body.symbols, r.body.partial], [50, undefined]);
  assert.deepEqual(JSON.parse(store.get(flowMonthKey('20270104')))['20270104']['005930'], [[1, 10, 0], [2, -50, 7]]);
  const before = kis; await atTime('2027-01-04T21:00:00', () => call({ mode: 'flow-run' })); assert.equal(kis, before);
  assert.deepEqual(JSON.parse(store.get(FLOW_STATE_KEY)), { date: '2027-01-04', symbols: 50, slots: 2, days: 1 });
});

test('점검표: 시작 전·정상·하루라도 빠진 경우', () => {
  const s = (st, now) => checkStored({ 'autotrade:config': { enabled: true, lineup: LINEUP_VERSION }, [FLOW_STATE_KEY]: st }, { totalUsd: 0, byFeature: {} }, {}, at(now)).find((x) => x.id === 'flow').status;
  assert.equal(s(null, '2026-12-30T22:00:00'), 'idle');
  assert.equal(s(null, '2027-01-04T22:00:00'), 'warn');
  assert.equal(s({ date: '2027-01-04', symbols: 50, slots: 5, days: 1 }, '2027-01-04T22:00:00'), 'ok');
  assert.equal(s({ date: '2027-01-04', symbols: 20, slots: 5, days: 1 }, '2027-01-04T22:00:00'), 'warn');
  assert.equal(s({ date: '2027-01-04', symbols: 50, slots: 5, days: 1 }, '2027-01-05T22:00:00'), 'warn');
});

test('기록만 한다: 자동매매와 전략 규칙은 이 파일을 쓰지 않는다', () => {
  for (const f of ['auto-trade-check.js', '_entryrules.js', '_strategy-sim.js']) assert.ok(!fs.readFileSync(new URL('../api/' + f, import.meta.url), 'utf8').includes('_flow.js'), f);
});
