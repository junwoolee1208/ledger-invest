// /api/_jobs.js
// 예약 작업(vercel.json 크론)이 끝까지 돌았는지, 얼마나 걸렸는지 기록하고, 끊긴 작업은 다시 돌려요.
//
// 왜 필요한가: 예약 작업은 하루 한 번뿐이라 시간초과로 끊기면 다음 날까지 아무도 몰랐어요(2026-12-29 진화형 목록).
//   1) 시작할 때 "시작했음"을 먼저 저장 → 시간초과로 끊기면 "끝남"이 없으니 알 수 있어요.
//   2) 하루 세 번(jobs-retry 크론) 실패하거나 끊긴 작업을 찾아 다시 돌려요.
//   3) 제한 시간의 절반을 넘기 시작하면 끊기기 전에 점검표가 미리 알려요.
import { kvMGetJson, kvSetJson } from './_kv.js';
import { fetchT } from './_time.js';

export const JOB_LIMIT_MS = 300_000; // 예약 작업이 있는 두 파일의 maxDuration과 같아야 해요
export const ENGINE_LIMIT_MS = 60_000; // auto-trade-check.js의 maxDuration
const CUT_MS = JOB_LIMIT_MS + 30_000; // 이만큼 지나도 "끝남"이 없으면 끊긴 거예요
const RETRY_WITHIN_MS = 12 * 3600 * 1000; // 이보다 오래된 실패는 다음 예약에 맡겨요

// 새 크론을 만들면 여기에도 한 줄 적어요(시험이 확인해요).
export const JOBS = [
  { id: 'evolve', name: '진화형 종목 정하기', path: '/api/backtest?mode=evolve&prep=1' },
  { id: 'newhigh', name: '52주 신고가 종목 정하기', path: '/api/backtest?mode=newhigh' },
  { id: 'daily-close', name: '하루 요약·시그널 채점', path: '/api/auto-trade-status?action=daily-close' },
  { id: 'gate-run', name: '전략 합격 기준표', path: '/api/auto-trade-status?action=gate-run' },
  { id: 'match-run', name: '실제와 백테스트 비교', path: '/api/auto-trade-status?action=match-run' },
  { id: 'minute-fill', name: '분봉 백업', path: '/api/backtest?mode=minute-fill' },
  { id: 'mix-run', name: '나눠 담기', path: '/api/auto-trade-status?action=mix-run' },
  { id: 'flow-run', name: '외국인·기관 장중 기록', path: '/api/backtest?mode=flow-run' },
  { id: 'evening-run', name: '저녁 가격 기록', path: '/api/auto-trade-status?action=evening-run' },
  { id: 'us-run', name: '미국 전략 예비 실행', path: '/api/auto-trade-status?action=us-run' },
  { id: 'watch-run', name: '아침 뉴스 요약', path: '/api/auto-trade-status?action=watch-run' },
  { id: 'health-run', name: '기능 점검', path: '/api/auto-trade-status?action=health-run' },
  { id: 'report-day', name: '평일 보고서', path: '/api/auto-trade-status?action=report-run&kind=day' },
  { id: 'report-week', name: '주간 보고서', path: '/api/auto-trade-status?action=report-run&kind=week' }
];
export const jobKey = (id) => 'job:' + id;
export const JOB_KEYS = JOBS.map((j) => jobKey(j.id));
const RETRY_HEADER = 'x-ledger-retry';
const fromSchedule = (req) => { const h = req.headers || {}; return /vercel-cron/.test(h['user-agent'] || '') || !!h[RETRY_HEADER]; };

// 답을 바로 보내지 않고 받아 둬요. 답을 보낸 뒤에는 서버가 멈출 수 있어서, 기록·잠금 풀기를 먼저 끝내고 보내려고요.
export async function capture(run) {
  const out = { code: 200, body: {}, headers: [] };
  const res = { status(c) { out.code = c; return res; }, json(o) { out.body = o; return res; }, setHeader(k, v) { out.headers.push([k, v]); return res; } };
  await run(res);
  return out;
}
export function reply(res, out) { out.headers.forEach(([k, v]) => res.setHeader(k, v)); res.status(out.code).json(out.body); }

// 예약으로 불렸을 때만 기록해요(화면 버튼으로 부른 건 저장소 명령을 아끼려고 그냥 돌려요).
export async function runJob(id, handler, req, res) {
  if (!fromSchedule(req)) return handler(req, res);
  const start = Date.now();
  await kvSetJson(jobKey(id), { start });
  let out;
  try { out = await capture((r) => handler(req, r)); } catch (e) { console.error('job ' + id + ' error:', e); out = { code: 500, body: { error: '서버 오류가 발생했습니다.' }, headers: [] }; }
  // partial: 일부만 끝난 경우(예: 과거 가격을 다 못 받아 백테스트 비교가 빠짐). 다시 돌려야 해서 실패로 적어요.
  await kvSetJson(jobKey(id), { start, end: Date.now(), ok: out.code < 400 && !out.body.partial, ...(out.body.error ? { error: String(out.body.error).slice(0, 80) } : {}) });
  reply(res, out);
}

// 'none' 기록 없음 / 'running' 도는 중 / 'cut' 시간초과로 끊김 / 'failed' 실패 / 'slow' 끝났지만 제한의 절반을 넘음 / 'ok'
export function jobState(rec, now) {
  if (!rec || !rec.start) return 'none';
  if (!rec.end) return now - rec.start > CUT_MS ? 'cut' : 'running';
  if (!rec.ok) return 'failed';
  return rec.end - rec.start > JOB_LIMIT_MS / 2 ? 'slow' : 'ok';
}

// 끊기거나 실패한 작업을 하나씩 다시 돌려요. 작업마다 따로 부르니 저마다 300초를 다 쓸 수 있어요.
export async function retryJobs(base, budgetMs = JOB_LIMIT_MS - 20_000, now = Date.now) {
  const t0 = now(), got = await kvMGetJson(JOB_KEYS);
  if (!got) return { error: '저장소를 읽지 못했어요.' };
  const todo = JOBS.filter((j) => { const r = got[jobKey(j.id)]; return ['cut', 'failed'].includes(jobState(r, t0)) && t0 - r.start < RETRY_WITHIN_MS; });
  const retried = [], failed = [];
  for (const j of todo) {
    const left = budgetMs - (now() - t0);
    if (left < 10_000) break; // 남은 건 다음 재시도에서
    retried.push(j.id);
    try { if (!(await fetchT(base + j.path, { headers: { [RETRY_HEADER]: '1' } }, left)).ok) failed.push(j.id); } catch (e) { failed.push(j.id); }
  }
  return { ok: true, retried, failed };
}
