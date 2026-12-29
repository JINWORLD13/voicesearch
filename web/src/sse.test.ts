// SSE 파서 테스트. `npm test`(node --test)로 돈다 — 브라우저도 번들러도 필요 없다.
//
// 여기서 고정하는 건 "조각의 경계가 어디에 오든 같은 이벤트가 나온다"는 것이다.
// 로컬에서는 서버가 쓴 이벤트 하나가 조각 하나로 그대로 도착해서, 이 가정이
// 깨진 코드도 멀쩡히 돈다. 깨지는 건 느린 망·프록시 뒤에서뿐이라 손으로는
// 재현하기 어렵다.

import test from "node:test";
import assert from "node:assert/strict";
import { createSseParser } from "./sse.ts";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

// 본문 전체를 주어진 크기로 잘라 넣고, 나온 이벤트를 모은다.
function feed(body: Uint8Array, size: number): string[] {
  const parser = createSseParser();
  const out: string[] = [];
  for (let i = 0; i < body.length; i += size) {
    out.push(...parser.push(body.subarray(i, i + size)));
  }
  return out;
}

const EVENTS = [
  '{"type":"sources","sources":[{"index":1,"title":"최저임금 고시","url":"https://example.com","domain":"example.com","publishedDate":null}]}',
  '{"type":"delta","text":"올해 최저시급은 "}',
  '{"type":"delta","text":"작년보다 올랐어요 🙂 [1]"}',
  '{"type":"done","elapsedMs":5120}',
];
const BODY = bytes(EVENTS.map((e) => `data: ${e}\n\n`).join(""));

test("조각 하나에 이벤트가 여러 개 들어 있어도 전부 꺼낸다", () => {
  assert.deepEqual(createSseParser().push(BODY), EVENTS);
});

test("조각의 경계가 어디에 오든 같은 이벤트가 나온다", () => {
  // 1바이트씩 넣는 게 최악의 경우다. 이벤트도, "\n\n" 구분자도, 한글 한 글자
  // (3바이트)와 이모지(4바이트)도 전부 조각 사이에서 갈라진다.
  for (const size of [1, 2, 3, 5, 7, 16, 64, BODY.length]) {
    assert.deepEqual(feed(BODY, size), EVENTS, `${size}바이트씩 잘랐을 때`);
  }
});

test("멀티바이트 문자가 조각 사이에서 잘려도 글자가 깨지지 않는다", () => {
  const parser = createSseParser();
  const all = bytes('data: {"text":"가"}\n\n');
  const cut = all.indexOf(0xea) + 1; // '가'(EA B0 80)의 첫 바이트 바로 뒤

  assert.deepEqual(parser.push(all.subarray(0, cut)), []);
  assert.deepEqual(parser.push(all.subarray(cut)), ['{"text":"가"}']);
});

test("끝나지 않은 이벤트는 내보내지 않고 다음 조각을 기다린다", () => {
  const parser = createSseParser();
  // 반쪽짜리를 내보내면 부르는 쪽의 JSON.parse가 그 자리에서 죽는다.
  assert.deepEqual(parser.push(bytes('data: {"type":"del')), []);
  assert.deepEqual(parser.push(bytes('ta","text":"a"}\n')), []);
  assert.deepEqual(parser.push(bytes("\n")), ['{"type":"delta","text":"a"}']);
});

test("줄바꿈이 CRLF여도 읽는다 (프록시가 바꿔 보내는 경우)", () => {
  const body = bytes('data: {"a":1}\r\n\r\ndata: {"a":2}\r\n\r\n');
  for (const size of [1, 3, body.length]) {
    assert.deepEqual(feed(body, size), ['{"a":1}', '{"a":2}']);
  }
});

test("data가 없는 프레임(하트비트 주석 등)은 이벤트가 아니다", () => {
  const body = bytes(': keep-alive\n\nevent: ping\n\ndata: {"a":1}\n\n');
  assert.deepEqual(feed(body, 4), ['{"a":1}']);
});

test("콜론 뒤 공백은 하나만 구분자로 떼고, data가 여러 줄이면 줄바꿈으로 잇는다", () => {
  const parser = createSseParser();
  assert.deepEqual(parser.push(bytes("data:붙여씀\n\n")), ["붙여씀"]);
  assert.deepEqual(parser.push(bytes("data:  앞공백\n\n")), [" 앞공백"]);
  assert.deepEqual(parser.push(bytes("data: 첫 줄\ndata: 둘째 줄\n\n")), ["첫 줄\n둘째 줄"]);
});

test("파서끼리는 상태를 나누지 않는다 (요청마다 새로 만든다)", () => {
  const a = createSseParser();
  const b = createSseParser();
  assert.deepEqual(a.push(bytes('data: {"a"')), []);
  assert.deepEqual(b.push(bytes('data: {"b":2}\n\n')), ['{"b":2}']);
  assert.deepEqual(a.push(bytes(":1}\n\n")), ['{"a":1}']);
});
