// /api/_signals.js
// "왜 오르고 내리나"를 모으는 공용 코드예요. _로 시작해서 Vercel 함수 개수에 안 잡혀요.
//   1) 한국 뉴스 제목: 한국투자증권(KIS) "종합 시황/공시 제목" — 종목코드로 걸러 받아요.
//   2) 공시: 금융감독원 DART(환경변수 DART_API_KEY가 있을 때만). 수주·실적·유상증자처럼 주가를 크게 움직이는 소식.
//   3) 외국인·기관 매매 동향: KIS 투자자별 매매(최근 30일, 서버에서 바로 받아 PC가 필요 없어요).
//   4) AI 점수: 새 소식이 생긴 종목만 모아 한 번에 묻고, 종목마다 점수(-1 악재 ~ +1 호재)와 이유 한 줄을 받아요.
// 자동매매(auto-trade-check.js)·종목분석(analysis.js)·홈(auto-trade-status.js)이 같은 계산을 써서
// "화면에선 호재인데 자동매매는 악재로 봤다" 같은 일이 없게 해요.

import { fetchT } from './_time.js'; // 기다리는 한도가 있는 fetch
import { kisHeaders, num, KIS_BASE, fetchKisJson } from './_kis.js';
import { askClaude, extractJson } from './_ai.js';

export const SIGNALS_KEY = 'signals:v1'; // { cycleStart, cursor, updatedAt, bySymbol: { [종목]: 신호 } }
export const SIGNAL_ONE_PREFIX = 'signals:one:'; // 종목분석에서 50종목 밖 종목을 검색했을 때 30분 보관
export const DART_MAP_KEY = 'signals:dart-corp-map'; // { [종목코드]: DART 회사코드 } — 공시 목록에서 저절로 쌓여요
export const SIGNAL_RULE = {
  cycleMin: 30, // 30분마다 한 바퀴
  batch: 10, // 한 번 실행에 10종목씩(1분마다 도니 50종목은 약 5분에 한 바퀴) — 30초 실행 제한 안에 들게
  keepItems: 8, // 종목마다 최근 소식 8개까지
  keepDays: 3, // 3일 지난 소식은 버려요(오래된 호재·악재로 판단하지 않게)
  badScore: -0.5, // 이 점수 이하면 "강한 악재"
  goodScore: 0.4 // 이 점수 이상이면 "호재"
};
// 뉴스 판단을 매매에 쓰는 방식(설정 cfg.newsMode)
//   record: 매매는 그대로, 판단만 기록(처음 2~4주 비교용, 기본값) / on: 악재 종목은 안 사고 근거 있는 종목을 먼저 / off: 모으지 않음(AI 비용 0)
export const NEWS_MODES = ['record', 'on', 'off'];
export function newsModeOf(cfg) {
  return NEWS_MODES.includes(cfg && cfg.newsMode) ? cfg.newsMode : 'record';
}

const DAY_MS = 86400000;
const kstNow = (ms) => new Date((ms || Date.now()) + 9 * 3600 * 1000);
const kstYmd = (ms) => kstNow(ms).toISOString().slice(0, 10).replace(/-/g, '');
// "YYYYMMDDhhmmss"(한국 시각) → ms
function kstStampMs(stamp) {
  const s = String(stamp || '');
  if (!/^\d{8}/.test(s)) return null;
  const t = Date.parse(`${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}T${(s.slice(8, 10) || '00')}:${(s.slice(10, 12) || '00')}:00+09:00`);
  return Number.isFinite(t) ? t : null;
}

/* ---------------- 1) 한국 뉴스 제목(KIS) ---------------- */
// 종목코드를 주면 그 종목 관련 제목만, 비우면 시장 전체 최신 제목. 실패하면 빈 배열(매매는 그대로 돌아요).
export async function fetchKisNews(token, symbol) {
  try {
    const url = `${KIS_BASE}/uapi/domestic-stock/v1/quotations/news-title?FID_NEWS_OFER_ENTP_CODE=&FID_COND_MRKT_CLS_CODE=` +
      `&FID_INPUT_ISCD=${encodeURIComponent(symbol || '')}&FID_TITL_CNTT=&FID_INPUT_DATE_1=&FID_INPUT_HOUR_1=&FID_RANK_SORT_CLS_CODE=&FID_INPUT_SRNO=`;
    const data = await fetchKisJson(url, kisHeaders(token, 'FHKST01011800'));
    const rows = data && Array.isArray(data.output) ? data.output : [];
    const out = [];
    for (const r of rows) {
      const t = String(r.hts_pbnt_titl_cntt || r.titl_cntt || '').replace(/\s+/g, ' ').trim();
      if (!t) continue;
      const codes = [];
      for (let i = 1; i <= 10; i++) {
        const c = String(r['iscd' + i] || '').trim();
        if (/^\d{6}$/.test(c)) codes.push(c);
      }
      const stamp = String(r.data_dt || '') + String(r.data_tm || '').padStart(6, '0');
      out.push({ id: 'n' + (r.cntt_usiq_srno || stamp + t.slice(0, 12)), k: 'news', t: t.slice(0, 140), src: String(r.dorg || '').trim(), at: kstStampMs(stamp), codes });
    }
    // 종목을 정해 물었는데 종목코드 칸이 비어 오는 경우도 있어서, 그때는 그 종목 소식으로 봐요.
    return symbol ? out.filter((x) => !x.codes.length || x.codes.includes(symbol)) : out;
  } catch (e) {
    return [];
  }
}

/* ---------------- 2) 공시(DART) ---------------- */
// 공시 제목으로 "조심할 공시"·"좋은 공시"를 가려요. AI 점수와 별개로 화면에 바로 표시하려는 용도예요.
const RISK_WORDS = ['유상증자', '전환사채', '신주인수권부사채', '교환사채', '감자', '소송', '횡령', '배임', '거래정지', '관리종목', '상장폐지', '불성실공시', '감사의견', '회생', '파산', '영업정지'];
const GOOD_WORDS = ['단일판매', '공급계약', '자기주식취득', '자기주식 취득', '현금ㆍ현물배당', '현금·현물배당', '무상증자', '특허'];
export function dartTag(title) {
  const t = String(title || '');
  if (RISK_WORDS.some((w) => t.includes(w))) return 'risk';
  if (GOOD_WORDS.some((w) => t.includes(w))) return 'good';
  return null;
}
function dartItem(r) {
  return {
    id: 'd' + r.rcept_no, k: 'dart', t: String(r.report_nm || '').replace(/\s+/g, ' ').trim().slice(0, 140), src: '공시',
    at: kstStampMs(String(r.rcept_dt || '') + '090000'), code: String(r.stock_code || '').trim(), corp: r.corp_code || null,
    tag: dartTag(r.report_nm), url: r.rcept_no ? `https://dart.fss.or.kr/dsaf001/main.do?rcpNo=${r.rcept_no}` : null
  };
}
// 하루치 전체 공시(상장사만). 회사코드를 몰라도 되는 대신 페이지를 여러 장 읽어요.
export async function fetchDartDay(apiKey, ymd, maxPages) {
  const out = [];
  if (!apiKey) return out;
  for (let page = 1; page <= (maxPages || 5); page++) {
    try {
      const url = `https://opendart.fss.or.kr/api/list.json?crtfc_key=${encodeURIComponent(apiKey)}&bgn_de=${ymd}&end_de=${ymd}&page_no=${page}&page_count=100`;
      const r = await fetchT(url);
      if (!r.ok) break;
      const d = await r.json();
      if (d.status !== '000' || !Array.isArray(d.list)) break;
      d.list.forEach((x) => { if (x.stock_code && String(x.stock_code).trim()) out.push(dartItem(x)); });
      if (page >= (Number(d.total_page) || 1)) break;
    } catch (e) {
      break;
    }
  }
  return out;
}
// 한 회사의 최근 공시(회사코드를 알 때)
export async function fetchDartCorp(apiKey, corpCode, days) {
  if (!apiKey || !corpCode) return [];
  try {
    const url = `https://opendart.fss.or.kr/api/list.json?crtfc_key=${encodeURIComponent(apiKey)}&corp_code=${corpCode}` +
      `&bgn_de=${kstYmd(Date.now() - (days || 30) * DAY_MS)}&end_de=${kstYmd()}&page_no=1&page_count=30`;
    const r = await fetchT(url);
    if (!r.ok) return [];
    const d = await r.json();
    return d.status === '000' && Array.isArray(d.list) ? d.list.map(dartItem) : [];
  } catch (e) {
    return [];
  }
}

/* ---------------- 3) 외국인·기관 매매 동향(KIS) ---------------- */
// 금액은 억원. 장중에는 오늘 줄이 0으로 오는 경우가 있어서, 값이 있는 날만 써요.
export async function fetchInvestorFlow(token, symbol) {
  try {
    const url = `${KIS_BASE}/uapi/domestic-stock/v1/quotations/inquire-investor?FID_COND_MRKT_DIV_CODE=J&FID_INPUT_ISCD=${symbol}`;
    const data = await fetchKisJson(url, kisHeaders(token, 'FHKST01010900'));
    const rows = data && Array.isArray(data.output) ? data.output : [];
    const eok = (v) => { const n = num(v); return n === null ? null : Math.round(n / 100 * 10) / 10; }; // 백만원 → 억원
    const days = rows.map((r) => ({
      d: r.stck_bsop_date, f: eok(r.frgn_ntby_tr_pbmn), i: eok(r.orgn_ntby_tr_pbmn), p: eok(r.prsn_ntby_tr_pbmn),
      fq: num(r.frgn_ntby_qty), iq: num(r.orgn_ntby_qty)
    })).filter((x) => x.d && ((x.f || 0) !== 0 || (x.i || 0) !== 0 || (x.fq || 0) !== 0 || (x.iq || 0) !== 0));
    if (!days.length) return null;
    const useQty = days.every((x) => x.f === null && x.i === null); // 금액이 안 오면 수량(주)으로
    const v = (x, k) => (useQty ? x[k + 'q'] : x[k]) || 0;
    const sum = (k, n) => Math.round(days.slice(0, n).reduce((s, x) => s + v(x, k), 0) * 10) / 10;
    return {
      asOf: days[0].d, unit: useQty ? '주' : '억원',
      f1: v(days[0], 'f'), i1: v(days[0], 'i'), f5: sum('f', 5), i5: sum('i', 5),
      days: days.slice(0, 10).map((x) => ({ d: x.d, f: v(x, 'f'), i: v(x, 'i'), p: useQty ? null : x.p }))
    };
  } catch (e) {
    return null;
  }
}
// 외국인·기관이 같이 사는지 한 줄로: 'buy' | 'sell' | 'mixed' | null
export function flowTone(flow) {
  if (!flow) return null;
  const f = flow.f5 || 0, i = flow.i5 || 0;
  if (f > 0 && i > 0) return 'buy';
  if (f < 0 && i < 0) return 'sell';
  return f + i > 0 ? 'buy-lean' : f + i < 0 ? 'sell-lean' : null;
}

/* ---------------- 4) AI 점수 ---------------- */
// entries: [{ symbol, name, changePct, items:[{k,t,at}] }] → { [종목]: { score, reason } }
// 실패하면 빈 객체(점수 없이 소식만 남아요).
export async function scoreSignals(entries) {
  const list = (entries || []).filter((e) => e.items && e.items.length);
  if (!list.length) return {};
  const lines = list.map((e) => {
    const head = `[${e.symbol}] ${e.name || e.symbol}` + (typeof e.changePct === 'number' ? ` (오늘 ${e.changePct >= 0 ? '+' : ''}${e.changePct}%)` : '');
    const items = e.items.slice(0, SIGNAL_RULE.keepItems).map((x) => `  - ${x.k === 'dart' ? '[공시] ' : ''}${x.t}`).join('\n');
    return head + '\n' + items;
  }).join('\n');
  const prompt =
    `아래는 한국 주식 종목별 최근 뉴스 제목과 공시 목록이에요. 종목마다 주가에 미칠 영향을 판단해 JSON 배열로만 답하세요.\n` +
    `각 항목: {"s":"종목코드","score":-1.0~1.0(음수=악재, 양수=호재, 0=중립 또는 근거 부족),"reason":"이유 한 줄(15자 안팎, '~로'로 끝내기. 예: 선박 2척 수주로, 유상증자 결정으로)"}\n` +
    `- 제목만으로 판단이 어렵거나 이미 지난 이야기면 0에 가깝게.\n- 광고성·단순 시황 기사는 무시.\n- 다른 설명 없이 JSON 배열만.\n\n${lines}`;
  try {
    const ai = await askClaude({ feature: 'news-signal', prompt, maxTokens: 3000, timeoutMs: 20_000, retries: 0 });
    if (!ai.ok) return {};
    const arr = extractJson(ai.text, 'array') || [];
    const out = {};
    arr.forEach((p) => {
      const s = String(p && p.s || '').trim();
      const score = Math.max(-1, Math.min(1, Number(p && p.score) || 0));
      if (s) out[s] = { score: Math.round(score * 100) / 100, reason: String(p.reason || '').trim().slice(0, 40) };
    });
    return out;
  } catch (e) {
    return {};
  }
}

/* ---------------- 소식 합치기 ---------------- */
function mergeItems(oldItems, newItems, now) {
  const byId = new Map();
  (oldItems || []).concat(newItems || []).forEach((x) => { if (x && x.id && !byId.has(x.id)) byId.set(x.id, { id: x.id, k: x.k, t: x.t, src: x.src || '', at: x.at || null, tag: x.tag || null, url: x.url || null }); });
  return Array.from(byId.values())
    .filter((x) => !x.at || now - x.at <= SIGNAL_RULE.keepDays * DAY_MS)
    .sort((a, b) => (b.at || 0) - (a.at || 0))
    .slice(0, SIGNAL_RULE.keepItems);
}
// 소식이 다 지났으면 점수도 0으로 — 오래된 호재·악재로 판단하지 않게
function settle(s) {
  if (!s.items.length) { s.score = 0; s.reason = ''; }
  s.risk = s.items.filter((x) => x.tag === 'risk').map((x) => x.t).slice(0, 3);
  return s;
}

/* ---------------- 자동매매용: 50종목을 10개씩 돌며 갱신 ---------------- */
// universe: [{symbol,name}], quotes: { [종목]: {changePct} }(있으면 AI에 오늘 등락을 같이 줘요)
// 반환: { state, changed, corpAdds } — changed일 때만 저장해요(저장소 쓰기는 30분에 약 5번).
export async function refreshSignalBatch(token, saved, universe, opts) {
  const o = opts || {};
  const now = o.now || Date.now();
  const st = Object.assign({ cycleStart: 0, cursor: 0, bySymbol: {} }, saved || {});
  st.bySymbol = Object.assign({}, st.bySymbol);
  const due = st.cursor > 0 || now - (st.cycleStart || 0) >= SIGNAL_RULE.cycleMin * 60000;
  if (!due) return { state: st, changed: false, corpAdds: null };
  if (st.cursor === 0) st.cycleStart = now;
  const inUni = new Set(universe.map((u) => u.symbol));
  // 50종목에서 빠진 종목의 옛 판단은 더 갱신되지 않으니 지워요(홈에 오래된 호재/악재가 계속 남지 않게).
  Object.keys(st.bySymbol).forEach((sym) => { if (!inUni.has(sym)) delete st.bySymbol[sym]; });
  const nameOf = Object.fromEntries(universe.map((u) => [u.symbol, u.name]));
  const fresh = {}; // 이번에 새로 들어온 소식
  let corpAdds = null;

  // 한 바퀴의 첫 묶음에서만 오늘 공시 전체를 훑어요(회사코드 지도도 같이 쌓아요).
  if (st.cursor === 0 && o.dartKey) {
    const dart = await fetchDartDay(o.dartKey, kstYmd(now), 5);
    corpAdds = {};
    dart.forEach((x) => {
      if (x.corp) corpAdds[x.code] = x.corp;
      if (inUni.has(x.code)) (fresh[x.code] = fresh[x.code] || []).push(x);
    });
  }
  const batch = universe.slice(st.cursor, st.cursor + SIGNAL_RULE.batch);
  await Promise.all(batch.map(async (u) => {
    const [news, flow] = await Promise.all([fetchKisNews(token, u.symbol), fetchInvestorFlow(token, u.symbol)]);
    (fresh[u.symbol] = fresh[u.symbol] || []).push(...news);
    const prev = st.bySymbol[u.symbol] || {};
    st.bySymbol[u.symbol] = Object.assign({}, prev, { flow: flow || prev.flow || null });
  }));
  // 소식 합치기 + 새 소식이 있는 종목만 AI에게
  const toScore = [];
  Object.keys(fresh).concat(batch.map((u) => u.symbol)).forEach((sym) => {
    if (!inUni.has(sym)) return;
    const prev = st.bySymbol[sym] || {};
    const s = Object.assign({ score: 0, reason: '', scoredIds: [] }, prev);
    s.items = mergeItems(prev.items, fresh[sym], now);
    st.bySymbol[sym] = settle(s);
  });
  batch.forEach((u) => {
    const s = st.bySymbol[u.symbol];
    const seen = new Set(s.scoredIds || []);
    if (s.items.some((x) => !seen.has(x.id))) {
      toScore.push({ symbol: u.symbol, name: nameOf[u.symbol], changePct: o.quotes && o.quotes[u.symbol] ? o.quotes[u.symbol].changePct : undefined, items: s.items });
    }
  });
  if (toScore.length) {
    const scored = await scoreSignals(toScore);
    toScore.forEach((e) => {
      const s = st.bySymbol[e.symbol];
      const r = scored[e.symbol];
      if (!r) return; // AI 실패: 다음 바퀴에 다시 물어요(scoredIds를 안 바꿔서)
      Object.assign(s, { score: r.score, reason: r.reason, scoredAt: now, scoredIds: s.items.map((x) => x.id) });
    });
  }
  st.cursor = st.cursor + SIGNAL_RULE.batch >= universe.length ? 0 : st.cursor + SIGNAL_RULE.batch;
  st.updatedAt = now;
  return { state: st, changed: true, corpAdds };
}

// 자동매매 기록·판단용 짧은 모양: { score, reason, tone, f5, i5, unit }
export function signalBrief(state, symbol) {
  const s = state && state.bySymbol && state.bySymbol[symbol];
  if (!s) return null;
  const f = s.flow || null;
  return {
    score: typeof s.score === 'number' ? s.score : 0, reason: s.reason || '',
    f5: f ? f.f5 : null, i5: f ? f.i5 : null, unit: f ? f.unit : null, flow: flowTone(f)
  };
}
// 매수 우선순위(켜짐 모드): 뉴스 점수 + 외국인·기관이 같이 사면 조금 더
export function signalPriority(brief) {
  if (!brief) return 0;
  return (brief.score || 0) + (brief.flow === 'buy' ? 0.3 : brief.flow === 'buy-lean' ? 0.1 : brief.flow === 'sell' ? -0.3 : 0);
}

/* ---------------- 종목분석용: 한 종목만 바로 ---------------- */
// 50종목이고 자동매매가 최근(60분 안) 계산했으면 그 값을, 아니면 지금 받아서 점수까지 매겨요(30분 보관은 부르는 쪽에서).
export async function buildOneSignal(token, symbol, name, opts) {
  const o = opts || {};
  const now = Date.now();
  const [news, flow, dart] = await Promise.all([
    o.news ? Promise.resolve(o.news) : fetchKisNews(token, symbol), // 부르는 쪽이 이미 받기 시작했으면 그걸 써요(종목분석 속도)
    o.flow === undefined ? fetchInvestorFlow(token, symbol) : Promise.resolve(o.flow),
    o.dartKey && o.corpCode ? fetchDartCorp(o.dartKey, o.corpCode, 30) : Promise.resolve([])
  ]);
  const items = mergeItems([], news.concat(dart.filter((x) => now - (x.at || 0) <= SIGNAL_RULE.keepDays * DAY_MS)), now);
  const scored = items.length ? await scoreSignals([{ symbol, name, changePct: o.changePct, items }]) : {};
  const r = scored[symbol] || { score: 0, reason: '' };
  return {
    at: now, score: r.score, reason: r.reason, items, flow,
    risk: dart.filter((x) => x.tag === 'risk').slice(0, 5).map((x) => ({ t: x.t, at: x.at, url: x.url })),
    goodDisclosures: dart.filter((x) => x.tag === 'good').slice(0, 5).map((x) => ({ t: x.t, at: x.at, url: x.url })),
    news: news.slice(0, 12)
  };
}
