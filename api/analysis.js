// /api/analysis.js
// 종목분석 화면에서 필요한 시세+차트+뉴스를 한 번의 요청으로 모두 가져옵니다.
// 기존에는 브라우저가 /api/kis-quote(-overseas), /api/kis-chart, /api/finnhub-news를
// 동시에 따로따로 호출했는데, 이렇게 하면 각 서버 함수가 독립적으로 실행되며 각자
// 한국투자증권 토큰을 발급받으려다 서로 경쟁하는 문제가 있었습니다.
// 이 함수는 하나의 실행 안에서 토큰을 한 번만 받아 시세 → 차트를 순서대로 조회하므로
// 그 경쟁이 원천적으로 사라집니다. 해외 종목의 경우 시세 조회에서 찾은 거래소(NAS/NYS/AMS)를
// 차트 조회에서도 그대로 재사용해서 불필요한 중복 조회도 줄입니다.
// 뉴스(Finnhub)는 한국투자증권과 무관한 별개 서비스라 시세/차트와 병렬로 호출해도 안전합니다.

import { fetchT } from './_time.js'; // 기다리는 한도가 있는 fetch
import { getKisToken, kisHeaders, num, KIS_BASE, fetchKisJson, fetchKrName } from './_kis.js';
import { universeName } from './_universe.js';
import { scoreNewsSentiment } from './_sentiment.js';
import { kvReady, kvMGetJson, kvCommand } from './_kv.js';
import { TOSS_META_KEY } from './_minute-data.js';
import { SIGNALS_KEY, SIGNAL_ONE_PREFIX, DART_MAP_KEY, buildOneSignal, fetchInvestorFlow, fetchKisNews, flowTone } from './_signals.js';

// 여러 API를 순서대로 호출하다 보니 기본 실행시간 제한(10초)을 넘을 수 있어 여유를 둡니다.
export const config = { maxDuration: 60 };

const EXCHANGES = ['NAS', 'NYS', 'AMS'];
const PRDT_TYPE_CD = { NAS: '512', NYS: '513', AMS: '529' };

/* ---------------- 국내 ---------------- */

async function fetchDomesticQuote(token, symbol) {
  const url = `${KIS_BASE}/uapi/domestic-stock/v1/quotations/inquire-price?FID_COND_MRKT_DIV_CODE=J&FID_INPUT_ISCD=${symbol}`;
  const data = await fetchKisJson(url, kisHeaders(token, 'FHKST01010100'));
  if (!data || !data.output) return null;
  const o = data.output;
  return {
    symbol,
    market: 'KR',
    exchange: null,
    // 현재가 조회는 이름을 비워 주는 종목이 있어요(예: SK스퀘어) → 50종목 목록 → 상품 기본 조회 순서로 채워요.
    name: o.hts_kor_isnm || universeName(symbol) || (await fetchKrName(token, symbol)),
    price: num(o.stck_prpr),
    change: num(o.prdy_vrss),
    changePct: num(o.prdy_ctrt),
    prevClose: o.stck_prpr && o.prdy_vrss !== undefined ? num(o.stck_prpr) - num(o.prdy_vrss) : null,
    per: o.per && o.per !== '0.00' ? num(o.per) : null,
    pbr: o.pbr && o.pbr !== '0.00' ? num(o.pbr) : null,
    eps: o.eps && o.eps !== '0' ? num(o.eps) : null,
    high52: num(o.w52_hgpr),
    low52: num(o.w52_lwpr),
    marketCapEok: num(o.hts_avls),
    marketCapUsd: null
  };
}

function todayYYYYMMDD() {
  const d = new Date();
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}
function ymdMinus(days) {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`;
}

async function fetchDomesticChart(token, symbol) {
  const url =
    `${KIS_BASE}/uapi/domestic-stock/v1/quotations/inquire-daily-itemchartprice` +
    `?FID_COND_MRKT_DIV_CODE=J&FID_INPUT_ISCD=${symbol}` +
    `&FID_INPUT_DATE_1=${ymdMinus(180)}&FID_INPUT_DATE_2=${todayYYYYMMDD()}` +
    `&FID_PERIOD_DIV_CODE=D&FID_ORG_ADJ_PRC=0`;
  const data = await fetchKisJson(url, kisHeaders(token, 'FHKST03010100'));
  if (!data || !Array.isArray(data.output2)) return [];
  return data.output2
    .filter((row) => row.stck_bsop_date)
    .map((row) => ({
      date: row.stck_bsop_date,
      open: num(row.stck_oprc), high: num(row.stck_hgpr), low: num(row.stck_lwpr),
      close: num(row.stck_clpr), volume: num(row.acml_vol)
    }))
    .reverse();
}

/* ---------------- 해외 ---------------- */

async function fetchOverseasQuote(token, symbol) {
  for (const excd of EXCHANGES) {
    const url = `${KIS_BASE}/uapi/overseas-price/v1/quotations/price-detail?AUTH=&EXCD=${excd}&SYMB=${symbol}`;
    const data = await fetchKisJson(url, kisHeaders(token, 'HHDFS76200200'));
    if (data && data.output) return { excd, output: data.output };
  }
  return null;
}

async function fetchOverseasFundamentals(token, excd, symbol) {
  try {
    const typeCd = PRDT_TYPE_CD[excd];
    if (!typeCd) return null;
    const url = `${KIS_BASE}/uapi/overseas-price/v1/quotations/search-info?PRDT_TYPE_CD=${typeCd}&PDNO=${symbol}`;
    const data = await fetchKisJson(url, kisHeaders(token, 'CTPF1702R'));
    return data && data.output ? data.output : null;
  } catch (e) {
    console.error('analysis.js search-info error:', e);
    return null;
  }
}

async function fetchOverseasChart(token, excd, symbol) {
  const url = `${KIS_BASE}/uapi/overseas-price/v1/quotations/dailyprice?AUTH=&EXCD=${excd}&SYMB=${symbol}&GUBN=0&BYMD=&MODP=1`;
  const data = await fetchKisJson(url, kisHeaders(token, 'HHDFS76240000'));
  if (!data || !Array.isArray(data.output2)) return [];
  return data.output2
    .filter((row) => row.xymd)
    .map((row) => ({
      date: row.xymd, open: num(row.open), high: num(row.high), low: num(row.low),
      close: num(row.clos), volume: num(row.tvol)
    }))
    .reverse();
}

/* ---------------- 뉴스 (Finnhub, KIS와 무관) ---------------- */

function toFinnhubSymbol(symbol, market) {
  return market === 'KR' ? `${symbol}.KS` : symbol.toUpperCase();
}
function fmtDate(d) {
  return d.toISOString().slice(0, 10);
}
async function fetchNewsArticles(symbol, market, apiKey) {
  if (!apiKey) return [];
  try {
    const fhSymbol = toFinnhubSymbol(symbol, market);
    const to = new Date();
    const from = new Date();
    from.setDate(from.getDate() - 14);
    const url =
      `https://finnhub.io/api/v1/company-news?symbol=${encodeURIComponent(fhSymbol)}` +
      `&from=${fmtDate(from)}&to=${fmtDate(to)}&token=${apiKey}`;
    const r = await fetchT(url);
    if (!r.ok) return [];
    const data = await r.json();
    if (!Array.isArray(data)) return [];
    return data.slice(0, 10).map((a) => ({
      headline: a.headline, summary: a.summary || '', url: a.url,
      source: a.source, datetime: a.datetime ? a.datetime * 1000 : null
    }));
  } catch (e) {
    console.error('analysis.js news error:', e);
    return [];
  }
}

/* ---------------- 알면 좋은 정보(insights) ---------------- */
// 국내: 외국인·기관 매매, 뉴스·공시 호재/악재와 이유, 위험 공시, 투자 유의(토스), 업종, 52주 위치, 거래량.
// 자동매매가 30분마다 모아 둔 값(50종목)이 60분 안이면 그걸 쓰고, 아니면 지금 받아 30분 보관해요(AI 비용 절약).
function chartFacts(quote, rows) {
  const out = {};
  if (quote && quote.price && quote.high52 && quote.low52 && quote.high52 > quote.low52) {
    out.pos52 = Math.round(((quote.price - quote.low52) / (quote.high52 - quote.low52)) * 100); // 0=52주 최저, 100=최고
  }
  const vols = (rows || []).map((r) => r.volume).filter((v) => typeof v === 'number' && v > 0);
  if (vols.length >= 21) {
    const last = vols[vols.length - 1];
    const avg = vols.slice(-21, -1).reduce((s, v) => s + v, 0) / 20;
    if (avg > 0) out.volRatio = Math.round((last / avg) * 10) / 10; // 오늘 거래량 ÷ 20일 평균
  }
  return out;
}
async function krInsights(token, symbol, quote, newsP) {
  const out = { inUniverse: !!universeName(symbol), signal: null, flow: null, warnings: [], sectors: [] };
  const oneKey = SIGNAL_ONE_PREFIX + symbol;
  let got = {};
  if (kvReady()) got = (await kvMGetJson([SIGNALS_KEY, oneKey, DART_MAP_KEY, TOSS_META_KEY])) || {};
  const meta = got[TOSS_META_KEY] || null;
  if (meta) {
    out.warnings = (meta.warnings && meta.warnings[symbol]) || [];
    out.sectors = (meta.sectorOf && meta.sectorOf[symbol]) || [];
  }
  const now = Date.now();
  const st = got[SIGNALS_KEY];
  const shared = st && st.bySymbol && st.bySymbol[symbol];
  const cached = got[oneKey];
  if (shared && shared.scoredAt && now - (st.updatedAt || 0) <= 60 * 60000) {
    out.signal = {
      at: shared.scoredAt, score: shared.score || 0, reason: shared.reason || '', items: shared.items || [],
      risk: (shared.items || []).filter((x) => x.tag === 'risk').map((x) => ({ t: x.t, at: x.at, url: x.url })),
      goodDisclosures: (shared.items || []).filter((x) => x.tag === 'good').map((x) => ({ t: x.t, at: x.at, url: x.url })),
      news: (shared.items || []).filter((x) => x.k === 'news')
    };
    out.flow = shared.flow || null;
  } else if (cached && now - (cached.at || 0) <= 30 * 60000) {
    out.signal = cached;
    out.flow = cached.flow || null;
  } else {
    // 뉴스·수급·공시를 동시에 받고(buildOneSignal 안에서), 뉴스는 위에서 이미 받기 시작한 것을 같이 써요.
    const corpCode = got[DART_MAP_KEY] ? got[DART_MAP_KEY][symbol] : null;
    const one = await buildOneSignal(token, symbol, quote && quote.name, {
      news: newsP || undefined, dartKey: process.env.DART_API_KEY, corpCode, changePct: quote ? quote.changePct : undefined
    });
    out.signal = one;
    out.flow = one.flow || null;
    if (kvReady()) await kvCommand(['SET', oneKey, JSON.stringify(one), 'EX', '1800']); // 30분 뒤 저절로 지워져요
  }
  if (!out.flow) out.flow = await fetchInvestorFlow(token, symbol);
  out.flowTone = flowTone(out.flow);
  if (out.signal) delete out.signal.flow; // flow는 위에 한 번만
  return out;
}
// 해외: 다음 실적 발표일(Finnhub)
async function usEarningsDate(symbol, apiKey) {
  if (!apiKey) return null;
  try {
    const from = new Date();
    const to = new Date(Date.now() + 100 * 86400000);
    const url = `https://finnhub.io/api/v1/calendar/earnings?symbol=${encodeURIComponent(symbol)}&from=${fmtDate(from)}&to=${fmtDate(to)}&token=${apiKey}`;
    const r = await fetchT(url);
    if (!r.ok) return null;
    const data = await r.json();
    const list = (data && Array.isArray(data.earningsCalendar) ? data.earningsCalendar : []).filter((x) => x.date).sort((a, b) => a.date.localeCompare(b.date));
    return list.length ? { date: list[0].date, hour: list[0].hour || null, epsEstimate: list[0].epsEstimate ?? null } : null;
  } catch (e) {
    return null;
  }
}

/* ---------------- Handler ---------------- */

export default async function handler(req, res) {
  const rawSymbol = (req.query.symbol || '').trim();
  const isKR = /^\d{6}$/.test(rawSymbol);
  const symbol = isKR ? rawSymbol : rawSymbol.toUpperCase();

  if (!symbol) {
    res.status(400).json({ error: '종목 코드가 필요합니다.' });
    return;
  }
  if (!process.env.KIS_APP_KEY || !process.env.KIS_APP_SECRET) {
    res.status(500).json({ error: 'KIS_APP_KEY / KIS_APP_SECRET이 설정되지 않았습니다. Vercel 환경변수를 확인해주세요.' });
    return;
  }

  try {
    const token = await getKisToken();
    const newsPromise = fetchNewsArticles(symbol, isKR ? 'KR' : 'US', process.env.FINNHUB_API_KEY);
    // 속도: 서로 기다릴 필요 없는 일은 처음부터 같이 시작해요.
    //   국내: 한투 뉴스 제목 → (기사 채점 AI)  ‖  시세 → (알면 좋은 정보 + 시그널 AI)  ‖  차트
    //   예전엔 시세·차트 → 시그널 AI → 기사 채점 AI 순서로 차례차례라 3~7초 걸렸어요.
    const kisNewsP = isKR ? fetchKisNews(token, symbol) : null;
    const articlesP = Promise.all([newsPromise, kisNewsP]).then(([fh, kn]) => {
      // 국내 종목은 Finnhub 기사가 거의 없어서, 한국투자증권 뉴스 제목으로 채워요(원문 링크는 없어요)
      if ((fh && fh.length) || !kn || !kn.length) return fh || [];
      return kn.slice(0, 10).map((x) => ({ headline: x.t, summary: '', url: x.url || null, source: x.src || '', datetime: x.at || null }));
    });
    // 이슈 탭에서 쓰는 것과 같은 방식(기사 목록을 한 번에 Claude로 채점)으로 긍정/부정을 매깁니다.
    // 종목이 이미 정해져 있으니 티커 추출은 생략해서(tickers:false) 프롬프트를 짧게 유지합니다.
    const scoredP = articlesP.then(async (articles) => {
      const scores = articles.length ? await scoreNewsSentiment(articles, { tickers: false, context: `${symbol} 종목 관련` }) : [];
      return articles.map((a, i) => ({ ...a, sentimentScore: scores[i] ? scores[i].score : 0 }));
    }).catch((e) => { console.error("analysis.js sentiment error:", e); return []; });
    let insightsP = null;

    let quote = null;
    let chartRows = [];
    let exchange = null;

    if (isKR) {
      // 토큰은 이미 발급받았으므로(같은 실행 안에서 캐시됨) 시세/차트를 동시에 조회해도 안전합니다.
      const quoteP = fetchDomesticQuote(token, symbol);
      // 알면 좋은 정보는 시세(이름·등락률)만 있으면 바로 시작해요 — 차트를 기다리지 않아요. 실패해도 시세·차트는 그대로 보여요.
      insightsP = quoteP.then((q) => (q ? krInsights(token, symbol, q, kisNewsP) : {}))
        .catch((e) => { console.error('analysis.js insights error:', e); return {}; });
      const [q, c] = await Promise.all([quoteP, fetchDomesticChart(token, symbol)]);
      quote = q;
      chartRows = c;
    } else {
      insightsP = usEarningsDate(symbol, process.env.FINNHUB_API_KEY).then((earnings) => ({ earnings })).catch(() => ({}));
      const found = await fetchOverseasQuote(token, symbol);
      if (found) {
        exchange = found.excd;
        const o = found.output;
        const price = num(o.last);
        const prevClose = num(o.base);
        let change = num(o.diff);
        let changePct = num(o.rate);
        if ((change === null || change === undefined) && price !== null && prevClose !== null) {
          change = price - prevClose;
        }
        if ((changePct === null || changePct === undefined) && change !== null && prevClose) {
          changePct = (change / prevClose) * 100;
        }
        let per = o.per ? num(o.per) : null;
        let pbr = o.pbr ? num(o.pbr) : null;
        let eps = o.eps ? num(o.eps) : null;
        if (per === null && pbr === null && eps === null) {
          const fund = await fetchOverseasFundamentals(token, exchange, symbol);
          if (fund) {
            per = fund.per ? num(fund.per) : null;
            pbr = fund.pbr ? num(fund.pbr) : null;
            eps = fund.eps ? num(fund.eps) : null;
          }
        }
        quote = {
          symbol, market: 'US', exchange,
          name: o.name || o.e_name || null,
          price, change, changePct, prevClose, per, pbr, eps,
          high52: num(o.h52p), low52: num(o.l52p),
          marketCapEok: null,
          marketCapUsd: o.tomv ? num(o.tomv) : null
        };
        chartRows = await fetchOverseasChart(token, exchange, symbol);
      }
    }

    if (!quote) {
      res.status(404).json({ error: '해당 종목의 데이터를 찾을 수 없습니다.' });
      return;
    }

    // 두 AI(시그널·기사 채점)가 동시에 돌고 있어요 — 둘 다 끝나기를 기다려요.
    const [scoredArticles, extra] = await Promise.all([scoredP, insightsP || Promise.resolve({})]);
    const insights = Object.assign(chartFacts(quote, chartRows), extra || {});

    res.status(200).json({
      symbol,
      market: isKR ? 'KR' : 'US',
      quote,
      chart: { symbol, market: isKR ? 'KR' : 'US', exchange, rows: chartRows },
      news: { symbol, market: isKR ? 'KR' : 'US', articles: scoredArticles },
      insights
    });
  } catch (e) {
    console.error('analysis.js error:', e);
    if (e.message === 'NO_KEYS') {
      res.status(500).json({ error: 'KIS_APP_KEY / KIS_APP_SECRET이 설정되지 않았습니다.' });
    } else {
      res.status(500).json({ error: '서버 오류가 발생했습니다.' });
    }
  }
}
