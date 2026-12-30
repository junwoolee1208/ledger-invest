// 목표가에 미리 걸어 두는 팔기와 "1분에 두 번 보기"를 엔진 전체로 확인해요(가짜 시계·시세·증권사, 인터넷 안 씀).
// 가장 중요한 것: 걸어 둔 주문과 다른 팔기가 겹쳐도 가진 것보다 많이 팔지 않아야 해요.
import test from 'node:test';
import assert from 'node:assert/strict';
Object.assign(process.env, { KV_REST_API_URL: 'http://kv.test', KV_REST_API_TOKEN: 't', KIS_APP_KEY: 'realkey', KIS_APP_SECRET: 't', AUTO_TRADE_SECRET: 't', ANTHROPIC_API_KEY: '',
  KIS_PAPER_APP_KEY: 'paperkey', KIS_PAPER_APP_SECRET: 'p', KIS_PAPER_ACCOUNT: '1234567801' });
const store = new Map(), J = (o) => new Response(JSON.stringify(o));
let clock = 0, px, high, orders, held, log, mode, quotes, onQuote, index = -0.5;
Date.now = () => clock;
const ymd = () => new Date(clock + 324e5).toISOString().slice(0, 10).replace(/-/g, ''), hms = () => new Date(clock + 324e5).toISOString().slice(11, 19).replace(/:/g, '');
const fill = (o, n, avg) => { o.tot_ccld_qty = String(Number(o.tot_ccld_qty) + n); o.rmn_qty = String(Number(o.rmn_qty) - n); o.avg_prvs = String(avg); held[o.pdno] = (held[o.pdno] || 0) + (o.sll_buy_dvsn_cd === '02' ? n : -n); assert.ok(held[o.pdno] >= 0, '가진 것보다 많이 팔았어요'); };
globalThis.fetch = async (url, opts = {}) => {
  const u = String(url);
  if (u.startsWith('http://kv.test')) {
    const c = JSON.parse(opts.body);
    if (c[0] === 'GET') return J({ result: store.get(c[1]) ?? null });
    if (c[0] === 'MGET') return J({ result: c.slice(1).map((k) => store.get(k) ?? null) });
    if (c[0] === 'SET' || c[0] === 'MSET') { for (let i = 1; i + 1 < c.length; i += 2) { store.set(c[i], c[i + 1]); if (c[0] === 'SET') break; } return J({ result: 'OK' }); }
    return J({ result: null });
  }
  if (u.includes('openapivts')) {
    clock += 1200; // 진짜로 기다리지 않게 시계를 돌려요(모의투자는 1초에 한 번)
    if (u.includes('/oauth2/')) return J({ access_token: 'papertok', expires_in: 86400 });
    if (u.includes('/order-cash')) {
      const b = JSON.parse(opts.body), buy = opts.headers.tr_id === 'VTTC0012U', q = Number(b.ORD_QTY), limit = !buy && b.ORD_DVSN === '00';
      log.push(`${buy ? 'buy' : limit ? 'rest' : 'sell'} ${q}${limit ? ' @' + b.ORD_UNPR : ''}`);
      if (limit && mode === 'reject') return J({ rt_cd: '1', msg_cd: 'X', msg1: '거절' });
      // 증권사처럼: 걸어 둔 주문에 묶인 주식은 또 팔 수 없어요
      const locked = orders.filter((o) => o.sll_buy_dvsn_cd === '01' && o.pdno === b.PDNO).reduce((t, o) => t + Number(o.rmn_qty), 0);
      if (!buy && q > (held[b.PDNO] || 0) - locked) { log.push('no-stock'); return J({ rt_cd: '1', msg_cd: 'X', msg1: '잔고 부족' }); }
      const o = { odno: String(orders.length + 1), ord_dt: ymd(), ord_tmd: hms(), pdno: b.PDNO, sll_buy_dvsn_cd: buy ? '02' : '01', ord_qty: b.ORD_QTY, tot_ccld_qty: '0', avg_prvs: '0', rmn_qty: b.ORD_QTY, limit: Number(b.ORD_UNPR) };
      orders.push(o);
      if (!limit) fill(o, q, buy ? o.limit : px);
      return J({ rt_cd: '0', output: { ODNO: o.odno, KRX_FWDG_ORD_ORGNO: '1' } });
    }
    if (u.includes('/order-rvsecncl')) {
      const o = orders.find((x) => x.odno === JSON.parse(opts.body).ORGN_ODNO); log.push('cancel');
      if (mode === 'busy') { mode = null; return J({ rt_cd: '1', msg_cd: 'EGW00201', msg1: '초당 거래건수 초과' }); }
      if (mode === 'race') fill(o, 3, o.limit); // 취소가 닿기 직전에 3주가 팔렸어요
      if (!Number(o.rmn_qty)) return J({ rt_cd: '1', msg_cd: 'X', msg1: '취소할 수량 없음' });
      o.rmn_qty = '0'; return J({ rt_cd: '0', output: {} });
    }
    if (u.includes('/inquire-daily-ccld')) return J({ rt_cd: '0', output1: orders });
    if (u.includes('/inquire-balance')) return J({ rt_cd: '0', output1: Object.entries(held).map(([pdno, q]) => ({ pdno, hldg_qty: String(q) })), output2: [{ tot_evlu_amt: '10000000' }] });
  }
  if (u.includes('/oauth2/')) return J({ access_token: 'tok', expires_in: 86400 });
  if (u.includes('inquire-index-price')) return J({ rt_cd: '0', output: { bstp_nmix_prpr: String(100 + index), bstp_nmix_oprc: '100', bstp_nmix_prdy_ctrt: String(index) } });
  if (u.includes('/inquire-price?')) {
    const mine = u.includes('INPUT_ISCD=' + A);
    if (mine && onQuote) onQuote(++quotes);
    const p = mine ? px : 10000;
    return J({ rt_cd: '0', output: { stck_prpr: String(p), prdy_ctrt: String((p / 10000 - 1) * 100), stck_oprc: '10000', stck_hgpr: String(mine ? high : 10000), stck_lwpr: String(p), wghn_avrg_stck_prc: String(p) } });
  }
  return J({});
};
const { default: engine, SECOND_LOOK } = await import('../api/auto-trade-check.js');
const { FIXED_UNIVERSE } = await import('../api/_universe.js');
const { LINEUP_VERSION, keysFor } = await import('../api/_strategies.js');
const { restPriceOf, restFilled } = await import('../api/_methods.js');
const A = FIXED_UNIVERSE[0].symbol, get = (k) => JSON.parse(store.get(k) || 'null'), broker = () => get('broker:state');
let id = 'dip-solo';
const pos = () => (get(keysFor(id, 'KR').positionsKey) || {})[A];
async function run(at, price, hi) {
  clock = Date.parse(at + ':00+09:00'); if (price) px = price; high = hi || Math.max(10000, px); quotes = 0;
  let out; const res = { status: () => res, json: (o) => { out = o; return res; }, setHeader() {} };
  await engine({ query: { key: 't' }, headers: {}, method: 'GET' }, res);
  assert.ok(out && out.ok, JSON.stringify(out));
  return out.actions.map((a) => `${a.side} ${a.price}`);
}
// 9,400원에 사고, 다음 날 아침 목표가(+5% = 9,870원)에 걸어 둔 상태까지
async function start(strategy = 'dip-solo') {
  id = strategy; SECOND_LOOK.atMs = 0; mode = null; onQuote = null; index = -0.5;
  store.clear(); orders = []; held = {}; log = [];
  const off = Object.fromEntries(['selective', 'breakout', 'momentum', 'evolved', 'inverse', 'dip-avg', 'dip-solo', 'crash-rebound', 'new-high'].map((k) => [k, k === strategy]));
  store.set('autotrade:config', JSON.stringify({ enabled: true, newsMode: 'off', lineup: LINEUP_VERSION, strategies: off, dipAvgDays: 'all', calmRest: 'all' }));
  store.set('broker:config', JSON.stringify({ on: true }));
  assert.deepEqual(await run('2026-12-28T15:01', 9400), ['BUY 9400']);
  await run('2026-12-28T15:02'); await run('2026-12-28T15:03');
  const q = pos().qty; assert.deepEqual(log, [`buy ${q}`, `rest ${q} @${strategy === 'dip-avg' ? 9690 : 9870}`]);
  return q;
}
const clean = () => { const s = broker(); assert.equal(s.halt, null); assert.equal(s.stats.mismatch, 0); assert.ok(!log.includes('no-stock')); };

test('목표가를 스치고 내려와도 걸어 둔 가격에 팔리고, 모의투자도 한 번만 판다', async () => {
  await start(); log = []; const o = orders.at(-1);
  fill(o, Number(o.rmn_qty), 9870); // 1분 사이에 9,900원까지 올랐다가 다시 내려왔어요
  assert.deepEqual(await run('2026-12-28T15:04', 9500, 10010), ['TAKE_PROFIT 9870']);
  await run('2026-12-28T15:05', 9500, 10010);
  assert.deepEqual(log, []); assert.deepEqual(broker().book, {}); assert.equal(held[A], 0); clean();
  assert.match(broker().orders.at(-1).why, /걸어 둔 주문으로/);
});
test('딱 닿기만 했거나, 걸기 전에 높았던 값으로는 팔린 것으로 치지 않는다', () => {
  const p = { rest: { d: 'a', p: 9870, hi: 9400 } }, q = (price, high) => ({ price, high });
  assert.equal(restFilled(p, q(9500, 9870), 'a'), false); assert.equal(restFilled(p, q(9500, 9880), 'a'), true);
  assert.equal(restFilled(p, q(9870, 9870), 'a'), true); assert.equal(restFilled(p, q(9900, 9990), 'b'), false); // 어제 걸어 둔 건 장이 끝나며 없어졌어요
  assert.equal(restFilled({ rest: { d: 'a', p: 9870, hi: 10000 } }, q(9500, 10000), 'a'), false);
  assert.equal(restFilled({}, q(9900, 9990), 'a'), false);
});
test('걸어 두는 가격은 호가 단위에 맞고, 상한가를 넘으면 걸지 않는다', () => {
  const q = (price, changePct = 0) => ({ price, changePct });
  for (const [take, want] of [[9870, 9870], [9870.1, 9880], [182310.5, 182400], [51510, 51600], [525000, 525000]]) assert.equal(restPriceOf(take, q(take * 0.97)), want);
  assert.equal(restPriceOf(10400, q(7000, -12.5)), null); assert.equal(restPriceOf(null, q(1)), null);
});
test('손절할 때: 걸어 둔 주문을 먼저 취소하고, 그 사이 팔린 만큼 빼고 남은 것만 판다', async () => {
  for (const m of [null, 'race']) {
    const q = await start(); log = []; mode = m;
    assert.deepEqual(await run('2026-12-28T15:05', 8900), ['STOP_LOSS 8900']);
    assert.deepEqual(log, ['cancel', `sell ${m ? q - 3 : q}`]);
    await run('2026-12-28T15:06'); await run('2026-12-28T15:07');
    assert.equal(held[A], 0); assert.deepEqual(broker().book, {}); assert.equal(log.length, 2); clean();
  }
});
test('취소가 막히면 취소된 것으로 적지 않고, 다음에 다시 취소한 뒤에 판다', async () => {
  const q = await start(); log = []; mode = 'busy';
  await run('2026-12-28T15:05', 8900); assert.deepEqual(log, ['cancel']); assert.equal(held[A], q);
  await run('2026-12-28T15:06'); await run('2026-12-28T15:07');
  assert.deepEqual(log, ['cancel', 'cancel', `sell ${q}`]); assert.equal(held[A], 0); clean();
});
test('장이 끝나면 없어지고 다음 날 아침 다시 건다. 어제 주문이 남아 보이지 않는다', async () => {
  const q = await start(); log = []; orders.at(-1).rmn_qty = '0';
  await run('2026-12-29T09:00', 9500); await run('2026-12-29T09:01'); await run('2026-12-29T09:02');
  assert.deepEqual(log, [`rest ${q} @9870`]);
  assert.equal(broker().orders.filter((o) => o.rest && o.status === 'open').length, 1); clean();
});
test('평단 낮추기: 더 살 때는 취소하고 사고, 새 평단의 목표가에 다시 건다', async () => {
  const q = await start('dip-avg'); log = []; orders.at(-1).rmn_qty = '0';
  await run('2026-12-29T09:05', 8900); await run('2026-12-29T09:06'); await run('2026-12-29T09:07');
  assert.equal(log.filter((x) => x.startsWith('buy')).length, 1);
  const p = pos(); assert.equal(p.adds, 1); assert.equal(broker().book['dip-avg'][A].qty, p.qty); assert.ok(p.qty > q);
  assert.equal(log.at(-1), `rest ${p.qty} @${p.rest.p}`); assert.ok(p.rest.p >= p.avgPrice * 1.033 && p.rest.p < p.avgPrice * 1.033 + 10);
  assert.equal(orders.filter((o) => o.sll_buy_dvsn_cd === '01' && Number(o.rmn_qty)).length, 1); clean();
});
test('멈추면 걸어 둔 주문도 취소하고, 거절되면 같은 값으로 다시 걸지 않으며 멈추지도 않는다', async () => {
  await start(); log = [];
  store.set('broker:config', JSON.stringify({ on: false }));
  await run('2026-12-28T15:05'); await run('2026-12-28T15:06'); assert.deepEqual(log, ['cancel']);
  const q = await start(); orders.at(-1).rmn_qty = '0'; log = []; mode = 'reject';
  for (const t of ['09:00', '09:01', '09:02', '09:03', '09:04']) await run('2026-12-29T' + t, 9500);
  assert.deepEqual(log, [`rest ${q} @9870`]); clean();
  assert.deepEqual(await run('2026-12-29T09:05', 9900), ['TAKE_PROFIT 9870']); assert.equal(log.at(-1), `sell ${q}`); // 예전 방식으로 팔아요
});
test('진화형처럼 넣지 않기로 한 전략은 걸어 두지 않는다', async () => {
  const { REST_IDS } = await import('../api/_methods.js');
  assert.deepEqual(REST_IDS, ['dip-avg', 'dip-solo', 'crash-rebound']);
});
test('1분에 두 번 보기: 두 번째에 손절선에 닿으면 바로 팔고, 기록과 주문은 한 번씩만 남는다', async () => {
  const q = await start(); log = []; SECOND_LOOK.atMs = 5;
  onQuote = (n) => { if (n === 2) px = 8900; }; // 첫 번째 확인 뒤에 떨어졌어요
  assert.deepEqual(await run('2026-12-28T15:05', 9400), ['STOP_LOSS 8900']);
  assert.deepEqual(log, ['cancel', `sell ${q}`]);
  onQuote = null; await run('2026-12-28T15:06'); await run('2026-12-28T15:07');
  assert.equal(get('autotrade:log').filter((e) => e.side === 'STOP_LOSS').length, 1);
  assert.deepEqual(get('autotrade:strategy:dip-solo:pending:kr') || [], []); assert.equal(log.length, 2); clean();
});
test('두 번째에는 새로 사거나 더 사지 않고, 앞 일이 늦었으면 건너뛴다', async () => {
  await start('dip-avg'); log = []; orders.at(-1).rmn_qty = '0'; SECOND_LOOK.atMs = 5;
  onQuote = (n) => { if (n === 2) px = 8900; };
  assert.deepEqual(await run('2026-12-29T09:05', 9300), []); assert.equal(pos().adds, 0); assert.equal(quotes, 2);
  const late = SECOND_LOOK.lateMs; SECOND_LOOK.lateMs = -1; onQuote = () => {};
  await run('2026-12-29T09:06', 9300); assert.equal(quotes, 1); SECOND_LOOK.lateMs = late;
});
test('장이 끝난 뒤 정리: 안 팔린 걸어 둔 주문은 끝난 것으로 적고, 내역에도 쌓이지 않는다', async () => {
  await start(); orders.at(-1).rmn_qty = '0';
  const B = await import('../api/_broker.js'), s = B.brokerState(broker()), cfg = B.brokerConfig({ on: true });
  await B.runBroker({ state: s, cfg, client: B.paperClient(process.env), today: '2026-12-28', minutes: 0, canSend: false, deadline: clock + 15_000, save: async () => 'OK', readConfig: async () => cfg });
  assert.equal(B.brokerBusy(s), false); assert.equal(s.book['dip-solo'][A].qty, held[A]);
  assert.ok(B.brokerView(s, cfg, true, {}, null).orders.every((o) => !o.rest));
});
