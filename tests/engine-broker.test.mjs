// 엔진을 처음부터 끝까지 돌려서, 가상 매매가 모의투자 주문으로 이어지는지 봐요(가짜 시계·시세·증권사, 인터넷 안 씀).
import test from 'node:test';
import assert from 'node:assert/strict';
Object.assign(process.env, { KV_REST_API_URL: 'http://kv.test', KV_REST_API_TOKEN: 't', KIS_APP_KEY: 'realkey', KIS_APP_SECRET: 't', AUTO_TRADE_SECRET: 't', ANTHROPIC_API_KEY: '',
  KIS_PAPER_APP_KEY: 'paperkey', KIS_PAPER_APP_SECRET: 'p', KIS_PAPER_ACCOUNT: '1234567801' });
const store = new Map(), prices = {}, orders = [], held = {};
let clock = 0, failLog = false, brokerDown = false;
Date.now = () => clock;
const J = (o) => new Response(JSON.stringify(o));
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith('http://kv.test')) {
    const c = JSON.parse(opts.body);
    if (c[0] === 'GET') return J({ result: store.get(c[1]) ?? null });
    if (c[0] === 'MGET') return J({ result: c.slice(1).map((k) => store.get(k) ?? null) });
    if (failLog && c.includes('autotrade:log')) return new Response('', { status: 500 });
    if (c[0] === 'SET' || c[0] === 'MSET') { for (let i = 1; i + 1 < c.length; i += 2) { store.set(c[i], c[i + 1]); if (c[0] === 'SET') break; } return J({ result: 'OK' }); }
    return J({ result: null });
  }
  if (u.includes('openapivts')) {
    if (brokerDown) throw new Error('down');
    if (u.includes('/oauth2/')) return J({ access_token: 'papertok', expires_in: 86400 });
    assert.equal(opts.headers.appkey, 'paperkey');
    if (u.includes('/order-cash')) {
      const b = JSON.parse(opts.body), buy = opts.headers.tr_id === 'VTTC0012U', q = Number(b.ORD_QTY);
      if (!buy && b.ORD_DVSN === '00') return J({ rt_cd: '1', msg_cd: 'X', msg1: '여기선 받지 않아요' }); // 목표가에 걸어 두는 주문은 resting.test.mjs가 봐요
      orders.push({ odno: String(orders.length + 1), ord_dt: new Date(clock + 324e5).toISOString().slice(0, 10).replace(/-/g, ''), ord_tmd: '150100', pdno: b.PDNO, sll_buy_dvsn_cd: buy ? '02' : '01', ord_qty: b.ORD_QTY, tot_ccld_qty: b.ORD_QTY, avg_prvs: b.ORD_UNPR === '0' ? '9900' : b.ORD_UNPR, rmn_qty: '0' });
      held[b.PDNO] = (held[b.PDNO] || 0) + (buy ? q : -q);
      return J({ rt_cd: '0', output: { ODNO: String(orders.length), KRX_FWDG_ORD_ORGNO: '1' } });
    }
    if (u.includes('/inquire-daily-ccld')) return J({ rt_cd: '0', output1: orders });
    if (u.includes('/inquire-balance')) return J({ rt_cd: '0', output1: Object.entries(held).map(([pdno, q]) => ({ pdno, hldg_qty: String(q) })), output2: [{ tot_evlu_amt: '10000000' }] });
  }
  if (u.includes('/oauth2/')) return J({ access_token: 'tok', expires_in: 86400 });
  if (u.includes('inquire-index-price')) return J({ rt_cd: '0', output: { bstp_nmix_prpr: '99.5', bstp_nmix_oprc: '100', bstp_nmix_prdy_ctrt: '-0.5' } });
  if (u.includes('/inquire-price?')) {
    const chg = prices[new URL(u).searchParams.get('FID_INPUT_ISCD')] ?? 0, p = String(10000 * (1 + chg / 100));
    return J({ rt_cd: '0', output: { stck_prpr: p, prdy_ctrt: String(chg), stck_oprc: '10000', stck_hgpr: '10000', stck_lwpr: p, wghn_avrg_stck_prc: p } });
  }
  return J({});
};
const { default: engine, SECOND_LOOK } = await import('../api/auto-trade-check.js');
SECOND_LOOK.atMs = 0; // 20초 기다리지 않게(두 번 보기는 resting.test.mjs가 시험해요)
const { FIXED_UNIVERSE } = await import('../api/_universe.js');
const { LINEUP_VERSION } = await import('../api/_strategies.js');
const A = FIXED_UNIVERSE[0].symbol;
async function run(at) {
  clock = Date.parse(at + ':00+09:00');
  let out;
  const res = { status: () => res, json: (o) => { out = o; return res; }, setHeader() {} };
  await engine({ query: { key: 't' }, headers: {}, method: 'GET' }, res);
  assert.ok(out && out.ok, JSON.stringify(out));
  return out.actions.length;
}
const sent = () => orders.map((o) => (o.sll_buy_dvsn_cd === '02' ? 'buy ' : 'sell ') + o.pdno + ' ' + o.ord_qty);
function reset(on) {
  store.clear(); orders.length = 0; Object.keys(held).forEach((k) => delete held[k]); prices[A] = -6; brokerDown = failLog = false;
  store.set('autotrade:config', JSON.stringify({ enabled: true, newsMode: 'off', lineup: LINEUP_VERSION, strategies: { selective: false, breakout: false, momentum: false, evolved: false, inverse: false, 'dip-avg': false, 'crash-rebound': false, 'new-high': false } }));
  store.set('broker:config', JSON.stringify({ on }));
}
const qtyOf = () => JSON.parse(store.get('autotrade:strategy:dip-solo:positions:kr'))[A].qty;

test('가상으로 사고팔면 모의투자에도 같은 수량을 주문한다', async () => {
  reset(true);
  assert.equal(await run('2026-12-28T15:01'), 1);
  const q = qtyOf();
  assert.deepEqual(sent(), [`buy ${A} ${q}`]);
  await run('2026-12-28T15:02'); assert.equal(orders.length, 1);
  prices[A] = -1;
  assert.equal(await run('2026-12-29T10:00'), 1);
  assert.deepEqual(sent(), [`buy ${A} ${q}`, `sell ${A} ${q}`]);
  await run('2026-12-29T10:01');
  const s = JSON.parse(store.get('broker:state'));
  assert.deepEqual(s.book, {}); assert.equal(s.halt, null);
});
test('꺼져 있으면 주문하지 않고, 증권사가 멈춰도 가상 매매는 그대로 된다', async () => {
  reset(false); assert.equal(await run('2026-12-28T15:01'), 1); assert.equal(orders.length, 0);
  reset(true); brokerDown = true; store.delete('broker:token');
  assert.equal(await run('2026-12-28T15:01'), 1); assert.equal(orders.length, 0); assert.ok(qtyOf() > 0);
});
test('매매 기록 저장이 끊기면 주문하지 않고, 다음 실행에서 기록을 되살리며 한 번만 주문한다', async () => {
  reset(true); failLog = true;
  await run('2026-12-28T15:01'); assert.equal(orders.length, 0);
  failLog = false;
  await run('2026-12-28T15:02'); await run('2026-12-28T15:03');
  assert.equal(orders.length, 1);
});
