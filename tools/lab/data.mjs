// 시험대(tools/lab.mjs)가 쓰는 과거 가격을 준비해요. 이 컴퓨터에서만 돌고, 받은 값은 tools/.lab-data/에 모아 둬요(GitHub에 안 올라감).
//  - 최근(약 15개월) 5분봉: tools/.toss-data/min1(토스에서 받은 1분봉) + 그 뒤 빠진 날은 사이트의 backtest.js?mode=minute-day(공개 읽기)
//  - 2017년부터 일봉: 야후 공개 일봉(키 필요 없음, 우리 정보는 보내지 않아요). 고정 50종목 + "넓은 후보"(pool.mjs)
import fs from 'node:fs';
import { FIXED_UNIVERSE, INVERSE_ETF } from '../../api/_universe.js';
import { aggregateTo5 } from '../../api/_minute-data.js';
import { POOL } from './pool.mjs';

const ROOT = new URL('../', import.meta.url);
const TOSS_DIR = new URL('.toss-data/min1/', ROOT);
export const LAB_DIR = new URL('.lab-data/', ROOT);
const SITE = process.env.LEDGER_URL || 'https://ledger-invest.vercel.app';
const ymd = (d) => d.toISOString().slice(0, 10).replace(/-/g, '');
const say = (...a) => { if (!process.env.LAB_QUIET) console.log(...a); };

function readJson(url, fb) { try { return JSON.parse(fs.readFileSync(url)); } catch (e) { return fb; } }
function writeJson(url, v) { fs.mkdirSync(LAB_DIR, { recursive: true }); fs.writeFileSync(url, JSON.stringify(v)); }
const toDaily = (date, b) => ({ date, open: b[0].o, high: Math.max(...b.map((x) => x.h)), low: Math.min(...b.map((x) => x.l)), close: b[b.length - 1].c, volume: b.reduce((a, x) => a + (x.v || 0), 0) });

// ---- 최근 5분봉 ----
const MIN_SYMS = FIXED_UNIVERSE.map((u) => u.symbol).concat([INVERSE_ETF.symbol]);

// 토스 1분봉 → 5분 묶음(파일이 바뀌었을 때만 다시 만들어요. 몇십 초 걸려요)
function loadToss() {
  const cacheUrl = new URL('toss5.json', LAB_DIR);
  if (!fs.existsSync(TOSS_DIR)) return {};
  const files = fs.readdirSync(TOSS_DIR).filter((f) => f.endsWith('.json'));
  const stamp = files.map((f) => f + fs.statSync(new URL(f, TOSS_DIR)).mtimeMs).join('|');
  const cache = readJson(cacheUrl, null);
  if (cache && cache.stamp === stamp) return cache.min;
  say('토스 1분봉을 5분 묶음으로 바꾸는 중…');
  const min = {};
  for (const f of files) {
    const s = f.replace('.json', '');
    if (!MIN_SYMS.includes(s) && s !== 'KOSPI') continue;
    const c = readJson(new URL(f, TOSS_DIR), { days: {} });
    min[s] = {};
    for (const d of Object.keys(c.days).sort()) {
      const b = aggregateTo5(c.days[d].map(([t, o, h, l, cl, v]) => ({ t, o, h, l, c: cl, v })));
      if (b.length) min[s][d.replace(/-/g, '')] = b;
    }
  }
  writeJson(cacheUrl, { stamp, min });
  return min;
}

// 토스에서 받은 마지막 날 뒤로 빠진 날을 사이트에서 받아요(받은 날은 extra5.json에 쌓아 두고 다시 안 받아요).
async function fillFromSite(min) {
  const url = new URL('extra5.json', LAB_DIR);
  const extra = readJson(url, { days: {}, empty: [] });
  let last = '00000000';
  Object.values(min['005930'] || {}).length && (last = Object.keys(min['005930']).sort().pop());
  const today = ymd(new Date(Date.now() + 9 * 3600e3));
  const days = [];
  for (let d = new Date(Date.UTC(+last.slice(0, 4), +last.slice(4, 6) - 1, +last.slice(6, 8)) + 86400e3); ymd(d) < today; d = new Date(d.getTime() + 86400e3)) {
    if (d.getUTCDay() % 6 !== 0) days.push(ymd(d));
  }
  const need = days.filter((d) => !extra.days[d] && !extra.empty.includes(d));
  if (need.length) say(`사이트에서 빠진 ${need.length}일치 5분봉을 받는 중…`);
  for (const d of need) {
    const one = {};
    const syms = MIN_SYMS.concat(['069500']);
    for (let i = 0; i < syms.length; i += 8) {
      await Promise.all(syms.slice(i, i + 8).map(async (s) => {
        try {
          const r = await fetch(`${SITE}/api/backtest?mode=minute-day&sym=${s}&date=${d}`);
          if (r.ok) { const j = await r.json(); if (j.bars && j.bars.length) one[s] = j.bars; }
        } catch (e) { /* 못 받은 종목은 빼요 */ }
      }));
    }
    if (Object.keys(one).length >= 40) extra.days[d] = one;
    else if (Object.keys(one).length === 0) extra.empty.push(d); // 휴장일
  }
  // 사이트가 KODEX 200 분봉을 내주기 전에 받은 날은 그것만 다시 받아 봐요
  let more = 0;
  for (const d of Object.keys(extra.days)) {
    if (extra.days[d]['069500']) continue;
    try {
      const r = await fetch(`${SITE}/api/backtest?mode=minute-day&sym=069500&date=${d}`);
      if (r.ok) { const j = await r.json(); if (j.bars && j.bars.length) { extra.days[d]['069500'] = j.bars; more++; } }
    } catch (e) { /* 다음에 다시 */ }
  }
  if (need.length || more) writeJson(url, extra);
  return extra.days;
}

// 반환: { bars(일봉으로 합친 값), idx(지수), min(5분봉), trendRows(시장 흐름용 코스피200 일봉) }
// 시장 흐름: idx는 토스 코스피(200 아님)라 20거래일 등락이 코스피200과 1~2%p 달라요. 자동매매는 코스피200으로 급등·급락·보통을 나누니
// 흐름만은 코스피200(KODEX 200) 일봉으로 계산해요. 이걸 안 했더니 최근 수익이 99%가 아니라 81%로 나왔어요(2026-12-28).
export function withK200Trend(data, trendRows, bearTrendSeries) {
  data.bearTrendByDate = new Map([...(data.bearTrendByDate || []), ...bearTrendSeries(trendRows || [])]); // 일봉이 아직 없는 날만 코스피로 대신
  return data;
}
export async function loadRecent({ offline } = {}) {
  const min = loadToss();
  const extra = offline ? readJson(new URL('extra5.json', LAB_DIR), { days: {} }).days : await fillFromSite(min);
  // 지수: 토스 코스피가 없는 날은 KODEX 200의 "어제 종가 대비" 움직임을 코스피 크기로 이어 붙여요(서버와 같은 대신 쓰기).
  // KODEX 200 분봉이 없으면 인버스 ETF를 뒤집어 어림해요. 어제 종가는 야후 일봉(daily.json)에서 읽어요.
  const daily = readJson(new URL('daily.json', LAB_DIR), { bars: {} }).bars;
  const closeBefore = (sym, d) => { const rows = daily[sym] || []; let c = null; for (const r of rows) { if (r.date < d) c = r.close; else break; } return c; };
  const k = (min.KOSPI = min.KOSPI || {});
  for (const d of Object.keys(extra).sort()) {
    for (const [s, bars] of Object.entries(extra[d])) if (s !== '069500') (min[s] = min[s] || {})[d] = bars;
    if (k[d]) continue;
    const prev = Object.keys(k).filter((x) => x < d).sort().pop();
    if (!prev) continue;
    const base = k[prev][k[prev].length - 1].c;
    const kodex = extra[d]['069500'], inv = extra[d][INVERSE_ETF.symbol];
    const pk = closeBefore('IDX', d), pi = closeBefore(INVERSE_ETF.symbol, d);
    if (kodex && pk) k[d] = kodex.map((b) => ({ t: b.t, o: base * b.o / pk, h: base * b.h / pk, l: base * b.l / pk, c: base * b.c / pk, v: b.v }));
    else if (inv && pi) { const fl = (x) => base * (1 - (x / pi - 1)); k[d] = inv.map((b) => ({ t: b.t, o: fl(b.o), h: fl(b.l), l: fl(b.h), c: fl(b.c), v: b.v })); }
  }
  const bars = {};
  for (const s of Object.keys(min)) bars[s] = Object.keys(min[s]).sort().map((d) => toDaily(d, min[s][d]));
  const idx = bars.KOSPI || [];
  delete bars.KOSPI;
  return { bars, idx, min, trendRows: daily.IDX || [] }; // 계산 준비(prepareData)는 시험대가 고른 계산 코드로 해요(사본 시험 때문에)
}

// ---- 일봉(2017년~) ----
async function yahoo(ticker) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?period1=1483228800&period2=${Math.floor(Date.now() / 1000)}&interval=1d`;
  const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
  const x = r.ok ? ((await r.json()).chart.result || [])[0] : null;
  if (!x || !x.timestamp) return [];
  const q = x.indicators.quote[0];
  return x.timestamp.map((t, i) => ({ date: ymd(new Date((t + 32400) * 1000)), open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i], volume: q.volume[i] }))
    .filter((b) => b.open && b.high && b.low && b.close && b.volume > 0)
    .map((b) => Object.assign(b, { high: Math.max(b.high, b.open, b.close), low: Math.min(b.low, b.open, b.close) }));
}

// wide=true면 넓은 후보까지 받아요. 3일 지나면 새로 받아요.
export async function loadDailyBars({ wide, offline } = {}) {
  const url = new URL('daily.json', LAB_DIR);
  const cache = readJson(url, { at: 0, bars: {}, missing: [] });
  const want = [...new Set(FIXED_UNIVERSE.map((u) => u.symbol).concat([INVERSE_ETF.symbol], wide ? POOL : []))];
  const stale = Date.now() - cache.at > 3 * 86400e3;
  const need = stale && !offline ? want.concat(['IDX']) : want.filter((s) => !cache.bars[s] && !cache.missing.includes(s)).concat(cache.bars.IDX ? [] : ['IDX']);
  if (need.length && !offline) {
    say(`야후 일봉 ${need.length}개를 받는 중…(1~2분)`);
    if (stale) cache.missing = [];
    for (const s of need) {
      let rows = s === 'IDX' ? await yahoo('069500.KS') : await yahoo(s + '.KS');
      if (s !== 'IDX' && rows.length < 30) rows = await yahoo(s + '.KQ');
      if (rows.length >= 30) cache.bars[s] = rows; else if (!cache.missing.includes(s)) cache.missing.push(s);
      await new Promise((r) => setTimeout(r, 200));
    }
    if (stale) cache.at = Date.now();
    writeJson(url, cache);
  }
  if (!cache.bars.IDX) throw new Error('지수 일봉을 받지 못했어요(인터넷 연결 확인).');
  return cache;
}
