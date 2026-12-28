import test from "node:test";
import assert from "node:assert/strict";
import { clientIp, trustedHops } from "./clientIp.js";

test("기본값은 헤더를 믿지 않는다", () => {
  assert.equal(clientIp({ "x-forwarded-for": "1.1.1.1" }, "10.0.0.2", {}), "10.0.0.2");
  assert.equal(clientIp({ "cf-connecting-ip": "1.1.1.1" }, "10.0.0.2", {}), "10.0.0.2");
});

test("Render에서는 X-Forwarded-For를 바꿔도 같은 사람으로 센다", () => {
  const env = { RENDER: "true" };
  const ips = ["198.51.100.1", "198.51.100.2"].map((fake) =>
    clientIp({ "x-forwarded-for": `${fake}, 10.1.1.1`, "cf-connecting-ip": "203.0.113.7" }, "10.0.0.2", env)
  );
  assert.deepEqual(ips, ["203.0.113.7", "203.0.113.7"]);
});

test("홉 수만큼만 오른쪽부터 믿는다", () => {
  const h = { "x-forwarded-for": "6.6.6.6, 203.0.113.7" };
  assert.equal(clientIp(h, "10.0.0.2", { TRUST_PROXY: "1" }), "203.0.113.7");
});

test("부하 도구 모드에서만 기본 홉이 1", () => {
  assert.equal(trustedHops({}), 0);
  assert.equal(trustedHops({ MOCK_LLM: "1" }), 1);
  assert.equal(trustedHops({ MOCK_LLM: "1", TRUST_PROXY: "0" }), 0);
  assert.equal(trustedHops({ TRUST_PROXY: "true" }), 0);
});
