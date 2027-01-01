// /api/_mix-rule.js
// "나눠 담기" 계좌의 정해진 값(설명은 _mix.js). 점검표가 _mix.js를 불러오면 서로 물고 물려서 따로 뺐어요.
export const MIX_KEY = 'mix:v1';
export const MIX_SINCE = '2027-01-04'; // 처음 사는 날
export const MIX_CASH = 10_000_000;
export const MIX_VOL_MONTHS = 12;
export const MIX_TAX_PCT = 15.4; // 국내 주식이 아닌 ETF를 팔아 번 돈에 붙는 세금
// 한국 주식은 배당을 저절로 다시 사는 ETF(TR)라 배당이 빠지지 않아요. 미국 주식·국채 ETF의 분배금(1년 1%쯤)은 계산에 안 들어가요.
export const MIX_ASSETS = [
  { s: '360750', kind: '미국 주식', name: 'TIGER 미국S&P500', tax: true },
  { s: '278530', kind: '한국 주식', name: 'KODEX 200TR', tax: false },
  { s: '305080', kind: '미국 국채', name: 'TIGER 미국채10년선물', tax: true },
  { s: '411060', kind: '금', name: 'ACE KRX금현물', tax: true }
];
export const MIX_BENCH = '278530';
