// "급락 평단 낮추기" 전략을 엔진 전체로 돌려 봐요(가짜 시계·시세·저장소).
// 확인: 15시에 사기 → 조금 오르면 바로 팔기 / 더 빠지면 스윙으로 바꿔 하루 1번씩 더 사기 → 평단 위에서 팔기 / 끄면 바로 팔지 않고 마무리
import test from 'node:test';
import assert from 'node:assert/strict';
Object.assign(process.env, { KV_REST_API_URL: 'http://kv.test', KV_REST_API_TOKEN: 't', KIS_APP_KEY: 't', KIS_APP_SECRET: 't', AUTO_TRADE_SECRET: 't', ANTHROPIC_API_KEY: '' });

const store = new Map(), prices = {};
let clock = 0, index = -0.5;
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
  if (u.includes('inquire-index-price')) return J({ rt_cd: '0', output: { bstp_nmix_prpr: String(100 + index), bstp_nmix_oprc: '100', bstp_nmix_prdy_ctrt: String(index) } });
  if (u.includes('/inquire-price?')) {
    const p = prices[new URL(u).searchParams.get('FID_INPUT_ISCD')] ?? 10000;
    return J({ rt_cd: '0', output: { stck_prpr: String(p), prdy_ctrt: String((p / 10000 - 1) * 100), stck_oprc: '10000', stck_hgpr: '10000', stck_lwpr: String(p), wghn_avrg_stck_prc: String(p) } });
  }
  return J({});
};
const { default: engine, SECOND_LOOK } = await import('../api/auto-trade-check.js');
SECOND_LOOK.atMs = 0; // 20초 기다리지 않게(두 번 보기는 resting.test.mjs가 시험해요)
const { FIXED_UNIVERSE } = await import('../api/_universe.js');
const { LINEUP_VERSION, keysFor } = await import('../api/_strategies.js');
const A = FIXED_UNIVERSE[0].symbol, B = FIXED_UNIVERSE[1].symbol, K = keysFor('dip-avg', 'KR');
const pos = () => JSON.parse(store.get(K.positionsKey) || '{}')[A];

async function run(at) {
  clock = Date.parse(at + ':00+09:00');
  let out;
  const res = { status: () => res, json: (o) => { out = o; return res; }, setHeader() {} };
  await engine({ query: { key: 't' }, headers: {}, method: 'GET' }, res);
  assert.ok(out && out.ok, JSON.stringify(out));
  return out.actions.filter((a) => a.strategy === 'dip-avg').map((a) => `${a.side}${a.add ? '+' : ''} ${a.symbol}`);
}
function reset(on = true, seeded = true) {
  store.clear(); for (const k in prices) delete prices[k];
  // 12/14의 시험용 미리 넣기(DIP_AVG_SEED)는 따로 시험해요. 나머지 시험에선 "이미 넣었음"으로 둬요.
  if (seeded) store.set('autotrade:log', JSON.stringify([{ ts: 0, date: '2026-12-11', market: 'KR', strategy: 'dip-avg', side: 'BUY', symbol: 'x', seed: true }]));
  store.set('autotrade:config', JSON.stringify({ enabled: true, newsMode: 'off', lineup: LINEUP_VERSION,
    strategies: { selective: false, breakout: false, inverse: false, 'dip-solo': false, 'crash-rebound': false, 'dip-avg': on } }));
}

test('조금 오르면(평단 +3%) 바로 판다', async () => {
  reset(); prices[A] = 9400;
  assert.deepEqual(await run('2026-12-14T14:59'), []);
  assert.deepEqual(await run('2026-12-14T15:01'), [`BUY ${A}`]);
  prices[A] = 9660; // +2.8%: 아직(예전 목표 +2.3%는 넘음)
  assert.deepEqual(await run('2026-12-15T10:00'), []);
  prices[A] = 9690; // +3% 넘음
  assert.deepEqual(await run('2026-12-15T10:01'), [`TAKE_PROFIT ${A}`]);
});

test('첫 목표를 바꾸기 전에 산 종목은 산 때의 목표(+2.3%)로 판다', async () => {
  reset(); prices[A] = 9400;
  await run('2026-12-14T15:01');
  const key = 'autotrade:strategy:dip-avg:positions:kr', held = JSON.parse(store.get(key));
  held[A].method.buy.quickTakePct = 2.3; store.set(key, JSON.stringify(held));
  prices[A] = 9630; // +2.4%
  assert.deepEqual(await run('2026-12-15T10:00'), [`TAKE_PROFIT ${A}`]);
});

test('더 빠지면 스윙으로 바꾸고, 하루 1번·최대 2번 더 사서 평단 +3.3%에 판다', async () => {
  reset(); prices[A] = 9400;
  await run('2026-12-14T15:01');
  prices[A] = 8900; // 산 날엔 더 빠져도 더 사지 않아요(스윙으로만 바뀜)
  assert.deepEqual(await run('2026-12-14T15:10'), []);
  assert.equal(pos().swing, true);
  assert.deepEqual(await run('2026-12-15T09:05'), [`BUY+ ${A}`]); // 9,400의 -5% 아래
  prices[A] = 8300;
  assert.deepEqual(await run('2026-12-15T11:00'), []); // 오늘은 이미 한 번 샀어요
  assert.deepEqual(await run('2026-12-16T09:05'), [`BUY+ ${A}`]);
  prices[A] = 7000;
  assert.deepEqual(await run('2026-12-17T09:05'), []); // 최대 2번
  const p = pos();
  assert.equal(p.adds, 2);
  assert.ok(p.avgPrice < 8900 && p.avgPrice > 8300);
  prices[A] = Math.ceil(p.avgPrice * 1.031);
  assert.deepEqual(await run('2026-12-17T10:00'), []); // 스윙 목표(+3.3%)엔 아직
  prices[A] = Math.ceil(p.avgPrice * 1.034);
  assert.deepEqual(await run('2026-12-17T10:01'), [`TAKE_PROFIT ${A}`]);
});

test('다음 날까지 목표에 못 닿으면 스윙, 10거래일이 지나면 판다(손절은 없음)', async () => {
  reset(); prices[A] = 9400;
  await run('2026-12-14T15:01');
  prices[A] = 9300;
  await run('2026-12-15T15:00');
  assert.equal(pos().swing, false);
  await run('2026-12-16T09:01');
  assert.equal(pos().swing, true);
  prices[A] = 9500; // +1%: 스윙 목표(+3.3%)엔 아직
  assert.deepEqual(await run('2026-12-24T10:00'), []);
  assert.deepEqual(await run('2026-12-28T09:01'), [`MAX_HOLD ${A}`]);
});

test('설정 "시장 -2% 넘게 빠진 날만"이면 그런 날에만 산다', async () => {
  for (const [idx, n] of [[-0.5, 0], [-1.9, 0], [-2.5, 1]]) {
    reset(); index = idx; prices[A] = 9400;
    const cfg = JSON.parse(store.get('autotrade:config')); cfg.dipAvgDays = 'drop'; store.set('autotrade:config', JSON.stringify(cfg));
    assert.equal((await run('2026-12-14T15:01')).length, n, String(idx));
  }
  index = -0.5;
});

test('자동(기본): 과열기엔 새로 사지 않지만, 이미 산 종목의 더 사기는 한다', async () => {
  const hot = (date) => store.set('autotrade:bear-trend', JSON.stringify({ date, on: false, close: 120, ma60: 100, ret20: 5, vsMa: 20, ret10: 3 }));
  reset(); prices[A] = 9400; hot('2026-12-14');
  assert.deepEqual(await run('2026-12-14T15:01'), []); // 과열기(60일 평균보다 +20%)라 쉬어요
  index = -2.5;
  assert.deepEqual(await run('2026-12-14T15:02'), [`BUY ${A}`]); // 그날 시장이 -2% 넘게 빠지면 예외
  index = -0.5;
  prices[A] = 9100; hot('2026-12-15');
  await run('2026-12-15T09:01'); // -3% 넘게 빠져 스윙으로
  assert.equal(pos().swing, true);
  prices[A] = 8600; hot('2026-12-16');
  assert.deepEqual(await run('2026-12-16T10:00'), [`BUY+ ${A}`]); // 쉬는 날이어도 평단 낮추기는 해요
});

test('시험용 미리 넣기: 12/14 첫 실행에 금요일 종목을 한 번만 넣고, 오늘 새로 사는 횟수엔 세지 않는다', async () => {
  const { DIP_AVG_SEED } = await import('../api/auto-trade-check.js');
  reset(true, false);
  for (const s of DIP_AVG_SEED.items) prices[s.symbol] = s.price; // 월요일 가격 = 금요일 산 값(아직 안 움직임)
  assert.deepEqual(await run('2026-12-14T09:01'), DIP_AVG_SEED.items.map((s) => `BUY ${s.symbol}`));
  const book = JSON.parse(store.get(K.positionsKey));
  assert.equal(Object.keys(book).length, DIP_AVG_SEED.items.length);
  const { STRATEGY_RULES } = await import('../api/_entryrules.js');
  assert.ok(DIP_AVG_SEED.items.length <= STRATEGY_RULES['dip-avg'].maxPositions, '미리 넣는 종목이 최대 종목 수보다 많아요');
  assert.ok(Object.values(book).every((p) => p.entryDate === '2026-12-11' && p.seed && p.qty >= 1));
  assert.deepEqual(await run('2026-12-14T09:02'), []); // 두 번 넣지 않아요
  const s0 = DIP_AVG_SEED.items[0];
  prices[s0.symbol] = Math.ceil(s0.price * 1.031); // 하나가 목표가에 닿으면 팔고
  const C = FIXED_UNIVERSE.find((u) => !DIP_AVG_SEED.items.some((s) => s.symbol === u.symbol)).symbol; // 미리 넣은 종목과 겹치지 않게
  prices[C] = 9300; // 15시에 빈자리로 새 급락 종목을 살 수 있어요(미리 넣은 5개는 오늘 산 횟수가 아니라서)
  assert.deepEqual(await run('2026-12-14T10:00'), [`TAKE_PROFIT ${s0.symbol}`]);
  assert.deepEqual(await run('2026-12-14T15:01'), [`BUY ${C}`]);
  reset(true, false);
  for (const s of DIP_AVG_SEED.items) prices[s.symbol] = s.price;
  assert.deepEqual(await run('2026-12-15T09:01'), []); // 다른 날엔 넣지 않아요
});

test('끄면 바로 팔지 않고, 새로 사거나 더 사지 않고 규칙대로 마무리한다', async () => {
  reset(); prices[A] = 9400;
  await run('2026-12-14T15:01');
  // 끄기 버튼과 같은 상태: 켜짐 false + 정리 목록에 추가
  const cfg = JSON.parse(store.get('autotrade:config')); cfg.strategies['dip-avg'] = false; store.set('autotrade:config', JSON.stringify(cfg));
  store.set('autotrade:close-pending', JSON.stringify({ lineup: LINEUP_VERSION, ids: ['dip-avg'] }));
  prices[A] = 8800; prices[B] = 9300;
  assert.deepEqual(await run('2026-12-15T09:05'), []); // 안 팔고, 더 사지도 않아요
  assert.deepEqual(await run('2026-12-15T15:01'), []); // B가 -7%여도 새로 안 사요
  assert.ok(pos());
  prices[A] = 9800;
  assert.deepEqual(await run('2026-12-16T10:00'), [`TAKE_PROFIT ${A}`]);
  assert.deepEqual(JSON.parse(store.get('autotrade:close-pending')).ids, []);
  Date.now = realNow;
});
