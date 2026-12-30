// /api/_report.js
// 보고서(2026-12-30 사용자 요청): 평일 저녁엔 오늘 시장과 내일 살 종목, 주말엔 한 주 성적·기능 점검·피드백·새 전략 아이디어를 정리해요.
// _로 시작해서 Vercel 함수 개수에 안 잡혀요. 자료 모으기·저장은 auto-trade-status.js(action=report-run)가 하고 여기는 정리만 해요.
//   - 평일 보고서는 AI를 쓰지 않아요(숫자와 이미 정리된 뉴스만).
//   - 주말 보고서의 피드백·새 전략 아이디어만 AI(week-report)가 쓰고, 아이디어는 백테스트까지 돌려 결과를 같이 보여 줘요.
//   - 매매에는 쓰지 않아요. 새 전략을 저절로 켜지도 않아요(쓸지는 사용자가 정해요).
//   - 로그인 없이 볼 수 있는 주소라 모의투자 계좌의 종목·금액은 넣지 않아요(가상계좌만).
import { KIS_BASE, fetchKisJson, kisHeaders, num } from './_kis.js';
import { restOf, maxHoldOf } from './_entryrules.js';
import { weekdaysBetween, US_ONLY_IDS } from './_strategies.js';
import { cycleReason, MARKET_STATES } from './_cycle.js';
import { newHighName } from './_newhigh.js';
import { DIP_CLOSE } from './_bear.js';
import { INVERSE_ETF } from './_universe.js';
import { RULE_CONDITIONS, RULE_GATES, normalizeRule, describeRule } from './_rules.js';
import { askClaude, extractJson } from './_ai.js';

export const REPORT_INDEX_KEY = 'report:index'; // [{ id, kind, date, title }] 최신순
export const REPORT_PREFIX = 'report:'; // + day:YYYY-MM-DD / week:YYYY-MM-DD(그 주 토요일)
export const REPORT_KEEP = { day: 40, week: 20 };
export const REPORT_SINCE = { day: '2027-01-04', week: '2027-01-02' }; // 처음 만드는 날(점검표가 그 전엔 기다려요)
const r1 = (v) => Math.round(v * 10) / 10;
export const addDays = (d, n) => new Date(Date.parse(d + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);
export const dayText = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8))}(${'일월화수목금토'[new Date(d + 'T00:00:00Z').getUTCDay()]})`;

/* ---------------- 시장 자료(한국투자증권) ---------------- */
// 코스피·코스닥 전체의 외국인·기관·개인 순매수(억원)와 지수 등락. 그날 줄이 없으면 null
export function parseMarketFlow(data, ymd) {
  const r = ((data && data.output) || []).find((x) => x.stck_bsop_date === ymd);
  if (!r) return null;
  const eok = (v) => { const n = num(v); return n === null ? null : Math.round(n / 100); }; // 백만원 → 억원
  const out = { pct: num(r.bstp_nmix_prdy_ctrt), f: eok(r.frgn_ntby_tr_pbmn), i: eok(r.orgn_ntby_tr_pbmn), p: eok(r.prsn_ntby_tr_pbmn) };
  return out.f === null && out.i === null ? null : out;
}
export async function fetchMarketFlow(token, ymd) {
  const one = async (code, mk) => parseMarketFlow(await fetchKisJson(`${KIS_BASE}/uapi/domestic-stock/v1/quotations/inquire-investor-daily-by-market` +
    `?FID_COND_MRKT_DIV_CODE=U&FID_INPUT_ISCD=${code}&FID_INPUT_DATE_1=${ymd}&FID_INPUT_ISCD_1=${mk}&FID_INPUT_DATE_2=${ymd}&FID_INPUT_ISCD_2=${code}`, kisHeaders(token, 'FHPTJ04040000')), ymd);
  const [kospi, kosdaq] = await Promise.all([one('0001', 'KSP'), one('1001', 'KSQ')]);
  return { kospi, kosdaq };
}
// 코스피 업종 지수. "대형주·코스피200"처럼 업종이 아닌 묶음은 빼요.
export function parseSectors(data) {
  const seen = new Set();
  return ((data && data.output2) || []).map((r) => ({ name: String(r.hts_kor_isnm || '').trim(), pct: num(r.bstp_nmix_prdy_ctrt) }))
    .filter((x) => x.name && x.pct !== null && !/종합|대형|중형|소형|KOSPI|코스피|KRX|배당|지배구조|우선주|동일가중|제조$|^제조업$/i.test(x.name) && !seen.has(x.name) && seen.add(x.name)).sort((a, b) => b.pct - a.pct);
}
export async function fetchSectors(token) {
  return parseSectors(await fetchKisJson(`${KIS_BASE}/uapi/domestic-stock/v1/quotations/inquire-index-category-price` +
    '?FID_COND_MRKT_DIV_CODE=U&FID_INPUT_ISCD=0001&FID_COND_SCR_DIV_CODE=20214&FID_MRKT_CLS_CODE=K&FID_BLNG_CLS_CODE=0', kisHeaders(token, 'FHPUP02140000')));
}
// 50종목 중 외국인·기관이 많이 산·판 종목. flows: { 종목: fetchInvestorFlow 결과 } — 그날 값이 온 종목만 세요.
export function topFlows(flows, nameOf, ymd, n = 5) {
  const rows = Object.entries(flows).filter(([, x]) => x && x.unit === '억원' && x.asOf === ymd).map(([s, x]) => ({ symbol: s, name: nameOf(s), f: Math.round(x.f1), i: Math.round(x.i1) }));
  const pick = (k, sign) => rows.filter((x) => x[k] * sign > 0).sort((a, b) => (b[k] - a[k]) * sign).slice(0, n).map((x) => ({ name: x.name, v: x[k] }));
  return rows.length ? { n: rows.length, foreign: { buy: pick('f', 1), sell: pick('f', -1) }, inst: { buy: pick('i', 1), sell: pick('i', -1) } } : null;
}

/* ---------------- 들고 있는 주식·다음에 살 종목 ---------------- */
// accounts: { 전략: { kr, us } } — 시세를 채운 뒤에 불러요
export function holdings(accounts, names, today) {
  const out = [];
  Object.entries(accounts).forEach(([id, a]) => ['kr', 'us'].forEach((m) => Object.entries(a[m].positions || {}).forEach(([symbol, p]) => out.push({
    market: m.toUpperCase(), id, strategy: names[id] || id, symbol, name: p.name || symbol,
    pct: typeof p.unrealizedPnlPct === 'number' ? p.unrealizedPnlPct : null, pnl: typeof p.unrealizedPnlAmount === 'number' ? p.unrealizedPnlAmount : null,
    days: p.entryDate ? weekdaysBetween(p.entryDate, today) : null
  }))));
  return out.sort((a, b) => (a.market === b.market ? (b.pct ?? -999) - (a.pct ?? -999) : a.market === 'KR' ? -1 : 1));
}
// 그날 조건이 맞아야 사는 전략이 "언제 사는지"(숫자는 규칙 파일에서 가져와요)
const WHEN = {
  'dip-avg': `오후 3시에 ${DIP_CLOSE.maxChangePct}% 넘게 빠진 종목`,
  'dip-solo': `시장은 괜찮은데 혼자 ${DIP_CLOSE.maxChangePct}% 넘게 빠진 종목`,
  'crash-rebound': `시장이 ${DIP_CLOSE.crashMaxIndexPct}% 넘게 빠진 날, 크게 빠진 종목`,
  inverse: '큰 폭락 신호가 켜진 날만', 'us-index': '미국 장에서 비중만 맞춰요', 'us-strong': '한 달에 한 번 종목을 바꿔요'
};
// 다음 거래일에 전략마다 무엇을 할지. state: set 종목이 정해짐 / cond 조건이 맞으면 / rest 쉬어요 / wait 아직 못 정함
export function planRows({ ids, names, cfg, trend, next, evolve, newHigh, accounts }) {
  const heldOf = (id) => (accounts[id] && accounts[id].kr.positions) || {};
  return ids.map((id) => {
    const row = { id, name: names[id] || id }, held = heldOf(id);
    if (id === 'evolved' || id === 'new-high') {
      const plan = id === 'evolved' ? evolve : newHigh;
      if (!plan || plan.date !== next) return Object.assign(row, { state: 'wait', text: '목록을 아직 못 정했어요' });
      const picks = id === 'evolved' ? plan.picks.map((p) => ({ symbol: p.symbol, name: p.name || p.symbol, why: cycleReason(p.cell) }))
        : plan.buys.map((b) => ({ symbol: b.symbol, name: newHighName(b.symbol), why: '1년 중 가장 높은 가격을 넘었어요' }));
      const fresh = picks.filter((p) => !held[p.symbol]);
      return Object.assign(row, { state: 'set', picks: fresh, text: fresh.length ? '' : '새로 살 종목이 없어요' });
    }
    if (id === 'inverse') return Object.assign(row, trend && trend.on && !Object.keys(held).length ? { state: 'set', picks: [{ name: INVERSE_ETF.name, why: '큰 폭락 신호가 켜졌어요' }], text: '' } : { state: 'cond', text: WHEN.inverse });
    const rest = US_ONLY_IDS.includes(id) ? { rest: false } : restOf(id, cfg, trend, null);
    if (rest.rest) return Object.assign(row, { state: 'rest', text: rest.why + (id === 'dip-avg' ? '(시장이 크게 빠진 날은 예외로 사요)' : '') });
    return Object.assign(row, { state: 'cond', text: WHEN[id] || '장중에 사는 조건이 맞은 종목' });
  }).sort((a, b) => ['set', 'wait', 'cond', 'rest'].indexOf(a.state) - ['set', 'wait', 'cond', 'rest'].indexOf(b.state));
}
// 다음 거래일에 팔기로 이미 정해진 종목(가격과 상관없는 것만)
export function planSells({ next, newHigh, accounts, names }) {
  const out = [];
  Object.entries(accounts).forEach(([id, a]) => Object.entries(a.kr.positions || {}).forEach(([symbol, p]) => {
    const max = maxHoldOf(id), why = id === 'new-high' && newHigh && newHigh.date === next && newHigh.below.includes(symbol) ? '20일 평균 아래로 내려왔어요'
      : max && p.entryDate && weekdaysBetween(p.entryDate, next) >= max ? `보유 기한 ${max}일이 됐어요` : null;
    if (why) out.push({ name: p.name || symbol, strategy: names[id] || id, why });
  }));
  return out;
}

/* ---------------- 평일 보고서 ---------------- */
export function buildDayReport(x) {
  const { date, next, now, flow, sectors, stockFlow, evolve, daily, held, wallet, usWallet, prevWallet, plan, sells, news, events, trades, k200 } = x;
  const missing = [];
  if (!flow || !flow.kospi) missing.push('시장 전체 외국인·기관');
  if (!stockFlow) missing.push('종목별 외국인·기관');
  if (!sectors || !sectors.length) missing.push('업종 지수');
  if (plan.some((p) => p.state === 'wait')) missing.push('다음 거래일에 살 종목');
  return {
    id: 'day:' + date, kind: 'day', date, next, nextText: dayText(next), at: now, title: dayText(date) + ' 보고서',
    market: { k200, kospi: flow ? flow.kospi : null, kosdaq: flow ? flow.kosdaq : null, state: evolve && evolve.asOf === date ? MARKET_STATES[evolve.state] || null : null },
    news, stockFlow,
    sectors: sectors && sectors.length ? { up: sectors.filter((s) => s.pct > 0).slice(0, 5), down: sectors.filter((s) => s.pct < 0).slice(-5).reverse() } : null,
    month: evolve && evolve.asOf === date && evolve.sectors ? { up: evolve.sectors.slice(0, 3), down: evolve.sectors.slice(-3).reverse() } : null, // 최근 20거래일(50종목 업종)
    wallet: { kr: wallet, us: usWallet, dayPnl: prevWallet && wallet.since <= prevWallet.date ? wallet.value - prevWallet.kr.value : null },
    held, trades, realized: daily && daily.date === date ? daily.pnl : null,
    plan, sells, events, missing, partial: missing.length > 0
  };
}
// 오늘 사고판 것(국내·미국)
export function tradeRows(list, names, isSell) {
  return (list || []).filter((e) => e.side === 'BUY' || isSell(e.side)).map((e) => ({ strategy: names[e.strategy] || e.strategy, name: e.name || e.symbol, market: e.market || 'KR', side: e.side, add: !!e.add,
    pct: typeof e.pnlPct === 'number' ? e.pnlPct : null, pnl: typeof e.pnlAmount === 'number' ? e.pnlAmount : null })).slice(0, 40);
}

/* ---------------- 주말 보고서 ---------------- */
// 그 주(월~금)의 전략별 확정 손익. months: autotrade:daily:YYYY-MM 묶음. 원과 달러는 더하지 않아요.
export function weekPnl(months, names, from, to) {
  const by = {}, days = [];
  Object.values(months || {}).forEach((m) => Object.keys(m || {}).filter((d) => d >= from && d <= to).sort().forEach((d) => {
    days.push({ date: d, kr: Math.round(m[d].krPnl || 0), us: r1((m[d].usPnl || 0) * 10) / 10 });
    Object.entries(m[d].byStrategy || {}).forEach(([id, r]) => {
      const s = by[id] = by[id] || { id, name: names[id] || id, kr: 0, us: 0, buys: 0, sells: 0, wins: 0 };
      s.kr += r.krPnl || 0; s.us += r.usPnl || 0; s.buys += r.buys || 0; s.sells += r.sells || 0; s.wins += r.wins || 0;
    });
  }));
  const rows = Object.values(by).map((s) => Object.assign(s, { kr: Math.round(s.kr), us: Math.round(s.us * 100) / 100 })).sort((a, b) => b.kr - a.kr || b.us - a.us);
  const sum = (k) => rows.reduce((t, r) => t + r[k], 0);
  return { rows, days: days.sort((a, b) => a.date.localeCompare(b.date)), kr: sum('kr'), us: Math.round(sum('us') * 100) / 100, buys: sum('buys'), sells: sum('sells'), wins: sum('wins') };
}
export function buildWeekReport(x) {
  const { date, from, to, next, now, pnl, wallet, usWallet, prev, k200, health, plan, sells, held, gate, events, best, worst } = x;
  const items = (health && health.items) || [], wait = plan.some((p) => p.state === 'wait');
  const names = (s) => items.filter((i) => i.status === s).map((i) => ({ name: i.name, note: i.note }));
  return {
    id: 'week:' + date, kind: 'week', date, from, to, next, nextText: dayText(next), at: now, title: `${dayText(from)}~${dayText(to)} 주간 보고서`,
    pnl, wallet: { kr: wallet, us: usWallet, krWeek: prev && prev.kr && wallet.since <= prev.date ? wallet.value - prev.kr.value : wallet.since >= from ? wallet.pnl : null, usWeek: prev && prev.us ? Math.round((usWallet.value - prev.us.value) * 100) / 100 : null },
    k200, best, worst,
    health: { at: health ? health.at : null, ok: items.filter((i) => i.status === 'ok').length, bad: names('bad'), warn: names('warn') },
    gate: gate || [], plan, sells, held, events, feedback: null, ideas: [],
    missing: (wait ? ['다음 거래일에 살 종목'] : []).concat(items.length ? [] : ['기능 점검']), aiTries: 0, partial: true // 피드백까지 쓰면 거짓이 돼요
  };
}

/* ---------------- 피드백과 새 전략 아이디어(AI) ---------------- */
// 이미 시험해서 떨어진 것들. AI가 같은 걸 또 내지 않게 알려 줘요(새로 떨어진 건 지난 보고서의 아이디어로 쌓여요).
const TESTED = ['당일에 사고파는 단타 전부(비용이 더 커요)', '크게 오른 날 따라 사기, 그 뒤 숏', '+1~5%에 빨리 팔기, 고점에서 내려오면 팔기', '레버리지·무한매수·코인·금', '변동성 돌파, 하룻밤만 보유', '강한 5종목 집중', '크게 빠진 날 인버스 사기', '급락 평단 낮추기의 기한 7일·간격 4%'];
export const IDEA_PASS = { minSells: 30, maxDropPct: 15 };
// 평일 보고서 맨 위의 짧은 요약 글(AI). 숫자는 자료에 있는 것만 쓰게 하고, 없는 숫자가 나오면 그 글은 버려요(지어낸 숫자 막기).
export function dayFacts(rep) {
  return {
    날짜: rep.title, 시장: { 코스피200_등락률: rep.market.k200, 코스피: rep.market.kospi && { 등락률: rep.market.kospi.pct, 외국인_억원: rep.market.kospi.f, 기관_억원: rep.market.kospi.i }, 코스닥: rep.market.kosdaq && { 등락률: rep.market.kosdaq.pct, 외국인_억원: rep.market.kosdaq.f, 기관_억원: rep.market.kosdaq.i } },
    업종: rep.sectors, 많이_사고판_종목_억원: rep.stockFlow && { 외국인: rep.stockFlow.foreign, 기관: rep.stockFlow.inst }, 뉴스: rep.news.map((n) => ({ 제목: n.title, 내용: n.text })),
    국내지갑: { 지금_원: rep.wallet.kr.value, 처음보다_퍼센트: rep.wallet.kr.pct, 지난_보고서보다_원: rep.wallet.dayPnl }, 미국지갑: { 지금_달러: rep.wallet.us.value, 처음보다_퍼센트: rep.wallet.us.pct },
    들고있는_주식: rep.held.map((h) => ({ 전략: h.strategy, 종목: h.name, 수익률: h.pct })), 오늘_매매: rep.trades.map((t) => ({ 종목: t.name, 종류: t.side === 'BUY' ? '매수' : '매도', 전략: t.strategy, 손익: t.side === 'BUY' ? null : t.pnl })),
    다음_거래일: rep.nextText, 다음_거래일_계획: rep.plan.map((p) => ({ 전략: p.name, 상태: { set: '정해짐', wait: '아직 못 정함', cond: '조건이 맞으면 삼', rest: '쉼' }[p.state], 종목: (p.picks || []).map((x) => x.name), 설명: p.text })), 다가오는_일정: rep.events
  };
}
// 글에 있는 숫자가 모두 자료에 있는지(부호·쉼표는 빼고, 소수 첫째 자리나 정수로 줄여 쓴 것은 허용)
export function numbersOk(text, facts) {
  const nums = (s) => (String(s).replace(/(\d),(?=\d{3})/g, '$1').match(/\d+(\.\d+)?/g) || []).map(Number);
  const known = nums(JSON.stringify(facts)), ok = new Set(known.flatMap((v) => [v, Math.round(v * 10) / 10, Math.round(v)]));
  return nums(text).every((v) => ok.has(v));
}
export async function writeDaySummary(rep, timeoutMs) {
  const facts = dayFacts(rep);
  const prompt = `아래 자료로 오늘 하루를 짧게 요약해. 읽는 사람은 투자 초보야. 쉬운 한국어 존댓말(~해요)로 3~4문장, 250자 안쪽.
순서: 오늘 시장이 어땠는지(누가 사고팔았는지, 어떤 업종이 강하고 약했는지) → 우리 가상계좌는 어땠는지 → 다음 거래일에 무엇을 하는지.
자료에 없는 숫자·이유는 쓰지 마. 합계나 개수도 새로 계산하지 마. 뉴스와 주가를 원인과 결과로 잇지 마. 금액은 자료처럼 "억 원"으로 써(조로 바꾸지 마). 사라·팔라는 말은 하지 마.

자료(JSON): ${JSON.stringify(facts)}

JSON으로만 답해: {"summary":"..."}`;
  let error = 'AI 답을 읽지 못했어요.';
  for (let k = 0; k < 2; k++) {
    const ai = await askClaude({ feature: 'day-report', prompt, maxTokens: 3000, timeoutMs, retries: 0 });
    if (!ai.ok) { error = ai.message; continue; }
    const j = extractJson(ai.text, 'object'), text = j && typeof j.summary === 'string' ? j.summary.trim().slice(0, 500) : '';
    if (text && numbersOk(text, facts)) return { summary: text };
    if (text) error = '자료에 없는 숫자가 있어서 쓰지 않았어요.';
  }
  return { error };
}
export function feedbackPrompt(rep, trades, prevIdeas, avoid) {
  const conds = Object.entries(RULE_CONDITIONS).map(([k, c]) => `${k}=${c.label}(%)`).join(', ');
  const facts = {
    기간: `${rep.from}~${rep.to}`, 코스피200_한주등락률: rep.k200, 국내_확정손익_원: rep.pnl.kr, 미국_확정손익_달러: rep.pnl.us, 국내지갑: rep.wallet.kr, 미국지갑: rep.wallet.us,
    전략별: rep.pnl.rows, 판매기록: trades.filter((t) => t.pnl !== null).slice(0, 40), 보유: rep.held.map((h) => ({ 전략: h.strategy, 종목: h.name, 수익률: h.pct, 보유일: h.days })),
    합격기준표: rep.gate, 점검에서_걸린_것: rep.health.bad.concat(rep.health.warn), 다음주_계획: rep.plan.map((p) => ({ 전략: p.name, 상태: p.state, 설명: p.text }))
  };
  return `너는 가짜 돈으로 하는 자동매매 시험을 매주 돌아보는 분석가야. 아래 자료만 보고 이번 주 피드백과 새 전략 아이디어를 써.
읽는 사람은 투자 초보야. 쉬운 한국어 존댓말(~해요)로 짧게 써. 자료에 없는 숫자·뉴스·이유는 지어내지 말고, 모르면 모른다고 써.
판 횟수가 30번이 안 되는 전략은 우연일 수 있으니 좋다·나쁘다고 단정하지 마. 실제 돈으로 사라·팔라는 말은 하지 마.

## 이번 주 자료(JSON)
${JSON.stringify(facts)}

## 새 전략 아이디어 규칙
- 이번 주 결과에서 나온 이유가 있는 아이디어를 1~2개. 한국 큰 회사 50종목 안에서 사고, 며칠 들고 가는 스윙만.
- 이미 시험해서 떨어진 것과 비슷하면 안 돼: ${TESTED.concat((avoid || []).map((a) => a.title), prevIdeas.map((i) => `${i.title}(${i.rule})`)).join(' / ')}
- 바로 백테스트할 수 있게 rule을 꼭 채워. 쓸 수 있는 조건(k): ${conds}. 조건마다 min·max 중 하나 이상(-30~30). 떨어진 건 음수야(예: 5% 넘게 하락 = max -5).
- gate는 ${Object.entries(RULE_GATES).map(([k, v]) => `${k}=${v}`).join(', ')} 중 하나. 사는 시간 window는 09:30~15:15 사이, risk의 positionPct 3~15, maxPositions 3~10, maxHoldDays 1~20.

아래 JSON으로만 답해:
{"summary":"이번 주를 두세 문장으로","good":["잘된 점과 근거 숫자"],"bad":["아쉬운 점과 근거 숫자"],"next":["다음 주에 지켜볼 것"],
"ideas":[{"title":"짧은 이름","why":"왜 이 아이디어인지 두 문장","rule":{"name":"짧은 이름","horizon":"swing","gate":"none","conditions":[{"k":"change","min":null,"max":-3}],"window":{"start":"15:00","end":"15:15"},"risk":{"positionPct":8,"stopLossPct":8,"takeProfitPct":6,"maxTradesPerDay":3,"maxPositions":5},"maxHoldDays":5}}]}
good·bad·next는 각각 최대 3개.`;
}
const strs = (v, n) => (Array.isArray(v) ? v : []).filter((s) => typeof s === 'string' && s.trim()).slice(0, n).map((s) => s.trim().slice(0, 300));
// AI 답을 안전한 모양으로. 규칙이 이상한 아이디어는 빼요.
export function cleanFeedback(raw) {
  if (!raw || typeof raw.summary !== 'string' || !raw.summary.trim()) return null;
  const ideas = (Array.isArray(raw.ideas) ? raw.ideas : []).slice(0, 2).map((i) => {
    const nr = i && i.rule ? normalizeRule(Object.assign({}, i.rule, { name: i.rule.name || i.title, horizon: 'swing' })) : { error: 1 };
    return nr.error ? null : { title: String(i.title || nr.rule.name).slice(0, 60), why: String(i.why || '').slice(0, 400), rule: describeRule(nr.rule), raw: nr.rule, test: null };
  }).filter(Boolean);
  return { feedback: { summary: raw.summary.trim().slice(0, 600), good: strs(raw.good, 3), bad: strs(raw.bad, 3), next: strs(raw.next, 3) }, ideas };
}
// 백테스트 결과 한 줄 판정. 앞 절반·뒤 절반 모두 이익이고, 30번 넘게 팔았고, 크게 빠지지 않아야 "더 시험해 볼 만함"이에요.
export function judgeIdea(result, benchmarkPct) {
  if (!result || result.skipped || typeof result.totalReturnPct !== 'number' || !(result.equity || []).length) return null;
  const e = result.equity, first = e[0].equity, mid = e[Math.floor(e.length / 2)].equity, last = result.finalEquity || e[e.length - 1].equity;
  const t = { pct: r1(result.totalReturnPct), half1: r1((mid / first - 1) * 100), half2: r1((last / mid - 1) * 100), dropPct: r1(Math.abs(result.maxDrawdownPct || 0)), sells: result.sells || 0, market: typeof benchmarkPct === 'number' ? r1(benchmarkPct) : null };
  const why = t.sells < IDEA_PASS.minSells ? `판 횟수가 ${t.sells}번뿐이라 우연일 수 있어요` : t.half1 <= 0 || t.half2 <= 0 ? '앞 기간이나 뒤 기간에 손해였어요' : t.dropPct > IDEA_PASS.maxDropPct ? '중간에 너무 크게 빠졌어요' : null;
  return Object.assign(t, { ok: !why, why: why || '앞뒤 기간 모두 이익이라 2018년부터의 시험을 해 볼 만해요' });
}
export async function writeFeedback(rep, trades, prevIdeas, avoid, timeoutMs) {
  const ai = await askClaude({ feature: 'week-report', prompt: feedbackPrompt(rep, trades, prevIdeas, avoid), maxTokens: 12000, timeoutMs, retries: 0 });
  if (!ai.ok) return { error: ai.message };
  return cleanFeedback(extractJson(ai.text, 'object')) || { error: 'AI 답을 읽지 못했어요.' };
}
