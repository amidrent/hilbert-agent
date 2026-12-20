import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { AuthPrincipal, SessionAuthContext } from "eve";
import { tempDir } from "../../scripts/fixtures/temp-dir.ts";
import { resolveNonOwnerStepModel, stepModelChoice } from "../agent.ts";
import scopeInstructions from "../instructions/04-hilbert-scope.ts";
import coreInstructions from "../instructions/20-core.ts";
import hqLiaisonTool from "../tools/hq_liaison.ts";
import secondBrainTool from "../tools/second_brain.ts";
import { describeImage } from "../vision.ts";
import { TURN_KINDS } from "./eve-auth.ts";
import {
  GROUP_ALLOWED_TOOLS, GUEST_ALLOWED_SKILLS, includeStaticInstructionsForHilbertScope,
  isHilbertEnforcementActive, isNonOwnerAuth, isOwnerFactoryActionAuth, isSandboxOwnerDmAuth,
  isSkillAllowedForHilbertScope, isToolAllowedForHilbertScope, isVerifiedOwnerDmAuth,
  resolveActionPrincipalFromAuth, resolveDeliveryAudienceFromAuth, resolveVerifiedScopeFromAuth,
  revokeGroupAccess, sandboxBinding, sandboxScope, scopeAuthAttributes,
} from "./hilbert-scope.ts";
import { noticeSender } from "./outbox.ts";
import { runTelegramInbound } from "./telegram-inbound.ts";
import { getCliSpawnTelemetry } from "./usage-tap.ts";

function fixture(t: TestContext) {
  const root = tempDir("hilbert-factory-");
  const previous = process.env;
  process.env = {
    HOME: root, PATH: previous.PATH, ASSISTANT_DATA_DIR: root, ASSISTANT_VAULT_DIR: join(root, "vault"),
    HILBERT_ENABLED: "1", OWNER_USER_ID: "1", TELEGRAM_ALLOWED_USER_IDS: "1,2", OWNER_FACTORY_GROUP_ID: "-3",
    TELEGRAM_BOT_TOKEN: "9:fixture", HILBERT_GUEST_API_KEY: "fixture", HILBERT_GUEST_PROVIDER: "custom",
    HILBERT_GUEST_BASE_URL: "https://model.invalid/v1", SECOND_BRAIN_MCP_URL: "https://memory.invalid/mcp",
    SECOND_BRAIN_MCP_PROJECT: "owner",
  };
  t.after(() => { process.env = previous; });
  mkdirSync(join(root, "vault"));
  writeFileSync(join(root, "vault", "CORE.md"), "PrivateAurora");
  return root;
}

const unexpected = () => assert.fail("unexpected side effect");
const ctx = (auth: SessionAuthContext) => ({
  abortSignal: new AbortController().signal, channel: { kind: "channel:telegram" }, getSandbox: unexpected,
  session: { id: "test", turn: { id: "turn" }, auth },
});

async function inbound(user = "1", chat = "-3", botId?: string, peer = false) {
  const text = "Hilbert, please check";
  const turn = await runTelegramInbound({
    chat: { id: chat, type: chat.startsWith("-") ? "supergroup" : "private" },
    from: { id: user, isBot: false }, text, messageId: "5", caption: "", attachments: [],
    raw: { text, message_id: 5, ...(peer ? { iva_peer_bot_from: { botId: user } } : {}) },
  }, {
    botId, colleaguesEnabled: peer, peerBotIds: new Set(["8"]), startTyping: async () => {},
    onAccepted: async () => {}, onAbandoned: unexpected, consumeCancelledMark: () => false,
    request: unexpected, describeImage: unexpected, transcribe: unexpected, chatModelSeesImages: unexpected,
    sendMessage: noticeSender(unexpected),
  });
  assert.ok(turn?.auth);
  return { initiator: turn.auth, current: turn.auth };
}

void test("owner in factory can inspect and stage, but group delivery cannot inherit owner vault, CLI or MCP project", async (t) => {
  const root = fixture(t);
  const before = getCliSpawnTelemetry();
  const auth = await inbound();
  const context = ctx(auth);
  const scope = resolveVerifiedScopeFromAuth(auth);
  assert.ok(scope && Object.isFrozen(scope));
  assert.equal(scope.actionPrincipal, "owner");
  assert.equal(scope.deliveryAudience, "factory_group");
  assert.equal(scope.vaultDir, join(root, "scopes", "group--3"));
  assert.ok(isNonOwnerAuth(auth) && isOwnerFactoryActionAuth(auth));
  assert.ok(!isVerifiedOwnerDmAuth(auth) && !isSandboxOwnerDmAuth(auth));
  assert.equal(includeStaticInstructionsForHilbertScope(auth, "channel:telegram"), false);
  for (const name of [...GROUP_ALLOWED_TOOLS, "hq_liaison"])
    assert.equal(isToolAllowedForHilbertScope(name, auth, "channel:telegram"), true, name);
  for (const name of ["bash", "manage_access", "write_file", "read_file", "memory_search"])
    assert.equal(isToolAllowedForHilbertScope(name, auth, "http"), false, name);
  writeFileSync(scope.coreFile, "SharedTundra");
  const instructions = await scopeInstructions.events["turn.started"]({}, context);
  assert.match(instructions.markdown, /hq_liaison/u);
  const core = await coreInstructions.events["turn.started"]({}, context);
  assert.match(core.markdown, /SharedTundra/u);
  assert.doesNotMatch(core.markdown, /PrivateAurora/u);
  const route = resolveNonOwnerStepModel(auth, { ...stepModelChoice(context), provider: "antigravity" });
  assert.equal(route.env?.ASSISTANT_VAULT_DIR, scope.vaultDir);
  assert.equal(route.env?.CUSTOM_BASE_URL, "https://model.invalid/v1");
  assert.equal(route.transport, "openai-compatible");
  const draft = await hqLiaisonTool.execute({
    action: "prepare_brief", target: "hilbert", title: "Check", summary: "Review changes",
  }, context);
  assert.equal(draft.ok, true);
  assert.ok(!("telegram_buttons" in draft));
  assert.match(String(draft.next_step), /private DM/u);
  const cancel = await hqLiaisonTool.execute({ action: "cancel_brief", draft_token: String(draft.draft_token) }, context);
  assert.equal(cancel.ok, true);

  const projects: string[] = [];
  process.env.HQ_RELAY_URL = "https://hq.invalid";
  process.env.HQ_RELAY_TOKEN = "fixture";
  t.mock.method(globalThis, "fetch", async (url: string | URL, init: RequestInit) => {
    if (String(url) === "https://hq.invalid/api/hq/status") return Response.json({ ok: true });
    assert.equal(String(url), "https://memory.invalid/mcp");
    const { id, method, params } = JSON.parse(String(init.body));
    const result = (value: object) => Response.json({ jsonrpc: "2.0", id, result: value });
    if (method === "initialize") return result({ protocolVersion: "2025-06-18", capabilities: { tools: {} },
      serverInfo: { name: "test", version: "1" } });
    if (method === "tools/list") return result({ tools: [{ name: "sb_search",
      inputSchema: { type: "object", properties: { project: {}, query: {} } } }] });
    if (method === "tools/call") {
      projects.push(params.arguments.project);
      return result({ content: [], structuredContent: { hits: [{ project: "shared", title: "Test" }] } });
    }
    return new Response(null, { status: 202 });
  });
  assert.equal((await hqLiaisonTool.execute({ action: "status" }, context)).ok, true);
  assert.equal((await secondBrainTool.execute({ action: "search", query: "Test" }, context)).ok, true);
  assert.deepEqual(projects, ["shared"]);
  assert.deepEqual(getCliSpawnTelemetry(), before);
});

void test("peer and non-primary bot routes are members, even for the owner; no HQ or management authority", async (t) => {
  fixture(t);
  const peer = await inbound("8", "-3", "9", true);
  assert.equal(peer.current.principalType, "service");
  assert.equal(peer.current.attributes.peer_bot_id, "8");
  const primary = await inbound("1", "-3", "9");
  assert.ok(isOwnerFactoryActionAuth(primary));
  for (const auth of [peer, await inbound("1", "-3", "8"), await inbound("2"), await inbound("2", "-3", "8")]) {
    assert.equal(resolveActionPrincipalFromAuth(auth), "member");
    assert.equal(resolveDeliveryAudienceFromAuth(auth), "factory_group");
    assert.equal(isOwnerFactoryActionAuth(auth), false);
    for (const name of GROUP_ALLOWED_TOOLS) assert.ok(isToolAllowedForHilbertScope(name, auth, "http"));
    for (const name of ["manage_access", "hq_liaison", "bash"])
      assert.equal(isToolAllowedForHilbertScope(name, auth, "channel:telegram"), false);
    assert.equal((await hqLiaisonTool.execute({ action: "status" }, ctx(auth))).ok, false);
  }
  const colleagueDm = await inbound("1", "1", "8");
  assert.equal(resolveDeliveryAudienceFromAuth(colleagueDm), "owner_dm");
  assert.equal(isVerifiedOwnerDmAuth(colleagueDm) || isOwnerFactoryActionAuth(colleagueDm), false);
});

void test("guest and group vision reach only the scoped HTTPS provider under enforcement", async (t) => {
  fixture(t);
  const before = getCliSpawnTelemetry();
  const urls: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    urls.push(String(url));
    assert.equal(init.redirect, "error");
    return Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "example" }, finish_reason: "stop" }] });
  });
  for (const auth of [await inbound("2", "2"), await inbound(), await inbound("2"), await inbound("1", "-3", "8")]) {
    const scope = resolveVerifiedScopeFromAuth(auth);
    assert.ok(scope);
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    assert.equal(await describeImage(bytes.buffer, "image/jpeg", undefined, scope), "example");
  }
  assert.deepEqual(urls, Array(4).fill("https://model.invalid/v1/chat/completions"));
  assert.deepEqual(getCliSpawnTelemetry(), before);
});

void test("invalid proofs and revoked groups deny all channels, skills, instructions and model selection", async (t) => {
  fixture(t);
  const { current } = await inbound();
  const patch = (values: Record<string, string>) => ({ ...current, attributes: { ...current.attributes, ...values } });
  const deny = (auth: SessionAuthContext | null) => {
    assert.equal(resolveVerifiedScopeFromAuth(auth), null);
    assert.equal(resolveActionPrincipalFromAuth(auth), "unknown");
    assert.equal(resolveDeliveryAudienceFromAuth(auth), "unknown");
    assert.ok(isNonOwnerAuth(auth));
    assert.ok(!isOwnerFactoryActionAuth(auth) && !isVerifiedOwnerDmAuth(auth) && !isSandboxOwnerDmAuth(auth));
    for (const channel of ["http", "channel:telegram", "channel:tg-sim", "cli"]) {
      for (const tool of [...GROUP_ALLOWED_TOOLS, "hq_liaison", "manage_access", "bash"])
        assert.equal(isToolAllowedForHilbertScope(tool, auth, channel), false);
      for (const skill of GUEST_ALLOWED_SKILLS) assert.equal(isSkillAllowedForHilbertScope(skill, auth, channel), false);
      assert.equal(includeStaticInstructionsForHilbertScope(auth, channel), false);
    }
    assert.throws(() => resolveNonOwnerStepModel(auth, stepModelChoice({ session: { id: "s" } })), /Invalid or unknown scope/u);
  };
  deny(null);
  deny({ initiator: null, current: null });
  for (const bad of [
    { ...current, issuer: "telegram" }, { ...current, principalId: "telegram:1" },
    { ...current, authenticator: "other" }, patch({ chat_type: "private" }), patch({ peer_bot_id: "8" }),
    patch({ hilbert_role: "owner" }), patch({ hilbert_delivery_audience: "owner_dm" }),
    patch({ hilbert_user_id: "2" }), patch({ hilbert_chat_id: "-4" }), patch({ hilbert_action_principal: "guest" }),
    patch({ hilbert_scope_vault: process.env.ASSISTANT_VAULT_DIR! }),
  ]) deny({ initiator: current, current: bad });
  deny({ initiator: current, current: (await inbound("1", "1")).current });
  assert.ok(revokeGroupAccess("-3"));
  deny({ initiator: current, current });
  const signals: AuthPrincipal["attributes"][] = [{ hilbert_extra: "1" }, { peer_bot_id: "" }, { chat_type: "group" }];
  for (const attributes of signals)
    assert.ok(isHilbertEnforcementActive({ initiator: null, current: { ...current, attributes } }, {}));
});

void test("only a bound sandbox owner DM has sandbox HQ authority; all sandbox groups are members", (t) => {
  fixture(t);
  process.env.HILBERT_SANDBOX_SCOPED_AUTH = "1";
  for (const [role, chat, user] of [["owner", "1", "1"], ["guest_dm", "2", "2"], ["group", "-3", "1"]]) {
    const chat_type = role === "group" ? "group" : "private";
    const scope = sandboxScope(role, chat, user, chat_type);
    assert.ok(scope);
    const current = { authenticator: "hilbert-sandbox", principalType: "user", principalId: sandboxBinding(scope),
      attributes: { ...scopeAuthAttributes(scope), chat_type } };
    const auth = { initiator: current, current };
    assert.equal(isSandboxOwnerDmAuth(auth), role === "owner");
    assert.equal(isOwnerFactoryActionAuth(auth) || isVerifiedOwnerDmAuth(auth), false);
    assert.equal(resolveActionPrincipalFromAuth(auth), role === "group" ? "member" : role === "owner" ? "owner" : "guest");
    assert.equal(isToolAllowedForHilbertScope("hq_liaison", auth, "http"), role === "owner");
    assert.equal(resolveVerifiedScopeFromAuth({ ...auth, current: { ...current, principalId: "other" } }), null);
  }
});

void test("internal service turns keep owner delivery but never human HQ or access authority", async (t) => {
  fixture(t);
  const service = (attributes: AuthPrincipal["attributes"]) => {
    const current = { authenticator: "iva-bearer", principalId: "iva-internal-client", principalType: "service", attributes };
    return { initiator: current, current };
  };
  for (const auth of [service({}), ...[...TURN_KINDS].map((iva_turn) => service({ iva_turn }))]) {
    assert.equal(resolveDeliveryAudienceFromAuth(auth), "owner_dm");
    assert.equal(isNonOwnerAuth(auth) || isOwnerFactoryActionAuth(auth) || isVerifiedOwnerDmAuth(auth), false);
    const result = await hqLiaisonTool.execute({ action: "status" }, ctx(auth));
    assert.match(String(result.error), /restricted to owner/u);
  }
  for (const auth of [service({ iva_turn: "other" }), service({ iva_turn: "watch", hilbert_role: "owner" })])
    assert.equal(resolveDeliveryAudienceFromAuth(auth), "unknown");
  process.env.HILBERT_SANDBOX_SCOPED_AUTH = "1";
  assert.equal(resolveDeliveryAudienceFromAuth(service({})), "unknown");
});
