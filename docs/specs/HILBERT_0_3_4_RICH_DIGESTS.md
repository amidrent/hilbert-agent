# Hilbert `0.3.4` — Rich Swiss-Card Digests, `link_preview` Control & Tracked Repos (Rev 2)

- **Target Repo & Base:** `amidrent/hilbert-agent` (`github/main @ 527fd2d8`, live `Hilbert 0.3.3`)
- **Branch:** `feat/hilbert-0.3.4-rich-digests`
- **Owner Decisions:**
  1. Rich digest format inspired by *Tezort Kanevsky* (`neuraldeepchat/104542`): **1 crisp HTML→PNG cover card** (rendered offline via local headless Chromium, `$0`, sharp Cyrillic typography, Swiss editorial palette) **followed by concise Markdown commentary** (formatted by `agent/lib/telegram-format.ts` into Telegram HTML with breathing room, clickable `[label](https://...)` links, and `<details><summary>…</summary>…</details>` collapsible `<blockquote expandable>` blocks — NEVER raw `<a href>` or raw `<blockquote expandable>` from the model!).
  2. **Disable Telegram `link_preview_options`** for digests and multi-link replies on **BOTH** the interactive Telegram channel (`agent/channels/telegram.ts`) **AND** the scheduled cron/reminder transport (`scripts/lib/telegram-send.ts`).
  3. **Remove «Штаб / factory»** completely from personal digests (project statuses stay on-demand only).
  4. **3 separate cadences (`Europe/Moscow`):**
     - Daily `09:00` (`0 9 * * *`, `r-morning-digest`): AI/ML news + «what you missed» across ALL Second Brain chats/channels (not a single chat).
     - Tue & Fri `19:00` (`0 19 * * 2,5`, `r-framework-releases`): deterministic GitHub releases for tracked repos (silent `<!-- iva:none -->` alone when empty).
     - Sunday `18:00` (`0 18 * * 0`, `r-weekly-radar`): top weekly starred AI/agent repos + best long-form posts/threads from Second Brain.
  5. **Starter tracked repos** = agentic stack + real Hilbert/project dependencies (NO ML-inference repos like `vllm`/`sglang`): `smixs/iva-agent`, `nyxandro/osinara`, `ilkruglov/osinara`, `modelcontextprotocol/typescript-sdk`, `vercel/ai`, `colinhacks/zod`, `openai/codex`, `anthropics/claude-code`, `google-gemini/gemini-cli`, `pydantic/pydantic-ai`.
- **Explicit Non-Goals:**
  - `digest_card` and `tracked_repos` are **prod Owner DM + cron `iva-bearer` owner tools ONLY** (NOT added to `GUEST_DM_ALLOWED_TOOLS`, `GROUP_ALLOWED_TOOLS`, or `SANDBOX_OWNER_ALLOWED_TOOLS` — sandbox Core has no Chromium/GitHub requirement).
  - `digest_card` is **render-only** (no `send` flag); delivery uses the existing `send_file` tool.
  - `scripts/iva-acp-tools-mcp.ts` already routes brokered prod turns through `ToolBroker` (`server.ts:447`); direct non-broker stdio fallback is out of scope.
  - `packages/iva-core/src/turn-outcome.ts` is untouched: `<!-- iva:no-preview -->` MUST NOT be combined with `<!-- iva:none -->`.

---

## 1. Atomic Tickets & Contracts

### Ticket `DIG-T1`: `link_preview_options` Suppression (Channel + Cron) & Offline Swiss-Card PNG Renderer
- **AllowedPaths:** `agent/lib/telegram-delivery.ts`, `agent/lib/telegram-delivery.test.ts`, `agent/lib/outbox.ts`, `agent/lib/outbox.test.ts`, `agent/channels/telegram.ts`, `agent/channels/telegram.test.ts`, `scripts/lib/telegram-send.ts`, `scripts/lib/telegram-send.test.ts`, `agent/lib/digest-card.ts`, `agent/lib/digest-card.test.ts`, `agent/tools/digest_card.ts`, `agent/tools/digest_card.test.ts`, `scripts/evals/detectors.ts`
- **Requirements:**
  1. **Unified Leading-Marker Parser (`agent/lib/telegram-delivery.ts`):**
     - Replace single-match `SILENT_MARKER` parsing with a deterministic **loop** stripping leading `<!-- iva:silent -->` and `<!-- iva:no-preview -->` markers in **either order** (returning `{ text, silent, noPreview }`).
     - Keep `parseTelegramDelivery(message)` returning `{ text, silent, noPreview }` (fully backward-compatible with callers destructuring `{ text, silent }`) and export `parseTelegramPreview(message)` + `shouldDisableLinkPreview(html, explicitNoPreview)`.
     - `shouldDisableLinkPreview(html, explicitNoPreview)` returns `true` when `explicitNoPreview === true` OR `html` contains **`>= 2` distinct `<a href="https://...">` / `<a href="http://...">` targets** across the **whole message** (computed before chunk splitting!).
     - Wire marker stripping + `noPreview` across **ALL** callers: `agent/channels/telegram.ts` (both final reply and tool-calls draft path), `agent/lib/outbox.ts` (`OutboxTransport` gains optional `disablePreview?: boolean` option passed to BOTH `sendHtml(html, opts?)` and `sendPlain(text, opts?)` so chunked replies and `htmlToPlain` fallbacks preserve `disablePreview: true`, AND `sendThroughOutbox(message, transport, { limit, alwaysRich, disablePreview })` computes `effectiveDisablePreview = Boolean(disablePreview) || hasAtLeastTwoDistinctLinks(renderedTextParts)` across rendered HTML of non-widget text parts before chunking!), and **`scripts/lib/telegram-send.ts`** (`sendTelegramHtml` + `messageTransport.sendHtml` / `sendPlain`).
     - **Rich-message bypass guard (`alwaysRich`-safe):** Whenever **`!alwaysRich && effectiveDisablePreview && !hasRichButtons(text)`**, **skip `sendRichFirst` and route directly through the HTML `sendMessage` path** (`parse_mode: "HTML"` + `link_preview_options: { is_disabled: true }`). When `alwaysRich === true` (`iva post` / `sendTelegramRich`), skip auto-preview bypass so `sendRich` is always attempted!
     - Keep `parseTelegramPreview(message): { text: string; noPreview: boolean }` exported alongside `parseTelegramDelivery(message): { text: string; silent: boolean; noPreview: boolean }`.
     - When `disablePreview === true`, include `link_preview_options: { is_disabled: true }` in the Bot API `sendMessage` payload. Single-link ordinary replies without `<!-- iva:no-preview -->` preserve default Telegram link previews.
     - Explicitly document: **never combine `<!-- iva:no-preview -->` with `<!-- iva:none -->`** (`<!-- iva:none -->` must stand alone).
  2. **Offline Swiss Editorial HTML→PNG Renderer (`agent/lib/digest-card.ts`):**
     - Strict `zod` schema `DigestCardInput`: `kicker` (1–40), `title` (1–90), `dateLabel` (1–40), `slug` (optional, sanitized to `/^[a-z0-9][a-z0-9-]{0,39}$/u`, fallback `"digest"`), `sections` (1–4 sections, each `heading` 1–50 + 1–5 `items` with `headline` 1–120, `takeaway` 1–160, optional `sourceLabel` 1–40, optional `meta` 1–30).
     - Palette tokens (normative inline values mirrored from `agent-catalog/library/design/palettes/swiss.yaml`): `#F6F4F0` matte paper, `#FFFFFF` panels, `#141414` ink & 1px/2px rules, `#C1121F` 6px top bar & vermilion tag, `#1D3557` navy accents, `border-radius: 0`. Cyrillic-verified system fonts (`"Clear Sans", "DejaVu Sans", "Cantarell", sans-serif`; mono `"DejaVu Sans Mono", monospace`).
     - **Strict XSS & offline hardening:**
       - HTML-escape ALL dynamic fields and interpolate them **strictly into HTML text nodes** (NEVER into `<style>`, `style="..."`, `href`, or `src` attributes!).
       - Zero external URLs, scripts, images, or remote fonts; include `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;">`.
       - Compute bounded viewport height `clamp(640, estimatedHeight, 2400)` (`width = 1080`).
       - Write `card.html` into a private `0700` `mkdtempSync` directory (`0600`).
       - Discover Chrome via `HILBERT_CHROME_BIN`, `~/.cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell` (latest sorted), or `PATH` (`chromium` / `google-chrome`).
       - Spawn with `shell: false`, **detached process group** (`detached: true`, kill `-pid` with SIGTERM then SIGKILL fallback on timeout 20s or `abortSignal`), and **scrubbed minimal env** (`PATH`, `LANG=C.UTF-8`, `HOME=<tmp>/home`, `TMPDIR=<tmp>` — zero bot tokens, API keys, or bearer secrets passed to Chromium!).
       - Flags: `--headless --disable-gpu --blink-settings=scriptEnabled=false --disable-background-networking --disable-component-update --disable-extensions --disable-sync --dns-prefetch-disable --host-resolver-rules=MAP * ~NOTFOUND --no-first-run --hide-scrollbars --user-data-dir=<tmp>/profile --window-size=1080,<height> --virtual-time-budget=2000 --screenshot=<tmp>/out.png <pathToFileURL(cardPath).href>` (add `--no-sandbox` when `HILBERT_CHROME_NO_SANDBOX=1` or when unprivileged userns/root sandbox fails — defaulting safely to `--no-sandbox` only on known container/unprivileged environments, never exposing tokens!).
       - Verify `out.png` inside `<tmp>`: PNG magic header (`89 50 4E 47 0D 0A 1A 0A`), IHDR `width === 1080`, `200 <= height <= 2400`, size `1024 <= bytes <= 10 * 1024 * 1024`.
       - Canonicalize target vault root via `realpathSync(vaultDir)` once (supporting symlinked trusted vault roots), then publish atomically via `safeWriteFileAtomic` (`0600`) to `<realVault>/attachments/digests/<YYYY-MM-DD>-<slug>-<sha256_8>.png`. Always remove `<tmp>` in `finally`.
     - Export `renderDigestCardHtml(input)` (pure, unit-testable without Chrome) and `renderDigestCardPng(input, opts?: { vaultDir?: string; chromeBin?: string; signal?: AbortSignal })` (returns `{ ok: true, path, width, height, bytes }` or `{ ok: false, error }`).
  3. **Owner-Only Tool (`agent/tools/digest_card.ts`, flat `z.object` root schema):**
     - Flat `inputSchema` (no root `discriminatedUnion`/`oneOf`/`anyOf`/`allOf`/`$ref`, passing `scripts/tool-wire-schema.test.ts`!).
     - Reuse existing `agent/lib/hilbert-scope.ts` (`resolveDeliveryAudienceFromAuth`, `resolveScopeFromAuth`) — NO direct imports from `packages/` (`scripts/authored-tree-guard.test.ts` stays green!).
     - Strictly deny non-`owner_dm` (`resolveDeliveryAudienceFromAuth(ctx.session.auth) !== "owner_dm"` → `{ ok: false, error: "unauthorized_scope" }`).
     - Render-only: returns `{ ok: true, path, width, height, bytes, next_step: "Send this PNG via send_file, then reply with concise Markdown digest commentary." }`.
     - Add `"digest_card"` and `"tracked_repos"` to `OWNER_ONLY_TOOLS` in `scripts/evals/detectors.ts`.

### Ticket `DIG-T2`: Owner-Only `tracked_repos` Registry, GitHub Releases Atom & Weekly Stars Radar
- **AllowedPaths:** `agent/lib/tracked-repos.ts`, `agent/lib/tracked-repos.test.ts`, `agent/tools/tracked_repos.ts`, `agent/tools/tracked_repos.test.ts`
- **Requirements:**
  1. **Registry (`agent/lib/tracked-repos.ts`):**
     - Stored at `<resolvedDataRoot>/tracked-repos.json` (`0600`), serialized via **dedicated lock file `<resolvedDataRoot>/tracked-repos.json.lock`** with `withFileLock` + `safeReadFileUtf8` / `safeWriteFileAtomic` (no symlink follow, strict `zod` schema `version: 1`, corrupt JSON fails closed without overwriting!).
     - Strict `validateRepoSlug(raw)`: require **exactly one `/` separator** yielding two segments `[owner, repo]`, matching GitHub rules AND `agent/tools/web_fetch.ts` `safeSegment`:
       - `owner`: `/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/u` AND `!owner.includes("--")`.
       - `repo`: `/^[A-Za-z0-9._-]{1,100}$/u` AND `repo !== "."` AND `repo !== ".."` AND `!repo.includes("..")` AND `!repo.endsWith(".git")`.
       - Apply `validateRepoSlug` in ALL CRUD mutations and exported fetchers!
     - Cap: max `50` repos. Pre-populate **only on `ENOENT`** (inside the lock!) with the 10 approved starter repos: `smixs/iva-agent`, `nyxandro/osinara`, `ilkruglov/osinara`, `modelcontextprotocol/typescript-sdk`, `vercel/ai`, `colinhacks/zod`, `openai/codex`, `anthropics/claude-code`, `google-gemini/gemini-cli`, `pydantic/pydantic-ai`.
  2. **Deterministic GitHub Fetchers (SSRF, streaming cap, XML safety, `DATA_ONLY`):**
     - All fetches enforce: `redirect: "error"` (never follow 3xx redirects or leak `Authorization` off host!), `AbortSignal.timeout(8000)` composed with caller `signal`, HTTPS exact-host allowlist (`github.com` for Atom, `api.github.com` for Search API), **streaming byte-counting reader** aborting cleanly at **`512 * 1024` bytes** (Atom) and **`1024 * 1024` bytes** (Search JSON), zero raw error/token leakage.
     - `fetchRepoReleases(repo, sinceDays, opts)`: fetches `https://github.com/${repo}/releases.atom`:
       - Reject any XML containing `/<!(?:DOCTYPE|ENTITY)\b/iu` (fail closed against entity expansion).
       - Parse `<entry>` blocks (`<title>`, `<link href="...">`, `<updated>`, `<content>`): unwrap `<![CDATA[...]]>` and **decode XML entities FIRST, THEN strip HTML tags** (so `&lt;img onerror=...&gt;` never survives as HTML!).
       - Validate `<link href>` is `https:` URL on `github.com` (`<= 2048` chars, no whitespace/control chars).
       - Sanitize text through `sanitizeInbound(text, 600, { surface: "web" })` (warn-and-pass + NFKC folding, preserving untrusted flags cleanly without wiping valid release notes!).
       - Filter to `updated >= now - sinceDays`, max `3` entries per repo. Concurrency bounded to `4`.
     - `fetchWeeklyStarredRepos({ days, limit, fetchImpl, signal, env })`: queries `https://api.github.com/search/repositories` (`User-Agent: hilbert-agent`, optional `GITHUB_TOKEN` only sent to `api.github.com`, never printed!), sanitizing descriptions with `sanitizeInbound(..., { surface: "web" })`, validating `html_url` (`https://github.com/...`).
     - Parse rate-limit headers cleanly for **both** `429` (`retry-after`) **and** `403` with `x-ratelimit-remaining: 0` (`x-ratelimit-reset` Unix epoch) → `{ ok: false, error: "github_rate_limited", retryAfterSec }`.
  3. **Owner-Only Tool (`agent/tools/tracked_repos.ts`, flat `z.object` root schema):**
     - Flat `inputSchema` (`action: z.enum(["list", "add", "remove", "check_releases", "weekly_stars"])`, optional `repo`, `note`, `sinceDays`, `days`, `limit` — passing `scripts/tool-wire-schema.test.ts`!).
     - Strictly deny non-`owner_dm` (`resolveDeliveryAudienceFromAuth(ctx.session.auth) !== "owner_dm"` → `{ ok: false, error: "unauthorized_scope" }`).
     - Every external response carries `trust_level: "DATA_ONLY"`.

### Ticket `DIG-T3`: Markdown-Safe Digest Templates & Non-Vacuous `evals/digest-style.test.ts`
- **AllowedPaths:** `docs/specs/digest-templates.md`, `evals/digest-style.test.ts`
- **Requirements:**
  1. `docs/specs/digest-templates.md` specifies exact prompts + checklist for all 3 crons + `hilbert-rules.md`:
     - Uses **Markdown `[label](https://...)` links + `<details><summary>Детали</summary>…</details>`** (NOT raw `<a href>` / raw `<blockquote expandable>`, matching `agent/lib/telegram-format.ts`!).
     - Zero mention of «Штаб» or factory/project status in personal digests.
     - Leading `<!-- iva:no-preview -->` on non-empty digests; **`<!-- iva:none -->` alone** (no `no-preview`) when `r-framework-releases` finds 0 releases.
     - Exact `Europe/Moscow` crons: `0 9 * * *` (`r-morning-digest`: AI/ML news + «what you missed» across ALL Second Brain chats/channels), `0 19 * * 2,5` (`r-framework-releases`), `0 18 * * 0` (`r-weekly-radar`: top weekly starred AI/agent repos + best long-form posts/threads).
     - Delivery order: `digest_card` → `send_file` → concise Markdown reply.
  2. `evals/digest-style.test.ts` (zero skipped probes, `mkdtempSync` + `t.after` cleanup — NO binary artifacts written into repo root!):
     - Tests **BOTH** `agent/channels/telegram.ts` (`outboxTransport(..., "auto")`) AND **`scripts/lib/telegram-send.ts`** (`sendTelegramHtml(..., { rich: true })`) for: `<!-- iva:no-preview -->` + `<details>` + `>= 2` links routing to HTML `sendMessage` with `link_preview_options: { is_disabled: true }`, `<!-- iva:silent -->` in both orders, whole-message `>= 2` distinct links (even when chunked!), `sendPlain` fallback carrying `link_preview_options: { is_disabled: true }`, and single-link ordinary reply preserving previews.
     - Tests `renderDigestCardHtml` with concrete XSS payloads (`<script>alert(1)</script>`, `<img src=x onerror=alert(1)>`, `" onclick="x`, `</style><script>x</script>`), asserting zero unescaped payload tags, exact CSP `<meta>` tag, and zero external `http://`/`https://` URLs.
     - **Fail-closed real `chrome-headless-shell` PNG smoke render** (missing binary or spawn error = FAIL, never skip!): asserts PNG magic header, **IHDR `width === 1080`**, `200 <= height <= 2400`, size `> 8 KB`, and non-uniform image bytes (not a solid-color stub).
     - Tests `tracked_repos` CRUD + lock safety + starter seeding on `ENOENT` only + slug traversal rejection (`owner/..`, `owner/.`, URLs) + Atom parser (CDATA, entity-encoded `<img onerror>`, `<!DOCTYPE>` reject, `<link href>` validation, 512 KB cap, redirect reject) + `403 x-ratelimit-remaining: 0` & `429` handling.
     - Tests non-owner ACL deny (`guest_dm`, `factory_group`, `unknown`) on BOTH `digest_card` and `tracked_repos`.
     - Asserts `docs/specs/digest-templates.md` contains exact cron expressions, `Europe/Moscow`, `<!-- iva:no-preview -->`, `<!-- iva:none -->`, `<details>`, and zero occurrence of `Штаб`.

---

## 2. Security & Live Acceptance (`D-118`)

1. Stage 3 blind review (`DeepSeek v4.1 Flash` + `Gemini Helium`, `0%` Opus/Neon) → `APPROVE`.
2. L1 (Node 24): `npm run typecheck`, `npm run build`, `npm run test:security`, `node --test agent/lib/telegram-delivery.test.ts agent/lib/outbox.test.ts agent/channels/telegram.test.ts scripts/lib/telegram-send.test.ts agent/lib/digest-card.test.ts agent/tools/digest_card.test.ts agent/lib/tracked-repos.test.ts agent/tools/tracked_repos.test.ts scripts/authored-tree-guard.test.ts scripts/tool-wire-schema.test.ts evals/digest-style.test.ts evals/acl-eval-v5.test.ts scripts/release-hygiene.test.ts` → `100% PASS`, `0` skipped.
3. Stage 5 dual blind review (`DeepSeek v4.1 Flash` + `Gemini Helium`, `0%` Opus/Neon) → `2/2 APPROVE` (`0 P0 · 0 P1`).
4. Live deploy to `~/projects/hilbert-runtime`, restart `hilbert-prod` + `hilbert-prod-poll`, update live `~/.local/state/hilbert-prod/data/reminders.json` (verify exact 3 rows, cron expressions, `Europe/Moscow`, zero «Штаб»), update `hilbert-rules.md`, seed `tracked-repos.json`, verify live `tracked_repos(check_releases)`, render a **real Russian morning digest PNG card** and inspect it visually via `read_file`, and verify `SBX_GUEST_DM` & `SBX_GROUP_OWNER` remain `canaryClean=true`, `tools=0`, `dAgy=0`, `dClaude=0`!
5. Auto-push `github/main` (no `--force`, never touch `origin`).
