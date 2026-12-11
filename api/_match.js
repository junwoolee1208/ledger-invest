// /api/_match.js
// 실제 매매와 백테스트가 같은 종목을 사는지 매일 밤 비교해요(auto-trade-status.js action=match-run, 크론). _로 시작해서 Vercel 함수 개수에 안 잡혀요.
// 왜: 백테스트가 실제와 다른 종목을 사고 있었는데 총 손익만 비슷해서 오래 몰랐어요(2026-12-11). 다시 어긋나면 저절로 알려주려고요.
// AI를 쓰지 않고, 매매에도 영향을 주지 않아요. 비교가 나쁘다고 전략을 끄지도 않아요.

import { isSellSide } from './_ledger.js';
import { gateSince } from './_gate.js';
import { enabledMapOf } from './_strategies.js';

export const MATCH_KEY = 'match:v1'; // { at, days:[{ date, rows:[{id,name,a,s,both}] }], note }
// 이날부터의 비교만 판단에 써요. 백테스트 계산을 고쳤으면 고친 다음 거래일로 올려요(고치기 전 기록 때문에 계속 울리지 않게).
export const MATCH_SINCE = '2026-12-14';
export const MATCH_RULE = {
  days: 5, // 최근 며칠을 합쳐 볼지
  toleranceMin: 15, // 같은 종목이라도 산 시각이 이보다 다르면 다른 것으로 봐요(시장 필터가 20분 늦던 문제를 잡으려고)
  minAll: 8, warnAll: 0.6, // 전체: 8번 넘게 샀는데 60% 미만
  minOne: 6, warnOne: 0.5, // 전략 하나: 6번 넘게 샀는데 50% 미만(한 전략만 조건이 바뀐 경우)
  minDay: 4 // 하루에 이만큼 샀는데 하나도 안 같으면 바로 알려요
};
// 진화형은 실제 매매가 그날 아침 값까지 섞어 점수를 매기고 백테스트는 어제까지만 봐서 늘 조금 달라요. 그래서 판단에선 빼요.
export const MATCH_SKIP_IDS = ['evolved'];

const toMin = (hm) => { const m = /^(\d{1,2}):(\d{2})$/.exec(hm || ''); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };

// 맞춰보기(backtest.js mode=reconcile) 결과의 한 전략 → { id, name, a:실제, s:백테스트, both:같은 매수 }
export function compareRow(row, tolerance = MATCH_RULE.toleranceMin) {
  const left = row.sim.buys.slice();
  let both = 0;
  row.actual.buys.forEach((b) => {
    const i = left.findIndex((x) => {
      if (x.symbol !== b.symbol) return false;
      const p = toMin(b.time), q = toMin(x.time);
      return p === null || q === null || Math.abs(p - q) <= tolerance;
    });
    if (i >= 0) { both++; left.splice(i, 1); }
  });
  return { id: row.id, name: row.name, a: row.actual.buys.length, s: row.sim.buys.length, both };
}

// 그날 하루 종일 같은 설정으로 돈 전략만 비교해요. 백테스트는 "지금 설정"으로 하루를 통째로 돌리기 때문에,
// 그날 켜거나 끄거나 숫자를 바꾼 전략, 꺼져서 정리만 한 전략은 멀쩡해도 어긋나 보여요.
export function comparableRows(rows, date, cfg, changes, customs) {
  const on = enabledMapOf(cfg || {}), mine = new Set((customs || []).filter((c) => c.enabled !== false).map((c) => c.id));
  return rows.filter((r) => (on[r.id] || mine.has(r.id)) && gateSince(r.id, changes).since <= date);
}

const rateOf = (t) => (t.a + t.s ? (2 * t.both) / (t.a + t.s) : null); // 한쪽만 많이 산 것도 나쁘게 나와요
const sum = (rows) => rows.reduce((t, r) => ({ a: t.a + r.a, s: t.s + r.s, both: t.both + r.both }), { a: 0, s: 0, both: 0 });

// 저장된 날들 → 기다림/정상/어긋남. 어긋나면 'bad'로 둬서 홈 "지금 할 일"에도 떠요('확인 필요'는 점검표에만 보여요).
// 반환 { status:'wait'|'ok'|'bad', note, rate, total }
export function judgeMatch(state) {
  const days = ((state && state.days) || []).filter((d) => d.date >= MATCH_SINCE).slice(0, MATCH_RULE.days);
  const rows = [].concat(...days.map((d) => d.rows)).filter((r) => !MATCH_SKIP_IDS.includes(r.id));
  const total = sum(rows), rate = rateOf(total), n = (total.a + total.s) / 2;
  const text = `최근 ${days.length}거래일, 실제 ${total.a}번 중 ${total.both}번이 백테스트와 같아요`;
  const out = (status, note) => ({ status, note, rate, total, days: days.length });
  const last = days[0] ? sum(days[0].rows.filter((r) => !MATCH_SKIP_IDS.includes(r.id))) : null;
  if (last && (last.a + last.s) / 2 >= MATCH_RULE.minDay && last.both === 0) {
    return out('bad', `${days[0].date.slice(5).replace('-', '/')}에 산 종목이 백테스트와 하나도 안 같아요. 백테스트 숫자를 믿지 마세요`);
  }
  if (n >= MATCH_RULE.minAll && rate < MATCH_RULE.warnAll) return out('bad', text + '. 백테스트가 실제와 어긋나고 있어요');
  const byId = {};
  rows.forEach((r) => { (byId[r.id] = byId[r.id] || []).push(r); });
  for (const id of Object.keys(byId)) {
    const t = sum(byId[id]), one = rateOf(t);
    if ((t.a + t.s) / 2 >= MATCH_RULE.minOne && one < MATCH_RULE.warnOne) {
      return out('bad', `"${byId[id][0].name}" 전략이 실제 ${t.a}번·백테스트 ${t.s}번 중 ${t.both}번만 같아요`);
    }
  }
  return n < MATCH_RULE.minAll ? out('wait', `비교할 매수를 모으는 중이에요(실제 ${total.a}번, 같은 매수 ${total.both}번)`) : out('ok', text);
}

export function addMatchDay(state, date, rows, now) {
  const days = ((state && state.days) || []).filter((d) => d.date !== date);
  return { at: now, days: [{ date, rows }].concat(days).sort((x, y) => (x.date < y.date ? 1 : -1)).slice(0, 30) };
}

// 그날 장이 열리기 전의 계좌를 되돌려 만들어요(지금 계좌 − 그날 산 것 + 그날 판 것).
// 이미 들고 있던 종목·남은 돈이 다르면 그날 사는 종목도 달라져서, 빈 계좌로 비교하면 멀쩡해도 어긋나 보여요.
// positions/cash: 그날 장이 끝난 뒤의 계좌, dayLog: 그날 그 전략의 기록(최신순). 반환 { cash, positions(백테스트 모양, 날짜 YYYYMMDD) }
export function startOfDay(positions, cash, dayLog, date, startingCash) {
  const pos = {};
  Object.keys(positions || {}).forEach((sym) => {
    const p = positions[sym];
    if (p && p.entryDate && p.entryDate < date) pos[sym] = Object.assign({}, p);
  });
  let money = typeof cash === 'number' ? cash : startingCash;
  dayLog.forEach((e) => { // 최신순이라 뒤에서부터 되감는 순서예요
    const amount = e.amount || 0;
    if (!isSellSide(e.side)) {
      money += amount;
      const p = e.add && pos[e.symbol];
      if (p && p.qty > e.qty) { // 그날 더 산 만큼 되돌려요
        p.avgPrice = (p.avgPrice * p.qty - e.price * e.qty) / (p.qty - e.qty);
        p.qty -= e.qty; p.costBasis -= amount;
        if (p.tranches > 1) p.tranches--; else if (p.adds > 0) { p.adds--; p.breakeven = false; }
      }
      return;
    }
    money -= amount;
    if (!e.entryDate || e.entryDate >= date) return; // 그날 사서 그날 판 것
    const basis = amount - (e.pnlAmount || 0), avg = e.price / (1 + (e.grossPnlPct || 0) / 100);
    const p = pos[e.symbol] || (pos[e.symbol] = { qty: 0, costBasis: 0, avgPrice: avg, firstPrice: avg, lastAddPrice: avg, peak: avg, tranches: 1, adds: 0, entryDate: e.entryDate, name: e.name });
    p.qty += e.qty; p.costBasis += basis;
    if (e.side === 'PARTIAL_TAKE') { p.partialDone = false; p.breakeven = false; }
  });
  Object.values(pos).forEach((p) => { p.entryDate = p.entryDate.replace(/-/g, ''); delete p.cutDate; });
  return { cash: Math.max(0, money), positions: pos };
}
