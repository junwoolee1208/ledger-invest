// "나눠 담기" 1천만원 가상계좌(api/_mix.js)를 확인해요. 인터넷은 쓰지 않아요.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
Object.assign(process.env, { KV_REST_API_URL: 'http://kv.test', KV_REST_API_TOKEN: 't', KIS_APP_KEY: 'k', KIS_APP_SECRET: 's' });
const store = new Map(); let price = {}, down = false, noHistory = false;
const PX = { 360750: 24000, 278530: 29000, 305080: 11500, 411060: 21000 }, AMP = { 360750: 0.03, 278530: 0.1, 305080: 0.02, 411060: 0.05 };
const J = (o) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith('http://kv.test')) {
    if (down) return new Response('x', { status: 500 });
    const c = JSON.parse(opts.body); let result = null;
    if (c[0] === 'GET') result = store.get(c[1]) ?? null;
    if (c[0] === 'MGET') result = c.slice(1).map((k) => store.get(k) ?? null);
    if (c[0] === 'SET') { if (c.includes('NX') && store.has(c[1])) return J({ result: null }); store.set(c[1], c[2]); result = 'OK'; }
    if (c[0] === 'DEL') store.delete(c[1]);
    return J({ result });
  }
  if (u.includes('oauth2')) return J({ access_token: 'tok', expires_in: 86400 });
  const s = new URL(u).searchParams.get('FID_INPUT_ISCD');
  if (u.includes('inquire-price')) return J({ rt_cd: '0', output: price[s] ? { stck_prpr: String(price[s]) } : null });
  if (u.includes('itemchartprice')) return J({ rt_cd: '0', output2: noHistory ? [] : history(s) });
  throw new Error('모르는 주소 ' + u);
};
// 달마다 오르내림이 AMP만큼인 2년 치 월말 값(최신이 앞)
const history = (s) => Array.from({ length: 24 }, (_, i) => { const d = new Date(Date.UTC(2027, 0 - i, 0)).toISOString().slice(0, 10).replace(/-/g, ''); return { stck_bsop_date: d, stck_clpr: String(1e5 * (i % 2 ? 1 + AMP[s] : 1)) }; });
const { handleMix, handleMixRun, mixNew, mixPhase, mixRebalance, mixValue, mixWeights, oddPrice } = await import('../api/_mix.js');
const { MIX_ASSETS, MIX_KEY } = await import('../api/_mix-rule.js');
const { DEFAULT_COSTS } = await import('../api/_costs.js');
const { checkStored } = await import('../api/_healthcheck.js');
const at = (d, t) => Date.parse(`${d}T${t}:00+09:00`), W = { 360750: 0.35, 278530: 0.08, 305080: 0.4, 411060: 0.17 };
const call = async (f, now) => { const o = {}; await f({ query: {}, headers: {} }, { status(c) { o.code = c; return this; }, json(b) { o.body = b; return this; }, setHeader() {} }, now); return o; };
const state = () => JSON.parse(store.get(MIX_KEY) || 'null');

test('덜 출렁이는 것을 더 담고, 이번 달 값이나 빠진 달로는 정하지 않는다', () => {
  const bars = Object.fromEntries(MIX_ASSETS.map((a) => [a.s, history(a.s).map((r) => ({ date: r.stck_bsop_date, close: +r.stck_clpr })).reverse()])), w = mixWeights(bars, '2027-01');
  assert.ok(Math.abs(Object.values(w).reduce((a, b) => a + b) - 1) < 1e-9);
  assert.ok(w['305080'] > w['360750'] && w['360750'] > w['411060'] && w['411060'] > w['278530']);
  bars['278530'].push({ date: '20270104', close: 1 }); // 이번 달의 엉뚱한 값
  assert.deepEqual(mixWeights(bars, '2027-01'), w);
  bars['278530'] = bars['278530'].filter((b) => !b.date.startsWith('202606'));
  assert.equal(mixWeights(bars, '2027-01'), null);
});

test('가진 돈 안에서만 사고, 판 돈·세금까지 계산이 맞는다', () => {
  const a = mixRebalance(mixNew('2027-01-04', PX), W, PX, DEFAULT_COSTS, '2027-01-04');
  assert.ok(a.cash >= 0 && a.cash < 200_000);
  MIX_ASSETS.forEach((x) => assert.ok(Math.abs(a.pos[x.s].qty * PX[x.s] / 1e7 - W[x.s]) < 0.01, x.name));
  assert.ok(1e7 - mixValue(a, PX) < 1e7 * 0.001); // 줄어든 건 사는 비용뿐
  const up = { ...PX, 360750: 30000 }, before = mixValue(a, up), b = mixRebalance(a, W, up, DEFAULT_COSTS, '2027-02-01'), sell = b.trades.find((t) => t.side === 'SELL');
  assert.equal(sell.s, '360750'); assert.ok(b.cash >= 0);
  const fees = before - mixValue(b, up), gain = sell.qty * (30000 - 24000);
  assert.ok(fees > gain * 0.15 && fees < gain * 0.154 + 5000, String(fees));
  assert.equal(a.trades.length, 4); assert.equal(a.month, '2027-01'); // 원래 계좌는 그대로
});

test('장이 열린 시간에만 사고, 새해 첫날은 10시부터', () => {
  const p = (d, t, h = []) => mixPhase(at(d, t), h).phase;
  assert.equal(p('2027-01-04', '09:30'), null); assert.equal(p('2027-01-04', '11:20'), 'trade'); assert.equal(p('2027-01-04', '15:20'), null); assert.equal(p('2027-01-04', '16:10'), 'close');
  assert.equal(p('2027-01-02', '11:20'), null); assert.equal(p('2027-02-08', '11:20', ['2027-02-08']), null);
});

test('한 달에 한 번만 사고팔고, 자료가 모자라면 아무것도 하지 않는다', async () => {
  price = { ...PX }; delete price['411060'];
  assert.equal((await call(handleMixRun, at('2027-01-04', '11:10'))).code, 503); assert.equal(state(), null);
  price = { ...PX }; noHistory = true;
  assert.equal((await call(handleMixRun, at('2027-01-04', '11:10'))).code, 503); assert.equal(state(), null);
  noHistory = false; down = true;
  assert.equal((await call(handleMixRun, at('2027-01-04', '11:10'))).code, 503);
  down = false;
  assert.equal((await call(handleMixRun, at('2027-01-04', '11:10'))).code, 200);
  const first = state(); assert.equal(first.trades.length, 4); assert.equal(store.has('lock:mix'), false);
  await call(handleMixRun, at('2027-01-04', '13:10')); assert.deepEqual(state(), first);
  price['278530'] = 31900; await call(handleMixRun, at('2027-01-04', '16:10'));
  const c = state().curve; assert.equal(c.length, 1); assert.equal(c[0][2], 11_000_000); assert.ok(c[0][1] > 1e7);
  const v = (await call(handleMix)).body; assert.equal(v.value, c[0][1]); assert.equal(v.bench, 10); assert.ok(v.live);
  price['360750'] = 2400; // ETF를 10개로 쪼갠 날
  assert.equal((await call(handleMixRun, at('2027-01-05', '16:10'))).code, 503); assert.equal(state().curve.length, 1);
  assert.equal(oddPrice(state(), price).s, '360750');
});

test('점검표가 비율을 못 맞춘 달과 안 적힌 날을 알린다', () => {
  const item = (mix, now) => checkStored({ 'autotrade:config': {}, [MIX_KEY]: mix }, { byFeature: {}, totalUsd: 0, totalCalls: 0 }, {}, now).find((x) => x.id === 'mix').status;
  const st = (month, d) => ({ month, curve: [[d, 1, 1]] });
  assert.equal(item(null, at('2027-01-02', '22:00')), 'idle'); assert.equal(item(null, at('2027-01-04', '22:00')), 'warn');
  assert.equal(item(st('2027-01', '2027-01-04'), at('2027-01-04', '22:00')), 'ok'); assert.equal(item(st('2027-01', '2027-01-04'), at('2027-01-06', '22:00')), 'warn');
  assert.equal(item(st('2027-01', '2027-02-01'), at('2027-02-01', '22:00')), 'warn');
});

test('국내 지갑·모의투자·1분 엔진과 이어지지 않는다', () => {
  const src = fs.readFileSync(new URL('../api/_mix.js', import.meta.url), 'utf8');
  assert.doesNotMatch(src, /from '\.\/_(wallet|broker)\.js'/);
  ['auto-trade-check.js', '_broker.js', '_wallet.js'].forEach((f) => assert.doesNotMatch(fs.readFileSync(new URL('../api/' + f, import.meta.url), 'utf8'), /_mix(-rule)?\.js|mix:v1/, f));
});
