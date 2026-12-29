// 우아한 종료(graceful shutdown)에서 HTTP 서버를 비우는 부분.
//
// 배포는 결국 "지금 도는 프로세스에 SIGTERM을 보내는 일"이다. 그때 답변을 흘려보내던
// SSE가 문장 중간에 끊기지 않게, 새 연결은 그만 받고 하던 요청은 끝낼 시간을 준다.
// 다만 "끝날 때까지 기다린다"는 종료가 아니라 멈춤이다 — 플랫폼은 정해진 시간이 지나면
// SIGKILL을 보내므로, 우리가 먼저 정한 시간 안에 스스로 끝낸다.
//
// server.close()만으로는 세 군데가 샌다.
//  1) keep-alive: 요청을 끝낸 연결은 닫히지 않고 다음 요청을 기다린다(기본 5초).
//     close()는 그 연결까지 전부 닫혀야 끝나므로, 일이 다 끝났는데도 종료가 5초씩
//     늦어진다. 7초짜리 답변 + 5초 = 12초면 상한 10초를 넘겨 "강제 종료"로 기록된다 —
//     아무 문제 없이 끝난 배포가 로그에는 사고처럼 남는다.
//  2) 상한을 넘긴 요청: 남은 연결을 닫아 주지 않으면 process.exit이 소켓을 그냥
//     버린다. 직접 닫아야 라우트의 'close' 핸들러가 돌아 외부 호출 취소·집계가 남는다.
//  3) 순서: 연결을 강제로 닫으면 close()의 콜백이 각 응답의 'close' 이벤트보다 "먼저"
//     불린다(실측). 콜백에서 바로 process.exit을 부르면 2)의 핸들러가 돌 기회가 없다.
//     그래서 소켓을 직접 세어 두고, 전부 실제로 닫힌 뒤에 끝낸다.
//
// express도 process도 모르므로, 진짜 프로세스를 죽이지 않고 테스트한다.

import { once } from "node:events";
import type { Server } from "node:http";
import type { Socket } from "node:net";

export type DrainResult = "drained" | "forced";

export type HttpDrainer = {
  // 새 연결을 그만 받고, 진행 중인 요청이 끝나기를 graceMs까지 기다린다.
  // 그 안에 다 끝나면 "drained", 남은 연결을 끊어야 했으면 "forced".
  drain: (graceMs: number) => Promise<DrainResult>;
};

// 유휴 keep-alive 연결을 다시 훑는 간격.
const IDLE_SWEEP_MS = 250;

// 서버가 받은 연결을 기록해 둔다. 첫 연결을 놓치지 않게 listen 직후에 부른다.
export function trackConnections(server: Server, sweepMs = IDLE_SWEEP_MS): HttpDrainer {
  const sockets = new Set<Socket>();
  server.on("connection", (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });

  async function drain(graceMs: number): Promise<DrainResult> {
    let forced = false;

    // 요청을 끝낸 연결은 보이는 대로 닫는다. 종료 중에는 다음 요청이 올 이유가 없다.
    const sweep = setInterval(() => server.closeIdleConnections(), sweepMs);

    const force = setTimeout(() => {
      forced = true;
      // 응답 중인 연결까지 끊는다. 스트리밍 중이던 클라이언트는 연결 끊김을 받고
      // (프론트는 "연결이 중간에 끊겼어요"로 안내한다), 서버 쪽 라우트는 'close'를 받아
      // 걸어 둔 외부 호출을 취소한다.
      server.closeAllConnections();
    }, graceMs);

    try {
      // 이미 닫힌 서버(중복 호출)에는 콜백이 에러와 함께 불린다. 그 경우도 "비울 것이
      // 없다"는 뜻이라 에러를 올리지 않고 그대로 끝낸다.
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeIdleConnections();
      });
      await Promise.all([...sockets].map((socket) => once(socket, "close")));
      // 'close' 핸들러가 시작한 뒷일(취소 → 집계 → 로그)이 끝날 한 박자를 준다.
      await new Promise((resolve) => setImmediate(resolve));
    } finally {
      clearInterval(sweep);
      clearTimeout(force);
    }
    return forced ? "forced" : "drained";
  }

  return { drain };
}
