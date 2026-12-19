// /api/_cycle-table.js — tools/cycle-train.mjs가 만든 파일이에요. 손으로 고치지 마세요.
// 해마다 "그해가 시작되기 전" 기록으로만 만든 칸별 열흘 평균 수익률(%). 칸 = 종목 모양|시장 상황|업종 흐름(S 강함, W 약함)
export const CYCLE_TABLE = {
 "trainedTo": "20261218",
 "years": {
  "2020": {
   "weak|downRise|W": 0.81
  },
  "2021": {
   "strong|upFall|W": 1.13,
   "strong|upRise|S": 0.86,
   "weak|downRise|W": 1.57
  },
  "2022": {
   "dip|upRise|S": 1.9,
   "high|upRise|S": 1.05,
   "strong|upRise|S": 1.13,
   "weak|downRise|W": 1.27
  },
  "2023": {
   "dip|upRise|S": 1.91,
   "drop|downRise|W": 2.18,
   "high|upRise|S": 0.87,
   "strong|downRise|W": 1.13,
   "strong|upRise|S": 1.02,
   "weak|downRise|S": 1.29,
   "weak|downRise|W": 1.73
  },
  "2024": {
   "dip|upRise|S": 1.83,
   "drop|downRise|W": 1.95,
   "high|upRise|S": 1.22,
   "jump|upRise|S": 1.89,
   "strong|downRise|W": 1.1,
   "strong|upRise|S": 1.32,
   "weak|downRise|S": 1.19,
   "weak|downRise|W": 1.63
  },
  "2025": {
   "dip|downFall|W": 1.83,
   "dip|upRise|S": 1.51,
   "drop|downFall|S": 1.49,
   "drop|downRise|W": 1.71,
   "high|upRise|S": 1.42,
   "jump|upRise|S": 1.94,
   "jump|upRise|W": 0.96,
   "strong|upRise|S": 1.4,
   "strong|upRise|W": 1.02,
   "weak|downFall|S": 1.27,
   "weak|downRise|W": 1.3
  },
  "2026": {
   "dip|downFall|W": 2.01,
   "dip|upFall|W": 1.78,
   "dip|upRise|S": 1.41,
   "drop|downFall|S": 1.66,
   "drop|downRise|W": 1.84,
   "high|upRise|S": 1.56,
   "high|upRise|W": 1.1,
   "jump|upRise|S": 2.19,
   "jump|upRise|W": 1,
   "strong|upFall|S": 0.74,
   "strong|upFall|W": 0.89,
   "strong|upRise|S": 1.59,
   "strong|upRise|W": 1.34,
   "weak|downFall|S": 1.45,
   "weak|downRise|W": 1.32,
   "weak|upRise|W": 0.53
  },
  "2027": {
   "dip|upRise|S": 1.49,
   "dip|upRise|W": 0.99,
   "drop|downFall|S": 1.85,
   "drop|downRise|W": 1.75,
   "drop|upRise|S": 1.33,
   "high|upRise|S": 1.89,
   "high|upRise|W": 1.24,
   "jump|upRise|S": 2.55,
   "jump|upRise|W": 1.1,
   "strong|upFall|W": 0.97,
   "strong|upRise|S": 1.87,
   "strong|upRise|W": 1.22,
   "weak|downFall|S": 1.75,
   "weak|downRise|W": 0.98,
   "weak|upRise|W": 0.74
  }
 }
};
