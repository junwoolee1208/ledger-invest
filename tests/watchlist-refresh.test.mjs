// 홈 관심종목이 장중에만 10초마다 새로 바뀌는지, 가짜 화면에서 확인해요.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { usSessionOf, usMarketOpen } from '../api/_usindex.js';
const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const src = /\/\/ \[관심종목 자동 새로고침\][\s\S]*?\/\/ \[관심종목 자동 새로고침 끝\]/.exec(html)[0];
const T = Date.parse('2027-01-04T11:00:00+09:00'), KR = [Date.parse('2027-01-04T10:00:00+09:00'), Date.parse('2027-01-04T15:30:00+09:00')];

function page(o = {}) {
  const c = { now: T, asked: [], drawn: 0, timers: [], label: {}, fail: false, active: true };
  class D extends Date { constructor(...a) { super(...(a.length ? a : [c.now])); } static now() { return c.now; } }
  const list = Array.from({ length: 12 }, (_, i) => String(100000 + i)).concat('AAPL');
  Object.assign(c, { Date: D, String, state: { watchlist: list, quotes: {}, cache: { 'QUOTE:100000': 1 } }, WL_PAGE: 10, wlSort: 'mine', wlAll: false, wlErr: {}, wlLoading: false,
    wlOrdered: () => list.slice(), isKoreanSymbol: (s) => /^\d{6}$/.test(s), renderWatchlist: () => { c.drawn++; }, wlBody: { contains: () => !!c.typing }, setTimeout: (f, ms) => c.timers.push({ f, ms }),
    document: { hidden: false, activeElement: null, addEventListener: (n, f) => { c.visible = f; }, getElementById: (id) => (id === 'wlAsOf' ? c.label : { classList: { contains: () => c.active } }) },
    fetchQuotesForSymbols: (s) => { c.asked.push(s); return Promise.resolve(s.map((sym) => (c.fail ? { sym, ok: false } : { sym, ok: true, quote: { price: 1 } }))); } }, o);
  vm.createContext(c); vm.runInContext(src, c); c.wlSessions = { kr: KR, us: null };
  c.tick = async () => { c.timers.pop().f(); await new Promise((r) => setImmediate(r)); };
  return c;
}
test('장중에 홈을 보고 있으면 보이는 국내 종목만 새로 받고, 저장해 둔 값은 쓰지 않는다', async () => {
  const c = page(); assert.equal(c.timers[0].ms, 5000); // 자동매매(매분 0초)와 겹치지 않게 5·15·25…초에
  await c.tick();
  assert.equal(c.asked[0].length, 10); assert.ok(!('QUOTE:100000' in c.state.cache)); assert.equal(c.drawn, 1); assert.match(c.label.textContent, /^\d\d:\d\d:\d\d 기준$/);
  c.wlAll = true; c.now += 5000; await c.tick(); assert.equal(c.asked.length, 1); assert.equal(c.timers[0].ms, 20000); // 모두 펼치면 30초마다(25초·55초)
  c.now += 30000; await c.tick(); assert.equal(c.asked[1].length, 12); // 미국 장은 닫혀서 AAPL은 빼요
  c.now += 30000; c.wlSessions = { kr: null, us: KR }; await c.tick(); assert.deepEqual([...c.asked[2]], ['AAPL']);
});
test('장이 닫혔거나 다른 화면을 보면 받지 않는다', async () => {
  for (const f of [(c) => { c.now = KR[1] + 61000; }, (c) => { c.now = KR[0] - 1; }, (c) => { c.active = false; }, (c) => { c.document.hidden = true; }, (c) => { c.wlSessions = null; }]) {
    const c = page(); f(c); await c.tick(); assert.equal(c.asked.length, 0); assert.equal(c.timers.length, 1); // 다음 차례는 계속 예약돼요
  }
});
test('못 받으면 보던 값과 시각을 그대로 두고, 메모를 쓰는 중엔 다시 그리지 않는다', async () => {
  const c = page(); c.fail = true; await c.tick();
  assert.equal(c.drawn, 0); assert.equal(c.label.textContent, undefined); assert.deepEqual(Object.keys(c.wlErr), []);
  c.fail = false; c.typing = true; await c.tick(); assert.equal(c.drawn, 0); assert.equal(c.state.quotes['100000'].price, 1);
});
test('화면으로 돌아왔을 때 10초가 지났으면 바로 받는다', async () => {
  const c = page(); await c.tick(); c.visible(); assert.equal(c.asked.length, 1);
  c.now += 11000; c.visible(); assert.equal(c.asked.length, 2);
});
test('미국 장 시각은 서머타임과 휴일을 따른다', () => {
  const at = (s) => Date.parse(s + '+09:00');
  assert.deepEqual(usSessionOf(at('2027-01-05T00:10:20')), [at('2027-01-04T23:30:00'), at('2027-01-05T06:00:00')]);
  assert.deepEqual(usSessionOf(at('2027-07-07T00:10:00')), [at('2027-07-06T22:30:00'), at('2027-07-07T05:00:00')]);
  assert.equal(usSessionOf(at('2027-01-02T00:10:00')), null); // 1월 1일
  for (const t of ['2027-01-04T23:29:00', '2027-01-04T23:30:00', '2027-01-05T05:59:00', '2027-01-05T06:00:00']) { const [a, b] = usSessionOf(at(t)); assert.equal(at(t) >= a && at(t) < b, usMarketOpen(at(t)), t); }
});
