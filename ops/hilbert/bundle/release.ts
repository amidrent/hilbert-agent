import {
  createHash,
  createPublicKey,
  type KeyObject,
  verify,
} from "node:crypto";
import {
  closeSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
} from "node:fs";
import { join } from "node:path";
import { execFileSync } from "node:child_process";

export const spec =
  "07b81ee6884fdfdf64d0209a969229458cea25b0e7ec7cbf0317e7e3d3d6c471";
export const readJSON = (file: string) =>
  JSON.parse(readFileSync(file, "utf8"));
const schema = readJSON(
  join(import.meta.dirname, "../release-manifest.schema.json"),
);
export function requireOK(ok: unknown, reason: string): asserts ok {
  if (!ok) throw Error(reason);
}
export function digest(path: string) {
  const hash = createHash("sha256"),
    buf = Buffer.alloc(256 * 1024),
    fd = openSync(path, "r");
  try {
    for (;;) {
      const n = readSync(fd, buf);
      if (!n) return hash.digest("hex");
      hash.update(buf.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
}
export function keyId(pub: KeyObject) {
  requireOK(
    pub.asymmetricKeyType === "ed25519" && pub.type === "public",
    "release key",
  );
  return createHash("sha256")
    .update(pub.export({ format: "der", type: "spki" }))
    .digest("hex");
}
// Only the fixed schema's closed objects, constants and string patterns are supported.
function validate(value: any, rule: any = schema, name = "manifest") {
  if (rule.$ref)
    return validate(value, schema.$defs[rule.$ref.split("/").at(-1)], name);
  if ("const" in rule) requireOK(value === rule.const, name);
  else if (rule.type === "string")
    requireOK(
      typeof value === "string" && new RegExp(rule.pattern).test(value),
      name,
    );
  else {
    requireOK(
      rule.type === "object" &&
        value &&
        typeof value === "object" &&
        !Array.isArray(value) &&
        Object.keys(value).length === rule.required.length,
      name,
    );
    for (const k of rule.required) validate(value[k], rule.properties[k], k);
  }
}
export function platform() {
  requireOK(
    process.platform === "linux" &&
      process.arch === "x64" &&
      process.versions.node.startsWith("24.") &&
      process.versions.modules === "137",
    "unsupported host",
  );
}
export function signedBytes({ signature: _, ...body }: any) {
  return Buffer.from(
    "hilbert-release-v1\n" +
      JSON.stringify(body, (_k, v) =>
        v && typeof v === "object"
          ? Object.fromEntries(
              Object.keys(v)
                .sort()
                .map((k) => [k, v[k]]),
            )
          : v,
      ),
  );
}
export function manifest(dir: string, pinnedKey: string) {
  const m = readJSON(join(dir, "manifest.json"));
  platform();
  validate(m);
  const pub = createPublicKey(readFileSync(pinnedKey));
  requireOK(
    m.spec_sha256 === spec &&
      m.key_id === keyId(pub) &&
      verify(null, signedBytes(m), pub, Buffer.from(m.signature, "base64")),
    "invalid release signature or pin",
  );
  return m;
}
export function artifacts(dir: string, m: any, tar = true) {
  for (const file of tar ? ["files.json", "release.tar"] : ["files.json"]) {
    const path = join(dir, file);
    requireOK(
      lstatSync(path).isFile() && digest(path) === m.artifacts[file],
      `digest: ${file}`,
    );
  }
}
export function archive(
  action: "pack" | "check" | "install",
  root: string,
  dir: string,
  lock: string,
) {
  execFileSync(
    "/usr/bin/python3",
    ["-I", join(import.meta.dirname, "archive.py"), action, root, dir, lock],
    { env: { PATH: "/usr/bin:/bin" } },
  );
}
export function verifyRuntime(root: string, dir: string, key: string) {
  const m = manifest(dir, key);
  artifacts(dir, m, false);
  archive("check", root, dir, m.lockfile_sha256);
  return m;
}
