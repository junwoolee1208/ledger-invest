// /api/_daily.js
// 하루 요약: 장이 끝나면 오늘 손익·시장·중요한 뉴스·시그널 성적·고장·다가오는 일정을 한 번에 정리해요(AI 안 씀).
// _로 시작해서 Vercel 함수 개수에 안 잡혀요. 자료 모으기는 auto-trade-status.js(action=daily-close)가 하고 여기는 정리만 해요.

export const DAILY_KEY = 'daily:summary'; // { last, earnings, sentDay, list: 최근 10일 }

const won = (v) => (v >= 0 ? '+' : '') + Math.round(v).toLocaleString('ko-KR') + '원';
const pct = (v) => (v >= 0 ? '+' : '') + v.toFixed(1) + '%';

// trades: 오늘 매매, isSell: 파는 기록인지, held: 보유 주식 [{name, pnl}] , indexRows: 코스피200 일봉, watch: newswatch:v2
export function buildSummary({ date, now, trades, isSell, names, held, indexRows, watch, score, health, events }) {
  const by = {};
  (trades || []).filter((e) => e.date === date && (e.market || 'KR') === 'KR').forEach((e) => {
    const s = by[e.strategy] = by[e.strategy] || { id: e.strategy, name: names[e.strategy] || e.strategy, pnl: 0, buys: 0, sells: 0, wins: 0 };
    if (e.side === 'BUY') { if (!e.add) s.buys++; } else if (isSell(e.side)) { s.pnl += e.pnlAmount || 0; if (!e.partial) { s.sells++; if ((e.pnlAmount || 0) > 0) s.wins++; } }
  });
  const strategies = Object.values(by).map((s) => Object.assign(s, { pnl: Math.round(s.pnl) })).sort((a, b) => b.pnl - a.pnl);
  const ymd = date.replace(/-/g, ''), i = (indexRows || []).findIndex((r) => r.date === ymd);
  const index = i > 0 ? Math.round((indexRows[i].close / indexRows[i - 1].close - 1) * 1000) / 10 : null;
  const w = watch || {};
  const day = (ms) => new Date(ms + 9 * 3600 * 1000).toISOString().slice(0, 10);
  const news = (w.items || []).filter((x) => x.top && day(x.at) === date).slice(0, 3).map((x) => ({ title: x.title, text: x.sum }));
  const g = score && score.groups ? score.groups.good.by[1] : null;
  return {
    date, at: now, index, strategies,
    pnl: strategies.reduce((s, x) => s + x.pnl, 0), buys: strategies.reduce((s, x) => s + x.buys, 0), sells: strategies.reduce((s, x) => s + x.sells, 0), wins: strategies.reduce((s, x) => s + x.wins, 0),
    held: { n: held.length, pnl: Math.round(held.reduce((s, x) => s + (x.pnl || 0), 0)) },
    news,
    signal: g && g.n ? { n: g.n, hit: g.hit } : null,
    broken: ((health && health.items) || []).filter((x) => x.status === 'bad').map((x) => x.name),
    events: (events || []).slice(0, 4).map((e) => ({ id: e.id, at: e.at, when: e.when, name: e.name }))
  };
}

// 텔레그램으로 보낼 글
export function summaryText(s) {
  const L = [`📋 ${Number(s.date.slice(5, 7))}/${Number(s.date.slice(8))} 하루 요약`, ''];
  L.push(`💰 오늘 손익 ${won(s.pnl)} (산 것 ${s.buys}번, 판 것 ${s.sells}번` + (s.sells ? ` 중 이익 ${s.wins}번)` : ')'));
  s.strategies.filter((x) => x.sells).forEach((x) => L.push(`  · ${x.name} ${won(x.pnl)}`));
  if (s.held.n) L.push(`📦 들고 있는 주식 ${s.held.n}개 (지금 팔면 ${won(s.held.pnl)})`);
  if (s.index !== null) L.push(`📈 코스피200 ${pct(s.index)}`);
  if (s.news.length) { L.push('', '📰 중요한 뉴스'); s.news.forEach((n) => L.push(`  · ${n.title}`)); }
  if (s.broken.length) L.push('', '🔴 고장: ' + s.broken.join(', '));
  if (s.events.length) { L.push('', '📅 다가오는 일정'); s.events.forEach((e) => L.push(`  · ${e.when} ${e.name}`)); }
  L.push('', '가상 매매 결과예요.');
  return L.join('\n');
}
