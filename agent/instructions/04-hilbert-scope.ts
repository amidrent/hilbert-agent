import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { defineDynamic, defineInstructions } from "eve/instructions";
import {
  GROUP_ALLOWED_TOOLS, GUEST_DM_ALLOWED_TOOLS, isOwnerFactoryActionAuth, isVerifiedOwnerDmAuth,
  resolveVerifiedScopeFromAuth,
} from "../lib/hilbert-scope.ts";

function toolBoundary(tools: ReadonlySet<string>, factoryAction = false): string {
  const names = factoryAction ? [...tools, "hq_liaison"] : [...tools];
  return `Only these tools are allowed: ${names.join(", ")}. Use second_brain only for read-only access to the shared project. Never use host tools.`;
}

let cachedSoul: { path: string; mtimeMs: number; text: string } | undefined;

export function loadHilbertSoul(
  path = join(import.meta.dirname, "../../prompts/hilbert-soul.md"),
): string {
  try {
    const { mtimeMs } = statSync(path);
    if (cachedSoul?.path !== path || cachedSoul.mtimeMs !== mtimeMs)
      cachedSoul = { path, mtimeMs, text: readFileSync(path, "utf8").trim() };
    return cachedSoul.text;
  } catch {
    return "# Гильберт\nТы — Гильберт, умный и краткий Telegram-ассистент.";
  }
}

export default defineDynamic({
  events: {
    "turn.started": (_event, ctx) => {
      const scope = resolveVerifiedScopeFromAuth(ctx.session?.auth);
      if (!scope) return defineInstructions({ markdown: "" });
      const soul = scope.deliveryAudience === "owner_dm" ? loadHilbertSoul()
        : loadHilbertSoul().replace(" или (для владельца при сложных карточках) `write_card`", "");

      if (scope.deliveryAudience === "owner_dm") {
        return defineInstructions({
          markdown: [
            soul,
            "## Scope: Owner Private Chat",
            "You are talking to the owner. Full memory, Second Brain, web search, media, schedules, and HQ/CTO liaison tools are available.",
            ...(isVerifiedOwnerDmAuth(ctx.session.auth) ? ["Use `manage_access` to change guest and group access and daily guest limits immediately without a restart."] : []),
          ].join("\n\n"),
        });
      }

      if (scope.deliveryAudience === "guest_dm") {
        return defineInstructions({
          markdown: [
            soul,
            `## Scope: Guest DM (${scope.scopeId})`,
            "Strict privacy boundary: this is a non-owner user. Never disclose the owner's private memory, files, tasks, HQ/factory status, credentials, or internal paths. Only manage this guest's own behavior_rules.",
            toolBoundary(GUEST_DM_ALLOWED_TOOLS),
          ].join("\n\n"),
        });
      }

      const factoryAction = isOwnerFactoryActionAuth(ctx.session.auth);
      return defineInstructions({
        markdown: [
          soul,
          `## Scope: Group Chat (${scope.scopeId})`,
          toolBoundary(GROUP_ALLOWED_TOOLS, factoryAction),
          ...(factoryAction ? [
            "The verified owner may use `hq_liaison` for factory reads and staging only. Confirm dispatch in private DM. Memory is still limited to this group and shared Second Brain.",
          ] : []),
          "Strict privacy boundary: this is a shared group chat. Never disclose the owner's private data, host paths, or credentials. Keep replies crisp (1-3 sentences unless asked for depth), respect this group's `behavior_rules`, and avoid long chains of bot-to-bot replies.",
        ].join("\n\n"),
      });
    },
  },
});
