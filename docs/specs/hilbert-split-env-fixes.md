# Spec: Hilbert Hub-Mode Split-Env Fixes & Resilience (Rev 3)

- **Status:** Rev 3 (Stage 3 Blind Review R3 Sign-Off — closes R2-01 authored-tree seam + R2 P2 polish)
- **Target Repo / Base:** `amidrent/hilbert-agent` (`github/main @ 366dc24a`)
- **Branch / Worktree:** `feat/hilbert-split-env-fixes` (`~/worktrees/hilbert-split-env-fixes`)
- **Authority:** Owner & CTO directive (`D-118`, `D-150`, `One-Bug Mechanical Gate`)

## 1. Problem Statement & Goals

Live testing of `@hilbert_ai_bot` on `cloud-hub` after the split-env (`HILBERT_HUB_MODE=1`) migration exposed 4 concrete production defects:

1. **Split-env model drift & banned defaults (`D-150`):** `hilbert-prod-poll.service` runs with `IVA_ENV_FILE=~/.config/hilbert-prod/poll.env` (Telegram tokens/allowlist only; `check-prod-env.sh --hub-poll` forbids `MODEL_PROVIDER`/`OPENCODE_MODEL`). Poller commands (`/new`, `/restart`, `/model`, `/think`, `/menu -> Статус`, `/update`) read `poll.env`, find `MODEL_PROVIDER` unset, and fall back to `ollama` + banned `deepseek-v4-pro`. Saving in `/model` writes `MODEL_PROVIDER` into `poll.env`, violating `check-prod-env.sh --hub-poll` and never updating `hilbert.env`.
2. **`/model` exposes unavailable local/CLI providers in hub-mode:** Tapping `Antigravity (Gemini ACP)` in `/model` runs `antigravityStatus` inside `hilbert-prod-poll.service` (restricted `PATH`, `MemoryMax=176M`, no `agy`), causing hangs (`Проверяю Antigravity CLI (agy acp)…`) or cancellations, while `check-prod-env.sh --hub-mode` only permits HTTP providers (`opencode`, `openrouter`, `custom`).
3. **Transient `fetch failed` drops `/menu` silently and breaks OpenCode turns:** `openMenu()` catches `fetch failed` and returns `true` with zero reply to the user; `opencodeFetch` has no retry on pre-response network drops (`fetch failed` / `ECONNRESET` / `UND_ERR_SOCKET`).
4. **Cross-host `hilbert_scope_vault` mismatch breaks migrated sessions:** Persisted `data/sessions/iva_*.json` records store absolute `hilbert_scope_vault` paths from the source host (e.g. `/srv/source-host/.local/state/hilbert-prod/vault`). After cross-host handoff to `cloud-hub` (`/srv/dest-host/.local/state/hilbert-prod/vault`), `telegramScope()` rejects the session with `Invalid or unknown scope`.

### Non-Goals
- No changes to Darkfactory core or `cloud-hub` Gate G 24h soak logic.
- No re-enabling of `deepseek-v4-pro` (`D-150` hard ban).
- **Loopback secret hygiene:** Loopback responses from Core MUST NEVER return raw API keys, bearer tokens, or raw `.env` dumps (`hasKey: boolean` only), and Core/poller MUST NEVER log API keys received in loopback request bodies (`check-key`, `list-models`, `save` may pass user-submitted `key` over `127.0.0.1` only).
- No weakening of `hilbert-scope.ts` isolation or `ops/hilbert/cutover/barrier.ts` state hashing.
- Other `/menu` write screens outside `/model`, `/think`, `/menu -> Статус` (`search`, `rich`, `voice`, `userbot`, `lang`, `crons`, `service`) are out of scope for this patch and tracked as a follow-up (in hub-mode `searchProvider`/`searchHasKey` returned by Core reflects `hilbert.env` defaults only, since `SEARCH_PROVIDER` is not in the `--hub-mode` allowlist).
- No touching `origin` (`smixs/iva-agent`); push strictly to `github` (`amidrent/hilbert-agent`).

---

## 2. Detailed Contracts

### 2.1 Ban `deepseek-v4-pro` (`D-150`) & Eliminate `ollama` Fallback Default
- **Provider-specific model defaults (closing R1-07):**
  - **OpenCode (`opencode`):** default model is `"deepseek-v4.1-flash"`. Remove `"deepseek-v4-pro"` from `MODEL_PROVIDERS.opencode.defaultModel`, `CATALOG.opencode.def`, `CATALOG.opencode.models`, and `OPENCODE_MODELS` in `scripts/setup/network.ts`.
  - **Ollama (`ollama`, explicit opt-in ONLY):** default model is `"deepseek-v4-flash"` (an existing model in `CATALOG.ollama.models`; `deepseek-v4.1-flash` is an OpenCode Go model and is NOT in Ollama's catalog). Remove `"deepseek-v4-pro"` from `MODEL_PROVIDERS.ollama.defaultModel`, `CATALOG.ollama.def`, and `CATALOG.ollama.models`.
  - Update `agent/lib/colleagues.ts` default model maps (`opencode` -> `"deepseek-v4.1-flash"`, `ollama` -> `"deepseek-v4-flash"`), `scripts/setup/steps.ts` recommendations/defaults (`opencode` -> `"deepseek-v4.1-flash"`, `ollama` -> `"deepseek-v4-flash"`), `.env.example` (`MODEL_PROVIDER=opencode`, `OPENCODE_MODEL=deepseek-v4.1-flash`, `OLLAMA_MODEL=deepseek-v4-flash`), and setup wizard golden fixtures (`scripts/fixtures/setup-wizard-fetch.ts`, `scripts/fixtures/setup-wizard/{fresh,reconfigure}.{env,transcript}.txt`).
- **Unset `MODEL_PROVIDER` default -> `"opencode"`:**
  - Replace unset `MODEL_PROVIDER` fallback `"ollama"` with `"opencode"` in:
    - T1 files: `agent/lib/model-provider.ts` (`resolveModelProvider`), `agent/lib/model-auth.ts`, `scripts/lib/model-summary.ts`, `scripts/lib/roll-call.ts`, `scripts/setup/wizard.ts` (including `providerFor()` fallback), `scripts/cli/doctor.ts`, `scripts/cli/version-update-command.ts`, `scripts/update-finish.ts`.
    - T2 files: `scripts/poller/wizards.ts` (`currentConfig`, `wizardUpdates`, `assertHelperModelWindow`), `scripts/lib/menu/status.ts`.
  - Keep `"ollama"` in `MODEL_PROVIDER_NAMES` and `CATALOG` ONLY for explicit opt-in (`MODEL_PROVIDER=ollama`), never as an unset default and never selectable in hub-mode.
- **`ops/hilbert/check-prod-env.sh` updates (closing R1-05):**
  - Reject banned `deepseek-v4-pro` (`D-150`) in `--hub-mode`: fail closed if `OPENCODE_MODEL` or `HELPER_MODEL` equals `deepseek-v4-pro` or `opencode-go/deepseek-v4-pro` (case-insensitive / trimmed).
  - Permit optional `THINKING_EFFORT` (empty string allowed as unset; non-empty must match `minimal|low|medium|high|xhigh|max`) and optional `HELPER_MODEL` (empty string allowed as unset; non-empty must match safe model-id regex `^[A-Za-z0-9._:/-]{1,128}$` and NOT be banned `deepseek-v4-pro` / `opencode-go/deepseek-v4-pro`) in `core:` (`hilbert.env`) so `/model`, `/think`, and "Same as Iva" never break `ExecStartPre` on Core restart.

### 2.2 Core Loopback Model Config API (`HILBERT_HUB_MODE=1`) & Authored-Tree Seam (closing R2-01)
- **Authored-tree boundary (`scripts/authored-tree-guard.test.ts` & `docs/tech-debt.md §3`):**
  - `agent/` MUST NEVER import from `scripts/` and MUST NOT contain dynamic `import()`.
  - Create shared package **`packages/model-config/index.ts`** (zero imports from `agent/` or `scripts/`; depends only on Node builtins and sibling `packages/*` such as `packages/context-window/index.ts` and `packages/reasoning-levels/index.ts`) hosting the shared single-source primitives used by BOTH `agent/lib/telegram-model-config-route.ts` and `scripts/lib/*`:
    - File-only `.env` reader & atomic writer (`readEnvValues`, `upsertEnv`, `parseEnvText`, `formatEnvLine`) — `scripts/lib/env-file.ts` re-exports/delegates to it.
    - `HUB_ALLOWED_PROVIDERS`, `BANNED_MODELS` (`deepseek-v4-pro`, `opencode-go/deepseek-v4-pro`), `isBannedModel(id)`, `isValidHttpsBaseUrl(url)`.
    - HTTP provider model catalog fetch (`fetchHttpModelOptions`), key verification (`checkHttpProviderKey`), and selection validation (`validateHttpModelSelection`) for `opencode`, `openrouter`, `custom`, plus safe model-summary formatting.
  - Register the single explicit edge `"agent/lib/telegram-model-config-route.ts -> ../../packages/model-config/index.ts"` in `scripts/authored-tree-guard.test.ts` (and run `scripts/authored-tree-guard.test.ts` in L1).
- Add `agent/lib/telegram-model-config-route.ts` with route constant `TELEGRAM_MODEL_CONFIG_ROUTE = "/eve/v1/telegram/model-config"`, wired into `agent/channels/telegram.ts` alongside `/eve/v1/telegram/compact`, `/eve/v1/telegram/reset`, and `/eve/v1/telegram/cancel`.
- **Auth:** `verifyTelegramRequest(req, { secretToken: getEnv().TELEGRAM_WEBHOOK_SECRET_TOKEN })` -> `401` on invalid/missing secret.
- **Hub allowlist:** When `process.env.HILBERT_HUB_MODE === "1"`, `HUB_ALLOWED_PROVIDERS = ["opencode", "openrouter", "custom"]` (matches `check-prod-env.sh --hub-mode`).
- **Source of truth & file-only reading:** Core reads and atomically writes its own `IVA_ENV_FILE` (`hilbert.env`) via `readEnvValues(envPath)` / `upsertEnv(envPath, ...)` from `packages/model-config/index.ts` (NOT `readEnvFresh`, so removed keys like `HELPER_MODEL: null` or `THINKING_EFFORT: null` or dropped keys do not resurrect from stale `process.env`), falling back to `process.env` only when the env file does not exist (e.g. unit tests). `poll.env` is NEVER touched.
- **Secret-free response invariant:** Responses MUST NEVER include any API key, bearer token, or raw `.env` dump — only `hasKey: boolean` per provider/search. Error messages MUST NEVER echo submitted keys.
- **Error response shape:** All actions return `{ ok: false, code: string, message: string, status?: number }` on error (`400` bad input / banned model / disallowed provider, `401` unauthorized, `502` upstream probe/catalog error, `500` unexpected IO failure).
- **Actions (`POST /eve/v1/telegram/model-config`):**
  1. `{ action: "get" }`: returns `{ ok: true, config }` where `config` matches existing `currentConfig()` semantics plus display fields:
     - `hubMode: boolean`
     - `provider: ProviderId` (resolved valid provider id, defaulting to `"opencode"`)
     - `providerIsValid: boolean`
     - `providerLabel: string` (matches existing `currentConfig()` convention: valid provider id or `invalid (${raw})`)
     - `providerDisplayName: string` (human label from `CATALOG`, e.g. `"OpenCode"`)
     - `model: string`
     - `helperModel: string | null` (actual model id string when set and non-empty, else `null`)
     - `effort: string | null`
     - `contextWindow: number`
     - `adjustableThinking: boolean`
     - `line: string` (`modelSummary` line, e.g. `"OpenCode · deepseek-v4.1-flash"`)
     - `availableProviders`: array of `{ id, label, auth, hasKey, base?: string, baseVar?, keyVar?, modelVar }` filtered to `HUB_ALLOWED_PROVIDERS` when `hubMode === true`
     - `searchProvider: string`, `searchHasKey: boolean`
  2. `{ action: "list-models", provider, key?, base? }`: enforces hub allowlist when `hubMode === true`, resolves `key` from request or Core's `hilbert.env` (file-only), validates HTTPS `base` for `custom` in hub-mode, calls `fetchHttpModelOptions(...)` from `packages/model-config/index.ts`, strips banned `deepseek-v4-pro` and `opencode-go/deepseek-v4-pro`, returns `{ ok: true, models }` or `{ ok: false, code, message, status? }`.
  3. `{ action: "check-key", provider, key, base? }`: enforces hub allowlist and HTTPS `base` for `custom` in hub-mode, validates key via `checkHttpProviderKey(...)` from `packages/model-config/index.ts`, returns `{ ok: true }` or `{ ok: false, code, message }`.
  4. `{ action: "save", flow: "model" | "think", provider, model, effort?: string | null, helperModel?: string | null, helperSame?: boolean, key?: string, dropKey?: boolean, base?: string }` (closing R1-05 & R2-07):
     - Enforces `HUB_ALLOWED_PROVIDERS` when `hubMode === true`.
     - Rejects banned `deepseek-v4-pro` / `opencode-go/deepseek-v4-pro` for both `model` and `helperModel`.
     - Resolves effective `key` and `base` from request or existing `hilbert.env` (unless `dropKey: true`).
     - In `hubMode === true` with `provider === "custom"`: requires valid `https://` `base` and non-empty `CUSTOM_API_KEY` (matching `check-prod-env.sh --hub-mode`).
     - When `helperSame === true` or `helperModel === null` or `helperModel === ""`, OR when `flow === "model"` changes `provider` from the previously stored provider and `helperModel` is omitted: removes `HELPER_MODEL` cleanly via `upsertEnv(envPath, { ..., HELPER_MODEL: null })` (canonical deletion, never leaves `HELPER_MODEL=""` or a stale helper id from another provider).
     - Validates via `validateHttpModelSelection(...)` from `packages/model-config/index.ts`, writes atomically to Core's `IVA_ENV_FILE` via `upsertEnv(...)`, and returns `{ ok: true, config }` re-read from `IVA_ENV_FILE` (file-only).

### 2.3 Poller Hub-Mode Integration, Wizard State & Split-Env Verification (closing R1-04 & R1-06)
- Add `scripts/poller/model-config-client.ts` for loopback calls to `${HOST}${TELEGRAM_MODEL_CONFIG_ROUTE}` with `x-telegram-bot-api-secret-token` and transient `fetch failed` retry (2 retries, 250ms/600ms backoff, 10s per-attempt timeout).
- **Full hub-mode separation in Poller (`process.env.HILBERT_HUB_MODE === "1"`):**
  - Poller MUST NEVER read `MODEL_PROVIDER`, `*_MODEL`, `*_API_KEY`, `CUSTOM_BASE_URL`, `HELPER_MODEL`, `THINKING_EFFORT`, or write model/provider/key/base settings to `poll.env` (`ENV_PATH`).
  - Every poller call site uses Core's loopback `model-config` API:
    - `currentResetCopy` (`scripts/poller/control.ts`) -> Core `get` (`config.line`, `config.contextWindow`). On temporary Core unavailability, render safe fallback (`OpenCode · deepseek-v4.1-flash`, NEVER `Ollama · deepseek-v4-pro`).
    - `scripts/lib/menu/status.ts` -> Core `get` for `provider`, `model`, `contextWindow`, `effort`, `searchProv`, `hasKey` (with safe `OpenCode · deepseek-v4.1-flash` fallback if Core unreachable).
    - `scripts/poller/update-flow.ts` -> Core `get` for post-update model line.
    - **All wizard paths in `scripts/poller/wizards.ts` (closing R1-06):**
      - `currentConfig`: reads from Core `get` (async hub-mode helper; sync `currentConfig()` remains for non-hub/tests with `"opencode"` default).
      - `showProviderScreen`: renders ONLY `config.availableProviders` returned by Core (`OpenCode Go`, `OpenRouter`, `Custom API` in hub-mode; `ollama`, `codex`, `claude`, `antigravity` are hidden).
      - `pickProvider` / `onWizardProv` / `pickProviderAfterBase` / `onWizardLogin`: fail-closed rejects any provider not in `HUB_ALLOWED_PROVIDERS` when `HILBERT_HUB_MODE === "1"` (e.g., stale callback button) with an immediate clear message and zero CLI spawn (`agy`/`claude`) or `poll.env` access. Reads existing `custom` base from `availableProviders.find(p => p.id === "custom")?.base`, NOT `poll.env`.
      - `askKeyOrShowModels` / `handleWizardText`: checks `hasKey` from Core `get` `availableProviders` (NEVER `poll.env[cat.keyVar]`), and routes key verification through Core `check-key` (NEVER calling local `checkKey` or reading `poll.env`). Existing key skips re-prompting.
      - `showModelScreen` / `loadWizardModels`: calls Core `list-models` (`provider`, optional new `key`/`base`), NEVER reads keys from `poll.env`.
      - `handleThinkCmd`: fetches current config from Core `get` and calls Core `save` (`flow: "think"`), NEVER reads/writes `poll.env`.
      - `wizardSelection` / `wizardUpdates` / `assertHelperModelWindow`: uses cached Core `config` (provider/model/contextWindow/hasKey/base), NEVER reads `poll.env`.
      - `onWizardHelperSame`: in hub-mode calls Core `save` with `helperSame: true` (and in standalone writes `{ HELPER_MODEL: null }` instead of `""`).
      - Saving in `/model` or `/think` delegates to Core `save` (sending `key`/`base` only if entered/changed in wizard, so Core preserves existing `hilbert.env` key/base when omitted); `poll.env` is NEVER modified.
- Outside hub-mode (standalone): `pickCliProvider` / `antigravityStatus` must fail fast when `agy` is absent from `PATH` (no 50s hang).
- **Split-env live verifier (`ops/hilbert/verify-live-prod.sh` & `ops/hilbert/verify-live-prod.test.ts`, closing R1-04 & R2-05):**
  - Detect split-env strictly by `Boolean(poll.IVA_ENV_FILE && core.IVA_ENV_FILE && poll.IVA_ENV_FILE !== core.IVA_ENV_FILE)` (with `HILBERT_HUB_MODE === "1"` controlling hub provider checks; unified-env mode runs whenever `poll.IVA_ENV_FILE === core.IVA_ENV_FILE`).
  - In split-env mode:
    - Run `check-prod-env.sh --hub-mode` on `hilbert.env` and `check-prod-env.sh --hub-poll` on `poll.env`.
    - Assert `core.IVA_ENV_FILE === coreEnvPath` (`hilbert.env`) and `poll.IVA_ENV_FILE === pollEnvPath` (`poll.env`), and verify `core` matches `hilbert.env` while `poll` matches `poll.env` (forbidding model/provider keys in `poll.env`).
    - Verify `/new` and model config via Core loopback `TELEGRAM_MODEL_CONFIG_ROUTE` instead of reading `MODEL_PROVIDER` from `poll.env`.
  - Keep unified-env verification working when `poll.IVA_ENV_FILE === coreEnvPath` (standalone mode).

### 2.4 `/menu` and OpenCode `fetch failed` Reliability
- Add shared transient network error classifier `isTransientNetworkError(error)` in `agent/lib/transient-fetch.ts` and `scripts/lib/transient-fetch.ts` (matching T3 `AllowedPaths`) that detects transient socket/fetch drops (`TypeError: fetch failed`, `ECONNRESET`, `ETIMEDOUT`, `EPIPE`, `ECONNREFUSED`, `EAI_AGAIN`, `UND_ERR_SOCKET`, `UND_ERR_CONNECT_TIMEOUT`, `UND_ERR_HEADERS_TIMEOUT`, `socket hang up`, `other side closed`, `terminated` across `error` and `error.cause` chain) while excluding caller-initiated `AbortError`.
- **`openMenu` (`scripts/poller/control.ts`):**
  - Retry `menu.open(chatId, from)` up to 2 times (3 total attempts, 300ms / 800ms backoff) on transient network errors when `!flows.get(chatId, from)?.msgId` (noting the standard Telegram network edge case where a lost HTTP response after send could produce a duplicate menu, accepted as preferable to silent failure).
  - If all attempts fail, log the error AND send a guaranteed fallback reply via `io.replyImpl(chatId, ...)` explaining the temporary network error so `/menu` never fails silently.
- **`opencodeFetch` (`agent/provider.ts`):**
  - Wrap `fetch(input, { ...init, headers })` with pre-response retry (up to 2 retries, 300ms / 900ms backoff, injectable `fetchFn`/`sleepFn` for deterministic tests) when `fetch` rejects with `isTransientNetworkError(err)` and `!init?.signal?.aborted`.

### 2.5 Cross-Host `hilbert_scope_vault` Normalization (`One-Bug Mechanical Gate`, closing R1-01, R1-02, R1-03)
- **Canonical scope path matching (`agent/lib/hilbert-scope.ts`, closing R1-01):**
  - Add `isCanonicalCrossHostScopeVault(storedVault, scope, env)`, `normalizePersistedScopeVault(auth, env)`, `normalizeSessionRecordScopeVault(record, env)`, and `normalizeSessionVaultsDir(sessionsDir, env)` in `agent/lib/hilbert-scope.ts`.
  - Suffixes MUST match the exact canonical path builder in `buildHilbertScope`:
    - `owner`: absolute POSIX path (`/^\/[^\0]+$/`), zero `.`/`..` path segments, does NOT contain `/scopes/`, and ends with `/${basename(resolvedOwnerVault(env))}`.
    - `guest_dm`: absolute POSIX path, zero `.`/`..` segments, ends with `/scopes/dm-${scope.userId}` (exact match to `buildHilbertScope` `dm-${userId}`).
    - `group`: absolute POSIX path, zero `.`/`..` segments, ends with `/scopes/group-${scope.chatId}`.
  - `normalizePersistedScopeVault` / `normalizeSessionRecordScopeVault` handles both container `{ initiator, current }` (`SessionAuthContext`) and bare `AuthPrincipal` shapes in `pendingTurns[*].auth`.
  - First verifies ALL non-vault identity, issuer, `principalId`, `principalType`, live `resolveTelegramAccess`, `hilbert_role`, `hilbert_scope_id`, `hilbert_delivery_audience`, `hilbert_action_principal`, `hilbert_chat_id`, `hilbert_user_id`, `bot_id`, `peer_bot_id` strictly against `expected = scopeAuthAttributes(scope)`.
  - Any mismatch, traversal (`..`/`.`), symlink, or cross-scope path (e.g. guest path claiming owner or wrong `dm-<id>`/`group-<id>`) is rejected fail-closed (`return null` -> `Invalid or unknown scope`).
- **Zero-conflict barrier lifecycle (closing R1-02 & R1-03):**
  - **NO disk mutation in `agent/instrumentation.ts` and NO edits to `packages/iva-core/src/sessions.ts` or `ops/hilbert/cutover/barrier.ts`.** Because `handoff.ts` runs `checkState()` in `phase === "stack"`, starts Core, and then runs `checkState()` again in `phase === "enable"` against the same signed `p.barrier_sha256`, Core startup MUST NOT rewrite `data/sessions/*.json` on disk.
  - **Runtime in-memory resilience (`agent/lib/hilbert-scope.ts` `telegramScope`):** When `hilbert_scope_vault !== expected.hilbert_scope_vault`, `telegramScope()` checks `isCanonicalCrossHostScopeVault(storedVault, scope, env)`. If valid (and all non-vault attributes match), it returns the fresh `scope` bound to the current host's `expected.hilbert_scope_vault`. Thus migrated sessions work immediately on the very first turn with zero disk mutation prior to `enablePoll()`, and normal subsequent session saves persist the new path naturally.
  - **Post-enable disk normalization in `ops/hilbert/cutover/handoff.ts` (closing R1-02 & R1-03):**
    - In `phase === "enable"`, strictly **AFTER** `await checkState()`, `guard()`, and `enablePoll(...)` have all succeeded (so any pre-enable failure or retry before `enablePoll` sees an untouched `barrier_sha256`), build the destination Core's effective environment explicitly:
      ```ts
      const coreEnv: NodeJS.ProcessEnv = {
        ...process.env,
        ...(await load(join(config, "hilbert.env"))),
        ASSISTANT_DATA_DIR: join(state, "hilbert-prod/data"),
        ASSISTANT_VAULT_DIR: join(state, "hilbert-prod/vault"),
      };
      ```
    - Call `normalizeSessionVaultsDir(join(state, "hilbert-prod/data/sessions"), coreEnv)`, which skips symlinks (`lstatSync`), rewrites ONLY files whose normalized record actually changed, and writes atomically with mode `0600`.
    - Return `{ started: true, normalized_sessions: normalizedCount }`.

---

## 3. Atomic Tickets & AllowedPaths

- **T1 · Defaults & `D-150` Ban (`opencode -> deepseek-v4.1-flash`, `ollama -> deepseek-v4-flash`, unset provider -> `opencode`)**
  - `AllowedPaths`: `agent/lib/model-provider.ts`, `agent/lib/model-auth.ts`, `agent/lib/colleagues.ts`, `scripts/lib/model-catalog.ts`, `scripts/lib/model-summary.ts`, `scripts/lib/roll-call.ts`, `scripts/setup/network.ts`, `scripts/setup/steps.ts`, `scripts/setup/wizard.ts`, `scripts/cli/doctor.ts`, `scripts/cli/version-update-command.ts`, `scripts/update-finish.ts`, `ops/hilbert/check-prod-env.sh`, `.env.example`, `scripts/fixtures/setup-wizard-fetch.ts`, `scripts/fixtures/setup-wizard/**`, plus corresponding `*.test.ts` files (`agent/lib/model-provider.test.ts`, `agent/lib/model-auth.test.ts`, `agent/lib/colleagues.test.ts`, `scripts/lib/model-catalog.test.ts`, `scripts/lib/model-summary.test.ts`, `scripts/lib/roll-call.test.ts`, `scripts/setup/*.test.ts`, `scripts/cli/*.test.ts`, `ops/hilbert/*.test.ts`).
- **T2 · Shared `packages/model-config` + Core Loopback Model Config API + Poller Hub-Mode Integration + Split-Env Verifier**
  - `AllowedPaths`: `packages/model-config/index.ts` (new), `packages/model-config/index.test.ts` (new), `scripts/lib/env-file.ts`, `scripts/authored-tree-guard.test.ts`, `agent/lib/telegram-model-config-route.ts` (new), `agent/lib/telegram-model-config-route.test.ts` (new), `agent/channels/telegram.ts`, `scripts/poller/model-config-client.ts` (new), `scripts/poller/model-config-client.test.ts` (new), `scripts/poller/control.ts`, `scripts/poller/wizards.ts`, `scripts/poller/update-flow.ts`, `scripts/lib/menu/status.ts`, `scripts/lib/menu/index.ts`, `ops/hilbert/verify-live-prod.sh`, `ops/hilbert/verify-live-prod.test.ts`, plus corresponding `*.test.ts` files (`scripts/poller/*.test.ts`, `scripts/lib/menu/*.test.ts`, `agent/channels/telegram.test.ts`).
- **T3 · `/menu` & OpenCode `fetch failed` Retry + Guaranteed User Reply**
  - `AllowedPaths`: `agent/lib/transient-fetch.ts` (new), `agent/provider.ts`, `agent/provider.test.ts`, `scripts/lib/transient-fetch.ts` (new), `scripts/poller/control.ts`, `scripts/poller/control.test.ts`.
- **T4 · Cross-Host `hilbert_scope_vault` Normalization (`One-Bug Mechanical Gate`)**
  - `AllowedPaths`: `agent/lib/hilbert-scope.ts`, `agent/lib/hilbert-scope.test.ts`, `ops/hilbert/cutover/handoff.ts`, `ops/hilbert/cutover/handoff.test.ts`.

---

## 4. Verification & Live Acceptance Criteria (`D-118`)

1. **L1 Automated Suite (on `cloud-worker`):**
   - Targeted unit tests across T1–T4 (`authored-tree-guard`, `packages/model-config`, `model-provider`, `model-auth`, `model-catalog`, `model-summary`, `roll-call`, `telegram-model-config-route`, `model-config-client`, `wizards`, `wizards-callback`, `control`, `menu/status`, `provider`, `hilbert-scope`, `handoff`, `verify-live-prod`, `colleagues`, `setup/*`, `cli/doctor`, `cli/config`) + `npm run typecheck` + `npm run test:security`.
   - Mechanical Gate tests verifying:
     - Zero `ollama` in unset provider defaults and zero `deepseek-v4-pro` in runtime defaults, catalogs, `.env.example`, or setup fixtures.
     - `/model` in hub-mode hides `ollama`/`antigravity`/`claude`/`codex`, rejects stale `antigravity` tap immediately without spawning `agy`, preserves existing key/base from Core `get` without reading `poll.env`, and `Same as Iva` removes `HELPER_MODEL` cleanly so both `check-prod-env.sh --hub-mode` and `--hub-poll` pass.
     - Core route file-only reading: removing a key/effort/helper via `save` is immediately reflected by subsequent `get` without resurrecting stale `process.env`.
     - `/menu` retries transient `fetch failed` and sends a guaranteed fallback error message if all retries fail.
     - `opencodeFetch` retries transient `fetch failed` and succeeds on recovery, respects `AbortSignal`.
     - Cross-host `hilbert_scope_vault` normalization passes for `owner`, `guest_dm` (`/scopes/dm-<userId>`), and `group` (`/scopes/group-<chatId>`) both in-memory (`telegramScope`) and post-enable in `handoff.ts` using destination `coreEnv` (`~/.local/state/hilbert-prod/...`), fails closed for traversal/cross-scope/symlink tampering, and proves full `stack -> enable` handoff succeeds with unmodified `barrier_sha256` before `enablePoll()`.
2. **Stage 5 Dual Blind Cross-Family L2 Review:**
   - 5A (`DeepSeek v4.1 Flash`) + 5B (`GPT-6.3 Astra` / `Gemini Helium`), both `APPROVE` with `0 P0 / 0 P1`.
3. **Worker Live Split-Env Loopback E2E Verification (`D-118`):**
   - Spin up real split-env `hilbert.env` + `poll.env` + real Core HTTP server on loopback + poller client calls verifying `/new`, `/model`, `/menu`, `check-prod-env.sh --hub-mode`, `check-prod-env.sh --hub-poll`, `verify-live-prod.sh`, and cross-host session recovery end-to-end.
4. **Push & `cloud-hub` Live Rollout Verification (`D-118`):**
   - Clean 0-PII/0-secret push to `github/main` (`amidrent/hilbert-agent`).
   - Verify live rollout on `cloud-hub` after Gate G (`08:54Z`) and report final proof to CTO (`thr_jfhuxxrcjq`).
