import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { trackConnections } from "./shutdown.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function listen(handler: http.RequestListener) {
  const server = http.createServer(handler).listen(0, "127.0.0.1");
  const { drain } = trackConnections(server, 20); // 테스트에선 유휴 연결을 자주 훑는다
  await new Promise((r) => server.once("listening", r));
  return { drain, port: (server.address() as AddressInfo).port };
}

// keep-alive 연결로 요청을 보낸다(브라우저와 로드밸런서가 하는 방식).
function request(port: number, agent: http.Agent) {
  return new Promise<{ body: string; failed: boolean }>((resolve) => {
    let body = "";
    const req = http.get({ port, host: "127.0.0.1", agent }, (res) => {
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ body, failed: false }));
      res.on("error", () => resolve({ body, failed: true }));
    });
    req.on("error", () => resolve({ body, failed: true }));
  });
}

test("놀고 있는 keep-alive 연결만 있으면 바로 끝난다", async () => {
  const { drain, port } = await listen((_req, res) => res.end("ok"));
  const agent = new http.Agent({ keepAlive: true });
  await request(port, agent); // 연결은 열린 채로 남는다

  const started = Date.now();
  assert.equal(await drain(5000), "drained");
  assert.ok(Date.now() - started < 1000);
  agent.destroy();
});

test("진행 중인 응답은 끝까지 보내고, 끝난 뒤 keep-alive 때문에 더 기다리지 않는다", async () => {
  const { drain, port } = await listen((_req, res) => {
    res.write("앞부분 ");
    setTimeout(() => res.end("뒷부분"), 150);
  });
  const agent = new http.Agent({ keepAlive: true });
  const pending = request(port, agent);
  await sleep(50); // 응답이 흐르는 도중에 종료 신호가 온 상황

  const started = Date.now();
  assert.equal(await drain(5000), "drained");
  const took = Date.now() - started;
  assert.deepEqual(await pending, { body: "앞부분 뒷부분", failed: false });
  assert.ok(took < 2000, `keep-alive 타임아웃(5초)만큼 늘어졌다: ${took}ms`);
  agent.destroy();
});

test("유예 시간을 넘긴 응답은 연결을 닫고, 라우트가 close를 받는다", async () => {
  let routeClosed = false;
  const { drain, port } = await listen((_req, res) => {
    res.write("끝나지 않는 답변");
    res.on("close", () => (routeClosed = true)); // 라우트는 여기서 외부 호출을 취소한다
  });
  const agent = new http.Agent({ keepAlive: true });
  const pending = request(port, agent);
  await sleep(30);

  const started = Date.now();
  assert.equal(await drain(100), "forced");
  assert.ok(Date.now() - started < 1000);
  assert.equal(routeClosed, true);
  assert.equal((await pending).failed, true);
  agent.destroy();
});

test("종료가 시작되면 새 연결을 받지 않는다", async () => {
  const { drain, port } = await listen((_req, res) => {
    res.write("...");
    setTimeout(() => res.end(), 150);
  });
  const agent = new http.Agent({ keepAlive: true });
  const pending = request(port, agent);
  await sleep(30);

  const draining = drain(5000);
  const late = await request(port, new http.Agent());
  assert.equal(late.failed, true);
  await Promise.all([draining, pending]);
  agent.destroy();
});

test("이미 닫힌 서버를 비워도 멈추지 않는다", async () => {
  const { drain } = await listen((_req, res) => res.end());
  await drain(1000);
  assert.equal(await drain(1000), "drained");
});
