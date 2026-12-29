// 실제 HTTP 요청으로 전체 경로(미들웨어 → rate limit → 라우트 → 보호막 → 가짜 LLM)를
// 확인한다. 단위 테스트는 부품이 맞는지를, 여기서는 부품이 "이어져 있는지"를 본다 —
// 보호막이 취소를 지원해도 라우트가 신호를 안 넘기면 아무 소용이 없다.
//
// 외부로는 아무것도 나가지 않는다: LLM은 가짜(MOCK_LLM), 검색·음성 키는 비워 둔다.

import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";

process.env.MOCK_LLM = "1";
process.env.LOG_LEVEL = "silent";
for (const key of ["EXA_API_KEY", "ELEVENLABS_API_KEY", "ADMIN_TOKEN", "LLM_PROVIDER", "RENDER", "TRUST_PROXY", "DISABLE_CACHE"]) {
  delete process.env[key];
}

// env를 정한 뒤에 불러온다(runtimeConfig와 logger가 import 시점에 env를 읽는다).
const { createApp, secretEquals } = await import("./app.js");
const { domainOf } = await import("./routes/search.js");
const { patchConfig } = await import("./runtimeConfig.js");
const { geminiGuard } = await import("./guards.js");
const { metrics } = await import("./metrics.js");
const { eventLog } = await import("./eventLog.js");

let shuttingDown = false;
let server: http.Server;
let base: string;

before(async () => {
  server = createApp({ isShuttingDown: () => shuttingDown }).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  delete process.env.ADMIN_TOKEN;
  shuttingDown = false;
  patchConfig({ mockFailRate: 0, mockMinMs: 5, mockMaxMs: 5, rateLimitEnabled: false, degradation: "none" });
  geminiGuard.reset();
  metrics.reset();
  eventLog.reset();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const counter = (key: string) => metrics.snapshot().counters[key] ?? 0;

async function until(check: () => boolean, what: string, ms = 2000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`${ms}ms 안에 일어나지 않음: ${what}`);
    await sleep(5);
  }
}

const post = (path: string, body: unknown, init: RequestInit = {}) =>
  fetch(base + path, {
    method: "POST",
    ...init,
    headers: { "Content-Type": "application/json", ...(init.headers as Record<string, string>) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

type Ev = { type: string; text?: string; cached?: boolean; message?: string };
// 본문을 끝까지 받은 뒤라 조각 경계를 신경 쓸 필요가 없다(그건 web/src/sse.ts가 맡는다).
const eventsOf = async (res: Response) =>
  (await res.text())
    .split("\n\n")
    .filter((frame) => frame.startsWith("data: "))
    .map((frame) => JSON.parse(frame.slice(6)) as Ev);

test("검색: 답변이 흐르고 done으로 끝난다. 같은 질문은 캐시에서 나온다", async () => {
  const first = await eventsOf(await post("/api/search", { question: "통합 테스트 질문" }));
  assert.equal(first.at(-1)?.type, "done");
  assert.ok(first.some((e) => e.type === "sources"));
  const answer = first.filter((e) => e.type === "delta").map((e) => e.text).join("");
  assert.match(answer, /가짜 답변/);

  // 공백과 대소문자만 다른 질문은 같은 질문으로 본다
  const second = await eventsOf(await post("/api/search", { question: "  통합  테스트 질문 " }));
  assert.equal(second.at(-1)?.cached, true);
  assert.equal(second.filter((e) => e.type === "delta").map((e) => e.text).join(""), answer);
  assert.equal(counter("requests.success"), 1);
  assert.equal(counter("requests.cacheHit"), 1);
});

test("외부 응답을 기다리던 중 사용자가 떠나면 자리를 즉시 반납한다", async () => {
  patchConfig({ mockMinMs: 30_000, mockMaxMs: 30_000 }); // 끊지 않으면 30초를 쥐고 있는다
  const ctl = new AbortController();
  const res = await post("/api/search", { question: "떠날 사람" }, { signal: ctl.signal });
  await until(() => geminiGuard.metrics.inUse === 1, "외부 호출 시작");

  ctl.abort();
  await res.text().catch(() => undefined);
  await until(() => geminiGuard.metrics.inUse === 0, "자리 반납");
  await until(() => counter("requests.aborted") === 1, "중단 집계");
  assert.equal(counter("requests.error"), 0); // 떠난 건 에러가 아니다
  assert.equal(geminiGuard.metrics.circuit.failures, 0);
});

test("대기열에 선 채 떠난 사용자는 줄에서 빠진다 — 새로고침 연타가 유령 대기를 만들지 않는다", async () => {
  patchConfig({ mockMinMs: 30_000, mockMaxMs: 30_000 });
  const ctl = new AbortController();
  // 동시 실행 상한은 8. 12명이 오면 4명은 줄을 선다.
  const all = Array.from({ length: 12 }, (_, i) =>
    post("/api/search", { question: `대기 ${i}` }, { signal: ctl.signal })
      .then((r) => r.text())
      .catch(() => undefined)
  );
  await until(() => geminiGuard.metrics.inUse === 8 && geminiGuard.metrics.queued === 4, "8명 실행 + 4명 대기");

  ctl.abort();
  await Promise.all(all);
  await until(() => geminiGuard.metrics.inUse === 0 && geminiGuard.metrics.queued === 0, "실행과 대기 모두 비움");
  await until(() => counter("requests.aborted") === 12, "12명 모두 중단으로 집계");
});

test("부하 주입 표시가 붙은 요청은 끊겨도 끝까지 처리한다(가짜 LLM 모드에서만)", async () => {
  patchConfig({ mockMinMs: 80, mockMaxMs: 80 });
  const res = await post("/api/search", { question: "부하 주입" }, { headers: { "x-load-probe": "1" } });
  await until(() => geminiGuard.metrics.inUse === 1, "외부 호출 시작");
  await res.body?.cancel(); // 대시보드 버튼이 하는 일(api.ts의 fireLoad)

  await sleep(30);
  assert.equal(geminiGuard.metrics.inUse, 1); // 취소되지 않고 부하로 남아 있다
  await until(() => geminiGuard.metrics.inUse === 0, "생성 완료");
  await until(() => counter("requests.aborted") === 1, "중단 집계");

  // 실제 LLM을 쓰는 배포에선 이 헤더로 취소를 끌 수 없다
  delete process.env.MOCK_LLM;
  try {
    process.env.LLM_PROVIDER = "openai"; // EXA 키가 없으면 외부 호출 전에 에러로 끝나는 길
    const refused = await eventsOf(await post("/api/search", { question: "실배포" }, { headers: { "x-load-probe": "1" } }));
    assert.equal(refused.at(-1)?.type, "error");
  } finally {
    process.env.MOCK_LLM = "1";
    delete process.env.LLM_PROVIDER;
  }
});

test("대기열이 찬 채 전체 초기화를 누르면 화면이 정말로 깨끗해진다", async () => {
  patchConfig({ mockMinMs: 300, mockMaxMs: 300 });
  const all = Array.from({ length: 12 }, (_, i) => post("/api/search", { question: `초기화 ${i}` }).then(eventsOf));
  await until(() => geminiGuard.metrics.queued === 4, "4명 대기");

  assert.equal((await post("/api/metrics/reset", {})).status, 200);
  // 쫓겨난 대기자의 거절은 초기화 "뒤에" 도착한다. 그게 에러로 집계되면 방금 비운
  // 대시보드에 "성공률 0%, 에러 4"가 뜬다.
  assert.equal(counter("requests.error"), 0);
  assert.equal(counter("requests.queueReset"), 0);

  const ends = (await Promise.all(all)).map((events) => events.at(-1));
  assert.equal(ends.filter((e) => e?.type === "done").length, 8); // 실행 중이던 건 끝까지 간다
  const evicted = ends.filter((e) => e?.type === "error");
  assert.equal(evicted.length, 4);
  assert.match(evicted[0]?.message ?? "", /다시 시도/); // 기다리던 사람에겐 할 일을 알려준다
  assert.equal(counter("requests.error"), 0);
});

test("외부 AI가 계속 죽으면 서킷이 열리고, 사용자에겐 이유가 담긴 에러가 간다", async () => {
  patchConfig({ mockFailRate: 1, mockMinMs: 1, mockMaxMs: 1 });
  // 재시도(0.5+1+2초)를 기다리지 않도록 서킷을 직접 연다
  for (let i = 0; i < 5; i++) {
    await geminiGuard.call(() => Promise.reject(new Error("죽은 API"))).catch(() => undefined);
  }
  const events = await eventsOf(await post("/api/search", { question: "죽은 API" }));
  assert.equal(events.at(-1)?.type, "error");
  assert.match(events.at(-1)?.message ?? "", /잠시 후/);
  assert.equal(counter("error.circuit_open"), 1);
});

test("rate limit을 넘으면 429 — 검색과 음성이 같은 버킷을 쓴다", async () => {
  patchConfig({ rateLimitEnabled: true, rateLimitCapacity: 2, rateLimitRefillPerSec: 0.1 });
  const headers = { "X-Forwarded-For": "203.0.113.50" };
  assert.equal((await post("/api/search", { question: "" }, { headers })).status, 400);
  assert.equal((await post("/api/voice", { text: "" }, { headers })).status, 400);
  assert.equal((await post("/api/search", { question: "" }, { headers })).status, 429);
});

test("잘못된 요청은 전부 JSON 에러로 답한다", async () => {
  const cases: Array<[string, Response, number]> = [
    ["빈 질문", await post("/api/search", { question: "  " }), 400],
    ["문자열이 아닌 질문", await post("/api/search", { question: { a: 1 } }), 400],
    ["200자 초과", await post("/api/search", { question: "가".repeat(201) }), 400],
    ["깨진 JSON", await post("/api/search", "{oops"), 400],
    ["16kb 초과", await post("/api/search", { question: "a".repeat(20_000) }), 413],
    ["없는 API", await fetch(base + "/api/nope"), 404],
  ];
  for (const [name, res, status] of cases) {
    assert.equal(res.status, status, name);
    assert.match(res.headers.get("content-type") ?? "", /application\/json/, name); // HTML이 아니다
    assert.equal(typeof ((await res.json()) as { error: unknown }).error, "string", name);
  }
});

test("음성: 키가 없으면 503 — 프론트가 브라우저 음성으로 넘어가는 신호", async () => {
  assert.equal((await post("/api/voice", { text: "안녕" })).status, 503);
});

test("설정 변경 로그에는 반영된 값만 남는다 — 공개 로그에 임의의 글을 실을 수 없다", async () => {
  await post("/api/admin/config", { mockFailRate: 0.3, note: "광고 문구", degradation: "없는레벨" });
  await post("/api/admin/config", { note: "이것만 보냄" }); // 반영된 게 없으면 기록도 없다
  await post("/api/admin/config", ["배열", "본문"]);

  const res = await fetch(base + "/api/events");
  const messages = ((await res.json()) as Array<{ message: string }>).map((e) => e.message);
  assert.deepEqual(messages, ['설정 변경: {"mockFailRate":0.3}']);
});

test("ADMIN_TOKEN이 있으면 관리 기능이 잠긴다", async () => {
  process.env.ADMIN_TOKEN = "test-only-token";
  assert.equal((await post("/api/metrics/reset", {})).status, 401);
  assert.equal((await post("/api/metrics/reset", {}, { headers: { "x-admin-token": "wrong" } })).status, 401);
  assert.equal((await fetch(base + "/api/admin/config")).status, 401);
  assert.equal((await post("/api/metrics/reset", {}, { headers: { "x-admin-token": "test-only-token" } })).status, 200);
});

test("비밀 값 비교: 다르거나, 길이가 다르거나, 문자열이 아니면 거절", () => {
  assert.equal(secretEquals("abc", "abc"), true);
  assert.equal(secretEquals("abd", "abc"), false);
  assert.equal(secretEquals("ab", "abc"), false); // timingSafeEqual은 길이가 다르면 던진다
  assert.equal(secretEquals(undefined, "abc"), false);
  assert.equal(secretEquals(["abc"], "abc"), false);
});

test("종료 절차에 들어가면 헬스체크가 503 — 새 요청이 이 인스턴스로 오지 않게", async () => {
  assert.equal((await fetch(base + "/api/health")).status, 200);
  shuttingDown = true;
  assert.equal((await fetch(base + "/api/health")).status, 503);
});

test("출처 도메인: 형식이 어긋난 주소 하나가 검색 전체를 실패시키지 않는다", () => {
  assert.equal(domainOf("https://www.example.com/a?b=1"), "example.com");
  assert.equal(domainOf("이건 주소가 아님"), "이건 주소가 아님");
  assert.equal(domainOf(""), "");
});
