// SSE 응답 본문을 이벤트 단위로 자르는 파서.
//
// EventSource를 못 쓰는 이유는 api.ts에 있다(POST를 못 보낸다). 그래서 fetch의
// 본문 스트림을 직접 읽는데, 그 스트림이 주는 건 "이벤트"가 아니라 네트워크가
// 내키는 대로 자른 바이트 조각이다. 조각의 경계는 이벤트의 경계와 아무 상관이
// 없어서, 이벤트 하나가 두 조각에 걸치기도 하고 한글 한 글자(3바이트)가 중간에서
// 잘려 오기도 한다. 로컬에서는 조각이 이벤트와 우연히 맞아떨어져 문제가 안
// 보이다가, 느린 망이나 프록시 뒤에서만 깨지는 종류의 코드다.
//
// 그래서 이 부분만 떼어 순수 함수로 두고 테스트한다(sse.test.ts). fetch도 DOM도
// 모르므로 브라우저 없이 Node에서 그대로 돈다.

export interface SseParser {
  // 받은 조각을 넣으면, 그 시점까지 "완성된" 이벤트의 data만 차례로 돌려준다.
  // 아직 끝나지 않은 이벤트는 다음 조각이 올 때까지 안에 들고 있는다.
  push: (chunk: Uint8Array) => string[];
}

// 이벤트 사이의 빈 줄. 서버는 \n\n만 쓰지만(routes/search.ts), 중간의 프록시가
// 줄바꿈을 \r\n으로 바꿔 보내는 경우까지 받는다.
const FRAME_END = /\r?\n\r?\n/;

export function createSseParser(): SseParser {
  // stream: true로 디코딩하면 조각 끝에 걸린 멀티바이트 문자를 버리지 않고
  // 다음 조각과 이어 붙인다. 조각마다 새 디코더를 쓰면 그 글자가 깨진다(�).
  const decoder = new TextDecoder();
  let buffer = "";

  return {
    push(chunk) {
      buffer += decoder.decode(chunk, { stream: true });

      const events: string[] = [];
      for (;;) {
        const end = FRAME_END.exec(buffer);
        if (!end) break; // 남은 건 아직 미완성 — 다음 조각을 기다린다
        const frame = buffer.slice(0, end.index);
        buffer = buffer.slice(end.index + end[0].length);

        const data = dataOf(frame);
        if (data !== null) events.push(data);
      }
      return events;
    },
  };
}

// 프레임에서 data 필드만 꺼낸다. data가 없는 프레임(주석으로만 된 하트비트 등)은 null.
// event·id·retry 필드는 이 앱이 쓰지 않으므로 읽지 않는다.
function dataOf(frame: string): string | null {
  const lines: string[] = [];
  for (const line of frame.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const value = line.slice(5);
    // 콜론 뒤 공백 하나는 구분자다(명세). 그 뒤의 공백은 내용이라 남긴다.
    lines.push(value.startsWith(" ") ? value.slice(1) : value);
  }
  // data가 여러 줄이면 줄바꿈으로 잇는다(명세).
  return lines.length > 0 ? lines.join("\n") : null;
}
