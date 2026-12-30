// 시간초과로 조용히 끊기는 일을 막는 장치를 확인해요(api/_time.js, api/_jobs.js). 인터넷은 쓰지 않아요.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
Object.assign(process.env, { KV_REST_API_URL: 'http://kv.test', KV_REST_API_TOKEN: 't' });
const store = new Map(), called = [];
let site = () => ({ status: 200 });
globalThis.fetch = async (url, opts = {}) => {
  if (String(url).startsWith('http://kv.test')) {
    const c = JSON.parse(opts.body); let result = null;
    if (c[0] === 'MGET') result = c.slice(1).map((k) => store.get(k) ?? null);
    if (c[0] === 'SET') { store.set(c[1], c[2]); result = 'OK'; }
    return new Response(JSON.stringify({ result }));
  }
  called.push({ url: String(url), headers: opts.headers });
  return new Response('{}', site(String(url)));
};
const { ENGINE_LIMIT_MS, JOBS, JOB_LIMIT_MS, jobKey, jobState, retryJobs, runJob } = await import('../api/_jobs.js');
const { WAIT_MS, fetchT } = await import('../api/_time.js');
const { checkStored } = await import('../api/_healthcheck.js');
const dir = new URL('../api/', import.meta.url), read = (f) => fs.readFileSync(new URL(f, dir), 'utf8');
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.js'));
const { crons, fluid } = JSON.parse(fs.readFileSync(new URL('../vercel.json', import.meta.url), 'utf8'));
const rec = (id) => JSON.parse(store.get(jobKey(id)) || 'null');
const MIN = 60_000;

test('바깥 서비스를 부를 땐 언제나 기다리는 한도가 있다', async () => {
  const bad = [];
  for (const f of files) {
    if (f === '_time.js') continue;
    const L = read(f).split(/\r?\n/);
    L.forEach((l, i) => { if (/(?<![\w.])fetch\(/.test(l.replace(/\/\/.*$/, '')) && !/^\s*(\/\/|\*)/.test(l) && !L.slice(i, i + 4).join('').includes('AbortSignal.timeout')) bad.push(`${f}:${i + 1}`); });
  }
  assert.deepEqual(bad, []);
  const real = globalThis.fetch; // 답이 안 와도 정한 시간에 멈춰요
  globalThis.fetch = (u, o) => new Promise((ok, no) => { const keep = setTimeout(() => {}, 5000); o.signal.addEventListener('abort', () => { clearTimeout(keep); no(o.signal.reason); }); });
  await assert.rejects(fetchT('http://x', {}, 20), { name: 'TimeoutError' });
  globalThis.fetch = real;
  assert.ok(WAIT_MS <= 10_000);
});

test('제한 시간·잠금 시간이 서로 맞는다', () => {
  const limit = (f) => Number(/maxDuration: (\d+)/.exec(read(f))[1]) * 1000;
  assert.equal(fluid, true); // 60초를 넘기려면 필요해요
  ['auto-trade-status.js', 'backtest.js'].forEach((f) => assert.equal(limit(f), JOB_LIMIT_MS, f));
  assert.equal(limit('auto-trade-check.js'), ENGINE_LIMIT_MS);
  assert.ok(Number(/LOCK_SEC = (\d+)/.exec(read('auto-trade-check.js'))[1]) * 1000 > ENGINE_LIMIT_MS);
  assert.ok(Number(/holdRun\(name, sec = (\d+)\)/.exec(read('auto-trade-status.js'))[1]) * 1000 > JOB_LIMIT_MS);
});

test('1분마다 도는 자동매매에서 부르는 AI는 기다리는 시간이 짧고 다시 시도하지 않는다', () => {
  // 다시 시도하면 기다리는 시간이 두 배가 돼서 제한 시간을 넘길 수 있어요.
  for (const f of ['auto-trade-check.js', '_signals.js', '_drops.js', '_newswatch.js']) for (const l of read(f).split('\n').filter((x) => x.includes('await askClaude('))) { assert.match(l, /timeoutMs:/, f); assert.match(l, /retries: 0/, f); }
});

test('모든 크론이 기록되고, 걸린 시간이 남는 방식으로 불린다', () => {
  const src = read('auto-trade-status.js') + read('backtest.js');
  for (const c of crons) if (!c.path.endsWith('=jobs-retry')) assert.ok(JOBS.some((j) => j.path === c.path), c.path);
  for (const j of JOBS) { assert.ok(crons.some((c) => c.path === j.path), j.path); assert.ok(src.includes(`runJob('${j.id}',`), j.id); }
  assert.equal(crons.filter((c) => c.path.endsWith('=jobs-retry')).length, 3);
});

const cron = { headers: { 'user-agent': 'vercel-cron/1.0' }, query: {} };
const sink = () => { const o = { status(c) { o.code = c; return o; }, json(b) { o.body = b; return o; }, setHeader() {} }; return o; };
test('예약 작업은 시작을 먼저 적고, 끝난 결과를 남긴다', async () => {
  store.clear(); let during; const res = sink();
  await runJob('gate-run', async (q, r) => { during = rec('gate-run'); r.status(200).json({ ok: true }); }, cron, res);
  assert.ok(during.start && !during.end); assert.equal(rec('gate-run').ok, true); assert.deepEqual([res.code, res.body.ok], [200, true]);
  await runJob('gate-run', async (q, r) => r.status(200).json({ ok: true, partial: true }), cron, sink());
  assert.equal(rec('gate-run').ok, false); // 일부만 끝난 것도 다시 돌려요
  const bad = sink(); await runJob('evolve', async () => { throw new Error('x'); }, cron, bad);
  assert.equal(bad.code, 500); assert.equal(rec('evolve').ok, false);
  store.clear(); await runJob('evolve', async (q, r) => r.status(200).json({}), { headers: {}, query: {} }, sink());
  assert.equal(store.size, 0); // 화면에서 부른 건 적지 않아요
});
test('끊김·실패·느려짐을 구분한다', () => {
  const now = 1e12, s = (r) => jobState(r, now);
  assert.equal(s(null), 'none'); assert.equal(s({ start: now - MIN }), 'running'); assert.equal(s({ start: now - 6 * MIN }), 'cut');
  assert.equal(s({ start: now - MIN, end: now, ok: false }), 'failed'); assert.equal(s({ start: now - MIN, end: now, ok: true }), 'ok'); assert.equal(s({ start: now - 3 * MIN, end: now, ok: true }), 'slow');
});
test('끊기거나 실패한 작업만 다시 돌리고, 오래된 건 두고, 시간이 모자라면 다음으로 미룬다', async () => {
  const now = Date.now(), put = (id, r) => store.set(jobKey(id), JSON.stringify(r)), fill = () => {
    store.clear(); called.length = 0;
    put('evolve', { start: now - 60 * MIN }); put('gate-run', { start: now - 60 * MIN, end: now - 59 * MIN, ok: false });
    put('match-run', { start: now - 60 * MIN, end: now - 59 * MIN, ok: true }); put('us-run', { start: now - MIN }); put('daily-close', { start: now - 13 * 60 * MIN });
  };
  fill(); site = (u) => ({ status: u.includes('gate-run') ? 503 : 200 });
  const r = await retryJobs('http://site');
  assert.deepEqual([r.retried, r.failed], [['evolve', 'gate-run'], ['gate-run']]);
  assert.equal(called[0].url, 'http://site/api/backtest?mode=evolve&prep=1'); assert.ok(called[0].headers['x-ledger-retry']);
  fill(); assert.deepEqual((await retryJobs('http://site', 5000)).retried, []);
  site = () => ({ status: 200 });
});
test('점검표가 끊긴 작업과 느려진 작업을 미리 알린다', () => {
  const now = Date.parse('2026-12-29T22:10:00+09:00');
  const item = (got) => checkStored(Object.assign({ 'autotrade:config': { enabled: true } }, got), { totalUsd: 0, byFeature: {} }, {}, now).find((x) => x.id === 'jobs');
  assert.equal(item({}).status, 'idle');
  assert.equal(item({ [jobKey('evolve')]: { start: now - 3 * MIN, end: now - 2 * MIN, ok: true } }).status, 'ok');
  assert.match(item({ [jobKey('evolve')]: { start: now - 20 * MIN } }).note, /진화형 종목 정하기: 시간이 모자라 끊겼어요/);
  assert.match(item({ [jobKey('evolve')]: { start: now - 20 * MIN, end: now - 17 * MIN, ok: true } }).note, /느려졌어요\(180초\)/);
  assert.match(item({ 'autotrade:heartbeat': { at: now, ms: 40_000 } }).note, /자동매매 한 번: 느려졌어요\(40초\)/);
});
