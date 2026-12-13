// 자동매매 엔진을 처음부터 끝까지 돌려 봐요(가짜 시계·시세·저장소, 인터넷은 쓰지 않아요).
// 왜: 규칙 함수가 맞아도 엔진이 조건 값을 안 넘기면 조용히 한 번도 안 살 수 있어서, 사고파는 것까지 확인해요.
import test from 'node:test';
import assert from 'node:assert/strict';
Object.assign(process.env, { KV_REST_API_URL: 'http://kv.test', KV_REST_API_TOKEN: 't', KIS_APP_KEY: 't', KIS_APP_SECRET: 't', AUTO_TRADE_SECRET: 't', ANTHROPIC_API_KEY: '' });

const store = new Map(), prices = {};
let clock = 0, index = 0;
const realNow = Date.now;
Date.now = () => clock;
const J = (o) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith('http://kv.test')) {
    const c = JSON.parse(opts.body);
    if (c[0] === 'GET') return J({ result: store.get(c[1]) ?? null });
    if (c[0] === 'MGET') return J({ result: c.slice(1).map((k) => store.get(k) ?? null) });
    if (c[0] === 'SET' || c[0] === 'MSET') { for (let i = 1; i + 1 < c.length; i += 2) { store.set(c[i], c[i + 1]); if (c[0] === 'SET') break; } return J({ result: 'OK' }); }
    return J({ result: null });
  }
  if (u.includes('/oauth2/')) return J({ access_token: 'tok', expires_in: 86400 });
  if (u.includes('inquire-index-price')) return index === null ? new Response('', { status: 500 }) : J({ rt_cd: '0', output: { bstp_nmix_prpr: String(100 + index), bstp_nmix_oprc: '100', bstp_nmix_prdy_ctrt: String(index) } });
  if (u.includes('/inquire-price?')) {
    const chg = prices[new URL(u).searchParams.get('FID_INPUT_ISCD')] ?? 0, p = String(10000 * (1 + chg / 100));
    return J({ rt_cd: '0', output: { stck_prpr: p, prdy_ctrt: String(chg), stck_oprc: '10000', stck_hgpr: '10000', stck_lwpr: p, wghn_avrg_stck_prc: p } });
  }
  return J({});
};
const { default: engine } = await import('../api/auto-trade-check.js');
const { FIXED_UNIVERSE } = await import('../api/_universe.js');
const { LINEUP_VERSION } = await import('../api/_strategies.js');
const A = FIXED_UNIVERSE[0].symbol;

async function run(at) {
  clock = Date.parse(at + ':00+09:00');
  let out;
  const res = { status: () => res, json: (o) => { out = o; return res; }, setHeader() {} };
  await engine({ query: { key: 't' }, headers: {}, method: 'GET' }, res);
  assert.ok(out && out.ok, JSON.stringify(out));
  return out.actions.map((a) => `${a.strategy} ${a.side} ${a.symbol}`);
}
function reset() {
  store.clear();
  // 새 전략이 없던 때 저장된 설정 그대로(나머지 전략은 꺼서 이 둘만 봐요)
  store.set('autotrade:config', JSON.stringify({ enabled: true, newsMode: 'off', lineup: LINEUP_VERSION, strategies: { selective: false, breakout: false, inverse: false, 'dip-avg': false } }));
}

test('혼자 급락: 15시에 사서 다음 날 +5%에 판다', async () => {
  reset(); index = -0.5; prices[A] = -6;
  assert.deepEqual(await run('2026-12-14T14:59'), []);
  assert.deepEqual(await run('2026-12-14T15:01'), [`dip-solo BUY ${A}`]);
  assert.deepEqual(await run('2026-12-14T15:02'), []);
  prices[A] = -1; // 9,400원에 샀으니 9,900원이면 +5.3%
  assert.deepEqual(await run('2026-12-15T10:00'), [`dip-solo TAKE_PROFIT ${A}`]);
});

test('급락장 반등: 급락일에 사고, 사자마자 팔지 않고, 이틀 뒤 아침에 판다', async () => {
  reset(); index = -4; prices[A] = -6;
  assert.deepEqual(await run('2026-12-14T15:01'), [`crash-rebound BUY ${A}`]);
  assert.deepEqual(await run('2026-12-14T15:05'), []);
  index = 0; prices[A] = -4; // 산 값보다 +2%라 아직 안 팔려요
  assert.deepEqual(await run('2026-12-15T15:10'), []);
  assert.deepEqual(await run('2026-12-16T09:01'), [`crash-rebound MAX_HOLD ${A}`]);
});

test('코스피200 값을 못 받으면 사지 않고, 점검표용 기록에 남긴다', async () => {
  reset(); index = null; prices[A] = -6;
  assert.deepEqual(await run('2026-12-14T15:10'), []);
  assert.equal(JSON.parse(store.get('autotrade:heartbeat')).idx, false);
  Date.now = realNow;
});
