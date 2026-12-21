/**
 * 세션 상태 관리
 * ─────────────────────────────────────────────────────────
 * 재생 동기화 (v2)
 *   서버는 "앵커"만 들고 있습니다.
 *     anchorVideoTime  = 기준 영상 위치(초)
 *     anchorServerTime = 그 위치에 해당하는 서버 시각(ms)
 *   현재 위치 = anchorVideoTime + (서버시각 − anchorServerTime)/1000
 *
 *   v1은 서버가 계산한 "현재 위치 숫자"를 보냈기 때문에, 그 숫자가
 *   1~3초 늦게 도착하면 참가자가 "내가 앞서 있다"고 오판해 되감겼습니다.
 *   v2는 앵커 자체를 보내고, 각 참가자가 서버 시계와의 차이를 측정해
 *   스스로 현재 위치를 계산하므로 전송 지연과 무관합니다.
 *
 * 세그먼트
 *   영상 1회 재생 = 세그먼트 1개 (예: 01_pretest, 02_main).
 *   프레임·채팅·재생 로그는 세그먼트 폴더에 따로 저장됩니다.
 *
 * 채팅·프레임의 분석용 시간 기준은 여전히 각 참가자 브라우저의
 * video.currentTime 입니다.
 */

const config = require("../config");
const storage = require("./storage");

const PHASE = {
  IDLE: "idle",         // 대기 (입장 가능)
  PRETEST: "pretest",   // 환경 점검용 짧은 영상
  READY: "ready",       // "시청 시작" 버튼 노출, 준비 수집 중
  PLAYING: "playing",   // 본 영상 재생 중 (카운트다운 포함)
  ENDED: "ended",       // 종료
};

class Session {
  constructor() {
    this.reset(true);
  }

  reset(initial = false) {
    this.id = makeSessionId();
    this.phase = PHASE.IDLE;

    // 세그먼트
    this.segCounter = 0;
    this.segments = new Map(); // id -> { id, kind, video, ... }
    this.currentSeg = null;    // 지금 진행 중인 세그먼트 id

    // 재생 앵커 (본 영상)
    this.anchor = null; // { segId, video, anchorVideoTime, anchorServerTime, paused, seq }
    this.anchorSeq = 0;

    this.participants = new Map();
    this.chatIds = new Set(); // 저장한 채팅 msgId (중복 저장 방지)
    this.status = {}; // 참가자별 마지막 상태 보고

    this.notice = config.texts.notice || "";
    this.readyTimer = null;
    this.startedAt = null;

    if (!initial) {
      storage.createSession(this.id, {
        sessionId: this.id,
        toolVersion: config.toolVersion || null,
        createdAt: new Date().toISOString(),
        video: config.video,
        webcam: config.webcam,
        upload: config.upload,
        sync: config.sync,
        faceMonitor: config.faceMonitor,
        segments: [],
      });
    }
  }

  startNewSession() {
    clearTimeout(this.readyTimer);
    this.reset(false);
    return this.id;
  }

  event(ev) {
    return storage.appendEvent(this.id, ev);
  }

  // ── 세그먼트 ─────────────────────────────────────────────

  /** 새 세그먼트 생성. kind: "pretest" | "main" */
  openSegment(kind, video) {
    this.segCounter += 1;
    const id = `${String(this.segCounter).padStart(2, "0")}_${kind}`;
    const seg = {
      id,
      kind,
      video,
      createdAt: new Date().toISOString(),
      startServerTime: null,
      endServerTime: null,
      duration: null,
      ended: new Set(), // 영상 끝까지 본 참가자
      endedAt: new Map(), // 참가자 ID -> 그 참가자 영상이 끝난 서버 시각(ms)
    };
    this.segments.set(id, seg);
    this.currentSeg = id;

    const meta = { id, kind, video, createdAt: seg.createdAt };
    storage.createSegment(this.id, id, meta);
    storage.updateSession(this.id, (cur) => ({
      ...cur,
      segments: [...(cur.segments || []), { id, kind, video }],
    }));
    this.event({ type: "segment_open", segId: id, kind, video });
    return seg;
  }

  getSegment(segId) {
    return this.segments.get(segId) || null;
  }

  closeSegment(segId, reason) {
    const seg = this.segments.get(segId);
    if (!seg || seg.endServerTime) return;
    seg.endServerTime = Date.now();
    storage.updateSegment(this.id, segId, {
      endServerTime: new Date(seg.endServerTime).toISOString(),
      endReason: reason,
      duration: seg.duration,
      endedBy: [...seg.ended],
    });
    this.event({ type: "segment_close", segId, reason });
  }

  setSegmentDuration(segId, duration) {
    const seg = this.segments.get(segId);
    if (!seg || seg.duration || !(duration > 0)) return;
    seg.duration = duration;
    storage.updateSegment(this.id, segId, { duration });
  }

  // ── 참가자 ───────────────────────────────────────────────

  join(participantId, socketId) {
    if (!config.participantIds.includes(participantId)) return null;

    const existing = this.participants.get(participantId);
    const flags = existing ? [...existing.flags] : [];
    let rejoined = false;

    if (existing) {
      // 재접속 (같은 ID로 다시 들어옴)
      flags.push({
        type: "reconnect",
        at: new Date().toISOString(),
        videoTime: this.currentVideoTime(),
      });
      rejoined = true;
    }

    const p = {
      id: participantId,
      socketId,
      connected: true,
      ready: existing ? existing.ready : false,
      flags,
      frameCount: existing ? existing.frameCount : 0,
      chunkCount: existing ? existing.chunkCount : 0,
      lastUploadAt: existing ? existing.lastUploadAt : null,
      faceLost: false,
      lastSeen: Date.now(),
    };
    this.participants.set(participantId, p);

    this.event({
      type: rejoined ? "rejoin" : "join",
      participantId,
      videoTime: this.currentVideoTime(),
    });

    return { participant: p, rejoined };
  }

  /**
   * 연결이 끊겼다 자동으로 다시 붙은 경우 (같은 브라우저 탭).
   * 소켓 접속 단계에서 참가자 ID를 받아 바로 신원을 복구합니다.
   * (v2.0에서는 이 복구가 없어, 재연결 후 채팅이 모두 거부됐음)
   */
  reattach(participantId, socketId) {
    const p = this.participants.get(participantId);
    if (!p) return null;
    p.socketId = socketId;
    p.connected = true;
    p.lastSeen = Date.now();
    p.flags.push({
      type: "reconnect",
      at: new Date().toISOString(),
      videoTime: this.currentVideoTime(),
    });
    this.event({
      type: "reconnect",
      participantId,
      videoTime: this.currentVideoTime(),
    });
    return p;
  }

  /** 참가자에게 알려 줄 현재 진행 상태 (입장·재연결 시) */
  publicState() {
    const seg = this.currentSeg ? this.getSegment(this.currentSeg) : null;
    return {
      phase: this.phase,
      notice: this.notice,
      anchor: this.anchor,
      segment: seg ? { id: seg.id, kind: seg.kind, video: seg.video } : null,
      isLate: this.phase === PHASE.PLAYING,
      timeoutSec: config.session.readyTimeoutSec,
    };
  }

  disconnect(socketId) {
    for (const [id, p] of this.participants) {
      if (p.socketId === socketId && p.connected) {
        p.connected = false;
        this.event({
          type: "disconnect",
          participantId: id,
          videoTime: this.currentVideoTime(),
        });
        return id;
      }
    }
    return null;
  }

  markReady(participantId) {
    const p = this.participants.get(participantId);
    if (!p) return false;
    p.ready = true;
    this.event({ type: "ready", participantId });
    return true;
  }

  allReady() {
    const active = [...this.participants.values()].filter((p) => p.connected);
    return active.length > 0 && active.every((p) => p.ready);
  }

  readyCount() {
    const active = [...this.participants.values()].filter((p) => p.connected);
    return { ready: active.filter((p) => p.ready).length, total: active.length };
  }

  /** 참가자 상태 보고 (1초마다) */
  reportStatus(participantId, st) {
    const p = this.participants.get(participantId);
    if (!p || !st || typeof st !== "object") return;
    p.lastSeen = Date.now();
    this.status[participantId] = { ...st, at: Date.now() };

    // 얼굴 상태가 바뀌는 순간을 이벤트로 남깁니다 (분석 시 구간 제외용)
    const lost = st.face && st.face.ok === false;
    if (lost !== p.faceLost) {
      p.faceLost = lost;
      this.event({
        type: lost ? "face_lost" : "face_found",
        participantId,
        segId: st.segId || null,
        videoTime: num(st.videoTime),
        reason: lost ? st.face.reason || null : null,
      });
    }
  }

  recordUpload(participantId, frameCount) {
    const p = this.participants.get(participantId);
    if (!p) return;
    p.frameCount += frameCount;
    p.chunkCount += 1;
    p.lastUploadAt = Date.now();
  }

  flagLateJoin(participantId) {
    const p = this.participants.get(participantId);
    if (!p) return;
    p.flags.push({
      type: "late_join",
      at: new Date().toISOString(),
      videoTime: this.currentVideoTime(),
    });
    this.event({
      type: "late_join",
      participantId,
      videoTime: this.currentVideoTime(),
    });
  }

  // ── 재생 (본 영상) ───────────────────────────────────────

  /** 서버 기준 현재 재생 위치(초). 카운트다운 중이면 0 */
  currentVideoTime() {
    const a = this.anchor;
    if (!a) return 0;
    if (a.paused) return a.anchorVideoTime;
    return Math.max(0, a.anchorVideoTime + (Date.now() - a.anchorServerTime) / 1000);
  }

  setAnchor(videoTime, serverTime, paused) {
    this.anchorSeq += 1;
    this.anchor = {
      segId: this.currentSeg,
      video: config.video.main,
      anchorVideoTime: videoTime,
      anchorServerTime: serverTime,
      paused,
      seq: this.anchorSeq,
    };
    return this.anchor;
  }

  /** 본 영상 시작: 카운트다운 뒤의 서버 시각을 재생 시작 시각으로 예약 */
  startPlayback() {
    this.phase = PHASE.PLAYING;
    const seg = this.openSegment("main", config.video.main);
    const startAt = Date.now() + config.session.startCountdownSec * 1000;
    seg.startServerTime = startAt;
    this.setAnchor(0, startAt, false);
    this.startedAt = new Date(startAt).toISOString();

    storage.updateSession(this.id, { startedAt: this.startedAt });
    storage.updateSegment(this.id, seg.id, { startServerTime: this.startedAt });
    this.event({
      type: "playback_start",
      segId: seg.id,
      videoTime: 0,
      scheduledFor: this.startedAt,
    });
    return this.anchor;
  }

  pausePlayback() {
    if (!this.anchor || this.anchor.paused) return this.anchor;
    const vt = this.currentVideoTime();
    this.setAnchor(vt, Date.now(), true);
    this.event({ type: "playback_pause", segId: this.currentSeg, videoTime: vt });
    return this.anchor;
  }

  resumePlayback() {
    if (!this.anchor || !this.anchor.paused) return this.anchor;
    // 1초 뒤에 모두 함께 재개
    const at = Date.now() + 1000;
    this.setAnchor(this.anchor.anchorVideoTime, at, false);
    this.event({
      type: "playback_resume",
      segId: this.currentSeg,
      videoTime: this.anchor.anchorVideoTime,
    });
    return this.anchor;
  }

  endPlayback(reason = "admin") {
    if (this.phase !== PHASE.PLAYING) {
      this.phase = PHASE.ENDED;
      return;
    }
    const vt = this.currentVideoTime();
    this.phase = PHASE.ENDED;
    if (this.anchor) this.setAnchor(vt, Date.now(), true);
    this.event({ type: "playback_end", segId: this.currentSeg, videoTime: vt, reason });
    this.closeSegment(this.currentSeg, reason);
  }

  /**
   * 자동 종료 판단 (1초마다 호출).
   * 영상 길이를 넘겼거나, 접속 중인 전원이 영상 끝을 보고했으면 종료.
   */
  shouldAutoEnd() {
    if (this.phase !== PHASE.PLAYING || !this.anchor || this.anchor.paused) return null;
    const seg = this.segments.get(this.currentSeg);
    if (!seg) return null;
    if (seg.duration && this.currentVideoTime() > seg.duration + config.session.endGraceSec) {
      return "duration_reached";
    }
    const active = [...this.participants.values()].filter((p) => p.connected);
    if (active.length > 0 && active.every((p) => seg.ended.has(p.id))) {
      return "all_ended";
    }
    return null;
  }

  // ── 대시보드용 스냅샷 ────────────────────────────────────

  snapshot() {
    const now = Date.now();
    const seg = this.currentSeg ? this.segments.get(this.currentSeg) : null;
    return {
      sessionId: this.id,
      phase: this.phase,
      notice: this.notice,
      isPaused: this.anchor ? this.anchor.paused : true,
      videoTime: this.currentVideoTime(),
      countdown:
        this.anchor && !this.anchor.paused && now < this.anchor.anchorServerTime
          ? Math.ceil((this.anchor.anchorServerTime - now) / 1000)
          : 0,
      segment: seg ? { id: seg.id, kind: seg.kind, duration: seg.duration } : null,
      startedAt: this.startedAt,
      ready: this.readyCount(),
      participants: [...this.participants.values()].map((p) => {
        const st = this.status[p.id] || {};
        return {
          id: p.id,
          connected: p.connected,
          ready: p.ready,
          webcamOk: st.webcamOk ?? null,
          face: st.face || null,
          frameCount: p.frameCount,
          chunkCount: p.chunkCount,
          lastUploadAgoSec: p.lastUploadAt
            ? Math.round((now - p.lastUploadAt) / 1000)
            : null,
          videoTime: st.videoTime ?? null,
          driftMs: st.driftMs ?? null,
          rate: st.rate ?? null,
          playState: st.playState ?? null,
          recording: !!st.recording,
          buffering: st.buffering || null,
          rttMs: st.rttMs ?? null,
          transport: st.transport ?? null,
          preload: st.preload ?? null,
          pendingFrames: st.pendingFrames ?? null,
          droppedFrames: st.droppedFrames ?? 0,
          statusAgoSec: st.at ? Math.round((now - st.at) / 1000) : null,
          flags: p.flags.map((f) => f.type),
        };
      }),
    };
  }
}

function num(v) {
  const n = Number(v);
  return isFinite(n) ? n : null;
}

function makeSessionId() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}` +
    `-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

module.exports = { Session, PHASE };
