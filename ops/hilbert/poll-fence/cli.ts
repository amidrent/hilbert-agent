#!/usr/bin/env node
import { PollFenceFailure, pollFailureExitCode } from "./errors.ts";
import {
  assertGrantMatches,
  issueOwnershipGrant,
  readGrantFileStatus,
  readHighWaterGeneration,
  resolveHostId,
  revokeOwnershipGrant,
} from "./grant.ts";
import {
  verifySourceQuiescence,
  verifyTelegramBotIdentity,
} from "./preflight.ts";

function parseArgs(argv: readonly string[]): {
  positional: string[];
  flags: Record<string, string | true>;
} {
  const positional: string[] = [];
  const flags: Record<string, string | true> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      if (!key) throw new Error("invalid empty flag");
      const next = argv[index + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[key] = next;
        index += 1;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(arg);
    }
  }
  return { positional, flags };
}

function stringFlag(
  flags: Record<string, string | true>,
  name: string,
): string | undefined {
  const value = flags[name];
  if (value === undefined) return undefined;
  if (value === true) throw new Error(`--${name} requires a value`);
  return value;
}

function requiredFlag(
  flags: Record<string, string | true>,
  name: string,
): string {
  const value = stringFlag(flags, name);
  if (value === undefined || value === "") {
    throw new Error(`missing required --${name}`);
  }
  return value;
}

function positiveInt(raw: string, label: string): number {
  if (!/^[1-9][0-9]*$/u.test(raw)) {
    throw new Error(`${label} must be a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    throw new Error(`${label} is out of range`);
  }
  return value;
}

async function runGrant(args: readonly string[]): Promise<string> {
  const [action, ...rest] = args;
  const { flags } = parseArgs(rest);
  if (action === "issue") {
    const file = requiredFlag(flags, "file");
    const botId = requiredFlag(flags, "bot-id");
    const hostId =
      stringFlag(flags, "host-id") ?? (await resolveHostId(process.env));
    const generation = positiveInt(
      requiredFlag(flags, "generation"),
      "--generation",
    );
    const issuedAt = stringFlag(flags, "issued-at");
    const botReturnId = stringFlag(flags, "bot-return-id");
    const grant = await issueOwnershipGrant({
      file,
      botId,
      hostId,
      generation,
      issuedAt,
      botReturnId,
    });
    return JSON.stringify({
      ok: true,
      action: "issue",
      file,
      version: grant.version,
      bot_id: grant.bot_id,
      host_id: grant.host_id,
      generation: grant.generation,
      issued_at: grant.issued_at,
      ...(grant.bot_return_id === undefined
        ? {}
        : { bot_return_id: grant.bot_return_id }),
    });
  }
  if (action === "verify") {
    const file = requiredFlag(flags, "file");
    const status = await readGrantFileStatus(file);
    if (status.status !== "valid") {
      const reason =
        status.status === "invalid" ? status.reason : status.status;
      throw new PollFenceFailure(
        `grant_${reason}`,
        `ownership grant is ${reason}`,
        76,
      );
    }
    const expectedBotId = stringFlag(flags, "bot-id") ?? status.grant.bot_id;
    const expectedHostId =
      stringFlag(flags, "host-id") ?? status.grant.host_id;
    const dataDir = stringFlag(flags, "data-dir");
    const highWaterFile =
      stringFlag(flags, "high-water-file") ??
      (dataDir ? `${dataDir}/telegram-poll-generation.json` : undefined);
    const highWater = highWaterFile
      ? await readHighWaterGeneration(highWaterFile)
      : 0;
    assertGrantMatches({
      grant: status.grant,
      expectedBotId,
      expectedHostId,
      highWaterGeneration: highWater,
    });
    return JSON.stringify({
      ok: true,
      action: "verify",
      file,
      grant: status.grant,
      high_water_generation: Math.max(highWater, status.grant.generation),
    });
  }
  if (action === "revoke") {
    const file = requiredFlag(flags, "file");
    const revokedAt = stringFlag(flags, "revoked-at");
    const marker = await revokeOwnershipGrant({ file, revokedAt });
    return JSON.stringify({
      ok: true,
      action: "revoke",
      file,
      revoked_at: marker.revoked_at,
      ...(marker.bot_id === undefined ? {} : { bot_id: marker.bot_id }),
      ...(marker.host_id === undefined ? {} : { host_id: marker.host_id }),
      ...(marker.generation === undefined
        ? {}
        : { generation: marker.generation }),
    });
  }
  throw new Error("usage: grant <issue|verify|revoke> --file <path> ...");
}

async function runVerifyBot(args: readonly string[]): Promise<string> {
  const { flags } = parseArgs(args);
  let token: string | undefined;
  const tokenFile = stringFlag(flags, "token-file");
  if (tokenFile) {
    const { resolveTelegramToken } = await import("./preflight.ts");
    token = await resolveTelegramToken({
      TELEGRAM_BOT_TOKEN: undefined,
      TELEGRAM_BOT_TOKEN_FILE: tokenFile,
    });
  }
  const verified = await verifyTelegramBotIdentity({
    token,
    expectedBotId: stringFlag(flags, "expected-bot-id"),
  });
  return JSON.stringify({ ok: true, action: "verify-bot", ...verified });
}

async function runPreflight(args: readonly string[]): Promise<string> {
  const { flags } = parseArgs(args);
  const dataDir = requiredFlag(flags, "data-dir");
  const expectGrantRaw = stringFlag(flags, "expect-grant") ?? "any";
  if (
    !["any", "valid", "revoked", "absent", "revoked-or-absent"].includes(
      expectGrantRaw,
    )
  ) {
    throw new Error("invalid --expect-grant");
  }
  const report = await verifySourceQuiescence({
    dataDir,
    guardBaseDir: stringFlag(flags, "lock-dir"),
    grantFile: stringFlag(flags, "grant-file"),
    expectGrant: expectGrantRaw as
      | "any"
      | "valid"
      | "revoked"
      | "absent"
      | "revoked-or-absent",
  });
  return JSON.stringify({ action: "preflight", ...report });
}

const [, , command, ...rest] = process.argv;

try {
  let output: string;
  if (command === "grant") {
    output = await runGrant(rest);
  } else if (command === "verify-bot") {
    output = await runVerifyBot(rest);
  } else if (command === "preflight") {
    output = await runPreflight(rest);
  } else {
    throw new Error(
      "usage: cli.ts <grant|verify-bot|preflight> ...",
    );
  }
  const parsed = JSON.parse(output) as { ok?: boolean };
  process.stdout.write(`${output}\n`);
  if (parsed.ok === false) process.exit(1);
  process.exit(0);
} catch (error) {
  const message =
    error instanceof Error ? error.message : "poll-fence helper failed";
  process.stdout.write(
    `${JSON.stringify({ ok: false, error: message, code: error instanceof PollFenceFailure ? error.code : "error" })}\n`,
  );
  process.exit(pollFailureExitCode(error));
}
