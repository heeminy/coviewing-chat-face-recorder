/**
 * WatchLab 설정 파일
 * ─────────────────────────────────────────────────────────
 * 실험 조건을 바꾸려면 "이 파일만" 고치면 됩니다.
 * 서버를 재시작해야 반영됩니다.
 */

const config = {
  // 도구 버전. 세션마다 session.json에 기록되어 어느 버전으로 수집했는지 남습니다.
  toolVersion: "v3.0",

  // ── 서버 ────────────────────────────────────────────────
  port: process.env.PORT || 3000,

  // 진행자 대시보드 접속 비밀번호 (자리표시자).
  // 실제 비밀번호는 config.local.js(깃에 올라가지 않음)나 환경 변수 ADMIN_TOKEN으로 지정하세요.
  adminToken: "change-me",

  // ── 참가자 ──────────────────────────────────────────────
  // 미리 배부할 익명 ID 목록. 여기 없는 ID는 입장이 거부됩니다.
  participantIds: [
    "P01", "P02", "P03", "P04", "P05",
    "P06", "P07", "P08", "P09", "P10",
    // 테스트용
    "TEST1", "TEST2", "TEST3", "TEST4",
    "TEST5", "TEST6", "TEST7", "TEST8"
  ],

  // ── 영상 ────────────────────────────────────────────────
  video: {
    // videos/ 폴더 안의 파일명
    pretest: "pretest_1m.mp4", // 환경 점검용 짧은 영상 (720p·1Mbps로 변환한 것. 원본은 pretest.mp4)
    main: "main_1m.mp4",    // 본 실험 영상 (720p·1Mbps로 변환한 것. 원본은 main.mp4)

    // 본 영상을 시작 전에 통째로 내려받을지 여부.
    // false(기본): 지금처럼 스트리밍. 버퍼링은 대시보드 '버퍼링' 열로 확인.
    // true: 영상 전체를 브라우저 메모리로 받은 뒤에만 '시청 시작' 가능.
    //       (참가자 PC에 파일로 남지 않음. 리허설에서 버퍼링이 잦을 때만 켜세요)
    preload: false,
  },

  // ── 세션 진행 ───────────────────────────────────────────
  session: {
    // 모두가 "시청 시작"을 누르지 않아도, 이 시간이 지나면
    // 준비된 사람만으로 시작합니다.
    readyTimeoutSec: 60,

    // 시작 신호 후 실제 재생까지의 카운트다운(초).
    // 모든 참가자가 "같은 서버 시각"에 재생을 시작하도록 여유를 둡니다.
    startCountdownSec: 3,

    // 참가자가 자기 상태(재생 위치, 얼굴 상태 등)를 서버에 보고하는 주기(ms).
    statusIntervalMs: 1000,

    // 영상 길이를 이만큼(초) 넘기면 서버가 자동으로 종료 처리합니다.
    endGraceSec: 3,

    // 참가자가 '점검 영상 재생' / '시청 시작' / '지금 합류하기'를 누를 때
    // 화면 전체를 전체화면으로 전환합니다. (Esc로 해제 가능, 해제되면 복귀 버튼 표시)
    fullscreen: true,
  },

  // ── 재생 동기화 ─────────────────────────────────────────
  // 서버는 "시각 T에 영상 위치 V" 라는 기준(앵커)만 보내고,
  // 각자 브라우저가 서버 시계에 맞춰 현재 위치를 계산합니다.
  // 차이가 나면 되감지 않고 재생 속도를 살짝 바꿔 따라잡습니다.
  sync: {
    anchorHeartbeatMs: 5000,  // 앵커 재전송 주기
    clockPingIntervalMs: 5000, // 서버 시계 측정 주기
    controlIntervalMs: 500,   // 보정 판단 주기
    deadbandSec: 0.25,        // 이 이하 차이는 무시
    maxRateAdjust: 0.05,      // 재생 속도 조절 폭 (0.05 → 0.95~1.05배)
    seekThresholdSec: 2.0,    // 이보다 크게 벌어졌을 때만 위치 이동(seek)
    seekCooldownMs: 2000,     // seek 직후 이 시간 동안은 보정하지 않음
  },

  // ── 웹캠 수집 ───────────────────────────────────────────
  webcam: {
    width: 320,        // 낮은 해상도 (AU 추출에는 충분)
    height: 240,
    fps: 5,            // 초당 프레임 수 (5~6 권장. 웃는 표정은 0.5초 안팎이라 2fps는 정점을 놓치기 쉬움)
    jpegQuality: 0.6,  // 0~1. 높을수록 용량 증가 (0.6 ≈ 장당 9KB)
  },

  // ── 업로드 ──────────────────────────────────────────────
  upload: {
    // 모아둔 프레임을 서버로 보내는 주기(초).
    chunkIntervalSec: 10,
    // 한 번의 업로드 요청에 담는 최대 프레임 수.
    // 네트워크가 막혀 프레임이 쌓여도 이 크기로 나눠 보냅니다.
    // (서버는 요청당 400장까지 받음 → 반드시 400 미만)
    maxFramesPerRequest: 100,

    // 한 차례(chunkIntervalSec)에 보낼 최대 요청 수.
    // 연결 장애 후 쌓인 프레임을 이 속도로 나눠 따라잡습니다 (2 → 10초에 최대 200장).
    maxRequestsPerFlush: 2,

    // 업로드 요청 하나가 이 시간(초) 안에 끝나지 않으면 취소하고 다음 차례에 재시도
    requestTimeoutSec: 30,

    // 전송 못 한 프레임을 브라우저 메모리에 최대 몇 장까지 보관할지.
    // 실패해도 버리지 않고 계속 재시도하되, 이 수를 넘으면 가장 오래된 것부터 버림.
    // 3000장 ≈ 5fps 기준 10분, 약 30MB
    maxPendingFrames: 3000,
  },

  // ── 얼굴 감지 ───────────────────────────────────────────
  faceMonitor: {
    enabled: true,

    // true: MediaPipe 얼굴 검출 모델 사용 (우리 서버에서 제공, CDN 없음)
    // false: 밝기·화면 변화량만 보는 간이 판정 (얼굴 유무는 못 가림)
    useModel: true,

    // 얼굴 검출 주기(ms). 1000 = 1초에 한 번.
    detectIntervalMs: 1000,

    // 이 신뢰도(0~1) 이상이면 얼굴로 인정
    minConfidence: 0.5,

    // 검출 1회가 이 시간(ms)을 연속으로 넘기면 주기를 자동으로 2배로 늘립니다.
    // (느린 PC에서 다른 기능을 방해하지 않기 위한 안전장치)
    slowMs: 150,

    // 이 시간(초) 이상 연속으로 문제가 지속될 때만 경고합니다.
    warnAfterSec: 3,

    // 밝기 기준 (모델 사용 시에도 보조로 확인)
    minBrightness: 25,   // 평균 밝기가 이보다 어두우면 경고
    maxBrightness: 240,  // 이보다 밝으면 (역광/과노출) 경고
    minVariance: 180,    // (간이 판정 모드 전용) 화면 변화가 거의 없으면 경고
  },

  // ── 저장 ────────────────────────────────────────────────
  storage: {
    dataDir: "./data",
  },

  // ── 화면 문구 ───────────────────────────────────────────
  texts: {
    // 영상 위 공지. 진행자 대시보드에서 실시간 변경 가능.
    notice: "",

    // 시청 전 안내 화면에 보이는 주의사항
    cautions: [
      "다른 탭이나 창으로 이동하지 마세요. 녹화가 중단될 수 있습니다.",
      "영상을 보며 떠오르는 반응을 편하게 채팅으로 남겨 주세요.",
      "얼굴이 화면 안에 들어오도록 자세를 유지해 주세요.",
    ],

    // 얼굴이 안 보일 때 참가자에게 보이는 경고
    faceWarning: "웹캠에 얼굴이 찍히도록 조정해 주세요.",
  },
};

// ── 로컬 설정 덮어쓰기 ───────────────────────────────────
// config.local.js가 있으면 그 값으로 위 설정을 덮어씁니다 (비밀번호 등, 깃에 올리지 않음).
// 예시는 config.local.example.js 참고. 우선순위: 환경 변수 > config.local.js > 이 파일.
function merge(base, over) {
  for (const [k, v] of Object.entries(over || {})) {
    if (v && typeof v === "object" && !Array.isArray(v) && base[k] && typeof base[k] === "object") {
      merge(base[k], v);
    } else {
      base[k] = v;
    }
  }
  return base;
}

try {
  merge(config, require("./config.local.js"));
} catch (e) {
  if (e.code !== "MODULE_NOT_FOUND" || !String(e.message).includes("config.local")) throw e;
}

if (process.env.ADMIN_TOKEN) config.adminToken = process.env.ADMIN_TOKEN;

if (config.adminToken === "change-me") {
  console.warn("[경고] 진행자 비밀번호가 기본값(change-me)입니다. config.local.js에서 바꾸세요.");
}

module.exports = config;
