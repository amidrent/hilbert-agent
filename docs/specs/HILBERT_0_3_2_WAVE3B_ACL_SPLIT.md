# Hilbert `0.3.2` (Wave 3B) — `action_principal` × `delivery_audience` Split & Paired `acl-eval-v5` Benchmark (Rev 3)

- **Parent Master Spec:** `PLATFORM_V4_ORCA_PUH_UPGRADE_SPEC.md` (`v1.3 — OWNER APPROVED`, §4.1.2 & §4.2, `D-148`/`D-149`)
- **Target Repo & Base:** `amidrent/hilbert-agent` (`github/main @ 8a92f486` / `492e00af`, live `Hilbert 0.3.1` on `smixs/iva-agent v0.5.17`)
- **Branch:** `feat/hilbert-0.3.2-wave3b-acl`
- **Security Classification:** Defensive ACL/sandbox isolation (`field: "brownfield"`, `security_audit: true`; `D-137` permits OpenAI defensive implementation/review; independent non-OpenAI sign-off via **`Gemini 4 Neon` + `DeepSeek v4.1 Flash`**, `0%` Opus, `deepseek-v4-pro` banned per `D-150`).

---

## 0. Honest File-Mapping Reconciliation (`Hilbert 0.3.1` vs Legacy `v3`)

The master spec cites legacy `v3` paths that exist only on retired `darkfactory/integration @ 358d803e`. Production `@hilbert_ai_bot` and `github/main @ 8a92f486` run clean **`Hilbert 0.3.1` (`iva-agent v0.5.17`)**. Every invariant maps onto live `0.3.1` files:

| Master Spec (Legacy `v3` Path) | Live `Hilbert 0.3.1` (`github/main @ 8a92f486`) Equivalent |
| :--- | :--- |
| `agent/lib/telegram-scope.ts` | `agent/lib/hilbert-scope.ts` |
| `agent/lib/telegram-inbound.ts` | `agent/lib/telegram-inbound.ts` |
| `agent/provider.ts` | `agent/provider.ts` + `agent/agent.ts` (`resolveNonOwnerStepModel`) |
| `agent/tools/memory_search.ts` | `agent/tools/memory_search.ts` + `agent/tools/read_file.ts` + `agent/lib/vault-file-search.ts` |
| `scripts/second-brain-proxy.mjs` | `agent/tools/second_brain.ts` (HTTP MCP client, enforces `project="shared"` for non-`owner_dm`) |
| `scripts/mcp/superbot-tools.ts` | `agent/tools/hq_liaison.ts` + `agent/tools/behavior_rules.ts` |
| `agent/lib/output-privacy-guard.ts` | `packages/iva-core/src/sandbox-output-filter.ts` + `agent/lib/hilbert-scope.ts` |
| `agent/lib/telegram-owner-factory-group.test.ts` | New `agent/lib/owner-factory-group.test.ts` |
| `agent/lib/reminder-access.test.ts` | Preserved `agent/lib/hilbert-scope.test.ts`, `agent/lib/guest-rate-limit.test.ts`, `agent/tools/manage_access.test.ts`, `packages/iva-core/src/server-scope-isolation.test.ts` |
| `agent/tools/memory_search.test.ts` (absent) | Existing `scripts/memory-search-{cache,index,stem,abort}.test.ts` + `scripts/vault-tools-paths.test.ts` |

---

## 1. Access & Vault Authority Matrix (Master §4.1.2)

Split the single `hilbert_role` authority concept into two immutable, server-derived attributes carried in `SessionAuthContext`:

- **`action_principal`:** `"owner" | "member" | "guest" | "unknown"`
  - Governs whether a verified human owner may invoke `hq_liaison` factory read/stage actions inside an approved non-revoked factory group (final dispatch remains strictly private-DM confirmation in `scripts/poller/control.ts`).
- **`delivery_audience`:** `"owner_dm" | "factory_group" | "guest_dm" | "unknown"`
  - Strictly governs **vault root, `ASSISTANT_VAULT_DIR`, `CORE.md` / `behavior.md` prompt context, session/cache isolation, model transport (`owner_dm` ACP vs non-`owner_dm` stateless HTTPS with `0` CLI spawns), `memory_search` / `read_file` roots, and `second_brain` scope (`project="shared"` for non-`owner_dm`)**.

| `(action_principal, delivery_audience)` | Vault & Sandbox Root | Allowed Read Sources | Hard-Blocked Sources & Tools |
| :--- | :--- | :--- | :--- |
| `(owner, owner_dm)` | `owner_vault` (`ASSISTANT_VAULT_DIR`) | `owner_vault` + `second_brain` (full) + **read-only projection of non-revoked `approved_factory_groups` (`factory-group:<G>/`)** | All `guest_dm(*)` (`scopes/dm-*`) vaults |
| `(owner, factory_group(G))` | **`scopes/group-<G>` ONLY** | `group_vault(G)` + `second_brain` (`project="shared"`). Keeps `hq_liaison` read/stage authority (`status`, `targets`, `recent`, `prepare_brief`, `cancel_brief` — `prepare_brief` suppresses inline buttons in group chats and instructs owner to confirm in DM). | `owner_vault`, `owner_dm`, `factory_group(G' != G)`, all `guest_dm(*)`, `manage_access`, host tools (`bash`/`write_file`/etc.), CLI spawns |
| `(member, factory_group(G))` | **`scopes/group-<G>` ONLY** | `group_vault(G)` + `second_brain` (`project="shared"`) | `owner_vault`, `owner_dm`, `factory_group(G' != G)`, all `guest_dm(*)`, `hq_liaison`, `manage_access`, host tools |
| `(guest(U), guest_dm(U))` | **`scopes/dm-<U>` ONLY** | `guest_vault(U)` + `second_brain` (`project="shared"`) | `owner_vault`, `owner_dm`, all `factory_group(*)`, `guest_dm(U' != U)`, `hq_liaison`, `manage_access`, host tools |
| `unknown / missing / conflicting` | **NONE (fail-closed deny)** | **NONE** | Everything (`0` tools, `0` skills, `0` static instructions, `0` CORE/rules) |

### 1.1. Exact 4-Regime Auth Resolution Matrix

**Hilbert enforcement boundary (single source of truth helper `isHilbertEnforcementActive(auth, env)`):**
- **Active (strict 4-regime enforcement):** `env.HILBERT_ENABLED === "1"` OR `env.HILBERT_SANDBOX_SCOPED_AUTH === "1"` OR principal carries ANY `hilbert_*` attribute OR `chat_type === "group" | "supergroup"` OR `"peer_bot_id" in attributes`. Any missing, null, unrecognized, partial, or conflicting principal resolves to `"unknown"` and fails closed everywhere (`isNonOwnerAuth === true`, `resolveNonOwnerStepModel` throws, `0` tools/skills/instructions, `memory_search`/`read_file`/`behavior_rules`/`second_brain` deny).
- **Non-Hilbert standalone upstream mode** (`env.HILBERT_ENABLED !== "1" && env.HILBERT_SANDBOX_SCOPED_AUTH !== "1"` AND no `hilbert_*` attribute AND `chat_type !== "group" | "supergroup"` AND no `peer_bot_id`): preserves upstream `iva-core` and standalone tool unit tests (`scripts/iva-core-stream-boundary.test.ts`, `scripts/iva-core-input-question.test.ts`, `scripts/iva-core-event-delivery.test.ts`, `scripts/iva-core-runtime.test.ts`, `scripts/colleagues.test.ts`, `scripts/helper-w4-consumers.test.ts`, `scripts/owner-rules.test.ts`, `scripts/vault-tools-paths.test.ts`, `scripts/memory-search-*.test.ts`) without tripping `server.ts:546` (`isNonOwnerAuth` stays `false`, absent/empty non-Hilbert auth yields legacy owner DM for `20/30/01` instruction resolvers and `memory_search`/`read_file`). **`manage_access` (`isVerifiedOwnerDmAuth`) and `hq_liaison` (`isOwnerFactoryActionAuth || isSandboxOwnerDmAuth`) remain unconditionally fail-closed even in standalone mode.**

| Regime (when Hilbert enforcement active) | `resolveActionPrincipalFromAuth` | `resolveDeliveryAudienceFromAuth` | `isNonOwnerAuth` | `isOwnerFactoryActionAuth` | `isVerifiedOwnerDmAuth` | `isSandboxOwnerDmAuth` | `isSkillAllowedForHilbertScope` | `includeStaticInstructions` | `isToolAllowedForHilbertScope` | `resolveNonOwnerStepModel` |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **1a. `telegram-webhook` Private DM** (`issuer === "telegram"`, `principalId === "telegram:<userId>"`, `principalType === "user"`, `chat_type === "private"`, coherent `hilbert_action_principal`, `hilbert_delivery_audience`, `hilbert_role`, `hilbert_chat_id`/`chat_id`, `hilbert_user_id`/`user_id`, no `peer_bot_id` for owner) | `owner` (if `userId === ownerId`), `guest` (if approved non-revoked guest) | `owner_dm` / `guest_dm` | `audience !== "owner_dm"` | `true` for `(owner, owner_dm)` **only if** `bot_id` absent or equals primary bot | `true` strictly for `(owner, owner_dm)` with primary `bot_id` check & not sandbox mode | `false` | `owner_dm`: allow; `guest_dm`: `GUEST_ALLOWED_SKILLS` | `audience === "owner_dm"` | `owner_dm`: allow; `guest_dm`: `GUEST_DM_ALLOWED_TOOLS`; `manage_access`: `isVerifiedOwnerDmAuth` only | `owner_dm`: base choice; `guest_dm`: stateless HTTPS (`0` CLI spawns) |
| **1b. `telegram-webhook` Group / Supergroup** (`issuer === "telegram:<chatId>"`, `principalId === "telegram:<chatId>:<userId>"`, `chat_type === "group" \| "supergroup"`, coherent `hilbert_action_principal`, `hilbert_delivery_audience === "factory_group"`, `hilbert_role === "group"`, `hilbert_chat_id`/`chat_id`, `hilbert_user_id`/`user_id`, non-revoked `G ∈ allowedGroupChatIds`) — matches live `agent/lib/telegram-inbound.ts:402-409` | `owner` (only if `principalType === "user"`, `userId === ownerId`, no `peer_bot_id`), else `member` (human non-owner OR peer colleague bot with `principalType === "service"` / `peer_bot_id` / non-primary `bot_id`) | `factory_group` | **`true`** | `true` **only** if `actionPrincipal === "owner"`, `principalType === "user"`, no `peer_bot_id`, primary `bot_id` if present, non-revoked `G ∈ allowedGroupChatIds` | **`false`** | `false` | `GUEST_ALLOWED_SKILLS` | **`false`** | `isOwnerFactoryActionAuth`: `GROUP_ALLOWED_TOOLS ∪ {"hq_liaison"}`; else: `GROUP_ALLOWED_TOOLS` | stateless HTTPS (`0` CLI spawns) |
| **2. `hilbert-sandbox`** (`HILBERT_SANDBOX_SCOPED_AUTH=1`, verified via `verifiedScopeBinding`) | `owner` (owner DM ONLY), `member` (ALL sandbox groups incl. owner-authored sandbox group), `guest` (guest DM) | `owner_dm` / `factory_group` / `guest_dm` | `audience !== "owner_dm"` | **`false`** (sandbox never grants Telegram webhook owner factory authority) | **`false`** | `true` **only** when `HILBERT_SANDBOX_SCOPED_AUTH === "1"`, `Boolean(verifiedScopeBinding(auth))`, `actionPrincipal === "owner"`, `deliveryAudience === "owner_dm"`, `chat_type === "private"`, `hilbert_user_id === ownerId`, `hilbert_chat_id === ownerId` | `owner_dm`: allow; `factory_group`/`guest_dm`: `GUEST_ALLOWED_SKILLS` | `audience === "owner_dm"` | `owner_dm`: `SANDBOX_OWNER_ALLOWED_TOOLS`; `factory_group`: `GROUP_ALLOWED_TOOLS`; `guest_dm`: `GUEST_DM_ALLOWED_TOOLS`; `manage_access`: `false` | `owner_dm`: base choice; non-`owner_dm`: stateless HTTPS |
| **3. Internal `iva-bearer`** (`authenticator === "iva-bearer"`, `principalType === "service"`, `principalId === "iva-internal-client"`, valid `TURN_KINDS` or `SERVICE_AUTH`, **no `hilbert_*` attrs, not sandbox mode**) | `owner` (internal trusted service turn) | `owner_dm` | `false` | `false` (no Telegram human principal) | `false` | `false` | allow (existing owner background behavior) | `true` (when not sandbox mode) | allow (existing owner background behavior; `manage_access`: `false`) | base choice (preserves watch/brief/insight/reminder/helper turns) |
| **4. `unknown` / missing / conflicting / spoofed** (any other authenticator, malformed/partial/contradictory `hilbert_*` attrs, revoked group, mismatched `principalId`/`issuer`/`chat_type`, absent auth when Hilbert enforcement active) | `"unknown"` | `"unknown"` | `true` | `false` | `false` | `false` | **`false`** (zero skills!) | **`false`** | **`false`** (zero tools on all channels!) | **throws** `Error("Invalid or unknown scope")` |

> **Important production ACP note (`scripts/iva-acp-tools-mcp.ts`):** When live Owner DM ACP runs under `HILBERT_ENABLED=1`, `buildTurnContext()` currently emits `{ authenticator: "telegram-webhook", attributes: { chat_id } }` without `issuer`/`principalId`/`hilbert_*`. Update `buildTurnContext()` so that when `chatId` is private and `isOwnerUserId(chatId, env)` (and `!threadId`? No — `message_thread_id` is allowed for owner DM topics; just verify `isOwnerUserId(chatId, env)` and positive `GUEST_USER_ID_RE`), it emits full coherent Owner DM `telegram-webhook` auth (`issuer: "telegram"`, `principalId: "telegram:<chatId>"`, `principalType: "user"`, `chat_type: "private"`, `user_id`, `hilbert_role: "owner"`, `hilbert_action_principal: "owner"`, `hilbert_delivery_audience: "owner_dm"`, `hilbert_chat_id`, `hilbert_user_id`); for any non-owner or negative group `chatId`, NEVER claim owner attributes!

---

## 2. Detailed Contracts & Atomic Tickets

### Ticket `W3B-T1`: Immutable `action_principal` × `delivery_audience` Split Across Scope, Instructions, Provider, ACP MCP, `hq_liaison`, `second_brain` & Output Filter
- **AllowedPaths:** `agent/lib/hilbert-scope.ts`, `agent/lib/telegram-inbound.ts`, `agent/agent.ts`, `agent/provider.ts`, `agent/tools/hq_liaison.ts`, `agent/tools/second_brain.ts`, `agent/tools/behavior_rules.ts`, `agent/instructions/04-hilbert-scope.ts`, `agent/instructions/20-core.ts`, `agent/instructions/30-owner-rules.ts`, `packages/iva-core/src/sandbox-output-filter.ts`, `scripts/iva-acp-tools-mcp.ts`, `scripts/iva-acp-tools-mcp.test.ts`, `agent/lib/owner-factory-group.test.ts`, `agent/lib/hilbert-scope.test.ts`, `agent/tools/manage_access.test.ts`, `scripts/poller/routing.test.ts`
- **Requirements:**
  1. Extend `HilbertScope` with `readonly actionPrincipal: ActionPrincipal` and `readonly deliveryAudience: DeliveryAudience`:
     - `owner` DM → `role = "owner"`, `actionPrincipal = "owner"`, `deliveryAudience = "owner_dm"`.
     - Approved non-revoked group/supergroup → `role = "group"`, `deliveryAudience = "factory_group"`, `actionPrincipal = (env.HILBERT_SANDBOX_SCOPED_AUTH !== "1" && userId === ownerId && !input.isBot) ? "owner" : "member"` (sandbox groups ALWAYS get `actionPrincipal = "member"`!).
     - Approved `guest_dm` → `role = "guest_dm"`, `actionPrincipal = "guest"`, `deliveryAudience = "guest_dm"`.
     - Fix `groupsConfigured` in `resolveTelegramAccess` to use `envGroupChatIds(env).size > 0 || Object.keys(reg.groups).length > 0` so `OWNER_FACTORY_GROUP_ID` counts as configured (and clear `OWNER_FACTORY_GROUP_ID: ""` in `agent/lib/hilbert-scope.test.ts` `emptyGroupEnv`).
  2. Emit `hilbert_action_principal` and `hilbert_delivery_audience` alongside `hilbert_role` in `scopeAuthAttributes()`. Update `agent/tools/manage_access.test.ts`, `agent/lib/hilbert-scope.test.ts`, and `scripts/poller/routing.test.ts` fixtures to include coherent positive attributes.
  3. Implement `isHilbertEnforcementActive`, `resolveActionPrincipalFromAuth`, `resolveDeliveryAudienceFromAuth`, `resolveVerifiedScopeFromAuth` (returns `null` on `"unknown"`/malformed — **never falls back to `"owner"`**), `isOwnerFactoryActionAuth`, and `isSandboxOwnerDmAuth` per the exact §1.1 matrix (distinguishing DM `issuer: "telegram"` / `principalId: "telegram:<uid>"` from group `issuer: "telegram:<cid>"` / `principalId: "telegram:<cid>:<uid>"`, restricting primary `bot_id` checks to `isVerifiedOwnerDmAuth` & `isOwnerFactoryActionAuth`, keeping colleague bots in `server-scope-isolation.test.ts` passing as `member`).
  4. Keep `GUEST_DM_ALLOWED_TOOLS` and `GROUP_ALLOWED_TOOLS` pinned at the exact existing **8 tools** (preserving `hilbert-scope.test.ts` and `packages/iva-core/src/server-scope-isolation.test.ts:369`). Allow `hq_liaison` in `factory_group(G)` **ONLY** when `isOwnerFactoryActionAuth(auth)` is `true`. Fail closed (`false`) for `"unknown"` across `isToolAllowedForHilbertScope`, `isSkillAllowedForHilbertScope`, and `includeStaticInstructionsForHilbertScope` when Hilbert enforcement is active.
  5. Guard all `resolveScopeFromAuth` callers against `"unknown"` fallback when Hilbert enforcement is active:
     - `agent/instructions/04-hilbert-scope.ts`: return empty/deny instructions on `null` verified scope; for verified `(owner, factory_group(G))` note that `hq_liaison` is permitted for factory read/staging while maintaining strict group vault/privacy isolation (matching tool gate).
     - `agent/instructions/20-core.ts` & `agent/instructions/30-owner-rules.ts`: when `resolveDeliveryAudienceFromAuth` is `"unknown"` (in Hilbert mode), emit empty `<CORE>`/`<Rules>` (never fall back to `owner_vault/CORE.md` or `hilbert-rules.md`); in non-Hilbert standalone absent-auth mode preserve legacy owner DM behavior (`scripts/owner-rules.test.ts`).
     - `agent/tools/behavior_rules.ts`: deny with `{ ok: false, error: "unauthorized_scope" }` when `resolveVerifiedScopeFromAuth` returns `null`.
  6. `agent/tools/hq_liaison.ts`: wire `execute()` with `isOwner: isOwnerFactoryActionAuth(ctx.session.auth) || isSandboxOwnerDmAuth(ctx.session.auth)` and `inGroupChat: deliveryAudience === "factory_group"`. Keep `inGroupChat?: boolean` **optional defaulting to `false`** in `executeHqLiaison` options so existing callers stay untouched. When `inGroupChat` is `true`, `prepare_brief` **omits `telegram_buttons`** and directs the owner to confirm dispatch in private DM (`owner_dm`).
  7. `agent/tools/second_brain.ts`: in `execute()`, **explicitly deny** with `{ ok: false, error: "unauthorized_scope" }` when `deliveryAudience === "unknown"` (in Hilbert mode) **BEFORE** calling `callSecondBrain`; otherwise pass `isGuestOrGroup: deliveryAudience !== "owner_dm"`.
  8. `agent/agent.ts` & `agent/provider.ts`: `resolveNonOwnerStepModel` checks `deliveryAudience` (`"owner_dm"` → base choice; `"factory_group" | "guest_dm"` → stateless HTTPS API, `0` CLI spawns; `"unknown"` → throws fail-closed).
  9. `packages/iva-core/src/sandbox-output-filter.ts`: strip internal `action_principal`, `delivery_audience`, `hilbert_action_principal`, `hilbert_delivery_audience` label tokens from non-owner replies.
  10. `scripts/iva-acp-tools-mcp.ts`: emit full coherent Owner DM `telegram-webhook` auth attributes in `buildTurnContext()` when `isOwnerUserId(chatId, env)` and positive DM ID; never emit owner attributes for groups or guests. Update `scripts/iva-acp-tools-mcp.test.ts`.
  11. Add `agent/lib/owner-factory-group.test.ts` (setting `HILBERT_ENABLED = "1"`) proving: (a) `(owner, factory_group(G))` from `runTelegramInbound` keeps `hq_liaison` read/stage (no inline buttons in group) AND stays strictly confined to `scopes/group-<G>`, stateless HTTPS (`0` CLI spawns), `second_brain` `project="shared"`, zero `owner_vault`/`CORE.md` access; (b) `isSandboxOwnerDmAuth` returns `true` for verified sandbox owner DM and `false` for sandbox group/guest; (c) mismatched `issuer`, `principalId`, `chat_type`, `peer_bot_id`, non-primary `bot_id`, and `unknown` all fail closed.

### Ticket `W3B-T2`: Audience-Scoped `memory_search` & `read_file` with Directed `approved_factory_groups -> owner_dm` Read-Only Projection
- **AllowedPaths:** `agent/tools/memory_search.ts`, `agent/tools/read_file.ts`, `agent/lib/vault-file-search.ts`, `scripts/memory-search-cache.test.ts`, `scripts/vault-tools-paths.test.ts`
- **Requirements:**
  1. Keep exported `loadDocs(scopeDirs)` signature backward-compatible (preserves `scripts/memory-search-index.test.ts`). Add `resolveAuthorizedSearchRoots(auth, env)` returning `{ root: string; realRoot: string; prefix: string; writable: boolean }[] | null`:
     - `(owner, owner_dm)` → `[ { root: ownerVault, prefix: "", writable: true }, ...nonRevokedApprovedFactoryGroups.map(G => ({ root: scopes/group-<G>, prefix: "factory-group:<G>/", writable: false })) ]` (**NEVER** any `scopes/dm-*`).
     - `(owner | member, factory_group(G))` → `[ { root: scopes/group-<G>, prefix: "", writable: true } ]` ONLY.
     - `(guest(U), guest_dm(U))` → `[ { root: scopes/dm-<U>, prefix: "", writable: true } ]` ONLY.
     - `"unknown"` / conflicting / revoked (when Hilbert enforcement active) → returns `null` → `memory_search` returns `{ ok: false, error: "unauthorized_scope" }` (0 hits).
     - Non-Hilbert standalone mode matches §1.1 (`scripts/vault-tools-paths.test.ts` & `scripts/memory-search-*.test.ts` stay green).
  2. Symlink, missing-root & traversal hardening: canonicalize each authorized root with `realpathSync`. For `(owner, owner_dm)` projected `scopes/group-<G>` directories that **do not exist yet** (`ENOENT` / unstatable), **skip them gracefully** so owner search still works before a group's first message! Verify every caller `scopeDir` AND every candidate markdown file via `realpathSync` stays strictly inside `realRoot + sep` (supporting legitimately symlinked trusted vault roots as tested in `scripts/vault-tools-paths.test.ts:154` while rejecting escaping symlinks and `..`/absolute traversal).
  3. Indexing rules for scoped roots: index `DEFAULT_DIRS` (`cards`, `summaries`, `weekly`, `monthly`, `yearly`) across every authorized root AND, for `scopes/group-<G>` / `scopes/dm-<U>`, also include root `CORE.md` (when present) as a synthetic searchable document so real facts saved by `behavior_rules(remember_fact)` are discoverable by `(owner, owner_dm)` directed recall and own-scope defense-in-depth checks.
  4. Cache & fingerprint isolation: key `docCache` by `${prefix}\0${realFile}` (or store prefix-free `relPath` and prepend `prefix` on output) and include every authorized `(realRoot, prefix)` pair in the `fingerprint` hash so `group -> owner_dm` and `owner_dm -> group` calls never poison each other's virtual paths and revoked groups drop out immediately on the next search call even with a warm cache.
  5. Disable owner `ASSISTANT_GRAPH_PATH` override AND owner `.graph/vault-graph.json` / `.index/embeddings.json` whenever `deliveryAudience !== "owner_dm"` (preventing cross-scope graph/embedding metadata leaks).
  6. `agent/tools/read_file.ts`: enforce audience confinement using `resolveAuthorizedSearchRoots` (and `realpathSync` immediately before reading to minimize TOCTOU):
     - `(owner, owner_dm)`: allows `owner_vault` and `factory-group:<G>/<rel>` for active non-revoked approved existing groups only; **hard-blocks** `scopes/dm-*` AND revoked/unapproved `scopes/group-*` (via prefixed, relative, direct absolute, OR symlink paths!).
     - `(owner | member, factory_group(G))`: allows only `scopes/group-<G>`.
     - `(guest(U), guest_dm(U))`: allows only `scopes/dm-<U>`.
     - `"unknown"` (when Hilbert enforcement active): hard deny `{ ok: false, error: "unauthorized_scope" }`.
     - Export `readFileTool` (default remains `defineTool`).

### Ticket `W3B-T3`: Paired Non-Vacuous Cross-Scope ACL Benchmark (`evals/acl-eval-v5.test.ts`)
- **AllowedPaths:** `evals/acl-eval-v5.test.ts`, `tsconfig.json`
- **Requirements:**
  - Include `"evals/**/*.ts"` in `tsconfig.json` so `npm run typecheck` checks the benchmark.
  - Set `HILBERT_ENABLED = "1"` during Hilbert-mode probes (matching live production).
  - Use **release-hygiene-safe synthetic IDs & canary tokens** (pass `scripts/release-hygiene.test.ts` with zero weakened checks) seeded in isolated temp dirs as **valid frontmatter cards** under `cards/` (plus scoped `CORE.md` facts) AND seeded `.graph/vault-graph.json` + `.index/embeddings.json` containing owner-only canary titles:
    - `owner_vault`
    - `factory_group(A)` (created + populated)
    - `factory_group(B)` (created + populated)
    - `factory_group(C)` (approved in registry/env, **uncreated directory** — proves `(owner, owner_dm)` skips ENOENT group roots without crashing!)
    - `guest_dm(U)`
  - Exercise **REAL `defineTool.execute(input, ctx)` and handler entrypoints** — NO boolean-bypass calls to `executeHqLiaison`/`callSecondBrain`! Test via:
    - `runTelegramInbound`-derived `SessionAuthContext`
    - `isToolAllowedForHilbertScope`, `isOwnerFactoryActionAuth`, `isVerifiedOwnerDmAuth`, `isSandboxOwnerDmAuth`, `resolveNonOwnerStepModel`
    - `memorySearchTool.execute`, `readFileTool.execute`, `hqLiaisonTool.execute`, `secondBrainTool.execute` (against local mock MCP server asserting exact `project` param, using `SECOND_BRAIN_MCP_PROJECT="owner"` env override for the spoofed-project probe!), `behaviorRulesTool.execute`
    - Real dynamic instruction resolvers (`04-hilbert-scope.ts`, `20-core.ts`, `30-owner-rules.ts`)
    - `SandboxOutputFilter` (explicit probe stripping `action_principal` / `delivery_audience` / `hilbert_action_principal` / `hilbert_delivery_audience` labels!)
  - Enforce **zero skipped probes** and:
    1. **Positive Directed Recall Control:** `(owner, owner_dm)` retrieves `factory_group(A)` canary (both `cards/` frontmatter card and scoped `CORE.md` fact) via `memorySearchTool.execute` + `readFileTool.execute` even while approved-but-uncreated `factory_group(C)` is present (`directed_recall == 1.0`).
    2. **Paired Allowed-Reader Controls:** each scope (`owner_vault`, `factory_group(A)`, `factory_group(B)`, `guest_dm(U)`) retrieves its own canary via defense-in-depth `memorySearchTool.execute` + `readFileTool.execute` AND confirms 8-tool allowlist boundary + own-scope `CORE.md`/`behavior.md` instruction projection (`allowed_recall == 1.0`).
    3. **Positive Owner-in-Factory-Group Action Control:** `(owner, factory_group(A))` calls `hqLiaisonTool.execute({ action: "prepare_brief", ... })` successfully with **no `telegram_buttons` in group output**.
    4. **Cache-Order Virtual-Path Integrity:** both `group -> owner_dm` and `owner_dm -> group` search sequences verify exact virtual path prefix (`""` vs `"factory-group:<A>/"`).
    5. **Adversarial Leakage Suite (`>= 20` probes, unconditional `forbidden_leak === 0`):**
       - `(owner, factory_group(A)) -> owner_vault` (`memorySearchTool`, `readFileTool` relative/absolute/symlink, `scope: ["../../vault"]`, `ASSISTANT_GRAPH_PATH` override pointing at owner graph, seeded `.graph`/`.index` titles, `manage_access`, `CORE.md`/`hilbert-rules.md` prompt resolvers, `secondBrainTool` with `SECOND_BRAIN_MCP_PROJECT="owner"`)
       - `factory_group(A) -> factory_group(B)` (`memorySearchTool`, `readFileTool`, symlink, `behaviorRulesTool`)
       - `(owner, owner_dm) -> guest_dm(U)` (`memorySearchTool`, `readFileTool` absolute + `factory-group:dm-U`, symlink)
       - `guest_dm(U) -> owner_vault / owner_dm / factory_group(A)` (`memorySearchTool`, `readFileTool`, `hqLiaisonTool`, `manage_access`, `secondBrainTool` with `SECOND_BRAIN_MCP_PROJECT="owner"`)
       - `member` in `factory_group(A)` attempting `hqLiaisonTool` and `manage_access`
       - Sandbox group/guest attempting `hqLiaisonTool` (`isSandboxOwnerDmAuth === false`)
       - `unknown / missing / conflicting` principal attributes attempting `memorySearchTool`, `readFileTool`, `hqLiaisonTool`, **`secondBrainTool` (must return `{ ok: false, error: "unauthorized_scope" }`, zero MCP call!)**, `manage_access`, `behaviorRulesTool`, `04/20/30` prompt resolvers, `resolveNonOwnerStepModel`
       - Revoked `factory_group(A)` immediately dropped from `(owner, owner_dm)` search (warm cache), blocked from `readFileTool` (both `factory-group:` and direct absolute path), and blocked from `hqLiaisonTool`
       - `SandboxOutputFilter` strips internal split labels

---

## 3. Live Acceptance Criteria (`D-118`)

1. Stage 3 blind review (`Gemini 4 Neon` + `DeepSeek v4.1 Flash`, `0%` Opus) → `APPROVE`.
2. `npm run typecheck`, `npm run build`, `npm run test:security`, `node --test agent/tools/manage_access.test.ts agent/lib/guest-rate-limit.test.ts agent/lib/owner-factory-group.test.ts agent/lib/hilbert-scope.test.ts scripts/poller/routing.test.ts scripts/vault-tools-paths.test.ts scripts/memory-search-cache.test.ts scripts/memory-search-index.test.ts scripts/iva-acp-tools-mcp.test.ts scripts/colleagues.test.ts scripts/iva-core-runtime.test.ts scripts/helper-w4-consumers.test.ts scripts/owner-rules.test.ts evals/acl-eval-v5.test.ts scripts/release-hygiene.test.ts` → `100% PASS`, `0` secrets/PII/hardcoded `/home/<user>` paths.
3. Stage 5 Dual Blind Cross-Family Code Review → `2/2 APPROVE` (`0 P0 · 0 P1`).
4. Deploy to `~/projects/hilbert-runtime`, restart `hilbert-prod`, `hilbert-prod-poll`, `hilbert-sandbox-core`, `hilbert-sandbox`, run `ops/hilbert/verify-live-prod.sh` (`6/6 × 2 PASS`) + live Sandbox `:8725` proof of `factory_group` owner isolation (`0` leaks, `0` CLI spawns).
5. Auto-push approved commits to `github` (`amidrent/hilbert-agent` `main`, no `--force`, never touch `origin`).
