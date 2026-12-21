import "../scripts/lib/ts-esm-hooks.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { inflateSync } from "node:zlib";
import type { SessionAuthContext } from "eve";
import {
  findDigestChrome,
  renderDigestCardHtml,
} from "../agent/lib/digest-card.ts";
import {
  buildHilbertScope,
  isToolAllowedForHilbertScope,
  resolveDeliveryAudienceFromAuth,
  scopeAuthAttributes,
} from "../agent/lib/hilbert-scope.ts";
import { validateBehaviorRule } from "../agent/lib/hilbert-behavior.ts";
import { sendThroughOutbox } from "../agent/lib/outbox.ts";
import { parseTelegramDelivery } from "../agent/lib/telegram-delivery.ts";
import {
  fetchRepoReleases,
  fetchWeeklyStarredRepos,
  validateRepoSlug,
} from "../agent/lib/tracked-repos.ts";
import digestCard from "../agent/tools/digest_card.ts";
import trackedRepos from "../agent/tools/tracked_repos.ts";
import { OWNER_ONLY_TOOLS } from "../scripts/evals/detectors.ts";
import {
  sendTelegramHtml,
  sendTelegramRich,
} from "../scripts/lib/telegram-send.ts";

const { outboxTransport } = await import("../agent/channels/telegram.ts");

function isolate(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "digest-eval-"));
  const previous = process.env;
  process.env = {
    PATH: previous.PATH,
    HOME: root,
    HILBERT_ENABLED: "1",
    OWNER_USER_ID: "1",
    HILBERT_GUEST_USER_IDS: "2",
    OWNER_FACTORY_GROUP_ID: "-3",
    ASSISTANT_DATA_DIR: root,
    ASSISTANT_VAULT_DIR: root,
    TELEGRAM_API_BASE_URL: "http://127.0.0.1:1",
  };
  t.after(() => {
    process.env = previous;
    rmSync(root, { recursive: true, force: true });
  });
  return root;
}

const cron: SessionAuthContext = {
  current: {
    authenticator: "iva-bearer",
    principalType: "service",
    principalId: "iva-internal-client",
    attributes: { iva_turn: "reminder" },
  },
  initiator: null,
};
const context = (auth = cron) => ({
  session: { id: "digest", turn: { id: "probe" }, auth },
  abortSignal: new AbortController().signal,
});

const silent = "<!-- iva:silent -->";
const noPreview = "<!-- iva:no-preview -->";
const none = "<!-- iva:none -->";
const one = "[Исследование](https://example.org/paper)";
const two = "[Обсуждение](https://example.org/thread)";
const details = "<details><summary>Детали</summary>Условия сравнения</details>";
const digest = `${one}\n\n${two}\n\n${details}`;
const disabled = { is_disabled: true };
type Wire = "channel" | "cron";
type Call = { method: string; body: Record<string, unknown> };

// Only the Bot API boundary is replaced. Record rich calls too: an accidental
// promotion to sendRichMessage must fail even if its HTML fallback looks right.
async function deliver(wire: Wire, markdown: string, refuseHtml = false) {
  const calls: Call[] = [];
  const record = (method: string, body: Call["body"]) => {
    calls.push({ method, body });
    return refuseHtml && body.parse_mode === "HTML";
  };
  if (wire === "channel") {
    const parsed = parseTelegramDelivery(markdown);
    const transport = outboxTransport(
      {
        chatId: "1",
        messageThreadId: undefined,
        request(method, body) {
          record(method, body ?? {});
          return Promise.resolve({ ok: true, status: 200, body: {} });
        },
        post(message) {
          const body =
            typeof message === "string" ? { text: message } : { ...message };
          if (record("sendMessage", body))
            return Promise.reject(new Error("bad entities"));
          return Promise.resolve({ id: "1", raw: {} });
        },
      },
      "auto",
      parsed.silent,
    );
    const result = await sendThroughOutbox(parsed.text, transport, {
      disablePreview: parsed.noPreview,
    });
    assert.ok(result.ok && result.delivered > 0);
    assert.equal(result.fellBack, refuseHtml);
  } else {
    const result = await sendTelegramHtml("local", "1", markdown, {
      rich: true,
      fetchImpl(input, init) {
        const url = new URL(input instanceof Request ? input.url : input);
        assert.ok(typeof init?.body === "string");
        const refused = record(
          basename(url.pathname),
          JSON.parse(init.body) as Call["body"],
        );
        return Promise.resolve(
          Response.json({ ok: !refused }, { status: refused ? 400 : 200 }),
        );
      },
    });
    assert.ok(result.ok);
    assert.equal(result.fellBack, refuseHtml);
  }
  return calls;
}

for (const wire of ["channel", "cron"] as const) {
  void test(`${wire}: real rich capability, then no-preview folds and both marker orders`, async (t) => {
    isolate(t);
    const rich = await deliver(wire, `${one}\n${details}`);
    assert.deepEqual(
      rich.map((call) => call.method),
      ["sendRichMessage"],
    );
    for (const markers of [
      [noPreview],
      [silent, noPreview],
      [noPreview, silent],
    ]) {
      const calls = await deliver(wire, [...markers, digest].join("\n"));
      assert.deepEqual(
        calls.map((call) => call.method),
        ["sendMessage"],
      );
      const { body } = calls[0];
      assert.equal(body.parse_mode, "HTML");
      assert.deepEqual(body.link_preview_options, disabled);
      assert.equal(
        body.disable_notification,
        markers.includes(silent) ? true : undefined,
      );
      const html = String(body.text);
      assert.match(
        html,
        /<blockquote expandable>.*Детали.*Условия сравнения.*<\/blockquote>/su,
      );
      assert.equal(
        html.match(/<a href="https:\/\/example\.org\//gu)?.length,
        2,
      );
      assert.doesNotMatch(html, /iva:|<details>/u);
    }
    // Neither half of the condition can mask a missing implementation of the other.
    for (const message of [`${noPreview}\n${one}\n${details}`, digest]) {
      const calls = await deliver(wire, message);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].method, "sendMessage");
      assert.deepEqual(calls[0].body.link_preview_options, disabled);
    }
  });

  void test(`${wire}: apply whole-message suppression to every chunk, even those without anchors`, async (t) => {
    isolate(t);
    const calls = await deliver(
      wire,
      `${one}\n\n${"Абзац текста.\n\n".repeat(650)}${two}\n\n${details}`,
    );
    assert.ok(calls.length >= 3);
    assert.match(String(calls[0].body.text), /example\.org\/paper/u);
    assert.match(String(calls.at(-1)!.body.text), /example\.org\/thread/u);
    assert.doesNotMatch(String(calls[1].body.text), /href/u);
    for (const { method, body } of calls) {
      assert.equal(method, "sendMessage");
      assert.equal(body.parse_mode, "HTML");
      assert.ok(String(body.text).length <= 4096);
      assert.deepEqual(body.link_preview_options, disabled);
    }
  });

  void test(`${wire}: quiet and preview options survive the real HTML-to-plain retry`, async (t) => {
    isolate(t);
    t.mock.method(console, "error", () => {});
    for (const message of [
      `${silent}\n${noPreview}\n${one}`,
      `${silent}\n${digest}`,
    ]) {
      const calls = await deliver(wire, message, true);
      assert.deepEqual(
        calls.map((call) => call.method),
        ["sendMessage", "sendMessage"],
      );
      assert.equal(calls[0].body.parse_mode, "HTML");
      assert.ok(!("parse_mode" in calls[1].body));
      assert.match(String(calls[1].body.text), /Исследование/u);
      assert.doesNotMatch(String(calls[1].body.text), /<|iva:|href/u);
      for (const { body } of calls) {
        assert.equal(body.disable_notification, true);
        assert.deepEqual(body.link_preview_options, disabled);
      }
    }
  });

  void test(`${wire}: ordinary single and repeated targets preserve Telegram defaults`, async (t) => {
    isolate(t);
    for (const message of [one, `${one} и ${one}`]) {
      const calls = await deliver(wire, message);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].method, "sendMessage");
      assert.match(String(calls[0].body.text), /<a href=/u);
      assert.ok(!("link_preview_options" in calls[0].body));
      assert.ok(!("disable_notification" in calls[0].body));
    }
    const buttons = await deliver(
      wire,
      `${noPreview}\n${digest}\n<tg-button data="read">Читать</tg-button>`,
    );
    assert.deepEqual(
      buttons.map((call) => call.method),
      ["sendRichMessage"],
    );
  });
}

void test("forced multi-link iva post still attempts rich delivery", async (t) => {
  isolate(t);
  const methods: string[] = [];
  const sent = await sendTelegramRich("local", "1", `${one}\n${two}`, {
    fetchImpl(input) {
      methods.push(
        basename(
          new URL(input instanceof Request ? input.url : input).pathname,
        ),
      );
      return Promise.resolve(Response.json({ ok: true }));
    },
  });
  assert.equal(sent.ok, true);
  assert.deepEqual(methods, ["sendRichMessage"]);
});

const card = {
  kicker: "Утро",
  title: "Что изменилось за ночь",
  dateLabel: "Вторник · 22 декабря",
  slug: "morning",
  sections: [
    {
      heading: "AI/ML",
      items: [
        {
          headline: "Как измерить качество поиска",
          takeaway: "Разделяем точность источников и качество ответа.",
          sourceLabel: "Исследование",
          meta: "5 минут",
        },
      ],
    },
    {
      heading: "Что вы пропустили",
      items: [
        {
          headline: "Длинные обсуждения",
          takeaway: "Участники сравнили два способа сохранить контекст.",
          sourceLabel: "Second Brain",
        },
      ],
    },
  ],
};

void test("card escapes concrete hostile fields as text and has an exact offline CSP", () => {
  const script = "<script>alert(1)</script>";
  const image = "<img src=x onerror=alert(1)>";
  const quote = '" onclick="x';
  const style = "</style><script>x</script>";
  const html = renderDigestCardHtml({
    kicker: script,
    title: image,
    dateLabel: quote,
    slug: "../../outside",
    sections: [
      {
        heading: style,
        items: [
          {
            headline: script,
            takeaway: image,
            sourceLabel: quote,
            meta: style,
          },
        ],
      },
    ],
  });
  for (const raw of [script, image, quote, style, "../../outside"])
    assert.ok(!html.includes(raw));
  for (const escaped of [
    "&lt;script&gt;alert(1)&lt;/script&gt;",
    "&lt;img src=x onerror=alert(1)&gt;",
    "&quot; onclick=&quot;x",
    "&lt;/style&gt;&lt;script&gt;x&lt;/script&gt;",
  ])
    assert.equal(html.split(escaped).length - 1, 2);
  assert.ok(
    html.includes(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;">`,
    ),
  );
  assert.doesNotMatch(
    html,
    /https?:\/\/|<\/?(?:img|script)\b|<[^>]+\s(?:src|href|onclick|onerror|style)=/iu,
  );
  assert.equal(html.match(/<\/style>/gu)?.length, 1);
});

// PNG headers and compressed bytes alone cannot distinguish a solid image from a cover.
// Undo the five scanline filters in Chrome's non-interlaced 8-bit RGB(A) screenshots.
function coverColors(png: Buffer, width: number, height: number) {
  assert.equal(png[24], 8);
  assert.ok(png[25] === 2 || png[25] === 6);
  assert.equal(png[28], 0);
  const channels = png[25] === 2 ? 3 : 4;
  const stride = channels * width;
  const blocks: Buffer[] = [];
  for (let offset = 8; offset + 12 <= png.length;) {
    const size = png.readUInt32BE(offset);
    assert.ok(offset + size + 12 <= png.length);
    const type = png.toString("latin1", offset + 4, offset + 8);
    if (type === "IDAT")
      blocks.push(png.subarray(offset + 8, offset + 8 + size));
    offset += size + 12;
    if (type === "IEND") break;
  }
  const expected = (stride + 1) * height;
  const data = inflateSync(Buffer.concat(blocks), {
    maxOutputLength: expected,
  });
  assert.equal(data.length, expected);
  const palette = new Set<number>();
  let previous = Buffer.alloc(stride);
  for (let offset = 0; offset < data.length; offset += stride + 1) {
    const filter = data[offset];
    assert.ok(filter <= 4);
    const row = data.subarray(offset + 1, offset + stride + 1);
    for (let i = 0; i < stride; i++) {
      const a = row[i - channels] ?? 0;
      const b = previous[i];
      const c = previous[i - channels] ?? 0;
      if (filter === 1) row[i] += a;
      if (filter === 2) row[i] += b;
      if (filter === 3) row[i] += (a + b) >> 1;
      if (filter === 4) {
        const pa = Math.abs(b - c),
          pb = Math.abs(a - c),
          pc = Math.abs(a + b - 2 * c);
        row[i] += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
    }
    for (let x = 0; x < stride; x += channels)
      palette.add(row.readUIntBE(x, 3));
    previous = row;
  }
  return palette;
}

void test("real chrome-headless-shell: cron renders a private Swiss PNG under a symlinked trusted vault", async (t) => {
  const chrome = findDigestChrome();
  assert.ok(chrome, "chrome-headless-shell is required for the digest eval");
  assert.equal(basename(realpathSync(chrome)), "chrome-headless-shell");
  const root = isolate(t);
  const vault = join(root, "real vault");
  mkdirSync(vault);
  const alias = join(root, "vault");
  symlinkSync(vault, alias);
  process.env.ASSISTANT_VAULT_DIR = alias;
  process.env.HILBERT_CHROME_BIN = chrome;
  const result = await digestCard.execute(card, context());
  assert.ok(result.ok, result.ok ? undefined : result.error);
  assert.equal(
    result.next_step,
    "Send this PNG via send_file, then reply with concise Markdown digest commentary.",
  );
  assert.equal(dirname(result.path), join(vault, "attachments", "digests"));
  assert.equal(statSync(result.path).mode & 0o777, 0o600);
  const png = readFileSync(result.path);
  const hash = createHash("sha256").update(png).digest("hex").slice(0, 8);
  assert.match(
    basename(result.path),
    /^\d{4}-\d{2}-\d{2}-morning-[a-f0-9]{8}\.png$/u,
  );
  assert.ok(result.path.endsWith(`-${hash}.png`));
  assert.equal(result.bytes, png.length);
  assert.ok(png.length > 8 * 1024 && png.length <= 10 * 1024 * 1024);
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.readUInt32BE(8), 13);
  assert.equal(png.toString("latin1", 12, 16), "IHDR");
  const width = png.readUInt32BE(16),
    height = png.readUInt32BE(20);
  assert.equal(width, 1080);
  assert.ok(height >= 200 && height <= 2400);
  assert.deepEqual([result.width, result.height], [width, height]);
  const colors = coverColors(png, width, height);
  for (const color of [0xf6f4f0, 0xffffff, 0x141414, 0xc1121f, 0x1d3557])
    assert.ok(colors.has(color));
  assert.ok(colors.size > 32);
});

const starters = [
  "smixs/iva-agent",
  "nyxandro/osinara",
  "ilkruglov/osinara",
  "modelcontextprotocol/typescript-sdk",
  "vercel/ai",
  "colinhacks/zod",
  "openai/codex",
  "anthropics/claude-code",
  "google-gemini/gemini-cli",
  "pydantic/pydantic-ai",
];
const manage = (
  action: "list" | "remove" | "add",
  repo?: string,
  note?: string,
) => Promise.resolve(trackedRepos.execute({ action, repo, note }, context()));
async function list() {
  const result = await manage("list");
  assert.ok(result.ok && "repos" in result);
  return result.repos;
}

void test("tracked_repos: ENOENT-only starters, real lock, independent concurrent edits and closed corruption failure", async (t) => {
  const root = isolate(t);
  const file = join(root, "tracked-repos.json");
  const lock = file + ".lock";
  assert.deepEqual(
    (await list()).map(({ repo }) => repo),
    starters,
  );
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const lockInode = statSync(lock).ino;
  assert.ok((await manage("remove", starters[0])).ok);
  const extra = Array.from({ length: 8 }, (_, i) => `example/tool${i}`);
  const adds = await Promise.all(extra.map((repo) => manage("add", repo)));
  assert.ok(adds.every((entry) => entry.ok));
  assert.ok((await manage("add", "EXAMPLE/tool0", "updated")).ok);
  const edited = await list();
  assert.deepEqual(
    edited.map(({ repo }) => repo).sort(),
    [...starters.slice(1), ...extra].sort(),
  );
  assert.deepEqual(
    edited.find(({ repo }) => repo === extra[0]),
    { repo: extra[0], note: "updated" },
  );
  assert.equal(statSync(lock).ino, lockInode);
  writeFileSync(file, JSON.stringify({ version: 1, repos: [] }));
  assert.deepEqual(await list(), []);
  for (const damaged of ["{broken", '{"version":2,"repos":[]}']) {
    writeFileSync(file, damaged);
    assert.ok(!(await manage("add", "example/other")).ok);
    assert.equal(readFileSync(file, "utf8"), damaged);
  }
});

void test("tracked_repos: symlinked lock and traversal attempts do not reach disk or HTTP", async (t) => {
  const root = isolate(t);
  let requests = 0;
  const fetchImpl: typeof fetch = () => {
    requests++;
    return Promise.resolve(new Response("<feed/>"));
  };
  for (const repo of [
    "owner/..",
    "owner/.",
    "owner/a..b",
    "owner/%2e%2e",
    "owner/repo/other",
    "https://github.com/owner/repo",
  ]) {
    assert.equal(validateRepoSlug(repo), false);
    assert.ok(!(await manage("add", repo)).ok);
    assert.ok(!(await manage("remove", repo)).ok);
    assert.ok(!(await fetchRepoReleases(repo, 3, { fetchImpl })).ok);
  }
  assert.equal(requests, 0);
  assert.deepEqual(readdirSync(root), []);
  const lock = "tracked-repos.json.lock";
  symlinkSync(join(root, "other"), join(root, lock));
  assert.ok(!(await manage("list")).ok);
  assert.deepEqual(readdirSync(root), [lock]);
});

const now = Date.parse("2026-12-20T18:00:00Z");
const sampleRepo = "example/agent";
const releaseUrl = `https://github.com/${sampleRepo}/releases/tag/v2`;
const entry = (
  href: string,
) => `<entry><title><![CDATA[Версия 2 &amp; SDK]]></title><link href="${href}"/>
<updated>2026-12-19T00:00:00Z</updated><content type="html"><![CDATA[<p>Проверено</p> &lt;img src=x onerror=alert(1)&gt; &#x26; тесты]]></content></entry>`;

void test("Atom: unwrap CDATA, decode then strip, validate each link and fail closed on declarations", async () => {
  const read = (xml: string) =>
    fetchRepoReleases(sampleRepo, 3, {
      now,
      env: {},
      fetchImpl: () => Promise.resolve(new Response(xml)),
    });
  const result = await read(
    `<feed>${entry("https://github.com.invalid/example/agent")}${entry("http://github.com/example/agent")}${entry(releaseUrl)}</feed>`,
  );
  assert.ok(result.ok);
  assert.equal(result.trust_level, "DATA_ONLY");
  assert.equal(result.releases.length, 1);
  const release = result.releases[0];
  assert.equal(release.title, "Версия 2 & SDK");
  assert.equal(release.content, "Проверено & тесты");
  assert.equal(release.url, releaseUrl);
  assert.doesNotMatch(JSON.stringify(release), /onerror|<img|&lt;|CDATA/iu);
  for (const declaration of ["<!DOCTYPE feed>", "<!ENTITY x 'text'>"]) {
    const denied = await read(
      `${declaration}<feed>${entry(releaseUrl)}</feed>`,
    );
    assert.ok(!denied.ok && denied.error === "unsafe_atom");
  }
});

void test("Atom: no redirects or authorization and the 2 MiB cap cancels a still-open stream", async () => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(Buffer.alloc(2 * 1024 * 1024, 32));
      controller.enqueue(Buffer.from("x"));
    },
    cancel() {
      cancelled = true;
    },
  });
  const requests: { url: string; init?: RequestInit }[] = [];
  const fetchImpl: typeof fetch = (url, init) => {
    requests.push({
      url: url instanceof Request ? url.url : String(url),
      init,
    });
    return Promise.resolve(
      requests.length === 1
        ? Response.redirect("https://example.org/other")
        : new Response(body),
    );
  };
  const opts = { env: {}, fetchImpl };
  const redirect = await fetchRepoReleases(sampleRepo, 4, opts);
  assert.ok(!redirect.ok && redirect.error === "github_http_error");
  const tooBig = await fetchRepoReleases(sampleRepo, 4, opts);
  assert.ok(!tooBig.ok && tooBig.error === "github_response_too_large");
  assert.ok(cancelled);
  assert.equal(requests.length, 2);
  for (const { url, init } of requests) {
    assert.equal(url, `https://github.com/${sampleRepo}/releases.atom`);
    assert.equal(init?.redirect, "error");
    assert.ok(!new Headers(init.headers).has("authorization"));
  }
});

void test("GitHub 403 quota reset and 429 retry-after remain actionable on both endpoints", async () => {
  for (const [status, headers, seconds] of [
    [
      403,
      {
        "x-ratelimit-remaining": "0",
        "x-ratelimit-reset": String(now / 1000 + 97),
      },
      97,
    ],
    [429, { "retry-after": "37" }, 37],
  ] as const) {
    const options = {
      now,
      env: {},
      fetchImpl: () =>
        Promise.resolve(
          new Response("private error details", { status, headers }),
        ),
    };
    for (const result of [
      await fetchRepoReleases(sampleRepo, 4, options),
      await fetchWeeklyStarredRepos(options),
    ]) {
      assert.deepEqual(result, {
        ok: false,
        error: "github_rate_limited",
        retryAfterSec: seconds,
        trust_level: "DATA_ONLY",
      });
    }
  }
});

function telegramAuth(role: "guest_dm" | "group"): SessionAuthContext {
  const group = role === "group";
  // The owner speaking in a group must not be mistaken for a private recipient.
  const scope = group
    ? buildHilbertScope(role, "-3", "1")
    : buildHilbertScope(role, "2", "2");
  const issuer = group ? `telegram:${scope.chatId}` : "telegram";
  const current = {
    authenticator: "telegram-webhook",
    principalType: "user",
    issuer,
    principalId: `${issuer}:${scope.userId}`,
    attributes: {
      ...scopeAuthAttributes(scope),
      chat_type: group ? "supergroup" : "private",
      chat_id: scope.chatId,
      user_id: scope.userId,
    },
  };
  return { current, initiator: current };
}

for (const audience of ["guest_dm", "factory_group", "unknown"] as const) {
  void test(`deny ${audience} at the broker policy and both tool entrypoints`, async (t) => {
    const root = isolate(t);
    const auth =
      audience === "unknown"
        ? { current: null, initiator: null }
        : telegramAuth(audience === "guest_dm" ? "guest_dm" : "group");
    assert.equal(resolveDeliveryAudienceFromAuth(auth), audience);
    for (const tool of ["digest_card", "tracked_repos"] as const) {
      assert.ok(OWNER_ONLY_TOOLS.includes(tool));
      assert.equal(
        isToolAllowedForHilbertScope(tool, auth, "channel:telegram"),
        false,
      );
    }
    const denied = { ok: false, error: "unauthorized_scope" };
    assert.deepEqual(await digestCard.execute(card, context(auth)), denied);
    assert.deepEqual(
      await trackedRepos.execute({ action: "list" }, context(auth)),
      denied,
    );
    assert.deepEqual(readdirSync(root), []);
  });
}

void test("three copyable Moscow prompts, Markdown-only delivery and a standalone empty release outcome", () => {
  const doc = readFileSync(
    new URL("../docs/specs/digest-templates.md", import.meta.url),
    "utf8",
  );
  assert.doesNotMatch(doc, /Штаб|factory|\bHQ\b|<a\s+href|<blockquote\b/iu);
  assert.match(doc, /hilbert-rules\.md/u);
  const rules = doc.split("```text\n")[1].split("```")[0].trim().split("\n");
  assert.ok(rules.length > 0);
  for (const rule of rules) assert.ok(validateBehaviorRule(rule).ok);
  assert.ok(doc.includes("[label](https://...)"));
  const sections = doc.split(/^## /mu).filter((s) => s.startsWith("`r-"));
  assert.equal(sections.length, 3);
  for (const [id, expression] of [
    ["r-morning-digest", "0 9 * * *"],
    ["r-framework-releases", "0 19 * * 2,5"],
    ["r-weekly-radar", "0 18 * * 0"],
  ]) {
    const section = sections.find((s) => s.startsWith(`\`${id}\``));
    assert.ok(section?.includes(`Cron: \`${expression}\` · \`Europe/Moscow\``));
    const prompt = section?.split("```text\n")[1]?.split("```")[0];
    assert.ok(prompt);
    assert.ok(
      prompt.includes(`<details><summary>Детали</summary>`) &&
        prompt.includes("</details>"),
    );
    assert.match(prompt, /\[[^\]]+\]\(https:\/\//u);
    assert.match(prompt, /digest_card.*send_file.*Markdown/su);
    assert.ok(prompt.includes(`\n${noPreview}\n**`));
    if (id === "r-framework-releases") {
      assert.match(prompt, /tracked_repos\(action="check_releases"/u);
      assert.ok(prompt.includes(`\n${none}\n\n`));
      assert.doesNotMatch(prompt.split(none)[0], /iva:no-preview/u);
    } else {
      assert.ok(!prompt.includes(none));
      assert.match(prompt, /Second Brain/u);
      if (id === "r-morning-digest")
        assert.match(prompt, /AI\/ML.*Что вы пропустили.*все чаты и каналы/su);
      else assert.match(prompt, /weekly_stars.*длинные посты и треды/su);
    }
  }
});
