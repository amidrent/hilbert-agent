import { spawn } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  globSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import {
  safeReadFileBuffer,
  safeWriteFileAtomic,
  sha256Buffer,
} from "./safe-fs.ts";
import { resolveVaultToolRoot } from "./vault-file-search.ts";
import { formatZoned } from "./zoned-time.ts";

const field = (max: number) => z.string().trim().min(1).max(max);
const item = z.strictObject({
  headline: field(120),
  takeaway: field(160),
  sourceLabel: field(40).optional(),
  meta: field(30).optional(),
});
const section = z.strictObject({
  heading: field(50),
  items: z.array(item).min(1).max(5),
});
export const DigestCardInput = z.strictObject({
  kicker: field(40),
  title: field(90),
  dateLabel: field(40),
  slug: z
    .string()
    .transform((s) => (/^[a-z0-9][a-z0-9-]{0,39}$/u.test(s) ? s : "digest"))
    .optional(),
  sections: z.array(section).min(1).max(4),
});
export type DigestCardInput = z.infer<typeof DigestCardInput>;

const WIDTH = 1080;
const MAX_HEIGHT = 2400;
const MAX_BYTES = 10 * 1024 * 1024;
const PNG_MAGIC = Buffer.from("89504e470d0a1a0a", "hex");

// Each story gets an equal row. Reserve space for the longest one; container queries
// tighten type at high density without interpolating input into CSS or attributes.
function viewportHeight(card: DigestCardInput): number {
  const stories = card.sections.flatMap(({ items }) => items);
  const row = Math.max(
    ...stories.map(
      ({ headline, takeaway, sourceLabel, meta }) =>
        48 +
        43 * Math.ceil(headline.length / 42) +
        35 * Math.ceil(takeaway.length / 56) +
        (sourceLabel || meta ? 33 : 0),
    ),
  );
  const estimate =
    144 +
    74 * Math.ceil(card.title.length / 27) +
    84 * card.sections.length +
    row * stories.length;
  return Math.max(640, Math.min(estimate, MAX_HEIGHT));
}

const entities: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
const escapeText = (text: string) =>
  text.replace(/[&<>"']/gu, (c) => entities[c]);

export function renderDigestCardHtml(input: DigestCardInput): string {
  const card = DigestCardInput.parse(input);
  const sections = card.sections.map(({ heading, items }) => {
    const stories = items.map(({ headline, takeaway, sourceLabel, meta }) => {
      const credit = [sourceLabel, meta].filter(Boolean).join("  ·  ");
      return `<article><div><h3>${escapeText(headline)}</h3><p>${escapeText(takeaway)}</p>${
        credit ? `<footer>${escapeText(credit)}</footer>` : ""
      }</div></article>`;
    });
    return `<section><h2>${escapeText(heading)}</h2>${stories.join("\n")}</section>`;
  });
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;">
<style>
* { box-sizing: border-box; margin: 0; border-radius: 0; overflow-wrap: anywhere; }
body { background: #F6F4F0; color: #141414; border-top: 6px solid #C1121F;
  font-family: "Clear Sans", "DejaVu Sans", "Cantarell", sans-serif;
  display: flex; flex-direction: column; height: 100vh; padding: 38px 50px 44px; counter-reset: story; }
header, footer, article::before { font: 20px/1.25 "DejaVu Sans Mono", monospace; }
header { display: flex; align-items: center; justify-content: space-between; gap: 16px; }
strong { background: #C1121F; color: #FFFFFF; padding: 6px 14px; }
h1 { font-size: 66px; line-height: 1.06; letter-spacing: -2px; margin: 22px 0 6px; text-wrap: balance; }
section { display: contents; }
h2 { font-size: 30px; line-height: 1.2; padding: 24px 0 12px; color: #1D3557; border-bottom: 2px solid #141414; }
article { flex: 1; min-height: 0; display: grid; grid-template-columns: 76px 1fr; align-items: center;
  container-type: size; counter-increment: story; padding: 0 26px; background: #FFFFFF; border-bottom: 1px solid #141414; }
article::before { content: counter(story, decimal-leading-zero); color: #C1121F; font-size: 28px; font-weight: bold; }
h3 { font-size: 36px; line-height: 1.13; letter-spacing: -0.5px; }
p { font-size: 29px; line-height: 1.19; margin-top: 6px; }
footer { font-size: 18px; margin-top: 10px; color: #1D3557; }
@container (max-height: 200px) {
  h3 { font-size: 30px; } p { font-size: 24px; margin-top: 3px; } footer { font-size: 16px; margin-top: 6px; }
}
@container (max-height: 155px) {
  h3 { font-size: 23px; } p { font-size: 20px; } footer { font-size: 15px; margin-top: 3px; }
}
@container (max-height: 118px) {
  h3 { font-size: 17cqh; } p { font-size: 15cqh; margin-top: 1px; } footer { font-size: 13cqh; margin-top: 1px; }
}
</style></head><body>
<header><strong>${escapeText(card.kicker)}</strong><time>${escapeText(card.dateLabel)}</time></header>
<h1>${escapeText(card.title)}</h1>
${sections.join("\n")}
</body></html>`;
}

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function findDigestChrome(): string | undefined {
  const override = process.env.HILBERT_CHROME_BIN?.trim();
  if (override) return override;
  const cache = join(homedir(), ".cache", "ms-playwright");
  const shells = globSync(
    "chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell",
    { cwd: cache },
  );
  const cached = shells
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
    .map((path) => join(cache, path))
    .find(executable);
  if (cached) return cached;
  return (process.env.PATH ?? "")
    .split(delimiter)
    .filter(Boolean)
    .flatMap((dir) => [join(dir, "chromium"), join(dir, "google-chrome")])
    .find(executable);
}

// Recent headless-shell builds implement the CLI screenshot driver in JavaScript:
// scriptEnabled=false can produce exit 0 with no file. Keep scripts disabled and
// use Chromium's native capture over inherited pipes only (no TCP listener). The
// shell rejects --screenshot and --virtual-time-budget in this mode.
async function captureOverPipe(
  commands: Writable,
  replies: Readable,
  url: string,
  output: string,
) {
  let sessionId: string | undefined;
  const send = (id: number, method: string, params = {}) => {
    commands.write(JSON.stringify({ id, method, params, sessionId }) + "\0");
  };
  commands.on("error", () => replies.destroy());
  send(1, "Target.getTargets");
  let pending = "";
  let awaitingLoad = false;
  for await (const chunk of replies.setEncoding("utf8")) {
    pending += chunk;
    if (pending.length > 15 * 1024 * 1024)
      throw new Error("Oversized Chrome reply");
    const frames = pending.split("\0");
    pending = frames.pop()!;
    for (const frame of frames) {
      const { id, method, result, error } = JSON.parse(frame) as {
        id?: number;
        method?: string;
        error?: unknown;
        result?: {
          targetInfos?: { type: string; targetId: string }[];
          sessionId?: string;
          errorText?: string;
          data?: string;
        };
      };
      if (error || result?.errorText) throw new Error("Capture refused");
      if (id === 1) {
        const target = result?.targetInfos?.find(
          (entry) => entry.type === "page",
        );
        if (!target) throw new Error("No page");
        send(2, "Target.attachToTarget", {
          targetId: target.targetId,
          flatten: true,
        });
      } else if (id === 2) {
        sessionId = result?.sessionId;
        if (!sessionId) throw new Error("No session");
        send(3, "Page.enable");
      } else if (id === 3) send(4, "Page.navigate", { url });
      else if (id === 4) awaitingLoad = true;
      else if (awaitingLoad && method === "Page.loadEventFired") {
        awaitingLoad = false;
        send(5, "Page.captureScreenshot", { format: "png" });
      } else if (id === 5 && result?.data) {
        writeFileSync(output, Buffer.from(result.data, "base64"), {
          flag: "wx",
          mode: 0o600,
        });
        sessionId = undefined;
        send(6, "Browser.close");
      }
    }
  }
}

type ChromeResult = "ok" | "sandbox_unavailable" | "chrome_failed" | "aborted";

function screenshot(
  bin: string,
  dir: string,
  height: number,
  signal: AbortSignal,
  noSandbox: boolean,
  pipe = false,
): Promise<ChromeResult> {
  signal.throwIfAborted();
  const url = pathToFileURL(join(dir, "card.html")).href;
  const output = join(dir, "out.png");
  const args = [
    "--headless",
    "--disable-gpu",
    "--blink-settings=scriptEnabled=false",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-extensions",
    "--disable-sync",
    "--dns-prefetch-disable",
    "--host-resolver-rules=MAP * ~NOTFOUND",
    "--no-first-run",
    "--hide-scrollbars",
    `--user-data-dir=${join(dir, "profile")}`,
    `--window-size=${WIDTH},${height}`,
    ...(pipe
      ? ["--remote-debugging-pipe"]
      : ["--virtual-time-budget=2000", `--screenshot=${output}`]),
    ...(noSandbox ? ["--no-sandbox"] : []),
    url,
  ];
  const child = spawn(bin, args, {
    cwd: dir,
    shell: false,
    detached: true,
    stdio: [
      "ignore",
      "ignore",
      "pipe",
      pipe ? "pipe" : "ignore",
      pipe ? "pipe" : "ignore",
    ],
    env: {
      PATH: process.env.PATH,
      LANG: "C.UTF-8",
      HOME: join(dir, "home"),
      TMPDIR: dir,
    },
  });
  return new Promise((resolve) => {
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 8192) stderr += chunk.toString("utf8").slice(0, 8192);
    });
    const killGroup = (name: NodeJS.Signals) => {
      if (child.pid) {
        try {
          process.kill(-child.pid, name);
        } catch {
          /* group already gone */
        }
      }
    };
    const abort = () => {
      killGroup("SIGTERM");
      // The group leader may exit before its helpers. Escalate even in that case.
      setTimeout(() => {
        killGroup("SIGKILL");
        resolve("aborted");
      }, 500);
    };
    signal.addEventListener("abort", abort, { once: true });
    const finish = (code: number | null) => {
      signal.removeEventListener("abort", abort);
      if (signal.aborted) return;
      if (code === 0) resolve("ok");
      else if (
        /No usable sandbox|Running as root without --no-sandbox|Failed to move to new namespace|Failed to create a user namespace/iu.test(
          stderr,
        )
      )
        resolve("sandbox_unavailable");
      else resolve("chrome_failed");
    };
    child.once("error", () => finish(null));
    child.once("close", finish);
    if (pipe) {
      const [, , , commands, replies] = child.stdio;
      if (commands instanceof Writable && replies instanceof Readable)
        void captureOverPipe(commands, replies, url, output).catch(() =>
          killGroup("SIGKILL"),
        );
      else killGroup("SIGKILL");
    }
  });
}

type RenderOptions = {
  vaultDir?: string;
  chromeBin?: string;
  signal?: AbortSignal;
};
type RenderResult =
  | { ok: true; path: string; width: number; height: number; bytes: number }
  | { ok: false; error: string };

export async function renderDigestCardPng(
  input: DigestCardInput,
  opts: RenderOptions = {},
): Promise<RenderResult> {
  const parsed = DigestCardInput.safeParse(input);
  if (!parsed.success) return { ok: false, error: "invalid_digest_card" };
  const card = parsed.data;
  const timeout = AbortSignal.timeout(20_000);
  const signal = opts.signal
    ? AbortSignal.any([opts.signal, timeout])
    : timeout;
  let dir: string | undefined;
  try {
    signal.throwIfAborted();
    const bin = opts.chromeBin ?? findDigestChrome();
    if (!bin) return { ok: false, error: "chrome_not_found" };
    const vault = realpathSync(opts.vaultDir ?? resolveVaultToolRoot());
    dir = mkdtempSync(join(realpathSync(tmpdir()), "hilbert-digest-"));
    mkdirSync(join(dir, "home"), { mode: 0o700 });
    writeFileSync(join(dir, "card.html"), renderDigestCardHtml(card), {
      mode: 0o600,
      flag: "wx",
    });
    const height = viewportHeight(card);
    let noSandbox =
      process.env.HILBERT_CHROME_NO_SANDBOX === "1" || process.getuid?.() === 0;
    let outcome = await screenshot(bin, dir, height, signal, noSandbox);
    if (outcome === "sandbox_unavailable" && !noSandbox) {
      noSandbox = true;
      outcome = await screenshot(bin, dir, height, signal, noSandbox);
    }
    if (outcome === "ok" && !existsSync(join(dir, "out.png")))
      outcome = await screenshot(bin, dir, height, signal, noSandbox, true);
    signal.throwIfAborted();
    if (outcome !== "ok") return { ok: false, error: outcome };

    const png = safeReadFileBuffer(dir, "out.png", MAX_BYTES);
    if (
      png.length < 1024 ||
      !png.subarray(0, 8).equals(PNG_MAGIC) ||
      png.readUInt32BE(8) !== 13 ||
      png.toString("latin1", 12, 16) !== "IHDR" ||
      png.readUInt32BE(16) !== WIDTH ||
      png.readUInt32BE(20) < 200 ||
      png.readUInt32BE(20) > MAX_HEIGHT
    )
      return { ok: false, error: "invalid_png" };
    const day = formatZoned(Date.now(), "Europe/Moscow").slice(0, 10);
    const filename = `${day}-${card.slug ?? "digest"}-${sha256Buffer(png).slice(0, 8)}.png`;
    const path = join(vault, "attachments", "digests", filename);
    signal.throwIfAborted();
    safeWriteFileAtomic(vault, path, png);
    return {
      ok: true,
      path,
      width: WIDTH,
      height: png.readUInt32BE(20),
      bytes: png.length,
    };
  } catch {
    return {
      ok: false,
      error: timeout.aborted
        ? "chrome_timeout"
        : signal.aborted
          ? "aborted"
          : "render_failed",
    };
  } finally {
    if (dir) rmSync(dir, { force: true, recursive: true, maxRetries: 3 });
  }
}
