// 시험대: 전략 숫자·조건을 바꿔 가며 백테스트하고, 매번 손으로 하던 확인(시작 날짜 밀기·옆 숫자·해마다·앞뒤 기간·무작위 비교)을
// 한 번에 해서 표 하나와 판정으로 보여줘요. 이 컴퓨터에서만 돌아요(사이트 함수가 아니에요).
//
// 쓰는 법:
//   node tools/lab.mjs evolved risk.takeProfitPct=8,10,12 risk.stopLossPct=12,200
//   node tools/lab.mjs dip-avg mod:_bear.AVG_REST.hotVsMaPct=15
//   node tools/lab.mjs momentum --universe yearly        (그해 실제 큰 회사로도 시험)
//   node tools/lab.mjs 파일.json                         ({ strategy, vary:{…}, universe, random, … })
// 바꿀 이름: risk.손절·익절·비중(stopLossPct·takeProfitPct·positionPct…), rules.(_entryrules.js의 그 전략 규칙),
//           method.sell.type 등(_methods.js), opts.(dipAvgDays·trendRest 같은 설정), mod:파일.이름.칸(_bear.js 등의 숫자)
// 숫자를 하나만 적으면 옆 숫자 두 개(±15%)를 자동으로 같이 돌려 "한 칸만 튀는지" 봐요(--no-neighbors로 끔).
// 선택: --universe yearly · --random N(무작위 비교 횟수, 기본 200, 0이면 안 함) · --workers N · --final(손대지 않는 기간 보기)
//       --api 폴더(규칙을 고친 사본으로 시험) · --no-old · --no-recent · --quick(시작 날짜 밀기·무작위 줄임) · --offline
//
// 손대지 않는 기간: 최근 분봉의 마지막 40거래일은 평소엔 계산하지 않아요. 숫자를 고를 때 그 기간을 보면, 그 기간에만 맞는 숫자를
// 고르게 되니까요. 다 고른 뒤 --final로 한 번만 보는 게 원칙이고, 몇 번 봤는지 기록해서 알려줘요.
import fs from 'node:fs';
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { combos, neighborsOf, gridNeighbors, verdict, skillLabel } from './lab/checks.mjs';
import { loadRecent, loadDailyBars, LAB_DIR } from './lab/data.mjs';
import { STRATEGY_RULES } from '../api/_entryrules.js';

// ---- 입력 읽기 ----
const argv = process.argv.slice(2);
if (!argv.length || argv[0] === '--help') { console.log(fs.readFileSync(new URL(import.meta.url)).toString().split('\n').slice(0, 18).join('\n')); process.exit(0); }
let spec = { vary: {} };
const flags = {};
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a.startsWith('--')) {
    const k = a.slice(2), next = argv[i + 1];
    if (['universe', 'random', 'workers', 'api'].includes(k)) { flags[k] = next; i++; } else flags[k] = true;
  } else if (a.endsWith('.json')) spec = Object.assign(spec, JSON.parse(fs.readFileSync(a, 'utf8')));
  else if (a.includes('=')) { const [k, v] = [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)]; spec.vary[k] = splitVals(v).map(parseVal); }
  else spec.strategy = a;
}
function splitVals(v) { return v.startsWith('{') || v.startsWith('[') ? [v] : v.split(','); }
function parseVal(v) { if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v); if (v === 'true' || v === 'false') return v === 'true'; if (v === 'null') return null; if (/^[{[]/.test(v)) return JSON.parse(v); return v; }
const id = spec.strategy;
if (!id) { console.error('전략 이름을 적어 주세요(예: evolved).'); process.exit(1); }
if (!STRATEGY_RULES[id] && id !== 'evolved') console.warn(`주의: _entryrules.js에 ${id} 규칙이 없어요. 이름을 확인하세요.`);

// 숫자를 하나만 적었으면 옆 숫자를 더해요
const grid = {};
for (const [k, vals] of Object.entries(spec.vary)) {
  grid[k] = vals.length === 1 && !flags['no-neighbors'] && typeof vals[0] === 'number' ? [...new Set([neighborsOf(vals[0])[0], vals[0], neighborsOf(vals[0])[1]].filter((x) => x !== undefined))].sort((a, b) => a - b) : vals;
}
const list = [{}].concat(Object.keys(grid).length ? combos(grid) : []);

const quick = !!flags.quick;
const run = {
  strategy: id, api: flags.api || spec.api || null,
  universe: flags.universe || spec.universe || 'fixed',
  random: flags.random !== undefined ? Number(flags.random) : spec.random ?? (quick ? 60 : 200),
  shifts: quick ? 2 : 5, warm: 16, holdout: 40,
  final: !!flags.final, noOld: !!flags['no-old'], noRecent: !!flags['no-recent'],
  // 옛날 기록: 해마다 따로(최근 분봉 기간과 안 겹치게 2025년은 8월까지)
  years: [['20190101', '20191231'], ['20200101', '20201231'], ['20210101', '20211231'], ['20220101', '20221231'], ['20230101', '20231231'], ['20240101', '20241231'], ['20250101', '20250831']]
};

// ---- 기록(같은 시험을 또 하지 않게, 손대지 않는 기간을 몇 번 봤는지) ----
const LOG = new URL('log.jsonl', LAB_DIR);
const past = fs.existsSync(LOG) ? fs.readFileSync(LOG, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean) : [];
const sameBefore = past.filter((p) => p.strategy === id && JSON.stringify(p.vary) === JSON.stringify(grid) && p.universe === run.universe);
if (sameBefore.length) console.log(`같은 시험을 ${sameBefore.length}번 한 적 있어요(마지막 ${sameBefore[sameBefore.length - 1].at}). 코드가 바뀌었으면 결과가 다를 수 있어요.`);
const tried = past.filter((p) => p.strategy === id).reduce((s, p) => s + (p.count || 0), 0);
const finals = past.filter((p) => p.strategy === id && p.final).length;
if (run.final && finals) console.log(`⚠ 이 전략의 "손대지 않는 기간"을 이미 ${finals}번 봤어요. 여러 번 보면 그 기간에 맞춰 고르게 돼서 의미가 줄어요.`);

// ---- 데이터를 먼저 받아 두고(일꾼은 받아 둔 것만 읽어요) ----
const t0 = Date.now();
if (!run.noRecent) await loadRecent({ offline: !!flags.offline });
if (!run.noOld) await loadDailyBars({ wide: run.universe === 'yearly', offline: !!flags.offline });

// ---- 동시에 계산 ----
const nWorkers = Math.max(1, Math.min(list.length, Number(flags.workers) || Math.min(4, os.cpus().length - 2)));
console.log(`${id}: ${list.length}가지 조합을 일꾼 ${nWorkers}명이 계산해요…`);
const results = new Array(list.length);
await new Promise((resolve, reject) => {
  let next = 0, done = 0;
  const workers = [];
  for (let w = 0; w < nWorkers; w++) {
    const wk = new Worker(new URL('./lab/worker.mjs', import.meta.url), { workerData: { spec: run }, env: Object.assign({}, process.env, { LAB_QUIET: '1' }) });
    workers.push(wk);
    const give = () => { if (next < list.length) { wk.postMessage({ i: next, combo: list[next] }); next++; } };
    wk.on('message', (m) => {
      if (m.ready) return give();
      if (m.error) { workers.forEach((x) => x.terminate()); reject(new Error(m.error)); return; }
      results[m.i] = m.res; done++;
      process.stdout.write(`\r  ${done}/${list.length} 끝`);
      if (done === list.length) { workers.forEach((x) => x.terminate()); console.log(''); resolve(); } else give();
    });
    wk.on('error', reject);
  }
});

// ---- 판정 ----
const keyOf = (r) => ({
  recent: r.recent ? r.recent.shiftMean : 0,
  years: r.years || {},
  yearSum: r.years ? Object.values(r.years).reduce((a, b) => a + b, 0) : 0
});
const scores = results.map(keyOf);
const base = scores[0];
results.forEach((r, i) => {
  const nb = i === 0 ? [] : gridNeighbors(list.slice(1), list[i], grid).map((c) => scores[list.indexOf(c)]);
  const same = i > 0 && JSON.stringify(scores[i]) === JSON.stringify(base) && JSON.stringify(r.recent && r.recent.full) === JSON.stringify(results[0].recent && results[0].recent.full);
  r.verdict = same ? '지금 설정과 같아요' : verdict(scores[i], i === 0 ? null : base, nb);
  r.yearSum = Math.round(scores[i].yearSum * 10) / 10;
});

// ---- 보여주기 ----
const label = (c) => Object.keys(c).length ? Object.entries(c).map(([k, v]) => `${k.split('.').pop()}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' ') : '지금 설정(기준)';
const f = (x) => (x === undefined || x === null ? '-' : (x > 0 ? '+' : '') + x);
const lines = [];
const p = (s) => { lines.push(s); console.log(s); };
p(`\n## ${id} 시험 결과 (${new Date().toLocaleString('ko-KR')})`);
p(`최근 = 5분봉 ${run.noRecent ? '안 봄' : '(시작 날짜 ' + run.shifts + '번 민 평균 · 마지막 40거래일은 손대지 않는 기간이라 뺌)'} · 옛날 = 일봉 해마다(나쁜 쪽 계산) · 이 전략으로 지금까지 시험한 조합 ${tried + list.length}가지\n`);
const yrs = run.noOld ? [] : run.years.map((y) => y[0].slice(0, 4));
const yc = yrs.map((y) => (y === '2025' ? '25.1~8' : y.slice(2))).concat(yrs.length ? ['옛날 합'] : []);
p('| 조합 | 최근 | 최저 | 앞/뒤 | 낙폭 | ' + yc.concat(['판정']).join(' | ') + ' |');
p('|---|---|---|---|---|' + yc.concat(['판정']).map(() => '---').join('|') + '|');
results.forEach((r, i) => {
  const rc = r.recent;
  p(`| ${label(list[i])} | ${rc ? f(rc.shiftMean) + '%' : '-'} | ${rc ? f(rc.shiftMin) : '-'} | ${rc ? f(rc.front) + ' / ' + f(rc.back) : '-'} | ${rc ? rc.full.dd : '-'} | ` +
    yrs.map((y) => (r.yearsN && !r.yearsN[y] ? '매매 없음' : f(r.years && r.years[y]))).concat(yrs.length ? [f(r.yearSum)] : []).concat([r.verdict]).join(' | ') + ' |');
});
// 무작위 비교·그해 종목·손대지 않는 기간은 기준과 가장 좋은 조합만 자세히
const best = results.map((r, i) => [r, i]).filter(([r]) => r.verdict === '고르게 좋아요' || r.verdict.startsWith('합계는 좋지만') || r.verdict.startsWith('최근엔 좋아요')).sort((a, b) => scores[b[1]].yearSum + scores[b[1]].recent - scores[a[1]].yearSum - scores[a[1]].recent)[0];
const show = [[results[0], 0]].concat(best ? [best] : []);
for (const [r, i] of show) {
  p(`\n### ${label(list[i])}`);
  if (r.recent) p(`- 최근 한 번에 계산: ${f(r.recent.full.pct)}%(좋은 쪽으로 계산하면 ${f(r.recent.high)}%) · 판 횟수 ${r.recent.full.sells} · 이긴 비율 ${r.recent.full.win}% · 판 이유 ${JSON.stringify(Object.fromEntries(Object.entries(r.recent.bySide || {}).map(([k, v]) => [k, v.n ?? v.count ?? v])))}`);
  if (r.recent && r.recent.random) p(`- 최근 무작위 비교: 이 전략 매매 평균 ${f(r.recent.random.own)}% vs 같은 시각 아무 종목 ${f(r.recent.random.random)}% → ${skillLabel(r.recent.random)}`);
  if (r.old && r.old.random) p(`- 옛날 무작위 비교: ${f(r.old.random.own)}% vs ${f(r.old.random.random)}% → ${skillLabel(r.old.random)}`);
  if (r.yearsHigh) p(`- 옛날 해마다 좋은 쪽 계산: ${yrs.filter((y) => !r.yearsN || r.yearsN[y]).map((y) => y.slice(2) + ' ' + f(r.yearsHigh[y])).join(' · ')} (하루 안 순서를 몰라서 실제는 나쁜 쪽~좋은 쪽 사이)`);
  if (r.yearly) {
    if (r.yearly.unsupported) p(`- 그해 실제 큰 회사로: ${r.yearly.unsupported}`);
    else {
      const s = Object.values(r.yearly.years).reduce((a, b) => a + b, 0);
      p(`- 그해 실제 큰 회사로: ${yrs.map((y) => y.slice(2) + ' ' + f(r.yearly.years[y])).join(' · ')} → 합 ${f(Math.round(s * 10) / 10)} (고정 50종목 ${f(r.yearSum)}, 차이만큼이 "지금 큰 회사만 고른" 덕)`);
      if (r.yearly.random) p(`  · 무작위 비교: ${skillLabel(r.yearly.random)}`);
    }
  }
  if (r.hold) p(`- 손대지 않는 기간(마지막 40거래일): ${f(r.hold.pct)}% · 낙폭 ${r.hold.dd}% · 판 횟수 ${r.hold.sells}`);
}
p(`\n걸린 시간 ${Math.round((Date.now() - t0) / 1000)}초`);

// ---- 저장 ----
fs.mkdirSync(new URL('reports/', LAB_DIR), { recursive: true });
const stamp = new Date(Date.now() + 9 * 3600e3).toISOString().slice(0, 16).replace(/[-:T]/g, '');
const rep = new URL(`reports/${stamp}-${id}.md`, LAB_DIR);
fs.writeFileSync(rep, lines.join('\n') + '\n');
fs.appendFileSync(LOG, JSON.stringify({ at: new Date().toISOString(), strategy: id, vary: grid, universe: run.universe, final: run.final, count: list.length,
  summary: results.map((r, i) => ({ combo: list[i], recent: scores[i].recent, yearSum: r.yearSum, verdict: r.verdict })) }) + '\n');
console.log('표 저장: ' + rep.pathname.replace(/^\/(\w:)/, '$1'));
