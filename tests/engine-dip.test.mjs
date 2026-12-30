// 자동매매 엔진을 처음부터 끝까지 돌려 봐요(가짜 시계·시세·저장소, 인터넷은 쓰지 않아요).
// 왜: 규칙 함수가 맞아도 엔진이 조건 값을 안 넘기면 조용히 한 번도 안 살 수 있어서, 사고파는 것까지 확인해요.
import test from 'node:test';
import assert from 'node:assert/strict';
Object.assign(process.env, { KV_REST_API_URL: 'http://kv.test', KV_REST_API_TOKEN: 't', KIS_APP_KEY: 't', KIS_APP_SECRET: 't', AUTO_TRADE_SECRET: 't', ANTHROPIC_API_KEY: '' });

const store = new Map(), prices = {};
let clock = 0, index = 0, dieAtLog = false, busy = false, base = 10000, lockLog = [];
const realNow = Date.now;
Date.now = () => clock;
const J = (o) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json' } });
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  if (u.startsWith('http://kv.test')) {
    const c = JSON.parse(opts.body);
    if (c[0] === 'GET') return J({ result: store.get(c[1]) ?? null });
    if (c[0] === 'MGET') return J({ result: c.slice(1).map((k) => store.get(k) ?? null) });
    if (c[0] === 'DEL') { lockLog.push('DEL ' + c[1]); return J({ result: 1 }); }
    if (busy && c[1] === 'lock:auto-trade') return J({ result: null });
    if (dieAtLog && /^M?SET$/.test(c[0]) && c.some((x) => /^autotrade:(log|trades|realized|daily)/.test(String(x)))) return new Response('', { status: 500 });
    if (c[0] === 'SET' || c[0] === 'MSET') { for (let i = 1; i + 1 < c.length; i += 2) { store.set(c[i], c[i + 1]); if (c[0] === 'SET') break; } return J({ result: 'OK' }); }
    return J({ result: null });
  }
  if (u.includes('/oauth2/')) return J({ access_token: 'tok', expires_in: 86400 });
  if (u.includes('inquire-index-price')) return index === null ? new Response('', { status: 500 }) : J({ rt_cd: '0', output: { bstp_nmix_prpr: String(100 + index), bstp_nmix_oprc: '100', bstp_nmix_prdy_ctrt: String(index) } });
  if (u.includes('/inquire-price?')) {
    const chg = prices[new URL(u).searchParams.get('FID_INPUT_ISCD')] ?? 0, p = String(base * (1 + chg / 100));
    return J({ rt_cd: '0', output: { stck_prpr: p, prdy_ctrt: String(chg), stck_oprc: String(base), stck_hgpr: String(base), stck_lwpr: p, wghn_avrg_stck_prc: p } });
  }
  return J({});
};
const { default: engine, SECOND_LOOK } = await import('../api/auto-trade-check.js');
SECOND_LOOK.atMs = 0; // 20초 기다리지 않게(두 번 보기는 resting.test.mjs가 시험해요)
const { recordGaps } = await import('../api/_healthcheck.js');
const { FIXED_UNIVERSE } = await import('../api/_universe.js');
const { LINEUP_VERSION, STRATEGY_IDS, keysFor } = await import('../api/_strategies.js');
const A = FIXED_UNIVERSE[0].symbol;

async function run(at) {
  clock = Date.parse(at + ':00+09:00');
  let out;
  const res = { status: () => res, json: (o) => { lockLog.push('reply'); out = o; return res; }, setHeader() {} };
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

test('52주 신고가: 오늘 목록의 종목만 아침에 사고, 20일 평균 아래로 내려온 날에만 판다', async () => {
  const OUT = '096770'; // 고정 50종목 밖(해마다 고르는 목록에만 있는 종목)
  const plan = (date, buys, below, pool = [A, OUT]) => store.set('autotrade:newhigh:plan', JSON.stringify({ date, pool, buys: buys.map((symbol) => ({ symbol, up: 30 })), below, missing: [] }));
  reset(); index = -3; prices[A] = 2; prices[OUT] = 2; // 시장이 빠져도 사요(시장 필터 없음)
  setOn({ 'new-high': true });
  plan('2026-12-23', [A], []);
  assert.deepEqual(await run('2026-12-24T09:01'), []); // 어제 목록이면 안 사요
  plan('2026-12-24', [OUT, A], []);
  assert.deepEqual(await run('2026-12-24T10:00'), []); // 10시부터는 안 사요
  assert.deepEqual(await run('2026-12-24T09:02'), [`new-high BUY ${OUT}`, `new-high BUY ${A}`]);
  const pos = () => JSON.parse(store.get('autotrade:strategy:new-high:positions:kr'));
  assert.equal(pos()[OUT].name, 'SK이노베이션');
  assert.ok(pos()[A].costBasis <= 300_000);
  assert.deepEqual(await run('2026-12-24T15:05'), []); // 위험 줄이기 없음
  prices[A] = 60;
  assert.deepEqual(await run('2027-02-10T09:01'), []); // 목록이 없으면 그대로, 보유 기한·익절 없음
  plan('2027-02-11', [], [A]);
  assert.deepEqual(await run('2027-02-11T09:01'), [`new-high SIGNAL_EXIT ${A}`]);
  plan('2027-02-12', [], [], [A]);
  assert.deepEqual(await run('2027-02-12T09:01'), [`new-high SIGNAL_EXIT ${OUT}`]); // 새 목록에서 빠지면 팔아요
  prices[A] = 0; prices[OUT] = 0;
});

test('새해 첫 거래일: 10시 전엔 어제 값으로 매매하지 않고, 10시부터 산다(다음 날은 9시부터)', async () => {
  const plan = (date, buys) => store.set('autotrade:newhigh:plan', JSON.stringify({ date, pool: [A], buys: buys.map((symbol) => ({ symbol, up: 30 })), below: [], missing: [] }));
  const skipped = async (at) => { // 쉬는 실행은 actions 없이 이유만 돌려줘요
    clock = Date.parse(at + ':00+09:00'); let out;
    const res = { status: () => res, json: (o) => { out = o; return res; }, setHeader() {} };
    await engine({ query: { key: 't' }, headers: {}, method: 'GET' }, res); return out.reason;
  };
  reset(); index = 0; prices[A] = 2; setOn({ 'new-high': true });
  store.set('market:kr-holidays', JSON.stringify({ dates: ['2026-12-31', '2027-01-01'] }));
  plan('2027-01-04', [A]);
  for (const t of ['09:00', '09:30', '09:59']) assert.equal(await skipped('2027-01-04T' + t), 'kr-late-open', t);
  assert.equal(store.has('autotrade:log'), false);
  assert.deepEqual(await run('2027-01-04T10:00'), [`new-high BUY ${A}`]); // 평소 "10시까지만"이 11시까지로 밀려요
  reset(); setOn({ 'new-high': true }); plan('2027-01-04', [A]);
  assert.deepEqual(await run('2027-01-04T11:00'), []);
  plan('2027-01-05', [A]);
  assert.deepEqual(await run('2027-01-05T09:00'), [`new-high BUY ${A}`]);
  prices[A] = 0;
});

test('오르면 사는 전략: 코스피200이 60일 평균 아래면 새로 사지 않는다', async () => {
  for (const [vsMa, n] of [[-8.6, 0], [3, 1]]) {
    reset(); index = 0.5; prices[A] = 3;
    setOn({ selective: true });
    store.set('autotrade:bear-trend', JSON.stringify({ date: '2026-12-21', on: false, vsMa, ret10: 1, ret20: 9 }));
    assert.equal((await run('2026-12-21T10:00')).length, n);
  }
  prices[A] = 0;
});

test('보통 시장: 다섯 전략은 새로 사지 않고, 이미 산 종목은 팔고, 급등이면 다시 산다', async () => {
  const trend = (date, ret20) => store.set('autotrade:bear-trend', JSON.stringify({ date, on: false, vsMa: 3, ret10: 1, ret20 }));
  for (const [id, idx, chg, at] of [['selective', 0.5, 3, '10:00'], ['breakout', 0.5, 5, '10:00'], ['momentum', 0.5, 3, '10:00'], ['dip-solo', -0.5, -6, '15:01'], ['crash-rebound', -4, -6, '15:01']]) {
    for (const [ret20, n] of [[3.8, 0], [9, 1], [-9, 1]]) {
      reset(); index = idx; prices[A] = chg; setOn({ [id]: true }); trend('2026-12-29', ret20);
      assert.equal((await run('2026-12-29T' + at)).length, n, `${id} ${ret20}`);
    }
  }
  // 급락 시장에서 산 종목은 다음 날 보통 시장이 되어도 규칙대로 팔아요
  index = 0; prices[A] = -1; trend('2026-12-30', 2);
  assert.deepEqual(await run('2026-12-30T10:00'), [`crash-rebound TAKE_PROFIT ${A}`]);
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

test('한 번 살 돈보다 한 주가 비싸면 건너뛴다(정한 비중을 넘겨 사지 않음)', async () => {
  for (const [id, price, want] of [['momentum', 2_000_000, 0], ['momentum', 100_000, 1], ['selective', 2_000_000, 0]]) {
    reset(); index = 0.5; prices[A] = 3; base = price; setOn({ [id]: true });
    store.set('autotrade:bear-trend', JSON.stringify({ date: '2026-12-21', on: false, vsMa: 3, ret10: 1, ret20: 9 }));
    await run('2026-12-21T10:00');
    const held = JSON.parse(store.get(keysFor(id, 'KR').positionsKey) || '{}')[A];
    assert.equal(held ? held.qty : 0, want, id);
  }
  prices[A] = 0; base = 10000;
});

const KR = STRATEGY_IDS.map((id) => keysFor(id, 'KR'));
const book = (k, d) => JSON.parse(store.get(k) || d);
const heldCost = () => KR.reduce((s, k) => s + Object.values(book(k.positionsKey, '{}')).reduce((t, p) => t + p.costBasis, 0), 0);
const walletLeft = () => KR.reduce((s, k) => s + book(k.cashKey, '10000000') - 10_000_000, 10_000_000);

test('함께 쓰는 지갑: 여러 전략이 한꺼번에 사도 모두 합쳐 1천만원을 넘지 않는다', async () => {
  reset(); index = -4; setOn({ 'crash-rebound': true, 'dip-avg': true, 'staged-dip': true, 'dip-rebound': true });
  FIXED_UNIVERSE.forEach((u) => { prices[u.symbol] = -6; });
  store.set('autotrade:wallet', JSON.stringify({ date: '2026-12-21', extra: 0 }));
  store.set(keysFor('longterm', 'KR').cashKey, '4000000'); // 꺼진 전략이 잃은 돈(600만원)도 지갑에서 빠져 있어야 해요
  const bought = new Set((await run('2026-12-21T15:01')).map((a) => a.split(' ')[0]));
  assert.ok(bought.size >= 2, '두 전략 이상이 사야 시험이 돼요');
  for (const at of ['15:02', '15:03', '15:04', '15:05']) await run('2026-12-21T' + at);
  assert.ok(heldCost() <= 4_000_000, '지갑보다 많이 샀어요: ' + heldCost());
  assert.ok(walletLeft() >= 0 && Math.abs(walletLeft() + heldCost() - 4_000_000) < 100);
  FIXED_UNIVERSE.forEach((u) => { prices[u.symbol] = 0; });
});

test('함께 쓰는 지갑: 처음 한 번만 옛 계좌를 보관하고 1천만원으로 새로 시작한다', async () => {
  reset(); index = 0;
  const k = keysFor('selective', 'KR'), old = { [A]: { qty: 10, avgPrice: 10000, costBasis: 100000, entryDate: '2026-12-17', name: '가' } };
  store.set(k.positionsKey, JSON.stringify(old)); store.set(k.cashKey, '7000000');
  store.set('autotrade:log', JSON.stringify([{ ts: 1, date: '2026-12-17', market: 'KR', strategy: 'selective', symbol: A, side: 'BUY', qty: 10 }]));
  await run('2026-12-21T09:01');
  assert.deepEqual(book(k.positionsKey), {}); assert.equal(book(k.cashKey), 10_000_000);
  const kept = book('autotrade:wallet:before').accounts;
  assert.deepEqual(kept[k.positionsKey], old); assert.equal(kept[k.cashKey], 7_000_000);
  assert.equal(book('autotrade:log').length, 1); // 매매 기록은 그대로
  store.set(k.cashKey, '9900000');
  await run('2026-12-21T09:02');
  assert.equal(book(k.cashKey), 9_900_000); // 두 번 초기화하지 않아요
  assert.equal(book('autotrade:strategy-changes').filter((c) => /-reset-all/.test(c.id)).length, 1);
});

test('함께 쓰는 지갑: 앞 실행이 도는 중이면 쉬어서 같은 돈을 두 번 쓰지 않는다', async () => {
  reset(); index = -0.5; prices[A] = -6; lockLog = []; await run('2026-12-21T14:50');
  assert.deepEqual(lockLog, ['DEL lock:auto-trade', 'reply']); // 잠금을 푼 뒤에 답해요(1분 뒤 실행을 막지 않게)
  reset(); lockLog = []; busy = true; clock = Date.parse('2026-12-21T15:01:00+09:00');
  let out; const res = { status: () => res, json: (o) => { out = o; return res; }, setHeader() {} };
  await engine({ query: { key: 't' }, headers: {}, method: 'GET' }, res);
  busy = false;
  assert.deepEqual(lockLog.filter((x) => x !== 'reply'), []); // 남이 잠근 건 풀지 않아요
  assert.equal(out.reason, 'busy'); assert.equal(store.has('autotrade:log'), false);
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

test('코스피200 기록: 엔진이 받은 값을 5분 묶음마다 한 번만 남긴다(밤의 실제·백테스트 비교용)', async () => {
  Date.now = () => clock;
  reset(); index = -3.2; prices[A] = 0;
  await run('2026-12-15T14:59'); // 14:55 묶음
  await run('2026-12-15T15:01'); // 15:00 묶음
  await run('2026-12-15T15:03'); // 같은 묶음 → 저장 안 함
  index = -2.5;
  await run('2026-12-15T15:06'); // 15:05 묶음
  const day = JSON.parse(store.get('index:tape:v1')).days['2026-12-15'];
  assert.deepEqual(day.pts.map((p) => p[0]), [899, 901, 906]);
  assert.equal(day.prevClose, Math.round((96.8 / 0.968) * 100) / 100); // 값 ÷ (1 + 등락률)
  assert.equal(day.open, 100);
  Date.now = realNow;
});
