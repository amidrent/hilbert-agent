import { sha256Buffer } from "../lib/safe-fs.ts";
import { defineDynamic, defineInstructions } from "eve/instructions";
import { readBehaviorRulesMarkdown } from "../lib/hilbert-behavior.ts";
import { isHilbertEnforcementActive, resolveVerifiedScopeFromAuth } from "../lib/hilbert-scope.ts";
import { ownerRulesDir, ownerRulesMarkdown } from "../lib/owner-rules.ts";

export { ownerRulesMarkdown } from "../lib/owner-rules.ts";

// Dynamic always-on behavior rules re-read every turn without restart:
// - Owner: reads all markdown files in data/custom/agent/instructions/ (including hilbert-rules.md).
// - Guest DM / Group: reads strictly that scope's isolated behavior.md.
export default defineDynamic({
  events: {
    "turn.started": (_event, ctx) => {
      const auth = ctx.session?.auth;
      if (!isHilbertEnforcementActive(auth))
        return defineInstructions({ markdown: ownerRulesMarkdown(ownerRulesDir()) });
      const scope = resolveVerifiedScopeFromAuth(auth);
      if (!scope) return defineInstructions({ markdown: "<Rules></Rules>" });
      const text = scope.deliveryAudience === "owner_dm"
        ? ownerRulesMarkdown(ownerRulesDir()) : readBehaviorRulesMarkdown(scope);
      return defineInstructions({
        markdown: `<Rules version="${sha256Buffer(text)}">\n${text || "(none — all previous behavior rules have been removed)"}\n</Rules>`,
      });
    },
  },
});
