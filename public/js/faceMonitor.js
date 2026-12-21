/**
 * 웹캠 얼굴 감시 (교체 가능 모듈)
 * ─────────────────────────────────────────────────────────
 * v2: 실제 얼굴 검출(MediaPipe)을 Web Worker에서 1초에 한 번 돌립니다.
 *
 *   - 검출은 워커(faceWorker.js)에서만 → 채팅·재생·프레임 수집과 분리
 *   - 모델 파일은 우리 서버(/vendor/mediapipe)에서 받음 → CDN 의존 없음
 *   - 검출 1회가 slowMs를 연속으로 넘기면 주기를 2배로 늘림 (최대 4초)
 *   - 모델을 못 불러오면 v1의 밝기·분산 판정으로 자동 대체
 *   - 밝기 검사(너무 어두움/밝음)는 모델 사용 시에도 함께 확인
 *
 * 공개 API
 *   start(videoEl)      카메라 미리보기 <video>를 받아 감시 시작
 *   latest()            가장 최근 검출 결과 (프레임 메타에 기록용)
 *   state               경고 판단 결과 { ok, reason, lostSec, mode, ms }
 *   onChange(fn)        state가 바뀔 때 호출
 */

export function createFaceMonitor(cfg = {}, texts = {}) {
  const enabled = cfg.enabled !== false;
  const useModel = cfg.useModel !== false;
  const baseInterval = Math.max(250, cfg.detectIntervalMs ?? 1000);
  const slowMs = cfg.slowMs ?? 150;
  const warnAfterMs = (cfg.warnAfterSec ?? 3) * 1000;
  const minB = cfg.minBrightness ?? 25;
  const maxB = cfg.maxBrightness ?? 240;
  const minV = cfg.minVariance ?? 180;
  const FACE_MSG = texts.faceWarning || "웹캠에 얼굴이 찍히도록 조정해 주세요.";

  // 밝기 계산용 아주 작은 캔버스 (메인 스레드 비용 무시할 수준)
  const small = document.createElement("canvas");
  small.width = 64;
  small.height = 48;
  const sctx = small.getContext("2d", { willReadFrequently: true });

  let mode = useModel ? "loading" : "heuristic"; // loading | model | heuristic | off
  let worker = null;
  let videoEl = null;
  let timer = null;
  let interval = baseInterval;
  let busy = false;
  let slowStreak = 0;
  let lastMs = null;
  let reqId = 0;

  let last = null;          // { detected, score, box, at, brightness }
  let badSince = null;
  let badReason = null;
  let state = { ok: true, reason: null, lostSec: 0, mode, ms: null };
  const listeners = [];

  function setState(next) {
    const changed = next.ok !== state.ok || next.reason !== state.reason || next.mode !== state.mode;
    state = next;
    if (changed) listeners.forEach((fn) => fn(state));
  }

  // ── 밝기 (보조 판정) ─────────────────────────────────────
  function measureBrightness() {
    try {
      sctx.drawImage(videoEl, 0, 0, small.width, small.height);
      const d = sctx.getImageData(0, 0, small.width, small.height).data;
      let sum = 0, sumSq = 0, n = 0;
      for (let i = 0; i < d.length; i += 4) {
        const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
        sum += lum;
        sumSq += lum * lum;
        n++;
      }
      const mean = sum / n;
      return { brightness: Math.round(mean), variance: Math.round(sumSq / n - mean * mean) };
    } catch (e) {
      return { brightness: null, variance: null };
    }
  }

  function lightProblem(b) {
    if (b == null) return null;
    if (b < minB) return "화면이 너무 어둡습니다. 조명을 켜 주세요.";
    if (b > maxB) return "화면이 너무 밝습니다. 역광을 피해 주세요.";
    return null;
  }

  // ── 판정 결과 반영 (디바운스) ────────────────────────────
  function evaluate(problem) {
    const t = Date.now();
    if (!problem) {
      badSince = null;
      badReason = null;
      setState({ ok: true, reason: null, lostSec: 0, mode, ms: lastMs });
      return;
    }
    if (badSince === null) badSince = t;
    badReason = problem;
    const lostMs = t - badSince;
    if (lostMs >= warnAfterMs) {
      setState({ ok: false, reason: badReason, lostSec: Math.round(lostMs / 1000), mode, ms: lastMs });
    } else {
      // 아직 경고 전: 상태는 유지하되 숫자만 갱신
      state = { ...state, mode, ms: lastMs };
    }
  }

  // ── 워커 ─────────────────────────────────────────────────
  function startWorker() {
    try {
      worker = new Worker("/js/faceWorker.js", { type: "module" });
    } catch (e) {
      fallback("worker_unsupported");
      return;
    }
    // 엔진+모델 약 12MB. 느린 회선에서도 받을 수 있도록 넉넉히 기다림
    const loadTimeout = setTimeout(() => fallback("load_timeout"), 90000);

    worker.onmessage = (e) => {
      const m = e.data || {};
      if (m.type === "ready") {
        clearTimeout(loadTimeout);
        mode = "model";
        setState({ ...state, mode });
      } else if (m.type === "error") {
        clearTimeout(loadTimeout);
        console.warn("[face] 모델 오류:", m.error);
        if (mode !== "model") fallback("load_error");
        busy = false;
      } else if (m.type === "result") {
        busy = false;
        lastMs = m.ms;
        // 느린 PC 보호: 연속 3번 느리면 주기 2배 (최대 4초)
        slowStreak = m.ms > slowMs ? slowStreak + 1 : 0;
        if (slowStreak >= 3 && interval < 4000) {
          interval = Math.min(4000, interval * 2);
          slowStreak = 0;
          restartTimer();
          console.warn(`[face] 검출이 느려 주기를 ${interval}ms로 늘립니다.`);
        }
        const b = pendingBrightness;
        last = {
          detected: m.detected,
          score: m.score,
          box: m.box,
          at: Date.now(),
          brightness: b,
        };
        evaluate(lightProblem(b) || (m.detected ? null : FACE_MSG));
      }
    };
    worker.onerror = (e) => {
      console.warn("[face] 워커 오류:", e.message);
      fallback("worker_error");
    };
    worker.postMessage({ type: "init", minConfidence: cfg.minConfidence ?? 0.5 });
  }

  let modelRetried = false;
  function fallback(why) {
    if (mode === "heuristic") return;
    console.warn("[face] 간이 판정으로 전환:", why);
    mode = "heuristic";
    busy = false;
    try { worker?.terminate(); } catch (e) {}
    worker = null;
    setState({ ...state, mode });
    // 네트워크 문제였을 수 있으므로 1분 뒤 한 번 더 모델을 불러봄
    if (!modelRetried && why !== "worker_unsupported") {
      modelRetried = true;
      setTimeout(() => {
        mode = "loading";
        startWorker();
      }, 60000);
    }
  }

  let pendingBrightness = null;

  async function tick() {
    if (!videoEl || videoEl.readyState < 2) return;
    const { brightness, variance } = measureBrightness();

    if (mode === "model" && worker) {
      if (busy) return; // 이전 검출이 아직 안 끝났으면 건너뜀
      busy = true;
      pendingBrightness = brightness;
      try {
        const bitmap = await createImageBitmap(videoEl);
        worker.postMessage({ type: "detect", id: ++reqId, bitmap }, [bitmap]);
      } catch (e) {
        busy = false;
      }
      return;
    }

    if (mode === "loading") {
      // 모델 준비 전에는 밝기만 확인
      last = { detected: null, score: null, box: null, at: Date.now(), brightness };
      evaluate(lightProblem(brightness));
      return;
    }

    // 간이 판정 (v1 방식)
    last = { detected: null, score: null, box: null, at: Date.now(), brightness };
    let problem = lightProblem(brightness);
    if (!problem && variance != null && variance < minV) {
      problem = "얼굴이 보이지 않습니다. 카메라 앞에 앉아 주세요.";
    }
    evaluate(problem);
  }

  function restartTimer() {
    clearInterval(timer);
    timer = setInterval(tick, interval);
  }

  return {
    start(previewVideo) {
      if (!enabled) {
        mode = "off";
        setState({ ok: true, reason: null, lostSec: 0, mode, ms: null });
        return;
      }
      videoEl = previewVideo;
      if (useModel) startWorker();
      restartTimer();
      tick();
    },

    stop() {
      clearInterval(timer);
      try { worker?.terminate(); } catch (e) {}
    },

    /** 가장 최근 검출 결과. 프레임 메타에 그대로 들어갑니다. */
    latest() {
      if (!last) return { detected: null, mode };
      return {
        detected: last.detected,
        score: last.score,
        box: last.box,
        ageMs: Date.now() - last.at,
        mode,
      };
    },

    get brightness() {
      return last?.brightness ?? null;
    },

    get state() {
      // 경고 중이면 지속 시간을 최신으로
      if (!state.ok && badSince) {
        return { ...state, lostSec: Math.round((Date.now() - badSince) / 1000) };
      }
      return { ...state, mode, ms: lastMs, intervalMs: interval };
    },

    onChange(fn) {
      listeners.push(fn);
    },
  };
}
