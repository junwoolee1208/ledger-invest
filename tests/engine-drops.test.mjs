// 엔진을 "뉴스 켜짐"으로 끝까지 돌려서 급락 이유가 저장되고, 산 기록에 붙고, AI가 실패해도 매매는 되는지 확인해요.
import test from 'node:test';
import assert from 'node:assert/strict';
Object.assign(process.env, { KV_REST_API_URL: 'http://kv.test', KV_REST_API_TOKEN: 't', KIS_APP_KEY: 't', KIS_APP_SECRET: 't', AUTO_TRADE_SECRET: 't', ANTHROPIC_API_KEY: 't' });
const store = new Map(), A = '005930';
let clock = 0, aiOk = true, asked = 0;
Date.now = () => clock;
const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, opts) => {
  const u = String(url.url || url);
  if (u.startsWith('http://kv.test')) {
    const c = JSON.parse(opts.body);
    if (!Array.isArray(c)) return J({ result: null });
    if (c[0] === 'GET') return J({ result: store.get(c[1]) ?? null });
    if (c[0] === 'MGET') return J({ result: c.slice(1).map((k) => store.get(k) ?? null) });
    if (c[0] === 'SET') { store.set(c[1], c[2]); return J({ result: 'OK' }); }
    if (c[0] === 'MSET') { for (let i = 1; i + 1 < c.length; i += 2) store.set(c[i], c[i + 1]); return J({ result: 'OK' }); }
    return J({ result: null });
  }
  if (u.includes('/oauth2/')) return J({ access_token: 'tok', expires_in: 86400 });
  if (u.includes('anthropic')) {
    const b = JSON.parse(opts.body), p = JSON.stringify(b.messages);
    if (!p.includes('오늘 크게 떨어진')) return J({ id: 'm', type: 'message', role: 'assistant', model: b.model, stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: '[]' }] });
    asked++;
    return aiOk ? J({ id: 'm', type: 'message', role: 'assistant', model: b.model, stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 }, content: [{ type: 'text', text: `[{"s":"${A}","n":[1],"kind":"stock","why":"공장에 불이 났어요."}]` }] })
      : J({ type: 'error', error: { type: 'api_error', message: 'x' } }, 500);
  }
  if (u.includes('news-title')) {
    const s = new URL(u).searchParams.get('FID_INPUT_ISCD');
    return J({ rt_cd: '0', output: s === A ? [{ hts_pbnt_titl_cntt: '공장 화재', data_dt: '20261214', data_tm: '130000', dorg: 'x', iscd1: A }] : [] });
  }
  if (u.includes('inquire-index-price')) return J({ rt_cd: '0', output: { bstp_nmix_prpr: '100', bstp_nmix_oprc: '100', bstp_nmix_prdy_ctrt: '0' } });
  if (u.includes('/inquire-price?')) {
    const chg = new URL(u).searchParams.get('FID_INPUT_ISCD') === A ? -6 : 0, p = String(10000 + chg * 100);
    return J({ rt_cd: '0', output: { stck_prpr: p, prdy_ctrt: String(chg), stck_oprc: '10000', stck_hgpr: '10000', stck_lwpr: p, wghn_avrg_stck_prc: p } });
  }
  return J({});
};
const { default: engine, SECOND_LOOK } = await import('../api/auto-trade-check.js');
SECOND_LOOK.atMs = 0; // 20초 기다리지 않게(두 번 보기는 resting.test.mjs가 시험해요)
const { LINEUP_VERSION } = await import('../api/_strategies.js');
async function run(at) {
  clock = Date.parse(at + ':00+09:00');
  let out;
  const res = { status: () => res, json: (o) => { out = o; return res; }, setHeader() {} };
  await engine({ query: { key: 't' }, headers: {}, method: 'GET' }, res);
  assert.ok(out && out.ok, JSON.stringify(out));
  return out.actions;
}
const reset = () => { store.clear(); asked = 0; store.set('autotrade:config', JSON.stringify({ enabled: true, newsMode: 'record', lineup: LINEUP_VERSION, strategies: { selective: false, breakout: false, inverse: false, 'dip-avg': false } })); };
const drops = () => JSON.parse(store.get('drops:v2'));

test('14:45에 근거를 모으고 다음 실행에서 이유를 정리해, 15시에 산 기록에 붙는다', async () => {
  reset();
  await run('2026-12-14T14:44');
  assert.equal(store.has('drops:v2'), false);
  await run('2026-12-14T14:45');
  assert.deepEqual([drops().items[0].s, drops().items[0].cause, asked], [A, 'unknown', 0]); // 숫자만으로는 이유를 몰라요
  await run('2026-12-14T14:46');
  assert.deepEqual([drops().items[0].cause, drops().items[0].why], ['stock', '공장에 불이 났어요.']);
  const [buy] = await run('2026-12-14T15:01');
  assert.equal(buy.strategy, 'dip-solo');
  assert.equal(buy.drop.cause, 'stock');
  assert.equal(buy.drop.why, '공장에 불이 났어요.');
  assert.equal(asked, 1); // 정리가 끝났으면 다시 묻지 않아요
});

test('AI가 실패해도 숫자 근거는 남고 매매는 그대로 하며, 정한 횟수까지만 다시 묻는다', async () => {
  reset(); aiOk = false;
  for (const m of ['45', '46', '47', '49', '52', '55', '58']) await run('2026-12-14T14:' + m);
  assert.equal(drops().aiTries, 4);
  assert.equal(drops().items[0].cause, 'unknown');
  assert.equal(drops().items[0].ev.split.own, -6);
  const [buy] = await run('2026-12-14T15:05');
  assert.equal(buy.side, 'BUY');
  assert.equal(drops().aiTries, 4);
});
