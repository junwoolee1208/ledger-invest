// /api/_nightplan.js
// 밤에 "다음 거래일에 살 종목 목록"을 놓치지 않게 하는 공용 코드예요. _로 시작해서 Vercel 함수 개수에 안 잡혀요.
//
// 왜 필요한가: 2026-12-29 밤에 진화형 목록이 안 만들어졌어요. 과거 가격을 다 받는 데 38초쯤 걸리는데 밤 작업은 30초까지만 기다렸고,
// 못 받으면 목록을 안 만들고 조용히 끝났어요. 점검표는 그 전에 돌아서 알리지도 못했어요.
// 지금은 목록 만들기를 저녁에 따로 돌리고(vercel.json 19시대), 밤(gate-run·match-run)과 다음 날 아침 7시대에 다시 해 봐요. 정한 날은 다시 계산하지 않아요.

export const EVOLVE_KEY = 'backtest:evolution:v2'; // 진화형(_cycle.js)이 다음 거래일에 살 종목 { date: 이 목록을 쓸 거래일, asOf, state, picks }

// 과거 가격을 묶음마다 받아요. 이미 받은 묶음은 금방 끝나서, 시간이 모자라 멈춰도 다음 실행이 이어서 해요.
// runBatch(번호) → { batches, failed: [종목] }. 못 받은 종목이 있는 묶음은 한 번 더 해요.
// 시간이 모자라면 거짓. 두 번 해도 못 받은 종목은 부르는 쪽에서 빼고 정해요(한 종목 때문에 목록 전체를 놓치지 않게).
export async function prepAll(runBatch, budgetMs, now = Date.now) {
  const t0 = now(), again = [];
  for (let b = 0, n = 1; b < n; b++) {
    if (now() - t0 >= budgetMs) return false;
    const r = await runBatch(b);
    n = r.batches;
    if (r.failed.length) again.push(b);
  }
  for (const b of again) {
    if (now() - t0 >= budgetMs) return false;
    await runBatch(b);
  }
  return true;
}

// 오늘 쓸 목록이 없는 전략. on: 켜진 전략, plans: { 전략: 저장된 목록 }
export const PLAN_IDS = ['evolved', 'new-high'];
export const missedPlans = (on, plans, today) => PLAN_IDS.filter((id) => on[id] && !(plans[id] && plans[id].date === today));
