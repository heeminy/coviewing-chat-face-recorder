/**
 * 통신 계층 (추상화)
 * ─────────────────────────────────────────────────────────
 * Socket.IO를 이 파일 안에만 가둬둡니다.
 *
 * v2 변경
 *  - WebSocket을 먼저 시도합니다. (HTTP 폴링은 Cloudflare 터널을 거치면
 *    서버→참가자 방향이 1~3초씩 늦어질 수 있음) WebSocket이 막힌
 *    네트워크에서만 자동으로 폴링으로 내려갑니다.
 *  - 지금 실제로 쓰는 방식(transport)을 알려 주어 대시보드에서 확인 가능.
 *  - 응답(ack)에 시간 제한을 둡니다.
 */

export function createNet() {
  // socket.io 클라이언트는 서버가 /socket.io/socket.io.js 로 제공합니다(CDN 없음).
  const socket = window.io({
    transports: ["websocket", "polling"],
    tryAllTransports: true,
  });

  return {
    on(event, handler) {
      socket.on(event, handler);
    },

    emit(event, data) {
      socket.emit(event, data);
    },

    /** 응답(ack)이 필요한 전송. timeoutMs 안에 응답이 없으면 null */
    request(event, data, timeoutMs = 8000) {
      return new Promise((resolve) => {
        socket.timeout(timeoutMs).emit(event, data, (err, res) => {
          resolve(err ? null : res);
        });
      });
    },

    get connected() {
      return socket.connected;
    },

    /** "websocket" | "polling" | null */
    get transport() {
      return socket.io?.engine?.transport?.name || null;
    },

    onConnectionChange(handler) {
      socket.on("connect", () => handler(true));
      socket.on("disconnect", () => handler(false));
    },

    /**
     * 입장 후 참가자 ID를 접속 정보에 넣어 둡니다.
     * 연결이 끊겼다 자동으로 다시 붙을 때 서버가 이 값으로 신원을 복구합니다.
     */
    setIdentity(participantId) {
      socket.auth = { participantId };
    },

    /** 끊겼던 연결이 다시 붙었을 때 (최초 연결 제외) */
    onReconnect(handler) {
      let first = true;
      socket.on("connect", () => {
        if (first) {
          first = false;
          return;
        }
        handler();
      });
    },
  };
}
