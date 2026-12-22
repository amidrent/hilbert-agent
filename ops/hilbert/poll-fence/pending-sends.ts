import { randomUUID } from "node:crypto";
import { writeFileAtomic } from "../../../agent/lib/fs-atomic.ts";
import { FileCheckError, readRegularFile } from "./files.ts";
import { GRANT_FILE_MODE } from "./grant.ts";

export const PENDING_SENDS_SCHEMA = "iva-telegram-pending-sends/v1";

export type PendingSendStatus = "pending" | "uncertain";

export type PendingSendEntry = {
  id: string;
  method: string;
  started_at: string;
  updated_at: string;
  status: PendingSendStatus;
  error?: string;
};

export type PendingSendsDocument = {
  schema: typeof PENDING_SENDS_SCHEMA;
  sends: PendingSendEntry[];
};

export type TelegramSendJournalLike = {
  begin(method: string): Promise<string>;
  complete(id: string): Promise<void>;
  uncertain(id: string, reason?: string): Promise<void>;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function sanitizeError(raw: unknown): string {
  const text =
    typeof raw === "string"
      ? raw
      : typeof raw === "number" || typeof raw === "boolean"
        ? String(raw)
        : raw instanceof Error
          ? raw.message
          : "send failed";
  return text
    .replace(/\r?\n/gu, " ")
    .replace(/\b\d{4,}:[A-Za-z0-9_-]{8,}\b/gu, "[REDACTED_BOT_TOKEN]")
    .slice(0, 180);
}

export function parsePendingSends(raw: string): PendingSendsDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error("pending sends journal is not valid JSON");
  }
  if (
    !isRecord(parsed) ||
    parsed.schema !== PENDING_SENDS_SCHEMA ||
    !Array.isArray(parsed.sends)
  ) {
    throw new Error("pending sends journal has invalid schema");
  }
  for (const entry of parsed.sends) {
    if (
      !isRecord(entry) ||
      typeof entry.id !== "string" ||
      typeof entry.method !== "string" ||
      typeof entry.started_at !== "string" ||
      typeof entry.updated_at !== "string" ||
      (entry.status !== "pending" && entry.status !== "uncertain") ||
      (entry.error !== undefined && typeof entry.error !== "string")
    ) {
      throw new Error("pending sends journal has invalid entry");
    }
  }
  return parsed as PendingSendsDocument;
}

export async function readPendingSends(
  file: string,
): Promise<PendingSendsDocument> {
  let raw: string;
  try {
    raw = await readRegularFile(file, {
      mode: GRANT_FILE_MODE,
      label: `pending sends journal ${file}`,
    });
  } catch (error) {
    if (error instanceof FileCheckError && error.reason === "missing") {
      return { schema: PENDING_SENDS_SCHEMA, sends: [] };
    }
    const reason =
      error instanceof FileCheckError ? error.reason : "unreadable";
    throw new Error(`pending sends journal is ${reason}`, { cause: error });
  }
  return parsePendingSends(raw);
}

export class TelegramSendJournal implements TelegramSendJournalLike {
  readonly file: string;
  private readonly now: () => string;
  private readonly writeImpl: (
    file: string,
    data: string,
    options: { mode: number },
  ) => Promise<void>;
  private chain: Promise<void> = Promise.resolve();

  constructor(
    file: string,
    {
      now = () => new Date().toISOString(),
      writeImpl = writeFileAtomic,
    }: {
      now?: () => string;
      writeImpl?: (
        file: string,
        data: string,
        options: { mode: number },
      ) => Promise<void>;
    } = {},
  ) {
    this.file = file;
    this.now = now;
    this.writeImpl = writeImpl;
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.chain.then(operation);
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async load(): Promise<PendingSendsDocument> {
    return readPendingSends(this.file);
  }

  private async save(document: PendingSendsDocument): Promise<void> {
    await this.writeImpl(
      this.file,
      `${JSON.stringify(document)}\n`,
      { mode: GRANT_FILE_MODE },
    );
  }

  begin(method: string): Promise<string> {
    const id = randomUUID();
    return this.enqueue(async () => {
      const document = await this.load();
      const at = this.now();
      document.sends.push({
        id,
        method,
        started_at: at,
        updated_at: at,
        status: "pending",
      });
      await this.save(document);
      return id;
    });
  }

  complete(id: string): Promise<void> {
    return this.enqueue(async () => {
      const document = await this.load();
      const next = document.sends.filter((entry) => entry.id !== id);
      if (next.length === document.sends.length) return;
      await this.save({ schema: PENDING_SENDS_SCHEMA, sends: next });
    });
  }

  uncertain(id: string, reason?: string): Promise<void> {
    return this.enqueue(async () => {
      const document = await this.load();
      const entry = document.sends.find((candidate) => candidate.id === id);
      if (!entry) return;
      const at = this.now();
      await this.save({
        schema: PENDING_SENDS_SCHEMA,
        sends: document.sends.map((candidate) =>
          candidate.id === id
            ? {
                ...candidate,
                status: "uncertain" as const,
                updated_at: at,
                error: sanitizeError(reason),
              }
            : candidate,
        ),
      });
    });
  }

  flushPendingAsUncertain(reason: string): Promise<number> {
    return this.enqueue(async () => {
      const document = await this.load();
      const at = this.now();
      let changed = 0;
      const sends = document.sends.map((entry) => {
        if (entry.status !== "pending") return entry;
        changed += 1;
        return {
          ...entry,
          status: "uncertain" as const,
          updated_at: at,
          error: sanitizeError(reason),
        };
      });
      await this.save({ schema: PENDING_SENDS_SCHEMA, sends });
      return changed;
    });
  }

  async snapshot(): Promise<PendingSendsDocument> {
    await this.chain;
    return this.load();
  }
}
