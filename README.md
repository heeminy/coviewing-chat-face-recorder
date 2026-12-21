# Co-viewing Chat & Facial Reaction Collection Tool

여러 참가자가 원격으로 같은 영상을 동시에 보며 채팅하는 동안, 각자의 **채팅**과 **웹캠 표정 프레임**을 **각자의 영상 재생 시각**에 맞춰 기록하는 웹 기반 수집 도구입니다.
경희대학교 소프트웨어융합캡스톤디자인 과제 「채팅과 표정을 정렬한 Co-viewing 웃음 반응 데이터 수집」을 위해 개발했습니다.

### 주요 기능

- **동시 시청**: 서버는 기준점(영상 위치 + 서버 시각)만 보내고, 각 브라우저가 현재 위치를 계산합니다. 0.25\~2초 차이는 재생 속도(0.95\~1.05배)로 맞추고, 2초를 넘을 때만 위치를 이동합니다.
- **채팅**: 영상 재생 시각, 입력 시작 시점, 쓰다 지운 입력의 시점·글자 수(내용 제외)를 기록합니다.
- **웹캠 표정**: 320×240, 초당 5장 JPEG를 영상 재생 중에만 저장하고, 10초 단위로 업로드합니다(끊기면 재전송).
- **얼굴 이탈 감지**: MediaPipe 얼굴 검출(초당 1회)로 3초 이상 얼굴이 없으면 경고하고 기록합니다.
- **진행자 대시보드**: 참가자별 접속·재생 위치·버퍼링·얼굴 상태 확인, 시작·일시정지·공지.
- 참가자는 크롬과 웹캠만 있으면 되고, 외부 CDN 없이 모든 파일을 자체 서버에서 제공합니다.

### 시간 기준

 **각 참가자 브라우저의 `video.currentTime`** 를 기준으로 채팅·표정 데이터를 정렬합니다. 서버 시각은 참가자 간 순서를 맞추는 데만 사용합니다.

### 실행 방법

요구 사항: Node.js 18 이상, Chrome, (원격 참가 시) [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/)

```bash
npm install
# videos/ 에 영상 넣기 (videos/README.md 참고), config.js 에서 참가자 ID·영상 파일명 등 설정
npm start
cloudflared tunnel --protocol http2 --url http://localhost:3000   # 원격 참가자용 HTTPS 주소 (웹캠은 HTTPS 필요)
```

- 참가자 화면 `/`, 진행자 화면 `/admin.html`
- 진행자 암호는 `config.local.example.js`를 `config.local.js`로 복사해 지정합니다. 환경 변수 `ADMIN_TOKEN`이 있으면 그 값이 우선합니다.

### 저장 구조

```
data/<세션ID>/
  session.json, events.jsonl, lobby_chat.jsonl
  segments/01_pretest, 02_main/
    segment.json
    chat.jsonl          # 재생 중 채팅
    post_chat.jsonl     # 영상 종료 후 채팅
    participants/<ID>/
      frames/000001_t0000.167.jpg   # 일련번호_영상시각
      frames.jsonl      # 프레임별 영상 시각·재생 상태·얼굴 검출 결과
      playback.jsonl    # 재생 상태 변화·동기화 보정·타인 채팅 수신·입력·탭 이탈 등
```

수집 데이터(`data/`)와 영상(`videos/`)은 저장소에 포함되어 있지 않습니다.

### 폴더 구성

| 경로 | 내용 |
|---|---|
| `config.js` | 실험 조건 (참가자 ID, 영상, 동기화, 웹캠, 업로드, 얼굴 감지, 화면 문구) |
| `server/` | Express + Socket.IO 서버, 세션 상태, 이벤트 처리, 파일 저장 |
| `public/js/` | 참가자 앱, 재생 동기화, 서버 시계 추정, 채팅, 웹캠 수집, 얼굴 감지, 진행자 화면 |
| `public/vendor/mediapipe/` | MediaPipe 얼굴 검출 라이브러리·모델 |

### 참고·사용한 오픈소스

| 이름 | 용도 | 라이선스 |
|---|---|---|
| [howardchung/watchparty](https://github.com/howardchung/watchparty) | 설계 참고(포크 아님): `CMD:`/`REC:` 이벤트 이름, 앵커 기반 위치 계산, 임계값 기반 드리프트 보정, 참가자별 위치 보고 | MIT |
| [Express](https://expressjs.com/) | 웹 서버 | MIT |
| [Socket.IO](https://socket.io/) | 실시간 통신 | MIT |
| [Multer](https://github.com/expressjs/multer) | 프레임 업로드 처리 | MIT |
| [MediaPipe Tasks Vision](https://ai.google.dev/edge/mediapipe) 0.10.35 + BlazeFace short-range | 브라우저 내 얼굴 검출 (`public/vendor/mediapipe/NOTICE.md`) | Apache 2.0 |
| [cloudflared](https://github.com/cloudflare/cloudflared) | 로컬 서버를 HTTPS로 공개 (별도 설치) | Apache 2.0 |
