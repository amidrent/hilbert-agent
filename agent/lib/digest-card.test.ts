import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import {
  DigestCardInput,
  renderDigestCardHtml,
  renderDigestCardPng,
} from "./digest-card.ts";

const story = {
  headline: "Коротко",
  takeaway: "Что изменилось",
  sourceLabel: "Источник",
  meta: "2 мин",
};
const section = { heading: "Сегодня", items: [story] };
const card = {
  kicker: "Утро",
  title: "Итоги",
  dateLabel: "Вторник",
  sections: [section],
};

function fixture(t: TestContext) {
  const vaultDir = mkdtempSync(join(tmpdir(), "digest-test-"));
  t.after(() => rmSync(vaultDir, { recursive: true, force: true }));
  const chromeBin = join(vaultDir, "test chrome");
  const report = join(vaultDir, "launch.json");
  const launch = (body: string) => {
    writeFileSync(
      chromeBin,
      `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
const out = args.find(a => a.startsWith('--screenshot=')).split('=')[1];
const html = new URL(args.at(-1));
const mode = path => fs.statSync(path).mode & 0o777;
fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify({
  dir: process.cwd(), args, keys: Object.keys(process.env).sort(), lang: process.env.LANG,
  isolated: process.env.TMPDIR === process.cwd() && process.env.HOME === process.cwd() + '/home',
  modes: [mode(process.cwd()), mode(html)],
}));
${body}\n`,
      { mode: 0o700 },
    );
  };
  return { vaultDir, chromeBin, report, launch };
}

void test("card schema bounds both levels and disallows extra fields or unsafe file slugs", () => {
  for (const patch of [
    { kicker: " " },
    { kicker: "x".repeat(41) },
    { title: "x".repeat(91) },
    { dateLabel: "x".repeat(41) },
    { send: true },
    { sections: [] },
    { sections: Array(5).fill(section) },
    { sections: [{ ...section, heading: "x".repeat(51) }] },
    { sections: [{ ...section, items: [] }] },
    { sections: [{ ...section, items: Array(6).fill(story) }] },
  ])
    assert.equal(
      DigestCardInput.safeParse({ ...card, ...patch }).success,
      false,
    );
  for (const patch of [
    { headline: "x".repeat(121) },
    { takeaway: "x".repeat(161) },
    { sourceLabel: "x".repeat(41) },
    { meta: "x".repeat(31) },
    { href: "test" },
  ]) {
    assert.throws(() =>
      renderDigestCardHtml({
        ...card,
        sections: [{ ...section, items: [{ ...story, ...patch }] }],
      }),
    );
  }
  for (const slug of ["../outside", "-news", "", "x".repeat(41)]) {
    assert.equal(DigestCardInput.parse({ ...card, slug }).slug, "digest");
  }
  assert.equal(DigestCardInput.parse({ ...card, slug: "am-1" }).slug, "am-1");
});

void test("all visible fields stay escaped text, never executable markup or CSS", () => {
  const x = `</style><script>"'&</script>`;
  const html = renderDigestCardHtml({
    kicker: x,
    title: x,
    dateLabel: x,
    sections: [
      {
        heading: x,
        items: [
          { headline: x, takeaway: x, sourceLabel: x, meta: "<img onerror=x>" },
        ],
      },
    ],
  });
  assert.equal(
    html.split("&lt;/style&gt;&lt;script&gt;&quot;&#39;&amp;&lt;/script&gt;")
      .length - 1,
    7,
  );
  assert.match(html, /&lt;img onerror=x&gt;/u);
  assert.doesNotMatch(html, /<script|<img|https?:\/\/|\s(?:src|href|style)=/iu);
  for (const token of [
    "#F6F4F0",
    "#FFFFFF",
    "#141414",
    "#C1121F",
    "#1D3557",
    "Clear Sans",
    "DejaVu Sans Mono",
  ])
    assert.ok(html.includes(token));
});

void test("Chrome runs offline with private files, a scrubbed env and bounded viewport; rejects bad IHDR", async (t) => {
  const { vaultDir, chromeBin, report, launch } = fixture(t);
  launch(`const data = Buffer.alloc(1024);
    Buffer.from('89504e470d0a1a0a0000000d49484452','hex').copy(data);
    data.writeUInt32BE(1079, 16); data.writeUInt32BE(640,20); fs.writeFileSync(out, data);`);
  const large = {
    ...card,
    sections: Array(4).fill({ ...section, items: Array(5).fill(story) }),
  };
  for (const [input, height] of [
    [card, 640],
    [large, 2400],
  ] as const) {
    assert.deepEqual(
      await renderDigestCardPng(input, { chromeBin, vaultDir }),
      { ok: false, error: "invalid_png" },
    );
    const log = JSON.parse(readFileSync(report, "utf8")) as {
      dir: string;
      args: string[];
      keys: string[];
      lang: string;
      isolated: boolean;
      modes: number[];
    };
    assert.deepEqual(log.keys, ["HOME", "LANG", "PATH", "TMPDIR"]);
    assert.equal(log.lang, "C.UTF-8");
    assert.ok(log.isolated);
    assert.deepEqual(log.modes, [0o700, 0o600]);
    assert.equal(new URL(log.args.at(-1)!).protocol, "file:");
    for (const flag of [
      `--window-size=1080,${height}`,
      "--blink-settings=scriptEnabled=false",
      "--disable-background-networking",
      "--host-resolver-rules=MAP * ~NOTFOUND",
      "--virtual-time-budget=2000",
      `--user-data-dir=${log.dir}/profile`,
      `--screenshot=${log.dir}/out.png`,
    ])
      assert.ok(log.args.includes(flag));
    assert.equal(existsSync(log.dir), false);
    assert.equal(existsSync(join(vaultDir, "attachments")), false);
  }
});

void test("missing Chrome and unsafe PNG outputs never publish a file", async (t) => {
  const { vaultDir, chromeBin, launch } = fixture(t);
  const alias = join(vaultDir, "alias");
  symlinkSync(vaultDir, alias);
  const render = () =>
    renderDigestCardPng(card, { chromeBin, vaultDir: alias });
  assert.equal((await render()).ok, false);
  for (const body of [
    "fs.writeFileSync(out, Buffer.alloc(1023))",
    "fs.writeFileSync(out, Buffer.alloc(2048))",
    "fs.symlinkSync('card.html',out)",
    "fs.writeFileSync(out,''); fs.truncateSync(out, 10*1024*1024+1)",
  ]) {
    launch(body);
    assert.equal((await render()).ok, false);
  }
  assert.ok(!readdirSync(vaultDir).includes("attachments"));
});

void test("abort kills a detached renderer even if it ignores SIGTERM and cleans its profile", async (t) => {
  const { vaultDir, chromeBin, report, launch } = fixture(t);
  launch(`process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);`);
  const controller = new AbortController();
  const result = renderDigestCardPng(card, {
    chromeBin,
    vaultDir,
    signal: controller.signal,
  });
  try {
    for (let i = 0; i < 200 && !existsSync(report); i++) await wait(10);
    assert.ok(existsSync(report));
  } finally {
    controller.abort();
  }
  assert.deepEqual(await result, { ok: false, error: "aborted" });
  const { dir } = JSON.parse(readFileSync(report, "utf8")) as { dir: string };
  assert.ok(!existsSync(dir));
  assert.deepEqual(
    await renderDigestCardPng(card, {
      chromeBin,
      vaultDir,
      signal: controller.signal,
    }),
    { ok: false, error: "aborted" },
  );
});
