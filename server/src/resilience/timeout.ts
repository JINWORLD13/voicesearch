// 외부 호출이 정해진 시간 안에 안 끝나면 강제로 실패시킨다.
// LLM이나 검색 API가 응답 없이 매달리면, 그 요청 하나가 서버 자원(연결, 메모리)을
// 붙잡고 놓지 않는다. 부하가 몰릴 때 이런 매달린 요청이 쌓이면 서버가 멈춘다.
// 그래서 모든 외부 호출에 상한 시간을 건다.

import { AbortedError } from "./abort.js";

export class TimeoutError extends Error {
  constructor(
    public readonly ms: number,
    public readonly label: string
  ) {
    super(`${label} ${ms}ms 초과`);
    this.name = "TimeoutError";
  }
}

// promise가 ms 안에 끝나면 그 결과를, 아니면 TimeoutError를 던진다.
// signal을 주면 부른 쪽이 그만뒀을 때(사용자가 탭을 닫음) 남은 시간을 채우지 않고
// AbortedError로 끝낸다.
//
// 세 갈래(완료 · 시간 초과 · 취소) 중 먼저 온 것만 반영하고, 어느 쪽으로 끝나든
// 타이머와 신호 구독을 함께 정리한다. 정리하지 않으면 취소된 호출마다 타이머가 상한
// 시간만큼 남아 프로세스를 붙잡는다.
//
// 주의: 여기서 끝나는 건 "기다리기"뿐이다. 진 쪽 promise의 실제 작업(외부 요청)을 멈추는
// 건 부른 쪽 몫이다 — guard.ts가 AbortController로 끊는다. 진 쪽 promise가 나중에
// reject돼도 아래 then이 받고 있어 unhandledRejection이 되지 않는다.
export function withTimeout<T>(promise: Promise<T>, ms: number, label = "작업", signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(new AbortedError(label));
  }
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new AbortedError(label));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new TimeoutError(ms, label));
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (err) => {
        cleanup();
        reject(err);
      }
    );
  });
}
