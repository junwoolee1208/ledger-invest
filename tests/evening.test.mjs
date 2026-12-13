// 저녁 가격 기록(기록만): 시세 받기 순서, 도는 시간, 선에 닿은 기록, 실제 판 가격과 비교, 점검표, 크론 시간
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fetchEveningQuote, eveningDue, runEvening, eveningSummary, EVENING_KEY, EVENING_WINDOW } from '../api/_evening.js';
import { DEFAULT_METHODS, newPositionFields } from '../api/_methods.js';
import { keysFor, LINEUP_VERSION } from '../api/_strategies.js';

const at = (s) => Date.parse(s + '+09:00');
const K = keysFor('dip-avg', 'KR').positionsKey;
const M = DEFAULT_METHODS['dip-avg'];
const pos = (avg, entryDate) => ({ qty: 3, avgPrice: avg, entryDate, name: '가', method: M, ...newPositionFields(M, avg, 600000) });

test('시세: 통합(UN)을 못 받으면 넥스트레이드(NX)로, 한국거래소(J) 값도 같이 받아요', async () => {
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const code = new URL(url).searchParams.get('FID_COND_MRKT_DIV_CODE');
    const out = { UN: { rt_cd: '1' }, NX: { rt_cd: '0', output: { stck_prpr: '103' } }, J: { rt_cd: '0', output: { stck_prpr: '100' } } }[code];
    return new Response(JSON.stringify(out));
  };
  try {
    assert.deepEqual(await fetchEveningQuote('t', 'A'), { price: 103, src: 'NX', krx: 100 });
  } finally { globalThis.fetch = real; }
});

test('도는 때: 평일 저녁(15:40~20:05)만, 주말·휴장일은 쉬어요', () => {
  assert.equal(eveningDue(at('2026-12-14T15:20:00')).why, 'time'); // 아직 정규장
  assert.equal(eveningDue(at('2026-12-14T17:30:00')).ok, true);
  assert.equal(eveningDue(at('2026-12-14T20:30:00')).why, 'time');
  assert.equal(eveningDue(at('2026-12-19T17:30:00')).why, 'weekend');
  assert.equal(eveningDue(at('2026-12-25T17:30:00'), ['2026-12-25']).why, 'holiday');
});

test('크론 시간이 모두 저녁 창 안이에요(무료 플랜은 그 시간 안 아무 때나 돌아요)', () => {
  const crons = JSON.parse(fs.readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')).crons.filter((c) => c.path.includes('action=evening-run'));
  assert.ok(crons.length >= 1);
  for (const c of crons) {
    const h = Number(c.schedule.split(' ')[1]) + 9; // UTC → 한국 시간
    assert.ok(h * 60 >= EVENING_WINDOW.startMin && (h + 1) * 60 <= EVENING_WINDOW.endMin + 1, c.schedule);
  }
});

test('기록: 저녁에 목표가에 닿으면 한 번만 남기고, 판 뒤엔 실제 판 가격과 비교해요', async () => {
  const quotes = { A: 103, B: 99 };
  const quote = async (s) => ({ price: quotes[s], src: 'UN', krx: 101 });
  const got = { [K]: { A: pos(100, '2026-12-11'), B: pos(100, '2026-12-11') } };
  let r = await runEvening(got, [], quote, at('2026-12-14T17:30:00'));
  assert.equal(r.added, 1); // A만 목표가(평단 +2.3%)에 닿았어요. 평단 낮추기는 손절이 없어서 B는 기록 없음
  const e = r.state.events[0];
  assert.deepEqual([e.symbol, e.kind, e.price, e.pct], ['A', 'take', 103, 3]);
  got[EVENING_KEY] = r.state;
  r = await runEvening(got, [], quote, at('2026-12-14T18:30:00'));
  assert.equal(r.added, 0); // 같은 날 같은 선은 한 번만
  assert.equal(r.state.days[0].snaps.length, 2);
  // 다음 날 아침에 102.5에 팔렸어요 → 저녁(103)에 팔았으면 약 +0.49% 더 비싸게
  got[EVENING_KEY] = r.state; delete got[K].A;
  const log = [{ strategy: 'dip-avg', symbol: 'A', side: 'TAKE_PROFIT', entryDate: '2026-12-11', date: '2026-12-15', price: 102.5 }];
  r = await runEvening(got, log, quote, at('2026-12-15T17:30:00'));
  const done = r.state.events.find((x) => x.symbol === 'A');
  assert.equal(done.sold.price, 102.5);
  assert.equal(done.diffPct, 0.49);
  const s = eveningSummary(r.state);
  assert.deepEqual([s.resolved, s.better, s.avgDiffPct, s.sameAsKrx], [1, 1, 0.49, false]);
});

test('점검표: 시작 전·정상·종가만 받는 경우·밀린 경우', async () => {
  const { checkStored } = await import('../api/_healthcheck.js');
  const item = (st, now) => checkStored({ 'autotrade:config': { enabled: true, lineup: LINEUP_VERSION }, [EVENING_KEY]: st }, { totalUsd: 0, byFeature: {} }, {}, at(now)).find((x) => x.id === 'evening');
  assert.equal(item(null, '2026-12-11T22:00:00').status, 'idle');
  const run = (date, held, p, k) => ({ lastRun: { date, held, symbols: held ? 1 : 0 }, days: [{ date, snaps: Array.from({ length: 5 }, () => ({ p: { A: [p, k] } })) }], events: [] });
  assert.equal(item(run('2026-12-14', 1, 103, 101), '2026-12-14T22:00:00').status, 'ok');
  assert.equal(item(run('2026-12-14', 0, 0, 0), '2026-12-14T22:00:00').note, '들고 있는 종목이 없어서 기록할 게 없었어요');
  assert.equal(item(run('2026-12-14', 1, 101, 101), '2026-12-14T22:00:00').status, 'warn'); // 저녁 값이 종가와 늘 같음
  assert.equal(item(run('2026-12-14', 1, 103, 101), '2026-12-16T22:00:00').status, 'warn'); // 이틀 밀림
});
