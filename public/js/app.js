/**
 * 참가자 화면 오케스트레이션
 * ─────────────────────────────────────────────────────────
 * 각 모듈(net/clock/player/webcam/faceMonitor/chat)을 엮기만 합니다.
 *
 * 녹화(저장) 규칙 — recordingSegId()
 *   세그먼트(점검 영상 또는 본 영상)가 실제로 재생을 시작한 순간부터
 *   영상이 끝날 때까지만 프레임을 저장합니다. 진행자 일시정지 중에는
 *   저장하지 않습니다. 버퍼링·위치 이동 중 프레임은 저장하되
 *   playState로 표시합니다(사후에 걸러낼 수 있도록).
 */

import { createNet } from "./net.js";
import { createClock } from "./clock.js";
import { createPlayer } from "./player.js";
import { createWebcam } from "./webcam.js";
import { createFaceMonitor } from "./faceMonitor.js";
import { createChat } from "./chat.js";

const $ = (id) => document.getElementById(id);

const ui = {
  gate: $("gate"),
  gateForm: $("gateForm"),
  gateInput: $("gateInput"),
  gateError: $("gateError"),
  stage: $("stage"),
  notice: $("notice"),
  video: $("video"),
  cautions: $("cautions"),
  overlay: $("overlay"),
  overlayTitle: $("overlayTitle"),
  overlayText: $("overlayText"),
  overlayBtn: $("overlayBtn"),
  overlayCount: $("overlayCount"),
  preview: $("preview"),
  camState: $("camState"),
  camWarn: $("camWarn"),
  camToggle: $("camToggle"),
  myId: $("myId"),
  chatList: $("chatList"),
  chatForm: $("chatForm"),
  chatInput: $("chatInput"),
  connDot: $("connDot"),
  fsWarn: $("fsWarn"),
  fsBtn: $("fsBtn"),
};

let net, clock, player, webcam, faceMonitor, chat;
let settings = null;
let participantId = null;
let statusTimer = null;
let countdownTimer = null;

// 세그먼트 상태
let segment = null;       // { id, kind, video }
let segEnded = false;     // 서버가 이 세그먼트를 끝냈는가
let latestAnchor = null;  // 서버가 보낸 마지막 앵커
let joinedSync = false;   // 본 영상에 합류(자동재생 해제)했는가
let webcamOk = null;
let preloadPct = null;    // 사전 다운로드 진행률 (옵션 켰을 때만)
let mainSrc = null;       // 본 영상 주소 (사전 다운로드 시 Blob URL)
let endSeq = 0;            // handleEnd 호출 번호 (이전 전송 대기 루프를 무효화하는 용도)
let uploadsDone = false;   // 영상 종료 후 밀린 프레임 전송이 끝났는가 (창 닫기 경고 해제)
let curPhase = null;      // 이 화면이 알고 있는 현재 단계 (재연결 시 비교용)
let skipLeaveWarning = false; // 진행자의 '새 세션'으로 화면을 새로고침할 때는 경고하지 않음
let fsWanted = false;         // 전체화면을 한 번이라도 요청했는가 (해제 안내 표시 기준)
let wasDisconnected = false;

const r3 = (v) => Math.round(v * 1000) / 1000;

// ── 녹화 판단 ──────────────────────────────────────────────
function recordingSegId() {
  if (!segment || segEnded || !player) return null;
  const wantMode = segment.kind === "main" ? "sync" : "free";
  if (player.mode !== wantMode) return null;
  if (!player.started || player.ended || player.anchorPaused) return null;
  // 재개 카운트다운(일시정지 후 다시 재생 직전) 동안은 저장하지 않음
  if (player.mode === "sync" && player.msUntilStart() > 0) return null;
  return segment.id;
}

/** 재생 로그 1건 (playback.jsonl). 세그먼트 진행 중일 때만 */
function plog(row) {
  if (!segment || segEnded || !webcam) return;
  webcam.log(segment.id, row);
}

// ── 입장 ───────────────────────────────────────────────────
ui.gateForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const id = ui.gateInput.value.trim().toUpperCase();
  if (!id) return;

  ui.gateError.textContent = "";
  const res = await net.request("CMD:join", { participantId: id });

  if (!res) {
    ui.gateError.textContent = "서버에 연결할 수 없습니다. 잠시 후 다시 시도해 주세요.";
    return;
  }
  if (!res.ok) {
    ui.gateError.textContent = res.error;
    return;
  }

  participantId = res.participantId;
  settings = res.settings;
  // 연결이 끊겼다 다시 붙으면 서버가 이 ID로 신원을 자동 복구
  net.setIdentity(participantId);
  ui.myId.textContent = participantId;

  ui.cautions.innerHTML = "";
  for (const c of settings.cautions) {
    const li = document.createElement("li");
    li.textContent = c;
    ui.cautions.appendChild(li);
  }

  clock = createClock(net, { intervalMs: settings.sync.clockPingIntervalMs });
  clock.start();

  faceMonitor = createFaceMonitor(settings.faceMonitor, { faceWarning: settings.faceWarning });
  webcam = createWebcam({
    settings,
    faceMonitor,
    onStatus: (s) => {
      webcamOk = s.webcamOk;
      if (!s.webcamOk) {
        setCamWarn("카메라가 동작하지 않습니다. 페이지를 새로고침해 주세요.");
        ui.camState.dataset.state = "error";
        forceCam(true);
      }
    },
  });

  player = createPlayer(ui.video, settings, {
    clock,
    log: (row) => plog(row),
  });
  player.onDuration(reportDuration);
  player.onEnded(onVideoEnded);

  faceMonitor.onChange((st) => {
    if (webcamOk === false) return;
    if (!st.ok) {
      setCamWarn(st.reason);
      ui.camState.dataset.state = "warn";
      forceCam(true);
    } else {
      setCamWarn(null);
      ui.camState.dataset.state = "ok";
      forceCam(false);
    }
  });

  chat = createChat({
    listEl: ui.chatList,
    inputEl: ui.chatInput,
    formEl: ui.chatForm,
    net,
    myId: participantId,
    getContext: () => ({
      segId: recordingSegId(),
      videoTime: r3(player.currentTime()),
    }),
    onSeen: (p) => {
      const seg = recordingSegId();
      if (!seg) return;
      webcam.log(seg, {
        type: "chat_seen",
        msgId: p.msgId,
        from: p.participantId,
        senderVideoTime: p.videoTime,
        videoTime: r3(player.currentTime()),
        clientTime: Date.now(),
        serverTimeEst: Math.round(clock.now()),
      });
    },
    // v3: 영상 재생 중 시작한 '입력 한 번'을 재생 로그에 기록 (내용 없이 시점·글자 수만)
    onTypingLog: (segId, row) => webcam?.log(segId, row),
  });

  ui.gate.hidden = true;
  ui.stage.hidden = false;

  setNotice(res.state.notice);
  applyPhase(res.state);

  clearInterval(statusTimer);
  statusTimer = setInterval(sendStatus, settings.session.statusIntervalMs);

  if (res.rejoined) chat.system("다시 연결되었습니다.");

  await startWebcam();
});

async function startWebcam() {
  try {
    await webcam.start({
      pid: participantId,
      previewEl: ui.preview,
      frameMeta: () => {
        const segId = recordingSegId();
        if (!segId) return null;
        return {
          segId,
          videoTime: r3(player.currentTime()),
          capturedAt: Date.now(),
          serverTimeEst: Math.round(clock.now()),
          playState: player.playState(),
          rate: player.rate,
        };
      },
    });
  } catch (err) {
    console.error(err);
    webcamOk = false;
    setCamWarn("카메라 권한이 필요합니다. 주소창의 카메라 아이콘에서 허용해 주세요.");
    ui.camState.dataset.state = "error";
  }
}

function sendStatus() {
  if (!player) return;
  const face = faceMonitor?.state || {};
  net.emit("CMD:status", {
    segId: segment?.id || null,
    recording: !!recordingSegId(),
    videoTime: r3(player.currentTime()),
    driftMs: player.driftMs,
    rate: player.rate,
    playState: player.mode === "idle" ? "idle" : player.playState(),
    buffering: player.stats,
    rttMs: clock?.rttMs ?? null,
    offsetMs: clock?.offsetMs ?? null,
    transport: net.transport,
    preload: preloadPct,
    pendingFrames: webcam?.pending ?? null,
    droppedFrames: webcam?.stats.dropped ?? 0,
    webcamOk,
    face: {
      ok: face.ok !== false,
      reason: face.reason || null,
      lostSec: face.lostSec || 0,
      mode: face.mode || null,
      ms: face.ms ?? null,
    },
  });
}

function reportDuration() {
  if (!segment || !player?.duration) return;
  // 지금 재생 모드가 세그먼트 종류와 맞을 때만 (다른 영상 길이를 보내지 않도록)
  const wantMode = segment.kind === "main" ? "sync" : "free";
  if (player.mode !== wantMode) return;
  net.emit("CMD:duration", { segId: segment.id, duration: player.duration });
}

function onVideoEnded() {
  if (!segment) return;
  chat?.snapshotTyping();
  net.emit("CMD:ended", { segId: segment.id, videoTime: r3(player.currentTime()) });
  webcam.flushNow();
  if (segment.kind === "pretest") {
    showOverlay({
      title: "점검 완료",
      text: "소리와 카메라가 괜찮았다면 진행자의 안내를 기다려 주세요.",
      cautions: true,
    });
  } else {
    showOverlay({
      title: "영상이 끝났습니다",
      text: "잠시만 기다려 주세요.",
    });
  }
}

function setCamWarn(text) {
  if (!text) {
    ui.camWarn.hidden = true;
    ui.camWarn.textContent = "";
  } else {
    ui.camWarn.hidden = false;
    ui.camWarn.textContent = text;
  }
}

// ── 캠 미리보기 표시 제어 ──────────────────────────────────
// 시청 중에는 시선을 빼앗기지 않도록 기본적으로 숨깁니다.
//   1) 참가자가 '캠 확인' 버튼을 누름 (몇 초 뒤 자동으로 닫힘)
//   2) 얼굴이 안 잡히는 등 문제가 생김 (해결될 때까지 유지)
//   3) 시청 전 단계(대기/점검/준비)
const PEEK_MS = 6000;
const AUTO_CLOSE_MS = 2500;
const DISMISS_GRACE_MS = 15000;

let camPeeking = false;
let camForced = false;
let camPreStage = true;
let dismissedAt = 0;
let peekTimer = null;
let unforceTimer = null;

function applyCamVisibility() {
  const visible = camPeeking || camForced || camPreStage;
  ui.camState.classList.toggle("is-hidden", !visible);
  if (ui.camToggle) {
    ui.camToggle.textContent = visible ? "캠 숨기기" : "캠 확인";
    ui.camToggle.dataset.forced = camForced ? "1" : "0";
  }
}

function peekCam(on) {
  clearTimeout(peekTimer);
  camPeeking = on;
  applyCamVisibility();
  if (on) {
    peekTimer = setTimeout(() => {
      camPeeking = false;
      applyCamVisibility();
    }, PEEK_MS);
  }
}

function forceCam(on) {
  if (on) {
    if (Date.now() - dismissedAt < DISMISS_GRACE_MS) return;
    clearTimeout(unforceTimer);
    if (!camForced) {
      camForced = true;
      applyCamVisibility();
    }
  } else if (camForced) {
    clearTimeout(unforceTimer);
    unforceTimer = setTimeout(() => {
      camForced = false;
      applyCamVisibility();
    }, AUTO_CLOSE_MS);
  }
}

function setCamPreStage(on) {
  camPreStage = on;
  if (on) dismissedAt = 0;
  applyCamVisibility();
}

ui.camToggle?.addEventListener("click", () => {
  const visible = camPeeking || camForced || camPreStage;
  if (visible) {
    clearTimeout(peekTimer);
    clearTimeout(unforceTimer);
    camPeeking = false;
    camForced = false;
    camPreStage = false;
    dismissedAt = Date.now();
    applyCamVisibility();
  } else {
    dismissedAt = 0;
    peekCam(true);
  }
});

function setNotice(text) {
  if (text && text.trim()) {
    ui.notice.textContent = text;
    ui.notice.hidden = false;
  } else {
    ui.notice.hidden = true;
  }
}

// ── 오버레이 (안내/버튼) ───────────────────────────────────
function showOverlay({ title, text, button, onClick, cautions = false, disabled = false }) {
  ui.overlayTitle.textContent = title || "";
  ui.overlayText.textContent = text || "";
  ui.overlayCount.textContent = "";
  ui.cautions.hidden = !cautions;
  if (button) {
    ui.overlayBtn.hidden = false;
    ui.overlayBtn.disabled = disabled;
    ui.overlayBtn.textContent = button;
    ui.overlayBtn.onclick = onClick;
  } else {
    ui.overlayBtn.hidden = true;
  }
  ui.overlay.hidden = false;
}

function hideOverlay() {
  ui.overlay.hidden = true;
}

// ── 단계 처리 ──────────────────────────────────────────────
function applyPhase(state) {
  curPhase = state.phase;
  setCamPreStage(state.phase !== "playing" && state.phase !== "ended");

  switch (state.phase) {
    case "idle":
      showOverlay({
        title: "대기 중",
        text: "진행자가 시작할 때까지 기다려 주세요. 그동안 카메라에 얼굴이 잘 나오는지 확인해 주세요.",
        cautions: true,
      });
      break;

    case "pretest":
      setSegment(state.segment);
      startPretest(state.segment?.video || settings.video.pretest);
      break;

    case "ready":
      setSegment(null);
      showReadyGate();
      break;

    case "playing":
      // 진행 중 합류(늦은 입장·새로고침)
      if (state.anchor) {
        latestAnchor = state.anchor;
        setSegment({ id: state.anchor.segId, kind: "main", video: state.anchor.video });
      }
      loadMain();
      showJoinOverlay();
      break;

    case "ended":
      showOverlay({ title: "시청이 끝났습니다", text: "참여해 주셔서 감사합니다." });
      break;
  }
  updateFsWarn();
}

function setSegment(seg) {
  if (seg && segment && seg.id === segment.id) return;
  segment = seg;
  segEnded = false;
}

function startPretest(file) {
  player.load("/videos/" + file);
  showOverlay({
    title: "환경 점검",
    text: "짧은 영상으로 소리와 카메라가 잘 동작하는지 확인합니다. 소리가 들리는지, 오른쪽 미리보기에 얼굴이 보이는지 확인해 주세요.",
    button: "점검 영상 재생",
    cautions: true,
    onClick: async () => {
      enterFullscreen(); // 클릭 직후에 호출해야 브라우저가 허용함
      await player.unlock();
      hideOverlay();
      await player.playFree(0);
      reportDuration();
    },
  });
}

function loadMain() {
  if (mainSrc) {
    player.load(mainSrc);
    return;
  }
  player.load("/videos/" + settings.video.main);
}

function showReadyGate() {
  joinedSync = false;
  const usePreload = !!settings.video.preload && !mainSrc;
  loadMain();

  showOverlay({
    title: "본 영상 준비",
    text: "준비되면 아래 버튼을 눌러 주세요. 모두가 누르면 바로 시작하고, 그렇지 않더라도 잠시 후 자동으로 시작합니다.",
    button: "시청 시작",
    cautions: true,
    disabled: usePreload,
    onClick: async () => {
      enterFullscreen();
      await player.unlock();
      joinedSync = true;
      net.emit("CMD:ready");
      ui.overlayBtn.hidden = true;
      ui.overlayTitle.textContent = "곧 시작합니다";
      ui.overlayText.textContent = "다른 참가자를 기다리는 중입니다.";
      if (latestAnchor) onAnchor(latestAnchor);
    },
  });

  if (usePreload) {
    preloadPct = 0;
    ui.overlayCount.textContent = "영상을 받는 중… 0%";
    player
      .preload("/videos/" + settings.video.main, (p) => {
        if (p === null) return;
        preloadPct = Math.round(p * 100);
        ui.overlayCount.textContent = `영상을 받는 중… ${preloadPct}%`;
      })
      .then((url) => {
        if (url) {
          mainSrc = url;
          player.load(url);
          ui.overlayCount.textContent = "영상 준비 완료";
        } else {
          preloadPct = null;
          ui.overlayCount.textContent = "";
        }
        ui.overlayBtn.disabled = false;
      });
  }
}

/** 늦게 들어왔거나 '시청 시작'을 누르지 않은 경우: 버튼으로 합류 */
function showJoinOverlay() {
  showOverlay({
    title: "진행 중인 영상에 합류",
    text: "버튼을 누르면 현재 재생 중인 지점부터 함께 보게 됩니다.",
    button: "지금 합류하기",
    onClick: async () => {
      enterFullscreen();
      await player.unlock();
      joinedSync = true;
      setCamPreStage(false);
      hideOverlay();
      if (latestAnchor) onAnchor(latestAnchor);
    },
  });
}

// ── 본 영상 앵커 처리 ──────────────────────────────────────
function onAnchor(a) {
  curPhase = "playing";
  updateFsWarn();
  latestAnchor = a;
  if (!segment || segment.id !== a.segId) {
    setSegment({ id: a.segId, kind: "main", video: a.video });
  }
  if (!joinedSync) {
    // 아직 버튼을 누르지 않음(시작 시점에 미준비) → 합류 버튼
    if (player.mode !== "sync" && ui.overlayBtn.hidden !== false) {
      loadMain();
      setCamPreStage(false);
      showJoinOverlay();
    } else if (ui.overlayBtn.textContent === "시청 시작") {
      ui.overlayBtn.textContent = "지금 합류하기";
      ui.overlayTitle.textContent = "영상이 시작되었습니다";
      ui.overlayText.textContent = "버튼을 누르면 현재 재생 중인 지점부터 함께 보게 됩니다.";
    }
    return;
  }

  const prevPaused = player.anchorPaused;
  player.setAnchor(a);
  reportDuration();
  setCamPreStage(false);

  if (a.paused) {
    chat.system("진행자가 영상을 일시정지했습니다.");
    return;
  }
  if (prevPaused) chat.system("영상이 다시 재생됩니다.");

  // 카운트다운
  clearInterval(countdownTimer);
  const tick = () => {
    const ms = player.msUntilStart();
    if (ms > 0) {
      showOverlay({ title: "곧 시작합니다", text: String(Math.ceil(ms / 1000)) });
    } else {
      clearInterval(countdownTimer);
      hideOverlay();
    }
  };
  if (player.msUntilStart() > 0) {
    tick();
    countdownTimer = setInterval(tick, 200);
  } else {
    hideOverlay();
  }
}

// ── 네트워크 이벤트 ────────────────────────────────────────
function wireNet() {
  net.on("REC:notice", setNotice);

  net.on("REC:phase", (data) => {
    if (!player) return;
    applyPhase(data);
  });

  net.on("REC:readyCount", (c) => {
    if (ui.overlayBtn.hidden || ui.overlayTitle.textContent === "곧 시작합니다") {
      ui.overlayCount.textContent = `${c.ready} / ${c.total} 명 준비됨`;
    }
  });

  net.on("REC:anchor", (a) => {
    if (!player) return;
    const isNew = !latestAnchor || latestAnchor.seq !== a.seq || !segment || segment.id !== a.segId;
    if (!isNew && player.mode === "sync") return; // 하트비트
    if (!isNew && !joinedSync) return;
    onAnchor(a);
  });

  net.on("REC:end", handleEnd);

  net.on("REC:reset", () => {
    skipLeaveWarning = true; // 진행자가 일으킨 새로고침은 경고 없이
    location.reload();
  });

  net.onConnectionChange((connected) => {
    ui.connDot.dataset.state = connected ? "ok" : "error";
    ui.connDot.title = connected ? "서버 연결됨" : "서버 연결 끊김";
    if (!connected && participantId && !wasDisconnected) {
      wasDisconnected = true;
      chat?.system("서버 연결이 끊겼습니다. 자동으로 다시 연결하는 중입니다…");
    }
  });

  net.onReconnect(resync);
}

/**
 * 끊겼던 연결이 다시 붙었을 때: 그동안 놓친 진행 상황을 서버에서 받아 맞춥니다.
 * (신원은 접속 단계에서 이미 복구되어 채팅·상태 보고가 바로 동작함)
 */
async function resync() {
  if (!participantId || !player) return;
  let res = await net.request("CMD:state", null, 8000);

  if (res && res.needJoin) {
    // 서버가 재시작되어 참가자 정보가 없음 → 조용히 다시 입장
    res = await net.request("CMD:join", { participantId });
  }
  if (!res || !res.ok) {
    chat.system("다시 연결했지만 서버 응답이 없습니다. 문제가 계속되면 새로고침해 주세요.");
    return;
  }
  if (wasDisconnected) chat.system("다시 연결되었습니다.");
  wasDisconnected = false;
  chat.resendFailed();

  const st = res.state;
  setNotice(st.notice);

  if (st.phase === "ended") {
    if (curPhase !== "ended") handleEnd({ segId: segment?.id });
    return;
  }
  if (st.phase === "playing" && st.anchor) {
    // 같은 세그먼트·같은 앵커면 그대로 두고, 바뀌었으면(일시정지·재개·새 영상) 반영
    const changed =
      !latestAnchor || latestAnchor.seq !== st.anchor.seq || !segment || segment.id !== st.anchor.segId;
    if (changed || curPhase !== "playing") onAnchor(st.anchor);
    return;
  }
  if (st.phase !== curPhase || (st.segment && segment && st.segment.id !== segment.id)) {
    applyPhase(st);
  }
}

async function handleEnd(data) {
  chat?.snapshotTyping(); // segEnded 전에 기록 (이미 기록했으면 건너뜀)
  curPhase = "ended";
  updateFsWarn();
  clearInterval(countdownTimer);
  if (segment && (!data?.segId || data.segId === segment.id)) segEnded = true;
  player?.stop();
  setCamPreStage(false);
  uploadsDone = false;
  const mySeq = ++endSeq;
  // 다음 영상이 시작되거나 handleEnd가 다시 불리면 이 루프의 화면 갱신을 멈춤
  const current = () => mySeq === endSeq && curPhase === "ended";

  showOverlay({
    title: "시청이 끝났습니다",
    text: "잠시만 기다려 주세요. 녹화 데이터를 전송하고 있습니다. 창을 닫지 마세요.",
  });
  // 밀린 프레임이 0이 될 때까지 계속 전송. 카메라는 켜 둡니다
  // (진행자가 같은 세션에서 다음 영상을 이어서 틀 수 있도록)
  // (남은 장수는 참가자 화면에 표시하지 않음. 진행자 대시보드의 '대기 N장'으로 확인)
  const done = webcam ? await webcam.drain({ isCancelled: () => !current() }) : true;
  if (!done || !current()) return;

  uploadsDone = true;
  ui.overlayText.textContent = "참여해 주셔서 감사합니다. 진행자 안내가 없으면 창을 닫으셔도 됩니다.";
}

// ── 탭 이탈 감지 ───────────────────────────────────────────
document.addEventListener("visibilitychange", () => {
  if (!participantId) return;
  plog({
    type: document.hidden ? "tab_hidden" : "tab_visible",
    videoTime: player ? r3(player.currentTime()) : null,
    clientTime: Date.now(),
  });
  if (document.hidden) {
    setCamWarn("다른 탭으로 이동하면 녹화가 중단됩니다. 이 화면으로 돌아와 주세요.");
  } else if (faceMonitor?.state?.ok !== false) {
    setCamWarn(null);
  }
});

window.addEventListener("beforeunload", (e) => {
  // 영상이 끝나고 전송까지 마쳤거나, 진행자가 새 세션을 열었으면 경고 없이 닫히게 함
  if (!participantId || skipLeaveWarning || (uploadsDone && curPhase === "ended")) return;
  e.preventDefault();
  e.returnValue = "";

  // 경고창이 떠 있는 동안에는 페이지의 동작(프레임 수집 등)이 멈춥니다.
  // 그 공백의 이유를 알 수 있도록 기록하고, '머무르기'를 눌러 돌아오면 멈춘 시간도 기록.
  const t0 = Date.now();
  plog({ type: "leave_prompt", videoTime: player ? r3(player.currentTime()) : null, clientTime: t0 });
  setTimeout(() => {
    plog({
      type: "leave_prompt_stay",
      blockedMs: Date.now() - t0,
      videoTime: player ? r3(player.currentTime()) : null,
      clientTime: Date.now(),
    });
  }, 0);
});

// ── 전체화면 (v3) ──────────────────────────────────────────
// 브라우저 규칙상 버튼 클릭 직후에만 전환할 수 있습니다.
// Esc로 언제든 해제되며(막을 수 없음), 해제되면 오른쪽에 복귀 버튼을 띄웁니다.
// 영상만이 아니라 화면 전체(채팅 포함)를 전체화면으로 만듭니다.
function enterFullscreen() {
  if (settings?.session?.fullscreen === false) return;
  const el = document.documentElement;
  if (!el.requestFullscreen) return;
  fsWanted = true;
  if (document.fullscreenElement) return;
  el.requestFullscreen({ navigationUI: "hide" }).catch(() => updateFsWarn());
}

function updateFsWarn() {
  if (!ui.fsWarn) return;
  const active = curPhase === "pretest" || curPhase === "ready" || curPhase === "playing";
  ui.fsWarn.hidden = !(fsWanted && active && !document.fullscreenElement && settings?.session?.fullscreen !== false);
}

ui.fsBtn?.addEventListener("click", () => {
  enterFullscreen();
});

document.addEventListener("fullscreenchange", () => {
  if (participantId) {
    plog({
      type: document.fullscreenElement ? "fullscreen_enter" : "fullscreen_exit",
      videoTime: player ? r3(player.currentTime()) : null,
      clientTime: Date.now(),
    });
  }
  updateFsWarn();
});

// ── 시작 ───────────────────────────────────────────────────
net = createNet();
wireNet();
ui.gateInput.focus();
