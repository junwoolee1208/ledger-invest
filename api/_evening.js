// 저녁 가격 기록(2026-12-14 사용자 요청: "기록만 해줘").
// 2026-09-14부터 한국거래소도 16~20시에 거래하고(넥스트레이드는 15:30~20시), 들고 있는 종목의 가격이 저녁에도 움직여요.
// "저녁에 목표가(또는 손절가)에 닿았을 때 팔 수 있었다면 실제보다 나았을까?"를 숫자로 보려고, 평일 저녁에 몇 번
// 들고 있는 종목의 가격을 기록하고, 선에 닿은 순간을 남겨 뒀다가 그 종목을 실제로 판 가격과 비교해요.
// **매매에는 쓰지 않아요.** 자동매매는 지금처럼 정규 시간(9:00~15:30) 한국거래소 가격으로만 사고팔아요.
// 저녁 가격은 우리가 가진 백테스트 자료(9:00~15:30 분봉)에 없어서, 이렇게 모은 기록이 유일한 근거가 돼요.
import { fetchT } from './_time.js'; // 기다리는 한도가 있는 fetch
import { KIS_BASE, kisHeaders, num } from './_kis.js';
import { STRATEGY_IDS, keysFor } from './_strategies.js';
import { baseRiskOf } from './_entryrules.js';
import { methodOf, normalizeMethod, levelsOf, METHODS_KEY } from './_methods.js';

export const EVENING_KEY = 'evening:v1';
export const EVENING_SINCE = '2026-12-14'; // 처음 기록하는 날(점검표가 이 날 전엔 "시작 전"으로 봐요)
export const EVENING_WINDOW = { startMin: 15 * 60 + 40, endMin: 20 * 60 + 5 }; // 정규장 종가가 정해진 뒤 ~ 저녁 거래 끝
const KEEP_DAYS = 30, KEEP_EVENTS = 300;
// 한국투자증권 시세의 시장 구분: UN 통합(한국거래소+넥스트레이드) → NX 넥스트레이드 → J 한국거래소. 앞에서 못 받으면 다음 걸로.
export const QUOTE_CODES = ['UN', 'NX', 'J'];

const r2 = (v) => Math.round(v * 100) / 100;
const kst = (ms) => new Date(ms + 9 * 3600 * 1000);
export const kstDate = (ms) => kst(ms).toISOString().slice(0, 10);
export const kstMin = (ms) => { const d = kst(ms); return d.getUTCHours() * 60 + d.getUTCMinutes(); };

// 저녁 시세 하나. 반환 { price, src } 또는 null. krx: 같은 시각 한국거래소(J) 값(종가와 비교해 저녁 시세를 정말 받는지 확인용)
export async function fetchEveningQuote(token, symbol) {
  let krx = null, got = null;
  for (const code of QUOTE_CODES) {
    try {
      const r = await fetchT(`${KIS_BASE}/uapi/domestic-stock/v1/quotations/inquire-price?FID_COND_MRKT_DIV_CODE=${code}&FID_INPUT_ISCD=${symbol}`,
        { headers: kisHeaders(token, 'FHKST01010100') });
      if (!r.ok) continue;
      const d = await r.json();
      const p = d && d.rt_cd === '0' && d.output ? num(d.output.stck_prpr) : null;
      if (!p) continue;
      if (code === 'J') krx = p;
      if (!got) got = { price: p, src: code };
      if (code !== 'J' && got) break; // 통합·넥스트레이드 값을 받았으면 한국거래소 값은 따로 받아요(아래)
    } catch (e) { /* 다음 구분으로 */ }
  }
  if (got && got.src !== 'J' && krx === null) {
    try {
      const r = await fetchT(`${KIS_BASE}/uapi/domestic-stock/v1/quotations/inquire-price?FID_COND_MRKT_DIV_CODE=J&FID_INPUT_ISCD=${symbol}`, { headers: kisHeaders(token, 'FHKST01010100') });
      const d = r.ok ? await r.json() : null;
      krx = d && d.rt_cd === '0' && d.output ? num(d.output.stck_prpr) : null;
    } catch (e) { krx = null; }
  }
  return got ? { ...got, krx } : null;
}

// 지금 돌 때인가: 평일·휴장일 아님·저녁 시간 안
export function eveningDue(now, holidays) {
  const date = kstDate(now), wd = kst(now).getUTCDay(), m = kstMin(now);
  if (wd === 0 || wd === 6) return { ok: false, why: 'weekend' };
  if ((holidays || []).includes(date)) return { ok: false, why: 'holiday' };
  if (m < EVENING_WINDOW.startMin || m > EVENING_WINDOW.endMin) return { ok: false, why: 'time' };
  return { ok: true, date };
}

// 들고 있는 종목(국내, 모든 전략)과 그 종목의 팔기 선. 선 계산은 자동매매와 같은 levelsOf를 써요.
// 손절·익절 %는 전략 기본값(지금 켜진 전략은 모두 규칙이 고정된 전략이라 같아요).
export function heldLines(got, date) {
  const out = [];
  for (const id of STRATEGY_IDS) {
    const book = got[keysFor(id, 'KR').positionsKey];
    if (!book || typeof book !== 'object') continue;
    const base = methodOf(id, got[METHODS_KEY]), risk = baseRiskOf(id);
    for (const [symbol, pos] of Object.entries(book)) {
      if (!pos || !pos.avgPrice) continue;
      const m = pos.method ? normalizeMethod(pos.method, base) : base;
      const L = levelsOf(pos, m, pos.stopPct || risk.stopLossPct, pos.takePct || risk.takeProfitPct, date);
      out.push({ strategy: id, symbol, name: pos.name || symbol, avg: pos.avgPrice, entryDate: pos.entryDate || null, take: L.take, stop: L.stop });
    }
  }
  return out;
}

// 실행 한 번: 시세를 받고 → 기록하고 → 선에 닿은 걸 남기고 → 이미 판 종목은 실제 판 가격과 비교해요.
// got: { [각 전략 보유 키], [METHODS_KEY], [EVENING_KEY] }, log: 자동매매 기록, quote(symbol) → fetchEveningQuote 결과
export async function runEvening(got, log, quote, now) {
  const date = kstDate(now);
  const st = got[EVENING_KEY] && typeof got[EVENING_KEY] === 'object' ? got[EVENING_KEY] : {};
  const days = Array.isArray(st.days) ? st.days.slice() : [];
  let events = Array.isArray(st.events) ? st.events.slice() : [];
  const lines = heldLines(got, date);
  const prices = {}, src = {};
  let fail = 0;
  for (const sym of [...new Set(lines.map((l) => l.symbol))]) {
    const q = await quote(sym);
    if (!q) { fail++; continue; }
    prices[sym] = [q.price, q.krx];
    src[q.src] = (src[q.src] || 0) + 1;
  }
  let day = days.find((d) => d.date === date);
  if (!day) { day = { date, snaps: [] }; days.unshift(day); }
  day.snaps = day.snaps.concat({ at: now, p: prices });
  // 선에 닿았는지(같은 날·같은 전략·같은 종목·같은 선은 처음 한 번만)
  for (const l of lines) {
    const p = prices[l.symbol] && prices[l.symbol][0];
    if (!p) continue;
    const kind = l.take !== null && p >= l.take ? 'take' : l.stop !== null && p <= l.stop ? 'stop' : null;
    if (!kind || events.some((e) => e.date === date && e.strategy === l.strategy && e.symbol === l.symbol && e.kind === kind)) continue;
    events.unshift({ date, at: now, strategy: l.strategy, symbol: l.symbol, name: l.name, kind, price: p, level: r2(kind === 'take' ? l.take : l.stop),
      avg: l.avg, entryDate: l.entryDate, pct: r2((p / l.avg - 1) * 100) });
  }
  events = resolveEvents(events, log, lines);
  return {
    state: { updatedAt: now, lastRun: { at: now, date, held: lines.length, symbols: Object.keys(prices).length, fail, src },
      days: days.slice(0, KEEP_DAYS), events: events.slice(0, KEEP_EVENTS) },
    added: events.filter((e) => e.at === now).length
  };
}

// 저녁에 선에 닿았던 종목을 실제로 판 기록을 찾아 비교해요. diffPct > 0이면 저녁에 팔았으면 더 비싸게 팔았다는 뜻.
export function resolveEvents(events, log, lines) {
  const holding = new Set((lines || []).map((l) => l.strategy + '|' + l.symbol + '|' + l.entryDate));
  return events.map((e) => {
    if (e.sold) return e;
    if (holding.has(e.strategy + '|' + e.symbol + '|' + e.entryDate)) return e; // 아직 들고 있어요
    const sell = (log || []).find((x) => x && x.strategy === e.strategy && x.symbol === e.symbol && x.side !== 'BUY' &&
      (x.entryDate || null) === (e.entryDate || null) && (x.date || '') >= e.date && x.price);
    if (!sell) return e;
    return { ...e, sold: { date: sell.date, side: sell.side, price: sell.price }, diffPct: r2((e.price / sell.price - 1) * 100) };
  });
}

// 점검표·화면용 요약
export function eveningSummary(st) {
  const ev = (st && st.events) || [], done = ev.filter((e) => typeof e.diffPct === 'number');
  const avg = done.length ? r2(done.reduce((s, e) => s + e.diffPct, 0) / done.length) : null;
  // 저녁 시세를 정말 받는지: 기록한 날의 모든 저녁 값이 한국거래소 값과 같으면 저녁 거래 가격이 아니라 종가를 받은 거예요.
  const snaps = ((st && st.days) || []).flatMap((d) => d.snaps || []), vals = snaps.flatMap((s) => Object.values(s.p || {}));
  const sameAsKrx = vals.length >= 5 && vals.every(([p, k]) => k && p === k);
  return { days: ((st && st.days) || []).length, events: ev.length, take: ev.filter((e) => e.kind === 'take').length,
    stop: ev.filter((e) => e.kind === 'stop').length, resolved: done.length, better: done.filter((e) => e.diffPct > 0).length, avgDiffPct: avg, sameAsKrx };
}
