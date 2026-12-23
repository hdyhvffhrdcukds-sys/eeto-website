# EETO MIRACLE 무료 라이선스 서버

Cloudflare Workers와 D1 무료 플랜에서 동작하는 MIRACLE 온라인 활성화 서버입니다. 기존 정적 홈페이지와 별도로 배포합니다.

## 배포 방식

GitHub 저장소의 `main` 브랜치에 `license-server` 변경을 올리면 GitHub Actions가 D1 표를 갱신한 뒤 Worker를 자동 배포합니다. 배포용 Cloudflare 토큰은 GitHub Actions 비밀값 `CLOUDFLARE_API_TOKEN`에만 저장하며, 코드에는 포함하지 않습니다.

현재 Worker와 D1 정보는 `wrangler.toml`에 연결되어 있습니다. 이 정보는 공개되어도 되는 식별자이며, 관리자 키나 고객 라이선스 키는 포함하지 않습니다.

## 관리자 화면과 2단계 인증 (2026-12-02)

관리자 화면은 홈페이지에 두지 않습니다. 이 서버가 직접 내줍니다.

- 주소: `https://eeto-miracle-license.jjmen.workers.dev/admin` (홈페이지에는 화면도 링크도 없습니다)
- 접속: 관리자 비밀번호 → 텔레그램으로 온 6자리 로그인 번호(5분 안에 입력) → 관리 화면
- 번호가 맞으면 접속표를 받습니다. 관리자 요청은 비밀번호(`x-admin-key`)와 접속표(`x-admin-session`)가 모두 있어야 받습니다.
  접속표는 15분 동안 쓰지 않거나 8시간이 지나면 끝납니다(화면은 10분에 잠깁니다).
- 비밀번호나 번호를 다섯 번 틀리면 그 접속지를 잠급니다(1분, 2분, 4분 … 최대 1시간).
- 접속과 변경은 접속지와 함께 남고, 관리 화면의 **접속·변경 기록**에서 봅니다.

### 텔레그램 번호 켜기 (한 번만)

1. 텔레그램에서 `@BotFather`에게 `/newbot`을 보내 봇을 만들고 봇 토큰을 받습니다.
2. 만든 봇에게 아무 말이나 한 번 보냅니다. 그 뒤 `https://api.telegram.org/bot<토큰>/getUpdates`를 열어 `chat`의 `id`(숫자)를 확인합니다.
3. Cloudflare의 Worker `eeto-miracle-license` → **Settings → Variables and Secrets**에 비밀값 두 개를 넣습니다(종류는 Secret).
   - `TELEGRAM_BOT_TOKEN`: 봇 토큰
   - `TELEGRAM_CHAT_ID`: 번호를 받을 대화의 id
   명령으로 넣을 때는 `wrangler secret put TELEGRAM_BOT_TOKEN`, `wrangler secret put TELEGRAM_CHAT_ID`.
4. 두 값이 들어간 순간부터 번호까지 맞아야 접속됩니다. 한 번이라도 번호로 접속한 뒤에는, 두 값이 빠져도 비밀번호만으로는 열리지 않습니다.

두 값을 넣기 전에는 비밀번호만으로 접속되고, 관리 화면에 "2단계 인증이 꺼져 있습니다"가 보입니다.
봇 토큰과 대화 id는 Git에 넣지 않습니다.

텔레그램을 쓸 수 없게 됐을 때의 복구: Cloudflare에서 새 봇의 두 값을 다시 넣습니다. 그래도 안 되면 D1의 `admin_settings`에서
`second_factor_enforced` 줄을 지우고 두 비밀값을 비우면 비밀번호만으로 접속됩니다(Cloudflare 계정 권한이 있어야 할 수 있습니다).

### 접속지 제한 (선택)

`wrangler.toml`의 `ADMIN_ALLOWED_IPS`에 접속지(IP)를 쉼표로 적으면 그곳에서만 관리자 화면과 요청을 받습니다.
사무실 인터넷 주소가 바뀌면 접속할 수 없게 되므로, 주소가 고정일 때만 쓰십시오.

## 관리자 키 설정

관리 화면의 **관리자 키 변경**에서 현재 키 인증 후 새 키를 지정할 수 있습니다.
새 키는 공백 없는 ASCII 12~128자이며 자동 생성 기능을 권장합니다.
D1 `admin_credentials`에는 SHA-256 해시만 저장하고, 브라우저 저장소에는 키를 저장하지 않습니다.
변경 즉시 이전 키는 거부됩니다. 고객 라이선스와 PC 활성화는 변경하지 않습니다.
키를 잊었다면 아래 방법으로 Cloudflare의 `ADMIN_API_KEY`를 **새로운 값**으로 교체하세요.
서버 비밀값이 변경되면 이전 웹 설정 키는 무효가 되고 새 비밀값으로 복구됩니다.

아래 명령을 실행하면 관리자 키를 묻습니다. 길고 무작위인 값을 입력해 안전한 곳에 보관하십시오. 이 값은 GitHub 저장소에 절대 저장하지 않습니다.

```powershell
wrangler secret put ADMIN_API_KEY
```

`wrangler.toml`의 `CORS_ORIGIN`은 비워 둡니다. 관리자 화면이 이 서버에 있으므로 다른 사이트에서 관리자 요청을 부를 수 없게 합니다.

관리자 키는 배포가 끝난 뒤 Cloudflare Worker의 **Settings → Variables and Secrets**에서도 추가할 수 있습니다. 출력된 Worker 주소를 MIRACLE의 라이선스 서버 주소로 사용합니다.

## 관리자 API

관리자 키는 `x-admin-key` 헤더로만 전달합니다. 브라우저 주소창이나 GitHub 코드에 넣지 마십시오.
텔레그램 번호가 켜져 있으면 아래 예처럼 키만으로 부르는 요청은 거부됩니다. 먼저 `POST /v1/admin/login`, `POST /v1/admin/login/verify`로
접속표를 받아 `x-admin-session` 헤더에 함께 넣어야 합니다(보통은 관리 화면을 쓰면 됩니다).

### 라이선스 생성

```powershell
$headers = @{ "x-admin-key" = "관리자키"; "content-type" = "application/json" }
$body = @{ customerName = "고객사"; maxDevices = 1; expiresAt = "2027-12-31T23:59:59+09:00"; features = @("nc-output", "shared-cut") } | ConvertTo-Json
Invoke-RestMethod -Method Post -Uri "https://license.example.workers.dev/v1/admin/licenses" -Headers $headers -Body $body
```

발급된 `licenseKey`를 고객에게 전달합니다. 인증에는 SHA-256 해시를 사용하며, 관리자 목록 표시를 위해 별도의 key_value도 보관하므로 데이터베이스와 관리자 권한을 보호해야 합니다.

### 기존 PC 활성화 해제

`GET /v1/admin/licenses`로 라이선스와 활성화 목록을 확인한 뒤, 해당 활성화 ID를 사용해 `POST /v1/admin/licenses/{licenseId}/revoke`를 호출합니다.

막은 PC는 라이선스 키를 다시 넣어도 활성화되지 않습니다(`device_revoked`, 2026-12-23). 다시 쓰게 하려면 같은 활성화 ID로 `POST /v1/admin/licenses/{licenseId}/restore`를 호출합니다.

### PC 고유값 (2026-12-23)

- PC 이름만 같게 하고 `license.json`을 복사하면 한 자리로 여러 대를 쓸 수 있었습니다. 프로그램(1.0.411부터)은 `deviceKey`(윈도우 설치 고유값의 해시)를 `/v1/activate`와 `/v1/check`에 함께 보냅니다.
- 서버는 처음 받은 값에 활성화를 묶고(`activations.device_key`), 그 뒤로 값이 다르거나 없는 요청은 `device_mismatch`(403)로 거절합니다. 그 PC는 라이선스 키로 다시 활성화해야 합니다.
- 값을 보내지 않는 예전 프로그램은 아직 묶이지 않은 활성화에서 그대로 돕니다.
- 표: `migrations/0015-device-key.sql`. 서버 코드를 올리기 전에 먼저 적용해야 합니다(코드가 이 칸을 읽으므로, 순서가 바뀌면 모든 PC의 확인이 실패합니다). 테스트: `node device-limit.test.mjs`.

## 프로그램 연결 규칙 (동시 사용 v2)

- 허용 대수는 설치/등록 대수가 아니라 현재 사용 중인 PC 수입니다.
- 프로세스마다 새 sessionId를 만들고 protocolVersion=2를 전송합니다.
- 실행 시: 저장된 활성화 토큰으로 POST /v1/check, purpose=startup. 최초 키 입력은 /v1/activate.
- NC 내보내기 직전: POST /v1/check, purpose=nc-export. 사용권을 새로 획득하지 않고 현재 세션만 확인합니다.
- 정상 종료: POST /v1/release로 해당 프로세스 사용권만 반환합니다. 추가 인증 요청이 아닙니다.
- 주기 확인(2026-12-12, 사장님 확정 "5분·15분"): 실행 중인 프로그램은 응답의 `heartbeatSeconds`(기본 300초 = 5분, `wrangler.toml`의 `SESSION_HEARTBEAT_SECONDS`로 60~3600초) 간격으로 POST /v1/check, purpose=heartbeat를 보냅니다. 사용권을 새로 획득하지 않고 현재 세션의 마지막 확인 시각(`license_sessions.last_seen_at`)만 고칩니다.
- 자동 만료: 주기 확인이 간격의 3배(기본 15분) 동안 없으면 서버가 그 세션을 스스로 풉니다(`expired=1`). PC 전원 차단·강제 종료·인터넷 끊김 뒤 남은 ‘사용 중’이 이렇게 풀립니다. 만료는 요청이 들어올 때(시작·확인·관리자 목록) 계산합니다.
- 되살리기: 만료된 프로그램이 다시 연결되어 주기 확인이나 NC 내보내기 확인을 보내면, 자리가 남아 있을 때 같은 세션을 되살립니다. 그 사이 다른 PC가 자리를 썼으면 `session_released`(403)로 거절하고, 그 PC가 종료한 뒤의 다음 확인에서 되살아납니다. 정상 종료했거나 관리자가 해제한 세션은 되살리지 않습니다.
- 주기 확인이 실패해도(인터넷 끊김 포함) 작업 중인 프로그램은 막지 않습니다. 막는 곳은 지금처럼 NC 내보내기 확인뿐입니다.
- 예전 프로그램 보호: 만료는 `heartbeat: true`로 시작했거나 주기 확인을 한 번이라도 보낸 세션(`last_seen_at`이 있는 세션)에만 적용합니다. 주기 확인을 보내지 않는 예전 프로그램의 세션은 지금처럼 만료되지 않습니다.
- 오프라인 유예는 없습니다. 응답 checkUntil은 캐시 인증에 사용하지 않습니다.
- 같은 PC의 여러 프로세스는 1대이며, 마지막 프로세스가 종료되어야 다른 PC에 자리가 납니다.
- 비정상 종료/종료 시 통신 실패는 주기 확인이 끊긴 지 15분 뒤 저절로 풀립니다. 바로 풀어야 하거나 예전 프로그램이면 관리자 화면의 ‘사용 중 PC / 해제’에서 해당 PC를 명시적으로 해제합니다.
- 해제된 프로세스는 다음 NC 내보내기가 거부됩니다. WS 저장 후 재실행하여 새 세션을 획득해야 합니다.
- 중지/만료/PC 인증 해제는 영구락보다 우선합니다. 작업 중인 프로그램은 다음 NC 내보내기에 반영됩니다.
- 관리 API: GET /v1/admin/licenses/{id}/sessions, POST /v1/admin/licenses/{id}/release-device (activationId).
- 0004-concurrent-sessions.sql을 적용한 서버와 v2 클라이언트를 함께 배포해야 합니다. 구형 클라이언트 요청은 426으로 업데이트를 안내합니다. 구형 오프라인 실행 파일 자체를 원격 변경할 수 없으므로 모든 PC에 새 버전을 설치해야 합니다.
- 주기 확인 배포 순서: ① `0013-session-heartbeat.sql` 적용(칸만 덧붙이므로 예전 서버 코드 그대로 동작) ② Worker 배포 ③ 주기 확인을 보내는 미라클 배포. 새 미라클이 예전 서버를 만나면 주기 확인만 거절(400)되고 사용권에는 영향이 없습니다.
- 관리 화면을 고칠 때: `admin-page.source.txt`를 고치고 `node build-admin-page.mjs`를 실행합니다(`src/admin-page.js`가 다시 만들어집니다).
- 테스트: Node.js 24에서 각 *.test.mjs 실행. admin-login.test.mjs는 2단계 인증·잠금·접속지 제한·기록을 봅니다(텔레그램은 가짜). device-limit.test.mjs(동시 사용)와 session-heartbeat.test.mjs(주기 확인·자동 만료·되살리기·예전 프로그램 보호)는 메모리 SQLite와 실제 Worker 라우트를 사용하며 운영 고객 데이터에 접근하지 않습니다.

## 조수 기록 모으기 (2026-12-02)

미라클의 검색창 조수가 AI에게 물은 문장과 읽은 결과를 고객 PC에서 받아 모읍니다. 자주 나오는 말을 프로그램의 자체 해석기로 옮겨 AI 없이 알아듣게 하려는 것입니다.

- 받는 주소: `POST /v1/assistant/log` — `activationToken`, `deviceId`, `entries`(한 번에 20줄까지). 활성화된 PC만 보낼 수 있고, 사용권(세션)은 잡지도 확인하지도 않습니다.
- 받는 내용: 작업자가 검색창에 적은 문장, 조수가 읽은 뜻, 설정값, 알아들었는지·실행했는지, 고객 PC의 시각. 도면·오더·고객 자료는 받지 않습니다.
- 한도: PC 하나가 하루 1,000줄. 넘친 줄은 받지 않고 `limited: true`로 답합니다. 같은 줄은 한 번만 남습니다.
- 보기: 관리 화면의 **조수 기록**(`GET /v1/admin/assistant`, 관리자 인증 필요). 같은 문장·같은 결과를 묶어 많이 나온 순서로 보여 주고, 표를 복사해 엑셀에 붙일 수 있습니다.
- 표: `assistant_log` (`migrations/0006-assistant-log.sql`). 라이선스를 삭제해도 모은 문장은 남고 고객사 이름만 '삭제된 라이선스'로 보입니다.
- 테스트: `node assistant-log.test.mjs`.

## AI 수리요청 (2026-12-06)

업체가 미라클의 **AI 수리요청** 창에서 문제 종류·설명과 파일(DWG·오더·WS)을 보내면, 사장님이 승인한 뒤 고쳐 업데이트하고 그 업체에 완료를 알립니다(`src/repair.js`).

- 업체 PC: `POST /v1/repair/request`(`activationToken`, `deviceId`, `category`, `message`, `files[{name,data(base64)}]`, `appVersion`). 파일은 5개, 모두 합쳐 약 6MB까지. PC 하나가 하루 5번(`REPAIR_DAILY_LIMIT`). 업체가 직접 붙인 파일만 받습니다.
- 사장님 알림: 텔레그램 비밀값이 있으면 업체 이름·종류·내용·파일 이름을 텔레그램으로 보냅니다. `ANTHROPIC_API_KEY`가 있으면 긴 글을 세 줄로 정리하고, 없거나 실패하면 쓴 글을 그대로 보냅니다.
- 사장님 PC(그린 도면 확인 PC로 지정된 PC만): `POST /v1/repair/queue`, `/v1/repair/file`, `/v1/repair/update`(`received`·`approved`·`done`(버전 필수)·`rejected`). 받음·완료·반려가 되면 서버의 파일 조각을 지웁니다. 받아 가지 않은 파일도 14일 뒤, 요청 글은 180일 뒤 지웁니다.
- 업체 PC: `POST /v1/repair/status`(자기 업체 요청 90일), `/v1/repair/seen`(완료 알림을 띄움).
- 표: `repair_requests`, `repair_request_chunks` (`migrations/0010-repair-requests.sql`). 테스트: `node repair-request.test.mjs`.

## 도면전개 학습 사례 (2026-12-07)

미라클 도면전개에서 사람이 엔진이 읽은 값(재질·두께·형상·치수 등)을 고친 사례와 엔진이 전개하지 못한 도면을 모읍니다(`src/unfold.js`). 사장님 지시로 고객 동의 없이 모든 PC에서 보냅니다. 보내는 것은 고른 영역의 선과 읽은 값·고친 값뿐입니다(도면 파일 전체·오더·WS 없음).

- 모든 PC: `POST /v1/unfold/case`(`activationToken`, `deviceId`, `case{id, outcome(corrected·reedited·failed), changes[], engine, final, appVersion, …}`). 같은 사례는 한 번만 남습니다. 한 건 약 1.4MB까지, PC 하나가 하루 300건. 받아 가지 않은 사례가 모두 합쳐 150MB를 넘으면 429로 돌려보내고 PC가 갖고 있다가 다음에 보냅니다.
- 사장님 PC(그린 도면 확인 PC로 지정된 PC만): `POST /v1/unfold/collect`(오래된 것부터 10건), `/v1/unfold/collected`(`ids[]`). 받아 간 사례는 서버에서 내용(`case_json`)을 지우고 업체·버전·고친 항목·크기만 남깁니다. 미라클이 켜질 때 `%LOCALAPPDATA%\HanCut\unfold-learning\collected`에 받아 둡니다(고객 자료: 커밋·업로드 금지).
- 표: `unfold_cases` (`migrations/0011-unfold-cases.sql`). 테스트: `node unfold-case.test.mjs`.

## 보안 원칙

- `ADMIN_API_KEY`, 고객 키, D1 덤프를 Git에 커밋하지 않습니다.
- 모든 요청은 HTTPS만 사용합니다.
- 관리자 API는 관리 화면에서만 호출하며 일반 프로그램에는 관리자 키를 포함하지 않습니다.
- 서버 연결 실패 시 실행과 NC 내보내기는 승인하지 않습니다. 이미 열린 작업 데이터는 삭제하지 않습니다.

## 도면전개: 끊긴 단면을 AI로 잇기 (2026-12-14)

미라클 도면전개의 'AI로 단면 잇기'가 고른 영역의 선 좌표·글자를 보내면, 서버가 사장님 키(`ANTHROPIC_API_KEY`)로 AI에게 판 두께 가운데 선을 읽혀 돌려줍니다(`src/unfold-section.js`).
- 주소: `POST /v1/unfold/section` — `activationToken`, `deviceId`, `lines`(line/arc/circle, 4,000개까지), `texts`. 활성화된 PC만 씁니다.
- 보낸 선·글자는 서버에 남기지 않습니다. 하루 한도는 그린 도면 사진 읽기와 함께 씁니다(`sketch_reads`, `SKETCH_DAILY_LIMIT`).
- 사장님 PC(그린 도면 확인 PC)가 지정돼 있으면 서버 키보다 먼저 그 PC의 Claude(사장님 Max 계정)가 읽습니다(2026-12-14 사장님 지시 "내 계정"). 단면은 `sketch_jobs`(`kind='section'`, `migrations/0014-section-queue.sql`)에 넣고 202(작업 번호)를 줍니다. 고객 PC: `POST /v1/unfold/section/result`. 사장님 PC: `/v1/unfold/section/queue`, `/job`(AI에게 줄 글·응답 모양), `/answer`. 답을 받으면 선·글자 조각은 지웁니다.
- 확인 PC도 AI 키도 없으면 503 `section_not_ready`.
- 테스트: `node unfold-section.test.mjs`(AI는 가짜).
