import test from "node:test";
import assert from "node:assert/strict";
import { startPolling } from "./polling.ts";

// 브라우저의 document를 흉내 낸다. 폴링이 쓰는 건 hidden과 visibilitychange뿐이다.
function fakePage() {
  const listeners = new Set<() => void>();
  return {
    hidden: false,
    addEventListener: (_type: string, fn: unknown) => void listeners.add(fn as () => void),
    removeEventListener: (_type: string, fn: unknown) => void listeners.delete(fn as () => void),
    listeners,
    setHidden(hidden: boolean) {
      this.hidden = hidden;
      for (const fn of listeners) fn();
    },
  };
}

// 가짜 타이머를 ms만큼 돌리고, 그 사이 풀린 promise들이 이어지게 한다.
async function advance(t: test.TestContext, ms: number) {
  t.mock.timers.tick(ms);
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

function setup(t: test.TestContext, run: (signal: AbortSignal) => Promise<void>, page = fakePage()) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const stop = startPolling({ run, intervalMs: 1000, timeoutMs: 5000, page: page as never });
  return { stop, page };
}

test("시작하자마자 한 번 읽고, 그 뒤로 간격마다 읽는다", async (t) => {
  let calls = 0;
  const { stop } = setup(t, async () => void calls++);
  assert.equal(calls, 1);
  await advance(t, 0);
  await advance(t, 1000);
  assert.equal(calls, 2);
  await advance(t, 1000);
  assert.equal(calls, 3);
  stop();
});

test("응답이 간격보다 느려도 요청이 겹치지 않는다", async (t) => {
  let running = 0;
  let peak = 0;
  let calls = 0;
  const { stop } = setup(t, async () => {
    calls++;
    peak = Math.max(peak, ++running);
    await new Promise((r) => setTimeout(r, 3500)); // 간격(1초)의 3.5배
    running--;
  });
  for (let i = 0; i < 80; i++) await advance(t, 100); // 8초
  assert.equal(peak, 1);
  assert.equal(calls, 3); // 0초, 3.5초, 7초
  stop();
});

test("응답이 없으면 상한에서 끊고 다시 읽는다", async (t) => {
  const signals: AbortSignal[] = [];
  const { stop } = setup(t, (signal) => {
    signals.push(signal);
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(new Error("abort"))));
  });
  await advance(t, 5000);
  assert.equal(signals[0]?.aborted, true);
  await advance(t, 0);
  assert.equal(signals.length, 2); // 멎은 요청 하나가 폴링 전체를 멈추지 않는다
  stop();
});

test("실패해도 멈추지 않는다", async (t) => {
  let calls = 0;
  const { stop } = setup(t, async () => {
    calls++;
    throw new Error("서버 재시작 중");
  });
  await advance(t, 0);
  await advance(t, 1000);
  assert.equal(calls, 2);
  stop();
});

test("페이지가 가려지면 쉬고, 다시 보이면 기다리지 않고 바로 읽는다", async (t) => {
  let calls = 0;
  const { stop, page } = setup(t, async () => void calls++);
  await advance(t, 0);

  page.setHidden(true);
  await advance(t, 60_000);
  assert.equal(calls, 1);

  page.setHidden(false);
  assert.equal(calls, 2);
  await advance(t, 0);
  await advance(t, 1000);
  assert.equal(calls, 3); // 다시 원래 간격으로
  stop();
});

test("가려진 채로 시작하면 보일 때까지 읽지 않는다", async (t) => {
  const page = fakePage();
  page.hidden = true;
  let calls = 0;
  const { stop } = setup(t, async () => void calls++, page);
  await advance(t, 5000);
  assert.equal(calls, 0);
  page.setHidden(false);
  assert.equal(calls, 1);
  stop();
});

test("멈추면 진행 중인 요청을 끊고, 타이머도 구독도 남기지 않는다", async (t) => {
  let signal: AbortSignal | undefined;
  let calls = 0;
  const { stop, page } = setup(t, (s) => {
    calls++;
    signal = s;
    return new Promise((_, reject) => s.addEventListener("abort", () => reject(new Error("abort"))));
  });
  stop();
  assert.equal(signal?.aborted, true);
  assert.equal(page.listeners.size, 0);
  await advance(t, 60_000);
  assert.equal(calls, 1);
});
