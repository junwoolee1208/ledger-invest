// 미국 강한 종목 따라가기(api/_usstrong.js)를 과거 기록으로 다시 시험하고, 해마다의 후보 80개를 만들어요.
//   node tools/us-strong-test.mjs          시험(처음엔 가격을 받느라 1~2분, 그 뒤엔 하루 동안 저장한 걸 써요)
//   node tools/us-strong-test.mjs --pool   후보 목록 api/_usstrong-pool.js 다시 만들기(해마다 1월에)
// 후보: S&P500 + 거래가 많았던 종목(한때 크고 지금은 떨어진 회사도 일부러 넣음) + 야후 "거래 많은 종목". 해마다 "그 전해 거래대금 상위 80개"만 골라요.
// 한계: 상장폐지된 회사 일부는 가격을 구할 수 없어서 실제보다 조금 좋게 나올 수 있어요.
import fs from 'node:fs';
import { DEFAULT_COSTS } from '../api/_costs.js';
import { volOf } from '../api/_usindex.js';
import { US_STRONG_RULE, applyUsStrong, planUsStrong, strongPicks } from '../api/_usstrong.js';
import { NAMES } from './lab/us-names.mjs';

const UA = { headers: { 'User-Agent': 'Mozilla/5.0' } }, DIR = new URL('./.lab-data/', import.meta.url), FILE = new URL('us-strong.json', DIR);
const EXTRA = `TSLA PLTR SHOP BABA JD PDD BIDU NIO XPEV LI RIVN LCID PLUG ENPH SEDG FSLR BNTX NVAX MRNA BIIB TSM ASML ARM NOK BB VALE BHP RIG CLF AA NEM GOLD HOOD COIN SQ XYZ SNAP PINS SPOT ROKU ZM PTON SNOW NET DDOG MDB OKTA TWLO DOCU TDOC FSLY AFRM UPST SOFI RBLX DKNG U AI IONQ MSTR MARA RIOT CVNA CHWY W ETSY BYND TLRY CGC ACB GME AMC BBBY KSS M GPRO GRPN SIRI TEVA BHC VTRS SHLD HTZ SPCE OPEN Z LUV AAL SMCI CRWV NBIS SNDK RKLB ALAB CRDO IREN NU ASTS WBD PARA LYFT UBER ABNB PANW CRWD NOW SE MELI CAR S`.split(' ');
const EXCD = { NYQ: 'NYS', NMS: 'NAS', NGM: 'NAS', NCM: 'NAS', PCX: 'AMS', ASE: 'AMS' };

async function load() {
  if (fs.existsSync(FILE) && Date.now() - fs.statSync(FILE).mtimeMs < 86400000) return JSON.parse(fs.readFileSync(FILE, 'utf8'));
  const csv = await (await fetch('https://raw.githubusercontent.com/datasets/s-and-p-500-companies/main/data/constituents.csv')).text();
  const sp = csv.split('\n').slice(1).map((l) => l.split(',')[0].trim().replace('.', '-')).filter(Boolean), act = [];
  for (const st of [0, 250]) {
    const r = await fetch(`https://query1.finance.yahoo.com/v1/finance/screener/predefined/saved?scrIds=most_actives&count=250&start=${st}`, UA);
    if (r.ok) act.push(...(await r.json()).finance.result[0].quotes.filter((q) => q.quoteType === 'EQUITY' && ['NYQ', 'NMS', 'NGM', 'NCM', 'ASE'].includes(q.exchange)).map((q) => q.symbol));
  }
  const all = [...new Set(['QQQ', 'SPY', ...sp, ...EXTRA, ...act])], out = {}, miss = [];
  console.log(`가격 받기: ${all.length}종목 (S&P500 ${sp.length}, 거래 많은 종목 ${act.length})`);
  const one = async (s) => {
    for (let k = 0; k < 3; k++) {
      try {
        const r = await fetch(`https://query1.finance.yahoo.com/v8/finance/chart/${s}?period1=1230768000&period2=${Math.floor(Date.now() / 1000)}&interval=1d`, UA);
        if (r.status === 404) break;
        if (!r.ok) throw new Error(r.status);
        const j = (await r.json()).chart.result[0], q = j.indicators.quote[0], a = j.indicators.adjclose[0].adjclose, n = (v) => +v.toPrecision(7);
        out[s] = { ex: j.meta.exchangeName, bars: j.timestamp.map((t, i) => (q.open[i] > 0 && a[i] > 0 ? [new Date(t * 1000).toISOString().slice(0, 10), n(q.open[i] * a[i] / q.close[i]), n(a[i]), Math.round(q.volume[i] * q.close[i] / 1e4) / 100] : null)).filter(Boolean) };
        return;
      } catch (e) { await new Promise((r) => setTimeout(r, 800 * (k + 1))); }
    }
    miss.push(s);
  };
  await Promise.all(Array.from({ length: 12 }, async () => { while (all.length) await one(all.shift()); }));
  console.log('못 받은 종목:', miss.join(' ') || '없음');
  fs.mkdirSync(DIR, { recursive: true }); fs.writeFileSync(FILE, JSON.stringify(out));
  return out;
}
const J = await load(), D = J.SPY.bars.map((b) => b[0]), N = D.length, IX = new Map(D.map((d, i) => [d, i])), P = {};
for (const s in J) { const o = { o: new Float64Array(N), c: new Float64Array(N), v: new Float64Array(N) }; for (const b of J[s].bars) { const i = IX.get(b[0]); if (i !== undefined) { o.o[i] = b[1]; o.c[i] = b[2]; o.v[i] = b[3]; } } P[s] = o; }
const at = (d) => { const i = D.findIndex((x) => x >= d); return i < 0 ? N : i; };
// 그 전해 하루 평균 거래대금(백만 달러) 순서. 같은 회사가 두 번 들어가지 않게 GOOG는 빼고, 한투에서 기호가 다른 BRK-B 같은 종목도 빼요.
const ranked = (y) => { const a = at(`${y - 1}-01-01`), b = at(`${y}-01-01`); return Object.keys(P).filter((s) => s !== 'SPY' && s !== 'QQQ' && s !== 'GOOG' && !s.includes('-')).map((s) => { let t = 0, n = 0; for (let i = a; i < b; i++) if (P[s].v[i]) { t += P[s].v[i]; n++; } return [s, n > 100 ? t / n : 0]; }).filter((x) => x[1]).sort((x, y2) => y2[1] - x[1]); };

if (process.argv.includes('--pool')) {
  const now = new Date().getFullYear(), years = [now, now + 1], miss = new Set();
  const text = years.map((y) => `  ${y}: [\n${ranked(y).slice(0, US_STRONG_RULE.pool).map(([s]) => { if (!NAMES[s]) miss.add(s); return `    ['${s}', '${EXCD[J[s].ex] || 'NAS'}', '${NAMES[s] || s}']`; }).join(',\n')}\n  ]`).join(',\n');
  fs.writeFileSync(new URL('../api/_usstrong-pool.js', import.meta.url), `// 자동으로 만든 파일이에요(node tools/us-strong-test.mjs --pool, ${D[N - 1]}까지의 기록). 직접 고치지 마세요.\n// 해마다 "그 전해 거래대금 상위 ${US_STRONG_RULE.pool}개" [종목, 거래소, 이름]. 해마다 1월에 다시 만들어요.\nexport const US_STRONG_POOL = {\n${text}\n};\n`);
  console.log('저장했어요:', years.join(', '), miss.size ? '\n이름이 없는 종목(tools/lab/us-names.mjs에 더하기): ' + [...miss].join(' ') : '');
  process.exit(0);
}

const MD = D.map(() => 1); for (let i = 1; i < N; i++) MD[i] = D[i].slice(5, 7) === D[i - 1].slice(5, 7) ? MD[i - 1] + 1 : 1;
const U = {}; const poolOf = (y, k) => (U[y] = U[y] || ranked(y).map((x) => x[0])).slice(0, k);
const FX = 1300, C = DEFAULT_COSTS; // 양도세 공제 250만원을 달러로 바꿀 때만 쓰는 환율
const tax = (gain) => Math.max(0, gain - C.overseasTax.deductionKrw / FX) * C.overseasTax.ratePct / 100;
// off: 달마다 몇 번째 거래일에 바꾸는지(1이 실제). opt: { look, n, k, rnd } 숫자를 바꿔 볼 때
function run(from, to, off = 1, opt = {}) {
  const i0 = Math.max(at(from), 260), i1 = Math.min(at(to), N), k = opt.k || US_STRONG_RULE.pool, look = opt.look || US_STRONG_RULE.lookDays, curve = [];
  let pos = {}, cash = 3000, gain = 0, todo = null, n = 0, last = {};
  const px = (i, f) => { const o = {}; Object.keys(pos).concat((todo || []).map((p) => p.symbol)).forEach((s) => { const v = P[s][f][i]; if (v) last[s] = v; o[s] = v || last[s]; }); return o; };
  for (let i = i0; i < i1; i++) {
    if (i > i0 && D[i].slice(0, 4) !== D[i - 1].slice(0, 4)) { cash -= tax(gain); gain = 0; }
    if (todo) {
      const p = px(i, 'o'), plan = planUsStrong(pos, cash, todo, p);
      if (plan) { const r = applyUsStrong(pos, cash, plan, todo, p, C, { date: D[i] }); pos = r.positions; cash = r.cash; n += r.actions.length; gain += r.actions.reduce((s, a) => s + (a.pnlAmount || 0), 0); }
      todo = null;
    }
    const p = px(i, 'c'); curve.push(cash + Object.keys(pos).reduce((s, x) => s + pos[x].qty * p[x], 0));
    if (i === i0 || MD[i + 1] === off) { // 다음 날 시가에 사요(어제 종가까지만 보고 정하는 실제와 같아요)
      const L = poolOf(+D[Math.min(i + 1, N - 1)].slice(0, 4), k).filter((s) => P[s].c[i] && P[s].c[i - look]).map((s) => ({ symbol: s, name: s, ret: opt.rnd ? opt.rnd() : P[s].c[i] / P[s].c[i - look] - 1, vol: volOf(Array.from(P[s].c.slice(i - 20, i + 1))) }));
      todo = strongPicks(L);
      if (opt.n) { const top = L.filter((x) => x.vol > 0).sort((a, b) => b.ret - a.ret).slice(0, opt.n), z = top.reduce((s, x) => s + 1 / x.vol, 0); todo = top.map((x) => ({ ...x, weight: 1 / x.vol / z })); }
    }
  }
  const lastP = px(i1 - 1, 'c'), un = Object.keys(pos).reduce((s, x) => s + pos[x].qty * lastP[x] * 0.998 - pos[x].costBasis, 0);
  curve[curve.length - 1] -= tax(gain + un);
  return Object.assign(stat(curve), { perYear: n / (curve.length / 252), pos });
}
function stat(c) { let p = 0, d = 0; for (const x of c) { p = Math.max(p, x); d = Math.min(d, x / p - 1); } return { cagr: ((c.at(-1) / 3000) ** (252 / c.length) - 1) * 100, dd: d * 100, total: (c.at(-1) / 3000 - 1) * 100 }; }
function hold(from, to) { const i0 = Math.max(at(from), 260), i1 = Math.min(at(to), N), c = []; for (let i = i0; i < i1; i++) c.push(3000 * 0.998 * P.QQQ.c[i] / P.QQQ.c[i0]); c[c.length - 1] -= tax(c.at(-1) - 3000); return stat(c); }
const f = (r) => `${r.cagr.toFixed(1).padStart(6)}%(${r.dd.toFixed(0)}%)`;
const avg = (a, b, o) => { const r = [1, 5, 9, 13, 17].map((k) => run(a, b, k, o)), m = (k) => r.reduce((s, x) => s + x[k], 0) / r.length; return { cagr: m('cagr'), dd: m('dd'), perYear: m('perYear'), total: m('total'), lo: Math.min(...r.map((x) => x.cagr)), hi: Math.max(...r.map((x) => x.cagr)) }; };
const END = D[N - 40]; // 최근 40거래일은 따로 봐요
console.log(`\n해마다 수익(괄호는 가장 크게 빠진 폭), 달러, 수수료·환전·세금 뺀 값. 바꾸는 날 5가지의 평균\n기간            이 전략            나스닥100 보유`);
for (const [a, b] of [['2010', '2014'], ['2014', '2018'], ['2018', '2022'], ['2022', '2023'], ['2023', END], ['2010', '2018'], ['2018', END]]) { const r = avg(a, b); console.log(`${a}~${b}`.padEnd(16), f(r), `[${r.lo.toFixed(0)}~${r.hi.toFixed(0)}]`, f(hold(a, b)), `1년 매매 ${r.perYear.toFixed(0)}번`); }
{ const r = avg(END, '2099'); console.log(`최근 40거래일(기간 수익): 전략 ${r.total.toFixed(1)}% · 나스닥100 ${hold(END, '2099').total.toFixed(1)}%`); }
if (!process.argv.includes('--quick')) {
  console.log('\n숫자를 바꿔 보면(2010~17 / 2018~)');
  for (const o of [{ look: 189 }, { look: 126 }, { n: 7 }, { n: 15 }, { k: 50 }, { k: 120 }]) console.log(JSON.stringify(o).padEnd(14), f(avg('2010', '2018', o)), f(avg('2018', END, o)));
  let x = 7; const rnd = () => { x = (x * 1103515245 + 12345) % 2147483648; return x / 2147483648; };
  for (const [a, b] of [['2010', '2018'], ['2018', END]]) { const r = Array.from({ length: 60 }, (_, k) => run(a, b, [1, 5, 9, 13, 17][k % 5], { rnd }).cagr).sort((p, q) => p - q); console.log(`무작위 10종목 60번 ${a}~: 중간 ${r[30].toFixed(1)}% · 상위 10% ${r[54].toFixed(1)}% · 최고 ${r[59].toFixed(1)}%`); }
}
