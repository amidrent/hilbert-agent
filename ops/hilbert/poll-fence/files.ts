import { constants } from "node:fs";
import { open } from "node:fs/promises";

export class FileCheckError extends Error {
  readonly reason: string;

  constructor(reason: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "FileCheckError";
    this.reason = reason;
  }
}

const errorCode = (error: unknown): string | undefined =>
  (error as { code?: unknown } | null | undefined)?.code as
    | string
    | undefined;

/**
 * Read a regular, non-symlink file with an optional exact permission and owner
 * check. O_NOFOLLOW closes the stat/read TOCTOU window on the final component.
 */
export async function readRegularFile(
  file: string,
  {
    mode,
    maxBytes = 64 * 1024,
    ownerOnly = true,
    label = "file",
  }: {
    mode?: number;
    maxBytes?: number;
    ownerOnly?: boolean;
    label?: string;
  } = {},
): Promise<string> {
  let handle: Awaited<ReturnType<typeof open>>;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") {
      throw new FileCheckError("missing", `${label} is missing`, {
        cause: error,
      });
    }
    if (code === "ELOOP") {
      throw new FileCheckError("symlink", `${label} must not be a symlink`, {
        cause: error,
      });
    }
    throw new FileCheckError("unreadable", `${label} is unreadable`, {
      cause: error,
    });
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new FileCheckError("not_regular", `${label} is not a regular file`);
    }
    if (mode !== undefined && (stats.mode & 0o777) !== mode) {
      throw new FileCheckError(
        "bad_mode",
        `${label} must have mode ${mode.toString(8)}`,
      );
    }
    if (
      ownerOnly &&
      typeof process.getuid === "function" &&
      stats.uid !== process.getuid()
    ) {
      throw new FileCheckError("wrong_owner", `${label} is not owned by this uid`);
    }
    if (stats.size > maxBytes) {
      throw new FileCheckError("too_large", `${label} exceeds size limit`);
    }
    return await handle.readFile({ encoding: "utf8" });
  } finally {
    await handle.close().catch(() => {});
  }
}
