// /api/_broker.js
// 모의투자 주문: 가상계좌에서 생긴 국내 매매를 한국투자증권 "모의투자" 계좌에 똑같이 주문해요(2026-12-23 사용자 요청, 실전 준비 1단계).
// _로 시작해서 Vercel 함수 개수에 안 잡혀요. 자동매매 엔진(auto-trade-check.js)과 하루 정리(daily-close)가 runBroker를 불러요.
//
// 지킬 것
//  - 주문은 PAPER_BASE(모의투자 주소)로만 보내요. 실전 주소·실전 거래 코드(TTTC…)를 넣지 말 것(tests/broker.test.mjs가 막아요).
//  - 보내기 "전에" 보낸다고 먼저 저장하고, 답을 못 받으면 다시 보내지 않고 주문 목록에서 찾아봐요(같은 주문이 두 번 나가지 않게).
//  - 저장이 안 되면 보내지 않아요. 우리 장부와 증권사 잔고가 두 번 이어서 다르면 스스로 멈춰요.
//  - 목표가에 미리 걸어 두는 팔기(rest: true, 2026-12-30)는 하루짜리 지정가예요. 다른 주문(손절·기한·더 사기)을 낼 땐 먼저 취소하고,
//    취소한 뒤 몇 주가 팔렸는지 다시 확인한 다음 남은 만큼만 팔아요(같은 주식을 두 번 팔지 않게).
//  - 사용자가 바꾸는 값(BROKER_CONFIG_KEY)과 엔진이 바꾸는 값(BROKER_STATE_KEY)을 나눠서, 서로 덮어쓰지 않아요.

import { kvGetJson, kvSetJson } from './_kv.js';
import { tickSize } from './_costs.js';
import { isSellSide } from './_ledger.js';
import { INVERSE_ETF } from './_universe.js';

export const PAPER_BASE = 'https://openapivts.koreainvestment.com:29443';
export const BROKER_CONFIG_KEY = 'broker:config'; // 사용자: { on, onAt, resumeAt, maxOrder, maxBuys, maxLossPct, capital }
export const BROKER_STATE_KEY = 'broker:state';   // 엔진: { orders, book, base, halt, day, days, ... }
export const BROKER_MONEY_KEY = 'broker:money';   // 화면에 보여 줄 잔고: { total, cash, at }. 매매 판단에는 쓰지 않아요
export const MONEY_FRESH_MS = 300_000;             // 5분 안에 받은 잔고면 다시 묻지 않아요(모의투자는 1초에 1번쯤만 받아 줘요)
const TOKEN_KEY = 'broker:token';

export const BROKER_RULE = {
  buyAbovePct: 0.5,     // 살 땐 가상 가격보다 0.5%까지만 비싸게(지정가). 시장가로 사면 상한가만큼 돈이 묶여서 돈이 모자랄 수 있어요
  buyMaxAgeMs: 180_000, // 3분 지난 사기 신호는 버려요(그 사이 가격이 달라져요)
  cancelAfterMs: 180_000, // 3분 동안 안 사지면 취소해요
  lostAfterMs: 60_000,  // 답을 못 받은 주문이 1분 뒤에도 주문 목록에 없으면 "안 들어간 것"으로 봐요
  maxTries: 3,          // 잠깐 막힘(초당 횟수·토큰)일 때만 다시 보내는 횟수
  maxOrdersPerDay: 150, // 하루 전체 주문 상한. 넘으면 고장으로 보고 멈춰요
  rejectStreak: 3,      // 연달아 거절되면 멈춰요
  catchUpPerDay: 3,     // 못 판 주식을 다시 파는 횟수(종목마다 하루)
  restPerDay: 5,        // 같은 종목을 하루에 다시 걸어 두는 횟수
  keep: 100             // 끝난 주문을 남기는 개수
};
export const BROKER_DEFAULTS = { on: false, maxOrder: 3_100_000, maxBuys: 30, maxLossPct: 3, capital: 10_000_000 };
const LIMITS = { maxOrder: [10_000, 10_000_000], maxBuys: [1, 60], maxLossPct: [0.5, 20], capital: [100_000, 100_000_000] };

export function brokerConfig(saved) {
  const c = Object.assign({}, BROKER_DEFAULTS, saved || {});
  Object.keys(LIMITS).forEach((k) => {
    const v = Number(c[k]);
    c[k] = Number.isFinite(v) && v > 0 ? Math.max(LIMITS[k][0], Math.min(LIMITS[k][1], v)) : BROKER_DEFAULTS[k];
  });
  c.maxBuys = Math.round(c.maxBuys);
  c.on = c.on === true;
  return c;
}
export const newBrokerState = () => ({ v: 1, orders: [], book: {}, base: null, halt: null, day: null, days: [], total: null, mis: 0, dirty: true, rejects: 0, stats: { sent: 0, unknown: 0, mismatch: 0, halts: 0 } });
export const brokerState = (saved) => Object.assign(newBrokerState(), saved || {});

// 환경변수: 모의투자 전용 키만 읽어요. 계좌는 "12345678-01" 또는 숫자 10자리(8자리면 뒤에 01).
export function paperAccount(env) {
  const digits = String(env.KIS_PAPER_ACCOUNT || '').replace(/\D/g, '');
  const ok = digits.length === 8 || digits.length === 10;
  return { key: env.KIS_PAPER_APP_KEY || '', secret: env.KIS_PAPER_APP_SECRET || '', cano: ok ? digits.slice(0, 8) : '', prod: ok ? digits.slice(8) || '01' : '' };
}
export const paperReady = (env) => { const a = paperAccount(env); return !!(a.key && a.secret && a.cano); };

const isBuy = (o) => o.side === 'buy';
const ACTIVE = ['sending', 'open'];
const isActive = (o) => ACTIVE.includes(o.status);
const isLive = (o) => isActive(o) || o.status === 'queued';
const same = (a, b) => a.strategy === b.strategy && a.symbol === b.symbol;
const bookQty = (s, o) => ((s.book[o.strategy] || {})[o.symbol] || {}).qty || 0;
export const brokerBusy = (s) => s.orders.some(isLive);
export const isHalted = (s, cfg) => !!(s.halt && !(cfg.resumeAt > s.halt.at));

/* ---------------- 가상 매매 → 주문 줄 세우기 ---------------- */
// 매매 기록을 저장하는 그 명령에 상태도 같이 저장해서, 줄 세우기가 빠지거나 두 번 되지 않아요.
// 꺼져 있거나 멈춘 동안엔 새로 사는 건 버리고, 이미 산 주식의 팔기는 줄에 남겨 둬요(다시 시작하면 팔아요).
export function enqueueTrades(s, entries, cfg, now) {
  let n = 0;
  const halted = isHalted(s, cfg);
  // 기록은 산 뒤에 판 순서대로 넣어요(같은 실행의 순서를 지켜요)
  for (const e of entries) {
    if ((e.market || 'KR') !== 'KR' || !/^[0-9A-Z]{6}$/.test(String(e.symbol)) || !(e.qty >= 1)) continue;
    const side = e.side === 'BUY' ? 'buy' : isSellSide(e.side) ? 'sell' : null;
    if (!side) continue;
    const id = [e.ts, e.strategy, e.symbol, e.side, e.qty].join('|');
    if (s.orders.some((o) => o.id === id)) continue;
    const o = { id, strategy: e.strategy, symbol: e.symbol, name: e.name || e.symbol, side, qty: Math.floor(e.qty), ref: e.price, at: e.ts, status: 'queued', tries: 0 };
    if (side === 'buy' && (!cfg.on || halted)) continue;
    if (side === 'sell') {
      // 연결하기 전에 산 주식은 모의계좌에 없으니 팔 것도 없어요
      if (!bookQty(s, o) && !s.orders.some((x) => isBuy(x) && isLive(x) && same(x, o))) continue;
      if (!e.partial) o.all = true;
      // 아직 보내지 않은 사기는 이제 필요 없어요
      s.orders.forEach((x) => { if (isBuy(x) && x.status === 'queued' && same(x, o) && o.all) finish(x, 'skipped', '사기 전에 팔 때가 됐어요', now); });
    }
    s.orders.push(o);
    n++;
  }
  trim(s);
  return n;
}
function finish(o, status, why, now) { o.status = status; if (why) o.why = String(why).slice(0, 80); o.endAt = now; }
function trim(s) {
  const done = s.orders.filter((o) => !isLive(o));
  if (done.length > BROKER_RULE.keep) { const drop = new Set(done.slice(0, done.length - BROKER_RULE.keep)); s.orders = s.orders.filter((o) => !drop.has(o)); }
}

// 가상계좌는 이미 팔았는데 모의계좌엔 남은 주식(주문이 거절됐거나 안 팔린 것)을 다시 팔아요. positionsOf(id): 가상 보유, 모르면 null
export function catchUp(s, positionsOf, cfg, now, today) {
  if (!cfg.on || s.halt) return 0;
  const since = cfg.resumeAt || 0; // 다시 시작을 누르면 횟수도 새로 세요
  let n = 0;
  for (const [strategy, list] of Object.entries(s.book)) {
    const pos = positionsOf(strategy);
    if (!pos) continue;
    for (const [symbol, b] of Object.entries(list)) {
      if (!b.qty || pos[symbol] || s.orders.some((o) => isLive(o) && !o.rest && o.strategy === strategy && o.symbol === symbol)) continue; // 걸어 둔 주문은 팔 때 먼저 취소돼요
      const tries = s.orders.filter((o) => o.catchUp === today && o.at > since && o.strategy === strategy && o.symbol === symbol).length;
      if (tries >= BROKER_RULE.catchUpPerDay) { halt(s, 'sell', `${b.name || symbol}을(를) ${tries}번 팔려고 했지만 팔리지 않았어요`, now); continue; }
      s.orders.push({ id: `catch|${now}|${strategy}|${symbol}`, strategy, symbol, name: b.name || symbol, side: 'sell', qty: b.qty, all: true, ref: null, at: now, status: 'queued', tries: 0, catchUp: today });
      n++;
    }
  }
  return n;
}
function halt(s, kind, text, now) {
  if (s.halt && s.halt.at >= now) return;
  s.halt = { at: now, kind, text };
  s.stats.halts++;
  s._notify = `🛑 모의투자 주문을 멈췄어요\n${text}`;
}

/* ---------------- 체결 반영 ---------------- */
// rows: 증권사 주문 목록. 체결이 늘어난 만큼만 장부(book)에 더하거나 빼요.
// over: 오늘 장이 끝났는지(끝났으면 걸어 둔 주문은 저절로 없어져요)
export function applyFills(s, rows, complete, now, today, over) {
  let changed = false;
  const claimed = new Set(s.orders.filter((o) => o.ordNo && isActive(o) || o.date === today).map((o) => noKey(o.ordNo)).filter(Boolean));
  for (const o of s.orders.filter(isActive)) {
    if (!o.ordNo) {
      // 답을 못 받은 주문: 같은 종목·방향·수량이고, 보낸 시각 뒤에 들어갔고, 다른 주문의 것이 아닌 줄을 찾아요
      const hit = rows.find((r) => !claimed.has(noKey(r.no)) && !r.origin && r.symbol === o.symbol && r.side === o.side && r.qty === o.sentQty && r.date === o.date && r.time >= hms(o.sentAt - 5000));
      if (hit) { o.ordNo = hit.no; o.org = hit.org; o.status = 'open'; claimed.add(noKey(hit.no)); changed = true; }
      else if (complete && now - o.sentAt > BROKER_RULE.lostAfterMs) { finish(o, 'failed', '증권사에 주문이 들어가지 않았어요', now); changed = true; continue; }
      else continue;
    }
    const r = rows.find((x) => noKey(x.no) === noKey(o.ordNo) && x.date === o.date);
    if (r && r.filled > (o.filled || 0)) {
      const add = r.filled - (o.filled || 0), money = r.filled * r.avg - (o.filled || 0) * (o.avg || 0);
      moveBook(s, o, add, money);
      o.filled = r.filled; o.avg = r.avg; s.dirty = true; changed = true;
    }
    if ((o.filled || 0) >= o.sentQty) { finish(o, 'done', null, now); changed = true; }
    else if (r && r.left === 0 && (now - o.sentAt > 30_000 || o.cancelAt)) { finish(o, o.filled ? 'done' : r.rejected ? 'rejected' : 'canceled', o.filled ? '일부만 체결됐어요' : r.rejected ? '거절됐어요' : '안 사져서 취소했어요', now); changed = true; }
    // 지난 거래일 주문이거나 취소하고 2분이 지났으면 더 체결될 일이 없어요
    else if (complete && (o.date < today || (over && o.rest) || (o.cancelAt && now - o.cancelAt > 120_000))) { finish(o, o.filled ? 'done' : 'canceled', o.filled ? '일부만 체결됐어요' : '체결되지 않았어요', now); changed = true; }
  }
  return changed;
}
function moveBook(s, o, qty, money) {
  const list = s.book[o.strategy] = s.book[o.strategy] || {}, b = list[o.symbol] = list[o.symbol] || { qty: 0, cost: 0, name: o.name };
  if (isBuy(o)) { b.qty += qty; b.cost += money; }
  else { const left = Math.max(0, b.qty - qty); b.cost = b.qty ? b.cost * left / b.qty : 0; b.qty = left; }
  if (!b.qty) delete list[o.symbol];
  if (!Object.keys(list).length) delete s.book[o.strategy];
}
const noKey = (no) => String(no || '').replace(/^0+/, ''); // 화면마다 주문번호 앞의 0 개수가 달라서 떼고 비교해요
const hms = (ms) => new Date(ms + 9 * 3600000).toISOString().slice(11, 19).replace(/:/g, '');
const bookTotals = (s) => { const t = {}; Object.values(s.book).forEach((l) => Object.entries(l).forEach(([sym, b]) => { t[sym] = (t[sym] || 0) + b.qty; })); return t; };

/* ---------------- 잔고와 맞춰보기 ---------------- */
// base: 연결할 때 이미 계좌에 있던 주식(우리 것이 아니라서 건드리지 않아요)
export function diffHoldings(s, held) {
  const mine = bookTotals(s), base = s.base || {}, out = [];
  for (const sym of new Set([...Object.keys(mine), ...Object.keys(base), ...Object.keys(held)])) {
    const want = (mine[sym] || 0) + (base[sym] || 0), have = held[sym] || 0;
    if (want !== have) out.push({ symbol: sym, want, have });
  }
  return out;
}
// 사용자가 "잔고에 맞추고 다시 시작"을 눌렀을 때: 증권사 잔고를 정답으로 봐요. 모자라면 우리 장부를 줄이고, 남으면 우리 것이 아닌 주식으로 둬요.
export function rebase(s, held) {
  const base = {};
  const mine = bookTotals(s);
  for (const sym of new Set([...Object.keys(mine), ...Object.keys(held)])) {
    let over = (mine[sym] || 0) - (held[sym] || 0);
    if (over < 0) base[sym] = -over;
    for (const strategy of Object.keys(s.book)) {
      if (over <= 0) break;
      const b = s.book[strategy][sym];
      if (!b) continue;
      const cut = Math.min(b.qty, over);
      over -= cut;
      moveBook(s, { strategy, symbol: sym, side: 'sell' }, cut, 0);
    }
  }
  s.base = base;
}

/* ---------------- 살지 말지(한도) ---------------- */
export function buyLimitPrice(ref, symbol) {
  const max = Math.round(ref * (1 + BROKER_RULE.buyAbovePct / 100)), tick = tickSize(max, symbol === INVERSE_ETF.symbol);
  return Math.max(Math.floor(max / tick) * tick, Math.ceil(ref / tick) * tick);
}
const won = (v) => Math.round(v).toLocaleString('ko-KR') + '원';
export function buyBlock(s, o, price, cfg, now) {
  const amount = price * o.qty, day = s.day || {};
  if (now - o.at > BROKER_RULE.buyMaxAgeMs) return '신호가 3분 넘게 지났어요';
  if (amount > cfg.maxOrder) return `한 번 한도(${won(cfg.maxOrder)})를 넘어요`;
  if ((day.buys || 0) >= cfg.maxBuys) return `오늘 사기 ${cfg.maxBuys}번을 다 썼어요`;
  if (day.start && s.total !== null && (s.total / day.start - 1) * 100 <= -cfg.maxLossPct) return `오늘 손실이 ${cfg.maxLossPct}%를 넘었어요`;
  const used = Object.values(s.book).reduce((t, l) => t + Object.values(l).reduce((a, b) => a + b.cost, 0), 0) +
    s.orders.filter((x) => isBuy(x) && isActive(x)).reduce((t, x) => t + (x.sentQty - (x.filled || 0)) * x.price, 0);
  if (used + amount > cfg.capital) return `쓸 수 있는 돈(${won(cfg.capital)})을 넘어요`;
  return null;
}

/* ---------------- 증권사와 통신 ---------------- */
const TR = { buy: 'VTTC0012U', sell: 'VTTC0011U', cancel: 'VTTC0013U', orders: 'VTTC0081R', balance: 'VTTC8434R' };
const T = '/uapi/domestic-stock/v1/trading/';
export const RETRY_CODES = ['EGW00201', 'EGW00123', 'EGW00121']; // 초당 횟수 초과, 토큰 만료·오류 — 주문이 들어가지 않은 것이 확실해요
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let lastCall = 0, memToken = null;

// gapMs: 모의투자는 1초에 1번쯤만 받아 줘서 사이를 띄워요
export function paperClient(env, { gapMs = 1100, timeoutMs = 5000 } = {}) {
  const acct = paperAccount(env), own = { CANO: acct.cano, ACNT_PRDT_CD: acct.prod };
  async function token(fresh) {
    const good = (t) => t && t.key === acct.key.slice(-6) && t.expiresAt > Date.now() + 60_000;
    if (!fresh) {
      if (good(memToken)) return memToken.token;
      const saved = await kvGetJson(TOKEN_KEY, null);
      if (good(saved)) { memToken = saved; return saved.token; }
    }
    const r = await fetch(PAPER_BASE + '/oauth2/tokenP', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ grant_type: 'client_credentials', appkey: acct.key, appsecret: acct.secret }), signal: AbortSignal.timeout(timeoutMs) });
    const d = await r.json().catch(() => null);
    if (!r.ok || !d || !d.access_token) throw new Error('모의투자 로그인에 실패했어요' + (d && d.error_description ? `(${String(d.error_description).slice(0, 60)})` : ''));
    memToken = { token: d.access_token, key: acct.key.slice(-6), expiresAt: Date.now() + (d.expires_in || 86400) * 1000 };
    await kvSetJson(TOKEN_KEY, memToken);
    return memToken.token;
  }
  // 돌려주는 값: ok | { code, msg }(확실한 거절) | unknown(들어갔는지 모름)
  async function call(method, path, tr, params, cont) {
    let tk;
    try { tk = await token(); } catch (e) { return { ok: false, code: 'EGW00121', msg: String(e.message || '모의투자 로그인에 실패했어요').slice(0, 100) }; } // 로그인 실패 = 아직 아무것도 보내지 않았어요
    const wait = Math.min(gapMs, lastCall + gapMs - Date.now()); // 시계가 뒤로 가도 끝없이 기다리지 않아요
    if (wait > 0) await sleep(wait);
    lastCall = Date.now();
    let r, d;
    try {
      r = await fetch(PAPER_BASE + T + path + (method === 'GET' ? '?' + new URLSearchParams(params) : ''), {
        method, signal: AbortSignal.timeout(timeoutMs),
        headers: { 'Content-Type': 'application/json; charset=utf-8', authorization: 'Bearer ' + tk, appkey: acct.key, appsecret: acct.secret, tr_id: tr, custtype: 'P', tr_cont: cont || '' },
        ...(method === 'POST' ? { body: JSON.stringify(params) } : {})
      });
      d = await r.json();
    } catch (e) { return { ok: false, unknown: true, msg: '답을 받지 못했어요' }; }
    if (d && d.rt_cd === '0') return { ok: true, d, cont: r.headers.get('tr_cont') || '' };
    if (d && (d.msg_cd === 'EGW00123' || d.msg_cd === 'EGW00121')) { memToken = null; await kvSetJson(TOKEN_KEY, null); }
    if (d && d.rt_cd) return { ok: false, code: d.msg_cd || '', msg: String(d.msg1 || '거절됐어요').trim() };
    return { ok: false, unknown: true, msg: '답을 읽지 못했어요' };
  }
  // 여러 쪽을 이어 받아요. 끝까지 못 받으면 complete=false(그때는 "없다"고 판단하지 않아요)
  async function pages(path, tr, params, limit) {
    const list = [];
    let fk = '', nk = '', cont = '', last = null;
    for (let i = 0; i < limit; i++) {
      const r = await call('GET', path, tr, Object.assign({}, params, { CTX_AREA_FK100: fk, CTX_AREA_NK100: nk }), cont);
      if (!r.ok) return { ok: i > 0, complete: false, list, last, msg: r.msg };
      list.push(...(r.d.output1 || []));
      last = r.d;
      if (r.cont !== 'M' && r.cont !== 'F') return { ok: true, complete: true, list, last };
      fk = r.d.ctx_area_fk100 || ''; nk = r.d.ctx_area_nk100 || ''; cont = 'N';
    }
    return { ok: true, complete: false, list, last };
  }
  const n = (v) => Number(v) || 0;
  return {
    order: async (o) => {
      const r = await call('POST', 'order-cash', TR[o.side], { ...own, PDNO: o.symbol, ORD_DVSN: o.side === 'buy' || o.rest ? '00' : '01', ORD_QTY: String(o.sentQty), ORD_UNPR: String(o.side === 'buy' || o.rest ? o.price : 0), EXCG_ID_DVSN_CD: 'KRX', SLL_TYPE: o.side === 'sell' ? '01' : '', CNDT_PRIC: '' });
      const out = r.ok ? r.d.output || {} : {};
      return r.ok ? { ok: true, no: out.ODNO || null, org: out.KRX_FWDG_ORD_ORGNO || '' } : r;
    },
    cancel: (o) => call('POST', 'order-rvsecncl', TR.cancel, { ...own, KRX_FWDG_ORD_ORGNO: o.org || '', ORGN_ODNO: o.ordNo, ORD_DVSN: '00', RVSE_CNCL_DVSN_CD: '02', ORD_QTY: '0', ORD_UNPR: '0', QTY_ALL_ORD_YN: 'Y', EXCG_ID_DVSN_CD: 'KRX' }),
    orders: async (from, to) => {
      const r = await pages('inquire-daily-ccld', TR.orders, { ...own, INQR_STRT_DT: from, INQR_END_DT: to, SLL_BUY_DVSN_CD: '00', INQR_DVSN: '00', PDNO: '', CCLD_DVSN: '00', ORD_GNO_BRNO: '', ODNO: '', INQR_DVSN_3: '00', INQR_DVSN_1: '' }, 6);
      return { ok: r.ok, complete: r.complete, msg: r.msg, rows: r.list.map((x) => ({
        no: x.odno, origin: n(x.orgn_odno) ? x.orgn_odno : '', org: x.ord_gno_brno || '', date: x.ord_dt, time: x.ord_tmd || '', symbol: x.pdno, side: x.sll_buy_dvsn_cd === '01' ? 'sell' : 'buy',
        qty: n(x.ord_qty), filled: n(x.tot_ccld_qty), avg: n(x.avg_prvs), left: x.rmn_qty === undefined || x.rmn_qty === '' ? null : n(x.rmn_qty), rejected: n(x.rjct_qty) > 0
      })) };
    },
    balance: async () => {
      const r = await pages('inquire-balance', TR.balance, { ...own, AFHR_FLPR_YN: 'N', OFL_YN: '', INQR_DVSN: '02', UNPR_DVSN: '01', FUND_STTL_ICLD_YN: 'N', FNCG_AMT_AUTO_RDPT_YN: 'N', PRCS_DVSN: '00' }, 5);
      if (!r.ok || !r.complete) return { ok: false, msg: r.msg || '잔고를 끝까지 받지 못했어요' };
      const held = {};
      r.list.forEach((x) => { if (n(x.hldg_qty)) held[x.pdno] = (held[x.pdno] || 0) + n(x.hldg_qty); });
      const sum = [].concat(r.last.output2 || [])[0] || {};
      return { ok: true, held, total: n(sum.tot_evlu_amt), cash: n(sum.prvs_rcdl_excc_amt) };
    }
  };
}

/* ---------------- 한 번 실행 ---------------- */
// 1) 낸 주문 확인 → 2) 잔고 맞춰보기 → 3) 새 주문 → 4) 목표가에 걸어 두기. canSend=false면 확인만 해요(장이 끝난 뒤).
// rests: { known: [이번에 계산한 전략], want: [{ strategy, symbol, name, price }] } — known에 없는 전략의 걸어 둔 주문은 그대로 둬요.
// save(state)는 저장에 성공해야 참, readConfig()는 지금 막 누른 멈춤까지 읽어요.
export async function runBroker({ state: s, cfg, client, save, readConfig, today, minutes, canSend, deadline, rests = null }) {
  const ymd = today.replace(/-/g, ''), now = () => Date.now(), time = () => now() < deadline;
  const done = () => { const text = s._notify || null; delete s._notify; return { state: s, notify: text }; };
  let changed = false;
  if (!s.day || s.day.date !== today) { s.day = { date: today, start: s.total, buys: 0, sent: 0 }; s.dirty = true; changed = true;
    s.orders = s.orders.filter((o) => !(o.rest && !o.filled && !isLive(o))); // 지난날 걸어 뒀다가 안 팔린 주문은 내역에서 비워요(매일 새로 걸어서 쌓여요)
  }
  const stopped = () => !cfg.on || isHalted(s, cfg);

  // 사용자가 다시 시작을 눌렀으면 잔고에 맞추고 풀어요
  const resuming = !!(s.halt && cfg.resumeAt > s.halt.at);

  // 1) 낸 주문이 체결됐는지. 취소가 "초당 횟수 초과"로 막히면 취소된 게 아니라서 다음 실행에서 다시 취소해요
  const active = s.orders.filter(isActive);
  if (active.length && time()) {
    const got = await client.orders(active.map((o) => o.date).sort()[0], ymd);
    if (got.ok && applyFills(s, got.rows, got.complete, now(), ymd, !canSend)) changed = true;
    // 걸어 둔 주문: 멈췄거나, 같은 종목의 다른 주문을 내야 하거나, 걸어 둘 가격이 바뀌었으면 취소해요.
    const drop = (o) => stopped() || s.orders.some((x) => x.status === 'queued' && same(x, o)) ||
      (rests && rests.known.includes(o.strategy) && !rests.want.some((w) => same(w, o) && w.price === o.price));
    let dropped = 0;
    for (const o of got.ok && canSend ? s.orders.filter((x) => x.rest && x.status === 'open' && !x.cancelAt && x.date === ymd && drop(x)) : []) {
      if (!time()) break;
      const r = await client.cancel(o); // 그 사이 다 팔렸으면 거절돼요
      if (r.ok || !(r.unknown || RETRY_CODES.includes(r.code))) { o.cancelAt = now(); dropped++; changed = true; }
    }
    // 취소하기 직전에 몇 주가 팔렸을 수 있어서, 다시 확인한 뒤에만 남은 주식을 팔아요
    if (dropped && time()) { const again = await client.orders(ymd, ymd); if (again.ok) applyFills(s, again.rows, again.complete, now(), ymd); }
    for (const o of s.orders.filter((x) => x.status === 'open' && isBuy(x) && !x.cancelAt && x.date === ymd)) {
      if (!time() || (!stopped() && now() - o.sentAt < BROKER_RULE.cancelAfterMs)) continue;
      const r = await client.cancel(o); // 이미 다 사졌으면 거절돼요. 다음 확인에서 체결로 잡혀요
      if (r.ok || !(r.unknown || RETRY_CODES.includes(r.code))) { o.cancelAt = now(); changed = true; }
    }
  }

  // 2) 잔고: 하루 첫 실행, 체결 뒤, 10분마다. 낸 주문이 남아 있으면 숫자가 움직이는 중이라 기다려요
  // (걸어 둔 주문은 팔리기 전까지 잔고를 안 바꿔서 괜찮아요. 하필 그 순간 팔리면 다음 실행에서 다시 맞춰 봐요)
  if (!s.orders.some((o) => isActive(o) && !(o.rest && o.status === 'open')) && (s.dirty || s.mis === 1 || s.base === null || resuming || minutes % 10 === 0) && time()) {
    const b = await client.balance();
    if (b.ok) {
      if (s.base === null || resuming) { rebase(s, b.held); if (resuming) { s.halt = null; s.rejects = 0; s.mis = 0; } }
      const diff = diffHoldings(s, b.held);
      s.mis = diff.length ? (s.mis || 0) + 1 : 0;
      if (s.mis === 2) {
        s.stats.mismatch++;
        halt(s, 'mismatch', '모의계좌 잔고가 우리 기록과 달라요: ' + diff.slice(0, 3).map((d) => `${d.symbol} 기록 ${d.want}주 · 실제 ${d.have}주`).join(', '), now());
      }
      s.dirty = false; s.total = b.total; s.cash = b.cash; s.checkedAt = now(); s.checkedDate = today; s.lastError = null;
      if (!s.day.start) s.day.start = b.total;
      if (!s.startTotal) s.startTotal = b.total;
      s.days = (s.days || []).filter((d) => d.date !== today).concat({ date: today, total: b.total }).slice(-120);
    } else s.lastError = { at: now(), text: b.msg };
    changed = true;
  }

  // 주문 하나 보내기: 보낸다고 먼저 저장하고 보내요. 이번 실행을 여기서 끝내야 하면 false
  const submit = async (o) => {
    const undo = () => { o.status = 'queued'; s.day.sent--; if (isBuy(o)) s.day.buys--; s.stats.sent--; if (o.rest) s.orders = s.orders.filter((x) => x !== o); }; // 걸어 두기는 다음 실행이 새로 만들어요
    o.status = 'sending'; o.sentAt = now(); o.date = ymd;
    s.day.sent++; if (isBuy(o)) s.day.buys++;
    s.stats.sent++;
    if (!(await save(s))) { undo(); return false; } // 보냈다는 표시를 못 남기면 보내지 않아요
    const r = await client.order(o);
    if (r.ok && r.no) { o.ordNo = r.no; o.org = r.org; o.status = 'open'; if (!o.rest) s.rejects = 0; }
    else if (r.ok || r.unknown) { s.stats.unknown++; o.why = '답을 못 받아서 주문 목록에서 확인 중'; await save(s); return false; }
    else if (RETRY_CODES.includes(r.code) && ++o.tries < BROKER_RULE.maxTries) { undo(); await save(s); return false; } // 다음 실행에서 다시
    else {
      finish(o, 'rejected', r.msg, now());
      // 걸어 두기가 거절되면 1분마다 보는 예전 방식으로 팔면 되니, 멈출 이유로는 세지 않아요
      if (!o.rest && ++s.rejects >= BROKER_RULE.rejectStreak) halt(s, 'reject', `주문이 ${s.rejects}번 이어서 거절됐어요: ${r.msg}`, now());
    }
    changed = true;
    await save(s);
    return true;
  };
  const tooMany = () => { if (s.day.sent < BROKER_RULE.maxOrdersPerDay) return false; halt(s, 'count', `하루 주문이 ${BROKER_RULE.maxOrdersPerDay}번을 넘었어요`, now()); changed = true; return true; };

  // 3) 새 주문: 오늘 잔고를 확인한 뒤에만. 팔기 먼저(돈이 생겨야 사요)
  const queue = s.orders.filter((o) => o.status === 'queued' && !o.rest).sort((a, b) => (isBuy(a) ? 1 : 0) - (isBuy(b) ? 1 : 0));
  if (canSend && queue.length && s.checkedDate === today && !s.halt) {
    for (const o of queue) {
      if (!time() || o.status !== 'queued') continue;
      if (s.orders.some((x) => isActive(x) && same(x, o))) continue; // 같은 종목 주문이 끝난 뒤에
      const fresh = await readConfig();
      if (!fresh) break;
      cfg = fresh;
      if (stopped()) break;
      if (isBuy(o)) {
        if (s.mis) continue;
        o.price = buyLimitPrice(o.ref, o.symbol);
        const why = buyBlock(s, o, o.price, cfg, now());
        if (why) { finish(o, 'skipped', why, now()); changed = true; continue; }
        o.sentQty = o.qty;
      } else {
        const have = bookQty(s, o);
        if (!have) { finish(o, 'skipped', s.orders.some((x) => x.rest && x.filled && x.date === ymd && same(x, o)) ? '걸어 둔 주문으로 이미 팔렸어요' : '모의계좌에 없는 주식이에요', now()); changed = true; continue; }
        o.sentQty = o.all ? have : Math.min(o.qty, have);
      }
      if (tooMany()) break;
      if (!(await submit(o))) return done();
      if (s.halt) break;
    }
  }

  // 4) 목표가에 팔기 주문 걸어 두기: 급한 주문을 다 낸 뒤, 그 종목에 남은 주문이 없을 때만
  if (canSend && rests && s.checkedDate === today && !s.halt && !s.mis && cfg.on) {
    for (const w of rests.want) {
      const have = bookQty(s, w), mine = s.orders.filter((o) => same(o, w)), past = mine.filter((o) => o.rest && o.date === ymd);
      if (!time() || !have || mine.some(isLive) || past.length >= BROKER_RULE.restPerDay) continue;
      if (past.some((o) => o.price === w.price && (o.status === 'rejected' || o.status === 'failed'))) continue; // 거절된 가격은 오늘 다시 걸지 않아요
      const fresh = await readConfig();
      if (!fresh) break;
      cfg = fresh;
      if (stopped() || tooMany()) break;
      const o = { id: `rest|${now()}|${w.strategy}|${w.symbol}`, strategy: w.strategy, symbol: w.symbol, name: w.name || w.symbol, side: 'sell', rest: true, qty: have, sentQty: have, price: w.price, ref: w.price, at: now(), status: 'queued', tries: 0 };
      s.orders.push(o);
      if (!(await submit(o))) return done();
    }
  }
  trim(s);
  const out = done();
  if (changed) await save(s);
  return out;
}

/* ---------------- 화면에 보여 줄 요약 ---------------- */
// 엔진이 확인한 잔고와 화면에서 받은 잔고 중 더 새것
export function brokerMoney(s, seen) {
  const a = s.checkedAt && s.total !== null ? { total: s.total, cash: s.cash, at: s.checkedAt } : null;
  const m = seen && seen.at > (a ? a.at : 0) ? seen : a;
  if (!m) return null;
  const cash = Number.isFinite(m.cash) ? m.cash : null;
  return { total: m.total, cash, stocks: cash === null ? null : Math.max(0, m.total - cash), at: m.at };
}
// 모의계좌에 우리가 산 주식도, 남은 주문도 없는 상태(가상계좌와 같이 처음부터 시작할 수 있어요)
export const brokerEmpty = (s) => !brokerBusy(s) && !Object.values(s.book).some((l) => Object.values(l).some((b) => b.qty > 0));
export function brokerView(s, cfg, ready, names, seen) {
  const filled = s.orders.filter((o) => o.filled && o.ref);
  // 가상 가격보다 불리하게 체결된 정도(+면 불리: 비싸게 샀거나 싸게 팔았어요)
  const gap = filled.length ? filled.reduce((t, o) => t + (o.avg / o.ref - 1) * (isBuy(o) ? 100 : -100), 0) / filled.length : null;
  const money = brokerMoney(s, seen);
  // 실패한 뒤에 잔고를 다시 받았으면 옛 실패는 보여 주지 않아요(엔진과 화면이 잔고를 따로 받아서, 화면 쪽 성공은 lastError를 못 지워요)
  const lastError = s.lastError && !(money && money.at >= s.lastError.at) ? s.lastError : null;
  return {
    ready, on: cfg.on, fresh: brokerEmpty(s), halt: isHalted(s, cfg) ? s.halt : null, resuming: !!(s.halt && cfg.resumeAt > s.halt.at),
    limits: { maxOrder: cfg.maxOrder, maxBuys: cfg.maxBuys, maxLossPct: cfg.maxLossPct, capital: cfg.capital },
    money, startTotal: s.startTotal || null, lastError, day: s.day, stats: s.stats,
    gapPct: gap === null ? null : Math.round(gap * 100) / 100, gapN: filled.length,
    holdings: Object.entries(s.book).flatMap(([id, l]) => Object.entries(l).map(([symbol, b]) => ({ strategy: names[id] || id, symbol, name: b.name || symbol, qty: b.qty, avg: b.qty ? Math.round(b.cost / b.qty) : 0 }))),
    orders: s.orders.filter((o) => !(o.rest && o.status === 'canceled' && !o.filled)).slice(-60).reverse().map((o) => ({ ...(o.rest ? { rest: true, price: o.price } : {}), at: o.sentAt || o.at, strategy: names[o.strategy] || o.strategy, name: o.name, side: o.side, qty: o.sentQty || o.qty, filled: o.filled || 0, avg: o.avg || null, ref: o.ref, status: o.status, why: o.why || '' }))
  };
}
