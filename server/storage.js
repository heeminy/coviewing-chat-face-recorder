/**
 * 저장소 추상화 계층
 * ─────────────────────────────────────────────────────────
 * 지금은 로컬 파일시스템에 저장합니다.
 * 나중에 S3 등으로 바꾸려면 이 파일의 함수 본문만 교체하면 됩니다.
 *
 * 모든 쓰기는 비동기입니다. (동기 쓰기는 서버의 이벤트 처리를 멈춰
 * 채팅·동기화 신호를 늦출 수 있음) 같은 파일에 대한 쓰기는 큐로
 * 순서를 보장합니다.
 *
 * 저장 구조:
 *   data/<세션ID>/
 *     session.json                세션 메타 + 세그먼트 목록
 *     events.jsonl                서버 이벤트 전체
 *     lobby_chat.jsonl            영상 시작 전(대기 중)에 오간 채팅
 *     segments/<번호_종류>/        예: 01_pretest, 02_main
 *       segment.json              영상, 시작/종료 시각, 길이
 *       chat.jsonl                이 영상을 보는 동안의 채팅
 *       post_chat.jsonl           이 영상이 끝난 뒤(다음 영상 전까지)의 채팅
 *       participants/<참가자ID>/
 *         frames/000001_t0012.345.jpg   일련번호 + 영상시각(초)
 *         frames.jsonl            프레임 메타
 *         playback.jsonl          재생 상태 변화·동기화 보정·채팅 수신 등
 */

const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const config = require("../config");

const ROOT = path.resolve(__dirname, "..", config.storage.dataDir);

// ── 내부 유틸 ──────────────────────────────────────────────

const madeDirs = new Set();
async function ensureDir(dir) {
  if (madeDirs.has(dir)) return dir;
  await fsp.mkdir(dir, { recursive: true });
  madeDirs.add(dir);
  return dir;
}

// 파일(또는 키)별 작업 큐: 같은 대상에 대한 쓰기가 순서대로 실행되도록
const queues = new Map();
function enqueue(key, task) {
  const prev = queues.get(key) || Promise.resolve();
  const next = prev.then(task, task);
  const tail = next.catch((err) => console.error("[storage]", key, err));
  queues.set(key, tail);
  tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return next;
}

function appendJsonl(file, rows) {
  const list = Array.isArray(rows) ? rows : [rows];
  if (list.length === 0) return Promise.resolve();
  const text = list.map((r) => JSON.stringify(r)).join("\n") + "\n";
  return enqueue(file, async () => {
    await ensureDir(path.dirname(file));
    await fsp.appendFile(file, text, "utf8");
  });
}

function writeJson(file, obj) {
  return enqueue(file, async () => {
    await ensureDir(path.dirname(file));
    await fsp.writeFile(file, JSON.stringify(obj, null, 2), "utf8");
  });
}

function patchJson(file, patch) {
  return enqueue(file, async () => {
    let cur = {};
    try {
      cur = JSON.parse(await fsp.readFile(file, "utf8"));
    } catch (e) {
      cur = {};
    }
    const merged = typeof patch === "function" ? patch(cur) : { ...cur, ...patch };
    await ensureDir(path.dirname(file));
    await fsp.writeFile(file, JSON.stringify(merged, null, 2), "utf8");
    return merged;
  });
}

const safe = (s) => String(s).replace(/[^A-Za-z0-9_-]/g, "");

const sessionDir = (sid) => path.join(ROOT, safe(sid));
const segmentDir = (sid, seg) => path.join(sessionDir(sid), "segments", safe(seg));
const partDir = (sid, seg, pid) =>
  path.join(segmentDir(sid, seg), "participants", safe(pid));

// 참가자·세그먼트별 프레임 일련번호. 서버 재시작 시 기존 파일 수에서 이어갑니다.
const seqCounters = new Map();
async function nextSeqBase(dir) {
  if (seqCounters.has(dir)) return seqCounters.get(dir);
  let max = 0;
  try {
    for (const name of await fsp.readdir(dir)) {
      const n = parseInt(name.slice(0, 6), 10);
      if (n > max) max = n;
    }
  } catch (e) {
    /* 폴더 없음 */
  }
  seqCounters.set(dir, max);
  return max;
}

function frameName(seq, videoTime) {
  const t = Math.max(0, Number(videoTime) || 0).toFixed(3).padStart(8, "0");
  return `${String(seq).padStart(6, "0")}_t${t}.jpg`;
}

// ── 공개 API ───────────────────────────────────────────────

const storage = {
  rootDir: ROOT,

  /** 세션 폴더 생성 + 메타 기록 */
  createSession(sessionId, meta) {
    return writeJson(path.join(sessionDir(sessionId), "session.json"), meta);
  },

  /** 세션 메타 갱신. patch가 함수면 (현재값) => 새값 */
  updateSession(sessionId, patch) {
    return patchJson(path.join(sessionDir(sessionId), "session.json"), patch);
  },

  /** 서버 이벤트 1건 */
  appendEvent(sessionId, event) {
    return appendJsonl(path.join(sessionDir(sessionId), "events.jsonl"), {
      serverTime: new Date().toISOString(),
      ...event,
    });
  },

  /** 영상 재생 밖 채팅 */
  appendLobbyChat(sessionId, chat) {
    return appendJsonl(path.join(sessionDir(sessionId), "lobby_chat.jsonl"), chat);
  },

  /** 세그먼트(영상 1회 재생 단위) 생성 */
  createSegment(sessionId, segId, meta) {
    return writeJson(path.join(segmentDir(sessionId, segId), "segment.json"), meta);
  },

  updateSegment(sessionId, segId, patch) {
    return patchJson(path.join(segmentDir(sessionId, segId), "segment.json"), patch);
  },

  /** 세그먼트 안의 채팅 */
  appendChat(sessionId, segId, chat) {
    return appendJsonl(path.join(segmentDir(sessionId, segId), "chat.jsonl"), chat);
  },

  /** 세그먼트(영상)가 끝난 뒤의 채팅 */
  appendPostChat(sessionId, segId, chat) {
    return appendJsonl(path.join(segmentDir(sessionId, segId), "post_chat.jsonl"), chat);
  },

  /** 재생 로그(참가자 브라우저에서 올라온 것) */
  appendPlayback(sessionId, segId, participantId, rows) {
    return appendJsonl(
      path.join(partDir(sessionId, segId, participantId), "playback.jsonl"),
      rows,
    );
  },

  /**
   * 웹캠 프레임 묶음 저장.
   * frames = [{ buffer, meta: {...} }]
   * 파일명 앞의 일련번호는 서버가 매기므로 절대 겹치지 않습니다.
   * (재접속·같은 영상시각 반복에도 덮어쓰기 없음)
   */
  saveFrames(sessionId, segId, participantId, frames) {
    const pdir = partDir(sessionId, segId, participantId);
    const fdir = path.join(pdir, "frames");
    const metaFile = path.join(pdir, "frames.jsonl");

    return enqueue("frames:" + fdir, async () => {
      await ensureDir(fdir);
      let seq = await nextSeqBase(fdir);
      const rows = [];
      const recvAt = Date.now();
      for (const f of frames) {
        seq += 1;
        const file = frameName(seq, f.meta.videoTime);
        // wx: 같은 이름이 이미 있으면 실패 → 덮어쓰기 불가
        await fsp.writeFile(path.join(fdir, file), f.buffer, { flag: "wx" });
        rows.push({ seq, file, ...f.meta, recvAt });
      }
      seqCounters.set(fdir, seq);
      await appendJsonl(metaFile, rows);
      return rows.length;
    });
  },

  /** 세션 목록 (대시보드용) */
  listSessions() {
    try {
      return fs
        .readdirSync(ROOT, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
        .reverse();
    } catch (e) {
      return [];
    }
  },
};

fs.mkdirSync(ROOT, { recursive: true });

module.exports = storage;
