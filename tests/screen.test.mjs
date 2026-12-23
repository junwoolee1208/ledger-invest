// 화면: 메뉴 버튼과 화면이 짝이 맞는지, 코드가 부르는 칸이 실제로 있는지, 순위가 화면 숫자대로 서는지 확인해요.
// (2026-12-23 전략연구실을 "전략 정보"로 바꾸면서 많은 칸을 지워서, 없는 칸을 부르다 화면 전체가 멈추는 일을 막으려고 만들었어요.)
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { rankByChange } from '../api/market-data.js';
import { USAGE_VIEWS } from '../api/_healthcheck.js';

const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const ids = new Set([...html.matchAll(/\bid="([\w-]+)"/g)].map((m) => m[1]));

test('메뉴 버튼마다 화면이 있고, 쓰는 화면으로 셀 수 있다', () => {
  const views = [...html.matchAll(/<button data-view="(\w+)"/g)].map((m) => m[1]);
  assert.ok(views.length >= 10);
  for (const v of views) { assert.ok(ids.has('view-' + v), v); assert.ok(USAGE_VIEWS.has(v), v + ' 화면이 점검표(USE_LIST)에 없어요'); }
  const all = [...html.matchAll(/data-view=\\?"(\w+)\\?"/g)].map((m) => m[1]);
  assert.deepEqual(all.filter((v) => !views.includes(v)), []);
  const groups = new Set([...html.matchAll(/<button data-view="\w+" data-group="(\w+)"/g)].map((m) => m[1]));
  for (const m of html.matchAll(/openGroup\('(\w+)'\)/g)) assert.ok(groups.has(m[1]), m[1]);
});
test('코드가 부르는 칸이 모두 있다', () => {
  const missing = [...html.matchAll(/getElementById\('([\w-]+)'\)/g)].map((m) => m[1]).filter((id) => !ids.has(id));
  assert.deepEqual([...new Set(missing)], []);
});
test('순위: 하락률 상위엔 내린 종목만, 많이 내린 순서로', () => {
  const rows = [{ symbol: 'a', changePct: 22 }, { symbol: 'b', changePct: -1 }, { symbol: 'c', changePct: -29 }, { symbol: 'd', changePct: null }, { symbol: 'e', changePct: 5 }];
  assert.deepEqual(rankByChange(rows, false).map((r) => r.symbol), ['c', 'b']);
  assert.deepEqual(rankByChange(rows, true).map((r) => r.symbol), ['a', 'e']);
});
