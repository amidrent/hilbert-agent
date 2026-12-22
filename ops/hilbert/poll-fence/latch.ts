import { writeFileAtomic } from "../../../agent/lib/fs-atomic.ts";
import { PollFenceFailure } from "./errors.ts";
import { FileCheckError, readRegularFile } from "./files.ts";
import { GRANT_FILE_MODE, isValidBotId, isValidHostId } from "./grant.ts";

export const CONFLICT_LATCH_SCHEMA = "iva-telegram-poll-conflict-latch/v1";

export type ConflictLatchKind = "conflict" | "ownership";

export type ConflictLatch = {
  schema: typeof CONFLICT_LATCH_SCHEMA;
  bot_id: string;
  host_id: string;
  generation: number;
  latched_at: string;
  reason: string;
  kind: ConflictLatchKind;
  acknowledged_at?: string;
  acknowledged_generation?: number;
};

export type ConflictLatchInput = {
  bot_id: string;
  host_id: string;
  generation: number;
  reason: string;
  kind: ConflictLatchKind;
  latched_at?: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function sanitizeLatchReason(raw: unknown): string {
  const text =
    typeof raw === "string"
      ? raw
      : typeof raw === "number" || typeof raw === "boolean"
        ? String(raw)
        : raw instanceof Error
          ? raw.message
          : "poll fence";
  return text
    .replace(/\r?\n/gu, " ")
    .replace(/\b\d{4,}:[A-Za-z0-9_-]{8,}\b/gu, "[REDACTED_BOT_TOKEN]")
    .replace(/\b(?:sk|pk|ghp|jina)[-_][A-Za-z0-9_-]{8,}\b/gu, "[REDACTED]")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, 240);
}

export function parseConflictLatch(raw: string): ConflictLatch {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new PollFenceFailure(
      "latch_invalid",
      "conflict latch is not valid JSON",
      75,
      { cause: error },
    );
  }
  if (
    !isRecord(parsed) ||
    parsed.schema !== CONFLICT_LATCH_SCHEMA ||
    !isValidBotId(parsed.bot_id) ||
    !isValidHostId(parsed.host_id) ||
    !Number.isSafeInteger(parsed.generation) ||
    (parsed.generation as number) <= 0 ||
    typeof parsed.latched_at !== "string" ||
    !Number.isFinite(Date.parse(parsed.latched_at)) ||
    typeof parsed.reason !== "string" ||
    (parsed.kind !== "conflict" && parsed.kind !== "ownership") ||
    (parsed.acknowledged_at !== undefined &&
      (typeof parsed.acknowledged_at !== "string" ||
        !Number.isFinite(Date.parse(parsed.acknowledged_at)))) ||
    (parsed.acknowledged_generation !== undefined &&
      (!Number.isSafeInteger(parsed.acknowledged_generation) ||
        (parsed.acknowledged_generation as number) <= 0))
  ) {
    throw new PollFenceFailure(
      "latch_invalid",
      "conflict latch has invalid schema",
      75,
    );
  }
  return parsed as ConflictLatch;
}

export async function readConflictLatch(
  file: string,
): Promise<ConflictLatch | null> {
  let raw: string;
  try {
    raw = await readRegularFile(file, {
      mode: GRANT_FILE_MODE,
      label: `conflict latch ${file}`,
    });
  } catch (error) {
    if (error instanceof FileCheckError) {
      if (error.reason === "missing") return null;
      throw new PollFenceFailure(
        "latch_invalid",
        `conflict latch is ${error.reason}`,
        75,
        { cause: error },
      );
    }
    throw new PollFenceFailure(
      "latch_invalid",
      "conflict latch is unreadable",
      75,
      { cause: error },
    );
  }
  return parseConflictLatch(raw);
}

export async function writeConflictLatch(
  file: string,
  input: ConflictLatchInput,
): Promise<ConflictLatch> {
  const latch: ConflictLatch = {
    schema: CONFLICT_LATCH_SCHEMA,
    bot_id: isValidBotId(input.bot_id) ? input.bot_id : "1",
    host_id: isValidHostId(input.host_id) ? input.host_id : "unknown",
    generation:
      Number.isSafeInteger(input.generation) && input.generation > 0
        ? input.generation
        : 1,
    latched_at: input.latched_at ?? new Date().toISOString(),
    reason: sanitizeLatchReason(input.reason),
    kind: input.kind,
  };
  await writeFileAtomic(file, `${JSON.stringify(latch)}\n`, {
    mode: GRANT_FILE_MODE,
  });
  return latch;
}

export async function assertNoBlockingLatch({
  file,
  generation,
}: {
  file: string;
  generation: number;
}): Promise<ConflictLatch | null> {
  const latch = await readConflictLatch(file);
  if (latch === null) return null;
  if (latch.acknowledged_at !== undefined) return null;
  if (latch.generation < generation) return null;
  const exitCode = latch.kind === "ownership" ? 76 : 75;
  throw new PollFenceFailure(
    `latch_${latch.kind}`,
    `unacknowledged ${latch.kind} latch for generation ${latch.generation}: ${latch.reason}`,
    exitCode,
  );
}

export async function acknowledgeSupersededLatch({
  file,
  generation,
  now = new Date().toISOString(),
}: {
  file: string;
  generation: number;
  now?: string;
}): Promise<ConflictLatch | null> {
  const latch = await readConflictLatch(file);
  if (
    latch === null ||
    latch.acknowledged_at !== undefined ||
    latch.generation >= generation
  ) {
    return latch;
  }
  const superseded: ConflictLatch = {
    ...latch,
    acknowledged_at: now,
    acknowledged_generation: generation,
  };
  await writeFileAtomic(file, `${JSON.stringify(superseded)}\n`, {
    mode: GRANT_FILE_MODE,
  });
  return superseded;
}

export function isTelegramConflictPayload(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value !== "object") return false;
  const record = value as Record<string, unknown>;
  if (record.error_code === 409 || record.status === 409 || record.statusCode === 409)
    return true;
  for (const key of ["description", "message", "reason"]) {
    const text = record[key];
    if (
      typeof text === "string" &&
      (/\b409\b/u.test(text) || /conflict/iu.test(text))
    ) {
      return true;
    }
  }
  return false;
}
