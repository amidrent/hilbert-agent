import type { TelegramQueueUpdate } from "../lib/telegram-queue.ts";
import {
  commitBatchToDurableInbox,
  drainDurableInbox,
  type DurableInboxBatchItem,
} from "../../ops/hilbert/poll-fence/durable-inbox.ts";

export type FencedBatchHooks = {
  afterReceipt?: () => void | Promise<void>;
  afterInboxCommit?: () => void | Promise<void>;
  afterOffsetAdvance?: () => void | Promise<void>;
};

export type FencedBatchResult = {
  offset: number;
  ingressBlocked: boolean;
  added: number;
  duplicates: number;
  processed: number;
  pending: number;
};

/**
 * Fenced poll batch:
 * 1. durably commit every received (bot_id, update_id) before offset changes;
 * 2. advance the durable offset to highest durably ingested update id + 1;
 * 3. drain ingested updates through the normal handlers, marking dispatched only
 *    after the handler returns, and skipping already dispatched replays.
 */
export async function processFencedPollBatch({
  botId,
  items,
  offset,
  inboxFile,
  saveOffsetImpl,
  processUpdate,
  hooks = {},
  now,
}: {
  botId: string;
  items: readonly DurableInboxBatchItem[];
  offset: number;
  inboxFile: string;
  saveOffsetImpl: (offset: number) => Promise<void>;
  processUpdate: (
    update: TelegramQueueUpdate,
    currentOffset: number,
  ) => Promise<{ ingressBlocked?: boolean }>;
  hooks?: FencedBatchHooks;
  now?: () => string;
}): Promise<FencedBatchResult> {
  await hooks.afterReceipt?.();
  const committed = await commitBatchToDurableInbox({
    file: inboxFile,
    botId,
    items,
    now,
  });
  await hooks.afterInboxCommit?.();
  let nextOffset = offset;
  if (
    committed.highestUpdateId !== null &&
    committed.highestUpdateId + 1 > nextOffset
  ) {
    nextOffset = committed.highestUpdateId + 1;
    await saveOffsetImpl(nextOffset);
    await hooks.afterOffsetAdvance?.();
  }
  const drained = await drainDurableInbox({
    file: inboxFile,
    botId,
    processEntry: async (entry) => {
      if (entry.update === null) return { ingressBlocked: false };
      return processUpdate(entry.update as TelegramQueueUpdate, nextOffset);
    },
  });
  return {
    offset: nextOffset,
    ingressBlocked: drained.blocked,
    added: committed.added.length,
    duplicates: committed.duplicates,
    processed: drained.processed,
    pending: drained.pending,
  };
}
