import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { archive, digest, platform, requireOK, spec } from "./release.ts";

process.umask(0o077);
platform();
const [id, destination, privateRepo] = process.argv.slice(2);
const source = resolve(import.meta.dirname, "../../.."),
  personal = resolve(privateRepo),
  out = resolve(destination);
requireOK(
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id) &&
    !out.startsWith(source + "/") &&
    !out.startsWith(personal + "/"),
  "use a new private output outside Git",
);
const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const shas = {
  hilbert_agent: git(source, "rev-parse", "HEAD"),
  personal_intel: git(personal, "rev-parse", "HEAD"),
};
mkdirSync(out, { mode: 0o700 });
const stage = mkdtempSync(join(out, ".build-")),
  root = join(stage, "runtime");
function checkout(cwd: string, sha: string, target: string, paths: string[]) {
  mkdirSync(target, { recursive: true });
  const file = join(stage, "source.tar");
  git(cwd, "archive", "--format=tar", "--output=" + file, sha, "--", ...paths);
  execFileSync("tar", ["-xf", file, "-C", target]);
}
try {
  checkout(source, shas.hilbert_agent, root, [
    ".npmrc",
    "agent",
    "apps",
    "assets",
    "bin",
    "ops/hilbert",
    "package.json",
    "package-lock.json",
    "packages",
    "prompts",
    "scripts",
    "services/hq-relay",
    "skills",
    "tsconfig.json",
    "vault-template",
    "update-compat.json",
  ]);
  const env = {
    ...process.env,
    PATH: dirname(process.execPath) + ":" + process.env.PATH,
  };
  for (const args of [["ci"], ["run", "build"]])
    execFileSync("npm", args, { cwd: root, env, stdio: "inherit" });
  copyFileSync(process.execPath, join(root, "bin/node"));
  requireOK(
    execFileSync("go", ["version"], { encoding: "utf8" }).includes(
      "go1.27.5 linux/amd64",
    ),
    "Go version",
  );
  for (const name of [
    "hilbert-hq-relay",
    "hilbert-vault-forward",
    "hilbert-vault-receive",
  ]) {
    const relay = name === "hilbert-hq-relay";
    execFileSync(
      "go",
      [
        "build",
        "-trimpath",
        "-o",
        join(root, "bin", name),
        relay ? "." : "./cmd/" + name,
      ],
      { cwd: join(root, relay ? "services/hq-relay" : "ops/hilbert/snapshot") },
    );
  }
  execFileSync(
    "cc",
    [
      "-static",
      "-O2",
      "-Wall",
      "-Werror",
      "ops/hilbert/sandbox/probe.c",
      "-o",
      "bin/hub-ro-probe",
    ],
    { cwd: root },
  );
  const priv = join(root, "private");
  checkout(personal, shas.personal_intel, priv, [
    "bin/sb-mcp.mjs",
    "lib/fts-readonly",
    ...[
      "agent/options",
      "agent/embed",
      "agent/rpc",
      "agent/http",
      "memory/policy",
      "memory/rerank",
      "memory/sanitize",
      "memory/vectors",
      "vault/store",
      "vault/vector-simd",
      "vault/vector-kernel",
      "vault/fence",
    ].map((p) => "src/" + p + ".mjs"),
  ]);
  const native = join(priv, "lib/fts-readonly");
  execFileSync(
    "cc",
    [
      "-shared",
      "-fPIC",
      "-O2",
      "-I",
      resolve(dirname(process.execPath), "../include/node"),
      "peercred.c",
      "-o",
      "peercred.node",
    ],
    { cwd: native },
  );
  rmSync(join(native, "peercred.c"));
  execFileSync(
    join(root, "bin/node"),
    ["private/bin/sb-mcp.mjs", "--fts-only", "--help"],
    { cwd: root, env: { HOME: stage } },
  );
  const lock = digest(join(root, "package-lock.json"));
  archive("pack", root, out, lock);
  writeFileSync(
    join(out, "unsigned.json"),
    JSON.stringify({
      schema_version: 1,
      release_id: id,
      spec_sha256: spec,
      node_version: process.version,
      abi_version: process.versions.modules,
      arch: "linux/amd64",
      source_shas: shas,
      lockfile_sha256: lock,
      artifacts: {
        "release.tar": digest(join(out, "release.tar")),
        "files.json": digest(join(out, "files.json")),
      },
    }),
  );
} finally {
  rmSync(stage, { recursive: true, force: true });
}
