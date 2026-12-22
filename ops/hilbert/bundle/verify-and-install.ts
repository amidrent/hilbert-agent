import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  renameSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { join, resolve } from "node:path";
import {
  archive,
  artifacts,
  manifest,
  requireOK,
  verifyRuntime,
} from "./release.ts";

process.umask(0o077);
const [input, destination, key] = process.argv.slice(2);
const root = resolve(destination),
  releases = join(root, "releases");
mkdirSync(releases, { recursive: true });
for (const path of [root, releases]) {
  const s = lstatSync(path);
  requireOK(
    s.isDirectory() && s.uid === process.getuid!() && !(s.mode & 0o022),
    "unsafe release root",
  );
}
const lock = join(root, ".install-lock");
mkdirSync(lock);
function link(name: string) {
  const target = readlinkSync(join(root, name));
  requireOK(
    /^releases\/[\w-][\w.-]{0,79}\/runtime$/.test(target),
    "unexpected pointer",
  );
  return target;
}
function publish(name: string, target: string) {
  symlinkSync(target, join(lock, name));
  renameSync(join(lock, name), join(root, name));
}
try {
  let target: string;
  if (input === "--rollback") {
    target = link("previous");
    const path = join(root, target);
    const m = verifyRuntime(path, join(path, ".."), key);
    requireOK(
      target === `releases/${m.release_id}/runtime`,
      "wrong rollback release",
    );
  } else {
    const stage = mkdtempSync(join(lock, "candidate-")),
      runtime = join(stage, "runtime");
    for (const name of ["manifest.json", "files.json", "release.tar"])
      copyFileSync(join(input, name), join(stage, name));
    const m = manifest(stage, key);
    artifacts(stage, m);
    mkdirSync(runtime);
    archive("install", runtime, stage, m.lockfile_sha256);
    const node = join(runtime, "bin/node");
    const opts = {
      cwd: runtime,
      env: { HOME: lock },
      encoding: "utf8" as const,
      timeout: 10000,
    };
    requireOK(
      execFileSync(
        node,
        ["-p", 'process.version+":"+process.versions.modules'],
        opts,
      ).trim() === `${m.node_version}:${m.abi_version}`,
      "bundled ABI",
    );
    execFileSync(
      node,
      ["private/bin/sb-mcp.mjs", "--fts-only", "--help"],
      opts,
    );
    rmSync(join(stage, "release.tar"));
    const final = join(releases, m.release_id);
    requireOK(!existsSync(final), "release already exists");
    renameSync(stage, final);
    target = `releases/${m.release_id}/runtime`;
  }
  if (lstatSync(join(root, "current"), { throwIfNoEntry: false }))
    publish("previous", link("current"));
  publish("current", target);
} finally {
  rmSync(lock, { recursive: true, force: true });
}
