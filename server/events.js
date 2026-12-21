/**
 * 소켓 이벤트 배선
 * ─────────────────────────────────────────────────────────
 * 이벤트 이름 규칙 (watchparty에서 차용)
 *   CMD:xxx  = 클라이언트 → 서버 (명령)
 *   REC:xxx  = 서버 → 클라이언트 (브로드캐스트/응답)
 */

const config = require("../config");
const storage = require("./storage");
const { PHASE } = require("./session");

function register(io, session) {
  // 대시보드에 상태를 주기적으로 밀어줌 + 자동 종료 판단
  setInterval(() => {
    const reason = session.shouldAutoEnd();
    if (reason) finishPlayback(io, session, reason);
    io.to("admin").emit("REC:adminState", session.snapshot());
  }, 1000);

  // 앵커 하트비트: 값이 늦게 도착해도 "규칙"이라 오차가 생기지 않습니다.
  // 놓친 메시지가 있어도 몇 초 안에 복구되도록 주기적으로 다시 보냅니다.
  setInterval(() => {
    if (session.phase === PHASE.PLAYING && session.anchor) {
      io.to("participants").emit("REC:anchor", session.anchor);
    }
  }, config.sync.anchorHeartbeatMs);

  io.on("connection", (socket) => {
    // ── 자동 재연결 시 신원 복구 ──────────────────────────
    // 브라우저는 입장 후 참가자 ID를 접속 정보(auth)에 넣어 둡니다.
    // 연결이 끊겼다 다시 붙으면, 다른 메시지보다 먼저 이 단계에서
    // 신원이 복구되므로 재연결 직후 보낸 채팅도 거부되지 않습니다.
    const authPid = String(socket.handshake.auth?.participantId || "").trim().toUpperCase();
    if (authPid && session.participants.has(authPid)) {
      session.reattach(authPid, socket.id);
      socket.data.participantId = authPid;
      socket.join("participants");
      io.to("admin").emit("REC:adminState", session.snapshot());
    }

    // ── 재연결 후 현재 상태 다시 받기 ─────────────────────
    socket.on("CMD:state", (_, ack) => {
      if (!socket.data.participantId) return ack?.({ ok: false, needJoin: true });
      ack?.({ ok: true, state: session.publicState() });
    });

    // ── 서버 시계 측정 (NTP 방식) ─────────────────────────
    socket.on("CMD:ping", (t0, ack) => {
      ack?.({ t0, serverNow: Date.now() });
    });

    // ── 참가자 입장 ───────────────────────────────────────
    socket.on("CMD:join", (data, ack) => {
      const participantId = String(data?.participantId || "").trim().toUpperCase();
      const result = session.join(participantId, socket.id);

      if (!result) {
        ack?.({ ok: false, error: "등록되지 않은 ID입니다. 배부받은 ID를 확인해 주세요." });
        return;
      }

      socket.data.participantId = participantId;
      socket.join("participants");

      const isLate = session.phase === PHASE.PLAYING;
      if (isLate && !result.rejoined) session.flagLateJoin(participantId);

      ack?.({
        ok: true,
        participantId,
        rejoined: result.rejoined,
        state: session.publicState(),
        settings: {
          webcam: config.webcam,
          upload: config.upload,
          faceMonitor: config.faceMonitor,
          session: config.session,
          sync: config.sync,
          video: config.video,
          cautions: config.texts.cautions,
          faceWarning: config.texts.faceWarning,
        },
      });

      io.to("admin").emit("REC:adminState", session.snapshot());
    });

    // ── 준비 완료 ("시청 시작" 클릭) ──────────────────────
    socket.on("CMD:ready", () => {
      const pid = socket.data.participantId;
      if (!pid) return;
      session.markReady(pid);

      io.to("participants").emit("REC:readyCount", session.readyCount());

      if (session.phase === PHASE.READY && session.allReady()) {
        beginPlayback(io, session);
      }
    });

    // ── 참가자 상태 보고 (1초마다) ────────────────────────
    socket.on("CMD:status", (st) => {
      const pid = socket.data.participantId;
      if (!pid) return;
      session.reportStatus(pid, st);
    });

    // ── 영상 길이 / 영상 끝 보고 ──────────────────────────
    socket.on("CMD:duration", (d) => {
      if (!socket.data.participantId) return;
      session.setSegmentDuration(String(d?.segId || ""), Number(d?.duration));
    });

    socket.on("CMD:ended", (d) => {
      const pid = socket.data.participantId;
      const seg = session.getSegment(String(d?.segId || ""));
      if (!pid || !seg) return;
      seg.ended.add(pid);
      if (!seg.endedAt.has(pid)) seg.endedAt.set(pid, Date.now());
      session.event({
        type: "participant_ended",
        participantId: pid,
        segId: seg.id,
        videoTime: Number(d?.videoTime) || null,
      });
    });

    // ── 채팅 ──────────────────────────────────────────────
    // ack로 "서버가 받았음"을 바로 알려 줍니다. 보낸 사람 화면에는
    // 이미 표시돼 있으므로 서버는 다른 사람들에게만 전달합니다.
    // v3: 채팅 입력 시각 정리 (숫자·짧은 문자열만 남김)
    const num = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
    const point = (p) =>
      p && typeof p === "object"
        ? { videoTime: num(p.videoTime), segId: p.segId ? String(p.segId).slice(0, 32) : null, clientTime: num(p.clientTime) }
        : null;
    const cleanTyping = (t) => {
      if (!t || typeof t !== "object") return null;
      return {
        last: point(t.last),
        lastMs: num(t.lastMs),
        first: point(t.first),
        firstMs: num(t.firstMs),
        restarts: Math.max(0, Math.min(10000, parseInt(t.restarts, 10) || 0)),
      };
    };

    socket.on("CMD:chat", (data, ack) => {
      const pid = socket.data.participantId;
      if (!pid) return ack?.({ ok: false });

      const msg = String(data?.msg || "").slice(0, 500);
      if (!msg.trim()) return ack?.({ ok: false });

      const segId = data?.segId && session.getSegment(String(data.segId)) ? String(data.segId) : null;

      // 영상이 끝난 뒤의 채팅: 마지막 세그먼트가 닫혔거나 이 참가자의 영상이 끝났으면
      // lobby_chat 대신 그 세그먼트 폴더의 post_chat.jsonl에 따로 저장하고,
      // 영상 종료 후 몇 초 뒤에 보낸 것인지 함께 기록합니다.
      let postSeg = null;
      if (!segId && session.currentSeg) {
        const last = session.getSegment(session.currentSeg);
        if (last && (last.endServerTime || last.endedAt.has(pid))) postSeg = last;
      }
      const nowMs = Date.now();
      const sec = (t) => (t ? Math.round((nowMs - t) / 10) / 100 : null);

      const payload = {
        msgId: String(data?.msgId || "").slice(0, 64) || null,
        participantId: pid,
        msg,
        segId,
        // 핵심: 보낸 사람 브라우저의 영상 재생 시각 (segId가 없으면 의미 없음)
        videoTime: Number(data?.videoTime ?? 0),
        clientTime: data?.clientTime ?? null,
        serverTime: new Date(nowMs).toISOString(),
        ...(postSeg
          ? {
              afterSegId: postSeg.id,
              // 이 참가자 영상이 끝난 뒤 경과 초 (끝 보고가 없었으면 null)
              sinceOwnEndSec: sec(postSeg.endedAt.get(pid)),
              // 세그먼트가 닫힌(전원 종료·진행자 종료) 뒤 경과 초 (아직 안 닫혔으면 null)
              sinceSegmentEndSec: sec(postSeg.endServerTime),
            }
          : {}),
        // 연결이 끊긴 동안 못 보내 재연결 후 자동 재전송된 메시지
        ...(data?.resent ? { resent: true } : {}),
        // v3: 입력 시작 시각 (마지막으로 다시 쓴 시점 / 직전 전송 후 처음 친 시점)
        ...(cleanTyping(data?.typing) ? { typing: cleanTyping(data.typing) } : {}),
      };

      // 같은 메시지가 두 번 오면(응답만 늦었던 경우의 자동 재전송) 한 번만 저장
      if (payload.msgId) {
        if (!session.chatIds) session.chatIds = new Set();
        if (session.chatIds.has(payload.msgId)) return ack?.({ ok: true, duplicate: true });
        session.chatIds.add(payload.msgId);
      }

      if (segId) storage.appendChat(session.id, segId, payload);
      else if (postSeg) storage.appendPostChat(session.id, postSeg.id, payload);
      else storage.appendLobbyChat(session.id, payload);

      ack?.({ ok: true, serverTime: payload.serverTime });
      // 입력 시각은 진행자·저장 파일에만 남기고 다른 참가자에게는 보내지 않음
      const { typing: _typing, ...forParticipants } = payload;
      socket.to("participants").emit("REC:chat", forParticipants);
      io.to("admin").emit("REC:chat", payload);
    });

    // ── 진행자 대시보드 ───────────────────────────────────
    socket.on("CMD:adminAuth", (token, ack) => {
      if (token !== config.adminToken) {
        ack?.({ ok: false, error: "비밀번호가 틀렸습니다." });
        return;
      }
      socket.join("admin");
      socket.data.isAdmin = true;
      ack?.({ ok: true, state: session.snapshot() });
    });

    socket.on("CMD:admin", (data, ack) => {
      if (!socket.data.isAdmin) return;
      const action = data?.action;

      switch (action) {
        case "newSession": {
          const id = session.startNewSession();
          io.to("participants").emit("REC:reset");
          ack?.({ ok: true, sessionId: id });
          break;
        }

        case "setNotice": {
          session.notice = String(data.notice ?? "");
          io.to("participants").emit("REC:notice", session.notice);
          ack?.({ ok: true });
          break;
        }

        case "pretest": {
          if (session.phase === PHASE.PLAYING) {
            ack?.({ ok: false, error: "본 영상 재생 중에는 점검 영상을 보낼 수 없습니다." });
            break;
          }
          session.phase = PHASE.PRETEST;
          const seg = session.openSegment("pretest", config.video.pretest);
          io.to("participants").emit("REC:phase", {
            phase: PHASE.PRETEST,
            segment: { id: seg.id, kind: seg.kind, video: seg.video },
          });
          session.event({ type: "phase_pretest", segId: seg.id });
          ack?.({ ok: true });
          break;
        }

        case "openReady": {
          if (session.phase === PHASE.PLAYING) {
            ack?.({ ok: false, error: "이미 재생 중입니다." });
            break;
          }
          if (session.currentSeg) session.closeSegment(session.currentSeg, "next_phase");
          session.phase = PHASE.READY;
          for (const p of session.participants.values()) p.ready = false;

          io.to("participants").emit("REC:phase", {
            phase: PHASE.READY,
            video: config.video.main,
            timeoutSec: config.session.readyTimeoutSec,
          });
          session.event({ type: "phase_ready" });

          clearTimeout(session.readyTimer);
          session.readyTimer = setTimeout(() => {
            if (session.phase === PHASE.READY) {
              session.event({ type: "ready_timeout" });
              beginPlayback(io, session);
            }
          }, config.session.readyTimeoutSec * 1000);

          ack?.({ ok: true });
          break;
        }

        case "forceStart": {
          if (session.phase === PHASE.PLAYING) {
            ack?.({ ok: false, error: "이미 재생 중입니다." });
            break;
          }
          clearTimeout(session.readyTimer);
          if (session.currentSeg && session.phase === PHASE.PRETEST) {
            session.closeSegment(session.currentSeg, "next_phase");
          }
          beginPlayback(io, session);
          ack?.({ ok: true });
          break;
        }

        case "pause": {
          if (session.phase !== PHASE.PLAYING) return ack?.({ ok: false, error: "재생 중이 아닙니다." });
          io.to("participants").emit("REC:anchor", session.pausePlayback());
          ack?.({ ok: true });
          break;
        }

        case "resume": {
          if (session.phase !== PHASE.PLAYING) return ack?.({ ok: false, error: "재생 중이 아닙니다." });
          io.to("participants").emit("REC:anchor", session.resumePlayback());
          ack?.({ ok: true });
          break;
        }

        case "end": {
          finishPlayback(io, session, "admin");
          ack?.({ ok: true });
          break;
        }

        default:
          ack?.({ ok: false, error: "알 수 없는 명령입니다." });
      }

      io.to("admin").emit("REC:adminState", session.snapshot());
    });

    // ── 연결 해제 ─────────────────────────────────────────
    socket.on("disconnect", () => {
      if (socket.data.participantId) {
        session.disconnect(socket.id);
        io.to("admin").emit("REC:adminState", session.snapshot());
      }
    });
  });
}

function beginPlayback(io, session) {
  if (session.phase === PHASE.PLAYING) return;
  const anchor = session.startPlayback();

  const notReady = [...session.participants.values()].filter(
    (p) => p.connected && !p.ready,
  );
  for (const p of notReady) {
    p.flags.push({ type: "not_ready_at_start", at: new Date().toISOString() });
    session.event({ type: "not_ready_at_start", participantId: p.id });
  }

  io.to("participants").emit("REC:anchor", anchor);
  io.to("admin").emit("REC:adminState", session.snapshot());
}

function finishPlayback(io, session, reason) {
  const segId = session.currentSeg;
  if (session.phase === PHASE.PLAYING) {
    session.endPlayback(reason);
  } else {
    if (segId) session.closeSegment(segId, reason);
    session.phase = PHASE.ENDED;
  }
  io.to("participants").emit("REC:end", { segId, reason });
}

module.exports = { register };
