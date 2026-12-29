// 취소(cancellation)를 다루는 작은 도구들.
//
// 외부 호출에는 끝나는 길이 세 가지 있다: 성공, 실패, 그리고 "부른 쪽이 그만뒀다".
// 세 번째를 따로 다루지 않으면 두 가지가 샌다.
//  1) 사용자가 탭을 닫아도 외부 AI 호출은 끝까지 간다(동시 실행 자리와 요금을 계속 쓴다).
//  2) 그 "그만둠"이 실패로 집계돼, 멀쩡한 외부 API의 서킷이 열린다.
// 그래서 취소는 전용 에러(AbortedError)로 구분하고, 신호(AbortSignal)로 아래까지 전달한다.

export class AbortedError extends Error {
  constructor(label = "작업") {
    super(`${label} 호출이 취소됨 — 요청한 쪽이 떠났다`);
    this.name = "AbortedError";
  }
}

// 취소할 수 있는 대기. 재시도 백오프(최대 2초)를 기다리는 동안 사용자가 떠나면,
// 남은 시간을 다 채우지 않고 바로 끝낸다. 타이머도 정리한다.
export function sleep(ms: number, signal?: AbortSignal, label?: string): Promise<void> {
  if (signal?.aborted) return Promise.reject(new AbortedError(label));
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AbortedError(label));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
