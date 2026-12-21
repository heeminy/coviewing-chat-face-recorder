/**
 * WatchLab 서버 진입점
 */

const path = require("path");
const express = require("express");
const http = require("http");
const { Server } = require("socket.io");
const multer = require("multer");

const config = require("../config");
const storage = require("./storage");
const { Session } = require("./session");
const events = require("./events");

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  maxHttpBufferSize: 5e6,
  cors: { origin: "*" },
  // 터널 환경에서 끊김을 빨리 감지하도록 짧게
  pingInterval: 10000,
  pingTimeout: 8000,
});

const session = new Session();
session.startNewSession();

// ── 정적 파일 ──────────────────────────────────────────────
app.use(express.json({ limit: "2mb" }));
app.use(express.static(path.join(__dirname, "..", "public")));

// WASM은 정확한 MIME 타입이어야 브라우저가 빠르게 컴파일합니다.
express.static.mime.define({ "application/wasm": ["wasm"] });

// 영상 파일. Range 요청(탐색)을 express.static이 처리해 줍니다.
app.use("/videos", express.static(path.join(__dirname, "..", "videos")));

// ── 웹캠 프레임 업로드 ─────────────────────────────────────
// 메모리에 받은 뒤 storage로 넘깁니다. (디스크 직행이 아니라
// storage 계층을 거치므로 나중에 S3로 바꾸기 쉽습니다.)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024, files: 400 },
});

// multer 오류(요청당 파일 수·크기 초과 등)를 서버 오류(500)가 아니라
// 이유가 담긴 응답으로 돌려줍니다. 브라우저는 이를 보고 묶음을 줄여 다시 보냅니다.
function receiveFrames(req, res, next) {
  upload.array("frames")(req, res, (err) => {
    if (!err) return next();
    console.warn("[upload] 거부:", err.code || err.message);
    const status = err instanceof multer.MulterError ? 413 : 400;
    res.status(status).json({ ok: false, error: err.code || String(err.message || err) });
  });
}

app.post("/api/frames", receiveFrames, async (req, res) => {
  try {
    const participantId = String(req.body.participantId || "").toUpperCase();
    if (!config.participantIds.includes(participantId)) {
      return res.status(403).json({ ok: false, error: "unknown participant" });
    }

    // 프레임은 반드시 존재하는 세그먼트에 속해야 합니다.
    // (영상 재생 밖에서 찍힌 프레임은 애초에 올라오지 않습니다)
    const segId = String(req.body.segId || "");
    if (!session.getSegment(segId)) {
      return res.status(409).json({ ok: false, error: "unknown segment" });
    }

    const meta = parseJson(req.body.meta, []);
    const playback = parseJson(req.body.playback, []);

    const files = req.files || [];
    let frames = files.map((f, i) => ({
      buffer: f.buffer,
      meta: cleanMeta(meta[i]),
    }));

    // 세그먼트가 끝난 뒤에 찍힌 프레임은 저장하지 않습니다.
    // (연결이 끊겨 종료 신호를 못 받은 참가자가 계속 녹화한 경우 대비)
    const seg = session.getSegment(segId);
    let late = 0;
    if (seg.endServerTime) {
      const limit = seg.endServerTime + 3000;
      const kept = frames.filter((f) => !(f.meta.serverTimeEst > limit));
      late = frames.length - kept.length;
      frames = kept;
    }

    let saved = 0;
    if (frames.length) {
      saved = await storage.saveFrames(session.id, segId, participantId, frames);
      session.recordUpload(participantId, saved);
    }
    if (Array.isArray(playback) && playback.length) {
      await storage.appendPlayback(session.id, segId, participantId, playback.slice(0, 5000));
    }

    res.json({ ok: true, saved, late });
  } catch (err) {
    console.error("[upload] 실패:", err);
    res.status(500).json({ ok: false, error: String(err.message || err) });
  }
});

function parseJson(text, fallback) {
  try {
    return JSON.parse(text || "");
  } catch (e) {
    return fallback;
  }
}

// 브라우저가 보낸 프레임 메타에서 필요한 필드만 남깁니다.
function cleanMeta(m) {
  m = m || {};
  const n = (v) => (typeof v === "number" && isFinite(v) ? v : null);
  return {
    videoTime: n(m.videoTime) ?? 0,
    capturedAt: n(m.capturedAt),
    serverTimeEst: n(m.serverTimeEst),
    playState: typeof m.playState === "string" ? m.playState.slice(0, 16) : null,
    rate: n(m.rate),
    face: m.face && typeof m.face === "object"
      ? {
          detected: m.face.detected ?? null,
          score: n(m.face.score),
          box: Array.isArray(m.face.box) ? m.face.box.slice(0, 4).map(Number) : null,
          ageMs: n(m.face.ageMs),
          mode: typeof m.face.mode === "string" ? m.face.mode.slice(0, 12) : null,
        }
      : null,
    brightness: n(m.brightness),
  };
}

// ── 상태 확인용 ────────────────────────────────────────────
app.get("/api/health", (req, res) => {
  res.json({ ok: true, sessionId: session.id, phase: session.phase });
});

// ── 소켓 ───────────────────────────────────────────────────
events.register(io, session);

server.listen(config.port, () => {
  console.log("");
  console.log(`  WatchLab ${config.toolVersion || ""} 실행 중`);
  console.log("  ─────────────────────────────────────────");
  console.log(`  참가자 화면 : http://localhost:${config.port}/`);
  console.log(`  진행자 화면 : http://localhost:${config.port}/admin.html`);
  console.log(`  진행자 암호 : ${config.adminToken}`);
  console.log(`  세션 ID     : ${session.id}`);
  console.log(`  저장 위치   : ${storage.rootDir}`);
  console.log("");
  console.log("  인터넷 공개가 필요하면 다른 터미널에서:");
  console.log(`    cloudflared tunnel --protocol http2 --url http://localhost:${config.port}`);
  console.log("");
});
