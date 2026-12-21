# Co-viewing Chat & Facial Reaction Collection Tool

[한국어](#한국어) · [English](#english)

---

## 한국어

여러 참가자가 원격으로 **같은 영상을 동시에 보며 채팅**하는 동안, 각 참가자의 **채팅**과 **웹캠 표정 프레임**을
**각자의 영상 재생 시각**에 맞춰 기록하는 웹 기반 데이터 수집 도구입니다.
경희대학교 소프트웨어융합캡스톤디자인 과제 「채팅과 표정을 정렬한 Co-viewing 웃음 반응 데이터 수집」을 위해 개발했습니다.

### 왜 만들었나

혼자 영상을 보는 시청자와 함께 웃어 주는 AI를 만들려면, 실제 시청자들이 **언제, 얼마나, 몇 명이** 웃는지에 대한 데이터가 필요합니다.
기존 시청자 반응 데이터는 표정(EEV, ReactioNet 등) 또는 채팅·탄막(VAD 등) 중 한 채널만 다루며,
채팅과 실제 시청자 표정을 같은 영상 시각에 정렬한 데이터는 찾기 어렵습니다. 이 도구는 그런 데이터를 모으기 위한 것입니다.

### 주요 기능

- **동시 시청**: 서버가 기준점(앵커: 영상 위치 + 서버 시각)만 보내고, 각 브라우저가 서버 시계를 추정해 현재 위치를 계산합니다.
  0.25~2초 차이는 재생 속도(0.95~1.05배)로 서서히 맞추고, 2초를 넘을 때만 위치를 이동합니다. 시작은 서버 시각 예약(카운트다운)으로 맞춥니다.
- **채팅**: 영상 재생 시각과 함께 기록되며, 입력을 시작한 시점과 쓰다 지운 입력의 시점·글자 수(내용 제외)도 남깁니다.
- **웹캠 표정**: 320×240, 초당 5장 JPEG를 영상이 실제로 재생되는 동안에만 저장합니다. 10초 단위로 묶어 업로드하고, 연결이 끊기면 재전송합니다.
- **얼굴 이탈 감지**: 브라우저 안에서 MediaPipe 얼굴 검출(초당 1회)로 얼굴이 3초 이상 보이지 않으면 참가자에게 경고하고 기록합니다.
- **진행자 대시보드**: 참가자별 접속·재생 위치·버퍼링·얼굴 상태 확인, 세션 시작·일시정지·공지.
- **설치 없이 참여**: 참가자는 크롬과 웹캠만 있으면 됩니다. 외부 CDN을 쓰지 않으며 모든 파일을 자체 서버에서 제공합니다.

### 시간 기준 (핵심 설계)

모든 기록의 분석용 시간은 벽시계가 아니라 **각 참가자 브라우저의 `video.currentTime`** 입니다.
참가자 간 재생이 조금 어긋나도, 한 사람의 채팅·표정은 그 사람이 실제로 본 장면에 정확히 묶입니다.
서버 시각은 참가자 간 순서를 맞추는 데만 씁니다.

### 실행 방법

요구 사항: Node.js 18 이상, Chrome, (원격 참가 시) [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/)

```bash
npm install
# videos/ 폴더에 영상을 넣고 (videos/README.md 참고)
# config.js 에서 참가자 ID, 영상 파일명 등을 설정
npm start
```

- 참가자 화면: `http://localhost:3000/`, 진행자 화면: `http://localhost:3000/admin.html`
- 웹캠은 HTTPS에서만 동작하므로, 원격 참가자는 터널 주소로 접속합니다.

```bash
cloudflared tunnel --protocol http2 --url http://localhost:3000
```

- 진행자 암호는 `config.local.example.js`를 `config.local.js`로 복사해 지정합니다(깃에 올라가지 않음). 환경 변수 `ADMIN_TOKEN`이 있으면 그 값이 우선합니다.

### 저장 구조

```
data/<세션ID>/
  session.json, events.jsonl, lobby_chat.jsonl
  segments/01_pretest, 02_main/
    segment.json
    chat.jsonl          # 재생 중 채팅 (영상 시각 포함)
    post_chat.jsonl     # 영상 종료 후 채팅
    participants/<ID>/
      frames/000001_t0000.167.jpg   # 일련번호_영상시각
      frames.jsonl      # 프레임별 영상 시각·재생 상태·얼굴 검출 결과
      playback.jsonl    # 재생 상태 변화·동기화 보정·타인 채팅 수신 시점·입력·탭 이탈 등
```

수집 데이터(`data/`)와 영상(`videos/`)은 이 저장소에 포함되어 있지 않습니다.

### 폴더 구성

| 경로 | 내용 |
|---|---|
| `config.js` | 실험 조건 (참가자 ID, 영상, 동기화, 웹캠, 업로드, 얼굴 감지, 화면 문구) |
| `server/` | Express + Socket.IO 서버, 세션 상태, 이벤트 처리, 파일 저장 |
| `public/js/` | 참가자 앱, 재생 동기화, 서버 시계 추정, 채팅, 웹캠 수집, 얼굴 감지, 진행자 화면 |
| `public/vendor/mediapipe/` | MediaPipe 얼굴 검출 라이브러리·모델 (자체 제공) |

### 검증

5인 리허설(실제 Chrome, Cloudflare 터널, 약 9분)에서 프레임·채팅 유실이 없었고, 참가자 간 재생 위치 차이는 20~82ms였습니다.
이후 추가한 기능(입력 시점 기록, 전체화면, 창 닫기 경고 기록 등)은 헤드리스 Chromium 2인 환경에서만 확인했습니다.

### 참고·사용한 오픈소스

| 이름 | 용도 | 라이선스 |
|---|---|---|
| [howardchung/watchparty](https://github.com/howardchung/watchparty) | 설계 참고 (포크 아님): `CMD:`/`REC:` 이벤트 이름 규칙, 앵커 기반 재생 위치 외삽, 임계값 기반 드리프트 보정, 참가자별 재생 위치 보고 | MIT |
| [Express](https://expressjs.com/) | 웹 서버 | MIT |
| [Socket.IO](https://socket.io/) | 실시간 통신 (재생 동기화, 채팅) | MIT |
| [Multer](https://github.com/expressjs/multer) | 프레임 업로드 처리 | MIT |
| [MediaPipe Tasks Vision](https://ai.google.dev/edge/mediapipe) 0.10.35 + BlazeFace short-range 모델 | 브라우저 내 얼굴 검출 (`public/vendor/mediapipe/NOTICE.md` 참고) | Apache 2.0 |
| [Cloudflare Tunnel (cloudflared)](https://github.com/cloudflare/cloudflared) | 로컬 서버를 HTTPS로 공개 (별도 설치) | Apache 2.0 |

분석 단계(이 저장소에 미포함)에서는 표정 프레임에서 [OpenFace 2.2](https://github.com/TadasBaltrusaitis/OpenFace)로 AU6·AU12를 추출했습니다.
리허설의 점검 영상으로는 Blender Foundation의 〈Big Buck Bunny〉(CC BY 3.0) 클립을 사용했습니다.

### 연구 윤리

이 도구는 참가자의 얼굴 이미지를 수집합니다. 사용 시 참가자 동의를 받고, 수집 데이터는 공개 저장소에 올리지 마세요.
실험 영상은 사용 권한이 있는 것만 쓰세요.

---

## English

A web-based tool that records each participant's **chat messages** and **webcam facial frames**,
time-stamped by **their own video playback time**, while several people remotely **watch the same video together and chat** (co-viewing).
Developed for the capstone project *"Time-Aligned Chat and Facial Reaction Data for Co-viewing Laughter"* (Software Convergence Capstone Design, Kyung Hee University).

### Motivation

An AI that laughs along with a solo viewer needs data on **when, how strongly, and how many** real viewers laugh.
Existing viewer-reaction datasets cover either facial expressions (e.g., EEV, ReactioNet) or chat/danmaku (e.g., VAD),
but rarely both aligned to the same video timestamp. This tool collects such data.

### Features

- **Synchronized playback**: the server broadcasts only an anchor (video position + server time); each browser estimates the server clock and computes the target position.
  Drift of 0.25–2 s is corrected by playback rate (0.95–1.05×); seeking happens only beyond 2 s. Start is scheduled on server time with a countdown.
- **Chat** logged with video time, plus typing-start time and the timing/length of abandoned inputs (content not stored).
- **Webcam frames**: 320×240 JPEG at 5 fps, captured only while the video is actually playing; uploaded in 10-second chunks with retry on disconnect.
- **Face-out-of-frame detection**: in-browser MediaPipe face detection (1 Hz); warns the participant and logs it after 3 s without a face.
- **Moderator dashboard**: per-participant connection, playback position, buffering, and face status; start/pause/notice controls.
- **No installation for participants**: Chrome and a webcam only. No external CDNs; all assets are self-hosted.

### Time base (key design)

Every analysis timestamp is the **participant's own `video.currentTime`**, not wall-clock time.
Even if playback drifts slightly between participants, each person's chat and frames are bound exactly to the scene they actually saw.
Server time is used only to order events across participants.

### Getting started

Requirements: Node.js ≥ 18, Chrome, and [cloudflared](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/) for remote participants.

```bash
npm install
# put videos in videos/ (see videos/README.md)
# edit config.js: participant IDs, video file names, etc.
npm start
```

- Participant page: `http://localhost:3000/`, moderator page: `http://localhost:3000/admin.html`
- Webcams require HTTPS, so remote participants join via a tunnel URL:

```bash
cloudflared tunnel --protocol http2 --url http://localhost:3000
```

- Set the moderator password by copying `config.local.example.js` to `config.local.js` (git-ignored). The `ADMIN_TOKEN` environment variable, if set, takes precedence.

### Output format

See the directory tree in the Korean section above. Per session and video segment, the tool writes `chat.jsonl` (chat during playback),
`post_chat.jsonl` (chat after the video ends), and per participant `frames/*.jpg` (named `<seq>_t<videoTime>.jpg`),
`frames.jsonl` (video time, playback state, face detection per frame), and `playback.jsonl` (playback state changes, sync corrections,
times others' messages were received, typing, tab/fullscreen events). Collected data (`data/`) and videos (`videos/`) are not included in this repository.

### Validation

In a 5-person rehearsal (real Chrome, Cloudflare tunnel, ~9 min), no frames or chat messages were lost and the playback offset between participants was 20–82 ms.
Features added afterwards (typing timestamps, fullscreen, leave-prompt logging) were tested only with headless Chromium and two simulated participants.

### Acknowledgements & third-party software

| Name | Use | License |
|---|---|---|
| [howardchung/watchparty](https://github.com/howardchung/watchparty) | Design reference (not a fork): `CMD:`/`REC:` event naming, anchor-based position extrapolation, threshold-based drift correction, per-participant position reports | MIT |
| [Express](https://expressjs.com/) | Web server | MIT |
| [Socket.IO](https://socket.io/) | Real-time messaging (sync, chat) | MIT |
| [Multer](https://github.com/expressjs/multer) | Frame upload handling | MIT |
| [MediaPipe Tasks Vision](https://ai.google.dev/edge/mediapipe) 0.10.35 + BlazeFace short-range model | In-browser face detection (see `public/vendor/mediapipe/NOTICE.md`) | Apache 2.0 |
| [Cloudflare Tunnel (cloudflared)](https://github.com/cloudflare/cloudflared) | Exposes the local server over HTTPS (installed separately) | Apache 2.0 |

In the analysis stage (not included here), AU6 and AU12 were extracted from the frames with [OpenFace 2.2](https://github.com/TadasBaltrusaitis/OpenFace).
The rehearsal's check clip was taken from Blender Foundation's *Big Buck Bunny* (CC BY 3.0).

### Ethics

This tool collects participants' face images. Obtain informed consent, and never publish collected data in a public repository.
Use only videos you have the right to show.
