# Independent Gate G

Run from a trusted verifier checkout as the target service UID, **not** from an unverified bundle. On the production hub only, after approval for the diagnostic:

```
node ops/hilbert/acceptance/gate-g-verify.ts PRIVATE_OBSERVATIONS_DIR PRIVATE_GATE_PEM
```

Capture stdout outside Git. Only exit 0 with a signed receipt is acceptance; nonzero output lists the missing evidence. The verifier does not send Telegram requests, perform a poll restart, change grants, contact the worker or start a scheduler. It uses the core unit's fixed `ExecReload` diagnostic only after all other checks pass. No fixture, systemctl override or manual success switch is supported.

Root pins separate `/etc/hilbert/{operator,owner,release,gate}.pub` Ed25519 identities. Prepare `observations.json` (operator, domain `gate-observations`) and `owner.json` (owner, domain `owner-ack`) as `{payload,signature}` with base64 signatures on `proofBytes(domain,payload)` from `../cutover/proof.ts`. The owner must personally acknowledge the authenticated Telegram exchange; a delivery receipt alone is insufficient. Use a separate private Gate key, 0600. The result signs `proofBytes('gate-g', resultWithoutSignature)`.

The evidence contract is exercised in `gate-g-verify.test.ts`. Both records require `source:live`, `fixture:false`, the pinned spec digest, exact signed manifest file SHA-256, machine ID, boot ID and current grant generation. Bind the owner's acceptance to the exact update and reply digests, not message bodies. Use UTC ISO timestamps with milliseconds. The operator record includes signed unit digests, per-unit worker-denial identity digests, diagnostic denials and peak, dark-stage and last-good search observations, before/after generation and in-flight query proof, Telegram counts, restart and first-offset evidence, worker mask and latest-ledger reverse rehearsal. Attach only redacted receipt digests. Preserve the underlying observations privately for audit.

Collect consecutive `samples` at least once per 90 seconds for >=24 hours including the live replacement, last sample and observation within 5 minutes of verification. Record `at`, `available_bytes`, and `oom`, `oom_kill`, `peak_bytes` maps keyed by each of the four full service names and `hilbert.slice`. Do not omit failed samples, reset counters or combine different boots/releases. The operator must attest `soak:complete` only after the window closes. The verifier also checks local runtime bytes, effective systemd/cgroup state, listeners, core readiness, poll grant and current snapshot independently. Missing or inconsistent evidence means pending, not an instruction to manufacture traffic.
