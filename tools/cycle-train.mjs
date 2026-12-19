// 진화형 "사이클 지도"의 칸별 성적표(api/_cycle-table.js)를 새로 만들어요. 해마다 1월에 한 번: node tools/cycle-train.mjs
// 야후 파이낸스의 공개 일봉(2018년~)만 읽어요. 키가 필요 없고, 우리 정보는 보내지 않아요.
// 왜 따로 받나: 서버 저장소엔 약 14개월 치만 있어서 하락장(2018·2022년) 같은 예전 사이클을 배울 수 없어요.
// 주의: 지금의 큰 회사 50곳을 과거에 적용한 거라(망하거나 작아진 회사가 빠짐) 실제보다 좋게 나오는 면이 있어요.
import fs from 'node:fs';
import { FIXED_UNIVERSE } from '../api/_universe.js';
import { prepareData } from '../api/_strategy-sim.js';
import { trainCells } from '../api/_cycle.js';

async function daily(ticker) {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${ticker}?period1=1514764800&period2=${Math.floor(Date.now() / 1000)}&interval=1d`;
  const r = await fetch(url, { headers: { 'user-agent': 'Mozilla/5.0' } });
  const x = r.ok ? ((await r.json()).chart.result || [])[0] : null;
  if (!x || !x.timestamp) return [];
  const q = x.indicators.quote[0];
  return x.timestamp.map((t, i) => ({ date: new Date((t + 32400) * 1000).toISOString().slice(0, 10).replace(/-/g, ''), open: q.open[i], high: q.high[i], low: q.low[i], close: q.close[i], volume: q.volume[i] }))
    .filter((b) => b.open && b.high && b.low && b.close && b.volume > 0)
    .map((b) => Object.assign(b, { high: Math.max(b.high, b.open, b.close), low: Math.min(b.low, b.open, b.close) }));
}

const bars = {};
for (const { symbol, name } of FIXED_UNIVERSE) {
  let rows = await daily(symbol + '.KS');
  if (rows.length < 30) rows = await daily(symbol + '.KQ');
  if (rows.length < 30) throw new Error(`${name}(${symbol}) 일봉을 받지 못했어요. 표를 바꾸지 않고 멈춰요.`);
  bars[symbol] = rows;
  await new Promise((r) => setTimeout(r, 250));
}
const index = await daily('069500.KS'); // 코스피200 대신 KODEX 200
if (index.length < 1500) throw new Error('지수 일봉이 모자라요. 표를 바꾸지 않고 멈춰요.');
const data = prepareData(bars, index), last = data.allDates[data.allDates.length - 1], years = {};
for (let y = 2020; y <= Number(last.slice(0, 4)) + 1; y++) years[y] = trainCells(data, y + '0101');
fs.writeFileSync(new URL('../api/_cycle-table.js', import.meta.url),
  '// /api/_cycle-table.js — tools/cycle-train.mjs가 만든 파일이에요. 손으로 고치지 마세요.\n' +
  '// 해마다 "그해가 시작되기 전" 기록으로만 만든 칸별 열흘 평균 수익률(%). 칸 = 종목 모양|시장 상황|업종 흐름(S 강함, W 약함)\n' +
  `export const CYCLE_TABLE = ${JSON.stringify({ trainedTo: last, years }, null, 1)};\n`);
console.log(last + '까지로 만들었어요. 좋은 칸 수:', Object.keys(years).map((y) => y + ' ' + Object.keys(years[y]).length).join(', '));
