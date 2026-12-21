import { defineTool } from "eve/tools";
import { DigestCardInput, renderDigestCardPng } from "../lib/digest-card.ts";
import {
  isToolAllowedForHilbertScope,
  resolveDeliveryAudienceFromAuth,
  resolveScopeFromAuth,
  resolveVerifiedScopeFromAuth,
} from "../lib/hilbert-scope.ts";

export default defineTool({
  description:
    "Render one offline Swiss editorial PNG digest cover for the owner. Use short plain text, no markup. Does not send it.",
  inputSchema: DigestCardInput,
  async execute(input, ctx) {
    const auth = ctx.session.auth;
    // The legacy, unconfigured audience fallback is not an owner proof.
    if (
      resolveDeliveryAudienceFromAuth(auth) !== "owner_dm" ||
      !resolveVerifiedScopeFromAuth(auth) ||
      !isToolAllowedForHilbertScope("digest_card", auth ?? null, "")
    )
      return { ok: false, error: "unauthorized_scope" } as const;
    const { vaultDir } = resolveScopeFromAuth(auth);
    const rendered = await renderDigestCardPng(input, {
      vaultDir,
      signal: ctx.abortSignal,
    });
    if (!rendered.ok) return rendered;
    return {
      ...rendered,
      next_step:
        "Send this PNG via send_file, then reply with concise Markdown digest commentary.",
    };
  },
});
