/**
 * 진행자 대시보드
 * ─────────────────────────────────────────────────────────
 * 실시간으로 보여주는 것: 접속·준비 상태, 웹캠/얼굴 상태,
 * 참가자별 재생 위치, 수신 프레임 수, 업로드 현황, 플래그.
 *
 * 데이터 병합/정렬은 여기서 하지 않습니다(설계상 제외).
 * 수집이 끝난 뒤 data/ 폴더를 직접 처리하세요.
 */

import { createNet } from "./net.js";

const $ = (id) => document.getElementById(id);
const net = createNet();

const ui = {
  gate: $("gate"),
  authForm: $("authForm"),
  authInput: $("authInput"),
  authError: $("authError"),
  panel: $("panel"),
  sessionId: $("sessionId"),
  phase: $("phase"),
  segment: $("segment"),
  videoTime: $("videoTime"),
  readyCount: $("readyCount"),
  rosterBody: $("rosterBody"),
  noticeForm: $("noticeForm"),
  noticeInput: $("noticeInput"),
  adminChat: $("adminChat"),
};

const PHASE_LABEL = {
  idle: "대기",
  pretest: "환경 점검",
  ready: "준비 수집 중",
  playing: "재생 중",
  ended: "종료",
};

// ── 인증 ───────────────────────────────────────────────────
ui.authForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  const res = await net.request("CMD:adminAuth", ui.authInput.value);
  if (!res.ok) {
    ui.authError.textContent = res.error;
    return;
  }
  ui.gate.hidden = true;
  ui.panel.hidden = false;
  render(res.state);
});

// ── 제어 버튼 ──────────────────────────────────────────────
document.addEventListener("click", async (e) => {
  const btn = e.target.closest("[data-action]");
  if (!btn) return;

  const action = btn.dataset.action;
  if (action === "newSession" && !confirm("새 세션을 시작하면 참가자 화면이 모두 새로고침됩니다. 진행할까요?")) {
    return;
  }
  if (action === "end" && !confirm("세션을 종료할까요? 참가자 녹화가 중지됩니다.")) {
    return;
  }

  const res = await net.request("CMD:admin", { action });
  if (res && !res.ok) alert(res.error || "실행 실패");
});

ui.noticeForm.addEventListener("submit", async (e) => {
  e.preventDefault();
  await net.request("CMD:admin", {
    action: "setNotice",
    notice: ui.noticeInput.value,
  });
});

// ── 렌더링 ─────────────────────────────────────────────────
function fmtTime(sec) {
  if (!isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}

function pill(label, cls, title = "") {
  const t = title ? ` title="${escapeHtml(title)}"` : "";
  return `<span class="pill ${cls}"${t}>${label}</span>`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
}

function render(state) {
  ui.sessionId.textContent = state.sessionId;
  ui.phase.textContent =
    (PHASE_LABEL[state.phase] || state.phase) +
    (state.countdown > 0 ? ` (시작 ${state.countdown}초 전)` : "");
  ui.segment.textContent = state.segment
    ? state.segment.id + (state.segment.duration ? ` · ${fmtTime(state.segment.duration)}` : "")
    : "—";
  ui.videoTime.textContent = fmtTime(state.videoTime) + (state.isPaused && state.phase === "playing" ? " (정지)" : "");
  ui.readyCount.textContent = `${state.ready.ready} / ${state.ready.total}`;

  ui.rosterBody.innerHTML = state.participants
    .map((p) => {
      const on = p.connected;
      const dash = pill("—", "idle");
      const conn = on ? pill("접속", "ok") : pill("끊김", "bad");
      const ready = p.ready ? pill("준비", "ok") : pill("대기", "idle");
      const cam = !on || p.webcamOk === null ? dash : p.webcamOk ? pill("정상", "ok") : pill("오류", "bad");

      // 얼굴: 미검출이면 몇 초째인지 빨간색으로
      let face = dash;
      if (on && p.face) {
        face = p.face.ok
          ? pill("보임", "ok")
          : pill(`미검출 ${p.face.lostSec || 0}초`, "bad", p.face.reason || "");
      }

      const modeLabel = { model: "모델", heuristic: "간이", loading: "로딩", off: "끔" };
      const det = on && p.face
        ? `<span class="sub">${modeLabel[p.face.mode] || "—"}${p.face.ms != null ? " · " + Math.round(p.face.ms) + "ms" : ""}</span>`
        : "—";

      const drift = p.driftMs == null ? "—" : driftPill(p.driftMs);
      const rate = p.rate == null ? "—" : p.rate === 1 ? "1.00" : `<span class="warn-text">${p.rate.toFixed(2)}</span>`;

      const buf = p.buffering
        ? `${p.buffering.stallCount}회 · ${p.buffering.stallSec}초`
        : "—";
      const bufCls = p.buffering && p.buffering.stallSec > 5 ? "warn-text" : "";

      const net = on
        ? `<span class="${p.transport === "polling" ? "warn-text" : "sub"}">${p.transport || "—"}${p.rttMs != null ? " · " + p.rttMs + "ms" : ""}</span>`
        : "—";

      const rec = !on ? dash : p.recording ? pill("● 녹화", "ok") : pill("대기", "idle");

      const ago = p.lastUploadAgoSec;
      const agoText = ago === null ? "—" : ago < 60 ? `${ago}초 전` : `${Math.floor(ago / 60)}분 전`;
      const agoCls = ago === null ? "idle" : ago > 30 && p.recording ? "warn" : "ok";
      // 아직 못 보낸 프레임(브라우저에 쌓인 것)과 버려진 프레임
      const backlog =
        (p.pendingFrames > 60 ? ` <span class="warn-text">대기 ${p.pendingFrames}장</span>` : "") +
        (p.droppedFrames > 0 ? ` <span class="warn-text">유실 ${p.droppedFrames}장</span>` : "");

      const flags = p.flags.length
        ? p.flags.map((f) => `<span class="flag">${flagLabel(f)}</span>`).join("")
        : "—";

      const pre = p.preload != null && p.preload < 100 ? ` <span class="sub">받는 중 ${p.preload}%</span>` : "";

      const rowCls = [!on ? "offline" : "", on && p.face && !p.face.ok ? "alert-row" : ""].join(" ");

      return `<tr class="${rowCls}">
        <td><strong>${p.id}</strong></td>
        <td>${conn}</td>
        <td>${ready}${pre}</td>
        <td>${cam}</td>
        <td>${face}</td>
        <td>${det}</td>
        <td>${p.videoTime === null ? "—" : fmtTime(p.videoTime)}</td>
        <td>${drift}</td>
        <td>${rate}</td>
        <td class="${bufCls}">${buf}</td>
        <td>${net}</td>
        <td>${rec}</td>
        <td>${p.frameCount.toLocaleString()}</td>
        <td>${pill(agoText, agoCls)}${backlog}</td>
        <td>${flags}</td>
      </tr>`;
    })
    .join("");

  if (state.participants.length === 0) {
    ui.rosterBody.innerHTML =
      `<tr><td colspan="15" style="color:var(--muted);padding:20px 12px">
        아직 입장한 참가자가 없습니다.
      </td></tr>`;
  }
}

function driftPill(ms) {
  const s = (ms > 0 ? "+" : "") + (ms / 1000).toFixed(2) + "s";
  const a = Math.abs(ms);
  return pill(s, a < 300 ? "ok" : a < 1000 ? "warn" : "bad");
}

function flagLabel(type) {
  return (
    {
      late_join: "늦게 합류",
      reconnect: "재접속",
      not_ready_at_start: "미준비 시작",
    }[type] || type
  );
}

// ── 이벤트 ─────────────────────────────────────────────────
net.on("REC:adminState", render);

net.on("REC:chat", ({ participantId, msg, videoTime, segId }) => {
  const row = document.createElement("div");
  row.className = "msg";
  row.innerHTML =
    `<span class="msg-id"></span><span class="msg-time"></span><span class="msg-body"></span>`;
  row.querySelector(".msg-id").textContent = participantId;
  row.querySelector(".msg-time").textContent = segId ? `${segId} ${fmtTime(videoTime)}` : "대기실";
  row.querySelector(".msg-body").textContent = msg;
  ui.adminChat.appendChild(row);
  ui.adminChat.scrollTop = ui.adminChat.scrollHeight;
});

ui.authInput.focus();
