// Express 앱을 조립한다. 포트를 여는 일(server.ts)과 분리해 둔 이유는 테스트다 —
// 이 함수만 불러 임시 포트에 띄우면, 실제 요청이 미들웨어 → rate limit → 라우트 →
// 보호막을 지나는 전체 경로를 프로세스를 따로 띄우지 않고 확인할 수 있다(app.test.ts).

import path from "node:path";
import { fileURLToPath } from "node:url";
import { timingSafeEqual } from "node:crypto";
import express from "express";
import cors from "cors";
import searchRouter, { cacheStats, resetCacheStats } from "./routes/search.js";
import voiceRouter from "./routes/voice.js";
import { metrics } from "./metrics.js";
import { guardMetrics, resetGuards } from "./guards.js";
import { RateLimiter } from "./resilience/rateLimiter.js";
import { clientIp } from "./clientIp.js";
import { runtimeConfig, patchConfig } from "./runtimeConfig.js";
import { logger } from "./logger.js";
import { eventLog } from "./eventLog.js";

export type AppOptions = {
  // 종료 절차가 시작됐는지. 헬스체크가 이걸 보고 503을 준다(server.ts가 넘긴다).
  isShuttingDown?: () => boolean;
};

export function createApp(opts: AppOptions = {}): express.Express {
  const app = express();

  // CORS: 프로덕션에선 지정한 프론트 도메인만 허용한다. FRONTEND_URL이 없으면(로컬 개발)
  // 모든 origin을 반사해 편의를 준다. 전체 개방을 프로덕션까지 끌고 가지 않기 위함.
  app.use(cors({ origin: process.env.FRONTEND_URL || true }));

  // 본문 크기 상한. 검색 질문은 200자 남짓이라 16kb면 충분하고, 큰 페이로드로
  // 메모리를 압박하는 요청을 앞단에서 막는다.
  app.use(express.json({ limit: "16kb" }));

  // 헬스체크: 로드밸런서나 Render 같은 배포 플랫폼이 "이 인스턴스가 살아있나"를
  // 확인하는 엔드포인트. 없으면 죽은 인스턴스로 트래픽이 계속 흘러간다.
  // 종료 절차에 들어가면 503을 준다 — 하던 요청을 끝내는 중일 뿐, 새 요청을 받을
  // 인스턴스는 아니라는 뜻이다. 새 연결은 그 순간부터 아예 거부되므로(shutdown.ts) 이 응답을
  // 받는 건 이미 열려 있던 연결뿐이다. 그 연결로 200을 주면 두 신호가 서로 어긋난다.
  app.get("/api/health", (_req, res) => {
    if (opts.isShuttingDown?.()) return res.status(503).json({ ok: false, shuttingDown: true });
    res.json({ ok: true, uptime: process.uptime() });
  });

  // Rate Limiter: 방어의 최앞단. 사용자(IP)별 Token Bucket으로 폭주를 429로 거부한다.
  // 키를 정하는 규칙은 clientIp.ts에 있다(클라이언트가 써넣은 헤더는 믿지 않는다).
  const rateLimiter = new RateLimiter(
    () => runtimeConfig.rateLimitCapacity,
    () => runtimeConfig.rateLimitRefillPerSec
  );

  function rateLimit(req: express.Request, res: express.Response, next: express.NextFunction) {
    metrics.inc("ingress.total"); // rate limit 통과 전 총 유입
    if (runtimeConfig.rateLimitEnabled && !rateLimiter.allow(clientIp(req.headers, req.socket.remoteAddress))) {
      // 503(서버 에러)이 아니라 429(요청 과다)로 준다. 서버는 멀쩡하고 "네가 너무 많이
      // 보냈다"는 뜻이라, 클라이언트가 백오프 후 재시도하면 되는 정상 신호다.
      metrics.inc("ingress.rateLimited");
      return res.status(429).json({ error: "요청이 너무 잦습니다. 잠시 후 다시 시도해주세요." });
    }
    next();
  }

  // 검색과 음성 모두 같은 IP별 버킷을 쓴다. 음성을 빼면 반복 호출만으로
  // ElevenLabs 월 무료 한도를 고갈시킬 수 있다(세마포어는 동시성만 막지 총량은 못 막는다).
  app.use("/api/search", rateLimit, searchRouter);
  app.use("/api/voice", rateLimit, voiceRouter);

  // 장애 주입/메트릭 리셋은 포트폴리오 데모용 관리 기능이다. 방문자 누구나 대시보드에서
  // 눌러볼 수 있게 의도적으로 열어둔다. ADMIN_TOKEN을 설정하면 그 값과 일치하는 헤더가
  // 있을 때만 허용해 잠글 수 있고, 설정하지 않으면(기본값) 누구나 사용 가능하다.
  // 주의: 인스턴스 하나가 상태(rate limit, degradation 등)를 전역으로 공유하므로, 열어두면
  // 한 방문자의 조작이 그 시점의 다른 방문자에게도 그대로 영향을 준다. 데모 목적상
  // 감수하되, 방치된 조작은 마지막 조작 10분 뒤 자동 정상화된다(runtimeConfig.ts).
  function adminOnly(req: express.Request, res: express.Response, next: express.NextFunction) {
    const token = process.env.ADMIN_TOKEN;
    if (token) {
      if (secretEquals(req.headers["x-admin-token"], token)) return next();
      return res.status(401).json({ error: "관리 토큰이 올바르지 않습니다." });
    }
    next();
  }

  // 관측 엔드포인트: 지연 백분위, 결과별 카운트, 캐시 적중률, 각 외부 API의
  // 서킷/동시성 상태, rate limit 현황을 한눈에 준다. 대시보드/부하 스크립트가 여기서 읽는다.
  app.get("/api/metrics", (_req, res) => {
    res.json({
      ...metrics.snapshot(),
      cache: cacheStats(),
      guards: guardMetrics(),
      rateLimiter: { trackedKeys: rateLimiter.trackedKeys, config: {
        enabled: runtimeConfig.rateLimitEnabled,
        capacity: runtimeConfig.rateLimitCapacity,
        refillPerSec: runtimeConfig.rateLimitRefillPerSec,
      } },
      degradation: runtimeConfig.degradation,
      // 대시보드가 "부하 주입" 버튼을 켤지 판단하는 값. MOCK_LLM이 없는 실배포에서
      // 부하 주입은 브라우저가 실제 /api/search로 진짜 요청을 쏘는 것이라, 진짜 Gemini
      // 무료 할당량을 태운다 — 이미 한 번 겪었다. mock일 때만 버튼을 켜지게 한다.
      mockEnabled: Boolean(process.env.MOCK_LLM),
    });
  });

  // 전체 초기화: 부하 테스트 회차 사이에 카운터를 비우는 용도로 시작했지만, 방문자가
  // 부하 주입을 걸어놓고 안 돌아오는 상황(서킷 open, 세마포어 큐 적체, IP별 rate limit
  // 소진)도 Render 재시작 없이 여기서 바로 풀 수 있도록 범위를 넓혔다.
  app.post("/api/metrics/reset", adminOnly, async (_req, res) => {
    // 대기열부터 비우고, 쫓겨난 대기자들의 마무리(집계·응답)가 끝난 다음에 카운터를 지운다.
    // 카운터를 먼저 지우면 그 마무리가 "초기화 이후의 기록"으로 남아, 방금 비운 대시보드가
    // 새 숫자로 시작한다.
    resetGuards();
    await new Promise((resolve) => setImmediate(resolve));
    metrics.reset();
    resetCacheStats();
    rateLimiter.reset();
    runtimeConfig.degradation = "none";
    eventLog.push("admin", "전체 초기화 실행(메트릭·캐시 통계·서킷·대기열·rate limiter)");
    res.json({ ok: true });
  });

  // 장애/부하 주입: 대시보드가 실패율·지연·rate limit·저하 레벨을 런타임에 바꾼다.
  // 데모에서 "외부 AI 죽이기", "rate limit 강화" 버튼이 이걸 호출한다.
  app.get("/api/admin/config", adminOnly, (_req, res) => res.json(runtimeConfig));
  app.post("/api/admin/config", adminOnly, (req, res) => {
    // 이벤트 로그에는 "실제로 반영된 값"만 남긴다. 예전엔 요청 본문을 통째로 적었는데,
    // 이 엔드포인트와 이벤트 로그(/api/events)가 둘 다 공개라서 누구나 본문에 아무 글이나
    // 실어 대시보드에 띄울 수 있었다(본문 상한 16kb까지). 검증을 통과한 키와 값만 적으면
    // 로그에 올라가는 건 우리가 아는 설정 이름과 범위 안의 값뿐이다.
    const applied = patchConfig(isPlainObject(req.body) ? req.body : {});
    if (Object.keys(applied).length > 0) eventLog.push("admin", `설정 변경: ${JSON.stringify(applied)}`);
    res.json({ ok: true, config: runtimeConfig });
  });

  // 이벤트 로그: 서킷 열림/닫힘, 관리자 조작 같은 굵직한 사건을 대시보드가 보여준다.
  // 메트릭처럼 관측용이라 관리 토큰 없이도 읽을 수 있게 열어둔다.
  app.get("/api/events", (_req, res) => res.json(eventLog.list()));

  // 없는 API 경로는 JSON 404로 답한다. 아래 정적 서빙의 "그 밖의 모든 경로 → index.html"은
  // /api를 제외하므로, 여기서 안 받으면 Express 기본 HTML("Cannot GET ...")이 나간다.
  app.use("/api", (_req, res) => res.status(404).json({ error: "not found" }));

  // 프론트(web/dist)를 같은 서버가 서빙한다. Netlify 같은 별도 정적 호스팅 없이
  // 배포 하나로 끝내기 위함 — 도메인이 하나라 CORS/리다이렉트 설정도 필요 없어진다.
  // 로컬 개발은 vite dev 서버(5173)를 쓰므로 web/dist가 없어도 상관없다.
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const webDist = path.join(__dirname, "../../web/dist");
  app.use(express.static(webDist));
  app.get(/^(?!\/api).*/, (_req, res) => {
    res.sendFile(path.join(webDist, "index.html"), (err) => {
      // sendFile은 "파일이 없다"(헤더 전) 말고 "받는 쪽이 도중에 끊었다"(헤더 후)로도
      // 실패한다. 후자에 응답을 또 쓰면 ERR_HTTP_HEADERS_SENT가 콜백 안에서 터져
      // uncaughtException까지 올라간다. 이미 나간 응답은 손댈 수 없으니 그냥 둔다.
      if (err && !res.headersSent) res.status(404).json({ error: "not found" });
    });
  });

  // 마지막 안전망. 라우트까지 가지 못하고 미들웨어에서 난 에러(깨진 JSON 본문, 16kb 초과)와
  // 라우트가 놓친 예외가 여기로 온다. 이게 없으면 Express 기본 핸들러가 HTML로 답하고,
  // NODE_ENV가 production이 아닌 환경에선 스택 트레이스까지 응답에 실린다.
  // API의 모든 실패가 같은 모양({ error })이어야 프론트가 한 가지 방식으로 처리할 수 있다.
  app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (res.headersSent) return next(err); // 이미 나간 응답은 Express가 연결을 닫게 둔다
    const type = (err as { type?: string })?.type;
    if (type === "entity.parse.failed") return res.status(400).json({ error: "요청 본문이 올바른 JSON이 아닙니다." });
    if (type === "entity.too.large") return res.status(413).json({ error: "요청 본문이 너무 큽니다." });
    logger.error({ event: "unhandled.route", err: String(err) });
    res.status(500).json({ error: "서버 오류가 발생했습니다." });
  });

  return app;
}

// 객체 리터럴 모양만 통과시킨다. express.json()은 배열도 본문으로 받는데, 설정 패치는
// "키 → 값" 묶음이어야 한다.
function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

// 비밀 값 비교. ===는 처음 다른 글자에서 멈추므로 걸린 시간이 "앞에서 몇 글자가
// 맞았는지"를 흘린다. 길이가 다르면 timingSafeEqual이 던지므로 먼저 걸러낸다
// (길이 자체는 감추지 못하지만, 충분히 긴 무작위 토큰이면 길이만으로는 좁혀지지 않는다).
// 헤더가 두 번 오면 배열이 된다 — 문자열이 아닌 값은 전부 불일치로 본다.
export function secretEquals(given: unknown, secret: string): boolean {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}
