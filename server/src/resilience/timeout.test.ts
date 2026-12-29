import { test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { withTimeout, TimeoutError } from "./timeout.js";
import { AbortedError } from "./abort.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const never = <T>() => new Promise<T>(() => {});
const activeTimers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;

test("제시간에 끝나면 결과를 그대로 준다", async () => {
  assert.equal(await withTimeout(sleep(5).then(() => "ok"), 500), "ok");
});

test("상한을 넘으면 TimeoutError — 무엇이 몇 ms를 넘겼는지 담는다", async () => {
  await assert.rejects(withTimeout(never(), 20, "gemini"), (e: unknown) => {
    assert.ok(e instanceof TimeoutError);
    assert.equal(e.ms, 20);
    assert.equal(e.label, "gemini");
    return true;
  });
});

test("호출 자체의 실패는 바꾸지 않고 그대로 전달한다", async () => {
  const boom = Object.assign(new Error("503"), { status: 503 });
  await assert.rejects(withTimeout(Promise.reject(boom), 500), (e: unknown) => e === boom);
});

test("취소 신호가 오면 남은 시간을 채우지 않고 AbortedError로 끝난다", async () => {
  const ctl = new AbortController();
  const started = Date.now();
  const p = withTimeout(never(), 10_000, "gemini", ctl.signal);
  setTimeout(() => ctl.abort(), 10);
  await assert.rejects(p, AbortedError);
  assert.ok(Date.now() - started < 1000, "상한(10초)까지 기다렸다");
});

test("이미 취소된 신호면 기다리지 않는다", async () => {
  const ctl = new AbortController();
  ctl.abort();
  await assert.rejects(withTimeout(never(), 10_000, "gemini", ctl.signal), AbortedError);
});

// 정리가 빠지면 호출마다 타이머 하나, 구독 하나가 상한 시간만큼 남는다. 요청이 많은
// 서버에서는 그게 곧 메모리와 종료 지연이다.
test("어느 쪽으로 끝나든 타이머와 신호 구독이 남지 않는다", async () => {
  const ctl = new AbortController();
  const before = activeTimers();

  await withTimeout(Promise.resolve("ok"), 60_000, "a", ctl.signal); // 완료
  await assert.rejects(withTimeout(Promise.reject(new Error("x")), 60_000, "b", ctl.signal)); // 실패
  await assert.rejects(withTimeout(never(), 5, "c", ctl.signal), TimeoutError); // 시간 초과
  assert.equal(getEventListeners(ctl.signal, "abort").length, 0);

  const cancelled = withTimeout(never(), 60_000, "d", ctl.signal);
  ctl.abort();
  await assert.rejects(cancelled, AbortedError); // 취소
  assert.equal(activeTimers(), before);
});

test("기다리기를 그만둔 뒤 호출이 뒤늦게 실패해도 unhandledRejection이 되지 않는다", async () => {
  let unhandled = 0;
  const onUnhandled = () => unhandled++;
  process.on("unhandledRejection", onUnhandled);
  try {
    const lateFailure = sleep(30).then(() => {
      throw new Error("뒤늦은 실패");
    });
    await assert.rejects(withTimeout(lateFailure, 5), TimeoutError);
    await sleep(60); // 뒤늦은 실패가 도착할 시간
    assert.equal(unhandled, 0);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});
