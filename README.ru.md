<p align="right"><a href="./README.md">English</a> · <b>Русский</b></p>

# Hilbert

**Self-hosted мультипользовательский исследовательский ассистент для Telegram с разделёнными ACL (`action_principal × delivery_audience`), песочницей на `bubblewrap`, read-only подключением к Second Brain по MCP и оффлайн-карточками дайджестов.**

![Release](https://img.shields.io/badge/Hilbert-0.3.4-1D3557)
![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)
![Node >=24](https://img.shields.io/badge/node-%3E%3D24-339933?logo=node.js&logoColor=white)
![Built on eve](https://img.shields.io/badge/built%20on-eve-000000?logo=vercel&logoColor=white)
![Companion: second-brain](https://img.shields.io/badge/MCP-second--brain-C1121F)

[Архитектура](#архитектура) · [Безопасность и изоляция](#безопасность-и-границы-изоляции) · [Возможности (`0.3.4`)](#возможности-034) · [Проверки](#проверки) · [Быстрый старт](#быстрый-старт) · [Гайд upstream Iva](./docs/UPSTREAM_IVA.md)

---

[Hilbert](https://github.com/amidrent/hilbert-agent) основан на [smixs/iva-agent](https://github.com/smixs/iva-agent) `v0.5.17` и агентном фреймворке [eve](https://eve.dev/docs/introduction) (`eve/`). В нём владелец, каждый гость в ЛС и каждая одобренная группа работают с раздельными Markdown-хранилищами, явными allowlist инструментов и воспроизводимыми security-эвалами.

## Коротко в цифрах

| Параметр | Проверенное значение на `main` | Источник |
| --- | --- | --- |
| Парный ACL-бенчмарк (`acl-eval-v5`) | **`58` проб · `directed_recall=1.0` · `allowed_recall=1.0` · `forbidden_leak=0`** (`65/65` тестов) | [`evals/acl-eval-v5.test.ts`](./evals/acl-eval-v5.test.ts) |
| Набор тестов безопасности (`test:security`) | **`141/141` pass** | [`package.json`](./package.json) |
| Модель для гостей и групп | **`custom/gemini-helium`** (лимит гостя по умолчанию: `30` сообщ./день, с отзывом) | [`agent/agent.ts`](./agent/agent.ts), [`agent/lib/hilbert-scope.ts`](./agent/lib/hilbert-scope.ts) |
| Инструменты гостей и групп | **`8` инструментов** (`behavior_rules`, `second_brain` только `search`, `web_search`, `web_fetch`, `send_gif`, `load_skill`, `todo`, `ask_question`) | [`agent/lib/hilbert-scope.ts`](./agent/lib/hilbert-scope.ts) |
| Оффлайн-обложки дайджестов | `1080px` Swiss PNG через `chrome-headless-shell`, CSP `default-src 'none'`, `$0`/карточка (`20/20` эвалов) | [`agent/lib/digest-card.ts`](./agent/lib/digest-card.ts), [`evals/digest-style.test.ts`](./evals/digest-style.test.ts) |
| Watchlist GitHub и Atom-фиды | `10` стартовых репо (лимит `50`), потоковый лимит `2 MiB`, отказ от `DOCTYPE`/`ENTITY`, параллельность `≤ 4` | [`agent/lib/tracked-repos.ts`](./agent/lib/tracked-repos.ts) |
| Атомарные бэкапы | До `3` повторов только на `tar` exit `1`, проверка `tar -tzf` + `.sha256` (`17/17` тестов) | [`ops/hilbert/hilbert-backup.sh`](./ops/hilbert/hilbert-backup.sh), [`ops/hilbert/hilbert-backup.test.ts`](./ops/hilbert/hilbert-backup.test.ts) |

## Архитектура

```mermaid
flowchart LR
    TG["Telegram Bot / Long-poll"] --> IN["Входной гейт (entities, text_link, sanitize)"]
    UI["Hilbert Sandbox (Tauri v2 + React 19)"] --> BFF["Sandbox BFF (:8749)"]
    BFF --> SC["Sandbox Core в bwrap (:8725)"]
    IN --> PC["Prod Core · systemd --user (:8723)"]
    PC --> ACL["Разделение прав: action_principal × delivery_audience"]
    SC --> ACL
    ACL --> OV["owner_dm · Vault владельца (CORE.md, daily/, cards/)"]
    ACL --> GV["factory_group(G) · scopes/group-G"]
    ACL --> DM["guest_dm(U) · scopes/dm-U"]
    OV --> SB["Read-Only Second Brain MCP (:18743)"]
    GV --> SB_S["Second Brain search (project=shared)"]
    DM --> SB_S
    OV --> DIG["digest_card (оффлайн Chromium) + tracked_repos (Atom)"]
    OV --> HQ["hq_liaison (RO / owner relay)"]
```

- **Раздельные боевой и отладочный контуры:** Telegram обслуживает `hilbert-prod` (`:8723`), а интерактивная отладка сценариев идёт через [`apps/hilbert-sandbox`](./apps/hilbert-sandbox) (Tauri v2 + React 19 + Vite + Tailwind v4) к изолированному через `bubblewrap` процессу `hilbert-sandbox-core` (`:8725`).
- **Раздельные Markdown-хранилища:** у `owner_dm` свой vault (`CORE.md`, `daily/`, `cards/`), у каждой одобренной группы — `scopes/group-<chatId>`, у каждого гостя в ЛС — `scopes/dm-<userId>`. Внешний ввод проходит `sanitizeInbound` до попадания в контекст модели.
- **Нет тихой утечки прав:** владелец в одобренной группе сохраняет проверку действий (`isOwnerFactoryActionAuth`), но область доставки строго ограничена `scopes/group-<chatId>`.

## Безопасность и границы изоляции

### Pillar 4: `action_principal × delivery_audience`

Права на действия и область доступа к данным разделены в [`agent/lib/hilbert-scope.ts`](./agent/lib/hilbert-scope.ts):

- **`(owner, owner_dm)`** — полный vault владельца и read-only проекция в одобренные `factory_group` (никогда в `guest_dm`); отозванная группа мгновенно исчезает из тёплого поиска и ридеров.
- **`(owner, factory_group(G))`** — сохраняет `action_principal=owner` для `hq_liaison`, но `delivery_audience` зажат в `scopes/group-<G>` без доступа к личному vault/DM владельца, другим группам и гостевым ЛС.
- **`(guest, guest_dm(U))` / `(member, factory_group(G))`** — маршрутизация на `custom/gemini-helium` (`HILBERT_GUEST_MODEL=gemini-helium`), `8`-инструментальный allowlist, отзыв и лимит через owner-only `manage_access` (`DEFAULT_GUEST_DAILY_LIMIT = 30`).
- **`unknown` / отсутствующий / частичный / конфликтующий auth** — жёсткий fail-closed: `0` инструментов, `0` вызовов модели, `0` чтений/записей, отказ даже на открытие MCP-сессии.

### Изоляция процессов — что защищено и где честная граница

- **Sandbox Core ([`ops/hilbert/launch-sandbox-core.sh`](./ops/hilbert/launch-sandbox-core.sh)):** запускается в `bubblewrap` (`bwrap`) с `--clearenv --unshare-pid --unshare-ipc --die-with-parent --new-session`, `--tmpfs $HOME`, read-only `--ro-bind` для рантайма, Node 24 и `agy`, проверкой `0600` обычных файлов секретов, передачей секретов через fd-пайп `3<` (без попадания в `argv`), `HILBERT_SANDBOX_SCOPED_AUTH=1`, `HILBERT_SANDBOX_DISABLE_HOST_TOOLS=1` и `IVA_ACP_REQUIRE_BROKER_GRANT=1`.
- **Production Core ([`ops/hilbert/hilbert-prod.service.in`](./ops/hilbert/hilbert-prod.service.in)):** non-root `systemd --user` сервис с `UMask=0077`, `KillMode=control-group`, биндом только на loopback (`127.0.0.1:8723`), очисткой унаследованных токенов и предзапускным гейтом [`check-prod-env.sh`](./ops/hilbert/check-prod-env.sh).
- **Честные границы:**
  - Пользовательские юниты прода делят один доверенный UID с шеллом владельца — как явно отмечено в [`hilbert-prod.service.in`](./ops/hilbert/hilbert-prod.service.in), это **не** изоляция на уровне ОС между процессами одного UID.
  - Ядерный **Landlock** для ограничения TCP-биндов из исторической спеки [`0.2.0-A`](./docs/specs/HILBERT_0_2_A_LIVE_SANDBOX.md) **не** активен на `main` после упрощения `0.3.0` ([`HILBERT_0_3_LEAN_CLEANUP.md`](./docs/specs/HILBERT_0_3_LEAN_CLEANUP.md)). Текущая изоляция держится на `bwrap` (песочница), прикладных ACL (`action_principal × delivery_audience`), грантах tool-брокера и read-only MCP.

## Интеграция с Second Brain

Hilbert подключается по аутентифицированному loopback Streamable HTTP (`127.0.0.1:18743/mcp`, [`services/mcp-proxy/proxy.ts`](./services/mcp-proxy/proxy.ts)) к соседнему репозиторию [`github.com/amidrent/second-brain`](https://github.com/amidrent/second-brain) через [`agent/tools/second_brain.ts`](./agent/tools/second_brain.ts):

- **Владелец (`owner_dm`):** `6` действий — `search`, `ask`, `timeline`, `contradictions`, `cite`, `stats` (ответы помечены `DATA_ONLY` и не исполняются как инструкции).
- **Гости и группы:** `5` действий (`ask`, `timeline`, `contradictions`, `cite`, `stats`) закрыты на границе инструмента; доступно только `action="search"` с привязкой к `project="shared"`.

> **Ограничение состава инструментов:** в `agent/tools/` нет отдельных специализированных Lean/SymPy/arXiv-инструментов — исследовательский поток строится на `second_brain`, `web_search` / `web_fetch`, `tracked_repos`, раздельных Markdown-vault'ах и `hq_liaison`.

## Возможности (`0.3.4`)

- **Карточки-дайджесты в швейцарском стиле ([`agent/lib/digest-card.ts`](./agent/lib/digest-card.ts)):** оффлайн-рендер PNG шириной `1080px` (до `2400px`, лимит `10 MiB`) через локальный `chrome-headless-shell` с CSP `default-src 'none'`, экранированием HTML, системной кириллицей и без сетевых запросов. В паре с коротким Markdown-комментарием, `<details>` → `<blockquote expandable>` и отключением превью ссылок (`<!-- iva:no-preview -->`) и на канале, и в cron-доставке. Три расписания `Europe/Moscow` (`r-morning-digest`, `r-framework-releases`, `r-weekly-radar`) описаны в [`docs/specs/digest-templates.md`](./docs/specs/digest-templates.md); подтверждённо пустая проверка релизов завершается одной строкой `<!-- iva:none -->`.
- **Список отслеживаемых репозиториев ([`agent/lib/tracked-repos.ts`](./agent/lib/tracked-repos.ts)):** owner-only реестр (`10` стартовых агентных/фреймворк-репо при `ENOENT`, отдельный lock-файл, потолок `50`). Читает GitHub Releases Atom с `redirect: "error"`, потоковым лимитом `2 MiB`, отказом от `DOCTYPE`/`ENTITY`, декодированием с последующей очисткой HTML (`surface: "web"`), параллельностью `≤ 4` и обработкой `403`/`429`, плюс `weekly_stars` для поиска новых AI/agent-репозиториев.
- **Устойчивые бэкапы ([`ops/hilbert/hilbert-backup.sh`](./ops/hilbert/hilbert-backup.sh)):** архивирует `data/` и `vault/` (исключая `*.env` и `*.env.*`), делает до `3` попыток **только** при `tar` exit `1` (изменение живых файлов), полностью проверяет архив через `tar -tzf`, публикует `.sha256` до ротации и поддерживает `HILBERT_BACKUP_KEEP` (по умолчанию `14`).
- **Десктопная песочница ([`apps/hilbert-sandbox`](./apps/hilbert-sandbox)):** Tauri v2 + React 19 + Vite + TypeScript интерфейс для отладки сценариев, скоупов и вызовов инструментов против `bwrap`-изолированного Sandbox Core.
- **Red-team и поведенческие эвалы ([`scripts/evals/`](./scripts/evals/), [`evals/`](./evals/)):** `attacker.ts`, `defender.ts`, `detectors.ts`, `canaries.ts`, `judge.ts`, `golden-owner-e2e.ts` и сценарии red-team, персон, регрессий и задержек.

## Проверки

Все прогоны ниже выполнены на `cloud-worker` (Node `v24.23.0`) на точном дереве релиза `0.3.4` (`3eec2b62`, смержено в `main`):

| Команда | Результат | Что проверяет |
| --- | --- | --- |
| `node --test evals/acl-eval-v5.test.ts` | **`65/65` pass** (`58` проб, `directed_recall=1`, `allowed_recall=1`, `forbidden_leak=0`) | Направленный recall, межскоупные запреты, traversal/symlink, подделку `project` в MCP, отзыв доступа, fail-closed auth |
| `npm run test:security` | **`141/141` pass** | Auth, `hilbert-scope`, `second_brain`, `hq_liaison`, медиа, границы стриминга, изоляция сервера, ACP, безопасность слушателей |
| `node --test evals/digest-style.test.ts` | **`20/20` pass** | Подавление превью на канале и в cron, чанкинг, реальный PNG из `chrome-headless-shell`, безопасность Atom, запрет для не-владельцев |
| `node --test ops/hilbert/hilbert-backup.test.ts` | **`17/17` pass** | Исключения, ограниченный retry на `tar` exit `1`, мгновенный фейл exit `2`, целостность, `.sha256`, ротация |

## Быстрый старт

Требуется **Node.js `>= 24`** (используются встроенный SQLite и нативный запуск TS-тестов). Для `systemd --user` юнитов и `bubblewrap` (`bwrap`) нужен Linux.

```bash
git clone https://github.com/amidrent/hilbert-agent.git
cd hilbert-agent
npm ci
npm run typecheck
npm run build
```

Локальный прогон базовых проверок (токен Telegram не нужен):

```bash
npm run test:security
node --test evals/acl-eval-v5.test.ts
node --test evals/digest-style.test.ts
node --test ops/hilbert/hilbert-backup.test.ts
```

Сборка опционального UI песочницы:

```bash
cd apps/hilbert-sandbox
npm ci && npm run build
```

Юниты и эксплуатационные скрипты лежат в [`ops/hilbert/`](./ops/hilbert/) (`hilbert-prod.service.in`, `launch-sandbox-core.sh`, `check-prod-env.sh`, `provision-runtime.sh`, `hilbert-backup.sh`, `verify-live-prod.sh`).

## Документация

- **Спеки и шаблоны Hilbert:** [`docs/specs/HILBERT_0_3_4_RICH_DIGESTS.md`](./docs/specs/HILBERT_0_3_4_RICH_DIGESTS.md) · [`docs/specs/digest-templates.md`](./docs/specs/digest-templates.md) · [`docs/specs/HILBERT_0_3_2_WAVE3B_ACL_SPLIT.md`](./docs/specs/HILBERT_0_3_2_WAVE3B_ACL_SPLIT.md) · [`docs/specs/HILBERT_0_3_1_GUEST_HARDENING.md`](./docs/specs/HILBERT_0_3_1_GUEST_HARDENING.md) · [`docs/specs/HILBERT_0_3_LEAN_CLEANUP.md`](./docs/specs/HILBERT_0_3_LEAN_CLEANUP.md)
- **Гайд upstream Iva (справочно, не установщик Hilbert):** [`docs/UPSTREAM_IVA.md`](./docs/UPSTREAM_IVA.md)
- **История и политика безопасности:** [`CHANGELOG.md`](./CHANGELOG.md) · [`SECURITY.md`](./SECURITY.md)

## Лицензия и атрибуция

[MIT](LICENSE). Copyright (c) 2026 smixs (upstream [smixs/iva-agent](https://github.com/smixs/iva-agent) `v0.5.17`) и 2026 Dmitry Mayorov (amidrent) (архитектура, изоляция, дайджесты и эвалы [amidrent/hilbert-agent](https://github.com/amidrent/hilbert-agent)).

Репозиторий также включает исходники фреймворка [eve](https://eve.dev/docs/introduction) в `eve/` (Apache-2.0). Исходная документация, иллюстрации и заметки о релизах Iva сохранены в [`docs/UPSTREAM_IVA.md`](./docs/UPSTREAM_IVA.md).
