// 요청을 보낸 사람의 IP를 정한다. rate limit의 키라서, 이 값을 클라이언트가
// 정할 수 있으면 제한 전체가 무의미해진다.
//
// 예전엔 X-Forwarded-For의 첫 값을 그대로 믿었다. Render의 프록시는 들어온
// X-Forwarded-For를 지우지 않고 뒤에 덧붙이기만 하므로, 첫 값은 보낸 사람이
// 적어 넣은 값이다. 실제로 배포판에 헤더만 바꿔 4번 보내자 4명으로 셌다.
//
//   Render   : 앞단 Cloudflare가 매번 새로 써주는 CF-Connecting-IP를 쓴다.
//   그 밖    : TRUST_PROXY에 적은 홉 수만큼만 X-Forwarded-For를 오른쪽부터 믿는다.
//   둘 다 아님: 실제 TCP 연결 주소. 헤더는 보지 않는다.
//
// 부하 도구(MOCK_LLM)는 헤더로 가상 사용자를 만드므로 그때만 기본 홉이 1이다.
import type { IncomingHttpHeaders } from "node:http";

type Env = Record<string, string | undefined>;

export function trustedHops(env: Env = process.env): number {
  const n = Number(env.TRUST_PROXY ?? (env.MOCK_LLM ? 1 : 0));
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function clientIp(
  headers: IncomingHttpHeaders,
  remoteAddress: string | undefined,
  env: Env = process.env
): string {
  // RENDER는 Render가 실행 환경에 넣어주는 값이다.
  if (env.RENDER) {
    const cf = headers["cf-connecting-ip"];
    if (typeof cf === "string" && cf.trim()) return cf.trim();
  }
  const remote = remoteAddress || "unknown";
  const hops = trustedHops(env);
  if (hops === 0) return remote;

  const raw = headers["x-forwarded-for"];
  const chain = (Array.isArray(raw) ? raw.join(",") : (raw ?? ""))
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .reverse(); // 우리와 가까운 쪽부터
  const addrs = [remote, ...chain];
  return addrs[Math.min(hops, addrs.length - 1)] ?? remote;
}
