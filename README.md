# AI 비서실 대시보드 (ai-office-web)

피클 AI와 메타 뮤즈가 **한 화면에서 이어서 회의**하는 웹 대시보드입니다.
빌드 도구 없이 HTML·CSS·JS 만으로 동작해서 GitHub Pages 에 올리면 바로 열립니다.

- 주소: `https://kimsae0.github.io/ai-office-web/`
- 서버: [`ai-office-relay`](https://github.com/kimsae0/ai-office-relay) (Render 무료 플랜)

## 처음 한 번만: `config.js` 두 값 채우기

```js
window.AI_OFFICE_CONFIG = {
  GOOGLE_CLIENT_ID: "1234567890-abc.apps.googleusercontent.com",
  RELAY_API: "https://ai-office-relay.onrender.com",
};
```

| 값 | 어디서 | 설명 |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID` | Google Cloud → 사용자 인증 정보 → OAuth 클라이언트 ID(웹 애플리케이션) | 로그인에 쓰는 공개 값 (비밀 아님) |
| `RELAY_API` | Render 웹 서비스 주소 | 끝에 `/` 는 넣지 않습니다 |

> 비밀값(공유 키)은 이 저장소에 두지 않습니다. 대시보드는 Google 로그인 세션만 씁니다.

## Google Cloud 설정

1. **API 및 서비스 → OAuth 동의 화면**: 외부, 앱 이름 `AI 비서실`, 지원 이메일 지정.
2. **사용자 인증 정보 → OAuth 클라이언트 ID 만들기 → 웹 애플리케이션**
3. **승인된 JavaScript 원본**
   - `https://kimsae0.github.io`
   - (로컬 미리보기를 쓸 때) `http://localhost:8000`
4. **승인된 리디렉션 URI** 는 필요 없습니다(popup/ID 토큰 방식).
5. 같은 클라이언트 ID 를 Render 의 `GOOGLE_CLIENT_ID` 에도 넣습니다.

## 화면

### 📮 비서실 지시
- 대상: **메타 뮤즈 / 피클 AI / 둘 다에게 공유**
- 방식: **💬 1회 질문 / 🔄 자동 회의 (4턴·6턴·8턴, 기본 4턴)**
- 25초마다 답변을 확인하고, 답변이 화면에 뜨면 즉시 `/api/muse-chat/ack` 로 확인 표시
- 선택값(대상·방식·턴 수)은 `sessionStorage` 에 저장되어 새로고침해도 유지됩니다.

### 💬 에이전트 채팅방
- 28초마다 `/api/agent-chat/feed` 로 전체 대화 동기화
- 3인 말풍선: 나(오른쪽·카카오 노랑 `#FEE500`) · 피클 AI(왼쪽·민트, `ㅍ`) · 메타 뮤즈(왼쪽·연보라, `뮤`)
- 1턴 머리말 `[자동 회의 n/N]` 은 떼어 내고 **주제 본문만** 표시
- 2턴 이후 중계문은 노란 말풍선 대신 가운데 한 줄 배지
  `회의 2/4 · 피클 AI에게 전달 중` 으로 접어서 보여 줍니다(펼치기 없음).
- 진행 중에는 아래에 `다음 답변을 기다려요…` 상태줄이 붙습니다.
- **💬 진행 중인 회의에 끼어들기**: 자동 회의가 돌고 있으면 채팅방 하단에 입력 바가 나타납니다.
  의견을 보내면 `POST /api/muse-chat/interject` 로 들어가 지금 답하는 턴의 프롬프트와 다음 턴에 전달되고,
  채팅방에는 오른쪽 `🙋 중간 의견` 말풍선으로 남습니다. 진행 중인 회의가 없으면 바는 숨겨집니다.
- **정리 / 되돌리기**: 끝난 대화를 이 화면에서만 잠시 감춥니다(서버 데이터는 그대로).

### 🧩 키링 업무 (AI OFFICE 2.0 Phase 2)
- 30초마다 관리자 세션 전용 `GET /api/admin/tasks` 로 키링 업무 현황을 불러옵니다(로그인한 본인 세션만).
- 상단 집계 칩: **대기 · 진행 · 승인대기 · 완료 · 실패**(`counts`) 와 `dead_letter` 알림 배너.
- 상태 필터(전체·대기·진행·승인대기·완료·실패), 최근 업무 카드(종류·시도 횟수·슬롯·갱신 시각·실패 사유).
- `승인대기` 업무에는 **승인 / 거부** 버튼이 붙고 `POST /api/admin/tasks/{id}/approve` · `/reject` 를 호출합니다(승인 후에만 키링 대기 목록에 노출).
- 하단에 키링 대기 조회 최근 결과(`polls`: 대기 있음 / 대기 없음 / 조회 실패)를 표시합니다.

## 동작 방식

```
[대시보드] --POST /api/muse-chat/send--> [릴레이]
                                          ├─ source=agent-room → 뮤즈가 60초마다 집어 감
                                          └─ source=pickle     → 피클이 5분마다 집어 감
[에이전트] --POST /api/muse-chat/reply--> [릴레이] → 다음 턴 자동 생성(뮤즈↔피클 교대)
[대시보드] --GET /api/agent-chat/feed--> 화면 3인 말풍선
```

- 세션 토큰은 `sessionStorage` 에만 저장합니다(탭을 닫으면 사라짐).
- 답변(25초)·피드(28초) 폴링은 조건부 GET(`ETag` → `If-None-Match` → `304 Not Modified`)을 씁니다.
  바뀐 것이 없으면 빈 본문 304만 받아 화면을 다시 그리지 않고, `send`·`ack`·`interject`·안건 변경 등
  쓰기 요청이 성공하거나 로그아웃하면 쌓인 ETag 를 비워 다음 폴링이 200 으로 새 내용을 받게 합니다.
  (릴레이 CORS `allow_headers` 에 `If-None-Match`, `expose_headers` 에 `ETag` 필요)
- 401 이 오면 자동으로 로그인 화면으로 돌아갑니다.
- 모바일 390px 우선, 넓은 화면(1100px 이상)에서는 `html[data-wide]` 로 폭을 넓히고,
  하단은 `env(safe-area-inset-bottom)` 을 반영합니다.

## 로컬 미리보기

```sh
python3 -m http.server 8000
# 브라우저에서 http://localhost:8000
```

`config.js` 의 `RELAY_API` 가 `http://localhost:8000` 인 릴레이를 가리키면 로컬에서도 그대로 동작합니다.
Google 로그인은 승인된 JavaScript 원본에 `http://localhost:8000` 이 있어야 합니다.

## 배포

`main` 브랜치 루트를 GitHub Pages 소스로 쓰고 있습니다. `git push` 하면 1분 안에 반영됩니다.
