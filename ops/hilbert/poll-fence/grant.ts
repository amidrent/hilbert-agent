import { writeFileAtomic } from "../../../agent/lib/fs-atomic.ts";
import { PollFenceFailure } from "./errors.ts";
import { FileCheckError, readRegularFile } from "./files.ts";

export const GRANT_SCHEMA = "iva-poll-ownership-grant/v1";
export const REVOKED_GRANT_SCHEMA = "iva-poll-ownership-grant-revoked/v1";
export const GENERATION_STATE_SCHEMA = "iva-poll-generation-state/v1";
export const GRANT_FILE_MODE = 0o600;

export type PollOwnershipGrant = {
  version: 1;
  bot_id: string;
  host_id: string;
  generation: number;
  issued_at: string;
  bot_return_id?: string;
};

export type RevokedGrantMarker = {
  schema: typeof REVOKED_GRANT_SCHEMA;
  revoked_at: string;
  bot_id?: string;
  host_id?: string;
  generation?: number;
};

export type GrantFileStatus =
  | { status: "valid"; grant: PollOwnershipGrant }
  | { status: "revoked"; marker: RevokedGrantMarker }
  | { status: "missing" }
  | { status: "invalid"; reason: string };

export type GenerationState = {
  schema: typeof GENERATION_STATE_SCHEMA;
  generation: number;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const BOT_ID_RE = /^[1-9][0-9]*$/u;
const HOST_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u;

export function isValidBotId(value: unknown): value is string {
  return typeof value === "string" && BOT_ID_RE.test(value);
}

export function isValidHostId(value: unknown): value is string {
  return typeof value === "string" && HOST_ID_RE.test(value);
}

function isIsoTimestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 20 &&
    value.length <= 64 &&
    Number.isFinite(Date.parse(value))
  );
}

export function parseOwnershipGrant(raw: string): PollOwnershipGrant {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new PollFenceFailure("grant_invalid_json", "ownership grant is not valid JSON", 76, {
      cause: error,
    });
  }
  if (!isRecord(parsed)) {
    throw new PollFenceFailure("grant_invalid_schema", "ownership grant must be an object");
  }
  const keys = Object.keys(parsed);
  const allowed = new Set([
    "version",
    "bot_id",
    "host_id",
    "generation",
    "issued_at",
    "bot_return_id",
  ]);
  if (
    keys.some((key) => !allowed.has(key)) ||
    parsed.version !== 1 ||
    !isValidBotId(parsed.bot_id) ||
    !isValidHostId(parsed.host_id) ||
    !Number.isSafeInteger(parsed.generation) ||
    (parsed.generation as number) <= 0 ||
    !isIsoTimestamp(parsed.issued_at) ||
    (parsed.bot_return_id !== undefined &&
      (typeof parsed.bot_return_id !== "string" ||
        parsed.bot_return_id.length === 0 ||
        parsed.bot_return_id.length > 256))
  ) {
    throw new PollFenceFailure(
      "grant_invalid_schema",
      "ownership grant has invalid schema",
    );
  }
  return {
    version: 1,
    bot_id: parsed.bot_id,
    host_id: parsed.host_id,
    generation: parsed.generation as number,
    issued_at: parsed.issued_at,
    ...(parsed.bot_return_id === undefined
      ? {}
      : { bot_return_id: parsed.bot_return_id }),
  };
}

export function parseRevokedGrantMarker(raw: string): RevokedGrantMarker | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  if (
    !isRecord(parsed) ||
    parsed.schema !== REVOKED_GRANT_SCHEMA ||
    !isIsoTimestamp(parsed.revoked_at)
  ) {
    return null;
  }
  return parsed as RevokedGrantMarker;
}

export function serializeOwnershipGrant(grant: PollOwnershipGrant): string {
  parseOwnershipGrant(JSON.stringify(grant));
  return `${JSON.stringify(grant)}\n`;
}

export async function readGrantFileStatus(
  file: string,
  { mode = GRANT_FILE_MODE }: { mode?: number } = {},
): Promise<GrantFileStatus> {
  let raw: string;
  try {
    raw = await readRegularFile(file, {
      mode,
      label: `ownership grant ${file}`,
    });
  } catch (error) {
    if (error instanceof FileCheckError) {
      return error.reason === "missing"
        ? { status: "missing" }
        : { status: "invalid", reason: error.reason };
    }
    return { status: "invalid", reason: "unreadable" };
  }
  const revoked = parseRevokedGrantMarker(raw);
  if (revoked !== null) return { status: "revoked", marker: revoked };
  try {
    return { status: "valid", grant: parseOwnershipGrant(raw) };
  } catch (error) {
    const code = (error as { code?: unknown } | null | undefined)?.code;
    return {
      status: "invalid",
      reason: typeof code === "string" ? code : "grant_invalid_schema",
    };
  }
}

export async function resolveHostId(
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const direct = env.HILBERT_HOST_ID?.trim() || "";
  const file = env.HILBERT_HOST_ID_FILE?.trim() || "";
  let pinned: string | null = null;
  if (file) {
    try {
      const raw = await readRegularFile(file, {
        maxBytes: 4096,
        label: "pinned host id file",
      });
      pinned = raw.trim();
    } catch (error) {
      throw new PollFenceFailure(
        "host_id_file_unreadable",
        "pinned host id file is unreadable",
        76,
        { cause: error },
      );
    }
  }
  if (!direct && !pinned) {
    throw new PollFenceFailure(
      "host_id_missing",
      "HILBERT_HOST_ID or HILBERT_HOST_ID_FILE is required",
    );
  }
  if (direct && pinned && direct !== pinned) {
    throw new PollFenceFailure(
      "host_id_mismatch",
      "HILBERT_HOST_ID and pinned host id file disagree",
    );
  }
  const hostId = direct || pinned || "";
  if (!isValidHostId(hostId)) {
    throw new PollFenceFailure("host_id_invalid", "host identity has invalid format");
  }
  return hostId;
}

export function resolveBotIdFromToken(token: string | undefined): string {
  const match = /^(\d+):/u.exec(typeof token === "string" ? token : "");
  if (!match || !BOT_ID_RE.test(match[1])) {
    throw new PollFenceFailure(
      "bot_token_invalid",
      "primary Telegram bot token is missing its numeric bot id",
    );
  }
  return match[1];
}

export function assertGrantMatches({
  grant,
  expectedBotId,
  expectedHostId,
  highWaterGeneration = 0,
}: {
  grant: PollOwnershipGrant;
  expectedBotId: string;
  expectedHostId: string;
  highWaterGeneration?: number;
}): void {
  if (grant.bot_id !== expectedBotId) {
    throw new PollFenceFailure(
      "ownership_bot_mismatch",
      `ownership grant bot_id ${grant.bot_id} does not match primary bot ${expectedBotId}`,
    );
  }
  if (grant.host_id !== expectedHostId) {
    throw new PollFenceFailure(
      "ownership_host_mismatch",
      `ownership grant host_id ${grant.host_id} does not match host ${expectedHostId}`,
    );
  }
  if (
    highWaterGeneration > 0 &&
    grant.generation < highWaterGeneration
  ) {
    throw new PollFenceFailure(
      "ownership_generation_regression",
      `ownership grant generation ${grant.generation} is below persisted high-water ${highWaterGeneration}`,
    );
  }
}

export async function readHighWaterGeneration(file: string): Promise<number> {
  let raw: string;
  try {
    raw = await readRegularFile(file, {
      mode: GRANT_FILE_MODE,
      label: `generation state ${file}`,
    });
  } catch (error) {
    if (error instanceof FileCheckError && error.reason === "missing") return 0;
    const reason =
      error instanceof FileCheckError ? error.reason : "unreadable";
    throw new PollFenceFailure(
      "generation_state_invalid",
      `persisted poll generation state is ${reason}`,
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new PollFenceFailure(
      "generation_state_invalid",
      "persisted poll generation state is not valid JSON",
    );
  }
  if (
    !isRecord(parsed) ||
    parsed.schema !== GENERATION_STATE_SCHEMA ||
    !Number.isSafeInteger(parsed.generation) ||
    (parsed.generation as number) <= 0 ||
    Object.keys(parsed).length !== 2
  ) {
    throw new PollFenceFailure(
      "generation_state_invalid",
      "persisted poll generation state has invalid schema",
    );
  }
  return parsed.generation as number;
}

export async function persistHighWaterGeneration(
  file: string,
  generation: number,
): Promise<number> {
  if (!Number.isSafeInteger(generation) || generation <= 0) {
    throw new PollFenceFailure("generation_invalid", "generation must be positive");
  }
  const current = await readHighWaterGeneration(file);
  if (generation <= current) return current;
  const state: GenerationState = {
    schema: GENERATION_STATE_SCHEMA,
    generation,
  };
  await writeFileAtomic(file, `${JSON.stringify(state)}\n`, {
    mode: GRANT_FILE_MODE,
  });
  return generation;
}

export async function issueOwnershipGrant({
  file,
  botId,
  hostId,
  generation,
  issuedAt = new Date().toISOString(),
  botReturnId,
}: {
  file: string;
  botId: string;
  hostId: string;
  generation: number;
  issuedAt?: string;
  botReturnId?: string;
}): Promise<PollOwnershipGrant> {
  const grant: PollOwnershipGrant = {
    version: 1,
    bot_id: botId,
    host_id: hostId,
    generation,
    issued_at: issuedAt,
    ...(botReturnId === undefined ? {} : { bot_return_id: botReturnId }),
  };
  const serialized = serializeOwnershipGrant(grant);
  await writeFileAtomic(file, serialized, { mode: GRANT_FILE_MODE });
  return grant;
}

export async function revokeOwnershipGrant({
  file,
  revokedAt = new Date().toISOString(),
}: {
  file: string;
  revokedAt?: string;
}): Promise<RevokedGrantMarker> {
  const current = await readGrantFileStatus(file);
  const marker: RevokedGrantMarker = {
    schema: REVOKED_GRANT_SCHEMA,
    revoked_at: revokedAt,
    ...(current.status === "valid"
      ? {
          bot_id: current.grant.bot_id,
          host_id: current.grant.host_id,
          generation: current.grant.generation,
        }
      : current.status === "revoked"
        ? {
            ...(current.marker.bot_id === undefined
              ? {}
              : { bot_id: current.marker.bot_id }),
            ...(current.marker.host_id === undefined
              ? {}
              : { host_id: current.marker.host_id }),
            ...(current.marker.generation === undefined
              ? {}
              : { generation: current.marker.generation }),
          }
        : {}),
  };
  await writeFileAtomic(file, `${JSON.stringify(marker)}\n`, {
    mode: GRANT_FILE_MODE,
  });
  return marker;
}
