import { readRegularFile } from "./files.ts";

export class CoreReadinessError extends Error {
  readonly code = "CORE_NOT_READY";

  constructor(message: string) {
    super(message);
    this.name = "CoreReadinessError";
  }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

export async function resolveCoreBearer(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const bearerFile = env.ASSISTANT_BEARER_FILE?.trim() || "";
  if (bearerFile) {
    let raw: string;
    try {
      raw = await readRegularFile(bearerFile, {
        label: "ASSISTANT_BEARER_FILE",
      });
    } catch {
      throw new CoreReadinessError("ASSISTANT_BEARER_FILE is unreadable");
    }
    const bearer = raw.trim();
    if (!bearer) {
      throw new CoreReadinessError("ASSISTANT_BEARER_FILE is empty");
    }
    return bearer;
  }
  const bearer = env.ASSISTANT_BEARER?.trim() || "";
  if (!bearer) {
    throw new CoreReadinessError("missing ASSISTANT_BEARER for core readiness probe");
  }
  return bearer;
}

export function coreHealthUrl(host: string): URL {
  const base = host.trim();
  if (!base) throw new CoreReadinessError("missing ASSISTANT_HOST");
  let parsed: URL;
  try {
    parsed = new URL(base);
  } catch {
    throw new CoreReadinessError("ASSISTANT_HOST is not a valid URL");
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    !LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  ) {
    throw new CoreReadinessError(
      "core readiness probe must target a local loopback ASSISTANT_HOST",
    );
  }
  return new URL("/eve/v1/health", parsed.origin);
}

export async function probeCoreReadiness({
  host,
  env = process.env,
  fetchImpl = fetch,
  timeoutMs = 5_000,
}: {
  host: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<{ ok: true; status: 200 }> {
  const url = coreHealthUrl(host);
  const bearer = await resolveCoreBearer(env);
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${bearer}`,
        Accept: "application/json",
      },
      redirect: "error",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const name = (error as { name?: unknown } | null | undefined)?.name;
    throw new CoreReadinessError(
      name === "TimeoutError"
        ? "core readiness probe timed out"
        : "core readiness probe failed",
    );
  }
  if (response.status !== 200) {
    await response.body?.cancel().catch(() => {});
    throw new CoreReadinessError(
      `core readiness probe returned HTTP ${response.status}`,
    );
  }
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new CoreReadinessError("core readiness probe returned invalid JSON");
  }
  if (
    typeof payload !== "object" ||
    payload === null ||
    (payload as { ok?: unknown }).ok !== true
  ) {
    throw new CoreReadinessError("core readiness probe did not report ok:true");
  }
  return { ok: true, status: 200 };
}
