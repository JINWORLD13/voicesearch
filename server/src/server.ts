import "dotenv/config";
import { createApp } from "./app.js";
import { trackConnections } from "./shutdown.js";
import { logger } from "./logger.js";

// 종료 유예 시간. 답변 하나가 5~7초라 그보다 넉넉히, 배포 플랫폼이 SIGKILL을 보내기
// 전(Render 기본 30초)에 끝나도록 잡는다.
const SHUTDOWN_GRACE_MS = positiveInt(process.env.SHUTDOWN_GRACE_MS, 10000);
let shuttingDown = false;

function positiveInt(raw: string | undefined, fallback: number): number {
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

const app = createApp({ isShuttingDown: () => shuttingDown });

const PORT = Number(process.env.PORT || 3001);
const provider = process.env.LLM_PROVIDER || "gemini";

const server = app.listen(PORT, (err?: Error) => {
  // Express 5는 listen 실패(포트 사용 중 등)도 이 콜백으로 준다. 인자를 안 보면 서버가
  // 뜨지도 않았는데 "server: http://localhost:3001"을 찍고 종료 코드 0으로 조용히 끝난다.
  if (err) {
    logger.fatal({ event: "listen.failed", port: PORT, err: String(err) });
    process.exit(1);
  }
  console.log(`server: http://localhost:${PORT} (LLM: ${provider})`);

  // 켜자마자 뭐가 빠졌는지 보이게 시작 시점에 한 번 점검한다
  if (!process.env.EXA_API_KEY) {
    if (provider === "gemini") {
      console.log("EXA_API_KEY가 없어 Gemini 내장 구글 검색으로 동작합니다.");
    } else {
      console.warn("EXA_API_KEY가 비어 있습니다. openai 프로바이더는 검색이 동작하지 않습니다. (server/.env)");
    }
  }
  const llmKey = provider === "openai" ? "OPENAI_API_KEY" : "GEMINI_API_KEY";
  if (!process.env[llmKey]) {
    console.warn(`${llmKey}가 비어 있습니다. 답변 생성이 동작하지 않습니다. (server/.env)`);
  }
  if (!process.env.ELEVENLABS_API_KEY) {
    console.warn("ELEVENLABS_API_KEY가 비어 있습니다. 음성 재생은 브라우저 내장 음성으로 폴백합니다.");
  }
});

const connections = trackConnections(server);

// Graceful shutdown: 배포 재시작이나 스케일다운은 SIGTERM으로 온다. 새 연결은 그만
// 받되 진행 중인 요청은 마무리하고 종료해, 무중단 배포에서 요청이 끊기지 않게 한다.
// SHUTDOWN_GRACE_MS 안에 안 끝난 요청은 연결을 닫아 정리한다(자세한 근거는 shutdown.ts).
//
// 종료 코드: 유예 시간을 넘겨 연결을 끊은 것까지는 "계획대로 끝난 종료"라 0이다.
// 1은 정리 절차 자체가 멈췄을 때만 쓴다 — 그래야 로그의 exit 1이 진짜 이상 신호가 된다.
async function shutdown(signal: string) {
  // 두 번째 신호는 "기다리지 않겠다"는 뜻이다(터미널에서 Ctrl+C를 한 번 더 누름).
  if (shuttingDown) {
    logger.warn({ event: "shutdown.impatient", signal });
    process.exit(1);
  }
  shuttingDown = true;
  logger.info({ event: "shutdown.begin", signal, graceMs: SHUTDOWN_GRACE_MS });

  // 연결을 끊었는데도 close가 안 끝나는 경우의 최후 상한.
  setTimeout(() => {
    logger.error({ event: "shutdown.stuck" });
    process.exit(1);
  }, SHUTDOWN_GRACE_MS + 5000).unref();

  const result = await connections.drain(SHUTDOWN_GRACE_MS);
  if (result === "forced") logger.warn({ event: "shutdown.forced", note: "유예 시간 안에 끝나지 않은 연결을 닫음" });
  logger.info({ event: "shutdown.done", result });
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

// 최후의 안전망: 어디서도 못 잡은 예외/거부. 잡지 않으면 프로세스가 조용히 죽는다.
// 로그로 남겨 원인을 추적할 수 있게 한다. 엄밀히는 uncaughtException 후 프로세스
// 상태를 신뢰할 수 없어 종료 후 오케스트레이터가 재시작하는 게 정석이지만, 단일
// 데모 서버라 여기선 기록만 남기고 유지한다.
process.on("unhandledRejection", (reason) => {
  logger.error({ event: "unhandledRejection", reason: String(reason) });
});
process.on("uncaughtException", (err) => {
  logger.error({ event: "uncaughtException", err: String(err) });
});
