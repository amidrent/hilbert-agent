import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const scenarioFile = process.env.POLL_TEST_SCENARIO_FILE;
const callLog = process.env.POLL_TEST_CALL_LOG;
const lockDir = process.env.POLL_TEST_LOCK_DIR;
const lockIdentity = process.env.POLL_TEST_LOCK_IDENTITY ?? `poll-child-${process.pid}`;
if (!scenarioFile || !callLog || !lockDir) {
  throw new Error(
    "POLL_TEST_SCENARIO_FILE, POLL_TEST_CALL_LOG and POLL_TEST_LOCK_DIR are required",
  );
}

type ScenarioStep = {
  ok?: boolean;
  result?: unknown;
  description?: string;
  error_code?: number;
  waitForFile?: string;
  delayMs?: number;
  hang?: boolean;
  repeat?: boolean;
};

type Scenario = {
  core?: {
    status?: number;
    body?: unknown;
    hang?: boolean;
    waitForFile?: string;
  };
  getUpdates?: ScenarioStep[];
  defaultGetUpdates?: ScenarioStep;
  telegramMethods?: Record<string, unknown>;
};

const scenario = JSON.parse(readFileSync(scenarioFile, "utf8")) as Scenario;

function logCall(entry: Record<string, unknown>): void {
  appendFileSync(callLog!, `${JSON.stringify({ ...entry, ts: Date.now() })}\n`);
}

function abortError(): DOMException {
  return new DOMException("This operation was aborted", "AbortError");
}

function waitForAbortable(ms: number, signal?: AbortSignal | null): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function waitForFileAbortable(
  file: string,
  signal?: AbortSignal | null,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const check = () => {
      try {
        readFileSync(file, "utf8");
        cleanup();
        resolve();
      } catch {
        if (signal?.aborted) {
          cleanup();
          reject(abortError());
        }
      }
    };
    const timer = setInterval(check, 10);
    const onAbort = () => {
      cleanup();
      reject(abortError());
    };
    const cleanup = () => {
      clearInterval(timer);
      signal?.removeEventListener("abort", onAbort);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    check();
  });
}

function hangAbortable(signal?: AbortSignal | null): Promise<never> {
  return new Promise((_resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    signal?.addEventListener("abort", () => reject(abortError()), {
      once: true,
    });
  });
}

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { "content-type": "application/json" },
  });
}

let getUpdatesIndex = 0;

const fakeFetch = async (
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> => {
  const url = input instanceof Request ? input.url : String(input);
  const method = init?.method ?? "GET";
  const headers = new Headers(init?.headers);
  const signal = init?.signal;
  if (url.startsWith("https://api.telegram.org/")) {
    const parsed = new URL(url);
    const apiMethod = parsed.pathname.split("/").at(-1) ?? "unknown";
    let body: unknown = null;
    if (typeof init?.body === "string" && init.body.length > 0) {
      try {
        body = JSON.parse(init.body) as unknown;
      } catch {
        body = init.body;
      }
    }
    logCall({
      kind: "telegram",
      method: apiMethod,
      httpMethod: method,
      body,
      authorization: headers.get("authorization"),
      hasConnectionClose: headers.get("connection") === "close",
      signalPresent: Boolean(signal),
    });
    if (apiMethod === "getUpdates") {
      if (signal?.aborted) throw abortError();
      const steps = scenario.getUpdates ?? [];
      const step =
        getUpdatesIndex < steps.length
          ? steps[getUpdatesIndex]
          : scenario.defaultGetUpdates;
      getUpdatesIndex += 1;
      if (!step || step.hang) {
        await hangAbortable(signal);
      }
      if (step.waitForFile) {
        await waitForFileAbortable(step.waitForFile, signal);
      }
      if (step.delayMs && step.delayMs > 0) {
        await waitForAbortable(step.delayMs, signal);
      }
      if (signal?.aborted) throw abortError();
      const responsePayload =
        typeof step.ok === "boolean"
          ? {
              ok: step.ok,
              ...(step.description === undefined
                ? {}
                : { description: step.description }),
              ...(step.error_code === undefined
                ? {}
                : { error_code: step.error_code }),
              ...(step.result === undefined ? {} : { result: step.result }),
            }
          : step;
      return jsonResponse(responsePayload);
    }
    const configured = scenario.telegramMethods?.[apiMethod];
    if (configured !== undefined) return jsonResponse(configured);
    if (apiMethod === "sendMessage" || apiMethod === "editMessageText") {
      return jsonResponse({ ok: true, result: { message_id: 1 } });
    }
    return jsonResponse({ ok: true, result: true });
  }
  await waitForAbortable(0, signal);
  const parsed = new URL(url);
  logCall({
    kind: "core",
    method,
    pathname: parsed.pathname,
    authorization: headers.get("authorization"),
    signalPresent: Boolean(signal),
  });
  if (parsed.pathname === "/eve/v1/health") {
    const core = scenario.core ?? {};
    if (core.waitForFile) {
      await waitForFileAbortable(core.waitForFile, signal);
    }
    if (core.hang) return hangAbortable(signal);
    return jsonResponse(core.body ?? { ok: true }, core.status ?? 200);
  }
  // Non-health Core route used only if a test advances routing: reply as an accepted turn.
  return new Response(JSON.stringify({ ok: true }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
};

Object.defineProperty(globalThis, "fetch", {
  configurable: true,
  writable: true,
  value: fakeFetch,
});

const { main } = (await import("../../../scripts/poller/main.ts")) as {
  main: (options: {
    acquireProcessLockImpl: () => Promise<{
      close(): Promise<void>;
    }>;
  }) => Promise<void>;
};
const { acquireTelegramProcessLock } = (await import(
  "../../../scripts/poller/process-lock.ts"
)) as {
  acquireTelegramProcessLock: (options: {
    testGuard: { identity: string; directory: string };
  }) => Promise<{ close(): Promise<void> }>;
};

try {
  await main({
    acquireProcessLockImpl: () =>
      acquireTelegramProcessLock({
        testGuard: { identity: lockIdentity, directory: lockDir },
      }),
  });
  writeFileSync(join(lockDir, "resolved.marker"), "resolved\n");
  process.stdout.write("MAIN_RESOLVED\n");
  process.exit(0);
} catch (error) {
  const record = error as {
    name?: unknown;
    message?: unknown;
    code?: unknown;
    exitCode?: unknown;
  };
  const exitCode =
    typeof record?.exitCode === "number" &&
    Number.isInteger(record.exitCode) &&
    record.exitCode > 0 &&
    record.exitCode <= 255
      ? record.exitCode
      : 1;
  process.stderr.write(
    `CHILD_FATAL ${JSON.stringify({
      name: record?.name,
      message: String(record?.message ?? error),
      code: record?.code,
      exitCode,
    })}\n`,
  );
  process.exit(exitCode);
}
