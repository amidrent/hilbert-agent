import test from "node:test";
import assert from "node:assert/strict";
import { isTransientNetworkError } from "./transient-fetch.ts";

void test("isTransientNetworkError handles UND_ERR codes and cause chains", () => {
  for (const code of [
    "ECONNRESET",
    "ETIMEDOUT",
    "EPIPE",
    "ECONNREFUSED",
    "EAI_AGAIN",
    "UND_ERR_SOCKET",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_CLOSED",
  ]) {
    const error = Object.assign(new Error("transport failed"), { code });
    assert.equal(isTransientNetworkError(error), true, code);
    assert.equal(
      isTransientNetworkError(new Error("outer", { cause: error })),
      true,
      `cause ${code}`,
    );
  }
  assert.equal(isTransientNetworkError(new TypeError("fetch failed")), true);
  assert.equal(isTransientNetworkError(new Error("bad request")), false);
});

void test("AbortError anywhere in the cause chain always rejects transient retry", () => {
  const abort = Object.assign(new Error("aborted"), { name: "AbortError" });
  assert.equal(isTransientNetworkError(abort), false);
  assert.equal(isTransientNetworkError(new TypeError("fetch failed", { cause: abort })), false);
  assert.equal(
    isTransientNetworkError(
      new Error("outer", { cause: new TypeError("fetch failed", { cause: abort }) }),
    ),
    false,
  );
});

void test("cyclic cause chains terminate safely", () => {
  const self = new Error("loop") as Error & { cause?: unknown };
  self.cause = self;
  assert.equal(isTransientNetworkError(self), false);

  const a = new Error("a") as Error & { cause?: unknown };
  const b = new Error("b") as Error & { cause?: unknown };
  a.cause = b;
  b.cause = a;
  assert.equal(isTransientNetworkError(a), false);

  const transientCycle: Error & { cause?: unknown } = new Error("fetch failed");
  transientCycle.cause = transientCycle;
  assert.equal(isTransientNetworkError(transientCycle), true);
});
