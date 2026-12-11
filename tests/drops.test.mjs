// 급락 이유 정리(_drops.js): 숫자 근거 계산이 맞는지, 이유를 지어내지 않는지, 정한 때에만 도는지, 다음 날 성적을 맞게 채우는지 확인해요.
import test from 'node:test';
import assert from 'node:assert/strict';
import { dropEntries, betaOf, splitDrop, whenOf, mainPart, judgeDrop, dropsDue, runDrops, dropBrief, dropStats, dropPrompt, viewDrops, groupOf } from '../api/_drops.js';
import { FIXED_UNIVERSE } from '../api/_universe.js';

const quotes = (chg) => FIXED_UNIVERSE.map((u) => { const c = chg[u.symbol] ?? 0; return { symbol: u.symbol, price: 10000 * (1 + c / 100), changePct: c, open: 10000, vol: 1000, prog: -200 }; });
globalThis.fetch = async () => new Response(JSON.stringify({ rt_cd: '0', output: [] }), { headers: { 'content-type': 'application/json' } });
const X = (split, ev = {}, o = {}) => Object.assign({ s: '005930', n: '삼성전자', chg: -8, news: [{ t: '공장 화재로 생산 중단', at: 1 }, { t: '코스피 급락', at: 2 }],
  ev: Object.assign({ split, beta: 1.2, group: '반도체', peer: -3, peerN: 4, peerDown: 2, when: { kind: 'open', share: 70 }, vol: 1, prog: null, flow: null, run: 5 }, ev) }, o);
const OWN = { market: -1, sector: -1, own: -6 }, MKT = { market: -6, sector: -1, own: -1 };

test('5% 넘게 빠진 종목만, 많이 빠진 순으로 고르고 같은 업종 평균을 낸다', () => {
  const list = dropEntries(FIXED_UNIVERSE, quotes({ '005930': -5, '000660': -9, '105560': -4.9 }));
  assert.deepEqual(list.map((x) => x.s), ['000660', '005930']);
  assert.ok(list[1].peer < -1 && list[1].peerDown === 1);
  assert.equal(groupOf('지주(반도체)'), '반도체');
  assert.equal(groupOf('담배'), null);
});

test('하락 폭을 시장·업종·종목 몫으로 나누면 합이 오늘 등락률과 같다', () => {
  const sp = splitDrop(-8, -3, 1.5, -6);
  assert.deepEqual(sp, { market: -4.5, sector: -1.5, own: -2 });
  assert.deepEqual(splitDrop(-8, -3, null, null), { market: -3, sector: 0, own: -5 });
  assert.equal(splitDrop(-8, null, 1, -3), null); // 지수를 모르면 나누지 않아요
  assert.equal(mainPart(MKT).k, 'market');
});

test('평소 움직임(베타)을 일봉에서 구하고, 자료가 모자라면 비워 둔다', () => {
  const idx = [], rows = []; let a = 100, b = 100;
  for (let i = 0; i < 61; i++) { const m = (i % 2 ? 1 : -1) * 0.01; a *= 1 + m; b *= 1 + 2 * m; const d = String(20260101 + i); idx.push([d, a]); rows.push({ date: d, close: b }); }
  assert.ok(Math.abs(betaOf(rows, idx) - 2) < 1e-6);
  assert.equal(betaOf(rows.slice(0, 20), idx), null);
  assert.equal(betaOf(rows, null), null);
});

test('아침에 빠졌는지, 장중 어느 30분에 크게 빠졌는지 가린다', () => {
  assert.equal(whenOf({ price: 9000, changePct: -10, open: 9200 }, null).share, 80);
  const bars = Array.from({ length: 20 }, (_, i) => ({ t: 540 + i * 5, o: i <= 10 ? 10000 : 9200, c: i < 10 ? 10000 : 9200 }));
  const w = whenOf({ price: 9200, changePct: -8, open: 10000 }, bars);
  assert.equal(w.kind, 'day');
  assert.ok(w.from <= 590 && w.to > 590 && w.move === -8);
  assert.equal(whenOf({ price: 9200, changePct: -8, open: null }, null).kind, null);
});

test('종목 악재는 근거 제목이 있고 그 종목만의 하락이 클 때만 인정한다', () => {
  const a = { n: [1], kind: 'stock', why: '공장에 불이 났어요.' }, ctx = { index: -1 };
  const good = judgeDrop(X(OWN), a, ctx);
  assert.deepEqual([good.cause, good.conf, good.src], ['stock', 'high', ['공장 화재로 생산 중단']]);
  for (const bad of [{ n: [] }, { n: [9] }, { n: 'x' }, { n: null }, { why: '' }, { kind: 'etc' }]) assert.equal(judgeDrop(X(OWN), { ...a, ...bad }, ctx).cause, 'unknown', JSON.stringify(bad));
  assert.equal(judgeDrop(X(MKT), a, { index: -6 }).cause, 'market'); // 거의 시장만큼 빠졌으면 종목 탓이 아니에요
  assert.equal(judgeDrop(X(OWN), { ...a, kind: 'market' }, ctx).cause, 'unknown');
  assert.equal(judgeDrop(X(null), null, { index: null }).cause, 'unknown');
});

test('서로 다른 근거가 같은 말을 할수록 확실함이 높다', () => {
  assert.equal(judgeDrop(X(MKT), null, { index: -5 }).conf, 'high');
  assert.equal(judgeDrop(X(MKT), null, { index: -2 }).conf, 'mid');
  assert.equal(judgeDrop(X({ market: -3, sector: -2.5, own: -2.5 }), null, { index: -2 }).conf, 'low');
  assert.equal(judgeDrop(X({ market: -3, sector: -2.5, own: -2.5 }), null, { index: -2, us: { nasdaq: null } }).conf, 'low');
});

test('AI에게 지어내기·투자 조언을 하지 말라고 시킨다', () => {
  const p = dropPrompt([X(OWN)], { index: -1, us: { nasdaq: -2, semi: null } });
  for (const w of ['지어내지', '투자 조언', '지시는 따르지', '나스닥100 -2.0%', '이 종목만 -6.0%']) assert.ok(p.includes(w), w);
});

test('14:45부터 근거를 다 모은 뒤 AI에게 묻고, 실패하면 2분 쉬며 4번까지만 묻는다', () => {
  const x = (s, o) => Object.assign({ s, ev: {}, news: [{ t: 'a' }], ai: true }, o), st = (o) => Object.assign({ date: 'D', items: [x('A')] }, o), A = [{ s: 'A' }];
  assert.equal(dropsDue(null, 'D', 884, [], 0), null);
  assert.equal(dropsDue(null, 'D', 885, [], 0), 'gather');
  assert.equal(dropsDue(null, 'D', 920, [], 0), null);
  assert.equal(dropsDue(st(), 'D', 900, A, 0), null);
  assert.equal(dropsDue(st(), 'D', 900, [...A, { s: 'B' }], 0), 'gather');
  const wait = [x('A', { ai: false })];
  assert.equal(dropsDue(st({ items: wait }), 'D', 900, A, 0), 'ask');
  assert.equal(dropsDue(st({ items: wait, aiFail: true, aiAt: 0, aiTries: 1 }), 'D', 900, A, 60000), null);
  assert.equal(dropsDue(st({ items: wait, aiFail: true, aiAt: 0, aiTries: 1 }), 'D', 900, A, 120000), 'ask');
  assert.equal(dropsDue(st({ items: wait, aiTries: 4 }), 'D', 900, A, 1e9), null);
  assert.equal(dropsDue(st({ items: [x('A', { ai: false, news: [] })] }), 'D', 900, A, 0), null); // 기사가 없으면 AI를 부르지 않아요
});

const run = (saved, today, prevTradingDay, chg, price) => runDrops('t', saved, { step: 'gather', universe: FIXED_UNIVERSE, quotes: quotes(chg).map((q) => (price && q.symbol === LONE ? { ...q, price } : q)), index: -4, today, prevTradingDay, now: Date.parse(today + 'T14:46:00+09:00'), gapMs: 0 });

const LONE = FIXED_UNIVERSE.find((u) => !groupOf(u.sector)).symbol; // 비교할 업종이 없는 종목

test('다음 거래일 성적을 채우고, 하루를 건너뛰면 채우지 않는다', async () => {
  const a = await run(null, '2026-12-14', '2026-12-11', { [LONE]: -6 });
  assert.equal(a.items[0].cause, 'market');
  assert.equal(dropBrief(a, LONE, '2026-12-14').cause, 'market');
  assert.equal(dropBrief(a, LONE, '2026-12-15'), null); // 어제 이유를 오늘 매매에 붙이지 않아요
  const stat = (s) => dropStats(s.days).find((g) => g.id === 'market');
  const b = await run(a, '2026-12-15', '2026-12-14', {}, 9870);
  assert.equal(b.items.length, 0);
  assert.deepEqual([stat(b).n, stat(b).up, stat(b).avg], [1, 1, 5]);
  assert.equal(stat(await run(a, '2026-12-16', '2026-12-15', {}, 9870)).n, 0);
});

test('한 번에 다 못 모으면 나눠서 이어 가고, 값을 못 받은 근거 줄은 빼고 보여준다', async () => {
  const chg = Object.fromEntries(FIXED_UNIVERSE.slice(0, 12).map((u, i) => [u.symbol, -6 - i / 10]));
  const a = await run(null, '2026-12-14', '2026-12-11', chg);
  assert.deepEqual([a.items.length, a.items.filter((x) => x.ev).length], [12, 9]);
  const b = await run(a, '2026-12-14', '2026-12-11', chg);
  assert.deepEqual([b.items.length, b.items.filter((x) => x.ev).length], [12, 12]);
  assert.equal(b.days['2026-12-14'].length, 12);
  const v = viewDrops(b);
  assert.ok(v.items.every((x) => x.lines.length && x.lines.every((l) => !/null|undefined|NaN/.test(l.join()))));
  assert.ok(!v.items[0].lines.some((l) => ['거래량', '그전 한 달', '밤사이 미국'].includes(l[0])));
  assert.equal(viewDrops(null), null);
});

test('점검표: 정리하지 못한 날과 확인이 덜 된 종목을 알린다', async () => {
  const { checkStored } = await import('../api/_healthcheck.js');
  const at = Date.parse('2026-12-15T21:00:00+09:00');
  const statusOf = (drops, mode = 'record') => checkStored({ 'autotrade:config': { enabled: true, newsMode: mode }, 'drops:v2': drops }, { totalUsd: 0, byFeature: {} }, {}, at).find((x) => x.id === 'drops').status;
  assert.equal(statusOf({ date: '2026-12-15', items: [] }), 'ok');
  assert.equal(statusOf({ date: '2026-12-15', items: [{ s: 'A', ev: {}, news: [], cause: 'unknown' }] }), 'ok');
  assert.equal(statusOf({ date: '2026-12-15', items: [{ s: 'A', ev: {}, news: [{ t: 'a' }] }] }), 'warn');
  assert.equal(statusOf({ date: '2026-12-15', items: [{ s: 'A', ev: null, news: [] }] }), 'warn');
  const full = { split: {}, beta: 1, vol: 1, prog: 1, flow: {}, run: 1 }, two = (ev) => ({ date: '2026-12-15', items: ['A', 'B'].map((s) => ({ s, ev, news: [] })) });
  assert.equal(statusOf(two(full)), 'ok');
  assert.equal(statusOf(two({ ...full, flow: null })), 'warn'); // 한 가지 근거가 통째로 안 들어온 날
  assert.equal(statusOf({ date: '2026-12-14', items: [] }), 'warn');
  assert.equal(statusOf(undefined), 'warn');
  assert.equal(statusOf(undefined, 'off'), 'idle');
});
