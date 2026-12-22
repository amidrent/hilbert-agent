import { join } from "node:path";
import { redactSecretValues } from "../../packages/secret-redaction/index.ts";
import { PollFenceFailure } from "../../ops/hilbert/poll-fence/errors.ts";
import {
  acknowledgeSupersededLatch,
  assertNoBlockingLatch,
  writeConflictLatch,
  type ConflictLatch,
} from "../../ops/hilbert/poll-fence/latch.ts";
import {
  assertGrantMatches,
  persistHighWaterGeneration,
  readGrantFileStatus,
  readHighWaterGeneration,
  resolveBotIdFromToken,
  resolveHostId,
  type PollOwnershipGrant,
} from "../../ops/hilbert/poll-fence/grant.ts";

export const FENCED_IDLE_POLL_SECONDS = 25;
export const FENCED_POLL_HTTP_TIMEOUT_MS = 35_000;

export function isPollFenceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HILBERT_POLL_FENCE === "1";
}

export const pollGenerationFile = (dataDir: string): string =>
  join(dataDir, "telegram-poll-generation.json");
export const pollConflictLatchFile = (dataDir: string): string =>
  join(dataDir, "telegram-poll-conflict-latch.json");
export const pollDurableInboxFile = (dataDir: string): string =>
  join(dataDir, "telegram-poll-inbox.json");
export const pollPendingSendsFile = (dataDir: string): string =>
  join(dataDir, "telegram-poll-pending-sends.json");

export type PollFenceContext = {
  botId: string;
  hostId: string;
  generation: number;
  grantFile: string;
  grant: PollOwnershipGrant;
  highWaterFile: string;
  latchFile: string;
  dataDir: string;
};

export function redactPollDiagnostic(
  text: unknown,
  extraSecrets: readonly string[] = [],
): string {
  const raw =
    typeof text === "string"
      ? text
      : typeof text === "number" || typeof text === "boolean"
        ? String(text)
        : text instanceof Error
          ? text.message
          : "";
  const secrets = [
    ...extraSecrets,
    process.env.TELEGRAM_BOT_TOKEN ?? "",
    process.env.ASSISTANT_BEARER ?? "",
  ].filter((secret) => typeof secret === "string" && secret.length > 0);
  const redacted =
    secrets.length > 0 ? redactSecretValues(raw, secrets) : raw;
  return redacted
    .replace(/\b\d{4,}:[A-Za-z0-9_-]{8,}\b/gu, "[REDACTED_BOT_TOKEN]")
    .replace(/\r?\n/gu, " ")
    .slice(0, 320);
}

async function latchOwnershipFailure({
  dataDir,
  botToken,
  hostId,
  botId,
  generation,
  logImpl,
  failure,
}: {
  dataDir: string;
  botToken: string | undefined;
  hostId: string;
  botId: string;
  generation: number;
  logImpl: (...args: unknown[]) => void;
  failure: PollFenceFailure;
}): Promise<never> {
  const reason = redactPollDiagnostic(failure.message, [
    botToken ?? "",
  ]);
  try {
    await writeConflictLatch(pollConflictLatchFile(dataDir), {
      bot_id: botId,
      host_id: hostId,
      generation: Number.isSafeInteger(generation) && generation > 0 ? generation : 1,
      reason,
      kind: "ownership",
    });
  } catch {
    // The original ownership failure still terminates the poller fail-closed.
  }
  try {
    logImpl("[poll-fence] ownership check failed:", reason);
  } catch {
    // Logging failures must not mask the fence failure.
  }
  throw new PollFenceFailure(failure.code, reason, failure.exitCode);
}

export async function assertPrimaryPollOwnership({
  botToken,
  dataDir,
  env = process.env,
  logImpl = () => {},
}: {
  botToken: string | undefined;
  dataDir: string;
  env?: NodeJS.ProcessEnv;
  logImpl?: (...args: unknown[]) => void;
}): Promise<PollFenceContext | null> {
  if (!isPollFenceEnabled(env)) return null;
  const highWaterFile = pollGenerationFile(dataDir);
  const latchFile = pollConflictLatchFile(dataDir);
  let botId = "1";
  let hostId = "unknown";
  let highWater = 0;
  let generation = 1;

  try {
    botId = resolveBotIdFromToken(botToken);
  } catch (error) {
    const failure =
      error instanceof PollFenceFailure
        ? error
        : new PollFenceFailure("bot_token_invalid", "invalid primary bot token");
    return latchOwnershipFailure({
      dataDir,
      botToken,
      hostId,
      botId,
      generation,
      logImpl,
      failure,
    });
  }
  try {
    hostId = await resolveHostId(env);
  } catch (error) {
    const failure =
      error instanceof PollFenceFailure
        ? error
        : new PollFenceFailure("host_id_invalid", "invalid host identity");
    return latchOwnershipFailure({
      dataDir,
      botToken,
      hostId,
      botId,
      generation,
      logImpl,
      failure,
    });
  }
  try {
    highWater = await readHighWaterGeneration(highWaterFile);
  } catch (error) {
    const failure =
      error instanceof PollFenceFailure
        ? error
        : new PollFenceFailure(
            "generation_state_invalid",
            "persisted generation state is unreadable",
          );
    generation = Math.max(1, highWater);
    return latchOwnershipFailure({
      dataDir,
      botToken,
      hostId,
      botId,
      generation,
      logImpl,
      failure,
    });
  }
  generation = Math.max(1, highWater);
  const grantFile = env.HILBERT_POLL_GRANT_FILE?.trim() || "";
  if (!grantFile) {
    return latchOwnershipFailure({
      dataDir,
      botToken,
      hostId,
      botId,
      generation,
      logImpl,
      failure: new PollFenceFailure(
        "grant_path_missing",
        "HILBERT_POLL_GRANT_FILE is required when HILBERT_POLL_FENCE=1",
      ),
    });
  }
  const status = await readGrantFileStatus(grantFile);
  if (status.status !== "valid") {
    const reason =
      status.status === "invalid" ? status.reason : status.status;
    return latchOwnershipFailure({
      dataDir,
      botToken,
      hostId,
      botId,
      generation,
      logImpl,
      failure: new PollFenceFailure(
        `grant_${reason}`,
        `ownership grant is ${reason}`,
      ),
    });
  }
  const grant = status.grant;
  generation = Math.max(grant.generation, highWater, 1);
  try {
    assertGrantMatches({
      grant,
      expectedBotId: botId,
      expectedHostId: hostId,
      highWaterGeneration: highWater,
    });
  } catch (error) {
    const failure =
      error instanceof PollFenceFailure
        ? error
        : new PollFenceFailure("ownership_mismatch", "ownership grant rejected");
    return latchOwnershipFailure({
      dataDir,
      botToken,
      hostId,
      botId,
      generation,
      logImpl,
      failure,
    });
  }
  try {
    await assertNoBlockingLatch({ file: latchFile, generation: grant.generation });
  } catch (error) {
    const failure =
      error instanceof PollFenceFailure
        ? error
        : new PollFenceFailure("latch_invalid", "conflict latch rejected", 75);
    try {
      logImpl(
        "[poll-fence] startup/poll refused by existing latch:",
        redactPollDiagnostic(failure.message, [botToken ?? ""]),
      );
    } catch {
      // Preserve the latch failure.
    }
    throw new PollFenceFailure(failure.code, failure.message, failure.exitCode);
  }
  await acknowledgeSupersededLatch({
    file: latchFile,
    generation: grant.generation,
  });
  await persistHighWaterGeneration(highWaterFile, grant.generation);
  return {
    botId,
    hostId,
    generation: grant.generation,
    grantFile,
    grant,
    highWaterFile,
    latchFile,
    dataDir,
  };
}

export async function recordTelegramConflictLatch({
  context,
  botToken,
  dataDir,
  reason,
  logImpl = () => {},
}: {
  context: PollFenceContext | null;
  botToken: string | undefined;
  dataDir: string;
  reason: unknown;
  logImpl?: (...args: unknown[]) => void;
}): Promise<ConflictLatch> {
  const redacted = redactPollDiagnostic(reason, [botToken ?? ""]);
  let botId = context?.botId;
  let hostId = context?.hostId;
  let generation = context?.generation;
  if (!botId) {
    try {
      botId = resolveBotIdFromToken(botToken);
    } catch {
      botId = "1";
    }
  }
  if (!hostId) {
    try {
      hostId = await resolveHostId(process.env);
    } catch {
      hostId = "unknown";
    }
  }
  if (!generation) {
    try {
      generation = Math.max(
        1,
        await readHighWaterGeneration(pollGenerationFile(dataDir)),
      );
    } catch {
      generation = 1;
    }
  }
  const latch = await writeConflictLatch(pollConflictLatchFile(dataDir), {
    bot_id: botId,
    host_id: hostId,
    generation,
    reason: redacted,
    kind: "conflict",
  });
  try {
    logImpl(
      `[poll-fence] telegram conflict latched at generation ${latch.generation}:`,
      redacted,
    );
  } catch {
    // Logging failures must not mask the conflict latch.
  }
  return latch;
}

export type FreezeController = {
  isFrozen(): boolean;
  signal: AbortSignal;
  request(reason?: string): void;
  onRequest(listener: () => void): () => void;
};

export function createFreezeController(): FreezeController {
  const controller = new AbortController();
  const listeners = new Set<() => void>();
  let frozen = false;
  return {
    isFrozen: () => frozen,
    signal: controller.signal,
    request(reason = "poll freeze requested") {
      if (frozen) return;
      frozen = true;
      controller.abort(new Error(reason));
      for (const listener of [...listeners]) {
        try {
          listener();
        } catch {
          // A listener cannot escape the freeze path.
        }
      }
    },
    onRequest(listener: () => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

export function installFreezeSignalHandlers(
  freeze: FreezeController,
): () => void {
  const handler = () => freeze.request("signal freeze requested");
  process.on("SIGTERM", handler);
  process.on("SIGUSR1", handler);
  return () => {
    process.off("SIGTERM", handler);
    process.off("SIGUSR1", handler);
  };
}

export function migrationDropForbidden(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return (
    env.TELEGRAM_MIGRATION_NO_DROP === "1" ||
    env.HILBERT_POLL_FENCE === "1"
  );
}
