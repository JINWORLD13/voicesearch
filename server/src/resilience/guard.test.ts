import { test } from "node:test";
import assert from "node:assert/strict";
import { Guard } from "./guard.js";
import { SemaphoreResetError } from "./semaphore.js";
import { CircuitOpenError } from "./circuitBreaker.js";
import { TimeoutError } from "./timeout.js";
import { AbortedError, sleep as abortableSleep } from "./abort.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 회귀 테스트: 대기열이 쌓인 상태에서 reset()을 부르면, 대기자 거절이
// 마이크로태스크로 "서킷 초기화 이후에" 도착한다. 이 거절을 실패로 세면
// 초기화 직후 서킷이 도로 열리는 버그가 된다(실제로 있었던 버그).
test("대기열이 쌓인 채 reset()해도 서킷은 closed로 남는다", async () => {
  const guard = new Guard({
    label: "test",
    maxConcurrent: 1,
    timeoutMs: 60000,
    failureThreshold: 3,
    resetMs: 60000,
    retryDelays: [],
  });

  // 유일한 슬롯을 점유해 둔다
  let releaseBlocker!: () => void;
  const blocker = guard.call(
    () => new Promise<void>((r) => (releaseBlocker = r))
  );

  // failureThreshold(3)를 넘는 대기자를 큐에 세운다
  const waiters = Array.from({ length: 5 }, () =>
    guard.call(() => Promise.resolve("ok")).catch((e) => e)
  );
  await sleep(10);
  assert.equal(guard.metrics.queued, 5);

  guard.reset();
  await sleep(20); // 거절 마이크로태스크가 전부 소화될 시간

  // 대기자들은 SemaphoreResetError로 취소되고
  const results = await Promise.all(waiters);
  for (const r of results) assert.ok(r instanceof SemaphoreResetError);
  // 서킷은 그 거절들을 실패로 세지 않아 closed여야 한다
  assert.equal(guard.metrics.circuit.state, "closed");
  assert.equal(guard.metrics.circuit.failures, 0);

  // 슬롯이 풀리면 새 호출도 정상 통과한다
  releaseBlocker();
  await blocker;
  assert.equal(await guard.call(() => Promise.resolve("fresh")), "fresh");
});

test("일시 오류(503)는 재시도로 흡수되고 서킷은 닫혀 있다", async () => {
  const guard = new Guard({
    label: "test",
    maxConcurrent: 2,
    timeoutMs: 1000,
    failureThreshold: 3,
    resetMs: 60000,
    retryDelays: [5], // 1회 재시도
  });

  let calls = 0;
  const result = await guard.call(async () => {
    calls++;
    if (calls === 1) {
      const err = new Error("일시 오류") as Error & { status: number };
      err.status = 503;
      throw err;
    }
    return "복구됨";
  });

  assert.equal(result, "복구됨");
  assert.equal(calls, 2); // 실패 1번 + 재시도 성공 1번
  assert.equal(guard.metrics.circuit.state, "closed");
});

test("진짜 실패가 쌓이면 회로가 열리고 즉시 실패한다", async () => {
  const guard = new Guard({
    label: "test",
    maxConcurrent: 2,
    timeoutMs: 1000,
    failureThreshold: 2,
    resetMs: 60000,
    retryDelays: [],
  });

  let calls = 0;
  const failing = () => {
    calls++;
    return Promise.reject(new Error("죽은 API"));
  };
  await assert.rejects(guard.call(failing));
  await assert.rejects(guard.call(failing)); // 임계치(2) 도달 → open

  // 열린 뒤에는 fn을 부르지도 않고 즉시 CircuitOpenError
  await assert.rejects(guard.call(failing), CircuitOpenError);
  assert.equal(calls, 2);
  assert.equal(guard.metrics.circuit.state, "open");

  // reset()이 회로를 닫아 다시 통과시킨다
  guard.reset();
  assert.equal(await guard.call(() => Promise.resolve("복구")), "복구");
});

// --- 스트리밍 호출(callStream) ---
// call()로 스트림을 "여는 것"만 감쌌을 때 조용히 새 나가던 두 겹을 확인한다.

async function* ticker(n: number, gapMs: number) {
  for (let i = 0; i < n; i++) {
    yield i;
    await sleep(gapMs);
  }
}

test("callStream은 스트림을 다 쓸 때까지 동시성 자리를 붙들고 있는다", async () => {
  const g = new Guard({ label: "s", maxConcurrent: 2, timeoutMs: 5000, failureThreshold: 5, resetMs: 1000, retryDelays: [] });

  const peaks: number[] = [];
  const consume = async () => {
    for await (const _ of g.callStream(async () => ticker(5, 10))) {
      peaks.push(g.metrics.inUse); // 토큰이 흐르는 "도중"의 동시 실행 수
    }
  };
  await Promise.all([consume(), consume(), consume(), consume()]);

  // 자리를 열자마자 반납했다면 스트리밍 중 inUse가 0으로 보이고 4개가 함께 흘렀을 것이다
  assert.ok(peaks.every((n) => n >= 1 && n <= 2), `동시 실행이 상한을 넘음: ${[...new Set(peaks)]}`);
  assert.equal(g.metrics.inUse, 0); // 다 끝나면 전부 반납된다
});

test("스트림 도중의 실패도 서킷이 실패로 센다(열리는 순간이 헤더 뒤여도)", async () => {
  const g = new Guard({ label: "s", maxConcurrent: 4, timeoutMs: 5000, failureThreshold: 3, resetMs: 1000, retryDelays: [] });

  // 스트림은 정상적으로 열리고 토큰도 조금 흐르다가, 본문 도중에 죽는 장애.
  // 실제 SDK가 이렇게 실패한다(200 헤더 → 본문에서 에러 청크).
  const dyingStream = async () =>
    (async function* () {
      yield "안";
      throw Object.assign(new Error("본문에서 죽음"), { status: 503 });
    })();

  for (let i = 0; i < 3; i++) {
    await assert.rejects(async () => {
      for await (const _ of g.callStream(dyingStream)) { /* 소비만 한다 */ }
    });
  }

  assert.equal(g.metrics.circuit.state, "open"); // 예전엔 영원히 closed였다
});

test("소비자가 중간에 그만둬도 자리는 반납되고 서킷은 닫힌 채로 남는다", async () => {
  const g = new Guard({ label: "s", maxConcurrent: 2, timeoutMs: 5000, failureThreshold: 2, resetMs: 1000, retryDelays: [] });

  // 사용자가 탭을 닫아 라우트가 for await를 break 하는 상황
  for await (const _ of g.callStream(async () => ticker(10, 5))) break;

  assert.equal(g.metrics.inUse, 0); // 자리 누수 없음
  assert.equal(g.metrics.queued, 0);
  assert.equal(g.metrics.circuit.state, "closed"); // 우리가 그만둔 것이지 외부 실패가 아니다
});

// --- 취소(AbortSignal) ---
// 요청한 사용자가 떠났을 때 네 겹 어디에 있든 호출이 끝나는지 확인한다.

const opts = (over: Partial<ConstructorParameters<typeof Guard>[0]> = {}) => ({
  label: "t",
  maxConcurrent: 1,
  timeoutMs: 5000,
  failureThreshold: 2,
  resetMs: 60000,
  retryDelays: [],
  ...over,
});
const never = <T>() => new Promise<T>(() => {});

test("대기열에 서 있던 호출은 취소되면 줄에서 빠지고, 외부 호출은 시작조차 하지 않는다", async () => {
  const guard = new Guard(opts());
  let releaseBlocker!: () => void;
  const blocker = guard.call(() => new Promise<void>((r) => (releaseBlocker = r)));

  const ctl = new AbortController();
  let started = false;
  const waiting = guard.call(async () => {
    started = true;
  }, ctl.signal);
  await sleep(10);
  assert.equal(guard.metrics.queued, 1);

  ctl.abort();
  await assert.rejects(waiting, AbortedError);
  assert.equal(guard.metrics.queued, 0);
  assert.equal(started, false);

  releaseBlocker();
  await blocker;
  assert.equal(guard.metrics.inUse, 0);
});

test("응답을 기다리던 호출은 취소되면 자리를 즉시 반납하고, 외부 요청에 준 신호도 켜진다", async () => {
  const guard = new Guard(opts());
  const ctl = new AbortController();
  let upstream: AbortSignal | undefined;
  const pending = guard.call((s) => {
    upstream = s;
    return never<string>();
  }, ctl.signal);
  await sleep(10);
  assert.equal(guard.metrics.inUse, 1);

  ctl.abort();
  await assert.rejects(pending, AbortedError);
  assert.equal(guard.metrics.inUse, 0); // 외부 호출이 끝나길 기다리지 않는다
  assert.equal(upstream?.aborted, true); // SDK가 이 신호로 실제 요청을 끊는다
});

test("타임아웃이 나면 외부 요청에 준 신호가 켜진다 — 기다리기만 그만두는 게 아니다", async () => {
  const guard = new Guard(opts({ timeoutMs: 30 }));
  let upstream: AbortSignal | undefined;
  await assert.rejects(
    guard.call((s) => {
      upstream = s;
      return never<string>();
    }),
    TimeoutError
  );
  assert.equal(upstream?.aborted, true);
  assert.equal(guard.metrics.inUse, 0);
});

test("정상적으로 끝난 호출의 신호는 켜지지 않는다", async () => {
  const guard = new Guard(opts());
  let upstream: AbortSignal | undefined;
  await guard.call(async (s) => {
    upstream = s;
    return "ok";
  });
  assert.equal(upstream?.aborted, false);
});

test("취소는 서킷의 실패로 세지 않는다 — 탭을 닫는 사람이 많다고 회로가 열리면 안 된다", async () => {
  const guard = new Guard(opts({ maxConcurrent: 5, failureThreshold: 2 }));
  for (let i = 0; i < 5; i++) {
    const ctl = new AbortController();
    const pending = guard.call(() => never<string>(), ctl.signal);
    ctl.abort();
    await assert.rejects(pending, AbortedError);
  }
  assert.equal(guard.metrics.circuit.state, "closed");
  assert.equal(guard.metrics.circuit.failures, 0);
});

test("백오프로 기다리던 중 취소되면 남은 대기를 버리고 다시 부르지 않는다", async () => {
  const guard = new Guard(opts({ retryDelays: [10_000] }));
  const ctl = new AbortController();
  let calls = 0;
  const started = Date.now();
  const pending = guard.call(async () => {
    calls++;
    throw Object.assign(new Error("일시 오류"), { status: 503 });
  }, ctl.signal);
  setTimeout(() => ctl.abort(), 30);

  await assert.rejects(pending, AbortedError);
  assert.ok(Date.now() - started < 2000, "백오프 10초를 다 기다렸다");
  assert.equal(calls, 1);
  assert.equal(guard.metrics.inUse, 0);
});

test("half-open 시험 호출이 취소되면 시험표가 반납돼, 다음 호출이 시험을 이어받는다", async () => {
  const guard = new Guard(opts({ maxConcurrent: 2, failureThreshold: 1, resetMs: 20 }));
  await assert.rejects(guard.call(() => Promise.reject(new Error("죽은 API")))); // open
  await sleep(30); // 식을 시간

  const ctl = new AbortController();
  const trial = guard.call(() => never<string>(), ctl.signal); // 시험 호출이 나간 채로
  await sleep(5);
  ctl.abort(); // 시험을 요청한 사용자가 떠났다
  await assert.rejects(trial, AbortedError);

  // 시험표가 반납되지 않았다면 여기서 CircuitOpenError로 영영 막힌다
  assert.equal(await guard.call(() => Promise.resolve("살아남")), "살아남");
  assert.equal(guard.metrics.circuit.state, "closed");
});

// --- 스트리밍 호출의 취소와 멎은 스트림 ---
// callStream은 스트림을 다 쓸 때까지 자리를 붙든다. 그러면 "끝나지 않는 스트림"은
// 곧 "돌아오지 않는 자리"다.

test("멎은 스트림은 조각 대기 상한에서 끊기고 자리가 돌아온다", async () => {
  const g = new Guard(opts({ label: "s", streamIdleMs: 40, failureThreshold: 5 }));
  let upstream: AbortSignal | undefined;
  // 헤더와 첫 조각까지는 오고, 그 뒤로 아무것도 오지 않는 외부 API
  const stalled = async (s: AbortSignal) => {
    upstream = s;
    return (async function* () {
      yield "첫 조각";
      await never();
    })();
  };

  const got: string[] = [];
  await assert.rejects(async () => {
    for await (const chunk of g.callStream(stalled)) got.push(chunk);
  }, TimeoutError);

  assert.deepEqual(got, ["첫 조각"]);
  assert.equal(g.metrics.inUse, 0); // 예전엔 이 자리가 영영 돌아오지 않았다
  assert.equal(upstream?.aborted, true);
  assert.equal(g.metrics.circuit.failures, 1); // 멎는 것도 외부 API의 실패다

  // 자리가 하나뿐인데도 다음 호출이 바로 통과한다
  const next: number[] = [];
  for await (const n of g.callStream(async () => ticker(2, 1))) next.push(n);
  assert.deepEqual(next, [0, 1]);
});

test("조각 사이가 상한보다 짧으면 전체가 오래 걸려도 끊지 않는다", async () => {
  const g = new Guard(opts({ label: "s", streamIdleMs: 40 }));
  const got: number[] = [];
  // 10ms 간격으로 12조각 = 전체 120ms. 상한 40ms는 "전체 시간"이 아니라 "조각 사이"에 건다.
  for await (const n of g.callStream(async () => ticker(12, 10))) got.push(n);
  assert.equal(got.length, 12);
});

test("다음 조각을 기다리는 중에 취소되면 바로 끝나고, 원본 스트림도 닫힌다", async () => {
  const g = new Guard(opts({ label: "s" }));
  const ctl = new AbortController();
  let closed = false;
  const slow = async (s: AbortSignal) =>
    (async function* () {
      try {
        yield "첫 조각";
        await abortableSleep(10_000, s); // SDK처럼 신호를 받으면 깨어난다
        yield "둘째 조각";
      } finally {
        closed = true;
      }
    })();

  const got: string[] = [];
  const consuming = (async () => {
    for await (const chunk of g.callStream(slow, ctl.signal)) got.push(chunk);
  })();
  await sleep(20);
  const started = Date.now();
  ctl.abort();

  await assert.rejects(consuming, AbortedError);
  assert.ok(Date.now() - started < 1000);
  assert.deepEqual(got, ["첫 조각"]);
  assert.equal(g.metrics.inUse, 0);
  assert.equal(g.metrics.circuit.failures, 0);
  await sleep(10);
  assert.equal(closed, true);
});

test("스트림을 열려고 줄 서 있다가 취소되면 열지 않는다", async () => {
  const g = new Guard(opts({ label: "s" }));
  // 유일한 자리를 스트림 하나가 쥐고 있다
  const holder = g.callStream(async () => ticker(1000, 5))[Symbol.asyncIterator]();
  await holder.next();

  const ctl = new AbortController();
  let opened = false;
  const queued = (async () => {
    for await (const _ of g.callStream(async () => {
      opened = true;
      return ticker(1, 1);
    }, ctl.signal)) { /* 소비만 한다 */ }
  })();
  await sleep(10);
  assert.equal(g.metrics.queued, 1);

  ctl.abort();
  await assert.rejects(queued, AbortedError);
  assert.equal(g.metrics.queued, 0);
  assert.equal(opened, false);

  await holder.return?.(undefined);
  assert.equal(g.metrics.inUse, 0);
});

test("소비자가 중간에 그만두면 원본 스트림의 정리 코드가 돈다", async () => {
  const g = new Guard(opts({ label: "s" }));
  let closed = false;
  let upstream: AbortSignal | undefined;
  const source = async (s: AbortSignal) => {
    upstream = s;
    return (async function* () {
      try {
        yield 1;
        yield 2;
      } finally {
        closed = true; // 실제 SDK라면 여기서 HTTP 본문을 닫는다
      }
    })();
  };

  for await (const _ of g.callStream(source)) break;
  await sleep(5);
  assert.equal(closed, true);
  assert.equal(upstream?.aborted, true);
});
