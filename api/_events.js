// /api/_events.js
// 미리 정해진 경제 일정: 발표 전날 홈과 하루 요약에서 알려줘요. _로 시작해서 Vercel 함수 개수에 안 잡혀요.
// 날짜는 공식 일정표를 그대로 옮긴 거예요(2026-12-11 확인). 해마다 연말에 다음 해 날짜를 더해야 하고, 얼마 안 남으면 기능 점검표가 알려줘요.
//   미국 금리: federalreserve.gov FOMC calendars / 미국 물가·고용: 미국 예산관리국(OMB) 2027년 주요 경제지표 발표일
//   한국 금리: 한국은행 "2027년 금융통화위원회 정기회의 개최 예정일정"(2026-10-29)

const FOMC = ['2027-01-27', '2027-03-17', '2027-04-28', '2027-06-09', '2027-07-28', '2027-09-15', '2027-10-27', '2027-11-17']; // 회의 둘째 날 오후 2시(뉴욕)
const CPI = ['2027-01-13', '2027-02-11', '2027-03-10', '2027-04-13', '2027-05-12', '2027-06-10', '2027-07-14', '2027-08-11', '2027-09-14', '2027-10-14', '2027-11-10', '2027-12-10']; // 오전 8시 30분(뉴욕)
const JOBS = ['2027-01-08', '2027-02-05', '2027-03-05', '2027-04-02', '2027-05-07', '2027-06-04', '2027-07-02', '2027-08-06', '2027-09-03', '2027-10-08', '2027-11-05', '2027-12-03'];
const BOK = ['2027-01-14', '2027-02-25', '2027-04-09', '2027-05-27', '2027-07-15', '2027-08-26', '2027-10-15', '2027-11-25']; // 오전 10시쯤(서울)

// 50종목(반도체·AI·2차전지)과 같이 움직이는 미국 회사만
export const EARNINGS_WATCH = { NVDA: '엔비디아', MU: '마이크론', AVGO: '브로드컴', TSM: 'TSMC', AMD: 'AMD', MSFT: '마이크로소프트', GOOGL: '구글', AMZN: '아마존', META: '메타', AAPL: '애플', TSLA: '테슬라' };

// 뉴욕 시각 → ms(서머타임 자동)
export function nyTime(date, h, m) {
  const guess = Date.parse(`${date}T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00Z`);
  const p = {};
  new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
    .formatToParts(new Date(guess)).forEach((x) => { p[x.type] = x.value; });
  return guess + (guess - Date.parse(`${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:00Z`));
}
const FIXED = [].concat(
  FOMC.map((d) => ({ id: 'fomc-' + d, at: nyTime(d, 14, 0), name: '미국 금리 결정', why: '미국 중앙은행이 기준금리를 발표해요. 시장 전체가 크게 움직일 수 있어요' })),
  CPI.map((d) => ({ id: 'cpi-' + d, at: nyTime(d, 8, 30), name: '미국 물가 발표', why: '물가가 예상보다 높으면 금리 걱정으로 주가가 내리기 쉬워요' })),
  JOBS.map((d) => ({ id: 'jobs-' + d, at: nyTime(d, 8, 30), name: '미국 고용 발표', why: '일자리 숫자가 금리 전망을 바꿔서 시장이 흔들릴 수 있어요' })),
  BOK.map((d) => ({ id: 'bok-' + d, at: Date.parse(d + 'T10:00:00+09:00'), name: '한국 금리 결정', why: '한국은행이 기준금리를 발표해요. 은행·증권주가 특히 움직여요' }))
).sort((a, b) => a.at - b.at);
export const LAST_FIXED_AT = FIXED[FIXED.length - 1].at;

// 실적: 장 마감 뒤(amc)는 뉴욕 오후 4시, 장 시작 전(bmo)은 오전 7시쯤으로 봐요. 시각을 모르면 날짜만 알려줘요.
export function earningsEvents(rows) {
  return (rows || []).filter((e) => e && EARNINGS_WATCH[e.symbol] && /^\d{4}-\d{2}-\d{2}$/.test(e.date || '')).map((e) => ({
    id: 'earn-' + e.symbol + '-' + e.date, at: nyTime(e.date, e.hour === 'bmo' ? 7 : 16, 0), vague: e.hour !== 'bmo' && e.hour !== 'amc',
    name: EARNINGS_WATCH[e.symbol] + ' 실적 발표', why: '같은 업종의 국내 종목이 따라 움직일 수 있어요'
  }));
}
export function upcoming(rows, now, until) {
  return FIXED.concat(earningsEvents(rows)).filter((e) => e.at > now && e.at <= until).sort((a, b) => a.at - b.at).map((e) => Object.assign({}, e, { when: whenText(e, now) }));
}
// "내일 새벽 4시", "12/18(금) 새벽 6시쯤"
export function whenText(e, now) {
  const k = new Date(e.at + 9 * 3600 * 1000), dayNo = (ms) => Math.floor((ms + 9 * 3600 * 1000) / 86400000), diff = dayNo(e.at) - dayNo(now);
  const day = diff === 0 ? '오늘' : diff === 1 ? '내일' : `${k.getUTCMonth() + 1}/${k.getUTCDate()}(${'일월화수목금토'[k.getUTCDay()]})`;
  const h = k.getUTCHours(), m = k.getUTCMinutes();
  if (e.vague) return day + ' 새벽쯤';
  return `${day} ${h < 6 ? '새벽' : h < 12 ? '오전' : h < 18 ? '오후' : '밤'} ${h % 12 || 12}시${m ? ' ' + m + '분' : ''}${/^earn/.test(e.id) ? '쯤' : ''}`;
}
