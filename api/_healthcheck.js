// /api/_healthcheck.js
// 기능 점검: 만든 기능이 (1) 제대로 도는지 평일 밤마다 자동으로 보고, (2) 정말 쓰이고 도움이 되는지 한 달에 한 번 돌아봐요.
// _로 시작해서 Vercel 함수 개수에 안 잡혀요. auto-trade-status.js의 action=health / health-run / usage가 불러요.
//
// 지킬 것: AI를 부르지 않아요(숫자 계산만, 비용 0원). 기능을 자동으로 끄거나 지우지 않아요(빼는 결정은 사용자가 해요).
// 새 기능을 만들면 checkStored(저장된 기록으로 점검) 또는 PROBES(실제로 불러 보기)와 USE_LIST(필요한지 보기)에 한 줄 더해요.

import { kvCommand, kvMGetJson, kvSetJson } from './_kv.js';
import { AI_CONFIG_KEY, AI_FEATURES, AI_LAST_ERROR_KEY, AI_LAST_OK_KEY, AI_REASON_TEXT, loadAiUsage, normalizeAiConfig } from './_ai.js';
// 저절로 풀릴 수 있는 AI 실패(시간 초과·연결·잠깐 막힘·답이 비었음)
const AI_TRANSIENT = new Set(['timeout', 'network', 'rate', 'empty', 'error', 'refusal']);
const FEATURE_LABEL = (f) => (AI_FEATURES[f] && AI_FEATURES[f].label) || f || 'AI';
import { HEARTBEAT_KEY, KR_HOLIDAYS_KEY, MIN5_INDEX_KEY, TOSS_META_KEY, TOSS_SYNC_STATUS_KEY, INDEX_TAPE_KEY, EXAM_DAYS } from './_minute-data.js';
export const TAPE_SINCE = '2026-12-22'; // 엔진이 코스피200 값을 기록하기 시작한 날
import { FLOW_STATE_KEY, FLOW_SINCE } from './_flow.js';
import { MIX_KEY, MIX_SINCE } from './_mix-rule.js';
import { FILL_STATE_KEY } from './_minute-fill.js';
import { SIGNALS_KEY, newsModeOf } from './_signals.js';
import { WATCH_KEY } from './_newswatch.js';
import { DROPS_KEY, missingEvidence } from './_drops.js';
import { BEAR_TREND_KEY } from './_bear.js';
import { NEW_HIGH_KEY, newHighPoolYears } from './_newhigh.js';
import { BROKER_CONFIG_KEY, BROKER_STATE_KEY, brokerConfig, brokerState, isHalted, paperReady } from './_broker.js';
import { DAILY_KEY_PREFIX } from './_ledger.js';
import { FIXED_UNIVERSE } from './_universe.js';
import { SIGNAL_SCORE_KEY } from './_signalscore.js';
import { DAILY_KEY } from './_daily.js';
import { REPORT_INDEX_KEY, REPORT_SINCE } from './_report.js';
import { GATE_KEY } from './_gate.js';
import { MATCH_KEY, MATCH_SINCE, judgeMatch } from './_match.js';
import { LAST_FIXED_AT } from './_events.js';
import { TRADES_KEY_PREFIX } from './_ledger.js';
import { WALLET_KEY, WALLET_CASH } from './_wallet.js';
import { LINEUP_DATE, RETIRED_IDS, STRATEGY_IDS, STRATEGY_NAMES, STRATEGY_SINCE, enabledMapOf, keysFor, weekdaysBetween } from './_strategies.js';
import { CALM_REST_IDS, calmRestOf, marketMoodOf, maxHoldOf, restOf } from './_entryrules.js';
import { US_INDEX_STATE_KEY, nyNow, usIndexMissed } from './_usindex.js';
import { US_STRONG_SINCE, US_STRONG_STATE_KEY, strongPoolYears } from './_usstrong.js';
import { MARKET_STATES } from './_cycle.js';
import { CYCLE_TABLE } from './_cycle-table.js';
import { EVENING_KEY, EVENING_SINCE, eveningSummary } from './_evening.js';
import { ENGINE_LIMIT_MS, JOBS, JOB_KEYS, jobKey, jobState } from './_jobs.js';
import { EVOLVE_KEY } from './_nightplan.js'; // 진화형이 다음 거래일에 살 종목(저장은 backtest.js mode=evolve)
const AVG_POS_KEY = keysFor('dip-avg', 'KR').positionsKey; // 급락 평단 낮추기 가상계좌의 보유 종목

export const HEALTH_KEY = 'health:v1'; // { at, date, items, log:[{date,bad,warn}], index, reviewedAt }
export const USAGE_PREFIX = 'usage:'; // + YYYY-MM (Redis 해시: 화면 이름 → 연 날 수)
export const REVIEW_DAYS = 30; // 이만큼 지나면 월간 점검을 알려요
export const FIRST_REVIEW_FROM = Date.parse('2026-12-11T18:00:00+09:00'); // 기능을 처음 훑어본 날
const WATCH_SINCE = '2026-12-14'; // 뉴스 요약이 처음 도는 거래일
const DROPS_SINCE = '2026-12-14'; // 급락 이유 정리가 처음 도는 거래일
const NEW_SINCE = '2026-12-14'; // 하루 요약·합격 기준표가 처음 도는 거래일
const TRACK_DAYS = 28; // 화면 여는 횟수를 이만큼은 세야 "안 쓴다"고 말할 수 있어요
const CASH = 10_000_000; // 전략들이 함께 쓰는 가짜 돈

const iso = (ms) => new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10);
const addDays = (d, n) => new Date(Date.parse(d) + n * 86400000).toISOString().slice(0, 10);
const md = (d) => d.slice(5).replace('-', '/');
const won = (v) => (v >= 0 ? '+' : '') + Math.round(v).toLocaleString('ko-KR') + '원';
const pct = (v) => (v >= 0 ? '+' : '') + v.toFixed(1) + '%';
const monthsFrom = (from, to) => { const out = []; for (let m = from.slice(0, 7); m <= to.slice(0, 7); m = addDays(m + '-01', 32).slice(0, 7)) out.push(m); return out; };

export function tradingDayFn(holidays) {
  const off = new Set(holidays || []);
  return (d) => { const w = new Date(d + 'T00:00:00Z').getUTCDay(); return w >= 1 && w <= 5 && !off.has(d); };
}
// 장이 끝난 마지막 거래일. 장중 기록(자동매매·시그널 등)은 적어도 이날 것이 있어야 해요.
export function lastClosedDay(now, isTrading) {
  const k = new Date(now + 9 * 3600 * 1000);
  let d = iso(now);
  if (!(isTrading(d) && k.getUTCHours() * 60 + k.getUTCMinutes() >= 15 * 60 + 30)) do { d = addDays(d, -1); } while (!isTrading(d));
  return d;
}

/* ---------------- 1) 저장된 기록으로 점검(계산만) ---------------- */
// 상태: ok 정상 / warn 확인 필요 / bad 고장 / idle 쉬는 중(꺼 둠·선택 기능)
// home:false = 홈에 이미 같은 내용의 알림이 따로 있어서 겹치지 않게 빼는 것
export const STORED_KEYS = [
  ...JOB_KEYS,
  'autotrade:config', HEARTBEAT_KEY, KR_HOLIDAYS_KEY, MIN5_INDEX_KEY, TOSS_META_KEY, TOSS_SYNC_STATUS_KEY, FILL_STATE_KEY,
  SIGNALS_KEY, WATCH_KEY, DROPS_KEY, BEAR_TREND_KEY, SIGNAL_SCORE_KEY, DAILY_KEY, GATE_KEY, MATCH_KEY, AI_CONFIG_KEY, AI_LAST_OK_KEY, AI_LAST_ERROR_KEY, AVG_POS_KEY, EVENING_KEY, EVOLVE_KEY, NEW_HIGH_KEY, INDEX_TAPE_KEY, BROKER_CONFIG_KEY, BROKER_STATE_KEY, US_INDEX_STATE_KEY, US_STRONG_STATE_KEY, REPORT_INDEX_KEY, FLOW_STATE_KEY, MIX_KEY
];
export function checkStored(got, aiUsage, env, now) {
  const items = [];
  const add = (id, group, name, status, note, home) => items.push({ id, group, name, status, note, home: home !== false });
  const today = iso(now);
  const hol = got[KR_HOLIDAYS_KEY] || {};
  const isTrading = tradingDayFn(hol.dates);
  const last = lastClosedDay(now, isTrading);
  const cfg = got['autotrade:config'] || {};
  // 이 거래일 수만큼 밀렸는지(0이면 최신)
  const behind = (day) => { if (!day) return 99; let n = 0; for (let d = addDays(day, 1); d <= last && n < 60; d = addDays(d, 1)) if (isTrading(d)) n++; return n; };

  // 자동매매
  const hb = got[HEARTBEAT_KEY];
  if (!cfg.enabled) add('engine', '자동매매', '자동매매 실행', 'idle', '꺼져 있어요', false);
  else if (!hb) add('engine', '자동매매', '자동매매 실행', 'bad', '돌았던 기록이 없어요', false);
  else {
    const late = behind(iso(hb.at)), end = new Date(hb.at + 9 * 3600 * 1000), endMin = end.getUTCHours() * 60 + end.getUTCMinutes();
    if (late) add('engine', '자동매매', '자동매매 실행', 'bad', `${md(iso(hb.at))} 뒤로 ${late}거래일 동안 안 돌았어요. cron-job.org 작업을 확인해 주세요`);
    else if (iso(hb.at) === last && iso(hb.at) !== today && endMin < 15 * 60) add('engine', '자동매매', '자동매매 실행', 'warn', `${md(last)} 장이 끝나기 전에 멈췄어요`);
    else if (iso(hb.at) === today && last === today && endMin < 15 * 60) add('engine', '자동매매', '자동매매 실행', 'warn', '오늘 장이 끝나기 전에 멈췄어요');
    else add('engine', '자동매매', '자동매매 실행', 'ok', `${md(iso(hb.at))}까지 정상으로 돌았어요`);
  }
  const bear = got[BEAR_TREND_KEY], on = enabledMapOf(cfg);
  if (!on.inverse) add('bear', '자동매매', '폭락 판단(인버스)', 'idle', '인버스 전략이 꺼져 있어요');
  else if (!bear || bear.failed || behind(bear.date)) add('bear', '자동매매', '폭락 판단(인버스)', 'warn', '마지막 거래일에 계산하지 못했어요');
  else add('bear', '자동매매', '폭락 판단(인버스)', 'ok', bear.on ? '폭락 신호가 켜져 있어요' : '큰 폭락이 아니라 사지 않는 중이에요');

  // 시장 나누기(급등·급락·보통): 흐름을 못 구하면 쉬어야 할 날에도 평소처럼 사게 되니 알려요.
  const mood = bear && !bear.failed && !behind(bear.date) ? marketMoodOf(bear) : null, M = ['mood', '자동매매', '시장 나누기(급등·급락·보통)'];
  if (!cfg.enabled || !CALM_REST_IDS.some((id) => on[id])) add(...M, 'idle', '쓰는 전략이 꺼져 있어요');
  else if (calmRestOf(cfg) === 'all') add(...M, 'idle', '설정에서 "매일"로 바꿔 둬서 쓰지 않아요');
  else if (!mood) add(...M, 'warn', '마지막 거래일에 계산하지 못해서 쉬는 날을 정하지 못했어요');
  else add(...M, 'ok', `${mood === 'calm' ? '보통 시장이라 급락 평단·진화형 위주로 사요' : mood === 'hot' ? '급등 시장이라 모든 전략을 써요' : '급락 시장이라 모든 전략을 써요'}(최근 20거래일 ${bear.ret20 >= 0 ? '+' : ''}${bear.ret20}%)`);

  // 급락 매수 두 전략은 코스피200 값을 모르면 조용히 쉬어요. 마지막 기록(15시대)에 값이 없었으면 알려요.
  if (!on['dip-solo'] && !on['crash-rebound']) add('dip-close', '자동매매', '급락 매수(코스피200 값)', 'idle', '전략이 꺼져 있어요');
  else if (!cfg.enabled || !hb || hb.idx === undefined) add('dip-close', '자동매매', '급락 매수(코스피200 값)', 'idle', '아직 기록이 없어요');
  else add('dip-close', '자동매매', '급락 매수(코스피200 값)', hb.idx ? 'ok' : 'warn', hb.idx ? '장 마감 전 값을 받았어요' : `${md(iso(hb.at))} 장 마감 전에 값을 못 받아 사지 않았어요`);

  // 코스피200 기록: 밤의 실제·백테스트 비교가 실제 매매와 같은 지수를 쓰게 엔진이 5분마다 남겨요. 모자라면 비교가 KODEX 200으로 대신해서 어긋날 수 있어요.
  const tapeDay = ((got[INDEX_TAPE_KEY] || {}).days || {})[last], tapeN = tapeDay ? tapeDay.pts.length : 0;
  if (!cfg.enabled) add('tape', '자동매매', '코스피200 기록', 'idle', '자동매매가 꺼져 있어요');
  else if (last < TAPE_SINCE) add('tape', '자동매매', '코스피200 기록', 'idle', `${md(TAPE_SINCE)}부터 기록해요`);
  else if (tapeN >= 60) add('tape', '자동매매', '코스피200 기록', 'ok', `${md(last)} ${tapeN}번 기록했어요`);
  else add('tape', '자동매매', '코스피200 기록', 'warn', `${md(last)} 기록이 ${tapeN}번뿐이에요 — 그날 밤 비교는 KODEX 200으로 대신해요`);

  // 급락 평단 낮추기: 손절이 없어서 "보유 기한에 팔기"가 유일한 마무리예요. 기한이 지났는데 남아 있으면 알려요.
  // 끄면 바로 팔지 않고 마무리하는 전략이라, 꺼져 있어도 들고 있는 동안은 지켜봐요.
  const avg = Object.values(got[AVG_POS_KEY] || {}), avgMax = maxHoldOf('dip-avg');
  const stuck = avg.filter((p) => p.entryDate && weekdaysBetween(p.entryDate, today) > avgMax);
  const adds = avg.reduce((s, p) => s + (p.adds || 0), 0);
  if (stuck.length) add('dip-avg', '자동매매', '급락 평단 낮추기', 'warn', `보유 기한(${avgMax}거래일)이 지났는데 안 팔린 종목이 ${stuck.length}개 있어요`);
  else if (!on['dip-avg']) add('dip-avg', '자동매매', '급락 평단 낮추기', 'idle', avg.length ? `꺼져 있어요 · ${avg.length}종목 규칙대로 마무리 중` : '꺼져 있어요');
  else {
    // 자동 쉬기(어제 종가 기준 흐름이라 하루 종일 같아요). 그날 -2% 넘게 빠지면 예외라 "새로 사기 쉬는 중"은 참고용이에요.
    const restNow = bear && !bear.failed ? restOf('dip-avg', cfg, bear, null) : { rest: false };
    add('dip-avg', '자동매매', '급락 평단 낮추기', 'ok', (avg.length ? `${avg.length}종목 보유 중${adds ? ` · 더 산 횟수 ${adds}번` : ''}` : '들고 있는 종목이 없어요') + (restNow.rest ? (restNow.kind === 'hot' ? ' · 과열기라 새로 사기 쉬는 중' : ' · 시장이 조금씩 내려가는 중이라 새로 사기 쉬는 중') : ''));
  }

  // 미국 지수: 미국 장이 열린 날마다 한 번 판단해요. 놓치면 비중이 옛 출렁임에 머물러요.
  const usi = got[US_INDEX_STATE_KEY], usMissed = usIndexMissed(usi, now);
  if (!cfg.enabled || !on['us-index']) add('us-index', '자동매매', '미국 지수 비중 맞추기', 'idle', '꺼져 있어요');
  else if (usMissed) add('us-index', '자동매매', '미국 지수 비중 맞추기', 'warn', usi && usi.date ? `미국 ${md(usi.date)} 뒤로 ${usMissed}거래일 동안 판단하지 못했어요` : '아직 한 번도 판단하지 못했어요');
  else if (!usi || !usi.date) add('us-index', '자동매매', '미국 지수 비중 맞추기', 'idle', '다음 미국 장에서 시작해요');
  else add('us-index', '자동매매', '미국 지수 비중 맞추기', 'ok', `미국 ${md(usi.date)}에 판단했어요`);

  // 미국 강한 종목: 미국 장마다 한 번 점검하고 달마다 종목을 바꿔요. 새해 후보 목록은 사람이 만들어야 해서 1월 중순부터 알려요.
  const uss = got[US_STRONG_STATE_KEY], strongMissed = usIndexMissed(uss, now, US_STRONG_SINCE), nyDate = nyNow(now).date;
  const oldPool = nyDate.slice(5) >= '01-15' && !strongPoolYears().includes(nyDate.slice(0, 4)), S = ['us-strong', '자동매매', '미국 강한 종목 고르기'];
  if (!cfg.enabled || !on['us-strong']) add(...S, 'idle', '꺼져 있어요');
  else if (strongMissed) add(...S, 'warn', uss && uss.date ? `미국 ${md(uss.date)} 뒤로 ${strongMissed}거래일 동안 점검하지 못했어요` : '아직 한 번도 사지 못했어요');
  else if (oldPool) add(...S, 'warn', '올해 후보 목록을 만들어야 해요(Claude에게 "미국 후보 목록 만들어줘")');
  else if (!uss || !uss.date) add(...S, 'idle', '다음 미국 장에서 시작해요');
  else add(...S, 'ok', `미국 ${md(uss.date)}에 점검했어요${uss.rebalanced ? ` · 종목은 ${md(uss.rebalanced)}에 정했어요` : ''}`);

  // 진화형: 밤마다 다음 거래일에 살 종목을 정해요. 못 정하면 그날은 새로 사지 않으니 알려요.
  // 종목 정하기는 저녁 7시대라 밤 9시부터는 다음 거래일 것이 있어야 해요(2026-12-29엔 이걸 안 봐서 놓쳤어요).
  const lateNight = new Date(now + 9 * 3600 * 1000).getUTCHours() >= 21, noNext = (p) => lateNight && last === today && p.date <= last;
  const ev = got[EVOLVE_KEY], tableAge = CYCLE_TABLE.trainedTo ? Math.round((Date.parse(today) - Date.parse(CYCLE_TABLE.trainedTo.replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3'))) / 86400000) : 9999;
  if (!on.evolved) add('evolve', '자동매매', '진화형 종목 고르기', 'idle', '전략이 꺼져 있어요');
  else if (!ev || !ev.picks || behind(ev.date) || noNext(ev)) add('evolve', '자동매매', '진화형 종목 고르기', 'warn', '살 종목을 정하지 못했어요. 내일 아침까지 다시 해 봐요', false); // 아침에도 못 정하면 홈이 따로 알려요
  else if (tableAge > 400) add('evolve', '자동매매', '진화형 종목 고르기', 'warn', '사이클 지도가 1년 넘게 지났어요. 클로드에게 "사이클 지도 새로 만들어줘"라고 해 주세요');
  else add('evolve', '자동매매', '진화형 종목 고르기', 'ok', `시장은 "${MARKET_STATES[ev.state]}" · 살 만한 종목 ${ev.picks.length}개`);

  // 52주 신고가: 평일 20시대에 다음 거래일 할 일을 정해요. 못 정하면 사지도 팔지도 않으니 알려요. 새해 50종목은 사람이 만들어야 해요.
  const nh = got[NEW_HIGH_KEY], N = ['newhigh', '자동매매', '52주 신고가 종목 고르기'];
  if (!on['new-high']) add(...N, 'idle', '전략이 꺼져 있어요');
  else if (!nh && last < STRATEGY_SINCE['new-high']) add(...N, 'idle', '저녁 8시쯤 처음으로 종목을 정해요');
  else if (!nh || behind(nh.date) || noNext(nh)) add(...N, 'warn', '살 종목과 팔 종목을 정하지 못했어요. 내일 아침까지 다시 해 봐요', false);
  else if (today.slice(5) >= '01-15' && !newHighPoolYears().includes(today.slice(0, 4))) add(...N, 'warn', '올해 50종목 목록을 만들어야 해요(Claude에게 "신고가 종목 목록 만들어줘")');
  else add(...N, 'ok', `${md(nh.date)}에 살 만한 종목 ${nh.buys.length}개`);

  // 모의투자 주문. 점검표는 누구나 볼 수 있는 주소라 종목·금액은 적지 않아요.
  const bc = brokerConfig(got[BROKER_CONFIG_KEY]), bs = brokerState(got[BROKER_STATE_KEY]), BK = ['broker', '자동매매', '모의투자 주문'];
  const restToday = bs.orders.filter((o) => o.rest && o.date === (bs.day && bs.day.date || '').replace(/-/g, '')), restBad = restToday.length && restToday.every((o) => o.status === 'rejected') ? restToday.length : 0;
  if (!bc.on) add(...BK, 'idle', '꺼져 있어요');
  else if (!paperReady(env)) add(...BK, 'bad', '모의투자 키가 없어요. Vercel 환경변수를 확인해 주세요');
  else if (isHalted(bs, bc)) add(...BK, 'bad', '문제가 생겨 스스로 멈췄어요', false);
  else if (behind(bs.checkedDate) && iso(bc.onAt || 0) < last) add(...BK, 'warn', bs.checkedDate ? `${md(bs.checkedDate)} 뒤로 모의계좌를 확인하지 못했어요` : '모의계좌를 아직 확인하지 못했어요');
  else if (restBad) add(...BK, 'warn', `목표가에 걸어 둔 주문을 증권사가 받지 않았어요(${restBad}번). 팔기는 1분마다 보는 방식으로 돼요`);
  else add(...BK, 'ok', `주문 ${bs.stats.sent}번 · 잔고 어긋남 ${bs.stats.mismatch}번`);
  // 예약 작업: 시간초과로 끊긴 것, 실패한 것, 제한 시간의 절반을 넘겨 곧 끊길 것 같은 것을 알려요.
  const jobs = JOBS.map((j) => { const r = got[jobKey(j.id)]; return { name: j.name, s: jobState(r, now), sec: r && r.end ? Math.round((r.end - r.start) / 1000) : 0 }; });
  const jobsOf = (s) => jobs.filter((j) => j.s === s), J = ['jobs', '자동매매', '예약 작업 시간'], engineSec = hb && hb.ms ? Math.round(hb.ms / 1000) : 0;
  const trouble = [
    ...jobsOf('cut').map((j) => `${j.name}: 시간이 모자라 끊겼어요`), ...jobsOf('failed').map((j) => `${j.name}: 실패했어요`),
    ...jobsOf('slow').map((j) => `${j.name}: 느려졌어요(${j.sec}초)`), ...(hb && hb.ms > ENGINE_LIMIT_MS / 2 ? [`자동매매 한 번: 느려졌어요(${engineSec}초)`] : []), ...(hb && hb.look === 'error' ? ['자동매매: 1분에 두 번째 확인이 실패했어요'] : [])
  ];
  const ran = jobs.filter((j) => j.sec || j.s === 'ok').sort((a, b) => b.sec - a.sec);
  if (trouble.length) add(...J, 'warn', trouble.join(' · ') + (jobsOf('cut').length + jobsOf('failed').length ? ' — 저절로 다시 돌려요' : ''));
  else if (!ran.length) add(...J, 'idle', '아직 기록이 없어요');
  else add(...J, 'ok', `모두 끝까지 돌았어요. 가장 오래 걸린 건 ${ran[0].name} ${ran[0].sec}초(제한 300초)`);
  // 주인 잠금: 없으면 아무도 설정을 못 바꿔요
  add('owner', '자동매매', '주인만 바꾸기', env.OWNER_EMAIL ? 'ok' : 'bad', env.OWNER_EMAIL ? '주인만 설정을 바꿀 수 있어요' : 'Vercel 환경변수에 OWNER_EMAIL을 넣어 주세요');

  // 저녁 가격 기록(기록만, 매매엔 안 씀): 평일 16~19시대 크론이 돌아요. 점검(22시대)보다 먼저라 같은 날 결과를 봐요.
  const evSt = got[EVENING_KEY], evRun = evSt && evSt.lastRun, evSum = eveningSummary(evSt);
  const sign = (v) => (v > 0 ? '+' : '') + v;
  if (!evRun && last < EVENING_SINCE) add('evening', '자동매매', '저녁 가격 기록', 'idle', `${md(EVENING_SINCE)} 저녁에 처음 시작해요`);
  else if (!evRun || behind(evRun.date)) add('evening', '자동매매', '저녁 가격 기록', 'warn', evRun ? `${md(evRun.date)} 뒤로 기록하지 못했어요` : '기록한 적이 없어요');
  else if (evRun.held && !evRun.symbols) add('evening', '자동매매', '저녁 가격 기록', 'warn', '저녁 시세를 받지 못했어요');
  else if (evSum.sameAsKrx) add('evening', '자동매매', '저녁 가격 기록', 'warn', '받은 값이 모두 한국거래소 종가와 같아요(저녁 거래 가격이 아닌 것 같아요)');
  else add('evening', '자동매매', '저녁 가격 기록', 'ok', !evRun.held ? '들고 있는 종목이 없어서 기록할 게 없었어요'
    : `${evSum.days}일 기록 · 저녁에 목표가·손절가에 닿은 적 ${evSum.events}번` + (evSum.resolved ? ` · 저녁에 팔았다면 평균 ${sign(evSum.avgDiffPct)}%(${evSum.resolved}번 중 ${evSum.better}번 나음)` : ''));

  // 자료
  const ranges = (got[MIN5_INDEX_KEY] || {}).ranges || {};
  const lasts = FIXED_UNIVERSE.map((u) => (ranges[u.symbol] || {}).last || '').sort().reverse();
  const lastMin = lasts[Math.ceil(FIXED_UNIVERSE.length * 0.8) - 1];
  const minIso = lastMin ? `${lastMin.slice(0, 4)}-${lastMin.slice(4, 6)}-${lastMin.slice(6, 8)}` : null;
  const minLate = behind(minIso);
  add('minutes', '자료', '분봉 저장', !minIso || minLate >= 5 ? 'bad' : minLate >= 2 ? 'warn' : 'ok', minIso ? `${md(minIso)}까지 있어요` + (minLate >= 2 ? `(${minLate}거래일 밀림)` : '') : '받은 자료가 없어요', false);
  // 나눠 담기: 그달 첫 거래일에 비율을 맞추고, 거래일마다 저녁에 하루 값을 적어요
  const mix = got[MIX_KEY], MX = ['mix', '자동매매', '나눠 담기'], mixLast = mix && mix.curve.length ? mix.curve[mix.curve.length - 1][0] : null;
  if (!mix && last < MIX_SINCE) add(...MX, 'idle', `${md(MIX_SINCE)} 낮에 처음 사요`);
  else if (!mix || mix.month < last.slice(0, 7)) add(...MX, 'warn', '이번 달 비율을 맞추지 못했어요. 다음 거래일 낮에 다시 해요');
  else if (behind(mixLast)) add(...MX, 'warn', `${md(mixLast)} 뒤로 하루 값을 적지 못했어요`);
  else add(...MX, 'ok', `${+mix.month.slice(5)}월 비율을 맞췄어요`);
  // 외국인·기관 장중 기록(기록만): 지난 날 것은 다시 못 받아서, 하루만 빠져도 알려요
  const flow = got[FLOW_STATE_KEY], F = ['flow', '자료', '외국인·기관 장중 기록'];
  if (!flow && last < FLOW_SINCE) add(...F, 'idle', `${md(FLOW_SINCE)} 저녁에 처음 모아요`);
  else if (!flow || behind(flow.date)) add(...F, 'warn', flow ? `${md(flow.date)} 뒤로 모으지 못했어요` : '모은 적이 없어요');
  else if (flow.symbols < FIXED_UNIVERSE.length * 0.8) add(...F, 'warn', `${FIXED_UNIVERSE.length}종목 중 ${flow.symbols}종목만 받았어요`);
  else add(...F, 'ok', `${flow.days}일 모았어요(하루 ${flow.slots}번 값)`);
  const fill = got[FILL_STATE_KEY];
  if (!fill) add('fill', '자료', '분봉 백업', 'idle', '아직 채울 일이 없었어요');
  else add('fill', '자료', '분봉 백업', fill.ok ? 'ok' : 'warn', fill.ok ? `마지막으로 채운 날 ${md(iso(fill.at))}` : (fill.error || '채우지 못했어요'));
  const sync = got[TOSS_SYNC_STATUS_KEY], meta = got[TOSS_META_KEY];
  const metaText = meta && meta.updatedAt ? ` (순위·투자 유의는 ${md(iso(meta.updatedAt))} 값)` : '';
  if (!sync) add('toss', '자료', '토스 연결', 'warn', '받은 기록이 없어요' + metaText, false);
  else if (!sync.ok) add('toss', '자료', '토스 연결', 'warn', (sync.error === 'IP_NOT_ALLOWED' ? '토스가 이 PC의 인터넷 주소를 막았어요' : '받기에 실패했어요') + metaText, false);
  // 2거래일 넘게 안 올라오면 알려요(코스피 분봉이 빠지면 밤의 "실제와 백테스트 비교"가 그날을 못 봐요). 예전엔 3일이라 12/14·15를 놓쳤어요.
  else if (behind(iso(sync.at)) >= 2) add('toss', '자료', '토스 연결', 'warn', `${md(iso(sync.at))} 뒤로 PC가 올린 자료가 없어요` + metaText);
  else add('toss', '자료', '토스 연결', 'ok', `${md(iso(sync.at))}에 받았어요`);
  // 휴장일 달력은 토스에서만 받아요. 끝나면 자동매매가 쉬는 날을 모르게 돼요.
  const left = hol.to ? Math.round((Date.parse(hol.to) - Date.parse(today)) / 86400000) : -1;
  add('holidays', '자료', '휴장일 달력', left < 7 ? 'bad' : left < 30 ? 'warn' : 'ok', hol.to ? `${hol.to}까지 있어요` + (left < 30 ? '. 토스를 다시 연결하면 늘어나요' : '') : '달력이 없어요');

  // 뉴스·AI
  const newsOff = newsModeOf(cfg) === 'off';
  const sig = got[SIGNALS_KEY], sigN = sig && sig.bySymbol ? FIXED_UNIVERSE.filter((u) => sig.bySymbol[u.symbol]).length : 0;
  if (newsOff) add('signals', '뉴스·AI', '오늘 시그널', 'idle', '꺼져 있어요');
  else if (!sig || behind(sig.updatedAt ? iso(sig.updatedAt) : null)) add('signals', '뉴스·AI', '오늘 시그널', 'bad', sig && sig.updatedAt ? `${md(iso(sig.updatedAt))} 뒤로 새로 모으지 못했어요` : '모은 소식이 없어요');
  else add('signals', '뉴스·AI', '오늘 시그널', sigN < FIXED_UNIVERSE.length * 0.8 ? 'warn' : 'ok', `${FIXED_UNIVERSE.length}종목 중 ${sigN}종목을 모았어요`);
  const w = got[WATCH_KEY];
  if (newsOff) add('watch', '뉴스·AI', '뉴스 요약', 'idle', '꺼져 있어요');
  else if (last < WATCH_SINCE) add('watch', '뉴스·AI', '뉴스 요약', 'idle', `${md(WATCH_SINCE)}에 처음 시작해요`);
  else if (!w || !w.okAt || behind(iso(w.okAt))) add('watch', '뉴스·AI', '뉴스 요약', 'bad', '마지막 거래일에 뉴스를 정리하지 못했어요');
  else add('watch', '뉴스·AI', '뉴스 요약', 'ok', `소식 ${(w.items || []).length}개를 정리해 뒀어요`);
  const dr = got[DROPS_KEY], blank = dr ? dr.items.filter((x) => !x.ev || (x.news.length && !x.ai)).length : 0;
  if (newsOff) add('drops', '뉴스·AI', '급락 이유 정리', 'idle', '꺼져 있어요');
  else if (!dr && last <= DROPS_SINCE && !(last === DROPS_SINCE && got[HEARTBEAT_KEY] && iso(got[HEARTBEAT_KEY].at) === last)) add('drops', '뉴스·AI', '급락 이유 정리', 'idle', `${md(DROPS_SINCE)}에 처음 시작해요`);
  else if (!dr || behind(dr.date)) add('drops', '뉴스·AI', '급락 이유 정리', 'warn', '마지막 거래일에 정리하지 못했어요');
  else if (blank) add('drops', '뉴스·AI', '급락 이유 정리', 'warn', `${md(dr.date)}에 빠진 ${dr.items.length}종목 중 ${blank}종목은 근거나 기사를 다 확인하지 못했어요`);
  else if (missingEvidence(dr).length) add('drops', '뉴스·AI', '급락 이유 정리', 'warn', `근거 자료가 들어오지 않았어요: ${missingEvidence(dr).join(', ')}`);
  else add('drops', '뉴스·AI', '급락 이유 정리', 'ok', dr.items.length ? `${md(dr.date)}에 빠진 ${dr.items.length}종목을 정리했어요` : `${md(dr.date)}엔 5% 넘게 빠진 종목이 없었어요`);
  const dl = (got[DAILY_KEY] || {}).last, gt = got[GATE_KEY], sc = got[SIGNAL_SCORE_KEY];
  if (!dl && last < NEW_SINCE) add('daily', '정리', '하루 요약·시그널 채점', 'idle', `${md(NEW_SINCE)}에 처음 시작해요`);
  else if (!dl || behind(dl.date)) add('daily', '정리', '하루 요약·시그널 채점', 'bad', dl ? `${md(dl.date)} 뒤로 정리하지 못했어요` : '정리한 기록이 없어요');
  else add('daily', '정리', '하루 요약·시그널 채점', 'ok', `${md(dl.date)}까지 정리했어요` + (sc ? `(판단 ${sc.days}일치)` : ''));
  // 평일 보고서는 21시대, 주간 보고서는 토요일 10시대에 만들어요. 그 시각 전에는 지난 것이 있으면 정상이에요.
  const reps = got[REPORT_INDEX_KEY] || [], repDay = reps.find((x) => x.kind === 'day'), repWeek = reps.find((x) => x.kind === 'week');
  const repLate = last === today && new Date(now + 9 * 3600 * 1000).getUTCHours() < 23 ? 1 : 0, sat = addDays(today, -((new Date(today + 'T00:00:00Z').getUTCDay() + 1) % 7)), satDue = sat === today ? addDays(sat, -7) : sat;
  const noDay = last >= REPORT_SINCE.day && !(repLate && last === REPORT_SINCE.day) && behind(repDay && repDay.date) > repLate, noWeek = satDue >= REPORT_SINCE.week && !(repWeek && repWeek.date >= satDue);
  if (last < REPORT_SINCE.day && !reps.length) add('report', '정리', '평일·주말 보고서', 'idle', `${md(REPORT_SINCE.week)}에 처음 만들어요`);
  else if (noDay || noWeek) add('report', '정리', '평일·주말 보고서', 'warn', noDay ? '마지막 거래일 보고서를 만들지 못했어요' : '지난 주말 보고서를 만들지 못했어요');
  else add('report', '정리', '평일·주말 보고서', 'ok', reps.length ? `${md(reps[0].date)}까지 만들었어요` : '오늘 밤에 처음 만들어요');
  if (!gt && last <= NEW_SINCE) add('gate', '정리', '전략 합격 기준표', 'idle', `${md(NEW_SINCE)}에 처음 시작해요`);
  else if (!gt || behind(gt.date) >= 2) add('gate', '정리', '전략 합격 기준표', 'warn', gt ? `${md(gt.date)} 값이에요` : '계산한 기록이 없어요'); // 점검보다 늦게 돌아서 하루 늦은 건 정상
  else add('gate', '정리', '전략 합격 기준표', 'ok', `${md(gt.date)}에 계산했어요`);
  items.push(matchItem(got[MATCH_KEY], last, behind));
  const evLeft = Math.round((LAST_FIXED_AT - now) / 86400000);
  add('events', '정리', '경제 일정표', evLeft < 0 ? 'bad' : evLeft < 30 ? 'warn' : 'ok', `${iso(LAST_FIXED_AT)}까지 있어요` + (evLeft < 30 ? '. 클로드에게 "경제 일정 채워줘"라고 해 주세요' : ''));
  // 수능날(11월 셋째 주쯤)은 10시에 열려요. 날짜를 안 적으면 9시부터 어제 값으로 매매하게 돼서 미리 알려요.
  if (/-(10|11)-/.test(today) && !EXAM_DAYS.some((d) => d.startsWith(today.slice(0, 4)))) add('exam', '정리', '수능날 개장 시간', 'warn', '수능날은 10시에 장이 열려요. 클로드에게 "수능날 개장 시간 넣어줘"라고 해 주세요');
  const okAt = (got[AI_LAST_OK_KEY] || {}).at || 0, err = got[AI_LAST_ERROR_KEY];
  const budget = normalizeAiConfig(got[AI_CONFIG_KEY]).monthlyBudgetUsd, usd = aiUsage.totalUsd;
  const fails = Object.values(aiUsage.byFeature).reduce((s, f) => s + (f.fails || 0), 0);
  if (!env.ANTHROPIC_API_KEY) add('ai', '뉴스·AI', 'AI 연결', 'bad', 'Vercel에 ANTHROPIC_API_KEY가 없어요');
  // 키·크레딧처럼 사람이 고쳐야 하는 실패는 바로 "고장". 시간 초과·연결 끊김처럼 저절로 풀릴 수 있는 실패는 하루 넘게 계속될 때만 "고장"
  // (2026-12-15: 오후에 한 번 시간 초과 난 뒤 밤까지 AI를 부를 일이 없어서, 멀쩡한데도 "고장"으로 보였어요).
  else if (err && err.at > okAt && (!AI_TRANSIENT.has(err.reason) || err.at - okAt > 24 * 3600 * 1000)) add('ai', '뉴스·AI', 'AI 연결', 'bad', AI_REASON_TEXT[err.reason] || 'AI 호출이 실패하고 있어요');
  else if (err && err.at > okAt) add('ai', '뉴스·AI', 'AI 연결', 'warn', `${AI_REASON_TEXT[err.reason] || 'AI 호출이 한 번 실패했어요'}(${FEATURE_LABEL(err.feature)})`);
  else if (budget > 0 && usd >= budget * 0.8) add('ai', '뉴스·AI', 'AI 연결', 'warn', `이번 달 예산의 ${Math.round(usd / budget * 100)}%를 썼어요`);
  else if (fails >= 5 && fails > aiUsage.totalCalls * 0.2) add('ai', '뉴스·AI', 'AI 연결', 'warn', `이번 달에 ${fails}번 실패했어요`);
  else add('ai', '뉴스·AI', 'AI 연결', 'ok', `이번 달 ${aiUsage.totalCalls}번, $${usd.toFixed(2)}`);
  add('dart', '뉴스·AI', '회사 공시(DART)', env.DART_API_KEY ? 'ok' : 'idle', env.DART_API_KEY ? '켜져 있어요' : '선택 기능 — Vercel에 DART_API_KEY를 넣으면 켜져요');
  return items;
}

// 백테스트가 실제 매매와 같은 종목을 사는지(_match.js). 밤 점검보다 늦게 돌아서 하루 늦은 건 정상이에요.
function matchItem(m, last, behind) {
  const it = (status, note) => ({ id: 'match', group: '자동매매', name: '실제와 백테스트 비교', status, note, home: true });
  const day = m && m.days && m.days[0];
  if (!day && last <= MATCH_SINCE) return it('idle', `${md(MATCH_SINCE)}에 처음 시작해요`);
  if (!day || behind(day.date) >= 2) return it('warn', day ? `${md(day.date)} 뒤로 비교하지 못했어요` : '비교한 기록이 없어요');
  const j = judgeMatch(m);
  return it(j.status === 'wait' ? 'ok' : j.status, j.note);
}
// 비교는 밤 점검(22시대)보다 늦게 끝나서, 어긋남을 하루 늦게 알리지 않게 점검표의 이 줄만 바로 고쳐요.
export async function refreshMatchItem(state) {
  const got = await kvMGetJson([HEALTH_KEY]), h = got && got[HEALTH_KEY];
  if (!h || !Array.isArray(h.items)) return false;
  const item = matchItem(state, state.days[0].date, () => 0);
  h.items = h.items.filter((x) => x.id !== 'match').concat(item);
  if (h.log && h.log[0]) ['bad', 'warn'].forEach((s) => { h.log[0][s] = (h.log[0][s] || []).filter((x) => x !== 'match').concat(item.status === s ? ['match'] : []); });
  return kvSetJson(HEALTH_KEY, h);
}

/* ---------------- 2) 실제로 불러 보기 ---------------- */
// 화면이 쓰는 주소를 한 번씩 불러서 값이 오는지, 느리지 않은지 봐요. AI를 부르는 주소는 넣지 않아요(비용).
export const PROBES = [
  { id: 'page', name: '사이트 첫 화면', path: '/', ok: (t) => t.includes('id="view-dashboard"'), text: true },
  { id: 'quote', name: '현재가', path: '/api/market-data?source=kis&type=quote-batch&symbols=005930', ok: (d, t) => !d.error && /"price":\s*[1-9]/.test(t) },
  { id: 'indices', name: '맨 위 시장 지수', path: '/api/market-data?source=kis&type=indices', ok: (d) => Array.isArray(d.items) && ['kospi', 'kosdaq', 'k200', 'ndx', 'spx'].every((k) => d.items.some((x) => x.id === k)) },
  { id: 'chart', name: '차트', path: '/api/chart-data?symbol=005930', ok: (d) => Array.isArray(d.rows) && d.rows.length > 10 },
  { id: 'fx', name: '환율', path: '/api/market-data?source=fx&type=usdkrw', ok: (d) => d.rate > 0 },
  { id: 'earn', name: '해외 실적 일정(Finnhub)', path: '/api/market-data?source=finnhub&type=earnings-calendar&symbols=AAPL', ok: (d) => Array.isArray(d.events) && !d.error },
  { id: 'trades', name: '매매 기록', path: '/api/auto-trade-status?action=log', ok: (d) => Array.isArray(d.log) },
  { id: 'calendar', name: '손익 캘린더', path: '/api/auto-trade-status?action=calendar', ok: (d) => !d.error },
  { id: 'scorecard', name: '채점표', path: '/api/auto-trade-status?action=scorecard', ok: (d) => Array.isArray(d.strategies) && d.strategies.length > 0, slowMs: 15000 },
  { id: 'lab', name: '시험 자료', path: '/api/backtest?mode=toss-status', ok: (d) => d.ok === true }
];
async function callOnce(base, p) {
  const t0 = Date.now();
  try {
    const r = await fetch(base + p.path, { signal: AbortSignal.timeout(22_000) });
    const t = await r.text();
    const good = r.ok && (p.text ? p.ok(t) : p.ok(JSON.parse(t), t));
    return { ms: Date.now() - t0, good, why: r.ok ? '값이 제대로 오지 않았어요' : `서버 오류(${r.status})` };
  } catch (e) {
    return { ms: Date.now() - t0, good: false, why: e.name === 'TimeoutError' ? '20초 넘게 답이 없어요' : '연결하지 못했어요' };
  }
}
export async function runProbes(base) {
  return Promise.all(PROBES.map(async (p) => {
    let r = await callOnce(base, p);
    if (!r.good && r.ms < 10_000) r = await callOnce(base, p); // 잠깐 끊긴 것일 수 있어서 한 번 더
    const sec = (r.ms / 1000).toFixed(1) + '초', slow = r.ms > (p.slowMs || 8000);
    return { id: p.id, group: '화면', name: p.name, status: !r.good ? 'bad' : slow ? 'warn' : 'ok', note: !r.good ? r.why : slow ? `느려요(${sec})` : sec, ms: r.ms, home: true };
  }));
}

/* ---------------- 3) 점검 한 바퀴 ---------------- */
// fetchIndex(from, to): 코스피200 일봉. 전략이 "그냥 시장에 넣어 둔 것"보다 나았는지 비교할 때 써요.
/* 매매 기록과 계좌 맞춰보기: 기록으로 센 주식 수와 실제로 들고 있는 수가 다르면 기록이 빠진 거예요(2026-12-14 매도 기록 1건이 빠졌던 문제).
   trades: 최근 매매(아무 순서), positions: { 전략: { 종목: 보유 } }, resets: 초기화 기록(그 전 매매는 세지 않아요), since: 세기 시작한 날.
   그전부터 들고 있던 종목은 산 기록이 범위 밖이라 빼요. */
export const RECORDS_SINCE = '2026-12-21';
export function recordGaps(trades, positions, resets, since) {
  const net = {}, names = {}, resetAt = {};
  (resets || []).forEach((c) => { if (/-reset-/.test(c.id || '')) resetAt[c.strategyId] = Math.max(resetAt[c.strategyId] || 0, c.ts || 0); });
  const fresh = (id, ts) => ts > Math.max(resetAt[id] || 0, resetAt.all || 0);
  trades.filter((e) => e.market === 'KR' && e.date >= since && positions[e.strategy] && fresh(e.strategy, e.ts)).forEach((e) => {
    const k = e.strategy + '|' + e.symbol;
    net[k] = (net[k] || 0) + (e.side === 'BUY' ? e.qty : -e.qty); names[k] = e.name || e.symbol;
  });
  Object.keys(positions).forEach((id) => Object.keys(positions[id]).forEach((sym) => { const k = id + '|' + sym; if (!(k in net)) { net[k] = 0; names[k] = positions[id][sym].name || sym; } }));
  return Object.keys(net).filter((k) => {
    const [id, sym] = k.split('|'), pos = positions[id][sym];
    if (pos ? pos.entryDate < since : net[k] <= 0) return false;
    return net[k] !== (pos ? pos.qty : 0);
  }).map((k) => ({ strategy: k.split('|')[0], name: names[k], net: net[k] }));
}
async function checkRecords(now) {
  const it = (status, note) => [{ id: 'records', group: '자동매매', name: '매매 기록 맞춰보기', status, note, home: true }], today = iso(now);
  if (today < RECORDS_SINCE) return it('idle', `${md(RECORDS_SINCE)}에 처음 시작해요`);
  const month = addDays(today, -30), since = month > RECORDS_SINCE ? month : RECORDS_SINCE, days = [];
  for (let d = since; d <= today; d = addDays(d, 1)) days.push(TRADES_KEY_PREFIX + d);
  const posKey = Object.fromEntries(STRATEGY_IDS.filter((id) => !RETIRED_IDS.includes(id)).map((id) => [id, keysFor(id, 'KR').positionsKey]));
  const cashKeys = STRATEGY_IDS.map((id) => keysFor(id, 'KR').cashKey);
  const got = await kvMGetJson(days.concat(Object.values(posKey), cashKeys, WALLET_KEY, 'autotrade:strategy-changes'));
  if (!got) return it('warn', '저장소를 읽지 못했어요');
  const gaps = recordGaps(days.flatMap((k) => got[k] || []), Object.fromEntries(Object.entries(posKey).map(([id, k]) => [id, got[k] || {}])), got['autotrade:strategy-changes'], since);
  const wallet = checkWallet(cashKeys.map((k) => got[k]), Object.values(posKey).map((k) => got[k] || {}), got[WALLET_KEY]);
  if (!gaps.length) return it('ok', '매매 기록과 들고 있는 주식 수가 같아요').concat(wallet);
  return it('bad', `기록이 빠진 종목 ${gaps.length}개: ${gaps.slice(0, 3).map((g) => `${g.name}(${STRATEGY_NAMES[g.strategy]})`).join(', ')}`).concat(wallet);
}
// 함께 쓰는 지갑: 산 주식이 1천만원(+번 돈)보다 많으면 같은 돈을 두 번 쓴 거예요.
export function checkWallet(cashes, positions, wallet) {
  const it = (status, note) => ({ id: 'wallet', group: '자동매매', name: '함께 쓰는 지갑', status, note, home: true });
  if (!wallet) return it('idle', '다음 장이 열리면 시작해요');
  const left = cashes.concat([WALLET_CASH + (wallet.extra || 0)]).reduce((s, c) => s + (typeof c === 'number' ? c - WALLET_CASH : 0), WALLET_CASH);
  const held = positions.reduce((s, p) => s + Object.values(p).reduce((t, x) => t + (x.costBasis || x.qty * x.avgPrice), 0), 0);
  if (left < -1) return it('bad', `가진 돈보다 ${Math.round(-left).toLocaleString('ko-KR')}원 더 샀어요`);
  return it('ok', `주식에 ${Math.round(held / (held + left || 1) * 100)}% 쓰는 중, 남은 돈 ${Math.round(left).toLocaleString('ko-KR')}원`);
}

// env: process.env를 통째로 받아요. 골라서 넘기면 새 환경변수가 빠져서 "키가 없어요"라는 틀린 경보가 떠요(2026-12-23에 있었던 일).
export async function runHealthCheck({ base, env, fetchIndex, now = Date.now() }) {
  const [got, aiUsage, saved, items2, records] = await Promise.all([kvMGetJson(STORED_KEYS), loadAiUsage(), kvMGetJson([HEALTH_KEY]), runProbes(base), checkRecords(now)]);
  if (!got || !saved) return { error: '저장소를 읽지 못했어요. 잠시 뒤 다시 해 주세요.' };
  const prev = saved[HEALTH_KEY] || {};
  const items = checkStored(got, aiUsage, env, now).concat(records, items2);
  let index = prev.index || null;
  try {
    const rows = await fetchIndex(addDays(LINEUP_DATE, -10).replace(/-/g, ''), iso(now).replace(/-/g, ''));
    const before = rows.filter((r) => r.date < LINEUP_DATE.replace(/-/g, '')).pop(), end = rows[rows.length - 1];
    if (before && end) index = { from: LINEUP_DATE, to: end.date, pct: (end.close / before.close - 1) * 100 };
  } catch (e) { /* 지수를 못 받으면 지난번 값을 그대로 보여줘요 */ }
  const date = iso(now), ids = (s) => items.filter((x) => x.status === s).map((x) => x.id);
  const log = [{ date, bad: ids('bad'), warn: ids('warn') }].concat((prev.log || []).filter((x) => x.date !== date)).slice(0, 60);
  const state = { at: now, date, items, log, index, reviewedAt: prev.reviewedAt || null };
  if (!(await kvSetJson(HEALTH_KEY, state))) return { error: '점검 결과를 저장하지 못했어요.' };
  return state;
}

/* ---------------- 4) 필요한 기능인지(월간) ---------------- */
// views: 이 화면을 연 날을 세요. ai: 이 AI 기능을 부른 횟수를 세요. rare: 가끔만 쓰는 게 정상인 기능("안 씀"으로 치지 않아요)
export const USE_LIST = [
  { id: 'analysis', name: '종목분석', views: ['analysis'], ai: ['explain', 'opinion', 'sentiment'] },
  { id: 'report', name: '보고서', views: ['report'], ai: ['day-report', 'week-report'] },
  { id: 'trades', name: '매매 기록', views: ['trades'] },
  { id: 'scorecard', name: '채점표', views: ['scorecard'] },
  { id: 'changes', name: '변경 이력', views: ['strategychanges'], rare: true },
  { id: 'calendar', name: '캘린더', views: ['calendar'] },
  { id: 'rankings', name: '랭킹', views: ['rankings'] },
  { id: 'issues', name: '이슈', views: ['issues'] },
  { id: 'portfolio', name: '포트폴리오', views: ['portfolio'] },
  { id: 'calc', name: '계산기', views: ['calc'] },
  { id: 'strategyinfo', name: '전략 정보', views: ['strategyinfo'] },
  { id: 'mix', name: '나눠 담기', views: ['mix'] },
  { id: 'chat', name: 'AI 상담', ai: ['chat'] },
  { id: 'deep-eval', name: '주간 AI 심층 평가서', ai: ['deep-eval'] }
];
export const USAGE_VIEWS = new Set(['dashboard', 'autotrade', 'settings'].concat(...USE_LIST.map((u) => u.views || [])));

// 화면을 연 날을 하루 한 번만 세요(브라우저가 하루에 한 번만 보내요).
export async function recordUsage(views, now = Date.now()) {
  const list = Array.from(new Set(Array.isArray(views) ? views : [])).filter((v) => USAGE_VIEWS.has(v));
  const key = USAGE_PREFIX + iso(now).slice(0, 7);
  await Promise.all(list.map((v) => kvCommand(['HINCRBY', key, v, '1'])));
  return list.length;
}
async function loadUsage(month) {
  const raw = await kvCommand(['HGETALL', USAGE_PREFIX + month]);
  const out = {};
  if (Array.isArray(raw)) for (let i = 0; i + 1 < raw.length; i += 2) out[raw[i]] = Number(raw[i + 1]) || 0;
  return out;
}
export function judgeUse(u, opened, aiCalls, tracked) {
  const count = (u.views || []).reduce((s, v) => s + (opened[v] || 0), 0);
  const calls = (u.ai || []).reduce((s, f) => s + (aiCalls[f] || 0), 0);
  const note = [(u.views ? `${count}일 열었어요` : ''), (u.ai ? `AI ${calls}번` : '')].filter(Boolean).join(' · ');
  let verdict = 'used';
  if (u.views ? !count : !calls) verdict = u.rare ? 'rare' : tracked < TRACK_DAYS ? 'counting' : 'unused';
  return { id: u.id, name: u.name, verdict, note };
}
// 켜진 전략이 확정한 손익(LINEUP_DATE부터). 아직 안 판 주식은 빠져요.
export function strategyResults(months, cfg, index) {
  const on = enabledMapOf(cfg), by = {};
  Object.values(months).forEach((m) => Object.keys(m || {}).forEach((d) => {
    if (d < LINEUP_DATE) return;
    Object.entries(m[d].byStrategy || {}).forEach(([id, r]) => {
      const x = by[id] = by[id] || { pnl: 0, sells: 0, wins: 0 };
      x.pnl += r.krPnl || 0; x.sells += r.sells || 0; x.wins += r.wins || 0;
    });
  }));
  return Object.keys(on).filter((id) => on[id] && !RETIRED_IDS.includes(id)).map((id) => {
    const x = by[id] || { pnl: 0, sells: 0, wins: 0 }, p = x.pnl / CASH * 100;
    const few = x.sells < 30;
    return {
      id, name: STRATEGY_NAMES[id] || id, sells: x.sells,
      verdict: few ? 'counting' : index && p < index.pct ? 'behind' : 'used',
      note: x.sells ? `${won(x.pnl)}(${pct(p)}) · ${x.sells}번 팔아 ${x.wins}번 이익` : '아직 판 적이 없어요'
    };
  });
}
export async function loadHealth(now = Date.now()) {
  const today = iso(now), thisM = today.slice(0, 7), prevM = addDays(thisM + '-01', -1).slice(0, 7);
  const months = monthsFrom(LINEUP_DATE > addDays(today, -365) ? LINEUP_DATE : addDays(today, -365), today).map((m) => DAILY_KEY_PREFIX + m);
  const [got, u1, u2, a1, a2] = await Promise.all([
    kvMGetJson([HEALTH_KEY, 'autotrade:config', SIGNAL_SCORE_KEY, USAGE_PREFIX + 'since'].concat(months)), loadUsage(thisM), loadUsage(prevM), loadAiUsage(thisM), loadAiUsage(prevM)
  ]);
  if (!got) return null;
  const h = got[HEALTH_KEY] || {};
  const since = got[USAGE_PREFIX + 'since'] || null;
  const tracked = since ? Math.max(1, Math.round((Date.parse(today) - Date.parse(since)) / 86400000) + 1) : 0;
  const opened = {}, aiCalls = {}, aiCost = {};
  USAGE_VIEWS.forEach((v) => { opened[v] = (u1[v] || 0) + (u2[v] || 0); });
  Object.keys(AI_FEATURES).forEach((f) => { aiCalls[f] = [a1, a2].reduce((s, a) => s + ((a.byFeature[f] || {}).calls || 0), 0); aiCost[f] = [a1, a2].reduce((s, a) => s + ((a.byFeature[f] || {}).usd || 0), 0); });
  const monthsDoc = {};
  months.forEach((k) => { monthsDoc[k] = got[k]; });
  const from = h.reviewedAt || FIRST_REVIEW_FROM;
  const sg = ((got[SIGNAL_SCORE_KEY] || {}).groups || {}).good, sgm = sg ? sg.by[1] : null;
  return {
    at: h.at || null, items: h.items || [], log: (h.log || []).slice(0, 30), index: h.index || null,
    review: {
      since, tracked, months: [prevM, thisM], reviewedAt: h.reviewedAt || null, nextAt: from + REVIEW_DAYS * 86400000, due: reviewDue(h, now),
      uses: USE_LIST.map((u) => judgeUse(u, opened, aiCalls, tracked)),
      strategies: strategyResults(monthsDoc, got['autotrade:config'], h.index),
      news: [
        { id: 'signals', name: '오늘 시그널(호재 판단)', verdict: !sg || sg.verdict === 'counting' ? 'counting' : sg.verdict === 'good' ? 'used' : 'behind', note: sgm && sgm.n ? `3일 뒤 ${sgm.n}번 중 ${sgm.hit}번 맞음 · $${aiCost['news-signal'].toFixed(2)}` : '아직 채점한 판단이 없어요' }
      ]
    }
  };
}
export function reviewDue(h, now = Date.now()) {
  return now - ((h && h.reviewedAt) || FIRST_REVIEW_FROM) >= REVIEW_DAYS * 86400000;
}
export async function markUsageSince(now = Date.now()) {
  return kvCommand(['SET', USAGE_PREFIX + 'since', JSON.stringify(iso(now)), 'NX']);
}
export async function markReviewed(now = Date.now()) {
  const got = await kvMGetJson([HEALTH_KEY]);
  if (!got) return false;
  return !!(await kvSetJson(HEALTH_KEY, Object.assign({}, got[HEALTH_KEY] || {}, { reviewedAt: now })));
}
// 홈 "지금 할 일"에 띄울 것. 고장(bad)은 하나씩, 확인 필요(warn)는 설정 화면에서만 보여줘요(홈이 복잡해지지 않게).
export function healthTodos(h, now = Date.now()) {
  const out = [];
  if (h && h.items) h.items.filter((x) => x.status === 'bad' && x.home).slice(0, 3).forEach((x) => out.push({ level: 'warn', icon: '🩺', title: x.name + ' 기능에 문제가 있어요', text: x.note + '.', key: 'health:' + x.id, sig: x.note }));
  if (h && h.at && now - h.at > 6 * 86400000) out.push({ level: 'info', icon: '🩺', title: '기능 점검이 멈춰 있어요', text: '마지막 점검이 ' + Math.floor((now - h.at) / 86400000) + '일 전이에요.', key: 'health-stale', sig: String(h.at) });
  if (reviewDue(h, now)) out.push({ level: 'suggest', icon: '🩺', title: '기능을 돌아볼 때예요', text: '한 달 동안 안 쓴 기능과 도움이 안 된 기능이 있는지 보고, 뺄지 정해 주세요. 클로드에게 "월간 점검해줘"라고 하면 같이 봐요.', key: 'health-review', sig: String((h && h.reviewedAt) || 0) });
  return out;
}
