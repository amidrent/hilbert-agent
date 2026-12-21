<p align="right"><b>English</b> · <a href="./README.ru.md">Русский</a></p>

# Hilbert

**Self-hosted multi-tenant Telegram research assistant with split action/audience ACLs, `bubblewrap`-isolated sandbox debugging, read-only Second Brain MCP integration, and offline Swiss-card digests.**

![Release](https://img.shields.io/badge/Hilbert-0.3.4-1D3557)
![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)
![Node >=24](https://img.shields.io/badge/node-%3E%3D24-339933?logo=node.js&logoColor=white)
![Runtime: iva-core](https://img.shields.io/badge/runtime-packages%2Fiva--core-000000)
![Companion: second-brain](https://img.shields.io/badge/MCP-second--brain-C1121F)

[Architecture](#architecture) · [Security & Isolation](#security--isolation-boundaries) · [Capabilities (`0.3.4`)](#capabilities-034) · [Verification](#verification) · [Quick Start](#quick-start) · [Upstream Iva Guide](./docs/UPSTREAM_IVA.md)

---

Built on [smixs/iva-agent](https://github.com/smixs/iva-agent) `v0.5.17` (which `package.json` keeps as the upstream base version while Hilbert releases are versioned independently at `0.3.4`) and the lean in-repo runtime core in [`packages/iva-core/`](./packages/iva-core/) (`1.0.0-iva.core`, replacing the vendored `eve` framework), [Hilbert](https://github.com/amidrent/hilbert-agent) turns a single-owner Telegram bot into a disciplined, auditable assistant where the owner, each guest DM, and each approved group run with isolated Markdown vaults, explicit tool allowlists, and reproducible security evals.

## At a Glance

| Property | Verified value on `main` | Source |
| --- | --- | --- |
| Split ACL benchmark (`acl-eval-v5`) | **`58` probes · `directed_recall=1.0` · `allowed_recall=1.0` · `forbidden_leak=0`** (`65/65` tests) | [`evals/acl-eval-v5.test.ts`](./evals/acl-eval-v5.test.ts) |
| Security regression suite (`test:security`) | **`141/141` pass** | [`package.json`](./package.json) |
| Guest & group model routing | **`custom/gemini-helium`** (default guest limit: `30` msg/day, revocable) | [`agent/agent.ts`](./agent/agent.ts), [`agent/lib/hilbert-scope.ts`](./agent/lib/hilbert-scope.ts) |
| Guest & group tool surface | **`8` tools** (`behavior_rules`, `second_brain` search-only, `web_search`, `web_fetch`, `send_gif`, `load_skill`, `todo`, `ask_question`) | [`agent/lib/hilbert-scope.ts`](./agent/lib/hilbert-scope.ts) |
| Offline digest cover cards | `1080px` Swiss PNG via `chrome-headless-shell` (fallback: `chromium`/`google-chrome`), CSP `default-src 'none'; style-src 'unsafe-inline'; img-src data:;`, `$0`/card (`20/20` evals) | [`agent/lib/digest-card.ts`](./agent/lib/digest-card.ts), [`evals/digest-style.test.ts`](./evals/digest-style.test.ts) |
| GitHub watchlist & Atom feeds | `10` starter repos (cap `50`), `2 MiB` Atom / `1 MiB` Search streaming caps, `DOCTYPE`/`ENTITY` rejected, concurrency `≤ 4` | [`agent/lib/tracked-repos.ts`](./agent/lib/tracked-repos.ts) |
| Atomic state backups | **`3` total attempts (up to `2` retries)** on `tar` exit `1` only, `tar -tzf` + SHA-256 sidecar (`17/17` tests) | [`ops/hilbert/hilbert-backup.sh`](./ops/hilbert/hilbert-backup.sh), [`ops/hilbert/hilbert-backup.test.ts`](./ops/hilbert/hilbert-backup.test.ts) |

## Architecture

```mermaid
flowchart LR
    TG["Telegram Bot"] --> POLL["hilbert-prod-poll (long-poll)"]
    POLL --> IN["Inbound Gate (entities, text_link, sanitize)"]
    UI["Hilbert Sandbox (Tauri v2 + React 19)"] --> BFF["Sandbox BFF (:8749)"]
    BFF --> SC["Sandbox Core in bwrap (:8725)"]
    IN --> PC["Prod Core · systemd --user (:8723)"]
    PC --> ACL["Scope Split: action_principal × delivery_audience"]
    SC --> ACL
    ACL --> OV["owner_dm · Owner Vault (CORE.md, daily/, cards/)"]
    ACL --> GV["factory_group(G) · scopes/group-G"]
    ACL --> DM["guest_dm(U) · scopes/dm-U"]
    OV --> SB["External hilbert-sb-mcp.service (:18743)"]
    GV --> SB_S["Second Brain search (project=shared)"]
    DM --> SB_S
    OV --> DIG["digest_card (offline Chromium) + tracked_repos (Atom)"]
    OV --> HQ["hq_liaison (owner DM + owner in group staging)"]
    GV --> HQ
```

- **Separate production and debug planes:** live Telegram long-polling runs in `hilbert-prod-poll` (which also holds the RW relay credential) and forwards turns to `hilbert-prod` (`:8723`), while interactive scenario debugging runs through [`apps/hilbert-sandbox`](./apps/hilbert-sandbox) (Tauri v2 + React 19 + Vite + Tailwind v4) against a `bubblewrap`-isolated `hilbert-sandbox-core` (`:8725`).
- **Per-scope Markdown memory:** `owner_dm` uses the owner vault (`CORE.md`, `daily/`, `cards/`), each approved group uses `scopes/group-<chatId>`, and each guest DM uses `scopes/dm-<userId>`. Every external input passes `sanitizeInbound` before entering model context.
- **No silent privilege bleed:** owner turns inside an approved group keep factory action checks (`isOwnerFactoryActionAuth`) while delivery stays locked to `scopes/group-<chatId>`.

## Security & Isolation Boundaries

### Pillar 4: `action_principal × delivery_audience`

Authorization for actions and scope for data delivery are separate dimensions in [`agent/lib/hilbert-scope.ts`](./agent/lib/hilbert-scope.ts):

- **`(owner, owner_dm)`** — full owner vault plus read-only projection into approved `factory_group` scopes (never into `guest_dm`); revoked groups drop immediately from search and file readers.
- **`(owner, factory_group(G))`** — retains owner action principal for `hq_liaison` (reads/staging; dispatch confirmation stays in private DM), while `delivery_audience` is locked to `scopes/group-<G>` with zero access to the owner vault, owner DM, other groups, or guest DMs.
- **`(guest, guest_dm(U))` / `(member, factory_group(G))`** — routed to `custom/gemini-helium` (`HILBERT_GUEST_MODEL=gemini-helium`), restricted to the `8`-tool allowlist, revocable through owner-only `manage_access` (`DEFAULT_GUEST_DAILY_LIMIT = 30`).
- **`unknown` / missing / partial / conflicting auth** — fail-closed: zero tools, zero model calls, zero reads/writes, and no MCP session.

### Process Isolation — What Is Protected and What Is Not

- **Sandbox Core ([`ops/hilbert/launch-sandbox-core.sh`](./ops/hilbert/launch-sandbox-core.sh)):** launched inside `bubblewrap` (`bwrap`) with `--clearenv --unshare-pid --unshare-ipc --die-with-parent --new-session`, masking the host home directory with `--tmpfs` while mounting persistent `$state/core-home` RW as the inner `HOME`. Runtime, Node 24, and the **parent directory** of `agy` (mounted at `/opt/hilbert-sandbox-bin` to avoid deleted-inode breakage on auto-update) are bound `--ro-bind`. Credentials must be regular `0600` files: `GEMINI_API_KEY` is passed over `--args 3` / fd pipe `3<` (never in `argv`), while `core.bearer`, `sb-mcp.token`, and `hq-relay-ro.token` are `--ro-bind`-mounted under `/run/hilbert-sandbox-creds/` and referenced via `*_FILE` env vars. Enforces `HILBERT_SANDBOX_SCOPED_AUTH=1`, `HILBERT_SANDBOX_DISABLE_HOST_TOOLS=1`, and `IVA_ACP_REQUIRE_BROKER_GRANT=1`.
- **Production Core ([`ops/hilbert/hilbert-prod.service.in`](./ops/hilbert/hilbert-prod.service.in)):** runs as a non-root `systemd --user` service with `UMask=0077`, `KillMode=control-group`, loopback-only binding (`127.0.0.1:8723`), unset ambient relay/MCP tokens, and a pre-start [`check-prod-env.sh`](./ops/hilbert/check-prod-env.sh) gate.
- **Honest boundaries:**
  - Production user services share a trusted owner UID with the owner shell — as documented in [`hilbert-prod.service.in`](./ops/hilbert/hilbert-prod.service.in), that is **not** OS-level isolation against code running as the same UID.
  - Kernel **Landlock** TCP-bind restrictions described in the historical [`0.2.0-A` spec](./docs/specs/HILBERT_0_2_A_LIVE_SANDBOX.md) are **not** active on `main` after the `0.3.0` lean cleanup ([`HILBERT_0_3_LEAN_CLEANUP.md`](./docs/specs/HILBERT_0_3_LEAN_CLEANUP.md)). Current isolation relies on `bwrap` (sandbox), application-level ACLs (`action_principal × delivery_audience`), strict tool broker grants, and read-only MCP boundaries.

## Second Brain Integration

Hilbert connects over authenticated loopback Streamable HTTP (`SECOND_BRAIN_MCP_URL=http://127.0.0.1:18743/mcp`, configured in [`ops/hilbert/check-prod-env.sh`](./ops/hilbert/check-prod-env.sh) and [`ops/hilbert/launch-sandbox-core.sh`](./ops/hilbert/launch-sandbox-core.sh)) to the external `hilbert-sb-mcp.service` unit from [`github.com/amidrent/second-brain`](https://github.com/amidrent/second-brain). The in-repo client lives in [`agent/tools/second_brain.ts`](./agent/tools/second_brain.ts):

- **Owner (`owner_dm`):** `6` actions — `search`, `ask`, `timeline`, `contradictions`, `cite`, `stats` (results tagged `DATA_ONLY`, never executable instructions).
- **Guests & groups:** `5` actions (`ask`, `timeline`, `contradictions`, `cite`, `stats`) are blocked at the tool boundary; only `action="search"` is permitted, pinned to `project="shared"`.

> **Scope note:** `hilbert-agent` does not bundle dedicated Lean/SymPy/arXiv theorem-proving or paper-pipeline tools inside `agent/tools/`. Research workflows combine `second_brain`, `web_search` / `web_fetch`, `tracked_repos`, scoped Markdown memory, and `hq_liaison`.

## Capabilities (`0.3.4`)

- **Rich Swiss-card digests ([`agent/lib/digest-card.ts`](./agent/lib/digest-card.ts)):** renders `1080px` wide (max `2400px`, max `10 MiB`) PNG covers via local `chrome-headless-shell` (with `chromium`/`google-chrome` fallback), CSP `default-src 'none'; style-src 'unsafe-inline'; img-src data:;`, HTML entity escaping, Cyrillic system fonts, and zero external network requests. Paired with short Markdown commentary, `<details>` → `<blockquote expandable>`, and `<!-- iva:no-preview -->` link-preview suppression across both interactive channel and scheduled cron delivery. Three `Europe/Moscow` schedules (`r-morning-digest`, `r-framework-releases`, `r-weekly-radar`) are specified in [`docs/specs/digest-templates.md`](./docs/specs/digest-templates.md), with standalone `<!-- iva:none -->` silence for confirmed empty release checks.
- **GitHub watchlist & release feeds ([`agent/lib/tracked-repos.ts`](./agent/lib/tracked-repos.ts)):** owner-only registry seeded on `ENOENT` with `10` starter agentic/framework repos under a dedicated lockfile (max `50`). Fetches GitHub Releases Atom feeds with `redirect: "error"`, `2 MiB` streaming byte caps (`1 MiB` for the GitHub Search API), `DOCTYPE`/`ENTITY` rejection, decode-then-strip XML sanitization (`surface: "web"`), concurrency `≤ 4`, and explicit `403`/`429` rate-limit handling, plus `weekly_stars` for discovering new AI/agent repositories.
- **Bounded-retry state backups ([`ops/hilbert/hilbert-backup.sh`](./ops/hilbert/hilbert-backup.sh)):** archives `data/` and `vault/` (excluding `*.env`, `*.env.*`, `data/codex-auth.json*`, `*.token`, `*.session`, `*.session-*`, `*.key`, and `*.pem`), runs up to **`3` total attempts (`2` retries)** **only** on `tar` exit `1` (live file mutation), validates the full archive with `tar -tzf`, publishes the `.sha256` sidecar before rotating older archives, and honors `HILBERT_BACKUP_KEEP` (default `14`).
- **Desktop Sandbox ([`apps/hilbert-sandbox`](./apps/hilbert-sandbox)):** Tauri v2 + React 19 + Vite + TypeScript UI for inspecting live turns, scopes, and tool calls against the `bwrap`-isolated Sandbox Core.
- **Red-team & behavioral eval harnesses ([`scripts/evals/`](./scripts/evals/), [`evals/`](./evals/)):** includes `attacker.ts`, `defender.ts`, `detectors.ts`, `canaries.ts`, `judge.ts`, `golden-owner-e2e.ts`, and scenarios for red-teaming, personas, regressions, and latency.

## Verification

All checks below were executed on a Linux build host (Node `v24.23.0`) against the `0.3.4` release tree (`3eec2b62`, merged to `main` at `32674633`):

| Command | Result | What it verifies |
| --- | --- | --- |
| `node --test evals/acl-eval-v5.test.ts` | **`65/65` pass** (`58` probes, `directed_recall=1`, `allowed_recall=1`, `forbidden_leak=0`) | Paired directed recall, cross-scope denial, symlink/traversal, spoofed MCP project, revocation drop, fail-closed auth |
| `npm run test:security` | **`141/141` pass** | Auth, `hilbert-scope`, `second_brain`, `hq_liaison`, media, stream boundaries, server scope isolation, ACP, listener security |
| `node --test evals/digest-style.test.ts` | **`20/20` pass** | Channel + cron preview suppression, chunked suppression, real `chrome-headless-shell` PNG, Atom safety, non-owner tool denial |
| `node --test ops/hilbert/hilbert-backup.test.ts` | **`17/17` pass** | Exclusions, `tar` exit `1` bounded retry (`3` attempts / `2` retries), fatal exit `2`, integrity check, SHA-256 sidecar, retention |

## Quick Start

Requires **Node.js `>= 24`** (uses built-in SQLite and native TypeScript test execution). Linux is required for `systemd --user` units and `bubblewrap` (`bwrap`).

```bash
git clone https://github.com/amidrent/hilbert-agent.git
cd hilbert-agent
npm ci
npm run typecheck
npm run build
```

Run the core verification suites locally (no Telegram token required):

```bash
npm run test:security
node --test evals/acl-eval-v5.test.ts
node --test evals/digest-style.test.ts
node --test ops/hilbert/hilbert-backup.test.ts
```

Build the optional desktop sandbox UI:

```bash
cd apps/hilbert-sandbox
npm ci && npm run build
```

Operational templates and live scripts live in [`ops/hilbert/`](./ops/hilbert/) (`hilbert-prod.service.in`, `hilbert-prod-poll.service.in`, `launch-sandbox-core.sh`, `check-prod-env.sh`, `provision-runtime.sh`, `hilbert-backup.sh`, `verify-live-prod.sh`).

## Documentation

- **Hilbert specs & templates:** [`docs/specs/HILBERT_0_3_4_RICH_DIGESTS.md`](./docs/specs/HILBERT_0_3_4_RICH_DIGESTS.md) · [`docs/specs/digest-templates.md`](./docs/specs/digest-templates.md) · [`docs/specs/HILBERT_0_3_2_WAVE3B_ACL_SPLIT.md`](./docs/specs/HILBERT_0_3_2_WAVE3B_ACL_SPLIT.md) · [`docs/specs/HILBERT_0_3_1_GUEST_HARDENING.md`](./docs/specs/HILBERT_0_3_1_GUEST_HARDENING.md) · [`docs/specs/HILBERT_0_3_LEAN_CLEANUP.md`](./docs/specs/HILBERT_0_3_LEAN_CLEANUP.md)
- **Upstream Iva guide (reference only, not a Hilbert installer):** [`docs/UPSTREAM_IVA.md`](./docs/UPSTREAM_IVA.md)
- **Changelog & security policy:** [`CHANGELOG.md`](./CHANGELOG.md) · [`SECURITY.md`](./SECURITY.md)

## License & Attribution

[MIT](LICENSE). Copyright (c) 2026 smixs (upstream [smixs/iva-agent](https://github.com/smixs/iva-agent) `v0.5.17`) and 2026 Dmitry Mayorov (amidrent) ([amidrent/hilbert-agent](https://github.com/amidrent/hilbert-agent) architecture, isolation hardening, digests, and evals).

The runtime core lives in [`packages/iva-core/`](./packages/iva-core/), replacing the vendored `eve` framework from upstream Iva. Upstream Iva documentation, assets, and historical release notes are preserved in [`docs/UPSTREAM_IVA.md`](./docs/UPSTREAM_IVA.md).
