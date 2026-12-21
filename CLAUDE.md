# LEDGER — 프로젝트 안내 (Claude용)

개인 투자 분석 사이트. 빌드 과정 없이 `index.html`(프론트엔드 전체) + `api/*.js`(Vercel 서버리스 함수)로 동작한다.

## 배포

- GitHub 저장소 `main` 브랜치에 푸시하면 Vercel이 자동 배포한다 → https://ledger-invest.vercel.app
- 따라서 `main`에 푸시하는 것 = 실제 사이트에 반영하는 것. 신중하게.

## 코드 구조

- `index.html` — 화면 전체(HTML/CSS/JS 한 파일). Chart.js, Firebase Auth(로그인)를 CDN으로 불러온다.
- `api/` — 서버 함수. `_`로 시작하지 않는 파일 하나 = Vercel 함수 하나.
  - `analysis.js` 종목분석(시세+차트+뉴스 한 번에 + `insights`: 외국인·기관 매매, 뉴스·공시 호재/악재와 이유, 위험 공시, 투자 유의·업종(토스), 52주 위치, 거래량, 해외는 실적 발표일)
  - `chart-data.js` 차트 기간 전환
  - `market-data.js` 시세/순위/실적/시장뉴스 (`source=kis|finnhub`, `type=...`)
  - `investment-opinion.js` AI 투자의견
  - `explain.js` AI 요약 (`mode` 없음=뉴스, `mode=earnings`=실적)
  - `screen-candidates.js` 종목 고르기(거래대금 상위 + 안전 기준, AI 안 씀)
  - `sync.js` 관심종목/포트폴리오 저장 (Firebase ID 토큰 검증 → Vercel KV)
  - `auto-trade-check.js` 자동매매 실행 (외부 크론이 호출, `key`=`AUTO_TRADE_SECRET` 필요)
  - `auto-trade-status.js` 자동매매 설정/현황 (`action=config|log|...|avoid-list|signals` — avoid-list는 "피해야 할 전략" 메모, 사용자가 추가·수정·삭제. signals는 홈 "오늘 시그널"과 "기록만" 비교 숫자, watch·watch-run은 홈 "뉴스 요약"과 텔레그램 연결, health·health-run·usage는 설정 "기능 점검표", daily·daily-close는 하루 요약·시그널 채점, gate·gate-run은 전략 합격 기준표)
  - `backtest.js` 전략연구실 (`mode=presets|evolve|strategy-prep|strategy|method-search|walk-forward|reconcile|data-check|minute-day|toss-upload|toss-status|minute-fill`)
- `api/_*.js` — 공용 코드 (Vercel 함수 개수에 안 잡힘)
  - `_kis.js` KIS 토큰 발급·KV 공유 캐시, `_kv.js` Vercel KV 헬퍼, `_costs.js` 수수료·세금,
    `_sentiment.js` 뉴스 긍정/부정 점수, `_backtest-core.js` / `_evolve-core.js` 백테스트·진화 탐색 로직
  - `_ai.js` 모든 AI 호출(모델 선택·사용량·예산·실패 기록), `_chat.js` AI 상담 대화 엔진(도구 사용 반복)
  - `_entryrules.js` **전략 규칙 한 곳**: 사는 조건·시장 필터·종목 수·보유 기한·금액. 자동매매와 백테스트가 모두 여기서 읽는다
  - `_match.js` 실제 매매와 백테스트가 같은 종목을 비슷한 시각에 샀는지 매일 밤 비교(23시대 `match-run`), 어긋나면 기능 점검표·홈에 알림. AI 안 씀·매매에 영향 없음.
    백테스트 계산을 고치면 `MATCH_SINCE`를 다음 거래일로 올린다
  - `_wallet.js` **전략들이 함께 쓰는 지갑**(2026-12-20 사용자 요청): 1천만원 하나를 켜진 전략들이 같이 씀. 전략마다 원래 있던 현금 키는 이제 "장부"(1천만원 + 번 돈 − 들고 있는 주식 값)이고, 쓸 수 있는 돈은 `walletFree`(모든 전략 장부의 합, 꺼진 전략 것도)로 계산함. **지갑 잔액을 따로 저장하지 말 것**(어긋남 방지). 전략 수익률 = 번 돈 ÷ 1천만원
  - `_strategies.js` 전략 이름·기본 규칙·가상계좌 키, `_daytrade.js` 단타 설정, `_ledger.js` 날짜별 손익 장부
  - `_learning.js` 학습하는 자동조정 규칙, `_scorecard.js` 채점표 계산, `_deepeval.js` 주간 AI 심층 평가서
  - `_picks.js` 종목 고르기 규칙·기록·성적표, `_reset.js` 모든 전략 초기화
  - `_intraday.js` 새 단타 전략 판단·금액 규칙, `_longterm.js` 장기 분산 전략 규칙
  - `_cycle.js` 진화형(자동탐색)의 사이클 지도(2026-12-20): 시장 상황 4가지(코스피200 60일 평균 위/아래 × 10일 오름/내림) × 업종 흐름(시장보다 강한지) × 종목 모양 6가지로 나눈 칸 중, 2018년부터의 기록에서 이익이 컸던 칸의 종목을 **강한 업종에서만** 업종마다 하나씩 삼(약한 업종은 최근 6개월 손해의 원인). 통째로 껐다 켜는 방법 11가지는 또렷이 나은 게 없어 계속 켜 둠. 밤의 `gate-run`이 `backtest.js?mode=evolve`를 불러 다음 거래일 목록을 `backtest:evolution:v2`에 저장하고, 엔진은 **오늘 날짜의 목록만** 씀(없으면 새로 안 삼). 백테스트는 `cyclePlan`(`opts.evolvedPlan`). 업종 "이름"으로 나누면 좋아지지 않았음. 점수가 조금만 달라도 결과가 ±5%p쯤 흔들리니, 규칙을 바꿀 땐 점수를 흔들어 여러 번 돌려 보고 비교할 것
  - `_cycle-table.js` 칸별 성적표(자동으로 만든 파일). **해마다 1월에 `node tools/cycle-train.mjs`로 다시 만든다**(야후 공개 일봉, 그해 표는 그해 전 기록으로만)
  - `_universe.js` 자동매매 고정 50종목(+하락장 전략용 인버스 ETF), `_methods.js` 사는/파는 방법(나눠 사기·나눠 팔기·따라가는 손절)
  - `_bear.js` 시장 필터·하락장 전략·재매수 규칙, `_strategy-sim.js` 기간 백테스트·방법 찾기(실제 매매와 같은 방법 계산)
  - `_minute-data.js` 토스 분봉(5분 묶음) 압축·저장 키·휴장일 키·데이터 점검용 하루 요약
  - `_minute-fill.js` 분봉 백업: 토스가 멈추면 한국투자증권에서 빠진 날짜만 채움(`vercel.json` 크론이 평일 18시·21시대에 호출, 장중엔 쉼). 분봉 저장은 토스 올리기도 여기 `saveMinuteDocs`를 씀(같은 달의 다른 날짜를 지우지 않고 합침). 지수 분봉은 KODEX 200(`INDEX_PROXY_SYMBOL`)으로 대신
  - `_signals.js` 종목 시그널: 한투 뉴스 제목·DART 공시·외국인/기관 매매를 모으고 AI(`news-signal`)가 호재/악재 점수와 이유 한 줄을 매김. 자동매매·종목분석·홈이 같이 씀
  - `_drops.js` 급락 이유: 14:45부터 오늘 -5% 넘게 빠진 종목이 왜 빠졌는지 정리해 `drops:v2`에 둠. 숫자 근거(하락 폭을 시장·업종·종목 몫으로 나누기, 빠진 시각, 거래량, 프로그램·외국인·기관, 한 달 흐름, 밤사이 미국)로 이유와 확실함을 먼저 정하고, AI `drop-reason`은 근거 제목 고르기와 한 문장 설명만 함(종목 악재는 근거 제목이 있고 그 종목만의 하락이 클 때만). 30초 제한 때문에 1분마다 나눠서 함(`dropsDue`가 gather/ask를 정함). 다음 거래일 같은 시각의 등락을 근거별로 모음. **기록만 하고 매매 판단에는 쓰지 않음**(사용자 결정 2026-12-12)
  - `_newswatch.js` 뉴스 요약: 중요한 뉴스(Finnhub·한투 제목)와 사용자 관심종목 기사를 AI(`news-watch`)가 골라 쉬운 말로 짧게 정리해 홈에 올림. 평일 아침 8시대 크론·장중 30분마다·오래됐을 때 홈을 열면 실행(`watch-run`, 30분에 한 번만). **알림은 보내지 않고, 매매 판단에도 쓰지 말 것**(사용자 결정 2026-12-11)
  - `_signalscore.js` 시그널 성적표: AI 호재·악재 판단과 외국인/기관 매매를 50종목 전부 1·3·5거래일 뒤 종가로 채점(50종목 평균과 비교, 같은 소식은 한 번만). 30번 쌓이기 전엔 판단하지 않음
  - `_gate.js` 전략 합격 기준표: 30번 이상 팔기·수익·코스피200보다 나음·낙폭 10% 이내·백테스트와 3%p 이내. 켜거나 숫자를 바꾸면 다음 날부터 새로 셈. 합격해도 실제 주문으로 바뀌지 않음
  - `_events.js` 경제 일정(미국 금리·물가·고용, 한국 금리 = 공식 날짜를 옮겨 적은 표, **해마다 연말에 다음 해 날짜 추가**) + 미국 주요 기업 실적일, `_daily.js` 하루 요약 글. 크론: 16시대 `daily-close`, 22시대 `health-run`, 23시대 `gate-run`
  - `_healthcheck.js` 기능 점검표: 평일 밤 크론(`action=health-run`)이 기능마다 정상/확인 필요/고장을 매기고, 한 달에 한 번 안 쓰는 기능·도움 안 되는 기능을 돌아보게 알림. AI 안 씀, 기능을 자동으로 끄지 않음.
    **새 기능을 만들면 여기에도 한 줄 등록한다**(`checkStored`/`PROBES`=작동 확인, `USE_LIST`=쓰는지 확인). 사용자가 "월간 점검해줘"라고 하면 `action=health` 결과와 코드를 보고 고칠 것·합칠 것·뺄 것을 제안한다(빼는 결정은 사용자)
  - `_evening.js` 저녁 가격 기록(2026-12-14 사용자 요청, **기록만·매매에 안 씀**): 평일 16~19시대 크론(`action=evening-run`)이 들고 있는 종목의 저녁 가격(한투 시세 `UN` 통합 → `NX` → `J`)을 기록하고, 목표가·손절가에 닿은 순간을 남겼다가 실제로 판 가격과 비교(`action=evening`, 점검표 "저녁 가격 기록"). 백테스트 분봉엔 저녁 가격이 없어서 이 기록이 저녁 매도 검토의 유일한 근거
  - `_rules.js` 코드 없이 조립한 전략(조건 블록)의 검사·판단(`ruleSignal`)·설명 — 커스텀 전략 목록에 `type:'rule'`로 저장
- `tests/` — 자동 시험(`npm test`, 몇 초). `tools/hooks/pre-push`가 올리기 직전에 돌려서 실패하면 올라가지 않는다(컴퓨터마다 한 번 `git config core.hooksPath tools/hooks`)
- `tools/install-daily-task.ps1` — 평일 16:10에 `toss-sync all`을 돌리는 윈도우 예약 작업 등록(작업 이름 `LEDGER Toss data`)
- `tools/lab.mjs` — **시험대**(2026-12-22 사용자 요청, PC에서 실행): `node tools/lab.mjs 전략 risk.takeProfitPct=8,10,12 …`처럼 숫자·조건을 적으면 시작 날짜 밀기·옆 숫자(±15%)·앞뒤 기간·2019~2025 해마다(일봉, 나쁜 쪽/좋은 쪽)·무작위 비교(같은 시각에 아무 종목을 산 것과)를 한 번에 계산해 판정(고르게 좋음/한 칸만 튐/최근에만 좋음 …)까지 표로 보여 준다. `--universe yearly`는 해마다 "그해 직전 거래대금 상위 50"(`tools/lab/pool.mjs` 넓은 후보)으로 시험해 고정 50종목 덕을 뺀 성적을 본다. 최근 분봉의 마지막 40거래일은 "손대지 않는 기간"이라 평소엔 계산하지 않고, 다 고른 뒤 `--final`로 한 번만 본다. 없는 규칙은 `api` 사본을 고쳐 `--api 폴더`로 시험. 받은 가격·기록·표는 `tools/.lab-data/`(GitHub에 안 올라감). 판정 규칙은 `tools/lab/checks.mjs`(시험: `tests/lab.test.mjs`)
- `tools/toss-sync.mjs` — **사용자 PC에서 실행**하는 토스증권 데이터 받기·올리기 프로그램(Vercel 함수 아님). 설정은 `tools/toss.env`(GitHub에 안 올라감)
- 데이터 저장: Vercel KV(Upstash Redis). 로그인: Firebase Authentication.

## 반드시 지킬 규칙

### 서버 함수 개수 제한 (12개)
- Vercel 무료 플랜은 서버 함수가 **최대 12개**다. 넘으면 배포가 실패한다. (현재 10개)
- **`api/` 폴더에 새 함수 파일을 만들지 말 것.** 새 기능은 기존 파일에 `action` / `mode` 같은
  쿼리 파라미터를 추가해서 넣는다. (예: `auto-trade-status.js`의 `action`, `backtest.js`의 `mode`)
- 여러 파일이 같이 쓰는 코드는 `_`로 시작하는 파일(예: `api/_kis.js`)에 둔다.

### 외부 API와 키
- 시세·차트: 한국투자증권(KIS) Open API (토큰은 반드시 `_kis.js`를 통해 받는다 — 1분 1회 발급 제한)
- 과거 분봉·순위·투자 유의·업종·휴장일: 토스증권 Open API. **허용 IP(사용자 PC)에서만 호출 가능**해서 서버(Vercel)는 토스를 직접 부르지 않는다.
  `tools/toss-sync.mjs`가 PC에서 받아 `backtest.js?mode=toss-upload`(헤더 `x-ledger-key`=`AUTO_TRADE_SECRET`)로 올리고, 서버는 저장소에서 읽기만 한다.
  토스 키는 주문 권한이 있으므로 **조회 주소만** 부른다(`READ_ONLY_PATHS`). 주문·정정·취소 코드를 넣지 말 것. 토스 키는 `tools/toss.env`에만 둔다.
- 뉴스·실적: Finnhub
- AI: Claude API (Anthropic) — **모든 AI 호출은 `api/_ai.js`의 `askClaude()`를 거친다.** 파일에서 직접 fetch로
  Claude를 부르지 말 것(사용량 기록·월 예산·실패 이유 기록이 빠짐). 공식 SDK `@anthropic-ai/sdk`(package.json)를 쓰고,
  기능별 모델은 설정 탭에서 고른다(기본 `claude-haiku-5-5`). 새 AI 기능은 `AI_FEATURES`에 등록한다.
  장중 30초 함수(`auto-trade-check.js`) 안에서 짧게 기다리는 AI 호출은 `quick: true`를 붙인다(Haiku면 생각을 꺼서 빨리 답함 — 2026-12-15 뉴스 요약이 13초 안에 못 답해 한 달 68번 끊김).
- **API 키는 전부 Vercel 환경변수에만 둔다.** 코드나 `index.html`에 키를 직접 쓰지 말 것.
  사용하는 환경변수: `KIS_APP_KEY`, `KIS_APP_SECRET`, `FINNHUB_API_KEY`, `ANTHROPIC_API_KEY`,
  `AUTO_TRADE_SECRET`, `KV_REST_API_URL`/`KV_REST_API_TOKEN`(또는 `UPSTASH_REDIS_REST_*`), `DART_API_KEY`(공시, 없으면 공시만 빠짐), `TELEGRAM_BOT_TOKEN`(하루 요약 휴대폰 알림, 없으면 홈에만)

### 저장소 호출 횟수
- Upstash 무료 한도는 **월 50만 명령**이고, `auto-trade-check.js`는 장중 1분마다 돌 수 있다.
  이 파일에 저장소 읽기를 추가할 때는 맨 앞의 `kvMGetJson`에 키를 더한다. 따로 `kvGetJson`을 부르지 말 것(매매가 있거나 주기가 된 때만 도는 코드는 괜찮음).
- 매매는 계좌(현금·보유)를 저장하는 **그 명령에 같이** `…:pending`으로 남기고, 전체 기록·장부에 옮긴 뒤 비운다(실행이 끊기면 다음 실행의 `recoverPending`이 되살림). 계좌만 따로 저장하지 말고, 뉴스·AI처럼 느린 일은 기록 저장 뒤에 둔다. 빠진 기록은 점검표 "매매 기록 맞춰보기"가 찾는다.
- 읽기에 실패하면(`kvMGetJson`이 `null`) 빈 계좌로 보고 진행하지 말고 그 실행을 건너뛴다.

### 자동매매
- 아직 **가상계좌 시뮬레이션(`mode: 'dryrun'`)** 이다. 실제 주문 코드로 바꾸지 말 것(사용자가 명시적으로 요청할 때만).
- 국내 전략은 1천만원 지갑을 함께 쓴다(`_wallet.js`). 그래서 엔진은 전략을 **차례로**(`walletOrder`) 돌리고(동시에 돌리지 말 것), 겹친 실행은 `lock:auto-trade`로 막는다. 사는 금액은 `freeCash()`를 넘지 않아야 한다. 백테스트로 여러 전략을 볼 땐 `simulateTogether`(`mode=strategy&together=1`)를 쓴다: 시간 순서대로 같은 돈을 나눠 쓴다. 한 전략만 초기화하는 기능은 없앴다.
- **돈 나누기**(2026-12-20 사용자 요청): `dip-avg`·`evolved`는 1.5배(9%·12%, 보유 한도 90%·45%), `momentum`·`selective`는 절반(2.5%·4%, 한도 15%). 한 번 살 돈보다 한 주가 비싸면 건너뛴다(한 주씩 사기도 시험했지만 최근 두 종목 덕이라 안 넣음, 사용자 결정). 한 번 사는 돈과 `maxExposurePct`(`_entryrules.js`)를 같은 비율로 바꾼다. 바꿀 땐 `simulateTogether`로 시작 날짜를 조금씩 밀어 여러 번 돌린 평균을 본다(한 번 결과는 ±15%p쯤 흔들림). 비중은 AI 자동조정이 바꾸지 않는다(`TUNE_FIELDS`). 전략 숫자는 `BASE_RISK`와 자동조정 값만 쓴다(`cfg.risk`는 안 씀).
- 수익 계산은 `api/_costs.js`의 수수료·세금 설정(기본값: 토스증권)을 따른다.
  자동매매·현황·백테스트 모두 같은 비용 모델을 써야 한다. 수수료를 코드에 따로 하드코딩하지 말 것.
- 전략 숫자 자동조정은 "지켜보기 → 실험 → 채점 → 교훈" 순환이다(규칙: `api/_learning.js`, 실행: `auto-trade-check.js`의
  `maybeRunLearningCycle`). 기준선(baseline)은 2026-11-23 사용자 요청으로 뺐다(`_strategies.js`의 `RETIRED_IDS` — 늘 꺼짐, 화면·순위·채점표·알림에서 제외, 채점표 수익성은 본전 0%와 비교). 지난 기록은 남아 있다.
- 전략은 보유 기간으로 단타·스윙·장기로 나눈다(`api/_strategies.js`의 `horizonOf`). 단타는 당일 청산, 스윙은 최대 20거래일,
  장기는 월 1회 조정이다. 채점표는 같은 갈래끼리 묶고, 규칙이 고정된 전략(`FIXED_RULE_IDS`)은 자동조정 대상이 아니다.
- 자동매매 종목은 **고정 50종목**(`_universe.js`)이다. 관심종목은 자동매매에 쓰지 않는다. 목록은 자동으로 바꾸지 않고 월 1회 점검만 한다.
- 켜진 전략 구성은 `LINEUP_VERSION`/`LINEUP_DEFAULTS`(`_strategies.js`)를 따른다. 켜짐 확인은 `strategyEnabled`/`enabledMapOf`로 한다(`cfg.strategies` 직접 읽지 말 것).
  구성 3(2026-12-03): 신중한 선별(손절 4·익절 15)·강한 돌파(손절 3·익절 15)·인버스만 켬. 두 스윙은 `NO_AUTO_ADJUST_IDS`라 AI 자동조정이 숫자를 안 바꾼다.
  2026-12-11 사용자 요청으로 `dip-solo`(혼자 급락 매수: 시장은 -1% 위인데 종목만 -5%)와 `crash-rebound`(급락장 반등: 시장 -3% 아래)를 더했다. 둘 다 15:00~15:15에 사고 ±5%나 이틀 뒤 아침에 판다(숫자는 `_bear.js` `DIP_CLOSE`). `crash-rebound`만 "위험 줄이기"를 뺀다(`noRiskCut`). 코스피200 값을 모르면 둘 다 쉰다.
  2026-12-13 사용자 요청으로 `dip-avg`(급락 평단 낮추기)를 더했다: 15:00~15:15에 -5% 종목을 최대 10개(한 종목 처음 9%, 2026-12-20 전엔 6%) 사서, 평단 +2.3%면 팔고, 더 빠지면 스윙으로 바꿔 -5%마다 하루 1번·최대 2번 더 사고 평단 +3.3%에 판다(손절 없음, 10거래일 — 기한 없이도 시험했지만 더 나빠서 되돌림). 설정 `dipAvgDays`(`dipAvgDaysOf`): `auto`(기본, 코스피200이 60일 평균보다 +15% 넘는 과열기·20일 흐름 -5~0%인 시기엔 새로 안 삼, 그날 -2% 넘게 빠지면 예외 — `_entryrules.js` `restOf` → `_bear.js` `avgRestOf`/`AVG_REST`) / `all` 매일 / `drop` -2% 넘게 빠진 날만(`gateOf` → `avgdrop`). 자동매매·백테스트 같이 씀. 더 사기는 시장 필터·쉬는 날과 상관없이 하고 하루 손실 한도만 지킨다(양쪽 같음). 사고파는 계산은 `_methods.js`의 `avgdown`(`shouldSwing`). 이 전략만 스윙 보유 한도 90%(`maxExposurePct`)·위험 줄이기 뺌·**끄면 바로 팔지 않고 새로 사기/더 사기만 멈추고 규칙대로 마무리**(`keepOnOff`, `closeDisabledStrategies`). 켜고 끄기는 사용자가 정하고, 손해 보던 시장에서 쉬기는 `auto`가 자동으로 한다.
  2026-12-20 사용자 요청으로 `staged-dip`(단계별 저점 매수)을 단타에서 하룻밤 스윙으로 바꿨다: 15:00~15:15에 시가보다 -2~-4%인 종목을 최대 6개(7%씩) 사서 다음 거래일 장 열리면 판다(숫자는 `_bear.js` `STAGED_DIP`). 단타로는 조건 1,440가지 중 앞뒤 기간 모두 +1%를 넘는 게 없었다(장중 반등 < 비용). 당일 청산으로 되돌리지 말 것. 최근 백테스트는 +13.2%지만 2018~2025 일봉으로는 2년마다 -23~-32%라 **꺼 두기를 권함**(최근 성적은 오르는 장 덕).
  2026-12-20 `selective`·`breakout`·`momentum`은 코스피200이 60일 평균 아래면 새로 사지 않는다(`TREND_REST_IDS`, 설정 `trendRest`: `auto` 기본 / `all` 매일).
  새 전략·규칙은 최근 15개월 분봉만 보지 말고 **2018년부터의 일봉(야후)으로도 확인**한다. 최근 구간은 크게 오른 장이라 나쁜 전략도 좋아 보인다. 숫자를 고를 땐 **시험대(`tools/lab.mjs`)로 돌려 판정이 "고르게 좋아요"인 것만** 쓰고, 무작위 비교(번 돈이 종목 고르기 덕인지 시장 덕인지)와 `--universe yearly`(고정 50종목 덕)를 보고에 같이 적는다.
  나중에 전략을 더하거나 규칙을 통째로 바꾸면 `STRATEGY_SINCE`(`_strategies.js`)에 처음 매매하는 날을 적는다(합격 기준표·밤 비교가 그날부터 세게).
  **새 전략은 시장 상황별로 확인하고 맞춰 쓴다**(사용자 요청 2026-12-13): 백테스트 후 매매를 산 날의 시장 상황(그날 코스피200 등락, 어제까지의 20일·10일 흐름, 60일 평균 대비, 출렁임)으로 나눠 어디서 벌고 잃는지 보고, 앞 기간·뒤 기간 **둘 다** 손해인 상황만 "쉬는 날" 규칙으로 만든다(예: `dip-avg`의 `restOf`/`avgRestOf`). 숫자를 조금 바꿔도 결과가 비슷한지 확인하고, 설정에서 자동/매일을 고를 수 있게 하며, 보고에 "좋은 시장/나쁜 시장"을 쉬운 말로 적는다. 쉬는 날에도 이미 산 종목의 팔기·더 사기는 그대로.
  구성 번호를 올리면 엔진 첫 실행이 예전 자동조정 값·실험을 정리(`migrateLineupOnce`)하고, 꺼진 전략의 보유 주식을 정리한다(`CLOSE_PENDING_KEY`, 끄기 버튼도 이 목록에 더함).
- 인버스는 느린 하락장 판단(`_bear.js` `bearTrendOf`: 코스피200 어제 종가가 60일 평균 아래 + 20일 -5% 이하)으로 사고, 풀리면 판다. 엔진은 하루 한 번 계산해 `BEAR_TREND_KEY`에 두고, 백테스트도 같은 함수(`bearTrendSeries`)를 쓴다.
  장중에 빠질 때 바로 사는 빠른 판단은 과거 시험에서 손해였다("피해야 할 전략" 목록 참고).
- 모든 전략 공통 안전장치는 `COMMON_RULES`(하루 손실 1.5%, 스윙 보유 30%, 장 마감 전 위험 줄이기)이고, 시장 필터는 `_bear.js`의 `marketGate`다.
- "언제 살지"와 전략 숫자는 `_entryrules.js`(단타 판단은 `_intraday.js`)에만 적는다. `auto-trade-check.js`나 `_strategy-sim.js`에 조건·숫자를 다시 적지 말 것(`tests/same-rules.test.mjs`가 막는다).
- 자동매매가 일봉으로 계산하는 값(점수·시장 상황)은 **어제까지만** 본다: `_backtest-core.js`의 `factorsAsOf`/`regimeAsOf`만 쓸 것(장중엔 오늘의 덜 끝난 봉이 섞여 온다).
- "어떻게 사고팔지"는 `_methods.js`에 있고 자동매매와 백테스트가 같이 쓴다. 매매 방식 계산을 한쪽에만 따로 만들지 말 것.
- 단타의 "살까?" 판단·시간 규칙은 `_intraday.js`의 `intradayBuySignal`/`dayRulesFor`(데이트레이딩은 `_daytrade.js`의 `daytradeSignal`)에 있고, 분봉 백테스트도 같은 함수를 쓴다.
- 국내 휴장일은 `market:kr-holidays`(토스 장 운영 달력)로 걸러서 자동매매가 쉰다.
- 뉴스·공시 판단(`_signals.js`)은 엔진이 장중 30분마다 50종목을 10개씩 나눠 모아 `signals:v1`에 둔다(맨 앞 `kvMGetJson`에 포함, 앞 작업이 15초 넘으면 다음 실행으로 미룸).
  설정 `newsMode`: `record`(기본, 매매는 그대로·판단만 기록, 악재인데 산 매수에 `newsWouldSkip`) / `on`(점수 -0.5 이하는 안 사고 근거 있는 종목 먼저) / `off`. 과거 검증 전이라 기본은 기록만.
- 조립한 전략(`_rules.js`)은 자동매매(`ruleDefOf` → `processStrategyMarket`)와 백테스트가 같은 `ruleSignal`을 쓴다. 조건 종류를 늘릴 땐 `RULE_CONDITIONS`와 화면 `RB_CONDS`를 같이 고칠 것.
- 백테스트는 분봉이 있으면 단타·스윙 모두 분봉으로, **시간 순서대로** 계산한다(5분마다 보유 점검 → 그 순간의 코스피200 필터 → 먼저 조건에 닿은 종목부터 사기. 목록 순서로 하루를 통째로 훑지 말 것. 고친 뒤엔 `mode=reconcile`로 실제 매수와 비교) (체결: 5분 거래량의 10%까지, 상한가 근처 매수 불가, `fill=tick`이면 호가 1칸). 결과에 `breakdown`(상황별)·`stats`(우연 판단)가 붙는다.

## 화면 만들 때 지킬 것

- **사이트 목표: 겉은 단순하게, 자세한 설명은 원할 때만.** 화면에는 숫자·결론·버튼만 두고, 설명은 "자세히 보기" 펼치기·마우스 올리기·누르면 펼쳐지기로 숨긴다.
  "○○ 탭에서 보세요" 같은 길 안내 문구, 같은 내용을 반복하는 안내 문단은 넣지 않는다.

- 입력칸 이름은 **짧게 한 줄**로 쓴다. 단위(%·원·시간)만 괄호로 붙이고, 긴 설명은 입력칸 아래 `.field-hint`나 "자세히 보기"에 둔다.
  (`tidyFieldLabels`가 이름 끝의 5글자 이상 괄호 설명을 자동으로 아래로 옮기지만, 처음부터 짧게 쓰는 게 원칙.)
- 입력칸을 나란히 놓을 땐 `stat-grid` 또는 `display:grid` + `<div><label>…</label><input></div>` 모양을 쓴다(칸 맞추기가 자동 적용됨).
  입력칸 줄은 공통 CSS가 "위쪽 맞춤"으로 고정한다(입력칸·선택칸·그 줄의 버튼 높이 42px, 이름 한 줄 18px). 그래서 줄에 `align-items:end`를 새로 쓰지 말고,
  버튼만 있는 칸은 `<div>` 안에 버튼을 넣으면 이름 높이만큼 자동으로 내려간다. 바꾼 뒤엔 모든 화면에서 같은 줄 입력칸의 높이·위치가 같은지 확인한다.
- 표 머리글은 줄바꿈되지 않는다(`th{white-space:nowrap}`). 긴 머리글은 줄이고, 표는 `overflow-x:auto` 상자 안에 둔다.
- **전략 규칙을 바꾸면 설명도 같이 바꾼다**: `index.html`의 `AT_STRATEGY_DEFS`(방법)와 `AT_TESTS`(잘 맞는 시장·시험 성적). 성적 숫자는 설명 글에 쓰지 말고 `AT_TESTS`에만 적는다. 규칙이 바뀌면 `tests/strategy-text.test.mjs`가 실패하니, 다시 시험해 설명을 고친 뒤 `tests/strategy-text.json`의 지문을 새로 적는다(지문만 고치지 말 것).
- 자주 안 바꾸는 설정은 화면 맨 아래(`.settings-divider` 아래)에 둔다. 매일 보는 것(전략·성적·기록)이 위.
- 홈 "지금 할 일" 알림은 `key`(어떤 알림)·`sig`(지금 상황)를 붙여 만든다. 사용자가 지우면(`action=todo-dismiss`) 같은 상황 동안 숨고, 상황이 바뀌거나 기간이 지나면 다시 뜬다. 해결된 상황은 알림을 만들지 않는다(예: 끈 전략).
- 요약·알림은 위쪽 한 줄, 보조 카드는 넓은 화면의 오른쪽 옆 칸(`.with-rail` / `.side-rail`)을 쓴다.
- 배포 전 1920px과 휴대폰 폭에서 글자가 밀리거나 칸이 어긋나지 않는지 확인한다.

## 작업 방식

- 사용자는 코딩 초보다. **무엇을, 왜 바꿨는지 쉬운 한국어로** 설명한다. 전문용어는 풀어서 쓴다.
- **새 기능은 사용자가 "코드 올려줘"라고 하기 전까지 계획만 설명하고 코드를 바꾸지 않는다.**
- 코드 수정 후에는 **문법 검사**를 한다.
  - JS 파일: `node --check api/파일명.js`
  - `index.html`의 스크립트는 `<script>` 내용을 따로 떼어 `node --check`로 확인한다.
  - (Node.js가 설치되어 있지 않으면 그 사실을 사용자에게 알린다.)
- **오류를 고칠 땐 재발하지 않게 고친다**(사용자 요청 2026-12-11): 원인을 증거로 확인 → 같은 실수가 다른 곳에도 있는지 찾기 → 그 오류를 잡는 시험을 `tests/`에 추가하거나 기능 점검표에 등록 → "원인 / 고친 것 / 재발 방지"로 보고.
- 푸시 전에 `npm test`를 통과해야 한다. 시험을 건너뛰고(`--no-verify`) 올리지 말 것.
- **푸시 전에는 바뀐 내용을 요약해서 보여준다.**
- 코드 주석은 기존처럼 한국어로, 왜 그렇게 했는지 위주로 단다.
