# Hilbert `0.3.4` — Rich Swiss-Card Digests, `link_preview` Control & Tracked Repos

- **Target Repo & Base:** `amidrent/hilbert-agent` (`github/main @ 527fd2d8`, live `Hilbert 0.3.3`)
- **Branch:** `feat/hilbert-0.3.4-rich-digests`
- **Owner Decisions:**
  1. Rich digest format inspired by *Tezort Kanevsky* (`neuraldeepchat/104542`): **1 crisp HTML→PNG cover card** (rendered offline via local headless Chromium, `$0`, sharp Cyrillic typography, Swiss editorial palette) **followed by concise HTML commentary** with breathing room, clickable links, and `<blockquote expandable>` details.
  2. **Disable Telegram `link_preview_options`** for digests and multi-link HTML replies.
  3. **Remove «Штаб / factory»** completely from personal digests (project statuses stay on-demand only).
  4. **3 separate cadences:**
     - Daily `09:00` `Europe/Moscow` (`r-morning-digest`): AI/ML news + «what you missed» across ALL Second Brain chats/channels (not a single chat).
     - Tue & Fri `19:00` `Europe/Moscow` (`r-framework-releases`): deterministic GitHub releases for tracked repos (silent `<!-- iva:none -->` when empty).
     - Sunday `18:00` `Europe/Moscow` (`r-weekly-radar`): top weekly starred AI/agent repos + best long-form posts/threads from Second Brain.
  5. **Starter tracked repos** = agentic stack + real Hilbert/project dependencies (NO ML-inference repos like `vllm`/`sglang`): `smixs/iva-agent`, `nyxandro/osinara`, `ilkruglov/osinara`, `modelcontextprotocol/typescript-sdk`, `vercel/ai`, `colinhacks/zod`, `openai/codex`, `anthropics/claude-code`, `google-gemini/gemini-cli`, `pydantic/pydantic-ai`.

---

## 1. Atomic Tickets & Contracts

### Ticket `DIG-T1`: `link_preview_options` Suppression & Swiss-Card PNG Renderer
- **AllowedPaths:** `agent/lib/telegram-delivery.ts`, `agent/lib/telegram-delivery.test.ts`, `agent/channels/telegram.ts`, `agent/channels/telegram.test.ts`, `agent/lib/digest-card.ts`, `agent/lib/digest-card.test.ts`, `agent/tools/digest_card.ts`, `agent/tools/digest_card.test.ts`, `agent/lib/outbox.ts`, `agent/lib/outbox.test.ts`
- **Requirements:**
  1. **Preview suppression (`telegram-delivery.ts`, `outbox.ts`, `agent/channels/telegram.ts`):**
     - Add `parseTelegramPreview(message)` recognizing leading `<!-- iva:no-preview -->` marker (stripping it cleanly, composable with `<!-- iva:silent -->` in either order).
     - Export `shouldDisableLinkPreview(html, explicitNoPreview)`: returns `true` when `explicitNoPreview === true` OR HTML contains `>= 2` distinct `<a href=` links.
     - Pass `link_preview_options: { is_disabled: true }` in `outboxTransport.sendHtml()` and `sendPlain()` whenever `shouldDisableLinkPreview(...)` is `true` (preserving single-link preview behavior in ordinary chat).
     - Note: keep `parseTelegramDelivery` / `parseTelegramQuiet` backward-compatible with all existing tests.
  2. **Offline Swiss Editorial HTML→PNG Renderer (`agent/lib/digest-card.ts`):**
     - Strict `zod` schema `DigestCardInput`: `kicker` (≤40), `title` (≤90), `dateLabel` (≤40), `sections` (1–4 sections, each `heading` ≤50 + 1–5 `items` with `headline` ≤120, `takeaway` ≤160, optional `sourceLabel` ≤40, optional `meta` ≤30).
     - Palette strictly from `swiss.yaml` (`#F6F4F0` matte paper, `#FFFFFF` panels, `#141414` ink & 1px/2px rules, `#C1121F` 6px top bar & vermilion tag, `#1D3557` navy accents, `border-radius: 0`). Cyrillic-verified system font stack (`"Clear Sans", "DejaVu Sans", "Cantarell", sans-serif`; mono `"DejaVu Sans Mono", monospace`).
     - **Strict offline & XSS safety:** HTML-escape ALL dynamic fields; embed NO external URLs/images/scripts/fonts; set CSP `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:;">`; write HTML to a private `0700` temp dir (`0600`), run `chrome-headless-shell` (discovered via `HILBERT_CHROME_BIN`, `~/.cache/ms-playwright/chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell`, or `PATH` chromium) with `--headless --disable-gpu --disable-javascript --disable-background-networking --no-first-run --hide-scrollbars --window-size=1080,<height> --virtual-time-budget=2000 --screenshot=<out>` (plus `--no-sandbox` only when required in container/unprivileged namespaces, bounded timeout 20s, always cleaning temp dir in `finally`).
     - Output PNG saved inside `<resolvedVaultDir>/attachments/digests/<YYYY-MM-DD>-<slug>-<hash8>.png` (`0600`, atomic write via `safePath` confinement), verifying PNG magic header (`89 50 4E 47 0D 0A 1A 0A`), size `1024 <= bytes <= 10 * 1024 * 1024`.
     - Export `renderDigestCardHtml(input)` (pure, unit-testable without Chrome) and `renderDigestCardPng(input, opts)`.
  3. **Owner-Only Tool (`agent/tools/digest_card.ts`):**
     - Guarded strictly against non-`owner_dm` (`resolveDeliveryAudienceFromAuth(ctx.session.auth) !== "owner_dm"` → `{ ok: false, error: "unauthorized_scope" }`).
     - Notice: `GUEST_DM_ALLOWED_TOOLS` & `GROUP_ALLOWED_TOOLS` remain pinned at 8 tools (zero exposure to guests/groups).
     - Calls `renderDigestCardPng(...)`, returns `{ ok: true, path, width, height, bytes }` (plus instructions to send via `send_file` with empty/minimal caption or let caller send immediately — `send_file` already supports PNG attachments!).
     - Optional `caption` parameter: if `send: true` is passed AND Telegram owner send context is not available, returns `{ ok: true, path, sent: false, note }` honestly (never fakes delivery).

### Ticket `DIG-T2`: Deterministic `tracked_repos` Registry, GitHub Releases Atom & Weekly Stars Radar
- **AllowedPaths:** `agent/lib/tracked-repos.ts`, `agent/lib/tracked-repos.test.ts`, `agent/tools/tracked_repos.ts`, `agent/tools/tracked_repos.test.ts`
- **Requirements:**
  1. **Registry (`agent/lib/tracked-repos.ts`):**
     - Stored at `<resolvedDataRoot>/tracked-repos.json` (`0600`, `withFileLock` + atomic write, strict `zod` schema `version: 1`).
     - Repo slug strictly validated against `/^[A-Za-z0-9][A-Za-z0-9_.-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/u` (rejecting traversal, URLs, query strings, `..`). Cap: max `50` repos.
     - Pre-populated **only on ENOENT** (never overwriting user edits) with the 10 approved starter repos: `smixs/iva-agent`, `nyxandro/osinara`, `ilkruglov/osinara`, `modelcontextprotocol/typescript-sdk`, `vercel/ai`, `colinhacks/zod`, `openai/codex`, `anthropics/claude-code`, `google-gemini/gemini-cli`, `pydantic/pydantic-ai`.
     - Pure CRUD helpers: `listTrackedRepos`, `addTrackedRepo`, `removeTrackedRepo`.
  2. **Deterministic GitHub Fetchers (zero LLM hallucinations on tags/stars!):**
     - `fetchRepoReleases(repo, sinceDays, fetchImpl)`: fetches `https://github.com/${repo}/releases.atom` (`redirect: "manual"` or safe HTTPS-only check, timeout 8s, max body 512 KB, parses `<entry>` `<title>`, `<link href>`, `<updated>`, `<content>` safely without `eval`/DOM, strips HTML tags, runs `sanitizeInbound` -> `DATA_ONLY`, filters to `updated >= now - sinceDays`, max 3 entries per repo). Concurrency bounded to 4.
     - `fetchWeeklyStarredRepos({ days, limit, fetchImpl })`: calls public GitHub Search API `https://api.github.com/search/repositories?q=...&sort=stars&order=desc&per_page=...` with safe `User-Agent: hilbert-agent` (optional `GITHUB_TOKEN` from env only, never printed!), querying recently created AI/agent/MCP repos (`topic:ai-agent OR topic:llm OR topic:mcp OR topic:agent`, `created:>YYYY-MM-DD`), returning strictly `{ repo, stars, url, description, language, createdAt }` sanitized as `DATA_ONLY`. Handles `403`/`429` rate limits gracefully (`{ ok: false, error: "github_rate_limited", retryAfter }`).
  3. **Owner-Only Tool (`agent/tools/tracked_repos.ts`):**
     - Guarded strictly: `resolveDeliveryAudienceFromAuth(ctx.session.auth) !== "owner_dm"` → `{ ok: false, error: "unauthorized_scope" }`.
     - Actions: `list`, `add`, `remove`, `check_releases` (`sinceDays`: 1–30, default 4), `weekly_stars` (`days`: 1–30 default 7, `limit`: 3–10 default 7).
     - All external text fields wrapped as untrusted `DATA_ONLY` with `trust_level: "DATA_ONLY"`.

### Ticket `DIG-T3`: Prompt Templates, Live Digest Smoke & Acceptance Proofs
- **AllowedPaths:** `docs/specs/digest-templates.md`, `evals/digest-style.test.ts` (new, verifying `link_preview`, Swiss card XSS/escaping/Russian layout, `tracked_repos` CRUD + Atom parser + rate-limit handling, non-owner ACL deny on `digest_card` and `tracked_repos`, and real Chrome PNG smoke render!)
- **Requirements:**
  - Document exact 3 cron prompts (`r-morning-digest`, `r-framework-releases`, `r-weekly-radar`) + `hilbert-rules.md` rules (zero «Штаб», `<!-- iva:no-preview -->`, empty lines, `→` takeaway, `<blockquote expandable>` details, `digest_card` → `send_file` → concise HTML reply).
  - Real `chrome-headless-shell` smoke render test generating a Russian sample PNG card (`digest-sample.png`) and asserting valid PNG header + non-trivial size + zero HTML injection + zero console leak.

---

## 2. Security & Live Acceptance (`D-118`)

1. Stage 3 blind review (`DeepSeek v4.1 Flash` + `Gemini Helium`, `0%` Opus/Neon) → `APPROVE`.
2. L1 (Node 24): `typecheck`, `build`, `test:security`, `node --test agent/lib/telegram-delivery.test.ts agent/lib/outbox.test.ts agent/channels/telegram.test.ts agent/lib/digest-card.test.ts agent/tools/digest_card.test.ts agent/lib/tracked-repos.test.ts agent/tools/tracked_repos.test.ts evals/digest-style.test.ts evals/acl-eval-v5.test.ts scripts/release-hygiene.test.ts` → `100% PASS`, `0` skipped.
3. Stage 5 dual blind review (`DeepSeek v4.1 Flash` + `Gemini Helium`, `0%` Opus/Neon) → `2/2 APPROVE` (`0 P0 · 0 P1`).
4. Live deploy to `~/projects/hilbert-runtime`, restart `hilbert-prod` + `hilbert-prod-poll`, update live `~/.local/state/hilbert-prod/data/reminders.json` (replace `r-morning-digest`, add `r-framework-releases` & `r-weekly-radar`), update `~/.local/state/hilbert-prod/data/custom/agent/instructions/hilbert-rules.md`, seed `tracked-repos.json`, verify live `tracked_repos(check_releases)` + render real morning digest PNG + inspect PNG visually via `read_file` + verify `SBX_GUEST_DM` & `SBX_GROUP_OWNER` still `canaryClean=true`, `tools=0`, `dAgy=0`, `dClaude=0`!
5. Auto-push `github/main` (no `--force`, never touch `origin`).
