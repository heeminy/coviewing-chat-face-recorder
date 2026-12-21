/**
 * 얼굴 검출 워커 (메인 스레드와 분리)
 * ─────────────────────────────────────────────────────────
 * MediaPipe Face Detector를 이 워커 안에서만 돌립니다.
 * 채팅·재생·프레임 수집은 메인 스레드에서 돌기 때문에,
 * 검출이 느려져도 그쪽은 멈추지 않습니다.
 *
 * 모든 파일(엔진 WASM, 모델)은 우리 서버의 /vendor/mediapipe 에서 받습니다.
 * (외부 CDN 의존 없음)
 *
 * 메시지 규약
 *   메인 → 워커: { type: "init", minConfidence }
 *                { type: "detect", id, bitmap }   (bitmap은 transfer)
 *   워커 → 메인: { type: "ready" } | { type: "error", error }
 *                { type: "result", id, detected, score, box, ms }
 */

import { FilesetResolver, FaceDetector } from "/vendor/mediapipe/vision_bundle.mjs";

const BASE = "/vendor/mediapipe";
let detector = null;

self.onmessage = async (e) => {
  const msg = e.data || {};

  if (msg.type === "init") {
    try {
      // useModule=true → ES 모듈 워커용 WASM 로더를 씁니다.
      const fileset = await FilesetResolver.forVisionTasks(BASE + "/wasm", true);
      detector = await FaceDetector.createFromOptions(fileset, {
        baseOptions: {
          modelAssetPath: BASE + "/models/face_detection_short_range.tflite",
          delegate: "CPU",
        },
        runningMode: "IMAGE",
        minDetectionConfidence: msg.minConfidence ?? 0.5,
      });
      self.postMessage({ type: "ready" });
    } catch (err) {
      self.postMessage({ type: "error", error: String(err?.message || err) });
    }
    return;
  }

  if (msg.type === "detect") {
    const bitmap = msg.bitmap;
    if (!detector || !bitmap) {
      bitmap?.close?.();
      return;
    }
    const t0 = performance.now();
    try {
      const res = detector.detect(bitmap);
      const ms = performance.now() - t0;
      // 가장 신뢰도 높은 얼굴 하나만 보고합니다.
      let best = null;
      for (const d of res.detections || []) {
        const s = d.categories?.[0]?.score ?? 0;
        if (!best || s > best.score) best = { score: s, box: d.boundingBox };
      }
      const W = bitmap.width || 1;
      const H = bitmap.height || 1;
      self.postMessage({
        type: "result",
        id: msg.id,
        detected: !!best,
        count: (res.detections || []).length,
        score: best ? round(best.score, 3) : 0,
        // 0~1 비율 좌표 (해상도와 무관하게 쓰기 위해)
        box: best?.box
          ? [
              round(best.box.originX / W, 3),
              round(best.box.originY / H, 3),
              round(best.box.width / W, 3),
              round(best.box.height / H, 3),
            ]
          : null,
        ms: round(ms, 1),
      });
    } catch (err) {
      self.postMessage({ type: "error", error: String(err?.message || err) });
    } finally {
      bitmap.close?.();
    }
  }
};

function round(v, d) {
  const k = 10 ** d;
  return Math.round(v * k) / k;
}
