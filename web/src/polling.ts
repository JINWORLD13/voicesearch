// 주기적으로 서버를 읽는 일(폴링)의 수명을 관리한다.
//
// setInterval(fetch, 1000)은 짧지만 세 가지가 샌다.
//  1) 겹침: 응답이 1초보다 느리면 앞의 요청이 끝나기 전에 다음 요청이 나간다. 서버가
//     느려진 순간 요청이 오히려 쌓이고, 응답 순서가 뒤바뀌면 옛 값이 새 값을 덮는다.
//  2) 멎음: 응답이 오지 않는 요청을 끊는 장치가 없다.
//  3) 낭비: 다른 탭을 보는 동안에도 계속 부른다. 보는 사람이 없는 그래프를 위해 서버를
//     깨워 두는 셈이다(무료 인스턴스가 잠들지 못한다).
//
// 그래서 "끝나면 다음을 예약"하는 방식으로 돌리고, 요청마다 상한을 걸고, 페이지가
// 가려지면 쉬었다가 다시 보이면 바로 한 번 읽는다. React를 모르는 순수한 함수라
// 브라우저 없이 가짜 타이머로 테스트한다(polling.test.ts).

type Page = Pick<Document, "hidden" | "addEventListener" | "removeEventListener">;

export type PollingOptions = {
  // 한 번 읽는 일. signal은 상한을 넘기거나 폴링이 멈추면 켜진다 — fetch에 그대로 넘긴다.
  // 실패는 던지면 된다. 폴링은 멈추지 않고 다음 차례에 다시 시도한다.
  run: (signal: AbortSignal) => Promise<void>;
  intervalMs: number;
  timeoutMs?: number;
  page?: Page; // 테스트에서 가짜 문서를 넣는다
};

// 폴링을 시작하고, 멈추는 함수를 돌려준다(useEffect의 정리 함수로 그대로 쓴다).
export function startPolling({ run, intervalMs, timeoutMs = 5000, page = document }: PollingOptions): () => void {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inflight: AbortController | undefined;

  async function tick() {
    timer = undefined;
    if (stopped || page.hidden || inflight) return;

    const ctl = new AbortController();
    inflight = ctl;
    const limit = setTimeout(() => ctl.abort(), timeoutMs);
    const startedAt = Date.now();
    try {
      await run(ctl.signal);
    } catch {
      // 서버 재시작 중이거나 잠깐 느린 것이다. 다음 차례에 다시 읽는다.
    } finally {
      clearTimeout(limit);
      inflight = undefined;
    }
    if (stopped || page.hidden) return;
    // 읽는 데 쓴 시간을 빼서, 응답이 빠른 동안에는 간격이 일정하게 유지되게 한다.
    timer = setTimeout(tick, Math.max(0, intervalMs - (Date.now() - startedAt)));
  }

  function onVisibilityChange() {
    clearTimeout(timer);
    timer = undefined;
    if (!page.hidden) void tick(); // 돌아온 사람에게 낡은 화면을 한 주기 더 보여주지 않는다
  }

  page.addEventListener("visibilitychange", onVisibilityChange);
  void tick();

  return () => {
    stopped = true;
    clearTimeout(timer);
    inflight?.abort();
    page.removeEventListener("visibilitychange", onVisibilityChange);
  };
}
