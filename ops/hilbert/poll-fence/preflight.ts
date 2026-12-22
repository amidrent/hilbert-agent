import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { redactSecretValues } from "../../../packages/secret-redaction/index.ts";
import { readConflictLatch } from "./latch.ts";
import { verifyDurableOffsetContinuity } from "./durable-inbox.ts";
import { FileCheckError, readRegularFile } from "./files.ts";
import { PollFenceFailure } from "./errors.ts";
import {
  GRANT_FILE_MODE,
  readGrantFileStatus,
  type GrantFileStatus,
} from "./grant.ts";
import { readPendingSends } from "./pending-sends.ts";
import {
  TELEGRAM_PROCESS_GUARD_BASE,
  parseTelegramProcessOwner,
  telegramProcessOwnerIsLive,
  type TelegramProcessOwner,
} from "../../../scripts/poller/process-lock.ts";

export type VerifiedTelegramBot = {
  ok: true;
  bot_id: string;
  username: string;
  webhook_configured: false;
};

export type SourceQuiescenceReport = {
  ok: boolean;
  dataDir: string;
  activePollerPid: number | null;
  staleGuardOwner: boolean;
  grant_state: string;
  pending_ingested: number;
  uncertain_sends: number;
  offset: number | null;
  highest_durable_update_id: number | null;
  conflict_latch: boolean;
  reason?: string;
};

export function describeGrantState(status: GrantFileStatus): string {
  if (status.status === "invalid") return `invalid:${status.reason}`;
  return status.status;
}

function redactText(text: unknown, token: string): string {
  return redactSecretValues(String(text ?? ""), [token]).replace(
    /\b\d{4,}:[A-Za-z0-9_-]{8,}\b/gu,
    "[REDACTED_BOT_TOKEN]",
  );
}

export async function resolveTelegramToken(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const direct = env.TELEGRAM_BOT_TOKEN?.trim() || "";
  const file = env.TELEGRAM_BOT_TOKEN_FILE?.trim() || "";
  if (file) {
    try {
      const raw = await readRegularFile(file, {
        label: "TELEGRAM_BOT_TOKEN_FILE",
      });
      const fromFile = raw.trim();
      if (fromFile) return fromFile;
    } catch (error) {
      throw new Error(
        `TELEGRAM_BOT_TOKEN_FILE is ${error instanceof FileCheckError ? error.reason : "unreadable"}`,
      );
    }
  }
  if (!direct) throw new Error("missing TELEGRAM_BOT_TOKEN");
  return direct;
}

export async function verifyTelegramBotIdentity({
  token,
  expectedBotId,
  fetchImpl = fetch,
  timeoutMs = 10_000,
}: {
  token?: string;
  expectedBotId?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}): Promise<VerifiedTelegramBot> {
  const resolvedToken = token?.trim() || (await resolveTelegramToken());
  const base = `https://api.telegram.org/bot${resolvedToken}`;
  const call = async (method: string): Promise<Record<string, unknown>> => {
    let response: Response;
    try {
      response = await fetchImpl(`${base}/${method}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
        redirect: "error",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      const name = (error as { name?: unknown } | null | undefined)?.name;
      throw new PollFenceFailure(
        "telegram_preflight_network",
        redactText(
          `${method} network failure${name === "TimeoutError" ? " (timeout)" : ""}`,
          resolvedToken,
        ),
        1,
      );
    }
    let payload: unknown;
    try {
      payload = await response.json();
    } catch {
      throw new PollFenceFailure(
        "telegram_preflight_invalid_response",
        `${method} returned invalid JSON`,
        1,
      );
    }
    if (
      typeof payload !== "object" ||
      payload === null ||
      (payload as { ok?: unknown }).ok !== true ||
      typeof (payload as { result?: unknown }).result !== "object" ||
      (payload as { result?: unknown }).result === null
    ) {
      const description =
        typeof payload === "object" && payload !== null
          ? (payload as { description?: unknown }).description
          : "invalid response";
      throw new PollFenceFailure(
        "telegram_preflight_failed",
        redactText(`${method} failed: ${String(description)}`, resolvedToken),
        1,
      );
    }
    return (payload as { result: Record<string, unknown> }).result;
  };

  const me = await call("getMe");
  const id =
    typeof me.id === "number" || typeof me.id === "string"
      ? String(me.id)
      : "";
  if (!/^[1-9][0-9]*$/u.test(id) || me.is_bot !== true) {
    throw new PollFenceFailure(
      "telegram_preflight_invalid_bot",
      "getMe did not report a valid bot identity",
      1,
    );
  }
  if (expectedBotId !== undefined && id !== expectedBotId) {
    throw new PollFenceFailure(
      "telegram_preflight_bot_mismatch",
      `getMe bot id ${id} does not match expected ${expectedBotId}`,
      76,
    );
  }
  const username =
    typeof me.username === "string" && me.username.length > 0
      ? me.username
      : "";
  if (!username) {
    throw new PollFenceFailure(
      "telegram_preflight_invalid_bot",
      "getMe did not report a bot username",
      1,
    );
  }
  const webhook = await call("getWebhookInfo");
  if (typeof webhook.url !== "string" || webhook.url.length > 0) {
    throw new PollFenceFailure(
      "telegram_preflight_unexpected_webhook",
      "getWebhookInfo reports an unexpected webhook",
      1,
    );
  }
  return {
    ok: true,
    bot_id: id,
    username,
    webhook_configured: false,
  };
}

export async function verifySourceQuiescence({
  dataDir,
  env = process.env,
  guardBaseDir,
  grantFile,
  expectGrant = "any",
  processStartImpl,
}: {
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  guardBaseDir?: string;
  grantFile?: string;
  expectGrant?: "any" | "valid" | "revoked" | "absent" | "revoked-or-absent";
  processStartImpl?: (pid: number) => string | null;
}): Promise<SourceQuiescenceReport> {
  const inboxFile = join(dataDir, "telegram-poll-inbox.json");
  const offsetFile = join(dataDir, "telegram-offset.json");
  const latchFile = join(dataDir, "telegram-poll-conflict-latch.json");
  const pendingSendsFile = join(dataDir, "telegram-poll-pending-sends.json");
  const resolvedGrantFile =
    grantFile ?? env.HILBERT_POLL_GRANT_FILE?.trim() ?? "";
  const base = guardBaseDir ?? TELEGRAM_PROCESS_GUARD_BASE;
  const ownerFile = join(base, "telegram-poll-owner.json");

  let activePollerPid: number | null = null;
  let staleGuardOwner = false;
  try {
    const raw = await readFile(ownerFile, "utf8");
    let owner: TelegramProcessOwner;
    try {
      owner = parseTelegramProcessOwner(raw);
    } catch {
      return {
        ok: false,
        dataDir,
        activePollerPid: null,
        staleGuardOwner: false,
        grant_state: "unknown",
        pending_ingested: 0,
        uncertain_sends: 0,
        offset: null,
        highest_durable_update_id: null,
        conflict_latch: false,
        reason: "Telegram process lock owner file is corrupt",
      };
    }
    const live =
      processStartImpl === undefined
        ? telegramProcessOwnerIsLive(owner)
        : telegramProcessOwnerIsLive(owner, processStartImpl);
    if (live) activePollerPid = owner.pid;
    else staleGuardOwner = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code !== "ENOENT") {
      return {
        ok: false,
        dataDir,
        activePollerPid: null,
        staleGuardOwner: false,
        grant_state: "unknown",
        pending_ingested: 0,
        uncertain_sends: 0,
        offset: null,
        highest_durable_update_id: null,
        conflict_latch: false,
        reason: "Telegram process lock owner is unreadable",
      };
    }
  }

  let grantState = "absent";
  if (resolvedGrantFile) {
    const status = await readGrantFileStatus(resolvedGrantFile, { mode: undefined });
    grantState = describeGrantState(status);
    if (
      (expectGrant === "valid" && status.status !== "valid") ||
      (expectGrant === "revoked" && status.status !== "revoked") ||
      (expectGrant === "absent" && status.status !== "missing") ||
      (expectGrant === "revoked-or-absent" &&
        status.status !== "revoked" &&
        status.status !== "missing")
    ) {
      grantState = status.status === "invalid" ? `invalid:${status.reason}` : status.status;
      return {
        ok: false,
        dataDir,
        activePollerPid,
        staleGuardOwner,
        grant_state: grantState,
        pending_ingested: 0,
        uncertain_sends: 0,
        offset: null,
        highest_durable_update_id: null,
        conflict_latch: false,
        reason: `ownership grant state ${grantState} does not satisfy expected ${expectGrant}`,
      };
    }
  } else if (expectGrant !== "any" && expectGrant !== "absent" && expectGrant !== "revoked-or-absent") {
    return {
      ok: false,
      dataDir,
      activePollerPid,
      staleGuardOwner,
      grant_state: "absent",
      pending_ingested: 0,
      uncertain_sends: 0,
      offset: null,
      highest_durable_update_id: null,
      conflict_latch: false,
      reason: "no ownership grant file configured",
    };
  }

  const continuity = await verifyDurableOffsetContinuity({
    inboxFile,
    offsetFile,
  });
  let uncertainSends = 0;
  let sendsReason: string | undefined;
  try {
    const sends = await readPendingSends(pendingSendsFile);
    uncertainSends = sends.sends.length;
    if (uncertainSends > 0) {
      sendsReason = `${uncertainSends} pending/uncertain outbound send(s) require reconciliation`;
    }
  } catch (error) {
    return {
      ok: false,
      dataDir,
      activePollerPid,
      staleGuardOwner,
      grant_state: grantState,
      pending_ingested: continuity.pendingIngested,
      uncertain_sends: 0,
      offset: continuity.offset,
      highest_durable_update_id: continuity.highestDurableUpdateId,
      conflict_latch: false,
      reason: error instanceof Error ? error.message : "pending sends invalid",
    };
  }
  let conflictLatch = false;
  let latchReason: string | undefined;
  try {
    const latch = await readConflictLatch(latchFile);
    if (latch !== null && latch.acknowledged_at === undefined) {
      conflictLatch = true;
      latchReason = `unacknowledged ${latch.kind} conflict latch`;
    }
  } catch (error) {
    return {
      ok: false,
      dataDir,
      activePollerPid,
      staleGuardOwner,
      grant_state: grantState,
      pending_ingested: continuity.pendingIngested,
      uncertain_sends: uncertainSends,
      offset: continuity.offset,
      highest_durable_update_id: continuity.highestDurableUpdateId,
      conflict_latch: false,
      reason: error instanceof Error ? error.message : "conflict latch invalid",
    };
  }

  const reasons = [
    activePollerPid !== null ? `active poller PID ${activePollerPid}` : undefined,
    !continuity.ok ? continuity.reason : undefined,
    sendsReason,
    latchReason,
  ].filter((reason): reason is string => reason !== undefined);
  return {
    ok: reasons.length === 0,
    dataDir,
    activePollerPid,
    staleGuardOwner,
    grant_state: grantState,
    pending_ingested: continuity.pendingIngested,
    uncertain_sends: uncertainSends,
    offset: continuity.offset,
    highest_durable_update_id: continuity.highestDurableUpdateId,
    conflict_latch: conflictLatch,
    ...(reasons.length > 0 ? { reason: reasons.join("; ") } : {}),
  };
}

export { GRANT_FILE_MODE };
