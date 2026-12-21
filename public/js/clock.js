/**
 * 서버 시계 추정 (NTP 방식)
 * ─────────────────────────────────────────────────────────
 * 참가자 PC 시계는 서버와 수백 ms~수 초씩 다를 수 있습니다.
 * 왕복 시간(RTT)을 재서 서버 시계와의 차이(offset)를 추정합니다.
 *
 *   t0 = 보낸 시각(내 시계), t1 = 받은 시각(내 시계), s = 서버 시각
 *   offset ≈ s − (t0 + t1)/2      (서버시각 ≈ 내시각 + offset)
 *
 * 최근 샘플 중 RTT가 가장 짧은 것의 offset을 씁니다.
 * (RTT가 짧을수록 위 근사가 정확함)
 */

export function createClock(net, { intervalMs = 5000, keep = 12 } = {}) {
  let samples = []; // { rtt, offset }
  let best = null;
  let timer = null;

  async function ping() {
    const t0 = Date.now();
    const res = await net.request("CMD:ping", t0, 4000);
    const t1 = Date.now();
    if (!res || typeof res.serverNow !== "number") return;
    const rtt = t1 - t0;
    const offset = res.serverNow - (t0 + t1) / 2;
    samples.push({ rtt, offset });
    if (samples.length > keep) samples.shift();
    best = samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
  }

  return {
    /** 입장 직후 몇 번 빠르게 재고, 이후 주기적으로 갱신 */
    async start() {
      for (let i = 0; i < 5; i++) {
        await ping();
        await new Promise((r) => setTimeout(r, 120));
      }
      clearInterval(timer);
      timer = setInterval(ping, intervalMs);
    },

    stop() {
      clearInterval(timer);
    },

    /** 추정된 현재 서버 시각(ms) */
    now() {
      return Date.now() + (best ? best.offset : 0);
    },

    get offsetMs() {
      return best ? Math.round(best.offset) : null;
    },

    /** 가장 최근 측정 RTT (네트워크 상태 표시용) */
    get rttMs() {
      return samples.length ? samples[samples.length - 1].rtt : null;
    },

    get ready() {
      return !!best;
    },
  };
}
