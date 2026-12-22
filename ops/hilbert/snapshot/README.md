# T13 · shared Second Brain snapshots

Linux, cgroup v2, Go 1.27.5, CGO, `pkg-config sqlite3` with FTS5; Node 24 on the worker only. Build on the worker with the hub's ABI. Ship the two binaries under `%h/projects/hilbert-runtime/current/bin/` via the signed release, and install both sibling `units/` files in the hub user manager. Do not build or export on the hub.

```sh
# From ops/hilbert/snapshot, with Node 24 first on PATH
export NODE24=$(command -v node)
go build ./cmd/hilbert-vault-receive
go build ./cmd/hilbert-vault-forward
go test -race ./... && go vet ./...
node --test test/*.test.mjs
systemd-analyze --user verify ../units/{vault-transfer.slice,hilbert-vault-receive.service}
# Optional worker-only: read the default live source, use disposable test keys,
# run just staging/validation under an ephemeral 64M high / 80M max user scope.
HILBERT_TEST_REAL_DB=1 go test -count=1 -v -run TestRealOnlineBackup ./cmd/hilbert-vault-receive
```

## Provisioning and worker invocation

Use `~/.config/hilbert-vault/` outside the release, directory 0700 and regular files 0600 owned by the service UID. Pin the worker's **Ed25519** PKCS#8 PEM `worker.key` on the worker only, and matching SPKI PEM `worker.pub` on the hub. `node export-snapshot.mjs --test-keys NEW_DIRECTORY` is for disposable test keys only. Provision independent random ASCII tokens (at least 32 characters): `transfer.token` on worker + receiver, `reload.token` on receiver + T12 only. No token in argv, logs or stored receipts. The SSH key is separate from the signing key.

Pin the private SSH host key, identity and user in a dedicated SSH profile. Use a restricted `authorized_keys` entry with `restrict,command="/absolute/pinned/path/hilbert-vault-forward"`, no PTY, user environment, forwarding, or remote command. Require the hub user manager, cgroup delegation and `vault-transfer.slice` limits before enabling the key. The command enters a transient scope in this slice before reading stdin. Receiver, forwarder and T12 must have the same pinned local UID (the unit user's UID); sockets are 0600. Default socket `%t/hilbert-vault/receive.sock`, optional trusted `HILBERT_VAULT_RECEIVE_SOCK` override on both ends.

```sh
# Inside the worker maintenance gate; image must be a new private directory.
node export-snapshot.mjs --out "$image"  # optional --source PATH --key PATH
# Binary stdout; retain the same image for retries. Never print the stream.
node export-snapshot.mjs --send "$image" | ssh -T -o ConnectTimeout=5 -o StrictHostKeyChecking=yes vault-hub >"$receipt"
```

T11 must check both exit codes and decode/verify the framed receipt, not infer success from SSH exit alone. No scheduling or live cutover in T13. Source defaults to `~/.local/state/second-brain/memory.sqlite`, schema v4, external-content FTS5, known shared/public BM25 probe `Hilbert`. The staging export removes worker-only indexes, auxiliary rows and vectors and rebuilds the FTS index **only on the worker**. Keep the staging destination on trusted private storage with room for online backup and VACUUM.

## Protocol and recovery contract

All control messages are UTF-8 JSON objects with a 4-byte big-endian length (1–4096). Upload is flat signed manifest + `request_id` UUID and `token`, then exactly `bytes` (1–2147483648) and EOF. Canonical signing bytes: compact JSON with keys in `protocol.Payload` order, ASCII values, decimal integers, no newline. `source_id=second-brain/shared`, `schema_version=4`, `fts_version=fts5`, `created_at` UTC ISO with milliseconds, `generation` the same timestamp without dashes, colons or decimal point. `key_id` is SHA-256 of SPKI DER, both digests lowercase hex; signature standard padded base64. Success reply `{id,generation,sha256,status:"OK",code:"COMMITTED"}`; `ERROR` is never an ACK.

State root `~/.local/state/hilbert-sb/` (0700). `current` points to `snapshots/<generation>`; each directory contains `manifest.json` and `vault.sqlite`. A failed stream can leave only the signed generation pin; a complete but rejected file never becomes current. The hub opens immutable/read-only, mmap disabled, 2 MiB SQLite cache, 16 MiB SQLite heap ceiling. Search and scope probes have a 2 s SQL budget; the offline full `integrity_check` scan has a separate 10 s cap. No hub reindex. Old images are retained, not garbage-collected on upload; prune only with independent proof of reader drain. A space shortage rejects the next upload.

T12 IPC: one framed RPC per connection to `%t/hilbert-sb/reload.sock`, 5 s deadline. All requests include `op,id,token,generation,sha256`; PREPARE also has the absolute `path`. Responses must echo the transaction's `id,generation,sha256` and `status` (optional `code`). PREPARE → PREPARED, ACTIVATE → ACTIVE, COMMIT → COMMITTED. REVERT → REVERTED attests that the previous pinned reader was restored. `receipt.json` journals active and pending identities. Recovery asks STATUS for the original transaction: COMMITTED finishes publication, PREPARED/ACTIVE/UNKNOWN/REVERTED require verified idempotent REVERT. A lost upstream ACK requires matching bytes and a verified COMMITTED status, without a second swap. Unprovable state blocks ACK. Confirm this contract with the private T12 service before cutover; L1 uses a Unix-socket peer, not the deployed MCP.
