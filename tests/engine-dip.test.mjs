// 자동매매 엔진을 처음부터 끝까지 돌려 봐요(가짜 시계·시세·저장소, 인터넷은 쓰지 않아요).
// 왜: 규칙 함수가 맞아도 엔진이 조건 값을 안 넘기면 조용히 한 번도 안 살 수 있어서, 사고파는 것까지 확인해요.
import test from 'node:test';
import assert from 'node:assert/strict';
Object.assign(process.env, { KV_REST_API_URL: 'http://kv.test', KV_REST_API_TOKEN: 't', KIS_APP_KEY: 't', KIS_APP_SECRET: 't', AUTO_TRADE_SECRET: 't', ANTHROPIC_API_KEY: '' });

const store = new Map(), prices = {};
let clock = 0, index = 0, dieAtLog = false;
const realNow = Date.now;
Date.now = () => clock;
const J = (o) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith('http://kv.test')) {
    const c = JSON.parse(opts.body);
    if (c[0] === 'GET') return J({ result: store.get(c[1]) ?? null });
    if (c[0] === 'MGET') return J({ result: c.slice(1).map((k) => store.get(k) ?? null) });
    if (dieAtLog && /^M?SET$/.test(c[0]) && c.some((x) => /^autotrade:(log|trades|realized|daily)/.test(String(x)))) return new Response('', { status: 500 });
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
const { recordGaps } = await import('../api/_healthcheck.js');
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
function setOn(on) {
  const c = JSON.parse(store.get('autotrade:config'));
  Object.assign(c.strategies, { 'dip-solo': false, 'crash-rebound': false }, on);
  store.set('autotrade:config', JSON.stringify(c));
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

test('단계별 저점 매수: 15시에 사서 다음 날 아침에 판다', async () => {
  reset(); index = 0; prices[A] = -3;
  setOn({ 'staged-dip': true });
  assert.deepEqual(await run('2026-12-21T10:00'), []); // 예전처럼 장중에 사지 않아요
  assert.deepEqual(await run('2026-12-21T15:01'), [`staged-dip BUY ${A}`]);
  assert.deepEqual(await run('2026-12-21T15:12'), []); // 당일에 정리하지 않아요
  index = -2.5; // 시장이 크게 빠져도 "위험 줄이기"로 반만 팔지 않아요
  assert.deepEqual(await run('2026-12-21T15:14'), []);
  assert.deepEqual(await run('2026-12-22T09:01'), [`staged-dip MAX_HOLD ${A}`]);
});

test('진화형: 오늘 날짜로 정한 종목만 사고, 어제 목록으로는 사지 않는다', async () => {
  for (const [date, want] of [['2026-12-21', [`evolved BUY ${A}`]], ['2026-12-18', []]]) {
    reset(); index = 0; prices[A] = 0;
    setOn({ evolved: true });
    store.set('backtest:evolution:v2', JSON.stringify({ date, state: 'downFall', picks: [{ symbol: A, cell: 'drop|downFall|S', avgPct: 1.6 }] }));
    assert.deepEqual(await run('2026-12-21T10:00'), want);
  }
});

test('오르면 사는 전략: 코스피200이 60일 평균 아래면 새로 사지 않는다', async () => {
  for (const [vsMa, n] of [[-8.6, 0], [3, 1]]) {
    reset(); index = 0.5; prices[A] = 3;
    setOn({ selective: true });
    store.set('autotrade:bear-trend', JSON.stringify({ date: '2026-12-21', on: false, vsMa, ret10: 1, ret20: 1 }));
    assert.equal((await run('2026-12-21T10:00')).length, n);
  }
  prices[A] = 0;
});

test('급락 평단 낮추기: 손해면 스윙으로 바꿔 하루 1번·최대 2번 더 사고, 평단 +3.3%에 판다', async () => {
  reset(); index = -2.5; prices[A] = -6; setOn({ 'dip-avg': true });
  const pos = () => JSON.parse(store.get('autotrade:strategy:dip-avg:positions:kr'))[A];
  const buy = [`dip-avg BUY ${A}`];
  for (const [at, chg, want, adds, swing] of [
    ['2026-12-21T15:01', -6, buy, 0, false], ['2026-12-21T15:05', -12, [], 0, true], // 산 날은 스윙으로만 바꾸고 더 사지 않아요
    ['2026-12-22T09:01', -11, buy, 1, true], ['2026-12-22T10:00', -17, [], 1, true], // 하루 1번
    ['2026-12-23T09:01', -16, buy, 2, true], ['2026-12-24T09:01', -28, [], 2, true] // 최대 2번
  ]) { prices[A] = chg; assert.deepEqual(await run(at), want, at); assert.equal(pos().adds, adds, at); assert.equal(pos().swing, swing, at); }
  assert.ok(pos().avgPrice < 9400);
  prices[A] = (pos().avgPrice * 1.034 / 10000 - 1) * 100;
  assert.deepEqual(await run('2026-12-24T10:00'), [`dip-avg TAKE_PROFIT ${A}`]);
  prices[A] = 0;
});

test('실행이 중간에 끊겨도 매도 기록이 사라지지 않고, 두 번 적히지도 않는다', async () => {
  reset(); index = -0.5; prices[A] = -6;
  await run('2026-12-21T15:01');
  prices[A] = -1; dieAtLog = true; // 계좌는 저장되고 전체 기록을 저장하기 직전에 끊긴 상황
  await run('2026-12-22T10:00');
  dieAtLog = false;
  const sells = (k) => (JSON.parse(store.get(k) || '[]')).filter((e) => e.side !== 'BUY').length;
  assert.deepEqual(JSON.parse(store.get('autotrade:strategy:dip-solo:positions:kr')), {});
  assert.equal(sells('autotrade:log'), 0);
  for (const at of ['2026-12-22T10:01', '2026-12-22T10:02']) {
    assert.deepEqual(await run(at), []);
    assert.equal(sells('autotrade:log'), 1);
    assert.equal(sells('autotrade:trades:2026-12-22'), 1);
  }
  assert.equal(JSON.parse(store.get('autotrade:realized:2026'))['dip-solo'].krTrades, 1);
  prices[A] = 0;
});

test('점검표: 기록으로 센 주식 수와 들고 있는 수가 다르면 찾아낸다', () => {
  const t = (side, qty, date, ts = 5) => ({ market: 'KR', strategy: 'dip-avg', symbol: 'X', name: '가', side, qty, date, ts }), day = '2026-12-22', S = '2026-12-21';
  const gaps = (trades, pos, resets) => recordGaps(trades, { 'dip-avg': pos }, resets, S).length;
  assert.equal(gaps([t('BUY', 4, day)], {}), 1); // 산 기록만 있고 주식은 없음(12/14에 있었던 일)
  assert.equal(gaps([t('BUY', 4, day), t('TAKE_PROFIT', 4, day)], {}), 0);
  assert.equal(gaps([t('BUY', 4, day), t('PARTIAL_TAKE', 1, day)], { X: { qty: 3, entryDate: day } }), 0);
  assert.equal(gaps([], { X: { qty: 3, entryDate: day } }), 1); // 산 기록이 빠짐
  assert.equal(gaps([t('BUY', 2, day)], { X: { qty: 5, entryDate: '2026-12-11' } }), 0); // 예전부터 들고 있던 종목
  assert.equal(gaps([t('TAKE_PROFIT', 5, day)], {}), 0);
  assert.equal(gaps([t('BUY', 4, day)], {}, [{ id: '9-reset-all', ts: 9, strategyId: 'all' }]), 0); // 계좌 초기화
});

test('코스피200 값을 못 받으면 사지 않고, 점검표용 기록에 남긴다', async () => {
  reset(); index = null; prices[A] = -6;
  assert.deepEqual(await run('2026-12-14T15:10'), []);
  assert.equal(JSON.parse(store.get('autotrade:heartbeat')).idx, false);
  Date.now = realNow;
});
