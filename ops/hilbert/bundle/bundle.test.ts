import test from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readlinkSync,
  readFileSync,
  appendFileSync,
  truncateSync,
  statSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync } from "node:child_process";
import { readJSON, signedBytes, verifyRuntime, digest } from "./release.ts";

test("archive accepts ..foo but rejects parent traversal in relative link targets", () => {
  execFileSync("python3", ["-B", "-c", `
from archive import check
from tarfile import TarInfo, SYMTYPE

def check_link(target):
    entry = TarInfo('alias')
    entry.type = SYMTYPE
    entry.linkname = target
    check([entry], {'alias': ['link', target]})

check_link('..foo')
for target in ('..', '../escape', 'dir/../../escape'):
    try:
        check_link(target)
    except ValueError:
        continue
    raise AssertionError(target)
`], { cwd: import.meta.dirname });
});

test("real worker bundle: isolated signing, tamper, ABI/arch, offline install and verified rollback", (t) => {
  const temp = mkdtempSync(join(tmpdir(), "release-"));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const bundle = join(temp, "candidate"),
    dest = join(temp, "runtime"),
    key = join(temp, "key"),
    pin = join(temp, "pin");
  const pair = generateKeyPairSync("ed25519");
  writeFileSync(key, pair.privateKey.export({ format: "pem", type: "pkcs8" }), {
    mode: 0o600,
  });
  writeFileSync(pin, pair.publicKey.export({ format: "pem", type: "spki" }));
  function run(script: string, ...args: string[]) {
    return execFileSync(
      process.execPath,
      [join(import.meta.dirname, script + ".ts"), ...args],
      {
        stdio: "pipe",
        env:
          script === "build-bundle"
            ? process.env
            : { HOME: temp, PATH: "/usr/bin:/bin", npm_config_offline: "true" },
      },
    );
  }
  run(
    "build-bundle",
    "one",
    bundle,
    process.env.PERSONAL_INTEL_T12 ??
      resolve(import.meta.dirname, "../../../../personal-intel-t12"),
  );
  run("sign-release", bundle, key);
  const file = join(bundle, "manifest.json"),
    m = readJSON(file),
    tar = join(bundle, "release.tar");
  const install = () => run("verify-and-install", bundle, dest, pin);
  const publish = (changes: object) => {
    const data = { ...m, ...changes };
    data.signature = sign(null, signedBytes(data), pair.privateKey).toString(
      "base64",
    );
    writeFileSync(file, JSON.stringify(data));
  };
  const size = statSync(tar).size;
  appendFileSync(tar, "tamper");
  assert.throws(install, /digest/);
  truncateSync(tar, size);
  writeFileSync(file, JSON.stringify({ ...m, release_id: "modified" }));
  assert.throws(install, /signature/);
  for (const bad of [
    { abi_version: "138" },
    { arch: "linux/arm64" },
    { unknown: 1 },
  ]) {
    publish(bad);
    assert.throws(install);
  }
  const index = join(bundle, "files.json"),
    bytes = readFileSync(index),
    entries = readJSON(index);
  entries["bin/node"][1] = "0".repeat(64);
  writeFileSync(index, JSON.stringify(entries));
  publish({ artifacts: { ...m.artifacts, "files.json": digest(index) } });
  assert.throws(install, /inconsistent/);
  writeFileSync(index, bytes);
  publish({});
  install();
  const current = join(dest, "current");
  assert.equal(readlinkSync(current), "releases/one/runtime");
  assert.equal(
    execFileSync(join(current, "bin/node"), ["-v"], {
      encoding: "utf8",
    }).trim(),
    process.version,
  );
  const token = join(temp, "reload.token");
  writeFileSync(token, "r".repeat(32), { mode: 0o600 });
  execFileSync(
    join(current, "bin/node"),
    [
      "private/bin/sb-mcp.mjs",
      "--fts-only",
      "--project",
      "shared",
      "--reload-token-file",
      token,
    ],
    {
      cwd: current,
      input: "",
      stdio: "pipe",
      timeout: 10000,
      env: { HOME: temp, XDG_RUNTIME_DIR: temp, SB_PROJECTS: "shared" },
    },
  );
  verifyRuntime(current, join(dest, "releases/one"), pin);
  publish({ release_id: "two" });
  install();
  assert.equal(readlinkSync(current), "releases/two/runtime");
  run("verify-and-install", "--rollback", dest, pin);
  assert.equal(readlinkSync(current), "releases/one/runtime");
  assert.equal(readlinkSync(join(dest, "previous")), "releases/two/runtime");
});
