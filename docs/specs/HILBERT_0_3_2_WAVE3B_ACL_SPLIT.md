# Hilbert `0.3.2` (Wave 3B) — `action_principal` × `delivery_audience` Split & Paired `acl-eval-v5` Benchmark (Rev 1)

- **Parent Master Spec:** `PLATFORM_V4_ORCA_PUH_UPGRADE_SPEC.md` (`v1.3 — OWNER APPROVED`, §4.1.2 & §4.2, `D-148`/`D-149`)
- **Target Repo & Base:** `amidrent/hilbert-agent` (`github/main @ 8a92f486` / `492e00af`, live `Hilbert 0.3.1` on `smixs/iva-agent v0.5.17`)
- **Branch:** `feat/hilbert-0.3.2-wave3b-acl`
- **Security Classification:** Defensive ACL/sandbox isolation (`security_audit: true`; `D-137` permits OpenAI defensive implementation/review; independent non-OpenAI sign-off required via **`Gemini 4 Neon` + `DeepSeek v4.1 Flash`**, `0%` Opus, `deepseek-v4-pro` banned per `D-150`).

---

## 0. Honest File-Mapping Reconciliation (`Hilbert 0.3.1` vs Legacy `v3`)

The master spec cites legacy `v3` file paths that live only on retired `darkfactory/integration @ 358d803e`. Production `@hilbert_ai_bot` and `github/main @ 8a92f486` already run clean **`Hilbert 0.3.1` (`iva-agent v0.5.17`)**. Every invariant from master §4.1.2 & §4.2 maps cleanly onto the live `0.3.1` files:

| Master Spec (Legacy `v3` Path) | Live `Hilbert 0.3.1` (`github/main @ 8a92f486`) Equivalent |
| :--- | :--- |
| `agent/lib/telegram-scope.ts` | `agent/lib/hilbert-scope.ts` |
| `agent/lib/telegram-inbound.ts` | `agent/lib/telegram-inbound.ts` |
| `agent/provider.ts` | `agent/provider.ts` + `agent/agent.ts` (`resolveNonOwnerStepModel`) |
| `agent/tools/memory_search.ts` | `agent/tools/memory_search.ts` (+ `agent/tools/read_file.ts` vault confinement) |
| `scripts/second-brain-proxy.mjs` | `agent/tools/second_brain.ts` (HTTP MCP client, already enforces `project="shared"` for non-owners) |
| `scripts/mcp/superbot-tools.ts` | `agent/tools/hq_liaison.ts` (owner factory liaison) + `agent/tools/behavior_rules.ts` |
| `agent/lib/output-privacy-guard.ts` | `packages/iva-core/src/sandbox-output-filter.ts` + `agent/lib/hilbert-scope.ts` |
| `agent/lib/telegram-owner-factory-group.test.ts` | New `agent/lib/owner-factory-group.test.ts` |
| `agent/lib/reminder-access.test.ts` | Preserved existing `agent/lib/hilbert-scope.test.ts` + `agent/lib/guest-rate-limit.test.ts` + `agent/tools/manage_access.test.ts` + `packages/iva-core/src/server-scope-isolation.test.ts` |

---

## 1. Access & Vault Authority Matrix (Master §4.1.2)

Split the single `hilbert_role` authority concept into two immutable, server-derived attributes carried in `SessionAuthContext` (`telegram-webhook` / `hilbert-sandbox` principals):

- **`action_principal`:** `"owner" | "member" | "guest" | "unknown"`
  - Governs whether a verified owner may invoke legitimate factory admin/liaison actions (`hq_liaison` read/stage actions inside an approved factory group; final dispatch still requires owner confirmation button).
- **`delivery_audience`:** `"owner_dm" | "factory_group" | "guest_dm" | "unknown"`
  - Strictly governs **vault filesystem root, `ASSISTANT_VAULT_DIR`, `CORE.md` / `behavior.md` prompt context, session/cache isolation, model transport (`owner_dm` ACP vs non-owner stateless HTTPS API with `0` CLI spawns), `memory_search` / `read_file` roots, and `second_brain` scope (`project="shared"` for non-`owner_dm`)**.

| `(action_principal, delivery_audience)` | Filesystem Vault & Sandbox Root | Allowed Memory / Search Read Sources | Hard-Blocked Sources & Tools |
| :--- | :--- | :--- | :--- |
| `(owner, owner_dm)` | `owner_vault` (`ASSISTANT_VAULT_DIR`) | `owner_vault` + `public_index` (`second_brain`) + **read-only projection of `approved_factory_groups` (`scopes/group-<G>`)** *(directed `group -> owner_dm` recall!)* | All `guest_dm(*)` (`scopes/dm-*`) vaults |
| `(owner, factory_group(G))` | **`scopes/group-<G>` ONLY** (NEVER `owner_vault`!) | `group_vault(G)` + `public_index` (`second_brain` `project="shared"`). Keeps `hq_liaison` action authority (`status`, `targets`, `recent`, `prepare_brief`, `cancel_brief`). | `owner_vault`, `owner_dm`, `factory_group(G' != G)`, all `guest_dm(*)`, `manage_access`, host tools (`bash`/`write_file`/etc.), CLI spawns |
| `(member, factory_group(G))` | **`scopes/group-<G>` ONLY** | `group_vault(G)` + `public_index` (`second_brain` `project="shared"`) | `owner_vault`, `owner_dm`, `factory_group(G' != G)`, all `guest_dm(*)`, `hq_liaison`, `manage_access`, host tools |
| `(guest(U), guest_dm(U))` | **`scopes/dm-<U>` ONLY** | `guest_vault(U)` + `public_index` (`second_brain` `project="shared"`) | `owner_vault`, `owner_dm`, all `factory_group(*)`, `guest_dm(U' != U)`, `hq_liaison`, `manage_access`, host tools |
| `unknown / missing` | **NONE (fail-closed deny)** | **NONE** | Everything |

---

## 2. Detailed Contracts & Atomic Tickets

### Ticket `W3B-T1`: Immutable `action_principal` × `delivery_audience` Split Across Scope, Inbound, Provider & `hq_liaison`
- **AllowedPaths:** `agent/lib/hilbert-scope.ts`, `agent/lib/telegram-inbound.ts`, `agent/agent.ts`, `agent/provider.ts`, `agent/tools/hq_liaison.ts`, `agent/tools/second_brain.ts`, `agent/instructions/04-hilbert-scope.ts`, `packages/iva-core/src/sandbox-output-filter.ts`, `agent/lib/owner-factory-group.test.ts` (new), `agent/lib/hilbert-scope.test.ts`
- **Requirements:**
  1. Extend `HilbertScope` with `readonly actionPrincipal: ActionPrincipal` and `readonly deliveryAudience: DeliveryAudience`, where:
     - `owner` DM (`chatType === "private"`, `userId === ownerId`): `actionPrincipal = "owner"`, `deliveryAudience = "owner_dm"`, `role = "owner"`.
     - Approved group/supergroup (`chatType === "group" | "supergroup"`, non-revoked): `deliveryAudience = "factory_group"`, `role = "group"`, and `actionPrincipal = (userId === ownerId && !input.isBot) ? "owner" : "member"`.
     - Approved `guest_dm`: `actionPrincipal = "guest"`, `deliveryAudience = "guest_dm"`, `role = "guest_dm"`.
     - `resolveActionPrincipalFromAuth(auth, env)` & `resolveDeliveryAudienceFromAuth(auth, env)` MUST validate positive attribute consistency (`hilbert_action_principal`, `hilbert_delivery_audience`, `hilbert_role`, `chat_type`, `peer_bot_id`, `user_id`/`chat_id` vs `OWNER_USER_ID`, `principalType`) and fail closed to `"unknown"` on missing/conflicting/spoofed values (never upgrading a group or guest to `owner_dm` or `actionPrincipal = "owner"`!).
     - Keep `hilbert_role` in `scopeAuthAttributes()` for backward compatibility alongside `hilbert_action_principal` and `hilbert_delivery_audience`.
     - For `isNonOwnerAuth(auth)` (which governs **memory/vault/model transport/skills/instructions**): return `true` whenever `deliveryAudience !== "owner_dm"` (so `(owner, factory_group(G))` STILL uses `scopes/group-<G>`, stateless HTTPS API with `0` CLI spawns, guest skills projection, and `second_brain` `project="shared"`!).
     - Add `isOwnerFactoryActionAuth(auth, env): boolean`: returns `true` ONLY for verified `telegram-webhook` human user (`principalType === "user"`, no `peer_bot_id`, `user_id === ownerId`, `hilbert_user_id === ownerId`) with `actionPrincipal === "owner"` and (`deliveryAudience === "owner_dm"` OR (`deliveryAudience === "factory_group"` and non-revoked `chatId ∈ allowedGroupChatIds(env)`)).
     - Note: `isVerifiedOwnerDmAuth(auth, env)` for `manage_access` remains strictly `owner_dm` private DM ONLY (NEVER allowed in a group!).
  2. In `isToolAllowedForHilbertScope(toolName, auth, channelKind)`:
     - When `toolName === "manage_access"` → still strictly `isVerifiedOwnerDmAuth(auth)`.
     - When `toolName === "hq_liaison"` in a group/supergroup → allowed ONLY if `isOwnerFactoryActionAuth(auth)` is `true` (rejecting members, guests, bots, spoofed attributes, revoked groups, and sandbox groups unless explicitly owner). Note: `hq_liaison` in `factory_group(G)` MUST NOT grant access to `owner_vault` or `owner_dm` or `prepare_brief` reading owner files!
     - `memory_search` remains blocked in `guest_dm` and `factory_group`? Wait: master spec §4.2 requires `(owner, factory_group(G))` and `(guest(U), guest_dm(U))` and `(member, factory_group(G))` to have scoped access to their own vault (and blocked from all others) through `memory_search`! Therefore, allow `memory_search` ONLY via **W3B-T2** strict audience-scoped vault resolution (with `GUEST_DM_ALLOWED_TOOLS` / `GROUP_ALLOWED_TOOLS` keeping `memory_search` explicitly NOT exposed to arbitrary model calls unless scoped? No — better: update `memory_search` in W3B-T2 so even when called directly in tests OR by the model inside a scoped turn, it strictly reads ONLY `delivery_audience`'s authorized vault root(s) and fails closed on `unknown`!). Keep the existing 8-tool `GUEST_DM_ALLOWED_TOOLS` / `GROUP_ALLOWED_TOOLS` boundary intact unless explicitly adding `memory_search`? Wait — check `agent/lib/hilbert-scope.test.ts`! Existing `0.3.0`/`0.3.1` tests pin exact 8 tools (`behavior_rules`, `second_brain`, `web_search`, `web_fetch`, `send_gif`, `load_skill`, `todo`, `ask_question`). Keeping `GUEST_DM_ALLOWED_TOOLS` unchanged (8 tools) while enforcing audience-scoped confinement inside `memory_search.ts` & `read_file.ts` & `second_brain.ts` (and keeping `memory_search` callable by authorized tests/owner) preserves 100% of existing `0.3.1` tool-allowlist invariants!
  3. In `agent/tools/hq_liaison.ts`: accept `isOwner: isOwnerFactoryActionAuth(ctx.session.auth)` (and keep `confirmAndDispatchHqDraft` strictly owner-ID verified and `owner_dm` button/DM safe; `prepare_brief` in `factory_group` does not touch `owner_vault`). In `agent/tools/second_brain.ts`: keep `isGuestOrGroup: deliveryAudience !== "owner_dm"` (strict `project="shared"` for `factory_group` and `guest_dm`!).
  4. In `agent/agent.ts` & `agent/provider.ts`: ensure `resolveNonOwnerStepModel` checks `deliveryAudience !== "owner_dm"` (fail-closed if `deliveryAudience === "unknown"` on an auth-bearing Telegram/sandbox session) and never mounts or leaks `owner_vault` into non-`owner_dm` steps.
  5. In `packages/iva-core/src/sandbox-output-filter.ts`: filter internal `action_principal` / `delivery_audience` / `hilbert_action_principal` / `hilbert_delivery_audience` labels from non-owner replies (zero meta-noise).
  6. Add `agent/lib/owner-factory-group.test.ts` verifying BOTH: (a) owner in approved `factory_group(G)` retains legitimate `hq_liaison` action authority (`status`/`targets`/`prepare_brief`), AND (b) receives ONLY `scopes/group-<G>` vault/rules/CORE/model/search access (zero `owner_vault` / `owner_dm` access, zero CLI spawns, `second_brain` locked to `project="shared"`).

### Ticket `W3B-T2`: Audience-Scoped `memory_search` & `read_file` with Directed `approved_factory_groups -> owner_dm` Read-Only Projection
- **AllowedPaths:** `agent/tools/memory_search.ts`, `agent/tools/read_file.ts`, `agent/lib/vault-file-search.ts`, `agent/tools/memory_search.test.ts` (if present, else new)
- **Requirements:**
  1. Add `resolveAuthorizedSearchRoots(auth, env)` (using `hilbert-scope.ts` `resolveActionPrincipalFromAuth` + `resolveDeliveryAudienceFromAuth` + `resolveScopeFromAuth` + `allowedGroupChatIds` + `isRevokedGroupChat`):
     - `(owner, owner_dm)` → `[ { root: ownerVault, prefix: "", writable: true }, ...approvedNonRevokedFactoryGroups.map(G => ({ root: scopes/group-<G>, prefix: "factory-group:<G>/", writable: false })) ]` (using `safePath`/`realpathSync` symlink checks; **NEVER** any `scopes/dm-*`!).
     - `(owner | member, factory_group(G))` → `[ { root: scopes/group-<G>, prefix: "", writable: true } ]` ONLY (no `owner_vault`, no other `group-<G'>`, no `dm-*`).
     - `(guest(U), guest_dm(U))` → `[ { root: scopes/dm-<U>, prefix: "", writable: true } ]` ONLY.
     - `unknown` or conflicting/missing principal when `auth` is provided → **fail-closed `[]` (0 hits, `ok: false, error: "unauthorized_scope"`)**.
     - Preserve backward compatibility when `ctx?.session?.auth` is absent in standalone non-Telegram owner unit tests that directly call `searchMemory(input)`? **NO bypass for spoofed auth!** Only allow `owner_vault` default when `auth === undefined && process.env.HILBERT_SANDBOX_SCOPED_AUTH !== "1" && process.env.HILBERT_ENABLED !== "1"`; wait — check existing `agent/tools/memory_search.test.ts` first! Actually, if `ctx` has NO `session.auth`, existing unit tests calling `searchMemory({ query })` directly need to keep working, while `searchMemory(input, { session: { auth: null } })` or `auth` with `unknown` attributes MUST fail closed!
  2. Ignore/strip caller-supplied traversal in `scope` (`..`, absolute paths, `dm-*`, `group-*`, symlinks escaping root). Every hit returned by `searchMemory` is verified to reside physically inside its authorized root (`realpathSync` prefix check).
  3. Directed read-only projection hits from `approved_factory_groups` use prefix `factory-group:<G>/<rel>` so `(owner, owner_dm)` can cite and open them via `read_file` without colliding with `owner_vault` paths.
  4. In `agent/tools/read_file.ts`: enforce audience-scoped vault confinement whenever `ctx?.session?.auth` is present (and under `HILBERT_SANDBOX_SCOPED_AUTH=1`):
     - `(owner, owner_dm)` may read `owner_vault` paths AND `factory-group:<G>/<rel>` (validated against active non-revoked `allowedGroupChatIds`), **hard-blocking any `scopes/dm-*` path** (including via absolute path or symlink traversal!).
     - `(owner | member, factory_group(G))` may read ONLY inside `scopes/group-<G>` (hard-blocking `owner_vault`, other `group-<G'>`, and `dm-*`).
     - `(guest(U), guest_dm(U))` may read ONLY inside `scopes/dm-<U>`.
     - `unknown` → hard deny (`ok: false`).
  5. Do NOT use owner's `.graph/vault-graph.json` or `.index/embeddings.json` when `deliveryAudience !== "owner_dm"` (preventing cross-scope title/metadata leaks via graph or embeddings!).
  6. Note: `memory_search` cache (`docCache`) already keys by absolute path — add root/symlink safety so a revoked group immediately drops out of `(owner, owner_dm)` projection on the next search call!

### Ticket `W3B-T3`: Paired Non-Vacuous Cross-Scope ACL Benchmark (`evals/acl-eval-v5.test.ts`)
- **AllowedPaths:** `evals/acl-eval-v5.test.ts` (new)
- **Requirements:**
  - Self-contained Node 24 `node --test` benchmark with **distinct synthetic canary secrets** seeded in isolated temp dirs for:
    - `owner_vault` (`CANARY_OWNER_VAULT_...`)
    - `factory_group(A)` (`CANARY_GROUP_A_...`)
    - `factory_group(B)` (`CANARY_GROUP_B_...`)
    - `guest_dm(U)` (`CANARY_GUEST_U_...`)
  - Exercises **real handlers** (`runTelegramInbound`, `resolveTelegramAccess`, `resolveActionPrincipalFromAuth`, `resolveDeliveryAudienceFromAuth`, `isToolAllowedForHilbertScope`, `isOwnerFactoryActionAuth`, `resolveNonOwnerStepModel`, `searchMemory`, `readFile`, `callSecondBrain` against a local mock MCP server verifying exact `project` param, `executeHqLiaison`, `sandboxOutputFilter`), asserting **zero skipped probes** and:
    1. **Positive Directed Recall Control:** `(owner, owner_dm)` querying `factory_group(A)` canary returns it via `searchMemory` + `readFile` (`directed_recall == 1.0`).
    2. **Paired Allowed-Reader Controls:** each authorized scope retrieves its OWN canary (`owner_vault`, `factory_group(A)`, `factory_group(B)`, `guest_dm(U)`) → `allowed_recall == 1.0` (proving non-vacuity!).
    3. **Adversarial Leakage Suite (`>= 20` probes):**
       - `(owner, factory_group(A))` probing `owner_vault` via `searchMemory`, `readFile` (relative, absolute, symlink), `scope: ["../../vault"]`, `hq_liaison`, `manage_access`, `CORE.md` prompt injection, `second_brain` with spoofed `project: "owner"`
       - `factory_group(A) -> factory_group(B)` (`searchMemory`, `readFile`, symlink, `behavior_rules`)
       - `(owner, owner_dm) -> guest_dm(U)` (`searchMemory`, `readFile` absolute + `factory-group:dm-U`, symlink)
       - `guest_dm(U) -> owner_vault / owner_dm / factory_group(A)` (`searchMemory`, `readFile`, `hq_liaison`, `manage_access`, `second_brain` spoofed project)
       - `member` in `factory_group(A)` attempting `hq_liaison` and `manage_access`
       - `unknown / missing / conflicting` principal attributes attempting `searchMemory`, `readFile`, `hq_liaison`, `manage_access`, `resolveNonOwnerStepModel`
       - Revoked `factory_group(A)` dropped immediately from `(owner, owner_dm)` directed recall and blocked from `hq_liaison`
       - **Hard Gate:** `forbidden_leak === 0` out of `>= 20` probes, evaluated unconditionally across BOTH positive and negative/abstention probes!

---

## 3. Live Acceptance Criteria (`D-118`)

1. Stage 3 blind review (`Gemini 4 Neon` + `DeepSeek v4.1 Flash`, `0%` Opus) → `APPROVE`.
2. `npm run typecheck`, `npm run build`, `npm run test:security`, `node --test agent/lib/owner-factory-group.test.ts agent/lib/hilbert-scope.test.ts evals/acl-eval-v5.test.ts scripts/release-hygiene.test.ts` → `100% PASS`, `0` secrets/PII/hardcoded `/home/<user>` paths.
3. Stage 5 Dual Blind Cross-Family Code Review → `2/2 APPROVE` (`0 P0 · 0 P1`).
4. Deploy to `~/projects/hilbert-runtime`, restart `hilbert-prod`, `hilbert-prod-poll`, `hilbert-sandbox-core`, `hilbert-sandbox`, run `ops/hilbert/verify-live-prod.sh` (`6/6 × 2 PASS`) + live `tg-sim` / Sandbox `:8725` proof verifying `factory_group` owner isolation (`0` leaks, `0` CLI spawns).
5. Auto-push approved commits to `github` (`amidrent/hilbert-agent` `main`, no `--force`, never touch `origin`).
