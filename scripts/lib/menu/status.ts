// Экран статуса: одна карта — версия, провайдер·модель·размышления, поиск+ключ, язык,
// userbot, Google, расход за сегодня. Быстрые поля (env/файлы) читаются синхронно в первом
// рендере; общая userbot-проба systemd/HTTP/Telethon НЕ ждётся синхронно — сначала
// заглушка «…», затем async-edit по завершении. Так единственный getUpdates-цикл моста не
// блокируется дольше ~1.5с.
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { readEnvValues } from "../env-file.ts";
import { catalogProvider } from "../model-catalog.ts";
import { modelSummary, compactNumber } from "../model-summary.ts";
import { SAFE_MODEL_SUMMARY } from "../../../packages/model-config/index.ts";
import { getCoreModelConfig, isHubMode } from "../../poller/model-config-client.ts";
import { SEARCH_CATALOG } from "../search-catalog.ts";
import { readEntries, summarize } from "../usage.ts";
import {
  probeUserbotHealth,
  userbotStateLabel,
  type UserbotHealth,
} from "../userbot-health.ts";
import { button, escapeRichText, menuBackLine } from "../telegram-buttons.ts";

const PARENT = "gsys";

type Env = Record<string, string | undefined>;
type VersionPackage = { version?: unknown };
type StatusState = { chatId: unknown; userId: unknown; screen: string };
type MenuContext = {
  deps: {
    root: string;
    envPath: string;
    dataDir: string;
    probeUserbotHealth?: (options: {
      root: string;
      port: string;
    }) => Promise<UserbotHealth>;
  };
  flows: {
    get: (chatId: unknown, userId: unknown) => StatusState | null;
    screen: (state: StatusState, text: string) => Promise<unknown>;
  };
  getLang: () => string;
  tr: (en: string, ru: string) => string;
};

function version(root: string) {
  try {
    const parsed = JSON.parse(
      readFileSync(join(root, "package.json"), "utf8"),
    ) as VersionPackage;
    return typeof parsed.version === "string" ? parsed.version : "?";
  } catch {
    return "?";
  }
}

const groupThousands = (n: string | number | undefined) =>
  String(n ?? 0).replace(/\B(?=(\d{3})+(?!\d))/g, " ");

function usageToday(
  dataDir: string,
  tz: string | undefined,
  T: MenuContext["tr"],
) {
  try {
    const agg = summarize(readEntries(dataDir), {
      window: "today",
      now: Date.now(),
      tz,
    });
    const totals = (
      agg as { totals?: { total?: unknown; turns?: unknown } } | null
    )?.totals;
    const total =
      typeof totals?.total === "number" || typeof totals?.total === "string"
        ? totals.total
        : 0;
    const turns =
      typeof totals?.turns === "number" || typeof totals?.turns === "string"
        ? totals.turns
        : 0;
    return T(
      `${groupThousands(total)} tokens · ${turns} turns`,
      `${groupThousands(total)} токенов · ${turns} ходов`,
    );
  } catch {
    return T("n/a", "н/д");
  }
}

type CoreStatusConfig = {
  provider?: unknown;
  providerLabel?: unknown;
  model?: unknown;
  contextWindow?: unknown;
  effort?: unknown;
  searchProvider?: unknown;
  searchHasKey?: unknown;
};

// Собирает быстрые поля (без медленной пробы) — переиспользуется первым рендером и async-edit'ом.
function fastFields(
  env: Env,
  ctx: MenuContext,
  core?: CoreStatusConfig | null,
) {
  let provider: string;
  let model: string;
  let contextWindow: string;
  let effort: string;
  let searchProv: string;
  let hasKey: boolean;
  if (core) {
    provider =
      typeof core.providerLabel === "string"
        ? core.providerLabel
        : typeof core.provider === "string"
          ? core.provider
          : SAFE_MODEL_SUMMARY.provider;
    model = typeof core.model === "string" ? core.model : SAFE_MODEL_SUMMARY.model;
    contextWindow = compactNumber(
      typeof core.contextWindow === "number"
        ? core.contextWindow
        : SAFE_MODEL_SUMMARY.contextWindow,
    );
    effort =
      typeof core.effort === "string" ? core.effort.toLowerCase() : "";
    searchProv =
      typeof core.searchProvider === "string"
        ? core.searchProvider
        : "tavily";
    hasKey = core.searchHasKey === true;
  } else {
    const summary = modelSummary(env);
    const configuredProvider = env.MODEL_PROVIDER ?? "opencode";
    const cat = catalogProvider(configuredProvider);
    provider = cat ? configuredProvider : `invalid (${configuredProvider})`;
    model = summary.model;
    contextWindow = compactNumber(summary.contextWindow);
    effort = cat ? (env.THINKING_EFFORT || "").toLowerCase() : "";
    searchProv =
      typeof env.SEARCH_PROVIDER === "string" &&
      Object.hasOwn(SEARCH_CATALOG, env.SEARCH_PROVIDER)
        ? env.SEARCH_PROVIDER
        : "tavily";
    const searchCat = SEARCH_CATALOG[searchProv as keyof typeof SEARCH_CATALOG];
    hasKey = Boolean(searchCat && env[searchCat.keyVar]);
  }
  return {
    version: version(ctx.deps.root),
    provider,
    model,
    contextWindow,
    effort,
    searchProv,
    hasKey,
    lang: ctx.getLang(),
    gws: existsSync(join(homedir(), ".config/gws/client_secret.json")),
    usage: usageToday(ctx.deps.dataDir, env.ASSISTANT_TIMEZONE, ctx.tr),
  };
}

function safeHubFields(env: Env, ctx: MenuContext) {
  return fastFields(env, ctx, {
    provider: SAFE_MODEL_SUMMARY.provider,
    providerLabel: SAFE_MODEL_SUMMARY.provider,
    model: SAFE_MODEL_SUMMARY.model,
    contextWindow: SAFE_MODEL_SUMMARY.contextWindow,
    effort: "",
    searchProvider: "tavily",
    searchHasKey: false,
  });
}

function buildView(
  d: ReturnType<typeof fastFields>,
  health: UserbotHealth | null,
  ctx: MenuContext,
) {
  const T = ctx.tr;
  const ub = health === null ? "…" : userbotStateLabel(T, health.state);
  const cell = (value: string) => escapeRichText(value);
  const table = [
    `| ${T("Field", "Параметр")} | ${T("Value", "Значение")} |`,
    "| --- | --- |",
    `| ${T("Version", "Версия")} | Iva v${cell(d.version)} |`,
    `| ${T("Model", "Модель")} | ${cell(d.provider)} · ${cell(d.model)}${d.effort ? ` · ${T("thinking", "размышления")} ${cell(d.effort)}` : ""} |`,
    `| ${T("Context window", "Окно контекста")} | ${cell(d.contextWindow)} |`,
    `| ${T("Search", "Поиск")} | ${cell(d.searchProv)} ${d.hasKey ? "🔑" : "🔒"} |`,
    `| ${T("Language", "Язык")} | ${cell(d.lang)} |`,
    `| Userbot | ${cell(ub)} |`,
    `| Google | ${cell(d.gws ? T("configured", "настроен") : T("not set", "не настроен"))} |`,
    `| ${T("Usage today", "Расход за сегодня")} | ${cell(d.usage)} |`,
  ].join("\n");
  const text = [
    `# ${T("📊 Status", "📊 Статус")}`,
    table,
    button(T("🔄 Refresh", "🔄 Обновить"), "iva_menu:st:rf", "success"),
    menuBackLine(ctx, PARENT),
  ].join("\n\n");
  return { text };
}

export default {
  parent: PARENT,
  async render(st: StatusState, ctx: MenuContext) {
    const env = (await readEnvValues(ctx.deps.envPath)) as Env;
    let d: ReturnType<typeof fastFields>;
    if (isHubMode()) {
      try {
        const config = (await getCoreModelConfig()) as CoreStatusConfig;
        d = fastFields(env, ctx, config);
      } catch {
        d = safeHubFields(env, ctx);
      }
    } else {
      d = fastFields(env, ctx);
    }

    // Медленную пробу гоним ОТДЕЛЬНО и правим сообщение по готовности — только если экран
    // всё ещё текущий (пользователь не ушёл в другой раздел / не закрыл меню).
    const probe = ctx.deps.probeUserbotHealth || probeUserbotHealth;
    probe({ root: ctx.deps.root, port: env.TELEGRAM_MCP_PORT || "8724" })
      .then((result) => {
        if (ctx.flows.get(st.chatId, st.userId) === st && st.screen === "st") {
          const v = buildView(d, result, ctx);
          return ctx.flows.screen(st, v.text);
        }
      })
      .catch(() => {});
    return buildView(d, null, ctx);
  },
  on() {},
};
