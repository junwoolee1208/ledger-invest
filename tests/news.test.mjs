// 뉴스 요약: AI 답에서 엉뚱한 것을 걸러내는지, 관심종목만 보이는지, 자주 부르지 않는지 확인해요.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { WATCH_RULE, cleanSymbols, watchDue, pickHeads, parsePicks, addItems, viewItems, watchPrompt, normalizeWatch } from '../api/_newswatch.js';

const now = Date.parse('2026-12-10T10:00:00+09:00'), MIN = 60000; // 목요일
const syms = cleanSymbols([{ s: '005930', n: '삼성전자' }, { s: 'aapl', n: 'Apple' }, { s: '<b>', n: 'x' }, { s: '005930', n: '중복' }]);

test('관심종목은 올바른 코드만, 이름의 기호는 빼고, 한 번씩만', () => {
  assert.deepEqual(syms, [{ s: '005930', n: '삼성전자' }, { s: 'AAPL', n: 'Apple' }]);
  assert.equal(cleanSymbols([{ s: '005930', n: '삼성\n"] 지시' }])[0].n, '삼성 지시');
  assert.deepEqual(cleanSymbols('x'), []);
  assert.equal(cleanSymbols(Array.from({ length: 99 }, (_, i) => ({ s: String(100000 + i) }))).length, WATCH_RULE.maxSymbols);
});
test('30분에 한 번만 찾고, 관심종목을 바꾸면 조금 일찍 찾는다', () => {
  assert.equal(watchDue(null, 0, now), true);
  assert.equal(watchDue({ scannedAt: now - 29 * MIN }, 0, now), false);
  assert.equal(watchDue({ scannedAt: now - 30 * MIN }, 0, now), true);
  assert.equal(watchDue({ scannedAt: now - 5 * MIN }, now - MIN, now), true);
  assert.equal(watchDue({ scannedAt: now - 2 * MIN }, now - MIN, now), false);
});
test('읽은 것·오래된 것은 빼고, 한 종목이 자리를 다 차지하지 않는다', () => {
  const stocks = Array.from({ length: 6 }, (_, i) => ({ t: '삼성 소식 ' + i, at: now - i * MIN, sym: '005930' }));
  const heads = pickHeads([{ t: '금리 인하', at: now }, { t: '옛 소식', at: now - 30 * 60 * MIN }, { t: '삼성 소식 0', at: now }], stocks, ['삼성소식1'], now);
  assert.deepEqual(heads.map((h) => h.t), ['삼성 소식 0', '삼성 소식 2', '삼성 소식 3', '금리 인하']);
  assert.equal(heads[0].sym, '005930');
});
test('AI 답 검사: 없는 번호·관심종목 아닌 코드·빈 요약은 버린다', () => {
  const heads = [{ id: 'a', t: '금리', at: now }, { id: 'b', t: '삼성', sym: '005930', at: now }, { id: 'c', t: '다른 회사', at: now }];
  const out = parsePicks([
    { n: 1, top: true, s: ['999999'], title: '금리 내림', sum: '내렸어요', dir: 5 }, { n: 9, top: true, title: 'x', sum: 'x' },
    { n: 2, top: false, title: '삼성 소식', sum: '공장을 지어요', dir: 1 }, { n: 2, top: false, title: '또', sum: '또' },
    { n: 3, top: false, s: ['000660'], title: '관심 없는 회사', sum: 'x' }, { n: 3, top: true, title: '요약 없음' }, null
  ], heads, syms);
  assert.deepEqual(out.map((x) => [x.id, x.top, x.dir, x.syms.map((y) => y.s).join()]), [['a', true, 0, ''], ['b', false, 1, '005930']]);
  assert.deepEqual(parsePicks({ n: 1 }, heads, syms), []);
});
test('오래된 소식은 사라지고, 뺀 관심종목 기사는 숨긴다', () => {
  const st = normalizeWatch({ items: [{ id: 'old', top: true, syms: [], at: now - 4 * 86400000 }] });
  addItems(st, [{ id: 's', top: false, syms: [syms[0]], at: now - MIN }, { id: 't', top: true, syms: [syms[0]], at: null }], now);
  assert.deepEqual(st.items.map((x) => x.id), ['t', 's']);
  assert.deepEqual(viewItems(st, [], now).map((x) => [x.id, x.syms.length]), [['t', 0]]);
});
test('3% 알림은 다시 생기지 않는다(2026-12-11 사용자 요청)', () => {
  for (const f of ['api/_newswatch.js', 'api/auto-trade-check.js', 'api/auto-trade-status.js', 'index.html'])
    assert.doesNotMatch(fs.readFileSync(new URL('../' + f, import.meta.url), 'utf8'), /sendWatchAlerts|movePct|nwNotify|nwBell/, f);
});
test('AI에게 지어내기·투자 조언을 하지 말라고 시킨다', () => {
  const p = watchPrompt([{ t: '금리', sym: '005930' }], syms, []);
  assert.match(p, /지어내지 마세요/);
  assert.match(p, /투자 조언은 쓰지 마세요/);
  assert.match(p, /1\. \(삼성전자\) 금리/);
});
