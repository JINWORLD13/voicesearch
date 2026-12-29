import { test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { Semaphore, SemaphoreResetError } from "./semaphore.js";
import { AbortedError } from "./abort.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("동시에 max개까지만 실행되고 나머지는 대기한다", async () => {
  const sem = new Semaphore(2);
  let running = 0;
  let maxObserved = 0;

  const task = () =>
    sem.run(async () => {
      running++;
      maxObserved = Math.max(maxObserved, running);
      await sleep(20);
      running--;
    });

  // 5개를 동시에 던져도 실행 중은 항상 2개 이하여야 한다
  await Promise.all([task(), task(), task(), task(), task()]);
  assert.equal(maxObserved, 2);
  assert.equal(running, 0);
});

test("inUse와 queued가 현재 상태를 반영한다", async () => {
  const sem = new Semaphore(1);
  let release!: () => void;
  const blocker = new Promise<void>((r) => (release = r));

  const first = sem.run(async () => {
    await blocker; // 자리를 붙잡고 놓지 않는다
  });
  await sleep(5);
  assert.equal(sem.inUse, 1); // 첫 작업이 유일한 자리를 차지

  const second = sem.run(async () => {});
  await sleep(5);
  assert.equal(sem.queued, 1); // 두 번째는 줄을 선다

  release();
  await Promise.all([first, second]);
  assert.equal(sem.inUse, 0);
  assert.equal(sem.queued, 0);
});

test("한 작업이 던져도 자리는 반납된다", async () => {
  const sem = new Semaphore(1);
  await assert.rejects(sem.run(async () => {
    throw new Error("의도된 실패");
  }));
  // 실패해도 자리가 새지 않아야 다음 작업이 진행된다
  let ran = false;
  await sem.run(async () => {
    ran = true;
  });
  assert.equal(ran, true);
});

// --- 취소(AbortSignal) ---
// 대기열에서 "이미 떠난 사람"을 빼내는 길. 없으면 탭을 닫은 사용자의 대기표가 남아
// 차례가 왔을 때 받을 사람 없는 외부 호출을 시작한다.

test("기다리던 대기자가 취소되면 줄에서 빠지고, 다음 사람이 자리를 이어받는다", async () => {
  const sem = new Semaphore(1);
  const releaseFirst = await sem.acquire();

  const ctl = new AbortController();
  const leaver = sem.acquire(ctl.signal);
  const stayer = sem.acquire();
  await sleep(5);
  assert.equal(sem.queued, 2);

  ctl.abort();
  await assert.rejects(leaver, AbortedError);
  assert.equal(sem.queued, 1); // 떠난 사람만 빠졌다
  assert.equal(sem.inUse, 1); // 자리 수는 그대로

  releaseFirst();
  const releaseStayer = await stayer; // 떠난 사람을 건너뛰고 다음 사람이 받는다
  assert.equal(sem.inUse, 1);
  releaseStayer();
  assert.equal(sem.inUse, 0);
});

test("자리를 받은 뒤의 취소는 자리 수를 건드리지 않는다", async () => {
  const sem = new Semaphore(1);
  const blocker = await sem.acquire();

  const ctl = new AbortController();
  const waiting = sem.acquire(ctl.signal);
  blocker(); // 대기자에게 자리가 넘어간다
  const release = await waiting;
  assert.equal(getEventListeners(ctl.signal, "abort").length, 0); // 구독이 풀렸다

  ctl.abort(); // 이제 와서 취소해도 "대기표 뽑기"가 다시 돌면 안 된다
  assert.equal(sem.inUse, 1);
  release();
  assert.equal(sem.inUse, 0);
  release(); // 이중 반납도 무해
  assert.equal(sem.inUse, 0);
});

test("이미 취소된 신호로는 자리를 잡지 않는다", async () => {
  const sem = new Semaphore(1);
  const ctl = new AbortController();
  ctl.abort();
  await assert.rejects(sem.acquire(ctl.signal), AbortedError);
  assert.equal(sem.inUse, 0); // 빈 자리가 있어도 잡지 않는다
});

test("reset으로 쫓겨난 대기자의 신호 구독도 남지 않는다", async () => {
  const sem = new Semaphore(1);
  const release = await sem.acquire();
  const ctl = new AbortController();
  const waiting = sem.acquire(ctl.signal);
  await sleep(5);

  sem.reset();
  await assert.rejects(waiting, SemaphoreResetError);
  assert.equal(getEventListeners(ctl.signal, "abort").length, 0);
  release();
});
