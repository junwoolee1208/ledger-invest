// /api/_wallet.js
// 전략들이 함께 쓰는 지갑(2026-12-20 사용자 요청): 전략마다 1천만원이 아니라, 1천만원 하나를 켜진 전략들이 같이 써요.
// _로 시작해서 Vercel 함수 개수에 안 잡혀요. 자동매매와 백테스트가 같은 계산을 써요.
//
// 돈을 따로 저장하지 않아요. 전략마다 "장부"(1천만원 + 그 전략이 번 돈 − 지금 들고 있는 주식 값)가 원래 있어서,
// 지갑에 남은 돈 = 1천만원 + (장부마다 1천만원에서 늘거나 준 만큼)을 모두 더한 값이에요.
// 숫자를 한 곳에만 적으니 지갑과 전략 기록이 서로 어긋날 수 없어요.
import { STARTING_CASH_KR, STRATEGY_IDS, US_ONLY_IDS, keysFor } from './_strategies.js';

export const WALLET_CASH = STARTING_CASH_KR;
export const WALLET_KEY = 'autotrade:wallet'; // { startedAt, date, before } — 함께 쓰기 시작한 때와 그 전 계좌 요약

export function walletFree(cashes, start = WALLET_CASH) {
  return Math.max(0, cashes.reduce((sum, c) => sum + ((typeof c === 'number' ? c : start) - start), start));
}

// 돈이 모자랄 때 먼저 사는 순서(자동매매·백테스트 공용). 조립한 전략은 그 뒤, 진화형은 맨 뒤예요.
// 순서를 바꿔 시험해도 결과가 비슷해서(최근 15개월 +113~117%, 낙폭 모두 -12%) 원래 실행 순서를 그대로 써요.
export const WALLET_ORDER = STRATEGY_IDS.filter((id) => id !== 'evolved');
export function walletOrder(ids) {
  const rank = (id) => (id === 'evolved' ? 999 : WALLET_ORDER.includes(id) ? WALLET_ORDER.indexOf(id) : 500);
  return ids.slice().sort((a, b) => rank(a) - rank(b));
}

// 지갑 요약(화면용). accounts: { 전략: { kr: { cash, positions } } }, extra: 지운 전략이 남긴 손익
export function walletSummary(accounts, wallet) {
  const extra = (wallet && wallet.extra) || 0;
  let stocks = 0, cost = 0;
  const cashes = [WALLET_CASH + extra];
  Object.values(accounts).forEach((a) => {
    cashes.push(a.kr.cash);
    Object.values(a.kr.positions || {}).forEach((p) => {
      const basis = p.costBasis || p.qty * p.avgPrice;
      cost += basis;
      stocks += typeof p.netEvalAmount === 'number' ? p.netEvalAmount : basis;
    });
  });
  const free = walletFree(cashes), value = free + stocks;
  return {
    start: WALLET_CASH, value: Math.round(value), free: Math.round(free), stocks: Math.round(stocks),
    pnl: Math.round(value - WALLET_CASH), pct: Math.round((value / WALLET_CASH - 1) * 10000) / 100,
    usedPct: value > 0 ? Math.round(stocks / value * 1000) / 10 : 0, since: (wallet && wallet.date) || null
  };
}

// 미국 지갑 요약(화면용, 달러). 미국 전략들의 달러 계좌를 더한 값이에요. 전략끼리 돈을 나눠 쓰지는 않고, 국내 지갑과도 섞지 않아요.
export function usWalletSummary(accounts) {
  const r2 = (v) => Math.round(v * 100) / 100;
  let start = 0, free = 0, stocks = 0;
  US_ONLY_IDS.filter((id) => accounts[id]).forEach((id) => {
    const a = accounts[id].us;
    start += a.startingCash; free += a.cash;
    Object.values(a.positions || {}).forEach((p) => { stocks += typeof p.netEvalAmount === 'number' ? p.netEvalAmount : p.costBasis || p.qty * p.avgPrice; });
  });
  const value = free + stocks;
  return { start, value: r2(value), free: r2(free), stocks: r2(stocks), pnl: r2(value - start), pct: start ? r2((value / start - 1) * 100) : 0, usedPct: value > 0 ? Math.round(stocks / value * 1000) / 10 : 0 };
}

// 전략마다 1천만원이던 계좌를 지갑 하나로 바꾸는 준비(딱 한 번). 저장할 값 묶음을 만들어요(저장은 부르는 쪽이 명령 1번으로).
// 그때 들고 있던 주식은 모두 합쳐 1,240만원어치라 1천만원 지갑에 들어갈 수 없어서, 옛 계좌는 따로 보관하고 새로 시작해요.
// got: 아래 walletSetupKeys로 읽은 값. 매매 기록·설정·실험은 건드리지 않아요.
export const WALLET_BEFORE_KEY = 'autotrade:wallet:before'; // 옛 계좌 보관
const CHANGES_KEY = 'autotrade:strategy-changes', RESET_INFO_KEY = 'autotrade:reset-info';
export function walletSetupKeys(ids) {
  return [WALLET_KEY, CHANGES_KEY, RESET_INFO_KEY].concat(ids.flatMap((id) => { const k = keysFor(id, 'KR'); return [k.positionsKey, k.cashKey]; }));
}
export function walletSetupWrites(got, ids, today, now) {
  if (got[WALLET_KEY]) return null; // 이미 바꿨어요
  const before = {}, writes = {};
  let held = 0, names = 0;
  ids.forEach((id) => {
    const k = keysFor(id, 'KR'), pos = got[k.positionsKey] || {};
    before[k.positionsKey] = pos; before[k.cashKey] = typeof got[k.cashKey] === 'number' ? got[k.cashKey] : k.startingCash;
    Object.values(pos).forEach((p) => { held += p.costBasis || p.qty * p.avgPrice; names++; });
    writes[k.positionsKey] = {}; writes[k.cashKey] = WALLET_CASH;
  });
  const changes = Array.isArray(got[CHANGES_KEY]) ? got[CHANGES_KEY] : [];
  writes[WALLET_BEFORE_KEY] = { at: now, date: today, accounts: before };
  writes[WALLET_KEY] = { startedAt: now, date: today, extra: 0 };
  writes[RESET_INFO_KEY] = Object.assign({}, got[RESET_INFO_KEY] || {}, { scoreSince: now }); // 채점표는 새 지갑 뒤의 거래로만
  writes[CHANGES_KEY] = [{
    id: now + '-reset-all', ts: now, date: today, strategyId: 'all', strategyName: '모든 전략', source: 'manual',
    diagnosis: '전략마다 1천만원씩 갖던 가짜 계좌를 1천만원 지갑 하나로 합쳤어요. 이제 켜진 전략들이 이 돈을 함께 써요.',
    statsAtChange: null, beforeDescription: `전략마다 1,000만원 · 들고 있던 주식 ${names}종목(${Math.round(held).toLocaleString('ko-KR')}원어치, 따로 보관)`,
    afterDescription: '모든 전략이 함께 1,000만원 · 보유종목 없음'
  }].concat(changes).slice(0, 200);
  return writes;
}

// 모의투자와 같은 출발선에 서려고 국내 지갑을 주식 없는 1천만원으로 다시 시작해요(2026-12-23 사용자 요청).
// 지우지 않고 보관해요: 옛 계좌는 beforeKey에, 옛 지갑 정보는 wallet.prev에 두어서 그날 밤의 "실제 매매와 비교"가 옛 계좌로 계산돼요.
// 매매 기록·캘린더·전략 설정·미국 계좌는 건드리지 않아요. startDate: 새 지갑으로 처음 매매할 수 있는 날
export function walletRestartWrites(got, ids, today, now, startDate) {
  const prev = got[WALLET_KEY], beforeKey = WALLET_BEFORE_KEY + ':' + now;
  const writes = walletSetupWrites(Object.assign({}, got, { [WALLET_KEY]: null }), ids, today, now);
  writes[beforeKey] = writes[WALLET_BEFORE_KEY];
  delete writes[WALLET_BEFORE_KEY]; // 처음 합칠 때 보관한 계좌를 덮어쓰지 않아요
  writes[WALLET_KEY] = { startedAt: now, date: startDate, extra: 0, beforeKey, prev: prev ? { startedAt: prev.startedAt, date: prev.date, extra: prev.extra || 0 } : null };
  const c = writes[CHANGES_KEY][0];
  c.diagnosis = '모의투자와 똑같이 시작하려고 국내 가상계좌를 주식 없는 1,000만원으로 되돌렸어요. 전략 규칙과 지난 매매 기록은 그대로예요.';
  c.beforeDescription = c.beforeDescription.replace('전략마다 1,000만원 · ', '');
  c.afterDescription = '국내 지갑 1,000만원 · 보유종목 없음 · 모의투자와 같이 시작';
  return writes;
}
