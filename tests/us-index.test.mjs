// 미국 지수(출렁임 맞춤): 규칙 계산과, 엔진이 밤에 실제로 사고 줄이고 정리하는지 끝까지 돌려 봐요(인터넷은 쓰지 않아요).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
Object.assign(process.env, { KV_REST_API_URL: 'http://kv.test', KV_REST_API_TOKEN: 't', KIS_APP_KEY: 't', KIS_APP_SECRET: 't', AUTO_TRADE_SECRET: 't', ANTHROPIC_API_KEY: '' });
const store = new Map(), J = (o) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
let clock = 0, swing = 0.002, daily = true, price = { SPYM: 85, QQQM: 275 }, exDiv = null;
Date.now = () => clock;
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith('http://kv.test')) {
    const c = JSON.parse(opts.body);
    if (c[0] === 'GET') return J({ result: store.get(c[1]) ?? null });
    if (c[0] === 'MGET') return J({ result: c.slice(1).map((k) => store.get(k) ?? null) });
    if (c[0] === 'SET' || c[0] === 'MSET') { for (let i = 1; i + 1 < c.length; i += 2) { if (!/^lock:/.test(c[i])) store.set(c[i], c[i + 1]); if (c[0] === 'SET') break; } return J({ result: 'OK' }); }
    return J({ result: null });
  }
  if (u.includes('/oauth2/')) return J({ access_token: 'tok', expires_in: 86400 });
  const q = new URL(u).searchParams, sym = q.get('SYMB'), right = { SPYM: 'AMS', QQQM: 'NAS' }[sym] === q.get('EXCD');
  if (u.includes('price-detail')) return J(right ? { output: { last: String(price[sym]), rate: '0' } } : { output: {} });
  if (u.includes('/dailyprice')) {
    if (!daily || !right) return J({ rt_cd: '0', output2: [] });
    const rows = [], to = q.get('BYMD'); // 최근 날부터 100개, 하루걸러 ±swing씩 흔들려요
    for (let t = Date.parse(`${to.slice(0, 4)}-${to.slice(4, 6)}-${to.slice(6)}`); rows.length < 100; t -= 86400000) {
      if ([0, 6].includes(new Date(t).getUTCDay())) continue;
      rows.push({ xymd: new Date(t).toISOString().slice(0, 10).replace(/-/g, ''), clos: String(price[sym] * (new Date(t).getUTCDate() % 2 ? 1 + swing : 1) * (exDiv && new Date(t).toISOString().slice(0, 10) < exDiv ? 0.99 : 1)) });
    }
    return J({ rt_cd: '0', output2: rows });
  }
  return J({});
};
const { default: engine, SECOND_LOOK } = await import('../api/auto-trade-check.js');
SECOND_LOOK.atMs = 0; // 20초 기다리지 않게(두 번 보기는 resting.test.mjs가 시험해요)
const { default: status } = await import('../api/auto-trade-status.js');
const { LINEUP_VERSION, STARTING_CASH_US, STRATEGY_IDS, US_ONLY_IDS, keysFor } = await import('../api/_strategies.js');
const { US_INDEX_ASSETS, US_INDEX_STATE_KEY, applyUsIndex, dividendOf, fillOf, planUsIndex, usHoliday, usIndexDue, usIndexMissed, usMarketOpen, volOf } = await import('../api/_usindex.js');
const { DEFAULT_COSTS } = await import('../api/_costs.js');
const K = keysFor('us-index', 'US'), get = (k) => JSON.parse(store.get(k) || 'null');
async function call(fn, query) {
  let out; const res = { status: () => res, json: (o) => { out = o; return res; }, setHeader() {} };
  await fn({ query, headers: {}, method: 'GET' }, res);
  return out;
}
async function run(ny) { // 겨울(뉴욕 = UTC-5)
  clock = Date.parse(ny + ':00-05:00');
  const out = await call(engine, { key: 't' });
  assert.ok(out && (out.ok || out.skipped), JSON.stringify(out));
  return (out.actions || []).map((a) => `${a.side} ${a.symbol} ${a.qty}`);
}
function reset(on = true) {
  store.clear(); swing = 0.002; daily = true; exDiv = null; price = { SPYM: 85, QQQM: 275 };
  store.set('autotrade:config', JSON.stringify({ enabled: true, newsMode: 'off', lineup: LINEUP_VERSION, strategies: { 'us-index': on, 'us-strong': false } }));
}

test('잔잔하면 반반 다 채우고, 하루 한 번만 판단한다', async () => {
  reset();
  assert.deepEqual(await run('2026-12-23T09:45'), []); // 장 시작 직후엔 쉬어요
  assert.deepEqual((await run('2026-12-23T10:01')).sort(), ['BUY QQQM 17', 'BUY SPYM 25']); // 18주째는 돈이 모자라요
  assert.deepEqual(await run('2026-12-23T10:30'), []);
  assert.deepEqual(await run('2026-12-24T10:01'), []); // 비중이 그대로면 안 사고팔아요
  const held = get(K.positionsKey), cost = Object.values(held).reduce((s, p) => s + p.costBasis, 0);
  assert.ok(Math.abs(get(K.cashKey) + cost - STARTING_CASH_US) < 0.05);
  assert.equal(get('autotrade:log').length, 2);
  assert.equal(get(keysFor('us-index', 'KR').cashKey), null); // 국내 지갑은 건드리지 않아요
  const st = get(US_INDEX_STATE_KEY);
  assert.ok(st.hold < STARTING_CASH_US && st.hold > STARTING_CASH_US * 0.995 && st.value > STARTING_CASH_US * 0.995);
});

test('심하게 출렁이면 줄이고, 끄면 다음 장에 모두 판다', async () => {
  reset();
  await run('2026-12-28T10:01');
  swing = 0.03; // 하루 3%씩 → 1년 47%쯤
  const cut = await run('2026-12-29T10:01');
  assert.equal(cut.filter((x) => x.startsWith('REBALANCE')).length, 2);
  assert.ok(get(K.positionsKey).SPYM.qty < 20);
  const cfg = get('autotrade:config'); cfg.strategies['us-index'] = false; store.set('autotrade:config', JSON.stringify(cfg));
  await run('2026-12-30T10:01');
  assert.deepEqual(get(K.positionsKey), {});
  assert.deepEqual(await run('2026-12-31T10:01'), []); // 다 팔았으면 더 돌지 않아요
});

test('배당은 세금을 빼고 우리 계좌와 그냥 보유에 한 번만 들어온다', async () => {
  reset();
  await run('2026-12-28T10:01');
  const before = get(K.cashKey), hold = get(US_INDEX_STATE_KEY).hold;
  exDiv = '2026-12-29'; // 오늘 1% 배당 → 그 전 날들의 값이 1% 낮아져요
  daily = false; await run('2026-12-29T10:01'); // 못 받은 실행은 아무것도 세지 않아요
  assert.equal(get(K.cashKey), before); daily = true;
  assert.deepEqual(await run('2026-12-29T10:12'), []);
  const paid = (17 * 275 + 25 * 85) * 0.01 * 0.85;
  assert.ok(Math.abs(get(K.cashKey) - before - paid) < 0.3, String(get(K.cashKey) - before));
  assert.ok(get(US_INDEX_STATE_KEY).hold - hold > paid * 0.98);
  await run('2026-12-30T10:01');
  assert.ok(Math.abs(get(K.cashKey) - before - paid) < 0.3);
  assert.equal(dividendOf({ 20261228: 100 }, [{ date: '20261228', close: 50 }]), 0); // 주식 쪼개기는 배당이 아니에요
  assert.equal(dividendOf(null, []), 0);
});

test('일봉을 못 받으면 사지 않고, 10분 뒤 다시 해서 산다', async () => {
  reset(); daily = false;
  assert.deepEqual(await run('2026-12-23T10:01'), []);
  daily = true;
  assert.deepEqual(await run('2026-12-23T10:05'), []);
  assert.equal((await run('2026-12-23T10:12')).length, 2);
});

test('밤 크론(us-run)이 엔진을 불러 한 번만 산다', async () => {
  reset(); clock = Date.parse('2026-12-23T10:20:00-05:00');
  assert.deepEqual(await call(status, { action: 'us-run' }), { ok: true, skipped: null, trades: 2 });
  assert.equal((await call(status, { action: 'us-run' })).skipped, 'not-due');
  // 크론 시각이 여름·겨울 모두 판단 시간(뉴욕 10:00~12:55) 안에서 시작해야 해요
  const crons = JSON.parse(fs.readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')).crons.filter((c) => c.path.includes('us-run'));
  assert.ok(crons.length);
  crons.forEach((c) => ['2027-01-13', '2027-07-14'].forEach((d) => assert.ok(usIndexDue(null, true, Date.parse(`${d}T${c.schedule.split(' ')[1].padStart(2, '0')}:00:00Z`)), c.schedule + ' ' + d)));
});

test('규칙 계산: 출렁임·비중·휴장일·놓친 날', () => {
  assert.equal(volOf([1, 2, 3]), null);
  assert.equal(fillOf(10, 15), 1); assert.equal(fillOf(30, 15), 0.5);
  assert.equal(planUsIndex({}, 7000, { SPYM: { price: 85, vol: 10 } }), null);
  assert.equal(US_INDEX_ASSETS.reduce((s, a) => s + a.share, 0), 1);
  ['2026-04-03', '2026-05-25', '2026-06-19', '2026-07-03', '2026-11-26', '2026-12-25', '2027-01-01', '2027-01-18', '2027-02-15', '2027-03-26', '2027-07-05', '2027-09-06'].forEach((d) => assert.ok(usHoliday(d), d));
  ['2026-12-24', '2026-12-31', '2027-03-29', '2027-07-06'].forEach((d) => assert.ok(!usHoliday(d), d));
  const at = (s) => Date.parse(s + ':00-05:00');
  assert.equal(usIndexMissed({ date: '2026-12-24' }, at('2026-12-28T08:00')), 0); // 크리스마스·주말
  assert.equal(usIndexMissed({ date: '2026-12-24' }, at('2026-12-28T14:00')), 1);
  assert.equal(usIndexMissed(null, at('2026-12-22T08:00')), 0);
  // 돈보다 많이 사지 않아요
  const data = { SPYM: { price: 85, vol: 5 }, QQQM: { price: 275, vol: 5 } };
  assert.ok(applyUsIndex({}, 7000, planUsIndex({}, 7000, data), data, DEFAULT_COSTS, { date: 'x' }).cash >= 0);
});

test('장 상태: 뉴욕 09:30~16:00만 장중이고 주말·휴장일은 닫힘', () => {
  const open = (iso) => usMarketOpen(Date.parse(iso));
  assert.deepEqual(['2026-12-23T14:29:00Z', '2026-12-23T14:30:00Z', '2026-12-23T20:59:00Z', '2026-12-23T21:00:00Z', '2026-12-25T16:00:00Z', '2026-12-26T16:00:00Z'].map(open), [false, true, true, false, false, false]);
  assert.equal(open('2026-07-08T13:30:00Z'), true); // 서머타임
});

test('화면 설명과 달러 전략 목록이 규칙과 같다', () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const def = html.match(/id:'us-index'[\s\S]*?detail:'.*?' }/)[0];
  US_INDEX_ASSETS.forEach((a) => { assert.ok(def.includes(a.symbol)); assert.ok(def.includes(`${a.targetVol}%`)); assert.ok(def.includes(`${a.share * 100}%`)); });
  const only = html.match(/var AT_US_ONLY = (\{.*?\});/)[1];
  US_ONLY_IDS.forEach((id) => { assert.ok(STRATEGY_IDS.includes(id)); assert.ok(only.includes(`'${id}': true`)); });
});
