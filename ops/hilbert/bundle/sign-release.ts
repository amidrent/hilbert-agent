import { createPrivateKey, createPublicKey, sign } from "node:crypto";
import { lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  artifacts,
  keyId,
  readJSON,
  requireOK,
  signedBytes,
  spec,
} from "./release.ts";

// Isolated signer: never executes, imports or extracts a candidate artifact.
const [dir, keyFile] = process.argv.slice(2);
const st = lstatSync(keyFile);
requireOK(
  st.isFile() && st.uid === process.getuid!() && !(st.mode & 0o077),
  "unsafe signing key",
);
const m = readJSON(join(dir, "unsigned.json"));
requireOK(m.spec_sha256 === spec && !("signature" in m), "unexpected release");
artifacts(dir, m);
const key = createPrivateKey(readFileSync(keyFile));
m.key_id = keyId(createPublicKey(key));
m.signature = sign(null, signedBytes(m), key).toString("base64");
writeFileSync(join(dir, "manifest.json"), JSON.stringify(m), {
  flag: "wx",
  mode: 0o600,
});
