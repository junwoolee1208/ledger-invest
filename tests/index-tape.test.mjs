// 엔진이 받은 코스피200 기록(_minute-data.js INDEX_TAPE_KEY)과 백테스트 시장 필터
// 왜: 토스가 끊기면 백테스트가 KODEX 200(ETF)으로 지수를 대신했는데, ETF는 지수와 0.2%p쯤 달라서 기준선 근처에서
//     실제와 판단이 갈렸어요(2026-12-15 15시: 지수 -3% 아래라 급락장 반등이 샀는데 ETF는 -2.84%). 그래서 엔진이 본 값을 남겨 써요.
import test from 'node:test';
import assert from 'node:assert/strict';
import { tapeAdd, tapeQuoteFn, TAPE_KEEP_DAYS, INDEX_PROXY_SYMBOL } from '../api/_minute-data.js';
import { indexQuoteAt } from '../api/_strategy-sim.js';

test('기록: 5분 묶음마다 처음 받은 값 하나, 장 시간 밖·이상한 값은 버리고, 오래된 날은 지운다', () => {
  let doc = null;
  const q = (price, chg) => ({ price, open: 100, changePct: chg });
  doc = tapeAdd(doc, '2026-12-22', 540, q(100, 0));
  assert.equal(tapeAdd(doc, '2026-12-22', 543, q(101, 1)), null); // 같은 묶음
  doc = tapeAdd(doc, '2026-12-22', 546, q(99, -1));
  assert.deepEqual(doc.days['2026-12-22'].pts, [[540, 100], [546, 99]]);
  assert.equal(doc.days['2026-12-22'].prevClose, 100);
  assert.equal(tapeAdd(doc, '2026-12-22', 935, q(99, -1)), null); // 15:35 장 끝
  assert.equal(tapeAdd(doc, '2026-12-22', 600, { price: 0, changePct: 0 }), null);
  for (let i = 0; i < TAPE_KEEP_DAYS + 5; i++) doc = tapeAdd(doc, `2027-01-${String(i + 1).padStart(2, '0')}`, 540, q(100, 0));
  assert.equal(Object.keys(doc.days).length, TAPE_KEEP_DAYS);
  assert.ok(!doc.days['2026-12-22']);
});

test('기록 읽기: 그 5분 묶음 시작 값, 끝나는 값은 다음 묶음의 첫 값, 기록이 적으면 안 씀', () => {
  const pts = Array.from({ length: 12 }, (_, i) => [540 + i * 5 + 1, 100 - i]);
  const at = tapeQuoteFn({ prevClose: 100, open: 100, pts });
  assert.equal(at(545).price, 99);
  assert.equal(at(545, true).price, 98);
  assert.ok(Math.abs(at(545).changePct - -1) < 1e-9);
  assert.equal(at(900).price, 89); // 기록 뒤 시각은 마지막 값
  assert.equal(tapeQuoteFn({ prevClose: 100, pts: pts.slice(0, 5) }), null);
});

test('2026-12-15 재현: 기록이 있으면 ETF(-2.84%) 대신 엔진이 본 코스피200(-3.2%)으로 판단한다', () => {
  const etf = [{ t: 540, o: 79395, h: 79395, l: 77000, c: 77400, v: 1 }, { t: 900, o: 77390, h: 77400, l: 77300, c: 77380, v: 1 }];
  const prevEtf = [{ t: 1525, o: 79655, h: 79655, l: 79655, c: 79655, v: 1 }];
  const minute = {
    has: (s, d) => s === INDEX_PROXY_SYMBOL && (d === '20261215' || d === '20261212'),
    get: (s, d) => (s !== INDEX_PROXY_SYMBOL ? null : d === '20261215' ? etf : d === '20261212' ? prevEtf : null)
  };
  const data = { minute, maps: {}, index: new Map() };
  const etfAt = indexQuoteAt(data, '20261215', '20261212');
  assert.ok(etfAt(900).changePct > -3, 'ETF로는 -3% 위로 보여요');
  const pts = Array.from({ length: 70 }, (_, i) => [540 + i * 5 + 1, 400 * (1 - (i * 0.05) / 100)]);
  data.indexTape = { days: { '2026-12-15': { prevClose: 400, open: 399, pts } } };
  const at = indexQuoteAt(data, '20261215', '20261212');
  assert.ok(at(900).changePct < -3, '엔진 기록으로는 -3% 아래');
  assert.equal(at(900).open, 399);
});
