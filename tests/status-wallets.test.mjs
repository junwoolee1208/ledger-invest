// 현황 응답(action=log)과 매매 기록 검색: 원과 달러가 섞이지 않는지 가짜 저장소로 끝까지 돌려 봐요(인터넷은 쓰지 않아요).
import test from 'node:test';
import assert from 'node:assert/strict';
Object.assign(process.env, { KV_REST_API_URL: 'http://kv.test', KV_REST_API_TOKEN: 't', KIS_APP_KEY: '', KIS_APP_SECRET: '' });
const store = new Map(), J = (o) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
Date.now = () => Date.parse('2026-12-23T15:00:00Z'); // 한국 0시, 뉴욕 장중
const run = (c) => {
  const [op, ...a] = c, name = String(op).toUpperCase(), get = (k) => (store.has(k) ? JSON.stringify(store.get(k)) : null);
  if (name === 'GET') return get(a[0]);
  if (name === 'MGET') return a.map(get);
  return 'OK';
};
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (!u.startsWith('http://kv.test')) return J({});
  if (opts && opts.body) { const c = JSON.parse(opts.body); return J(Array.isArray(c[0]) ? c.map((x) => ({ result: run(x) })) : { result: run(c) }); }
  return J({ result: run(u.replace('http://kv.test/', '').split('/').map(decodeURIComponent)) });
};
const { default: handler } = await import('../api/auto-trade-status.js');
const { keysFor } = await import('../api/_strategies.js');
const call = async (query) => {
  const out = { code: 200 };
  const res = { setHeader() {}, status(c) { out.code = c; return res; }, json(b) { out.body = b; return res; }, end() { return res; } };
  await handler({ method: 'GET', query, headers: {}, url: '/' }, res);
  return out;
};

test('현황: 미국 지갑은 달러 전략만 더하고, 장 상태를 알려준다', async () => {
  const k = keysFor('us-strong', 'US');
  store.set(k.cashKey, 1000); store.set(k.positionsKey, { MU: { qty: 2, avgPrice: 1025, costBasis: 2050 } });
  const { code, body } = await call({ action: 'log' });
  assert.equal(code, 200);
  assert.deepEqual([body.usWallet.start, body.usWallet.value, body.usWallet.pnl], [10000, 10050, 50]);
  assert.equal(body.wallet.value, 10_000_000);
  assert.deepEqual(body.markets, { kr: false, us: true });
});

test('매매 기록 검색: 원화 합계에 달러 손익을 더하지 않는다', async () => {
  const day = '2026-12-23', t = (o) => Object.assign({ ts: Date.now(), date: day, qty: 1, price: 100, side: 'TAKE_PROFIT', pnlPct: 1 }, o);
  store.set('autotrade:trades:' + day, [t({ strategy: 'dip-avg', market: 'KR', symbol: '005930', pnlAmount: 5000, fee: 100 }), t({ strategy: 'us-strong', market: 'US', symbol: 'MU', pnlAmount: 12.34, fee: 0.5 })]);
  const { code, body } = await call({ action: 'trades-search', from: day, to: day });
  assert.equal(code, 200);
  assert.equal(body.total, 2);
  assert.deepEqual([body.summary.pnl, body.summary.fees, body.summary.us], [5000, 100, { pnl: 12.34, fees: 0.5 }]);
});
