import { writeFileAtomic } from "../../../agent/lib/fs-atomic.ts";
import { PollFenceFailure } from "./errors.ts";
import { FileCheckError, readRegularFile } from "./files.ts";
import { GRANT_FILE_MODE, isValidBotId } from "./grant.ts";

export const DURABLE_INBOX_SCHEMA = "iva-telegram-poll-inbox/v1";

export type DurableInboxStatus = "ingested" | "dispatched" | "skipped";

export type DurableInboxEntry = {
  bot_id: string;
  update_id: number;
  update: unknown;
  received_at: string;
  status: DurableInboxStatus;
  detail?: string;
};

export type DurableInboxDocument = {
  schema: typeof DURABLE_INBOX_SCHEMA;
  entries: Record<string, DurableInboxEntry>;
  prunedThroughByBot: Record<string, number>;
};

export type DurableInboxBatchItem =
  | { update: { update_id: number; [key: string]: unknown } }
  | { skipped: unknown; updateId: number | null };

export type DurableInboxDrainResult = {
  processed: number;
  blocked: boolean;
  pending: number;
};

export type DurableOffsetReport = {
  ok: boolean;
  offset: number | null;
  highestDurableUpdateId: number | null;
  pendingIngested: number;
  reason?: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export function durableInboxKey(botId: string, updateId: number): string {
  return `${botId}:${updateId}`;
}

export function createEmptyDurableInbox(): DurableInboxDocument {
  return { schema: DURABLE_INBOX_SCHEMA, entries: {}, prunedThroughByBot: {} };
}

function highestByBot(entries: DurableInboxEntry[]): Record<string, number> {
  const highest: Record<string, number> = {};
  for (const { bot_id, update_id } of entries) {
    highest[bot_id] = Math.max(highest[bot_id] ?? -1, update_id);
  }
  return highest;
}

export function parseDurableInbox(raw: string): DurableInboxDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    throw new PollFenceFailure(
      "durable_inbox_invalid_json",
      "durable poll inbox is not valid JSON",
      1,
      { cause: error },
    );
  }
  if (
    !isRecord(parsed) ||
    parsed.schema !== DURABLE_INBOX_SCHEMA ||
    !isRecord(parsed.entries) ||
    (parsed.prunedThroughByBot !== undefined && !isRecord(parsed.prunedThroughByBot))
  ) {
    throw new PollFenceFailure(
      "durable_inbox_invalid_schema",
      "durable poll inbox has invalid schema",
      1,
    );
  }
  const entries: Record<string, DurableInboxEntry> = {};
  for (const [key, rawEntry] of Object.entries(parsed.entries)) {
    if (
      !isRecord(rawEntry) ||
      !isValidBotId(rawEntry.bot_id) ||
      !Number.isSafeInteger(rawEntry.update_id) ||
      (rawEntry.update_id as number) < 0 ||
      key !== durableInboxKey(rawEntry.bot_id, rawEntry.update_id as number) ||
      typeof rawEntry.received_at !== "string" ||
      !Number.isFinite(Date.parse(rawEntry.received_at)) ||
      (rawEntry.status !== "ingested" &&
        rawEntry.status !== "dispatched" &&
        rawEntry.status !== "skipped") ||
      (rawEntry.detail !== undefined &&
        typeof rawEntry.detail !== "string")
    ) {
      throw new PollFenceFailure(
        "durable_inbox_invalid_entry",
        `durable poll inbox entry ${key} is invalid`,
        1,
      );
    }
    if (rawEntry.status === "skipped") {
      if (rawEntry.update !== null) {
        throw new PollFenceFailure(
          "durable_inbox_invalid_entry",
          `skipped durable poll inbox entry ${key} carries a payload`,
          1,
        );
      }
    } else if (
      !isRecord(rawEntry.update) ||
      rawEntry.update.update_id !== rawEntry.update_id
    ) {
      throw new PollFenceFailure(
        "durable_inbox_invalid_entry",
        `durable poll inbox entry ${key} has no matching update payload`,
        1,
      );
    }
    entries[key] = rawEntry as unknown as DurableInboxEntry;
  }
  // Legacy v1 inboxes have no floor. Every persisted floor must be backed
  // by a higher retained update so continuity cannot pass on truncated state.
  const prunedThroughByBot: Record<string, number> = {};
  const floors = Object.entries(parsed.prunedThroughByBot ?? {});
  if (floors.length) {
    const highest = highestByBot(Object.values(entries));
    for (const [botId, floor] of floors) {
      if (
        !isValidBotId(botId) ||
        typeof floor !== "number" ||
        !Number.isSafeInteger(floor) ||
        floor < 0 ||
        floor >= (highest[botId] ?? -1)
      ) {
        throw new PollFenceFailure(
          "durable_inbox_invalid_floor",
          "durable poll inbox has invalid dedup floor",
          1,
        );
      }
      prunedThroughByBot[botId] = floor;
    }
  }
  return { schema: DURABLE_INBOX_SCHEMA, entries, prunedThroughByBot };
}

export async function loadDurableInbox(
  file: string,
): Promise<DurableInboxDocument> {
  let raw: string;
  try {
    raw = await readRegularFile(file, {
      mode: GRANT_FILE_MODE,
      label: `durable poll inbox ${file}`,
    });
  } catch (error) {
    if (error instanceof FileCheckError && error.reason === "missing") {
      return createEmptyDurableInbox();
    }
    const reason =
      error instanceof FileCheckError ? error.reason : "unreadable";
    throw new PollFenceFailure(
      "durable_inbox_unreadable",
      `durable poll inbox is ${reason}`,
      1,
      { cause: error },
    );
  }
  return parseDurableInbox(raw);
}

async function writeDurableInbox(
  file: string,
  document: DurableInboxDocument,
): Promise<void> {
  await writeFileAtomic(file, `${JSON.stringify(document)}\n`, {
    mode: GRANT_FILE_MODE,
  });
}

function pruneDurableInbox(
  document: DurableInboxDocument,
  maxEntries = 4096,
): boolean {
  const entries = Object.values(document.entries);
  if (entries.length <= maxEntries) return false;
  const highest = highestByBot(entries);
  // The cap is soft: never discard pending work or a bot's offset anchor.
  const evicted = entries
    .filter((e) => e.status !== "ingested" && e.update_id < highest[e.bot_id])
    .sort((a, b) => a.update_id - b.update_id)
    .slice(0, entries.length - maxEntries);
  const floors = document.prunedThroughByBot;
  for (const { bot_id, update_id } of evicted) {
    delete document.entries[durableInboxKey(bot_id, update_id)];
    floors[bot_id] = Math.max(floors[bot_id] ?? -1, update_id);
  }
  return evicted.length > 0;
}

export async function commitBatchToDurableInbox({
  file,
  botId,
  items,
  now = () => new Date().toISOString(),
  maxEntries = 4096,
}: {
  file: string;
  botId: string;
  items: readonly DurableInboxBatchItem[];
  now?: () => string;
  maxEntries?: number;
}): Promise<{
  document: DurableInboxDocument;
  highestUpdateId: number | null;
  added: string[];
  duplicates: number;
}> {
  if (!isValidBotId(botId)) {
    throw new PollFenceFailure("bot_id_invalid", "durable inbox bot id is invalid", 1);
  }
  const document = await loadDurableInbox(file);
  let highestUpdateId: number | null = null;
  const added: string[] = [];
  let duplicates = 0;
  const receivedAt = now();
  for (const item of items) {
    const isUpdate = "update" in item;
    const updateId = isUpdate ? item.update.update_id : item.updateId;
    if (
      updateId === null ||
      !Number.isSafeInteger(updateId) ||
      updateId < 0
    ) {
      continue;
    }
    highestUpdateId =
      highestUpdateId === null ? updateId : Math.max(highestUpdateId, updateId);
    const key = durableInboxKey(botId, updateId);
    if (
      updateId <= (document.prunedThroughByBot[botId] ?? -1) ||
      Object.hasOwn(document.entries, key)
    ) {
      duplicates += 1;
      continue;
    }
    if (isUpdate) {
      document.entries[key] = {
        bot_id: botId,
        update_id: updateId,
        update: item.update,
        received_at: receivedAt,
        status: "ingested",
      };
    } else {
      document.entries[key] = {
        bot_id: botId,
        update_id: updateId,
        update: null,
        received_at: receivedAt,
        status: "skipped",
        detail: "invalid telegram update",
      };
    }
    added.push(key);
  }
  const pruned = pruneDurableInbox(document, maxEntries);
  if (added.length > 0 || pruned) {
    await writeDurableInbox(file, document);
  }
  return {
    document,
    highestUpdateId,
    added,
    duplicates,
  };
}

export async function markDurableInboxEntry({
  file,
  botId,
  updateId,
  status,
}: {
  file: string;
  botId: string;
  updateId: number;
  status: Exclude<DurableInboxStatus, "ingested">;
}): Promise<DurableInboxDocument> {
  const document = await loadDurableInbox(file);
  const key = durableInboxKey(botId, updateId);
  const entry = document.entries[key];
  if (!entry) {
    throw new PollFenceFailure(
      "durable_inbox_entry_missing",
      `durable inbox entry ${key} is missing`,
      1,
    );
  }
  if (entry.status === status) return document;
  document.entries[key] = { ...entry, status };
  await writeDurableInbox(file, document);
  return document;
}

export async function drainDurableInbox({
  file,
  botId,
  processEntry,
}: {
  file: string;
  botId?: string;
  processEntry: (
    entry: DurableInboxEntry,
  ) =>
    | Promise<{ ingressBlocked?: boolean }>
    | { ingressBlocked?: boolean };
}): Promise<DurableInboxDrainResult> {
  const document = await loadDurableInbox(file);
  const pending = Object.values(document.entries)
    .filter(
      (entry) =>
        entry.status === "ingested" &&
        (botId === undefined || entry.bot_id === botId),
    )
    .sort((left, right) => left.update_id - right.update_id);
  let processed = 0;
  for (const entry of pending) {
    if (entry.update === null) {
      document.entries[durableInboxKey(entry.bot_id, entry.update_id)] = {
        ...entry,
        status: "skipped",
      };
      await writeDurableInbox(file, document);
      continue;
    }
    const result = await processEntry(entry);
    if (result?.ingressBlocked === true) {
      return {
        processed,
        blocked: true,
        pending: pending.length - processed,
      };
    }
    document.entries[durableInboxKey(entry.bot_id, entry.update_id)] = {
      ...entry,
      status: "dispatched",
    };
    await writeDurableInbox(file, document);
    processed += 1;
  }
  return { processed, blocked: false, pending: 0 };
}

export async function verifyDurableOffsetContinuity({
  inboxFile,
  offsetFile,
}: {
  inboxFile: string;
  offsetFile: string;
}): Promise<DurableOffsetReport> {
  let document: DurableInboxDocument;
  try {
    document = await loadDurableInbox(inboxFile);
  } catch (error) {
    return {
      ok: false,
      offset: null,
      highestDurableUpdateId: null,
      pendingIngested: 0,
      reason: error instanceof Error ? error.message : "durable inbox invalid",
    };
  }
  let offset: number;
  try {
    const raw = await readRegularFile(offsetFile, {
      mode: GRANT_FILE_MODE,
      label: `telegram offset ${offsetFile}`,
    });
    const parsed: unknown = JSON.parse(raw);
    if (
      !isRecord(parsed) ||
      !Number.isSafeInteger(parsed.offset) ||
      (parsed.offset as number) < 0
    ) {
      throw new Error("offset schema invalid");
    }
    offset = parsed.offset as number;
  } catch (error) {
    return {
      ok: false,
      offset: null,
      highestDurableUpdateId: null,
      pendingIngested: 0,
      reason: error instanceof Error ? error.message : "offset invalid",
    };
  }
  let highestDurableUpdateId: number | null = null;
  let pendingIngested = 0;
  for (const entry of Object.values(document.entries)) {
    highestDurableUpdateId =
      highestDurableUpdateId === null
        ? entry.update_id
        : Math.max(highestDurableUpdateId, entry.update_id);
    if (entry.status === "ingested") pendingIngested += 1;
  }
  if (pendingIngested > 0) {
    return {
      ok: false,
      offset,
      highestDurableUpdateId,
      pendingIngested,
      reason: `${pendingIngested} durably ingested update(s) still pending handoff`,
    };
  }
  if (
    highestDurableUpdateId !== null &&
    offset < highestDurableUpdateId + 1
  ) {
    return {
      ok: false,
      offset,
      highestDurableUpdateId,
      pendingIngested,
      reason: "offset is behind highest durably ingested update id + 1",
    };
  }
  return {
    ok: true,
    offset,
    highestDurableUpdateId,
    pendingIngested,
  };
}
