/**
 * 웹캠 캡처 + 청크 업로드
 * ─────────────────────────────────────────────────────────
 * v2 변경
 *   - 저장용 캡처는 "영상이 재생 중인 세그먼트"에서만 합니다.
 *     (getRecording()이 세그먼트 id를 돌려줄 때만. 대기·준비·종료 후에는
 *      미리보기와 얼굴 감시만 동작하고 저장하지 않음)
 *   - 영상 시각(videoTime)과 촬영 시각(capturedAt)을 같은 순간에 기록
 *   - 프레임마다 재생 상태, 재생 속도, 최근 얼굴 검출 결과를 함께 기록
 *   - 재생 로그(playback.jsonl용)도 같은 업로드에 실어 보냄
 *   - 파일명 일련번호는 서버가 매김 (덮어쓰기 불가)
 *
 * 흐름:
 *   setInterval(1000/fps) → (녹화 중이면) 캔버스에 그림 → JPEG로 버퍼에 쌓기
 *   setInterval(chunkIntervalSec) → 버퍼를 세그먼트별로 서버에 전송
 *   실패하면 버퍼를 유지했다가 다음 차례에 재시도
 */

export function createWebcam({ settings, faceMonitor, onStatus }) {
  const cfg = settings.webcam;
  const uploadCfg = settings.upload;

  const canvas = document.createElement("canvas");
  canvas.width = cfg.width;
  canvas.height = cfg.height;
  const ctx = canvas.getContext("2d");

  let stream = null;
  let videoEl = null;
  let captureTimer = null;
  let uploadTimer = null;

  let frames = [];   // 아직 업로드 안 된 프레임 { segId, blob, meta }
  let logs = [];     // 아직 업로드 안 된 재생 로그 { segId, row }
  let maxPerRequest = Math.min(uploadCfg.maxFramesPerRequest ?? 100, 300);
  const requestTimeoutMs = (uploadCfg.requestTimeoutSec ?? 30) * 1000;
  const maxPending = uploadCfg.maxPendingFrames ?? 3000;
  let flushing = null;
  let participantId = null;
  let getMeta = () => null;

  const stats = { captured: 0, uploaded: 0, failed: 0, dropped: 0, lastOkAt: null };

  async function start({ pid, previewEl, frameMeta }) {
    participantId = pid;
    getMeta = frameMeta; // () => null(녹화 안 함) | { segId, videoTime, ... }

    stream = await navigator.mediaDevices.getUserMedia({
      video: {
        width: { ideal: cfg.width },
        height: { ideal: cfg.height },
        facingMode: "user",
      },
      audio: false,
    });

    videoEl = previewEl;
    videoEl.srcObject = stream;
    await videoEl.play();

    stream.getVideoTracks().forEach((t) => {
      t.addEventListener("ended", () => onStatus?.({ webcamOk: false }));
    });
    onStatus?.({ webcamOk: true });

    faceMonitor.start(videoEl);
    startCapture();
    uploadTimer = setInterval(flush, uploadCfg.chunkIntervalSec * 1000);
    return true;
  }

  function startCapture() {
    clearInterval(captureTimer);
    const intervalMs = Math.round(1000 / cfg.fps);

    captureTimer = setInterval(() => {
      if (!videoEl || videoEl.readyState < 2) return;

      // 영상 시각과 촬영 시각을 "같은 순간"에 잡습니다.
      const m = getMeta();
      if (!m) return; // 녹화 구간이 아님 → 저장하지 않음

      ctx.drawImage(videoEl, 0, 0, canvas.width, canvas.height);
      const { segId, ...meta } = m;
      meta.face = faceMonitor.latest();
      meta.brightness = faceMonitor.brightness;

      canvas.toBlob(
        (blob) => {
          if (!blob) return;
          frames.push({ segId, blob, meta });
          stats.captured++;
          // 오랫동안 전송을 못 해 보관 상한을 넘으면 가장 오래된 것부터 버림
          if (frames.length > maxPending) {
            frames.shift();
            stats.dropped++;
          }
        },
        "image/jpeg",
        cfg.jpegQuality,
      );
    }, intervalMs);
  }

  /** 재생 로그 1건 추가 (playback.jsonl) */
  function log(segId, row) {
    if (!segId) return;
    logs.push({ segId, row });
  }

  /** 버퍼를 서버로 전송. 한 번에 하나의 전송만 진행합니다. */
  function flush() {
    if (flushing) return flushing;
    flushing = doFlush().finally(() => {
      flushing = null;
    });
    return flushing;
  }

  /**
   * v2.1 업로드 규칙 (6인 테스트에서 프레임이 400장 넘게 쌓여
   * 서버가 'Too many files'로 거부하고, 3번 실패 후 버리던 문제 대응)
   *   - 한 요청에는 최대 maxFramesPerRequest장만 담아 나눠 보냄
   *   - 실패해도 버리지 않고 다음 차례에 이어서 재시도
   *   - 요청이 requestTimeoutSec 안에 안 끝나면 취소 (막힌 연결에 묶이지 않도록)
   *   - 보관 상한(maxPendingFrames)을 넘을 때만 가장 오래된 것부터 버림
   */
  async function doFlush() {
    if (!participantId) return;
    // 한 차례에 보낼 최대 요청 수. 장애 후 쌓인 프레임을 한꺼번에 보내면
    // 회선이 꽉 차 채팅이 느려지므로, 평소의 약 4배 속도로 나눠서 따라잡음
    const maxSendsPerFlush = uploadCfg.maxRequestsPerFlush ?? 2;

    for (let i = 0; i < maxSendsPerFlush; i++) {
      if (frames.length === 0 && logs.length === 0) return;

      // 가장 오래된 것의 세그먼트부터 보냄
      const segId = (frames[0] || logs[0]).segId;
      const fIdx = [];
      for (let k = 0; k < frames.length && fIdx.length < maxPerRequest; k++) {
        if (frames[k].segId === segId) fIdx.push(k);
      }
      const lIdx = [];
      for (let k = 0; k < logs.length && lIdx.length < 2000; k++) {
        if (logs[k].segId === segId) lIdx.push(k);
      }
      const fs = fIdx.map((k) => frames[k]);
      const ls = lIdx.map((k) => logs[k]);

      const result = await send(segId, fs, ls);

      if (result === "retry") {
        stats.failed++;
        return; // 남은 건 그대로 두고 다음 차례(chunkIntervalSec 후)에 재시도
      }
      if (result === "too_big") {
        // 서버가 묶음이 크다고 거절 → 크기를 줄여 바로 다시 시도
        maxPerRequest = Math.max(10, Math.floor(maxPerRequest / 2));
        continue;
      }
      // 성공 또는 버려야 하는 묶음(모르는 세그먼트) → 목록에서 제거
      const fSet = new Set(fs);
      const lSet = new Set(ls);
      frames = frames.filter((f) => !fSet.has(f));
      logs = logs.filter((l) => !lSet.has(l));
      if (result === "dropped") stats.dropped += fs.length;
    }
  }

  async function send(segId, fs, ls) {
    const form = new FormData();
    form.append("participantId", participantId);
    form.append("segId", segId);
    form.append("meta", JSON.stringify(fs.map((f) => f.meta)));
    form.append("playback", JSON.stringify(ls.map((l) => l.row)));
    fs.forEach((f, i) => form.append("frames", f.blob, `f${i}.jpg`));

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), requestTimeoutMs);
    try {
      const res = await fetch("/api/frames", { method: "POST", body: form, signal: ctrl.signal });
      if (res.status === 409 || res.status === 403) return "dropped"; // 새 세션 등: 재시도해도 소용없음
      if (res.status === 413) return "too_big";
      if (!res.ok) throw new Error("HTTP " + res.status);
      const json = await res.json();
      stats.uploaded += json.saved ?? fs.length;
      stats.lastOkAt = Date.now();
      return "ok";
    } catch (err) {
      console.warn("[webcam] 업로드 실패, 다음 차례에 재시도:", err?.name || err);
      return "retry";
    } finally {
      clearTimeout(timer);
    }
  }

  /** 세그먼트가 끝났을 때: 남은 프레임을 바로 전송 */
  async function flushNow() {
    // toBlob 콜백이 남아 있을 수 있어 잠깐 기다린 뒤 전송
    await new Promise((r) => setTimeout(r, 300));
    await flush();
  }

  /**
   * 영상이 끝난 뒤: 밀린 프레임·재생 로그가 0이 될 때까지 계속 전송.
   * - 전송이 진행되면 쉬지 않고 다음 묶음을 보냄
   * - 실패하면 1초 → 2초 → … 최대 10초 간격으로 재시도 (포기하지 않음)
   * - onProgress(남은 프레임 수)로 진행 상황을 알림
   * - isCancelled()가 true가 되면(다음 영상 시작 등) 중단하고 false 반환
   * 다 보냈으면 true 반환.
   */
  async function drain({ onProgress, isCancelled } = {}) {
    // toBlob 콜백이 남아 있을 수 있어 잠깐 기다림
    await new Promise((r) => setTimeout(r, 300));
    let waitMs = 1000;
    while (!isCancelled?.()) {
      if (frames.length === 0 && logs.length === 0) {
        onProgress?.(0);
        return true;
      }
      onProgress?.(frames.length);
      const before = frames.length + logs.length;
      await flush();
      const after = frames.length + logs.length;
      if (after < before) {
        waitMs = 1000; // 진전 있음 → 바로 다음 묶음
        continue;
      }
      await new Promise((r) => setTimeout(r, waitMs));
      waitMs = Math.min(waitMs * 2, 10000);
    }
    return false;
  }

  /** 세션 종료: 남은 것 전송 후 카메라 끄기 */
  async function stop() {
    clearInterval(captureTimer);
    await flushNow();
    clearInterval(uploadTimer);
    faceMonitor.stop?.();
    if (stream) stream.getTracks().forEach((t) => t.stop());
  }

  return {
    start,
    log,
    flush,
    flushNow,
    drain,
    stop,
    get pending() {
      return frames.length;
    },
    get stats() {
      return { ...stats, pending: frames.length };
    },
  };
}
