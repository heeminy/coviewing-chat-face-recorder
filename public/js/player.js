/**
 * 영상 재생 + 동기화 (v2)
 * ─────────────────────────────────────────────────────────
 * 서버는 앵커 { anchorVideoTime, anchorServerTime, paused } 만 보냅니다.
 * 목표 위치 = anchorVideoTime + (추정 서버시각 − anchorServerTime) / 1000
 *
 * 보정 원칙 (v1에서 되감김이 잦았던 문제 대응)
 *   - 차이가 deadband(0.25초) 이하: 아무것도 안 함
 *   - deadband ~ seekThreshold(2초): 재생 속도를 0.95~1.05배로 살짝 바꿔
 *     서서히 따라잡음 (되감기·건너뛰기 없음)
 *   - seekThreshold 초과: 그때만 위치 이동 (늦은 합류, 긴 버퍼링 후)
 *   - 위치 이동 직후·버퍼링 중에는 판단하지 않음
 *
 * 재생 상태 변화(멈춤, 위치 이동, 속도 변경 등)는 모두 log()로 남겨
 * 나중에 분석에서 "이 프레임은 버퍼링 중이었다"를 가려낼 수 있게 합니다.
 */

export function createPlayer(videoEl, settings, { clock, log = () => {} } = {}) {
  const sync = settings?.sync || {};
  const DEADBAND = sync.deadbandSec ?? 0.25;
  const MAX_RATE = sync.maxRateAdjust ?? 0.05;
  const SEEK_TH = sync.seekThresholdSec ?? 2.0;
  const COOLDOWN = sync.seekCooldownMs ?? 2000;
  const CONTROL_MS = sync.controlIntervalMs ?? 500;
  const GAIN = 0.1; // 오차 1초당 속도 10% (MAX_RATE로 제한)

  let unlocked = false;
  let mode = "idle";       // idle | free(점검 영상, 각자 재생) | sync(본 영상) | stopped
  let anchor = null;
  let startTimer = null;
  let lastSeekAt = 0;
  let seekLead = 0.3;      // 위치 이동에 걸리는 시간만큼 앞쪽으로 이동
  let seekStartedAt = 0;
  let driftSec = null;
  let started = false;     // 이번 영상이 실제로 재생되기 시작했는가
  let stallStart = null;
  let objectUrl = null;
  const stats = { stallCount: 0, stallSec: 0, seekCount: 0, recoverCount: 0 };
  const STUCK_MS = 8000;   // 이 시간 이상 멈춰 있으면 영상 연결을 새로 엶
  let stuckSince = null;
  let lastRecoverAt = 0;
  // 복구 중에는 영상 요소가 0초로 초기화되므로, 멈춘 시점의 위치를 대신 보고
  // (프레임·채팅의 videoTime이 0으로 찍히지 않도록). 재생이 재개되면 해제.
  let frozenAt = null;
  const endedHandlers = [];
  const durationHandlers = [];

  const now = () => Date.now();
  const vt = () => videoEl.currentTime || 0;
  const r3 = (v) => Math.round(v * 1000) / 1000;
  const emit = (type, extra = {}) =>
    log({ type, videoTime: r3(vt()), clientTime: now(), serverTimeEst: clock ? Math.round(clock.now()) : null, ...extra });

  function targetTime() {
    if (!anchor) return vt();
    if (anchor.paused) return anchor.anchorVideoTime;
    return anchor.anchorVideoTime + (clock.now() - anchor.anchorServerTime) / 1000;
  }

  function setRate(r) {
    r = Math.round(r * 1000) / 1000;
    if (Math.abs(videoEl.playbackRate - r) < 0.001) return;
    videoEl.playbackRate = r;
    emit("rate", { rate: r, driftMs: driftSec == null ? null : Math.round(driftSec * 1000) });
  }

  function seekTo(t, reason) {
    const from = vt();
    lastSeekAt = now();
    seekStartedAt = now();
    stats.seekCount += 1;
    emit("seek", { from: r3(from), to: r3(t), reason });
    videoEl.currentTime = Math.max(0, t);
  }

  // ── 브라우저 재생 이벤트 기록 ────────────────────────────
  videoEl.addEventListener("playing", () => {
    if (frozenAt !== null && videoEl.readyState >= 3) {
      emit("recovered", { frozenAt: r3(frozenAt) });
      frozenAt = null;
    }
    if (stallStart !== null) {
      const dur = (now() - stallStart) / 1000;
      stats.stallSec += dur;
      emit("stall_end", { durMs: Math.round(dur * 1000) });
      stallStart = null;
    }
    if (mode !== "idle" && !started) {
      started = true;
      emit("start");
    }
  });
  videoEl.addEventListener("waiting", () => {
    if (mode === "idle" || stallStart !== null) return;
    stallStart = now();
    stats.stallCount += 1;
    emit("stall");
  });
  videoEl.addEventListener("seeked", () => {
    const took = (now() - seekStartedAt) / 1000;
    // 다음 위치 이동 때 걸린 시간만큼 앞을 겨냥 (최대 1초)
    if (seekStartedAt) seekLead = Math.min(1, Math.max(0.1, took));
    emit("seeked", { tookMs: Math.round(took * 1000) });
  });
  videoEl.addEventListener("ended", () => {
    emit("ended");
    setRate(1);
    endedHandlers.forEach((h) => h());
  });
  videoEl.addEventListener("loadedmetadata", () => {
    durationHandlers.forEach((h) => h(videoEl.duration));
  });

  // ── 멈춘 영상 복구 ───────────────────────────────────────
  // 터널이 순간적으로 끊기면 영상 다운로드 연결이 죽어, 브라우저가
  // 'seeking'/'버퍼링' 상태에서 영영 빠져나오지 못할 수 있습니다.
  // (가상 테스트에서 90초 장애 후 영상이 끝까지 멈춰 있었음)
  // 일정 시간 이상 멈춰 있거나 오류가 나면 같은 주소로 다시 불러와 이어서 재생합니다.
  function recover(reason) {
    if (now() - lastRecoverAt < 5000) return;
    const src = videoEl.getAttribute("src");
    if (!src || src.startsWith("blob:")) return; // 미리 받은 영상은 네트워크와 무관
    lastRecoverAt = now();
    stuckSince = null;
    stats.recoverCount += 1;
    if (frozenAt === null) frozenAt = vt();
    const resumeAt = mode === "sync" && anchor ? null : frozenAt;
    emit("recover", { reason });
    const onMeta = () => {
      videoEl.removeEventListener("loadedmetadata", onMeta);
      const t = mode === "sync" && anchor ? targetTime() + seekLead : resumeAt;
      if (t != null) seekTo(t, "recover");
      if (!(mode === "sync" && anchor?.paused)) videoEl.play().catch(() => {});
    };
    videoEl.addEventListener("loadedmetadata", onMeta);
    videoEl.src = src;
    videoEl.load();
  }

  videoEl.addEventListener("error", () => {
    if (mode === "sync" || mode === "free") {
      emit("media_error", { code: videoEl.error?.code ?? null });
      setTimeout(() => recover("error"), 2000);
    }
  });

  setInterval(() => {
    if ((mode !== "sync" && mode !== "free") || videoEl.ended) {
      stuckSince = null;
      return;
    }
    if (mode === "sync" && (!anchor || anchor.paused || clock.now() < anchor.anchorServerTime)) {
      stuckSince = null;
      return;
    }
    const stuck = videoEl.seeking || videoEl.readyState < 3 || videoEl.networkState === 3;
    if (!stuck || (videoEl.paused && !videoEl.seeking && mode === "free")) {
      stuckSince = null;
      return;
    }
    if (stuckSince === null) stuckSince = now();
    else if (now() - stuckSince > STUCK_MS) recover("stuck");
  }, 1000);

  // ── 동기화 제어 루프 ─────────────────────────────────────
  setInterval(() => {
    if (mode !== "sync" || !anchor || anchor.paused) return;
    if (clock.now() < anchor.anchorServerTime) return; // 카운트다운 중
    if (videoEl.ended) return;

    const target = targetTime();
    const dur = videoEl.duration;
    if (isFinite(dur) && target >= dur) return; // 끝을 지남 → 자연 종료를 기다림

    if (videoEl.paused) {
      // 시작 직후 또는 브라우저가 멈춘 경우 다시 재생 시도
      if (unlocked) videoEl.play().catch(() => {});
      return;
    }
    if (videoEl.seeking || videoEl.readyState < 3) return; // 버퍼링 중
    if (now() - lastSeekAt < COOLDOWN) return;

    const err = vt() - target; // + 면 내가 앞섬
    driftSec = err;
    const abs = Math.abs(err);

    if (abs > SEEK_TH) {
      setRate(1);
      seekTo(target + seekLead, "drift");
    } else if (abs > DEADBAND || (videoEl.playbackRate !== 1 && abs > DEADBAND / 2)) {
      const adj = Math.max(-MAX_RATE, Math.min(MAX_RATE, err * GAIN));
      setRate(1 - adj);
    } else {
      setRate(1);
    }
  }, CONTROL_MS);

  function startNow() {
    if (!anchor || anchor.paused) return;
    const target = targetTime();
    if (Math.abs(vt() - target) > 0.3) seekTo(target, "start");
    setRate(1);
    videoEl.play().catch((e) => emit("play_blocked", { error: String(e?.name || e) }));
  }

  return {
    el: videoEl,

    /** 현재 재생 위치(초). 모든 데이터의 시간 기준입니다. */
    currentTime: () => (frozenAt !== null ? frozenAt : vt()),

    load(src) {
      clearTimeout(startTimer);
      mode = "idle";
      anchor = null;
      started = false;
      frozenAt = null;
      stallStart = null;
      driftSec = null;
      videoEl.playbackRate = 1;
      if (objectUrl && src !== objectUrl) {
        URL.revokeObjectURL(objectUrl);
        objectUrl = null;
      }
      if (videoEl.getAttribute("src") !== src) {
        videoEl.src = src;
        videoEl.load();
      }
    },

    /**
     * (선택) 영상 전체를 미리 내려받아 브라우저 메모리에 둡니다.
     * 성공하면 Blob URL, 실패하면 null(그냥 스트리밍).
     */
    async preload(src, onProgress) {
      try {
        const res = await fetch(src);
        if (!res.ok || !res.body) throw new Error("HTTP " + res.status);
        const total = Number(res.headers.get("content-length")) || 0;
        const reader = res.body.getReader();
        const chunks = [];
        let got = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          chunks.push(value);
          got += value.length;
          if (total) onProgress?.(got / total);
        }
        onProgress?.(1);
        objectUrl = URL.createObjectURL(new Blob(chunks, { type: "video/mp4" }));
        return objectUrl;
      } catch (e) {
        console.warn("[player] 사전 다운로드 실패, 스트리밍으로 재생합니다:", e);
        onProgress?.(null);
        return null;
      }
    },

    /**
     * 브라우저 자동재생 정책 해제.
     * 사용자가 버튼을 누른 "그 순간"에 호출해야, 이후 서버 신호로
     * 재생할 때 차단되지 않습니다.
     */
    async unlock() {
      if (unlocked) return true;
      try {
        videoEl.muted = true;
        await videoEl.play();
        videoEl.pause();
        videoEl.currentTime = 0;
        videoEl.muted = false;
        unlocked = true;
      } catch (e) {
        videoEl.muted = false;
        console.warn("[player] 자동재생 해제 실패:", e);
      }
      return unlocked;
    },

    /** 점검 영상: 동기화 없이 각자 처음부터 재생 */
    async playFree(from = 0) {
      clearTimeout(startTimer);
      mode = "free";
      anchor = null;
      started = false;
      videoEl.playbackRate = 1;
      videoEl.currentTime = from;
      try {
        await videoEl.play();
        return true;
      } catch (e) {
        emit("play_blocked", { error: String(e?.name || e) });
        return false;
      }
    },

    /** 본 영상: 서버 앵커에 맞춰 재생 (최초 시작·일시정지·재개 모두 이것으로) */
    setAnchor(a) {
      if (!a) return;
      if (anchor && a.seq === anchor.seq && mode === "sync") return; // 하트비트 중복
      const prev = anchor;
      anchor = a;
      mode = "sync";
      clearTimeout(startTimer);

      emit("anchor", {
        seq: a.seq,
        anchorVideoTime: a.anchorVideoTime,
        anchorServerTime: a.anchorServerTime,
        paused: a.paused,
      });

      if (a.paused) {
        videoEl.pause();
        setRate(1);
        if (Math.abs(vt() - a.anchorVideoTime) > 0.05) seekTo(a.anchorVideoTime, "pause");
        return;
      }

      const wait = a.anchorServerTime - clock.now();
      if (wait > 20) {
        // 카운트다운: 시작 위치에서 대기하다가 예약된 서버 시각에 재생
        videoEl.pause();
        if (Math.abs(vt() - a.anchorVideoTime) > 0.05) seekTo(a.anchorVideoTime, "prepare");
        startTimer = setTimeout(startNow, wait);
      } else if (!prev || prev.paused || videoEl.paused) {
        startNow();
      }
      // 이미 재생 중이면 제어 루프가 알아서 맞춥니다.
    },

    /** 서버 기준 시작까지 남은 ms (카운트다운 표시용) */
    msUntilStart() {
      if (!anchor || anchor.paused) return 0;
      return Math.max(0, anchor.anchorServerTime - clock.now());
    },

    pause() {
      clearTimeout(startTimer);
      videoEl.pause();
    },

    /** 세션 종료: 동기화를 멈추고 정지 (제어 루프가 다시 재생하지 않도록) */
    stop() {
      clearTimeout(startTimer);
      mode = "stopped";
      setRate(1);
      videoEl.pause();
    },

    /** 이번 영상이 실제로 재생되기 시작했는가 */
    get started() {
      return started;
    },

    get mode() {
      return mode;
    },

    get anchorPaused() {
      return mode === "sync" ? !!anchor?.paused : false;
    },

    /** 분석용 재생 상태 라벨 */
    playState() {
      if (frozenAt !== null) return "recovering"; // 영상 연결 복구 중 (화면에 영상 없음)
      if (videoEl.ended) return "ended";
      if (videoEl.seeking) return "seeking";
      if (videoEl.paused) return "paused";
      if (stallStart !== null || videoEl.readyState < 3) return "stalled";
      return "playing";
    },

    get rate() {
      return videoEl.playbackRate;
    },

    /** 서버 기준과의 차이(ms, +면 앞섬). 동기화 모드에서만 */
    get driftMs() {
      return mode === "sync" && driftSec !== null ? Math.round(driftSec * 1000) : null;
    },

    get stats() {
      const extra = stallStart !== null ? (now() - stallStart) / 1000 : 0;
      return {
        stallCount: stats.stallCount,
        stallSec: Math.round((stats.stallSec + extra) * 10) / 10,
        seekCount: stats.seekCount,
        recoverCount: stats.recoverCount,
      };
    },

    get duration() {
      return isFinite(videoEl.duration) ? videoEl.duration : null;
    },

    get ended() {
      return videoEl.ended;
    },

    onEnded(h) {
      endedHandlers.push(h);
    },

    onDuration(h) {
      durationHandlers.push(h);
    },

    get isPaused() {
      return videoEl.paused;
    },
  };
}
