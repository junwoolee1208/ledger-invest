// /api/_time.js
// 바깥 서비스(한국투자증권·저장소·Finnhub 등)를 부를 때 "얼마까지 기다릴지"를 정해요.
// 기다리는 한도가 없으면, 상대가 답을 안 할 때 그 한 번이 함수에 주어진 시간을 다 써서 뒤의 일이 모두 끊겨요.
// 서버 코드에서는 fetch를 바로 쓰지 말고 이걸 써요(tests/time-limits.test.mjs가 막아요).
export const WAIT_MS = 8000;
export const fetchT = (url, opts, ms = WAIT_MS) => fetch(url, Object.assign({ signal: AbortSignal.timeout(ms) }, opts || {}));
