import { test } from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { AbortedError, sleep } from "./abort.js";

const activeTimers = () => process.getActiveResourcesInfo().filter((r) => r === "Timeout").length;

test("sleep은 정해진 시간 뒤에 끝나고 신호 구독을 남기지 않는다", async () => {
  const ctl = new AbortController();
  const started = Date.now();
  await sleep(20, ctl.signal);
  assert.ok(Date.now() - started >= 15);
  assert.equal(getEventListeners(ctl.signal, "abort").length, 0);
});

test("sleep 도중 취소되면 바로 깨어나고 타이머를 정리한다", async () => {
  const ctl = new AbortController();
  const before = activeTimers();
  const started = Date.now();
  const p = sleep(10_000, ctl.signal, "백오프");
  setTimeout(() => ctl.abort(), 10);
  await assert.rejects(p, AbortedError);
  assert.ok(Date.now() - started < 1000);
  assert.equal(activeTimers(), before); // 10초짜리 타이머가 남아 있으면 안 된다
});

test("이미 취소된 신호면 타이머를 걸지도 않는다", async () => {
  const ctl = new AbortController();
  ctl.abort();
  const before = activeTimers();
  await assert.rejects(sleep(10_000, ctl.signal), AbortedError);
  assert.equal(activeTimers(), before);
});
