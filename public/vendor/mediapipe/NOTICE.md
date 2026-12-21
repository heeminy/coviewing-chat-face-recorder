# 포함된 외부 파일 (CDN 대신 우리 서버에서 제공)

- `vision_bundle.mjs`, `wasm/vision_wasm_module_internal.*`
  — @mediapipe/tasks-vision 0.10.35 (Apache License 2.0, Google LLC)
- `models/face_detection_short_range.tflite`
  — MediaPipe BlazeFace short-range 얼굴 검출 모델 (Apache License 2.0, Google LLC).
    MediaPipe Tasks에서 쓰기 위해 입력 정규화 메타데이터(mean 127.5, std 127.5)를 추가함. 가중치는 원본과 동일.
