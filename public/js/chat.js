/**
 * 채팅
 * ─────────────────────────────────────────────────────────
 * 모든 메시지는 보낸 사람 브라우저의 video.currentTime을 달고 나갑니다.
 * 이것이 나중에 표정 프레임과 맞추는 기준이 됩니다.
 *
 * v2 변경
 *   - 내 메시지는 보내는 즉시 화면에 표시 (서버 왕복을 기다리지 않음)
 *     서버가 받았다고 응답하면 '전송 중' 표시가 사라집니다.
 *   - 다른 사람 메시지가 내 화면에 뜬 순간의 내 영상 시각을 기록
 *     → "남의 채팅을 본 뒤 내 표정" 분석에 사용 (onSeen 콜백)
 *
 * v3 변경 — 입력 시각 기록 (참가자 화면은 그대로)
 *   - '입력 한 번' = 입력칸이 빈 상태에서 첫 글자가 들어온 순간부터
 *     전송(sent) 또는 다 지움(cleared)까지.
 *   - 보낸 메시지에 typing 항목을 붙임:
 *       last  = 마지막으로 다시 쓴 시점 (이번 '입력 한 번'의 시작)
 *       first = 직전 전송 이후 처음 친 시점
 *       restarts = 그 사이 다 지운 횟수
 *   - 영상 재생(녹화) 중에 시작한 '입력 한 번'은 끝날 때 onTypingLog로
 *     재생 로그(playback.jsonl)에 한 줄 남김. 쓰다 지운 글의 내용은 저장하지 않고
 *     시점과 글자 수만 남김.
 *   - 키 입력마다 서버로 보내지 않음 (브라우저 안에서 값만 갱신)
 */

export function createChat({ listEl, inputEl, formEl, net, getContext, myId, onSeen, onTypingLog }) {
  const shown = new Set(); // 이미 표시한 msgId (중복 방지)
  const failed = [];       // 연결이 끊겨 못 보낸 메시지 { payload, row } → 재연결 시 자동 재전송

  function fmt(sec) {
    if (!isFinite(sec) || sec < 0) sec = 0;
    const m = Math.floor(sec / 60);
    const s = Math.floor(sec % 60);
    return `${m}:${String(s).padStart(2, "0")}`;
  }

  function makeId() {
    if (crypto.randomUUID) return crypto.randomUUID();
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
  }

  function append({ participantId, msg, videoTime, segId }, extraClass = "") {
    const atBottom =
      listEl.scrollHeight - listEl.scrollTop - listEl.clientHeight < 60;

    const row = document.createElement("div");
    row.className = "msg" + (participantId === myId ? " msg-mine" : "") + (extraClass ? " " + extraClass : "");

    const who = document.createElement("span");
    who.className = "msg-id";
    who.textContent = participantId;
    row.append(who);

    // 영상 재생 중에 보낸 메시지에만 영상 시각을 표시
    if (segId) {
      const time = document.createElement("span");
      time.className = "msg-time";
      time.textContent = fmt(videoTime);
      row.append(time);
    }

    const body = document.createElement("span");
    body.className = "msg-body";
    body.textContent = msg;
    row.append(body);

    listEl.appendChild(row);
    if (atBottom || participantId === myId) listEl.scrollTop = listEl.scrollHeight;
    return row;
  }

  function system(text) {
    const row = document.createElement("div");
    row.className = "msg msg-system";
    row.textContent = text;
    listEl.appendChild(row);
    listEl.scrollTop = listEl.scrollHeight;
  }

  // ── 입력 시각 기록 (v3) ──────────────────────────────────
  let ep = null;           // 진행 중인 '입력 한 번' { start, lastEdit, maxLen, msSinceLastSend }
  let firstMark = null;    // 직전 전송 이후 처음 친 시점
  let restarts = 0;        // 직전 전송 이후 다 지운 횟수
  let lastSendAt = null;   // 직전 전송의 컴퓨터 시각

  /** 지금 시점: 영상 구간(녹화 중일 때만 값이 있음), 영상 시각, 컴퓨터 시각 */
  function mark() {
    const c = getContext() || {};
    return { segId: c.segId || null, videoTime: c.videoTime ?? null, clientTime: Date.now() };
  }

  /** '입력 한 번'이 끝남 → 녹화 중에 시작한 것만 재생 로그에 남김 */
  function logEpisode(e, outcome, end, endLen, msgId) {
    if (!e || !e.start.segId) return;
    onTypingLog?.(e.start.segId, {
      type: "typing",
      outcome, // sent | cleared | open_at_end
      startVideoTime: e.start.videoTime,
      startClientTime: e.start.clientTime,
      lastEditVideoTime: e.lastEdit.videoTime,
      lastEditClientTime: e.lastEdit.clientTime,
      endVideoTime: end.videoTime,
      endClientTime: end.clientTime,
      endSegId: end.segId,
      durMs: end.clientTime - e.start.clientTime,
      maxLen: e.maxLen,
      endLen,
      msSinceLastSend: e.msSinceLastSend,
      ...(msgId ? { msgId } : {}),
      // 같은 '입력 한 번'을 영상 종료 시점에 미리 기록한 뒤 나중에 끝난 경우 표시
      ...(e.snapshotted && outcome !== "open_at_end" ? { afterOpenAtEnd: true } : {}),
    });
  }

  inputEl.addEventListener("input", () => {
    const len = inputEl.value.length;
    if (!ep && len > 0) {
      const m = mark();
      ep = {
        start: m,
        lastEdit: m,
        maxLen: len,
        msSinceLastSend: lastSendAt ? m.clientTime - lastSendAt : null,
      };
      if (!firstMark) firstMark = m;
    } else if (ep && len > 0) {
      ep.lastEdit = mark();
      if (len > ep.maxLen) ep.maxLen = len;
    } else if (ep && len === 0) {
      const e = ep;
      ep = null;
      restarts += 1;
      logEpisode(e, "cleared", mark(), 0);
    }
  });

  /** 영상이 끝났을 때 쓰다 만 글이 남아 있으면 그 상태를 미리 기록 (창이 닫혀도 남도록) */
  function snapshotTyping() {
    if (!ep || ep.snapshotted) return;
    logEpisode(ep, "open_at_end", mark(), inputEl.value.length);
    ep.snapshotted = true;
  }

  async function send(msg, msgId, typing) {
    const ctx = getContext(); // { segId, videoTime }
    const payload = {
      msgId: msgId || makeId(),
      msg,
      segId: ctx.segId,
      videoTime: ctx.videoTime,
      clientTime: Date.now(),
      ...(typing ? { typing } : {}),
    };
    shown.add(payload.msgId);

    // 1) 즉시 표시
    const row = append({ participantId: myId, ...payload }, "msg-pending");

    // 2) 서버 확인
    const res = await net.request("CMD:chat", payload, 8000);
    row.classList.remove("msg-pending");
    if (!(res && res.ok)) {
      row.classList.add("msg-failed");
      row.title = "전송 실패. 연결이 돌아오면 자동으로 다시 보냅니다.";
      failed.push({ payload, row });
    }
  }

  /**
   * 재연결 후: 끊긴 동안 못 보낸 메시지를 원래 영상 시각 그대로 다시 보냄.
   * (참가자가 다시 입력하지 않아도 반응이 데이터에 남도록)
   */
  async function resendFailed() {
    const list = failed.splice(0);
    for (const item of list) {
      const res = await net.request("CMD:chat", { ...item.payload, resent: true }, 8000);
      if (res && res.ok) {
        item.row.classList.remove("msg-failed");
        item.row.title = "";
      } else {
        failed.push(item);
      }
    }
  }

  formEl.addEventListener("submit", (e) => {
    e.preventDefault();
    const msg = inputEl.value.trim();
    if (!msg) return;

    const now = mark();
    const msgId = makeId();
    let typing = null;
    if (ep) {
      const first = firstMark || ep.start;
      typing = {
        last: ep.start,
        lastMs: now.clientTime - ep.start.clientTime,
        first,
        firstMs: now.clientTime - first.clientTime,
        restarts,
      };
      const e2 = ep;
      ep = null;
      logEpisode(e2, "sent", now, inputEl.value.length, msgId);
    }
    firstMark = null;
    restarts = 0;
    lastSendAt = now.clientTime;

    inputEl.value = ""; // 코드로 비우면 input 이벤트가 생기지 않아 '지움'으로 기록되지 않음
    send(msg, msgId, typing);
  });

  net.on("REC:chat", (p) => {
    if (p.msgId && shown.has(p.msgId)) return;
    if (p.msgId) shown.add(p.msgId);
    append(p);
    if (p.participantId !== myId) onSeen?.(p);
  });

  return { append, system, resendFailed, snapshotTyping, enable(on) { inputEl.disabled = !on; } };
}
