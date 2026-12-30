// 미국 강한 종목 따라가기: 종목 고르기부터 사기·달마다 바꾸기·쪼개기·배당·끄기까지 엔진을 끝까지 돌려 봐요(인터넷은 쓰지 않아요).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
Object.assign(process.env, { KV_REST_API_URL: 'http://kv.test', KV_REST_API_TOKEN: 't', KIS_APP_KEY: 't', KIS_APP_SECRET: 't', AUTO_TRADE_SECRET: 't', ANTHROPIC_API_KEY: '' });
const store = new Map(), J = (o) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
let clock = 0, rank = [], daily = true, noQuote = null, adj = {}, wild = null;
Date.now = () => clock;
const { US_STRONG_PLAN_KEY, US_STRONG_RULE, US_STRONG_STATE_KEY, applyUsStrong, buildStrongPlan, planUsStrong, splitOf, strongPicks, strongPool, strongRebalanceDue, usTradingDaysBefore } = await import('../api/_usstrong.js');
const excdOf = Object.fromEntries(strongPool('2027-01-02').concat(strongPool('2026-12-23')).map((a) => [a.symbol, a.excd])); excdOf.QQQM = 'NAS';
// 1년 전엔 모두 100달러, rank 앞쪽 종목일수록 지금 값이 높아요
const now = (s) => (s === 'QQQM' ? 275 : 100 + (rank.includes(s) ? 200 - rank.indexOf(s) * 10 : 0));
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith('http://kv.test')) {
    const c = JSON.parse(opts.body);
    if (c[0] === 'GET') return J({ result: store.get(c[1]) ?? null });
    if (c[0] === 'MGET') return J({ result: c.slice(1).map((k) => store.get(k) ?? null) });
    if (c[0] === 'SET' || c[0] === 'MSET') { for (let i = 1; i + 1 < c.length; i += 2) { if (!/^lock:|run/.test(c[i])) store.set(c[i], c[i + 1]); if (c[0] === 'SET') break; } return J({ result: 'OK' }); }
    return J({ result: null });
  }
  if (u.includes('/oauth2/')) return J({ access_token: 'tok', expires_in: 86400 });
  const q = new URL(u).searchParams, s = q.get('SYMB'), right = excdOf[s] === q.get('EXCD'), a = adj[s];
  if (u.includes('price-detail')) return J(right && s !== noQuote ? { output: { last: String(now(s) * (a ? a.k : 1)), rate: '0' } } : { output: {} });
  if (u.includes('/dailyprice')) {
    if (!daily || !right) return J({ rt_cd: '0', output2: [] });
    const rows = [], to = q.get('BYMD'), old = Date.parse(`${to.slice(0, 4)}-${to.slice(4, 6)}-${to.slice(6)}`) < clock - 200 * 86400000;
    for (let t = Date.parse(`${to.slice(0, 4)}-${to.slice(4, 6)}-${to.slice(6)}`); rows.length < 100; t -= 86400000) {
      const d = new Date(t); if ([0, 6].includes(d.getUTCDay())) continue;
      const swing = d.getUTCDate() % 2 ? (s === wild ? 1.1 : 1.01) : 1;
      rows.push({ xymd: d.toISOString().slice(0, 10).replace(/-/g, ''), clos: String((old ? 100 : now(s) * swing) * (a ? a.k : 1)) });
    }
    return J({ rt_cd: '0', output2: rows });
  }
  return J({});
};
const { default: engine, SECOND_LOOK } = await import('../api/auto-trade-check.js');
SECOND_LOOK.atMs = 0; // 20초 기다리지 않게(두 번 보기는 resting.test.mjs가 시험해요)
const { default: status } = await import('../api/auto-trade-status.js');
const { LINEUP_VERSION, STARTING_CASH_US, keysFor } = await import('../api/_strategies.js');
const { DEFAULT_COSTS } = await import('../api/_costs.js');
const K = keysFor('us-strong', 'US'), get = (k) => JSON.parse(store.get(k) || 'null'), syms = strongPool('2026-12-23').map((a) => a.symbol).filter((s) => strongPool('2027-01-02').some((b) => b.symbol === s));
async function call(fn, query) {
  let out; const res = { status: () => res, json: (o) => { out = o; return res; }, setHeader() {} };
  await fn({ query, headers: {}, method: 'GET' }, res);
  return out;
}
const at = (ny) => { clock = Date.parse(ny + ':00-05:00'); };
const cron = (ny) => { at(ny); return call(status, { action: 'us-run' }); };
const run = async (ny) => { at(ny); const o = await call(engine, { key: 't' }); assert.ok(o && (o.ok || o.skipped), JSON.stringify(o)); return (o.actions || []).map((a) => a.side + ' ' + a.symbol); };
function reset(on = true) {
  store.clear(); daily = true; noQuote = null; adj = {}; wild = null; rank = syms.slice(0, 10);
  store.set('autotrade:config', JSON.stringify({ enabled: true, newsMode: 'off', lineup: LINEUP_VERSION, strategies: { 'us-index': false, 'us-strong': on } }));
}

test('목록을 정하기 전엔 사지 않고, 밤 크론이 정하면 강한 10종목을 산다', async () => {
  reset();
  assert.deepEqual(await run('2026-12-23T10:01'), []);
  const o = await cron('2026-12-23T10:03'); // 엔진이 10분 쉬는 중이어도 크론이 이어서 해요
  assert.deepEqual([o.ok, o.planned, o.trades], [true, true, 10], JSON.stringify(o));
  const held = get(K.positionsKey), cost = Object.values(held).reduce((s, p) => s + p.costBasis, 0);
  assert.deepEqual(Object.keys(held).sort(), rank.slice().sort());
  assert.ok(Math.abs(get(K.cashKey) + cost - 3000) < 0.2 && cost > 2900, String(cost));
  assert.ok(Object.values(held).every((p) => p.qty > 0 && p.qty % 1)); // 소수점 매수
  assert.equal(get(keysFor('us-strong', 'KR').cashKey), null);
  const st = get(US_STRONG_STATE_KEY);
  assert.ok(st.value > 2980 && st.hold > 2980 && st.value < 3000 && st.hold < 3000);
  assert.equal(get('autotrade:log').length, 10);
  assert.equal((await cron('2026-12-23T11:30')).skipped, 'not-due');
  assert.deepEqual(await run('2026-12-24T10:01'), []); // 같은 달엔 점검만
  assert.equal(get(US_STRONG_STATE_KEY).date, '2026-12-24');
});

test('달이 바뀌고 14일이 지나면 밀려난 종목만 바꾼다', async () => {
  reset(); await cron('2026-12-23T10:03');
  assert.deepEqual(await run('2027-01-04T10:01'), []); // 12일째
  rank = syms.slice(0, 9).concat(syms[12]);
  const o = await cron('2027-01-06T10:03');
  assert.equal(o.trades, 2, JSON.stringify(o));
  const held = Object.keys(get(K.positionsKey));
  assert.ok(held.includes(syms[12]) && !held.includes(syms[9]) && held.length === 10);
  assert.equal(get(US_STRONG_STATE_KEY).rebalanced, '2027-01-06');
});

test('일봉을 못 받으면 목록을 만들지 않고 사지도 않는다', async () => {
  reset(); daily = false;
  const o = await cron('2026-12-23T10:03');
  assert.deepEqual([o.planned, o.trades], [false, 0]);
  assert.equal(get(US_STRONG_PLAN_KEY), null); assert.equal(get(K.positionsKey), null);
  daily = true;
  assert.equal((await cron('2026-12-23T11:03')).trades, 10);
});

test('주식을 쪼개면 수량이 늘고, 배당은 세금을 빼고 한 번만 들어온다', async () => {
  reset(); await cron('2026-12-23T10:03');
  const [a, b] = rank, before = get(K.positionsKey), cash = get(K.cashKey), value = get(US_STRONG_STATE_KEY).value;
  adj = { [a]: { k: 0.1 }, [b]: { k: 0.99 } }; // a는 10개로 쪼갬, b는 1% 배당
  await run('2026-12-24T10:01'); await run('2026-12-28T10:01');
  const after = get(K.positionsKey);
  assert.ok(Math.abs(after[a].qty - before[a].qty * 10) < 0.01);
  assert.ok(Math.abs(after[a].avgPrice - before[a].avgPrice / 10) < 0.01);
  assert.equal(after[b].qty, before[b].qty);
  const paid = get(K.cashKey) - cash, want = before[b].qty * now(b) * 0.01 * 0.85;
  assert.ok(Math.abs(paid - want) < want * 0.03 + 0.01, `${paid} ${want}`);
  assert.ok(Math.abs(get(US_STRONG_STATE_KEY).value - value) < 2); // 쪼개기로 손익이 생기지 않아요
  assert.equal(splitOf({ 20261222: 100 }, [{ date: '20261222', close: 99 }]), 1);
  assert.equal(splitOf({ 20261222: 100 }, [{ date: '20261222', close: 1000 }]), 0.1);
  assert.equal(splitOf(null, []), 1);
});

test('한 종목 시세가 끊기면 미루다가 닷새 뒤엔 마지막 값으로 넘어간다', async () => {
  reset(); await cron('2026-12-23T10:03'); noQuote = rank[0];
  await run('2026-12-24T10:01');
  assert.equal(get(US_STRONG_STATE_KEY).date, '2026-12-23');
  await run('2026-12-28T10:01'); await run('2026-12-29T10:01');
  assert.equal(get(US_STRONG_STATE_KEY).date, '2026-12-29');
});

test('끄면 다음 장에 모두 팔고, 다시 켜면 새로 고른다', async () => {
  reset(); await cron('2026-12-23T10:03');
  const cfg = get('autotrade:config'); cfg.strategies['us-strong'] = false; store.set('autotrade:config', JSON.stringify(cfg));
  assert.equal((await run('2026-12-24T10:01')).length, 10);
  assert.deepEqual(get(K.positionsKey), {});
  assert.deepEqual(await run('2026-12-28T10:01'), []);
  cfg.strategies['us-strong'] = true; store.set('autotrade:config', JSON.stringify(cfg));
  assert.equal((await cron('2026-12-28T10:20')).trades, 10);
});

test('규칙 계산: 비중·후보·날짜·돈', async () => {
  const p = strongPicks([{ symbol: 'A', ret: 1, vol: 20 }, { symbol: 'B', ret: 2, vol: 40 }, { symbol: 'C', ret: 3, vol: null }]);
  assert.deepEqual(p.map((x) => x.symbol), ['B', 'A']);
  assert.ok(Math.abs(p[0].weight * 2 - p[1].weight) < 1e-9 && Math.abs(p[0].weight + p[1].weight - 1) < 1e-9);
  assert.equal(usTradingDaysBefore('2026-12-28', 1), '2026-12-24');
  assert.ok(strongRebalanceDue(null, '2026-12-23')); assert.ok(!strongRebalanceDue({ rebalanced: '2027-01-06' }, '2027-01-25')); assert.ok(strongRebalanceDue({ rebalanced: '2027-01-06' }, '2027-02-01'));
  assert.equal(planUsStrong({}, 3000, p, { A: 10 }), null);
  const prices = { A: 10, B: 5000 }, r = applyUsStrong({}, 3000, planUsStrong({}, 3000, p, prices), p, prices, DEFAULT_COSTS, { date: 'x' });
  assert.ok(r.cash >= 0 && r.positions.B.qty < 1 && r.positions.B.qty > 0);
  Object.values((await import('../api/_usstrong-pool.js')).US_STRONG_POOL).forEach((l) => { assert.equal(l.length, US_STRONG_RULE.pool); assert.equal(new Set(l.map((x) => x[0])).size, l.length); l.forEach((x) => assert.ok(['NAS', 'NYS', 'AMS'].includes(x[1]) && x[2])); });
  assert.equal(await buildStrongPlan(async () => [], '2026-12-23'), null);
  assert.equal(K.startingCash, 3000); assert.equal(keysFor('us-index', 'US').startingCash, STARTING_CASH_US);
});

test('화면 설명이 규칙과 같다', () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8'), def = html.match(/id:'us-strong'[\s\S]*?detail:'.*?' }/)[0], R = US_STRONG_RULE;
  [`후보 ${R.pool}개`, `${R.picks}종목`, `${R.band * 100}% 넘게`, `${K.startingCash.toLocaleString('en-US')}달러`].forEach((t) => assert.ok(def.includes(t), t));
});
