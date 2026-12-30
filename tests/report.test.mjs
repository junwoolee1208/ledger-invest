// 평일·주말 보고서: 가짜 저장소·증권사·AI로 끝까지 만들어 봐요(인터넷은 쓰지 않아요).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
Object.assign(process.env, { KV_REST_API_URL: 'http://kv.test', KV_REST_API_TOKEN: 't', KIS_APP_KEY: 'k', KIS_APP_SECRET: 's', ANTHROPIC_API_KEY: 'a' });
const store = new Map(), J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } });
let clock = 0, aiCalls = 0, aiOk = true, noMarket = false, sims = 0;
Date.now = () => clock;
const at = (iso) => { clock = Date.parse(iso + '+09:00'); for (const k of store.keys()) if (/^lock:/.test(k)) store.delete(k); };
const kv = (c) => {
  const [op, ...a] = c, name = String(op).toUpperCase(), get = (k) => (store.has(k) ? JSON.stringify(store.get(k)) : null);
  if (name === 'GET') return get(a[0]);
  if (name === 'MGET') return a.map(get);
  if (name === 'DEL') { a.forEach((k) => store.delete(k)); return a.length; }
  if (name === 'MSET') { for (let i = 0; i < a.length; i += 2) store.set(a[i], JSON.parse(a[i + 1])); return 'OK'; }
  if (name === 'SET') { if (a.includes('NX') && store.has(a[0])) return null; let v = a[1]; try { v = JSON.parse(v); } catch (e) { /* 글자 그대로 */ } store.set(a[0], v); return 'OK'; }
  return name === 'HGETALL' ? [] : 1;
};
const days = []; // 코스피200 일봉(평일마다 하나)
for (let t = Date.parse('2026-08-03'); t <= Date.parse('2027-01-08'); t += 86400000) { const d = new Date(t); if (d.getUTCDay() % 6) days.push(d.toISOString().slice(0, 10).replace(/-/g, '')); }
const HOL = ['2026-12-31', '2027-01-01'];
globalThis.fetch = async (url, opts) => {
  const u = String(url instanceof Request ? url.url : url), q = new URL(u).searchParams;
  if (u.startsWith('http://kv.test')) { const b = JSON.parse(opts.body); return J(u.includes('pipeline') ? b.map((c) => ({ result: kv(c) })) : { result: kv(b) }); }
  if (u.includes('anthropic.com')) {
    aiCalls++;
    if (!aiOk) return J({ error: { type: 'overloaded_error', message: 'x' } }, 529);
    const text = JSON.stringify({ summary: '이번 주는 쉬는 날이 많았어요.', good: ['급락 전략이 벌었어요'], bad: [], next: ['첫 거래일'],
      ideas: [{ title: '반등 확인하고 사기', why: '이유', rule: { name: '반등', gate: 'none', conditions: [{ k: 'change', max: -3 }], window: { start: '15:00', end: '15:15' }, risk: {}, maxHoldDays: 5 } }, { title: '조건 없음', why: '', rule: { conditions: [] } }] });
    return J({ id: 'm', type: 'message', role: 'assistant', model: 'x', stop_reason: 'end_turn', content: [{ type: 'text', text }], usage: { input_tokens: 10, output_tokens: 10 } });
  }
  if (u.includes('/api/backtest')) {
    sims++; const rule = JSON.parse(q.get('rule')); assert.equal(rule.conditions[0].max, -3);
    return J({ ok: true, results: [{ totalReturnPct: 6, maxDrawdownPct: -5, sells: 60, finalEquity: 106, equity: [{ equity: 100 }, { equity: 104 }, { equity: 106 }] }], benchmark: { equalWeightPct: 20 } });
  }
  if (u.includes('tokenP')) return J({ access_token: 'tok', expires_in: 86400 });
  if (u.includes('inquire-investor-daily-by-market')) return J(noMarket ? { rt_cd: '1' } : { rt_cd: '0', output: [{ stck_bsop_date: q.get('FID_INPUT_DATE_1'), bstp_nmix_prdy_ctrt: '-1.25', frgn_ntby_tr_pbmn: '-512300', orgn_ntby_tr_pbmn: '210000', prsn_ntby_tr_pbmn: '300000' }] });
  if (u.includes('inquire-index-category-price')) return J({ rt_cd: '0', output2: [['종합', '-1'], ['대형주', '-1'], ['전기·전자', '-2.4'], ['금융', '0.8'], ['화학', '1.2'], ['화학', '1.2']].map(([n, p]) => ({ hts_kor_isnm: n, bstp_nmix_prdy_ctrt: p })) });
  if (u.includes('inquire-daily-indexchartprice')) return J({ rt_cd: '0', output2: days.filter((d) => d <= q.get('FID_INPUT_DATE_2') && d >= q.get('FID_INPUT_DATE_1') && !HOL.includes(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6)}`) && d <= new Date(clock + 9 * 3600e3).toISOString().slice(0, 10).replace(/-/g, '')).reverse().slice(0, 50).map((d) => { const v = String(300 + days.indexOf(d) * 0.1); return { stck_bsop_date: d, bstp_nmix_oprc: v, bstp_nmix_hgpr: v, bstp_nmix_lwpr: v, bstp_nmix_prpr: v }; }) });
  if (/inquire-investor\?/.test(u)) { const s = q.get('FID_INPUT_ISCD'), n = s === '005930' ? -30000 : s === '000660' ? 50000 : 100; return J({ rt_cd: '0', output: [{ stck_bsop_date: '20270104', frgn_ntby_tr_pbmn: String(n), orgn_ntby_tr_pbmn: String(-n) }] }); }
  if (u.includes('inquire-price')) return J({ rt_cd: '0', output: { stck_prpr: '11000', prdy_ctrt: '1', stck_oprc: '10900', stck_hgpr: '11100', stck_lwpr: '10800', acml_vol: '1000', acml_tr_pbmn: '1000000' } });
  return J({ rt_cd: '1' });
};
const { default: handler } = await import('../api/auto-trade-status.js');
const { keysFor } = await import('../api/_strategies.js');
const R = await import('../api/_report.js');
const call = async (query, cron) => { let code, body; const res = { status(c) { code = c; return res; }, json(o) { body = o; return res; }, setHeader() { return res; } }; await handler({ method: 'GET', query, headers: cron ? { 'user-agent': 'vercel-cron/1.0' } : {} }, res); return { code, ...body }; };
const run = (kind) => call({ action: 'report-run', kind }, true);

store.set('market:kr-holidays', { dates: HOL });
store.set('autotrade:config', { enabled: true, lineup: 3, strategies: { 'dip-avg': true, evolved: true, breakout: true, inverse: true } });
store.set('autotrade:wallet', { date: '2026-12-24' });
store.set(keysFor('dip-avg', 'KR').positionsKey, { '009150': { name: '삼성전기', qty: 10, avgPrice: 10000, entryDate: '2026-12-22' } });
store.set(keysFor('dip-avg', 'KR').cashKey, 9_900_000);
store.set('broker:state', { book: { 'dip-avg': { '999999': { name: '모의전용', qty: 7 } } } });
store.set('backtest:evolution:v2', { date: '2027-01-05', asOf: '2027-01-04', state: 'upFall', sectors: [{ name: '반도체', pct: 9 }, { name: '금융', pct: 1 }, { name: '방산', pct: -4 }], picks: [{ symbol: '005380', name: '현대차', cell: 'jump|upFall|S' }] });
store.set('newswatch:v2', { items: [{ top: true, at: Date.parse('2027-01-04T10:00:00+09:00'), title: '금리 동결', sum: '설명' }, { top: true, at: Date.parse('2027-01-03T10:00:00+09:00'), title: '어제 소식', sum: '' }] });
store.set('autotrade:trades:2027-01-04', [{ date: '2027-01-04', market: 'KR', strategy: 'dip-avg', symbol: '009150', name: '삼성전기', side: 'BUY', qty: 10 }]);
store.set('autotrade:daily:2026-12', { '2026-12-25': { krPnl: 99999, byStrategy: { 'dip-avg': { krPnl: 99999, sells: 1 } } }, '2026-12-29': { krPnl: 13671, byStrategy: { 'dip-avg': { krPnl: 13671, usPnl: 0, buys: 1, sells: 1, wins: 1 } } }, '2026-12-30': { usPnl: 5.5, byStrategy: { 'us-index': { krPnl: 0, usPnl: 5.5, sells: 1, wins: 1 } } } });
store.set('health:last', null);

test('평일 보고서: 장이 끝난 날 저녁에만 만들고, 필요한 내용이 다 들어간다', async () => {
  at('2027-01-04T14:00:00'); assert.equal((await run('day')).skipped, 'market');
  at('2027-01-04T21:20:00'); const r = await run('day'); assert.equal(r.id, 'day:2027-01-04', JSON.stringify(r));
  const d = (await call({ action: 'report' })).report;
  assert.equal(d.next, '2027-01-05'); assert.equal(d.market.kospi.f, -5123); assert.equal(d.market.kospi.i, 2100);
  assert.deepEqual(d.news.map((n) => n.title), ['금리 동결']);
  assert.deepEqual(d.sectors.up.map((s) => s.name), ['화학', '금융']); assert.deepEqual(d.sectors.down.map((s) => s.name), ['전기·전자']);
  assert.equal(d.stockFlow.foreign.buy[0].name, 'SK하이닉스'); assert.equal(d.stockFlow.foreign.sell[0].name, '삼성전자');
  const p = Object.fromEntries(d.plan.map((x) => [x.id, x]));
  assert.equal(p.evolved.state, 'set'); assert.equal(p.evolved.picks[0].name, '현대차'); assert.equal(p.breakout.state, 'rest'); assert.equal(p['new-high'].state, 'wait');
  assert.equal(d.held[0].name, '삼성전기'); assert.ok(d.held[0].pct > 9); assert.equal(d.trades.length, 1);
  assert.deepEqual(d.sells.map((s) => s.name), ['삼성전기']); // 12/22에 사서 1/5이면 10거래일
  assert.ok(!JSON.stringify(d).includes('모의전용')); assert.equal(aiCalls, 1); assert.ok(d.summary);
  assert.equal(d.partial, true); assert.equal(store.get('job:report-day').ok, false); // 못 정한 목록이 있으면 새벽에 다시 돌아요
});
test('목록이 정해지면 새벽에 채우고, 다 만든 보고서는 다시 만들지 않는다', async () => {
  store.set('autotrade:newhigh:plan', { date: '2027-01-05', asOf: '2027-01-04', pool: [], buys: [], below: [] });
  at('2027-01-05T01:10:00'); assert.equal((await run('day')).partial, false); assert.equal(store.get('job:report-day').ok, true);
  assert.equal((await run('day')).skipped, 'done');
  assert.equal(store.get('report:index').length, 1);
});
test('시장 자료를 못 받아도 나머지로 만들고, 무엇이 빠졌는지 적는다', async () => {
  noMarket = true; at('2027-01-05T21:20:00');
  assert.deepEqual((await run('day')).missing.slice(0, 1), ['시장 전체 외국인·기관']); noMarket = false;
  assert.equal((await call({ action: 'report', id: 'day:2027-01-05' })).report.wallet.dayPnl, 0);
  assert.equal((await call({ action: 'report', id: 'x' })).code, 404);
});
test('주말 보고서: 그 주만 세고, 피드백과 시험까지 하고, 끝나면 AI를 다시 부르지 않는다', async () => {
  store.set('backtest:evolution:v2', { date: '2027-01-04', asOf: '2026-12-30', state: 'upFall', sectors: [], picks: [] });
  store.set('autotrade:newhigh:plan', { date: '2027-01-04', asOf: '2026-12-30', pool: [], buys: [], below: [] });
  store.set('health:v1', { items: [] });
  const { HEALTH_KEY } = await import('../api/_healthcheck.js');
  store.set(HEALTH_KEY, { at: 1, items: [{ name: 'ㄱ', status: 'ok', note: '' }, { name: '토스 연결', status: 'warn', note: '확인' }] });
  at('2027-01-04T10:00:00'); assert.equal((await run('week')).skipped, 'weekday');
  aiOk = false; at('2027-01-02T10:20:00'); let r = await run('week'); assert.equal(r.partial, true, JSON.stringify(r));
  aiOk = true; at('2027-01-03T10:20:00'); r = await run('week'); assert.equal(r.partial, false, JSON.stringify(r)); assert.equal(r.id, 'week:2027-01-02');
  const d = (await call({ action: 'report', id: r.id })).report;
  assert.equal(d.pnl.kr, 13671); assert.equal(d.pnl.us, 5.5); // 지난주 것은 빼고, 원과 달러는 따로
  assert.equal(d.next, '2027-01-04'); assert.equal(d.health.warn[0].name, '토스 연결'); assert.ok(d.feedback.summary);
  assert.equal(d.ideas.length, 1); assert.equal(d.ideas[0].test.ok, true); assert.equal(sims, 1); // 조건이 없는 아이디어는 빠져요
  const n = aiCalls; assert.equal((await run('week')).skipped, 'done'); assert.equal(aiCalls, n);
});
test('요약 글에 자료에 없는 숫자가 있으면 쓰지 않는다', () => {
  const f = { a: -9284, b: 2.27, c: 9999211 };
  assert.equal(R.numbersOk('기관이 9,284억 원 팔았고 코스닥은 2.3% 올랐어요. 지갑은 9,999,211원이에요.', f), true);
  assert.equal(R.numbersOk('기관이 1.2조 팔았어요.', f), false);
});
test('AI가 계속 안 되면 세 번까지만 부른다', async () => {
  aiOk = false; const n = aiCalls;
  store.set('backtest:evolution:v2', { date: '2027-01-11', picks: [] }); store.set('autotrade:newhigh:plan', { date: '2027-01-11', buys: [], below: [], pool: [] });
  for (let i = 0; i < 5; i++) { at('2027-01-09T1' + i + ':00:00'); await run('week'); }
  assert.ok(aiCalls - n <= 3, String(aiCalls - n)); aiOk = true;
});
test('아이디어 판정: 한쪽 기간만 좋거나 판 횟수가 적으면 채택하지 않는다', () => {
  const j = (mid, end, sells, dd = -5) => R.judgeIdea({ totalReturnPct: end - 100, maxDrawdownPct: dd, sells, finalEquity: end, equity: [{ equity: 100 }, { equity: mid }, { equity: end }] }, 10).ok;
  assert.equal(j(104, 108, 50), true); assert.equal(j(98, 108, 50), false); assert.equal(j(110, 108, 50), false); assert.equal(j(104, 108, 10), false); assert.equal(j(104, 108, 50, -20), false);
});
test('보고서 코드는 모의투자 계좌를 읽지 않는다', () => {
  assert.ok(!/BROKER_|_broker/.test(fs.readFileSync(new URL('../api/_report.js', import.meta.url), 'utf8')));
  const s = fs.readFileSync(new URL('../api/auto-trade-status.js', import.meta.url), 'utf8');
  assert.ok(!/BROKER_|brokerState/.test(s.slice(s.indexOf('async function handleReport('), s.indexOf('async function callBacktest('))));
});
test('점검표: 만들 때가 지났는데 없으면 알린다', async () => {
  const { checkStored } = await import('../api/_healthcheck.js');
  const st = (iso, idx) => checkStored({ 'autotrade:config': { enabled: true }, 'market:kr-holidays': { dates: HOL }, 'report:index': idx }, { totalUsd: 0, byFeature: {} }, {}, Date.parse(iso + '+09:00')).find((x) => x.id === 'report').status;
  const w = { kind: 'week', date: '2027-01-02' }, D = (d) => ({ kind: 'day', date: d });
  assert.equal(st('2026-12-30T22:00:00', []), 'idle'); assert.equal(st('2027-01-04T22:00:00', [w]), 'ok'); assert.equal(st('2027-01-05T10:00:00', [w]), 'warn');
  assert.equal(st('2027-01-05T22:00:00', [D('2027-01-04'), w]), 'ok'); assert.equal(st('2027-01-06T10:00:00', [D('2027-01-04'), w]), 'warn');
  assert.equal(st('2027-01-10T22:00:00', [D('2027-01-08'), w]), 'warn'); assert.equal(st('2027-01-09T08:00:00', [D('2027-01-08'), w]), 'ok');
});
