// 모의투자 주문: 가짜 증권사에 주문을 내 보며, 같은 주문이 두 번 나가지 않는지·한도와 멈춤이 지켜지는지·잔고가 다르면 멈추는지 확인해요(인터넷 안 씀).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
Object.assign(process.env, { KV_REST_API_URL: 'http://kv.test', KV_REST_API_TOKEN: 't' });
const M = await import('../api/_broker.js');
const { default: status } = await import('../api/auto-trade-status.js');
const ENV = { KIS_PAPER_APP_KEY: 'paperkey', KIS_PAPER_APP_SECRET: 's', KIS_PAPER_ACCOUNT: '12345678-01' };

const store = new Map();
let clock = 0, email = 'me@test.kr';
let bank, sent, saveOk, stopNow;
Date.now = () => clock;
const J = (o, headers = {}) => new Response(JSON.stringify(o), { headers });
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith('http://kv.test')) {
    const c = JSON.parse(opts.body);
    if (c[0] === 'GET') return J({ result: store.get(c[1]) ?? null });
    if (c[0] === 'MGET') return J({ result: c.slice(1).map((k) => store.get(k) ?? null) });
    if (c[0] === 'SET') { if (c.includes('NX') && store.has(c[1])) return J({ result: null }); store.set(c[1], c[2]); return J({ result: 'OK' }); }
    if (c[0] === 'MSET') { for (let i = 1; i < c.length; i += 2) store.set(c[i], c[i + 1]); return J({ result: 'OK' }); }
    if (c[0] === 'DEL') { store.delete(c[1]); return J({ result: 1 }); }
    return J({ result: null });
  }
  if (u.includes('identitytoolkit')) return J({ users: [{ localId: 'u1', email }] });
  assert.ok(u.startsWith(M.PAPER_BASE), '모의투자 주소가 아닌 곳을 불렀어요: ' + u);
  if (u.includes('/oauth2/')) return J({ access_token: 'tok', expires_in: 86400 });
  const hms = new Date(clock + 9 * 3600000).toISOString().slice(11, 19).replace(/:/g, '');
  if (u.includes('/order-cash')) {
    const b = JSON.parse(opts.body), side = opts.headers.tr_id === 'VTTC0012U' ? 'buy' : 'sell', mode = bank.next.shift() || 'fill';
    sent.push(`${side} ${b.PDNO} ${b.ORD_QTY}`);
    if (mode === 'reject') return J({ rt_cd: '1', msg_cd: 'X', msg1: '주문 가능 금액이 없습니다' });
    if (mode === 'busy') return new Response(JSON.stringify({ rt_cd: '1', msg_cd: 'EGW00201', msg1: '초당 거래건수를 초과' }), { status: 500 });
    if (mode === 'lost') throw new Error('timeout'); // 증권사에 닿지 못했어요
    const q = Number(b.ORD_QTY), filled = mode === 'wait' ? 0 : mode === 'half' ? Math.floor(q / 2) : q, avg = Number(b.ORD_UNPR) || 10000;
    const no = String(++bank.no).padStart(10, '0');
    bank.orders.push({ odno: no.replace(/^0+/, ''), orgn_odno: '', ord_dt: bank.date, ord_tmd: hms, pdno: b.PDNO, sll_buy_dvsn_cd: side === 'buy' ? '02' : '01', ord_qty: b.ORD_QTY, tot_ccld_qty: String(filled), avg_prvs: String(filled ? avg : 0), rmn_qty: String(q - filled) });
    bank.held[b.PDNO] = (bank.held[b.PDNO] || 0) + (side === 'buy' ? filled : -filled);
    if (mode === 'silent') throw new Error('timeout'); // 주문은 들어갔는데 답만 못 받았어요
    return J({ rt_cd: '0', output: { ODNO: no, KRX_FWDG_ORD_ORGNO: '00950', ORD_TMD: hms } });
  }
  if (u.includes('/order-rvsecncl')) { const b = JSON.parse(opts.body), o = bank.orders.find((x) => Number(x.odno) === Number(b.ORGN_ODNO)); sent.push('cancel ' + o.pdno); o.rmn_qty = '0'; return J({ rt_cd: '0', output: {} }); }
  if (u.includes('/inquire-daily-ccld')) { // 한 쪽에 2개씩 나눠 줘요(이어 받기 확인)
    const at = Number(new URL(u).searchParams.get('CTX_AREA_NK100')) || 0, list = bank.orders.slice().reverse();
    return J({ rt_cd: '0', output1: list.slice(at, at + 2), ctx_area_nk100: String(at + 2) }, { tr_cont: at + 2 < list.length ? 'M' : 'D' });
  }
  if (u.includes('/inquire-balance')) return J({ rt_cd: '0', output1: Object.entries(bank.held).map(([pdno, q]) => ({ pdno, hldg_qty: String(q) })), output2: [{ tot_evlu_amt: String(bank.total), prvs_rcdl_excc_amt: String(bank.cash ?? bank.total) }] }, { tr_cont: 'D' });
  throw new Error('모르는 주소 ' + u);
};
const at = (s) => Date.parse(s + ':00+09:00');
let state, cfg;
function reset(more = {}) {
  store.clear(); sent = []; saveOk = true; stopNow = false;
  bank = { orders: [], held: {}, next: [], no: 0, total: 10_000_000, date: '20261228' };
  state = M.newBrokerState(); cfg = M.brokerConfig({ on: true, ...more });
}
const T = (side, qty = 10, o = {}) => ({ ts: clock, market: 'KR', strategy: 'dip-avg', symbol: '005930', name: '삼성전자', side, qty, price: 10000, ...o });
// 엔진 한 번: 저장소에 갔다 온 것처럼 상태를 복사해서 이어가요
async function run(time, trades = [], o = {}) {
  clock = at(`2026-12-28T${time}`);
  M.enqueueTrades(state, trades.map((t) => ({ ...t, ts: t.old ? clock - t.old : clock })), cfg, clock);
  const saved = { v: JSON.stringify(state) };
  const out = await M.runBroker({
    state: JSON.parse(saved.v), cfg, client: M.paperClient(ENV, { gapMs: 0 }), today: '2026-12-28', minutes: Number(time.slice(3)) || 1, canSend: true, deadline: clock + 1000,
    save: async (s) => { if (!saveOk) return null; saved.v = JSON.stringify(s); return 'OK'; }, readConfig: async () => (stopNow ? { ...cfg, on: false } : cfg), ...o
  });
  state = JSON.parse(saved.v);
  return out;
}
const last = () => state.orders.at(-1);

test('산 만큼 장부에 적고, 팔면 비운다. 끝난 뒤 잔고도 맞다', async () => {
  reset();
  await run('09:01', [T('BUY')]);
  assert.deepEqual(sent, ['buy 005930 10']);
  assert.equal(last().status, 'open');
  await run('09:02');
  assert.equal(last().status, 'done');
  assert.deepEqual(state.book['dip-avg']['005930'], { qty: 10, cost: 100500, name: '삼성전자' }); // 0.5% 위 지정가
  await run('09:03', [T('PARTIAL_TAKE', 4, { partial: true })]); await run('09:04');
  assert.equal(state.book['dip-avg']['005930'].qty, 6);
  await run('09:05', [T('TAKE_PROFIT', 99)]); await run('09:06'); // 다 팔기는 실제로 가진 만큼만
  assert.deepEqual(sent, ['buy 005930 10', 'sell 005930 4', 'sell 005930 6']);
  assert.deepEqual(state.book, {});
  assert.equal(state.halt, null); assert.equal(state.stats.mismatch, 0);
});
test('답을 못 받아도 다시 보내지 않고, 들어간 주문을 찾아 이어 간다', async () => {
  reset(); bank.next = ['silent'];
  await run('09:01', [T('BUY')]);
  assert.equal(last().status, 'sending');
  await run('09:02'); await run('09:03'); await run('09:10');
  assert.deepEqual(sent, ['buy 005930 10']);
  assert.equal(last().status, 'done'); assert.equal(state.book['dip-avg']['005930'].qty, 10); assert.equal(state.halt, null);
});
test('증권사에 닿지 못한 주문은 1분 넘게 확인한 뒤 닫고, 사기는 다시 보내지 않는다', async () => {
  reset(); bank.next = ['lost'];
  await run('09:01', [T('BUY')]); await run('09:02'); await run('09:04');
  assert.equal(last().status, 'failed'); assert.deepEqual(sent, ['buy 005930 10']); assert.equal(state.halt, null);
});
test('보낸다는 표시를 저장하지 못하면 보내지 않는다', async () => {
  reset(); await run('09:01'); saveOk = false;
  await run('09:02', [T('BUY')]); assert.deepEqual(sent, []);
});
test('초당 횟수에 걸리면 다음 실행에서 한 번만 다시 보낸다', async () => {
  reset(); bank.next = ['busy'];
  await run('09:01', [T('BUY')]); assert.equal(last().status, 'queued');
  await run('09:02'); await run('09:03');
  assert.deepEqual(sent, ['buy 005930 10', 'buy 005930 10']); // 첫 번째는 증권사가 받지 않은 것이 확실해요
  assert.equal(bank.orders.length, 1); assert.equal(state.stats.sent, 1);
});
test('안 사지면 3분 뒤 취소하고, 일부만 사졌으면 산 만큼만 적는다', async () => {
  reset(); bank.next = ['half'];
  await run('09:01', [T('BUY')]); await run('09:02'); assert.equal(last().status, 'open');
  await run('09:05'); await run('09:06');
  assert.deepEqual(sent, ['buy 005930 10', 'cancel 005930']);
  assert.equal(last().status, 'done'); assert.equal(state.book['dip-avg']['005930'].qty, 5);
});
test('한도: 금액·횟수·하루 손실·쓸 돈을 넘거나 오래된 신호면 사지 않고, 팔기는 막지 않는다', async () => {
  const why = async (c, trade, before) => { reset(c); await run('09:01'); if (before) before(); await run('09:02', [T('BUY', 10, trade)]); return sent.length ? 'sent' : last().why; };
  assert.match(await why({ maxOrder: 50_000 }), /한 번 한도/);
  assert.match(await why({ capital: 100_000 }), /쓸 수 있는 돈/);
  assert.match(await why({}, { old: 200_000 }), /3분/);
  assert.match(await why({}, {}, () => { state.day.start = 10_000_000; state.total = 9_600_000; }), /손실/);
  assert.match(await why({ maxBuys: 1 }, {}, () => { state.day.buys = 1; }), /1번/);
  assert.equal(await why({}), 'sent');
  await run('09:03'); state.total = 1; state.day.buys = 99;
  await run('09:04', [T('STOP_LOSS')]);
  assert.deepEqual(sent, ['buy 005930 10', 'sell 005930 10']);
});
test('멈춤: 켜지기 전 산 주식은 안 팔고, 멈추면 새 주문을 막고 안 사진 주문을 취소하고, 다시 켜면 밀린 팔기를 한다', async () => {
  reset(); await run('09:01', [T('TAKE_PROFIT')]); assert.deepEqual(sent, []); assert.equal(state.orders.length, 0);
  stopNow = true; await run('09:02', [T('BUY')]); assert.deepEqual(sent, []); // 실행 중에 눌러도 멈춰요
  stopNow = false; await run('09:03'); await run('09:04'); assert.equal(state.book['dip-avg']['005930'].qty, 10);
  bank.next = ['wait']; await run('09:05', [T('BUY', 3, { symbol: '000660' })]);
  cfg.on = false; await run('09:06', [T('STOP_LOSS'), T('BUY', 1, { symbol: '035420' })]);
  assert.deepEqual(sent, ['buy 005930 10', 'buy 000660 3', 'cancel 000660']);
  cfg.on = true; await run('09:07'); await run('09:08');
  assert.equal(sent.at(-1), 'sell 005930 10'); assert.deepEqual(state.book, {});
});
test('잔고가 두 번 이어서 다르면 멈추고 한 번만 알리고, 다시 시작하면 잔고에 맞춘다', async () => {
  reset(); bank.held = { 111111: 7 }; // 연결 전부터 있던 주식은 문제가 아니에요
  await run('09:01', [T('BUY')]); await run('09:02'); assert.equal(state.mis, 0);
  bank.held['005930'] = 8;
  assert.equal((await run('09:10')).notify, null);
  assert.match((await run('09:11')).notify, /005930 기록 10주 · 실제 8주/);
  assert.equal((await run('09:20', [T('BUY')])).notify, null);
  assert.equal(sent.length, 1); assert.equal(state.stats.mismatch, 1);
  clock = at('2026-12-28T09:21'); cfg.resumeAt = clock;
  await run('09:22'); assert.equal(state.halt, null); assert.equal(state.book['dip-avg']['005930'].qty, 8);
  await run('09:23', [T('TAKE_PROFIT')]); assert.equal(sent.at(-1), 'sell 005930 8');
});
test('거절이 3번 이어지면 멈춘다', async () => {
  reset(); bank.next = ['reject', 'reject', 'reject'];
  const out = await run('09:01', ['005930', '000660', '035420', '035720'].map((symbol) => T('BUY', 1, { symbol })));
  assert.match(out.notify, /3번 이어서 거절/); assert.equal(sent.length, 3);
});
test('팔기가 거절되면 가상계좌와 비교해 다시 팔고, 하루 3번 안 되면 멈춘다', async () => {
  reset(); await run('09:01', [T('BUY')]); await run('09:02');
  const step = async (t) => { clock = at(`2026-12-28T${t}`); M.catchUp(state, () => ({}), cfg, clock, '2026-12-28'); return run(t); };
  assert.equal(M.catchUp(state, () => ({ '005930': {} }), cfg, clock, '2026-12-28'), 0); // 가상계좌도 들고 있으면 그대로
  bank.next = ['reject']; await run('09:03', [T('STOP_LOSS')]);
  await step('09:04'); await step('09:05');
  assert.deepEqual(state.book, {}); assert.equal(sent.length, 3);
  reset(); await run('09:01', [T('BUY')]); await run('09:02');
  for (const t of ['09:03', '09:04', '09:05', '09:06']) { bank.next = ['reject']; state.rejects = 0; await step(t); }
  assert.equal(state.halt.kind, 'sell'); assert.equal(sent.length, 4);
});
test('같은 기록을 두 번 넣어도 주문은 한 번, 미국 매매는 넣지 않는다', () => {
  reset(); clock = at('2026-12-28T09:01');
  const t = T('BUY');
  assert.equal(M.enqueueTrades(state, [t, t, T('BUY', 1, { market: 'US', symbol: 'NVDA' })], cfg, clock), 1);
  assert.equal(M.enqueueTrades(state, [t], cfg, clock), 0);
});
test('살 때 가격은 호가 단위에 맞고, 가상 가격보다 0.5% 넘게 비싸지 않다', () => {
  for (const [p, want] of [[10000, 10050], [70300, 70600], [176500, 177300], [528000, 530000], [1000, 1005]]) assert.equal(M.buyLimitPrice(p, '005930'), want);
});
test('실전 주문 주소와 거래 코드는 코드 어디에도 없다', () => {
  const dir = new URL('../api/', import.meta.url);
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    const code = fs.readFileSync(new URL(f, dir), 'utf8');
    assert.ok(!/TTTC\d|TTTS\d|TTTT\d/.test(code.replace(/\bVTTC\d/g, '')), f);
    if (f !== '_broker.js') assert.ok(!/\/trading\//.test(code), f + '에서 주문 주소를 불러요');
  }
  const b = fs.readFileSync(new URL('_broker.js', dir), 'utf8');
  assert.ok(!b.includes('openapi.koreainvestment.com')); assert.ok(!/KIS_APP_(KEY|SECRET)/.test(b));
});

/* ---- 주인 잠금 ---- */
async function call(action, method, body, auth = 'Bearer x', query = {}) {
  let code = 200, out;
  const res = { status: (c) => { code = c; return res; }, json: (o) => { out = o; return res; }, setHeader() {} };
  await status({ query: { action, ...query }, headers: auth ? { authorization: auth } : {}, method, body }, res);
  return { code, out };
}
test('주인만 바꿀 수 있다: 다른 사람·이메일 미설정은 막는다', async () => {
  reset(); delete process.env.OWNER_EMAIL;
  assert.equal((await call('strategy-toggle', 'POST', { strategyId: 'momentum', enabled: false })).code, 403); // 안 정했으면 아무도
  process.env.OWNER_EMAIL = ' Me@Test.kr ';
  email = 'other@test.kr';
  for (const [a, m] of [['strategy-toggle', 'POST'], ['config', 'POST'], ['cost-config', 'POST'], ['broker', 'GET'], ['broker', 'POST'], ['chat', 'POST']]) assert.equal((await call(a, m, { op: 'stop' })).code, 403, a);
  assert.equal(store.size, 0);
  assert.equal((await call('broker', 'GET', null, null)).code, 401);
  email = 'me@test.kr';
  assert.equal((await call('broker', 'GET')).code, 200);
  assert.equal((await call('strategy-toggle', 'POST', { strategyId: 'momentum', enabled: false })).code, 200);
});
test('시작은 연결이 돼야 하고, 한도는 정한 범위 안으로만 저장된다', async () => {
  reset(); process.env.OWNER_EMAIL = 'me@test.kr';
  assert.equal((await call('broker', 'POST', { op: 'start' })).code, 400); // 키가 없음
  Object.assign(process.env, ENV);
  assert.equal((await call('broker', 'POST', { op: 'start' })).out.broker.on, true);
  const r = await call('broker', 'POST', { op: 'limits', limits: { maxOrder: 1e12, maxLossPct: 'x', on: false } });
  assert.equal(r.out.broker.limits.maxOrder, 10_000_000); assert.equal(r.out.broker.limits.maxLossPct, 3); assert.equal(r.out.broker.on, true);
  assert.equal((await call('broker', 'POST', { op: 'stop' })).out.broker.on, false);
  assert.deepEqual(sent, []); // 이 주소는 주문을 내지 않아요
});
test('잔고는 켜기 전에도 보이고, 5분 안에는 다시 묻지 않고, 못 받아도 예전 값을 보여 준다', async () => {
  reset(); process.env.OWNER_EMAIL = 'me@test.kr'; Object.assign(process.env, ENV); clock = at('2026-12-28T10:00');
  const view = async (q) => (await call('broker', 'GET', null, 'Bearer x', q)).out;
  assert.equal((await view({})).broker.money, null);
  bank.cash = 7_000_000;
  const m = (await view({ live: '1' })).broker.money;
  assert.deepEqual([m.total, m.cash, m.stocks], [10_000_000, 7_000_000, 3_000_000]);
  bank.total = 11_000_000; clock += 60_000;
  assert.equal((await view({ live: '1' })).broker.money.total, 10_000_000);
  clock += 300_000;
  assert.equal((await view({ live: '1' })).broker.money.total, 11_000_000);
  assert.equal((await view({})).broker.money.total, 11_000_000);
  assert.deepEqual(sent, []);
});
test('같이 시작: 국내 가상계좌만 1천만원으로 되돌리고, 옛 계좌는 보관하고, 기록과 미국은 그대로 둔다', async () => {
  reset(); process.env.OWNER_EMAIL = 'me@test.kr'; Object.assign(process.env, ENV);
  const P = 'autotrade:strategy:evolved:positions:kr', C = 'autotrade:strategy:evolved:cash:kr', U = 'autotrade:strategy:us-index:positions:us';
  const pos = { '005930': { name: '삼성전자', qty: 3, avgPrice: 180000, entryDate: '2026-12-22' } }, old = { startedAt: 1, date: '2026-12-21', extra: 0 };
  const put = (k, v) => store.set(k, JSON.stringify(v)), val = (k) => JSON.parse(store.get(k) ?? 'null');
  const fill = () => { put(P, pos); put(C, 9_500_000); put(U, { SPYM: { qty: 1 } }); put('autotrade:wallet', old); put('autotrade:wallet:before', { keep: 1 }); put('autotrade:log', [{ a: 1 }]); put('autotrade:trades:2026-12-23', [{ b: 1 }]); };
  const go = () => call('broker', 'POST', { op: 'start', together: true });
  fill();
  clock = at('2026-12-28T10:00'); assert.equal((await go()).code, 400); // 장중엔 안 돼요
  clock = at('2026-12-28T16:30'); assert.equal((await go()).code, 400);
  bank.held = { '000660': 1 }; clock = at('2026-12-28T17:30'); assert.equal((await go()).code, 400); // 모의계좌에 주식이 있으면 안 돼요
  bank.held = {}; assert.deepEqual(val(P), pos); assert.equal(val('broker:config'), null);
  email = 'other@test.kr'; assert.equal((await go()).code, 403); email = 'me@test.kr';
  const r = await go();
  assert.equal(r.code, 200); assert.equal(r.out.broker.on, true);
  assert.deepEqual(val(P), {}); assert.equal(val(C), 10_000_000);
  const w = val('autotrade:wallet');
  assert.equal(w.date, '2026-12-29'); assert.deepEqual(w.prev, old);
  assert.deepEqual(val(w.beforeKey).accounts[P], pos); assert.equal(val(w.beforeKey).accounts[C], 9_500_000);
  assert.deepEqual(val('autotrade:wallet:before'), { keep: 1 });
  assert.deepEqual(val(U), { SPYM: { qty: 1 } }); assert.deepEqual(val('autotrade:log'), [{ a: 1 }]); assert.deepEqual(val('autotrade:trades:2026-12-23'), [{ b: 1 }]);
  assert.match(val('autotrade:strategy-changes')[0].id, /-reset-/); // 기록 맞춰보기·합격 기준표가 새로 세요
  assert.deepEqual(sent, []);
  // 아침 8시 50분 전이면 그날부터
  reset(); fill(); clock = at('2026-12-29T08:00'); assert.equal((await go()).code, 200); assert.equal(val('autotrade:wallet').date, '2026-12-29');
});

test('기능 점검표: 키가 있으면 "없다"고 하지 않고, 멈춘 건 멈췄다고 알린다', async () => {
  const items = async (halt) => {
    reset(); clock = at('2026-12-28T22:10');
    store.set('broker:config', JSON.stringify({ on: true, onAt: clock }));
    store.set('broker:state', JSON.stringify(Object.assign(M.newBrokerState(), { checkedDate: '2026-12-28', halt })));
    assert.equal((await call('health-run', 'GET')).code, 200);
    return Object.fromEntries(JSON.parse(store.get('health:v1')).items.map((x) => [x.id, x]));
  };
  process.env.OWNER_EMAIL = 'me@test.kr'; Object.assign(process.env, ENV);
  const good = await items(null);
  assert.equal(good.broker.status, 'ok', good.broker.note); assert.equal(good.owner.status, 'ok');
  assert.match((await items({ at: clock, kind: 'reject', text: 'x' })).broker.note, /멈췄어요/);
  delete process.env.KIS_PAPER_APP_KEY; delete process.env.OWNER_EMAIL;
  const bad = await items(null);
  assert.equal(bad.broker.status, 'bad'); assert.equal(bad.owner.status, 'bad');
  Object.assign(process.env, ENV);
});

test('잔고 실패 문구: 그 뒤에 잔고를 다시 받았으면 사라지고, 아직 못 받았으면 남는다', () => {
  reset();
  Object.assign(state, { total: 10_000_000, cash: 10_000_000, checkedAt: 1000, lastError: { at: 2000, text: '답을 받지 못했어요' } });
  const err = (seen) => M.brokerView(state, cfg, true, {}, seen).lastError;
  assert.equal(err(null).text, '답을 받지 못했어요');
  assert.ok(err({ total: 1, cash: 1, at: 1500 })); // 실패하기 전에 받은 잔고
  assert.equal(err({ total: 1, cash: 1, at: 3000 }), null);
});
