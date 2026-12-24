// 2026-12-15 점검표 "AI 연결 고장"·"실제와 백테스트 비교 고장"의 재발 방지 시험
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { APIConnectionTimeoutError, APIConnectionError } from '@anthropic-ai/sdk';
import { classifyError, quickOk, AI_REASON_TEXT } from '../api/_ai.js';
import { checkStored } from '../api/_healthcheck.js';
import { LINEUP_VERSION } from '../api/_strategies.js';
import { TOSS_SYNC_STATUS_KEY } from '../api/_minute-data.js';

const at = (s) => Date.parse(s + '+09:00');
const src = (f) => fs.readFileSync(new URL('../api/' + f, import.meta.url), 'utf8');

test('AI: 시간 초과는 "서버 연결 실패"가 아니라 "시간 초과"로 기록해요', () => {
  assert.equal(classifyError(new APIConnectionTimeoutError()), 'timeout');
  assert.equal(classifyError(new APIConnectionError({ message: 'x' })), 'network');
  assert.ok(AI_REASON_TEXT.timeout);
});

test('AI: 장중 짧은 일은 Haiku에서 생각을 꺼서 빨리 답해요(다른 모델은 끄면 오류라 그대로)', () => {
  assert.equal(quickOk('claude-haiku-5-5', 'low'), true);
  assert.equal(quickOk('claude-haiku-5-5', 'xhigh'), false);
  assert.equal(quickOk('claude-sonnet-5-5', 'low'), false);
  assert.equal(quickOk('claude-opus-5-5', 'low'), false);
  // 30초 제한 안에서 13초만 기다리는 두 곳(뉴스 요약·급락 이유)은 quick을 써야 해요
  for (const f of ['_newswatch.js', '_drops.js']) assert.match(src(f), /askClaude\(\{[^}]*quick: true/, f);
});

const aiItem = (err, okAt, now) => checkStored({ 'autotrade:config': { enabled: true, lineup: LINEUP_VERSION }, 'ai:last-error': err, 'ai:last-ok': { at: okAt } },
  { totalUsd: 0, totalCalls: 10, byFeature: {} }, { ANTHROPIC_API_KEY: 'k' }, at(now)).find((x) => x.id === 'ai');

test('점검표 AI 연결: 한 번 시간 초과는 "확인 필요", 키·크레딧 문제나 하루 넘게 계속되면 "고장"', () => {
  const ok = at('2026-12-15T14:00:00');
  assert.equal(aiItem({ at: at('2026-12-15T15:18:00'), reason: 'timeout', feature: 'news-watch' }, ok, '2026-12-15T22:14:00').status, 'warn');
  assert.equal(aiItem({ at: at('2026-12-15T15:18:00'), reason: 'credit', feature: 'news-watch' }, ok, '2026-12-15T22:14:00').status, 'bad');
  assert.equal(aiItem({ at: at('2026-12-16T15:18:00'), reason: 'timeout', feature: 'news-watch' }, ok, '2026-12-16T22:14:00').status, 'bad');
  assert.equal(aiItem({ at: at('2026-12-15T13:00:00'), reason: 'timeout' }, ok, '2026-12-15T22:14:00').status, 'ok'); // 그 뒤에 성공함
});

test('점검표 토스 연결: PC가 2거래일 동안 안 올리면 알려요', () => {
  const item = (syncAt, now) => checkStored({ 'autotrade:config': { enabled: true, lineup: LINEUP_VERSION }, [TOSS_SYNC_STATUS_KEY]: { ok: true, at: at(syncAt) } },
    { totalUsd: 0, totalCalls: 0, byFeature: {} }, {}, at(now)).find((x) => x.id === 'toss');
  assert.equal(item('2026-12-11T16:20:00', '2026-12-14T22:00:00').status, 'ok'); // 하루 빠짐
  assert.equal(item('2026-12-11T16:20:00', '2026-12-15T22:00:00').status, 'warn'); // 12/14·15 빠짐
});

test('실제와 백테스트 비교: 코스피 분봉이 없는 날은 비교에서 빼요', () => {
  assert.match(src('backtest.js'), /hasIndexMinute:/);
  const s = src('auto-trade-status.js'), i = s.indexOf('d.hasIndexMinute === false'), j = s.indexOf("skipped: d.hasMinutes ? 'account'");
  assert.ok(i > 0 && j > i, '코스피 분봉 확인이 다른 건너뛰기보다 먼저여야 예전 비교를 지워요');
});
