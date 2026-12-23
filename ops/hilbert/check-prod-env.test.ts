import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const script = join(import.meta.dirname, "check-prod-env.sh");

function fixture() {
  const home = mkdtempSync(join(tmpdir(), "hilbert-check-env-"));
  const config = join(home, ".config/hilbert-prod");
  const tokens = join(home, ".config/hilbert-v4");
  for (const dir of [config, tokens, join(home, ".local/bin")]) mkdirSync(dir, { recursive: true });
  for (const name of ["hq-relay-ro", "hq-relay", "sb-mcp", "tg-delivery"])
    writeFileSync(join(tokens, name + ".token"), name, { mode: 0o600 });
  const delivery = join(tokens, "tg-delivery.token");
  const base = [
    "HILBERT_PRIMARY_BOT_ID=1",
    "OWNER_USER_ID=1",
    "TELEGRAM_ALLOWED_USER_IDS=1",
    "ASSISTANT_BEARER=test",
    "TELEGRAM_WEBHOOK_SECRET_TOKEN=test",
    "MODEL_PROVIDER=opencode",
    "OPENCODE_MODEL=deepseek-v4.1-flash",
    "OPENCODE_API_KEY=test",
    `SECOND_BRAIN_MCP_TOKEN_FILE=${join(tokens, "sb-mcp.token")}`,
    "SECOND_BRAIN_MCP_URL=http://127.0.0.1:18743/mcp",
    "HQ_RELAY_URL=http://127.0.0.1:18742",
  ].join("\n");
  const core = join(config, "hilbert.env");
  const poll = join(config, "poll.env");
  writeFileSync(
    poll,
    [
      "TELEGRAM_BOT_TOKEN=1:fixture",
      "HILBERT_PRIMARY_BOT_ID=1",
      "OWNER_USER_ID=1",
      "TELEGRAM_ALLOWED_USER_IDS=1",
      "ASSISTANT_BEARER=test",
      "TELEGRAM_WEBHOOK_SECRET_TOKEN=test",
    ].join("\n") + "\n",
    { mode: 0o600 },
  );
  const writeCore = (extra: string[] = [], replace: Record<string, string | null> = {}) => {
    const lines = base.split("\n").filter((line) => {
      const key = line.slice(0, line.indexOf("="));
      return !(key in replace);
    });
    for (const [key, value] of Object.entries(replace))
      if (value !== null) lines.push(`${key}=${value}`);
    lines.push(...extra);
    writeFileSync(core, lines.join("\n") + "\n", { mode: 0o600 });
  };
  const check = (mode: string) =>
    spawnSync(script, [mode], {
      env: { HOME: home, PATH: process.env.PATH, HILBERT_TELEGRAM_DELIVERY_TOKEN_FILE: delivery },
      encoding: "utf8",
    });
  return {
    home,
    core,
    poll,
    writeCore,
    check,
    cleanup: () => rmSync(home, { recursive: true, force: true }),
  };
}

test("hub-mode permits optional THINKING_EFFORT and safe HELPER_MODEL", (t) => {
  const f = fixture();
  t.after(f.cleanup);
  f.writeCore();
  assert.equal(f.check("--hub-mode").status, 0);
  assert.equal(f.check("--hub-poll").status, 0);
  for (const effort of ["", "minimal", "low", "medium", "high", "xhigh", "max"]) {
    f.writeCore([`THINKING_EFFORT=${effort}`]);
    assert.equal(f.check("--hub-mode").status, 0, `effort ${effort}`);
  }
  for (const helper of ["", "deepseek-v4.1-flash", "gpt-6.3-astra", "opencode-go/kimi-k3", "vendor/model:tag_1"]) {
    f.writeCore([`HELPER_MODEL=${helper}`]);
    assert.equal(f.check("--hub-mode").status, 0, `helper ${helper}`);
  }
});

test("hub-mode rejects banned deepseek-v4-pro in OPENCODE_MODEL and HELPER_MODEL", (t) => {
  const f = fixture();
  t.after(f.cleanup);
  for (const banned of ["deepseek-v4-pro", "opencode-go/deepseek-v4-pro", "DeepSeek-V4-Pro", "opencode-go/DeepSeek-V4-Pro"]) {
    f.writeCore([], { OPENCODE_MODEL: banned });
    assert.notEqual(f.check("--hub-mode").status, 0, `active ${banned}`);
    f.writeCore([`HELPER_MODEL=${banned}`]);
    assert.notEqual(f.check("--hub-mode").status, 0, `helper ${banned}`);
  }
  // An inactive OPENCODE_MODEL is still rejected while provider is custom.
  f.writeCore([], {
    MODEL_PROVIDER: "custom",
    CUSTOM_MODEL: "safe-model",
    CUSTOM_BASE_URL: "https://api.example.com/v1",
    CUSTOM_API_KEY: "key",
    OPENCODE_MODEL: "opencode-go/deepseek-v4-pro",
  });
  assert.notEqual(f.check("--hub-mode").status, 0);
});

test("hub-mode rejects invalid optional THINKING_EFFORT and HELPER_MODEL", (t) => {
  const f = fixture();
  t.after(f.cleanup);
  for (const effort of ["extreme", "HIGH", "high.", "0", "minimal,high"]) {
    f.writeCore([`THINKING_EFFORT=${effort}`]);
    assert.notEqual(f.check("--hub-mode").status, 0, `effort ${effort}`);
  }
  for (const helper of ["bad,model", "bad+model", "bad@model", "a".repeat(129), "has space"])
  {
    f.writeCore([`HELPER_MODEL=${helper}`]);
    assert.notEqual(f.check("--hub-mode").status, 0, `helper ${helper}`);
  }
});

test("hub-poll still forbids model/provider keys in poll.env", (t) => {
  const f = fixture();
  t.after(f.cleanup);
  f.writeCore();
  assert.equal(f.check("--hub-poll").status, 0);
  writeFileSync(
    f.poll,
    [
      "TELEGRAM_BOT_TOKEN=1:fixture",
      "HILBERT_PRIMARY_BOT_ID=1",
      "OWNER_USER_ID=1",
      "TELEGRAM_ALLOWED_USER_IDS=1",
      "ASSISTANT_BEARER=test",
      "TELEGRAM_WEBHOOK_SECRET_TOKEN=test",
      "MODEL_PROVIDER=opencode",
    ].join("\n") + "\n",
    { mode: 0o600 },
  );
  assert.notEqual(f.check("--hub-poll").status, 0);
});
