// Shared transient network-error classifier for retryable pre-response fetch drops.
// Mirrors scripts/lib/transient-fetch.ts: authored tree cannot import scripts/.
const TRANSIENT_CODE_RE =
  /^(?:ECONNRESET|ETIMEDOUT|EPIPE|ECONNREFUSED|EAI_AGAIN|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_CLOSED)$/iu;
const TRANSIENT_MESSAGE_RE =
  /\bfetch failed\b|socket hang up|other side closed|\bterminated\b|\b(?:ECONNRESET|ETIMEDOUT|EPIPE|ECONNREFUSED|EAI_AGAIN|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT)\b/iu;

function isAbortError(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const candidate = error as { name?: unknown; code?: unknown };
  return (
    candidate.name === "AbortError" ||
    candidate.code === "ABORT_ERR"
  );
}

function matchesTransient(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const candidate = error as {
    name?: unknown;
    code?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  if (isAbortError(candidate)) return false;
  if (
    typeof candidate.code === "string" &&
    TRANSIENT_CODE_RE.test(candidate.code)
  )
    return true;
  if (
    typeof candidate.message === "string" &&
    TRANSIENT_MESSAGE_RE.test(candidate.message)
  )
    return true;
  return false;
}

/**
 * True when a rejected fetch represents a transient socket/fetch drop rather than
 * caller cancellation or a semantic HTTP/application error. Walks the `cause` chain.
 */
export function isTransientNetworkError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  let transient = false;
  while (current !== null && current !== undefined && !seen.has(current)) {
    seen.add(current);
    if (isAbortError(current)) return false;
    if (!transient && matchesTransient(current)) transient = true;
    if (typeof current === "object") {
      const cause = (current as { cause?: unknown }).cause;
      if (cause !== undefined) {
        current = cause;
        continue;
      }
    }
    break;
  }
  return transient;
}
